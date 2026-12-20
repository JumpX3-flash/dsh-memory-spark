// dsh-memory-spark 路 t20：节省统计快照 + 日/周/月分桶 + 双向总计自测
// 运行：node test/savings.test.mjs
//
// 覆盖：
//   S1 savedTokens 与旧 7 天窗口口径逐位一致（同一批数据）
//   S2 分桶边界：跨日/跨周/跨月各一条事件落对桶
//   S3 快照缺失 → 回退现场算（不抛、不空）
//   S4 快照损坏（非法 JSON）→ 回退现场算
//   S5 历史 recall 行缺 tokens：有 chars → 按 ceil(chars/4) 计入 recallTokensEstimated；
//      既无 tokens 也无 chars → 才计入 recallTokensUnavailable
//   S6 分桶上限：>90 天只留最近 90 天
//   S7 节省账本实时算：快照存在/已过期也不影响 savingsView（不再标成快照），快照落盘后新记的复用立刻可见
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths } from '../lib/fs.js'
import { readUsage } from '../lib/usage.js'
import { savingsView } from '../lib/stats.js'
import { computeSavings, writeSavingsSnapshot, savingsSnapshotFile, readSavingsSnapshot, _clearSavingsSnapshotCache, BUCKET_LIMITS } from '../lib/savings.js'
import { ArchiveScheduler } from '../lib/scheduler.js'
import { configPath, resolveSavingsSettings } from '../lib/config.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-savings-'))
const p = ensureLayout(tmp)
const usageFile = path.join(tmp, 'audit', 'capability-usage.jsonl')

const reset = () => {
  try { fs.rmSync(usageFile, { force: true }) } catch { /* ignore */ }
  try { fs.rmSync(p.callAuditFile, { force: true }) } catch { /* ignore */ }
  try { fs.rmSync(savingsSnapshotFile(tmp), { force: true }) } catch { /* ignore */ }
  _clearSavingsSnapshotCache()
}
const appendUsage = (row) => fs.appendFileSync(usageFile, `${JSON.stringify(row)}\n`, 'utf8')
const appendCall = (row) => fs.appendFileSync(p.callAuditFile, `${JSON.stringify(row)}\n`, 'utf8')

const localIso = (y, mo, d, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).toISOString()
const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()

await check('S1 savedTokens 与旧 7 天窗口口径逐位一致', async () => {
  reset()
  const rows = [
    { at: nowIso(-3600_000), capId: 'cap-a', source: 'memory_read', loadedTokens: 300, buildTokens: 1200, savedTokens: 900, weight: 1 },
    { at: nowIso(-2 * 86400_000), capId: 'cap-b', source: 'recall', loadedTokens: 120, buildTokens: 500, savedTokens: 380, weight: 0.2 },
    { at: nowIso(-6 * 86400_000), capId: 'cap-a', source: 'search', loadedTokens: 50, buildTokens: 400, savedTokens: 350, weight: 1 }
  ]
  for (const r of rows) appendUsage(r)
  appendCall({ ts: nowIso(-60_000), kind: 'recall', sessionId: 's1', chars: 400, tokens: 100 })
  const old = readUsage(tmp)
  const fresh = computeSavings(tmp, {})
  assert.equal(fresh.totals.savedTokens, old.savedTokens)
  assert.equal(fresh.totals.reuses, old.reuses)
  assert.equal(fresh.totals.savedTokens, 900 + 380 + 350)
  assert.equal(fresh.totals.spentTokens, 300 + 120 + 50 + 100)
  // v3.13（t14）三分法：三个分量各自独立，派生量只在本账本内减载入成本
  assert.equal(fresh.totals.oneOffSavedTokens, 900 + 380 + 350, '一次性节省 = Σ usage savedTokens')
  assert.equal(fresh.totals.capLoadTokens, 300 + 120 + 50, '载入成本 = Σ usage loadedTokens（不含召回税）')
  assert.equal(fresh.totals.recallTaxTokens, 100, '持续税 = Σ recall tokens')
  assert.equal(fresh.totals.netCapabilityTokens, fresh.totals.oneOffSavedTokens - fresh.totals.capLoadTokens)
  assert.equal(fresh.totals.netTokens, fresh.totals.netCapabilityTokens, '兼容键 netTokens 语义 = 能力账内净额')
  assert.equal(fresh.totals.accountingPolicy, 'three-ledger')
  assert.equal(fresh.totals.mixedSubtraction, false, '显式声明：不存在跨账本对减字段')
  // 硬断言：不再存在「一次性节省 − 持续税」这种值（旧口径会得 -1430，新口径不是这个数）
  assert.notEqual(fresh.totals.netTokens, fresh.totals.savedTokens - fresh.totals.recallTaxTokens)
  assert.notEqual(fresh.totals.netTokens, fresh.totals.savedTokens - fresh.totals.spentTokens)
  assert.equal(fresh.totals.paybackRatio, Math.round((1630 / 100) * 1000) / 1000, '抵扣倍数 = 节省 ÷ 税')
  assert.equal(fresh.totals.savedCny, Math.round((1630 / 1e6) * 4 * 1000) / 1000)
})

await check('S2 跨日/跨周/跨月边界落对桶', async () => {
  reset()
  // 2026-01-01 是周四；2025-12-28 是周日 → 属 2025-W52（周一开始 2025-12-22）
  // 2025-12-29 是周一 → 2026 之前最后一个周一，属 2025-W53? 用算法自校验 key 前缀
  appendUsage({ at: localIso(2026, 1, 1, 0, 0), capId: 'c1', loadedTokens: 10, buildTokens: 300, savedTokens: 100, weight: 1 })
  appendUsage({ at: localIso(2025, 12, 31, 23, 59), capId: 'c1', loadedTokens: 10, buildTokens: 300, savedTokens: 200, weight: 1 })
  appendUsage({ at: localIso(2026, 1, 5, 0, 0), capId: 'c1', loadedTokens: 10, buildTokens: 300, savedTokens: 300, weight: 1 })
  const out = computeSavings(tmp, {})
  const days = Object.fromEntries(out.buckets.daily.map((b) => [b.key, b]))
  assert.equal(days['2026-01-01'].savedTokens, 100)
  assert.equal(days['2025-12-31'].savedTokens, 200)
  assert.equal(days['2026-01-05'].savedTokens, 300)
  const months = Object.fromEntries(out.buckets.monthly.map((b) => [b.key, b]))
  assert.equal(months['2026-01'].savedTokens, 400)
  assert.equal(months['2025-12'].savedTokens, 200)
  const weeks = out.buckets.weekly
  // 2026-01-01(周四) 与 2025-12-31(周三) 同周（周一起 2025-12-29）；2026-01-05(周一) 次周
  const wk1 = weeks.find((w) => w.weekStart === '2025-12-29')
  const wk2 = weeks.find((w) => w.weekStart === '2026-01-05')
  assert.ok(wk1 && wk2, `周桶存在: ${weeks.map((w) => `${w.key}@${w.weekStart}`).join(',')}`)
  assert.equal(wk1.savedTokens, 300)
  assert.equal(wk2.savedTokens, 300)
  assert.equal(wk1.key, '2026-W01') // 周四 2026-01-01 所在 ISO 周
  assert.equal(wk2.key, '2026-W02')
})

await check('S3 快照缺失 → 回退现场算', async () => {
  reset()
  appendUsage({ at: nowIso(-1000), capId: 'c9', loadedTokens: 20, buildTokens: 400, savedTokens: 200, weight: 1 })
  const v = savingsView(tmp, {})
  assert.equal(v.snapshot, false)
  assert.equal(v.generatedAt, null)
  assert.equal(v.totals.savedTokens, 200)
  assert.ok(Array.isArray(v.buckets.daily))
  assert.equal(v.savedTokens, 200) // 旧字段仍在
})

await check('S4 快照损坏（非法 JSON）→ 回退不抛', async () => {
  reset()
  appendUsage({ at: nowIso(-1000), capId: 'c9', loadedTokens: 5, buildTokens: 400, savedTokens: 77, weight: 1 })
  fs.mkdirSync(path.dirname(savingsSnapshotFile(tmp)), { recursive: true })
  fs.writeFileSync(savingsSnapshotFile(tmp), '{not json', 'utf8')
  _clearSavingsSnapshotCache()
  assert.equal(readSavingsSnapshot(tmp), null)
  const v = savingsView(tmp, {})
  assert.equal(v.snapshot, false)
  assert.equal(v.totals.savedTokens, 77)
})

await check('S5 缺 tokens 的历史 recall 行：有 chars 走估算，无 chars 计数不可算', async () => {
  reset()
  appendCall({ ts: nowIso(-4000), kind: 'recall', sessionId: 'a', chars: 200 }) // 估算 50
  appendCall({ ts: nowIso(-3000), kind: 'recall', sessionId: 'b', chars: 200, tokens: 50 }) // 实测 50
  appendCall({ ts: nowIso(-2000), kind: 'recall', sessionId: 'c' }) // 无 tokens 无 chars → 不可算
  appendCall({ ts: nowIso(-1000), kind: 'miss', sessionId: 'd', tokens: 999 }) // 非 recall 不计
  const out = computeSavings(tmp, {})
  assert.equal(out.totals.recalls, 3)
  assert.equal(out.totals.recallTokens, 50)
  assert.equal(out.totals.recallTokensEstimated, 50)
  assert.equal(out.totals.recallTokensEstimatedRows, 1)
  assert.equal(out.totals.recallTokensUnavailable, 1)
  assert.equal(out.totals.spentTokens, 100)
  // 只有召回行时，复用事件数必须为 0（召回 ≠ 能力复用）
  assert.equal(out.totals.events, 0)
  assert.equal(out.totals.reuses, 0)
  assert.ok(out.buckets.daily.every((b) => b.events === 0))
  // 估算也要进日桶，否则分桶合计与总计对不上
  assert.equal(out.buckets.daily.reduce((s, b) => s + b.recallTokensEstimated, 0), 50)
})

await check('S6 分桶上限：100 天只留最近 90 天', async () => {
  reset()
  const today = new Date()
  for (let i = 0; i < 100; i += 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i, 12, 0, 0)
    appendUsage({ at: d.toISOString(), capId: 'c', loadedTokens: 1, buildTokens: 300, savedTokens: 10, weight: 1 })
  }
  const out = computeSavings(tmp, {})
  assert.equal(out.buckets.daily.length, BUCKET_LIMITS.daily)
  const keys = out.buckets.daily.map((b) => b.key)
  assert.equal(keys.length, 90)
  assert.ok(keys[keys.length - 1] >= keys[0])
  assert.ok(!keys.includes(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 95, 12).toISOString().slice(0, 10)))
})

await check('S7 节省账本实时算：savingsView 不读快照，快照落盘后新记的复用立刻可见', async () => {
  reset()
  appendUsage({ at: nowIso(-5000), capId: 'c1', loadedTokens: 30, buildTokens: 600, savedTokens: 300, weight: 1 })
  appendCall({ ts: nowIso(-4000), kind: 'recall', sessionId: 's', chars: 80, tokens: 20 })
  const live = computeSavings(tmp, {})
  const snap = writeSavingsSnapshot(tmp, { savings: { cnyPerMTokens: 4 } })
  assert.ok(snap.generatedAt)
  _clearSavingsSnapshotCache()
  const v = savingsView(tmp, {})
  assert.equal(v.snapshot, false, '展示出口恒为现场算，不再标成快照')
  assert.equal(v.generatedAt, null, '现场算没有快照生成时间')
  assert.deepEqual(v.totals, live.totals)
  assert.deepEqual(v.buckets, live.buckets)
  // 快照落盘之后又记了一笔复用（真实场景：30 分钟周期内的新记账）——面板出口必须立刻看得到
  appendUsage({ at: nowIso(-1000), capId: 'c1', loadedTokens: 40, buildTokens: 640, savedTokens: 600, weight: 1 })
  const after = savingsView(tmp, {})
  assert.equal(after.snapshot, false)
  assert.equal(after.totals.savedTokens, 900, '节省账本 = 300 + 600（实时值，不是快照里的 300）')
  assert.equal(after.totals.reuses, 2)
  assert.equal(after.accounting.oneOffSavedTokens, 900, 'accounting 同样取实时值')
  assert.equal(after.accounting.capLoadTokens, 70)
  assert.equal(after.accounting.netCapabilityTokens, 900 - 70)
  assert.equal(after.accounting.recallTaxTokens, 20)
  // 快照文件本身没变（旧的 300），证明展示出口真的没有读它
  assert.equal(snap.totals.savedTokens, 300)
  _clearSavingsSnapshotCache()
  assert.equal(readSavingsSnapshot(tmp).totals.savedTokens, 300, '后台快照仍照常落盘可读，只是不再供给展示层')
  // /stats 与 /state 走同一出口 → 同源同值由 http-selftest 钉住
})

await check('S8 scheduler 启动补算：快照缺失时立即落一次 stats/savings.json', async () => {
  reset()
  appendUsage({ at: nowIso(-9000), capId: 'c1', loadedTokens: 40, buildTokens: 500, savedTokens: 260, weight: 1 })
  const sched = new ArchiveScheduler({ root: tmp, build: async () => ({ skipped: true, reason: 'noop' }) })
  sched.start()
  for (let i = 0; i < 20 && !fs.existsSync(savingsSnapshotFile(tmp)); i += 1) {
    await new Promise((r) => setTimeout(r, 50))
  }
  sched.stop()
  const snap = JSON.parse(fs.readFileSync(savingsSnapshotFile(tmp), 'utf8'))
  assert.ok(snap.generatedAt, 'generatedAt 存在')
  assert.equal(snap.totals.savedTokens, 260)
  assert.ok(Array.isArray(snap.buckets.daily) && Array.isArray(snap.buckets.weekly) && Array.isArray(snap.buckets.monthly))
  // kind:'savings' 的 job 跑完即出队，不残留
  const jobsDir = path.join(tmp, '.queue', 'jobs')
  const leftovers = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).filter((f) => f.includes('savings')) : []
  assert.deepEqual(leftovers, [])
})

await check('S9 config.savings 缺省 30 分钟 + cnyPerMTokens 不被覆盖', async () => {
  const d = resolveSavingsSettings(tmp, {})
  assert.deepEqual(d, { enabled: true, intervalMinutes: 30, cnyPerMTokens: 4 })
  fs.writeFileSync(configPath(tmp), JSON.stringify({ savings: { intervalMinutes: 5 } }), 'utf8')
  const c = resolveSavingsSettings(tmp, {})
  assert.equal(c.intervalMinutes, 5)
  assert.equal(c.cnyPerMTokens, 4, '运行期只给 intervalMinutes 时单价仍缺省 4')
  fs.writeFileSync(configPath(tmp), JSON.stringify({ savings: { enabled: false, cnyPerMTokens: 7 } }), 'utf8')
  const off = resolveSavingsSettings(tmp, {})
  assert.equal(off.enabled, false)
  assert.equal(off.cnyPerMTokens, 7)
  fs.rmSync(configPath(tmp), { force: true })
})

await check('S10 events 与 reuses 一致：分桶累加、Σ桶 === totals、召回不增 events', async () => {
  reset()
  // 空桶：没有数据时总量为 0，分桶数组为空
  const empty = computeSavings(tmp, {})
  assert.equal(empty.totals.events, 0)
  assert.equal(empty.totals.reuses, 0)
  assert.deepEqual(empty.buckets.daily, [])

  // 单条能力复用行 → 三个桶 events=1、reuses=1
  const t = new Date()
  appendUsage({ at: nowIso(-1000), capId: 'c1', source: 'memory_read', loadedTokens: 10, buildTokens: 300, savedTokens: 100, weight: 1 })
  const one = computeSavings(tmp, {})
  const dayKey = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
  const day1 = one.buckets.daily.find((b) => b.key === dayKey)
  assert.ok(day1, `当日桶存在: ${one.buckets.daily.map((b) => b.key).join(',')}`)
  assert.equal(day1.events, 1)
  assert.equal(day1.reuses, 1)
  assert.equal(one.buckets.weekly[0].events, 1)
  assert.equal(one.buckets.monthly[0].events, 1)
  assert.equal(one.totals.events, 1)

  // 两条同行落同一桶 → events=2（且 reuses 同步为 2）
  appendUsage({ at: nowIso(-500), capId: 'c1', source: 'search', loadedTokens: 10, buildTokens: 300, savedTokens: 50, weight: 0.2 })
  const two = computeSavings(tmp, {})
  assert.equal(two.buckets.daily.find((b) => b.key === dayKey).events, 2)
  assert.equal(two.buckets.daily.find((b) => b.key === dayKey).reuses, 2)
  assert.equal(two.totals.events, 2)
  // Σ 分桶 === totals（三种粒度都要对得上账）
  const sum = (list) => list.reduce((s, b) => s + b.events, 0)
  assert.equal(sum(two.buckets.daily), two.totals.events)
  assert.equal(sum(two.buckets.weekly), two.totals.events)
  assert.equal(sum(two.buckets.monthly), two.totals.events)

  // 召回行只花 token，不是能力复用事件：events / reuses 都不许涨
  appendCall({ ts: nowIso(-100), kind: 'recall', sessionId: 's', chars: 120, tokens: 30 })
  const three = computeSavings(tmp, {})
  assert.equal(three.totals.events, 2, '召回不计入 events')
  assert.equal(three.totals.reuses, 2, '召回不计入 reuses')
  assert.equal(three.buckets.daily.find((b) => b.key === dayKey).events, 2)
  assert.equal(three.buckets.daily.find((b) => b.key === dayKey).recallTokens, 30)
  assert.equal(three.totals.spentTokens, 20 + 30)
})

// S8 幽灵能力记账：审计行指向已删除的 cap 时，历史保留但不计入 saving，单独上报
await check('S8 已删除能力的 usage 行不计入 saving，单独报 orphan', async () => {
  reset()
  const idx = path.join(tmp, 'index', 'capabilities.jsonl')
  fs.writeFileSync(idx, `${JSON.stringify({ id: 'cap-alive', name: 'alive' })}\n`, 'utf8')
  appendUsage({ at: new Date().toISOString(), capId: 'cap-alive', source: 'memory_read', loadedTokens: 40, buildTokens: 640, savedTokens: 600, weight: 1 })
  appendUsage({ at: new Date().toISOString(), capId: 'cap-ghost', source: 'memory_read', loadedTokens: 514, buildTokens: 2702, savedTokens: 2188, weight: 1 })

  const live = computeSavings(tmp, {})
  assert.equal(live.totals.savedTokens, 600, '幽灵行的 saved 不能进总计')
  assert.equal(live.totals.spentTokens, 40, '幽灵行的 loaded 也不能进花费')
  assert.equal(live.totals.reuses, 1)
  assert.equal(live.totals.orphanCapRows, 1)
  assert.equal(live.totals.orphanCapSavedTokens, 2188)
  assert.deepEqual(live.totals.orphanCapIds, ['cap-ghost'])

  const win = readUsage(tmp, 4)
  assert.equal(win.savedTokens, 600)
  assert.equal(win.reuses, 1)
  assert.equal(win.orphanRows, 1)
  assert.deepEqual(win.orphanCapIds, ['cap-ghost'])
  assert.equal(win.byCap.length, 1)
  assert.equal(win.byCap[0].capId, 'cap-alive')

  fs.rmSync(idx, { force: true })
})

// v3.13（t14）S11：三分法在桶里也成立；没有召回税时 paybackRatio 必须为 null（不可算，不是 0）
await check('S11 三分法：桶级分量各自独立、税额为 0 时 paybackRatio=null', async () => {
  reset()
  appendUsage({ at: nowIso(-2000), capId: 'c1', loadedTokens: 100, buildTokens: 900, savedTokens: 800, weight: 1 })
  const onlyCap = computeSavings(tmp, {})
  assert.equal(onlyCap.totals.recallTaxTokens, 0)
  assert.equal(onlyCap.totals.paybackRatio, null, '税为 0 → 倍数不可算（不能拿 0 当除数，也不能假装 0）')
  assert.equal(onlyCap.totals.netCapabilityTokens, 700)
  const d0 = onlyCap.buckets.daily[0]
  assert.equal(d0.savedTokens, 800)
  assert.equal(d0.capLoadTokens, 100)
  assert.equal(d0.recallTaxTokens, 0)
  assert.equal(d0.netCapabilityTokens, 700)
  assert.equal(d0.netTokens, 700)

  appendCall({ ts: nowIso(-1000), kind: 'recall', sessionId: 's', chars: 400, tokens: 100 })
  const both = computeSavings(tmp, {})
  const d1 = both.buckets.daily[0]
  assert.equal(d1.recallTaxTokens, 100, '召回税进桶，但不进 capLoadTokens')
  assert.equal(d1.capLoadTokens, 100)
  assert.equal(d1.netCapabilityTokens, 700, '桶内净收益不受税影响')
  assert.equal(d1.spentTokens, 200, 'spentTokens 是求和（载入+税）')
  assert.equal(both.totals.paybackRatio, 8, '800 ÷ 100 = 8 倍')
  // Σ 桶 === totals（三个分量都要对得上）
  for (const field of ['savedTokens', 'capLoadTokens', 'recallTaxTokens', 'spentTokens']) {
    const sum = both.buckets.monthly.reduce((s, b) => s + b[field], 0)
    assert.equal(sum, both.totals[field], `Σ桶 ${field} === totals.${field}`)
  }
})

// S12：真实残留形态——audit 里躺着一行指向已 prune 的 cap-cdc6edf6（2,702/514 → 2,188 B），
// 账本必须把它当 ghost 剔出求和，且 ghost* 与 orphan* 同值、不产生第二笔账。
await check('S12 幽灵能力（cap-cdc6edf6 真实形态）：ghostRows 计数、不求和、不与 orphan 记两笔', async () => {
  reset()
  const idx = path.join(tmp, 'index', 'capabilities.jsonl')
  fs.writeFileSync(idx, `${JSON.stringify({ id: 'cap-alive', name: 'alive' })}\n`, 'utf8')
  appendUsage({ at: nowIso(-3000), capId: 'cap-alive', source: 'memory_read', loadedTokens: 40, buildTokens: 640, savedTokens: 600, weight: 1 })
  // 真实残留行（2026-12-13T14:12:50.702Z 原样抄自 ~/.dsh/memory/audit/capability-usage.jsonl）的金额与形态；
  // 时间用「相对现在」：savingsView 走 readUsage 默认窗口（7 天），写死旧日期会让本测试过几天后随日期失效（2026-12-20 实际踩到）。
  appendUsage({ at: nowIso(-3600), capId: 'cap-cdc6edf6', source: 'memory_read', buildTokens: 2702, loadedTokens: 514, savedTokens: 2188, weight: 1 })

  const out = computeSavings(tmp, {})
  assert.equal(out.totals.ghostRows, 1, 'ghostRows 计数到 1')
  assert.equal(out.totals.ghostSavedTokens, 2188, 'ghost 的 savedTokens 如数上报')
  assert.deepEqual(out.totals.ghostIds, ['cap-cdc6edf6'])
  assert.equal(out.totals.savedTokens, 600, '求和不含 ghost')
  assert.equal(out.totals.capLoadTokens, 40, '载入成本也不含 ghost')
  assert.equal(out.totals.oneOffSavedTokens, 600, '一次性节省不含 ghost')
  // 同值、不同名：两个键指同一笔账，绝不各自累加
  assert.equal(out.totals.ghostRows, out.totals.orphanCapRows)
  assert.equal(out.totals.ghostSavedTokens, out.totals.orphanCapSavedTokens)
  assert.deepEqual(out.totals.ghostIds, out.totals.orphanCapIds)

  // 出口层（savingsView → accounting）同样剔幽灵，并把三段口径带出去
  const v = savingsView(tmp, {})
  assert.equal(v.ghostRows, 1)
  assert.equal(v.accounting.oneOffSavedTokens, 600)
  assert.equal(v.accounting.capLoadTokens, 40)
  assert.equal(v.accounting.netCapabilityTokens, 560)
  assert.equal(v.accounting.mixedSubtraction, false)
  assert.equal(v.accounting.policy, 'three-ledger')
  assert.equal(v.accounting.snapshotFields, 'native')

  // 读取侧（usage）也给出同一组 ghost 数字
  const u = readUsage(tmp, 4, { days: 90 })
  assert.equal(u.ghostRows, 1)
  assert.equal(u.ghostSavedTokens, 2188)
  assert.deepEqual(u.ghostIds, ['cap-cdc6edf6'])
  assert.equal(u.rowsInWindow, u.events + u.orphanRows, '窗口行 = 计入 + 剔除（不漏账）')
  fs.rmSync(idx, { force: true })
})

fs.rmSync(tmp, { recursive: true, force: true })
for (const [status, name, msg] of results) {
  if (status === 'FAIL') console.log(`✗ ${name}\n  ${msg}`)
  else console.log(`✓ ${name}`)
}
const failed = results.filter((r) => r[0] === 'FAIL').length
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)

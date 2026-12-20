// dsh-memory-spark · 能力复用节省的实时性与聚合自测（t2 / plan-2026-12-15 §5.6 C-05·C-08·C-09）
// 运行：node test/stats.test.mjs
//
// 覆盖的验收点：
//   A1-1 空审计 → 全零、windowDays=7、byCap=[]，不抛错
//   A1-2 一次复用（append 审计行）→ 下一次 readUsage / /state / /stats 立刻读到新值（缓存按 mtime+size 失效）
//   A1-3 页面轮询口径：/state.savings 与 /stats.savings 同源同值（唯一出口 savingsView）
//   A1-4 7 天窗口：30 天前事件不进 savedTokens/reuses/byCap，但 lastAt 仍取全量最近一条
//   Q-1  reuses 按事件数（不去重）；savedTokens 按权重折算；Σ byCap.savedTokens === savedTokens
//   Q-3  savings 固定 7 天窗口，与 /stats?days 解耦，透出 windowDays:7
//   C-04 习惯走顶层 habits（不进 counts）：取不到返回全零，counts 键集不变
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { readUsage, recordCapabilityReuse, estimateBuildTokens, REUSE_SOURCES, REUSE_WEIGHT_REPEAT, SAVINGS_WINDOW_DAYS } from '../lib/usage.js'
import { buildStats, savingsView, readHabitsSnapshot } from '../lib/stats.js'
import { buildState, createRoutes } from '../lib/http.js'
import { ensureLayout, runtimePaths } from '../lib/fs.js'
import { appendCall, appendRead, argsFingerprint, readReads, itemKindOf } from '../lib/call-log.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-stats-'))
const layout = ensureLayout(tmp)
const usageFile = path.join(tmp, 'audit', 'capability-usage.jsonl')

const resetUsage = () => { try { fs.rmSync(usageFile, { force: true }) } catch { /* ignore */ } }
const appendRow = (row) => {
  fs.mkdirSync(path.dirname(usageFile), { recursive: true })
  fs.appendFileSync(usageFile, `${JSON.stringify(row)}\n`, 'utf8')
}
const isoDaysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString()
const readLines = () => fs.readFileSync(usageFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const fakeRes = () => ({
  status: 0,
  headers: {},
  body: '',
  writeHead(s, h) { this.status = s; this.headers = h || {} },
  end(b) { this.body = b || '' }
})
const req = (url, method = 'GET') => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-dsh-memory-client': '1' }, method, url })
const routes = createRoutes({ root: tmp, logger: { warn() {}, info() {} } })
async function getJson(sub) {
  const res = fakeRes()
  await routes[0].handler(req(`/memory-api${sub}`), res)
  assert.equal(res.status, 200, `GET ${sub} 应为 200`)
  return JSON.parse(res.body)
}

await check('A1-1 空审计：全零、windowDays=7、byCap=[]，savingsView 不抛错', () => {
  resetUsage()
  const u = readUsage(tmp)
  assert.equal(u.savedTokens, 0)
  assert.equal(u.savedCny, 0)
  assert.equal(u.reuses, 0)
  assert.equal(u.lastAt, '')
  assert.deepEqual(u.byCap, [])
  assert.equal(u.events, 0)
  assert.equal(u.floorSuspected, 0)
  assert.equal(u.windowDays, 7)
  assert.equal(u.window.days, 7)
  assert.match(u.window.from, /^\d{4}-\d{2}-\d{2}$/)
  assert.match(u.window.to, /^\d{4}-\d{2}-\d{2}$/)
  const view = savingsView(tmp)
  assert.equal(view.lastAt, null, '视图层空值统一成 null（与 /stats 既有语义一致）')
  assert.deepEqual(view.byCap, [])
  assert.equal(view.windowDays, 7)
})

await check('A1-2 单条手工审计行：savedTokens/byCap/lastAt/savedCny 精度', () => {
  resetUsage()
  const at = new Date().toISOString()
  appendRow({ at, capId: 'cap-alpha', source: 'memory_read', buildTokens: 1400, loadedTokens: 100, savedTokens: 1300, weight: 1 })
  const u = readUsage(tmp)
  assert.equal(u.savedTokens, 1300)
  assert.equal(u.reuses, 1)
  assert.equal(u.events, 1)
  assert.equal(u.lastAt, at)
  assert.equal(u.savedCny, 0.005, '1300 tok × 4 元/MTok = 0.0052 元 → 三位小数 0.005')
  assert.deepEqual(u.byCap, [{ capId: 'cap-alpha', savedTokens: 1300, reuses: 1, lastAt: at }])
})

await check('recordCapabilityReuse：source 枚举 + 会话内权重（首次 1 / 再次 0.2）写进审计行', () => {
  resetUsage()
  const e1 = recordCapabilityReuse(tmp, { capId: 'cap-w', source: 'recall', sessionId: 'sess-1' })
  assert.equal(e1.source, 'recall')
  assert.equal(e1.sessionId, 'sess-1')
  assert.equal(e1.weight, 1)
  assert.equal(e1.buildTokens, 200, '无能力档案时走 200 下限')
  assert.equal(e1.loadedTokens, 40, '0 字符 → 40 做底')
  assert.equal(e1.savedTokens, 160)
  const e2 = recordCapabilityReuse(tmp, { capId: 'cap-w', source: 'recall', sessionId: 'sess-1' })
  assert.equal(e2.weight, 0.2)
  assert.equal(e2.savedTokens, 32, '160 × 0.2')
  const e3 = recordCapabilityReuse(tmp, { capId: 'cap-w', source: 'recall', sessionId: 'sess-2' })
  assert.equal(e3.weight, 1, '换会话重新算首次')
  const e4 = recordCapabilityReuse(tmp, { capId: 'cap-w', source: 'search', sessionId: 'sess-1' })
  assert.equal(e4.weight, 0.2, '同会话同 cap：任何来源的复用都算重复（D-03）')
  const e5 = recordCapabilityReuse(tmp, { capId: 'cap-bogus', source: 'nope' })
  assert.equal(e5.source, 'memory_read', '未知 source 回落 memory_read')
  const lines = readLines()
  assert.equal(lines.length, 5, '每次复用一条审计行，append-only')
  assert.equal(lines[0].sessionId, 'sess-1')
  assert.equal(lines[1].weight, 0.2)
  assert.equal(lines[1].savedTokens, 32)
  // 聚合按权重折算：160+32+160+32+160
  const u = readUsage(tmp)
  assert.equal(u.savedTokens, 544)
  assert.equal(u.reuses, 5, 'Q-1：reuses 按事件数，不去重')
  assert.deepEqual(u.byCap.map((x) => [x.capId, x.savedTokens, x.reuses]), [['cap-w', 384, 4], ['cap-bogus', 160, 1]])
})

await check('recordCapabilityReuse：缺参不写、不抛；显式 weight 优先于会话去重', () => {
  resetUsage()
  assert.equal(recordCapabilityReuse(null, { capId: 'cap-x' }), null)
  assert.equal(recordCapabilityReuse(tmp, {}), null)
  assert.equal(fs.existsSync(usageFile), false, '缺参不落盘')
  const explicit = recordCapabilityReuse(tmp, { capId: 'cap-x', sessionId: 'sess-9', weight: 0.5, source: 'memory_read' })
  assert.equal(explicit.weight, 0.5)
  assert.equal(explicit.savedTokens, 80, '160 × 0.5')
  // Q-2：记账行只记 capId + 命中段名，不写正文，单行 ≤200 字符
  const withSection = recordCapabilityReuse(tmp, { capId: 'cap-x', section: 'inject.capabilities', source: 'memory_read' })
  assert.equal(withSection.section, 'inject.capabilities')
  resetUsage()
  recordCapabilityReuse(tmp, { capId: 'cap-x', section: 'x'.repeat(500), source: 'memory_read' })
  const longSec = readLines()[0]
  assert.ok(longSec.section.length > 0 && longSec.section.length <= 48, '段名按预算裁到 ≤48 字符')
  assert.ok(fs.readFileSync(usageFile, 'utf8').trim().length <= 200, '单行 ≤200 字符，不写正文')
  resetUsage()
  recordCapabilityReuse(tmp, { capId: 'cap-x', section: 'recall.inject', sessionId: 'sess-' + 'a'.repeat(36) })
  const both = fs.readFileSync(usageFile, 'utf8').trim()
  assert.ok(both.length <= 200, '段名 + 长会话 id 也要压到 200 内')
  assert.ok(JSON.parse(both).savedTokens > 0, '数值字段不被裁剪')
})

await check('A1-4 7 天窗口：30 天前事件不进聚合，但 lastAt 取全量最近一条', () => {
  resetUsage()
  const oldAt = isoDaysAgo(30)
  appendRow({ at: oldAt, capId: 'cap-old', buildTokens: 1200, loadedTokens: 100, savedTokens: 5000 })
  const u1 = readUsage(tmp)
  assert.equal(u1.savedTokens, 0)
  assert.equal(u1.reuses, 0)
  assert.equal(u1.byCap.length, 0)
  assert.equal(u1.lastAt, oldAt, '窗口外的旧事件仍是 lastAt（否则用户以为没记过）')
  const nowAt = new Date().toISOString()
  appendRow({ at: nowAt, capId: 'cap-now', buildTokens: 200, loadedTokens: 40, savedTokens: 100 })
  const u2 = readUsage(tmp)
  assert.equal(u2.savedTokens, 100)
  assert.equal(u2.reuses, 1)
  assert.deepEqual(u2.byCap.map((x) => x.capId), ['cap-now'])
  assert.equal(u2.lastAt, nowAt)
  assert.equal(u2.floorSuspected, 1, '只有窗口内 buildTokens===200 的那行计入')
  // 机制本身可扩窗（测试注入参数），但线上调用方不传 → 固定 7 天
  assert.equal(readUsage(tmp, 4, { days: 60 }).savedTokens, 5100)
})

await check('Q-1 多能力聚合：byCap 按 savedTokens 降序、Σ 与总量互为不变式', () => {
  resetUsage()
  const at = new Date().toISOString()
  appendRow({ at, capId: 'cap-a', buildTokens: 1200, loadedTokens: 100, savedTokens: 900 })
  appendRow({ at, capId: 'cap-b', buildTokens: 1200, loadedTokens: 100, savedTokens: 1200 })
  appendRow({ at, capId: 'cap-a', buildTokens: 1200, loadedTokens: 100, savedTokens: 100 })
  appendRow({ at, capId: 'cap-c', buildTokens: 200, loadedTokens: 40, savedTokens: 0 })
  const u = readUsage(tmp)
  assert.equal(u.savedTokens, 2200)
  assert.equal(u.reuses, 4)
  assert.equal(u.events, 4)
  assert.deepEqual(u.byCap.map((x) => [x.capId, x.savedTokens, x.reuses]), [['cap-b', 1200, 1], ['cap-a', 1000, 2], ['cap-c', 0, 1]])
  assert.ok(Number.isInteger(u.savedTokens))
  assert.equal(u.byCap.reduce((n, x) => n + x.savedTokens, 0), u.savedTokens, 'Σ byCap === savedTokens（整数 token）')
  assert.equal(u.byCap.reduce((n, x) => n + x.reuses, 0), u.reuses)
})

await check('A1-2 实时：append 后下一次 readUsage 立刻可见（含同毫秒连写与外部写），缓存不陈旧', () => {
  resetUsage()
  recordCapabilityReuse(tmp, { capId: 'cap-live' })
  const before = readUsage(tmp)
  assert.equal(readUsage(tmp).savedTokens, before.savedTokens, '缓存命中不改变结果')
  const ev = recordCapabilityReuse(tmp, { capId: 'cap-live2' })
  const after = readUsage(tmp)
  assert.equal(after.savedTokens, before.savedTokens + ev.savedTokens, '写后失效：立刻读到新值')
  assert.equal(after.reuses, before.reuses + 1)
  // 同毫秒连写两行（size 必变，mtime 可能相同）也必须都看见
  const at = new Date().toISOString()
  appendRow({ at, capId: 'cap-burst', buildTokens: 800, loadedTokens: 100, savedTokens: 700 })
  appendRow({ at, capId: 'cap-burst', buildTokens: 800, loadedTokens: 100, savedTokens: 300 })
  const burst = readUsage(tmp)
  assert.equal(burst.reuses, after.reuses + 2)
  assert.equal(burst.savedTokens, after.savedTokens + 1000)
  // 外部写（不经过本模块）同样可见
  appendRow({ at, capId: 'cap-ext', buildTokens: 500, loadedTokens: 100, savedTokens: 7 })
  assert.equal(readUsage(tmp).savedTokens, burst.savedTokens + 7)
})

await check('坏行/缺字段：跳过不炸，好行照算', () => {
  resetUsage()
  const at = new Date().toISOString()
  fs.mkdirSync(path.dirname(usageFile), { recursive: true })
  fs.appendFileSync(usageFile, '{not json}\n{"at":"x"}\n', 'utf8')
  appendRow({ at, capId: 'cap-ok', buildTokens: 600, loadedTokens: 100, savedTokens: 500 })
  const u = readUsage(tmp)
  assert.equal(u.reuses, 1)
  assert.equal(u.savedTokens, 500)
})

await check('A1-3 /state.savings 与 /stats.savings 同源同值；顶层字段只增不改', async () => {
  resetUsage()
  recordCapabilityReuse(tmp, { capId: 'cap-eq', source: 'recall', sessionId: 'sess-eq' })
  const st = await getJson('/state')
  const s7 = await getJson('/stats?days=7')
  const s30 = await getJson('/stats?days=30')
  for (const k of ['savedTokens', 'savedCny', 'reuses', 'lastAt', 'events', 'floorSuspected', 'windowDays']) {
    assert.equal(st.savings[k], s7.savings[k], `/state.savings.${k} 应与 /stats 相等`)
  }
  assert.deepEqual(st.savings.window, s7.savings.window)
  assert.deepEqual(st.savings.byCap, s7.savings.byCap, '≤5 条时两侧 byCap 完全一致')
  assert.deepEqual(s30.savings, s7.savings, 'Q-3：/stats?days 不联动 savings')
  // 旧 4 字段仍在，且旧键语义未变
  for (const k of ['savedTokens', 'savedCny', 'reuses', 'lastAt']) assert.ok(k in st.savings, `旧字段 ${k} 保留`)
  for (const k of ['byCap', 'window', 'windowDays', 'events', 'floorSuspected']) assert.ok(k in st.savings, `新字段 ${k} 存在`)
  // /stats 顶层原有键集不变 + 新增 habits
  for (const k of ['ok', 'generatedAt', 'range', 'calls', 'days', 'recalls', 'misses', 'tools', 'savings', 'valueGate', 'habits']) {
    assert.ok(k in s7, `/stats 缺键 ${k}`)
  }
})

await check('byCap 截断：/state 前 5 条、/stats ≤20 条，且 /state 是 /stats 的前缀', async () => {
  resetUsage()
  const at = new Date().toISOString()
  for (let i = 0; i < 7; i += 1) {
    appendRow({ at, capId: `cap-${i}`, buildTokens: 1200, loadedTokens: 100, savedTokens: 1000 - i * 100 })
  }
  const st = await getJson('/state')
  const stats = await getJson('/stats')
  assert.equal(st.savings.byCap.length, 5)
  assert.equal(stats.savings.byCap.length, 7)
  assert.deepEqual(st.savings.byCap, stats.savings.byCap.slice(0, 5))
  assert.equal(st.savings.byCap[0].savedTokens, 1000, '降序：最省的在前面')
  assert.equal(st.savings.savedTokens, 4900)
})

await check('C-04 习惯走顶层 habits（不进 counts）：counts 键集冻结，取不到为全零', () => {
  const s = buildState(tmp, {})
  assert.deepEqual(s.counts, { episodes: 0, preferences: 0, preferencesDeleted: 0, triggers: 0, knowledge: 0, knowledgeDraft: 0 })
  assert.deepEqual(s.habits, { active: 0, deleted: 0, lastAt: null })
  assert.deepEqual(buildStats(tmp, {}).habits, { active: 0, deleted: 0, lastAt: null })
  assert.deepEqual(readHabitsSnapshot(tmp), { active: 0, deleted: 0, lastAt: null })
  // 「取不到」= root 缺失：null / undefined / '' 一律全零（配置错误，绝不回落真实数据）
  assert.deepEqual(readHabitsSnapshot(null), { active: 0, deleted: 0, lastAt: null }, 'null 必须全零')
  assert.deepEqual(readHabitsSnapshot(undefined), { active: 0, deleted: 0, lastAt: null }, 'undefined 必须全零')
  assert.deepEqual(readHabitsSnapshot(''), { active: 0, deleted: 0, lastAt: null }, "'' 必须全零")
  // 未初始化的临时根：同样全零（路径存在但没有任何数据文件）
  assert.deepEqual(readHabitsSnapshot(path.join(tmp, 'not-initialized')), { active: 0, deleted: 0, lastAt: null })
  // 每次返回新对象：调用方改坏一份不能污染下一份
  const a = readHabitsSnapshot(null)
  const b = readHabitsSnapshot(null)
  assert.notEqual(a, b, 'emptyHabits 必须每次新建对象')
  a.active = 99
  assert.deepEqual(readHabitsSnapshot(null), { active: 0, deleted: 0, lastAt: null }, '改坏一份不影响下一份')
  assert.equal('habits' in s.counts, false, 'counts 里不能出现 habits（http-selftest:95 deepEqual 冻结）')
})

await check('C-04b 空 root 守卫不触达 runtimePaths：诱饵 home 下仍全零（防 guard 被静默删掉）', () => {
  // 诱饵设计：把 USERPROFILE/HOME 指到临时 home，并在 <HOME>/.dsh/memory 放 1 条习惯。
  // DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'memory') 在 import 时定型，所以必须在子进程里验证。
  // 守卫在 → readHabitsSnapshot(null) 恒全零；守卫被删 → null 会回落 DEFAULT_ROOT 读到这条习惯 → active=1。
  // 这样断言不再依赖用户真实记忆区的内容（真实数据干净或脏都稳定）。
  const decoyHome = path.join(tmp, 'decoy-home')
  const decoyRoot = path.join(decoyHome, '.dsh', 'memory')
  ensureLayout(decoyRoot)
  fs.writeFileSync(path.join(decoyRoot, 'preferences.jsonl'), `${JSON.stringify({
    id: 'habit-decoy-1',
    kind: 'habit',
    key: '诱饵习惯',
    value: '守卫被删就会被读到',
    status: 'active',
    at: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z'
  })}\n`, 'utf8')
  // 正向对照（本进程）：显式传诱饵根确实读到 1 条 → 证明诱饵数据有效，零值只可能来自守卫
  const decoySeen = readHabitsSnapshot(decoyRoot)
  assert.equal(decoySeen.active, 1, '显式传诱饵根应读到 1 条习惯')
  assert.equal(decoySeen.deleted, 0, '诱饵根没有已删除条目')
  assert.equal(decoySeen.lastAt, '2026-12-15T00:00:00.000Z', 'lastAt 取该条习惯的时间')
  const statsUrl = new URL('../lib/stats.js', import.meta.url).href
  const runChild = (rootLiteral) => {
    const code = `import { readHabitsSnapshot } from ${JSON.stringify(statsUrl)}\nprocess.stdout.write(JSON.stringify(readHabitsSnapshot(${rootLiteral})))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, USERPROFILE: decoyHome, HOME: decoyHome },
      encoding: 'utf8',
      timeout: 30000
    })
    assert.equal(r.status, 0, `子进程应正常退出：${r.stderr || r.error || ''}`)
    return JSON.parse(String(r.stdout || '{}'))
  }
  assert.deepEqual(runChild('null'), { active: 0, deleted: 0, lastAt: null }, 'null 不得回落诱饵 home 的记忆区')
  assert.deepEqual(runChild('undefined'), { active: 0, deleted: 0, lastAt: null }, 'undefined 不得回落')
  assert.deepEqual(runChild("''"), { active: 0, deleted: 0, lastAt: null }, "'' 不得回落")
  // 反向对照：同一子进程 env 下显式传诱饵根能读到 1 条 → 证明确实是守卫挡住了回落，不是诱饵失效
  assert.equal(runChild(JSON.stringify(decoyRoot)).active, 1, '对照：同 env 下显式传诱饵根应读到 1 条')
})

await check('savedCny 跟随 config.savings.cnyPerMTokens；floorSuspected 只统计不改算法', () => {
  resetUsage()
  const at = new Date().toISOString()
  appendRow({ at, capId: 'cap-1', buildTokens: 200, loadedTokens: 40, savedTokens: 160 })
  appendRow({ at, capId: 'cap-2', buildTokens: 200, loadedTokens: 40, savedTokens: 160 })
  appendRow({ at, capId: 'cap-3', buildTokens: 1200, loadedTokens: 100, savedTokens: 1100 })
  const st = buildState(tmp, { savings: { cnyPerMTokens: 10 } })
  assert.equal(st.savings.savedTokens, 1420)
  assert.equal(st.savings.savedCny, 0.014, '1420/1e6×10 = 0.0142 → 0.014')
  assert.equal(st.savings.floorSuspected, 2)
  assert.deepEqual(REUSE_SOURCES, ['memory_read', 'recall', 'search'])
  assert.equal(REUSE_WEIGHT_REPEAT, 0.2)
  assert.equal(SAVINGS_WINDOW_DAYS, 7)
  assert.equal(estimateBuildTokens({}), 200)
})

await check('v3.4 /list?kind=habit：不再 400，行内有 value（≤160）；kind=pref 不含 habit；/read?id=habit-… 不 400', async () => {
  const prefsFile = path.join(tmp, 'preferences.jsonl')
  const longValue = '先给结论再给理由，避免复述需求。'.repeat(20)
  fs.writeFileSync(prefsFile, [
    { id: 'habit-1f-a1b2c3', key: '回答结构', kind: 'habit', value: longValue, triggers: ['回答', '总结'], scope: 'global', createdAt: '2026-12-15T01:00:00.000Z' },
    { id: 'pref-2a-b2c3d4', key: '包管理器', kind: 'pref', value: 'pnpm', triggers: ['pnpm'], scope: 'global', createdAt: '2026-12-15T02:00:00.000Z' },
    { id: 'pref-3b-c3d4e5', key: '旧偏好', value: 'npm', triggers: ['npm'], scope: 'global', createdAt: '2026-12-14T02:00:00.000Z' }
  ].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  const habits = await getJson('/list?kind=habit&sort=recent&limit=20')
  assert.equal(habits.ok, true, 'kind=habit 不再回 E_BAD_REQUEST')
  assert.equal(habits.rows.length, 1, '只出习惯行')
  assert.equal(habits.rows[0].kind, 'habit')
  assert.equal(habits.rows[0].title, '回答结构')
  assert.equal(typeof habits.rows[0].value, 'string')
  assert.ok(habits.rows[0].value.length > 0, 'habit 行必须带 value（前端 row.value || row.summary）')
  assert.ok(habits.rows[0].value.length <= 160, 'value 截断 160 字符')
  const prefs = await getJson('/list?kind=pref&sort=recent&limit=20')
  assert.equal(prefs.rows.length, 2, 'kind=pref 不含 habit（D-20）')
  assert.ok(prefs.rows.every((r) => r.kind === 'pref' && typeof r.value === 'string'), 'pref 行也带 value')
  const all = await getJson('/list?kind=all')
  assert.ok(all.rows.some((r) => r.kind === 'habit'), 'kind=all 里习惯可见')
  // ID_RE 放开 habit：/read 不再回 E_BAD_REQUEST（找不到就是 E_NOT_FOUND）
  const res = fakeRes()
  await routes[0].handler(req('/memory-api/read?id=habit-1f-a1b2c3'), res)
  const body = JSON.parse(res.body || '{}')
  assert.notEqual(body?.error?.code, 'E_BAD_REQUEST', '/read?id=habit-… 不应被判非法 id')
})

await check('T10-5 pinnedOnly 的 miss 行仍按 miss 聚合（不新增 kind、byKind 键集不漂移）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-stats-t10-'))
  try {
    ensureLayout(root)
    const callFile = path.join(root, 'audit', 'calls.jsonl')
    fs.mkdirSync(path.dirname(callFile), { recursive: true })
    const ts = new Date().toISOString()
    fs.writeFileSync(callFile, [
      JSON.stringify({ ts, kind: 'miss', sessionId: 's1', query: '今天北京天气怎么样' }),
      JSON.stringify({ ts, kind: 'miss', sessionId: 's2', query: '今天北京天气怎么样', pinnedOnly: true })
    ].join('\n') + '\n', 'utf8')

    const stats = buildStats(root, {}, { days: 7 })
    assert.equal(stats.calls.byKind.miss, 2, 'pinnedOnly 的 miss 仍计入 miss（口径只加标记，不改 kind）')
    assert.deepEqual(Object.keys(stats.calls.byKind).sort(), ['miss', 'recall', 'tool'], 'byKind 键集不漂移')
    assert.equal(stats.misses.n, 2, '/stats 的 misses.n 含 pinnedOnly 的 miss')
    assert.equal(stats.calls.total, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── t14 账目重构：埋点字段 / 读侧账本 / hits-reads 拆分 / 占比基数 ────────────────
await check('T14-1 tool 行带 sessionId + 参数指纹（原文不落盘）；recall/miss 行带 sessionId', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-t14-log-'))
  try {
    ensureLayout(root)
    const p = runtimePaths(root)
    const secret = '机密查询内容-不要落盘'
    appendCall(root, { kind: 'tool', tool: 'memory_search', ok: true, ms: 12, sessionId: 'sess-abc', args: { query: secret, limit: 5 } })
    appendCall(root, { kind: 'recall', sessionId: 'sess-abc', hits: ['pref-1-x'], chars: 40, tokens: 10 })
    appendCall(root, { kind: 'miss', sessionId: 'sess-abc', query: '没命中的查询' })
    appendCall(root, { kind: 'tool', tool: 'memory_search', ok: true, ms: 1, sessionId: 'sess-abc', args: { limit: 5, query: secret } })
    const lines = fs.readFileSync(p.callAuditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const [tool, rec, miss, sameArgs] = lines
    assert.equal(tool.kind, 'tool')
    assert.equal(tool.tool, 'memory_search')
    assert.equal(tool.sessionId, 'sess-abc', 'tool 行必须带 sessionId（否则「注入后被用」不可测）')
    assert.equal(tool.ok, true, '旧字段 ok 不删')
    assert.equal(typeof tool.ms, 'number', '旧字段 ms 不删')
    assert.match(tool.argsHash, /^[0-9a-f]{12}$/, '参数指纹 = sha1 前 12 位')
    assert.ok(tool.argsLen > 0, 'argsLen = 稳定 JSON 字符数')
    assert.deepEqual(tool.argKeys, ['limit', 'query'], 'argKeys = 顶层键名（排序）')
    assert.equal(tool.args, undefined, 'args 原文必须被指纹替换')
    const raw = fs.readFileSync(p.callAuditFile, 'utf8')
    assert.ok(!raw.includes(secret), '参数原文绝不落盘')
    assert.equal(sameArgs.argsHash, tool.argsHash, '键序无关 → 同一指纹（可对账重放）')
    assert.notEqual(argsFingerprint({ a: 1 }).argsHash, argsFingerprint({ a: 2 }).argsHash, '内容不同 → 指纹不同')
    assert.equal(rec.sessionId, 'sess-abc', 'recall 行带 sessionId')
    assert.equal(miss.sessionId, 'sess-abc', 'miss 行带 sessionId')
    assert.equal(rec.kind, 'recall')
    assert.equal(miss.kind, 'miss')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await check('T14-2 stats.knowledge：settledHits（结算误差=0）与 reads（被读次数）拆成两个字段', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-t14-kn-'))
  try {
    ensureLayout(root)
    const p = runtimePaths(root)
    // 两条极端：A 命中 5 次但从没被读过；B 一次没命中但被读 3 次
    fs.writeFileSync(p.knowledgeIndexFile, [
      { id: 'kn-a', title: 'A', problemClass: 'PC-A', hits: 5, misses: 0 },
      { id: 'kn-b', title: 'B', problemClass: 'PC-B', hits: 0, misses: 2 }
    ].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    appendRead(root, { id: 'kn-b', tool: 'memory_read', sessionId: 's1' })
    appendRead(root, { id: 'kn-b', tool: 'memory_read', sessionId: 's2' })
    appendRead(root, { id: 'kn-b', tool: 'memory_read', sessionId: 's3' })

    // 读侧账本自身：只记 id/工具/会话/类型，不记正文
    const reads = readReads(root)
    assert.equal(reads.length, 3)
    assert.equal(reads[0].kind, 'read')
    assert.equal(reads[0].itemKind, 'kn')
    assert.equal(itemKindOf('pref-1'), 'pref')
    assert.equal(itemKindOf('ep-1'), 'ep')
    assert.equal(itemKindOf('habit-1'), 'habit')
    assert.equal(itemKindOf('cap-1'), 'cap')
    assert.equal(itemKindOf('随便什么'), 'unknown')

    const s = buildStats(root, {})
    assert.equal(s.knowledge.n, 2)
    const a = s.knowledge.rows.find((r) => r.id === 'kn-a')
    const b = s.knowledge.rows.find((r) => r.id === 'kn-b')
    assert.equal(a.settledHits, 5, 'A：结算命中 5')
    assert.equal(a.reads, 0, 'A：从未被读')
    assert.equal(b.settledHits, 0, 'B：从未命中')
    assert.equal(b.reads, 3, 'B：被读 3 次')
    assert.equal(s.knowledge.settledHits, 5)
    assert.equal(s.knowledge.reads, 3)
    assert.equal(s.knowledge.hitsSemantics, 'settled-with-zero-error')
    assert.equal(s.knowledge.readsSemantics, 'memory_read-calls')
    assert.equal(s.knowledge.readsSource, 'audit/reads.jsonl')
    assert.equal('hits' in a, false, '行里不再留含糊的 hits 名（两个字段各自命名）')
    assert.notDeepEqual([a.settledHits, a.reads], [a.reads, a.settledHits], '两个字段语义不同、不可互换')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await check('T14-3 stats.sections：占比只用可落地数字（真实出现过的 id 个数），逐条字符占比明确不可测', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-t14-sec-'))
  try {
    ensureLayout(root)
    const p = runtimePaths(root)
    const ts = new Date().toISOString()
    const rows = [
      { ts, kind: 'recall', sessionId: 's', hits: ['pref-1-x', 'ep-1-a', 'ep-2-b'], chars: 120, tokens: 30 },
      { ts, kind: 'recall', sessionId: 's', hits: ['pref-2-y', 'kn-1-c'], chars: 80, tokens: 20 },
      { ts, kind: 'tool', tool: 'memory_search', ok: true, ms: 3, sessionId: 's', args: { query: 'q' } }
    ]
    fs.writeFileSync(p.callAuditFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    const s = buildStats(root, {})
    assert.equal(s.sections.basis, 'hitCount')
    assert.equal(s.sections.total, 5, '只数真实出现过的 id（tool 行不计）')
    const by = Object.fromEntries(s.sections.rows.map((r) => [r.kind, r]))
    assert.equal(by.pref.hits, 2)
    assert.equal(by.ep.hits, 2)
    assert.equal(by.kn.hits, 1)
    assert.equal(by.pref.share, 0.4)
    const sum = s.sections.rows.reduce((n, r) => n + r.share, 0)
    assert.ok(Math.abs(sum - 1) < 1e-9, '占比合计 = 1')
    assert.equal(s.sections.charsShare, null, '逐条字符占比不可测 → null（不猜）')
    assert.equal(s.sections.charsShareAvailable, false)
    assert.ok(String(s.sections.charsShareReason).length > 0, '必须写明为什么不可测')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await check('T14-4 /stats.savings.accounting：三段各自独立，且没有任何「节省率/跨账本对减」字段', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-t14-acc-'))
  try {
    ensureLayout(root)
    const usageFile = path.join(root, 'audit', 'capability-usage.jsonl')
    const p = runtimePaths(root)
    fs.appendFileSync(usageFile, `${JSON.stringify({ at: new Date().toISOString(), capId: 'cap-x', loadedTokens: 514, buildTokens: 2702, savedTokens: 2188, weight: 1 })}\n`, 'utf8')
    fs.appendFileSync(p.callAuditFile, `${JSON.stringify({ ts: new Date().toISOString(), kind: 'recall', sessionId: 's', chars: 4800, tokens: 13815 })}\n`, 'utf8')
    const v = savingsView(root, {})
    const acc = v.accounting
    assert.equal(acc.policy, 'three-ledger')
    assert.equal(acc.recallTaxTokens, 13815, '持续税')
    assert.equal(acc.oneOffSavedTokens, 2188, '一次性节省')
    assert.equal(acc.capLoadTokens, 514, '载入成本')
    assert.equal(acc.netCapabilityTokens, 2188 - 514, '净收益只在本账本内减')
    assert.equal(acc.paybackRatio, Math.round((2188 / 13815) * 1000) / 1000)
    assert.equal(acc.mixedSubtraction, false)
    // 关键：不存在等于「一次性节省 − 持续税」的字段（那是伪造的「节省率」）
    const forbiddenValue = acc.oneOffSavedTokens - acc.recallTaxTokens
    for (const [k, val] of Object.entries(acc)) {
      if (typeof val === 'number') assert.notEqual(val, forbiddenValue, `accounting.${k} 不得等于「节省 − 税」`)
    }
    for (const bad of ['savingsRate', 'netSavingsRate', 'netAfterTax', 'savingRatio']) {
      assert.equal(bad in acc, false, `不得出现 ${bad}`)
    }
    assert.equal(v.orphanRows, v.ghostRows, 'ghost 与 orphan 同值')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

const failed = results.filter(([s]) => s === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  ← ${r[2]}` : ''}`)
console.log(`\n${passed}/${results.length} PASS`)
fs.rmSync(tmp, { recursive: true, force: true })
if (failed.length) process.exit(1)

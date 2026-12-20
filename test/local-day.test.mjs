// dsh-memory-spark · 本地日历日口径回归（统计"今天"消失 / savings 与 stats 对不上）
// 运行：node test/local-day.test.mjs
//
// 父进程分别在 Asia/Shanghai（UTC+8）与 America/Los_Angeles（冬令时 UTC-8）起子进程，
// 用本地日界附近的真实时间戳验证：流水时间戳仍是 UTC，但归日、今日计数、窗口与单日配额
// 必须按本地时区换算，且与 savings 的本地分桶一致。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { localDay, localDayOf, localDayWindow } from '../lib/local-day.js'

const SELF = fileURLToPath(import.meta.url)

function child(tz) {
  const r = spawnSync(process.execPath, [SELF, '--child'], { env: { ...process.env, TZ: tz }, encoding: 'utf8' })
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() }
}

if (process.argv.includes('--child')) {
  const { ensureLayout, runtimePaths } = await import('../lib/fs.js')
  const { buildStats } = await import('../lib/stats.js')
  const { readUsage } = await import('../lib/usage.js')
  const { capabilityFailureSummary, capabilityFailureAuditFile } = await import('../lib/archive.js')
  const { countDigestedToday } = await import('../lib/trash-watch.js')
  const { MemoryState } = await import('../lib/state.js')

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  let passed = 0
  const results = []
  const check = async (name, fn) => {
    try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-localday-'))
  ensureLayout(root)
  const p = runtimePaths(root)
  const now = new Date()
  const today = localDay(now)
  const dayStr = (offset) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12))
  const yesterday = dayStr(-1)
  // 边界样本：东八区取本地 00:30（UTC 还是昨天）；西八区取本地 18:00（UTC 已是明天）
  const boundaryHour = tz === 'Asia/Shanghai' ? 0 : 18
  const boundaryTs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), boundaryHour, 30).toISOString()
  // 再取一个"落回 UTC 同区但本地是昨天"的样本
  const yesterdayLateTs = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 30).toISOString()

  await check('时区环境生效（否则测试无意义）', () => {
    assert.equal(tz, process.env.TZ)
    assert.equal(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTimezoneOffset(), tz === 'Asia/Shanghai' ? -480 : 480)
  })

  await check('纯日期串不被 UTC 零点解析带到前一天；非法输入不落桶', () => {
    assert.equal(localDayOf('2026-12-17'), '2026-12-17')
    assert.equal(localDayOf(''), '')
    assert.equal(localDayOf('not-a-date'), '')
    assert.equal(localDayOf(undefined), '')
  })

  if (tz === 'America/Los_Angeles') {
    await check('跨夏令时的本地日历窗口仍连续（3 月 8 日 DST 开始）', () => {
      assert.deepEqual(localDayWindow(3, new Date(2026, 2, 10, 12).getTime()), ['2026-03-08', '2026-03-09', '2026-03-10'])
    })
  }
  await check('localDayWindow 末项是本地今天、首项是本地往前 n-1 天', () => {
    const w = localDayWindow(7, now.getTime())
    assert.equal(w.length, 7)
    assert.equal(w[0], dayStr(-6))
    assert.equal(w[6], today)
  })

  await check('buildStats：本地今天的凌晨/晚间调用计入今天，不进错桶', () => {
    const rows = [
      { ts: boundaryTs, kind: 'recall', chars: 400, hits: ['pref-x'] },
      { ts: boundaryTs, kind: 'tool', tool: 'memory_read', ok: true, ms: 12 },
      { ts: yesterdayLateTs, kind: 'recall', chars: 200, hits: [] },
      { ts: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 10, 0).toISOString(), kind: 'miss', query: '昨天没查到', sessionId: 's1' }
    ]
    fs.mkdirSync(path.dirname(p.callAuditFile), { recursive: true })
    fs.writeFileSync(p.callAuditFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
    const s = buildStats(root, {}, { days: 7 })
    assert.equal(s.calls.total, 4, '全量不受窗口影响')
    assert.equal(s.calls.today, 2, '今天只含本地今天的 recall + tool')
    assert.equal(s.calls.byKind.recall, 2)
    assert.equal(s.calls.byKind.miss, 1)
    assert.equal(s.days.length, 7)
    assert.deepEqual(s.days.map((d) => d.day), localDayWindow(7, now.getTime()))
    assert.equal(s.range.to, today)
    const bucket = (day) => s.days.find((d) => d.day === day)
    assert.deepEqual({ ...bucket(today) }, { day: today, recall: 1, miss: 0, tool: 1 })
    assert.deepEqual({ ...bucket(yesterday) }, { day: yesterday, recall: 1, miss: 1, tool: 0 })
    assert.equal(s.calls.toolOk, 1)
  })

  await check('readUsage：7 天窗口边界随本地日界，不丢今天/不误收窗口外', () => {
    const usageFile = path.join(p.root, 'audit', 'capability-usage.jsonl')
    const rows = [
      { at: boundaryTs, capId: 'cap-local-day', savedTokens: 600, buildTokens: 800, loadedTokens: 60, events: 1 },
      // 本地 8 天前 00:30 的边界样本：按本地窗口应被排除
      { at: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7, 0, 30).toISOString(), capId: 'cap-outside', savedTokens: 999, buildTokens: 1200, loadedTokens: 60 }
    ]
    fs.writeFileSync(usageFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
    const u = readUsage(root, 4, { days: 7, now: now.getTime() })
    assert.equal(u.window.to, today)
    assert.equal(u.window.from, dayStr(-6))
    assert.equal(u.events, 1)
    assert.equal(u.savedTokens, 600)
    assert.deepEqual(u.byCap.map((c) => c.capId), ['cap-local-day'])
  })

  await check('capabilityFailureSummary：今天的失败计数用本地日界', () => {
    const file = capabilityFailureAuditFile(root)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify({ ts: boundaryTs, phase: 'extract', code: 'E_X', reason: 'probe' })}\n`, 'utf8')
    const a = capabilityFailureSummary(root, { days: 7 })
    assert.equal(a.failures, 1)
    assert.equal(a.today, 1)
    assert.equal(a.windowFailures, 1)
  })

  await check('countDigestedToday：今天的 digest 计数用本地日界', () => {
    const idx = { entries: { a: { status: 'done', digestedAt: boundaryTs } } }
    assert.equal(countDigestedToday(idx, now.getTime()), 1)
  })

  await check('MemoryState 日计数默认键用本地今天', () => {
    const st = new MemoryState(root)
    assert.equal(st.autoExtractDay().day, today)
    assert.equal(st.valueGateDay().day, today)
    assert.equal(st.autoExtractDay().calls, 0)
  })

  fs.rmSync(root, { recursive: true, force: true })
  const failed = results.filter(([s]) => s === 'FAIL')
  for (const r of results) console.log(`${r[0]}  [${tz}] ${r[1]}${r[2] ? `  ← ${r[2]}` : ''}`)
  console.log(`${tz}: ${passed}/${results.length} PASS`)
  process.exit(failed.length ? 1 : 0)
}

let bad = 0
for (const tz of ['Asia/Shanghai', 'America/Los_Angeles']) {
  const r = child(tz)
  console.log(`--- ${tz} ---\n${r.out}`)
  if (r.status !== 0) bad += 1
}
if (bad) {
  console.error(`\n${bad} timezone run(s) failed`)
  process.exit(1)
}
console.log('\nall timezone runs passed')

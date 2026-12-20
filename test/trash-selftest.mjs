// dsh-memory-spark · 回收站归档（t15 / plan-2026-12-15-archive-before-delete §4.2 §4.3 §4.5 §6.2 §7.1）
// 运行：node test/trash-selftest.mjs
//
// fixture 全部在临时 HOME 里造：绝不碰真实 ~/.dsh，也不碰工作树的 .selftest-tmp。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { encodeSessionSegment, decodeSessionSegment } from '../lib/session-segment.js'
import {
  readTrashSession, locateTrashLog, listTrashEntries, findTrashEntryBySessionId,
  parseEntryId, resolveDshHome, trashRootOf
} from '../lib/trash-reader.js'
import {
  digestTrashEntry, scanTrashOnce, startTrashWatcher, readTrashIndex, markTrashEntry,
  trashStats, countDigestedToday, isTerminalEntry
} from '../lib/trash-watch.js'
import { ArchiveScheduler } from '../lib/scheduler.js'
import { digestSession } from '../lib/archive.js'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (err) {
    failures.push({ name, message: String(err?.message || err) })
    console.log(`FAIL  ${name} — ${String(err?.message || err)}`)
  }
}
const eq = (name, actual, expected) => check(name, () => assert.deepEqual(actual, expected))
const ok = (name, cond, detail = '') => check(name, () => assert.ok(cond, detail))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-trash-'))
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })
const log = { info() {}, warn() {} }
const GATE_OFF = { archive: { valueGate: false } }
const now = () => new Date().toISOString()

/** 一个临时 HOME：`<tmp>/<name>/.dsh/memory` + `<tmp>/<name>/.dsh/session-trash` */
function newHome(name) {
  const home = path.join(TMP, name)
  const dshHome = path.join(home, '.dsh')
  const root = path.join(dshHome, 'memory')
  ensureLayout(root)
  return { home, dshHome, root }
}

/** 会真的产出文/能力的一段会话。 */
function events(text = '把归档流程改成先归档再删除，并且保证同一条会话不会重复记忆') {
  const t = now()
  return [
    { type: 'turn/start', seq: 1, time: t, data: {} },
    { type: 'user/message', seq: 2, time: t, data: { role: 'user', content: [{ type: 'text', text }] } },
    {
      type: 'tool/call',
      seq: 3,
      time: t,
      data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: JSON.stringify({ file_path: 'C:/p/lib/a.mjs', content: 'export const a = 1\n' }) }
    },
    { type: 'assistant/message', seq: 4, time: t, data: { message: { role: 'assistant', content: [{ type: 'text', text: '已经改好：先归档再删除，二次运行短路。' }] } } },
    { type: 'turn/end', seq: 5, time: t, data: {} }
  ]
}

function fmtStamp(ms) {
  const d = new Date(ms)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

let stampCounter = 0
/**
 * 在回收站里造一个条目。
 * @returns {{entryId:string, dir:string, logName:string|null, sessionId:string}}
 */
function makeEntry(dshHome, {
  sessionId = 'session-demo-0001',
  evts = events(),
  version = 4,
  headerId = null,
  compressed = false,
  frames = 1,
  badLines = 0,
  badRatio = 0,
  headerOnly = false,
  logName = null,
  extraLines = [],
  createdAt = null,
  stampMs = null
} = {}) {
  const ts = stampMs === null ? Date.UTC(2026, 0, 15, 5, 1, 2) + stampCounter : stampMs
  stampCounter += 1
  const segment = encodeSessionSegment(sessionId)
  const entryId = `${fmtStamp(ts)}-${segment}`
  const dir = path.join(trashRootOf(dshHome), entryId)
  fs.mkdirSync(dir, { recursive: true })
  const header = {
    type: 'session', version, id: headerId === null ? sessionId : headerId,
    createdAt: createdAt === null ? ts : createdAt, cwd: 'C:/w/demo',
    isSeeded: false, delegationDepth: 0, agentPreset: 'standard'
  }
  const lines = [JSON.stringify(header)]
  if (!headerOnly) {
    for (const e of evts) lines.push(JSON.stringify(e))
    for (const extra of extraLines) lines.push(extra)
  }
  const bad = Math.max(badLines, Math.round((lines.length - 1) * badRatio))
  for (let i = 0; i < bad; i += 1) lines.push('{坏行 not json')
  const name = logName || `session.v${version}.jsonl${compressed ? '.zstd' : ''}`
  const body = `${lines.join('\n')}\n`
  if (compressed) {
    const chunks = []
    const per = Math.max(1, Math.ceil(body.length / Math.max(1, frames)))
    for (let i = 0; i < body.length; i += per) chunks.push(zlib.zstdCompressSync(Buffer.from(body.slice(i, i + per), 'utf8')))
    fs.writeFileSync(path.join(dir, name), Buffer.concat(chunks))
  } else {
    fs.writeFileSync(path.join(dir, name), body, 'utf8')
  }
  return { entryId, dir, logName: name, sessionId }
}

const digestInto = (root) => (sid, opts) => digestSession(root, sid, null, opts)
const noSleep = { stabilitySleepMs: 0 }

async function main() {
  // ==================== 段编码（T8 的一部分） ====================
  await eq('T8-b Sec 编码逐字镜像：安全字符原样', encodeSessionSegment('session-abc_1.2'), 'session-abc_1.2')
  await eq('T8-b 整段 . / ..', [encodeSessionSegment('.'), encodeSessionSegment('..')], ['~002E', '~002E~002E'])
  await eq('T8-b 字面 ~ 与中文按 UTF-16 码元转义', encodeSessionSegment('a~b c'), 'a~007Eb~0020c')
  await eq('T8-b 中文目录名往返', decodeSessionSegment(encodeSessionSegment('TGS（公开）')), 'TGS（公开）')
  await ok('T8-b 空串抛', (() => { try { encodeSessionSegment('') ; return false } catch { return true } })())
  await ok('T8-b 一字节": 小写十六进制不解（对齐宿主口径）', decodeSessionSegment('~002e') === '~002e')
  await eq('T8-b 含 ~ 的 id 往返', decodeSessionSegment(encodeSessionSegment('a~b c~002E')), 'a~b c~002E')

  // ==================== T1 明文日志：正常 digest ====================
  const H1 = newHome('t1')
  const e1 = makeEntry(H1.dshHome)
  const r1 = await digestTrashEntry({ root: H1.root, dshHome: H1.dshHome, sessionId: e1.sessionId, config: GATE_OFF, digest: digestInto(H1.root), ...noSleep })
  await ok('T1-a digest 成功且有 episode', r1 && !r1.skipped && r1.episode && r1.episode.id, JSON.stringify(r1?.reason))
  const p1 = runtimePaths(H1.root)
  const rows1 = readJsonl(p1.manifestFile)
  await eq('T1-b manifest 1 行且 source=trash', [rows1.length, rows1[0].source], [1, 'trash'])
  await eq('T1-b trashEntryId 落行', rows1[0].trashEntryId, e1.entryId)
  const md1 = path.join(p1.sessionsDir, `${rows1[0].id}.md`)
  const md1Text = fs.readFileSync(md1, 'utf8')
  await ok('T1-c md 存在且不含 archivedAt', md1Text.includes('- createdAt: ') && !md1Text.includes('- archivedAt: '), md1Text.slice(0, 160))
  await eq('T1-d trash-index 记 done', readTrashIndex(H1.root).entries[e1.entryId].status, 'done')

  // ==================== T2 同一 entryId 再扫：不动任何字节 ====================
  const md1Stat = fs.statSync(md1)
  const r2 = await digestTrashEntry({ root: H1.root, dshHome: H1.dshHome, sessionId: e1.sessionId, config: GATE_OFF, digest: digestInto(H1.root), ...noSleep })
  await eq('T2-a 第二次 already-archived', [r2.skipped, r2.reason], [true, 'already-archived'])
  await eq('T2-b md 内容与 mtime 均不变', [fs.readFileSync(md1, 'utf8') === md1Text, fs.statSync(md1).mtimeMs === md1Stat.mtimeMs], [true, true])
  await eq('T2-c manifest 仍 1 行', readJsonl(p1.manifestFile).length, 1)

  // ==================== T3 同 sessionId、新 entryId（restore → 再移入） ====================
  const e3 = makeEntry(H1.dshHome, { sessionId: e1.sessionId })
  const r3 = await digestTrashEntry({ root: H1.root, dshHome: H1.dshHome, sessionId: e1.sessionId, config: GATE_OFF, digest: digestInto(H1.root), ...noSleep })
  await eq('T3-a 新 entryId 也 already-archived', [r3.skipped, r3.reason], [true, 'already-archived'])
  await eq('T3-b manifest 仍 1 行、md 仍不变', [readJsonl(p1.manifestFile).length, fs.readFileSync(md1, 'utf8') === md1Text], [1, true])
  await ok('T3-c 新 entryId 未产生第二条 md', fs.readdirSync(p1.sessionsDir).length === 1, String(fs.readdirSync(p1.sessionsDir)))

  // ==================== T4 purge：md 仍在，index 标 gone ====================
  fs.rmSync(e3.dir, { recursive: true, force: true })
  const sched4 = { enqueue() {} }
  const scan4 = scanTrashOnce({ root: H1.root, scheduler: sched4, logger: log, config: GATE_OFF })
  await eq('T4-a purge 后标 gone', readTrashIndex(H1.root).entries[e3.entryId].status, 'gone')
  await ok('T4-b md 仍在', fs.existsSync(md1))
  await ok('T4-c gone 计数进扫描结果', scan4.gone >= 0 && readTrashIndex(H1.root).entries[e3.entryId].status === 'gone')

  // ==================== T5 .zstd 多帧 ====================
  const H5 = newHome('t5')
  const e5 = makeEntry(H5.dshHome, { compressed: true, frames: 2, sessionId: 'session-zstd-1' })
  const read5 = readTrashSession(H5.dshHome, e5.entryId)
  await ok('T5-a 多帧解压成功', read5.ok, JSON.stringify(read5))
  await eq('T5-b 事件数与明文一致', read5.ok ? read5.snapshot.events.length : -1, events().length)
  const r5 = await digestTrashEntry({ root: H5.root, dshHome: H5.dshHome, sessionId: e5.sessionId, config: GATE_OFF, digest: digestInto(H5.root), ...noSleep })
  await ok('T5-c 压缩日志能 digest', r5 && !r5.skipped, JSON.stringify(r5?.reason))

  // ==================== T6 identity-mismatch ====================
  const H6 = newHome('t6')
  const e6 = makeEntry(H6.dshHome, { headerId: 'session-someone-else', sessionId: 'session-identity-1' })
  const read6 = readTrashSession(H6.dshHome, e6.entryId)
  await eq('T6-a 读者报 identity-mismatch', [read6.ok, read6.reason], [false, 'identity-mismatch'])
  const r6 = await digestTrashEntry({ root: H6.root, dshHome: H6.dshHome, sessionId: e6.sessionId, config: GATE_OFF, digest: digestInto(H6.root), ...noSleep })
  await eq('T6-b 不写 manifest', [r6.skipped, r6.reason, readJsonl(runtimePaths(H6.root).manifestFile).length], [true, 'identity-mismatch', 0])

  // ==================== T7 空会话 ====================
  const H7 = newHome('t7')
  const e7 = makeEntry(H7.dshHome, { headerOnly: true, sessionId: 'session-empty-1' })
  const r7 = await digestTrashEntry({ root: H7.root, dshHome: H7.dshHome, sessionId: e7.sessionId, config: GATE_OFF, digest: digestInto(H7.root), ...noSleep })
  await eq('T7 空会话 empty-session', [r7.skipped, r7.reason], [true, 'empty-session'])

  // ==================== T8 中文 / ~ 目录名与 sessionId ====================
  const H8 = newHome('t8')
  const weird = 'TGS（公开）~x'
  const e8 = makeEntry(H8.dshHome, { sessionId: weird, evts: events('把 TGS（公开）这个项目的归档路径处理好，含 ~ 与中文') })
  const parsed8 = parseEntryId(e8.entryId)
  await eq('T8-a entryId 解回原 sessionId', decodeSessionSegment(parsed8.segment), weird)
  const r8 = await digestTrashEntry({ root: H8.root, dshHome: H8.dshHome, sessionId: weird, config: GATE_OFF, digest: digestInto(H8.root), ...noSleep })
  await ok('T8-c 中文 id 能归档', r8 && !r8.skipped, JSON.stringify(r8?.reason))

  // ==================== T9 too-large（stat 先行，不读内容） ====================
  const H9 = newHome('t9')
  const e9 = makeEntry(H9.dshHome, { sessionId: 'session-big-1' })
  const located9 = locateTrashLog(H9.dshHome, e9.entryId, { maxLogBytes: 16 })
  await eq('T9-a locate 就报 too-large', [located9.ok, located9.reason], [false, 'too-large'])
  const r9 = await digestTrashEntry({ root: H9.root, dshHome: H9.dshHome, sessionId: e9.sessionId, config: { archive: { ...GATE_OFF.archive, trashMaxLogBytes: 1048576 } }, digest: digestInto(H9.root), ...noSleep })
  await ok('T9-b 配置下限内正常（不因小配置误拒）', !r9.skipped || r9.reason !== 'too-large', JSON.stringify(r9?.reason))
  const H9b = newHome('t9b')
  const e9b = makeEntry(H9b.dshHome, { sessionId: 'session-big-2' })
  const r9b = await digestTrashEntry({ root: H9b.root, dshHome: H9b.dshHome, sessionId: e9b.sessionId, config: { archive: { valueGate: false, trashMaxLogBytes: 1048576 } }, digest: digestInto(H9b.root), ...noSleep })
  await ok('T9-c 小日志不被拒', !r9b.skipped, JSON.stringify(r9b?.reason))

  // ==================== T10 坏行口径 ====================
  const H10 = newHome('t10')
  const e10 = makeEntry(H10.dshHome, { sessionId: 'session-bad-30', badRatio: 0.3 })
  const read10 = readTrashSession(H10.dshHome, e10.entryId)
  await ok('T10-a 坏行 30% 仍可读', read10.ok && read10.badLines > 0, JSON.stringify(read10))
  const e10b = makeEntry(H10.dshHome, { sessionId: 'session-bad-80', headerOnly: true, badLines: 10 })
  const read10b = readTrashSession(H10.dshHome, e10b.entryId)
  await eq('T10-b 坏行 >50% → corrupt-log', [read10b.ok, read10b.reason], [false, 'corrupt-log'])

  // ==================== T11 版本闸 ====================
  const H11 = newHome('t11')
  const e11 = makeEntry(H11.dshHome, { version: 5, sessionId: 'session-v5-1' })
  const read11 = readTrashSession(H11.dshHome, e11.entryId)
  await eq('T11 version>4 → unsupported-log-version', [read11.ok, read11.reason], [false, 'unsupported-log-version'])

  // ==================== T12 watch 退化（注入会抛的 fs.watch） ====================
  const H12 = newHome('t12')
  fs.mkdirSync(trashRootOf(H12.dshHome), { recursive: true })
  const throwingFs = { existsSync: () => true, watch: () => { const e = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e } }
  const w12 = startTrashWatcher({ root: H12.root, scheduler: { enqueue() {} }, logger: log, config: { archive: { ...GATE_OFF.archive, trashScanIntervalMs: 0 } }, fsImpl: throwingFs, startupDelayMs: 0 })
  await ok('T12-a 不抛给宿主', true)
  await new Promise((r) => setTimeout(r, 60))
  await eq('T12-b 退化纯轮询', w12.stats.watchDegraded, true)
  w12.stop()

  // ==================== T13 trashDailyMax ====================
  const H13 = newHome('t13')
  makeEntry(H13.dshHome, { sessionId: 'session-daily-1' })
  makeEntry(H13.dshHome, { sessionId: 'session-daily-2' })
  const enq13 = []
  const scan13 = scanTrashOnce({ root: H13.root, scheduler: { enqueue: (sid, reason, kind) => enq13.push([sid, reason, kind]) }, logger: log, config: { archive: { valueGate: false, trashDailyMax: 1 } } })
  await eq('T13-a 只入队 1 条', enq13.length, 1)
  await eq('T13-b 另一条记 trashDailyMax', scan13.skipped, 1)
  await ok('T13-c 记账落在 index', Object.values(readTrashIndex(H13.root).entries).some((r) => r.reason === 'trashDailyMax'))

  // ==================== T15 delegation 闸 ====================
  const H15 = newHome('t15')
  const e15 = makeEntry(H15.dshHome, { sessionId: 'session-sub-1' })
  // 改写 header 的 delegationDepth
  const log15 = path.join(e15.dir, e15.logName)
  const lines15 = fs.readFileSync(log15, 'utf8').split('\n').filter(Boolean)
  lines15[0] = JSON.stringify({ ...JSON.parse(lines15[0]), delegationDepth: 1 })
  fs.writeFileSync(log15, `${lines15.join('\n')}\n`, 'utf8')
  const r15 = await digestTrashEntry({ root: H15.root, dshHome: H15.dshHome, sessionId: e15.sessionId, config: { archive: { valueGate: false, trashSkipDelegation: true } }, digest: digestInto(H15.root), ...noSleep })
  await eq('T15-a delegation 跳过', [r15.skipped, r15.reason], [true, 'delegation'])

  // ==================== 越界保护：单轮条目上限 ====================
  const H16 = newHome('t16')
  for (let i = 0; i < 3; i += 1) makeEntry(H16.dshHome, { sessionId: `session-cap-${i}` })
  const enq16 = []
  scanTrashOnce({ root: H16.root, scheduler: { enqueue: (sid) => enq16.push(sid) }, logger: log, config: { archive: { valueGate: false, trashMaxEntriesPerScan: 1 } } })
  await eq('CAP-a trashMaxEntriesPerScan 生效', enq16.length, 1)

  // ==================== 回收站根不存在：静默 no-op ====================
  const H17 = newHome('t17')
  const scan17 = scanTrashOnce({ root: H17.root, scheduler: { enqueue() { throw new Error('不该入队') } }, logger: log, config: GATE_OFF })
  await eq('NOOP-a 空回收站不 panic', [scan17.scanned, scan17.enqueued], [0, 0])
  await ok('NOOP-b 不创建 session-trash 目录', !fs.existsSync(trashRootOf(H17.dshHome)))
  const goneEntry = await digestTrashEntry({ root: H17.root, dshHome: H17.dshHome, sessionId: 'session-nope', config: GATE_OFF, digest: digestInto(H17.root), ...noSleep })
  await eq('NOOP-c 找不到条目 → gone', [goneEntry.skipped, goneEntry.reason], [true, 'gone'])

  // ==================== trashArchive=false：整条通道关闭 ====================
  const H18 = newHome('t18')
  makeEntry(H18.dshHome, { sessionId: 'session-off-1' })
  const scan18 = scanTrashOnce({ root: H18.root, scheduler: { enqueue() { throw new Error('不该入队') } }, logger: log, config: { archive: { trashArchive: false } } })
  await eq('OFF trashArchive=false → disabled', [scan18.reason, scan18.enqueued], ['disabled', 0])

  // ==================== resolveDshHome 不猜 ====================
  await eq('HOME-a basename 不是 memory → null', resolveDshHome('C:/x/.dsh/memories'), null)
  await eq('HOME-b 正常形状', resolveDshHome(path.join('C:', 'x', '.dsh', 'memory')), path.join('C:', 'x', '.dsh'))

  // ==================== scheduler kind='trash' 端到端 ====================
  const H19 = newHome('t19')
  const e19 = makeEntry(H19.dshHome, { sessionId: 'session-sched-1' })
  const scheduler19 = new ArchiveScheduler({
    root: H19.root,
    logger: log,
    build: async () => ({ skipped: true, reason: 'unused' }),
    buildTrash: async (sid) => digestTrashEntry({ root: H19.root, dshHome: H19.dshHome, sessionId: sid, config: GATE_OFF, digest: digestInto(H19.root), ...noSleep })
  })
  scheduler19.enqueue(e19.sessionId, 'trash', 'trash')
  const drained = await scheduler19.drain()
  await eq('SCHED-a trash job 被处理 1 次', drained.processed, 1)
  await eq('SCHED-b manifest 1 行', readJsonl(runtimePaths(H19.root).manifestFile).length, 1)
  await eq('SCHED-c job 文件已出队', fs.readdirSync(runtimePaths(H19.root).jobsDir).filter((f) => f.endsWith('.json')).length, 0)

  // 二次 drain：jobs 目录已空，不重复 digest
  const drained2 = await scheduler19.drain()
  await eq('SCHED-d 二次 drain 不重复', [drained2.processed, readJsonl(runtimePaths(H19.root).manifestFile).length], [0, 1])

  // ==================== T14 双进程并发 drain（租约） ====================
  const H20 = newHome('t20')
  const p20 = runtimePaths(H20.root)
  fs.mkdirSync(p20.jobsDir, { recursive: true })
  fs.writeFileSync(path.join(p20.jobsDir, 'session-race-1.trash.json'), JSON.stringify({
    sessionId: 'session-race-1', kind: 'trash', reason: 'trash', discoveredAt: now(), attempts: 0, nextRetryAt: 0, lastError: null
  }), 'utf8')
  let calls = 0
  const mkSched = () => new ArchiveScheduler({
    root: H20.root,
    logger: log,
    build: async () => ({}),
    buildTrash: async () => { calls += 1; await new Promise((r) => setTimeout(r, 30)); return { episode: { id: 'x' } } }
  })
  await Promise.all([mkSched().drain(), mkSched().drain()])
  await eq('T14-a 租约生效：只执行一次', calls, 1)

  // ==================== trash-index 终态 + 统计形状 ====================
  const idx19 = readTrashIndex(H19.root)
  await ok('IDX-a done 是终态', isTerminalEntry(idx19.entries[e19.entryId]) === true)
  await ok('IDX-b pending 不是终态', isTerminalEntry({ status: 'pending' }) === false)
  await ok('IDX-c countDigestedToday 计到 done', countDigestedToday(idx19) >= 1)
  const stats19 = trashStats(H19.root)
  await eq('STATS-a 六字段形状', Object.keys(stats19).sort(), ['digested', 'enabled', 'gone', 'lastScanAt', 'skipped', 'watchDegraded'].sort())
  await ok('STATS-b digested>=1', stats19.digested >= 1, JSON.stringify(stats19))

  // ==================== 稳定性检查：日志还在长 → 重新入队 ====================
  const H21 = newHome('t21')
  const e21 = makeEntry(H21.dshHome, { sessionId: 'session-growing-1' })
  const log21 = path.join(e21.dir, e21.logName)
  // 伪造"第二次 stat 时变大了"：在 300ms 窗口里追加一行
  const grow = setTimeout(() => { try { fs.appendFileSync(log21, `${JSON.stringify({ type: 'tool/result', seq: 99, time: now(), data: {} })}\n`) } catch { /* ignore */ } }, 150)
  let threw = null
  try {
    await digestTrashEntry({ root: H21.root, dshHome: H21.dshHome, sessionId: e21.sessionId, config: GATE_OFF, digest: digestInto(H21.root), stabilitySleepMs: 600 })
  } catch (err) { threw = err }
  clearTimeout(grow)
  await ok('STAB-a 大小变化 → 抛给 scheduler 重试', threw && /unstable/.test(String(threw.message)), String(threw?.message))
  await eq('STAB-b 未写 manifest', readJsonl(runtimePaths(H21.root).manifestFile).length, 0)

  // ==================== T23 两级 watch：回收站根缺失时改 watch 父目录（自愈） ====================
  // 现场缺陷复现：插件启动时 session-trash 还不存在 → 旧代码 attachWatch 直接 return，
  // 之后目录出现 + 条目搬入都收不到事件，只能等 10 分钟周期兜底。
  const H23 = newHome('t23')
  const enq23 = []
  const w23 = startTrashWatcher({
    root: H23.root,
    scheduler: { enqueue: (sid, reason, kind) => enq23.push([sid, reason, kind]) },
    logger: log,
    config: { archive: { ...GATE_OFF.archive, trashScanIntervalMs: 0 } },
    startupDelayMs: 0
  })
  await new Promise((r) => setTimeout(r, 120))
  await ok('T23-a 启动后不创建回收站根', !fs.existsSync(trashRootOf(H23.dshHome)))
  await eq('T23-b 根缺失=正常态：不降级 + reason=trash-root-missing + 已挂父目录',
    [w23.stats.watchDegraded, w23.stats.watchReason, w23.stats.watchTarget, w23.stats.watchActive],
    [false, 'trash-root-missing', 'parent', true])

  // 父目录是会话活动热区：别的文件名必须被过滤掉（否则每 300ms 一次扫描 + 无条件重写 index）
  const scansBefore23 = w23.stats.scans
  const lastScanBefore23 = w23.stats.lastScanAt
  for (let i = 0; i < 3; i += 1) {
    fs.writeFileSync(path.join(H23.dshHome, `sessions-live-${i}.jsonl`), '{"type":"session"}\n', 'utf8')
    await new Promise((r) => setTimeout(r, 60))
  }
  await new Promise((r) => setTimeout(r, 600)) // 远超 debounce 300ms
  await eq('T23-c 父目录其它文件名不触发扫描', [w23.stats.scans, w23.stats.lastScanAt], [scansBefore23, lastScanBefore23])

  // 回收站根出现（条目同时搬入）→ 必须自动切到子目录并立刻扫一次，无需等周期
  const e23 = makeEntry(H23.dshHome, { sessionId: 'session-watch-1' })
  await new Promise((r) => setTimeout(r, 900))
  await ok('T23-d 根出现即切到子目录 watch', w23.stats.watchTarget === 'root' && w23.stats.watchActive === true,
    JSON.stringify({ target: w23.stats.watchTarget, active: w23.stats.watchActive }))
  await eq('T23-e 切换后 reason 归 null（不再"根缺失"）', w23.stats.watchReason, null)
  await ok('T23-f 无需等周期就入队了该条', enq23.some(([sid]) => sid === e23.sessionId), JSON.stringify(enq23))
  await ok('T23-g index 记账 status=pending', readTrashIndex(H23.root).entries[e23.entryId]?.status === 'pending')
  await ok('T23-h 父目录事件没有造成额外扫描', w23.stats.scans === scansBefore23 + 1, `${scansBefore23} → ${w23.stats.scans}`)

  // stop() 之后不得再有任何扫描（含新加的父目录 watcher 与 timer）
  w23.stop()
  const scansAtStop23 = w23.stats.scans
  await new Promise((r) => setTimeout(r, 700))
  await eq('T23-i stop 后无扫描 + watcher 已关', [w23.stats.scans, w23.stats.watchActive], [scansAtStop23, false])
  w23.stop()
  await ok('T23-j stop 幂等不抛', true)

  // watch 真报错（父目录在、挂不上）→ 仍算降级，reason=watch-error
  const H23b = newHome('t23b')
  const throwFs23 = {
    existsSync: (p) => fs.existsSync(p),
    watch: () => { const e = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e }
  }
  const w23b = startTrashWatcher({
    root: H23b.root,
    scheduler: { enqueue() {} },
    logger: log,
    config: { archive: { ...GATE_OFF.archive, trashScanIntervalMs: 0 } },
    fsImpl: throwFs23,
    startupDelayMs: 0
  })
  await new Promise((r) => setTimeout(r, 120))
  await eq('T23-k 真挂不上 = 降级 + reason=watch-error',
    [w23b.stats.watchDegraded, w23b.stats.watchReason, w23b.stats.watchActive], [true, 'watch-error', false])
  w23b.stop()

  // ==================== 汇总 ====================
  console.log('')
  if (failures.length) {
    console.log(`FAILURES (${failures.length}):`)
    for (const f of failures) console.log(` - ${f.name}: ${f.message}`)
    process.exitCode = 1
  } else {
    console.log(`ALL GREEN — ${passed} checks`)
  }
}

main().catch((err) => {
  console.error('SUITE CRASH:', err)
  process.exitCode = 1
})

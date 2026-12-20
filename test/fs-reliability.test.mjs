// t6 · fs.js 静默失败修复的可复现测试（P0）
// 契约（captain t6）：appendJsonl 换行守卫 / writeAtomic 失败必须可观测 / readJsonl 读失败可观测 /
//                     correctPreference 写失败返回 ok:false + E_WRITE_LOST / fsHealth() 形状。
// 运行：node test/fs-reliability.test.mjs（宿主内置 node.exe；路径自锚定，cwd 无关）
//
// 覆盖：
//   R-01 (a) 尾行缺 \n → appendJsonl 补守卫后 readJsonl 读回「旧 + 新」两行，appendGuards 递增
//   R-02 (b) 派生文件路径变成同名目录 → writeJsonlAtomic 返回 ok:false，degraded===true，错误进 errors
//   R-03 (c) correctPreference 派生写失败 → 返回 ok:false + error:'E_WRITE_LOST'（不是 ok:true）
//   R-04 (d) 坏行计数（malformedLines）与读失败计数（readFailures）
//   R-05 (e) append 失败（同名目录）→ 返回 ok:false + writeFailures 递增
//   R-06 (f) fsHealth() 形状固定 + errors 环形上限 20
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import {
  appendJsonl, readJsonl, readJsonlReport, writeJsonlAtomic, writeJsonAtomic, writeAtomic,
  fsHealth, runtimePaths, ensureLayout, setFsLogger, fsWarnTotal
} from '../lib/fs.js'
import { correctPreference } from '../lib/router.js'

// t13：把 fs 告警接到本地数组，既验证「不再静默」，又避免 stderr 噪声淹没测试输出
const warns = []
setFsLogger({ warn: (text) => { warns.push(String(text)) } })

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-fs-rel-'))
const ROOT = path.join(TMP, 'main')
ensureLayout(ROOT)
const P = runtimePaths(ROOT)

const results = []
let passed = 0
function test(name, fn) {
  try { fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}
const health = () => fsHealth()
const delta = (before, key) => health().counters[key] - before.counters[key]
const lastError = () => { const e = health().errors; return e[e.length - 1] }
function probeRoot(tag) {
  const r = path.join(TMP, tag)
  ensureLayout(r)
  return r
}
/** 把某个路径变成「同名目录」：读它必抛 EISDIR（Windows/macOS/Linux 一致），写它必失败。 */
function asDir(file) {
  fs.rmSync(file, { force: true, recursive: true })
  fs.mkdirSync(file)
}

// ── R-01 (a) 尾行缺 \n 的换行守卫 ────────────────────────────────────────────
test('R-01(a) 尾行缺 \\n → appendJsonl 补守卫，readJsonl 读回旧+新两行，appendGuards 递增', () => {
  const root = probeRoot('a')
  const p = runtimePaths(root)
  // 模拟「外部工具/崩溃」写下的尾行无 \n 的真相文件
  fs.writeFileSync(p.preferencesRawFile, JSON.stringify({ key: 'old', value: 'A' }), 'utf8')
  assert.equal(fs.readFileSync(p.preferencesRawFile, 'utf8').endsWith('\n'), false, '前置：尾行确实没有 \\n')

  const before = health()
  const res = appendJsonl(p.preferencesRawFile, { key: 'new', value: 'B' })
  assert.deepEqual(res, { ok: true }, `append 应成功，实际 ${JSON.stringify(res)}`)
  assert.equal(delta(before, 'appendGuards'), 1, 'appendGuards 应 +1')
  assert.equal(delta(before, 'writeFailures'), 0, '守卫不是失败，writeFailures 不应增加')
  assert.equal(lastError().op, 'append-guard', '应在 errors 里留一条 append-guard 事件')

  const rows = readJsonl(p.preferencesRawFile)
  assert.equal(rows.length, 2, `应读回两行（旧+新），实际 ${rows.length}：${fs.readFileSync(p.preferencesRawFile, 'utf8')}`)
  assert.deepEqual(rows.map((r) => r.key), ['old', 'new'])
  assert.deepEqual(rows[0], { key: 'old', value: 'A' }, '旧行内容不能被吃掉')
})

// ── R-02 (b) 派生文件路径变成同名目录 → 写失败可见 ───────────────────────────
test('R-02(b) preferences.jsonl 变成同名目录 → writeJsonlAtomic ok:false + degraded:true + 错误进 errors', () => {
  const root = probeRoot('b')
  const p = runtimePaths(root)
  assert.equal(writeJsonlAtomic(p.preferencesFile, [{ a: 1 }]).ok, true, '前置：正常路径写一次应成功')
  asDir(p.preferencesFile)

  const before = health()
  const res = writeJsonlAtomic(p.preferencesFile, [{ a: 2 }])
  assert.equal(res.ok, false, `派生写应失败并返回 ok:false，实际 ${JSON.stringify(res)}`)
  assert.ok(res.error && res.error.code, 'error 应带 code（便于 /state 判别）')
  assert.equal(res.fallback, undefined, '回退也失败时不能自称 fallback 成功')
  assert.equal(delta(before, 'writeFailures'), 1, 'writeFailures 应 +1')
  assert.equal(health().degraded, true, 'degraded 应为 true')
  const e = lastError()
  assert.equal(e.op, 'write-fallback', '错误 op 应为 write-fallback')
  assert.ok(e.file.endsWith('preferences.jsonl'), `错误应记文件名，实际 ${e.file}`)
  assert.ok(/^20\d\d-/.test(e.at), 'at 应为 ISO 时间（nowIso）')
})

// ── R-03 (c) correctPreference 派生写失败 → 不许报 ok:true ───────────────────
test('R-03(c) correctPreference 派生写失败 → ok:false + E_WRITE_LOST（不得谎报成功）', () => {
  const root = probeRoot('c')
  const p = runtimePaths(root)
  asDir(p.preferencesFile) // 派生表位置被目录占住
  const before = health()
  const res = correctPreference(root, { key: '包管理器', value: 'pnpm', triggers: ['pnpm'] })
  assert.equal(res.ok, false, `写失败不得返回 ok:true，实际 ${JSON.stringify(res).slice(0, 200)}`)
  assert.equal(res.error, 'E_WRITE_LOST')
  assert.equal(res.detail && res.detail.op, 'write-derived')
  assert.ok(delta(before, 'writeFailures') >= 1, '应计入 writeFailures')
  // 真相（raw）其实已经写进去了 —— 这正是必须让调用方看见的原因
  assert.equal(readJsonl(p.preferencesRawFile).length, 1, 'raw 真相行已落盘，但派生失败 → 调用方必须知道')

  // 恢复后重试应回到 ok:true（证明只是失败可见，不是把正常路径弄坏了）
  fs.rmSync(p.preferencesFile, { recursive: true, force: true })
  const ok = correctPreference(root, { key: '包管理器', value: 'pnpm', triggers: ['pnpm'] })
  assert.equal(ok.ok, true, `恢复后应成功，实际 ${JSON.stringify(ok).slice(0, 200)}`)
  assert.equal(ok.kind, 'pref')
  assert.ok(ok.count >= 1)
})

// ── R-04 (d) 坏行计数 + 读失败计数 ──────────────────────────────────────────
test('R-04(d) 坏行只计数不抛（malformedLines），读失败记 readFailures 并返回空数组', () => {
  const root = probeRoot('d')
  const p = runtimePaths(root)
  fs.writeFileSync(p.preferencesRawFile, '{"ok":1}\n不是JSON\n\n{"ok":2}\n', 'utf8')
  const before = health()
  const rows = readJsonl(p.preferencesRawFile)
  assert.equal(rows.length, 2, '好行仍要读回来（宽容口径不变）')
  assert.equal(delta(before, 'malformedLines'), 1, '坏行应计 1 条')
  assert.equal(delta(before, 'readFailures'), 0, '坏行不是读失败')

  asDir(p.preferencesRawFile)
  const b2 = health()
  assert.deepEqual(readJsonl(p.preferencesRawFile), [], '读失败仍返回空数组（形状不变）')
  assert.equal(delta(b2, 'readFailures'), 1, 'readFailures 应 +1')
  assert.equal(health().degraded, true)
  const e = lastError()
  assert.equal(e.op, 'read-jsonl')
  assert.ok(/preferences\.raw\.jsonl$/.test(e.file), `错误应记文件名，实际 ${e.file}`)
})

// ── R-05 (e) append 失败（同名目录）─────────────────────────────────────────
test('R-05(e) appendJsonl 目标变成同名目录 → ok:false + writeFailures 递增', () => {
  const root = probeRoot('e')
  const p = runtimePaths(root)
  asDir(p.preferencesRawFile)
  const before = health()
  const res = appendJsonl(p.preferencesRawFile, { key: 'x', value: 'y' })
  assert.equal(res.ok, false, `append 应失败并返回 ok:false，实际 ${JSON.stringify(res)}`)
  assert.ok(res.error && res.error.code)
  assert.equal(delta(before, 'writeFailures'), 1, 'writeFailures 应 +1')
  assert.equal(health().degraded, true)
})

// ── R-06 (f) fsHealth 形状 + 环形上限 ───────────────────────────────────────
test('R-06(f) fsHealth() 形状固定、errors 只保留最近 20 条', () => {
  const root = probeRoot('f')
  const p = runtimePaths(root)
  asDir(p.preferencesFile)
  for (let i = 0; i < 25; i += 1) writeJsonAtomic(p.preferencesFile, { i })
  const h = health()
  assert.deepEqual(Object.keys(h).sort(), ['counters', 'degraded', 'errors'])
  assert.deepEqual(Object.keys(h.counters).sort(), ['appendGuards', 'malformedLines', 'readFailures', 'writeFailures'])
  assert.equal(typeof h.degraded, 'boolean')
  assert.equal(h.errors.length, 20, `errors 环形上限应为 20，实际 ${h.errors.length}`)
  for (const e of h.errors) {
    assert.deepEqual(Object.keys(e).sort(), ['at', 'file', 'message', 'op'], `error 项形状不对：${JSON.stringify(e)}`)
    assert.equal(typeof e.at, 'string')
    assert.equal(typeof e.message, 'string')
  }
  assert.equal(h.counters.writeFailures >= 25, true, `writeFailures 应累积（实际 ${h.counters.writeFailures}）`)
  // 取的是副本：改返回值不能污染内部状态
  h.counters.writeFailures = 0
  h.errors.length = 0
  assert.equal(health().counters.writeFailures >= 25, true, 'counters 应是副本，外部改不动')
  assert.equal(health().errors.length, 20, 'errors 应是副本，外部改不动')
})

// ── R-07 (g) 读失败可观测：readJsonlReport 带回 readError，且经 logger 发一条 warn ──
test('R-07(g) 读失败可观测：readJsonlReport 返回 readError + 发 warn，readJsonl 形状不变仍返回 []', () => {
  const root = probeRoot('g')
  const p = runtimePaths(root)
  fs.writeFileSync(p.preferencesRawFile, '{}\n', 'utf8')
  asDir(p.preferencesRawFile) // 读它必抛 EISDIR
  const before = health()
  const warns0 = warns.length
  const rep = readJsonlReport(p.preferencesRawFile)
  assert.deepEqual(rep.rows, [], '读失败应按空数据返回')
  assert.equal(rep.readError && rep.readError.code, 'EISDIR', `readError 应带 code，实际 ${JSON.stringify(rep.readError)}`)
  assert.equal(typeof rep.readError.message, 'string')
  assert.equal(delta(before, 'readFailures'), 1, 'readFailures 应 +1')
  assert.equal(warns.length, warns0 + 1, '应经 logger 发出恰好 1 条 warn（不静默）')
  assert.match(warns[warns.length - 1], /read-jsonl/, `warn 文本应含 op：${warns[warns.length - 1]}`)
  assert.equal(fsWarnTotal() >= 1, true, 'fsWarnTotal 应累计告警数（诊断用）')
  assert.deepEqual(readJsonl(p.preferencesRawFile), [], 'readJsonl 契约不变：仍是数组')
})

// ── R-08 (h) 坏 JSON 行：计数 + warn，但不挤占 errors 环 ─────────────────────
test('R-08(h) 坏行计入 malformedLines 并发 warn，errors 环不被坏行塞满（只记账不报错）', () => {
  const root = probeRoot('h')
  const p = runtimePaths(root)
  fs.writeFileSync(p.manifestFile, '{"id":"a"}\n#garbage\n{"id":"b"}\n\n', 'utf8')
  const before = health()
  const errors0 = health().errors.length
  const warns0 = warns.length
  const rep = readJsonlReport(p.manifestFile)
  assert.deepEqual(rep.rows.map((r) => r && r.id), ['a', 'b'], '好行照常解析，坏行跳过')
  assert.equal(rep.malformedLines, 1, '坏行数应为 1')
  assert.equal(delta(before, 'malformedLines'), 1, 'malformedLines 应 +1')
  assert.equal(health().errors.length, errors0, '坏行不该进 errors 环（否则把真错误挤出去）')
  assert.equal(warns.length, warns0 + 1, '坏行应发 1 条 warn')
  assert.match(warns[warns.length - 1], /malformed-lines/)
})

// ── R-09 (i) 严格模式：throwOnError 抛出机器可读错误，默认模式仍是 ok:false ──
test('R-09(i) writeAtomic throwOnError:true 抛 code/op/file 且审计仍记录；默认模式仍返回 ok:false', () => {
  const root = probeRoot('i')
  const p = runtimePaths(root)
  asDir(p.preferencesFile)
  const before = health()
  // 默认（既有契约）：不抛，返回 ok:false
  const dflt = writeAtomic(p.preferencesFile, 'x')
  assert.equal(dflt.ok, false, '默认模式不得抛错也不得谎报成功')
  // 严格模式：抛带机器可读字段的错误，方便调用方 fail-fast
  let thrown = null
  try { writeAtomic(p.preferencesFile, 'x', { throwOnError: true }) } catch (err) { thrown = err }
  assert.ok(thrown, 'throwOnError:true 必须抛出')
  assert.equal(thrown.op, 'write-fallback', `op 应是 write-fallback，实际 ${thrown.op}`)
  assert.equal(thrown.code, 'EISDIR', `code 应透传 errno，实际 ${thrown.code}`)
  assert.equal(thrown.file, p.preferencesFile)
  assert.match(String(thrown.message), /写入失败/)
  assert.equal(delta(before, 'writeFailures') >= 2, true, '抛错前也必须先记账（可观测）')
  assert.equal(health().degraded, true)
  // writeJsonAtomic 同样透传
  assert.throws(() => writeJsonAtomic(p.preferencesFile, { a: 1 }, { throwOnError: true }), /写入失败/)
})

// ── 收尾 ───────────────────────────────────────────────────────────────────
const failed = results.filter(([s]) => s === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  ← ${r[2]}` : ''}`)
console.log(`\nfs-reliability: ${passed}/${results.length} passed`)
fs.rmSync(TMP, { recursive: true, force: true })
if (failed.length) process.exit(1)

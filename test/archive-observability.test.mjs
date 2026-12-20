// dsh-memory-spark · 归档可观测性（t18）：能力抽取失败不再是静默 warn
// 运行：node test/archive-observability.test.mjs
//
// 这套测的是一条**静默失败链**（t13 复盘的那一半病因）：
//   会话归档了、md 在、manifest 行也在，只是这次没抽到能力 →
//   以前只有 console.warn + skipped++，统计面看不出"抽失败了多少次"。
//
// 钉住的四件事：
//   1) 计数只来自真实 catch / 写入失败分支（不按"没抽到能力"反推）；
//   2) 失败不阻断归档：md / manifest / index 照常产出，skipped 语义不变，不 throw；
//   3) 计数不污染记忆内容：不进 md、不进 manifest 行的业务字段；
//   4) 抽取出入口可注入（deps.extract），且短路口径不受影响（不重复累加）。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import {
  digestSession, episodeId,
  CAP_FAILURE_AUDIT, capabilityFailureAuditFile, capabilityFailureSummary,
  readCapabilityFailures, recordCapabilityFailure
} from '../lib/archive.js'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import { buildStats } from '../lib/stats.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-observe-'))
const layout = ensureLayout(tmp)
const p = runtimePaths(tmp)
const GATE_OFF = { config: { archive: { valueGate: false } } }
const now = () => new Date().toISOString()

// 一段"本该抽出能力"的会话（3 个 write → 1 个能力组）：
// 用它证明失败分支确实发生在"本来会成功"的路径上，而不是本来就没东西可抽。
function events() {
  const t = now()
  const w = (n) => ({
    type: 'tool/call',
    seq: n,
    time: t,
    data: {
      turn: 1,
      step: 1,
      callId: `w${n}`,
      name: 'write',
      arguments: JSON.stringify({
        file_path: `C:/p/lib/mod${n}.mjs`,
        // 每个模块写足 1KB 以上：v3.12 的密度闸会丢掉一次性小探针（<1024B），
        // 本套验证的是「真抽取成功」这条路径，所以夹具得跨过门槛。
        content: `export function fn${n}(x) { return x + ${n} }\nexport const k${n} = ${n}\n`
          + Array.from({ length: 40 }, (_, i) => `// 清洗规则 ${n}-${i}：去空白、归一字段、丢弃空行与重复行`).join('\n') + '\n'
      })
    }
  })
  return [
    { type: 'user/message', seq: 1, time: t, data: { role: 'user', content: [{ type: 'text', text: '帮我把解析逻辑抽成脚本，处理 csv 导出与字段清洗，并写清楚怎么用' }] } },
    w(2), w(3), w(4),
    { type: 'assistant/message', seq: 5, time: t, data: { message: { role: 'assistant', content: [{ type: 'text', text: '已经写好三个模块：导出、清洗、字段映射，用法是先 import 再调用 fn2/fn3。' }] } } }
  ]
}

function makeQuery(sidSuffix = '') {
  const counter = { reads: 0 }
  return {
    counter,
    sq: {
      readSession: async (id) => { counter.reads += 1; return { session: { id, cwd: 'C:/w' }, events: events() } }
    }
  }
}

/** 注入的抽取入口：抛错，模拟 cap 目录瞬时 EPERM。 */
function throwingExtract(code = null) {
  const calls = { n: 0 }
  const fn = () => {
    calls.n += 1
    const err = new Error('EPERM: operation not permitted, rename \'capabilities\\index.jsonl.tmp\'')
    if (code) err.code = code
    throw err
  }
  return { fn, calls }
}

// ---------- A1 注入抛错：归档不阻断，md/manifest/index 照常产出 ----------
const SID_A = 'sess-observe-a'
const throwA = throwingExtract()
const qA = makeQuery()
const rA = await digestSession(tmp, SID_A, qA.sq, { ...GATE_OFF, deps: { extract: throwA.fn } })
const mdA = path.join(p.sessionsDir, `${episodeId(SID_A)}.md`)

await check('A1-a 抽取抛错不影响归档：digest 不 throw、episode 有 id', () => {
  assert.equal(rA.skipped, undefined, JSON.stringify(rA?.reason))
  assert.equal(rA.episode.id, episodeId(SID_A))
})
await check('A1-b md 仍产出，且不把失败写进正文', () => {
  assert.ok(fs.existsSync(mdA), 'md 未产出 → 失败把归档拖垮了')
  const md = fs.readFileSync(mdA, 'utf8')
  assert.ok(md.includes('- createdAt: '), md.slice(0, 160))
  for (const bad of ['EPERM', 'capability-failures', 'failures']) {
    assert.ok(!md.includes(bad), `md 被污染：含 ${bad}`)
  }
})
await check('A1-c manifest 仍 1 行、index 仍 1 条、业务字段无失败痕迹', () => {
  const rows = readJsonl(p.manifestFile).filter((r) => r.sessionId === SID_A)
  assert.equal(rows.length, 1)
  const idx = readJsonl(p.indexFile).filter((r) => r.sessionId === SID_A)
  assert.equal(idx.length, 1)
  const keys = Object.keys(rows[0])
  for (const forbidden of ['failures', 'capabilityFailures', 'error']) {
    assert.ok(!keys.includes(forbidden), `manifest 行被塞了统计字段：${forbidden} → ${keys.join(',')}`)
  }
})
await check('A1-d 返回体 capabilities.failures=1 且保留 skipped 字段（语义不变）', () => {
  assert.equal(rA.capabilities.failures, 1, JSON.stringify(rA.capabilities))
  assert.equal(rA.capabilities.skipped, 0)
  assert.equal(typeof rA.capabilities.ids.length, 'number')
  assert.ok(String(rA.capabilities.error || '').includes('EPERM'), 'error 未随返回体透出')
})

// ---------- A2 审计行：真失败分支写的 ----------
const auditRows = readCapabilityFailures(tmp)
await check('A2-a 审计文件就在 archive/audit 下、命名稳定', () => {
  assert.equal(capabilityFailureAuditFile(tmp), path.join(p.auditDir, CAP_FAILURE_AUDIT))
  assert.ok(fs.existsSync(capabilityFailureAuditFile(tmp)))
})
await check('A2-b 恰 1 行，字段 ts/sessionId/code/phase/reason 齐', () => {
  assert.equal(auditRows.length, 1, JSON.stringify(auditRows))
  const row = auditRows[0]
  assert.equal(row.sessionId, SID_A)
  assert.equal(row.code, 'E_EXTRACT')
  assert.equal(row.phase, 'extract')
  assert.ok(row.reason.includes('EPERM'))
  assert.match(String(row.ts), /^\d{4}-\d{2}-\d{2}T/)
})

// ---------- A3 聚合口径 ----------
const sumA = capabilityFailureSummary(tmp, { days: 7 })
await check('A3-a 聚合：failures/today/lastCode/byPhase', () => {
  assert.equal(sumA.failures, 1)
  assert.equal(sumA.today, 1)
  assert.equal(sumA.windowFailures, 1)
  assert.equal(sumA.lastCode, 'E_EXTRACT')
  assert.equal(sumA.lastSessionId, SID_A)
  assert.deepEqual(sumA.byPhase, { extract: 1 })
  assert.deepEqual(sumA.byCode, { E_EXTRACT: 1 })
})

// ---------- A4 /stats 的 archive 段能读到（展示层不补算） ----------
await check('A4-a buildStats().archive.capabilityExtract.failures === 1', () => {
  const st = buildStats(tmp, {})
  assert.equal(st.archive.capabilityExtract.failures, 1, JSON.stringify(st.archive))
  assert.equal(st.archive.capabilityExtract.lastCode, 'E_EXTRACT')
  assert.equal(st.archive.capabilityExtract.windowDays, 7)
})
await check('A4-b 既有字段形状不变（只加不删）', () => {
  const st = buildStats(tmp, {})
  for (const key of ['ok', 'generatedAt', 'range', 'calls', 'days', 'recalls', 'misses', 'tools', 'savings', 'habits', 'valueGate']) {
    assert.ok(key in st, `/stats 丢了既有字段：${key}`)
  }
  assert.deepEqual(Object.keys(st.calls.byKind), ['recall', 'miss', 'tool'])
  assert.ok(st.savings && Array.isArray(st.savings.byCap))
})

// ---------- A5 后继成功抽取不误加 ----------
const SID_B = 'sess-observe-b'
const qB = makeQuery()
const rB = await digestSession(tmp, SID_B, qB.sq, GATE_OFF)
await check('A5-a 不注入时走真抽取，确实抽到能力（否则本套是空转）', () => {
  assert.ok(rB.capabilities.created >= 1, JSON.stringify(rB.capabilities))
  assert.equal(rB.capabilities.failures, 0, '成功路径不该记失败')
})
await check('A5-b 成功一次后总计数仍是 1（不误加、也不被清零）', () => {
  const s = capabilityFailureSummary(tmp, { days: 7 })
  assert.equal(s.failures, 1, JSON.stringify(s))
  assert.equal(buildStats(tmp, {}).archive.capabilityExtract.failures, 1)
})

// ---------- A6 短路：已归档会话不再累加 ----------
const qA2 = makeQuery()
const rA2 = await digestSession(tmp, SID_A, qA2.sq, { ...GATE_OFF, deps: { extract: throwingExtract().fn } })
await check('A6-a 已归档仍 already-archived 短路，且没有再调抽取', () => {
  assert.equal(rA2.reason, 'already-archived')
  assert.equal(qA2.counter.reads, 0, '短路前又读了会话日志')
})
await check('A6-b 短路不重复累加失败计数', () => {
  assert.equal(capabilityFailureSummary(tmp, { days: 7 }).failures, 1)
  assert.equal(readCapabilityFailures(tmp).length, 1)
})

// ---------- A7 错误码透传（EPERM 能被分桶，而不是一律 E_EXTRACT） ----------
const SID_C = 'sess-observe-c'
const qC = makeQuery()
await digestSession(tmp, SID_C, qC.sq, { ...GATE_OFF, deps: { extract: throwingExtract('EPERM').fn } })
await check('A7-a 注入带 code 的错误 → code 原样落审计并按 code 分桶', () => {
  const rows = readCapabilityFailures(tmp)
  assert.equal(rows.length, 2, JSON.stringify(rows))
  assert.equal(rows[1].code, 'EPERM')
  const s = capabilityFailureSummary(tmp, { days: 7 })
  assert.equal(s.failures, 2)
  assert.deepEqual(s.byCode, { E_EXTRACT: 1, EPERM: 1 })
  assert.equal(s.lastCode, 'EPERM')
})

// ---------- A8 计数旁路绝不抛 ----------
await check('A8-a audit 目录被占成文件时 recordCapabilityFailure 返回 false 不抛', () => {
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-observe-broken-'))
  fs.writeFileSync(path.join(broken, 'audit'), 'not a directory', 'utf8')
  let threw = false
  let ok = null
  try { ok = recordCapabilityFailure(broken, { sessionId: 'x', code: 'E_TEST', phase: 'write', reason: 'r' }) } catch { threw = true }
  assert.equal(threw, false, '统计旁路抛到了归档路径上')
  assert.equal(ok, false)
  assert.deepEqual(readCapabilityFailures(broken), [])
  assert.equal(buildStats(broken, {}).archive.capabilityExtract.failures, 0, '读不到时应 fail-open 成 0')
  fs.rmSync(broken, { recursive: true, force: true })
})

// ---------- A9 坏行容错 ----------
await check('A9-a 审计里混入坏行时只跳过坏行，不抛不虚增', () => {
  fs.appendFileSync(capabilityFailureAuditFile(tmp), 'not-json\n', 'utf8')
  const s = capabilityFailureSummary(tmp, { days: 7 })
  assert.equal(s.failures, 2, JSON.stringify(s))
  assert.equal(buildStats(tmp, {}).archive.capabilityExtract.failures, 2)
})

// ---------- 汇总 ----------
for (const [status, name, detail] of results) {
  if (status === 'FAIL') console.log(`FAIL ${name}\n     ${detail}`)
}
console.log(`\narchive-observability: ${passed}/${results.length} passed`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(passed === results.length ? 0 : 1)

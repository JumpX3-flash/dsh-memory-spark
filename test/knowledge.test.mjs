// dsh-memory-spark v3 领域知识自测（13-memory-package-spec §12：V32–V36 / U66–U68）
// 运行：node test/knowledge.test.mjs（Windows 下用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import {
  upsertKnowledge, closeKnowledge, rollbackKnowledge, deleteKnowledge, loadKnowledgeHead,
  readKnowledge, loadKnowledgeIndex, weightsMap
} from '../lib/knowledge.js'
import { searchMemories, readMemory } from '../lib/router.js'
import { registerMemoryTools } from '../lib/tools.js'
import { MemoryState } from '../lib/state.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-kn-test-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}
function base(sessionId = 's1') {
  return {
    domain: '金融', domainAliases: ['股市', '大盘'],
    problemClass: '股指方向预测', problemClassAliases: ['复盘'],
    title: '股指次日方向预测', intent: '预测下一交易日方向',
    triggers: ['预测走势', '股市', '方向'],
    method: { summary: '取三源事实→情绪打分→加权→输出方向', steps: [{ action: '抓新闻', tool: 'web' }], whenToUse: '预测方向', counterExamples: ['要精确点位'] },
    parameters: [
      { key: 'news', label: '新闻情绪', direction: 'up', weight: 0.28, min: 0.10, max: 0.45 },
      { key: 'mood', label: '市场情绪', direction: 'up', weight: 0.22, min: 0.05, max: 0.40 },
      { key: 'flow', label: '资金面', direction: 'up', weight: 0.20, min: 0.05, max: 0.35 },
      { key: 'policy', label: '政策', direction: 'down', weight: 0.15, min: 0.05, max: 0.35 },
      { key: 'momentum', label: '动量', direction: 'up', weight: 0.15, min: 0.05, max: 0.30 }
    ],
    normalized: true, evidence: [{ sessionId, kind: 'task' }]
  }
}
const auditOf = (root, id) => readJsonl(runtimePaths(root).knAuditFile).filter((a) => a && a.id === id)
const settle = (root, id, extra = {}) => closeKnowledge(root, {
  id, outcome: 'settled', sessionId: 's-set', predicted: '+0.6%', actual: '-0.3%', metric: 'direction',
  reflection: '复盘结论', ...extra
})

await test('V32 方向修正：down 参数在"高估"后权重上升且 Σ=1（e=1, α=0.2, share=1）', async () => {
  const root = newRoot('v32')
  const up = upsertKnowledge(root, base('s-v32'))
  assert.equal(up.ok, true)
  const r = settle(root, up.id, { sessionId: 's-v32', attribution: [{ key: 'policy', share: 1, note: '政策该调低但影响被低估' }] })
  assert.equal(r.ok, true)
  const head = loadKnowledgeHead(root, up.id)
  assert.equal(head.version, 2)
  const w = weightsMap(head)
  assert.ok(w.policy > 0.16 && w.policy < 0.19, `policy 归一化后应 ≈0.1748，实际 ${w.policy}`)
  const sum = Object.values(w).reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(sum - 1) < 1e-6, `Σ 应为 1，实际 ${sum}`)
  assert.equal(head.bias, 0)
  assert.ok(auditOf(root, up.id).some((a) => a.action === 'settle' && a.to === 2))
})

await test('V33 归因份额归一化：0.6/0.4 → 按比例分摊；未知 key 拒绝（E_NOT_FOUND）', async () => {
  const root = newRoot('v33')
  const up = upsertKnowledge(root, base('s-v33'))
  const r = settle(root, up.id, { sessionId: 's-v33', attribution: [{ key: 'news', share: 0.6, note: '新闻' }, { key: 'mood', share: 0.4, note: '情绪' }] })
  assert.equal(r.ok, true)
  const head = loadKnowledgeHead(root, up.id)
  const sum = Object.values(weightsMap(head)).reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(sum - 1) < 1e-6, `Σ 应为 1，实际 ${sum}`)
  const review = head.reviews.find((x) => x.kind === 'settlement')
  assert.deepEqual(review.attribution.map((a) => a.key).sort(), ['mood', 'news'])
  const bad = settle(root, up.id, { sessionId: 's-v33b', attribution: [{ key: 'no-such-key', share: 1, note: 'x' }] })
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'E_NOT_FOUND')
})

await test('V34 pending 不升版 + 同 sessionId 幂等', async () => {
  const root = newRoot('v34')
  const up = upsertKnowledge(root, base('s-v34'))
  const a = closeKnowledge(root, { id: up.id, outcome: 'pending', sessionId: 's-v34', predicted: '+0.6%' })
  const b = closeKnowledge(root, { id: up.id, outcome: 'pending', sessionId: 's-v34', predicted: '+0.6%' })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(b.idempotent, true)
  const head = loadKnowledgeHead(root, up.id)
  assert.equal(head.version, 1)
  assert.equal(head.stats.openReviews, 1)
})

await test('V35 单日升版上限：第 4 次 settled 拒绝，force+reason 放行（capDelta 在默认 α 下不可达，作安全网）', async () => {
  const root = newRoot('v35')
  const up = upsertKnowledge(root, base('s-v35'))
  for (let i = 0; i < 3; i++) {
    const r = settle(root, up.id, { sessionId: `s-v35-${i}`, attribution: [{ key: 'policy', share: 1, note: '政策' }] })
    assert.equal(r.ok, true, JSON.stringify(r))
  }
  const fourth = settle(root, up.id, { sessionId: 's-v35-3', attribution: [{ key: 'policy', share: 1, note: '政策' }] })
  assert.equal(fourth.ok, false)
  assert.equal(fourth.error, 'E_TOO_MANY_UPDATES')
  const forced = settle(root, up.id, { sessionId: 's-v35-4', attribution: [{ key: 'policy', share: 1, note: '政策' }], force: true, reason: '人工确认' })
  assert.equal(forced.ok, true)
  assert.ok(loadKnowledgeHead(root, up.id).version >= 4)
})

await test('V36 三连 miss 无归因 → frozen，且注入行带冻结提示', async () => {
  const root = newRoot('v36')
  const up = upsertKnowledge(root, base('s-v36'))
  for (let i = 0; i < 3; i++) {
    const r = settle(root, up.id, { sessionId: `s-v36-${i}`, attribution: [] })
    assert.equal(r.ok, true, JSON.stringify(r))
  }
  const head = loadKnowledgeHead(root, up.id)
  assert.equal(head.status, 'frozen')
  assert.ok(auditOf(root, up.id).some((a) => a.action === 'freeze'))
  assert.equal(loadKnowledgeIndex(root).find((r) => r.id === up.id).status, 'frozen')
  const hits = searchMemories(root, '预测走势 股市', {})
  const line = hits.text.split('\n').find((l) => l.includes(up.id)) || ''
  assert.ok(line.includes('已冻结'), `注入行应带冻结提示：${line}`)
})

await test('U66 注入：kn 段含 权重/待复盘/close 提示；knowledgeEnabled=false 时零注入', async () => {
  const root = newRoot('u66')
  const up = upsertKnowledge(root, base('s-u66'))
  closeKnowledge(root, { id: up.id, outcome: 'pending', sessionId: 's-u66', predicted: '+0.6%' })
  const hit = searchMemories(root, '今天股市走势预测走势', {})
  assert.ok(hit.text.includes('### 领域知识（方法与权重）'))
  assert.ok(hit.text.includes('权重：'))
  assert.ok(hit.text.includes('待复盘 1'))
    // D-02 定稿（t38）：注入文本只出现真实工具名 memory_knowledge(action="close")
    assert.ok(hit.text.includes(`memory_knowledge(action="close", id="${up.id}"`))
    assert.ok(!/memory_knowledge_close/.test(hit.text))
  const off = searchMemories(root, '今天股市走势预测走势', { knowledgeEnabled: false })
  assert.equal(off.hits.filter((h) => h.kind === 'kn').length, 0)
  const kindKn = searchMemories(root, '今天股市走势预测走势', {}).hits.filter((h) => h.kind === 'kn')
  assert.equal(kindKn.length, 1)
})

await test('U67 memory_read(kn)：返回 README（含版本历史）', async () => {
  const root = newRoot('u67')
  const up = upsertKnowledge(root, base('s-u67'))
  settle(root, up.id, { sessionId: 's-u67', attribution: [{ key: 'policy', share: 1, note: '政策' }] })
  const r = readMemory(root, up.id)
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'kn')
  assert.ok(r.content.includes('版本历史'))
  assert.ok(r.meta.versions.includes(1) && r.meta.versions.includes(2))
  const detail = readKnowledge(root, up.id)
  assert.equal(detail.ok, true)
  assert.equal(detail.knowledge.version, 2)
})

await test('U68 rollback 回滚到 v1 权重并写审计；delete 需 confirm', async () => {
  const root = newRoot('u68')
  const up = upsertKnowledge(root, base('s-u68'))
  const v1 = weightsMap(loadKnowledgeHead(root, up.id))
  settle(root, up.id, { sessionId: 's-u68', attribution: [{ key: 'policy', share: 1, note: '政策' }] })
  assert.notDeepEqual(weightsMap(loadKnowledgeHead(root, up.id)), v1)
  const rb = rollbackKnowledge(root, { id: up.id, toVersion: 1, reason: '误复盘' })
  assert.equal(rb.ok, true)
  assert.deepEqual(weightsMap(loadKnowledgeHead(root, up.id)), v1)
  assert.ok(auditOf(root, up.id).some((a) => a.action === 'rollback'))
  const bad = deleteKnowledge(root, { id: up.id, confirm: false })
  assert.equal(bad.ok, false)
  const del = deleteKnowledge(root, { id: up.id, confirm: true, reason: '测试' })
  assert.equal(del.ok, true)
  assert.equal(loadKnowledgeIndex(root).some((r) => r.id === up.id), false)
})

await test('索引行 ≤2048B 且包含权重摘要', async () => {
  const root = newRoot('idx')
  const input = base('s-idx')
  input.parameters = input.parameters.map((p) => ({ ...p, label: '超长标签'.repeat(30) }))
  const up = upsertKnowledge(root, input)
  assert.equal(up.ok, true)
  const lines = fs.readFileSync(runtimePaths(root).knowledgeIndexFile, 'utf8').split('\n').filter(Boolean)
  assert.ok(lines.length >= 1)
  for (const line of lines) assert.ok(Buffer.byteLength(line) <= 2048, `索引行过长 ${Buffer.byteLength(line)}`)
  const row = JSON.parse(lines[0])
  assert.ok(row.weightSummary.length > 0)
  assert.equal(row.id, up.id)
})

await test('校验：domain/problemClass 必填；窄区间归一化失败 → normalize-skipped 审计', async () => {
  const root = newRoot('val')
  const bad = upsertKnowledge(root, { domain: '', problemClass: '', title: 'x' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'E_BAD_REQUEST')
  const narrow = upsertKnowledge(root, {
    domain: 'd', problemClass: 'p', title: 't', triggers: ['zzz'],
    parameters: [
      { key: 'news', label: '新闻', direction: 'up', weight: 0.6, min: 0.55, max: 0.6 },
      { key: 'mood', label: '情绪', direction: 'down', weight: 0.6, min: 0.55, max: 0.6 }
    ],
    normalized: true
  })
  assert.equal(narrow.ok, true)
  assert.equal(loadKnowledgeHead(root, narrow.id).stats.normalizeFailed, 1)
  const r = settle(root, narrow.id, { sessionId: 's-val', attribution: [{ key: 'news', share: 1, note: '新闻' }] })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.normalizeFailed, true)
  assert.ok(auditOf(root, narrow.id).some((a) => a.action === 'normalize-skipped'))
})

// ---------------------------------------------------------------------------
// t38（F11-F2）：单因子权重上界 0.60 → 0.95。
// 旧口径在归一化之前校验，70/30 这种合法口径必然出现 0.70，直接被 E_SCHEMA 拒写。
await test('F11-F2：weight 0.70 可写（70/30 口径不再被误拒）、0.96 仍拒、0.01 仍低于下限', async () => {
  const root = newRoot('weightceil')
  const two = (newsW, moodW) => upsertKnowledge(root, {
    domain: '金融', problemClass: '股指方向预测', title: '权重上界', triggers: ['权重'],
    parameters: [
      { key: 'news', label: '新闻', direction: 'up', weight: newsW, min: 0.02, max: 0.95 },
      { key: 'mood', label: '情绪', direction: 'up', weight: moodW, min: 0.02, max: 0.95 }
    ],
    normalized: true
  })
  const ok70 = two(0.7, 0.3)
  assert.equal(ok70.ok, true, `0.70 应可写：${JSON.stringify(ok70)}`)
  assert.equal(loadKnowledgeHead(root, ok70.id).parameters[0].weight, 0.7)
  const tooHigh = two(0.96, 0.04)
  assert.equal(tooHigh.ok, false, '0.96 超上界须拒写')
  assert.equal(tooHigh.error, 'E_SCHEMA')
  const tooLow = two(0.01, 0.99)
  assert.equal(tooLow.ok, false, '0.01 低于下限须拒写')
})

// ---------------------------------------------------------------------------
// D-09（t26/attempt2）：direction='both' 必须可存储、不被静默改写；调权方向由 attribution.sign 决定
await test('D-09：direction=both 往返不被改写；sign 决定调权方向', async () => {
  const root = newRoot('both')
  const mk = (id) => upsertKnowledge(root, {
    id, domain: '测试', problemClass: id, title: id, triggers: [id],
    parameters: [{ key: 'policy', label: '政策', direction: 'both', weight: 0.5, min: 0.05, max: 0.95, step: 0.01 }],
    normalized: false
  })
  mk('kn-d09-pos'); mk('kn-d09-neg')
  assert.equal(loadKnowledgeHead(root, 'kn-d09-pos').parameters[0].direction, 'both')
  assert.equal(loadKnowledgeHead(root, 'kn-d09-neg').parameters[0].direction, 'both')

  const settleSign = (id, sign) => closeKnowledge(root, {
    id, outcome: 'settled', sessionId: `s-${sign}`, metric: 'custom', error: 0.5,
    actual: 'x', reflection: 'k', attribution: [{ key: 'policy', share: 1, sign }]
  })
  const pos = settleSign('kn-d09-pos', 1)
  const neg = settleSign('kn-d09-neg', -1)
  assert.equal(pos.ok, true, JSON.stringify(pos))
  assert.equal(neg.ok, true, JSON.stringify(neg))

  const wOf = (id) => loadKnowledgeHead(root, id).parameters[0].weight
  assert.ok(wOf('kn-d09-pos') < 0.5, `sign=1 should decrease, got ${wOf('kn-d09-pos')}`)
  assert.ok(wOf('kn-d09-neg') > 0.5, `sign=-1 should increase, got ${wOf('kn-d09-neg')}`)
})

// D-10（t26/attempt2）：工具 output.schema 必须覆盖 execute 实际返回的每个字段（宿主严格校验）
await test('D-10：memory_knowledge_close output.schema 覆盖实际返回字段', async () => {
  const root = newRoot('schema')
  const reg = {}
  const log = { info() {}, warn() {}, error() {}, debug() {} }
  const ctx = { tools: { register: (t) => { reg[t.name] = t; return () => {} } }, effect() {} }
  const dispose = registerMemoryTools(ctx, { root, config: { debug: false }, state: new MemoryState(root, log), logger: log })
  assert.ok(reg.memory_knowledge_close, 'memory_knowledge_close 未注册')

  upsertKnowledge(root, {
    id: 'kn-d10', domain: '测试', problemClass: 'kn-d10', title: 'd10', triggers: ['d10'],
    parameters: [{ key: 'policy', label: '政策', direction: 'both', weight: 0.5, min: 0.05, max: 0.95 }],
    normalized: false
  })
  const out = await reg.memory_knowledge_close.execute({
    id: 'kn-d10', outcome: 'settled', sessionId: 's-d10', metric: 'custom', error: 0.5,
    actual: 'x', reflection: 'd10', attribution: [{ key: 'policy', share: 1, sign: 1 }]
  })
  assert.equal(out.ok, true, JSON.stringify(out))
  const props = Object.keys(reg.memory_knowledge_close.output.schema.properties)
  const extra = Object.keys(out).filter((k) => out[k] !== undefined && !props.includes(k))
  assert.deepEqual(extra, [], `schema 未声明的返回字段：${extra.join(',')}`)
  dispose()
})

// ---------------------------------------------------------------------------
const failed = results.filter((r) => r[0] === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  — ${r[2]}` : ''}`)
console.log(`\nknowledge: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
if (failed.length) process.exit(1)

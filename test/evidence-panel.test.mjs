// v1.1.8 ③：面板要看得见「证据的代价」——两个诚实指标。
// 运行：node test/evidence-panel.test.mjs（Windows 下用宿主内置 node.exe）
//
// 守三件事：
//   ① 证据门槛拦掉的条数从 searchMemories 一路带出来（evidenceGate.gated），不是内部黑盒；
//   ② 显式查询（memory_search / 面板搜索）不产生 gate 统计噪音——它本来就不受门槛约束；
//   ③ 知识证据闭环按「有出处」与「有引文」两个口径分开数：溯源痕迹不能被算成引文。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic } from '../lib/fs.js'
import { searchMemories } from '../lib/router.js'
import { knowledgeEvidence } from '../lib/http.js'
import { upsertKnowledge, loadKnowledgeHead } from '../lib/knowledge.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-evpanel-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

function episode(patch = {}) {
  return {
    id: 'ep-a0000001',
    sessionId: `s-${patch.id || 'default'}`,
    title: '显卡显存排查',
    turns: 6,
    triggers: ['gpu'],
    tags: [],
    scope: 'global',
    summary: '需求：显存不够；结论：先看占用再降分辨率',
    archivedAt: '2026-12-10T00:00:00.000Z',
    ...patch
  }
}

function seedEpisodes() {
  const root = newRoot('ep')
  writeJsonlAtomic(runtimePaths(root).indexFile, [
    episode({ id: 'ep-double01', triggers: ['gpu'], title: '显卡显存排查', summary: '显存不够的先看占用' }),
    episode({ id: 'ep-single01', triggers: ['显存'], title: '显存那些事', summary: '显存相关的一段旧会话' }),
    episode({ id: 'ep-ascii001', triggers: ['gpu'], title: '显卡驱动安装', summary: '装驱动的步骤' })
  ])
  return root
}

function knInput(extra = {}) {
  return {
    domain: '插件工程',
    // id 由 problemClass 派生（kn-<problemClass>）：每条必须给不同的 problemClass，
    // 否则三次 upsert 会写进同一个条目，统计口径看起来「只数到一条」。
    problemClass: 'panel-probe',
    title: '面板要能看见证据',
    method: { summary: '一句话方法' },
    parameters: [
      { key: 'alpha', weight: 0.5, direction: 'up', min: 0, max: 1 },
      { key: 'beta', weight: 0.5, direction: 'down', min: 0, max: 1 }
    ],
    ...extra
  }
}

// ---------------------------------------------------------------- 门槛代价
await test('P01 门槛拦掉的条数从 searchMemories 带出来（candidates / gated 分离）', () => {
  const root = seedEpisodes()
  const res = searchMemories(root, 'gpu 显存 不够 怎么排查', { trackReuse: false })
  const gate = res.evidenceGate
  assert.ok(gate, '返回里必须有 evidenceGate')
  assert.equal(gate.candidates, 3, `三个候选都真命中，实际 ${JSON.stringify(gate)}`)
  assert.equal(gate.gated, 1, `只有 ep-single01 该被拦，实际 ${JSON.stringify(gate)}`)
})

await test('P02 关闭门槛（evidenceMinTokens=1）时 gated 归零，candidates 不变', () => {
  const root = seedEpisodes()
  const res = searchMemories(root, 'gpu 显存 不够 怎么排查', { trackReuse: false, evidenceMinTokens: 1 })
  assert.equal(res.evidenceGate.gated, 0)
  assert.equal(res.evidenceGate.candidates, 3)
})

await test('P03 显式查询不走门槛：gated 恒 0（面板搜索不能报「拦了 N 条」）', () => {
  const root = seedEpisodes()
  const res = searchMemories(root, 'gpu 显存 不够 怎么排查', { trackReuse: false, explicitSearch: true })
  assert.equal(res.evidenceGate.gated, 0)
  assert.equal(res.evidenceGate.candidates, 3, '候选仍照常统计，只是没被拦')
})

await test('P04 零候选时两个数都是 0（不伪造）', () => {
  const root = newRoot('empty')
  const res = searchMemories(root, '完全不相关的查询词', { trackReuse: false })
  assert.deepEqual(res.evidenceGate, { candidates: 0, gated: 0 })
})

// ---------------------------------------------------------------- 知识证据闭环
await test('P05 有出处 / 有引文 两个口径分开数，溯源痕迹不算引文', () => {
  const root = newRoot('kn')
  const withSession = upsertKnowledge(root, knInput({ problemClass: 'p-session', sessionId: 'session-aaa' }))
  assert.equal(withSession.ok, true, JSON.stringify(withSession))
  const withQuote = upsertKnowledge(root, knInput({
    title: '带原文引文的条目',
    problemClass: 'p-quote',
    evidence: [{ sessionId: 'session-bbb', quote: '原文摘录', kind: 'quote' }]
  }))
  assert.equal(withQuote.ok, true, JSON.stringify(withQuote))
  const naked = upsertKnowledge(root, knInput({ title: '裸条目没有任何证据', problemClass: 'p-naked', domain: '其他' }))
  assert.equal(naked.ok, true, JSON.stringify(naked))

  const ev = knowledgeEvidence(root)
  assert.equal(ev.total, 3, `三条都该计入，实际 ${JSON.stringify(ev)}`)
  assert.equal(ev.provenance, 2, `两条有 sessionId，实际 ${JSON.stringify(ev)}`)
  assert.equal(ev.quote, 1, `只有一条有原文引文（溯源痕迹不算），实际 ${JSON.stringify(ev)}`)

  // 交叉验证：upsert 补的溯源痕迹 quote 必须为空，否则 quote 口径会被灌水
  const head = loadKnowledgeHead(root, withSession.id)
  const trace = (head.evidence || []).filter((e) => e.kind === 'session')
  assert.ok(trace.length >= 1)
  assert.ok(!String(trace[0].quote || '').trim())
})

await test('P06 草稿与已删除条目不计入闭环分母', () => {
  const root = newRoot('kn-draft')
  const real = upsertKnowledge(root, knInput({ title: '正式条目', problemClass: 'p-real' }))
  assert.equal(real.ok, true, JSON.stringify(real))
  // 手工造一条 draft 与一条 deleted：直接改 head 的 status（只读统计不关心别的字段）
  const draft = upsertKnowledge(root, knInput({ title: '草稿条目', problemClass: 'p-draft', domain: '草稿域' }))
  const gone = upsertKnowledge(root, knInput({ title: '已删除条目', problemClass: 'p-gone', domain: '删除域' }))
  for (const [res, status] of [[draft, 'draft'], [gone, 'deleted']]) {
    const target = path.join(root, 'knowledge', res.id, 'knowledge.json')
    assert.equal(fs.existsSync(target), true, `找不到知识条目文件：${target}`)
    const rec = JSON.parse(fs.readFileSync(target, 'utf8'))
    rec.status = status
    fs.writeFileSync(target, JSON.stringify(rec, null, 2), 'utf8')
  }
  const ev = knowledgeEvidence(root)
  assert.equal(ev.total, 1, `只有正式条目进分母，实际 ${JSON.stringify(ev)}`)
})

const failed = results.filter((r) => r[0] === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  — ${r[2]}` : ''}`)
console.log(`\n${passed}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} failed:`)
  for (const f of failed) console.log(`  - ${f[1]}  — ${f[2]}`)
  process.exitCode = 1
}

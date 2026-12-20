// dsh-memory-spark P0-2 补链：手动 upsert 必须留下「这一版在哪个会话里写的」
// 运行：node test/knowledge-provenance.test.mjs（Windows 下用宿主内置 node.exe）
//
// 背景：2026-12-17 体检发现 14 条知识里 13 条零可追溯——audit/knowledge-versions.jsonl 的 manual 行
// sessionId 恒为 null，事后只能靠人回忆。这里钉住三件事：
//   ① audit 行带 sessionId；
//   ② 条目本身补一条 kind='session' 的溯源痕迹，且 quote 为空（不能把「有引文」统计灌水）；
//   ③ 重复 upsert 不重复补、不凭空造版本（幂等不被破坏）。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import { upsertKnowledge, loadKnowledgeHead } from '../lib/knowledge.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-knprov-test-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

const SID = 'session-11111111-2222-3333-4444-555555555555'

function input(extra = {}) {
  return {
    domain: '插件工程',
    problemClass: '溯源测试',
    title: '溯源痕迹必须落在条目里',
    method: { summary: '一句话方法' },
    parameters: [
      { key: 'alpha', weight: 0.5, direction: 'up', min: 0, max: 1 },
      { key: 'beta', weight: 0.5, direction: 'down', min: 0, max: 1 }
    ],
    sessionId: SID,
    ...extra
  }
}

await test('upsert 带 sessionId：audit 行记下会话，条目补 kind=session 的溯源痕迹', () => {
  const root = newRoot('basic')
  const res = upsertKnowledge(root, input())
  assert.equal(res.ok, true, JSON.stringify(res))
  const head = loadKnowledgeHead(root, res.id)
  const audit = readJsonl(runtimePaths(root).knAuditFile)
  const manual = audit.filter((r) => r.id === res.id && r.action === 'manual')
  assert.equal(manual.length, 1)
  assert.equal(manual[0].sessionId, SID, 'manual 行必须带 sessionId')
  const trace = (head.evidence || []).filter((e) => e.sessionId === SID)
  assert.equal(trace.length, 1, '应有一条会话溯源')
  assert.equal(trace[0].kind, 'session')
  assert.ok(!String(trace[0].quote || '').trim(), '溯源痕迹不是引文，quote 必须为空')
})

await test('重复 upsert 同内容：幂等不变，不重复补溯源、不升版', () => {
  const root = newRoot('idem')
  const first = upsertKnowledge(root, input())
  const second = upsertKnowledge(root, input())
  assert.equal(second.ok, true)
  assert.equal(second.unchanged, true, '同内容应 unchanged')
  assert.equal(second.version, first.version, '版本不能因为补链而变化')
  const head = loadKnowledgeHead(root, first.id)
  assert.equal((head.evidence || []).filter((e) => e.sessionId === SID).length, 1)
  const audit = readJsonl(runtimePaths(root).knAuditFile).filter((r) => r.id === first.id)
  assert.equal(audit.length, 1, '幂等时不该写第二行审计')
})

await test('已有带 sessionId 的证据时不重复追加', () => {
  const root = newRoot('existing')
  const first = upsertKnowledge(root, input({
    evidence: [{ sessionId: 'session-other', kind: 'task', note: '先有出处' }]
  }))
  assert.equal(first.ok, true, JSON.stringify(first))
  const head = loadKnowledgeHead(root, first.id)
  assert.equal(head.evidence.length, 1, '已有出处就不要再补一条')
  assert.equal(head.evidence[0].sessionId, 'session-other')
})

await test('不给 sessionId 时行为与旧版一致（不补痕迹）', () => {
  const root = newRoot('nosid')
  const res = upsertKnowledge(root, input({ sessionId: undefined }))
  assert.equal(res.ok, true, JSON.stringify(res))
  const head = loadKnowledgeHead(root, res.id)
  assert.equal((head.evidence || []).length, 0)
})

await test('audit 行的 sessionId 与条目证据同源（同一会话）', () => {
  const root = newRoot('same')
  const res = upsertKnowledge(root, input())
  const head = loadKnowledgeHead(root, res.id)
  const manual = readJsonl(runtimePaths(root).knAuditFile).find((r) => r.id === res.id)
  const trace = (head.evidence || [])[0]
  assert.equal(manual.sessionId, trace.sessionId)
})

fs.rmSync(TMP, { recursive: true, force: true })
for (const [status, name, err] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}${err ? `\n    ${err}` : ''}`)
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)

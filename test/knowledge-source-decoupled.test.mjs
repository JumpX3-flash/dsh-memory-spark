// dsh-memory-spark · 知识抽取与归档状态解耦自测
// 运行：node test/knowledge-source-decoupled.test.mjs
//
// 覆盖：未归档活会话原文 / 已删除回收站原文 / 已有草稿情节 / 无来源跳过 /
//       归档结果 → 知识抽取资格判定（价值门控跳过仍抽，空会话与子代理不抽）。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic, readJsonl } from '../lib/fs.js'
import {
  extractKnowledgeForSession, readAutoMarker, resolveKnowledgeSource, knowledgeEligibleAfterDigest
} from '../lib/auto-knowledge.js'
import { episodeId } from '../lib/archive.js'
import { loadKnowledgeIndex } from '../lib/knowledge.js'
import { encodeSessionSegment } from '../lib/session-segment.js'
import { trashRootOf } from '../lib/trash-reader.js'
import { MemoryState } from '../lib/state.js'

let passed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS  ${name}`) }
  catch (err) { failures.push([name, String(err?.message || err)]); console.log(`FAIL  ${name} — ${String(err?.message || err)}`) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-kn-src-'))
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })

let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

const USER_TEXT = '先用政策面判方向，再用资金面确认，最后看情绪指标决定仓位。请问明天股指方向？'
const ASSISTANT_TEXT = '政策面偏暖时以多头为主，资金流出则降仓；情绪高潮日避免追高。'
function events() {
  const t = '2026-12-29T00:00:00.000Z'
  return [
    { type: 'turn/start', seq: 1, time: t, data: {} },
    { type: 'user/message', seq: 2, time: t, data: { role: 'user', content: [{ type: 'text', text: USER_TEXT }] } },
    { type: 'assistant/message', seq: 3, time: t, data: { message: { role: 'assistant', content: [{ type: 'text', text: ASSISTANT_TEXT }] } } },
    { type: 'turn/end', seq: 4, time: t, data: {} }
  ]
}

const GOOD_ITEM = {
  domain: '金融',
  problemClass: '股指方向预测',
  title: '用政策面先判方向',
  intent: '判断股指方向',
  triggers: ['股指', '方向判断'],
  method: {
    summary: '先用政策面判方向，再用资金面确认，最后看情绪指标决定仓位。',
    steps: [
      { action: '读政策公报判断基调', tool: '' },
      { action: '看北向与两融资金流向', tool: '' },
      { action: '核对涨跌家数与情绪指标', tool: '' }
    ],
    whenToUse: '需要判断大盘次日方向时',
    counterExamples: ['单一消息刺激的脉冲行情不可直接套用']
  },
  parameters: [
    { key: 'policy', label: '政策面', direction: 'up', weight: 0.5, min: 0, max: 1, step: 0.1 },
    { key: 'flow', label: '资金面', direction: 'up', weight: 0.5, min: 0, max: 1, step: 0.1 }
  ],
  evidence: [{ episodeId: 'ep-any', quote: '先用政策面判方向' }],
  confidence: 0.86,
  rationale: '政策与资金同步时方向更可靠（测试用理由）'
}

function stubLlm(calls = { n: 0 }) {
  const llm = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) },
    listProviders: () => [{ id: 'stub', models: ['stub-1'] }],
    listModels: async () => ['stub-1'],
    async *stream() {
      calls.n += 1
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ knowledge: [GOOD_ITEM] }) }
      yield { type: 'usage', usage: { outputTokens: 42 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return { ctx: { get: (n) => (n === 'llm' ? llm : null) } }
}

function makeTrashEntry(dshHome, sessionId) {
  const stamp = '20261229T120000Z'
  const entryId = `${stamp}-${encodeSessionSegment(sessionId)}`
  const dir = path.join(trashRootOf(dshHome), entryId)
  fs.mkdirSync(dir, { recursive: true })
  const header = {
    type: 'session', version: 4, id: sessionId, createdAt: Date.parse('2026-12-29T00:00:00Z'),
    cwd: 'C:/w/demo', isSeeded: false, delegationDepth: 0, agentPreset: 'standard'
  }
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), [JSON.stringify(header), ...events().map((e) => JSON.stringify(e))].join('\n') + '\n', 'utf8')
  return entryId
}

// ---------------------------------------------------------------- 来源解析
await test('来源解析：未归档活会话（无 manifest 行、无 md）→ source=live，md 含原文', async () => {
  const root = newRoot('live-src')
  const sid = 's-live-1'
  const sq = { readSession: async (id) => (id === sid ? { session: { id }, events: events() } : null) }
  const src = await resolveKnowledgeSource(root, sid, { sessionQuery: sq })
  assert.ok(src, '应解析到活会话原文')
  assert.equal(src.source, 'live')
  assert.equal(src.episode.sessionId, sid)
  assert.equal(src.episode.id, episodeId(sid))
  assert.ok(src.md.includes('先用政策面判方向'))
})

await test('来源解析：已删除会话（sq 读不到）→ 读回收站原文 source=trash', async () => {
  const root = newRoot('trash-src')
  const dshHome = path.join(TMP, 'home-trash-src', '.dsh')
  const sid = 's-deleted-1'
  makeTrashEntry(dshHome, sid)
  const sq = { readSession: async () => { const e = new Error('gone'); e.code = 'ENOENT'; throw e } }
  const src = await resolveKnowledgeSource(root, sid, { sessionQuery: sq, dshHome })
  assert.ok(src, '应解析到回收站原文')
  assert.equal(src.source, 'trash')
  assert.equal(src.episode.sessionId, sid)
  assert.ok(src.md.includes('先用政策面判方向'))
})

await test('来源解析：已有草稿情节 md 优先于活会话原文 → source=draft-episode', async () => {
  const root = newRoot('draft-src')
  const sid = 's-draft-1'
  const p = runtimePaths(root)
  const epId = episodeId(sid)
  fs.writeFileSync(path.join(p.sessionsDir, `${epId}.md`), '# 草稿\n\n## 诉求\n草稿里的旧内容\n', 'utf8')
  writeJsonlAtomic(p.manifestFile, [{ id: epId, sessionId: sid, status: 'draft', title: '草稿' }])
  const sq = { readSession: async () => ({ events: events() }) }
  const src = await resolveKnowledgeSource(root, sid, { sessionQuery: sq })
  assert.equal(src.source, 'draft-episode')
  assert.ok(src.md.includes('草稿里的旧内容'))
})

await test('来源解析：原文不可读且无任何情节 → null', async () => {
  const root = newRoot('none-src')
  const sq = { readSession: async () => null }
  const src = await resolveKnowledgeSource(root, 's-missing', { sessionQuery: sq })
  assert.equal(src, null)
})

// ---------------------------------------------------------------- 端到端抽取
await test('端到端：未归档活会话直接抽知识 → done + active，marker.source=live，不写情节', async () => {
  const root = newRoot('live-e2e')
  const sid = 's-live-e2e'
  const sq = { readSession: async () => ({ session: { id: sid }, events: events() }) }
  const state = new MemoryState(root)
  const calls = { n: 0 }
  const { ctx } = stubLlm(calls)
  const r = await extractKnowledgeForSession(root, sid, {
    ctx, settings: { autoExtract: true, autoActivate: 'high' }, state, sessionQuery: sq
  })
  assert.equal(r.status, 'done')
  assert.equal(r.source, 'live')
  assert.equal(r.created.length, 1)
  assert.equal(calls.n, 1)
  const rows = loadKnowledgeIndex(root, { includeDraft: true })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'active')
  assert.equal(rows[0].sourceEpisodeId, episodeId(sid))
  // 知识抽取不依赖归档：manifest 仍为空、没有写任何情节 md
  assert.equal(readJsonl(runtimePaths(root).manifestFile).length, 0)
  assert.equal(fs.existsSync(path.join(runtimePaths(root).sessionsDir, `${episodeId(sid)}.md`)), false)
  // 同内容重跑幂等：marker 命中，不再调模型
  const r2 = await extractKnowledgeForSession(root, sid, {
    ctx, settings: { autoExtract: true, autoActivate: 'high' }, state, sessionQuery: sq
  })
  assert.equal(r2.at, r.at)
  assert.equal(calls.n, 1)
})

await test('端到端：已删除会话从回收站原文抽知识 → done + marker.source=trash', async () => {
  const root = newRoot('trash-e2e')
  const dshHome = path.join(TMP, 'home-trash-e2e', '.dsh')
  const sid = 's-deleted-e2e'
  makeTrashEntry(dshHome, sid)
  const sq = { readSession: async () => { const e = new Error('gone'); e.code = 'ENOENT'; throw e } }
  const state = new MemoryState(root)
  const calls = { n: 0 }
  const { ctx } = stubLlm(calls)
  const r = await extractKnowledgeForSession(root, sid, {
    ctx, settings: { autoExtract: true, autoActivate: 'high' }, state, sessionQuery: sq, dshHome, ignoreBudget: true
  })
  assert.equal(r.status, 'done')
  assert.equal(r.source, 'trash')
  assert.equal(r.created.length, 1)
  assert.equal(loadKnowledgeIndex(root, { includeDraft: true }).length, 1)
  assert.equal(readJsonl(runtimePaths(root).manifestFile).length, 0)
  const marker = readAutoMarker(root, sid)
  assert.equal(marker.source, 'trash')
})

await test('端到端：无来源 → skipped(no-source)，不调模型、不写知识', async () => {
  const root = newRoot('none-e2e')
  const calls = { n: 0 }
  const { ctx } = stubLlm(calls)
  const r = await extractKnowledgeForSession(root, 's-nowhere', {
    ctx, settings: { autoExtract: true }, state: new MemoryState(root), sessionQuery: { readSession: async () => null }
  })
  assert.equal(r.status, 'skipped')
  assert.equal(r.reason, 'no-source')
  assert.equal(calls.n, 0)
  assert.equal(loadKnowledgeIndex(root, { includeDraft: true }).length, 0)
})

// ---------------------------------------------------------------- 资格判定
await test('归档结果 → 知识抽取资格：价值门控/已有终稿仍抽，空会话与子代理不抽', () => {
  assert.equal(knowledgeEligibleAfterDigest({ skipped: false, partial: true }), true)
  assert.equal(knowledgeEligibleAfterDigest({ skipped: true, reason: 'no-value:low' }), true)
  assert.equal(knowledgeEligibleAfterDigest({ skipped: true, reason: 'already-archived' }), true)
  assert.equal(knowledgeEligibleAfterDigest({ skipped: true, reason: 'empty-session' }), false)
  assert.equal(knowledgeEligibleAfterDigest({ skipped: true, reason: 'delegation' }), false)
  assert.equal(knowledgeEligibleAfterDigest(null), false)
})

console.log(`\nknowledge-source-decoupled: ${passed} passed, ${failures.length} failed`)
if (failures.length) process.exitCode = 1

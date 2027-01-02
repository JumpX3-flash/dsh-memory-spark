// v1.5.3：memory_knowledge(action='retry-extract') —— 对已归档会话立即重跑自动知识抽取的自测
// 运行：node test/retry-extract.test.mjs（Windows 用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureLayout, runtimePaths, writeJsonlAtomic } from '../lib/fs.js'
import { writeAutoMarker, readAutoMarker } from '../lib/auto-knowledge.js'
import { loadKnowledgeIndex } from '../lib/knowledge.js'
import { MemoryState } from '../lib/state.js'
import { registerMemoryTools } from '../lib/tools.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-retry-extract-'))
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })

const SID = 's-retry-1'
const EP = 'ep-retry-1'
const MD = [
  '# 测试会话：股指方向判断',
  '',
  '## 摘要',
  '用户问明天股指方向，助手给出三段式判断并复盘。',
  '',
  '## 用户诉求',
  '先用政策面判方向，再用资金面确认，最后看情绪指标决定仓位。',
  '',
  '## 助手结论',
  '政策面偏暖时以多头为主，资金流出则降仓。'
].join('\n')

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
  evidence: [{ episodeId: EP, quote: '先用政策面判方向' }],
  confidence: 0.86,
  rationale: '政策与资金同步时方向更可靠（测试用理由）'
}

function makeStubLlm(payload) {
  const state = { calls: 0 }
  const llm = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) },
    listProviders: () => [{ id: 'stub', models: ['stub-1'] }],
    listModels: async () => ['stub-1'],
    async *stream() {
      state.calls += 1
      yield { type: 'text-delta', index: 0, text: payload }
      yield { type: 'usage', usage: { outputTokens: 42 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return { llm, state }
}

function makeRoot(tag) {
  const root = path.join(TMP, tag)
  fs.mkdirSync(root, { recursive: true })
  ensureLayout(root)
  const p = runtimePaths(root)
  fs.writeFileSync(path.join(p.sessionsDir, `${EP}.md`), MD, 'utf8')
  writeJsonlAtomic(p.manifestFile, [{
    id: EP, sessionId: SID, title: '测试会话：股指方向判断', archivedAt: new Date().toISOString(),
    domains: ['金融'], bucket: '金融', messageCount: 6
  }])
  return root
}

const logger = { info() {}, warn() {}, debug() {} }

await test('retry-extract：旧的 failed 标记被忽略，同一会话能重新抽取并写入知识索引', async () => {
  const root = makeRoot('ok')
  const p = runtimePaths(root)
  const hash = crypto.createHash('sha256').update(MD, 'utf8').digest('hex').slice(0, 16)
  writeAutoMarker(root, SID, { v: 1, sessionId: SID, status: 'failed', reason: 'empty', episodeHash: hash, retried: 1 })
  assert.equal(readAutoMarker(root, SID).status, 'failed', '前置：存量失败标记存在')

  const { llm, state: llmState } = makeStubLlm(JSON.stringify({ knowledge: [GOOD_ITEM] }))
  const reg = {}
  const ctx = {
    tools: { register: (tool) => { reg[tool.name] = tool; return () => {} } },
    effect() {},
    get: (n) => (n === 'llm' ? llm : null)
  }
  registerMemoryTools(ctx, { root, config: {}, state: new MemoryState(root, logger), logger })
  const tool = reg['memory_knowledge']
  assert.ok(tool, 'memory_knowledge 已注册')
  assert.ok(tool.parameters.properties.action.enum.includes('retry-extract'), 'action enum 含 retry-extract')
  assert.ok(tool.parameters.properties.action.enum.includes('upsert'), '原有 action 未被破坏')

  const out = await tool.execute({ action: 'retry-extract', sessionId: SID })
  assert.equal(out.ok, true, `重抽应成功：${out.message}`)
  assert.equal(out.detail.status, 'done', `marker 状态应为 done：${JSON.stringify(out.detail)}`)
  assert.equal(out.detail.created.length, 1, '应新建 1 条知识')
  assert.equal(llmState.calls, 1, '应只调用 1 次模型')
  assert.equal(readAutoMarker(root, SID).status, 'done', '存量 failed 标记应被 done 覆盖')
  assert.equal(loadKnowledgeIndex(root, { includeDraft: true }).length, 1, '知识索引应多出 1 条')
  // 输出字段全部落在 output schema 内（宿主 additionalProperties:false 校验）
  const declared = tool.output.schema.properties
  const extras = Object.keys(out).filter((k) => !(k in declared))
  assert.deepEqual(extras, [], `出参含未声明字段：${extras.join(', ')}`)
  // 二次调用：已 done 且内容未变 → 直接返回旧 marker（模型不再被调用）
  const out2 = await tool.execute({ action: 'retry-extract', sessionId: SID })
  assert.equal(out2.ok, true)
  assert.equal(llmState.calls, 1, '已成功且未变的会话不重复调模型')
})

await test('retry-extract：缺 sessionId / 没有 LLM 服务时给出可读错误且不抛异常', async () => {
  const root = makeRoot('bad')
  const reg = {}
  const ctx = {
    tools: { register: (tool) => { reg[tool.name] = tool; return () => {} } },
    effect() {},
    get: () => null
  }
  registerMemoryTools(ctx, { root, config: {}, state: new MemoryState(root, logger), logger })
  const tool = reg['memory_knowledge']
  const a = await tool.execute({ action: 'retry-extract' })
  assert.equal(a.ok, false)
  assert.ok(a.message.includes('sessionId'), `应提示缺 sessionId：${a.message}`)
  const b = await tool.execute({ action: 'retry-extract', sessionId: SID })
  assert.equal(b.ok, false)
  assert.ok(b.message.includes('LLM'), `应提示没有 LLM 服务：${b.message}`)
})

for (const r of results) process.stdout.write(`${r[0]} ${r[1]}${r[2] ? ' :: ' + r[2] : ''}\n`)
process.stdout.write(`\nretry-extract: ${passed}/${results.length} passed\n`)
process.exit(results.some((r) => r[0] === 'FAIL') ? 1 : 0)

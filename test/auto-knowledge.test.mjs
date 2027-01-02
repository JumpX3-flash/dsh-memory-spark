// dsh-memory-spark v3.1 自动知识提取自测（16-v3.1-auto-knowledge-spec §3–§7）
// 运行：node test/auto-knowledge.test.mjs（Windows 用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic } from '../lib/fs.js'
import {
  buildInput, gateItem, planMerge, decideActivation, parseExtraction, redactForModel,
  extractKnowledgeForSession, readAutoMarker, listAutoMarkers, methodKeyOf, contentHashOf, callExtractLlm,
  createEvidenceMatcher, scoreConfidence
} from '../lib/auto-knowledge.js'
import { loadKnowledgeIndex, loadKnowledgeHead, readKnowledge, confirmKnowledge, rejectKnowledgeDraft } from '../lib/knowledge.js'
import { MemoryState } from '../lib/state.js'
import { searchMemories } from '../lib/router.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-auto-kn-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

const MD_TEXT = [
  '# 测试会话：股指方向判断',
  '',
  '## 摘要',
  '用户问明天股指方向，助手给出三段式判断并复盘。',
  '',
  '## 用户诉求',
  '先用政策面判方向，再用资金面确认，最后看情绪指标决定仓位。',
  '',
  '## 助手结论',
  '政策面偏暖时以多头为主，资金流出则降仓；情绪高潮日避免追高。',
  '',
  '## 其他',
  '讨论了一点数据源细节。'
].join('\n')

function seedEpisode(root, { sid = 's-auto-1', epId = 'ep-auto-1' } = {}) {
  const p = runtimePaths(root)
  fs.writeFileSync(path.join(p.sessionsDir, `${epId}.md`), MD_TEXT, 'utf8')
  writeJsonlAtomic(p.manifestFile, [{
    id: epId, sessionId: sid, title: '测试会话：股指方向判断', archivedAt: new Date().toISOString(),
    domains: ['金融'], bucket: '金融', messageCount: 6
  }])
  return { sid, epId }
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
  evidence: [{ episodeId: 'ep-auto-1', quote: '先用政策面判方向' }],
  confidence: 0.86,
  rationale: '政策与资金同步时方向更可靠（测试用理由）'
}

function stubLlm({ text = '', throws = null, delayMs = 0, failFirst = 0 } = {}) {
  const state = { calls: 0 }
  const llm = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) },
    listProviders: () => [{ id: 'stub', models: ['stub-1'] }],
    listModels: async () => ['stub-1'],
    async *stream() {
      state.calls += 1
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
      if (throws) throw new Error(throws)
      if (failFirst > 0) { /* 由调用方通过多次 stub 实现 */ }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'usage', usage: { outputTokens: 42 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return { ctx: { get: (n) => (n === 'llm' ? llm : null) }, state }
}

const tmpCleanup = []
process.on('exit', () => { for (const d of tmpCleanup) { try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } } })

// ---------------------------------------------------------------- §2.2 redact
await test('redactForModel：密钥/Bearer/邮箱/家目录 全部脱敏', () => {
  const fakeGh = 'ghp_' + 'abcdefghijklmnopqrstuvwxyz'
  const fakeAws = 'AKIA' + 'ABCDEFGHIJKLMNOP'
  const src = `key sk-abcdefghijklmnopqrstuvwxyz ${fakeGh} ${fakeAws} Bearer eyJhbGciOi.abc.def password=hunter2 token=abc123 abc@example.com C:\\Users\\alice\\x C:/Users/bob/y /home/carol/z`
  const out = redactForModel(src)
  assert.ok(!out.includes('sk-abcdefghijklmnopqrstuvwxyz'))
  assert.ok(!out.includes(fakeGh))
  assert.ok(!out.includes(fakeAws))
  assert.ok(!out.includes('eyJhbGciOi.abc.def'))
  assert.ok(!out.includes('hunter2'))
  assert.ok(!out.includes('abc@example.com'))
  assert.ok(!out.includes('alice'))
  assert.ok(!out.includes('bob'))
  assert.ok(!out.includes('carol'))
})

// ---------------------------------------------------------------- §2.1 buildInput
await test('buildInput：A/C/D 段落齐全，B 超预算截断并记已截断', () => {
  const episode = { id: 'ep-auto-1', title: '测试会话：股指方向判断', archivedAt: '2026-01-01T00:00:00Z', domains: ['金融'] }
  const longMd = MD_TEXT + '\n\n## 长尾巴\n' + '啰嗦内容'.repeat(3000)
  const out = buildInput({ episode, md: longMd, rows: [], maxChars: 2000 })
  assert.ok(out.text.includes('## 情节摘要'))
  assert.ok(out.text.includes('## 现有知识清单'))
  assert.ok(out.text.includes('## 指令'))
  assert.ok(out.text.includes('## 情节正文'))
  assert.ok(out.chars <= 2000)
  assert.ok(out.truncatedSections >= 1)
  assert.ok(out.text.includes('已截断'))
  // 确定性：同输入同输出
  const again = buildInput({ episode, md: longMd, rows: [], maxChars: 2000 })
  assert.equal(again.text, out.text)
})

// ---------------------------------------------------------------- §3.2 parse
await test('parseExtraction：剥代码围栏、容忍前后缀；坏 JSON 返回 invalid-json', () => {
  assert.equal(parseExtraction('```json\n{"knowledge":[{"title":"x"}]}\n```').items.length, 1)
  assert.equal(parseExtraction('说明：{"knowledge":[]} 完').items.length, 0)
  assert.equal(parseExtraction('not json').code, 'invalid-json')
  assert.equal(parseExtraction('{"items":[]}').code, 'invalid-json')
})

// ---------------------------------------------------------------- §3.4 gates
await test('gateItem：合法条目通过并归一化；G3–G9 各自拒绝', () => {
  const ok = gateItem(GOOD_ITEM, { md: MD_TEXT })
  assert.equal(ok.ok, true)
  assert.equal(ok.item.parameters.length, 2)
  assert.ok(Math.abs(ok.item.parameters.reduce((s, p) => s + p.weight, 0) - 1) < 1e-9)
  // P0-2：证据必须是原文切片，且带回 offset
  assert.equal(ok.item.evidence.length, 1)
  assert.equal(ok.item.evidence[0].quote, '先用政策面判方向')
  assert.equal(ok.item.evidence[0].offset, MD_TEXT.indexOf('先用政策面判方向'))
  assert.equal(MD_TEXT.slice(ok.item.evidence[0].offset, ok.item.evidence[0].offset + ok.item.evidence[0].quote.length), ok.item.evidence[0].quote)
  // 模型自报值与校准分分开存
  assert.equal(ok.item.modelConfidence, 0.86)
  assert.ok(ok.item.confidence > 0 && ok.item.confidence <= 0.98)

  const bads = [
    [{ ...GOOD_ITEM, triggers: ['   '], problemClass: '', title: '' }, 'G3'],
    [{ ...GOOD_ITEM, method: { ...GOOD_ITEM.method, summary: '用' } }, 'G4'],
    [{ ...GOOD_ITEM, parameters: [{ key: 'Bad Key', label: 'x', weight: 1, min: 0, max: 1 }] }, 'G6'],
    [{ ...GOOD_ITEM, parameters: [GOOD_ITEM.parameters[0], { ...GOOD_ITEM.parameters[1], weight: 0.01 }] }, 'G6'],
    [{ ...GOOD_ITEM, evidence: [{ episodeId: 'ep-auto-1', quote: '这句不在正文里' }] }, 'G7'],
    [{ ...GOOD_ITEM, confidence: 0.2 }, 'G8'],
    [{ ...GOOD_ITEM, method: { ...GOOD_ITEM.method, summary: '把 sk-abcdefghijklmnopqrstuvwxyz 填进配置即可' } }, 'G9']
  ]
  for (const [item, code] of bads) {
    const r = gateItem(item, { md: MD_TEXT })
    assert.equal(r.ok, false, `应拒绝：${code}`)
    assert.ok(String(r.code).startsWith(code), `期望 ${code}，实际 ${r.code}`)
  }
})

await test('methodKey/contentHash：归一化忽略空白与标点，参数键序无关', () => {
  assert.equal(methodKeyOf('金融', '先用 政策面判方向，再确认。'), methodKeyOf('金融', '先用政策面判方向 再确认'))
  const h1 = contentHashOf('金融', 'k', [{ key: 'a', weight: 0.5 }, { key: 'b', weight: 0.5 }])
  const h2 = contentHashOf('金融', 'k', [{ key: 'b', weight: 0.1 }, { key: 'a', weight: 0.9 }])
  assert.equal(h1, h2)
  assert.equal(h1.length, 16)
})

// ---------------------------------------------------------------- §4.2 merge
await test('planMerge：无同 key → create；draft 同 hash → duplicate；异 hash → merge', () => {
  const item = gateItem(GOOD_ITEM, { md: MD_TEXT }).item
  const key = methodKeyOf(item.domain, item.method.summary)
  const hash = contentHashOf(item.domain, key, item.parameters)
  assert.equal(planMerge(item, []).action, 'create')
  const draftSame = [{ id: 'kn-1', status: 'draft', domain: item.domain, method: { summary: item.method.summary }, contentHash: hash, parameters: item.parameters }]
  assert.equal(planMerge(item, draftSame).action, 'skip')
  assert.equal(planMerge(item, draftSame).reason, 'duplicate')
  const draftDiff = [{ id: 'kn-2', status: 'draft', domain: item.domain, method: { summary: item.method.summary }, contentHash: 'deadbeefdeadbeef', parameters: [{ key: 'old', weight: 1 }], evidence: [{ episodeId: 'ep-old' }] }]
  const m = planMerge(item, draftDiff)
  assert.equal(m.action, 'merge')
  assert.equal(m.matched, 'kn-2')
  const active = [{ id: 'kn-3', status: 'active', domain: item.domain, method: { summary: item.method.summary }, contentHash: hash }]
  assert.equal(planMerge(item, active).reason, 'shadowed')
})

// ---------------------------------------------------------------- §5.7 activation
await test('decideActivation：高置信+结构+非空泛+理由 → auto；draft 模式永不自动', () => {
  const item = gateItem(GOOD_ITEM, { md: MD_TEXT }).item
  assert.equal(decideActivation(item, { mode: 'high', activateMin: 0.8 }).activate, true)
  // P0-2：H2 仍判模型自报值；P1 的 H6 再加一道本地校准分底线的锁。
  assert.equal(decideActivation({ ...item, modelConfidence: 0.75 }, { mode: 'high', activateMin: 0.8 }).activate, false)
  const overconfident = decideActivation({ ...item, modelConfidence: 0.97, confidence: 0.72 }, { mode: 'high', activateMin: 0.8 })
  assert.equal(overconfident.activate, false, '模型自报 .97 但证据校准分不足 → 只进 draft')
  assert.ok(overconfident.failed.includes('H6'))
  assert.equal(decideActivation({ ...item, confidence: 0.9 }, { mode: 'high' }).activate, true)
  assert.equal(decideActivation({ ...item, modelConfidence: 0.97, confidence: 0.72 }, { mode: 'high', localFloor: 0.7 }).activate, true, '本地上线可由调用方显式覆盖')
  assert.equal(decideActivation({ ...item, method: { ...item.method, whenToUse: '' } }, { mode: 'high', activateMin: 0.8 }).activate, false)
  assert.equal(decideActivation({ ...item, rationale: '短' }, { mode: 'high', activateMin: 0.8 }).activate, false)
  assert.equal(decideActivation(item, { mode: 'draft' }).activate, false)
})

// ---------------------------------------------------------------- §4/§7 端到端
await test('extract：无 llm → skipped(no-llm) 且无知识写入；重跑同 hash 幂等', async () => {
  const root = newRoot('nollm'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const r1 = await extractKnowledgeForSession(root, sid, { ctx: { get: () => null }, settings: { autoExtract: true }, state })
  assert.equal(r1.status, 'skipped')
  assert.equal(r1.reason, 'no-llm')
  assert.equal(loadKnowledgeIndex(root, { includeDraft: true }).length, 0)
  const r2 = await extractKnowledgeForSession(root, sid, { ctx: { get: () => null }, settings: { autoExtract: true }, state })
  assert.equal(r2.status, 'skipped')
  assert.equal(r2.at, r1.at)   // 幂等：命中 marker 不重跑
})

await test('extract：成功路径 → active 条目 + 审计 + 日计数；二次调用幂等', async () => {
  const root = newRoot('ok'); tmpCleanup.push(root)
  const { sid, epId } = seedEpisode(root)
  const state = new MemoryState(root)
  const { ctx, state: llmState } = stubLlm({ text: JSON.stringify({ knowledge: [GOOD_ITEM, { ...GOOD_ITEM, title: '低置信', confidence: 0.3 }] }) })
  const r = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true, autoActivate: 'high' }, state })
  assert.equal(r.status, 'done')
  assert.equal(r.created.length, 1)
  assert.equal(r.rejected.length, 1)
  assert.equal(llmState.calls, 1)
  const rows = loadKnowledgeIndex(root, { includeDraft: true })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'active')
  assert.equal(rows[0].auto, true)
  assert.equal(rows[0].sourceEpisodeId, epId)
  const audit = fs.readFileSync(runtimePaths(root).knAuditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(audit.some((a) => a.action === 'auto-extract'))
  assert.ok(audit.filter((a) => /^auto-extract|^link$/.test(a.action)).every((a) => a.actor === 'auto'), '自动路径审计 actor 必须为 auto（D-AK-04）')
  const day = state.autoExtractDay()
  assert.equal(day.sessions, 1)
  assert.equal(day.items, 1)
  // 幂等
  const r2 = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true }, state })
  assert.equal(r2.status, 'done')
  assert.equal(llmState.calls, 1)
})

// ---------------------------------------------------------------- t47 修复回归
await test('t47 D-AK-02：domain 缺失/空白 → taxonomy v2 按文本兜底主领域，条目不丢', () => {
  for (const blank of ['', '   ', undefined]) {
    const r = gateItem({ ...GOOD_ITEM, domain: blank }, { md: MD_TEXT })
    assert.equal(r.ok, true, `domain=${JSON.stringify(blank)} 应通过闸门`)
    assert.equal(r.item.domain, '研究与决策')
  }
  // 只有 title 缺失才 G3-label
  const bad = gateItem({ ...GOOD_ITEM, domain: '', title: '' }, { md: MD_TEXT })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'G3-label')
})

await test('t47 D-AK-01：合并保留更高 confidence（prev 0.92 不被新 0.7 降低）', async () => {
  const root = newRoot('cmax'); tmpCleanup.push(root)
  const { sid, epId } = seedEpisode(root)
  const state = new MemoryState(root)
  const hi = { ...GOOD_ITEM, confidence: 0.92 }
  // 用 draft 模式：planMerge 只对 draft 走 merge（active 同 methodKey 视为 shadowed 跳过）
  const r1 = await extractKnowledgeForSession(root, sid, { ctx: stubLlm({ text: JSON.stringify({ knowledge: [hi] }) }).ctx, settings: { autoExtract: true, autoActivate: 'draft' }, state })
  assert.equal(r1.created.length, 1)
  const id = r1.created[0]
  const v1 = loadKnowledgeHead(root, id)
  assert.equal(v1.status, 'draft')
  assert.equal(v1.modelConfidence, 0.92, '模型自报值原样留档')
  assert.ok(v1.confidence > 0 && v1.confidence <= 0.98, '落库 confidence 是校准后的规则分')
  // md 变化触发重新抽取；同 methodKey、不同参数（hash 不同）→ merge；新置信 0.7
  fs.appendFileSync(path.join(runtimePaths(root).sessionsDir, `${epId}.md`), '\n补充一句。', 'utf8')
  const merged = {
    ...GOOD_ITEM,
    confidence: 0.7,
    parameters: [
      { key: 'policy', label: '政策面', direction: 'up', weight: 0.4, min: 0, max: 1, step: 0.1 },
      { key: 'flow', label: '资金面', direction: 'up', weight: 0.3, min: 0, max: 1, step: 0.1 },
      { key: 'trend', label: '趋势面', direction: 'up', weight: 0.3, min: 0, max: 1, step: 0.1 }
    ]
  }
  const r2 = await extractKnowledgeForSession(root, sid, { ctx: stubLlm({ text: JSON.stringify({ knowledge: [merged] }) }).ctx, settings: { autoExtract: true, autoActivate: 'draft' }, state })
  assert.equal(r2.created.length, 1)
  const head = loadKnowledgeHead(root, id)
  assert.ok(head.version >= 2, 'merge 应升版')
  assert.equal(head.modelConfidence, 0.92, '合并后 modelConfidence 取 max（不被新 0.7 降低）')
  assert.equal(head.confidence, v1.confidence, '同一段引文 → 规则分不乱漂')
  assert.equal(head.evidence.length, 1, '同 quote 去重，不重复堆证据')
  assert.equal(head.evidence[0].quote, '先用政策面判方向')
  assert.equal(head.evidence[0].offset, MD_TEXT.indexOf('先用政策面判方向'))
})

await test('t47 D-AK-02 自查：domain 缺失不降低 H1–H5 门槛（泛泛仍拒、缺理由不自动启用）', () => {
  const g = gateItem({ ...GOOD_ITEM, domain: '' }, { md: MD_TEXT })
  assert.equal(g.ok, true)
  assert.equal(g.item.domain, '研究与决策')
  assert.equal(decideActivation(g.item, { mode: 'high' }).activate, true)
  // 闸门本身要求证据：空 evidence 直接 G7，不会因 domain 兜底放行
  const g7 = gateItem({ ...GOOD_ITEM, domain: '', evidence: [] }, { md: MD_TEXT })
  assert.equal(g7.ok, false)
  assert.equal(g7.code, 'G7-evidence')
  // 缺理由 → H5 拦下，只能进 draft
  const g2 = gateItem({ ...GOOD_ITEM, domain: '', rationale: '' }, { md: MD_TEXT })
  assert.equal(g2.ok, true)
  const act2 = decideActivation(g2.item, { mode: 'high' })
  assert.equal(act2.activate, false)
  assert.ok(act2.failed.includes('H5'))
  // H1 兜底（直接构造无证据条目时才可达）
  const h1 = decideActivation({ ...g.item, evidence: [] }, { mode: 'high' })
  assert.equal(h1.activate, false)
  assert.ok(h1.failed.includes('H1'))
  const vague = gateItem({ ...GOOD_ITEM, domain: '', method: { ...GOOD_ITEM.method, summary: '用' } }, { md: MD_TEXT })
  assert.equal(vague.ok, false)
  assert.equal(vague.code, 'G4-vague')
})

await test('t47 D-AK-03：gate 拒收落 auto-extract-reject 审计（带 code + actor=auto）', async () => {
  const root = newRoot('reject-audit'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const vague = { ...GOOD_ITEM, method: { ...GOOD_ITEM.method, summary: '用' } }
  const r = await extractKnowledgeForSession(root, sid, { ctx: stubLlm({ text: JSON.stringify({ knowledge: [vague] }) }).ctx, settings: { autoExtract: true, autoActivate: 'high' }, state })
  assert.equal(r.created.length, 0)
  assert.equal(r.rejected.length, 1)
  assert.equal(r.rejected[0].code, 'G4-vague')
  const audit = fs.readFileSync(runtimePaths(root).knAuditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const row = audit.find((a) => a.action === 'auto-extract-reject')
  assert.ok(row, '必须写 auto-extract-reject 审计')
  assert.equal(row.reason, 'G4-vague')
  assert.equal(row.actor, 'auto')
  assert.equal(row.sessionId, sid)
})

await test('extract：draft 模式 → 草案可见但默认列表/检索均不含', async () => {
  const root = newRoot('draft'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const { ctx } = stubLlm({ text: JSON.stringify({ knowledge: [GOOD_ITEM] }) })
  const r = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true, autoActivate: 'draft' }, state })
  assert.equal(r.status, 'done')
  assert.equal(r.created.length, 1) // 记为 created 但状态 draft
  const all = loadKnowledgeIndex(root, { includeDraft: true })
  assert.equal(all.length, 1)
  assert.equal(all[0].status, 'draft')
  assert.equal(loadKnowledgeIndex(root).length, 0) // 默认过滤
  const search = searchMemories(root, '股指 方向', { recall: { threshold: 1 } }, {})
  assert.ok(!search.hits.some((h) => h.kind === 'kn'))
})

await test('extract：坏 JSON → failed(invalid-json) 且第二次不再调模型', async () => {
  const root = newRoot('badjson'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const { ctx, state: llmState } = stubLlm({ text: 'not-json' })
  const r = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true }, state })
  assert.equal(r.status, 'failed')
  assert.equal(r.reason, 'invalid-json')
  assert.equal(llmState.calls, 2) // 内部重试 1 次
  const r2 = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true }, state })
  assert.equal(r2.status, 'failed')
  assert.equal(llmState.calls, 2)
  assert.equal(state.autoExtractDay().failures, 1)
})

await test('extract：坏 JSON 后重试成功 → 正常落库', async () => {
  const root = newRoot('retry'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  let calls = 0
  const llm = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) },
    listProviders: () => [{ id: 'stub', models: ['stub-1'] }],
    listModels: async () => ['stub-1'],
    async *stream() {
      calls += 1
      if (calls === 1) { yield { type: 'text-delta', index: 0, text: 'oops' }; yield { type: 'finish', reason: { kind: 'stop' } }; return }
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ knowledge: [GOOD_ITEM] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const r = await extractKnowledgeForSession(root, sid, { ctx: { get: () => llm }, settings: { autoExtract: true }, state })
  assert.equal(r.status, 'done')
  assert.equal(calls, 2)
  assert.equal(loadKnowledgeIndex(root, { includeDraft: true }).length, 1)
})

await test('extract：finish.reason=error → failed(llm-error)，不写知识', async () => {
  const root = newRoot('llmerr'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const llm = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) },
    listProviders: () => [{ id: 'stub', models: ['stub-1'] }],
    listModels: async () => ['stub-1'],
    async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'E_TEST', message: 'boom' } } } }
  }
  const r = await extractKnowledgeForSession(root, sid, { ctx: { get: () => llm }, settings: { autoExtract: true }, state })
  assert.equal(r.status, 'failed')
  assert.equal(r.reason, 'llm-error')
  assert.equal(loadKnowledgeIndex(root, { includeDraft: true }).length, 0)
})

await test('extract：日预算 → budget，不发模型；导入中 → skipped(importing)', async () => {
  const root = newRoot('budget'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  state.autoExtractDay().sessions = 20
  const { ctx, state: llmState } = stubLlm({ text: JSON.stringify({ knowledge: [GOOD_ITEM] }) })
  const r = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true, maxSessionsPerDay: 20 }, state })
  assert.equal(r.status, 'budget')
  assert.equal(llmState.calls, 0)
  const r2 = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true }, state, flags: { importing: true } })
  assert.equal(r2.status, 'skipped')
  assert.equal(r2.reason, 'importing')
})

await test('extract：同指令再次抽取 → duplicate skip（不升版）', async () => {
  const root = newRoot('dup'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const { ctx } = stubLlm({ text: JSON.stringify({ knowledge: [GOOD_ITEM] }) })
  await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true, autoActivate: 'draft' }, state })
  // 换 contentHash 的 md 让 marker 失效，但方法相同 → duplicate
  const p = runtimePaths(root)
  fs.writeFileSync(path.join(p.sessionsDir, 'ep-auto-1.md'), MD_TEXT + '\n追加一行（改 hash）', 'utf8')
  const r2 = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true, autoActivate: 'draft' }, state })
  assert.equal(r2.status, 'done')
  assert.equal(r2.created.length, 0)
  assert.ok(r2.skipped.some((s) => s.reason === 'duplicate'))
  assert.equal(loadKnowledgeIndex(root, { includeDraft: true }).length, 1)
})

// ---------------------------------------------------------------- 确认/拒绝
await test('confirm/reject：草案确认 → active 新版本；拒绝 → 仍 draft 且标记 rejectedAt', async () => {
  const root = newRoot('confirm'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const { ctx } = stubLlm({ text: JSON.stringify({ knowledge: [GOOD_ITEM] }) })
  await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true, autoActivate: 'draft' }, state })
  const [row] = loadKnowledgeIndex(root, { includeDraft: true })
  const c = confirmKnowledge(root, { id: row.id, confirmedBy: 'user' })
  assert.equal(c.ok, true)
  assert.equal(c.version, 2)
  assert.equal(loadKnowledgeIndex(root).length, 1)

  const root2 = newRoot('reject'); tmpCleanup.push(root2)
  const seeded = seedEpisode(root2, { sid: 's-auto-2', epId: 'ep-auto-2' })
  const state2 = new MemoryState(root2)
  await extractKnowledgeForSession(root2, seeded.sid, { ctx, settings: { autoExtract: true, autoActivate: 'draft' }, state: state2 })
  const [row2] = loadKnowledgeIndex(root2, { includeDraft: true })
  const rej = rejectKnowledgeDraft(root2, { id: row2.id, reason: 'not useful' })
  assert.equal(rej.ok, true)
  const [after] = loadKnowledgeIndex(root2, { includeDraft: true })
  assert.equal(after.status, 'draft')
  assert.ok(after.rejectedAt)
  assert.equal(loadKnowledgeIndex(root2).length, 0)
  const read = readKnowledge(root2, row2.id)
  assert.equal(read.ok, true)
})

await test('listAutoMarkers：写入/读取一致', async () => {
  const root = newRoot('markers'); tmpCleanup.push(root)
  const { sid } = seedEpisode(root)
  const state = new MemoryState(root)
  const { ctx } = stubLlm({ text: JSON.stringify({ knowledge: [GOOD_ITEM] }) })
  await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true }, state })
  const markers = listAutoMarkers(root)
  assert.equal(markers.length, 1)
  assert.equal(readAutoMarker(root, sid).status, 'done')
})

// ---------------------------------------------------------------- t27 callExtractLlm 取文口径
await test('t27 callExtractLlm：只给 block-end 也能取到文本（不再误判 empty）', async () => {
  const ctx = {
    get: (n) => (n !== 'llm' ? null : {
      async *stream() {
        yield { type: 'block-end', index: 0, block: { type: 'text', index: 0, text: '{"knowledge":[]}' } }
        yield { type: 'usage', usage: { outputTokens: 12 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })
  }
  const r = await callExtractLlm(ctx, { system: 's', user: 'u', model: { provider: 'p', model: 'm' } })
  assert.equal(r.ok, true)
  assert.equal(r.text, '{"knowledge":[]}')
})

await test('t27 callExtractLlm：finish=max-tokens 且无文本 → code=truncated（可诊断）', async () => {
  const ctx = {
    get: (n) => (n !== 'llm' ? null : {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '   ' }
        yield { type: 'usage', usage: { outputTokens: 2400 } }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      }
    })
  }
  const r = await callExtractLlm(ctx, { system: 's', user: 'u', model: { provider: 'p', model: 'm' } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'truncated')
  assert.equal(r.finishReason, 'max-tokens')
})

// ---------------------------------------------------------------- v1.5.2 真实流协议（DSH llm-streaming.md）
await test('v1.5.2 callExtractLlm：请求按真实协议（content 为文本块数组、无未声明 purpose），顶层 reason.error 能识别', async () => {
  let seen = null
  const ctx = {
    get: (n) => (n !== 'llm' ? null : {
      async *stream(opts) {
        seen = opts
        yield { type: 'block-start', index: 0, blockType: 'reasoning' }
        yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'X', message: 'provider down' } } }
      }
    })
  }
  const r = await callExtractLlm(ctx, { system: 's', user: 'u-body', model: { provider: 'p', model: 'm' } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'llm-error')
  assert.equal(r.error, 'provider down')
  assert.deepEqual(seen.messages, [{ role: 'user', content: [{ type: 'text', text: 'u-body' }] }])
  assert.equal('purpose' in seen, false)
  assert.equal(seen.system, 's')
})

await test('v1.5.2 callExtractLlm：顶层 reason.aborted → timeout（带 failure 文案）', async () => {
  const ctx = {
    get: (n) => (n !== 'llm' ? null : {
      async *stream() { yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'stream aborted' } } } }
    })
  }
  const r = await callExtractLlm(ctx, { system: 's', user: 'u', model: { provider: 'p', model: 'm' } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'timeout')
  assert.equal(r.error, 'stream aborted')
})

// ---------------------------------------------------------------- P0-2 证据链
await test('P0-2：证据锚定——改写/拼接被拒，空白差异容忍且仍取原文切片', () => {
  const md = MD_TEXT
  const locate = createEvidenceMatcher(md)

  const ex = locate('政策面偏暖时以多头为主')
  assert.equal(ex.ok, true)
  assert.equal(ex.match, 'exact')
  assert.equal(ex.quote, '政策面偏暖时以多头为主')
  assert.equal(md.slice(ex.offset, ex.offset + ex.quote.length), ex.quote)

  // 改写（多一个字）→ 原文里没有
  const rewritten = locate('政策面偏暖时以多头为主力')
  assert.equal(rewritten.ok, false)
  assert.equal(rewritten.code, 'G7-evidence')

  // 跨段拼接 → 不是任何一段原文（"禁止拼接"的可执行判据）
  const glued = locate('判方向。政策面偏暖')
  assert.equal(glued.ok, false)
  assert.equal(glued.code, 'G7-evidence')

  // 只差空白（模型把空行压成一个换行）→ normalized，quote 仍是原文那一段
  const norm = locate('情绪指标决定仓位。\n## 助手结论')
  assert.equal(norm.ok, true)
  assert.equal(norm.match, 'normalized')
  assert.equal(md.slice(norm.offset, norm.offset + norm.quote.length), norm.quote)
  assert.ok(norm.quote.includes('\n\n'), 'quote 里保留原文的空行')

  // 空白被吃掉 → stripped（容忍度最高，评分最低）
  const stripped = locate('情绪指标决定仓位。## 助手结论')
  assert.equal(stripped.ok, true)
  assert.equal(stripped.match, 'stripped')
  assert.equal(md.slice(stripped.offset, stripped.offset + stripped.quote.length), stripped.quote)

  // 太短（非空白字符 < 8）→ 拒
  assert.equal(locate('仓位').ok, false)

  // 超长 quote → 返回 ≤160 字符的原文切片
  const long = locate(`${MD_TEXT}\n${'补充'.repeat(200)}`)
  assert.equal(long.ok, true)
  assert.ok(long.quote.length <= 160, `quote 应 ≤160，实际 ${long.quote.length}`)
  assert.equal(md.slice(long.offset, long.offset + long.quote.length), long.quote)
})

await test('P0-2：置信度公式——长引文/多证据/复现加分，否定例外扣分，clamp 生效', () => {
  const rich = {
    modelConfidence: 0.9, evidenceCount: 3, quoteChars: 120, mdChars: 8000, occurrences: 3, matchScore: 1,
    summary: '先看政策口径，再确认资金流向，最后核对情绪位置。'
  }
  const thin = {
    modelConfidence: 0.9, evidenceCount: 1, quoteChars: 9, mdChars: 200, occurrences: 1, matchScore: 1,
    summary: '先看政策口径，再确认资金流向，最后核对情绪位置。'
  }
  const a = scoreConfidence(rich)
  const b = scoreConfidence(thin)
  assert.ok(a.confidence > b.confidence, '证据更硬 → 置信度更高')
  assert.ok(a.confidence <= 0.98 && b.confidence >= 0.05)
  // 同一份信号，只换"有时不成立"的说法 → 否定 + 例外各扣 0.03
  const hedged = scoreConfidence({ ...rich, summary: '这个方法有时不成立，要小心。' })
  assert.ok(Math.abs((a.confidence - hedged.confidence) - 0.06) < 1e-9, `应扣 0.06，实际 ${a.confidence - hedged.confidence}`)
  // 地板 / 天花板
  const weak = scoreConfidence({ modelConfidence: 0, evidenceCount: 0, quoteChars: 0, mdChars: 0, occurrences: 0, matchScore: 0 })
  assert.ok(weak.confidence >= 0.05 && weak.confidence < 0.2, `信号全弱应落到低位，实际 ${weak.confidence}`)
  assert.equal(scoreConfidence({ modelConfidence: 1, evidenceCount: 5, quoteChars: 200, mdChars: 9000, occurrences: 5, matchScore: 1 }).confidence, 0.98)
})

await test('P0-2：extract 端到端——新条目 100% 带 quote，且能在会话 md 里 indexOf 定位', async () => {
  const root = newRoot('evidence'); tmpCleanup.push(root)
  const { sid, epId } = seedEpisode(root)
  const md = fs.readFileSync(path.join(runtimePaths(root).sessionsDir, `${epId}.md`), 'utf8')
  const state = new MemoryState(root)
  const second = {
    ...GOOD_ITEM,
    problemClass: '资金面方向确认',
    title: '先用资金面净流入确认方向',
    method: { ...GOOD_ITEM.method, summary: '先看资金面净流入，再核对政策口径，最后确认情绪位置。' },
    evidence: [{ episodeId: epId, quote: '政策面偏暖时以多头为主' }]
  }
  const { ctx } = stubLlm({ text: JSON.stringify({ knowledge: [GOOD_ITEM, second] }) })
  const r = await extractKnowledgeForSession(root, sid, { ctx, settings: { autoExtract: true, autoActivate: 'high' }, state })
  assert.equal(r.created.length, 2, '两条不同 methodKey 都应落库')

  for (const id of r.created) {
    const head = loadKnowledgeHead(root, id)
    assert.ok(head.evidence.length >= 1, `${id} 必须带证据`)
    for (const e of head.evidence) {
      assert.equal(typeof e.quote, 'string')
      assert.ok(e.quote.length > 0 && e.quote.length <= 160, `quote 长度 ${e.quote.length}`)
      const at = md.indexOf(e.quote)
      assert.ok(at >= 0, `quote 必须能在会话 md 里 indexOf 到：${JSON.stringify(e.quote)}`)
      assert.equal(at, e.offset, 'offset 必须等于真实下标')
      assert.equal(md.slice(e.offset, e.offset + e.quote.length), e.quote)
    }
    assert.equal(head.modelConfidence, 0.86)
    assert.ok(head.confidence > 0 && head.confidence <= 0.98)
    // 信号明细留档：体检时能解释"为什么是这个数"
    assert.ok(head.confidenceSignals && typeof head.confidenceSignals === 'object', 'confidenceSignals 必须留档')
    assert.ok(head.confidenceSignals.evidenceCount >= 1, '信号里记证据条数')
    assert.ok(Number.isFinite(head.confidenceSignals.quoteScore), '信号里记引文质量分')
    // 索引只放短字段：evidence 数组与 quote 键都不许进索引行
    // （quote 文字本身可能出现在 summary 里，那是正文摘要，不是证据字段）
    const row = loadKnowledgeIndex(root, { includeDraft: true }).find((x) => x.id === id)
    assert.ok(row.evidenceCount >= 1, '索引投影 evidenceCount')
    assert.equal(row.evidenceSessionId, sid)
    assert.equal(row.evidence, undefined, '索引行不放 evidence 数组')
    assert.ok(!/"quote"\s*:/.test(fs.readFileSync(runtimePaths(root).knowledgeIndexFile, 'utf8')), '索引文件里不许出现 quote 字段')
  }
})

await test('P0-2：抽取覆盖率扫描——3 会话 × 3 条，100% 带可定位 quote（脚本断言，不靠肉眼）', async () => {
  const root = newRoot('coverage'); tmpCleanup.push(root)
  const p = runtimePaths(root)
  const sessions = [
    { sid: 's-cov-1', epId: 'ep-cov-1', extra: '第一会话补充：政策口径要跟官方公报。' },
    { sid: 's-cov-2', epId: 'ep-cov-2', extra: '第二会话补充：资金面净流入才加仓。' },
    { sid: 's-cov-3', epId: 'ep-cov-3', extra: '第三会话补充：情绪高潮日宁可空仓。' }
  ]
  const mds = {}
  for (const s of sessions) {
    const md = `${MD_TEXT}\n\n## 补充\n${s.extra}`
    mds[s.epId] = md
    fs.writeFileSync(path.join(p.sessionsDir, `${s.epId}.md`), md, 'utf8')
  }
  writeJsonlAtomic(p.manifestFile, sessions.map((s) => ({
    id: s.epId, sessionId: s.sid, title: `覆盖扫描 ${s.epId}`, archivedAt: new Date().toISOString(),
    domains: ['金融'], bucket: '金融', messageCount: 6
  })))
  // 三条引文都真实存在于每个会话 md 里（取自 MD_TEXT，长度都 ≥ 8，过 G7 下限）
  const quotes = ['政策面偏暖时以多头为主', '情绪高潮日避免追高。', '讨论了一点数据源细节']
  const texts = sessions.map((s, i) => JSON.stringify({
    knowledge: quotes.map((q, k) => ({
      ...GOOD_ITEM,
      problemClass: `覆盖类-${i + 1}-${k + 1}`,
      title: `覆盖标题 ${i + 1}-${k + 1}`,
      // methodKey 由 domain+method.summary 派生：做法必须逐条不同，否则会被当成同一方法的 merge
      method: { ...GOOD_ITEM.method, summary: `覆盖做法 ${i + 1}-${k + 1}：先看政策口径，再核对资金面与情绪位置。` },
      evidence: [{ episodeId: s.epId, quote: q }]
    }))
  }))
  let call = 0
  const llm = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) },
    listProviders: () => [{ id: 'stub', models: ['stub-1'] }],
    listModels: async () => ['stub-1'],
    async *stream() {
      yield { type: 'text-delta', index: 0, text: texts[call++] || '{"knowledge":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const ctx = { get: (n) => (n === 'llm' ? llm : null) }
  const state = new MemoryState(root)
  let created = 0
  let withQuote = 0
  let located = 0
  const confs = []
  for (const s of sessions) {
    const r = await extractKnowledgeForSession(root, s.sid, { ctx, settings: { autoExtract: true, autoActivate: 'high' }, state })
    created += r.created.length
    for (const id of r.created) {
      const head = loadKnowledgeHead(root, id)
      const quoted = (head.evidence || []).filter((e) => typeof e.quote === 'string' && e.quote.length > 0)
      if (quoted.length) withQuote += 1
      confs.push(head.confidence)
      for (const e of quoted) {
        if (mds[s.epId].indexOf(e.quote) >= 0 && mds[s.epId].slice(e.offset, e.offset + e.quote.length) === e.quote) located += 1
      }
    }
  }
  assert.equal(created, 9, `3 会话 × 3 条都应入库，实际 ${created}`)
  assert.equal(withQuote, created, `每条都必须带 evidence.quote（${withQuote}/${created}）`)
  assert.ok(located >= created, `每条 quote 都要能在对应会话 md 里 indexOf 定位（${located}/${created}）`)
  assert.ok(confs.every((c) => Number.isFinite(c) && c > 0 && c <= 0.98), `confidence 都在 (0,0.98]：${JSON.stringify(confs)}`)
  console.log(`  [metric] created=${created} withQuote=${withQuote}/${created} locatedQuotes=${located} avgConfidence=${(confs.reduce((a, b) => a + b, 0) / confs.length).toFixed(3)}`)
})

const failed = results.filter((r) => r[0] === 'FAIL')
for (const [status, name, msg] of results) {
  if (status === 'PASS') console.log(`PASS  ${name}`)
  else console.log(`FAIL  ${name}  ← ${msg}`)
}
console.log(`\nauto-knowledge: ${passed}/${results.length} passed`)
if (failed.length) process.exitCode = 1

// dsh-memory-spark t6 自测：召回块对对话界面隐身（模型可见、界面零新增行）
// 通道：systemPrompt 动态 context —— 宿主把它投影进每回合本就存在的 runtime-context 折叠行。
// 运行：node test/inject-hidden.test.mjs（Windows 用宿主内置 node.exe；测试自锚定路径，cwd 无关）
//
// 覆盖：
//   I-01 通道形状：注册 context（name/order/interpolate/text 函数），不再注册 agent/pre-step
//   I-02 查询取自「最后一条真实用户消息」（跳过 runtime-context / plugin / skill-catalog）
//   I-03 命中：文本以召回标记起首，含「## 记忆召回」「### 偏好（长期有效）」
//   I-04 文本稳定：同一条用户消息重复求值字节一致（否则宿主的 deepEqual 会重复追加快照）
//   I-05 换一条用户消息 → 重新求值（不同的消息 id 不复用缓存）
//   I-06 未命中 → 空串（宿主 index.ts:395-402 过滤空贡献，界面零痕迹）
//   I-07 导入中 / 自动记忆关闭 → 空串，且不检索、不记 miss
//   I-08 降级：宿主无 systemPrompt.context → 回退注册 agent/pre-step（旧行为保留）
//   I-09 context 通道不改写会话事件：用户消息正文保持原样（无 prepend）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout } from '../lib/fs.js'
import { upsertKnowledge } from '../lib/knowledge.js'
import { correctPreference } from '../lib/router.js'
import { RECALL_MARKER } from '../lib/protocol.js'
import {
  createRecallContext, lastUserIntent, registerRecall, RECALL_CONTEXT_NAME, RECALL_CONTEXT_ORDER
} from '../lib/inject.js'
import { MemoryState } from '../lib/state.js'

// 注意：不 import ../lib/index.js —— 它依赖宿主提供的 @deepseek-ai/schemastery，
// 本仓库没有 node_modules（其它测试同样不 import 入口）。接线逻辑已抽成 registerRecall，
// 正是为了让这里能对真实代码取证，而不是测一个替身。

const results = []
let passed = 0
const pending = []
function test(name, fn) {
  pending.push((async () => {
    try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
  })())
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-inject-hidden-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}
const logger = { info() {}, warn() {}, debug() {} }

/** 会话事件：data 形状与宿主 user/message 一致（{id, source:{kind}, content:[{type:'text'}]}）。 */
function userMessage(id, text, kind = 'user') {
  return { type: 'user/message', seq: 1, data: { id, source: { kind }, content: [{ type: 'text', text }] } }
}
function makeSession(id, events) {
  return { id, snapshotEvents: () => events }
}
/** 一条「用户打字 + 宿主注入块」的典型回合：注入块追加在真实用户消息之后。 */
function typicalEvents(text = 'pnpm 装依赖用什么', id = 'm-user') {
  return [
    userMessage('m-plugin', 'plugin:skill-catalog …', 'plugin'),
    userMessage(id, text),
    userMessage('m-ctx', '<system-reminder>\nCurrent runtime context. …\n</system-reminder>', 'runtime-context')
  ]
}

/** 播种一条可命中的偏好（triggers 含 pnpm）。 */
function seedPreference(root) {
  correctPreference(root, { key: '包管理器', value: 'pnpm（本机装依赖一律用 pnpm）', triggers: ['pnpm', '包管理器'] })
}

/** 记账 spy：只关心有没有检索/有没有记 miss。 */
function spyState(root) {
  const state = new MemoryState(root, logger)
  const calls = { miss: 0, recall: 0, recallEntries: [] }
  const origMiss = state.recordMiss.bind(state)
  const origRecall = state.recordRecall.bind(state)
  state.recordMiss = (entry) => { calls.miss += 1; return origMiss(entry) }
  state.recordRecall = (entry) => { calls.recall += 1; calls.recallEntries.push(entry); return origRecall(entry) }
  return { state, calls }
}

// ---- I-01 ~ I-07：contributor 本体（不依赖宿主） ----
test('I-01 通道形状：name/order/interpolate/text', () => {
  const root = newRoot('shape')
  const { state } = spyState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  assert.equal(contributor.name, RECALL_CONTEXT_NAME)
  assert.equal(contributor.order, RECALL_CONTEXT_ORDER, 'order 必须排在既有 context 之后')
  assert.equal(contributor.interpolate, false, '召回正文不得做变量插值')
  assert.equal(contributor.required, true, '关掉可选 runtime context 时召回也必须保留')
  assert.equal(typeof contributor.text, 'function')
  assert.equal(RECALL_CONTEXT_NAME, 'dsh-memory-spark:recall')
})

test('I-02 查询取自最后一条真实用户消息（跳过注入块）', () => {
  assert.equal(lastUserIntent(makeSession('s', typicalEvents()))?.text, 'pnpm 装依赖用什么')
  // 全是注入块 → 无意图
  assert.equal(lastUserIntent(makeSession('s', [
    userMessage('m-ctx', 'runtime context', 'runtime-context'),
    userMessage('m-plugin', 'plugin blob', 'plugin')
  ])), null)
  // 带召回标记的历史消息不算意图（防重放自激）
  assert.equal(lastUserIntent(makeSession('s', [userMessage('m-old', `${RECALL_MARKER}\n## 记忆召回`)])), null)
  // 没有 snapshotEvents 的宿主 → 安全返回 null
  assert.equal(lastUserIntent({ id: 'x' }), null)
})

test('I-03 命中：块首是召回标记，正文含标题与偏好段', () => {
  const root = newRoot('hit')
  seedPreference(root)
  const { state } = spyState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const text = contributor.text({ session: makeSession('sess-hit', typicalEvents()) })
  assert.ok(text.startsWith(RECALL_MARKER), '块首必须是召回标记')
  assert.ok(text.includes('## 记忆召回'), '缺召回标题')
  assert.ok(text.includes('### 偏好（长期有效）'), '缺偏好段')
})

test('I-04 文本稳定：同一条用户消息重复求值字节一致', () => {
  const root = newRoot('stable')
  seedPreference(root)
  const { state } = spyState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const session = makeSession('sess-stable', typicalEvents())
  const first = contributor.text({ session })
  const second = contributor.text({ session })
  const third = contributor.text({ session })
  assert.ok(first.length > 0)
  assert.equal(second, first, '第二次求值必须完全相同（否则宿主会重复追加快照）')
  assert.equal(third, first)
})

test('I-05 换一条用户消息 → 重新求值', () => {
  const root = newRoot('next')
  seedPreference(root)
  const { state } = spyState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const first = contributor.text({ session: makeSession('sess-next', typicalEvents('pnpm 装依赖用什么')) })
  const second = contributor.text({ session: makeSession('sess-next', typicalEvents('完全无关的另一个问题 xyzzy', 'm-user-2')) })
  assert.ok(first.startsWith(RECALL_MARKER))
  assert.notEqual(second, first, '新用户消息必须重新求值，不能复用上一条的缓存')
})

test('I-06 未命中 → v4 ② 仍携常驻侧写摘要且记 miss', () => {
  const root = newRoot('miss')
  seedPreference(root)
  const { state, calls } = spyState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const text = contributor.text({ session: makeSession('sess-miss', typicalEvents('qqqq zzzz 无关查询')) })
  assert.ok(text.startsWith(RECALL_MARKER), 'v4 ②：未命中仍携常驻侧写摘要')
  assert.ok(text.includes('### 使用者侧写'), 'v4 ②：常驻侧写摘要在场')
  assert.ok(!text.includes('## 记忆召回'), '未命中没有召回段')
  assert.equal(calls.miss, 1, '未命中应记一次 miss')
})

test('I-07 导入中 / 自动记忆关闭 → 空串且不检索', () => {
  const root = newRoot('gated')
  seedPreference(root)
  const { state, calls } = spyState(root)
  const importing = createRecallContext({ root, config: {}, state, logger, flags: { importing: true } })
  assert.equal(importing.text({ session: makeSession('s', typicalEvents()) }), '')
  assert.equal(calls.miss, 0, '导入期间不得检索/记 miss')

  // 自动记忆关闭：写 runtime config（enabled=false）
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ enabled: false }), 'utf8')
  const off = createRecallContext({ root, config: {}, state, logger })
  assert.equal(off.text({ session: makeSession('s', typicalEvents()) }), '')
  assert.equal(calls.miss, 0, '自动记忆关闭时不得检索/记 miss')
})

// ---- I-08 ~ I-09：接线（registerRecall —— 真实代码，不是替身） ----
function fakeCtx({ withContext }) {
  const registered = { contexts: [], sections: [], hooks: [], tools: [] }
  const disposers = []
  const systemPrompt = {
    section: (spec) => { registered.sections.push(spec); return () => {} }
  }
  if (withContext) {
    systemPrompt.context = (spec) => { registered.contexts.push(spec); return () => {} }
  }
  const ctx = {
    logger: () => logger,
    get: (name) => (name === 'systemPrompt' ? systemPrompt : undefined),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    on: (event, handler, opts) => { registered.hooks.push({ event, handler, opts }); return () => {} },
    tools: { register: (tool) => { registered.tools.push(tool); return () => {} } }
  }
  return { ctx, registered, disposers }
}

test('I-08 有 systemPrompt.context → 注册 context、不注册 agent/pre-step', () => {
  const root = newRoot('wire')
  seedPreference(root)
  const { ctx, registered, disposers } = fakeCtx({ withContext: true })
  const { state } = spyState(root)
  const result = registerRecall(ctx, { root, config: {}, state, logger })
  try {
    assert.equal(result.mode, 'context')
    assert.equal(result.name, RECALL_CONTEXT_NAME)
    assert.equal(registered.contexts.length, 1, '应注册且只注册一个召回 context')
    const spec = registered.contexts[0]
    assert.equal(spec.name, RECALL_CONTEXT_NAME)
    assert.equal(spec.order, RECALL_CONTEXT_ORDER)
    assert.equal(spec.interpolate, false)
    assert.equal(typeof spec.text, 'function')
    assert.equal(registered.hooks.filter((h) => h.event === 'agent/pre-step').length, 0,
      'context 通道生效时不得再挂 pre-step，否则同一回合会注入两次')
    // 接线后的 text 回调可用（index.js 用 withReuseSession 包了一层）
    const text = spec.text({ session: makeSession('sess-wire', typicalEvents()) })
    assert.ok(text.startsWith(RECALL_MARKER), '接线后的回调必须仍能产出召回块')
  } finally {
    for (const d of disposers) { try { d() } catch { /* ignore */ } }
  }
})

test('I-09 降级：无 systemPrompt.context → 回退 agent/pre-step', () => {
  const root = newRoot('fallback')
  const { ctx, registered, disposers } = fakeCtx({ withContext: false })
  const { state } = spyState(root)
  const result = registerRecall(ctx, { root, config: {}, state, logger })
  try {
    assert.equal(result.mode, 'pre-step')
    assert.equal(registered.contexts.length, 0)
    const hooks = registered.hooks.filter((h) => h.event === 'agent/pre-step')
    assert.equal(hooks.length, 1, '旧宿主必须回退到 pre-step 注入')
    assert.equal(hooks[0].opts?.prepend, true, 'pre-step 仍需 prepend 注册')
    assert.equal(typeof hooks[0].handler, 'function')
  } finally {
    for (const d of disposers) { try { d() } catch { /* ignore */ } }
  }
})

test('I-10 context 通道不改写会话事件（用户消息正文保持原样）', () => {
  const root = newRoot('no-rewrite')
  seedPreference(root)
  const events = typicalEvents()
  const before = JSON.parse(JSON.stringify(events))
  const { state } = spyState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  assert.ok(contributor.text({ session: makeSession('sess-nr', events) }).length > 0)
  assert.deepEqual(events, before, '求值不得改写会话事件（界面显示的消息正文必须保持原样）')
})

// ---- I-11 ~ I-13：v3.11 F4（pinnedOnHit 语义 + kn 的 why 透传）----
/** 精确记账 spy：同时收 recall / miss 的完整行，用来断言 why 与 pinnedOnly。 */
function captureState(root) {
  const state = new MemoryState(root, logger)
  const calls = { recall: [], miss: [] }
  state.recordRecall = (entry) => { calls.recall.push(entry) }
  state.recordMiss = (entry) => { calls.miss.push(entry) }
  return { state, calls }
}

test('I-11 pinned 零相关 → 不注入召回段、记普通 miss（无 pinnedOnly）；v4 ② 仍携常驻侧写摘要', () => {
  const root = newRoot('pinned-miss')
  correctPreference(root, { key: '大熊猫', value: '只吃竹子', triggers: ['大熊猫'], pinned: true })
  const { state, calls } = captureState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const text = contributor.text({ session: makeSession('sess-pm', typicalEvents('量子计算的退相干时间是多少', 'm-pm')) })
  assert.ok(text.startsWith(RECALL_MARKER), 'v4 ②：pinned 零相关时仍携常驻侧写摘要')
  assert.ok(text.includes('### 使用者侧写'), '常驻侧写摘要在场')
  assert.ok(!text.includes('## 记忆召回'), 'pinned 不再无条件进召回段：零相关时没有召回段')
  assert.equal(calls.recall.length, 0, '零相关不得记 recall')
  assert.equal(calls.miss.length, 1, '应记一次 miss')
  assert.equal(calls.miss[0].pinnedOnly, undefined, '普通 miss 不带 pinnedOnly')
})

test('I-12 pinned 真命中且无其它命中 → 注入该条，miss 记 pinnedOnly', () => {
  const root = newRoot('pinned-hit')
  correctPreference(root, { key: '知识参数集维护', value: '知识参数集维护走四步流程', triggers: ['参数集'], pinned: true })
  const { state, calls } = captureState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const text = contributor.text({ session: makeSession('sess-ph', typicalEvents('参数集怎么维护', 'm-ph')) })
  assert.ok(text.startsWith(RECALL_MARKER), 'pinned 真命中必须照常注入')
  assert.ok(text.includes('知识参数集维护'), '注入里应含这条偏好')
  assert.equal(calls.recall.length, 0, '没有实质命中 → 不算 recall')
  assert.equal(calls.miss.length, 1)
  assert.equal(calls.miss[0].pinnedOnly, true, 'pinnedOnly 概念保留：只由「pinned 真命中但无其它命中」触发')
})

test('I-13 kn 命中的 why 随召回落盘（面板才能说清为什么）', () => {
  const root = newRoot('kn-why')
  const up = upsertKnowledge(root, {
    domain: '金融',
    problemClass: '股指方向预测',
    title: '股指次日方向预测',
    intent: '预测下一交易日方向',
    triggers: ['股市', '方向'],
    method: { summary: '取三源事实→打分→加权→输出方向' },
    parameters: [{ key: 'news', label: '新闻', direction: 'up', weight: 0.28, min: 0.1, max: 0.45 }],
    normalized: true,
    evidence: [{ sessionId: 's-kn' }]
  })
  assert.equal(up.ok, true, `kn 播种失败：${up.message || ''}`)
  const { state, calls } = captureState(root)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const text = contributor.text({ session: makeSession('sess-kn', typicalEvents('股市方向预测怎么做', 'm-kn')) })
  assert.ok(text.includes('股指方向预测'), 'kn 应被注入（注入行给的是 领域/问题类 摘要）')
  const row = calls.recall[0]
  assert.ok(row, '应记一次 recall')
  const why = (row.why || []).find((w) => w.kind === 'kn')
  assert.ok(why, 'why 里必须有 kn 这条')
  assert.ok(why.breakdown && typeof why.breakdown === 'object', 'kn 的 breakdown 不能是 null')
  assert.ok(Number(why.breakdown.triggerHits) >= 1, `triggerHits 应 ≥1，实际 ${JSON.stringify(why.breakdown)}`)
})

// ---- 汇总 ----
await Promise.all(pending)
const failed = results.filter((r) => r[0] === 'FAIL')
for (const row of failed) console.log(`FAIL ${row[1]}\n     ${row[2]}`)
console.log(`\ninject-hidden: ${passed}/${results.length} passed`)
fs.rmSync(TMP, { recursive: true, force: true })
if (failed.length) process.exit(1)

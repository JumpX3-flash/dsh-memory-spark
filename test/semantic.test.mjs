/**
 * v5 本地语义检索：不依赖模型文件与 onnxruntime 的单测。
 *
 * 原则：测试环境可能没有模型/运行时（CI、别人机器），所以这里只测
 * 「分词 → 编码 → 余弦 → 融合 → 索引读写」这些纯逻辑，以及
 * 「语义关闭 / 引擎不可用时必须逐字节退回纯词法」这条回归护栏。
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  SEM_DEFAULTS, semanticConfig, basicTokens, wordPiece, encode, l2normalize, cosine,
  blendScore, docTextFor, docVector, loadDocIndex, ensureDocVectors, getEmbedder,
  queryVecCached, warmQuery, resetEmbedder, queryCacheSize, semanticStatus, sha1,
  KEY_MIN_CHARS, KEY_MAX_CHARS, keyPointLooksReadable, extractKeyPoint, buildKeyMap,
  docKeyVector, segmentOf, cutCharsSafely, loadSecondaryIndex,
  withBudget, semanticWarmStats
} from '../lib/semantic.js'
import { resolveSemanticSettings, SEMANTIC_DEFAULTS, sanitizeRuntimeConfig } from '../lib/config.js'
import { refreshDocVectors, refreshInFlightNow } from '../lib/semantic-docs.js'
import { searchMemories, loadPreferences, semanticDiagnosis } from '../lib/router.js'
import { correctPreference } from '../lib/router.js'

let pass = 0
let fail = 0
function ok(cond, name) {
  if (cond) { pass++; console.log(`PASS  ${name}`) } else { fail++; console.log(`FAIL  ${name}`) }
}
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), `${name} (got ${JSON.stringify(a)})`) }

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'dsh-sem-'))

// ── 分词 ────────────────────────────────────────────────────────────────
eq(basicTokens('你好AI世界'), ['你', '好', 'ai', '世', '界'], 'basicTokens：中文按字切、英文转小写')
eq(basicTokens('a,b。 c'), ['a', ',', 'b', '。', 'c'], 'basicTokens：标点独立成 token（BERT 词表里本来就有）、空白切分')
eq(basicTokens('AbC', { lowerCase: false }), ['AbC'], 'basicTokens：可关小写')

const vocab = new Map([['[PAD]', 0], ['[UNK]', 100], ['[CLS]', 101], ['[SEP]', 102], ['你', 200], ['好', 201], ['##们', 202]])
eq(wordPiece('你', vocab), ['你'], 'wordPiece：单字命中')
eq(wordPiece('zzz', vocab), ['[UNK]'], 'wordPiece：未登录词回 [UNK]')
eq(wordPiece('你们', new Map([['你', 1], ['##们', 2]])), ['你', '##们'], 'wordPiece：贪心最长匹配 + ## 续片')

const ids = encode('你好', vocab, { maxLen: 16 })
eq([ids[0], ids[1], ids[2], ids[ids.length - 1]], [101, 200, 201, 102], 'encode：[CLS] 开头、[SEP] 结尾')
const long = encode('你'.repeat(50), vocab, { maxLen: 8 })
eq(long.length, 8, 'encode：按 maxLen 截断')
eq(long[long.length - 1], 102, 'encode：截断后仍以 [SEP] 结尾')

// ── 向量 ────────────────────────────────────────────────────────────────
const v = l2normalize(new Float32Array([3, 4]))
ok(Math.abs(Math.hypot(v[0], v[1]) - 1) < 1e-6, 'l2normalize：单位长度')
ok(Math.abs(cosine(new Float32Array([1, 0]), new Float32Array([1, 0])) - 1) < 1e-6, 'cosine：同向 = 1')
ok(Math.abs(cosine(new Float32Array([1, 0]), new Float32Array([0, 1]))) < 1e-6, 'cosine：正交 = 0')
ok(cosine(new Float32Array([1]), new Float32Array([1, 2])) === 0, 'cosine：维度不符返回 0 不抛')

// ── 融合打分 ────────────────────────────────────────────────────────────
const below = blendScore(1, 0.3, { minCos: 0.52, boost: 2 })
ok(below.used === false && below.score === 1, 'blendScore：低于 minCos 不加分')
const atGate = blendScore(1, 0.52, { minCos: 0.52, boost: 2 })
ok(atGate.used === true && atGate.bonus > 0, 'blendScore：恰在 minCos 上加分')
const strong = blendScore(0, 0.8, { minCos: 0.52, boost: 2 })
ok(Math.abs(strong.score - 2 * 0.64) < 1e-9, 'blendScore：boost * cos²')
ok(blendScore(3, 0.9, { minCos: 0.52, boost: 2 }).score > 3, 'blendScore：纯词法分只增不减')

// ── 配置 ────────────────────────────────────────────────────────────────
eq(semanticConfig({}).minCos, SEM_DEFAULTS.minCos, 'semanticConfig：缺省 minCos')
eq(semanticConfig({ semantic: { minCos: 0.7, enabled: true } }).minCos, 0.7, 'semanticConfig：嵌套段覆盖')
eq(semanticConfig({ semanticMinCos: 0.6 }).minCos, 0.6, 'semanticConfig：扁平键覆盖')
eq(semanticConfig({ semantic: { enabled: 'yes' } }).enabled, false, 'semanticConfig：enabled 只认 true')
eq(semanticConfig({ enabled: true, minCos: 0.4 }).minCos, 0.4, 'semanticConfig：已归一化配置可透传')

eq(resolveSemanticSettings(tmpRoot, {}).enabled, false, 'resolveSemanticSettings：默认关')
const clamped = resolveSemanticSettings(tmpRoot, { semantic: { minCos: 5, boost: 99, maxLen: 99999 } })
ok(clamped.minCos === 0.95 && clamped.boost === 10 && clamped.maxLen === 512, 'resolveSemanticSettings：越界夹紧')
const neg = resolveSemanticSettings(tmpRoot, { semantic: { boost: -3, maxDocs: 0, threads: 0 } })
ok(neg.boost === 0 && neg.maxDocs === 1 && neg.threads === 1, 'resolveSemanticSettings：下界夹紧')
ok(sanitizeRuntimeConfig({ semantic: null }).repaired.includes('semantic'), 'sanitizeRuntimeConfig：semantic 段为 null 被丢弃')
ok(SEMANTIC_DEFAULTS.enabled === false, 'SEMANTIC_DEFAULTS：默认关闭')

// ── 文档文本 ────────────────────────────────────────────────────────────
const prefText = docTextFor('pref', { id: 'pref-1', key: '包管理器', value: 'pnpm', triggers: ['依赖'] }, { textChars: 200 })
ok(prefText.includes('包管理器') && prefText.includes('pnpm') && prefText.includes('依赖'), 'docTextFor(pref)：标题+正文+触发词')
const epText = docTextFor('ep', { id: 'ep-1', title: '会话标题', summary: '摘要正文', triggers: ['记忆'] }, { textChars: 200 })
ok(epText.includes('会话标题') && includes('摘要正文', epText), 'docTextFor(ep)：标题+摘要')
const capText = docTextFor('cap', { id: 'cap-1', name: '生成周报', description: '说明', triggers: ['周报'] }, { textChars: 200 })
ok(capText.includes('生成周报') && capText.includes('周报'), 'docTextFor(cap)：名称+触发词')
const knText = docTextFor('kn', { id: 'kn-1', title: '股指方向预测', summary: '方法', problemClass: '股指方向预测' }, { textChars: 200 })
ok(knText.includes('方法'), 'docTextFor(kn)：摘要入文本')
const longText = docTextFor('pref', { id: 'x', key: 'k', value: 'v'.repeat(1000) }, { textChars: 50 })
ok(longText.length <= 50, 'docTextFor：按 textChars 截断')
function includes(needle, hay) { return String(hay || '').includes(needle) }

// ── 索引读写 ────────────────────────────────────────────────────────────
const emptyIdx = loadDocIndex(tmpRoot, { enabled: true })
ok(emptyIdx.count === 0 && emptyIdx.docs.size === 0, 'loadDocIndex：无文件返回空索引')
ok(docVector(emptyIdx, 'pref-1', 512) === null, 'docVector：缺失条目返回 null')

const fakeIdx = { dim: 4, docs: new Map([['a', { h: 'x', vec: new Float32Array([1, 0, 0, 0]) }]]) }
ok(docVector(fakeIdx, 'a', 4).length === 4, 'docVector：命中返回向量')
ok(docVector(fakeIdx, 'a', 512) === null, 'docVector：维度不符返回 null')

const disabled = await ensureDocVectors(tmpRoot, [{ id: 'a', text: 'x' }], { enabled: false })
ok(disabled.ok === false && disabled.reason === 'disabled', 'ensureDocVectors：关闭时如实返回 disabled')

// 伪造索引文件可被读回（不跑模型）
// 磁盘格式是 **int8 量化**：1 维 1 字节（v/127 还原），不是 Float32 原始字节
const q8 = (floats) => Buffer.from(floats.map((x) => Math.max(-127, Math.min(127, Math.round(x * 127))) & 0xff)).toString('base64')
mkdirSync(path.join(tmpRoot, '.models'), { recursive: true })
writeFileSync(path.join(tmpRoot, '.models', 'semantic-index.json'), JSON.stringify({
  model: 'bge-small-zh-v1.5', dim: 2, docs: { 'pref-9': { h: sha1('abc'), v: q8([0.6, 0.8]) } }
}))
const readBack = loadDocIndex(tmpRoot, { enabled: true })
ok(readBack.count === 1 && Math.abs(docVector(readBack, 'pref-9', 2)[1] - 0.8) < 0.01, 'loadDocIndex：从磁盘读回向量（int8 量化精度内）')

// ── 引擎缺失时的降级 ────────────────────────────────────────────────────
resetEmbedder()
const semCfgOff = { ...SEM_DEFAULTS, enabled: true }
const engine = await getEmbedder(tmpRoot, semCfgOff)
ok(engine.ok === false, 'getEmbedder：模型文件缺失 → ok:false')
ok(typeof engine.reason === 'string' && engine.reason.length > 0, 'getEmbedder：给出原因而不是抛错')
ok(await warmQuery(tmpRoot, '随便问问', semCfgOff) === null, 'warmQuery：引擎不可用返回 null')
ok(queryVecCached('随便问问') === null, 'queryVecCached：没预热就是 null')
const st = await semanticStatus(tmpRoot, semCfgOff)
ok(st.enabled === true && st.engine !== 'ready' && st.modelPresent === false, 'semanticStatus：如实报告缺模型')
resetEmbedder()

// ── 回归护栏：语义不可用时结果必须与纯词法完全一致 ──────────────────────
const root2 = mkdtempSync(path.join(tmpdir(), 'dsh-sem2-'))
correctPreference(root2, { kind: 'pref', key: '包管理器', value: '本机装依赖一律用 pnpm', triggers: ['依赖', 'pnpm'] })
const plain = searchMemories(root2, '依赖怎么装', {})
const semOn = searchMemories(root2, '依赖怎么装', { semanticEnabled: true, semanticMinCos: 0.52, semanticBoost: 2 })
eq(semOn.hits.map((h) => h.id), plain.hits.map((h) => h.id), '语义开启但无向量 → 命中与纯词法完全一致')
eq(semOn.chars, plain.chars, '语义开启但无向量 → 注入字符数一致')

// 有向量、无查询缓存时同样只走词法（context 通道的真实情形）
mkdirSync(path.join(root2, '.models'), { recursive: true })
writeFileSync(path.join(root2, '.models', 'semantic-index.json'), JSON.stringify({
  model: 'bge-small-zh-v1.5', dim: 2, docs: { [plain.hits[0]?.id || 'x']: { h: 'h', v: q8([1, 0]) } }
}))
const semNoQuery = searchMemories(root2, '依赖怎么装', { semanticEnabled: true })
eq(semNoQuery.hits.map((h) => h.id), plain.hits.map((h) => h.id), '有索引但无查询向量 → 仍退回词法')

rmSync(tmpRoot, { recursive: true, force: true })
rmSync(root2, { recursive: true, force: true })

// ── 接线：预热必须挂在 session/event，不能挂 agent/pre-step ────────────────
// 宿主先 assemble 再派发 pre-step（dsh-agent-loop/src/agent.ts:296 vs :298），
// context 的 text 又是同步的：挂在 pre-step 的预热对同一回合无用，还可能让召回块
// 在同一回合内变化、被重复注入。这条用例把这个约束钉住。
{
  const { registerRecall } = await import('../lib/inject.js')
  const { MemoryState } = await import('../lib/state.js')
  const { ensureLayout } = await import('../lib/fs.js')
  const root3 = mkdtempSync(path.join(tmpdir(), 'dsh-sem-wire-'))
  ensureLayout(root3)
  const events = []
  const systemPrompt = { section: () => () => {}, context: () => () => {} }
  const ctx = {
    logger: () => console,
    get: (name) => (name === 'systemPrompt' ? systemPrompt : undefined),
    effect: (fn) => { const d = fn(); return () => { try { d?.() } catch { /* ignore */ } } },
    on: (event) => { events.push(event); return () => {} },
    tools: { register: () => () => {} }
  }
  const mode = registerRecall(ctx, { root: root3, config: {}, state: new MemoryState(root3, console), logger: console })
  eq(mode.mode, 'context', '宿主有 context 通道时走 context')
  eq(events.filter((e) => e === 'agent/pre-step').length, 0, 'context 模式下不挂 agent/pre-step（否则同回合重复注入）')
  eq(events.filter((e) => e === 'session/event').length, 1, '语义预热挂在 session/event 上')
  rmSync(root3, { recursive: true, force: true })
}

// ── 回归：运行期 config.json 必须压过插件 Config 的 semantic 段 ──────────────
// 旧实现一见 config.semantic / config.semanticEnabled 就跳过运行期配置，而插件 Config 自带
// semantic:{enabled:false} → 设置页把语义打开也永远不生效（线上真实踩过）。
{
  const root4 = mkdtempSync(path.join(tmpdir(), 'dsh-sem-prec-'))
  correctPreference(root4, { kind: 'pref', key: '包管理器', value: '本机装依赖一律用 pnpm', triggers: ['依赖', 'pnpm'] })
  const target = loadPreferences(root4)[0].id
  mkdirSync(path.join(root4, '.models'), { recursive: true })
  // 查询向量与文档向量同向 → cos=1，必定拿到 bonus（用缺省 512 维，免得动 dim 白名单）
  const v512 = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))
  writeFileSync(path.join(root4, '.models', 'semantic-index.json'), JSON.stringify({
    model: 'bge-small-zh-v1.5', dim: 512, docs: { [target]: { h: 'h', v: q8(v512) } }
  }))
  writeFileSync(path.join(root4, 'config.json'), JSON.stringify({ semantic: { enabled: true, minCos: 0.1, boost: 10 } }))
  const pluginCfg = { semantic: { enabled: false } }
  const queryVec = Float32Array.from(v512)
  // P0-1：这条回归钉的是「运行期 config.json 的语义开关压过插件 Config」，
  // 证据取 v6.1 的补分路径 → 显式 arm:'off'，避免臂开启后 score 不再被 boost 改动。
  // 用精确 ASCII 技术词 pnpm 触发；本用例测的是语义配置优先级，不是偏好意图闸。
  const withPluginCfg = searchMemories(root4, 'pnpm 怎么装', { ...pluginCfg, semanticArm: 'off', queryVec })
  const plain4 = searchMemories(root4, 'pnpm 怎么装', { semanticEnabled: false, queryVec })
  ok(withPluginCfg.hits[0]?.score > plain4.hits[0]?.score,
    'config.json 开语义时，插件 Config 的 semantic.enabled:false 不能把它盖掉')
  const explicitOff = searchMemories(root4, 'pnpm 怎么装', { ...pluginCfg, semanticEnabled: false, queryVec })
  eq(explicitOff.hits[0]?.score, plain4.hits[0]?.score, '显式 semanticEnabled:false 仍然最高优先级')
  rmSync(root4, { recursive: true, force: true })
}

// ── v6.1 T1.5：语义放行（词法零命中的高余弦情节可以补位，但不抢位次） ──────────
{
  const root5 = mkdtempSync(path.join(tmpdir(), 'dsh-sem-admit-'))
  mkdirSync(path.join(root5, 'index'), { recursive: true })
  mkdirSync(path.join(root5, '.models'), { recursive: true })
  const epId = 'ep-admit1'
  writeFileSync(path.join(root5, 'index', 'episodes.jsonl'), JSON.stringify({
    id: epId,
    sessionId: 's-admit1',
    title: '底部导航栏的图标间距对齐',
    summary: '把底部导航栏图标间距统一为 24 像素并复核。',
    triggers: ['导航栏', '间距'],
    scope: 'global',
    createdAt: '2026-01-01T00:00:00Z'
  }) + '\n')
  const v512 = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))
  writeFileSync(path.join(root5, '.models', 'semantic-index.json'), JSON.stringify({
    model: 'bge-small-zh-v1.5', dim: 512, docs: { [epId]: { h: 'h', v: q8(v512) } }
  }))
  // 查询与情节正文/标题/触发词零词法重叠，只有语义同向
  const query = '季度汇报的排版口径'
  const queryVec = Float32Array.from(v512)
  // 显式 arm:'off'：本段测的是 v6.1 放行（admitMax/语义分）的旧行为，臂的行为在下一段单独测。
  // 显式给 admitMax：2026-12-19 起自动注入缺省不放行纯语义（admitMax/armAdmitMax 缺省 0）
  const base = { semanticEnabled: true, semanticMinCos: 0.1, semanticBoost: 6, semanticArm: 'off', semanticAdmitMax: 1, queryVec }
  const off5 = searchMemories(root5, query, { ...base, semanticAdmit: false })
  eq(off5.hits.filter((h) => h.id === epId).length, 0, 'T1.5：关掉放行时，纯语义候选不进注入')
  const on5 = searchMemories(root5, query, { ...base })
  const admitted5 = on5.hits.find((h) => h.id === epId)
  ok(Boolean(admitted5), 'T1.5：开着放行时，词法零命中的高余弦情节被补进来')
  ok(admitted5?.semanticOnly === true, 'T1.5：放行条目带 semanticOnly 标记（审计/面板可区分）')
  eq(admitted5?.score, 3, 'T1.5：放行分固定等于过线分，不抢词法命中的位次')
  const capped5 = searchMemories(root5, query, { ...base, semanticAdmitMax: 0 })
  eq(capped5.hits.filter((h) => h.id === epId).length, 0, 'T1.5：semanticAdmitMax=0 即关闭放行')
  // 运行期 config.json 的 semantic.admit 必须能关掉放行（设置页/手改的唯一正确入口）
  writeFileSync(path.join(root5, 'config.json'), JSON.stringify({
    semantic: { enabled: true, minCos: 0.1, boost: 6, admit: false }
  }))
  const rtOff5 = searchMemories(root5, query, { queryVec })
  eq(rtOff5.hits.filter((h) => h.id === epId).length, 0, 'T1.5：config.json 的 semantic.admit:false 生效')
  const diag5 = semanticDiagnosis(root5, query, { queryVec })
  eq([diag5.enabled, diag5.admit], [true, false], 'T1.5：语义诊断如实报告 admit 开关')
  rmSync(root5, { recursive: true, force: true })
}

// ── P0-1（2026-12-17）：语义独立召回臂 + RRF 融合 ─────────────────────────
// 合成 index/向量，不依赖 ONNX：查询向量 (1,0,…)；epA/epB/epD 与查询同向（cos=1），
// epC 只有 cos≈0.6（低于 minCos=0.8）。epA 词法可命中（triggers 含「导航栏」/「间距」），
// epB/epC/epD 与查询零词法重叠。
{
  const root6 = mkdtempSync(path.join(tmpdir(), 'dsh-sem-arm-'))
  mkdirSync(path.join(root6, 'index'), { recursive: true })
  mkdirSync(path.join(root6, '.models'), { recursive: true })
  const epRow = (id, title, summary, triggers, extra = {}) => JSON.stringify({
    id, sessionId: `s-${id}`, title, summary, triggers, scope: 'global',
    createdAt: '2026-01-01T00:00:00Z', ...extra
  }) + '\n'
  writeFileSync(path.join(root6, 'index', 'episodes.jsonl'), [
    epRow('ep-arm-a', '底部导航栏间距复核', '把底部导航栏图标间距统一为 24 像素。', ['导航栏', '间距']),
    epRow('ep-arm-b', '季度汇报排版口径', '季度汇报统一字号与行距。', ['排版', '字号']),
    epRow('ep-arm-c', '配色板的冷暖平衡', '配色板偏冷色，整体调暖一点。', ['配色', '冷暖']),
    epRow('ep-arm-d', '导出文件的命名规则', '导出文件统一用日期前缀命名。', ['导出', '命名'], { pinned: true })
  ].join(''))
  const v512 = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))
  const vC = Array.from({ length: 512 }, (_, i) => (i === 0 ? 0.6 : (i === 1 ? 0.8 : 0)))
  writeFileSync(path.join(root6, '.models', 'semantic-index.json'), JSON.stringify({
    model: 'bge-small-zh-v1.5',
    dim: 512,
    docs: {
      'ep-arm-a': { h: 'h', v: q8(v512) },
      'ep-arm-b': { h: 'h', v: q8(v512) },
      'ep-arm-c': { h: 'h', v: q8(vC) },
      'ep-arm-d': { h: 'h', v: q8(v512) }
    }
  }))
  const query = '导航栏间距'
  const queryVec = Float32Array.from(v512)
  // 等权（semW=1）跑主段落，下面再单独测加权（P0-1b）
  const base6 = { semanticEnabled: true, semanticMinCos: 0.8, semanticBoost: 6, queryVec, semanticArmSemWeight: 1, semanticArmAdmitMax: 1, semanticAdmitMax: 1 }
  const ids = (r) => r.hits.map((h) => h.id)
  const find = (r, id) => r.hits.find((h) => h.id === id)

  // arm off = v6.1 逐字节旧行为：词法命中不写 lexRank，纯语义只走 admit 分支
  const off6 = searchMemories(root6, query, { ...base6, semanticArm: 'off' })
  ok(find(off6, 'ep-arm-a')?.lexRank === undefined, 'arm off：词法命中不带 lexRank（返回结构不变）')
  ok(find(off6, 'ep-arm-a')?.why?.semantic?.arm === undefined, 'arm off：why.semantic 不带 arm 字段')
  ok(find(off6, 'ep-arm-b')?.why?.semantic?.admitted === true, 'arm off：纯语义走 v6.1 admit 分支（admitted:true）')
  eq(ids(off6).filter((id) => id === 'ep-arm-c').length, 0, 'arm off：cos 低于 minCos 不放行')
  eq(ids(off6).filter((id) => id.startsWith('ep-arm-')).length <= 2, true, 'arm off：admitMax 缺省 1（只补 1 条纯语义）')

  // arm on（默认）：纯语义 ep 进 hits，why.semantic 带 arm:'rrf'
  const plain6 = searchMemories(root6, query, { semanticEnabled: false, queryVec })
  const on6 = searchMemories(root6, query, base6)
  const hitA = find(on6, 'ep-arm-a')
  const hitB = find(on6, 'ep-arm-b')
  ok(hitA?.why?.semantic?.arm === 'rrf', 'arm rrf：词法命中也带 why.semantic.arm=rrf')
  eq([hitA?.lexRank, hitA?.why?.semantic?.semRank], [1, 1], 'arm rrf：词法头名 lexRank=1、语义头名 semRank=1')
  ok(Math.abs(hitA.rrf - 2 / 61) < 1e-3, `arm rrf：fused = 2/(k+1)（got ${hitA && hitA.rrf}）`)
  eq(hitA?.score, find(plain6, 'ep-arm-a')?.score, 'arm rrf：applySemantic 不再改 score（与纯词法同分）')
  ok(hitB?.semanticOnly === true && hitB?.lexRank === undefined, 'arm rrf：词法零命中的 ep 由语义臂补进来（semanticOnly）')
  ok(hitB?.why?.semantic?.arm === 'rrf' && Number.isInteger(hitB?.why?.semantic?.semRank), 'arm rrf：纯语义条目带 semRank')
  eq(ids(on6).filter((id) => id === 'ep-arm-c').length, 0, 'arm rrf：cos<minCos 的 ep 不进语义池')
  ok(ids(on6).indexOf('ep-arm-a') < ids(on6).indexOf('ep-arm-b'), 'arm rrf：fused 高者靠前（词法+语义 > 纯语义）')
  eq(on6.hits[0]?.id, 'ep-arm-d', 'arm rrf：pinned 仍然排第一')
  ok(!hitA?.pinned, 'arm rrf：非 pinned 条目不被误标')

  // armAdmitMax 生效：池里 epB/epD 都是纯语义候选，cap=1 只放 1 条，cap=2 放 2 条
  const capOne = searchMemories(root6, query, { ...base6, semanticArmAdmitMax: 1 })
  const capTwo = searchMemories(root6, query, { ...base6, semanticArmAdmitMax: 2 })
  const capZero = searchMemories(root6, query, { ...base6, semanticArmAdmitMax: 0 })
  const pure = (r) => r.hits.filter((h) => h.semanticOnly === true).length
  // pinned 是必注语义：不占放行名额，所以 cap=1 时 = 1 条普通 + 1 条 pinned(ep-arm-d)
  eq(pure(capOne), 2, 'armAdmitMax=1：1 条普通 + pinned 必注 1 条（pinned 不占名额）')
  ok(ids(capOne).includes('ep-arm-d'), 'armAdmitMax=1：pinned 纯语义候选不被名额挤掉')
  eq(pure(capTwo), 2, 'armAdmitMax=2：放 2 条纯语义')
  eq(pure(capZero), 0, 'armAdmitMax=0：不补纯语义候选')

  // armKinds 生效：只允许 ep 时，纯语义 ep 照放；限制成 pref 时一条都不放
  eq(pure(searchMemories(root6, query, { ...base6, semanticArmKinds: 'pref' })), 0, 'armKinds=pref：纯语义 ep 不放行')
  ok(find(searchMemories(root6, query, { ...base6, semanticArmKinds: 'ep' }), 'ep-arm-b')?.semanticOnly === true,
    'armKinds=ep：纯语义 ep 正常放行')

  // armPool 生效：池子只留语义头名 → epB 不再进池，也就不会被放行
  eq(pure(searchMemories(root6, query, { ...base6, semanticArmPool: 1 })), 0, 'armPool=1：池子外的纯语义候选不放行')

  // ── P0-1b（2026-12-17）：加权 RRF ────────────────────────────────────────
  // 默认权重来自扫描（armSemWeight=0.5）；不显式传时要落到默认值上
  const def6 = searchMemories(root6, query, { semanticEnabled: true, semanticMinCos: 0.8, semanticBoost: 6, queryVec })
  eq(find(def6, 'ep-arm-a')?.why?.semantic?.semWeight, 0.5, 'armSemWeight 缺省 0.5（扫描选定值）')
  ok(Math.abs((find(def6, 'ep-arm-a')?.rrf ?? 0) - (1 / 61 + 0.5 / 61)) < 1e-9, `加权 fused = 1/(k+lex)+w/(k+sem)（got ${find(def6, 'ep-arm-a')?.rrf}）`)

  // semW=0：语义项整项归零 → 纯词法条目顺序与「语义全关」完全一致，纯语义条目 rrf=0
  const w0 = searchMemories(root6, query, { ...base6, semanticArmSemWeight: 0 })
  eq(ids(w0).filter((id) => !find(w0, id)?.semanticOnly), ids(plain6), 'semW=0：词法条目顺序 == 纯词法排序')
  eq(find(w0, 'ep-arm-b')?.rrf, 0, 'semW=0：纯语义候选 fused 归零')
  eq(find(w0, 'ep-arm-a')?.why?.semantic?.rrf, Math.round((1 / 61) * 1e4) / 1e4, 'semW=0：词法头名 fused = 1/(k+1)')

  // 权重单调：semW 越大，同一条目的语义项越大（rrf 线性于 w）
  const wLow = searchMemories(root6, query, { ...base6, semanticArmSemWeight: 0.2 })
  const wHigh = searchMemories(root6, query, { ...base6, semanticArmSemWeight: 1 })
  const rrfOf = (r, id) => find(r, id)?.why?.semantic?.rrf ?? 0
  ok(rrfOf(wHigh, 'ep-arm-a') > rrfOf(wLow, 'ep-arm-a'), 'semW 越大：双命中条目 fused 更高')
  ok(rrfOf(wHigh, 'ep-arm-b') > rrfOf(wLow, 'ep-arm-b'), 'semW 越大：纯语义条目 fused 更高')
  eq(Math.round((rrfOf(wHigh, 'ep-arm-a') - rrfOf(wLow, 'ep-arm-a')) * 1e4), Math.round(((0.8 / 61) * 1e4)), '权重差与 (Δw)/(k+semRank) 成正比')

  rmSync(root6, { recursive: true, force: true })
}

// ── P0-1c（2026-12-17）：变体 D「promote-only floor」不变量 ────────────────────
// 合成夹具：x 词法 rank1 但向量与查询正交（出池）；y 词法 rank2 且 cos=1（语义 rank1）；
// z 词法完全不命中、只有语义。目的：验证 floor 不许把 y 抬到 x 之前，纯语义 z 只能垫底。
{
  const root7 = mkdtempSync(path.join(tmpdir(), 'dsh-sem-floor-'))
  mkdirSync(path.join(root7, 'index'), { recursive: true })
  mkdirSync(path.join(root7, '.models'), { recursive: true })
  const row7 = (id, title, triggers) => JSON.stringify({
    id, sessionId: `s-${id}`, title, summary: title, triggers, scope: 'global',
    createdAt: '2026-01-01T00:00:00Z'
  }) + '\n'
  writeFileSync(path.join(root7, 'index', 'episodes.jsonl'), [
    row7('ep-f-a', 'alpha beta 双词命中', ['alpha', 'beta']),
    row7('ep-f-b', 'alpha 单词命中', ['alpha']),
    row7('ep-f-c', '纯语义条目', ['gamma'])
  ].join(''))
  const v512 = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))
  const vOrth = Array.from({ length: 512 }, (_, i) => (i === 1 ? 1 : 0))
  writeFileSync(path.join(root7, '.models', 'semantic-index.json'), JSON.stringify({
    model: 'bge-small-zh-v1.5',
    dim: 512,
    docs: {
      'ep-f-a': { h: 'h', v: q8(vOrth) },
      'ep-f-b': { h: 'h', v: q8(v512) },
      'ep-f-c': { h: 'h', v: q8(v512) }
    }
  }))
  const query7 = 'alpha beta'
  const queryVec7 = Float32Array.from(v512)
  const b7 = { semanticEnabled: true, semanticMinCos: 0.8, semanticBoost: 6, queryVec: queryVec7, semanticArmAdmitMax: 1 }
  const idsOf = (r) => r.hits.map((h) => h.id)
  const at7 = (r, id) => r.hits.find((h) => h.id === id)

  // arm=floor（严格档）：词法名次原样保留，语义不得把 ep-f-b 抬到 ep-f-a 之前
  const floor7 = searchMemories(root7, query7, { ...b7, semanticArm: 'floor', semanticArmSemWeight: 1 })
  eq(at7(floor7, 'ep-f-a')?.why?.semantic?.lexRank, 1, 'floor 夹具：ep-f-a 词法 rank1（双词命中）')
  eq(at7(floor7, 'ep-f-b')?.why?.semantic?.lexRank, 2, 'floor 夹具：ep-f-b 词法 rank2（单词命中）')
  eq(at7(floor7, 'ep-f-a')?.why?.semantic?.semRank, null, 'floor 夹具：ep-f-a 向量正交 → 语义出池（semRank=null）')
  eq(idsOf(floor7).slice(0, 2).join(','), 'ep-f-a,ep-f-b', 'floor：语义不得把单词命中的 ep-f-b 抬到双词命中之前')
  eq(at7(floor7, 'ep-f-a')?.why?.semantic?.effRank, 1, 'floor：ep-f-a 有效名次 = 词法名次 1')
  eq(at7(floor7, 'ep-f-b')?.why?.semantic?.effRank, 2, 'floor：ep-f-b 有效名次 = 词法名次 2')
  eq(at7(floor7, 'ep-f-a')?.why?.semantic?.promoted, false, 'floor：ep-f-a 没有被提前')
  eq(idsOf(floor7)[idsOf(floor7).length - 1], 'ep-f-c', 'floor：纯语义条目排在所有词法命中之后')
  eq(at7(floor7, 'ep-f-c')?.semanticOnly, true, 'floor：ep-f-c 是纯语义放行')
  eq(at7(floor7, 'ep-f-c')?.why?.semantic?.effRank, null, 'floor：纯语义条目 effRank 记 null（不占词法名次）')

  // 权重不影响 floor 的排序（floor 只重排名次，不改打分）→ semW 0 / 1 名次完全一致
  const floorW0 = searchMemories(root7, query7, { ...b7, semanticArm: 'floor', semanticArmSemWeight: 0 })
  eq(idsOf(floorW0).join(','), idsOf(floor7).join(','), 'floor：semW 不影响名次（0 与 1 同序）')

  // arm=floor-min（对照档）：名次用 min(词法, 融合)；本夹具里两条都落到 1 → 按词法名次决胜，
  // 所以这条不退让。跨条目跃迁（真数据 3 条变差）由 bench/out/invariant-table.md 举证。
  const fmin7 = searchMemories(root7, query7, { ...b7, semanticArm: 'floor-min', semanticArmSemWeight: 1 })
  eq(idsOf(fmin7).slice(0, 2).join(','), 'ep-f-a,ep-f-b', 'floor-min：同分名次时按词法名次决胜（ep-f-a 仍在前）')
  eq(at7(fmin7, 'ep-f-a')?.why?.semantic?.effRank, 1, 'floor-min：ep-f-a 有效名次 = 1')
  eq(at7(fmin7, 'ep-f-b')?.why?.semantic?.effRank, 1, 'floor-min：ep-f-b 有效名次也 = 1（融合名次 1 被词法下限夹住）')

  // armKinds / admit 的旧语义在 floor 档仍然成立
  eq(at7(floor7, 'ep-f-c')?.semanticOnly, true, 'floor：纯语义放行仍受 armKinds 约束（ep 放行）')
  eq(searchMemories(root7, query7, { ...b7, semanticArm: 'floor', semanticArmKinds: 'kn' }).hits.filter((h) => h.semanticOnly).length, 0,
    'floor：armKinds=kn 时纯语义 ep 不放行')

  rmSync(root7, { recursive: true, force: true })
}

// ============================================================ P0-3 要点臂
{
  // ---- 段落切取：只认「需求：」这类带标签的段，且剥掉标签本身
  const md = '\n需求：家用dsh跑deepseek1214推荐什么配置，台式机，从主板内存GPU硬盘散热电源到性价比都要考虑一下；结果：…推荐清单如下；工具：skill/x；轮次：2\n'
  const seg = segmentOf(md, '需求')
  ok(seg.startsWith('家用dsh'), 'segmentOf：取到「需求」段并剥掉标签')
  ok(!seg.includes('结果'), 'segmentOf：在下一个标签处分段')

  // ---- 质量闸：表格残渣/半截英文/纯数字都进不了要点臂
  eq(keyPointLooksReadable('项目 上一版判断 现在 变化原因 --- --- --- --- 270KP 过配'), false, '质量闸：markdown 表格残渣被拒')
  eq(keyPointLooksReadable('{"type":"callout","tone":"info","content":"x"}'), false, '质量闸：JSON 残渣被拒')
  eq(keyPointLooksReadable('1234567890123456789012345678901234567890 4321'), false, '质量闸：纯数字被拒')
  eq(keyPointLooksReadable('整理参考资料文件夹里的图片信息，输出一份转文字的 word 文档，内容不要有缺失。'), true, '质量闸：正常中文句子放行')

  // ---- 抽取：短「需求」不足 40 字时用标题补齐，总长落在 40–60 之间
  const shortRow = {
    title: '这些在做SAR生产，用户下订单时哪些开放给用户好些',
    mdText: '\n需求：这些在做SAR生产哪些开放给用户；结果：…这也决定了该做成订单选项还是增值服务。；轮次：1\n'
  }
  const k1 = extractKeyPoint(shortRow)
  ok([...k1].length >= KEY_MIN_CHARS && [...k1].length <= KEY_MAX_CHARS, `抽取：长度在 ${KEY_MIN_CHARS}–${KEY_MAX_CHARS} 码点内（实际 ${[...k1].length}）`)
  ok(!/^(结论|结果|需求|事实|工具|轮次|满足)[：:]/.test(k1), '抽取：剥掉「需求：」这类标签，可独立成句')
  ok(!k1.includes('---'), '抽取：不含表格分隔符')

  // ---- 抽取：素材不够 40 字宁可不给（宁少不脏）
  eq(extractKeyPoint({ title: '整理桌面', mdText: '需求：整理桌面' }), '', '抽取：素材不足 40 字 → 空串')

  // ---- 抽取：首句是表格残渣时不吃它，退到下一个合格候选
  const tableRow = {
    title: '对比 A100 与 H200 的算力差距',
    mdText: '\n结论：| 型号 | 显存 | 带宽 |\n|---|---|---|\n| A100 | 80G | 2TB/s |；需求：A100 80GB 和 H200 80GB 从算力角度对比哪个更划算，两张 A100 能不能顶一张 H200；\n'
  }
  const k2 = extractKeyPoint(tableRow)
  ok(k2.length > 0 && !k2.includes('---') && !k2.includes('|'), '抽取：跳过表格首句，取到合格要点')

  // ---- 要点哈希只认要点文本：正文变了但要点没变 → 不需要重嵌
  const rowA = { id: 'ep-k-a', kind: 'ep', title: '打印机配置', mdText: md }
  const rowB = { id: 'ep-k-b', kind: 'ep', title: '打印机配置', mdText: `${md}\n补充了一段与要点无关的尾巴。` }
  const map = buildKeyMap([rowA, rowB])
  eq(map.get('ep-k-a')?.h, map.get('ep-k-b')?.h, '要点哈希：要点文本相同 → h 相同（增量重嵌不退化）')
  eq(map.get('ep-k-a')?.h, sha1(map.get('ep-k-a')?.key), '要点哈希：h = sha1(要点文本)')
  eq(buildKeyMap([{ ...rowA, status: 'draft' }]).size, 0, 'buildKeyMap：draft 不进要点索引')
  eq(buildKeyMap([{ ...rowA, kind: 'pref' }]).size, 0, 'buildKeyMap：pref/habit 不进要点索引（只 ep/kn）')

  // ---- 默认关闭：要点臂默认权重 0（试过、无效，见 docs/secondary-arm-2026-12-17.md）
  const cfgDefault = resolveSemanticSettings(tmpRoot, {})
  eq(cfgDefault.armKeyWeight, 0, '默认值：armKeyWeight = 0（要点臂默认关闭）')
  eq(cfgDefault.armKeyPool, 12, '默认值：armKeyPool = 12')
  eq(resolveSemanticSettings(tmpRoot, { semantic: { arm: 'floor-min' } }).arm, 'floor-min', "arm 三值：'floor-min' 原样保留")
  eq(resolveSemanticSettings(tmpRoot, { semantic: { arm: 'bogus' } }).arm, 'rrf', "arm 名单外：回落 'rrf'")

  // ---- 索引读写：要点向量与正文向量存在同一条记录上，读回后都能取到
  const rootK = mkdtempSync(path.join(tmpdir(), 'dsh-sem-k-'))
  mkdirSync(path.join(rootK, '.models'), { recursive: true })
  const q8 = (f) => Buffer.from(Int8Array.from(Array.from({ length: SEM_DEFAULTS.dim }, (_, i) => Math.max(-127, Math.min(127, Math.round(f(i) * 127)))), (x) => (x + 256) % 256)).toString('base64')
  writeFileSync(path.join(rootK, '.models', 'semantic-index.json'), JSON.stringify({
    model: SEM_DEFAULTS.model || 'm',
    dim: SEM_DEFAULTS.dim,
    docs: { 'ep-k-a': { h: sha1('body'), v: q8((i) => Math.sin(i)), kh: sha1('key'), kv: q8((i) => Math.cos(i)) } }
  }))
  const idxK = loadDocIndex(rootK, {})
  ok(!!docVector(idxK, 'ep-k-a'), '索引：正文向量可读')
  ok(!!docKeyVector(idxK, 'ep-k-a'), '索引：要点向量可读（同记录 kv）')
  eq(docKeyVector(idxK, 'ep-k-a')?.length, SEM_DEFAULTS.dim, '索引：要点向量维度 = 512')
  eq(docKeyVector(idxK, 'ep-missing'), null, '索引：没有要点时返回 null（不抛）')
  rmSync(rootK, { recursive: true, force: true })

  // ---- P0-3b：默认关必须是「零成本」——不建表、不嵌、不写 secondary.json、索引里没有 kv
  //      用注入的合成引擎（config.__engine）跑真实 ensureDocVectors，不依赖 ONNX。
  const rootZ = mkdtempSync(path.join(tmpdir(), 'dsh-sem-zero-'))
  mkdirSync(path.join(rootZ, 'index'), { recursive: true })
  mkdirSync(path.join(rootZ, 'episodes', 'sessions'), { recursive: true })
  writeFileSync(path.join(rootZ, 'index', 'episodes.jsonl'), JSON.stringify({
    id: 'ep-z1', sessionId: 's-z1', title: '零成本夹具', summary: '零成本夹具', triggers: ['壳体'], scope: 'global'
  }) + '\n')
  writeFileSync(path.join(rootZ, 'episodes', 'sessions', 'ep-z1.md'), [
    '# 零成本夹具', '', '## 摘要', '',
    '需求：把默认关闭的要点臂做成真零成本，不建表不嵌入不写派生文件，索引里也不留 kv 字段；',
    '', '结论：关的时候一行多余的活都不干。', ''
  ].join('\n'))
  const fakeEngine = (() => {
    const state = { calls: 0, texts: 0 }
    return {
      ok: true, dim: SEM_DEFAULTS.dim, state,
      embed: async (arr) => {
        state.calls++
        state.texts += arr.length
        return arr.map((t) => { const v = new Float32Array(SEM_DEFAULTS.dim); v[0] = 1; v[1] = (String(t).length % 7) / 7; return v })
      }
    }
  })()
  const docsZ = [{ id: 'ep-z1', text: '把默认关闭的要点臂做成真零成本' }]
  const offZ = await ensureDocVectors(rootZ, docsZ, { enabled: true, __engine: fakeEngine })
  ok(offZ.ok === true && offZ.keysOn === false, 'kw=0：ensureDocVectors 报 keysOn=false')
  eq(offZ.keys, 0, 'kw=0：不构建要点表（keys=0）')
  eq(fakeEngine.state.calls, 1, 'kw=0：只嵌正文一批（不额外嵌要点）')
  eq(existsSync(path.join(rootZ, 'index', 'secondary.json')), false, 'kw=0：不写 index/secondary.json')
  const idxOffZ = loadDocIndex(rootZ, {})
  ok(!!docVector(idxOffZ, 'ep-z1'), 'kw=0：正文向量照常写入')
  eq(idxOffZ.docs.get('ep-z1').keyVec, null, 'kw=0：索引记录里没有要点向量（kv=null）')
  eq(loadSecondaryIndex(rootZ, {}).count, 0, 'kw=0：读回要点表为空（count=0）')

  // ---- 开着时：要点进表 + 索引带 kv；第二次刷新要点 h 未变 → 复用不重嵌
  fakeEngine.state.calls = 0
  fakeEngine.state.texts = 0
  const onZ = await ensureDocVectors(rootZ, docsZ, { enabled: true, armKeyWeight: 0.5, __engine: fakeEngine })
  ok(onZ.ok === true && onZ.keysOn === true && onZ.keys === 1, 'kw>0：建表 1 条要点')
  eq(onZ.keysEmbedded, 1, 'kw>0：首刷嵌入 1 条要点向量')
  ok(existsSync(path.join(rootZ, 'index', 'secondary.json')), 'kw>0：写出 index/secondary.json')
  const idxOnZ = loadDocIndex(rootZ, {})
  ok(!!docKeyVector(idxOnZ, 'ep-z1'), 'kw>0：索引记录里带要点向量（kv）')
  ok((loadSecondaryIndex(rootZ, {}).keys.get('ep-z1')?.key?.length || 0) > 0, 'kw>0：secondary.json 里要点文本可读')
  const onZ2 = await ensureDocVectors(rootZ, docsZ, { enabled: true, armKeyWeight: 0.5, __engine: fakeEngine })
  eq(onZ2.keysEmbedded, 0, 'kw>0 二次刷新：要点 h 未变 → 不重嵌')
  eq(onZ2.keysReused, 1, 'kw>0 二次刷新：要点向量复用 1 条')
  eq(onZ2.embedded, 0, 'kw>0 二次刷新：正文也没重嵌（增量生效）')
  rmSync(rootZ, { recursive: true, force: true })
}

// ── 注入预算（2026-12-17）：卡死不再拖住、超时如实计数、批量刷新不独占 ──────
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  const tBudget = Date.now()
  const r1 = await withBudget(new Promise(() => {}), 40)
  ok(r1.timedOut === true && r1.value === null, 'withBudget：永不 settle → timedOut=true')
  ok(Date.now() - tBudget < 500, 'withBudget：按预算返回，不等到底')
  const r2 = await withBudget(Promise.resolve('v'), 0)
  ok(r2.timedOut === false && r2.value === 'v', 'withBudget：0 = 不限（老行为），直接取值')

  const rootW = mkdtempSync(path.join(tmpdir(), 'dsh-sem-warm-'))
  const hangEngine = { ok: true, dim: SEM_DEFAULTS.dim, embed: () => new Promise(() => {}) }
  const before = semanticWarmStats()
  const tWarm = Date.now()
  const wv = await warmQuery(rootW, '预算测试查询', { enabled: true, __engine: hangEngine, warmBudgetMs: 60 })
  const after = semanticWarmStats()
  ok(wv === null, 'warmQuery：引擎卡死 → 返回 null（本轮退回纯词法）')
  ok(Date.now() - tWarm < 600, 'warmQuery：在预算内返回，不拖住注入')
  ok(after.warm.timeouts === before.warm.timeouts + 1, 'warmQuery：超时计数 +1')
  ok(String(after.warm.lastReason || '').includes('timeout'), 'warmQuery：lastReason 如实记录 timeout')
  eq(queryVecCached('预算测试查询'), null, 'warmQuery：超时结果不进缓存（下一轮可重试）')

  const fastEngine = {
    ok: true,
    dim: SEM_DEFAULTS.dim,
    embed: async (arr) => arr.map(() => { const v = new Float32Array(SEM_DEFAULTS.dim); v[0] = 1; return v })
  }
  const okVec = await warmQuery(rootW, '正常查询', { enabled: true, __engine: fastEngine, warmBudgetMs: 200 })
  ok(okVec instanceof Float32Array, 'warmQuery：正常路径返回向量')
  ok(queryVecCached('正常查询') instanceof Float32Array, 'warmQuery：正常结果进缓存（同步 text 读得到）')

  const rootB = mkdtempSync(path.join(tmpdir(), 'dsh-sem-budget-'))
  const slowDocs = Array.from({ length: 40 }, (_, i) => ({ id: `ep-b${i}`, text: `预算夹具 ${i}` }))
  const slowEngine = {
    ok: true,
    dim: SEM_DEFAULTS.dim,
    // 延时随批量线性增长：保证「一批就超预算」是确定性的，不吃机器快慢
    embed: async (arr) => { await sleep(5 * arr.length); return arr.map(() => { const v = new Float32Array(SEM_DEFAULTS.dim); v[0] = 1; return v }) }
  }
  const rb = await ensureDocVectors(rootB, slowDocs, { enabled: true, __engine: slowEngine, refreshBudgetMs: 30 })
  ok(rb.ok === true && rb.reason === 'budget' && rb.partial === true, '刷新预算：超预算 → reason=budget、partial=true')
  ok(rb.embedded > 0 && rb.embedded < 40, `刷新预算：只补一部分（embedded=${rb.embedded}/40）`)
  ok(loadDocIndex(rootB, {}).count > 0, '刷新预算：已完成部分仍落盘（增量安全）')

  const p1 = refreshDocVectors(rootB, { enabled: true, __engine: slowEngine, refreshBudgetMs: 5000 })
  const rC = await refreshDocVectors(rootB, { enabled: true, __engine: slowEngine, refreshBudgetMs: 5000 })
  ok(rC.reason === 'in-flight', '单飞闸：撞上的第二个刷新被跳过（reason=in-flight）')
  ok(refreshInFlightNow() === true, '单飞闸：能看到有刷新在跑')
  await p1
  ok(refreshInFlightNow() === false, '单飞闸：跑完自动放开')

  rmSync(rootW, { recursive: true, force: true })
  rmSync(rootB, { recursive: true, force: true })
}

// ── 2026-12-19「重新反省」：纯语义放行门槛 admitMinCos（无词法证据的「猜中」必须更严） ──
{
  const rootA = mkdtempSync(path.join(tmpdir(), 'dsh-sem-admit-'))
  mkdirSync(path.join(rootA, 'index'), { recursive: true })
  mkdirSync(path.join(rootA, '.models'), { recursive: true })
  const epRow = (id, title, summary, triggers) => JSON.stringify({
    id, sessionId: `s-${id}`, title, summary, triggers, scope: 'global', createdAt: '2026-01-01T00:00:00Z'
  }) + '\n'
  writeFileSync(path.join(rootA, 'index', 'episodes.jsonl'), [
    epRow('ep-adm-hi', '季度汇报的排版口径', '季度汇报统一字号与行距。', ['排版', '字号']),
    epRow('ep-adm-mid', '配色板的冷暖平衡', '配色板偏冷色，整体调暖一点。', ['配色', '冷暖'])
  ].join(''))
  const vHi = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))
  // cos(query, mid) ≈ 0.55：高于 minCos(0.46) 但低于 admitMinCos(0.62)
  const vMid = Array.from({ length: 512 }, (_, i) => (i === 0 ? 0.55 : (i === 1 ? Math.sqrt(1 - 0.55 * 0.55) : 0)))
  writeFileSync(path.join(rootA, '.models', 'semantic-index.json'), JSON.stringify({
    model: 'bge-small-zh-v1.5', dim: 512,
    docs: {
      'ep-adm-hi': { h: 'h', v: q8(vHi) },
      'ep-adm-mid': { h: 'h', v: q8(vMid) }
    }
  }))
  const query = '导航栏间距'   // 与两条情节零词法重叠
  const queryVec = Float32Array.from(vHi)
  // armAdmitMax=2：让两条纯语义候选都能争夺名额，否则高余弦那条会先占掉 armAdmitMax=1 的唯一名额
  const baseA = { semanticEnabled: true, semanticMinCos: 0.46, semanticBoost: 6, semanticArmAdmitMax: 2, queryVec, trackReuse: false }
  const defaultA = searchMemories(rootA, query, baseA)
  const idsA = defaultA.hits.map((h) => h.id)
  ok(idsA.includes('ep-adm-hi'), 'admitMinCos：高余弦(1.0)过放行门槛（armAdmitMax=2）仍会被放行')
  ok(!idsA.includes('ep-adm-mid'), 'admitMinCos：cos≈0.55 过 minCos 但不该被纯语义放行')
  eq(semanticDiagnosis(rootA, query, { ...baseA, semanticAdmitMinCos: 0.7 }).admitMinCos, 0.7, 'admitMinCos：显式覆盖生效并在诊断里可见')
  const tunedA = searchMemories(rootA, query, { ...baseA, semanticAdmitMinCos: 0.5 })
  ok(tunedA.hits.map((h) => h.id).includes('ep-adm-mid'), 'admitMinCos：显式调低到 0.5 后可放行 cos≈0.55（门槛可配）')
  // 缺省（不传语义参数）：自动注入不放行任何纯语义候选；显式检索才允许语义补位
  const defAutoA = searchMemories(rootA, query, { semanticEnabled: true, queryVec, trackReuse: false })
  ok(!defAutoA.hits.some((h) => h.semanticOnly === true), '缺省 armAdmitMax=0：自动注入不做无词法证据的语义猜测')
  const defExplicitA = searchMemories(rootA, query, { semanticEnabled: true, queryVec, trackReuse: false, explicitSearch: true })
  ok(defExplicitA.hits.some((h) => h.id === 'ep-adm-hi' && h.semanticOnly === true), 'explicitSearch：显式检索缺省仍允许 1 条纯语义补位')
  rmSync(rootA, { recursive: true, force: true })
}

console.log(`\nsemantic: ${pass}/${pass + fail} passed`)
if (fail) process.exitCode = 1

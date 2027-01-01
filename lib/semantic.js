/**
 * v2 本地语义检索（可选分支）：bge-small-zh-v1.5（int8 ONNX，512 维，CLS pooling）。
 *
 * 设计约束（与插件既有的「零模型零网络」取向不冲突）：
 * - **默认关闭**：`config.semantic.enabled=false` → router 完全不碰本模块，纯词法。
 * - **依赖/模型缺失静默降级**：onnxruntime-node 或模型文件不在，返回 null，绝不抛错、绝不联网。
 * - **只读本地**：模型放 `<root>/.models/bge-small-zh-v1.5/`，跟记忆库同搬同走，可迁移。
 * - **文档向量离线化**：`ensureDocVectors` 在归档/整理/显式刷新时批量嵌入并落盘；
 *   召回期只做一次查询嵌入（~10ms），余弦比对，不做批量推理。
 * - **查询向量可预热**：`warmQuery` 在 session/event 里先算，context 文本提供者（sync）读缓存。
 *
 * 打分融合：`score = lex + boost * cos²`，仅在 `cos >= minCos` 时生效（默认 0.52 / 2.0）。
 * 用平方而非线性，是为了让「勉强相关」（0.6）只加一点点、「明显同义」（0.85+）才真正顶起来。
 */

import { createHash } from 'node:crypto'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'

export const SEM_DEFAULTS = {
  enabled: false,
  modelDir: '',                       // 空 = <root>/.models/bge-small-zh-v1.5
  modelFile: 'model.onnx',
  vocabFile: 'vocab.txt',
  indexFile: '.models/semantic-index.json',
  // P0-3（2026-12-17）：要点（第二表征）索引。派生文件，可删 —— 下次 refresh 自动重建
  keyFile: 'index/secondary.json',
  dim: 512,
  maxLen: 512,
  textChars: 480,                     // 单条记忆喂给模型的字符上限
  minCos: 0.52,                       // 低于此余弦不算语义命中
  // 2026-12-19「重新反省」：纯语义放行（无任何词法证据）的独立门槛。
  // 2026-12-18 真实审计里 5 条纯语义放行（cos 0.483–0.589）全部判为无关；原实现直接拿
  // minCos（config 里是标定值 0.46）当放行门槛，等于让「猜中」没有门槛地进注入块。
  // 有词法证据时语义只参与排序（minCos 照旧）；纯语义放行必须更严：默认 0.62，宁缺毋滥。
  admitMinCos: 0.62,
  boost: 2.0,                         // score = lex + boost * cos^2

  // v6.1（T1.5）：语义放行——词法零命中、但余弦 ≥ minCos 的情节可以补位进注入块
  // admitMax 缺省 1：在 80 条审计历史 query 上量过，cap=1 与 cap=2 探针收益相同
  // （@3 84.4% / @5 93.3% / MRR 0.766），但平均注入 4.04 vs 4.51 条，噪声差一倍
  admit: true,
  // 2026-12-19「重新反省」：纯语义放行缺省 0 —— 自动注入只认有词法证据的命中，词法零命中时不猜。
  // 依据：① 2026-12-18 真实审计里 5 条纯语义放行（cos 0.483–0.589）全部判无关；② 把门槛提到
  // admitMinCos=0.62 后在最近 13 条真实 query 上复跑，剩下的 1 条纯语义命中（cos .634，kn-cbc0d04e
  // 「证据门槛降噪」）对 query「你能不能自己赚token啊…」仍是答非所问；③ 纯语义命中没有任何可见证据，
  // 用户无法核对它为何进块。显式检索（memory_search，explicitSearch:true）仍至少放行 1 条。
  admitMax: 0,

  // P0-1（2026-12-17）：语义独立召回 + RRF 融合
  // arm:'off' 逐字节回到 v6.1「补分 + 放行」的老行为；'rrf'（默认）把语义当**独立一路召回**
  // 与词法按 Reciprocal Rank Fusion 融合（实现在 lib/router.js 的 fuseSemanticArm），
  // 这样词法零命中的改写 query（「不同城…比价」这类）也能靠语义臂单独进候选池。
  arm: 'rrf',
  armPool: 12,                        // 语义臂候选池：cos 降序取前 N 条参与融合
  // armAdmitMax 缺省 1（P0-1b）：实测 cap=1 与 cap=2 的 @1/@3/@5/MRR 完全一致，
  // 但注入 token 325.4 vs 305.6（−6.1%）、噪声 4.65 vs 3.53。多放一条纯语义没收益。
  armAdmitMax: 0,                     // 词法未命中时，纯语义候选最多放行几条（0=自动注入不放行；显式检索至少 1，见 router）
  // P0-1b（2026-12-17）：加权 RRF。lexW 固定 1，semW 可调
  //   fused = 1/(k+lexRank) + armSemWeight/(k+semRank)
  // 等权（semW=1）会把纯语义候选抬到与词法头名同量级，把词法 rank4-5 的情节挤出前 5；
  // 权重让语义臂只做「同等量级内的重排」，不去颠覆词法排序。
  armSemWeight: 0.5,
  armRrfK: 60,                        // RRF 平滑常数
  armKinds: 'ep,kn',                  // 允许纯语义放行的 kind（逗号分隔）

  // P0-3（2026-12-17）：要点臂（第三路 RRF）。缺省 0 = 关，输出与上线前逐字节一致
  //   fused = 1/(k+lexRank) + armSemWeight/(k+semRank) + armKeyWeight/(k+keyRank)
  // 要点 = 归档 md 结构化段（需求→结论→结果→事实→标题→摘要）规则式抽出的 40–60 字短表征，零模型零网络
  // 实测（55 探针）：权重 0.15–1 / 池 6–24 全档把 @1 从 60 打到 45–49、丢失 9→12–20。默认关，见 docs/secondary-arm-2026-12-17.md
  armKeyWeight: 0,
  armKeyPool: 12,                     // 要点臂候选池：keyCos 降序取前 N 条参与融合

  threads: 2,
  maxDocs: 2000,

  // 注入预算（2026-12-17）：注入块是同步拼的、从不 await 嵌入，所以预算保护的不是
  // 「用户等嵌入」，而是两件真事：① 一次推理卡死时别让后续每轮都白算一遍；
  // ② 批量刷新别把事件循环占满。0 = 不限（等价于加预算之前的老行为）。
  warmBudgetMs: 1200,                 // 单次查询向量嵌入的预算
  refreshBudgetMs: 20000              // 一次批量刷新文档向量的总预算
}

export const SEM_MODEL_ID = 'bge-small-zh-v1.5'

/** 读配置：`semantic` 段与扁平键都吃，缺省值兜底。 */
export function semanticConfig(config = {}) {
  // 也吃「已归一化」的配置对象（带 enabled/dim... 直接给），方便内部函数之间透传配置，
  // 不必每层都重新包一层 semantic 段，也不会把 enabled 弄丢。
  const normalized = !config.semantic && (config.enabled !== undefined || config.dim !== undefined || config.minCos !== undefined)
  const raw = config.semantic || (normalized ? config : {})
  const merged = { ...SEM_DEFAULTS, ...raw }
  for (const key of Object.keys(SEM_DEFAULTS)) {
    if (raw[key] === undefined && config[`semantic${key[0].toUpperCase()}${key.slice(1)}`] !== undefined) {
      merged[key] = config[`semantic${key[0].toUpperCase()}${key.slice(1)}`]
    }
  }
  merged.enabled = merged.enabled === true
  merged.admit = merged.admit !== false
  const armRaw = String(merged.arm || '').toLowerCase()
  merged.arm = ['off', 'floor', 'floor-min'].includes(armRaw) ? armRaw : 'rrf'
  merged.armKinds = String(merged.armKinds === undefined || merged.armKinds === null ? SEM_DEFAULTS.armKinds : merged.armKinds)
  for (const key of ['dim', 'maxLen', 'textChars', 'minCos', 'boost', 'admitMax', 'armPool', 'armAdmitMax', 'armSemWeight', 'armRrfK', 'armKeyWeight', 'armKeyPool', 'threads', 'maxDocs', 'warmBudgetMs', 'refreshBudgetMs']) {
    const n = Number(merged[key])
    merged[key] = Number.isFinite(n) ? n : SEM_DEFAULTS[key]
  }
  merged.keyFile = String(merged.keyFile || SEM_DEFAULTS.keyFile)
  return merged
}

/** 模型目录（默认跟着记忆库走，便于整体迁移）。 */
export function modelDirOf(root, cfg = {}) {
  const c = semanticConfig(cfg)
  return c.modelDir ? path.resolve(String(c.modelDir)) : path.join(root, '.models', SEM_MODEL_ID)
}

export function sha1(text) {
  return createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 16)
}

/** L2 归一化（原地）。 */
export function l2normalize(vec) {
  let sum = 0
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i]
  const norm = Math.sqrt(sum) || 1
  for (let i = 0; i < vec.length; i++) vec[i] /= norm
  return vec
}

/** 余弦（输入已归一化时等价于点积；两条向量长度不等返回 0，不抛错）。 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

/** 融合打分：词法分 + boost*cos²（cos 不足 minCos 时不加）。 */
export function blendScore(lexScore, cos, opts = {}) {
  const minCos = Number.isFinite(opts.minCos) ? opts.minCos : SEM_DEFAULTS.minCos
  const boost = Number.isFinite(opts.boost) ? opts.boost : SEM_DEFAULTS.boost
  const lex = Number(lexScore) || 0
  const c = Number(cos) || 0
  if (!(c >= minCos)) return { score: lex, bonus: 0, used: false, cos: c }
  const bonus = boost * c * c
  return { score: lex + bonus, bonus, used: true, cos: c }
}

// ---------------------------------------------------------------- tokenizer

const CJK_CLASS = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const PUNCT_RE = /[\u2000-\u206f\u2e00-\u2e7f\u3000-\u303f\uff00-\uffef!-#%-*,-/:;?@[-\]_{}\u00a1\u00ab\u00b7\u00bb\u00bf]/

function isWs(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c || code === 0x85 || code === 0xa0
}

function isControl(code) {
  return (code >= 0 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)
}

/** BERT BasicTokenizer（中文按字切、标点独立、可选小写）。 */
export function basicTokens(text, { lowerCase = true } = {}) {
  const s = String(text || '')
  const out = []
  let cur = ''
  const flush = () => { if (cur) { out.push(cur); cur = '' } }
  for (const ch of s) {
    const code = ch.codePointAt(0)
    if (code === 0 || code === 0xfffd || isControl(code)) continue
    if (isWs(code)) { flush(); continue }
    const isPunct = PUNCT_RE.test(ch)
    if (isPunct || CJK_CLASS.test(ch)) { flush(); out.push(ch); continue }
    cur += ch
  }
  flush()
  return lowerCase ? out.map((t) => t.toLowerCase()) : out
}

/** WordPiece 贪心最长匹配。 */
export function wordPiece(token, vocab) {
  const chars = [...token]
  if (chars.length > 100) return ['[UNK]']
  const out = []
  let start = 0
  while (start < chars.length) {
    let end = chars.length
    let piece = null
    while (start < end) {
      let sub = chars.slice(start, end).join('')
      if (start > 0) sub = '##' + sub
      if (vocab.has(sub)) { piece = sub; break }
      end -= 1
    }
    if (piece == null) return ['[UNK]']
    out.push(piece)
    start = end
  }
  return out
}

/** 词表：一行一 token，返回 Map(token → id)。 */
export function loadVocab(vocabText) {
  const vocab = new Map()
  const lines = String(vocabText || '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const token = lines[i]
    if (token === '') continue
    if (!vocab.has(token)) vocab.set(token, i)
  }
  return vocab
}

/** 编码一条文本为 BERT 输入（含 [CLS]/[SEP]）。 */
export function encode(text, vocab, { maxLen = SEM_DEFAULTS.maxLen, lowerCase = true } = {}) {
  const ids = []
  for (const tok of basicTokens(text, { lowerCase })) {
    for (const piece of wordPiece(tok, vocab)) {
      const id = vocab.get(piece)
      if (id !== undefined) ids.push(id)
    }
  }
  const cls = vocab.get('[CLS]') ?? 101
  const sep = vocab.get('[SEP]') ?? 102
  const trimmed = ids.slice(0, Math.max(1, maxLen - 2))
  return [cls, ...trimmed, sep]
}

// ---------------------------------------------------------------- embedder

let engineCache = null // { key, promise }

/**
 * 懒加载 ONNX 引擎（进程内单例）。
 * 返回 { ok, embed, reason }；任何失败都返回 ok:false + reason，不抛。
 */
export async function getEmbedder(root, config = {}) {
  const cfg = semanticConfig(config)
  const dir = modelDirOf(root, config)
  const modelPath = path.join(dir, cfg.modelFile)
  const vocabPath = path.join(dir, cfg.vocabFile)
  const key = `${modelPath}|${cfg.threads}`
  if (engineCache && engineCache.key === key) return engineCache.promise

  const promise = (async () => {
    if (!existsSync(modelPath)) return { ok: false, reason: 'no-model', modelPath }
    if (!existsSync(vocabPath)) return { ok: false, reason: 'no-vocab', modelPath }
    let ort
    try {
      ort = await import('onnxruntime-node')
    } catch (err) {
      return { ok: false, reason: 'no-runtime', error: String(err?.message || err) }
    }
    let vocab
    try {
      vocab = loadVocab(readFileSync(vocabPath, 'utf8'))
    } catch (err) {
      return { ok: false, reason: 'bad-vocab', error: String(err?.message || err) }
    }
    let session
    try {
      session = await ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: Math.max(1, cfg.threads | 0),
        graphOptimizationLevel: 'all'
      })
    } catch (err) {
      return { ok: false, reason: 'bad-model', error: String(err?.message || err) }
    }
    const inputNames = session.inputNames || []
    const outputName = (session.outputNames || [])[0]

    const embed = async (texts) => {
      const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? ''))
      if (!list.length) return []
      const encoded = list.map((t) => encode(t, vocab, { maxLen: cfg.maxLen }))
      const width = Math.max(...encoded.map((e) => e.length))
      const n = encoded.length
      const ids = new BigInt64Array(n * width)
      const mask = new BigInt64Array(n * width)
      for (let i = 0; i < n; i++) {
        const row = encoded[i]
        for (let j = 0; j < width; j++) {
          const v = j < row.length ? row[j] : 0
          ids[i * width + j] = BigInt(v)
          mask[i * width + j] = BigInt(j < row.length ? 1 : 0)
        }
      }
      const feeds = {
        input_ids: new ort.Tensor('int64', ids, [n, width]),
        attention_mask: new ort.Tensor('int64', mask, [n, width])
      }
      if (inputNames.includes('token_type_ids')) {
        feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(n * width), [n, width])
      }
      const out = await session.run(feeds)
      const tensor = out[outputName]
      if (!tensor?.data) return []
      const dims = tensor.dims
      const dim = dims[dims.length - 1]
      const data = tensor.data
      const vecs = []
      for (let i = 0; i < n; i++) {
        const vec = new Float32Array(dim)
        const base = i * width * dim
        for (let d = 0; d < dim; d++) vec[d] = data[base + d]
        vecs.push(l2normalize(vec))
      }
      return vecs
    }

    const probe = await embed(['探针']).catch(() => null)
    if (!probe || !probe[0]) return { ok: false, reason: 'bad-inference', modelPath }
    return { ok: true, embed, dim: probe[0].length, modelPath, engine: 'onnxruntime-node' }
  })()

  engineCache = { key, promise }
  return promise
}

/** 测试/重载用：清掉引擎单例。 */
export function resetEmbedder() {
  engineCache = null
  queryCache.clear()
}

// ---------------------------------------------------------------- 查询向量

const queryCache = new Map()
const QUERY_CACHE_MAX = 256

/**
 * 预热/刷新的运行时计数（`memory_semantic_status`、`memory_search debug` 用）。
 * 只增不清 —— 面板要能回答「这次为什么没语义」，靠的就是这几个数。
 */
export const warmStats = {
  warm: { attempts: 0, ready: 0, cached: 0, timeouts: 0, errors: 0, lastMs: 0, lastAt: null, lastReason: null },
  refresh: { attempts: 0, skipped: 0, budget: 0, errors: 0, lastMs: 0, lastAt: null }
}

/** 计数快照（深拷贝，调用方改不动内部状态）。 */
export function semanticWarmStats() {
  return JSON.parse(JSON.stringify(warmStats))
}

/**
 * 给一个 promise 加预算。超时返回 `{ timedOut: true, value: null }`。
 *
 * 注意：ONNX 没有 abort，底层工作**不会**被取消；这里只是不再等它，并在超时分支
 * 之外仍然挂了 then/catch —— 被放弃的 promise 若之后 reject 也不会变成
 * unhandledRejection（那会把整个进程打挂，比慢一点糟得多）。
 */
export function withBudget(promise, ms) {
  const budget = Number(ms)
  if (!(budget > 0)) {
    return Promise.resolve(promise).then(
      (value) => ({ timedOut: false, value }),
      (error) => ({ timedOut: false, value: null, error })
    )
  }
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ timedOut: true, value: null })
    }, budget)
    // 不 unref：unref 过的计时器在「没有别的东西撑着事件循环」时根本不会触发，
    // 卡死检测会静默失效（顶层 await 的脚本里直接 unsettled 退出）。计时器在
    // 两条分支里都会 clearTimeout，除「promise 永不 settle」外不会留下悬挂句柄。
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ timedOut: false, value })
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ timedOut: false, value: null, error })
      }
    )
  })
}

/** 让出一次事件循环：批量刷新时每个 batch 之间调用，避免长时间独占。 */
const yieldTick = () => new Promise((resolve) => setImmediate(resolve))

/** 同步取已缓存的查询向量（context 文本提供者是同步的，只能读缓存）。 */
export function queryVecCached(text) {
  const hit = queryCache.get(sha1(text))
  return hit || null
}

/** 查询缓存条数（面板/调试用）。 */
export function queryCacheSize() {
  return queryCache.size
}

/** 异步算查询向量并写入缓存。返回 Float32Array 或 null（未启用/模型缺失）。 */
export async function warmQuery(root, text, config = {}) {
  const cfg = semanticConfig(config)
  if (!cfg.enabled) return null
  const query = String(text || '').trim()
  if (!query) return null
  const key = sha1(query)
  const cached = queryCache.get(key)
  if (cached) {
    warmStats.warm.cached++
    return cached
  }
  const started = Date.now()
  warmStats.warm.attempts++
  const budget = Number(cfg.warmBudgetMs)
  const run = (async () => {
    // `config.__engine` 只是单测注入点（可造一个永不 settle 的 embed），生产路径永远不传
    const engine = config.__engine || await getEmbedder(root, config)
    if (!engine.ok) return { vec: null, reason: engine.reason || 'engine-unavailable' }
    try {
      const [vec] = await engine.embed([query.slice(0, cfg.textChars)])
      return { vec: vec || null, reason: vec ? null : 'empty-vector' }
    } catch (err) {
      return { vec: null, reason: `embed-failed: ${String(err?.message || err)}` }
    }
  })()
  const { timedOut, value } = await withBudget(run, budget)
  warmStats.warm.lastMs = Date.now() - started
  warmStats.warm.lastAt = new Date().toISOString()
  if (timedOut) {
    warmStats.warm.timeouts++
    warmStats.warm.lastReason = `timeout(${budget}ms)`
    return null
  }
  const vec = value && value.vec ? value.vec : null
  if (!vec) {
    warmStats.warm.errors++
    warmStats.warm.lastReason = (value && value.reason) || 'unknown'
    return null
  }
  warmStats.warm.ready++
  warmStats.warm.lastReason = null
  if (queryCache.size >= QUERY_CACHE_MAX) {
    const oldest = queryCache.keys().next().value
    queryCache.delete(oldest)
  }
  queryCache.set(key, vec)
  return vec
}

// ---------------------------------------------------------------- 文档向量

/** int8 量化 + base64：512 维约 684 字符，比浮点数组省 ~5 倍。 */
function toBase64(vec) {
  const buf = Buffer.alloc(vec.length)
  for (let i = 0; i < vec.length; i++) {
    const v = Math.max(-127, Math.min(127, Math.round(vec[i] * 127)))
    buf[i] = v < 0 ? v + 256 : v
  }
  return buf.toString('base64')
}

function fromBase64(str) {
  const buf = Buffer.from(String(str || ''), 'base64')
  const vec = new Float32Array(buf.length)
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i] > 127 ? buf[i] - 256 : buf[i]
    vec[i] = v / 127
  }
  return vec
}

/** 单条记忆用于语义嵌入的文本（与词法字段保持同一信息面）。 */
export function docTextFor(kind, row, { textChars = SEM_DEFAULTS.textChars } = {}) {
  const r = row || {}
  const parts = []
  const push = (v) => { if (v) parts.push(String(v)) }
  if (kind === 'pref' || kind === 'habit') {
    push(r.key || r.title)
    push(r.value || r.summary)
    if (Array.isArray(r.triggers)) push(r.triggers.join(' '))
  } else if (kind === 'ep') {
    push(r.title)
    if (Array.isArray(r.triggers)) push(r.triggers.join(' '))
    push(r.summary)
  } else if (kind === 'cap') {
    push(r.name || r.title)
    if (Array.isArray(r.triggers)) push(r.triggers.join(' '))
    push(r.description)
  } else if (kind === 'kn') {
    push(r.title)
    if (Array.isArray(r.triggers)) push(r.triggers.join(' '))
    push(r.summary)
  } else {
    push(r.title)
    push(r.summary)
  }
  return parts.join('\n').replace(/\s+/g, ' ').trim().slice(0, textChars)
}

export function indexFilePath(root, config = {}) {
  const cfg = semanticConfig(config)
  return path.resolve(root, cfg.indexFile)
}

// ------------------------------------------------- 要点（第二表征，P0-3）

/** 要点文本的目标区间：40–60 字（按码点算，不切坏 emoji / 代理对）。 */
export const KEY_MIN_CHARS = 40
export const KEY_MAX_CHARS = 60

/** 归档 md 摘要段里的标签：结论 / 结果 / 需求 / 事实 / 工具 / 轮次 / 满足，退化顺序。 */
const KEY_LABELS = ['结论', '结果', '需求', '事实', '工具', '轮次', '满足']
const KEY_LABEL_SPLIT = new RegExp(`[；;]\\s*(?=(?:${KEY_LABELS.join('|')})[：:])`)

/**
 * 要点质量闸：能独立看懂的一句话（不是 JSON/表格碎片，不是英文半句，不截在词中间）。
 * @param {string} text
 * @returns {boolean}
 */
export function keyPointLooksReadable(text) {
  const t = String(text || '').trim()
  if (!t) return false
  // JSON / 表格 / 代码残留（`| --- |` 被 flatten 后变成 `--- ---`，同样是表格信号）
  if (/(\]\}|\[\[|"\s*,\s*"|\{\s*"|<\/?[a-z]+>)/i.test(t)) return false
  if (/(?:^|\s)-{3,}(?:\s|$)/.test(t)) return false
  if (/^[\-\d\s.,;:]+$/.test(t)) return false
  const chars = [...t]
  const cjk = chars.filter((c) => /[\u3400-\u9fff]/.test(c)).length
  if (cjk < 10) return false
  const latin = chars.filter((c) => /[A-Za-z]/.test(c)).length
  // 中文占比：中文/(中文+拉丁字母) —— 英文半句被拒
  if (cjk / Math.max(1, cjk + latin) < 0.55) return false
  // 尾巴不能是拉丁字母/数字（截在词中间 / 机器文本的信号）
  const tail = t.replace(/[\s。！？!?…"'”）)\]]+$/, '')
  if (/[A-Za-z0-9]$/.test(tail) && cjk < 20) return false
  return true
}

/** 按码点安全截断（不切坏 emoji）。 */
export function cutCharsSafely(text, max) {
  const chars = [...String(text || '')]
  if (!(max > 0) || chars.length <= max) return chars.join('')
  return chars.slice(0, max).join('')
}

/** 去掉 markdown/代码/表格噪音，压成一行可独立成句的文本。 */
function flattenText(text) {
  let t = String(text || '')
  t = t.replace(/```[\s\S]*?```/g, ' ')
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/[`*_>#|]+/g, ' ')
  t = t.replace(/[\u0000-\u001f]/g, ' ')
  t = t.replace(/\s+/g, ' ').trim()
  // 从第一个「像正文」的字符起：跳过残留的 JSON/表格碎片（"],[" 、{"type" 之类）
  t = t.replace(/^[\s"',\]\[{}）)\]】、·…]+/, '').trim()
  return t
}

/** 取摘要段里某个标签后面、下一个标签之前的句子（没有该标签返回空串）。 */
export function segmentOf(text, label) {
  const s = String(text || '')
  const pos = s.indexOf(`${label}：`)
  if (pos < 0) return ''
  const rest = s.slice(pos + label.length + 1)
  const parts = rest.split(KEY_LABEL_SPLIT)
  return flattenText(parts[0] || '')
}

/**
 * 规则式要点抽取（零模型）：归档 md 摘要段「需求」→「结论」→「结果」→「事实」→ 标题逐句 → 摘要逐句。
 * 规则：拼到 ≥40 字为止（句末优先切，硬上限 60 码点）；标签剥掉；
 * 拼不满 40 字或过不了质量闸 → 空串（该条不进要点臂，宁少不脏）。
 * 顺序按「像不像用户会问的那句话」排：需求/标题是用户原话，结论/结果是助手话，
 * 摘要逐句兜底——这样要点臂的余弦分布才和查询分布对齐。
 * @param {{summary?:string, title?:string, mdText?:string}} row
 * @returns {string} 独立成句的要点（可能为空串）
 */
export function extractKeyPoint(row) {
  const r = row || {}
  // md 优先（结构化段更完整），退化到索引行的 summary 字段
  const summary = String(r.mdText || '').trim() || String(r.summary || '')
  const raw = [
    segmentOf(summary, '需求'),
    segmentOf(summary, '结论'),
    segmentOf(summary, '结果'),
    segmentOf(summary, '事实'),
    ...sentencePool(r.title || ''),
    ...sentencePool(summary)
  ]
  const seen = new Set()
  const candidates = []
  for (const c of raw) {
    const clean = stripKeyLabel(stripEllipsis(c))
    if (!clean || [...clean].length < 8) continue
    if (seen.has(clean)) continue
    seen.add(clean)
    if (!keyPointLooksReadable(clean)) continue
    // 每条先取首句（≤60 码点）：表格行 / 机器碎片的坏首句在这里被丢掉
    const first = cutAtSentence([...clean], KEY_MAX_CHARS)
    if ([...first].length < 8 || !keyPointLooksReadable(first)) continue
    candidates.push(first)
  }
  if (!candidates.length) return ''

  // 依次拼接，累计到 ≥40 就停；只按剩余空间切，绝不把总长顶过 60
  let key = ''
  for (const cand of candidates) {
    const room = KEY_MAX_CHARS - (key ? [...key].length + 1 : 0)
    if (room < 8) break
    const chars = [...cand]
    const piece = chars.length <= room ? cand : cutAtSentence(chars, room)
    if ([...piece].length < 8) continue
    key = key ? `${key}；${piece}` : piece
    if ([...key].length >= KEY_MIN_CHARS) break
  }
  key = stripKeyLabel(key).replace(/[\s；;。，,、：:]+$/, '').trim()
  // 40–60 是目标；拼不满 40 说明没有足够完整的信息，宁可不给要点
  return [...key].length >= KEY_MIN_CHARS && keyPointLooksReadable(key) ? key : ''
}

/** 剥掉开头的「需求：」这类标签（要点必须能独立看懂，不带标签）。 */
function stripKeyLabel(text) {
  return String(text || '').replace(new RegExp(`^\\s*(?:${KEY_LABELS.join('|')})\\s*[：:]\\s*`), '').trim()
}

/** 去掉抽取时被截断留下的省略号尾巴（`…` 后面是残缺半句）。 */
function stripEllipsis(text) {
  const t = String(text || '').trim()
  const i = t.indexOf('…')
  return (i >= 0 ? t.slice(0, i) : t).trim()
}

/** 把一段文本切成句子池（按中文/英文句末与分号），已 flatten。 */
function sentencePool(text) {
  const flat = flattenText(text)
  return flat
    .split(/[；;。！？!?]\s*|\s*—{2,}\s*/)
    .map((s) => s.trim())
    .filter((s) => [...s].length >= 6)
}

/** 在 max 以内优先切在句末标点上，找不到就硬切（码点安全）。 */
function cutAtSentence(chars, max) {
  if (chars.length <= max) return chars.join('')
  const window = chars.slice(0, max)
  for (let i = window.length - 1; i >= Math.floor(max * 0.55); i--) {
    if (/[。！？!?]/.test(window[i])) return window.slice(0, i + 1).join('')
  }
  return window.join('')
}

export function secondaryFilePath(root, config = {}) {
  const cfg = semanticConfig(config)
  return path.resolve(root, cfg.keyFile || SEM_DEFAULTS.keyFile)
}

const SECONDARY_KINDS = new Set(['ep', 'kn'])

/**
 * 从索引行生成要点表（纯函数，测试友好）。
 * @param {Array<{id?:string, kind?:string, summary?:string, title?:string, mdText?:string, status?:string}>} rows
 * @returns {Map<string, {key:string, h:string, kind:string}>}
 */
export function buildKeyMap(rows) {
  const out = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.id) continue
    const kind = String(row.kind || (String(row.id).startsWith('kn-') ? 'kn' : 'ep'))
    if (!SECONDARY_KINDS.has(kind)) continue
    if (String(row.status || 'active') === 'draft') continue
    const key = extractKeyPoint(row)
    if (!key) continue
    out.set(String(row.id), { key, h: sha1(key), kind })
  }
  return out
}

/** 读要点索引（缺文件/坏文件 → 空表，绝不抛）。 */
export function loadSecondaryIndex(root, config = {}) {
  const file = secondaryFilePath(root, config)
  const empty = { file, keys: new Map(), count: 0 }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const keys = new Map()
    for (const [id, entry] of Object.entries(raw?.keys || {})) {
      if (!entry || typeof entry.key !== 'string') continue
      keys.set(String(id), { key: entry.key, h: String(entry.h || sha1(entry.key)), kind: entry.kind || null })
    }
    return { file, keys, count: keys.size, updatedAt: raw?.updatedAt || null }
  } catch {
    return empty
  }
}

/** 写要点索引（派生文件，失败只返回 false，不抛）。 */
export async function writeSecondaryIndex(root, keyMap, config = {}) {
  const file = secondaryFilePath(root, config)
  const keys = {}
  for (const [id, entry] of keyMap instanceof Map ? keyMap : new Map()) {
    keys[id] = { key: entry.key, h: entry.h, kind: entry.kind || null }
  }
  const payload = { version: 1, updatedAt: new Date().toISOString(), count: Object.keys(keys).length, keys }
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(payload), 'utf8')
    return { ok: true, file, count: payload.count }
  } catch (err) {
    return { ok: false, file, reason: 'write-failed', error: String(err?.message || err) }
  }
}

let docIndexCache = null // { file, mtimeMs, size, index }

/** 读文档向量索引（同步 + mtime 缓存；文件不存在返回空索引）。 */
export function loadDocIndex(root, config = {}) {
  const file = indexFilePath(root, config)
  let st = null
  try { st = statSync(file) } catch { st = null }
  if (!st) {
    return { file, model: null, docs: new Map(), count: 0 }
  }
  if (docIndexCache && docIndexCache.file === file && docIndexCache.mtimeMs === st.mtimeMs && docIndexCache.size === st.size) {
    return docIndexCache.index
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const docs = new Map()
    for (const [id, entry] of Object.entries(raw?.docs || {})) {
      if (!entry || typeof entry.v !== 'string') continue
      // P0-3：要点向量与正文向量同维度同量化，存在同一条记录上（kv/kh）
      const keyVec = typeof entry.kv === 'string' && entry.kv ? fromBase64(entry.kv) : null
      docs.set(id, { h: String(entry.h || ''), vec: fromBase64(entry.v), kh: String(entry.kh || ''), keyVec })
    }
    const index = { file, model: raw?.model || null, dim: raw?.dim || null, docs, count: docs.size }
    docIndexCache = { file, mtimeMs: st.mtimeMs, size: st.size, index }
    return index
  } catch {
    return { file, model: null, docs: new Map(), count: 0, error: 'bad-index' }
  }
}

/** 取某条记忆的向量（索引缺/维度不符返回 null）。 */
export function docVector(index, id, dim = SEM_DEFAULTS.dim) {
  const entry = index?.docs?.get(String(id))
  if (!entry) return null
  if (dim && entry.vec.length !== dim) return null
  return entry.vec
}

/** 取某条记忆的**要点**向量（P0-3；没有要点/维度不符返回 null）。 */
export function docKeyVector(index, id, dim = SEM_DEFAULTS.dim) {
  const entry = index?.docs?.get(String(id))
  if (!entry || !entry.keyVec) return null
  if (dim && entry.keyVec.length !== dim) return null
  return entry.keyVec
}

/**
 * 索引行（episodes.jsonl / knowledge.jsonl）+ 对应 md 的摘要段，供要点抽取用。只读。
 * @param {string} root 记忆根
 * @returns {Array<object>} 带 kind 与 mdText 的行
 */
export function keyRowsFromDisk(root) {
  const rows = []
  const readJsonl = (file) => {
    try {
      const out = []
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        const t = line.trim()
        if (!t) continue
        try { out.push(JSON.parse(t)) } catch { /* 坏行跳过 */ }
      }
      return out
    } catch { return [] }
  }
  const mdPath = (id) => {
    for (const rel of [
      path.join('episodes', 'sessions', `${id}.md`),
      path.join('episodes', `${id}.md`),
      path.join('knowledge', id, 'README.md'),
      path.join('archive', `${id}.md`)
    ]) {
      const p = path.join(root, rel)
      if (existsSync(p)) return p
    }
    return null
  }
  const push = (row, kind) => {
    if (!row || !row.id) return
    const p = mdPath(String(row.id))
    let mdText = ''
    if (p) {
      try { mdText = readFileSync(p, 'utf8') } catch { mdText = '' }
    }
    // md 全文太长，只取摘要段（结构化段都在里面）：`## 摘要` 到下一个 `## `
    if (mdText) {
      const m = mdText.match(/^##\s*摘要\s*$([\s\S]*?)(?=^##\s|\Z)/m)
      mdText = (m ? m[1] : mdText).slice(0, 4000)
    }
    rows.push({ ...row, kind, mdText })
  }
  for (const row of readJsonl(path.join(root, 'index', 'episodes.jsonl'))) push(row, 'ep')
  for (const row of readJsonl(path.join(root, 'index', 'knowledge.jsonl'))) push(row, 'kn')
  return rows
}

/**
 * 增量刷新文档向量（顺带重建要点表并增量嵌入要点向量）。
 * @param {string} root 记忆根
 * @param {Array<{id:string, text:string}>} docs 待嵌入的文档（id + 已拼好的文本）
 * @param {object} config
 * @returns {Promise<{ok:boolean, reason?:string, total:number, embedded:number, reused:number}>}
 */
export async function ensureDocVectors(root, docs, config = {}) {
  const cfg = semanticConfig(config)
  if (!cfg.enabled) return { ok: false, reason: 'disabled', total: 0, embedded: 0, reused: 0 }
  // `config.__engine` 只是单测注入点（合成向量，不依赖 ONNX）；生产路径永远不传它
  const engine = config.__engine || await getEmbedder(root, config)
  if (!engine.ok) return { ok: false, reason: engine.reason, total: 0, embedded: 0, reused: 0 }

  const file = indexFilePath(root, config)
  const current = loadDocIndex(root, config)
  const outDocs = {}
  let embedded = 0
  let reused = 0
  // P0-3：要点（第二表征）。表是派生的、可删；这里顺手重建并做增量嵌入。
  // 闸门：`armKeyWeight > 0` 才建表/嵌入/写盘。默认 0 = 这条臂不参与排序，
  // 那就必须也不做工——否则默认用户每次 refresh 都白付一份 embed 与一个派生文件。
  const keysOn = Number(cfg.armKeyWeight) > 0
  const keyMap = keysOn ? buildKeyMap(keyRowsFromDisk(root)) : new Map()
  let keysEmbedded = 0
  let keysReused = 0

  const list = (Array.isArray(docs) ? docs : []).slice(0, cfg.maxDocs)
  const pending = []
  for (const doc of list) {
    if (!doc || !doc.id) continue
    const text = String(doc.text || '').slice(0, cfg.textChars)
    if (!text) continue
    const h = sha1(text)
    const prev = current.docs.get(String(doc.id))
    if (prev && prev.h === h) {
      outDocs[String(doc.id)] = { h, v: toBase64(prev.vec) }
      reused++
      continue
    }
    pending.push({ id: String(doc.id), h })
  }

  const BATCH = 16
  // 预算与让出：批量嵌入可能是上千条（冷启实测 110 条约 2.9s）。每个 batch 之间让出一次
  // 事件循环，并检查总预算——超了就把已完成的部分落盘（条目自带 h，下次 h 命中即复用），
  // 绝不半途丢掉已算好的向量、也绝不无限期占着。
  const budgetStart = Date.now()
  const budgetMs = Number(cfg.refreshBudgetMs)
  let budgetHit = false
  const overBudget = () => budgetMs > 0 && Date.now() - budgetStart > budgetMs
  for (let i = 0; i < pending.length; i += BATCH) {
    if (overBudget()) { budgetHit = true; break }
    const chunk = pending.slice(i, i + BATCH)
    const texts = chunk.map((c) => {
      const src = list.find((d) => String(d.id) === c.id)
      return String(src?.text || '').slice(0, cfg.textChars)
    })
    try {
      const vecs = await engine.embed(texts)
      for (let j = 0; j < chunk.length; j++) {
        const vec = vecs[j]
        if (!vec) continue
        outDocs[chunk[j].id] = { h: chunk[j].h, v: toBase64(vec) }
        embedded++
      }
    } catch (err) {
      return { ok: false, reason: 'embed-failed', error: String(err?.message || err), total: list.length, embedded, reused }
    }
    await yieldTick()
  }

  // 要点向量：只嵌 `h(key)` 变了的条目（h 只对要点文本做 sha1，不掺正文）
  const keyPending = []
  if (keysOn) for (const [id, entry] of keyMap) {
    const slot = outDocs[id]
    if (!slot) continue // 不进正文索引（被排除/超 maxDocs）的记忆，要点也没有落点
    const prev = current.docs.get(id)
    slot.kh = entry.h
    if (prev && prev.kh === entry.h && prev.keyVec) {
      slot.kv = toBase64(prev.keyVec)
      keysReused++
      continue
    }
    keyPending.push({ id, text: entry.key })
  }
  for (let i = 0; i < keyPending.length; i += BATCH) {
    if (overBudget()) { budgetHit = true; break }
    const chunk = keyPending.slice(i, i + BATCH)
    try {
      const vecs = await engine.embed(chunk.map((c) => String(c.text || '').slice(0, cfg.textChars)))
      for (let j = 0; j < chunk.length; j++) {
        const vec = vecs[j]
        const slot = outDocs[chunk[j].id]
        if (!vec || !slot) continue
        slot.kv = toBase64(vec)
        keysEmbedded++
      }
    } catch (err) {
      return { ok: false, reason: 'embed-failed', error: String(err?.message || err), total: list.length, embedded, reused, keys: keyMap.size, keysEmbedded, keysReused }
    }
    await yieldTick()
  }

  const payload = {
    model: SEM_MODEL_ID,
    dim: engine.dim || cfg.dim,
    updatedAt: new Date().toISOString(),
    docs: outDocs
  }
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(payload), 'utf8')
  } catch (err) {
    return { ok: false, reason: 'write-failed', error: String(err?.message || err), total: list.length, embedded, reused }
  }
  docIndexCache = null
  const keyWrite = keysOn ? await writeSecondaryIndex(root, keyMap, config) : { ok: true, file: null }
  return {
    ok: true,
    // 预算打满时索引只补了一部分（增量安全：这次嵌好的 h 下次直接复用），如实回报
    ...(budgetHit ? { reason: 'budget', partial: true } : {}),
    total: list.length,
    embedded,
    reused,
    count: Object.keys(outDocs).length,
    keys: keyMap.size,
    keysEmbedded,
    keysReused,
    keysOn,
    keyFile: keyWrite.ok ? keyWrite.file : null
  }
}

/**
 * 从本地向量投影中剔除指定 id（手动遗忘用）。只改派生的 index/semantic.json 与要点表；
 * 文件不存在或坏索引时安静跳过——活跃集合过滤才是召回的正确性保证。
 */
export async function removeDocVectors(root, ids = [], config = {}) {
  const drop = new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))
  if (!drop.size) return { ok: true, removed: 0 }
  const cfg = semanticConfig(config)
  let removed = 0
  const file = indexFilePath(root, cfg)
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      let changed = false
      if (raw && raw.docs && typeof raw.docs === 'object') {
        for (const id of drop) {
          if (Object.prototype.hasOwnProperty.call(raw.docs, id)) { delete raw.docs[id]; removed++; changed = true }
        }
      }
      if (changed) {
        raw.updatedAt = new Date().toISOString()
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, JSON.stringify(raw), 'utf8')
        docIndexCache = null
      }
    } catch { /* 坏索引不改，后续显式刷新会重建 */ }
  }
  const secondary = secondaryFilePath(root, cfg)
  if (existsSync(secondary)) {
    try {
      const raw = JSON.parse(readFileSync(secondary, 'utf8'))
      let changed = false
      if (raw && raw.keys && typeof raw.keys === 'object') {
        for (const id of drop) {
          if (Object.prototype.hasOwnProperty.call(raw.keys, id)) { delete raw.keys[id]; changed = true }
        }
      }
      if (changed) {
        raw.updatedAt = new Date().toISOString()
        raw.count = Object.keys(raw.keys || {}).length
        await writeFile(secondary, JSON.stringify(raw), 'utf8')
      }
    } catch { /* 同上 */ }
  }
  return { ok: true, removed }
}

/** 引擎/索引的一条龙状态（面板、工具自检用）。 */
export async function semanticStatus(root, config = {}) {
  const cfg = semanticConfig(config)
  const dir = modelDirOf(root, config)
  const index = loadDocIndex(root, config)
  const secondary = loadSecondaryIndex(root, config)
  const status = {
    enabled: cfg.enabled,
    modelDir: dir,
    modelPresent: existsSync(path.join(dir, cfg.modelFile)),
    vocabPresent: existsSync(path.join(dir, cfg.vocabFile)),
    runtimeInstalled: false,
    engine: 'unknown',
    dim: index.dim || cfg.dim,
    docs: index.count,
    keys: secondary.count,
    minCos: cfg.minCos,
    boost: cfg.boost,
    queryCache: queryCache.size,
    warm: semanticWarmStats()
  }
  try {
    await import('onnxruntime-node')
    status.runtimeInstalled = true
  } catch {
    status.runtimeInstalled = false
  }
  if (cfg.enabled) {
    const engine = await getEmbedder(root, config)
    status.engine = engine.ok ? 'ready' : engine.reason || 'unknown'
    if (engine.ok) status.dim = engine.dim || status.dim
  }
  return status
}

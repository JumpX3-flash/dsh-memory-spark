/**
 * v7.3（B 档 · 2026-12-20）：交叉编码器重排（bge-reranker-base · ONNX · 本地）。
 *
 * 与 semantic.js（向量双塔：先把 query 和 doc 各自编码成向量，再算余弦）互补：
 * 这里是 query×doc **成对**打分（交叉编码器精排），能区分「词面/向量像，但并不是在问同一件事」。
 *
 * 设计纪律（与 semantic.js 同一套）：
 *  1) 可选依赖：onnxruntime-node / 模型文件缺失 → { ok:false, reason }，静默退回纯词法，绝不抛；
 *  2) 异步计算只发生在 warm 路径（session/event 预热 / bench warmAll）；
 *     searchMemories 是同步函数，只读本模块的结果缓存（rerankCached）；
 *  3) 缺省 enabled=false —— 实测（内存 / 耗时 / 召回）达标后才在 config.json 打开：
 *       { "rerank": { "enabled": true, "pool": 20, "minScore": 0.5, "maxAdmit": 2 } }
 *  4) 候选来自语义向量索引（先按 cos 取 top pool），所以 rerank 依赖 semantic.enabled；
 *     重排对象只限「情节 ep」——偏好/能力/知识暂不动。
 */
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { runtimePaths, readJsonl } from './fs.js'
import { readRuntimeConfig } from './config.js'
import { sha1, loadDocIndex, docVector, cosine, warmQuery, semanticConfig, SEM_DEFAULTS } from './semantic.js'
import { resolveSemanticSettings } from './config.js'

export const RERANK_MODEL_ID = 'bge-reranker-base'

/** 缺省值；与 config.js 里的 SEMANTIC_DEFAULTS 同风格，只收进 config.json 的 rerank 段。 */
export const RERANK_DEFAULTS = Object.freeze({
  enabled: false,
  pool: 20,          // 语义 top-N 候选进交叉编码器（按 query 向量 cos 取）
  minScore: 0.5,     // sigmoid 相关性分门槛：低于它的候选不「新增」进注入（原有词法命中仍保留）
  maxAdmit: 2,       // 本轮最多新增几条 rerank 放行的情节
  maxTok: 384,       // query + doc 拼接后的 token 预算（512 是模型上限）
  textChars: 800,    // 成对打分时 doc 文本截断（标题 + 需求/结果原文）
  threads: 2,
  warmBudgetMs: 4000
})

export const RERANK_RANGES = Object.freeze({
  pool: [1, 64],
  minScore: [0, 1],
  maxAdmit: [0, 5],
  maxTok: [64, 512],
  textChars: [120, 2000],
  threads: [1, 8],
  warmBudgetMs: [0, 60000]
})

/**
 * rerank 有效设置：显式 config.rerankXxx > config.json 的 rerank 段 > 插件 Config.rerank > 缺省。
 * 数字夹紧到区间（手改坏值不会越界）；minScore 保留小数。
 */
export function resolveRerankSettings(root, pluginConfig = {}, explicit = {}) {
  let runtime = null
  try { runtime = readRuntimeConfig(root)?.rerank || null } catch { runtime = null }
  const cfg = pluginConfig?.rerank || {}
  const pick = (key, fallback) => {
    if (explicit && explicit[key] !== undefined && explicit[key] !== null) return explicit[key]
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? fallback : cv
  }
  const out = { enabled: pick('enabled', RERANK_DEFAULTS.enabled) === true }
  for (const key of Object.keys(RERANK_RANGES)) {
    const [lo, hi] = RERANK_RANGES[key]
    const n = Number(pick(key, RERANK_DEFAULTS[key]))
    const safe = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : RERANK_DEFAULTS[key]
    out[key] = key === 'minScore' ? safe : Math.round(safe)
  }
  return out
}

export function rerankModelDir(root) {
  return path.resolve(root, '.models', RERANK_MODEL_ID)
}

// ---------------------------------------------------------------- Unigram 分词器
/**
 * 自编译 tokenizer.json 的 Unigram Viterbi（XLM-R sentencepiece 风格，无需额外依赖）：
 * NFKC 归一化 → 空白折叠 → Metaspace ▁ 前缀 → 词表前缀树 Viterbi（最小分未知项 = minScore - 10）。
 * 已验证：中文句子切分与 sentencepiece 输出一致（见 test/rerank.test.mjs 的确定性用例）。
 */
export function buildUnigramTrie(vocab) {
  const root = { m: new Map() }
  let minScore = Infinity
  let maxLen = 0
  for (let id = 0; id < vocab.length; id++) {
    const piece = String(vocab[id]?.[0] ?? '')
    const score = Number(vocab[id]?.[1] ?? 0)
    if (!piece) continue
    if (score < minScore) minScore = score
    let node = root
    for (const ch of piece) {
      let next = node.m.get(ch)
      if (!next) { next = { m: new Map() }; node.m.set(ch, next) }
      node = next
    }
    if (node.id === undefined) { node.id = id; node.score = score }
    const len = [...piece].length
    if (len > maxLen) maxLen = len
  }
  return { root, minScore: Number.isFinite(minScore) ? minScore : -10, maxLen: Math.max(1, maxLen) }
}

export function tokenizeUnigram(text, trie, unkId = 3) {
  let s = String(text || '').normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\ufeff]/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  if (!s) return []
  const chars = [...('\u2581' + s.replace(/ /g, '\u2581'))]
  const n = chars.length
  const best = new Float64Array(n + 1).fill(-Infinity)
  const prev = new Int32Array(n + 1).fill(-1)
  const prevId = new Int32Array(n + 1).fill(-1)
  const unkScore = trie.minScore - 10
  best[0] = 0
  for (let i = 0; i < n; i++) {
    if (best[i] === -Infinity) continue
    let node = trie.root
    for (let j = i; j < n && j - i <= trie.maxLen; j++) {
      const next = node.m.get(chars[j])
      if (!next) break
      node = next
      if (node.id !== undefined) {
        const cand = best[i] + node.score
        if (cand > best[j + 1]) { best[j + 1] = cand; prev[j + 1] = i; prevId[j + 1] = node.id }
      }
    }
    const cand = best[i] + unkScore
    if (cand > best[i + 1]) { best[i + 1] = cand; prev[i + 1] = i; prevId[i + 1] = unkId }
  }
  const ids = []
  let p = n
  while (p > 0) { ids.push(prevId[p]); p = prev[p] }
  ids.reverse()
  return ids
}

// ---------------------------------------------------------------- 引擎单例 (懒加载)
let engineCache = null

/** 构造一对 (query, doc) 的模型输入 token 序列：[CLS] + query + [SEP] + doc + [SEP]，超出 maxTok 截尾并保留结尾 [SEP]。 */
export function encodePair(tokenIdsFn, query, doc, maxTok = 384) {
  let ids = [0, ...tokenIdsFn(String(query || '')), 2, ...tokenIdsFn(String(doc || '')), 2]
  if (ids.length > maxTok) ids = [...ids.slice(0, maxTok - 1), 2]
  return ids
}

/**
 * 懒加载 reranker（失败不抛）：返回 { ok, scorePairs(pairs, maxTok), reason? }。
 * pairs: [[query, doc], ...] → Promise<number[]>（已 sigmoid，0..1，越高越相关）。
 */
export async function getReranker(root, settings = {}) {
  const rr = { ...RERANK_DEFAULTS, ...settings }
  const dir = rerankModelDir(root)
  const modelPath = path.join(dir, 'model.onnx')
  const tokenizerPath = path.join(dir, 'tokenizer.json')
  const key = `${modelPath}|${rr.threads}`
  if (engineCache && engineCache.key === key) return engineCache.promise

  const promise = (async () => {
    if (!existsSync(modelPath)) return { ok: false, reason: 'no-model', modelPath }
    if (!existsSync(tokenizerPath)) return { ok: false, reason: 'no-tokenizer', tokenizerPath }
    let ort
    try {
      ort = await import('onnxruntime-node')
    } catch (err) {
      return { ok: false, reason: 'no-runtime', error: String(err?.message || err) }
    }
    let tokenizer
    try {
      const tj = JSON.parse(readFileSync(tokenizerPath, 'utf8').replace(/^\uFEFF/, ''))
      const vocab = tj?.model?.vocab
      if (!Array.isArray(vocab) || !vocab.length) return { ok: false, reason: 'bad-tokenizer', tokenizerPath }
      tokenizer = { trie: buildUnigramTrie(vocab), cls: 0, sep: 2, unk: Number(tj?.model?.unk_id ?? 3) }
    } catch (err) {
      return { ok: false, reason: 'bad-tokenizer', error: String(err?.message || err) }
    }
    let session
    try {
      session = await ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: Math.max(1, rr.threads | 0),
        graphOptimizationLevel: 'all',
        // 实测：默认 CPU arena 下长跑 RSS 会涨到 ~1.5GB（344 次 warm）；关掉 arena 后内存封顶（省内存换一点速度）。
        // 可用环境变量打开对照：DSH_RERANK_NO_ARENA=1。
        ...(process.env.DSH_RERANK_NO_ARENA === '1' ? { enableCpuMemArena: false, enableMemPattern: false } : {})
      })
    } catch (err) {
      return { ok: false, reason: 'bad-model', error: String(err?.message || err) }
    }
    const inputNames = session.inputNames || []
    const outputName = (session.outputNames || [])[0]
    const idsOf = (t) => tokenizeUnigram(t, tokenizer.trie, tokenizer.unk)
    const scorePairs = async (pairs, maxTok = rr.maxTok) => {
      const list = Array.isArray(pairs) ? pairs : []
      if (!list.length) return []
      const enc = list.map(([q, d]) => encodePair(idsOf, q, d, maxTok))
      const width = Math.max(...enc.map((e) => e.length))
      const n = enc.length
      const ids = new BigInt64Array(n * width)
      const mask = new BigInt64Array(n * width)
      for (let i = 0; i < n; i++) {
        const row = enc[i]
        for (let j = 0; j < row.length; j++) { ids[i * width + j] = BigInt(row[j]); mask[i * width + j] = 1n }
      }
      const feeds = {
        input_ids: new ort.Tensor('int64', ids, [n, width]),
        attention_mask: new ort.Tensor('int64', mask, [n, width])
      }
      if (inputNames.includes('token_type_ids')) feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(n * width), [n, width])
      const out = await session.run(feeds)
      const tensor = out[outputName]
      if (!tensor?.data) return []
      const data = tensor.data
      const res = []
      for (let i = 0; i < n; i++) res.push(1 / (1 + Math.exp(-Number(data[i]))))
      return res
    }
    return { ok: true, scorePairs, modelPath, engine: 'onnxruntime-node' }
  })()
  engineCache = { key, promise }
  return promise
}

// ---------------------------------------------------------------- 结果缓存（同步读）
const RERANK_CACHE_MAX = 128
const rerankCache = new Map()

export const rerankStats = {
  warm: { attempts: 0, ready: 0, cached: 0, errors: 0, lastMs: 0, lastAt: null, lastReason: null, lastPool: 0, lastTook: 0 }
}

export function rerankCached(root, query) {
  return rerankCache.get(`${root}|${sha1(String(query || '').trim())}`) || null
}

/** bench / 测试用：把一份已算好的缓存条目种回内存（root+query 计算 key）。 */
export function seedRerankEntry(root, query, entry) {
  if (!entry || typeof entry !== 'object') return false
  rerankCache.set(`${root}|${sha1(String(query || '').trim())}`, entry)
  return true
}

/** 测试/重载用：清缓存与引擎单例。 */
export function resetReranker() {
  engineCache = null
  rerankCache.clear()
}

/** 成对打分的 doc 文本：标题 + 需求/结果原文（summary）。上限 textChars。 */
export function rerankText(row, maxChars = 800) {
  const r = row || {}
  const t = `${String(r.title || '')}\n${String(r.summary || '')}`.replace(/\s+/g, ' ').trim()
  return t.slice(0, Math.max(60, Number(maxChars) || 800))
}

/**
 * 预热一次重排（异步）：语义向量 top-pool 候选 → 交叉编码器打分 → 写缓存。
 * 返回缓存条目 { at, order:[ids by score desc], scores:{id:score}, cos:{id:cos}, tookMs, pool } 或 null。
 * 任何失败都返回 null（调用方静默退回词法/无重排）。
 */
export async function warmRerank(root, query, semSettings = null, rrSettings = null) {
  const rr = rrSettings || resolveRerankSettings(root, {})
  if (!rr.enabled) return null
  const q = String(query || '').trim()
  if (!q) return null
  const key = `${root}|${sha1(q)}`
  const hit = rerankCache.get(key)
  if (hit) { rerankStats.warm.cached++; return hit }
  const started = Date.now()
  rerankStats.warm.attempts++
  try {
    let sem = semSettings
    if (!sem || typeof sem !== 'object') {
      sem = { ...semanticConfig({}), ...resolveSemanticSettings(root, {}) }
    }
    if (sem.enabled !== true) { rerankStats.warm.lastReason = 'semantic-off'; return null }
    const vec = await warmQuery(root, q, sem)
    if (!vec) { rerankStats.warm.errors++; rerankStats.warm.lastReason = 'no-query-vec'; return null }
    const index = loadDocIndex(root, sem)
    if (!index || !index.docs) { rerankStats.warm.errors++; rerankStats.warm.lastReason = 'no-doc-index'; return null }
    // 情节表：同 id 取最后一行；草稿不参与自动注入（与 searchMemories 自动召回同一口径）
    const epsById = new Map()
    for (const row of readJsonl(runtimePaths(root).indexFile)) {
      if (row && row.id) epsById.set(String(row.id), row)
    }
    const docs = index.docs
    const docIds = docs instanceof Map ? [...docs.keys()] : Object.keys(docs)
    const dim = Number(sem.dim ?? SEM_DEFAULTS.dim)
    const cand = []
    for (const rawId of docIds) {
      const id = String(rawId)
      const ep = epsById.get(id)
      if (!ep) continue
      if (ep.status === 'draft') continue
      const dv = docVector(index, id, dim)
      if (!dv) continue
      cand.push({ id, ep, cos: cosine(vec, dv) })
    }
    cand.sort((a, b) => b.cos - a.cos)
    const pool = cand.slice(0, Math.max(1, rr.pool))
    if (!pool.length) { rerankStats.warm.lastReason = 'empty-pool'; return null }
    const engine = await getReranker(root, rr)
    if (!engine.ok) { rerankStats.warm.errors++; rerankStats.warm.lastReason = engine.reason || 'engine-unavailable'; return null }
    const tScored = Date.now()
    const scored = await engine.scorePairs(pool.map((c) => [q, rerankText(c.ep, rr.textChars)]), rr.maxTok)
    if (!Array.isArray(scored) || scored.length !== pool.length) {
      rerankStats.warm.errors++; rerankStats.warm.lastReason = 'bad-scores'; return null
    }
    const items = pool.map((c, i) => ({ id: c.id, score: Math.round(Number(scored[i]) * 1000) / 1000, cos: Math.round(c.cos * 1000) / 1000, poolRank: i + 1 }))
    items.sort((a, b) => b.score - a.score)
    const entry = {
      at: Date.now(),
      order: items.map((x) => x.id),
      scores: Object.fromEntries(items.map((x) => [x.id, x.score])),
      cos: Object.fromEntries(items.map((x) => [x.id, x.cos])),
      poolRank: Object.fromEntries(items.map((x) => [x.id, x.poolRank])),
      pool: items.length,
      tookMs: Date.now() - started,
      scoredMs: Date.now() - tScored
    }
    if (rerankCache.size >= RERANK_CACHE_MAX) rerankCache.delete(rerankCache.keys().next().value)
    rerankCache.set(key, entry)
    rerankStats.warm.ready++
    rerankStats.warm.lastMs = Date.now() - started
    rerankStats.warm.lastAt = new Date().toISOString()
    rerankStats.warm.lastReason = null
    rerankStats.warm.lastPool = items.length
    rerankStats.warm.lastTook = entry.tookMs
    return entry
  } catch (err) {
    rerankStats.warm.errors++
    rerankStats.warm.lastReason = String(err?.message || err)
    return null
  }
}

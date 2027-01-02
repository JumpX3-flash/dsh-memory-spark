/**
 * 检索与下钻（docs/03-spec §6 / D8 / §8）。
 *
 * 对外三个动作：
 *   searchMemories(root, query, cfg)  → 命中列表 + 预算内的注入文本（开场召回 & memory_search 共用）
 *   readMemory(root, id)             → 按 id 下钻详情（偏好原文 / 会话 md）
 *   correctPreference(root, patch)   → 用户纠正：追加 raw（真相）+ 重算派生 preferences
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs'
import { runtimePaths, readJsonl, writeJsonlAtomic, writeJsonAtomic, appendJsonl, nowIso, safeFileName, indexFingerprint, rawFingerprint, readFingerprint, sameFiles, sameRaw, refreshIndexFingerprint, forgettingTier, readLastUsedIndex, fsWarn } from './fs.js'
import { tokenize, scoreDoc, rawTriggerHits, matchedAliasHits } from './lexical.js'
import { DOSSIER_DEFAULTS, ensureDossiers, readDossier, DOSSIER_PREFIX } from './dossier.js'
import { semanticConfig, loadDocIndex, docVector, docKeyVector, cosine, blendScore, queryVecCached, semanticWarmStats, SEM_DEFAULTS } from './semantic.js'
import { loadAliases } from './aliases.js'
import { clean, truncateChars } from './protocol.js'
import { loadCapabilities, readLatestComplete, readScript, rebuildCapabilityIndex, archiveCapabilityEntry, listArchivedCapabilities, archivedCapabilitiesDir, CAP_ARCHIVE_FILE } from './capability.js'
import { knowledgePath, headFile, listKnowledgeIds, loadKnowledgeIndex, loadKnowledgeHead, readKnowledge, scoreKnowledge, weightSummary, rebuildKnowledgeIndex, archiveKnowledgeEntry, listArchivedKnowledge, archivedKnowledgeDir } from './knowledge.js'
import { recordCapabilityReuse } from './usage.js'
import { resolveForgettingSettings, resolveSemanticSettings } from './config.js'
import { passesFacetFilter, claimTypeKey, claimTypeLabel, knowledgeDomainTerms } from './taxonomy.js'
import { PLUGIN_NAME } from './brand.js'
import { resolveRerankSettings, rerankCached } from './rerank.js'

export const DEFAULTS = {
  threshold: 3,
  // 偏好是“关于用户的事实”，不是词表释义。一个弱命中（只有 1 个触发概念）撞上
  // 泛问句时，先问用户是否真的在问自己的偏好；否则「咖啡」会把饮食偏好带进睡眠科普。
  prefIntentGate: true,
  maxPrefs: 8,
  // v3.6 §5：使用者习惯（行为倾向）单次注入上限与单条截断
  maxHabits: 4,
  habitChars: 160,
  // bench/out/tune.md：maxEpisodes 3→5 是唯一能提 recall 的条数旋钮（3 条时 66.7%，
  // 5 条时 77.8% 触顶；再往上 8 条无增益）。配合下面的 maxChars 一起调才有意义。
  maxEpisodes: 5,
  // 能力只命中一个标题/标签 bigram（2 分）不足以说明“用户要做这件工具能做的事”。
  // 至少要有完整触发词（3 分）或「标题 + 标签」这类组合证据；仍可用 thresholdCap 配置覆盖。
  thresholdCap: 3,
  maxCaps: 3,
  capChars: 160,
  thresholdKn: 3,
  maxKn: 2,
  knChars: 260,
  // 1600 是实测拐点：recall@5 从 1200 的 66.7% 直接拉满到 77.8%（= 池内上限，
  // 再加向量也超不过），而 token 只从 256 涨到 332；再往上 2400/4000 一点都不多拿，
  // 只多付 token。详见 bench/out/tune.md。
  maxChars: 1600,
  prefChars: 180,
  // v3.10 §5.2：pinned = 每轮必注，等于固定税。单条 ≤150 字符、最多 1 条；
  // 想要更长的常驻偏好就别 pinned，让它按 trigger 命中（命中时照样注入，但不占用每轮固定预算）。
  pinnedChars: 150,
  maxPinned: 1,
  episodeChars: 220,
  // v6.3：注入预算自适应——每段（习惯/偏好/情节/能力/知识）前 detailLimit 条给全文，
  // 其余只留「- [id] 标题」，正文靠 memory_read 下钻。实测单轮注入 ~1435 字符：
  // 全文条目数是主要成本，而召回值钱的是「知道有这条」，不是每条都读完。
  detailLimit: 3,
  // v5：语义增补（本地 embedding，默认关）。开启后每个候选按
  // `score + boost * cos²` 重排，cos < minCos 不加分；语义只是「增补」，
  // 命中判定（matched）仍以词法阈值为主。详见 lib/semantic.js。
  // v6：这里不再放 semanticEnabled/semanticMinCos/semanticBoost 缺省——
  // recallConfig() 会把 DEFAULTS 铺进 cfg，一旦铺进去，工具路径就等于每轮都「显式传了
  // semanticEnabled:false」，把 config.json 里打开的语义开关一路盖掉（线上真实踩过）。
  // 语义缺省统一由 lib/semantic.js 的 SEM_DEFAULTS 提供。
  // v6：说法映射（aliases.json）。空表时零开销；关掉即完全回到 v5 的打分口径。
  aliasesEnabled: true,
  // v3.11 F4：pinned 语义收窄。true（默认）= pinned 只影响「命中后的排序与不淘汰」，
  // 不再影响「是否命中」——旧语义让 pinned 每轮无条件进 hits，等于固定税，
  // 还会污染「未命中」统计口径（面板「未命中」永远 0）。
  // 显式设 false 可回到 v3.10「每轮必注」的老行为（向后兼容）。
  pinnedOnHit: true,
  // v4：检索分路。>0 时，先算每个区（rule = 偏好+习惯 / ep / cap / kn）的最高分，
  // 只有「够得着全局头名 × routeRatio」的区才保留命中——把「这句问的是规矩」和
  // 「这句问的是旧事」分开，避免弱命中跨区挤占同一份注入预算。
  // 实测（36 探针，2026-12-17）：0.5 时 recall@5 80.6%→83.3%、MRR 0.511→0.696、
  // 注入均值 337→309 token、噪音 4.56→3.97、精度 15.0%→17.3%；
  // 1.0 会把 gold 所在区整个剪掉（recall@5 掉到 72.2%）。0 = 关闭。
  routeRatio: 0.5,
  // v4 ②：使用者侧写常驻摘要（规则压缩、每轮携带、原文按需）。
  // 全部 active 偏好+习惯压成一行式索引，固定小预算（含标题 ≤ profileDigestChars 字符），
  // 解决「硬约束只在词法命中时才出现」的盲区；false = 关闭（回到纯召回块）。
  profileDigest: true,
  profileDigestChars: 800,
  profileDigestItemChars: 26,
  profileDigestMaxItems: 16,
  // v3.11 F4：同会话同一组命中在 TTL 内只注入一次（并发扇出 / 重试风暴不重复烧 token）。
  // 只对「自动注入」生效：memory_search 等显式查询（tools.js 传 trackReuse:false）与
  // 无会话身份的 http 浏览型调用一律豁免。
  recallDedupe: true,
  recallDedupeTtlMs: 10 * 60 * 1000,
  // v1.5：长请求包含多个独立诉求时，按完整意图片段分别检索，再用加权 RRF 合并。
  // 只改变「怎么查」，不扩张证据门槛；false 时完全退回单路检索。
  multiIntent: true,
  multiIntentMaxParts: 3,
  intentRrfK: 60,
  // v1.1.7：情节层「证据门槛」。词法打分下，一个 token 命中就能过阈值（trigger 3 分 = 阈值 3），
  // 于是「这句话里有一个词正好在那段旧会话里出现过」就能把整段情节塞进注入块。
  // bench/diag-noise.mjs 实测（dev 半区 35 探针）：非 gold 注入项里 37% 靠**单个 token** 命中，
  // 而且这些 token 的 DF 中位只有 0.06——不是泛词，是「具体但语义无关」（完成/数据/工作/项目）。
  // 所以不能靠 IDF 或泛词表救，只能要求**至少两个不同 token 同时命中**（= 两条独立证据）。
  // 单个 ASCII 标识符（gpu / pnpm / dsh）例外：这类词歧义低、往往是文件名或产品名。
  // 0/1 = 关闭（回到 v1.1.6 行为）；只作用于情节层，偏好/能力/知识的门槛不变。
  // 只作用于**自动注入**：显式查询（memory_search / 面板搜索）传 explicitSearch:true，跳过门槛——
  // 用户主动问了「完成」，就该看到含「完成度」的旧会话，而不是被静默过滤成 0 条。
  evidenceMinTokens: 2,
  evidenceAsciiSingle: true,
  // v7「记忆卷宗」（写时整理层，lib/dossier.js）：同一主题的终稿情节聚成 ds-* 卷宗；
  // 召回时同卷命中 ≥2 条折叠为 1 条卷宗导览（占 1 个情节名额），详情 memory_read(ds-*)。
  // false = 关闭折叠（回到纯单条情节召回，卷宗索引仍可手动重建）。
  dossierEnabled: true,
  dossierMinMembers: DOSSIER_DEFAULTS.minMembers,
  dossierMaxMembers: DOSSIER_DEFAULTS.maxMembers,
  dossierSim: DOSSIER_DEFAULTS.sim,
  dossierGistMembers: DOSSIER_DEFAULTS.gistMembers,
  dossierChars: DOSSIER_DEFAULTS.chars
}

/**
 * 行归属（v3.6 §5）：kind='habit' → 使用者习惯；其余（含历史行缺 kind）→ 偏好。
 * 老数据零迁移：preferences.raw.jsonl / preferences.jsonl 里没有 kind 字段的行一律按偏好解释。
 */
export function habitOf(row) {
  return String(row?.kind || '') === 'habit' ? 'habit' : 'pref'
}

// 会话上下文桥（v3.6）：lib/inject.js 是未分配文件（不得改），但召回记账必须带 sessionId
// （否则同一会话反复注入会被全额计入，节省数字虚高）。故由 lib/index.js 在注册 pre-step 时
// 用 withReuseSession 包一层，router 侧再从 ALS 里取——同一进程内的 recall 因此天然带会话身份。
const reuseSession = new AsyncLocalStorage()

/** 在给定会话上下文里执行 fn（同步返回 fn 的结果，Promise 会照常传递）。 */
export function withReuseSession(sessionId, fn) {
  const sid = sessionId == null ? '' : String(sessionId)
  if (!sid) return fn()
  return reuseSession.run(sid, fn)
}

/** 当前调用所处的会话 id（无上下文返回空串）。 */
export function currentReuseSession() {
  try { return String(reuseSession.getStore() || '') } catch { return '' }
}

// v3.11 F4：召回去重表（进程内 Map<key, at>）。
// 同一会话里「同一个问题」被反复注入（并发扇出、重试、同回合多步）是纯浪费——
// 记忆内容没变、模型上下文里已有同一块。
// key = 记忆区根 + 会话身份 + 问题指纹 + 命中 id 指纹：换问题、换会话、换记忆区都照常注入，
// 只有「同区同会话同一个问题」才被吸收——这样不会吃掉长会话里换问法再次召回的机会。
const recallEmitLog = new Map()

/** 去重 key：记忆区根 + 会话身份 + 问题指纹 + 命中 id 指纹（排序后，与顺序无关）。 */
export function recallDedupeKey(root, sessionId, ids, query = '') {
  const list = (Array.isArray(ids) ? ids : []).map(String).sort()
  const digest = (text) => createHash('sha1').update(String(text)).digest('hex').slice(0, 16)
  return [
    String(root || ''),
    String(sessionId || ''),
    digest(normalizeQuery(query)),
    digest(list.join('\u0000'))
  ].join('\u0000')
}

/** 问题归一化：NFKC + 压空白 + 小写（大小写/全半角/多余空格算同一个问题）。 */
function normalizeQuery(query) {
  return String(query == null ? '' : query).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 清空去重表（测试/排查用；生产不需要，TTL 自动过期）。 */
export function recallDedupeReset() {
  recallEmitLog.clear()
}

/** 当前去重表条目数（面板/测试断言用）。 */
export function recallDedupeSize() {
  return recallEmitLog.size
}

/**
 * v3.11 F4：kn 的「为什么是这条」。
 * scoreKnowledge 只回 score/matched（lib/knowledge.js 不在本次改动面内），这里按它的同一套
 * 分项规则给出各项**命中数**，字段名与 scoreDoc 的 breakdown 对齐（*Hits），
 * 供 inject.js:200 落盘、http.js:282 给面板显示。若哪天 scoreKnowledge 自己回 breakdown，
 * 调用处会优先用它（见 kn push 的 why 取值）。
 */
export function knBreakdown(queryTokens, row) {
  const tokens = queryTokens instanceof Set ? queryTokens : new Set()
  const count = (list) => (Array.isArray(list) ? list : []).filter((t) => tokenHit(tokens, t)).length
  const titleTokens = [...new Set(tokenize(row?.title || ''))]
  return {
    triggerHits: count(row?.triggers),
    domainHits: count([...knowledgeDomainTerms(row?.domain), ...(row?.domainAliases || [])]),
    classHits: count([row?.problemClass, ...(row?.problemClassAliases || [])]),
    titleHits: titleTokens.filter((t) => tokens.has(t)).length,
    paramHits: (row?.weights && typeof row.weights === 'object' ? Object.keys(row.weights) : []).filter((k) => tokenHit(tokens, k)).length,
    tagHits: (Array.isArray(row?.tags) ? row.tags : []).filter((t) => tokenHit(tokens, t)).length
  }
}

/**
 * 2026-12-20 再次分类：结构化检索参数解析。
 * kinds 支持数组或逗号串（'pref,habit,ep,cap,kn'）；all/缺省 = 不限制。
 * facet 只认 domain / problemClass / claimType / tag / tags 五个键（知识/技能的分类维度）。
 */
export function normalizeKindList(kinds) {
  let list
  if (Array.isArray(kinds)) list = kinds
  else if (typeof kinds === 'string') list = kinds.split(/[\s,，]+/)
  else return null
  const valid = ['pref', 'habit', 'ep', 'cap', 'kn']
  const out = new Set()
  for (const raw of list) {
    const k = String(raw || '').trim().toLowerCase()
    if (!k || k === 'all') return null
    if (valid.includes(k)) out.add(k)
  }
  return out.size ? out : null
}

export function pickFacet(cfg = {}) {
  const facet = {}
  if (cfg.domain) facet.domain = String(cfg.domain)
  if (cfg.problemClass) facet.problemClass = String(cfg.problemClass)
  if (cfg.claimType) facet.claimType = String(cfg.claimType)
  if (cfg.tag) facet.tag = String(cfg.tag)
  if (cfg.tags) facet.tags = cfg.tags
  return facet
}

/** 与 knowledge.js 的 matchSubstring 同口径：整词命中或 ≥2 字互相包含。 */
function tokenHit(tokens, term) {
  const t = String(term || '').toLowerCase()
  if (!t) return false
  if (tokens.has(t)) return true
  for (const q of tokens) if (q.length >= 2 && (t.includes(q) || q.includes(t))) return true
  return false
}

/** v3 §6.5：把 config.recall / config.knowledge 合并成检索配置（工具、注入、HTTP 共用一处）。 */
export function recallConfig(config = {}) {
  const base = { ...DEFAULTS, ...(config.recall || config) }
  const kn = config.knowledge || {}
  if (kn.enabled === false) base.knowledgeEnabled = false
  if (Number.isFinite(kn.thresholdKn)) base.thresholdKn = kn.thresholdKn
  if (Number.isFinite(kn.maxKnow)) base.maxKn = kn.maxKnow
  if (Number.isFinite(kn.knChars)) base.knChars = kn.knChars
  return base
}

/**
 * 读取当前有效的偏好（status=active 且未 superseded）。
 * v3.6 §5：习惯与偏好同表共存（kind 维度），过滤口径：
 *   - 缺省 / {kind:'pref'}：只返回偏好（不含习惯）——既有调用点（/state.counts、UI 偏好列表、curate）语义不变；
 *   - {kind:'all'}：偏好 + 习惯全返回（召回检索、trigger 倒排用）；
 *   - {kind:'habit'}：只返回习惯（/list?kind=habit 与 loadHabits 用）。
 */
export function loadPreferences(root, { kind } = {}) {
  const p = runtimePaths(root)
  const rows = readJsonl(p.preferencesFile)
  // t27：按 id 去重（历史派生表里出现过同 id 两行 active），同 id 取最后一行。
  const byId = new Map()
  for (const row of rows) {
    if (!row || !row.id || row.status === 'superseded' || row.superseded_by) continue
    byId.set(row.id, row)
  }
  const want = kind === 'all' || kind === 'habit' || kind === 'pref' ? kind : 'pref'
  return [...byId.values()]
    .filter((r) => r && r.id && r.status !== 'superseded' && !r.superseded_by)
    .map((r) => ({
      ...r,
      kind: habitOf(r),
      triggers: Array.isArray(r.triggers) ? r.triggers : [],
      tags: Array.isArray(r.tags) ? r.tags : []
    }))
    .filter((r) => want === 'all' || r.kind === want)
}

/** 读取情节索引：同 sessionId 保留最后一条（幂等 upsert 的兜底）。 */
export function loadEpisodes(root) {
  const p = runtimePaths(root)
  const bySession = new Map()
  for (const row of readJsonl(p.indexFile)) {
    // 手动遗忘的 manifest 墓碑永远不是活跃投影；即便旧索引/导入包残留该行也不得召回。
    if (!row || !row.id || row.status === 'forgotten') continue
    const key = row.sessionId || row.id
    bySession.set(key, row)
  }
  return [...bySession.values()]
}

/**
 * t10：真正的「检索命中」= 除必注(pinned)偏好之外的命中。
 *
 * 为什么不能直接看 `hits.length`：即使 pinnedOnHit=true（pinned 也要真命中才进 hits），
 * pinned 命中后仍会在统计上单列——pinned 命中而其它全是空，语义上仍是「没检索到东西」，
 * 面板要能把它与普通未命中分开（pinnedOnly）。**统计口径**（未命中）用本函数，
 * **注入口径**仍用 hits —— 两者刻意不合并。
 */
export function substantiveHits(hits) {
  return (Array.isArray(hits) ? hits : []).filter((h) => h && h.pinned !== true)
}

/**
 * 锚点预览窗（借鉴竞品「命中锚点」思路，自研实现）：
 * 旧行为对长文本永远只留开头；当命中词落在正文后半段时，模型看到的全是无关开头。
 * 这里若某个查询词落在开头窗口之外，就改取以首个命中词为锚的窗口（约 30% 位置），
 * 前后用 … 标注截断；短文本 / 锚点就在开头窗口内 / 找不到锚，结果与旧的 clean(text, maxLen) 逐字一致。
 * 只影响给模型看的预览，不参与打分与排序。
 */
function cleanWithAnchor(text, maxLen, queryTokens) {
  const limit = Number(maxLen) || 0
  if (!limit) return ''
  const full = clean(text, 0) // sanitizeText 的 maxLen=0 不截断：先拿到脱敏/清洗后的全文再取窗
  if (full.length <= limit) return full
  const head = full.slice(0, Math.max(0, limit - 1)) + '…'
  const hasTokens = queryTokens && ((typeof queryTokens.size === 'number' && queryTokens.size > 0) || (Array.isArray(queryTokens) && queryTokens.length > 0))
  if (!hasTokens) return head
  const lower = full.toLowerCase()
  let pos = -1
  let anchorLen = 0
  for (const raw of queryTokens) {
    const token = String(raw || '').toLowerCase()
    if (!token) continue
    const i = lower.indexOf(token)
    if (i < 0) continue
    if (pos < 0 || i < pos) { pos = i; anchorLen = token.length }
  }
  if (pos < 0) return head
  // 命中词完整落在开头窗口内：保持旧的「只留开头」行为
  if (pos + anchorLen <= limit - 1) return head
  let start = Math.max(0, pos - Math.floor(limit * 0.3))
  let end = Math.min(full.length, start + limit)
  if (end - start < limit) start = Math.max(0, end - limit)
  let out = (start > 0 ? '…' : '') + full.slice(start, end) + (end < full.length ? '…' : '')
  if (out.length > limit) out = out.slice(0, limit - 1) + '…'
  return out
}

/** 运行期语义配置里允许覆盖代码缺省的字段（modelDir / indexFile 走插件配置，不在这里动）。 */
const SEM_OVERRIDABLE = new Set([
  'minCos', 'admitMinCos', 'boost', 'textChars', 'maxLen', 'threads', 'maxDocs', 'admit', 'admitMax',
  // P0-1：语义独立召回臂（arm:'off' 时逐字节回到 v6.1 的「补分 + 放行」行为）
  // P0-1b：armSemWeight = 加权 RRF 的语义项权重（词法项固定 1）
  'arm', 'armPool', 'armAdmitMax', 'armSemWeight', 'armRrfK', 'armKinds',
  // P0-3：要点臂（第三路 RRF）。armKeyWeight 缺省 0 → 不参与排序、不写审计字段（逐字节旧行为）
  'armKeyWeight', 'armKeyPool',
  // 预算（2026-12-17）：预热与批量刷新都有硬预算；0 = 不限（老行为）
  'warmBudgetMs', 'refreshBudgetMs'
])

/**
 * v5 语义增补上下文：一次查询只建一次（配置 + 查询向量 + 文档向量索引）。
 *
 * 查询向量由 `agent/pre-step` 预热的缓存提供（宿主 systemPrompt 的 text 提供者是同步的，
 * 这里 await 不了任何东西）；缓存没有 → 返回 null，调用方退回纯词法，零回归。
 * 纯读：不建索引、不写盘、不联网。
 * @param {string} root
 * @param {object} cfg 已合并 DEFAULTS 的配置
 * @param {string} query
 * @returns {{cfg:object, vec:Float32Array, index:object}|null}
 */
function semanticContext(root, cfg, query, runtimeSem = null, explicitSem = null) {
  const semCfg = mergeSemCfg(cfg, runtimeSem, explicitSem)
  if (!semCfg.enabled) return null
  const vec = cfg.queryVec || queryVecCached(query)
  if (!vec) return null
  const index = loadDocIndex(root, semCfg)
  if (!index || index.dim !== semCfg.dim) return null
  return { cfg: semCfg, vec, index }
}

/** 语义配置的优先级合并：代码/插件 Config → 运行期 config.json → 调用方显式 semanticXxx。 */
function mergeSemCfg(cfg, runtimeSem = null, explicitSem = null) {
  const semCfg = semanticConfig(cfg)
  // 运行期 config.json 的 semantic 段（设置页 / 手改）优先于代码缺省；
  // 也优先于插件 Config 里的 semantic 段（那一层的 enabled 缺省是 false，会把设置页的开关盖掉）。
  if (runtimeSem) {
    for (const key of Object.keys(runtimeSem)) {
      if (key === 'enabled' || SEM_OVERRIDABLE.has(key)) semCfg[key] = runtimeSem[key]
    }
  }
  // 调用方显式传的 semanticXxx 最高（bench/测试要能精确控制阈值与权重）。
  // 只认「原始 config 里真出现过」的键——DEFAULTS 里的 semanticEnabled:false 不能当显式关闭。
  if (explicitSem) {
    for (const key of Object.keys(explicitSem)) {
      if (key === 'enabled' || SEM_OVERRIDABLE.has(key)) semCfg[key] = explicitSem[key]
    }
  }
  return semCfg
}

/**
 * 诊断：语义这一路到底为什么生效/不生效（`memory_search debug` 用它如实回答）。
 * @returns {{enabled:boolean, minCos:number, boost:number, queryVec:boolean, indexDim:number|null, dim:number, modelDir:string}}
 */
export function semanticDiagnosis(root, query, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const runtimeSem = resolveSemanticSettings(root, config)
  const explicitSem = {}
  for (const key of Object.keys(SEM_DEFAULTS)) {
    const v = config[`semantic${key[0].toUpperCase()}${key.slice(1)}`]
    if (v !== undefined) explicitSem[key] = v
  }
  const semCfg = mergeSemCfg(cfg, runtimeSem, explicitSem)
  let indexDim = null
  try {
    const idx = loadDocIndex(root, semCfg)
    indexDim = idx && Number.isFinite(idx.dim) ? idx.dim : null
  } catch { indexDim = null }
  return {
    enabled: semCfg.enabled === true,
    minCos: semCfg.minCos,
    admitMinCos: semCfg.admitMinCos,
    boost: semCfg.boost,
    admit: semCfg.admit !== false,
    admitMax: semCfg.admitMax,
    queryVec: Boolean(cfg.queryVec || queryVecCached(query)),
    // 2026-12-17：预热/刷新的运行时计数 —— 回答「这一轮为什么没语义」
    warm: semanticWarmStats(),
    // 0 = 没有可用索引（宿主 schema 不收 null，这里用 0 当「无」）
    indexDim: indexDim === null ? 0 : indexDim,
    dim: semCfg.dim,
    modelDir: semCfg.modelDir
  }
}

/**
 * 给一条候选加语义分。不改 matched——命中判定仍归词法阈值，语义只做「补分与重排」，
 * 这样关掉语义时行为逐字节不变，打开时也不会把「词法没命中」的东西偷偷塞进注入块。
 * @param {object|null} sem semanticContext 的返回值
 * @param {string} id 候选 id（偏好/情节用自身 id；能力/知识用 row.id）
 * @param {{score:number, matched:boolean, breakdown:object}} scored
 * @returns {{score:number, matched:boolean, breakdown:object}}
 */
function applySemantic(sem, id, scored) {
  if (!sem) return scored
  const dv = docVector(sem.index, id, sem.cfg.dim)
  if (!dv) return scored
  const cos = cosine(sem.vec, dv)
  // P0-1：arm 开启时语义不再往词法分上加 boost —— 词法分保持原样参与 lexRank，
  // 语义的贡献全部交给后面的 RRF 融合（applySemanticArm）。这里只留 cos 供审计。
  if (['rrf', 'floor', 'floor-min'].includes(String(sem.cfg.arm || ''))) {
    return {
      score: scored.score,
      matched: scored.matched,
      breakdown: {
        ...(scored.breakdown || {}),
    semantic: { cos: Math.round(cos * 1000) / 1000, arm: sem.cfg.arm }
      }
    }
  }
  const blended = blendScore(scored.score, cos, sem.cfg)
  if (!blended.used) return scored
  return {
    score: blended.score,
    matched: scored.matched,
    breakdown: {
      ...(scored.breakdown || {}),
      semantic: { cos: Math.round(cos * 1000) / 1000, bonus: Math.round(blended.bonus * 100) / 100 }
    }
  }
}

/**
 * P0-1（2026-12-17）：语义独立召回臂 + RRF 融合。
 *
 * 老行为（v6.1）里语义只给词法命中补分（boost*cos²），外加最多 admitMax 条「放行」，
 * 所以词法一条都没命中的改写型 query 永远进不了候选池。这里把语义当成与词法并列的一路召回：
 *   1) 语义臂：全量文档向量算 cos，cos≥minCos 的按 cos 降序取前 armPool（默认 12）；
 *   2) 融合：fused = 1/(armRrfK+lexRank) + 1/(armRrfK+semRank)，缺一臂该项为 0；
 *   3) 纯语义候选：词法未命中、kind ∈ armKinds、按 cos 降序取前 armAdmitMax 条；
 *   4) 排序：pinned 优先 → fused 降序 → updatedAt 降序。之后的分桶/预算逻辑完全不动。
 *
 * 纯读：不建索引、不写盘。arm:'off' 时本函数不会被调用（走原 admit 分支）。
 * @param {string} root
 * @param {object} sem semanticContext 的返回值
 * @param {object[]} routed routeHits 之后的词法命中
 * @param {{cfg:object, excluded:Set<string>, includeDrafts:boolean, queryTokens:Set<string>, forget:object}} opts
 * @returns {object[]} 融合后的命中（含纯语义放行条目）
 */
function fuseSemanticArm(root, sem, routed, { cfg, excluded, includeDrafts, queryTokens, forget }) {
  const scfg = sem.cfg
  const k = Number(scfg.armRrfK) > 0 ? Number(scfg.armRrfK) : SEM_DEFAULTS.armRrfK
  // 2026-12-19「重新反省」：纯语义放行门槛 = max(minCos, admitMinCos)。
  // 有词法证据的命中照旧只用 minCos 参与语义臂排序；没有任何词法证据的「纯语义猜中」必须过 admitMinCos。
  const admitBar = Math.max(
    Number.isFinite(Number(scfg.minCos)) ? Number(scfg.minCos) : SEM_DEFAULTS.minCos,
    Number.isFinite(Number(scfg.admitMinCos)) ? Number(scfg.admitMinCos) : SEM_DEFAULTS.admitMinCos
  )
  // P0-1b 加权 RRF：词法项固定权重 1，语义项权重可配（0 = 纯词法排序，1 = 等权融合）
  const semW = Number.isFinite(Number(scfg.armSemWeight))
    ? Math.max(0, Number(scfg.armSemWeight))
    : SEM_DEFAULTS.armSemWeight
  // P0-3：要点臂权重（缺省 0 = 关；0 时不建池、不算 cos、不写审计字段 → 输出与上线前逐字节一致）
  const keyW = Number.isFinite(Number(scfg.armKeyWeight))
    ? Math.max(0, Number(scfg.armKeyWeight))
    : SEM_DEFAULTS.armKeyWeight
  const poolSize = Math.max(0, Math.round(Number(scfg.armPool) || 0))
  const keyPoolSize = Math.max(0, Math.round(Number(scfg.armKeyPool) || 0))
  const admitCfgN = Number(scfg.armAdmitMax)
  const admitBase = Number.isFinite(admitCfgN) ? Math.max(0, Math.round(admitCfgN)) : SEM_DEFAULTS.armAdmitMax
  // 2026-12-19「重新反省」：自动注入缺省不放行纯语义候选（armAdmitMax 缺省 0）——
  // 没有词法证据的「猜中」在真实审计里全是噪声（见 lib/semantic.js 注释）。
  // 显式检索（memory_search / 面板搜索传 explicitSearch:true）至少放行 1 条，人主动找时可被语义补位。
  const admitMax = cfg.explicitSearch === true ? Math.max(admitBase, 1) : admitBase
  const kinds = new Set(String(scfg.armKinds || SEM_DEFAULTS.armKinds).split(',').map((s) => s.trim()).filter(Boolean))
  if (cfg.knowledgeEnabled === false) kinds.delete('kn')
  // 变体 D（promote-only floor）：arm:'floor'（严格保持词法名次）/ 'floor-min'（名次下限）下生效
  const floorMode = ['floor', 'floor-min'].includes(String(scfg.arm || ''))
  const PURE_SEM_FLOOR = 1e6
  const docs = sem.index && sem.index.docs
  if (!docs) return routed

  // 1) 语义臂：先在候选集里排掉「不可能被注入的文档」（excluded / ep 草稿 / 知识草稿 /
  //    知识全局关），再算 cos、过 minCos 门槛、取前 armPool。
  //    排草稿必须在排序**之前**：草稿占掉池位，池外的真候选就永远进不来（spec §3）。
  const epsById = new Map(loadEpisodes(root).map((e) => [String(e.id), e]))
  const knById = new Map()
  for (const row of loadKnowledgeIndex(root)) {
    if (row && row.id) knById.set(String(row.id), row)
  }
  const knUsable = cfg.knowledgeEnabled !== false && kinds.has('kn')
  const docIds = docs instanceof Map ? [...docs.keys()] : Object.keys(docs)
  const scored = []
  for (const rawId of docIds) {
    const id = String(rawId)
    if (excluded.has(id)) continue
    const ep = epsById.get(id)
    const kn = ep ? null : knById.get(id)
    const kind = ep ? 'ep' : (kn ? 'kn' : null)
    // 草稿不参与自动注入（与主循环同一口径），知识全局关时也不该占池位
    if (kind === 'ep' && !includeDrafts && ep.status === 'draft') continue
    if (kind === 'kn' && (!knUsable || String(kn.status || 'active') === 'draft')) continue
    const dv = docVector(sem.index, id, scfg.dim)
    if (!dv) continue
    const cos = cosine(sem.vec, dv)
    if (!(cos >= scfg.minCos)) continue
    scored.push({ id, cos })
  }
  scored.sort((a, b) => b.cos - a.cos)
  const pool = scored.slice(0, poolSize)
  const semRank = new Map()
  const cosOf = new Map()
  for (let i = 0; i < pool.length; i++) {
    semRank.set(pool[i].id, i + 1)
    cosOf.set(pool[i].id, pool[i].cos)
  }

  // 1b) 要点臂（P0-3）：与语义臂同一套排除口径（excluded / ep 草稿 / 知识草稿 / 知识全局关），
  //     按要点向量 cos 降序取前 armKeyPool。要点是「更短的同义表征」，与正文向量并列竞争。
  const keyRank = new Map()
  const keyCosOf = new Map()
  if (keyW > 0 && keyPoolSize > 0) {
    const keyScored = []
    for (const rawId of docIds) {
      const id = String(rawId)
      if (excluded.has(id)) continue
      const ep = epsById.get(id)
      const kn = ep ? null : knById.get(id)
      const kind = ep ? 'ep' : (kn ? 'kn' : null)
      if (!kind) continue
      if (kind === 'ep' && !includeDrafts && ep.status === 'draft') continue
      if (kind === 'kn' && (!knUsable || String(kn.status || 'active') === 'draft')) continue
      const kv = docKeyVector(sem.index, id, scfg.dim)
      if (!kv) continue
      const kcos = cosine(sem.vec, kv)
      if (!(kcos >= scfg.minCos)) continue
      keyScored.push({ id, cos: kcos })
    }
    keyScored.sort((a, b) => b.cos - a.cos)
    const kpool = keyScored.slice(0, keyPoolSize)
    for (let i = 0; i < kpool.length; i++) {
      keyRank.set(kpool[i].id, i + 1)
      keyCosOf.set(kpool[i].id, kpool[i].cos)
    }
  }

  // 2) 两臂融合：词法命中没进语义池 → 语义项 0；纯语义候选没有 lexRank → 词法项 0。
  const fuse = (hit) => {
    const id = String(hit.id)
    const lexRank = Number(hit.lexRank) || null
    const sr = semRank.get(id) || null
    const kr = keyW > 0 ? (keyRank.get(id) || null) : null
    const rrf = (lexRank ? 1 / (k + lexRank) : 0) + (sr ? semW / (k + sr) : 0) + (kr ? keyW / (k + kr) : 0)
    const prev = hit.why && hit.why.semantic && Number.isFinite(Number(hit.why.semantic.cos)) ? Number(hit.why.semantic.cos) : null
    const cos = cosOf.has(id) ? cosOf.get(id) : prev
    const prevKey = hit.why && hit.why.semantic && Number.isFinite(Number(hit.why.semantic.keyCos)) ? Number(hit.why.semantic.keyCos) : null
    const kcos = keyCosOf.has(id) ? keyCosOf.get(id) : prevKey
    return {
      ...hit,
      rrf,
      why: {
        ...(hit.why || {}),
        semantic: {
          cos: cos === null ? null : Math.round(cos * 1000) / 1000,
          semRank: sr,
          lexRank,
          rrf: Math.round(rrf * 10000) / 10000,
          semWeight: semW,
          arm: 'rrf',
          // 要点臂只在开启时出现在审计里：缺省 0 的输出与改动前逐字节一致
          ...(keyW > 0 ? {
            keyCos: kcos === null ? null : Math.round(kcos * 1000) / 1000,
            keyRank: kr,
            keyWeight: keyW
          } : {})
        }
      }
    }
  }
  const fused = routed.map(fuse)

  // 3) 纯语义放行：只补词法没命中的 ep/kn（armKinds 之外一律不放）。
  if (admitMax > 0 && scfg.admit !== false && pool.length) {
    const have = new Set(fused.map((h) => String(h.id)))
    let admitted = 0
    const admit = (cand) => {
      if (have.has(cand.id)) return false
      const ep = epsById.get(cand.id)
      const kn = ep ? null : knById.get(cand.id)
      const kind = ep ? 'ep' : (kn ? 'kn' : null)
      if (!kind || !kinds.has(kind)) return false
      const pinnedCand = kind === 'ep' && ep.pinned === true
      // 非 pinned 的纯语义候选必须过「放行门槛」（比排序门槛更严）；pinned 必注语义不受限
      if (!pinnedCand && !(Number(cand.cos) >= admitBar)) return false
      // 草稿不参与自动注入（与主循环同一口径）
      if (kind === 'ep' && !includeDrafts && ep.status === 'draft') return false
      if (kind === 'kn' && String(kn.status || 'active') === 'draft') return false
      const row = ep || kn
      const hit = decorateWithDecay({
        kind,
        id: cand.id,
        title: kind === 'kn' ? (kn.title || cand.id) : (ep.title || cand.id),
        score: cfg.threshold,
        // 审计/面板要能一眼看出「这条不是词法命中，是语义臂放行进来的」
        semanticOnly: true,
        pinned: kind === 'ep' && ep.pinned === true,
        triggers: row.triggers || [],
        tags: kind === 'ep' ? (ep.tags || []) : (kn.tags || []),
        scope: row.scope || 'global',
        text: cleanWithAnchor(row.summary || '', kind === 'kn' ? cfg.knChars : cfg.episodeChars, queryTokens),
        updatedAt: row.updatedAt || row.archivedAt || row.createdAt || null,
        ...(kind === 'kn' ? {
          version: kn.version,
          domain: kn.domain,
          problemClass: kn.problemClass,
          weightSummary: kn.weightSummary || '',
          openReviews: Number(kn.openReviews) || 0,
          pending: [],
          status: kn.status,
          claimType: claimTypeKey(kn.claimType, kn),
          whenToUse: kn.whenToUse || ''
        } : {})
      }, row, forget)
      fused.push(fuse(hit))
      have.add(cand.id)
      admitted++
      return true
    }
    // pinned 是必注语义：不占「语义放行」名额，也不允许被名额挤掉（与主循环 pinned 不被预算裁掉一致）
    for (const cand of pool) {
      const ep = epsById.get(cand.id)
      if (ep && ep.pinned === true) admit(cand)
    }
    const pinnedCount = admitted
    for (const cand of pool) {
      if (admitted - pinnedCount >= admitMax) break
      admit(cand)
    }
  }

  // 4) pinned 优先（维持现状）→ fused 降序 → updatedAt 降序
  const byFusion = (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
    || (b.rrf || 0) - (a.rrf || 0)
    || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))

  // 5) 变体 D（promote-only floor），两个口径：
  //    arm:'floor'（推荐档）：严格保持**词法已命中条目之间的相对名次**（名次 = 词法名次），
  //      纯语义条目（词法未命中）一律排在所有词法命中之后，按放行顺序（cos 降序）。
  //      → 对任何词法本来能召回的探针，构造上不可能变差（变差 0 / 整条丢失 0）。
  //    arm:'floor-min'（对照档）：有效名次 = min(词法名次, 融合名次)，即「语义可以提前」。
  //      实测会因低名次条目跃迁把高名次词法命中整体后推（3 条探针变差），只留作证据口径。
  //    两档都不引入新的打分公式，只在融合结果上重排名次。
  if (floorMode) {
    const strict = String(scfg.arm || '') === 'floor'
    const fusePos = new Map()
    if (!strict) {
      let pos = 0
      for (const h of [...fused].sort(byFusion)) {
        if (h.pinned) continue
        pos += 1
        fusePos.set(String(h.id), pos)
      }
    }
    const effOf = (h) => {
      if (h.semanticOnly) return PURE_SEM_FLOOR
      const lr = Number(h.lexRank) || null
      if (strict || !lr) return lr || fusePos.get(String(h.id)) || PURE_SEM_FLOOR
      const fp = fusePos.get(String(h.id)) || null
      return fp ? Math.min(lr, fp) : lr
    }
    fused.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
      || effOf(a) - effOf(b)
      || (Number(a.lexRank) || PURE_SEM_FLOOR) - (Number(b.lexRank) || PURE_SEM_FLOOR)
      || (b.rrf || 0) - (a.rrf || 0)
      || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    for (const h of fused) {
      const s = h.why && h.why.semantic
      if (!s) continue
      const eff = effOf(h)
      s.arm = strict ? 'floor' : 'floor-min'
      s.effRank = eff >= PURE_SEM_FLOOR ? null : eff
      s.promoted = Boolean(Number(h.lexRank) && eff < Number(h.lexRank))
    }
    return fused
  }
  fused.sort(byFusion)
  return fused
}

/**
 * v7.3（B · 2026-12-20）：交叉编码器重排（同步，只读 rerankCached 的结果缓存）。
 * - 只动 kind==='ep'：已命中的情节按 rerank 分（sigmoid，0..1）降序重排；
 *   语义池 Top-pool 里没被词法命中、但 rerank 分 >= rrCfg.minScore 的终稿情节最多新增 rrCfg.maxAdmit 条；
 * - pinned 情节永远在最前（与既有 pinned 优先口径一致）；
 * - 没出现在 rerank 池里的原词法命中排在已打分的之后，保持原相对顺序（不放逐词法命中）；
 * - 没预热 / 模型不可用 / 语义关闭 → 缓存为空 → 原样返回（fail-open，零回归）。
 */
function applyRerank(root, query, routed, { cfg, rrCfg, excluded, includeDrafts, queryTokens, forget }) {
  const entry = rerankCached(root, query)
  if (!entry || !entry.scores) return routed
  const epsById = new Map(loadEpisodes(root).map((e) => [String(e.id), e]))
  const scoreOf = (id) => {
    const v = entry.scores[String(id)]
    return Number.isFinite(Number(v)) ? Number(v) : null
  }
  const have = new Set(routed.map((h) => String(h.id)))
  const eps = routed.filter((h) => h.kind === 'ep')
  const firstPos = new Map(routed.map((h, i) => [String(h.id), i]))
  // 1) 新增：rerank 分 >= minScore 的候选（按 order 即分数降序），最多 maxAdmit 条
  let added = 0
  for (const rawId of entry.order || []) {
    const id = String(rawId)
    if (have.has(id) || excluded.has(id)) continue
    const ep = epsById.get(id)
    if (!ep) continue
    if (!includeDrafts && ep.status === 'draft') continue
    const isPinned = ep.pinned === true
    // pinned 必注不占放行名额（与 fuseSemanticArm 的 admit 口径一致）
    if (!isPinned && added >= rrCfg.maxAdmit) continue
    const sc = scoreOf(id)
    if (sc === null || sc < rrCfg.minScore) continue
    const hit = decorateWithDecay({
        kind: 'ep',
        id,
        title: ep.title || id,
        score: cfg.threshold,
        rerankOnly: true,
        why: {
          rerank: {
            score: sc,
            cos: entry.cos ? (entry.cos[id] ?? null) : null,
            poolRank: entry.poolRank ? (entry.poolRank[id] ?? null) : null,
            admitted: true
          }
        },
        pinned: ep.pinned === true,
        triggers: ep.triggers || [],
        tags: ep.tags || [],
        scope: ep.scope || 'global',
        text: cleanWithAnchor(ep.summary || '', cfg.episodeChars, queryTokens),
        updatedAt: ep.updatedAt || ep.archivedAt || ep.createdAt || null
      }, ep, forget)
    eps.push(hit)
    have.add(id)
    if (!isPinned) added++
  }
  if (!eps.length) return routed
  // 2) 排序：pinned 最前 → rerank 分降序（没进池的原命中按 -1 排后）→ 原顺序
  const positionOf = (h) => (firstPos.has(String(h.id)) ? firstPos.get(String(h.id)) : routed.length + eps.indexOf(h))
  const skey = (h) => {
    if (h.pinned === true) return 2
    const sc = scoreOf(h.id)
    return sc === null ? -1 : sc
  }
  eps.sort((a, b) => (skey(b) - skey(a)) || (positionOf(a) - positionOf(b)))
  // 3) 回填：原 ep 槽位按新顺序填回；新增的 ep 追加到末尾（选择阶段按 kind 过滤，顺序自然生效）
  let i = 0
  const out = []
  for (const h of routed) {
    if (h.kind === 'ep') out.push(eps[i++])
    else out.push(h)
  }
  while (i < eps.length) out.push(eps[i++])
  // 4) 审计：命中情节的 why 里写 rerank 分
  for (const h of eps) {
    const sc = scoreOf(h.id)
    if (sc === null) continue
    h.why = { ...(h.why || {}), rerank: { ...((h.why && h.why.rerank) || {}), score: sc } }
  }
  return out
}

/**
 * v1.1.7：一段情节里「被 query 命中的不同 token」。
 *
 * 与 scoreDoc 同源（trigger/title/tag 都先 tokenize），但这里只数**去重后的 token**，
 * 不累加权重——同一句里同一个词出现在 trigger 和 title，只算一个证据。
 * 话题命中的情况：hit.title / hit.triggers 已经是「父标题 › 话题标题」与话题自己的触发词，
 * 一并计入，避免长会话的话题命中被门槛误杀。
 * @param {Set<string>} queryTokens
 * @param {object} episode
 * @param {object|null} hit
 * @param {{query?:string, aliases?:string[]}} [options]
 * @returns {string[]}
 */
export function episodeEvidence(queryTokens, episode, hit = null, options = {}) {
  const toks = new Set()
  const add = (value) => {
    for (const t of tokenize(value || '')) toks.add(t)
  }
  const episodeTriggers = Array.isArray(episode?.triggers) ? episode.triggers : []
  const hitTriggers = Array.isArray(hit?.triggers) ? hit.triggers : []
  for (const t of episodeTriggers) add(t)
  add(episode?.title || '')
  for (const t of Array.isArray(episode?.tags) ? episode.tags : []) add(t)
  // v1.2（2026-12-20）：需求原文（summary 里的「需求：…」）是情节自己的话，算证据。
  add(episode?.summary || '')
  // 说法映射是用户确认过的「同一件事的另一种说法」。按完整别名短语算一条证据，
  // 不能把三字别名切出的多个重叠 bigram 当多条独立证据（那会重演「保温杯」的重复计数）。
  if (hit) {
    add(hit.title || '')
    for (const t of hitTriggers) add(t)
  }
  const rawRescued = [
    ...rawTriggerHits(queryTokens, episodeTriggers, options?.query),
    ...rawTriggerHits(queryTokens, hitTriggers, options?.query)
  ]
  const matched = [...toks].filter((t) => queryTokens.has(t))
  // 原文兜底命中的是完整 trigger（如「京都」）。已确认的别名最多补一条证据：
  // mined 别名按 bigram 存放，同一段陌生说法会命中多个相邻条目，不能当作多次独立印证。
  const aliasRescued = matchedAliasHits(queryTokens, options?.aliases).slice(0, 1)
  for (const raw of [...rawRescued, ...aliasRescued]) if (!matched.includes(raw)) matched.push(raw)
  return independentEvidence(matched, options?.query)
}

/** 单个 ASCII 标识符（gpu / pnpm / dsh / ops_bash）：歧义低，单独命中也算证据。
 *  要求 ≥2 字符——tokenize 本身就不产出单字符 ASCII 词，这里对齐口径，避免把 ['a'] 这类
 *  测试用/脏数据当成真标识符。 */
const ASCII_TOKEN = /^[a-z0-9][a-z0-9_+.#-]+$/

/**
 * 从命中 token 中选出在 query 原文里互不重叠的证据。
 * “保温杯”会切成 保温 + 温杯，两段区间在原文重叠一个字，只说明同一个物体被撞上了一次；
 * 不能因为窗口滑了一格就冒充两条独立证据。按区间最早结束贪心选代表（经典区间调度），
 * 长句里不同词区的多个命中仍各自保留。未提供 query 原文时保持旧的去重口径（向后兼容）。
 */
export function independentEvidence(matched, queryText = '') {
  if (!Array.isArray(matched)) return matched
  const uniq = [...new Set(matched)]
  if (!queryText || uniq.length < 2) return uniq
  const raw = String(queryText).toLowerCase()
  const spans = []
  for (const token of uniq) {
    const needle = token.toLowerCase()
    let from = 0
    while (needle && from <= raw.length - needle.length) {
      const start = raw.indexOf(needle, from)
      if (start < 0) break
      spans.push({ token, start, end: start + needle.length })
      from = start + 1
    }
  }
  spans.sort((a, b) => a.end - b.end || a.start - b.start)
  const chosen = new Set()
  let lastEnd = -1
  for (const span of spans) {
    if (span.start < lastEnd) continue
    chosen.add(span.token)
    lastEnd = span.end
  }
  return uniq.filter((t) => chosen.has(t))
}

/**
 * 证据门槛判定（纯函数，fail-open）。
 * @param {string[]} matched 命中的不同 token
 * @param {{evidenceMinTokens?:number, evidenceAsciiSingle?:boolean}} cfg
 * @returns {boolean}
 */
export function passesEpisodeEvidence(matched, cfg = {}) {
  const min = Number(cfg.evidenceMinTokens)
  if (!(min > 1)) return true                    // 未开启 / 配成 1 → 老行为
  if (!Array.isArray(matched)) return true       // 形状不对 → 宁可放过，不要静默吞条目
  if (matched.length >= min) return true
  if (cfg.evidenceAsciiSingle !== false && matched.length === 1 && ASCII_TOKEN.test(matched[0])) return true
  return false
}

const PREF_QUESTION = /[?？]|[吗呢]$|怎么|如何|为什么|为何|什么|哪(?:里|儿|个|种|些)?|是否|能否|可否|能不能|可不可以|要不要|还是/
const PREF_PERSONAL = /(?:我|咱|本人)(?:的)?(?:平时|一般|通常|平常|一贯|一直|个人)?[^，。！？?!]{0,8}(?:喜欢|偏好|偏爱|爱喝|爱用|爱吃|讨厌|不喜欢|习惯|口味|常用)/
// 询问规范或偏好本身（汇报要求是什么），放行单触发命中；泛化的「需要」不算。
const PREF_ASK = /(?:偏好|习惯|要求|规范|规矩|约定|口径|风格)/

/**
 * 偏好的弱命中意图闸。只拦「像在向助手问通用问题、且没有第一人称偏好线索」的单概念命中；
 * 多触发/别名证据、单个精确 ASCII 标识符触发（如 pnpm / git，与情节门槛同一类豁免）、
 * 陈述句、显式搜索都放行。偏好仍不套用情节层的 evidenceMinTokens。
 */
export function passesPreferenceIntent(query, scored, cfg = {}, doc = null) {
  if (cfg.prefIntentGate === false || cfg.explicitSearch === true) return true
  const b = scored?.breakdown || {}
  const queryTokens = new Set(tokenize(query))
  const asciiTrigger = (Array.isArray(doc?.triggers) ? doc.triggers : []).some((trigger) =>
    tokenize(trigger).some((t) => ASCII_TOKEN.test(t) && queryTokens.has(t)))
  const threshold = Number(cfg.threshold) > 0 ? Number(cfg.threshold) : DEFAULTS.threshold
  const strongScore = Number(scored?.score) >= threshold * 2
  const rich = Number(b.triggerHits || 0) >= 2 || Number(b.aliasHits || 0) > 0 || asciiTrigger || strongScore
  if (rich) return true
  const text = String(query || '').trim()
  if (!PREF_QUESTION.test(text)) return true
  return PREF_PERSONAL.test(text) || PREF_ASK.test(text)
}

/** 检索。query 为自然语言（用户首条消息）。 */
// 单次完整检索。多意图查询由下方 searchMemories 包装器拆句后分别调用本函数。
function searchMemoriesCore(root, query, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  // v6.2 §A：draft（空闲快照）默认**不注入**——它是会话进行中的半成品；
  // 显式 includeDrafts（memory_search 工具 / UI 搜索）才可见。归档后同 id 原地升级为 final。
  const includeDrafts = cfg.includeDrafts === true
  const excluded = new Set((Array.isArray(cfg.excludeIds) ? cfg.excludeIds : []).map(String))
  const queryTokens = new Set(tokenize(query))
  // 2026-12-20 再次分类：kind 集合 + 分类维度过滤（只影响「谁能进候选」；未给则行为与旧版一致）
  const allowedKind = normalizeKindList(cfg.kinds)
  const facetFilter = pickFacet(cfg)
  const facetActive = Object.keys(facetFilter).length > 0
  // 技能（cap）只有 tag/tags 两个维度可筛；domain/problemClass/claimType 只作用于知识（kn）
  const capFacet = {}
  if (facetFilter.tag) capFacet.tag = facetFilter.tag
  if (facetFilter.tags) capFacet.tags = facetFilter.tags
  const capFacetActive = Object.keys(capFacet).length > 0
  // 结构化检索不做语义扩召回：过滤条件已经是精确约束，语义臂补进来的候选不带分类维度
  const structured = facetActive || Boolean(allowedKind)
  const hits = []
  // v1.1.8 ③：证据门槛的可观测面。只统计「本来会命中、被门槛拦下」的情节候选——
  // 这个数字是门槛唯一的性价比凭据（拦掉多少条），面板要能看见，否则调门槛只能靠猜。
  const evidenceGate = { candidates: 0, gated: 0 }
  // v5：语义增补上下文（默认关；关掉时全程 null，零开销零回归）
  // v6 修：运行期 config.json 永远参与（旧逻辑一见 config.semantic/semanticEnabled 就跳过运行期配置，
  // 而插件 Config 自带 semantic:{enabled:false} 段 → 设置页把语义打开也永远不生效）。
  // 调用方显式传的 semanticXxx 最高，用来精确控制 bench/测试。
  const runtimeSem = resolveSemanticSettings(root, config)
  const explicitSem = {}
  for (const key of Object.keys(SEM_DEFAULTS)) {
    const v = config[`semantic${key[0].toUpperCase()}${key.slice(1)}`]
    if (v !== undefined) explicitSem[key] = v
  }
  const sem = semanticContext(root, cfg, query, runtimeSem, explicitSem)
  // v7.3（B）：交叉编码器重排设置（显式 config.rerankXxx > config.json.rerank > 插件 Config.rerank > 缺省关）
  const explicitRr = {}
  for (const key of ['enabled', 'pool', 'minScore', 'maxAdmit', 'maxTok', 'textChars']) {
    const v = config[`rerank${key[0].toUpperCase()}${key.slice(1)}`]
    if (v !== undefined) explicitRr[key] = v
  }
  const rrCfg = resolveRerankSettings(root, config, explicitRr)

  // v6：说法映射（个人词表）。空表/文件缺失 → 全部 undefined，打分与 v5 完全一致。
  const aliasTable = cfg.aliasesEnabled === false ? null : loadAliases(root)
  const aliasesOf = (id) => (aliasTable && id ? aliasTable.docs.get(String(id)) : undefined)


  // t26（F9）：遗忘降权。只折「排序分」，不改 matched（阈值判定仍用原始分）——
  // 否则降权后老条目连命中都做不到，等于提前隐形，和「90 天降半权」的语义不符。
  const forget = forgettingContext(root, config, { now: cfg.now })

  // v3.6 §5：习惯与偏好同表检索（同一套词法/阈值），只是 kind 分桶、分段渲染
  for (const pref of loadPreferences(root, { kind: 'all' })) {
    if (allowedKind && !allowedKind.has(pref.kind)) continue
    if (facetActive) continue
    const pinned = pref.pinned === true
    // v3.11 F4：pinnedOnHit=false 时才保留 v3.10 的「必注绕过排除」老行为；
    // 默认（true）下同回合已注入的 pinned 也会被 excludeIds 排掉，不再重复注入。
    if (excluded.has(String(pref.id)) && !(pinned && cfg.pinnedOnHit === false)) continue
    // 偏好落盘字段是 key/value；打分器读 title/summary。此前没做映射，偏好标题从未参与打分，
    // 用户原话里的偏好正文也完全不可检索。把 key 当标题、value 当 summary（权重 1，不喧宾夺主）。
    const scored = applySemantic(sem, pref.id, scoreDoc(queryTokens, {
      ...pref,
      title: pref.key || pref.title || '',
      summary: pref.value || pref.summary || '',
      aliasTriggers: aliasesOf(pref.id)
    }, { threshold: cfg.threshold, queryText: query }))
    // v3.11 F4：pinnedOnHit=true（默认）→ pinned 也必须真命中才进 hits。
    // 只有显式 pinnedOnHit=false 才走「每轮无条件注入」（v3.10 语义）。
    if (!scored.matched && !(pinned && cfg.pinnedOnHit === false)) continue
    if (!(pinned && cfg.pinnedOnHit === false) && !passesPreferenceIntent(query, scored, cfg, pref)) continue
    hits.push(decorateWithDecay({
      kind: pref.kind,
      id: pref.id,
      title: pref.key || pref.id,
      score: scored.score,
      why: scored.breakdown,
      pinned: pref.pinned === true,
      triggers: pref.triggers,
      tags: pref.tags,
      scope: pref.scope || 'global',
      text: cleanWithAnchor(pref.value || pref.summary || '', cfg.prefChars, queryTokens),
      updatedAt: pref.updatedAt || pref.createdAt || null
    }, pref, forget))
  }

  for (const episode of loadEpisodes(root)) {
    if (allowedKind && !allowedKind.has('ep')) continue
    if (facetActive) continue
    if (excluded.has(String(episode.id))) continue
    if (!includeDrafts && episode.status === 'draft') continue
    const scored = applySemantic(sem, episode.id, scoreDoc(queryTokens, { ...episode, aliasTriggers: aliasesOf(episode.id) }, { threshold: cfg.threshold, queryText: query }))
    const parentHit = scored.matched ? {
      kind: 'ep',
      id: episode.id,
      title: episode.title || episode.id,
      score: scored.score,
      why: scored.breakdown,
      triggers: episode.triggers || [],
      tags: episode.tags || [],
      scope: episode.scope || 'global',
      text: cleanWithAnchor(episode.summary || '', cfg.episodeChars, queryTokens),
      updatedAt: episode.updatedAt || episode.archivedAt || episode.createdAt || null
    } : null
    // v4 ③：长会话的「话题」子节点——用自己的标题/触发词独立打分；父节点没命中或话题分更高时，
    // 直接以该话题的摘要命中（id 仍是 episode id，下钻/审计链路不变），并带 topicId 供 memory_read 定位。
    let topicHit = null
    if (Array.isArray(episode.topics) && episode.topics.length) {
      let best = null
      for (const tp of episode.topics) {
        if (!tp || !tp.id) continue
        const s = scoreDoc(queryTokens, { title: tp.title || '', triggers: tp.triggers || [], tags: [], scope: '', aliasTriggers: aliasesOf(episode.id) }, { threshold: cfg.threshold, queryText: query })
        if (!s.matched) continue
        if (!best || s.score > best.score) best = { tp, score: s.score, why: s.breakdown }
      }
      if (best && (!parentHit || best.score > parentHit.score)) {
        topicHit = {
          kind: 'ep',
          id: episode.id,
          topicId: best.tp.id,
          topicIndex: best.tp.index,
          topicTitle: best.tp.title,
          title: `${episode.title || episode.id} › ${best.tp.title}`,
          score: best.score,
          why: best.why,
          triggers: best.tp.triggers || episode.triggers || [],
          tags: episode.tags || [],
          scope: episode.scope || 'global',
          text: cleanWithAnchor(best.tp.summary || '', cfg.episodeChars, queryTokens),
          updatedAt: episode.updatedAt || episode.archivedAt || episode.createdAt || null
        }
      }
    }
    const hit = topicHit || parentHit
    if (!hit) continue
    evidenceGate.candidates += 1
    // v1.1.7 证据门槛：单 token 命中不算「想起来了一段往事」，只算「撞上一个词」。
    // 判定用「命中的不同 token 数」，与打分口径解耦——调 maxChars/阈值都不会改变这里的判定。
    // explicitSearch（memory_search / 面板搜索）不过门槛：主动查的人自己会判断相关性。
    if (cfg.explicitSearch !== true && !passesEpisodeEvidence(episodeEvidence(queryTokens, episode, hit, { query, aliases: aliasesOf(episode.id) }), cfg)) {
      evidenceGate.gated += 1
      continue
    }
    hits.push(decorateWithDecay(hit, episode, forget))
  }

  // v2 §6.1：能力段（阈值 2，避免"脚本"这类泛词单词命中）
  for (const cap of loadCapabilities(root)) {
    if (allowedKind && !allowedKind.has('cap')) continue
    if (facetActive && (!capFacetActive || !passesFacetFilter(capFacet, { tags: cap.tags }))) continue
    if (excluded.has(String(cap.id))) continue
    const scored = applySemantic(sem, cap.id, scoreDoc(queryTokens, {
      title: cap.name,
      triggers: cap.triggers || [],
      tags: Array.isArray(cap.tags) ? cap.tags : [],
      aliasTriggers: aliasesOf(cap.id)
    }, { threshold: cfg.thresholdCap, queryText: query }))
    if (!scored.matched) continue
    hits.push(decorateWithDecay({
      kind: 'cap',
      id: cap.id,
      title: `${cap.name}（v${cap.version}）`,
      score: scored.score,
      why: scored.breakdown,
      triggers: cap.triggers || [],
      tags: Array.isArray(cap.tags) ? cap.tags : [],
      whenToUse: cap.whenToUse || '',
      scope: 'global',
      text: cleanWithAnchor(cap.description || '', cfg.capChars, queryTokens),
      updatedAt: cap.updatedAt || cap.createdAt || null,
      version: cap.version,
      scripts: (cap.scripts || []).length
    }, cap, forget))
  }

  // v3 §6.1：知识段（领域方法 + 权重）。阈值同预置；知识是"参考"，formatRecall 里最后 push、预算不足先截断
  if (cfg.knowledgeEnabled !== false) {
    for (const row of loadKnowledgeIndex(root)) {
      if (!row || !row.id) continue
      if (allowedKind && !allowedKind.has('kn')) continue
      if (facetActive && !passesFacetFilter(facetFilter, row)) continue
      if (String(row.status || 'active') === 'draft') continue   // v3.1 §5.7：draft 永不注入（双保险）
      if (excluded.has(String(row.id))) continue
      const scored = applySemantic(sem, row.id, scoreKnowledge(queryTokens, row, query))
      // thresholdKn 以前只被 recallConfig 合并、scoreKnowledge 内又写死 3，用户调这个配置其实不生效。
      if (!(Number(scored.score) >= Number(cfg.thresholdKn))) continue
      const openReviews = Number(row.openReviews) || 0
      const head = openReviews > 0 ? loadKnowledgeHead(root, row.id) : null
      const pending = (head?.reviews || [])
        .filter((r) => r && r.outcome === 'pending')
        .slice(0, 3)
        .map((r) => ({ sessionId: r.sessionId || null, predicted: r.predicted ?? null, at: r.at || null }))
      hits.push(decorateWithDecay({
        kind: 'kn',
        id: row.id,
        title: row.title,
        score: scored.score,
        // v3.11 F4：kn 之前漏了 why，面板/审计里知识命中「说不清为什么」。
        why: scored.breakdown || knBreakdown(queryTokens, row),
        triggers: row.triggers || [],
        tags: Array.isArray(row.tags) ? row.tags : [],
        claimType: claimTypeKey(row.claimType, row),
        whenToUse: row.whenToUse || '',
        scope: 'global',
        text: cleanWithAnchor(row.summary || '', cfg.knChars, queryTokens),
        updatedAt: row.updatedAt || null,
        version: row.version,
        domain: row.domain,
        problemClass: row.problemClass,
        weightSummary: row.weightSummary || '',
        openReviews,
        pending,
        status: row.status
      }, row, forget))
    }
  }

  hits.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.score - a.score || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))

  // P0-1：语义独立召回臂。arm 开启时给词法命中补 lexRank（1-based，按词法分降序），
  // arm 关闭时不写这个字段，保持返回结构逐字节不变。
  const armOn = Boolean(sem && (sem.cfg.arm === 'rrf' || sem.cfg.arm === 'floor' || sem.cfg.arm === 'floor-min'))
  if (armOn) for (let i = 0; i < hits.length; i++) hits[i].lexRank = i + 1

  // v4：检索分路——按「区」的头部得分决定这一区要不要出场（跨区噪音收口）
  let routed = routeHits(hits, cfg)

  // v6.1（T1.5）：语义放行。词法一条都没命中、但语义足够近的偏好/情节，补进注入池。
  // 事先定好的三条纪律（防止拿 6 条失败探针调参）：
  //  ① 门槛复用已校准的 minCos，不引入新阈值；② 放行分固定 = cfg.threshold（刚好过线，
  //  低于任何真实词法命中，所以只填空位、不抢位次）；③ 每次查询最多 semanticAdmitMax 条，
  //  只放 ep（偏好段在注入块里排情节段之前，放行的偏好会整体把情节往下挤一格，
  //  实测 @1 68.9%→20.0%；能力/知识命名噪声大也不放）。
  // 放在 routeHits 之后：分路是按「区头名」裁切整区的，放行条目本身没有词法证据，
  // 先放进去会拉低该区头名、把整区词法命中一起裁掉（实测 @3 从 84.4% 掉到 80.0%）。
  if (armOn && !structured) {
    // P0-1：语义当独立一路召回，与词法做 RRF 融合（arm:'off' 时整个分支不进，走下面的老 admit）
    routed = fuseSemanticArm(root, sem, routed, { cfg, excluded, includeDrafts, queryTokens, forget })
  } else if (!structured && sem && sem.cfg.admit !== false) {
    const capCfg = Math.max(0, Number(sem.cfg.admitMax) || 0)
    // 2026-12-19：自动注入缺省不放行纯语义（admitMax 缺省 0）；显式检索至少 1 条
    const cap = cfg.explicitSearch === true ? Math.max(capCfg, 1) : capCfg
    // 2026-12-19：纯语义放行走独立门槛（老 admit 分支同样生效）
    const oldAdmitBar = Math.max(Number(sem.cfg.minCos) || 0, Number.isFinite(Number(sem.cfg.admitMinCos)) ? Number(sem.cfg.admitMinCos) : SEM_DEFAULTS.admitMinCos)
    if (cap > 0 && sem.index && sem.index.docs) {
      const have = new Set(routed.map((h) => String(h.id)))
      const epsById = new Map(loadEpisodes(root).map((e) => [String(e.id), e]))
      // loadDocIndex 的 docs 是 Map（不是普通对象）——按 Map 取键，兼容两种形态
      const docIds = sem.index.docs instanceof Map ? [...sem.index.docs.keys()] : Object.keys(sem.index.docs)
      const cands = []
      for (const rawId of docIds) {
        const id = String(rawId)
        if (have.has(id) || excluded.has(id)) continue
        if (!epsById.has(id)) continue
        // 草稿不参与自动注入（见 includeDrafts 说明）
        if (!includeDrafts && epsById.get(id)?.status === 'draft') continue
        const dv = docVector(sem.index, id, sem.cfg.dim)
        if (!dv) continue
        const cos = cosine(sem.vec, dv)
        if (!(cos >= oldAdmitBar)) continue
        cands.push({ id, cos })
      }
      cands.sort((a, b) => b.cos - a.cos)
      for (const c of cands.slice(0, cap)) {
        const row = epsById.get(c.id)
        routed.push(decorateWithDecay({
          kind: 'ep',
          id: c.id,
          title: row.title || c.id,
          score: cfg.threshold,
          // 审计/面板要能一眼看出「这条不是词法命中，是语义放行进来的」
          semanticOnly: true,
          why: { semantic: { cos: Math.round(c.cos * 1000) / 1000, admitted: true } },
          pinned: row.pinned === true,
          triggers: row.triggers || [],
          tags: row.tags || [],
          scope: row.scope || 'global',
          text: cleanWithAnchor(
            row.summary || '',
            cfg.episodeChars,
            queryTokens
          ),
          updatedAt: row.updatedAt || row.archivedAt || row.createdAt || null
        }, row, forget))
      }
    }
  }
  // v7.3（B）：重排（只读 warm 缓存；未预热时原样返回）。
  if (!structured && rrCfg.enabled) {
    routed = applyRerank(root, query, routed, { cfg, rrCfg, excluded, includeDrafts, queryTokens, forget })
  }

  // v7 记忆卷宗：同卷终稿情节本次命中 ≥2 条 → 折叠成一条卷宗导览（占 1 个情节名额）。
  // 只命中 1 条的卷宗不折叠：精确问题仍直达原情节。顺序沿用融合后的既有顺序。
  if (cfg.dossierEnabled !== false) routed = collapseByDossier(root, routed, cfg)

  const habits = routed.filter((h) => h.kind === 'habit').slice(0, cfg.maxHabits)
  const prefsAll = routed.filter((h) => h.kind === 'pref')
  // v3.10 §5.2：pinned 税——pinned 偏好无条件进块，长文本会挤掉其他所有段。
  // 只保留得分最高的 cfg.maxPinned 条、截到 cfg.pinnedChars；非 pinned 偏好原样保留。
  const pinnedPrefs = prefsAll.filter((h) => h.pinned).slice(0, Math.max(0, Number(cfg.maxPinned) || 0))
    .map((h) => ({ ...h, text: clean(h.text, Number(cfg.pinnedChars) || 150) }))
  const prefs = [...pinnedPrefs, ...prefsAll.filter((h) => !h.pinned)].slice(0, cfg.maxPrefs)
  const episodes = routed.filter((h) => h.kind === 'ep').slice(0, cfg.maxEpisodes)
  const caps = routed.filter((h) => h.kind === 'cap').slice(0, cfg.maxCaps)
  const kns = routed.filter((h) => h.kind === 'kn').slice(0, cfg.maxKn)
  const selected = [...habits, ...prefs, ...episodes, ...caps, ...kns]

  // v3.11 F4：同会话去重——同一组命中在 TTL 内只注入一次（并发扇出/重试风暴不重复烧 token）。
  // 豁免：显式查询（tools.js memory_search 传 trackReuse:false）与无会话身份的浏览型调用。
  if (cfg.recallDedupe !== false && cfg.trackReuse !== false && selected.length) {
    const sid = String(cfg.parentSessionId || cfg.sessionId || currentReuseSession() || '')
    if (sid) {
      const dedupeKey = recallDedupeKey(root, sid, selected.map((h) => h.id), query)
      const ttl = Number(cfg.recallDedupeTtlMs) || DEFAULTS.recallDedupeTtlMs
      const now = Date.now()
      for (const [key, at] of recallEmitLog) if (now - at > ttl) recallEmitLog.delete(key)
      if (recallEmitLog.has(dedupeKey)) {
        return {
          hits: [],
          text: '',
          chars: 0,
          queryTokens: [...queryTokens],
          capChars: {},
          evidenceGate,
          deduped: true,
          dedupeKey
        }
      }
      recallEmitLog.set(dedupeKey, now)
    }
  }

  const { text, capChars, renderedIds } = formatRecall(selected, cfg)
  // 预算放不下的条目不计入 hits：否则 summary 说「调用 N 条」、注入块里却少几条，
  // 面板/审计/精度指标全跟着虚高（实测默认配置 26/36 的召回存在这种不一致，
  // 最极端的 announced=10 实际只渲染 4 条）。hits 从此只表示「真的进了 prompt 的」。
  const effective = selected.filter((h) => renderedIds.has(h.id))
  // v3.6 / D-02：能力复用记账——只有"真的注入进 prompt"的召回才算节省。
  // 存在会话上下文（index.js 的 pre-step 包裹层）才记账：http 的 /search、createMemoryCore 等
  // 浏览型调用不记（否则虚高），tools.js memory_search 则显式关闭本处记账、改记 source='search'，
  // 保证同一事件只记一次。
  if (cfg.trackReuse !== false) {
    const sid = String(cfg.sessionId || currentReuseSession() || '')
    if (sid) recordReuseForCaps(root, capChars, { source: 'recall', sessionId: sid, section: 'capabilities' })
  }
  return { hits: effective, text, chars: text.length, queryTokens: [...queryTokens], capChars, evidenceGate }
}

/**
 * 把一条长请求拆成可独立检索的意图片段（纯函数，供测试与审计）。
 * 只在语义完整的句界、分号、换行，或「逗号 + 转折/递进连接词」处切；
 * 不在普通逗号处切，避免把一个请求的定语和主干拆散。
 */
export function planQueryIntents(query, options = {}) {
  // 换行是用户显式写出的意图片段边界，必须先保留；其余空白再压缩成单空格。
  const raw = String(query || '').replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ').replace(/ *\n+ */g, '\n').trim()
  if (options.enabled === false || raw.length < 16) return { multi: false, parts: [raw] }
  const boundary = /[。！？!?；;\n]+|[，,]\s*(?=(?:另外|同时|此外|顺便|还有|以及|并且|然后再?|最后|再帮我|还帮我|请再|再给))/g
  const pieces = []
  const tidy = (s) => s.trim()
    .replace(/^(?:另外|同时|此外|顺便(?:也)?|还有|以及|并且|然后(?:再)?|最后|再帮我|还帮我|请再|再给)(?:的话)?[，,、\s]*/u, '')
    .replace(/[。！？!?；;，,\s]+$/u, '').trim()
  let last = 0
  for (const m of raw.matchAll(boundary)) {
    const before = tidy(raw.slice(last, m.index))
    if (before) pieces.push(before)
    last = m.index + m[0].length
  }
  const tail = tidy(raw.slice(last))
  if (tail) pieces.push(tail)
  // 过滤「好呀」「谢谢」之类没有检索价值的碎片；太短的片段并回相邻句，保持上下文。
  const merged = []
  for (const piece of pieces) {
    const useful = tokenize(piece).length >= 2 && piece.length >= 8
    if (!useful && merged.length) merged[merged.length - 1] += ' ' + piece
    else if (useful) merged.push(piece)
    else if (!merged.length) merged.push(piece)
  }
  if (merged.length < 2) return { multi: false, parts: [raw] }
  // 默认上限三路：再多路会线性增加耗时；其余并到最后一路上，正文不丢。
  const requested = Number.isFinite(Number(options.maxParts)) ? Math.trunc(Number(options.maxParts)) : 3
  const maxParts = Math.max(2, Math.min(4, requested))
  const parts = merged.length > maxParts
    ? [...merged.slice(0, maxParts - 1), merged.slice(maxParts - 1).join(' ')]
    : merged
  return { multi: true, parts }
}

/**
 * 检索入口。单意图走一次原有管线（零额外模型/磁盘开销）；检测到多意图时每路独立过
 * 证据门槛、分路与预算，再用加权 RRF 融合各路的有效命中。这样第二件事不会被第一件事
 * 的高分或另一分路的 routeRatio 挤掉；同一文档被多路命中会自然排在前面。
 * 融合后仍统一做一次全局条数上限、字符预算、会话去重和能力复用记账。
 */
export function searchMemories(root, query, config = {}) {
  const plan = config._multiIntentDepth
    ? { multi: false, parts: [String(query || '')] }
    : planQueryIntents(query, { enabled: config.multiIntent !== false, maxParts: config.multiIntentMaxParts })
  if (!plan.multi) return searchMemoriesCore(root, query, config)
  const cfg = { ...DEFAULTS, ...(config.recall || config), ...config }
  const parts = plan.parts
  const subCfg = { ...config, _multiIntentDepth: 1, recallDedupe: false, trackReuse: false, includeDrafts: config.includeDrafts === true }
  const candidates = new Map()
  const evidenceGate = { candidates: 0, gated: 0 }
  const RRF_K = Math.max(1, Number(cfg.intentRrfK) || 60)
  for (let pi = 0; pi < parts.length; pi++) {
    const res = searchMemoriesCore(root, parts[pi], subCfg)
    if (res.evidenceGate) {
      evidenceGate.candidates += Number(res.evidenceGate.candidates) || 0
      evidenceGate.gated += Number(res.evidenceGate.gated) || 0
    }
    const rankInKind = {}
    for (const hit of res.hits || []) {
      rankInKind[hit.kind] = (rankInKind[hit.kind] || 0) + 1
      const key = `${hit.kind}:${hit.id}`
      const rrf = 1 / (RRF_K + rankInKind[hit.kind])
      const prev = candidates.get(key)
      if (prev) {
        prev._rrf += rrf
        prev.intentParts = [...new Set([...(prev.intentParts || [prev._intentPart]), pi])]
        if (hit.score > prev.score) Object.assign(prev, hit, { _rrf: prev._rrf, intentParts: prev.intentParts })
      } else {
        candidates.set(key, { ...hit, _rrf: rrf, _intentPart: pi, intentPart: pi, intentParts: [pi] })
      }
    }
  }
  const ranked = [...candidates.values()].sort((a, b) =>
    (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b._rrf - a._rrf || b.score - a.score || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  for (const h of ranked) {
    h.intentRank = Math.round(h._rrf * 1e6) / 1e6
    delete h._rrf; delete h._intentPart
  }
  const habits = ranked.filter((h) => h.kind === 'habit').slice(0, cfg.maxHabits)
  const prefsAll = ranked.filter((h) => h.kind === 'pref')
  const pinnedPrefs = prefsAll.filter((h) => h.pinned).slice(0, Math.max(0, Number(cfg.maxPinned) || 0))
  const prefs = [...pinnedPrefs, ...prefsAll.filter((h) => !h.pinned)].slice(0, cfg.maxPrefs)
  const selected = [...habits, ...prefs, ...ranked.filter((h) => h.kind === 'ep').slice(0, cfg.maxEpisodes),
    ...ranked.filter((h) => h.kind === 'cap').slice(0, cfg.maxCaps), ...ranked.filter((h) => h.kind === 'kn').slice(0, cfg.maxKn)]
  const queryTokens = [...new Set(parts.flatMap((p) => tokenize(p)))]
  const planMeta = { multi: true, parts, rrfK: RRF_K }
  if (cfg.recallDedupe !== false && cfg.trackReuse !== false && selected.length) {
    const sid = String(cfg.parentSessionId || cfg.sessionId || currentReuseSession() || '')
    if (sid) {
      const key = recallDedupeKey(root, sid, selected.map((h) => h.id), query)
      const ttl = Number(cfg.recallDedupeTtlMs) || DEFAULTS.recallDedupeTtlMs
      const now = Date.now()
      for (const [k, at] of recallEmitLog) if (now - at > ttl) recallEmitLog.delete(k)
      if (recallEmitLog.has(key)) return { hits: [], text: '', chars: 0, queryTokens, capChars: {}, evidenceGate, deduped: true, dedupeKey: key, intentPlan: planMeta }
      recallEmitLog.set(key, now)
    }
  }
  const { text, capChars, renderedIds } = formatRecall(selected, cfg)
  const effective = selected.filter((h) => renderedIds.has(h.id))
  if (cfg.trackReuse !== false) {
    const sid = String(cfg.sessionId || currentReuseSession() || '')
    if (sid) recordReuseForCaps(root, capChars, { source: 'recall', sessionId: sid, section: 'capabilities' })
  }
  return { hits: effective, text, chars: text.length, queryTokens, capChars, evidenceGate, intentPlan: planMeta }
}

/**
 * 能力复用记账（v3.6，唯一调用面：召回注入 source='recall' / 检索命中 source='search'）。
 * @param {string} root 记忆区根
 * @param {Map<string,number>|object} capChars capId → 本次实际注入的字符数
 * @param {{source?:string, sessionId?:string, section?:string}} opts
 * @returns {object[]} 写入的审计行（fail-open，绝不抛）
 */
/**
 * v4 检索分路：把命中按「区」分组（rule = 偏好+习惯 / ep / cap / kn），
 * 每组取最高分；只有最高分 ≥ 全局头名 × routeRatio 的组才保留全部命中。
 * routeRatio <= 0 或没有命中时原样返回。纯函数，不改输入。
 * @param {object[]} hits
 * @param {{routeRatio?:number}} cfg
 * @returns {object[]}
 */
export function routeHits(hits, cfg = {}) {
  const ratio = Number(cfg.routeRatio)
  if (!Array.isArray(hits) || !hits.length || !(ratio > 0)) return hits
  const groupOf = (kind) => (kind === 'pref' || kind === 'habit' ? 'rule' : kind)
  const best = new Map()
  for (const h of hits) {
    const g = groupOf(h.kind)
    const s = Number(h.score) || 0
    if (!best.has(g) || s > best.get(g)) best.set(g, s)
  }
  let top = 0
  for (const s of best.values()) if (s > top) top = s
  if (!(top > 0)) return hits
  const cut = top * ratio
  return hits.filter((h) => (best.get(groupOf(h.kind)) || 0) >= cut)
}

export function recordReuseForCaps(root, capChars, { source = 'recall', sessionId = '', section = 'capabilities' } = {}) {
  const out = []
  if (!root || !capChars) return out
  const entries = capChars instanceof Map ? [...capChars.entries()] : Object.entries(capChars)
  for (const [capId, chars] of entries) {
    if (!String(capId).startsWith('cap-')) continue
    try {
      const ev = recordCapabilityReuse(root, {
        capId: String(capId),
        loadedChars: Number(chars) || 0,
        source,
        sessionId: String(sessionId || ''),
        section
      })
      if (ev) out.push(ev)
    } catch { /* 统计失败绝不影响召回/检索 */ }
  }
  return out
}

/**
 * v6.3：注入预算自适应。每段前 N 条给全文，其余压成 `- [id] 标题 ｜（摘要略）`：
 * 召回的用处是「知道有这条 + 能下钻」，不是每段都把正文读完。压缩在 done() 里做，
 * 所以命中计入 renderedIds 的口径不变（id 仍在块里，hits 不会虚报）。
 * @param {string[]} lines 已渲染的注入块行（原地改写）
 * @param {number} limit 每段保留全文的条数
 */
function compactSections(lines, limit) {
  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 3
  let inSection = false
  let seen = 0
  let compacted = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('\n### ') || line.startsWith('### ')) { inSection = true; seen = 0; compacted = false; continue }
    if (!inSection) continue
    // 知识段的分层提示挂在条目下面：条目被压掉后这行就是孤儿，一并删
    if (/^  ↳/.test(line)) {
      if (compacted) { lines.splice(i, 1); i-- }
      continue
    }
    if (!/^- \[/.test(line)) continue
    // v7 卷宗导览行本身已是摘要（成员标题导览），再截就只剩标题没有导览，豁免自适应压缩
    if (/^- \[ds-[^\]]+\] 卷宗：/.test(line)) continue
    seen++
    compacted = seen > lim
    if (!compacted) continue
    const cut = line.indexOf(' ｜')
    if (cut > 0) lines[i] = line.slice(0, cut) + ' ｜（摘要略，需要时 memory_read 取）'
  }
}

/**
 * v7 卷宗折叠：读时去稀释。输入是已排好序（词法或 RRF 融合）的 routed 命中。
 * - 仅 kind==='ep' 且属于某卷宗的命中参与；非情节命中一律原样保留。
 * - 同卷命中 <2 条 → 原样返回单条（精确检索口径不变）。
 * - 同卷命中 ≥2 条 → 在组内首条命中的位置输出一条卷宗导览，其余成员折叠掉。
 * fail-open：卷宗索引出错只返回原 routed。
 */
export function collapseByDossier(root, routed, cfg) {
  if (!Array.isArray(routed) || !routed.length) return routed
  let dossiers = []
  try {
    dossiers = ensureDossiers(root, {
      minMembers: cfg.dossierMinMembers ?? DOSSIER_DEFAULTS.minMembers,
      maxMembers: cfg.dossierMaxMembers ?? DOSSIER_DEFAULTS.maxMembers,
      sim: cfg.dossierSim ?? DOSSIER_DEFAULTS.sim
    })
  } catch { return routed }
  if (!dossiers.length) return routed
  const byMember = new Map()
  for (const d of dossiers) for (const id of d.memberIds || []) byMember.set(String(id), d)
  const groups = new Map()
  for (const h of routed) {
    if (h.kind !== 'ep') continue
    const d = byMember.get(String(h.id))
    if (!d) continue
    if (!groups.has(d.id)) groups.set(d.id, [])
    groups.get(d.id).push(h)
  }
  const gistMembers = Math.max(1, Number(cfg.dossierGistMembers) || DOSSIER_DEFAULTS.gistMembers)
  const maxChars = Math.max(60, Number(cfg.dossierChars) || DOSSIER_DEFAULTS.chars)
  const built = new Map()
  const emitted = new Set()
  const out = []
  for (const h of routed) {
    const d = h.kind === 'ep' ? byMember.get(String(h.id)) : null
    if (!d) { out.push(h); continue }
    const members = groups.get(d.id) || []
    if (members.length < 2) { out.push(h); continue }
    if (!built.has(d.id)) {
      const sorted = [...members].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0)
        || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      const maxScore = Math.max(...members.map((m) => Number(m.score) || 0))
      const titles = sorted.slice(0, gistMembers).map((m) => truncateChars(clean(String(m.title || m.id).replace(/\s+/g, ' '), 0), 44))
      const text = truncateChars(`本次命中 ${members.length} 条：${titles.join('；')}${members.length > gistMembers ? '…' : ''}`, maxChars)
      const top = sorted[0]
      const hit = {
        kind: 'ep',
        id: d.id,
        dossier: true,
        title: d.title || '主题卷宗',
        score: Math.round((maxScore + Math.min(1.5, 0.35 * (members.length - 1))) * 100) / 100,
        why: { dossier: { matched: members.length, ids: members.map((m) => m.id) } },
        pinned: false,
        triggers: d.triggers || [],
        tags: ['dossier', ...(d.domains || [])],
        scope: 'global',
        text,
        updatedAt: d.updatedAt || top.updatedAt || null,
        size: Number(d.size) || (d.memberIds || []).length,
        memberIds: (d.memberIds || []).map(String),
        matchedIds: members.map((m) => String(m.id))
      }
      if (top.rrf != null) hit.rrf = top.rrf
      if (top.lexRank != null) hit.lexRank = top.lexRank
      built.set(d.id, hit)
    }
    if (emitted.has(d.id)) continue
    emitted.add(d.id)
    out.push(built.get(d.id))
  }
  return out
}

function formatRecall(hits, cfg) {
  const capChars = {}
  if (!hits.length) return { text: '', capChars, renderedIds: new Set() }
  // 真正渲染进 text 的条目 id：预算放不下的要能回报给调用方，否则 hits 会虚报。
  const rendered = new Set()
  const renderedCounts = {}
  const habits = hits.filter((h) => h.kind === 'habit')
  const prefs = hits.filter((h) => h.kind === 'pref')
  const eps = hits.filter((h) => h.kind === 'ep')
  const lines = []
  // v3.3：首行只报计数，不再暴露「词法 trigger/title/tag」这类实现细节（前台看着乱）
  const TALLY = [
    ['habit', '习惯'],
    ['pref', '偏好'],
    ['ep', '情节'],
    ['cap', '能力'],
    ['kn', '知识']
  ]
  const headerOf = ({ total, counts }) => {
    const tally = TALLY
      .map(([kind, label]) => [label, counts[kind] || 0])
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `${label} ${n} 条`)
      .join(' · ')
    return [
      `## 记忆召回 · ${PLUGIN_NAME}`,
      `调用 ${total} 条记忆${tally ? `（其中 ${tally}）` : ''}；明细见下，需要原文用 memory_read id=<方括号内 id>，与当前说法冲突以用户为准（memory_correct）。`
    ]
  }
  const allCounts = {}
  for (const h of hits) allCounts[h.kind] = (allCounts[h.kind] || 0) + 1
  // 预算按「最坏情况的头部」（把全部命中都报数）算；正文渲染完后再把头部改写成真实条数。
  lines.push(...headerOf({ total: hits.length, counts: allCounts }))
  let budget = cfg.maxChars - lines.join('\n').length - 2

  /** 收尾：头部只报真的进了正文的条数；长度只可能变短（渲染条数 ≤ 命中条数），预算不会因此被突破。 */
  const done = () => {
    // 只写了段标题、一条条目也没渲染进去的空段删掉，避免留下空壳
    for (let i = lines.length - 1; i >= 2; i--) {
      if (lines[i].startsWith('\n### ') && (i === lines.length - 1 || lines[i + 1].startsWith('\n### '))) lines.splice(i, 1)
    }
    if (!rendered.size) return { text: '', capChars, renderedIds: rendered }
    compactSections(lines, cfg.detailLimit)
    // 压缩后能力行的长度变了：节省账按"真的进了 prompt 的那行"记，必须重算
    for (const hit of hits) {
      if (hit.kind !== 'cap') continue
      const line = lines.find((l) => l.startsWith(`- [${hit.id}]`))
      if (line) capChars[hit.id] = line.length
    }
    const final = headerOf({ total: rendered.size, counts: renderedCounts })
    lines[0] = final[0]
    lines[1] = final[1]
    return { text: lines.join('\n'), capChars, renderedIds: rendered }
  }

  const push = (line, id, kind) => {
    if (budget - line.length - 1 < 0) return false
    lines.push(line)
    budget -= line.length + 1
    if (id && !rendered.has(id)) {
      rendered.add(id)
      if (kind) renderedCounts[kind] = (renderedCounts[kind] || 0) + 1
    }
    return true
  }

  // v3.6 §6：使用者习惯段——「行为倾向 + 适用场景」，用来校准对用户指令真实意图的理解。
  // 位置固定在校召块内、偏好段之前（先读"用户怎么做事"，再读"用户具体要求什么"）；
  // 与偏好段共用同一份 push 预算：预算不足时整段不输出（返回已经渲染的部分）。
  if (habits.length) {
    if (!push('\n### 使用者习惯（意图校准）')) return done()
    for (const hit of habits) {
      const triggers = hit.triggers.slice(0, 6).join(',')
      const line = `- [${hit.id}] ${hit.title}${triggers ? ` ｜trigger: ${triggers}` : ''} ｜${hit.text}`
      if (!push(line, hit.id, hit.kind)) break
    }
  }
  if (prefs.length) {
    if (!push('\n### 偏好（长期有效）')) return done()
    for (const hit of prefs) {
      const triggers = hit.triggers.slice(0, 6).join(',')
      const line = `- [${hit.id}] ${hit.title}${triggers ? ` ｜trigger: ${triggers}` : ''} ｜${hit.text}`
      if (!push(line, hit.id, hit.kind)) break
    }
  }
  if (eps.length) {
    if (!push('\n### 历史情节（已归档会话）')) return done()
    for (const hit of eps) {
      // v7 卷宗导览行：一行替代同卷多条；详情 memory_read id=ds-*
      const line = hit.dossier
        ? `- [${hit.id}] 卷宗：${hit.title}（${hit.size || (hit.memberIds || []).length} 条历史情节，本次命中 ${(hit.matchedIds || []).length} 条）｜${hit.text}`
        : `- [${hit.id}] ${hit.title} ｜${hit.text}`
      if (!push(line, hit.id, hit.kind)) break
    }
  }
  const caps = hits.filter((h) => h.kind === 'cap')
  if (caps.length) {
    if (!push('\n### 已实现能力（可直接复用脚本）')) return done()
    for (const hit of caps) {
      const triggers = (hit.triggers || []).slice(0, 6).join(',')
      const tagPart = (hit.tags || []).slice(0, 4).join('/')
      const line = `- [${hit.id}] ${hit.title} ｜${hit.scripts || 0} 脚本${tagPart ? ` ｜#${tagPart}` : ''}${triggers ? ` ｜trigger: ${triggers}` : ''} ｜${hit.text}`
      if (!push(line, hit.id, hit.kind)) break
      // 记账口径：记"真的进了 prompt 的这一行"的字符数，而不是能力档案估重
      capChars[hit.id] = line.length
    }
  }
  // v3 §6.2：知识段最后 push（参考而非必读，预算紧时先被截断）
  const kns = hits.filter((h) => h.kind === 'kn')
  if (kns.length) {
    if (!push('\n### 领域知识（方法与权重）')) return done()
    for (const hit of kns) {
      const typeLabel = claimTypeLabel(hit.claimType, hit)
      const tagPart = (hit.tags || []).slice(0, 4).join('/')
      const line = `- [${hit.id}] ${hit.domain} / ${hit.problemClass} ｜${typeLabel}${tagPart ? ` #${tagPart}` : ''} ｜v${hit.version} ｜${hit.text}${hit.weightSummary ? ` ｜权重：${hit.weightSummary}` : ''}${hit.openReviews > 0 ? ` ｜待复盘 ${hit.openReviews}` : ''}${hit.status === 'frozen' ? ' ｜已冻结待人工复核' : ''}`
      if (!push(line, hit.id, hit.kind)) break
      if (hit.openReviews > 0 && hit.pending.length) {
        const p = hit.pending[0]
        const tip = `  ↳ ⏳ 有 ${hit.openReviews} 条未结算预测（sessionId=${p.sessionId || '?'}，预测 ${p.predicted ?? '—'}）：本任务若同类，先 memory_knowledge(action="close", id="${hit.id}", actual=…) 复盘，再按新权重决策`
        if (!push(tip)) break
      } else if (!hit.openReviews) {
        if (!push(`  ↳ 复用提示：先 memory_read id=${hit.id} 看 method/promptSnippet，再开工`)) break
      }
    }
  }
  return done()
}

/** 下钻：偏好返回完整 value；情节返回会话 md 原文。 */
export function readMemory(root, id, version = null) {
  if (!id) return { ok: false, error: 'id 必填' }
  const p = runtimePaths(root)
  // v7 记忆卷宗：ds-* 下钻返回卷宗导览与成员清单（成员仍是原 ep-*，可继续下钻）
  if (String(id).startsWith(DOSSIER_PREFIX)) {
    const d = readDossier(root, id)
    if (!d) return { ok: false, error: `未找到卷宗：${id}` }
    return { ok: true, kind: 'dossier', id: d.id, title: d.title, content: d.content, meta: d.meta }
  }
  if (String(id).startsWith('kn-')) {
    const res = readKnowledge(root, id, version)
    if (!res || res.ok !== true) return { ok: false, error: res?.error || `未找到领域知识：${id}` }
    const k = res.knowledge
    const readmeFile = path.join(knowledgePath(root, id), 'README.md')
    let content = existsSync(readmeFile) ? readFileSync(readmeFile, 'utf8') : ''
    if (!content) content = `# ${k.title}\n\n${k.method?.summary || ''}`
    return {
      ok: true, kind: 'kn', id, title: `${k.title}（v${k.version}）`, content,
      meta: { ...k, weightSummary: weightSummary(k), versions: (res.versions || []).map((v) => v.version || v) }
    }
  }
  if (String(id).startsWith('cap-')) {
    const latest = readLatestComplete(root, id)
    if (!latest) return { ok: false, error: `未找到能力：${id}` }
    const rec = latest.record
    const readmeFile = path.join(latest.dir, 'README.md')
    let content = ''
    if (existsSync(readmeFile)) content = readFileSync(readmeFile, 'utf8')
    if (!content) content = `# ${rec.name || id}\n\n${rec.description || ''}`
    return {
      ok: true, kind: 'cap', id, title: `${rec.name || id}（v${latest.version}）`, content,
      meta: { ...rec, version: latest.version, scripts: (rec.scripts || []).map((s) => s.name) }
    }
  }
  const pref = readJsonl(p.preferencesFile).find((r) => r && r.id === id)
  if (pref) {
    // v3.6 §5：习惯与偏好同表下钻，kind 由行自身决定（id 前缀 habit-/pref- 只是命名约定）
    return { ok: true, kind: habitOf(pref), id, title: pref.key || id, content: pref.value || pref.summary || '', meta: pref }
  }
  // v4 ③：话题子节点 id = `<episodeId>#t<n>` —— 返回该段的摘要/触发词 + 所属 episode 指针
  const topicSep = typeof id === 'string' ? id.indexOf('#t') : -1
  if (topicSep > 0) {
    const baseId = id.slice(0, topicSep)
    const parent = loadEpisodes(root).find((r) => r && r.id === baseId)
    const tp = parent && Array.isArray(parent.topics) ? parent.topics.find((t) => t && t.id === id) : null
    if (parent && tp) {
      return {
        ok: true,
        kind: 'ep',
        id,
        title: `${parent.title || parent.id} › ${tp.title || ''}`,
        content: [`# ${tp.title || id}`, '', tp.summary || '', '', `属于情节 [${parent.id}] ${parent.title || ''}（${parent.archivedAt || ''}）`].join('\n'),
        meta: { ...tp, episodeId: parent.id, episodeTitle: parent.title || '', scope: parent.scope || 'global', archivedAt: parent.archivedAt || null }
      }
    }
  }
  const episode = loadEpisodes(root).find((r) => r && r.id === id)
  if (episode) {
    const mdFile = path.join(p.sessionsDir, `${safeFileName(episode.id)}.md`)
    let content = ''
    if (existsSync(mdFile)) content = readFileSync(mdFile, 'utf8')
    if (!content) content = [`# ${episode.title || episode.id}`, '', episode.summary || '', '', `- sessionId: ${episode.sessionId || ''}`, `- archivedAt: ${episode.archivedAt || ''}`].join('\n')
    return { ok: true, kind: 'ep', id, title: episode.title || id, content, meta: episode }
  }
  // 允许直接按 sessionId 下钻
  const bySession = loadEpisodes(root).find((r) => r && r.sessionId === id)
  if (bySession) return readMemory(root, bySession.id)
  return { ok: false, error: `未找到记忆条目：${id}` }
}

/**
 * 用户纠正偏好（D4：raw 是真相，派生从这里重算）。
 * @param {object} patch {id?, key, value, triggers?, tags?, scope?, pinned?, action?:'set'|'delete'|'revoke'}
 */
export function correctPreference(root, patch = {}) {
  const p = runtimePaths(root)
  const key = clean(patch.key || '', 120)
  const value = clean(patch.value || '', 600)
  const action = patch.action || 'set'
  // v3.6 §5：kind 维度（缺省 pref，旧调用零破坏）。习惯与偏好同表、同墓碑规则，但**不许跨 kind supersede**
  // 只给 id 的操作（按 id 删/纠正）必须从既有行反查 kind，否则删习惯会被当成删偏好而空转。
  let kind = habitOf({ kind: patch.kind })
  if (patch.id && !patch.kind) {
    try {
      const known = readJsonl(p.preferencesFile).find((r) => r && r.id === patch.id)
      if (known) kind = habitOf(known)
    } catch { /* fail open：查不到就按缺省 pref */ }
  }
  if (!key && !patch.id) return { ok: false, error: 'key 或 id 必填' }

  // E18a：二次 delete 幂等——该 key 已无 active 行时直接返回，不新增 raw、不改派生。
  // v3.6：幂等判定按 kind 收窄，删习惯不会误判"偏好还有 active 行"而空转。
  if (action === 'delete' || action === 'revoke') {
    const target = patch.id || key
    const derived = derivePreferences(p.preferencesRawFile)
    const hasActive = derived.some((d) => d.status === 'active' && habitOf(d) === kind && (d.id === target || (key && d.key === key)))
    if (!hasActive) return { ok: true, action, kind, idempotent: true, count: 0, id: patch.id || '' }
  }

  const at = nowIso()
  const raw = {
    at,
    // v3.6 §5 真相行契约：显式带 createdAt/updatedAt（与 at 同值——一次追加就是一次写事件），
    // 审计与导入方不必回派生表反查；派生仍以 at 为准（历史行只有 at）。
    createdAt: at,
    updatedAt: at,
    action,
    kind,
    id: patch.id || null,
    key,
    value,
    triggers: Array.isArray(patch.triggers) ? patch.triggers.map((t) => clean(t, 40)).filter(Boolean) : [],
    tags: Array.isArray(patch.tags) ? patch.tags.map((t) => clean(t, 40)).filter(Boolean) : [],
    scope: clean(patch.scope || 'global', 200),
    pinned: patch.pinned === true,
    // v3.6 §5：来源可审计（缺省 user-correction；auto-knowledge 等自动写入方显式传自己的值）
    source: clean(patch.source || 'user-correction', 60),
    evidence: evidenceRows(patch.evidence),
    reason: clean(patch.reason || '', 300)
  }
  const rawWrite = appendJsonl(p.preferencesRawFile, raw)
  if (rawWrite && rawWrite.ok === false) {
    // t6（P0）：真相写失败必须让调用方看见 —— 否则用户以为纠正已生效，实际下一次读不到
    return { ok: false, error: 'E_WRITE_LOST', detail: { op: 'append-raw', file: p.preferencesRawFile, message: String((rawWrite.error && rawWrite.error.message) || rawWrite.error || '') } }
  }

  // 派生：以 raw 全量重算（一 key 一行当前有效，旧值 superseded_by 指向新 id）
  const derived = derivePreferences(p.preferencesRawFile)
  const derivedWrite = writeJsonlAtomic(p.preferencesFile, derived)
  if (derivedWrite && derivedWrite.ok === false) {
    // t6（P0）：派生写失败 = 检索面与真相脱节，同样不许报 ok
    return { ok: false, error: 'E_WRITE_LOST', detail: { op: 'write-derived', file: p.preferencesFile, message: String((derivedWrite.error && derivedWrite.error.message) || derivedWrite.error || '') } }
  }
  // E18c：写路径结束前同步索引（triggers.tsv / 能力 / 知识），保证检索面与真相一致
  const idx = syncIndexes(root, 'memory_correct')
  // ISSUE-7（04b）：count 报的是「当前有效」条数，不是派生表总行数（含已 supersede 的历史行）
  const activeCount = derived.filter((d) => d.status === 'active').length
  // 回 id 时优先"当前有效"行：同 key 二次写入后，派生表里第一条是已 supersede 的旧行（不能回旧 id）
  const sameSlot = derived.filter((d) => habitOf(d) === kind && d.key === key)
  return {
    ok: true,
    action,
    kind,
    count: activeCount,
    id: raw.id || sameSlot.find((d) => d.status === 'active')?.id || sameSlot[sameSlot.length - 1]?.id || '',
    indexesRefreshed: idx.ok === true,
    triggersRows: idx.triggersRows,
    stale: false
  }
}

/** 证据行归一（v3.6 §5）：只留 ≤8 条、每条 ≤200 字符的纯文本，绝不写正文/大对象。 */
function evidenceRows(evidence) {
  if (!Array.isArray(evidence)) return []
  const out = []
  for (const item of evidence.slice(0, 8)) {
    let text = ''
    if (typeof item === 'string') text = item
    else if (item && typeof item === 'object') text = String(item.quote || item.note || item.sessionId || '')
    const cleaned = clean(text, 200)
    if (cleaned) out.push(cleaned)
  }
  return out
}

const seq = { n: 0 }
function newPrefId(now) {
  seq.n = (seq.n + 1) % 100000
  const rand = Math.random().toString(36).slice(2, 6)
  return `pref-${now}-${seq.n.toString(36)}${rand}`
}

/** 从 raw 重算派生偏好表（纯函数式：同输入同输出，可重复跑）。 */
export function derivePreferences(rawFile) {
  const raw = readJsonl(rawFile)
  // v3.6 §5：按 (kind, key) 命名空间——**这是习惯功能最危险的一处**：若仍按 key 单键，
  // 写一条 key 同名的习惯会把偏好 supersede 掉（用户偏好被"习惯"吃掉，且不可逆）。
  const byKey = new Map() // `${kind}::${key}` -> {id, ...} 当前有效
  const all = [] // 供 superseded 标记
  let counter = 0
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    let keyText = typeof entry.key === 'string' ? entry.key : ''
    let kind = habitOf(entry)
    // 按 id 的墓碑/纠正（memory_correct 允许只给 id）：从已有行反查 key 与 kind，
    // 否则这类 raw 行会因为"没 key"被整条跳过，删除请求静默失效（习惯与偏好同规则）。
    if (!keyText && entry.id) {
      const known = all.find((r) => r.id === entry.id) || [...byKey.values()].find((r) => r.id === entry.id)
      if (known) { keyText = known.key; kind = known.kind }
    }
    if (!keyText) continue
    counter++
    // 习惯 id 前缀 habit-（§5 D-14）；偏好的 id 公式保持逐字节不变——既有偏好 id 是外部引用（记忆引用/文档/消息），不能漂移
    const id = entry.id || (kind === 'habit'
      ? `habit-${counter.toString(36)}-${Math.abs(hash(`habit:${entry.key}${entry.at}`)).toString(36).slice(0, 6)}`
      : `pref-${counter.toString(36)}-${Math.abs(hash(entry.key + entry.at)).toString(36).slice(0, 5)}`)
    const ns = `${kind}::${keyText}`
    if (entry.action === 'delete' || entry.action === 'revoke') {
      const prev = byKey.get(ns) || all.find((r) => r.kind === kind && r.key === keyText && r.status !== 'superseded')
      // 二次 delete 幂等：已是墓碑就不再改写（否则 deletedAt 被后一次 delete 覆盖）
      if (prev && prev.status !== 'superseded') {
        // E18a 墓碑：clear triggers/tags，留 deletedAt 与 superseded_by='deleted'（可审计，永不复活）。
        prev.status = 'superseded'
        prev.superseded_by = 'deleted'
        prev.supersededAt = entry.at
        prev.deletedAt = entry.at
        prev.triggers = []
        prev.tags = []
        if (entry.action === 'revoke') {
          prev.valueSha256 = createHash('sha256').update(String(prev.value || '')).digest('hex')
          prev.value = ''
        }
      }
      continue
    }
    const next = {
      id,
      kind,
      key: keyText,
      value: entry.value || '',
      triggers: Array.isArray(entry.triggers) ? entry.triggers : [],
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      scope: entry.scope || 'global',
      pinned: entry.pinned === true,
      status: 'active',
      createdAt: entry.at || nowIso(),
      updatedAt: entry.at || nowIso(),
      superseded_by: null,
      source: entry.source || 'user-correction',
      // t26（F9）：遗忘状态跟着真相行走（decayAt/decayFactorApplied/archivedAt/restoredAt）。
      decayState: entry.decayState && typeof entry.decayState === 'object' ? entry.decayState : null
    }
    const prev = byKey.get(ns)
    // t27 修复：旧实现只在 `prev.id !== id` 时才做替换，于是「同 key 同 id」的第二次写入
    // 既没 supersede 旧行、又 push 了新行 → 派生表出现两行同 id 的 active 偏好
    // （实测 preferences.jsonl 末尾重复的 pref-2-oi4vs｜记忆组件选型）。
    // 同 key 同 id = 对同一条偏好的再次纠正 → 原位更新，不新增行。
    if (prev && prev.id === id) {
      prev.value = next.value
      prev.triggers = next.triggers
      prev.tags = next.tags
      prev.scope = next.scope
      prev.pinned = next.pinned
      prev.updatedAt = next.updatedAt
      prev.status = 'active'
      prev.superseded_by = null
      prev.supersededAt = null
      if (entry.decayState && typeof entry.decayState === 'object') prev.decayState = entry.decayState
      delete prev.deletedAt
      delete prev.valueSha256
      byKey.set(ns, prev)
      continue
    }
    if (prev) {
      prev.status = 'superseded'
      prev.superseded_by = id
      prev.supersededAt = next.createdAt
    }
    byKey.set(ns, next)
    all.push(next)
  }
  return all
}

function hash(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h | 0
}

/**
 * 统一收集 trigger 倒排行（v3 §17.3 / E18c）。
 * 只读 active 集合（loadPreferences 已过滤 superseded 墓碑），三类来源统一排序，保证同输入字节一致。
 *
 * v3.11 F4：索引里原来既有同义重复（大小写/全半角/空白不同算两条）又有泛词（「记忆」能命中一切），
 * 于是倒排表对人也对机器都不可用。这里做两件事：
 *   1) 归一化 + 去重：NFKC（全角→半角）、压空白、小写，同 (trigger,id) 只留一行；
 *   2) 剔除泛词：命不中具体记忆的词不进索引（只影响这张审计表，不影响召回打分——
 *      召回走各行自己的 triggers 字段）。
 */
export const BROAD_TRIGGERS = new Set([
  '记忆', '记忆区', '插件', '内容', '信息', '数据', '东西', '事情',
  '一下', '这个', '那个', '怎么', '如何', '可以', '需要', '记得'
])

/** trigger 归一化：NFKC + 压空白 + trim + 小写（全角/大小写/多余空格视为同一个词）。 */
export function normalizeTrigger(trigger) {
  return String(trigger == null ? '' : trigger)
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function collectTriggerRows(root) {
  const rows = []
  const seen = new Set()
  const push = (rawTrigger, kind, id) => {
    const trigger = normalizeTrigger(rawTrigger)
    if (!trigger) return                    // 空/纯空白：进索引没有意义
    if (BROAD_TRIGGERS.has(trigger)) return  // 泛词：命中面太大，反而淹掉具体记忆
    const key = `${trigger}\u0000${String(id)}`
    if (seen.has(key)) return               // 同义重复：同一条记忆同一个词只留一行
    seen.add(key)
    rows.push([trigger, kind, id])
  }
  // v3.6 §5：习惯与偏好共用同一张倒排表，但第二列写各自 kind（不串味：grep 时能一眼区分）
  for (const pref of loadPreferences(root, { kind: 'all' })) {
    for (const trigger of pref.triggers || []) push(trigger, pref.kind, pref.id)
  }
  for (const episode of loadEpisodes(root)) {
    for (const trigger of episode.triggers || []) push(trigger, 'ep', episode.id)
    // v4 ③：话题子节点的触发词也进倒排（id 写话题 id，可直接 grep 后 memory_read）
    for (const tp of Array.isArray(episode.topics) ? episode.topics : []) {
      if (!tp || !tp.id) continue
      for (const trigger of tp.triggers || []) push(trigger, 'ep', tp.id)
    }
  }
  for (const cap of loadCapabilities(root)) {
    for (const trigger of cap.triggers || []) push(trigger, 'cap', cap.id)
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]) || a[2].localeCompare(b[2]))
  return rows
}

/** trigger 倒排表（grep 友好，§3 要求）。 */
export function writeTriggerIndex(root) {
  const p = runtimePaths(root)
  const rows = collectTriggerRows(root)
  const text = rows.map((r) => r.join('\t')).join('\n') + (rows.length ? '\n' : '')
  writeFileSync(p.triggersFile, text, 'utf8')
  // t20：这是所有重建路径的最后一站（manifest/index/cap/kn 都已落盘），在这里记账最省事
  try { writeIndexFingerprint(root) } catch { /* 指纹只是加速器，写失败退回 mtime 判定 */ }
  return { file: p.triggersFile, text, count: rows.length }
}

/**
 * 索引同步（E18c）：所有写路径结束前调用，保证 triggers.tsv / 三类索引与真相一致。
 * 顺序：派生偏好 → trigger 倒排 → 能力索引 → 知识索引。返回统计供工具回报 indexesRefreshed。
 */
export function syncIndexes(root, reason = 'manual') {
  const p = runtimePaths(root)
  const out = { reason, prefRows: 0, epRows: 0, capRows: 0, knRows: 0, triggersRows: 0, ok: true }
  try {
    const derived = derivePreferences(p.preferencesRawFile)
    writeJsonlAtomic(p.preferencesFile, derived)
    out.prefRows = derived.filter((d) => d.status === 'active').length
    // episodes 索引必须由 manifest 拉平重写：旧实现只 `loadEpisodes().length` 点数，
    // 于是 memory_curate 改好的标题/分类永远躺在 manifest 里、进不了召回（真实数据上撞到过）。
    // 手动遗忘的 manifest 墓碑永远不是活跃投影；即便旧索引/导入包残留该行也不得召回。
    const manifestRows = readJsonl(p.manifestFile).filter((r) => r && r.id && r.status !== 'forgotten')
    writeJsonlAtomic(p.indexFile, manifestRows)
    out.epRows = manifestRows.length
    // 顺序：先重建两类索引，最后写 trigger 倒排 —— writeTriggerIndex 在末尾记索引指纹（t20），
    // 此刻 manifest / preferences / 能力 / 知识都已落盘，记下的指纹才是完整的
    out.capRows = rebuildCapabilityIndex(root)
    out.knRows = rebuildKnowledgeIndex(root)
    const trig = writeTriggerIndex(root)
    out.triggersRows = trig.count
  } catch (err) {
    out.ok = false
    out.error = String(err?.message || err)
  }
  return out
}

/**
 * t20 索引指纹 / t23 下沉：读写实现都在 lib/fs.js（knowledge.js 写完知识索引后
 * 也要刷指纹，而 knowledge 不能 import router —— 回指会成环）。这里只剩对外名字与判据。
 *
 * 为什么不再只比 mtime：mtime 认不出"raw 追加了内容但派生没重算"——
 *   · 同秒内的追加，mtime 可能与 triggers.tsv 持平/更旧（时间戳精度、时钟回拨）；
 *   · 从备份还原、整目录复制会带走旧 mtime；
 *   · 反过来"内容没变但被重写"又会假报 stale，让 maybeRepairIndexes 白跑。
 * t23 起派生侧也记「行数 + 全文件 sha256 前 16 位 + 字节数」：只记行数时，
 * 单行改写（改 knowledge.jsonl 一行、改 capabilities.jsonl 首行）看不出来。
 */

/** 重建路径的记账点（writeTriggerIndex 末尾）：无条件写，记的就是此刻磁盘的样子。 */
export function writeIndexFingerprint(root) {
  return refreshIndexFingerprint(root)
}

// 名字照旧对外（test/index-stale.test.mjs 直接 import indexFingerprint）
export { indexFingerprint, rawFingerprint }

/**
 * 索引是否过期（E18c / t20）：raw 指纹或派生行数与上次重建时记的不一致即 stale。
 * 指纹缺失（老 root、刚 wipe 过派生目录）时退回 mtime 判定——宁可多修一次，也不要漏修。
 */
export function indexStale(root) {
  const p = runtimePaths(root)
  const mtime = (file) => {
    try { return statSync(file).mtimeMs } catch { return 0 }
  }
  const recorded = readFingerprint(root)
  if (!recorded) {
    const triggerAt = mtime(p.triggersFile)
    if (!triggerAt) return true
    const newest = Math.max(
      mtime(p.preferencesFile),
      mtime(path.join(p.indexDir, 'episodes.jsonl')),
      mtime(p.capIndexFile),
      mtime(path.join(p.indexDir, 'knowledge.jsonl'))
    )
    return newest > triggerAt + 1
  }
  const current = indexFingerprint(root)
  if (!sameRaw(recorded.raw.preferences, current.raw.preferences)) return true
  if (!sameRaw(recorded.raw.episodes, current.raw.episodes)) return true
  for (const key of Object.keys(current.derived)) {
    if (key === 'files') continue
    if (recorded.derived[key] !== current.derived[key]) return true
  }
  // t23：派生侧的内容摘要（全文件 sha + 字节数）——单行改写（行数/字节数不变）只有它能抓到。
  // 旧指纹（t23 之前）没有 files 字段：不据此判 stale，否则升级插件后每个老根都要白重建一次；
  // 下一次写路径（syncIndexes / 知识写入）记指纹时会把 files 补上，之后漂移就能被抓到。
  if (recorded.derived.files && !sameFiles(recorded.derived.files, current.derived.files)) return true
  return false
}

export { truncateChars }

// ---------------------------------------------------------------------------
// t26（F9 遗忘策略）
//   · 降权：超过 decayAfterDays（默认 90）没被「读过 / 召回过」的条目，检索分 × decayFactor（默认 0.5）
//   · 归档：超过 archiveAfterDays（默认 180）的，搬进 `.archived/` 并可恢复（不删盘），归档项不召回 / 不注入
//   · 偏好与习惯**只降权、永不归档**：偏好是人给的真相，不是可回收的缓存
//   · lastUsedAt 优先级：reads.jsonl 的 read 行 > calls.jsonl 的 recall 命中 > createdAt
//     （旧条目没有使用证据时回落到 createdAt —— 这是「如实」：不造一个假的 lastUsedAt）
//   · 幂等：decayState 记已施加的档位/系数，算出来跟记录一致就不再落盘（第二次运行 0 变更）
// ---------------------------------------------------------------------------

/** 能力侧的遗忘状态放一个总 sidecar（不写进版本目录，免得干扰 readLatestComplete 的版本扫描）。 */
function capDecayFile(root) {
  return path.join(runtimePaths(root).capabilitiesDir, '.decay.json')
}

function readCapDecay(root) {
  try {
    const raw = JSON.parse(readFileSync(capDecayFile(root), 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch { return {} }
}

function writeCapDecay(root, map) {
  mkdirSync(runtimePaths(root).capabilitiesDir, { recursive: true })
  return writeJsonAtomic(capDecayFile(root), map)
}

/** 一条条目的遗忘档位（restoredAt 作为 lastUsedAt 的下限：人工恢复 = 一次使用证据）。 */
function tierOfEntry(entry, index, settings, now) {
  const ev = (index && index.byId && index.byId.get(String((entry && entry.id) || ''))) || null
  let lastUsedAt = ev ? ev.at : null
  let usedSource = ev ? ev.source : 'none'
  const restoredAt = entry && entry.decayState ? entry.decayState.restoredAt : null
  if (restoredAt && (!lastUsedAt || String(restoredAt) > String(lastUsedAt))) {
    lastUsedAt = restoredAt
    usedSource = 'restored'
  }
  return forgettingTier({
    lastUsedAt,
    usedSource,
    createdAt: (entry && (entry.createdAt || entry.updatedAt)) || null,
    now,
    decayAfterDays: settings.decayAfterDays,
    archiveAfterDays: settings.archiveAfterDays
  })
}

/**
 * 一次检索用的遗忘上下文（只读，不写盘）。
 * forgettingEnabled=false 时 enabled=false、factor 恒 1 —— 召回行为与改造前逐字节一致。
 */
export function forgettingContext(root, config = {}, { now = Date.now() } = {}) {
  const settings = resolveForgettingSettings(root, config)
  const enabled = settings.forgettingEnabled !== false
  const index = enabled ? readLastUsedIndex(root) : { byId: new Map(), malformed: 0, readRows: 0, callRows: 0 }
  const tierOf = (entry) => tierOfEntry(entry, index, settings, now)
  const factorOf = (entry) => (enabled && tierOf(entry).tier === 'expiring' ? settings.decayFactor : 1)
  return { enabled, settings, index, tierOf, factorOf, now }
}

/** 给检索命中打降权标记：expiring 档 score × decayFactor，并附 decay 说明（便于面板/审计解释）。 */
export function decorateWithDecay(hit, entry, forget) {
  if (!forget || !forget.enabled) return hit
  const tierInfo = forget.tierOf(entry)
  if (tierInfo.tier !== 'expiring') return hit
  const factor = forget.settings.decayFactor
  return {
    ...hit,
    score: hit.score * factor,
    decay: { factor, tier: tierInfo.tier, ageDays: tierInfo.ageDays, lastUsedAt: tierInfo.lastUsedAt, usedSource: tierInfo.usedSource }
  }
}

function decayStateOf(entry, tierInfo, factor, at) {
  const prev = entry && entry.decayState && typeof entry.decayState === 'object' ? entry.decayState : {}
  return { ...prev, decayAt: at, decayFactorApplied: factor, decayTier: tierInfo.tier }
}

/**
 * 执行遗忘（幂等，可 dryRun）：
 *   1) 偏好 / 习惯：只降权（raw 追加一行带 decayState 的 set 行 + 重算派生），永不归档；
 *   2) 知识：expiring 写头 decayState 降权；archive → 整目录搬 knowledge/.archived/；
 *   3) 能力：expiring 写 .decay.json 降权；archive → 整目录搬 capabilities/.archived/；
 *   4) 情节（episodes）：本轮只降权计数、不落状态位（md 是真相文件，不加机器字段）。
 * 返回的 decayed/archived 都是「本次真实发生变更」的条目；跳过项进 skipped（带 reason）。
 */
export function applyForgetting(root, config = {}, { now = Date.now(), dryRun = false } = {}) {
  const settings = resolveForgettingSettings(root, config)
  const enabled = settings.forgettingEnabled !== false
  const out = { ok: true, enabled, dryRun: dryRun === true, changed: 0, decayed: [], archived: [], skipped: [], errors: [], settings: { ...settings } }
  if (!enabled) {
    out.note = 'forgettingEnabled=false：未做任何判定'
    return out
  }
  const p = runtimePaths(root)
  const index = readLastUsedIndex(root)
  const at = nowIso()
  const tierOf = (entry) => tierOfEntry(entry, index, settings, now)

  // ---- 1) 偏好 / 习惯：只降权 -------------------------------------------------
  let prefChanged = false
  for (const pref of loadPreferences(root, { kind: 'all' })) {
    const t = tierOf(pref)
    const factor = t.tier === 'active' ? 1 : settings.decayFactor
    const applied = pref.decayState ? Number(pref.decayState.decayFactorApplied) : NaN
    // 从没降过权、这轮也不用降 → 无事可记（健康根上 applyForgetting 必须是纯读，0 写入）
    if (factor === 1 && !Number.isFinite(applied)) continue
    if (Number.isFinite(applied) && applied === factor) continue   // 幂等：档位没变就不落盘
    const decayState = decayStateOf(pref, t, factor, at)
    const row = {
      at, createdAt: pref.createdAt || at, updatedAt: at,
      action: 'set', kind: pref.kind || 'pref', id: pref.id, key: pref.key, value: pref.value,
      triggers: pref.triggers || [], tags: pref.tags || [], scope: pref.scope || 'global',
      pinned: pref.pinned === true, source: 'forgetting',
      reason: factor < 1 ? `decay(${t.ageDays}d)` : 'promote',
      decayState
    }
    if (!out.dryRun) {
      const w = appendJsonl(p.preferencesRawFile, row)
      if (w && w.ok === false) {
        out.errors.push({ kind: row.kind, id: pref.id, code: 'E_WRITE_LOST', file: p.preferencesRawFile })
        continue
      }
      prefChanged = true
    }
    out.decayed.push({ kind: row.kind, id: pref.id, factor, tier: t.tier, ageDays: t.ageDays, lastUsedAt: t.lastUsedAt, usedSource: t.usedSource })
  }
  if (prefChanged) {
    const derived = derivePreferences(p.preferencesRawFile)
    const w = writeJsonlAtomic(p.preferencesFile, derived)
    if (w && w.ok === false) out.errors.push({ kind: 'pref', code: 'E_WRITE_LOST', file: p.preferencesFile })
  }

  // ---- 2) 知识：expiring 降权 / archive 归档 ---------------------------------
  for (const id of listKnowledgeIds(root)) {
    const head = loadKnowledgeHead(root, id)
    if (!head) continue
    if (head.status === 'archived') continue
    const t = tierOf(head)
    if (t.tier === 'active') continue
    if (t.tier === 'archive') {
      if (out.dryRun) {
        out.archived.push({ kind: 'kn', id, tier: t.tier, ageDays: t.ageDays, dryRun: true })
        continue
      }
      const res = archiveKnowledgeEntry(root, id, { now: at, decayState: decayStateOf(head, t, settings.decayFactor, at) })
      if (res.ok) out.archived.push({ kind: 'kn', id, tier: t.tier, ageDays: t.ageDays, dir: res.dir })
      else out.errors.push({ kind: 'kn', id, code: res.code || 'E_ARCHIVE_FAILED', message: res.message })
      continue
    }
    const decayState = decayStateOf(head, t, settings.decayFactor, at)
    if (head.decayState && Number(head.decayState.decayFactorApplied) === settings.decayFactor) continue
    if (!out.dryRun) {
      const w = writeJsonAtomic(headFile(root, id), { ...head, decayState })
      if (w && w.ok === false) {
        out.errors.push({ kind: 'kn', id, code: 'E_WRITE_LOST', file: headFile(root, id) })
        continue
      }
      rebuildKnowledgeIndex(root)
    }
    out.decayed.push({ kind: 'kn', id, factor: settings.decayFactor, tier: t.tier, ageDays: t.ageDays, lastUsedAt: t.lastUsedAt, usedSource: t.usedSource })
  }

  // ---- 3) 能力：expiring 降权 / archive 归档 ---------------------------------
  const capDecay = readCapDecay(root)
  let capDecayChanged = false
  for (const cap of loadCapabilities(root)) {
    const t = tierOf(cap)
    if (t.tier === 'active') continue
    if (t.tier === 'archive') {
      if (out.dryRun) {
        out.archived.push({ kind: 'cap', id: cap.id, tier: t.tier, ageDays: t.ageDays, dryRun: true })
        continue
      }
      const res = archiveCapabilityEntry(root, cap.id, { now: at, decayState: decayStateOf(cap, t, settings.decayFactor, at) })
      if (res.ok) {
        delete capDecay[cap.id]
        capDecayChanged = true
        out.archived.push({ kind: 'cap', id: cap.id, tier: t.tier, ageDays: t.ageDays, dir: res.dir })
      } else {
        out.errors.push({ kind: 'cap', id: cap.id, code: res.code || 'E_ARCHIVE_FAILED', message: res.message })
      }
      continue
    }
    const prevApplied = capDecay[cap.id] ? Number(capDecay[cap.id].decayFactorApplied) : NaN
    if (Number.isFinite(prevApplied) && prevApplied === settings.decayFactor) continue
    capDecay[cap.id] = decayStateOf(cap, t, settings.decayFactor, at)
    capDecayChanged = true
    out.decayed.push({ kind: 'cap', id: cap.id, factor: settings.decayFactor, tier: t.tier, ageDays: t.ageDays, lastUsedAt: t.lastUsedAt, usedSource: t.usedSource })
  }
  if (capDecayChanged && !out.dryRun) {
    const w = writeCapDecay(root, capDecay)
    if (w && w.ok === false) out.errors.push({ kind: 'cap', code: 'E_WRITE_LOST', file: capDecayFile(root) })
  }

  // ---- 4) 情节：只降权计数，不落状态位（md 是真相文件） ----------------------
  let episodeDecayed = 0
  for (const episode of loadEpisodes(root)) {
    const t = tierOf(episode)
    if (t.tier !== 'active') episodeDecayed += 1
  }
  out.episodesDecayed = episodeDecayed
  out.changed = out.decayed.length + out.archived.length
  return out
}

/**
 * 面板用的遗忘视图（只读、不写盘）：expiring 多少、已归档多少、从没被用过多少。
 * /stats 与 /state 都必须调这一个函数，避免两个端点各算一套口径。
 */
export function forgettingView(root, config = {}, { now = Date.now() } = {}) {
  const settings = resolveForgettingSettings(root, config)
  const enabled = settings.forgettingEnabled !== false
  const index = enabled ? readLastUsedIndex(root) : { byId: new Map(), malformed: 0, readRows: 0, callRows: 0 }
  const rows = []
  const push = (kind, entry) => {
    if (!entry || !entry.id) return
    const t = tierOfEntry(entry, index, settings, now)
    rows.push({
      kind, id: String(entry.id), tier: t.tier, ageDays: t.ageDays,
      lastUsedAt: t.lastUsedAt, usedSource: t.usedSource,
      decayFactor: t.tier === 'active' ? 1 : settings.decayFactor
    })
  }
  for (const pref of loadPreferences(root, { kind: 'all' })) push(pref.kind === 'habit' ? 'habit' : 'pref', pref)
  for (const episode of loadEpisodes(root)) push('ep', episode)
  for (const cap of loadCapabilities(root)) push('cap', cap)
  for (const row of loadKnowledgeIndex(root)) push('kn', row)

  const expiring = rows.filter((r) => r.tier === 'expiring')
  const pendingArchive = rows.filter((r) => r.tier === 'archive' && (r.kind === 'kn' || r.kind === 'cap'))
  // 情节（ep）本轮不参与归档，但 >archiveAfterDays 的老情节不能凭空消失：
  // 单独计数，并照样进 items（面板能看见「这批老情节没被用过，只是我们不归档它」）。
  const episodesAged = rows.filter((r) => r.kind === 'ep' && r.tier !== 'active').length
  const archivedKnowledge = listArchivedKnowledge(root).length
  const archivedCaps = listArchivedCapabilities(root).length
  const usedEvidence = Number(index.readRows || 0) + Number(index.callRows || 0)
  const neverUsed = rows.filter((r) => r.usedSource === 'none' || r.usedSource === 'createdAt').length
  return {
    enabled,
    decayAfterDays: settings.decayAfterDays,
    decayFactor: settings.decayFactor,
    archiveAfterDays: settings.archiveAfterDays,
    total: rows.length,
    expiring: expiring.length,
    pendingArchive: pendingArchive.length,
    archived: archivedKnowledge + archivedCaps,
    archivedKnowledge,
    archivedCapabilities: archivedCaps,
    neverUsed,
    episodesAged,
    decayedNow: rows.filter((r) => Number(r.decayFactor) < 1).length,
    evidenceRows: { reads: Number(index.readRows || 0), recalls: Number(index.callRows || 0), malformed: Number(index.malformed || 0), total: usedEvidence },
    archivedDir: { knowledge: archivedKnowledgeDir(root), capabilities: archivedCapabilitiesDir(root) },
    items: rows.filter((r) => r.tier !== 'active').sort((a, b) => b.ageDays - a.ageDays).slice(0, 20)
  }
}

export { CAP_ARCHIVE_FILE }

/**
 * v3 知识库核心（11-v3-knowledge-spec D10/D11/D14）：领域方法 + 参数权重 + 复盘迭代。
 *
 * 真相：knowledge/<kn-id>/knowledge.json（头 = 最新版本）+ versions/vN.json（全量快照，只增）
 * 投影：index/knowledge.jsonl（可 rebuild）；审计：audit/knowledge-versions.jsonl（append-only）
 *
 * 本文件只做纯数据与算法，不依赖 DSH 运行时；工具/HTTP/注入都从这里取。
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, openSync, closeSync, writeFileSync, rmSync, mkdirSync, renameSync } from 'node:fs'
import {
  runtimePaths, readJsonl, writeJsonAtomic, writeJsonlAtomic, writeAtomic, appendJsonl, nowIso,
  safeFileName, refreshIndexFingerprint
} from './fs.js'
import { clean, truncateChars, redactSecrets } from './protocol.js'
import { PLUGIN_VERSION } from './version.js'
import { tokenize } from './lexical.js'
import { KNOWLEDGE_MAX_VERSIONS_RANGE, resolveKnowledgeMaxVersions } from './config.js'
import { normalizeTags, normalizeClaimType, claimTypeKey, claimTypeLabel, tagErrors, normalizeKnowledgeDomain, knowledgeDomainTerms, KNOWLEDGE_CLAIM_TYPES, TAGS_MAX, TAG_MAX_LEN } from './taxonomy.js'
// P0-2：单日升版配额按「本地日」切，而不是 UTC 日期切片（东八区 00:00-08:00 会算错天）。
import { localDayOf } from './local-day.js'

// v3.1（16-spec §6.1）：schema 4 新增 status='draft'、confidence、contentHash、sourceEpisodeId、auto。
// 读接受 [3,4]（旧数据升级），写出恒 4。
export const KNOWLEDGE_SCHEMA = 4
export const KNOWLEDGE_SCHEMA_READ = [3, 4]
export const KN_ID_RE = /^kn-[a-z0-9-]{2,48}$/
export const KN_DEFAULTS = {
  alpha: 0.20,
  capDelta: 0.25,
  floor: 0.02,
  // t38（F11-F2）：单因子权重上界 0.60 → 0.95。
  // 旧口径在 normalizeWeights 之前就校验，等于把「未归一化的合法输入」卡死：
  // 70/30 这种两因子口径必然出现 0.70，直接被 E_SCHEMA 拒写（真实库 12-15 就撞到过两次）。
  // 上界只做「防止某因子独占全部解释力」的护栏，0.95 仍不允许 1.0 单点垄断。
  weightCeil: 0.95,
  maxBias: 0.20,
  normalize: true,
  minEvidence: 1,
  freezeAfterMiss: 3,
  maxUpdatesPerDay: 3,
  maxReviews: 20,
  maxEvidence: 20
}
// P0-2：证据引文硬上限。抽取器只给 60 字符切片（auto-knowledge.js 的 EVIDENCE_QUOTE_MAX），
// 存储层留宽到 400 是给"人工补一条更长原文"的余量，同时挡住把整份 md 塞进证据。
export const KN_EVIDENCE_QUOTE_MAX = 400

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function hash8(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** kn-id：problemClass 的 ASCII slug；含中文/符号时退化为 `kn-<hash8>`，再按目录去重加 -2/-3。 */
export function knowledgeId(root, problemClass, explicitId = '') {
  if (explicitId) return explicitId
  const raw = String(problemClass || '')
  let slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug.length < 2) slug = `${hash8(raw)}`
  slug = slug.slice(0, 48)
  let id = `kn-${slug}`
  const dir = runtimePaths(root).knowledgeDir
  let n = 1
  while (existsSync(path.join(dir, id))) {
    n += 1
    id = `kn-${slug.slice(0, 44)}-${n}`
    if (n > 50) { id = `kn-${hash8(raw + n)}`; break }
  }
  return id
}

export function knowledgePath(root, id) {
  return path.join(runtimePaths(root).knowledgeDir, safeFileName(id))
}

export function headFile(root, id) { return path.join(knowledgePath(root, id), 'knowledge.json') }
export function versionFile(root, id, version) { return path.join(knowledgePath(root, id), 'versions', `v${Number(version)}.json`) }
export function readmeFile(root, id) { return path.join(knowledgePath(root, id), 'README.md') }

export function listKnowledgeIds(root) {
  try {
    return readdirSync(runtimePaths(root).knowledgeDir).filter((name) => KN_ID_RE.test(name))
  } catch { return [] }
}

export function loadKnowledgeHead(root, id) {
  const file = headFile(root, id)
  try {
    if (!existsSync(file)) return null
    const rec = JSON.parse(readFileSync(file, 'utf8'))
    if (!rec || !KNOWLEDGE_SCHEMA_READ.includes(rec.schema) || rec.id !== id) return null
    // 读 3 的旧记录：补 v3.1 可选字段的缺省（status 缺失视为 active，§6.2）
    if (rec.status == null) rec.status = 'active'
    if (rec.confidence === undefined) rec.confidence = null
    if (rec.contentHash === undefined) rec.contentHash = null
    if (rec.sourceEpisodeId === undefined) rec.sourceEpisodeId = null
    if (rec.auto === undefined) rec.auto = null
    return rec
  } catch { return null }
}

export function listKnowledgeHeads(root) {
  const out = []
  for (const id of listKnowledgeIds(root)) {
    const rec = loadKnowledgeHead(root, id)
    if (rec) out.push(rec)
  }
  return out
}

export function readKnowledge(root, id, version = null) {
  const head = loadKnowledgeHead(root, id)
  if (!head) return { ok: false, error: `未找到知识条目：${id}` }
  const versions = listVersions(root, id)
  if (version == null) {
    const reviews = Array.isArray(head.reviews) ? head.reviews.slice(-5) : []
    return { ok: true, kind: 'kn', knowledge: { ...head, reviews }, versions }
  }
  const file = versionFile(root, id, version)
  if (!existsSync(file)) {
    // t35（F11-R3）：被上限剪掉的版本不在 versions/ 里，但没丢——去 .archived-versions/ 找
    const archived = readArchivedVersion(root, id, version)
    if (archived) return { ok: true, kind: 'kn', archived: true, knowledge: { ...archived, reviews: (archived.reviews || []).slice(-5) }, versions }
    return { ok: false, error: `未找到版本 v${version}（${id}）` }
  }
  try {
    const rec = JSON.parse(readFileSync(file, 'utf8'))
    return { ok: true, kind: 'kn', knowledge: { ...rec, reviews: (rec.reviews || []).slice(-5) }, versions }
  } catch (err) {
    return { ok: false, error: `版本文件损坏：v${version} (${String(err?.message || err)})` }
  }
}

export function listVersions(root, id) {
  const dir = path.join(knowledgePath(root, id), 'versions')
  try {
    return readdirSync(dir)
      .map((name) => Number(/^v(\d+)\.json$/.exec(name)?.[1]))
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b)
  } catch { return [] }
}

/** 写锁：O_EXCL，30s 过期（与 capability 同策略）。 */
export function acquireLock(root, id) {
  const dir = knowledgePath(root, id)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, '.write.lock')
  try {
    if (existsSync(file)) {
      const age = Date.now() - statSync(file).mtimeMs
      if (age < 30000) return null
      try { rmSync(file, { force: true }) } catch { /* ignore */ }
    }
    const fd = openSync(file, 'wx')
    try { writeFileSync(fd, `${process.pid}@${nowIso()}`) } finally { closeSync(fd) }
    return () => { try { rmSync(file, { force: true }) } catch { /* ignore */ } }
  } catch { return null }
}

export function appendKnowledgeAudit(root, row) {
  const p = runtimePaths(root)
  appendJsonl(p.knAuditFile, { ts: nowIso(), pluginVersion: PLUGIN_VERSION, actor: 'agent', ...row })
}

// ---------------------------------------------------------------------------
// Schema 校验（§2.2）
// ---------------------------------------------------------------------------

const TEXT = (v, max) => truncateChars(redactSecrets(clean(String(v ?? ''), max)), max)
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)

export function validateKnowledge(rec, { partial = false } = {}) {
  const errors = []
  const err = (msg) => errors.push({ code: 'E_SCHEMA', message: msg })
  if (!isObj(rec)) return [{ code: 'E_SCHEMA', message: '条目必须是对象' }]
  if (!KNOWLEDGE_SCHEMA_READ.includes(rec.schema)) err(`schema 必须为 ${KNOWLEDGE_SCHEMA_READ.join('/')}`)
  if (!KN_ID_RE.test(String(rec.id || '')) || String(rec.id).length > 64) err('id 必须匹配 kn-[a-z0-9-]{2,48} 且总长≤64')
  if (!(Number.isInteger(rec.version) && rec.version >= 1)) err('version 必须是 ≥1 的整数')
  if (rec.parentVersion !== null && !(Number.isInteger(rec.parentVersion) && rec.parentVersion >= 1 && rec.parentVersion < rec.version)) err('parentVersion 必须是 null 或小于 version 的正整数')
  // t7/P0-3：新增 superseded —— 同 problemClass 去重时被并入其它条目的克隆行，文件保留、不再注入。
  // t26（F9 遗忘策略）：新增 archived —— 长期未用被遗忘策略归档，目录移入 knowledge/.archived/，
  // 文件保留可恢复，但不参与召回、不注入（与 deleted 的区别：deleted 是人为删除，archived 是「用进废退」）。
  if (!['draft', 'active', 'frozen', 'deleted', 'superseded', 'archived'].includes(rec.status)) err('status 只能是 draft|active|frozen|deleted|superseded|archived')
  // v3.1 §6.1：draft 额外约束（不进复盘、不累计命中）
  if (rec.status === 'draft') {
    if ((rec.reviews || []).length !== 0) err('draft 的 reviews 必须为空')
    if (Number(rec.stats?.openReviews) !== 0) err('draft 的 stats.openReviews 必须为 0')
    if (Number(rec.stats?.hits) !== 0 || Number(rec.stats?.misses) !== 0) err('draft 的 hits/misses 必须为 0')
  }
  if (rec.status !== 'deleted' && rec.confidence != null && !(Number.isFinite(rec.confidence) && rec.confidence >= 0 && rec.confidence <= 1)) err('confidence 必须是 0–1')
  if (rec.contentHash != null && !/^[0-9a-f]{8,16}$/.test(String(rec.contentHash))) err('contentHash 必须是 8–16 位十六进制')
  if (!['agent', 'auto-extract'].includes(rec.generator?.kind || '')) err('generator.kind 只能是 agent|auto-extract')
  if (!partial) {
    if (!String(rec.domain || '').trim() || String(rec.domain).length > 24) err('domain 必填，1–24 字符')
    if (!String(rec.problemClass || '').trim() || String(rec.problemClass).length > 48) err('problemClass 必填，1–48 字符')
    if (!String(rec.title || '').trim() || String(rec.title).length > 120) err('title 必填，≤120 字符')
  }
  if ((rec.domainAliases || []).length > 8) err('domainAliases ≤ 8 条')
  if ((rec.problemClassAliases || []).length > 8) err('problemClassAliases ≤ 8 条')
  const steps = rec.method?.steps || []
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12) err('method.steps 必须 1–12 条')
  else {
    steps.forEach((s, i) => {
      if (!String(s?.action || '').trim()) err(`method.steps[${i}].action 非空`)
      if (Number(s?.n) !== i + 1) err(`method.steps[${i}].n 必须从 1 连续`)
      if (String(s?.action || '').length > 200) err(`method.steps[${i}].action ≤200 字`)
    })
  }
  if (String(rec.promptSnippet || '').length > 800) err('promptSnippet ≤ 800 字')
  // 2026-12-20 再次分类：claimType（主张类型）+ tags（主题标签）+ method.assumptions（成立前提）。
  // 旧条目没有这些字段 → 全部可选，读路径按缺省推断（taxonomy.claimTypeKey）。
  if (rec.claimType != null && rec.claimType !== '' && !KNOWLEDGE_CLAIM_TYPES.includes(String(rec.claimType))) {
    err(`claimType 只能是 ${KNOWLEDGE_CLAIM_TYPES.join('|')}`)
  }
  for (const msg of tagErrors(rec.tags, { max: TAGS_MAX, maxLen: TAG_MAX_LEN, field: 'tags' })) err(msg)
  if (rec.method?.assumptions != null && !Array.isArray(rec.method.assumptions)) err('method.assumptions 必须是字符串数组')
  if (Array.isArray(rec.method?.assumptions) && rec.method.assumptions.length > 6) err('method.assumptions ≤ 6 条')
  const params = rec.parameters || []
  if (!Array.isArray(params) || params.length < 1 || params.length > 12) err('parameters 必须 1–12 个')
  else {
    const keys = new Set()
    for (const p of params) {
      if (!/^[a-z_]{2,32}$/.test(String(p?.key || ''))) err(`parameters.key 非法：${p?.key}`)
      if (keys.has(p?.key)) err(`parameters.key 重复：${p?.key}`)
      keys.add(p?.key)
      // D-09（t26/attempt2）：direction='both' 是合法值（§3.3/§16：这类参数不带固定方向，
      // 调权时由 attribution.sign 决定方向），必须可存储、不被静默改写。
      if (!['up', 'down', 'both', 'none'].includes(p?.direction)) err(`parameters.${p?.key}.direction 只能是 up|down|both|none`)
      if (!(Number.isFinite(p?.weight) && p.weight >= KN_DEFAULTS.floor && p.weight <= KN_DEFAULTS.weightCeil)) {
        err(`parameters.${p?.key}.weight ∈ [${KN_DEFAULTS.floor},${KN_DEFAULTS.weightCeil}]`)
      }
      if (!(Number.isFinite(p?.min) && Number.isFinite(p?.max) && p.min >= 0 && p.min < p.max && p.max <= 1)) err(`parameters.${p?.key} 需 0 ≤ min < max ≤ 1`)
    }
  }
  for (const rule of rec.adjustRules || []) {
    if (!String(rule?.factor || '').trim()) err('adjustRules[].factor 非空')
    if (!(Number.isFinite(rule?.step) && rule.step >= 0 && rule.step <= 0.25)) err(`adjustRules.step ∈ [0,0.25]`)
    if (!(Number.isFinite(rule?.cap) && rule.cap >= 0 && rule.cap <= 0.5)) err(`adjustRules.cap ∈ [0,0.5]`)
  }
  if ((rec.reviews || []).length > KN_DEFAULTS.maxReviews) err(`reviews ≤ ${KN_DEFAULTS.maxReviews} 条`)
  if ((rec.evidence || []).length > KN_DEFAULTS.maxEvidence) err(`evidence ≤ ${KN_DEFAULTS.maxEvidence} 条`)
  // P0-2：证据链字段。旧条目（只有 episodeId/kind/note）必须继续合法——所以 quote/offset 都是可选的，
  // 只有"给了就必须像样"：quote ≤400 字符，offset 非负整数（quote 在会话原文里的下标）。
  for (const [i, e] of (rec.evidence || []).entries()) {
    if (!isObj(e)) { err(`evidence[${i}] 必须是对象`); continue }
    if (e.quote != null && (typeof e.quote !== 'string' || e.quote.length > KN_EVIDENCE_QUOTE_MAX)) {
      err(`evidence[${i}].quote 必须 ≤${KN_EVIDENCE_QUOTE_MAX} 字符的字符串`)
    }
    if (e.offset != null && !(Number.isInteger(e.offset) && e.offset >= 0)) err(`evidence[${i}].offset 必须是非负整数`)
  }
  if (Number.isFinite(rec.bias) && Math.abs(rec.bias) > 0.2) err('bias 必须在 ±0.20')
  return errors
}

// ---------------------------------------------------------------------------
// 归一化 / README / 索引行
// ---------------------------------------------------------------------------

export function normalizeWeights(params, { iterations = 3 } = {}) {
  const list = params.map((p) => ({ ...p }))
  if (list.length < 2) return { ok: list.length === 1, params: list, failed: false }
  const sum = () => list.reduce((s, p) => s + p.weight, 0)
  for (let i = 0; i < iterations; i++) {
    const total = sum()
    if (Math.abs(total - 1) <= 0.02) return { ok: true, params: list, failed: false }
    for (const p of list) {
      const scaled = p.weight / (total || 1)
      p.weight = clamp(round4(scaled), Math.max(Number(p.min) || 0.02, KN_DEFAULTS.floor), Math.min(Number(p.max) || 1, 1))
    }
  }
  const failed = Math.abs(sum() - 1) > 0.02
  return { ok: !failed, params: list, failed }
}

function round4(n) { return Math.round(n * 10000) / 10000 }
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)) }

export function weightsMap(rec) {
  const out = {}
  for (const p of rec.parameters || []) out[p.key] = round4(Number(p.weight) || 0)
  return out
}

/**
 * 两位小数、且 Σ **恰为 1.00** 的权重串（最大余数法）。
 * 直接 toFixed(2) 会让 1/3 三份显示成 0.33/0.33/0.33（Σ=0.99），用户会认为"权重加起来不是 1"。
 * 输入若本身未归一化（Σ≠1），这里先按 Σ 归一化再分配，保证输出的 Σ 恒为 1.00。
 */
export function roundWeightsToHundredths(params) {
  const list = (params || []).map((p) => ({ w: Number(p?.weight) }))
  if (!list.length) return []
  const total = list.reduce((s, x) => s + (Number.isFinite(x.w) && x.w > 0 ? x.w : 0), 0)
  if (!(total > 0)) {
    // 全 0 / 非法：均分，仍保证 Σ=1.00
    const base = Math.floor(100 / list.length)
    const extra = 100 - base * list.length
    return list.map((_, i) => ((base + (i < extra ? 1 : 0)) / 100).toFixed(2))
  }
  const exact = list.map((x) => ((Number.isFinite(x.w) && x.w > 0 ? x.w : 0) / total) * 100)
  const cents = exact.map((v) => Math.floor(v + 1e-9))
  let rest = 100 - cents.reduce((s, c) => s + c, 0)
  // 余数按小数部分从大到小补 1 分；同分按原始下标（稳定、可复现）
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v + 1e-9) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (let k = 0; rest > 0 && order.length; k++) {
    cents[order[k % order.length].i] += 1
    rest -= 1
  }
  return cents.map((c) => (c / 100).toFixed(2))
}

/**
 * 参数权重摘要（P0-3 修复）：每个参数一行 `标签 权重`（两位小数，Σ=1.00）。
 * 旧实现按字符硬切 120 字（真实数据里出现过「缩0.16」「隔夜美股/费0.08」这类残片），
 * 现在超长时**只按参数粒度省略**，末尾补 `…(+n)`，绝不切字符。
 * @param {object} rec
 * @param {{sep?:string, maxChars?:number}} [opts] sep 默认换行（每个参数一行）；注入单行场景可传 ' '
 */
export function weightSummary(rec, { sep = '\n', maxChars = 600 } = {}) {
  const params = (rec?.parameters || []).filter((p) => p && (p.label || p.key))
  if (!params.length) return ''
  const weights = roundWeightsToHundredths(params)
  // 标签内的空白换成下划线：保证「一行一个参数」的每行都以 `\S+ 数字` 收尾，不被空格切碎
  const lineOf = (p, w) => `${String(p.label || p.key).replace(/\s+/g, '_')} ${w}`
  const lines = params.map((p, i) => lineOf(p, weights[i]))
  const join = (arr) => arr.join(sep)
  if (join(lines).length <= maxChars) return join(lines)
  for (let keep = lines.length - 1; keep >= 1; keep--) {
    const arr = [...lines.slice(0, keep), `…(+${lines.length - keep})`]
    if (join(arr).length <= maxChars) return join(arr)
  }
  // 单参数都放不下（标签被上限 40 字约束，实际不可达）：退化为最后手段的字符截断
  return truncateChars(lines[0], maxChars)
}

export function renderReadme(root, rec) {
  const lines = []
  lines.push(`# ${rec.title}`)
  lines.push('')
  lines.push(`- 条目：\`${rec.id}\` ｜v${rec.version} ｜${rec.status}`)
  lines.push(`- 领域：${rec.domain}（${(rec.domainAliases || []).join(' / ') || '—'}）`)
  lines.push(`- 问题类：${rec.problemClass}（${(rec.problemClassAliases || []).join(' / ') || '—'}）`)
  lines.push(`- 意图：${rec.intent || '—'}`)
  {
    const ct = claimTypeKey(rec.claimType, rec)
    lines.push(`- 主张类型：${claimTypeLabel(ct, rec)}（${ct}${rec.claimType ? '' : '，未标注·按条目形状推断'}）`)
    if (ct === 'prediction' || ct === 'heuristic') lines.push('- ⚠️ 这是待验证/经验性主张：引用时须带前提与证据，不要当成已验证结论')
  }
  if ((rec.tags || []).length) lines.push(`- 标签：${rec.tags.join('、')}`)
  lines.push('')
  lines.push('## 方法')
  lines.push(rec.method?.summary || '—')
  if ((rec.method?.assumptions || []).length) {
    lines.push('')
    lines.push('### 成立前提')
    for (const a of rec.method.assumptions) lines.push(`- ${a}`)
  }
  if (rec.method?.whenToUse) {
    lines.push('')
    lines.push(`适用场景：${rec.method.whenToUse}`)
  }
  if ((rec.method?.counterExamples || []).length) {
    lines.push('')
    lines.push('### 反例 / 不适用')
    for (const c of rec.method.counterExamples) lines.push(`- ${c}`)
  }
  lines.push('')
  for (const s of rec.method?.steps || []) lines.push(`${s.n}. ${s.action}${s.tool ? `（${s.tool}）` : ''}${s.note ? ` — ${s.note}` : ''}`)
  lines.push('')
  lines.push('## 权重表')
  lines.push('| 参数 | 权重 | 区间 | 方向 | 公式/来源 |')
  lines.push('|---|---|---|---|---|')
  for (const p of rec.parameters || []) lines.push(`| ${p.label || p.key} | ${Number(p.weight).toFixed(3)} | [${p.min},${p.max}] | ${p.direction} | ${p.formula || p.source || '—'} |`)
  lines.push('')
  if ((rec.adjustRules || []).length) {
    lines.push('## 调整规则')
    for (const r of rec.adjustRules) lines.push(`- ${r.factor}：${r.when}（${r.direction}，step ${r.step}，cap ${r.cap}）${r.note ? ` — ${r.note}` : ''}`)
    lines.push('')
  }
  const reviews = (rec.reviews || []).slice(-5).reverse()
  if (reviews.length) {
    lines.push('## 复盘历史（最近 5 条）')
    for (const r of reviews) {
      const head = r.kind === 'checkpoint' ? '⏳ checkpoint' : '结算'
      lines.push(`- ${r.at?.slice(0, 10) || ''} ${head}｜预测 ${r.predicted ?? '—'} → 实际 ${r.actual ?? '—'}｜error ${r.error ?? '—'}${r.reflection ? `｜${r.reflection}` : ''}`)
    }
  }
  lines.push('')
  // v3 §9：README 展示版本历史（U67 断言点）
  const versions = listVersions(root, rec.id)
  lines.push('## 版本历史')
  lines.push(versions.length ? `- 共 ${versions.length} 版：${versions.map((v) => `v${v}`).join('、')}` : '- 暂无快照（v1 起写入 versions/）')
  lines.push('')
  lines.push(`> 权重由复盘迭代；每版全量快照在 \`versions/\`；审计在 \`audit/knowledge-versions.jsonl\`。`)
  return lines.join('\n')
}

export function buildKnowledgeIndexRow(rec) {
  const row = {
    id: rec.id,
    kind: 'kn',
    schema: KNOWLEDGE_SCHEMA,
    version: rec.version,
    status: rec.status,
    // v3.1 §6.1/§9：UI 待确认分组与来源链接需要
    confidence: rec.confidence == null ? null : round4(Number(rec.confidence)),
    auto: rec.generator?.kind === 'auto-extract',
    sourceEpisodeId: rec.sourceEpisodeId || null,
    rejectedAt: rec.rejectedAt || null,
    domain: rec.domain,
    domainAliases: rec.domainAliases || [],
    problemClass: rec.problemClass,
    problemClassAliases: rec.problemClassAliases || [],
    title: rec.title,
    intent: truncateChars(rec.intent || '', 80),
    triggers: rec.triggers || [],
    // 2026-12-20 再次分类：主张类型 + 主题标签。索引行始终写 claimType（旧条目按形状确定性推断），
    // 这样「按 claimType 精确过滤」对旧条目同样可用；README/记录本身仍以读侧推断兜底。
    claimType: claimTypeKey(rec.claimType, rec),
    ...((rec.tags || []).length ? { tags: rec.tags } : {}),
    ...(rec.method?.whenToUse ? { whenToUse: truncateChars(rec.method.whenToUse, 120) } : {}),
    weights: weightsMap(rec),
    weightSummary: weightSummary(rec),
    summary: truncateChars(rec.method?.summary || '', 160),
    promptSnippet: truncateChars(rec.promptSnippet || '', 80),
    openReviews: Number(rec.stats?.openReviews) || 0,
    hits: Number(rec.stats?.hits) || 0,
    misses: Number(rec.stats?.misses) || 0,
    lastReviewAt: rec.stats?.lastReviewAt || null,
    evidenceCount: (rec.evidence || []).length,
    // P0-2：注入/面板要显示「这条结论带着可回查的原文引文」，索引行只带最后一个带引文证据的会话 id。
    evidenceSessionId: (() => {
      const withQuote = (rec.evidence || []).filter((e) => String(e?.quote || '').trim() && e?.sessionId)
      return withQuote.length ? String(withQuote[withQuote.length - 1].sessionId) : null
    })(),
    updatedAt: rec.updatedAt || rec.createdAt || null
  }
  // 单行 ≤2048 字节（§2.2）
  let text = JSON.stringify(row)
  if (Buffer.byteLength(text, 'utf8') > 2048) {
    row.summary = truncateChars(row.summary, 80)
    row.intent = truncateChars(row.intent, 40)
    row.weights = {}
    text = JSON.stringify(row)
  }
  return row
}

export function rebuildKnowledgeIndex(root, { quiet = true } = {}) {
  const p = runtimePaths(root)
  const rows = []
  let skipped = 0
  for (const id of listKnowledgeIds(root)) {
    const rec = loadKnowledgeHead(root, id)
    if (!rec) { skipped += 1; continue }
    // deleted 与 superseded（被并入别人的克隆行）都不进索引：文件与 versions/ 保留，靠 audit 追溯。
    if (rec.status === 'deleted' || rec.status === 'superseded') continue
    // t26：archived（遗忘策略归档）同样不进索引——归档项不参与召回、不注入、不进 pinned 排序。
    if (rec.status === 'archived') continue
    rows.push(buildKnowledgeIndexRow(rec))
  }
  rows.sort((a, b) => String(a.id).localeCompare(String(b.id)))
  writeAtomic(p.knowledgeIndexFile, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''))
  // t23（T21-1）：知识索引也是派生文件，写完必须刷指纹，否则 memory_upsert_knowledge /
  // memory_knowledge_close 之后 indexStale 仍是 false，面板与 maybeRepairIndexes 都看不出过期。
  // 指纹实现已下沉到 lib/fs.js（这里不能 import router.js：router 已反向依赖本模块，回指成环）。
  // onlyIfFresh：只在「除 knowledge.jsonl 之外都没漂移」时记账，避免用一次知识写入
  // 替一份失修的偏好/能力索引背书。
  try {
    refreshIndexFingerprint(root, { onlyIfFresh: true, ignoreFiles: ['knowledge.jsonl'] })
  } catch { /* 指纹只是加速器，写失败退回 mtime 判定 */ }
  if (!quiet) appendKnowledgeAudit(root, { id: '*', action: 'index-rebuild', count: rows.length, skipped })
  return { ok: true, count: rows.length, skipped }
}

/** 把可能多行的权重摘要压成一行：注入行/chip 的 title 必须是单行，否则「结构化摘要」会把提示词排版撑散。 */
export function inlineWeightSummary(text) {
  return String(text || '').replace(/\s*\n\s*/g, ' ').trim()
}

/**
 * 读知识索引行。
 * v3.1 §5.5：includeDraft 缺省 false —— draft 永不注入（默认过滤）。
 * 显式传 true（UI 列表 / 合并决策）才返回 draft。
 * t7/P0-3：weightSummary 在索引文件里是「每参数一行」的可读形态；读路径统一压回单行，
 * 让注入行（router.js）/ 面板 chip 仍是一行一条（否则 V36「已冻结待人工复核」会掉到第二行之后）。
 */
export function loadKnowledgeIndex(root, { includeDraft = false } = {}) {
  return readJsonl(runtimePaths(root).knowledgeIndexFile)
    // 本次分类层之前生成的索引行没有 claimType → 读侧按行形状确定性补齐（不回写、不触发重建），
    // 使「按 claimType 精确过滤」对旧索引同样可用；新索引行由 buildKnowledgeIndexRow 直接写入。
    .map((r) => (r && r.id && r.kind === 'kn' && !r.claimType ? { ...r, claimType: claimTypeKey('', r) } : r))
    .filter((r) => {
      if (!r || !r.id || r.kind !== 'kn') return false
      const status = r.status || 'active'
      if (status === 'deleted') return false
      if (status === 'archived') return false
      if (!includeDraft && status === 'draft') return false
      return true
    })
    .map((r) => (r.weightSummary ? { ...r, weightSummary: inlineWeightSummary(r.weightSummary) } : r))
}

function cleanStr(v, max) { return truncateChars(redactSecrets(clean(String(v ?? ''), max)), max) }

function buildRecordPartial(input, prev) {
  const now = nowIso()
  const base = prev || {}
  const rawDomain = cleanStr(input.domain ?? base.domain, 24)
  const canonicalDomain = normalizeKnowledgeDomain(rawDomain, `${input.title ?? base.title ?? ''} ${input.problemClass ?? base.problemClass ?? ''}`, { fallback: true })
  const domainAliases = [...new Set([
    ...(input.domainAliases ?? base.domainAliases ?? []).map((s) => cleanStr(s, 24)).filter(Boolean),
    ...(rawDomain && rawDomain !== canonicalDomain ? [rawDomain] : [])
  ])].slice(0, 8)
  const steps = (input.method?.steps || base.method?.steps || []).map((s, i) => ({
    n: i + 1,
    action: cleanStr(s.action, 200),
    tool: cleanStr(s.tool || '', 80) || undefined,
    note: cleanStr(s.note || '', 200) || undefined
  }))
  const parameters = (input.parameters || base.parameters || []).map((p) => ({
    key: String(p.key || '').trim(),
    label: cleanStr(p.label || p.key, 40),
    unit: cleanStr(p.unit || '', 20) || undefined,
    direction: ['up', 'down', 'both', 'none'].includes(p.direction) ? p.direction : 'up',
    weight: round4(Number(p.weight)),
    min: Number(p.min),
    max: Number(p.max),
    step: Number.isFinite(p.step) ? round4(p.step) : undefined,
    formula: cleanStr(p.formula || '', 300) || undefined,
    source: cleanStr(p.source || '', 120) || undefined,
    evidence: Array.isArray(p.evidence) ? p.evidence.slice(-5).map((e) => ({ ...e, note: cleanStr(e.note || '', 200) })) : [],
    updatedAt: now
  }))
  return {
    schema: KNOWLEDGE_SCHEMA,
    domain: canonicalDomain,
    domainAliases: domainAliases.filter((a) => a !== canonicalDomain),
    problemClass: cleanStr(input.problemClass ?? base.problemClass, 48),
    problemClassAliases: (input.problemClassAliases ?? base.problemClassAliases ?? []).map((s) => cleanStr(s, 24)).filter(Boolean).slice(0, 8),
    title: cleanStr(input.title ?? base.title, 120),
    intent: cleanStr(input.intent ?? base.intent ?? '', 400),
    triggers: (input.triggers ?? base.triggers ?? []).map((s) => cleanStr(s, 40)).filter(Boolean).slice(0, 20),
    // 2026-12-20 再次分类：claimType 缺省沿用旧值；两者都给不出时留空（读侧推断，不写死假分类）
    claimType: normalizeClaimType(input.claimType ?? base.claimType ?? '') || '',
    tags: normalizeTags(input.tags ?? base.tags ?? []),
    method: {
      summary: cleanStr(input.method?.summary ?? base.method?.summary ?? '', 400),
      steps: steps.length ? steps : [{ n: 1, action: '（待补充）' }],
      whenToUse: cleanStr(input.method?.whenToUse ?? base.method?.whenToUse ?? '', 300),
      counterExamples: (input.method?.counterExamples ?? base.method?.counterExamples ?? []).map((s) => cleanStr(s, 120)).filter(Boolean).slice(0, 8),
      assumptions: (input.method?.assumptions ?? base.method?.assumptions ?? []).map((s) => cleanStr(s, 120)).filter(Boolean).slice(0, 6)
    },
    parameters: parameters.length ? parameters : [],
    normalized: (input.normalized ?? base.normalized ?? true) === true,
    bias: Number.isFinite(Number(input.bias ?? base.bias)) ? round4(Number(input.bias ?? base.bias)) : 0,
    adjustRules: (input.adjustRules ?? base.adjustRules ?? []).map((r) => ({
      factor: cleanStr(r.factor, 60),
      when: cleanStr(r.when, 160),
      direction: ['up', 'down', 'none'].includes(r.direction) ? r.direction : 'none',
      step: round4(Number(r.step) || 0),
      cap: round4(Number(r.cap) || 0),
      note: cleanStr(r.note || '', 160)
    })).slice(0, 8),
    promptSnippet: cleanStr(input.promptSnippet ?? base.promptSnippet ?? '', 800),
    evidence: ((input.evidence ?? base.evidence ?? [])).slice(-KN_DEFAULTS.maxEvidence).map((e) => ({
      // P0-2：quote/offset 必须原样透传——人工 upsert 一次就把自动抽取的证据链抹掉，
      // 等于"我改个标题，出处就没了"，那证据链就不可能长期成立。旧条目没有这两个键，这里就不写键。
      ...(e.quote ? { quote: cleanStr(e.quote, KN_EVIDENCE_QUOTE_MAX) } : {}),
      ...(Number.isInteger(e.offset) && e.offset >= 0 ? { offset: e.offset } : {}),
      episodeId: e.episodeId ? cleanStr(e.episodeId, 64) : undefined,
      sessionId: e.sessionId ? cleanStr(e.sessionId, 120) : undefined,
      kind: cleanStr(e.kind || 'task', 20),
      ts: e.ts || now,
      note: cleanStr(e.note || '', 200)
    })),
    reviews: (base.reviews || []).slice(-KN_DEFAULTS.maxReviews),
    stats: {
      runs: Number(base.stats?.runs) || 0,
      hits: Number(base.stats?.hits) || 0,
      misses: Number(base.stats?.misses) || 0,
      openReviews: Number(base.stats?.openReviews) || 0,
      normalizeFailed: Number(base.stats?.normalizeFailed) || 0,
      lastRunAt: base.stats?.lastRunAt || null,
      lastReviewAt: base.stats?.lastReviewAt || null
    },
    createdAt: base.createdAt || now,
    generator: { kind: 'agent', at: now, pluginVersion: PLUGIN_VERSION, ...(input.reason ? { reason: cleanStr(input.reason, 300) } : {}) }
  }
}

/**
 * problemClass 归一化键：大小写、半角/全角空格一律抹平后再比对。
 * 「股指方向预测」「股指 方向预测」「股指方向预测 」都算同一题（P0-3 的匹配键）。
 */
export function normalizeProblemClassKey(problemClass) {
  return String(problemClass ?? '').toLowerCase().replace(/[\s\u3000]+/g, '')
}

/**
 * 在同一 active 集合里找 problemClass 归一化后相同的条目，按「最新」排序：
 * updatedAt 降序 → version 降序 → id 升序（末位用 id 兜底，保证同秒写入时结果确定）。
 */
export function findActiveByProblemClass(root, problemClass, { excludeId = '' } = {}) {
  const key = normalizeProblemClassKey(problemClass)
  if (!key) return []
  const out = []
  for (const id of listKnowledgeIds(root)) {
    if (excludeId && id === excludeId) continue
    const rec = loadKnowledgeHead(root, id)
    if (!rec || rec.status !== 'active') continue
    if (normalizeProblemClassKey(rec.problemClass) !== key) continue
    out.push(rec)
  }
  out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    || Number(b.version) - Number(a.version)
    || String(a.id).localeCompare(String(b.id)))
  return out
}

// ---------------------------------------------------------------------------
// t31（F10 版本卫生）：内容等价判定 + 版本保留上限 + 同锁重读
// ---------------------------------------------------------------------------

/** 顶层易变字段：每次写入都会变的元数据，不参与"内容是否等价"的判定。 */
const VOLATILE_TOP_KEYS = Object.freeze(['version', 'parentVersion', 'updatedAt', 'createdAt', 'contentHash', 'revertsTo'])
/**
 * 嵌套易变字段。**这是本任务的关键**：buildRecordPartial 每次都会把
 * parameters[].updatedAt / generator.at / evidence[].ts 刷成 now，
 * 只剥顶层五个字段的话，「同一份 body 写两次」永远算不相等，去重逻辑等于没做。
 * reviews[].at / versionBefore / versionAfter 是结算审计元数据，同属易变。
 */
const VOLATILE_META_KEYS = Object.freeze(['at', 'updatedAt', 'ts', 'versionBefore', 'versionAfter'])

function stableStringify(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

/** 规范化内容：剥掉"每次写入必变"的字段，只留语义内容（键序无关）。 */
export function canonicalContent(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null
  const out = {}
  for (const [k, v] of Object.entries(rec)) {
    if (VOLATILE_TOP_KEYS.includes(k)) continue
    out[k] = v
  }
  const strip = (row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row
    const c = { ...row }
    for (const k of VOLATILE_META_KEYS) delete c[k]
    return c
  }
  if (Array.isArray(out.parameters)) out.parameters = out.parameters.map(strip)
  if (Array.isArray(out.reviews)) out.reviews = out.reviews.map(strip)
  if (Array.isArray(out.evidence)) out.evidence = out.evidence.map(strip)
  if (out.generator && typeof out.generator === 'object') out.generator = strip(out.generator)
  return out
}

/** 内容摘要：sha256(canonicalContent) 前 16 位十六进制（落在 contentHash 的 8–16 位规范内）。 */
/**
 * 「未设置」归一：null / undefined / 键不存在，三者对语义都是"没这个值"，哈希前一并剪掉。
 *
 * 为什么必须这么做（本任务实测踩了两次）：
 *   - 内存里新建的 rec 常带 undefined（buildRecordPartial 的可选字段），JSON 落盘后键消失；
 *   - loadKnowledgeHead 又把 confidence/contentHash 等显式补成 null；
 *   于是「同一份语义」在内存、在磁盘、在读回来三种形态下键集不同，摘要全不相等，
 *   去重逻辑看起来写对了、实际一条也命中不了。
 */
function pruneUnset(v) {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map((x) => (pruneUnset(x) === undefined ? null : pruneUnset(x)))
  const out = {}
  for (const [k, x] of Object.entries(v)) {
    const pruned = pruneUnset(x)
    if (pruned !== undefined) out[k] = pruned
  }
  return out
}

export function contentDigest(rec) {
  const canon = canonicalContent(rec)
  if (!canon) return null
  const shape = pruneUnset(canon) || {}
  return createHash('sha256').update(stableStringify(shape)).digest('hex').slice(0, 16)
}

/**
 * 找 rec 内容等价的既有版本。头优先（kind:'head'），其次 versions/ 里的旧版（kind:'history'）。
 * 命中 history 说明"这次写入其实是在回到旧内容"——调用方据此在审计里记 revertsTo。
 */
export function findEquivalentVersion(root, id, rec, { skipVersion = null } = {}) {
  const digest = contentDigest(rec)
  if (!digest) return null
  const head = loadKnowledgeHead(root, id)
  if (head && head.status !== 'deleted' && contentDigest(head) === digest) {
    return { kind: 'head', version: Number(head.version) || null }
  }
  for (const v of listVersions(root, id).slice().reverse()) {
    if (skipVersion != null && Number(v) === Number(skipVersion)) continue
    if (head && Number(head.version) === Number(v)) continue
    try {
      const row = JSON.parse(readFileSync(versionFile(root, id, v), 'utf8'))
      if (contentDigest(row) === digest) return { kind: 'history', version: Number(v) }
    } catch { /* 坏版本文件跳过，不影响判定 */ }
  }
  // t35（F11-R3）：归档里的版本也算「历史」——写回一个已经被上限剪掉的老 body 时，
  // 审计行仍要能记下 revertsTo=<被剪掉的版本号>，否则"回到老内容"这件事在审计里就隐形了。
  for (const file of listArchivedFiles(root, id).slice().reverse()) {
    try {
      const row = JSON.parse(readFileSync(file.path, 'utf8'))
      if (contentDigest(row) === digest) return { kind: 'history', version: file.version, archived: true }
    } catch { /* 坏归档文件跳过 */ }
  }
  return null
}

/** 归档目录（versions 下的子目录，listVersions 不会把它当版本）。 */
function archivedVersionsDir(root, id) { return path.join(knowledgePath(root, id), 'versions', '.archived-versions') }

/**
 * 版本保留上限：**只归档不删盘**。
 *
 * t35（F11-R1 定稿）口径：live === keep **严格等式**，不给任何保护开后门。
 *   - 保留集 = 最新 keep-1 个 + v1（v1 落在窗口内时不重复计数）+ head（head 是最后一个，本来就在窗口内）。
 *   - **不再保护 revertsTo 目标**（早先用 protect 传过"本次写入的回退目标"）：保护它就是给上限留后门，
 *     而且回退不是"保住旧文件"而是"写一个新版本引用旧内容"——被剪掉的旧版本可按审计行 prunedVersions
 *     指针用 listArchivedVersions / restoreKnowledgeVersion 找回（归档可检索，不是丢失）。
 *   - 历史 revertsTo 目标同样不豁免：出了窗口就归档。
 * 返回 { archived, live, limit, protectedCount, protectedReasons }；protectedReasons 只解释「留下的是谁」，
 * 现在只有 v1 / head 两类。重跑幂等：归档目标已存在且内容相同则清掉重复源，内容不同则加后缀保两个。
 */
export function pruneKnowledgeVersions(root, id, { keep = KNOWLEDGE_MAX_VERSIONS_RANGE[2] } = {}) {
  const versions = listVersions(root, id)
  const limit = Math.max(KNOWLEDGE_MAX_VERSIONS_RANGE[0], Math.round(Number(keep) || KNOWLEDGE_MAX_VERSIONS_RANGE[2]))
  const head = loadKnowledgeHead(root, id)
  const headVersion = head && Number.isFinite(Number(head.version)) ? Number(head.version) : null
  const keepSet = new Set(versions.slice(-(limit - 1)))
  const reasons = new Map()
  const mark = (v, why) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return
    keepSet.add(n)
    if (!reasons.has(n)) reasons.set(n, why)
  }
  mark(1, 'v1')
  if (headVersion != null) mark(headVersion, 'head')
  const dir = archivedVersionsDir(root, id)
  const archived = []
  for (const v of versions) {
    if (keepSet.has(v)) continue
    const from = versionFile(root, id, v)
    if (!existsSync(from)) continue
    let to = path.join(dir, `v${v}.json`)
    try {
      mkdirSync(dir, { recursive: true })
      if (existsSync(to)) {
        let same = false
        try { same = readFileSync(from, 'utf8') === readFileSync(to, 'utf8') } catch { same = false }
        if (same) { rmSync(from, { force: true }); archived.push(v); continue }
        to = path.join(dir, `v${v}-${Date.now()}.json`)
      }
      renameSync(from, to)
      archived.push(v)
    } catch { /* 归档失败不影响写入本身 */ }
  }
  const protectedReasons = [...reasons.entries()]
    .filter(([v]) => versions.includes(v))
    .map(([version, why]) => ({ version, why }))
  return { archived, live: versions.length - archived.length, limit, protectedCount: protectedReasons.length, protectedReasons }
}

/** 归档目录里全部版本文件（同号可能因内容不同带 `-<ts>` 后缀），按版本号升序。 */
function listArchivedFiles(root, id) {
  const dir = archivedVersionsDir(root, id)
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  return names
    .map((name) => {
      const m = /^v(\d+)(?:-\d+)?\.json$/.exec(name)
      return m ? { version: Number(m[1]), path: path.join(dir, name), name } : null
    })
    .filter(Boolean)
    .sort((a, b) => a.version - b.version || String(a.name).localeCompare(String(b.name)))
}

/** 归档目录里某版本的候选文件（同版本号可能因内容不同带 `-<ts>` 后缀）。 */
function archivedVersionFiles(root, id, version) {
  return listArchivedFiles(root, id)
    .filter((f) => f.version === Number(version))
    .map((f) => f.path)
}

/** 从归档目录读某版本（读不到返回 null；不删归档文件）。 */
function readArchivedVersion(root, id, version) {
  const files = archivedVersionFiles(root, id, version)
  for (const file of files.slice().reverse()) {
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch { /* 坏文件继续找 */ }
  }
  return null
}

/**
 * t35（F11-R3）：归档版本清单——「只归档不删」这句话的检索出口。
 * 返回 [{ version, bytes, at }]，按版本号升序；同号多份（内容冲突）会出现多条。
 */
export function listArchivedVersions(root, id) {
  const dir = archivedVersionsDir(root, id)
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    const m = /^v(\d+)(?:-\d+)?\.json$/.exec(name)
    if (!m) continue
    const file = path.join(dir, name)
    let bytes = 0
    let at = null
    try {
      const st = statSync(file)
      bytes = st.size
      at = new Date(st.mtimeMs).toISOString()
    } catch { continue }
    out.push({ version: Number(m[1]), bytes, at })
  }
  return out.sort((a, b) => a.version - b.version)
}

/**
 * t35（F11-R3）：把归档里的 vN 读回来，**作为新版本**写回 head（version = 磁盘头 + 1），
 * 审计行 action='restore'、restoredFrom='vN'；**不删归档文件**，也不动被剪掉的历史。
 * 走的是 writeKnowledgeVersion 的同一条写路径（同锁、同重读头、同校验），不另开旁路。
 */
export function restoreKnowledgeVersion(root, id, version, {
  reason = '', sessionId = null, maxVersions = null, actor = 'agent'
} = {}) {
  const v = Number(version)
  if (!Number.isInteger(v) || v < 1) return { ok: false, error: 'E_BAD_REQUEST', message: `version 必须是正整数：${version}` }
  const rec = readArchivedVersion(root, id, v)
  if (!rec) return { ok: false, error: 'E_NOT_FOUND', message: `归档里没有 v${v}（${id}）` }
  const head = loadKnowledgeHead(root, id)
  const baseVersion = head && Number.isFinite(Number(head.version)) ? Number(head.version) : 0
  const target = { ...rec, id, version: baseVersion + 1, parentVersion: baseVersion || null }
  return writeKnowledgeVersion(root, target, {
    action: 'restore', reason: reason || `restore v${v}`, sessionId, actor,
    skipEquivalence: true, restoredFrom: v, maxVersions
  })
}

/**
 * 写一个新版本：versions/vN.json（全量）、knowledge.json（头）、README、索引、审计。
 *
 * t31（F10）新增三件事，都在同一把写锁内完成：
 *   ① 重读磁盘头：本地版本号落后于磁盘时上调（renumbered），避免后提交者用过期快照覆盖；
 *   ② 内容等价即不写盘（unchanged）——重放同一份输入不再凭空升版；
 *   ③ 版本保留上限：超出部分 rename 到 versions/.archived-versions/，审计行带 prunedVersions。
 *
 * t35（F11）三条保证：
 *   1. **等价不升版**：同一 body 再写一次 → { unchanged:true }，零写盘、零审计、版本号不动；
 *   2. **回退留痕**：写回历史内容 → 新版本带 revertsTo=<被引用的版本>，审计行可查；
 *   3. **上限只归档不删**：live === keep（严格等式；v1 必留、head 本来就在窗口内**不给任何版本开后门**，
 *      连本次写入的 revertsTo 目标也不保护），超出部分 rename 进 versions/.archived-versions/，
 *      返回值 pruning.protectedCount / protectedReasons 说明"留下的是谁"（只有 v1 / head 两类）。
 *   找回：listArchivedVersions(root,id) 列清单，restoreKnowledgeVersion(root,id,vN) 读回成新版本；
 *   readKnowledge(root,id,vN) 在 versions/ 里找不到时也会去归档目录取。
 * 一条不保证：**不保证两套冲突 body 自动收敛**。两个写入方各写一套内容时，版本号会按真实内容递增
 * （不再静默覆盖），但"哪一套对"是语义问题，版本层不替你做仲裁——需要收敛请显式写回目标 body
 * （走 revertsTo）或回落一条版本；权重冲突走 upsertKnowledge 的 latest-wins + 审计 diff。
 *
 * @param {{action?:string, reason?:string, sessionId?:string|null, diff?:object|null, actor?:string,
 *          revertsTo?:number|null, restoredFrom?:number|null, maxVersions?:number|null, skipEquivalence?:boolean}} [opts]
 */
export function writeKnowledgeVersion(root, rec, {
  action = 'manual', reason = '', sessionId = null, diff = null, actor = 'agent',
  revertsTo = null, restoredFrom = null, maxVersions = null, skipEquivalence = false
} = {}) {
  const unlock = acquireLock(root, rec.id)
  if (!unlock) return { ok: false, error: 'E_BUSY', message: `条目正被占用：${rec.id}，稍后重试` }
  try {
    // t31（F10）①：同一把锁内重读头。两个写入方各自读到旧头时，后提交者按**磁盘上的真实头**
    // 上调版本号，而不是拿自己那份过期快照覆盖（旧实现会静默丢一次写，且版本号不跳、看不出来）。
    let target = rec
    let renumbered = false
    let revert = revertsTo
    const freshHead = loadKnowledgeHead(root, rec.id)
    if (freshHead && Number(freshHead.version) >= Number(rec.version)) {
      if (!skipEquivalence) {
        const eqHead = findEquivalentVersion(root, rec.id, rec)
        if (eqHead && eqHead.kind === 'head') {
          return { ok: true, unchanged: true, id: rec.id, version: eqHead.version, record: freshHead, indexFile: runtimePaths(root).knowledgeIndexFile }
        }
      }
      target = { ...rec, version: Number(freshHead.version) + 1, parentVersion: Number(freshHead.version) }
      renumbered = true
    }
    if (!skipEquivalence && revert == null) {
      const eq = findEquivalentVersion(root, rec.id, rec, { skipVersion: target.version })
      if (eq && eq.kind === 'history') revert = eq.version
    }
    const errors = validateKnowledge(target)
    if (errors.length) return { ok: false, error: 'E_SCHEMA', message: errors[0].message, errors }
    const dir = knowledgePath(root, rec.id)
    mkdirSync(path.join(dir, 'versions'), { recursive: true })
    const now = nowIso()
    const finalRec = {
      ...target,
      schema: KNOWLEDGE_SCHEMA,
      updatedAt: now,
      reviews: (target.reviews || []).slice(-KN_DEFAULTS.maxReviews),
      evidence: (target.evidence || []).slice(-KN_DEFAULTS.maxEvidence)
    }
    // 注意：**不覆盖** rec.contentHash。auto-knowledge 用 contentHashOf(domain, methodKey, parameters)
    // 写这个字段做"同方法再抽取 → duplicate"的判定；这里若改成整条记录的规范化摘要，
    // 自动抽取的去重就会整体失效（实测 auto-knowledge 用例 A-? 直接红）。
    // 本任务的等价判定走 contentDigest(rec) 现算，不需要落盘字段。
    writeJsonAtomic(versionFile(root, rec.id, finalRec.version), finalRec)
    writeJsonAtomic(headFile(root, rec.id), finalRec)
    writeAtomic(readmeFile(root, rec.id), renderReadme(root, finalRec))
    // t35（F11-R1 定稿）②：版本保留上限——只归档不删盘；只保窗口 + v1 + head，**连本次 revertsTo 目标也不保**
    const keep = maxVersions == null ? resolveKnowledgeMaxVersions(root) : Number(maxVersions)
    // t35：只在超限时才调用；不进 protect 任何东西——保护 revert 目标等于给上限开后门，
    // 而回退是「写新版本引用旧内容」，被归档的旧版本可用 listArchivedVersions / restoreKnowledgeVersion 找回。
    const liveCount = listVersions(root, rec.id).length
    const pruneLimit = Math.max(KNOWLEDGE_MAX_VERSIONS_RANGE[0], Number(keep) || KNOWLEDGE_MAX_VERSIONS_RANGE[2])
    const pruning = liveCount > pruneLimit
      ? pruneKnowledgeVersions(root, rec.id, { keep })
      : null
    const archived = pruning ? pruning.archived : []
    const p = runtimePaths(root)
    const from = target.parentVersion ?? (target.version - 1)
    appendKnowledgeAudit(root, {
      id: rec.id,
      action,
      from,
      to: target.version,
      sessionId,
      reason: truncateChars(reason || '', 300),
      ...(diff ? { diff } : {}),
      ...(revert != null ? { revertsTo: Number(revert) } : {}),
      ...(restoredFrom != null ? { restoredFrom: Number(restoredFrom) } : {}),
      ...(archived.length ? { prunedVersions: archived } : {}),
      weightsAfter: weightsMap(finalRec),
      files: { versions: `v${target.version}.json`, head: 'knowledge.json' },
      actor
    })
    rebuildKnowledgeIndex(root, { quiet: true })
    return {
      ok: true, id: rec.id, version: target.version, record: finalRec, indexFile: p.knowledgeIndexFile,
      ...(renumbered ? { renumbered: true, expectedVersion: Number(rec.version) } : {}),
      ...(revert != null ? { revertsTo: Number(revert) } : {}),
      ...(restoredFrom != null ? { restoredFrom: Number(restoredFrom) } : {}),
      ...(archived.length ? { prunedVersions: archived } : {}),
      ...(pruning ? { pruning: { limit: pruning.limit, live: pruning.live, protectedCount: pruning.protectedCount, protectedReasons: pruning.protectedReasons } } : {})
    }
  } finally { unlock() }
}

/**
 * 创建 / 人工改。**P0-3 语义去重**：未传 id 时先按 problemClass 找同题 active 条目——
 * 命中则升版本（同一个 id，version+1），命中多条则以最新那条为基准、其余标记 superseded；
 * 未命中才按老逻辑生成新 id。显式 id 的行为完全不变（D-01：显式 id 允许新建）。
 * 返回值向后兼容：原有 ok/id/version/record/indexFile 全部保留，另加 mergedFrom/merged。
 * t33（F11）：内容等价 → unchanged 不升版；权重与上一版不同 → 审计行 diff 记 { policy:'latest-wins', weights }，
 * 明确"以最新为准"，不靠堆版本表达冲突（版本层不仲裁冲突 body，见 writeKnowledgeVersion 注释）。
 */
export function upsertKnowledge(root, input = {}) {
  const restore = input.restore === true
  // 出处补链：手动 upsert 以前完全不记 sessionId，导致 audit 里 manual 行的 sessionId 是 null，
  // 「这条方法是在哪个会话里得出的」事后无从追溯（2026-12-17 实测：14 条知识里 13 条零可追溯）。
  // 这里把会话记进 audit 行，并在条目本身一条带 sessionId 的证据都没有时补一条 kind='session' 的
  // 溯源痕迹——注意 kind='session' 不是引文，quote 为空，不会把「有引文」的统计灌水。
  const sessionId = String(input.sessionId || '').trim() || null
  let prev = null
  let id = String(input.id || '').trim()
  let mergedFrom = []
  if (id) {
    prev = loadKnowledgeHead(root, id)
    // D-01（t26/U59）：显式 id 允许新建——显式 id 只是"指定主键"，不等于"必须已存在"。
    if (prev?.status === 'deleted' && !restore) return { ok: false, error: 'E_NOT_FOUND', message: `条目已删除（${id}）；如需恢复请 restore:true` }
    if (!prev && !/^kn-[a-z0-9-]+$/i.test(id)) return { ok: false, error: 'E_BAD_REQUEST', message: `id 必须是 kn-*：${id}` }
  } else {
    if (!String(input.problemClass || '').trim()) return { ok: false, error: 'E_BAD_REQUEST', message: '新建条目必须给 problemClass（或 id）' }
    const matches = findActiveByProblemClass(root, input.problemClass)
    if (matches.length) {
      // 命中：升版本，绝不克隆（旧实现在这里直接 knowledgeId() 造 -2/-3… 副本）
      prev = matches[0]
      id = prev.id
      mergedFrom = matches.slice(1).map((r) => r.id)
    } else {
      id = knowledgeId(root, input.problemClass)
    }
  }
  // 去重合并时，caller 没带新参数就沿用基准条目的参数（旧实现会因 parameters=[] 直接 E_SCHEMA）
  const mergeParams = !input.id && prev && !(Array.isArray(input.parameters) && input.parameters.length)
    ? (prev.parameters || [])
    : input.parameters
  // 2026-12-20 再次分类：显式给了 claimType 但认不出 → 直接拒绝，而不是被规整成空串静默当成「未标注」
  if (input.claimType != null && String(input.claimType).trim() !== '' && normalizeClaimType(input.claimType) === '') {
    const message = `claimType 只能是 ${KNOWLEDGE_CLAIM_TYPES.join('|')}：${String(input.claimType)}`
    return { ok: false, error: 'E_SCHEMA', message, errors: [{ code: 'E_SCHEMA', message }] }
  }
  const partial = buildRecordPartial({ ...input, parameters: mergeParams, domain: input.domain ?? prev?.domain }, prev)
  const rec = {
    ...partial,
    id,
    version: prev ? Number(prev.version) + 1 : 1,
    parentVersion: prev ? Number(prev.version) : null,
    status: 'active'
  }
  if (restore && prev?.status === 'deleted') rec.status = 'active'
  // P0-2：confidence / modelConfidence 是自动抽取算出来的判定，人工改正文不该把它们清零
  // （partial 只重建 body，不带这两个字段）。只有显式给 confidence 时才覆盖。
  const nextConfidence = Number.isFinite(Number(input.confidence))
    ? round4(Number(input.confidence))
    : (prev?.confidence == null ? null : prev.confidence)
  if (nextConfidence != null) rec.confidence = nextConfidence
  if (prev?.modelConfidence != null) rec.modelConfidence = prev.modelConfidence
  const errors = validateKnowledge(rec)
  if (errors.length) return { ok: false, error: 'E_SCHEMA', message: errors[0].message, errors }
  // 只在「整条条目一条会话溯源都没有」时补，避免每次 upsert 都追加一条 → 幂等检查失效、凭空造版本。
  if (sessionId && !(rec.evidence || []).some((e) => e?.sessionId)) {
    rec.evidence = [...(rec.evidence || []), {
      sessionId,
      kind: 'session',
      ts: nowIso(),
      note: '登记于该会话（可追溯，非引文）'
    }].slice(-KN_DEFAULTS.maxEvidence)
  }
  if (rec.normalized && rec.parameters.length >= 2) {
    const norm = normalizeWeights(rec.parameters)
    rec.parameters = norm.params
    if (norm.failed) { rec.stats.normalizeFailed += 1 }
  }
  // t31（F10）：内容与头等价 → 不升版、不写盘（重放同一份输入不再凭空造版本）。
  // 必须放在 normalizeWeights 之后：权重四舍五入的差异会让"同一份输入"看起来不同。
  let revertsTo = null
  if (prev && input.force !== true) {
    const eq = findEquivalentVersion(root, id, rec)
    if (eq && eq.kind === 'head') {
      return {
        ok: true, unchanged: true, id, version: eq.version, record: prev, indexFile: runtimePaths(root).knowledgeIndexFile,
        ...(mergedFrom.length ? { mergedFrom, merged: mergedFrom.length } : {})
      }
    }
    if (eq && eq.kind === 'history') revertsTo = eq.version
  }
  // t33（F11-R3②）：同一 problemClass 的权重冲突走「以最新为准」并把差异落进审计行，
  // 不再靠堆版本表达冲突（旧行为：两套权重交替写入 → 每次一个版本，谁也说不清为什么变）。
  let weightDiff = null
  if (prev) {
    const beforeW = weightsMap(prev)
    const afterW = weightsMap(rec)
    const changed = Object.keys(afterW).filter((k) => Number(beforeW[k]) !== Number(afterW[k]))
    if (changed.length) {
      weightDiff = {
        policy: 'latest-wins',
        weights: Object.fromEntries(changed.map((k) => [k, { before: beforeW[k] ?? null, after: afterW[k] ?? null }]))
      }
    }
  }
  const written = writeKnowledgeVersion(root, rec, {
    action: mergedFrom.length ? 'manual-merge' : 'manual',
    reason: input.reason || '',
    actor: 'agent',
    revertsTo,
    diff: weightDiff,
    sessionId
  })
  if (!written.ok) return written
  // 其余同题克隆行：标记 superseded（版本 +1、文件与 versions/ 全保留、写 audit），不删文件
  const merged = []
  const mergedErrors = []
  for (const otherId of mergedFrom) {
    const other = loadKnowledgeHead(root, otherId)
    if (!other) { mergedErrors.push({ id: otherId, error: 'E_NOT_FOUND', message: '合并时找不到该条目' }); continue }
    if (other.status === 'superseded') { merged.push(otherId); continue }
    const next = { ...other, status: 'superseded', version: Number(other.version) + 1, parentVersion: Number(other.version) }
    const res = writeKnowledgeVersion(root, next, {
      action: 'superseded',
      reason: `并入 ${id}（同 problemClass 去重：${String(other.problemClass || '')}）`,
      actor: 'agent',
      sessionId
    })
    if (res.ok) merged.push(otherId)
    else mergedErrors.push({ id: otherId, error: res.error, message: res.message })
  }
  return {
    ...written,
    mergedFrom: merged,
    ...(mergedFrom.length ? { merged: merged.length, mergedCandidates: mergedFrom.length } : {}),
    ...(mergedErrors.length ? { mergedErrors } : {})
  }
}

// ---------------------------------------------------------------------------
// 复盘：checkpoint / settlement（§4、§7.2）
// ---------------------------------------------------------------------------

export function computeError(metric, predicted, actual, explicitError) {
  if (metric === 'custom') return clamp(Number(explicitError), -1, 1)
  const pn = parseNumber(predicted)
  const an = parseNumber(actual)
  if (metric === 'direction') {
    if (pn == null || an == null) return 1
    const ps = Math.sign(pn)
    const as = Math.sign(an)
    return ps === as ? 0 : 1
  }
  // mae / 数值
  if (pn == null || an == null) return 1
  return clamp((pn - an) / Math.max(Math.abs(an), 1e-9), -1, 1)
}

function parseNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const m = String(v ?? '').replace(/[,\s%]/g, '').match(/[+-]?\d+(?:\.\d+)?/)
  return m ? Number(m[0]) : null
}

export function closeKnowledge(root, input = {}, { maxUpdatesPerDay = KN_DEFAULTS.maxUpdatesPerDay } = {}) {
  const id = String(input.id || '')
  const outcome = String(input.outcome || '')
  if (!['pending', 'settled', 'void', 'degraded'].includes(outcome)) return { ok: false, error: 'E_BAD_REQUEST', message: 'outcome 只能是 pending|settled|void|degraded' }
  // D-07（t26）：锁优先——条目被别的写者占用时，pending/void/degraded 也不得绕过锁写盘。
  if (id && existsSync(path.join(knowledgePath(root, id), '.write.lock'))) {
    return { ok: false, error: 'E_BUSY', message: `条目正被占用：${id}，稍后重试` }
  }
  const prev = loadKnowledgeHead(root, id)
  if (!prev) return { ok: false, error: 'E_NOT_FOUND', message: `未找到知识条目：${id}` }
  if (prev.status === 'deleted') return { ok: false, error: 'E_NOT_FOUND', message: `条目已删除：${id}` }
  if (prev.status === 'frozen' && outcome === 'settled') return { ok: false, error: 'E_FROZEN', message: `条目已冻结待人工复核：${id}` }
  const sessionId = String(input.sessionId || '').trim() || null
  const kind = outcome === 'pending' ? 'checkpoint' : 'settlement'
  // 幂等：同 sessionId + kind 只允许一条
  if (sessionId) {
    const dup = (prev.reviews || []).find((r) => r.sessionId === sessionId && r.kind === kind)
    if (dup) return { ok: true, id, version: prev.version, outcome, idempotent: true }
  }

  const now = nowIso()
  const reviews = [...(prev.reviews || [])]
  const stats = { ...(prev.stats || {}) }

  if (outcome === 'pending') {
    if (input.predicted == null || String(input.predicted).trim() === '') return { ok: false, error: 'E_BAD_REQUEST', message: 'pending 必须给 predicted' }
    reviews.push({
      at: now, kind: 'checkpoint', sessionId,
      predicted: cleanStr(input.predicted, 200),
      metric: input.metric || 'direction',
      weightsBefore: weightsMap(prev),
      outcome: 'pending',
      note: cleanStr(input.note || '', 300)
    })
    stats.openReviews = (Number(stats.openReviews) || 0) + 1
    stats.runs = (Number(stats.runs) || 0) + 1
    stats.lastRunAt = now
    const rec = { ...prev, reviews: reviews.slice(-KN_DEFAULTS.maxReviews), stats, updatedAt: now }
    // pending 不升版：直接写头 + README + 索引，不写 versions/
    writeJsonAtomic(headFile(root, id), rec)
    writeAtomic(readmeFile(root, id), renderReadme(root, rec))
    appendKnowledgeAudit(root, { id, action: 'settle', from: prev.version, to: prev.version, sessionId, reason: 'checkpoint', metric: rec.reviews.at(-1)?.metric })
    rebuildKnowledgeIndex(root, { quiet: true })
    return { ok: true, id, version: prev.version, outcome, openReviews: stats.openReviews }
  }

  // settled / void / degraded
  const metric = input.metric || 'direction'
  if ((outcome === 'settled' || outcome === 'degraded') && (input.actual == null || String(input.actual).trim() === '')) {
    return { ok: false, error: 'E_BAD_REQUEST', message: `${outcome} 必须给 actual` }
  }
  if (metric === 'custom' && outcome === 'settled' && !Number.isFinite(Number(input.error))) {
    return { ok: false, error: 'E_BAD_REQUEST', message: 'metric=custom 时必须给 error（∈[-1,1]）' }
  }
  if (outcome === 'settled' && !String(input.reflection || '').trim()) {
    return { ok: false, error: 'E_BAD_REQUEST', message: 'settled 必须给 reflection' }
  }
  const attribution = (Array.isArray(input.attribution) ? input.attribution : []).map((a) => ({
    key: String(a.key || ''),
    sign: a.sign === -1 ? -1 : 1,
    share: Number.isFinite(Number(a.share)) ? clamp(Number(a.share), 0, 1) : null,
    note: cleanStr(a.note || '', 200)
  }))
  for (const a of attribution) {
    if (!prev.parameters.some((p) => p.key === a.key)) return { ok: false, error: 'E_NOT_FOUND', message: `attribution.key 不存在：${a.key}` }
  }
  const error = computeError(metric, input.predicted, input.actual, input.error)
  const lastCheckpoint = [...(prev.reviews || [])].reverse().find((r) => r.kind === 'checkpoint' && (!sessionId || r.sessionId === sessionId))
  const predicted = input.predicted != null ? cleanStr(input.predicted, 200) : lastCheckpoint?.predicted ?? null

  const review = {
    at: now, kind: 'settlement', sessionId,
    predicted, actual: input.actual != null ? cleanStr(input.actual, 200) : null,
    metric, error: round4(error), attribution: attribution.map((a) => ({ ...a, share: a.share ?? null })),
    reflection: cleanStr(input.reflection || '', 1500),
    nextPrompt: cleanStr(input.nextPrompt || '', 800),
    outcome: outcome === 'settled' ? (error === 0 ? 'hit' : 'miss') : outcome,
    versionBefore: prev.version, versionAfter: prev.version,
    weightsBefore: weightsMap(prev)
  }
  reviews.push(review)
  stats.openReviews = Math.max(0, (Number(stats.openReviews) || 0) - 1)
  stats.lastReviewAt = now

  let rec = { ...prev, reviews: reviews.slice(-KN_DEFAULTS.maxReviews), stats, updatedAt: now }

  if (outcome !== 'settled') {
    review.versionAfter = prev.version
    rec.stats = stats
    writeJsonAtomic(headFile(root, id), rec)
    writeAtomic(readmeFile(root, id), renderReadme(root, rec))
    appendKnowledgeAudit(root, { id, action: 'settle', from: prev.version, to: prev.version, sessionId, reason: `${outcome}: ${review.reflection || ''}`, metric, error: review.error })
    rebuildKnowledgeIndex(root, { quiet: true })
    return { ok: true, id, version: prev.version, outcome, error: review.error, openReviews: stats.openReviews }
  }

  // settled：权重更新（§3.3）
  const day = localDayOf(now)
  // D-04（t26）：单日升版配额只算"真实结算"（hit/miss）；void/degraded 核销不算升版。
  // 日界必须按本地日历日比较：r.at 是 UTC ISO 时间串，东八区 00:00–08:00 时本地日期前缀与 UTC 串对不上，
  // 直接 startsWith(day) 会把当天已结算次数算成 0，单日升版上限在东八区凌晨失效（V35 在凌晨跑会红）。
  const sameDaySettled = (prev.reviews || []).filter((r) => r.kind === 'settlement' && (r.outcome === 'hit' || r.outcome === 'miss') && localDayOf(r.at) === day).length
  if (sameDaySettled >= maxUpdatesPerDay && !input.force) {
    return { ok: false, error: 'E_TOO_MANY_UPDATES', message: `同一条目单日升版已达 ${maxUpdatesPerDay} 次，次日再复盘（或 force:true + reason）` }
  }

  const params = prev.parameters.map((p) => ({ ...p }))
  const before = weightsMap(prev)
  const attributed = attribution.filter((a) => a.key && prev.parameters.some((p) => p.key === a.key))
  const shareSum = attributed.reduce((s, a) => s + (a.share ?? 0), 0)
  for (const a of attributed) {
    if (a.share == null) a.share = attributed.length ? 1 / attributed.length : 0
  }
  if (attributed.length && shareSum > 0 && shareSum !== 1) {
    for (const a of attributed) a.share = a.share / shareSum
  }
  const delta = {}
  let guardFail = false
  for (const a of attributed) {
    const p = params.find((x) => x.key === a.key)
    // D-03（t26/U66）：调权必须真正消费 attribution.sign。
    //  - 参数有明确方向（up/down）时以 direction 为准（与 §3.3 sign(d_i) 定义一致）；
    //  - 参数 direction='both'（或未声明）时方向由本次归因的 sign 决定：sign=-1 即"这次按反向使用"，
    //    因此 sign 会真实改变权重更新方向（同一参数换成 sign=1 时 δ 反号）。
    const fixedDir = p.direction === 'up' ? 1 : p.direction === 'down' ? -1 : 0
    const dir = fixedDir || (a.sign === -1 ? -1 : 1)
    const d = clamp(KN_DEFAULTS.alpha * dir * error * a.share, -KN_DEFAULTS.capDelta, KN_DEFAULTS.capDelta)
    const next = clamp(p.weight * (1 - d), Math.max(Number(p.min), KN_DEFAULTS.floor), 1)
    const clamped = clamp(next, Number(p.min), Number(p.max))
    if (p.weight > 0 && Math.abs(clamped - p.weight) / p.weight > KN_DEFAULTS.capDelta + 1e-9 && !(input.force && input.reason)) { guardFail = true; break }
    delta[p.key] = round4(clamped - p.weight)
    p.weight = round4(clamped)
    p.evidence = [...(p.evidence || []), { sessionId, note: `复盘 ${metric}=${review.error}`, ts: now }].slice(-5)
    p.updatedAt = now
  }
  if (guardFail) return { ok: false, error: 'E_TOO_MANY_UPDATES', message: '单轮变化超过 capDelta=0.25，拒绝（可 force:true + reason）' }

  let bias = Number(prev.bias) || 0
  let normalizeFailed = false
  if (!attributed.length) {
    bias = round4(clamp(bias - KN_DEFAULTS.alpha * error * 0.5, -KN_DEFAULTS.maxBias, KN_DEFAULTS.maxBias))
  }
  let normalizedParams = params
  if (prev.normalized && params.length >= 2) {
    const norm = normalizeWeights(params)
    normalizedParams = norm.params
    if (norm.failed) normalizeFailed = true
  }

  const after = {}
  for (const p of normalizedParams) after[p.key] = round4(p.weight)
  review.versionAfter = prev.version + 1
  review.weightsBefore = before
  review.weightsAfter = after

  // 3 连 miss 无归因 → frozen
  const recentSettled = [...reviews].filter((r) => r.kind === 'settlement').slice(-KN_DEFAULTS.freezeAfterMiss)
  const freeze = recentSettled.length === KN_DEFAULTS.freezeAfterMiss && recentSettled.every((r) => r.outcome === 'miss' && !(r.attribution || []).length)

  const nextPrompt = cleanStr(input.nextPrompt || '', 800)
  const snippet = appendNextPrompt(prev.promptSnippet || '', nextPrompt)

  rec = {
    ...prev,
    version: prev.version + 1,
    parentVersion: prev.version,
    parameters: normalizedParams,
    bias,
    promptSnippet: snippet,
    reviews: reviews.slice(-KN_DEFAULTS.maxReviews),
    stats: {
      ...stats,
      hits: (Number(stats.hits) || 0) + (error === 0 ? 1 : 0),
      misses: (Number(stats.misses) || 0) + (error === 0 ? 0 : 1),
      normalizeFailed: (Number(stats.normalizeFailed) || 0) + (normalizeFailed ? 1 : 0),
      lastRunAt: now
    },
    status: freeze ? 'frozen' : prev.status === 'deleted' ? 'active' : prev.status,
    updatedAt: now
  }
  const result = writeKnowledgeVersion(root, rec, {
    action: 'settle',
    reason: input.reason || review.reflection,
    sessionId,
    diff: delta
  })
  if (!result.ok) return result
  if (normalizeFailed) appendKnowledgeAudit(root, { id, action: 'normalize-skipped', from: prev.version, to: rec.version, reason: '区间太窄，归一化失败' })
  if (freeze) appendKnowledgeAudit(root, { id, action: 'freeze', from: prev.version, to: rec.version, reason: '3 连 miss 无归因' })
  return { ok: true, id, version: rec.version, outcome, error: review.error, weightsBefore: before, weightsAfter: after, delta, frozen: freeze, normalizeFailed }
}

function appendNextPrompt(snippet, nextPrompt) {
  if (!nextPrompt) return snippet
  const head = String(snippet || '').split('\n## 下次改善')[0]
  const section = String(snippet || '').includes('## 下次改善') ? String(snippet).split('\n## 下次改善')[1] : ''
  const lines = section ? section.split('\n').filter((l) => l.trim().startsWith('- ')) : []
  lines.push(`- ${nextPrompt.replace(/\n+/g, ' ')}`)
  return `${head}\n## 下次改善\n${lines.slice(-3).join('\n')}`
}

// ---------------------------------------------------------------------------
// rollback / link / delete
// ---------------------------------------------------------------------------

export function rollbackKnowledge(root, { id, toVersion, reason = '' } = {}) {
  if (!id || !Number.isInteger(Number(toVersion))) return { ok: false, error: 'E_BAD_REQUEST', message: 'id 与 toVersion 必填' }
  if (!String(reason).trim()) return { ok: false, error: 'E_BAD_REQUEST', message: 'reason 必填' }
  const head = loadKnowledgeHead(root, id)
  if (!head) return { ok: false, error: 'E_NOT_FOUND', message: `未找到知识条目：${id}` }
  const file = versionFile(root, id, toVersion)
  if (!existsSync(file)) return { ok: false, error: 'E_NOT_FOUND', message: `未找到版本 v${toVersion}` }
  let base
  try { base = JSON.parse(readFileSync(file, 'utf8')) } catch (err) { return { ok: false, error: 'E_SCHEMA', message: `版本文件损坏：${String(err?.message || err)}` } }
  const rec = {
    ...base,
    id,
    version: head.version + 1,
    parentVersion: head.version,
    // v3.1 §5.4：回滚到 draft 版本时，新头恢复为 draft（旧实现只拷参数不拷 status）
    status: head.status === 'deleted' ? 'active' : (base.status === 'draft' ? 'draft' : head.status),
    updatedAt: nowIso(),
    generator: { kind: 'agent', at: nowIso(), pluginVersion: PLUGIN_VERSION, reason: 'rollback' }
  }
  const result = writeKnowledgeVersion(root, rec, { action: 'rollback', reason, diff: { basedOn: Number(toVersion), from: head.version, to: rec.version } })
  if (!result.ok) return result
  appendKnowledgeAudit(root, { id, action: 'rollback', from: head.version, to: rec.version, basedOn: Number(toVersion), reason })
  return { ok: true, id, version: rec.version, basedOn: Number(toVersion) }
}

export function deleteKnowledge(root, { id, confirm = false, reason = '', manual = false } = {}) {
  if (!confirm) return { ok: false, error: 'E_BAD_REQUEST', message: '删除需要 confirm:true' }
  const head = loadKnowledgeHead(root, id)
  if (!head) return { ok: false, error: 'E_NOT_FOUND', message: `未找到知识条目：${id}` }
  if (head.status === 'deleted') return { ok: true, id, version: head.version, idempotent: true }
  const rec = { ...head, status: 'deleted', version: head.version + 1, parentVersion: head.version, updatedAt: nowIso(), ...(manual ? { forgottenManual: true } : {}) }
  const result = writeKnowledgeVersion(root, rec, { action: 'delete', reason: reason || '软删除' })
  if (!result.ok) return result
  return { ok: true, id, version: rec.version }
}

/**
 * 恢复手动遗忘（status=deleted）的知识。与 rollback 的区别：草稿被遗忘后仍是草稿，
 * 不会因为恢复动作被偷偷升级为 active；只新增一个版本，旧版本全部保留。
 */
export function restoreForgottenKnowledge(root, { id, reason = '', status = null } = {}) {
  const head = loadKnowledgeHead(root, id)
  if (!head) return { ok: false, error: 'E_NOT_FOUND', message: `未找到知识条目：${id}` }
  if (head.status !== 'deleted') return { ok: true, id, version: head.version, status: head.status, idempotent: true }
  let base = head
  if (head.parentVersion && existsSync(versionFile(root, id, head.parentVersion))) {
    try {
      const prev = JSON.parse(readFileSync(versionFile(root, id, head.parentVersion), 'utf8'))
      if (prev && prev.id === id && prev.status !== 'deleted') base = prev
    } catch { /* 父版本坏了就用删除前保留的头内容兜底 */ }
  }
  const previousStatus = status || (base.status === 'draft' ? 'draft' : 'active')
  const rec = {
    ...base,
    id,
    status: previousStatus === 'draft' ? 'draft' : 'active',
    version: head.version + 1,
    parentVersion: head.version,
    updatedAt: nowIso(),
    generator: { kind: 'agent', at: nowIso(), pluginVersion: PLUGIN_VERSION, reason: 'manual-forget-restore' }
  }
  delete rec.forgottenManual
  const result = writeKnowledgeVersion(root, rec, { action: 'restore', reason, diff: { restoredFromDeletion: head.version, from: head.version, to: rec.version }, actor: 'user' })
  if (!result.ok) return result
  appendKnowledgeAudit(root, { id, action: 'restore', from: head.version, to: rec.version, reason })
  return { ok: true, id, version: rec.version, status: rec.status }
}

/**
 * v3.1 §5.2/§5.3：draft → active（确认入库）。
 * 只改状态，不改权重（权重等第一次真实 close 时才被 actual 校准）。
 */
export function confirmKnowledge(root, { id, confirmedBy = 'user', reason = '' } = {}) {
  const head = loadKnowledgeHead(root, id)
  if (!head) return { ok: false, error: 'E_NOT_FOUND', message: `未找到知识条目：${id}` }
  if (head.status !== 'draft') return { ok: false, error: 'E_NOT_DRAFT', message: `条目不是 draft（${head.status}）：${id}` }
  const now = nowIso()
  const rec = {
    ...head,
    status: 'active',
    version: head.version + 1,
    parentVersion: head.version,
    updatedAt: now,
    confidence: head.confidence == null ? null : Number(head.confidence),
    generator: { kind: 'agent', at: now, pluginVersion: PLUGIN_VERSION, reason: 'confirmed' }
  }
  const result = writeKnowledgeVersion(root, rec, { action: 'confirm', reason: reason || 'confirmed', actor: confirmedBy === 'user' ? 'user' : 'agent' })
  if (!result.ok) return result
  appendKnowledgeAudit(root, { id, action: 'confirm', from: 'draft', to: 'active', confirmedBy })
  return { ok: true, id, version: rec.version }
}

/** v3.1 §5.7：拒绝草案——保留 draft（永不注入），记 rejectedAt 供 UI 分组与排障。 */
export function rejectKnowledgeDraft(root, { id, reason = '' } = {}) {
  const head = loadKnowledgeHead(root, id)
  if (!head) return { ok: false, error: 'E_NOT_FOUND', message: `未找到知识条目：${id}` }
  if (head.status !== 'draft') return { ok: false, error: 'E_NOT_DRAFT', message: `条目不是 draft（${head.status}）：${id}` }
  const now = nowIso()
  const rec = {
    ...head,
    version: head.version + 1,
    parentVersion: head.version,
    rejectedAt: now,
    updatedAt: now,
    generator: { kind: 'agent', at: now, pluginVersion: PLUGIN_VERSION, reason: 'draft-rejected' }
  }
  const result = writeKnowledgeVersion(root, rec, { action: 'draft_rejected', reason: reason || 'rejected', actor: 'user' })
  if (!result.ok) return result
  appendKnowledgeAudit(root, { id, action: 'draft_rejected', reason: String(reason || 'rejected').slice(0, 120) })
  return { ok: true, id, version: rec.version, rejectedAt: now }
}

/** 显式归类：只改 manifest.domains（§5.1），可选把 episode 追加进条目 evidence（不升版）。 */
export function linkKnowledge(root, { id, targetEpisodeId, targetDomain, note = '' } = {}) {
  const domain = cleanStr(targetDomain || '', 24)
  const episodeId = cleanStr(targetEpisodeId || '', 64)
  if (!episodeId) return { ok: false, error: 'E_BAD_REQUEST', message: 'targetEpisodeId 必填' }
  const p = runtimePaths(root)
  const rows = readJsonl(p.manifestFile)
  const row = rows.find((r) => r && (r.id === episodeId || r.sessionId === episodeId))
  if (!row) return { ok: false, error: 'E_NOT_FOUND', message: `manifest 中未找到 episode：${episodeId}` }
  const domains = Array.isArray(row.domains) ? [...row.domains] : []
  const add = domain || (id ? loadKnowledgeHead(root, id)?.domain : '')
  if (!add) return { ok: false, error: 'E_BAD_REQUEST', message: 'targetDomain 或 id 必填（用于取 domain）' }
  if (!domains.includes(add) && domains.length < 4) domains.push(add)
  row.domains = domains
  row.bucket = domains.length ? domains : ['unclassified']
  writeJsonlAtomic(p.manifestFile, rows)
  if (id) {
    const head = loadKnowledgeHead(root, id)
    if (head && !(head.evidence || []).some((e) => e.episodeId === episodeId)) {
      const rec = {
        ...head,
        evidence: [...(head.evidence || []), { episodeId, kind: 'archive', ts: nowIso(), note: cleanStr(note, 200) }].slice(-KN_DEFAULTS.maxEvidence),
        updatedAt: nowIso()
      }
      writeJsonAtomic(headFile(root, id), rec)
      writeAtomic(readmeFile(root, id), renderReadme(root, rec))
      appendKnowledgeAudit(root, { id, action: 'link', from: head.version, to: head.version, reason: `episode=${episodeId} domain=${add}` })
      rebuildKnowledgeIndex(root, { quiet: true })
    }
  }
  return { ok: true, id: id || null, episodeId, domains, bucket: row.bucket }
}

// ---------------------------------------------------------------------------
// 检索打分（§6.1；词法，无向量）
// ---------------------------------------------------------------------------

export function scoreKnowledge(queryTokens, row, queryText = '') {
  if (!queryTokens || !queryTokens.size) return { score: 0, matched: false }
  const tokensOf = (text) => new Set(tokenize(text))
  let score = 0
  // 完整触发词/短语命中值 3 分；只共享一个 bigram 的“半边命中”只值 1 分。
  // 旧口径把「咖啡」命中 trigger「咖啡因」当成完整命中，再加包含“咖啡”的提示片段 1 分，
  // 4 分就足以把睡眠卫生知识注入“我喜欢什么咖啡口味”甚至“多喝咖啡能补觉吗”这类问题。
  const triggerScore = (row.triggers || []).reduce((sum, t) => {
    const strength = termStrength(queryTokens, queryText, t)
    return sum + (strength === 2 ? 3 : strength === 1 ? 1 : 0)
  }, 0)
  score += Math.min(triggerScore, 9)
  const titleTokens = tokensOf(row.title || '')
  let titleHit = 0
  for (const t of titleTokens) if (queryTokens.has(t)) titleHit += 1
  score += Math.min(titleHit, 3) * 2
  const paramHits = (row.weights ? Object.keys(row.weights) : []).filter((k) => queryTokens.has(k) || matchSubstring(queryTokens, k)).length
  score += Math.min(paramHits, 2) * 2
  if (row.promptSnippet && matchSubstring(queryTokens, row.promptSnippet)) score += 1
  // taxonomy v2：粗粒度主领域/宽标签只做「已有内容证据」之后的加分，不能单独把整个领域捞出来。
  // 旧库领域很细（一条一类），领域词单独命中尚可当证据；收敛成 8 个宽领域后，「软件工程」这类词
  // 会同时命中几十条，若仍给 3 分就会把仅属同一领域但内容无关的知识注入。故 domain/bonus 门控。
  const contentEvidence = score
  const domainHits = [...new Set([...knowledgeDomainTerms(row.domain), ...(row.domainAliases || [])])].filter((d) => d && matchSubstring(queryTokens, d))
  if (contentEvidence > 0 && domainHits.length) score += 1
  const classHits = [row.problemClass, ...(row.problemClassAliases || [])].filter((d) => d && matchSubstring(queryTokens, d))
  if (classHits.length) score += 2
  const tagHits = (Array.isArray(row.tags) ? row.tags : []).filter((t) => t && (queryTokens.has(String(t).toLowerCase()) || matchSubstring(queryTokens, t))).length
  if (contentEvidence > 0) score += Math.min(tagHits, 2) * 1
  return { score, matched: score >= 3 }
}

function matchSubstring(queryTokens, term) {
  const t = String(term || '').toLowerCase()
  if (!t) return false
  if (queryTokens.has(t)) return true
  for (const q of queryTokens) if (q.length >= 2 && (t.includes(q) || q.includes(t))) return true
  return false
}

/** 2 = 完整触发词（精确 token 或非 ASCII 词在 query 原文中连续出现）；1 = 只共享 ≥2 字的片段。 */
function termStrength(queryTokens, queryText, term) {
  const t = String(term || '').toLowerCase()
  if (!t) return 0
  if (queryTokens.has(t)) return 2
  const raw = String(queryText || '').toLowerCase().replace(/\s+/g, ' ').trim()
  const ascii = /^[a-z0-9][a-z0-9_+.#-]*$/
  if (raw && !ascii.test(t) && raw.includes(t)) return 2
  for (const q of queryTokens) if (q.length >= 2 && (t.includes(q) || q.includes(t))) return 1
  return 0
}

// 供外部（router）复用的摘要
export function knowledgePromptLine(row) {
  const weights = inlineWeightSummary(row.weightSummary)
  const pending = Number(row.openReviews) > 0 ? ` ｜待复盘 ${row.openReviews}` : ''
  return `- [${row.id}] ${row.domain} / ${row.problemClass} ｜v${row.version} ｜方法：${row.summary}${weights ? ` ｜权重：${weights}` : ''}${pending}${row.status === 'frozen' ? ' ｜（已冻结待人工复核）' : ''}`
}

export { weightSummary as _weightSummary, truncateChars }

// ---------------------------------------------------------------------------
// t26（F9 遗忘策略）：归档 / 恢复。归档 = 打标记 + 整目录搬进 knowledge/.archived/，不删盘。
// ---------------------------------------------------------------------------

/** 归档根目录：knowledge/.archived/（KN_ID_RE 天然过滤掉它，listKnowledgeIds 看不到）。 */
export function archivedKnowledgeDir(root) {
  return path.join(runtimePaths(root).knowledgeDir, '.archived')
}

/** 已归档的知识 id 列表（磁盘事实，不看索引）。 */
export function listArchivedKnowledge(root) {
  try {
    return readdirSync(archivedKnowledgeDir(root)).filter((name) => KN_ID_RE.test(name)).sort()
  } catch { return [] }
}

/**
 * 把一条知识归档（幂等）：
 *   1) 先把 status='archived' + decayState 落到头文件 —— 即使后面 rename 失败，目录里留下的
 *      也是「已标记归档」的真相，重跑能接着走；
 *   2) 再整目录 rename 进 knowledge/.archived/<id>（versions/、README.md 原样跟着走，不删任何内容）；
 *   3) 最后重建索引（archived 不进索引 ⇒ 不参与召回、不注入、不进 pinned 排序）。
 */
export function archiveKnowledgeEntry(root, id, { now = nowIso(), decayState = {} } = {}) {
  const head = loadKnowledgeHead(root, id)
  if (!head) return { ok: false, code: 'E_NOT_FOUND', message: `未找到知识条目：${id}` }
  const archivedAt = String(decayState.archivedAt || now)
  if (head.status !== 'archived' || head.decayState?.archivedAt !== archivedAt) {
    const wrote = writeJsonAtomic(headFile(root, id), { ...head, status: 'archived', decayState: { ...decayState, archivedAt } })
    if (wrote && wrote.ok === false) {
      return { ok: false, code: 'E_WRITE_LOST', message: `归档标记写失败：${id}`, detail: { file: headFile(root, id) } }
    }
  }
  const from = knowledgePath(root, id)
  const to = path.join(archivedKnowledgeDir(root), id)
  try {
    mkdirSync(archivedKnowledgeDir(root), { recursive: true })
    if (!existsSync(to)) renameSync(from, to)
  } catch (err) {
    return { ok: false, code: 'E_MOVE_FAILED', message: `归档搬家失败：${id}（${String(err?.message || err)}）` }
  }
  rebuildKnowledgeIndex(root)
  return { ok: true, id, status: 'archived', archivedAt, dir: to }
}

/**
 * 从归档里恢复（幂等）：目录搬回 knowledge/<id>/，status 改回 active。
 * 恢复时刻记进 decayState.restoredAt —— 遗忘判定把它当作一次「人为使用证据」的下限，
 * 否则恢复完下一轮按老时间算又立刻归档一次（来回乒乓）。
 */
export function restoreKnowledgeEntry(root, id, { now = nowIso() } = {}) {
  const from = path.join(archivedKnowledgeDir(root), id)
  if (!existsSync(from)) return { ok: false, code: 'E_NOT_FOUND', message: `未找到已归档条目：${id}` }
  const to = knowledgePath(root, id)
  if (existsSync(to)) return { ok: false, code: 'E_CONFLICT', message: `目标 id 已存在：${id}` }
  try {
    renameSync(from, to)
  } catch (err) {
    return { ok: false, code: 'E_MOVE_FAILED', message: `恢复搬家失败：${id}（${String(err?.message || err)}）` }
  }
  const head = loadKnowledgeHead(root, id)
  if (head) {
    const prevState = head.decayState && typeof head.decayState === 'object' ? head.decayState : {}
    const decayState = { ...prevState, restoredAt: now, decayAt: now, decayFactorApplied: 1 }
    delete decayState.archivedAt
    writeJsonAtomic(headFile(root, id), { ...head, status: 'active', decayState })
  }
  rebuildKnowledgeIndex(root)
  return { ok: true, id, status: 'active', restoredAt: now }
}

/**
 * lib/taxonomy.js — 知识 / 技能的「再次分类」层（2026-12-20，用户授权自主设计）。
 *
 * 定位：知识与技能条目在「领域（domain/problemClass）」与「名称」之外，再挂一层轻量、可过滤的分类：
 *   - 知识（kn）：claimType（这条知识是什么：方法 / 事实 / 参数 / 预测 / 经验） + tags（主题标签）
 *     + method.assumptions（成立前提，供模型判断能不能套用）
 *   - 技能（cap）：tags（固定词表的能力标签） + whenToUse（何时用） + preconditions（前提）
 *
 * 为什么是「标签 + 类型」而不是再建一套目录：
 *   目录要一级归属、会随条目增长互相冲突；标签可多选、可缺省（不阻断写入），检索时只做过滤/加分。
 *   claimType 主要用来降低「幻觉式复用」：待验证的预测 / 经验不应被当成已验证的结论来用。
 *
 * 零依赖（只 import 词法 tokenize），纯函数；被 knowledge.js / capability.js / router.js / tools.js / http.js 共用。
 */

import { tokenize } from './lexical.js'

// ---------------------------------------------------------------------------
// 知识：主张类型
// ---------------------------------------------------------------------------

/** 知识主张类型（写入层用 key，展示层用 label）。 */
export const KNOWLEDGE_CLAIM_TYPES = Object.freeze(['method', 'fact', 'parameter', 'prediction', 'heuristic', 'other'])
export const KNOWLEDGE_CLAIM_LABELS = Object.freeze({
  method: '方法',
  fact: '事实',
  parameter: '参数口径',
  prediction: '预测（待验证）',
  heuristic: '经验法则',
  other: '其他'
})

/** 把 key / 中文 / 大小写变体归到合法 key；认不出返回 ''。 */
export function normalizeClaimType(v) {
  const s = String(v ?? '').trim()
  if (!s) return ''
  const lower = s.toLowerCase()
  if (KNOWLEDGE_CLAIM_TYPES.includes(lower)) return lower
  const direct = Object.keys(KNOWLEDGE_CLAIM_LABELS).find((k) => KNOWLEDGE_CLAIM_LABELS[k] === s)
  if (direct) return direct
  // 宽松别名：用户/模型常写相近的词
  if (/^(方法|方法论|流程|步骤|method)/i.test(s)) return 'method'
  if (/^(事实|结论|陈述|定义|fact|claim)/i.test(s)) return 'fact'
  if (/^(参数|权重|口径|规则|parameter|param)/i.test(s)) return 'parameter'
  if (/^(预测|待验证|待结算|假设|prediction|hypothesis)/i.test(s)) return 'prediction'
  if (/^(经验|启发|经验法则|heuristic|rule-of-thumb)/i.test(s)) return 'heuristic'
  if (/^(其他|其它|other)/i.test(s)) return 'other'
  return ''
}

/**
 * 按条目自身形状推断主张类型（缺省兜底，不覆盖显式给出的 claimType）。
 * 这是「尽力而为的分类」，不是断言——推断结果仍可被人工 upsert 改写。
 */
export function inferClaimType(rec) {
  const r = rec || {}
  const text = `${r.title || ''} ${r.intent || ''} ${r.method?.summary || ''}`
  const open = Number(r.stats?.openReviews ?? r.openReviews) || 0
  if (open > 0 || /预测|预判|待验证|待结算|走势/.test(text)) return 'prediction'
  if ((Array.isArray(r.parameters) && r.parameters.length >= 2) || (r.weights && typeof r.weights === 'object' && Object.keys(r.weights).length >= 2)) return 'parameter'
  if (Array.isArray(r.method?.steps) && r.method.steps.length >= 2) return 'method'
  if (r.method?.summary || r.summary) return 'fact'
  return 'heuristic'
}

export function claimTypeKey(v, rec) {
  return normalizeClaimType(v) || inferClaimType(rec)
}

export function claimTypeLabel(v, rec) {
  const key = claimTypeKey(v, rec)
  return KNOWLEDGE_CLAIM_LABELS[key] || KNOWLEDGE_CLAIM_LABELS.other
}

// ---------------------------------------------------------------------------
// 技能：分类词表
// ---------------------------------------------------------------------------

/** 技能（能力）的候选标签词表。只是建议词表——写入接受任意自定标签（规整后 ≤16 字）。 */
export const SKILL_TAG_VOCAB = Object.freeze([
  '文档处理', '数据与表格', '检索与调研', '代码与开发', '系统与环境', '金融与量化',
  '设计与图表', '记忆与知识', '流程与协作', '通讯与集成', '自动化与定时', '其他'
])

export const SKILL_TAG_ALIASES = Object.freeze({
  word: '文档处理', docx: '文档处理', 文档: '文档处理', 办公文档: '文档处理', ppt: '文档处理',
  excel: '数据与表格', 表格: '数据与表格', 数据: '数据与表格',
  检索: '检索与调研', 搜索: '检索与调研', 调研: '检索与调研',
  代码: '代码与开发', 开发: '代码与开发',
  记忆: '记忆与知识', 知识: '记忆与知识',
  windows: '系统与环境', 系统: '系统与环境',
  量化: '金融与量化', 金融: '金融与量化',
  图表: '设计与图表', 设计: '设计与图表',
  协作: '流程与协作', 流程: '流程与协作',
  自动化: '自动化与定时', 定时: '自动化与定时', 通讯: '通讯与集成', 集成: '通讯与集成'
})

// ---------------------------------------------------------------------------
// 标签规整 / 校验 / 匹配
// ---------------------------------------------------------------------------

export const TAGS_MAX = 8
export const TAG_MAX_LEN = 20
export const SKILL_TAGS_MAX = 6

/** 把数组或分隔字符串规整成去重标签数组（小写、去 #、截断；保留中文）。 */
export function normalizeTags(input, { max = TAGS_MAX, maxLen = TAG_MAX_LEN } = {}) {
  let list
  if (Array.isArray(input)) list = input
  else if (typeof input === 'string') list = input.split(/[\s,，、;；\/|]+/)
  else list = []
  const out = []
  const seen = new Set()
  for (const raw of list) {
    const t = String(raw ?? '').normalize('NFKC').trim().replace(/^#+/, '').replace(/\s+/g, ' ').toLowerCase()
    const clipped = Array.from(t).slice(0, maxLen).join('')
    if (!clipped || seen.has(clipped)) continue
    seen.add(clipped)
    out.push(clipped)
    if (out.length >= max) break
  }
  return out
}

/** 技能标签：先按别名表归到词表，再走通用规整。 */
export function normalizeSkillTags(input, opts = {}) {
  return normalizeTags(input, { max: SKILL_TAGS_MAX, maxLen: 16, ...opts })
    .map((t) => SKILL_TAG_ALIASES[t] || t)
    .filter((t, i, arr) => arr.indexOf(t) === i)
}

/** validateKnowledge 用：校验标签数组形状（不抛，返回错误消息列表）。 */
export function tagErrors(tags, { max = TAGS_MAX, maxLen = TAG_MAX_LEN, field = 'tags' } = {}) {
  const errors = []
  if (tags == null) return errors
  if (!Array.isArray(tags)) return [`${field} 必须是字符串数组`]
  if (tags.length > max) errors.push(`${field} ≤ ${max} 条`)
  for (const t of tags) {
    if (typeof t !== 'string' || !t.trim()) errors.push(`${field} 不能含空值`)
    else if (Array.from(t).length > maxLen) errors.push(`${field} 单项 ≤ ${maxLen} 字：${t}`)
  }
  return errors
}

/** 查询词命中了多少标签（用于命中后渲染，不参与打分）。 */
export function matchedTags(queryTokens, tags) {
  const qs = queryTokens instanceof Set ? queryTokens : new Set(queryTokens || [])
  const out = []
  for (const t of Array.isArray(tags) ? tags : []) {
    const toks = tokenize(t)
    if (toks.some((x) => qs.has(x))) out.push(t)
  }
  return out
}

/**
 * 分类过滤判定（检索层用）：filter 里给了什么就必须满足什么。
 * @param {{domain?:string, problemClass?:string, tag?:string, tags?:string[], claimType?:string}} filter
 * @param {{domain?:string, problemClass?:string, tags?:string[], claimType?:string}} item
 */
export function passesFacetFilter(filter, item) {
  if (!filter || typeof filter !== 'object') return true
  const norm = (s) => String(s ?? '').normalize('NFKC').trim().toLowerCase()
  const it = item || {}
  if (filter.domain && norm(it.domain) !== norm(filter.domain)) return false
  if (filter.problemClass && norm(it.problemClass) !== norm(filter.problemClass)) return false
  if (filter.claimType) {
    // 精确过滤只认条目里存着的 claimType（不现场推断）：旧记录没有该字段就不算命中，
    // 由升级迁移/下次写入补齐，避免「按类型筛」时把推断出来的类型当成真的。
    const want = normalizeClaimType(filter.claimType) || norm(filter.claimType)
    if (want && normalizeClaimType(it.claimType) !== want) return false
  }
  const itemTags = new Set(normalizeTags(it.tags))
  if (filter.tag && !itemTags.has(norm(filter.tag))) return false
  const need = normalizeTags(filter.tags)
  for (const t of need) {
    const alias = SKILL_TAG_ALIASES[t] || t
    if (!itemTags.has(t) && !itemTags.has(alias)) return false
  }
  return true
}

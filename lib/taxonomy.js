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
// 知识：受控的粗粒度「主领域」+ 多值主题标签（2026-12-26，taxonomy v2）
//
// 分面分类（facet analysis）而不是继续长目录树：一条知识只选一个最相关的粗粒度主领域
// 用于浏览；跨领域的主题放进多值 tags；主张类型另由 claimType 表达。主领域固定 8 个
// 实质类 + 其他，不再让抽取器自由起名（旧库 62 个自由域名几乎一条一类，失去导航价值）。
// ---------------------------------------------------------------------------

export const KNOWLEDGE_DOMAIN_SPECS = Object.freeze([
  Object.freeze({ name: '软件工程', aliases: ['代码与开发', '插件工程', '插件开发', '代码开发', '编程', '调试', '测试', '发布', 'dsh 插件开发', 'dsh 插件运维', 'dsh 工程实践', 'dsh 宿主服务注入', 'dsh运维', 'dsh 插件评估', 'dsh 插件策略', '插件运维', '插件发布流程', '插件运维/热更新验证', '插件交互设计', '插件交互/侧栏管理', '插件评估 / dsh-pua', '记忆插件/改名迁移', '记忆插件/技能命名', '记忆插件调试', '记忆插件前端交互', '记忆插件 api 设计', '记忆插件 / 改名迁移', '记忆插件 / 技能命名', '记忆插件 / api 设计'], description: '写代码、改插件、调试、测试与发布' }),
  Object.freeze({ name: '系统与环境', aliases: ['系统环境', '环境配置', '网络与系统', '操作系统', 'windows', 'powershell', 'windows 权限诊断', 'windows 网络扫描实现', '局域网设备发现', '局域网主机发现', '移动端客户端缺陷事实', '移动端下载排障', '移动端远程连接', '静态站点托管 / 临时预览发布', '静态站点托管/临时预览发布'], description: '操作系统、网络、权限、本机环境与设备客户端' }),
  Object.freeze({ name: '记忆与检索', aliases: ['记忆与知识', '知识库', '知识管理', '检索与调研', '检索与召回', '检索/融合排序', '检索增强', '语义检索', '记忆工程', '记忆系统', '记忆系统/规模优化', '知识库工程', '记忆插件运维', '记忆与知识工程'], description: '记忆系统、知识工程、检索排序与召回评测' }),
  Object.freeze({ name: '文档与办公', aliases: ['文档处理', '文档工程', '办公文档', '办公文档/模板化ppt生成', '公文格式规范', 'word 表格文档编辑', '汇报ppt内容边界', 'ppt协作更新', 'markdown 链接与交付', '文档工程 / 扫描件异常页', '文档工程 / 扫描件表格填写', '文档交付 / markdown 链接'], description: 'Word/PPT/公文/扫描件/翻译等文档产物与版式交付' }),
  Object.freeze({ name: '数据与统计', aliases: ['数据与表格', '数据统计', '表格数据处理', '工作数据统计口径', 'excel', 'excel 整理', '数据分析', '文档工程 / excel 整理'], description: '表格、数据分析与统计口径' }),
  Object.freeze({ name: '设计与多媒体', aliases: ['设计与图表', '前端设计', '前端交付验证', '前端交付验证 / 移动端兼容', 'ui 与交互设计', '内容创作', '内容创作 / 照片动画', '视频素材处理', '视频素材处理 / 去水印', '文件处理 / 剪辑交付', '3d 图谱交互', '3d 图谱交互 / 初始视角', '可视化搜索联动', '移动端适配', '图像与视频'], description: '界面/交互/视觉、3D 图谱、图片与音视频' }),
  Object.freeze({ name: '研究与决策', aliases: ['研究与调研', '金融与量化', '金融', '量化', '投资研究', '模型评估', '模型 api 成本', '图片地理定位'], description: '金融量化、模型评估、外部调研与证据决策' }),
  Object.freeze({ name: '流程与协作', aliases: ['流程与协作', '协作与验证方法', '智能体团队配置', 'ai 使用/体验优化', 'ai 使用/性能诊断', '团队协作', '交付流程', '记忆工程/行为边界'], description: '团队协作、工作流程、交付验证与 AI 使用方式' }),
  Object.freeze({ name: '其他', aliases: ['其它', '未分类', 'unclassified', '通用', '杂项'], description: '暂时归不进以上领域的少量条目' })
])

export const KNOWLEDGE_DOMAINS = Object.freeze(KNOWLEDGE_DOMAIN_SPECS.map((x) => x.name))
/** 自动抽取器只允许从这 8 个实质领域里选；「其他」留给人工兜底。 */
export const KNOWLEDGE_AUTO_DOMAINS = Object.freeze(KNOWLEDGE_DOMAINS.filter((x) => x !== '其他'))
const KNOWLEDGE_DOMAIN_ALIASES = new Map()
for (const spec of KNOWLEDGE_DOMAIN_SPECS) {
  KNOWLEDGE_DOMAIN_ALIASES.set(spec.name.toLowerCase(), spec.name)
  for (const a of spec.aliases) KNOWLEDGE_DOMAIN_ALIASES.set(String(a).toLowerCase(), spec.name)
}
/** 每个主领域附一个稳定的宽标签（用于跨领域检索；具体关键词仍交给 triggers/title）。 */
export const KNOWLEDGE_DOMAIN_DEFAULT_TAG = Object.freeze({
  软件工程: '代码与开发', 系统与环境: '系统与环境', 记忆与检索: '记忆与知识', 文档与办公: '文档处理',
  数据与统计: '数据与表格', 设计与多媒体: '设计与图表', 研究与决策: '研究与决策', 流程与协作: '流程与协作', 其他: ''
})

/** 返回主领域的全部默认别名（含规范名），不传/未知返回 []。 */
export function knowledgeDomainTerms(name) {
  const spec = KNOWLEDGE_DOMAIN_SPECS.find((x) => x.name === name)
  return spec ? [spec.name, ...spec.aliases] : (name ? [String(name)] : [])
}

/**
 * 把自由 domain 归到受控主领域。
 * - 精确规范名/别名 → 对应领域；
 * - 认不出且 fallback=false（过滤条件） → ''（不误匹配）；
 * - 认不出且 fallback=true（写入/迁移） → 先按文本线索推断，仍认不出才归「其他」。
 */
export function normalizeKnowledgeDomain(raw, text = '', { fallback = false } = {}) {
  const s = String(raw ?? '').normalize('NFKC').trim()
  if (s) {
    const direct = KNOWLEDGE_DOMAIN_ALIASES.get(s.toLowerCase())
      || KNOWLEDGE_DOMAIN_ALIASES.get(s.replace(/\s+/g, '').toLowerCase())
    if (direct) return direct
  }
  if (!fallback) return ''
  const hay = `${s} ${String(text || '')}`
  if (/记忆|检索|召回|知识库|语义向量|dossier|rubric|embedding|评分卡|分面分类/i.test(hay)) return '记忆与检索'
  if (/文档|docx|word|pptx|\bppt\b|表格填写|扫描件|公文|排版|翻译|markdown/i.test(hay)) return '文档与办公'
  if (/excel|xlsx|统计口径|数据整理|数据分析|表格处理/i.test(hay)) return '数据与统计'
  if (/设计|配色|界面|前端|iphone|safari|视频|动画|3d|三维|图像|图片|多媒体/u.test(hay)) return '设计与多媒体'
  if (/金融|股票|股指|量化|走势|模型评估|调研|研究|成本|定价/i.test(hay)) return '研究与决策'
  if (/windows|powershell|权限|网络|局域网|打印机|arp|ssh|操作系统|环境配置|客户端|远程连接/i.test(hay)) return '系统与环境'
  if (/插件|代码|开发|调试|编译|测试|发布|npm|git|dsh|接口|json|schema|脚本|bug|修复/i.test(hay)) return '软件工程'
  if (/协作|流程|团队|交付|汇报|工作方式|习惯|使用体验|提速/i.test(hay)) return '流程与协作'
  return '其他'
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
  if (filter.domain) {
    const rawWant = norm(filter.domain)
    const want = normalizeKnowledgeDomain(filter.domain)
    const have = normalizeKnowledgeDomain(it.domain)
    if (want) {
      // 新旧写法等价（例如筛选「金融」＝受控领域「研究与决策」）。
      if (have !== want) return false
    } else if (String(it.domain || '').normalize('NFKC').trim().toLowerCase() !== rawWant
      && !(Array.isArray(it.domainAliases) && it.domainAliases.some((a) => norm(a) === rawWant))) return false
  }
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

/**
 * 领域分类与文本卫生（t27 / 2026-12-13 用户要求）。
 *
 * 背景（实测数据）：
 * - 情节标题大量是「The user changed the approval policy…」「Pulling the file…」这类助手私语，
 *   甚至出现标题为「<」；triggers 里混进 pwsh / memory_search / listdir 等工具名与
 *   「测试/脚本/生成」这类无区分度的裸 bigram。
 * - 全部 92 条 manifest 行的 domains=[]、bucket=['unclassified']，等于没有分类。
 *
 * 本模块只做纯函数（无 IO），供 archive / capability / curate 三处复用：
 *   1) classifyDoc：关键词词典打分 → { bucket, domains, keywords }；
 *   2) cleanTitle：把助手散文/截断残句/标记行收拾成人类可读标题；
 *   3) sanitizeTriggers：滤掉工具名/噪声词/截断碎片。
 */

/** 领域词典。顺序即优先级：同分时靠前者胜出。 */
export const DOMAINS = [
  {
    id: 'memory',
    label: '记忆与插件',
    keys: ['记忆', '召回', '记忆库', '长期记忆', '偏好', '归档', '插件', '注入', 'profile', 'bundle',
      'memory', 'recall', 'plugin', 'hook']
  },
  {
    id: 'office',
    label: '办公文档',
    keys: ['word', 'excel', 'pptx', 'ppt', 'docx', 'xlsx', '单元格', '透视表', '幻灯片', '演示',
      '表格', '报表', '文档', '页眉', '工作簿', '公式', 'pivot', 'workbook']
  },
  {
    id: 'dev',
    label: '开发与代码',
    keys: ['代码', '编译', '构建', '单元测试', '跑测试', '报错', '函数', '接口', '仓库', '提交',
      'git', 'commit', '重构', 'bug', '依赖', '脚本', 'npm', 'pnpm', 'node', 'python', 'api',
      'refactor', 'debug']
  },
  {
    id: 'research',
    label: '检索与调研',
    keys: ['搜索', '检索', '调研', '资料', '网页', '链接', '来源', '论文', '文献', '新闻', '抓取',
      '搜索结果', 'wiki', 'web_search']
  },
  {
    id: 'data',
    label: '数据与分析',
    keys: ['数据', '统计', '图表', '指标', '日志', '数据集', 'csv', 'json', '聚合', '趋势', '评测',
      'benchmark', '报表分析']
  },
  {
    id: 'ops',
    label: '系统与环境',
    keys: ['环境变量', '安装', '配置', '权限', '路径', '启动', '进程', 'powershell', '命令行',
      '终端', '沙箱', 'sandbox', 'windows', '端口', '磁盘', '网络', '代理', '证书', '服务',
      '打印', '驱动', '设备', '桌面图标', '图标', '快捷方式', '桌面整理', '整理桌面', '桌面']
  },
  {
    id: 'design',
    label: '设计与图像',
    keys: ['图片', '生图', '绘制', '设计', '配色', '字体', '海报', '插画', 'logo', 'svg', '画布',
      'canvas', '图像', '视觉', 'png', '视频', '剪辑', '剪好', '截取', '字幕', '音频', 'ffmpeg', 'mp4']
  },
  {
    id: 'finance',
    label: '金融与量化',
    keys: ['股票', '股市', '大盘', '指数', '基金', '量化', '行情', '板块', '金融', '财报', '仓位',
      '交易', '股价', '期货', '债券', 'kline']
  },
  {
    id: 'workflow',
    label: '流程与协作',
    keys: ['计划', '任务', '团队', '协作', '流程', '待办', '进度', '汇报', '周报', '会议', '排期',
      '提醒', '定时', '自动化', 'agent', 'subagent', 'workflow']
  }
]

export const DOMAIN_LABEL = new Map(DOMAINS.map((d) => [d.id, d.label]))
export const UNCLASSIFIED = 'unclassified'

/** 工具名：不进 triggers，也不该出现在标题里当主语。 */
const TOOL_PREFIX_RE = /^(?:memory_|dsh_|excel_|word_|office_|kb_|document_|schedule_|artifact_|cua_|job_|acp_|agent_teams_|mcp__|browser_|skill_|subagent_?)/
const TOOL_NAMES = new Set([
  'read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'bash', 'shell', 'ls', 'dir', 'cat',
  'present', 'research', 'weather', 'compress', 'decompress', 'workflow', 'python', 'node',
  'powershell', 'read_image', 'readimage', 'read_file', 'write_file', 'edit_file',
  'listdir', 'list_dir', 'listfiles', 'list_files', 'getfile', 'get_file', 'readfile',
  'writefile', 'editfile', 'apply_patch', 'todo_write', 'ask_user_question'
])

/** triggers 的噪声词：无区分度的裸 bigram / 英文虚词 / 文档结构词。 */
const TRIGGER_NOISE = new Set([
  '测试', '脚本', '生成', '全文', '内容', '文件', '支持', '使用', '执行', '检查', '现在', '之后',
  '目前', '一共', '当前', '数据', '问题', '结果', '需求', '工具', '输出', '输入', '处理', '已有',
  '现在', '下面', '上面', '开始', '结束', '可以', '需要', '应该', '已经', '还是', '没有', '什么',
  '怎么', '一个', '这次', '以及', '并且', '或者', '而且', '不过', '只是', '这样', '那样', '时候',
  '地方', '不是', '就是', '我们', '你们', '这个', '那个', '然后', '因为', '所以', '但是', '如果', '都是',
   '全文', '正文', '概述', '说明', '备注', '两侧', '一起', '直接', '全部', '部分', '一次', '一下',
   '左右', '上下', '横向', '纵向', '中间', '旁边', '开头', '结尾', '段落', '一行', '两列',
  'the', 'and', 'for', 'with', 'this', 'that', 'you', 'are', 'was', 'not', 'have', 'from',
  'will', 'can', 'all', 'but', 'its', 'our', 'has', 'had', 'were', 'been', 'they', 'their',
  'there', 'user', 'assistant', 'tool', 'tools', 'call', 'calls', 'message', 'messages',
  'plugin', 'runtime', 'context', 'system', 'reminder', 'image', 'history', 'format', 'dvr',
  'use', 'used', 'using', 'need', 'needs', 'want', 'should', 'just', 'like', 'then', 'than',
  'png', 'json', 'txt', 'md', 'html', 'file', 'files', 'data', 'okay', 'ok'
])

/** 词边界匹配：英文按整词，中文按子串。 */
function hitCount(haystack, key) {
  if (!key) return 0
  if (/^[a-z0-9_]+$/.test(key)) {
    const re = new RegExp(`(^|[^a-z0-9_])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9_])`, 'g')
    let n = 0
    while (re.exec(haystack)) n++
    return n
  }
  let n = 0
  let at = haystack.indexOf(key)
  while (at !== -1) {
    n++
    at = haystack.indexOf(key, at + key.length)
  }
  return n
}

function asList(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string')
  if (typeof value === 'string') return [value]
  return []
}

/**
 * 关键词词典分类。
 * @param {{title?:string, summary?:string, triggers?:string[], tags?:string[], scope?:string, text?:string, scripts?:string[]}} doc
 * @returns {{bucket:string, domains:string[], keywords:string[], scores:Array<{id:string,score:number}>}}
 */
export function classifyDoc(doc = {}) {
  const parts = [
    doc.title, doc.summary, doc.text, doc.scope,
    ...asList(doc.triggers), ...asList(doc.tags), ...asList(doc.scripts)
  ].filter(Boolean)
  const haystack = parts.join(' ').toLowerCase()
  // 标题/名字是最凝练的意图：同一个关键词命中标题，比在冗长的会话摘要里出现几次更能说明“这条属于哪个领域”。
  const titleHay = [doc.title].filter(Boolean).join(' ').toLowerCase()

  const scores = []
  const matchedByDomain = new Map()
  for (const domain of DOMAINS) {
    let score = 0
    const hits = []
    for (const key of domain.keys) {
      const n = hitCount(haystack, key.toLowerCase())
      if (!n) continue
      score += Math.min(n, 3) + Math.min(hitCount(titleHay, key.toLowerCase()), 2)
      hits.push(key)
    }
    if (score > 0) {
      scores.push({ id: domain.id, score })
      matchedByDomain.set(domain.id, hits)
    }
  }
  if (!scores.length) return { bucket: UNCLASSIFIED, domains: [], keywords: [], scores: [] }

  // tie-break：分数降序，同分按 DOMAINS 声明顺序（scores 已按声明顺序生成，sort 稳定）
  scores.sort((a, b) => b.score - a.score)
  const bucket = scores[0].id
  const domains = scores.filter((s) => s.score === scores[0].score).slice(0, 2).map((s) => s.id)
  const keywords = []
  for (const id of domains) {
    for (const key of matchedByDomain.get(id) || []) {
      if (!keywords.includes(key)) keywords.push(key)
    }
  }
  return { bucket, domains, keywords: keywords.slice(0, 8), scores }
}

/** 分类结果直接贴到记录上（manifest 行 / 能力记录共用口径）。 */
export function domainFields(doc) {
  const { bucket, domains, keywords } = classifyDoc(doc)
  return { domains: domains.length ? domains : [], bucket: domains.length ? domains.slice() : [UNCLASSIFIED], domainKeywords: keywords }
}

const LEAD_MARKER_RE = /^\s*(?:<!--[\s\S]*?-->|\[[^\]]{0,80}\]|<[a-z!/][^>]{0,120}>|#{1,6}[^\S\n]*|>[^\S\n]*)+/i
const LEAD_PUNCT_RE = /^[\s:：,，.。;；|/\\\-—_·、"'“”‘’()（）、]+/
const POLLUTION_RE = /^\s*(?:#{1,6}[^\S\n]|<!--|>|memory recall|记忆召回|命中\s*\d+\s*条|\d+\s*条记忆命中)/i
// 工具/报表快照被整段粘进对话时（"命中 10 条（词法 trigger/title/tag）"、"| 检查 | 结果 |"），
// 它既不是需求也不是结论。只按形状判定：短、带计数或表格行——长文本可能是用户真的在讨论报表。
const REPORT_LINE_RE = /^(?:命中\s*\d+|调用\s*\d+|共\s*\d+\s*(?:条|个|行)|已(?:写入|记录|更新)\s*\d+)|^(?:\s*[|｜].*[|｜]\s*)$/
function looksLikeReportLine(text) {
  const s = String(text || '').trim()
  if (!s || s.length > 90) return false
  if (!REPORT_LINE_RE.test(s)) return false
  // "共 3 个问题需要改" 这种真人句子要放行：报表行必须几乎没有谓语/请求语气
  if (/[你我要把请帮改做写分析]/.test(s)) return false
  return true
}
const PROSE_HEAD_RE = /^(?:the|this|i|i'm|i've|we|we're|you|here|note|ok|okay|let|pulling|reading|checking|wait|also|now|sure|good|great|done|first|next|then|so|but|and|hello|hi|please|that|those|these|it|it's|there|no|yes|hmm|still|actually|both|something|what|why|how)\b/i
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
// 新工具家族的标识形如 snake_case（bcdp_help / ops_bash / list_agents / plugin_manager / web_search…）：
// 与其每次上线新工具再来补前缀，不如按形状识别——纯小写 ASCII 的 snake_case 标识不是话题词。
const SNAKE_IDENT_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/
// 文件名是操作对象不是话题（实测 triggers 混进 probe_tb.txt）。
const FILENAME_RE = /^[\w.\-]+\.(?:txt|md|jsonl?|png|jpe?g|pdf|docx?|xlsx?|pptx?|csv|log|html?|js|mjs|cjs|py|ts|zip|mp4|svg)$/i

function latinWordCount(text) {
  return (String(text).match(/[A-Za-z][A-Za-z'’-]*/g) || []).length
}

/**
 * 标题清洗：去标记行/引导标点，切句，截断，丢掉助手散文与残句。
 * @returns {string} 空串表示不可用，调用方自行兜底
 */
export function cleanTitle(title, { maxChars = 36 } = {}) {
  let s = String(title || '')
  // 压掉换行/多个空格，避免标题里出现折叠后的双空格
  s = s.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (!s) return ''

  // 先按原样判一次：表格行以 "|" 开头，剥标点后就认不出来了
  if (looksLikeReportLine(s)) return ''

  let prev = ''
  while (prev !== s) {
    prev = s
    s = s
      .replace(LEAD_MARKER_RE, '')
      // 引用/上传文件名常带 @"…" / @中文 前缀：先丢掉 @ 再让标点规则剥引号
      .replace(/^@(?=[\s"'“”‘’]|[\u3400-\u4dbf\u4e00-\u9fff]|[^\s/]*\s)/, '')
      .replace(LEAD_PUNCT_RE, '')
      .trim()
  }
  if (!s) return ''

  // 整段粘进来的工具报表快照不是标题（实测草稿标题落成 "命中 10 条（词法 trigger/title/tag）"）
  if (looksLikeReportLine(s)) return ''

  // 上传落盘路径/工作目录前缀不该当标题（实测出现 "@C:\\Users\\…\\dsh-upload-xxx.docx 把这个表格…"）
  s = s
    .replace(/^@?(?:[A-Za-z]:[\\/]|\/)[^\s]*\s+/, '')
    .replace(/^@[\w.-]+\/[\w.\-/]*\s+/, '')
    .trim()
  if (!s) return ''

  // 首句
  const firstClause = s.split(/[。！？；!?;]/)[0].trim()
  if (firstClause) s = firstClause

  // 纯英文但词数很多 = 助手散文（"The user changed the approval policy…"）
  if (!CJK_RE.test(s)) {
    if (latinWordCount(s) >= 6 || PROSE_HEAD_RE.test(s) || /…|\.\.\.$/.test(s)) {
      return ''
    }
  } else {
    // 中文只剩 1–2 个字、其余是长英文句 = 混排残句（"给 more than a guess, likely because"）
    const cjkChars = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length
    if (cjkChars <= 2 && latinWordCount(s) >= 4) return ''
    // 中英混排时，若开头是英文散文且后面才出现中文，取第一条中文短语
    const m = s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff][^\s]{2,}/)
    const leadLatin = (s.match(/^[A-Za-z][A-Za-z'’,.\s]*/) || [''])[0]
    if (LatinProse(leadLatin) && m) s = m[0]
  }

  // 引号在标题里从无信息量（实测 "…2.pdf" 会留一个孤引号），连中间的一并去掉
  s = s.replace(/[…\.]+$/, '').replace(/["“”]/g, '').replace(/^['‘’]+|['‘’]+$/g, '').trim()
  if (!s) return ''
  // 只剩标点/单个符号（实测出现标题 "<"）
  if (!/[\u3400-\u4dbf\u4e00-\u9fffA-Za-z0-9]/.test(s)) return ''
  if (s.length > maxChars) {
    // 按字截断但不留半截英文词/半截括号
    s = s.slice(0, maxChars).replace(/[\s(（\[【,:，;；、.。]+$/, '')
  }
  return s
}

/**
 * 这段文本本身是插件注入块/助手过程话术，不能拿来做标题（实测历史里存下过
 * "## 记忆召回 · dsh-memory-spark 命中 N 条…" 这种整块召回提示）。
 */
export function looksPolluted(text) {
  const s = String(text || '').trim()
  if (!s) return false
  if (POLLUTION_RE.test(s)) return true
  if (looksLikeReportLine(s)) return true
  return /dsh-memory-(?:spark|lite):recall|记忆召回 · dsh-memory|记忆召回｜/.test(s)
}

function LatinProse(text) {
  const t = String(text || '').trim()
  if (!t) return false
  return latinWordCount(t) >= 4 || PROSE_HEAD_RE.test(t)
}

/** 单条 trigger 是否该丢。 */
function isNoiseTrigger(token, maxChars = 24) {
  if (!token || token.length < 2 || token.length > maxChars) return true
  if (/[.…]$/.test(token)) return true // 截断碎片：the ap… / 两侧…
  if (/^\d+$/.test(token)) return true
  if (!/[a-z0-9\u3400-\u4dbf\u4e00-\u9fff]/.test(token)) return true
  if (TOOL_NAMES.has(token)) return true
  if (TOOL_PREFIX_RE.test(token)) return true
  if (SNAKE_IDENT_RE.test(token)) return true
  if (FILENAME_RE.test(token)) return true
  if (TRIGGER_NOISE.has(token)) return true
  // 纯英文且是常见文件后缀/单词碎片
  if (/^[a-z]{1,2}$/.test(token) && !/[+.#]/.test(token)) return true
  return false
}

/**
 * triggers 卫生：小写、去截断碎片、去工具名与虚词、去重、限量。
 * @param {string[]} list
 */
export function sanitizeTriggers(list, { limit = 14, maxChars = 24 } = {}) {
  const out = []
  const seen = new Set()
  for (const raw of asList(list)) {
    const token = String(raw).toLowerCase().trim().replace(/\s+/g, ' ')
    if (!token) continue
    if (seen.has(token) || isNoiseTrigger(token, maxChars)) continue
    seen.add(token)
    out.push(token)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 从标题提取「人可读」的触发短语（2026-12-21，EP/话题修复）。
 *
 * 旧 titleWords/pickTriggers 会按停用字锯开实词，并把长中文段切成滑窗 bigram，
 * 于是「将知识放入记忆中」变成「将知/识放/放入/入记」；正文高频 bigram 更会把
 * 「人说/忆插/人工智」这类跨词残片写进概览。这里改为：
 * - 只在标点处分句；每个分句原样保留为触发短语，不在中文词内部下刀；
 * - 独立的英文/产品名照样保留（如 word / Skill / dsh-prime-memory）；
 * - 标题因长度上限被截断时，丢掉最后一个不完整分句（前面的完整分句仍保留）；
 * - 「未命名会话」「话题 N」这类占位标题不产生触发词。
 *
 * 存储可读短语不会削弱召回：lexical.tokenize 仍会把短语切成检索用的词元，且
 * rawTriggerHits 对纯中文整段做原文兜底。此处只改变「存什么给人看」，不改检索粒度。
 */
export function readableTriggerPhrases(text, { maxChars = 36 } = {}) {
  let raw = String(text || '').trim().toLowerCase()
  if (!raw) return []
  const out = []
  const seen = new Set()
  const add = (value, allowAscii = false) => {
    const phrase = String(value || '').trim().replace(/\s+/g, ' ')
    if (!phrase || seen.has(phrase)) return
    if (!allowAscii && !/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(phrase)) return
    const chars = [...phrase].length
    if (chars < 2 || chars > maxChars) return
    seen.add(phrase)
    out.push(phrase)
  }
  if (raw === '未命名会话' || /^话题\s*\d+$/.test(raw)) return out
  // 旧标题可能在 Markdown 加粗标记中间被截断（按我的推荐做了：**上限从）：
  // 未闭合的强调片段本身就是残句，直接不参与触发词；完整成对的 ** 由下面按标点剥掉。
  if (((raw.match(/\*\*/g) || []).length % 2) === 1) raw = raw.slice(0, raw.lastIndexOf('**')).trim()

  const ellipsisCut = /(?:…|\.{3,})$/.test(raw)
  const terminalPunct = /[。！？!?；;]$/.test(raw)
  // cleanTitle(maxChars=36) 截断时不加省略号；truncateChars(话题28) 会加「…」。两种都要识别。
  const lengthCut = !ellipsisCut && !terminalPunct && [...raw].length >= maxChars
  const cut = ellipsisCut || lengthCut
  const stripCutAsciiTail = (value) => cut ? value.replace(/[a-z0-9_+.#-]+$/, '').trim() : value
  // 英文/产品名单独保留；纯数字、IP、版本号日期不作为话题词。
  // 标题在英文单词中间被截断（…wor / …color l）时，末尾残缺 token 必须丢掉，不能存成 wor/l。
  const asciiSource = stripCutAsciiTail(raw.replace(/(?:…|\.{3,})$/, '').trim())
  for (const word of asciiSource.match(/[a-z0-9][a-z0-9_+.#-]+/g) || []) {
    if (word.length >= 2 && /[a-z]/.test(word)) add(word, true)
  }
  let s = stripCutAsciiTail(raw.replace(/(?:…|\.{3,})$/, '').trim())
  if ((ellipsisCut || lengthCut) && /[，,、]/.test(s)) {
    const parts = s.split(/[，,、]/)
    // 只丢被截断的末句；没有分句锚点（整句截断）时保留正文，它仍是可读的话而不是伪词。
    s = parts.slice(0, -1).join('，')
  }
  for (const piece of s.split(/[，,。；;：:、!?！？\/\\|｜·()（）\[\]【】《》<>“”"'`~～*#@]+/)) {
    const phrase = piece.trim()
    if (!phrase) continue
    // 纯英文片段已由上面的产品名规则处理；中英混排分句整段保留。
    if (!/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(phrase)) continue
    add(phrase)
  }
  return out
}

/** 领域标签也进 triggers，让「办公/金融/记忆」这类粗搜能命中。 */
export function domainTriggerTokens(domains, keywords, { limit = 4 } = {}) {
  const out = []
  for (const key of [...asList(keywords), ...asList(domains).map((id) => DOMAIN_LABEL.get(id) || '')]) {
    if (!key) continue
    const token = String(key).toLowerCase().trim()
    if (isNoiseTrigger(token)) continue
    out.push(token)
  }
  return out.slice(0, limit)
}

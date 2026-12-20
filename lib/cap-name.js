import path from 'node:path'

// 技能名（能力名）可读性规则。
// 用户看到的「技能」列表直接展示这份名字：名字必须让人不看脚本就知道能拿它干什么。
// 原则（2026-12-16 整理）：
//   1) 技能名是「动作 + 对象」的可读中文任务名（如「生成公司新闻稿Word文档」），不超过 24 字；
//   2) 不能是裸泛化词（生成 / 导出 / 测试）、整句请求（请帮我…）、口语或路径；
//   3) 存量名字已经是人写好的可读名时，展示层必须原样尊重，不能再用脚本名把它盖回去。
const TOKEN_MAP = {
  inspect: '检查',
  check: '检查',
  verify: '校验',
  test: '测试',
  reset: '重置',
  build: '生成',
  make: '生成',
  create: '创建',
  gen: '生成',
  generate: '生成',
  dump: '导出',
  export: '导出',
  download: '下载',
  upload: '上传',
  import: '导入',
  fetch: '抓取',
  crawl: '爬取',
  parse: '解析',
  scan: '扫描',
  probe: '探测',
  net: '网络',
  network: '网络',
  news: '新闻',
  doc: '文档',
  docs: '文档',
  docx: '文档',
  document: '文档',
  gongwen: '公文',
  word: 'Word',
  excel: '表格',
  pdf: 'PDF',
  ppt: '演示文稿',
  slide: '幻灯片',
  image: '图片',
  img: '图片',
  photo: '图片',
  screenshot: '截图',
  shot: '截图',
  desktop: '桌面',
  arrange: '整理',
  organize: '整理',
  clean: '清理',
  icon: '图标',
  icons: '图标',
  printer: '打印机',
  print: '打印',
  file: '文件',
  dir: '目录',
  folder: '目录',
  data: '数据',
  query: '查询',
  search: '搜索',
  render: '渲染',
  convert: '转换',
  merge: '合并',
  split: '拆分',
  template: '模板',
  format: '格式化',
  tracker: '追踪表',
  mail: '邮件',
  email: '邮件',
  table: '表格',
  sheet: '表格',
  chart: '图表',
  report: '报告',
  summary: '汇总',
  wechat: '微信',
  csv: 'CSV',
  json: 'JSON',
  zip: '压缩包',
  backup: '备份',
  install: '安装',
  update: '更新',
  deploy: '部署',
  login: '登录',
  log: '日志',
  monitor: '监控',
  sync: '同步',
  run: '执行',
  script: '脚本'
}

export const CAPABILITY_NAME_MAX_CHARS = 24
const MIN_CHARS = 4

// 单独出现说明不了「做什么」的空话；允许它们出现在更完整的名字里（如「生成…」）。
const GENERIC_NAMES = new Set([
  '测试', '生成', '导出', '导出文档', '导出文件', '整理', '处理', '修改', '创建', '分析', '执行', '操作',
  '任务', '能力', '技能', '工具', '脚本', '文档', '文件', '未命名', '未命名能力', '未命名技能', '未命名任务',
  '继续', '好的', '谢谢', '完成', '运行', '检查', '查看', '上传', '下载', '删除', '保存', '转换', '格式化',
  '总结', '搜索', '查询', '截图', '扫描', '清理', '压缩', '安装', '配置', '迁移', '记账', '按我的推荐做了',
  '新建', '无题', '草稿', '临时', '文件处理', '文档处理', '数据处理', '内容处理', '管理工作', '日常工作',
  '杂项', '其他', '默认', '默认技能', '生成文档', '导出文档',
  // v3.16：会话标题兜底名（没名字的会话直接拿标题当技能名）不是任务名，必须重命名。
  '未命名会话', '未命名会话标题', '新会话', '新对话', '会话', '对话'
])

// 请求句 / 口语开头：是用户说的话，不是任务名。
const REQUEST_START_RE = /^(?:请(?:你)?(?:帮我|帮忙|协助我|给我|为我)?|麻烦(?:你)?|帮我|帮忙|协助我|给我|为我|替我|你能|能否|能不能|可以(?:帮我|帮忙)?|我想|我要|我需要)/
const CONVERSATIONAL_START_RE = /^(?:那|这|然后|刚才|你|我|他|她|它|咱们|我们|还是|就是|嗯|哦|好的|行吧|好吧|是的|对的|不客气|谢谢|把|将|给|向|对|在|从)/
const SENTENCE_PUNCT_RE = /[。！？!?；;，,\r\n]/

// ── v3.16：任务名「泛化」——名字要能跨文档复用，不能带文档里的具体位置/编号 ──────────
// 反例（真实事故）：`" 调整：1、将第七章节的所有表格标识编号改为表`：
//   ① 开头是引号（会话标题里的引用）+ ② 「1、」是列表序号，
//   ③ 「第七章节 / 表6-1」是**这一份文档**里的位置，换一份文档就毫无意义，
//   ④ 「改为…」是整句请求的尾巴。全剥掉才是可复用的任务名。
const TASK_VERBS = [
  '调整', '修改', '优化', '统一', '重排', '更新', '生成', '整理', '转换', '填写', '导出', '汇总',
  '替换', '删除', '检查', '修复', '排版', '补全', '翻译', '总结', '分析', '迁移', '清理', '合并',
  '拆分', '重命名', '编号', '校对', '提取', '绘制', '创建', '编写', '制作', '改写', '比对', '统计',
  '格式化', '补齐', '修复', '校准', '批注'
]
const LEAD_QUOTE_RE = /^[\s"'“”‘’「」『』【】〔〕([［]+/
const TAIL_QUOTE_RE = /[\s"'“”‘’「」『』【】〔〕)\]］]+$/
const ENUM_PREFIX_RE = /^\s*(?:\d{1,2}\s*[、.．)）]|[（(]\s*\d{1,2}\s*[)）]|[一二三四五六七八九十]{1,3}\s*[、.．])\s*/
const DOC_REF_RES = [
  /第[一二三四五六七八九十百零〇\d]+\s*(?:章节|章|节|条|款|篇|部分|部)/g,
  /附[录件表]\s*[A-Za-z一二三四五六七八九十\d]*/g,
  /[表图册]\s*\d{1,3}(?:\s*[-－—~～]\s*\d{1,3})?/g,
  /页[码眉脚]/g
]
const REQUEST_TAIL_RE = /(?:改为|改成|换为|换成|变成|调整为|设置为|设为|修改为).*$/
const FILLER_RE = /(?:所有|全部|每一?个?|这个|那个|该份?|其所有)/g

function stripDocSpecific(s) {
  let out = String(s || '')
  for (const re of DOC_REF_RES) out = out.replace(re, ' ')
  return out
}

/**
 * 把「整句请求 / 带文档位置的原话」压成可复用的任务名（动作 + 对象）。
 * 返回 '' 表示压不出像样的任务名（调用方走脚本注释或占位名）。
 */
export function generalizeTaskName(text) {
  let s = String(text || '').trim()
  if (!s) return ''
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/@[^\s，。；]+/g, ' ')
  s = s.replace(/[^\s，。；]+\.(?:docx?|xlsx?|pptx?|pdf|png|jpe?g|gif|zip|py|ps1|js|mjs|md|txt)\b/gi, ' ')
  // ② 列表序号（可能叠在引号里，先去引号）
  s = s.replace(LEAD_QUOTE_RE, '')
  // 请求句开头（请帮我 / 麻烦你 / 我想…）与「生成一个」里的量词都不是任务名的一部分。
  s = s.replace(REQUEST_START_RE, '').trim()
  s = s.replace(/(生成|制作|写|整理|创建|做|改|修改|翻译|总结|分析|导出|下载|提取|转换|处理|检查|填写|补全|绘制)一(?:个|份|张|套|段|篇|次|下)/g, '$1')
  for (let i = 0; i < 3; i++) s = s.replace(ENUM_PREFIX_RE, '')
  // ① 开头动词 + 冒号：`调整：…` → 动词单独留着，后面当对象
  let verb = ''
  const vm = s.match(new RegExp(`^(${TASK_VERBS.join('|')})\\s*[:：]\\s*`))
  if (vm) { verb = vm[1]; s = s.slice(vm[0].length) }
  // 动词后面可能又跟一段序号/介词（`调整：1、将…`），要反复剥，顺序才对。
  for (let i = 0; i < 3; i++) {
    s = s.replace(ENUM_PREFIX_RE, '').replace(/^(?:将|把|给|对|在|从|向)\s*/, '')
  }
  // ④ 请求尾巴「改为…」以及后面的一切
  s = s.split(REQUEST_TAIL_RE)[0]
  // ③ 文档位置/编号
  s = stripDocSpecific(s)
  s = s.replace(/(?:的|其)/g, ' ')
  s = s.replace(FILLER_RE, '')
  s = s.split(/[，。；;!?！？\n]/)[0]
  s = normalizeSpacing(s)
  s = s.replace(/\s+/g, '').replace(/[。.!！;；,，、:：]+$/g, '').trim()
  if (!s) return ''
  // 对象本身已经是「动词+对象」时不再重复加词
  const startsWithVerb = TASK_VERBS.some((v) => s.startsWith(v))
  const out = verb && !startsWithVerb ? `${verb}${s}` : s
  const clipped = clipSmart(out)
  return clipped && isReadableCapabilityName(clipped) ? clipped : ''
}

function normalizeSpacing(text) {
  return String(text || '')
    .replace(/([\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[A-Za-z0-9])/g, '$1')
    .replace(/([A-Za-z0-9])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 校验一个名字是否是可读的技能名。
 * @returns {{ok: boolean, reason: string}}
 */
export function validateCapabilityName(name) {
  const raw = String(name ?? '').trim()
  if (!raw) return { ok: false, reason: '技能名称为空' }
  const chars = Array.from(raw)
  if (chars.length < MIN_CHARS) return { ok: false, reason: `技能名称太短（至少 ${MIN_CHARS} 个字），请写成「动作 + 对象」` }
  if (chars.length > CAPABILITY_NAME_MAX_CHARS) return { ok: false, reason: `技能名称太长（最多 ${CAPABILITY_NAME_MAX_CHARS} 个字）` }
  if (!/[\u3400-\u4dbf\u4e00-\u9fa5]/.test(raw)) return { ok: false, reason: '请用中文写明这个技能是做什么的' }
  if (SENTENCE_PUNCT_RE.test(raw)) return { ok: false, reason: '技能名称应是短语而不是整句话，不要带逗号/句号/问号' }
  // v3.16：引号/序号/文档位置/「改为…」是原话残渣，不是可复用的任务名。
  if (LEAD_QUOTE_RE.test(raw) || TAIL_QUOTE_RE.test(raw) && /["'“”「」『』]/.test(raw)) return { ok: false, reason: '技能名称不要带引号，直接写任务名' }
  if (/^\s*(?:\d{1,2}\s*[、.．)）]|[（(]\s*\d{1,2}\s*[)）])/.test(raw) || /\s\d{1,2}\s*[、.．]\s*/.test(raw)) return { ok: false, reason: '技能名称里不要留「1、」「（2）」这类列表序号' }
  if (DOC_REF_RES.some((re) => new RegExp(re.source).test(raw))) return { ok: false, reason: '技能名称不要写「第七章」「表6-1」这种只在这一份文档里成立的位置，换成能跨文档复用的说法（如「调整表格编号」）' }
  if (/[:：]/.test(raw) && REQUEST_TAIL_RE.test(raw)) return { ok: false, reason: '技能名称应是短语，不要把「改为…」这样的整句请求当名字' }
  if (/[\\/]|^@|https?:|[\u0000-\u001f]/i.test(raw)) return { ok: false, reason: '技能名称里不要放路径、链接或控制字符' }
  if (REQUEST_START_RE.test(raw) || CONVERSATIONAL_START_RE.test(raw)) return { ok: false, reason: '技能名称应是任务名，不要以「请/帮我/那/然后…」等口语开头' }
  if (/(?:了|吗|呢|吧|呀|啊|啦|哈|谢谢)$/.test(raw)) return { ok: false, reason: '技能名称不要用请求句或口语结尾（了/吗/呢…）' }
  if (/(?:我的|你的|这个|那个|一下|帮我|请你)/.test(raw)) return { ok: false, reason: '技能名称里不要留「我的/这个/一下」这类对话指代' }
  if (/^未命名/.test(raw)) return { ok: false, reason: '这是会话标题兜底名，请写成「动作 + 对象」' }
  const parts = raw.split(/[·、+]/).map((s) => s.trim().replace(/[（(].*$/, '')).filter(Boolean)
  if (!parts.length || parts.every((p) => GENERIC_NAMES.has(p))) return { ok: false, reason: '名称太泛，请写明具体对象（例如「生成公司新闻稿Word文档」）' }
  return { ok: true, reason: '' }
}

export function isReadableCapabilityName(name) {
  return validateCapabilityName(name).ok
}

/**
 * 展示层取名字的唯一入口：已保存的名字只要可读就原样展示（尊重人工/整理后的命名结果），
 * 只有存量脏名（整句请求、路径、裸泛化词…）才尝试从脚本重新推导可读名。
 */
export function preferredCapabilityName(storedName, scripts, fallback = '') {
  const stored = String(storedName || '').trim()
  if (isReadableCapabilityName(stored)) return stored
  const derived = refineCapabilityName(scripts, fallback || stored)
  if (derived) return derived
  // v3.16：推不出新名时，至少把存量脏名里的引号/序号/文档位置剥掉，别把原话原样端给用户。
  const repaired = generalizeTaskName(stored) || generalizeTaskName(fallback)
  if (repaired) return repaired
  return stored || '未命名技能'
}

function tokensOf(base) {
  return String(base || '')
    .replace(/\.[^.]+$/, '')
    // t27：先拆 camelCase（dashScope → dash scope），否则整串匹配不上词表
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9\u4e00-\u9fa5]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase())
    .map((t) => t.replace(/\d+$/, ''))
    .filter((t) => t.length > 1 && !/^v?\d+$/.test(t))
}

function labelOf(base) {
  const mapped = tokensOf(base).map((t) => TOKEN_MAP[t]).filter(Boolean)
  const out = []
  for (const p of mapped) if (out[out.length - 1] !== p) out.push(p)
  return out.join('')
}

/** 仅取词表映射标签（短词），供检索触发词索引使用；技能显示名请用 refineCapabilityName 并做可读性校验。 */
export function capabilityLabelOf(base) {
  return labelOf(path.basename(String(base || '')))
}

/** 旧 fallback 用的「干净标题」：去掉 @文件 引用后取第一子句。保留给非可读名的降级路径。 */
export function cleanFallbackTitle(text) {
  return normalizeSpacing(String(text || '')
    .replace(/@[^\s，。；]+/g, ' ')
    .replace(/[^\s，。；]+\.(?:docx?|xlsx?|pptx?|pdf|png|jpe?g|gif|zip|py|ps1|js|mjs|md|txt)\b/gi, ' ')
    .split(/[，。；;:：!?！？\n]/)[0]
    .trim())
}

function clipSmart(text, max = CAPABILITY_NAME_MAX_CHARS) {
  const s = String(text || '').trim()
  const chars = Array.from(s)
  if (chars.length <= max) return s
  const cut = chars.slice(0, max).join('')
  const m = cut.match(/^.*(?:[、，,；;：: ]|的|并|和|与)/)
  let out = m && Array.from(m[0]).length >= Math.floor(max * 0.6) ? m[0] : cut
  out = out.replace(/[、，,；;：:\s]*(?:的|并|和|与)?\s*$/, '').trim()
  return out
}

// ── 从脚本头部注释读取「这个脚本是干嘛的」──────────────────────────────────
function commentText(rawLine) {
  const t = String(rawLine || '').trim()
  if (!t) return null
  if (t.startsWith('#!')) return ''
  if (/^\/\//.test(t)) return t.replace(/^\/\/+\s?/, '').trim()
  if (/^\/\*/.test(t)) return t.replace(/^\/\*+\s?/, '').replace(/\*\/\s*$/, '').trim()
  if (/^\*(?:\/|\s|$)/.test(t)) return t.replace(/^\*+\/?\s?/, '').replace(/\*\/\s*$/, '').trim()
  if (/^<!--/.test(t)) return t.replace(/^<!--\s?/, '').replace(/-->\s*$/, '').trim()
  if (/^<#/.test(t)) return t.replace(/^<#\s?/, '').replace(/#>\s*$/, '').trim()
  if (/^#/.test(t) && !/^#[A-Za-z_]\w*\s*[=(:]/.test(t)) return t.replace(/^#+\s?/, '').trim()
  return null
}

function leadingDocLines(content) {
  const lines = String(content || '').split(/\r?\n/)
  const doc = []
  let started = false
  for (let i = 0; i < lines.length && i < 120; i++) {
    const t = lines[i].trim()
    if (!t) { if (started && doc.length) doc.push(''); continue }
    const c = commentText(lines[i])
    if (c === null) {
      if (started) break
      if (/^#!|^#.*coding/.test(t)) continue
      break
    }
    started = true
    if (c) doc.push(c)
  }
  return doc
}

function leadingDocstring(content) {
  const lines = String(content || '').split(/\r?\n/)
  let i = 0
  while (i < lines.length && /^\s*(?:#!.*|#.*coding.*|)$/.test(lines[i])) i++
  if (i >= lines.length) return []
  const m = lines[i].match(/^\s*("""|''')\s*(.*)$/)
  if (!m) return []
  const quote = m[1]
  const out = []
  if (m[2].includes(quote)) {
    const head = m[2].slice(0, m[2].indexOf(quote)).trim()
    if (head) out.push(head)
    return out
  }
  if (m[2]) out.push(m[2])
  for (i += 1; i < lines.length && i < 120; i++) {
    const idx = lines[i].indexOf(quote)
    if (idx >= 0) { const head = lines[i].slice(0, idx).trim(); if (head) out.push(head); break }
    out.push(lines[i].trim())
  }
  return out.filter(Boolean)
}

const DOC_SKIP_RE = /^(?:@|copyright|license|author|created|date|updated|version|usage|example|用法|示例|用法示例|参数|输出|返回|依赖|变更记录|更新记录|todo\b|fixme\b)/i
const DOC_HEADINGS = new Set(['说明', '注意', '核心规则', '规则', '用法', '示例', '参数', '返回值', '步骤', '流程', '备注', '背景', '目的', '功能', '作者', '日期', '版本', '依赖', '变更记录', '更新记录', '入口', '导出', '目录'])

function docTitleFromLine(line) {
  let s = String(line || '').trim()
  if (!s) return ''
  s = s.replace(/^#+\s*/, '').replace(/^\*+|\*+$/g, '').trim()
  s = s.replace(/^【[^】]{1,16}】\s*/, '').trim()
  if (!s || DOC_SKIP_RE.test(s)) return ''
  // 「用途：把 X 整理成 Y」这类带标签的注释：标签只是引导词，后面的才是用途说明。
  s = s.replace(/^(?:用途|目的|功能|作用|说明|简介|标题)\s*[:：]\s*/, '').trim()
  if (!s) return ''
  // `lib/x.js — 说明` / `x.py - 说明` 这种「文件名前缀 + 说明」的头部
  const stripped = s.replace(/^(?:[A-Za-z]:)?[\w./\\-]*[\w-]\.(?:[A-Za-z0-9]{1,6})\s*(?:[—–\-:：]|--)\s*/, '').trim()
  if (stripped) s = stripped
  if (DOC_SKIP_RE.test(s)) return ''
  if (/^[<([{]/.test(s)) return ''
  // 只取冒号/括号/破折号之前的标题部分
  s = s.split(/(?:[：:（(]|——|\s[—–\-]\s)/)[0].trim()
  s = s.replace(/[\s。.!！;；,，、:：]+$/g, '')
  s = normalizeSpacing(s)
  if (!s || DOC_HEADINGS.has(s)) return ''
  if (!/[\u3400-\u4dbf\u4e00-\u9fa5]/.test(s)) return ''
  if (/[。！？!?；;]/.test(s)) return ''
  return s
}

function purposeTitlesOf(scripts) {
  const titles = []
  for (const s of scripts) {
    const content = typeof s === 'string' ? '' : String(s?.content || '')
    if (!content) continue
    let title = ''
    for (const line of leadingDocLines(content)) {
      const t = docTitleFromLine(line)
      if (t && !GENERIC_NAMES.has(t)) { title = t; break }
    }
    if (!title) {
      for (const line of leadingDocstring(content)) {
        const t = docTitleFromLine(line)
        if (t && !GENERIC_NAMES.has(t)) { title = t; break }
      }
    }
    if (title && !titles.includes(title)) titles.push(title)
    if (titles.length >= 3) break
  }
  return titles
}

function composePurposeName(titles) {
  const clipped = []
  for (const t of titles) {
    const c = clipSmart(t)
    if (c && isReadableCapabilityName(c) && !clipped.includes(c)) clipped.push(c)
    if (clipped.length >= 3) break
  }
  if (!clipped.length) return ''
  if (clipped.length === 1) return clipped[0]
  for (const sep of ['、', '·']) {
    for (let n = Math.min(clipped.length, 3); n >= 2; n--) {
      const joined = clipped.slice(0, n).join(sep)
      if (Array.from(joined).length <= CAPABILITY_NAME_MAX_CHARS && isReadableCapabilityName(joined)) return joined
    }
  }
  return clipped[0]
}

/** 从用户请求/会话标题里提炼短任务名；提炼不出可读名就返回 ''（绝不硬塞整句）。 */
export function readableNameFromProse(text) {
  let s = String(text || '').trim()
  if (!s) return ''
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/@[^\s，。；]+/g, ' ')
  s = s.replace(/[^\s，。；]+\.(?:docx?|xlsx?|pptx?|pdf|png|jpe?g|gif|zip|py|ps1|js|mjs|md|txt)\b/gi, ' ')
  s = s.split(/[，。；;!?！？\n]/)[0].replace(/\s+/g, ' ').trim()
  if (!s) return ''
  s = s.replace(/^(?:用户)?(?:需求|目标|任务|结果|求助|请求)[:：]\s*/, '').trim()
  s = s.replace(REQUEST_START_RE, '').trim()
  s = s.replace(/(生成|制作|写|整理|创建|做|改|修改|翻译|总结|分析|导出|下载|提取|转换|处理|检查|填写|补全|绘制|生成)一(?:个|份|张|套|段|篇|次|下)/g, '$1')
  s = s.replace(/(?:一下|一点|一些)$/g, '')
  s = s.replace(/(?:了|吗|呢|吧|呀|啊|啦|哈)$/g, '')
  s = normalizeSpacing(s).replace(/[\s。.!！;；,，、:：]+$/g, '')
  if (!s) return ''
  const candidate = clipSmart(s)
  if (candidate && isReadableCapabilityName(candidate)) return candidate
  // v3.16：原话里夹带「第X章/表N/改为…」时上面那步会被判不可读，这里再压一次成任务名。
  return generalizeTaskName(s)
}

/**
 * 推导可读技能名。scripts 可传字符串或 { name, content } / { origin: { path } }。
 * 优先级：① 脚本头部注释写明的用途（最贴近「这个技能能干嘛」）→ ② 脚本名词表映射 →
 * ③ 请求原文/标题提炼的短任务名。推不出可读名时返回 ''（调用方决定占位名）。
 */
export function refineCapabilityName(scripts, fallback = '', need = '') {
  const list = (Array.isArray(scripts) ? scripts : [])
  const names = list
    .map((s) => (typeof s === 'string' ? s : String(s?.name || s?.storedAs || s?.origin?.path || '')))
    .filter(Boolean)

  // ① 脚本头部文档注释：例如「生成公司内部新闻稿 Word 文档」「重置 SAR 测试追踪表」。
  const byDoc = composePurposeName(purposeTitlesOf(list))
  if (byDoc) return byDoc

  // ② 脚本名词表映射（旧口径，t54）：只在得到可读名时采用。
  const labels = []
  for (const name of names) {
    const label = labelOf(path.basename(name))
    if (label && !labels.includes(label)) labels.push(label)
  }
  const kept = labels.filter((label) => !labels.some((other) => other !== label && other.includes(label)))
  const byTokens = kept.slice(0, 2).join('·')
  if (byTokens && isReadableCapabilityName(byTokens)) return byTokens

  // ③ 用户需求原文 → 标题。fallback 只接受干净且可读的候选，不再把整段散文塞进名字。
  for (const source of [need, fallback]) {
    const cand = readableNameFromProse(source)
    if (cand) return cand
  }
  return ''
}

/**
 * lib/capability-extract.js — 从会话事件提取"能力"（v2 §3，A1–A8）
 *
 * 只认 tool/call 的 write / edit / apply_patch；不解析自然语言。
 * 所有写盘名与内容都过护栏：白名单扩展名、basename、字符白名单、脱敏、大小上限。
 */
import { createHash } from 'node:crypto'
import path from 'node:path'
import { isInjectedMessage, messageText, redactSecrets, sanitizeText, stripControlKeepLayout, truncateChars } from './protocol.js'
import { tokenFrequency } from './lexical.js'
import { splitSegments } from './lexical-stopwords.js'
import { sanitizeTriggers, classifyDoc, domainTriggerTokens, domainFields } from './classify.js'
import { refineCapabilityName, capabilityLabelOf, generalizeTaskName } from './cap-name.js'

export const LIMITS = {
  maxScriptBytes: 64 * 1024,
  maxTotalScriptBytes: 1024 * 1024,
  maxScriptsPerCapability: 24,
  maxCapabilities: 500,
  descriptionChars: 400,
  excerptChars: 200,
  // v3.11：12 个触发词让「日志」「导出」这类泛词都能命中，能力列表被无意召回顶掉；收到 8
  triggersMax: 8
}

/**
 * v3.11 密度门槛（治「抽得太多太碎」）：
 * 旧行为是「会话里写过脚本 → 整簇收进能力库」，于是 `_tmp-names.mjs`（457B）、
 * `_repro/.mjs` 三连、`inspect2..5.py` 这类一次性探针全变成「能力」，
 * 16 条里一半是残渣，召回时还会顶掉真正的方法与偏好。
 * 现在按三层筛：单脚本字节下限 → 迭代件/探针命名剔除（同族只留最大那份）→ 整簇总字节下限。
 */
export const DENSITY = Object.freeze({
  minScriptBytes: 1024,
  minGroupBytes: 2048,
  maxScriptsPerCapability: 6
})

// 探针/一次性件：stem 去掉前导下划线、再去掉末尾编号（scan3→scan、repair17→repair）后**整体**命中即剔除。
// 刻意用整体匹配而不是前缀：`check_printer.ps1` / `inspect_doc.py` / `dump_docx.py` 是干活的工具，不能误杀。
const SCRATCH_STEM = /^(?:tmp|temp|preview|repro|probe|diag|dbg|debug|scan|repair|finalize|inspect|dump|check|list|verify)$/i

/** 脚本「族名」：去掉末尾的 -2 / _3 / 4 这类迭代后缀，用来只保留同族里最完整的那份。 */
export function scriptFamily(filePath) {
  const base = String(path.basename(String(filePath || '').replace(/\\/g, '/')) || '')
  const ext = path.extname(base)
  const stem = base.slice(0, base.length - ext.length)
  // 只把「带分隔符的副本编号」认成同族（fix_spacing-2 / cells_now_3 / 报告 (2)）：
  // `mod2.mjs` / `mod3.mjs` 是并列模块，裸数字不能当副本戳，否则整个脚本集会被折成 1 个。
  return `${stem.replace(/(?:[-_ ]\d+|\(\d+\))+$/, '')}${ext}`.toLowerCase()
}

/** 一次性探针判定：命名命中或字节数 < 下限（小脚本多是「跑一下看看」，不是可复用能力）。 */
export function isScratchScript(script) {
  const file = String(script?.origin?.path || script?.name || '')
  const base = path.basename(file.replace(/\\/g, '/'))
  const stem = base.slice(0, base.length - path.extname(base).length).replace(/^_+/, '')
  const stemBase = stem.replace(/(?:[-_. ]?\d+)+$/, '')
  // `_tmp-names.mjs` 这类「tmp 打头 + 修饰词」也算探针（但 `tmp` 之外的词不做前缀判定）
  if (/^(?:tmp|temp)(?:[-_. ]|$)/i.test(stemBase)) return true
  if (SCRATCH_STEM.test(stemBase)) return true
  const bytes = Number(script?.bytes)
  return Number.isFinite(bytes) && bytes > 0 && bytes < DENSITY.minScriptBytes
}

/**
 * 一簇脚本 → 可入库的脚本清单（确定性，无模型）：
 * 1) 剔除探针/过小；2) 同族只留字节最大者；3) 按字节降序截到 maxScriptsPerCapability。
 */
export function selectDenseScripts(scripts) {
  const list = (Array.isArray(scripts) ? scripts : []).filter((s) => s && !isScratchScript(s))
  const byFamily = new Map()
  for (const s of list) {
    const fam = scriptFamily(s.origin?.path || s.name)
    const prev = byFamily.get(fam)
    if (!prev || Number(s.bytes) > Number(prev.bytes)) byFamily.set(fam, s)
  }
  return [...byFamily.values()]
    .sort((a, b) => Number(b.bytes) - Number(a.bytes))
    .slice(0, DENSITY.maxScriptsPerCapability)
}

/** 簇密度：能不能构成一条「能力」（总字节低于下限视为一次性杂活）。 */
export function groupDensity(scripts) {
  const list = Array.isArray(scripts) ? scripts : []
  const bytes = list.reduce((n, s) => n + (Number(s?.bytes) || 0), 0)
  return { count: list.length, bytes, dense: list.length > 0 && bytes >= DENSITY.minGroupBytes }
}

export const ALLOWED_EXT = new Set([
  '.ps1', '.psm1', '.js', '.mjs', '.cjs', '.ts', '.sh', '.bash', '.bat', '.cmd',
  '.py', '.rb', '.lua', '.sql', '.json'
])

export const DENY_GLOBS = ['node_modules', '.git', 'dist']

const LANG = {
  '.ps1': 'powershell', '.psm1': 'powershell', '.js': 'js', '.mjs': 'js', '.cjs': 'js',
  '.ts': 'ts', '.sh': 'sh', '.bash': 'sh', '.bat': 'bat', '.cmd': 'bat',
  '.py': 'py', '.rb': 'rb', '.lua': 'lua', '.sql': 'sql', '.json': 'json'
}

const SCRIPT_TOOLS = new Set(['write', 'edit', 'multi_edit', 'apply_patch'])

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/** 扩展名/二进制/目录护栏（A2）。 */
export function isScriptCandidate(filePath, content) {
  const name = String(filePath || '')
  const ext = path.extname(name).toLowerCase()
  if (!ext || !ALLOWED_EXT.has(ext)) return { ok: false, reason: 'ext' }
  const norm = name.replace(/\\/g, '/')
  if (DENY_GLOBS.some((g) => norm.includes(`/${g}/`) || norm.startsWith(`${g}/`))) return { ok: false, reason: 'deny-glob' }
  if (typeof content !== 'string' || content.includes('\u0000')) return { ok: false, reason: 'binary' }
  if (ext === '.json') {
    try { JSON.parse(content) } catch { return { ok: false, reason: 'json-parse' } }
    if (Buffer.byteLength(content, 'utf8') > 16 * 1024) return { ok: false, reason: 'too-large' }
  }
  return { ok: true, ext }
}

/** A5：存储名安全化 + 重名加后缀。 */
export function safeScriptName(filePath, used = new Set()) {
  const raw = path.basename(String(filePath || '').replace(/\\/g, '/'))
  const cleaned = raw.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_').replace(/^\.+/, '').slice(0, 80) || 'script.txt'
  let name = cleaned
  let i = 2
  while (used.has(name.toLowerCase())) {
    const ext = path.extname(cleaned)
    const base = cleaned.slice(0, cleaned.length - ext.length)
    name = `${base}-${i}${ext}`
    i++
  }
  used.add(name.toLowerCase())
  return name
}

/** A4：apply_patch 解析（按块切分；`*** Add File:` 取正文、`*** Update File:` 计 hunks）。 */
export function parsePatchBlocks(input) {
  const text = String(input || '')
  const re = /^\*\*\* Add File:\s*(.+)$/gm
  const out = []
  let match
  while ((match = re.exec(text))) {
    const start = match.index + match[0].length
    const rest = text.slice(start)
    const end = rest.search(/^\*\*\* (?:Add|Update|Delete|Move|End)/m)
    const body = (end === -1 ? rest : rest.slice(0, end)).replace(/^\r?\n/, '')
    const files = body.split(/\r?\n/).map((l) => (l.startsWith('+') ? l.slice(1) : l))
    out.push({ file: match[1].trim(), content: files.join('\n') })
  }
  const updated = []
  const reU = /^\*\*\* Update File:\s*(.+)$/gm
  let m2
  while ((m2 = reU.exec(text))) {
    const start = m2.index + m2[0].length
    const rest = text.slice(start)
    const end = rest.search(/^\*\*\* (?:Add|Update|Delete|Move|End)/m)
    const body = end === -1 ? rest : rest.slice(0, end)
    updated.push({ file: m2[1].trim(), hunks: (body.match(/^@@/gm) || []).length })
  }
  const deleted = [...text.matchAll(/^\*\*\* Delete File:\s*(.+)$/gm)].map((m) => m[1].trim())
  const moved = [...text.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)].map((m) => m[1].trim())
  return { added: out, updated, deleted, moved }
}

/** 规格里的调用名（§4/§11 的 parsePatch）。 */
export const parsePatch = parsePatchBlocks

/** A1–A8：把一个会话的事件集转成脚本候选 + patch 记录 + 跳过项。 */
export function extractFromEvents(events, { sessionId = '' } = {}) {
  const scripts = []
  const patches = []
  const skipped = []
  const diagnostics = []
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'tool/call') continue
    const name = event.data?.name
    if (!SCRIPT_TOOLS.has(name)) continue
    const turn = event.data?.turn ?? 0
    const step = event.data?.step ?? 0
    const args = parseArgs(event.data?.arguments)
    if (!args) { diagnostics.push({ seq: event.seq, reason: 'bad-arguments' }); continue }
    if (name === 'write') {
      const file = args.file_path
      const content = args.content
      const check = isScriptCandidate(file, content)
      if (!check.ok) { skipped.push({ path: String(file || ''), reason: check.reason, bytes: typeof content === 'string' ? Buffer.byteLength(content) : 0 }); continue }
      const bytes = Buffer.byteLength(content, 'utf8')
      if (bytes > LIMITS.maxScriptBytes) { skipped.push({ path: file, reason: 'too-large', bytes }); continue }
      const redacted = redactSecrets(content)
      // V2-02：脚本正文保留换行/缩进（只去控制符），不折叠空白
      const stored = stripControlKeepLayout(redacted, 10_000_000)
      scripts.push({
        origin: { tool: name, path: String(file), sessionId, turn, step },
        content: stored,
        redacted: redacted !== content,
        bytes: Buffer.byteLength(stored, 'utf8'), sha256: sha256(stored), lang: LANG[check.ext] || 'text'
      })
      continue
    }
    if (name === 'edit' || name === 'multi_edit') {
      patches.push({
        path: String(args.file_path || ''),
        tool: name,
        hunks: 1,
        excerpt: truncateChars(redactSecrets(String(args.new_string || '')), LIMITS.excerptChars)
      })
      continue
    }
    if (name === 'apply_patch') {
      const parsed = parsePatchBlocks(args.input)
      for (const add of parsed.added) {
        const check = isScriptCandidate(add.file, add.content)
        if (!check.ok) { skipped.push({ path: add.file, reason: check.reason, bytes: Buffer.byteLength(add.content) }); continue }
        const bytes = Buffer.byteLength(add.content, 'utf8')
        if (bytes > LIMITS.maxScriptBytes) { skipped.push({ path: add.file, reason: 'too-large', bytes }); continue }
        const redacted = redactSecrets(add.content)
        const stored = stripControlKeepLayout(redacted, 10_000_000)
        scripts.push({
          origin: { tool: 'apply_patch', path: add.file, sessionId, turn, step },
          content: stored,
          redacted: redacted !== add.content,
          bytes: Buffer.byteLength(stored, 'utf8'), sha256: sha256(stored), lang: LANG[check.ext] || 'text'
        })
      }
      for (const upd of parsed.updated) {
        patches.push({ path: upd.file, tool: 'apply_patch', hunks: upd.hunks, excerpt: '' })
      }
      for (const del of parsed.deleted) patches.push({ path: del, tool: 'apply_patch', hunks: 0, excerpt: 'delete' })
      for (const mv of parsed.moved) patches.push({ path: mv, tool: 'apply_patch', hunks: 0, excerpt: 'move' })
    }
  }
  return { scripts, patches, skipped, diagnostics }
}

/** 会话内聚类（§3.3）：候选 ≥4 且目录 ≥2 → 按目录最多 3 组。 */
export function clusterScripts(scripts) {
  if (!scripts.length) return []
  const dirs = new Set(scripts.map((s) => path.dirname(String(s.origin?.path || '')).toLowerCase()))
  if (scripts.length < 4 || dirs.size < 2) return [{ scripts, key: '' }]
  const groups = new Map()
  for (const s of scripts) {
    const dir = path.dirname(String(s.origin?.path || '')).toLowerCase()
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir).push(s)
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
  const top = sorted.slice(0, 3)
  const tail = sorted.slice(3)
  if (tail.length) top[0][1].push(...tail.flatMap(([, list]) => list))
  return top.map(([dir, list]) => ({ scripts: list, key: dir }))
}

/** 规则摘要（§3.4，零模型零网络）。 */
export function summarizeCapability({ group, features, title, sessionId }) {
  const names = group.scripts.map((s) => path.basename(String(s.origin?.path || '')))
  const firstUser = (features.userTexts || []).find((t) => String(t).trim()) || ''
  // t54 → 2026-12 可读性：技能名是给人看的任务名，不再是词表拼接/整段标题。
  // 传入完整脚本对象（带头部注释里的用途说明），并把用户原始需求作为最后一级依据；
  // 推不出可读名才落到占位「未命名技能」，等人/工具用 memory_capability rename 补名。
  const derivedName = refineCapabilityName(group.scripts, title || '', firstUser || title || '')
  // v3.16：会话标题常是用户原话（`" 调整：1、将第七章节…` 这种），带着文档内位置与请求尾巴。
  // refine 推不出名字时，先把标题/首条需求泛化成「动作+对象」，仍然不行才落占位名。
  const name = derivedName || generalizeTaskName(title || '') || generalizeTaskName(firstUser || '') || '未命名技能'
  const lastAssistant = (features.assistantTexts || [])[features.assistantTexts.length - 1] || ''
  const parts = []
  if (firstUser) parts.push(`需求：${truncateChars(redactSecrets(String(firstUser)), 200)}`)
  if (lastAssistant) parts.push(`结果：${truncateChars(redactSecrets(String(lastAssistant)), 220)}`)
  parts.push(`实现：${group.scripts.length} 个脚本（${names.slice(0, 5).join('、')}）`)
  if ((features.toolNames || []).length) parts.push(`工具：${features.toolNames.slice(0, 6).join('/')}`)
  if (features.turns) parts.push(`轮次：${features.turns}`)
  const description = truncateChars(parts.join('；'), LIMITS.descriptionChars)
  // V2-11：能力 triggers 必须是字符串数组（索引/检索/投影都按字符串用）。
  // t27：来源收窄为「能力名 / 脚本名 ↔ 词表标签 / 领域关键词」，再用 sanitizeTriggers
  // 滤掉工具名、截断碎片与虚词。旧实现对 name+description+路径做 tokenFrequency，
  // 于是 triggers 里出现 "fulltextdocx/转化为/ai/内容表格" 这类路径与散文碎片。
  const cls = classifyDoc({ title: name, summary: description, scripts: names })
  const triggers = sanitizeTriggers([
    ...tokenizeAllLite(name),
    ...names.flatMap((n) => tokenizeAllLite(path.basename(String(n))).concat(labelTokensOf(n))),
    ...domainTriggerTokens(cls.domains, cls.keywords),
    ...hotUserTokens(firstUser)
  ], { limit: LIMITS.triggersMax })
  const howToUse = group.scripts.map((s) => {
    const file = s.storedName || path.basename(String(s.origin?.path || ''))
    const ext = path.extname(file).toLowerCase()
    if (ext === '.ps1' || ext === '.psm1') return `powershell -File ${file}`
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return `node ${file}`
    if (ext === '.py') return `python ${file}`
    if (ext === '.sh' || ext === '.bash') return `bash ${file}`
    if (ext === '.bat' || ext === '.cmd') return `${file}`
    return `${file}`
  }).join('  ／  ')
  return { name, description, triggers, howToUse, scripts: group.scripts, sessionId, ...domainFields({ title: name, summary: description, triggers, scripts: names }) }
}

/**
 * 按新口径**重新生成**能力 triggers / 领域（不沿用存量）。
 * 整理存量数据时用它：旧实现把路径与散文碎片塞进了 triggers，"比正/常使/9kb" 这类
 * 无意义 bigram 只有重算才会消失。
 */
export function rebuildCapabilityTriggers({ name = '', description = '', scriptNames = [] } = {}) {
  const names = (scriptNames || []).map((n) => String(n || '')).filter(Boolean)
  const cls = classifyDoc({ title: name, summary: description, scripts: names })
  const need = String(description || '').match(/需求[:：]\s*([\s\S]*?)(?:[；;]\s*结果[:：]|$)/)
  const triggers = sanitizeTriggers([
    ...tokenizeAllLite(name),
    ...names.flatMap((n) => tokenizeAllLite(path.basename(n)).concat(labelTokensOf(n))),
    ...domainTriggerTokens(cls.domains, cls.keywords),
    ...hotUserTokens(need ? need[1] : '')
  ], { limit: LIMITS.triggersMax })
  return { triggers, ...domainFields({ title: name, summary: description, triggers, scripts: names }) }
}

/** 名称 → 检索词（CJK 段内 bigram + ASCII 词），与 lexical 同口径但不过滤长度下限 2。 */
function tokenizeAllLite(text) {
  const out = []
  const s = String(text || '').toLowerCase()
  for (const word of s.match(/[a-z0-9][a-z0-9_+.#-]+/g) || []) if (word.length >= 2) out.push(word)
  for (const run of s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) || []) {
    for (const seg of splitSegments(run)) {
      if (seg.length === 1) continue
      if (seg.length <= 6) { out.push(seg); continue }
      for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2))
    }
  }
  return out
}

/** 脚本名的词表标签（inspect → 检查），让「检查打印机」这类查询能命中。 */
function labelTokensOf(base) {
  // 检索词表标签要保持短词（如 inspect → 检查），这里只取词表映射，不走可读名的最小长度校验。
  const label = capabilityLabelOf(String(base || ''))
  return label ? [label] : []
}

/** 用户首轮诉求里的高频 CJK 词（≥2 次）补进 triggers，兜住"名字太泛"的能力。 */
function hotUserTokens(text) {
  if (!text) return []
  return tokenFrequency(String(text).slice(0, 400), 40)
    .filter((item) => Number(item.count) >= 2 && /[\u3400-\u4dbf\u4e00-\u9fff]/.test(item.token))
    .slice(0, 4)
    .map((item) => item.token)
}

/** §4.5 幂等键。 */
export function extractHash(record) {
  const payload = {
    name: record.name,
    description: record.description,
    triggers: [...(record.triggers || [])].sort(),
    scripts: [...(record.scripts || [])].map((s) => ({ name: s.name, sha256: s.sha256 })).sort((a, b) => a.name.localeCompare(b.name)),
    patches: (record.patches || []).length,
    sourceSessions: [...(record.sourceSessions || [])].sort()
  }
  return `sha1:${createHash('sha1').update(JSON.stringify(payload), 'utf8').digest('hex')}`
}

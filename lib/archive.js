/**
 * 归档结晶：从 session log 提炼精简索引 + 详情 md（docs/03-spec §7 / D9 / ISSUE-3）。
 *
 * 真相链：session log（唯一真相）→ manifest.jsonl（已归档清单 + 精简记录）
 *        → index/episodes.jsonl（检索投影）→ episodes/sessions/*.md（下钻详情）
 * rebuild 只读 manifest（ISSUE-3：绝不用 listSessions 全量枚举，否则会给未归档会话结晶）。
 *
 * 摘要默认规则抽取（D9：零模型零网络）：标题=首条用户消息首句；摘要=需求/结果/工具三段；
 * trigger=标题+摘要的词频 top N。可选 LLM 润色留 adapter 缝（见 04-implementation.md R3 处置）。
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { runtimePaths, readJsonl, readJsonlReport, writeJsonlAtomic, writeJsonAtomic, writeAtomic, nowIso, safeFileName, listDirFiles } from './fs.js'
import { messageText, firstUserText, clean, truncateChars, isInjectedMessage, titleOf } from './protocol.js'
import { findRecallMarker } from './brand.js'
import { localDayOf, localDayWindow } from './local-day.js'
import { clusterScripts, extractFromEvents, groupDensity, selectDenseScripts, summarizeCapability } from './capability-extract.js'
import { resolveCapabilityId, writeCapabilityVersion, isManuallyForgottenCapability, hasManuallyForgottenCapabilityName } from './capability.js'
import { cleanTitle, looksPolluted, sanitizeTriggers, classifyDoc, domainTriggerTokens, domainFields, readableTriggerPhrases, UNCLASSIFIED } from './classify.js'
import { writeTriggerIndex } from './router.js'
import { rebuildDossiers } from './dossier.js'
import { buildTopics } from './topics.js'
import { redactSecrets } from './secret-guard.js'
import { refineEpisodeWithLlm, refineCapabilitiesWithLlm, sourceHashOfFeatures, DISTILL_PROMPT_VERSION } from './distill.js'

/**
 * t18：归档期「自动能力抽取失败」的真实计数。
 *
 * 为什么要单独一条审计：t13 那条链（瞬时 EPERM → 版本没落地 → 索引全零）里，最静默的一环就是这里——
 * 会话归档了、md 在、manifest 行也在，只是没抽到能力，用户侧完全无感。
 *
 * 口径：**只有真实失败分支才写行**（抽取抛错 / 单个能力写入被拒），/stats 只聚合这些行，
 * 不在展示层根据「没有能力」之类的信号反推——那样会把「本来就没有可抽的东西」算成失败。
 * append-only、可 rotate，不进检索、不进记忆包、不写 md/manifest（R34 同口径）。
 */
export const CAP_FAILURE_AUDIT = 'capability-failures.jsonl'
const CAP_FAILURE_MAX_BYTES = 512 * 1024
const CAP_FAILURE_KEEP_LINES = 5000

export function capabilityFailureAuditFile(root) {
  return path.join(runtimePaths(root).auditDir, CAP_FAILURE_AUDIT)
}

/**
 * 记一次抽取失败。绝不抛：统计是旁路，不能拖垮归档。
 * @returns {boolean} 是否落盘
 */
export function recordCapabilityFailure(root, { sessionId = null, code = 'E_UNKNOWN', phase = 'extract', reason = '' } = {}) {
  try {
    const file = capabilityFailureAuditFile(root)
    mkdirSync(path.dirname(file), { recursive: true })
    let rotate = false
    try { rotate = statSync(file).size > CAP_FAILURE_MAX_BYTES } catch { rotate = false }
    if (rotate) {
      const kept = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-CAP_FAILURE_KEEP_LINES)
      writeFileSync(file, kept.map((l) => `${l}\n`).join(''), 'utf8')
    }
    const row = {
      ts: nowIso(),
      sessionId: sessionId ? String(sessionId) : null,
      code: String(code || 'E_UNKNOWN'),
      phase: String(phase || 'extract'),
      reason: String(reason || '').slice(0, 240)
    }
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
    return true
  } catch { return false }
}

/** 读失败审计（坏行跳过；只取末尾 limit 行）。 */
export function readCapabilityFailures(root, { limit = CAP_FAILURE_KEEP_LINES } = {}) {
  let text = ''
  try { text = readFileSync(capabilityFailureAuditFile(root), 'utf8') } catch { return [] }
  const lines = text.split('\n')
  const start = Math.max(0, lines.length - Math.max(1, Number(limit) || CAP_FAILURE_KEEP_LINES))
  const rows = []
  for (let i = start; i < lines.length; i += 1) {
    const t = lines[i].trim()
    if (!t) continue
    try { rows.push(JSON.parse(t)) } catch { /* 坏行跳过 */ }
  }
  return rows
}

/**
 * 聚合结果，供 `/stats` 的 archive 段直接渲染（只读，不补算）。
 * @returns {{failures:number, today:number, windowDays:number, windowFailures:number,
 *            lastAt:string|null, lastReason:string|null, lastSessionId:string|null,
 *            lastCode:string|null, byPhase:object, byCode:object}}
 */
export function capabilityFailureSummary(root, { days = 7 } = {}) {
  const rows = readCapabilityFailures(root)
  const span = Math.min(90, Math.max(1, Number(days) || 7))
  // 与 /stats 的 days[] 同一套**本地**日历日窗口（含今天、当天算起倒数 span 天）
  const windowDays = localDayWindow(span)
  const fromDay = windowDays[0]
  const today = windowDays[windowDays.length - 1]
  const byPhase = {}
  const byCode = {}
  let todayCount = 0
  let windowFailures = 0
  let last = null
  for (const row of rows) {
    const phase = String(row.phase || 'extract')
    const code = String(row.code || 'E_UNKNOWN')
    byPhase[phase] = (byPhase[phase] || 0) + 1
    byCode[code] = (byCode[code] || 0) + 1
    const day = localDayOf(row.ts)
    if (day === today) todayCount += 1
    if (day && day >= fromDay && day <= today) windowFailures += 1
    if (!last || String(row.ts || '') > String(last.ts || '')) last = row
  }
  return {
    failures: rows.length,
    windowFailures,
    windowDays: span,
    today: todayCount,
    lastAt: last?.ts || null,
    lastReason: last?.reason || null,
    lastSessionId: last?.sessionId || null,
    lastCode: last?.code || null,
    byPhase,
    byCode
  }
}
import { isCapabilityEnabled, readRuntimeConfig, resolveValueGateSettings } from './config.js'
import { auditGate, classifyByLlm, extractValueSignals, judgeValue } from './value-gate.js'

const MAX_EXCERPTS = 3
const EXCERPT_CHARS = 1200

/** 稳定 episode id：同一 session 重复归档得到同一个 id（幂等的基础）。 */
export function episodeId(sessionId) {
  let h = 2166136261
  const s = String(sessionId || '')
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  const hash = (h >>> 0).toString(36).slice(0, 7)
  // 只用 sessionId 派生：同会话永远同 id（跨天重跑也不会产生两条），这是幂等的基础
  return `ep-${hash}`
}

/**
 * 注入召回块的正文首行（lib/router.js formatRecall 固定产出）。
 * 标记与正文之间可能还夹着摘要层加的引子（"需求："、"｜"、引用符），所以用宽松正则。
 */
const RECALL_HEAD_RE = /^[\s>|｜·:：\-—]*(?:需求[:：]\s*)?#+\s*记忆召回\s*·\s*dsh-memory-(?:spark|lite)\b/

/**
 * F1（t12）：从一段文本里剥掉注入的召回块。
 *
 * 为什么必须在归档入口剥：召回块注入时确实是独立的 content block（prependRecallBlock），
 * 但 messageText 会把多块拼成一串，而 isInjectedMessage 只认 source.kind 与前缀白名单，
 * 于是整段召回块被当成"用户诉求"写进 md 摘录与 manifest 摘要（真实库 9/25 个情节已污染，
 * 最深的嵌套到 int5）。记忆一脏，下次召回就把脏文本再喂回模型，越滚越脏。
 *
 * 边界怎么定：召回正文没有结尾哨兵，且摘要层 clean() 会把 \s+ 折叠成空格（整块压成一行），
 * 所以取"宁可少记、不可记注入"的口径：
 *   1) 标记后紧跟召回正文 → 视为注入块：正文是多行时切到正文结束（第一条既不是标题、
 *      也不是 `- ` 列表、也不是空行的行 = 用户真正说的话）；已被折叠成一行时切到文末；
 *   2) 标记后不是召回正文（用户在正文里提到这个标记串）→ 只删标记本身，其余一字不动。
 * 返回 trim 后的文本；纯注入消息返回 ''，调用方据此跳过该条消息（不计数、不落库）。
 */
export function stripRecallBlocks(input) {
  let s = typeof input === 'string' ? input : String(input ?? '')
  let guard = 0
  while (guard++ < 64) {
    const found = findRecallMarker(s)
    if (!found) break
    const at = found.at
    const afterMark = at + found.marker.length
    const after = s.slice(afterMark)
    if (!RECALL_HEAD_RE.test(after)) {
      // 只是正文里提到了标记串：删标记本身，别吃掉正文
      s = s.slice(0, at) + after
      continue
    }
    s = s.slice(0, at) + recallBodyResidue(after)
    // 余下文本里可能还藏着下一段注入块（嵌套引用），循环继续
  }
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

/** 注入块结束之后的部分（块无结尾哨兵，只能靠版式判定）。 */
function recallBodyResidue(after) {
  const firstNl = after.indexOf('\n')
  if (firstNl < 0) return '' // 整块已被折叠成一行：后面没有可保留的内容
  let pos = firstNl
  while (pos >= 0) {
    const nl = after.indexOf('\n', pos + 1)
    const line = (nl < 0 ? after.slice(pos + 1) : after.slice(pos + 1, nl)).trim()
    const isRecallLine = line === '' || line.startsWith('#') || line.startsWith('- ')
      || line.startsWith('* ') || line.startsWith('> ')
      // formatRecall 里唯一的非列表正文行（首段计数/提示行），也是嵌套块的内层首行
      // 2026-12-21：旧版召回块（v1.x）的正文首行是「命中 N 条（词法 trigger/title/tag）。…」，
      // 之前不认这种行 → 正文第一行被当成"用户真话"，整块召回正文原样留进 userTexts（ep-epgwyh 即此例）。
      || /^调用\s*\d+\s*条记忆/.test(line) || /^命中\s*\d+\s*条/.test(line) || /^明细见下|需要原文用 memory_read|需要细节请调用 memory_read/.test(line)
    if (!isRecallLine) return after.slice(pos + 1) // 用户正文从这一行开始，原样保留
    if (nl < 0) return ''
    pos = nl
  }
  return ''
}

/** 取 s[start] 开始的 JSON 值（字符串/数组/对象）的完整切片；不合法返回 null。 */
function balancedJsonSlice(s, start) {
  const open = s[start]
  if (open === '"') {
    for (let i = start + 1; i < s.length; i++) {
      if (s[i] === '\\') { i++; continue }
      if (s[i] === '"') return s.slice(start, i + 1)
    }
    return null
  }
  if (open !== '[' && open !== '{') return null
  const close = open === '[' ? ']' : '}'
  let depth = 0
  let inStr = false
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === open) depth++
    else if (ch === close) { depth--; if (depth === 0) return s.slice(start, i + 1) }
  }
  return null
}

/**
 * 定时提醒的宿主包装 → 真实提醒文本（2026-12-21）。
 *
 * 宿主把定时消息包成 `[SCHEDULE REMINDER] This is a scheduled message from the user schedule_id_json: … reminder_prompt_json: "…"`
 * （批量版是 `[SCHEDULE REMINDER BATCH] … reminders_json: [{…reminder_prompt…}]`），
 * 这类包装的 role 是 user、source 无注入标记 → 之前被当成「用户诉求」写进草稿标题/摘要
 * （ep-1wtt55v 的标题就是 "SCHEDULE REMINDER This is a scheduled message from the user…"）。
 * 解不开的包装返回 ''（宁可少记，不把宿主模板当用户的话）。
 */
export function unwrapScheduledReminder(text) {
  const s = typeof text === 'string' ? text : String(text ?? '')
  const trimmed = s.trim()
  if (!/^\[SCHEDULE REMINDER(?: BATCH)?\]/.test(trimmed)) return s
  const prompts = []
  for (const label of ['reminder_prompt_json:', 'reminders_json:']) {
    let from = 0
    while (from < trimmed.length) {
      const at = trimmed.indexOf(label, from)
      if (at < 0) break
      let i = at + label.length
      while (i < trimmed.length && /\s/.test(trimmed[i])) i++
      const raw = balancedJsonSlice(trimmed, i)
      from = i + 1
      if (!raw) continue
      try {
        const v = JSON.parse(raw)
        if (typeof v === 'string' && v.trim()) prompts.push(v.trim())
        else if (Array.isArray(v)) {
          for (const item of v) {
            const p = item && (item.reminder_prompt ?? item.prompt ?? item.reminder_prompt_json)
            if (typeof p === 'string' && p.trim()) prompts.push(p.trim())
          }
        }
      } catch { /* 解不开就跳过这一处 */ }
    }
  }
  return prompts.join('\n').trim()
}

/**
 * F1（t12）· 子代理归档闸的配置解析（archive.archiveSkipDelegation，默认 true = 子代理会话不归档）。
 * 优先级与 trashSkipDelegation 一致：config.json 的 archive.* > 插件 Config.archive.* > 默认。
 */
export function resolveArchiveSkipDelegation(root, config = {}) {
  let runtime
  try { runtime = readRuntimeConfig(root)?.archive } catch { runtime = undefined }
  const rt = runtime && typeof runtime === 'object' ? runtime.archiveSkipDelegation : undefined
  const cv = config?.archive?.archiveSkipDelegation
  const v = rt !== undefined && rt !== null ? rt : cv
  return v === false ? false : true
}

/** 从 snapshot 里读委派深度（宿主可能放在几处；有父会话也算委派链路）。 */
function delegationDepthOf(snapshot) {
  const depthCands = [
    snapshot?.session?.delegationDepth,
    snapshot?.delegationDepth,
    snapshot?.meta?.delegationDepth
  ]
  for (const raw of depthCands) {
    if (raw === undefined || raw === null || raw === '') continue
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
  }
  const parent = snapshot?.session?.parentSessionId || snapshot?.parentSessionId
  if (parent !== undefined && parent !== null && String(parent) !== '') return 1
  return 0
}

/** 从事件流提炼会话特征。 */
export function extractFeatures(events) {
  const userTexts = []
  const assistantTexts = []
  // v4 ③：按时间顺序保留「角色+文本」对（话题切分要用；旧代码只读 userTexts/assistantTexts，不受影响）
  const exchanges = []
  const toolNames = new Set()
  let turns = 0
  let toolCalls = 0
  // t20-F4：真实消息条数 = 非注入 user + 有文本的 assistant（不含宿主注入块）
  let messageCount = 0
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event.type !== 'string') continue
    if (event.type === 'turn/start') turns++
    if (event.type === 'user/message') {
      // 05-VERIFY D4：宿主把 plugin:/runtime-context/skill-catalog/time-context 也记成 user/message，
      // 直接取第一条会把 "[DVR image-history format: stable-v2]" 当会话标题、把提醒文本当需求。
      if (event.data && isInjectedMessage(event.data)) continue
      // F1（t12）：召回块是独立 content block 注入的（不是 source.kind），必须在这里剥掉整段。
      // 剥完为空 = 这条消息本来就是纯注入 → 整条跳过，不计入 messageCount。
      // 2026-12-21：定时提醒的宿主包装同样要解开，只留 reminder_prompt 正文。
      const text = unwrapScheduledReminder(stripRecallBlocks(messageText(event.data)))
      if (text && text.trim()) { userTexts.push(text); exchanges.push({ role: 'user', text }); messageCount++ }
    } else if (event.type === 'assistant/message') {
      const text = stripRecallBlocks(messageText(event.data?.message || event.data))
      if (text && text.trim()) { assistantTexts.push(text); exchanges.push({ role: 'assistant', text }); messageCount++ }
    } else if (event.type === 'tool/call') {
      toolCalls++
      const name = event.data?.name
      if (typeof name === 'string' && name) toolNames.add(name)
    }
  }
  return { userTexts, assistantTexts, exchanges, toolNames: [...toolNames], turns, toolCalls, messageCount }
}

/** 结果段信号词（t23）：只有带「结论性字眼」的助手文本才算结果。 */
const RESULT_HINTS = ['完成', '交付', '验证', '结论', '已修复', '已落地', '通过']
/** 摘要总长预算（t23：≤400 字符，避免召回块被单条摘要撑爆）。 */
const SUMMARY_MAX_CHARS = 400
/** F10（t29）：需求句 / 结论句 / 关键事实的分段预算。 */
const NEED_MAX_CHARS = 120
const CONCLUSION_MAX_CHARS = 150
const FACT_LIMIT = 3

/**
 * 结果段选段（t23）：优先「含信号词且 ≥120 字符」的最后一条 assistant 文本；
 * 否则最后一条 ≥200 字符的 assistant 文本；都没有则省略结果段（不编造）。
 * 旧实现直接取最后一条，会把调度内部独白（"Now: engineer is working …"）写进
 * 用户可见的召回摘要（ep-7bfnld 实例）。
 */
export function pickResultText(texts) {
  const list = (Array.isArray(texts) ? texts : []).map((t) => clean(t, 4000)).filter(Boolean)
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].length >= 120 && RESULT_HINTS.some((h) => list[i].includes(h))) return list[i]
  }
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].length >= 200) return list[i]
  }
  return ''
}

/**
 * 从最后一个信号词所在**句子的开头**向后截窗口（t23）。
 * 不向前回溯：向前会把紧邻的独白片段（"…meant to reply. Just reply text."）带进来。
 */
function sliceResult(text, maxChars) {
  if (!text) return ''
  if (text.length <= maxChars) return text
  let at = -1
  for (const h of RESULT_HINTS) {
    const i = text.lastIndexOf(h)
    if (i > at) at = i
  }
  if (at < 0) return truncateChars(text, maxChars)
  let cue = 0
  for (const ch of ['。', '！', '？', '；', '\n']) {
    const i = text.lastIndexOf(ch, at)
    if (i + 1 > cue) cue = i + 1
  }
  // 句子过长（信号词离句首太远）时退化为从信号词前一小段开始，避免整段被句首吃掉。
  const start = at - cue > maxChars ? Math.max(0, at - Math.floor(maxChars / 3)) : cue
  const lead = start > 0 ? 1 : 0
  let out = text.slice(start, start + (maxChars - lead))
  if (lead) out = '…' + out
  return out.length > maxChars ? truncateChars(out, maxChars) : out
}

/**
 * F10（t29）：摘要要留结论，不是留原文开头。
 * 旧实现（t23）把选中的助手文本按信号词开窗后塞进 400 字预算，末尾再 truncateChars——
 * 真实库里 20/26 条摘要正好顶到 400，被砍掉的恰好是结尾的结论，召回时只能看到过程。
 *
 * 现在改成「结论优先」三段式：需求句（用户首条）→ 末段结论（最后 1–2 句）→ 关键事实（路径/命令/数字 ≤3 条），
 * 预算超了先砍事实与工具/轮次，不砍结论。结论段不做前缀截断，只从尾部取（tailChars）。
 */

/** 句子切分（保留标点）：中文句末 + 英文句末 + 换行。 */
function sentenceSplit(text) {
  const s = String(text || '')
  if (!s.trim()) return []
  const out = []
  let buf = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    buf += ch
    if (ch === '。' || ch === '！' || ch === '？' || ch === '；' || ch === ';' || ch === '!' || ch === '?' || ch === '\n') {
      out.push(buf)
      buf = ''
    } else if (ch === '.' && (i + 1 >= s.length || /\s/.test(s[i + 1]))) {
      out.push(buf)
      buf = ''
    }
  }
  if (buf.trim()) out.push(buf)
  return out.map((x) => x.trim()).filter(Boolean)
}

/**
 * 明显的噪声「句子」：重复字符长串（y*210、乙*400 这类占位/刷屏文本）、没有实义字符、
 * 以及 JSON/代码块碎片——真实库里助手文本常混着 dsh-ui 的 `{"type":"callout",…}` 片段，
 * 那些不是结论，抽进来等于把摘要换成一串键值对。
 */
function isJunkSentence(text) {
  const s = String(text || '').trim()
  if (!s) return true
  const core = s.replace(/[\s。！？；;!?.,、·…—\-_=*#>|"'`【】（）()\[\]《》]/g, '')
  if (!core) return true
  if (!/[\p{L}\p{N}]/u.test(core)) return true
  if (core.length >= 12 && new Set(core).size <= 3) return true
  if (s.startsWith('```')) return true
  const symbols = (s.match(/[{}[\]":,=<>\\|_*`#]/g) || []).length
  if (symbols / s.length > 0.12) return true
  return false
}

/** 过程独白（不是结论）：真实库里 "Let me … / Then … / Hmm …" 这类调度垫话非常多。 */
const MONOLOGUE_RE = /^(?:let me|let's|i'll|i will|i need|now,|now i|then,|then i|next,|next i|hmm|okay|ok,|wait|actually)\b/i

function isMonologue(text) {
  const s = String(text || '').trim()
  if (!s) return true
  if (MONOLOGUE_RE.test(s)) return true
  return /\blet me\b|\bi'll\b|\bhmm\b/i.test(s) && s.length < 200
}

/**
 * 推理/独白残片（不是给用户的结论）：模型的过程独白或 UI 组件草稿漏进了正文，例如
 * "…ybe 2-3 short paragraphs. Let me write final answer." "GenUI content: - callout …"。
 * 真实库实测 3 条历史摘要把这些当成了「结论」，召回时是纯噪声（2026-12-20）。
 */
const RESIDUE_RE = /^[…]?\s*(?:ybe|maybe|let me|let'?s|i'll|i will|i need|i should|i think|i can|i've|now\b|now,|then\b|then,|next\b|next,|hmm|okay|ok\b|wait|actually|still\b|write final answer|final answer|genui content|thinking|thought)\b/i

function isResidueSentence(text) {
  const s = String(text || '').trim()
  if (!s) return true
  if (isMonologue(s) || RESIDUE_RE.test(s)) return true
  return /\blet me write\b|\bwrite final answer\b|\bgenui content\b|\bybe\s+\d/i.test(s)
}

/** 从一段正文里剥掉推理/独白残片句，只留真正对用户说的话（生成新摘要与清洗旧摘要共用）。 */
export function stripReasoningResidue(text) {
  const s = String(text || '')
  if (!s.trim()) return ''
  return sentenceSplit(s).filter((x) => !isResidueSentence(x)).join('').trim()
}

/** 从尾部取 maxChars（结论在句尾，只能从后往前截，绝不能从前缀切）。 */
function tailChars(text, maxChars) {
  const s = String(text || '').trim()
  if (s.length <= maxChars) return s
  return `…${s.slice(s.length - (maxChars - 1))}`
}

/**
 * 显式结论标记句：正文自带「结论：/最终结论：」（允许 markdown 粗体 **结论：** / **结论**：）。
 * 2026-12-29：真实库 ep-17qul8v 的末条助手文本以「结论：已完成…」开头，末尾还跟着推送失败附注；
 * 旧实现只从尾部取 2 句，把「设置 GitHub 凭据后重试推送」当成了结论，正文结论反被丢掉。
 */
// 2026-12-30：真实库 ep-epgwyh 的末条助手文本开头是「**一句话结论**：…」，结尾是「### 自评」的扣分项；
// 旧正则只认「结论/最终结论」开头 → 没命中，结论退回末 2 句、取到了自评扣分项。
// 允许口头引导语：一句话结论 / 总的结论 / 先说结论 / 先说一句结论（及其粗体）。
const EXPLICIT_CONCLUSION_RE = /^(?:[*_]{2})?(?:(?:一句话|总的?|先说(?:一句)?)(?:的)?)?(?:最终)?结论(?:[*_]{2})?\s*[：:]\s*(?:[*_]{2})?\s*/

/** 末段结论：优先显式「结论：」句；否则取选中助手文本的最后 1–2 个有效句子，总长 ≤ maxChars。 */
export function conclusionOf(picked, maxChars = CONCLUSION_MAX_CHARS) {
  const text = String(picked || '').trim()
  if (!text) return ''
  // 2026-12-29：正文自带的结论句优先于末尾附注（前缀「结论：」由 summarize 统一加，这里剥掉不重复）。
  // 注意要在 isJunkSentence 之前识别：**结论：** 这类粗体句带 4 个 *，会被符号占比判据当噪声滤掉。
  const rawSents = sentenceSplit(text)
  let marker = -1
  for (let i = rawSents.length - 1; i >= 0; i--) {
    if (EXPLICIT_CONCLUSION_RE.test(rawSents[i]) && !isResidueSentence(rawSents[i])) { marker = i; break }
  }
  if (marker >= 0) {
    const explicit = rawSents[marker].replace(EXPLICIT_CONCLUSION_RE, '').replace(/\*\*|__/g, '').trim()
    if (explicit && !isJunkSentence(explicit) && !isResidueSentence(explicit)) {
      return explicit.length > maxChars ? truncateChars(explicit, maxChars) : explicit
    }
  }
  const clean1 = sentenceSplit(text).filter((s) => !isJunkSentence(s))
  // 全是噪声句（重复字符/JSON 碎片）时沿用旧兜底：从尾部截一段
  if (!clean1.length) return tailChars(sliceResult(text, maxChars), maxChars)
  // 再去掉过程独白与推理残片；全是残片时宁可不给结论，也不把独白当结论
  const sents = clean1.filter((s) => !isResidueSentence(s))
  if (!sents.length) return ''
  let out = ''
  let count = 0
  for (let i = sents.length - 1; i >= 0 && count < 2; i--) {
    const next = out ? `${sents[i]}${out}` : sents[i]
    if (next.length > maxChars) {
      if (!out) out = tailChars(sents[i], maxChars)
      break
    }
    out = next
    count++
  }
  return out
}

/** 关键事实（F10）：路径 / 命令 / 数字，≤3 条，去重且各 ≤60 字符。 */
export function factsOf(features, limit = FACT_LIMIT) {
  const corpus = [
    ...(features?.userTexts || []).slice(0, 3),
    ...(features?.assistantTexts || []).slice(-3)
  ].join('\n')
  if (!corpus.trim()) return []
  const pats = [
    /[A-Za-z]:\\[^\s，。；、）“”"'（）()【】]+/g,
    /(?:[\w.-]+\/)+[\w.-]+\.(?:m?js|json|md|ts|tsx|py|ps1|docx|xlsx)/g,
    /\b(?:node|pnpm|npm|git|pwsh|python3?)\s+[\w./\\:-]+/g,
    // 数字只在带「可核对的量词」时才算事实：裸「5 行 / 6 个」多是摘录噪声，会把事实段占满。
    /\d[\d,.]*\s?(?:字节|个文件|个用例|条样本|个脚本|%|ms|秒)/g
  ]
  const found = []
  const seen = new Set()
  for (const re of pats) {
    for (const m of corpus.matchAll(re)) {
      const raw = String(m[0] || '').replace(/[，。；、）】]+$/, '').trim()
      if (!raw || raw.length < 3) continue
      const key = raw.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      found.push(truncateChars(raw, 60))
      if (found.length >= limit) return found
    }
  }
  return found
}

/**
 * 末条助手文本是否值得当结论源：够长、且至少有一句是正常散文（不是 JSON 碎片 / 调度独白）。
 * 旧 t23 的 pickResultText 只看「信号词」，会在最后一条本身是正常结论时反向去抓更早的长文本，
 * 结果摘要里的「结论」其实不是会话结尾 —— F10 要的是**末段**结论，所以先看末条。
 */
function lastProseText(text) {
  const t = String(text || '').trim()
  if (t.length < 60) return ''
  const sents = sentenceSplit(t).filter((s) => !isJunkSentence(s) && !isResidueSentence(s))
  return sents.length ? t : ''
}

/** 规则摘要（D9 / t23 / F10-t29）：需求 ≤120 → 结论 ≤150（末 1–2 句）→ 事实 ≤3 → 工具/轮次，总长 ≤400。 */
export function summarize(features) {
  // F1（t12）：注入块在 extract 层已剥；这里再剥一次是纵深防御（replay/旧 features 直传也能兜住）。
  const feats = {
    ...features,
    userTexts: (Array.isArray(features.userTexts) ? features.userTexts : []).map(stripRecallBlocks).filter(Boolean),
    assistantTexts: (Array.isArray(features.assistantTexts) ? features.assistantTexts : []).map(stripRecallBlocks).filter(Boolean)
  }
  const need = clean(feats.userTexts[0] || '', 800)
  // F10（t29）：结论取「末段」——末条助手文本是正常散文时优先用它，否则才回退 t23 的信号词选段。
  const lastAssistant = feats.assistantTexts[feats.assistantTexts.length - 1] || ''
  // 2026-12-20：结论源先剥推理残片（"Let me write final answer." / "GenUI content: …"），
  // 否则这些过程独白会被当成末段结论写进摘要，召回时是纯噪声。
  const result = stripReasoningResidue(lastProseText(lastAssistant) || pickResultText(feats.assistantTexts))
  // E1：标题走 titleOf（去 [DVR ...] / [plugin:] 标记行，修 D4 历史污染）
  // t27：再走一遍 cleanTitle——titleOf 只切首句，遇到助手散文（"The user changed…"）
  // 或只剩一个 "<" 的残句时仍会原样落库，所以标题卫生必须在这层兜住。
  const rawTitle = titleOf(feats.userTexts)
  // 注入召回块/过程话术会整段进 need，那种文本不能当标题（历史库里就有）。
  const needClean = looksPolluted(need) ? '' : cleanTitle(need)
  const resultClean = looksPolluted(result) ? '' : cleanTitle(result)
  const fromTitle = cleanTitle(rawTitle)
  // 旧标题常被截成 "@C:\\…\\x.docx 把这个表格…"：这时用完整 need 重算更好读。
  const rawLabel = String(rawTitle || '').trim()
  const titleIsPathish = /^@?(?:[A-Za-z]:[\\/]|\/)/.test(rawLabel) || /^@"?[^\s]*[\\/]/.test(rawLabel)
  const titleLine = (titleIsPathish && needClean) || fromTitle || needClean || resultClean || ''

  // F10（t29）：结论优先装配——需求句 → 结论句 → 事实 → 工具 → 轮次；
  // 每加一段先算总长，装不下就丢这一段（先丢事实/工具/轮次），结论段永远不被砍。
  const conclusion = conclusionOf(result, CONCLUSION_MAX_CHARS)
  const needPart = need ? `需求：${truncateChars(need, NEED_MAX_CHARS)}` : ''
  const conclusionPart = conclusion ? `结论：${conclusion}` : ''
  const toolPart = features.toolNames?.length ? `工具：${features.toolNames.slice(0, 8).join('/')}` : ''
  const metaPart = features.turns ? `轮次：${features.turns}，工具调用：${features.toolCalls}` : ''
  const facts = factsOf(feats)
  const head = [needPart, conclusionPart].filter(Boolean)
  const detail = []
  const detailParts = [
    facts.length ? `事实：${facts.join('、')}` : '',
    toolPart,
    metaPart
  ].filter(Boolean)
  for (const part of detailParts) {
    if ([...head, ...detail, part].join('；').length <= SUMMARY_MAX_CHARS) detail.push(part)
  }
  const summary = [...head, ...detail].join('；')
  // 2026-12-21：概览触发词与能力统一口径——存「人可读的完整标题分句 + 英文产品名」。
  // 不再把中文标题切滑窗 bigram，也不再从助手正文抽高频双字残片（人说/忆插/人工智…）。
  // 查询端词法仍会切词，所以不会牺牲召回；这里只决定写入索引、展示给用户的短语。
  const triggersRaw = readableTriggerPhrases(titleLine, { maxChars: TITLE_MAX_CHARS })
  const finalSummary = truncateChars(summary, SUMMARY_MAX_CHARS)
  // t27：分类与触发词卫生。领域关键词一并进 triggers（粗搜「办公/金融/记忆」也能命中）。
  // 标题分句比旧 bigram 长，上限随标题放宽到 36；默认的历史 sanitize 上限仍为 24。
  const cls = classifyDoc({ title: titleLine, summary: finalSummary, triggers: triggersRaw, scope: feats.scope })
  const triggers = sanitizeTriggers(
    [...triggersRaw, ...domainTriggerTokens(cls.domains, cls.keywords)],
    { maxChars: TRIGGER_MAX_CHARS }
  )
  return {
    title: titleLine || '未命名会话',
    summary: finalSummary,
    triggers,
    domains: cls.domains,
    bucket: cls.domains.length ? cls.domains : [UNCLASSIFIED]
  }
}

/** 标题短语上限 36 字符：与 cleanTitle 的显示上限一致，只放宽标题分句，不放宽普通触发词。 */
const TRIGGER_MAX_CHARS = 36
const TITLE_MAX_CHARS = 36
/**
 * 从一次归档的会话里提取能力并写入（§3）。失败不阻断归档（fail-open）。
 * @returns {{created:number, bumped:number, skipped:number, ids:string[]}}
 */
export function extractCapabilitiesForSession(root, { sessionId, events, features, title, kind = 'archive', logger = console } = {}) {
  // t18：failures 是"这次真的失败了"的真实条数（只加字段，skipped 语义不变）。
  const out = { created: 0, bumped: 0, skipped: 0, unchanged: 0, failures: 0, ids: [] }
  try {
    if (!isCapabilityEnabled(root)) return out // v2 开关：关闭时只停新抽取
    const extracted = extractFromEvents(events, { sessionId })
    if (!extracted.scripts.length) return out
    // v1.5.2（2026-12-22）：v1.5.1 把末条助手文本从能力描述里拿掉之后，「新事实」在 extractHash 里就看不见了
    // （selftest v2 E3：同一会话追加一条新结论，writeCapabilityVersion 却判 unchanged，版本永不 bump）。
    // 描述仍保持干净（需求/实现/工具/轮次），另把「去推理残片后的末条助手文本」压成摘要指纹参与幂等键：
    // 脚本/描述都没变、只有新结论时才靠这一项推进版本。空文本不产生指纹（旧行为）。
    const lastOutcome = [...(Array.isArray(features?.assistantTexts) ? features.assistantTexts : [])].reverse().find((t) => String(t || '').trim()) || ''
    const cleanedOutcome = stripReasoningResidue(String(lastOutcome))
    const factsDigest = cleanedOutcome ? `sha1:${createHash('sha1').update(cleanedOutcome, 'utf8').digest('hex')}` : ''
    for (const group of clusterScripts(extracted.scripts)) {
      // v3.11 密度门槛：先剔探针/过小脚本、同族只留最大那份，再看整簇够不够「一条能力」。
      // 不达标就整簇跳过（记进 skipped，不再产出 tmp-names / 脚本集(N) 这类残渣能力）。
      const dense = selectDenseScripts(group.scripts)
      if (!groupDensity(dense).dense) { out.skipped += 1; continue }
      const group2 = { ...group, scripts: dense }
      const cand = summarizeCapability({ group: group2, features, title, sessionId })
      const resolved = resolveCapabilityId(root, {
        name: cand.name,
        triggers: cand.triggers,
        scriptNames: dense.map((s) => String(s.name || s.origin?.path || '').split(/[\\/]/).pop())
      })
      if (isManuallyForgottenCapability(root, resolved.id) || hasManuallyForgottenCapabilityName(root, cand.name)) {
        out.skipped++
        continue
      }
      const result = writeCapabilityVersion(root, {
        id: resolved.id,
        name: cand.name,
        description: cand.description,
        triggers: cand.triggers,
        howToUse: cand.howToUse,
        factsDigest,
        confidence: resolved.existing?.confidence === 'explicit' ? 'explicit' : 'derived',
        scripts: dense,
        patches: extracted.patches,
        skipped: extracted.skipped,
        sourceSessions: [String(sessionId)],
        generator: { kind }
      }, { logger, reason: resolved.existing ? (resolved.existing.confidence === 'explicit' ? 'auto-append' : 'auto-upgrade') : 'auto-new' })
      if (result.ok && result.forgotten) {
        // 用户手动遗忘过的能力：自动重抽被粘性墓碑拦下，算跳过，不算失败也不重建。
        out.skipped++
      } else if (result.ok && result.unchanged) {
        out.unchanged++
      } else if (result.ok) {
        out.ids.push(result.id)
        if (result.version > 1) out.bumped++
        else out.created++
      } else {
        out.skipped++
        // t18：真实失败分支才记数（skipped 语义原样保留，不升级为 throw）。
        out.failures++
        recordCapabilityFailure(root, {
          sessionId,
          code: result.code || 'E_WRITE',
          phase: 'write',
          reason: (result.detail || []).join(',') || result.message || ''
        })
        logger?.warn?.(`[dsh-memory-spark] 能力写入失败（${result.code}）：${(result.detail || []).join(',') || result.message}`)
      }
    }
  } catch (err) {
    // t18：整段抽取抛错（例如 cap 目录瞬时 EPERM）——这正是 t13 里最难查的一环，必须留痕。
    out.failures++
    recordCapabilityFailure(root, { sessionId, code: err?.code || 'E_EXTRACT', phase: 'extract', reason: err?.message || String(err) })
    logger?.warn?.(`[dsh-memory-spark] 能力提取失败（归档继续）：${err?.message || err}`)
  }
  return out
}

/**
 * 给「已有终稿但原文仍可读」的历史会话补跑能力抽取。
 * 不重写情节、不刷新归档时间、不触发卷宗重建；幂等仍由 writeCapabilityVersion 的 extractHash 保证。
 * 原文不可读 / 空会话 / 子代理会话返回零计数与 reason，由调用方如实记录。
 */
export function extractCapabilitiesFromSnapshot(root, { sessionId, snapshot, title = '', config = {}, logger = console } = {}) {
  const empty = { created: 0, bumped: 0, skipped: 0, unchanged: 0, failures: 0, ids: [] }
  if (!snapshot || !Array.isArray(snapshot.events)) return { ...empty, reason: 'no-events' }
  if (resolveArchiveSkipDelegation(root, config) && delegationDepthOf(snapshot) > 0) return { ...empty, reason: 'delegation' }
  let events = snapshot.events
  try { events = redactSecrets(root, events) } catch { /* 与归档一致：脱敏辅助失败不阻断 */ }
  const features = extractFeatures(events)
  if (!features.userTexts.length && !features.assistantTexts.length) return { ...empty, reason: 'empty-session' }
  return extractCapabilitiesForSession(root, {
    sessionId: String(sessionId), events, features, title, kind: 'archive', logger
  })
}

/** 写详情 md（下钻用；原文截断，已脱敏）。 */
export function renderSessionMarkdown(episode, features) {
  const lines = []
  lines.push(`# ${episode.title}`)
  lines.push('')
  lines.push(`- id: ${episode.id}`)
  lines.push(`- sessionId: ${episode.sessionId}`)
  // t14 §4.4：md 里放 createdAt（首次归档时刻，稳定），不放 archivedAt（每次重跑都变）——
  // md 一旦随重跑漂移，auto-knowledge 的 episodeHash 就会变，进而重调 LLM 重抽知识。
  // manifest 行仍保留 archivedAt（"最近一次归档时刻"的语义没变）。
  lines.push(`- createdAt: ${episode.createdAt || episode.archivedAt}`)
  lines.push(`- turns: ${features.turns} ｜ toolCalls: ${features.toolCalls}`)
  lines.push('')
  lines.push('## 摘要')
  lines.push(episode.summary || '（无）')
  lines.push('')
  // v4 ③：长会话话题子节点（只有多话题会话才有；单话题与旧数据 md 原样不变）
  if (Array.isArray(episode.topics) && episode.topics.length) {
    lines.push('## 话题')
    for (const tp of episode.topics) {
      if (!tp || !tp.title) continue
      lines.push(`- ${tp.id} ${tp.title}：${truncateChars(String(tp.summary || '').replace(/\s+/g, ' '), 160)}`)
    }
    lines.push('')
  }
  lines.push('## 用户诉求（摘录）')
  // F1（t12）：md 里的摘录同样不许留召回标记（记忆是会被人读、也会被下次召回引用的）。
  let userBlocks = 0
  for (const text of features.userTexts.slice(0, MAX_EXCERPTS)) {
    const safe = stripRecallBlocks(text)
    if (!safe) continue
    userBlocks += 1
    lines.push(`> ${truncateChars(clean(safe, EXCERPT_CHARS), EXCERPT_CHARS).replace(/\n/g, '\n> ')}`)
    lines.push('')
  }
  if (!userBlocks) lines.push('（无）')
  lines.push('## 助手结论（摘录）')
  const finals = features.assistantTexts.slice(-2)
  let assistantBlocks = 0
  for (const text of finals) {
    const safe = stripRecallBlocks(text)
    if (!safe) continue
    assistantBlocks += 1
    lines.push(`> ${truncateChars(clean(safe, EXCERPT_CHARS), EXCERPT_CHARS).replace(/\n/g, '\n> ')}`)
    lines.push('')
  }
  if (!assistantBlocks) lines.push('（无）')
  if (features.toolNames.length) {
    lines.push('## 使用工具')
    for (const name of features.toolNames.slice(0, 20)) lines.push(`- ${name}`)
    lines.push('')
  }
  return lines.join('\n')
}

/** manifest upsert（按 sessionId）。 */
function upsertManifest(file, episode) {
  const rows = readJsonl(file).filter((r) => r && r.sessionId !== episode.sessionId)
  rows.push(episode)
  writeJsonlAtomic(file, rows)
  return rows.length
}

/**
 * 把一个已归档会话结晶进记忆区。幂等：同 sessionId 重跑产生同 id、覆盖而非追加。
 * @param {string} root
 * @param {string} sessionId
 * @param {{readSession:(id:string)=>Promise<object>}} sessionQuery
 * @param {{force?:boolean, config?:object, state?:object, ctx?:object,
 *          reader?:(id:string)=>Promise<object>, source?:'archive'|'trash', trashEntryId?:string|null,
 *          deps?:{extract?:Function}}} opts
 */
export async function digestSession(root, sessionId, sessionQuery, opts = {}) {
  const {
    force = false, config = {}, state = null, ctx = null,
    reader = null, source = 'archive', trashEntryId = null, deps = null
  } = opts || {}
  // t14 §5.5：source 取值域 'archive' | 'trash'；v6.2 增 'idle'（空闲结晶草稿）。
  // 未知值按 'archive' 处理（既有调用点零改动）。
  const src = source === 'trash' ? 'trash' : source === 'idle' ? 'idle' : 'archive'
  // t14 §5.5 读取注入口：回收站按路径读（runtime.reader 优先），缺省退回 sessionQuery.readSession。
  const readSession = typeof reader === 'function'
    ? reader
    : (sessionQuery && typeof sessionQuery.readSession === 'function' ? sessionQuery.readSession.bind(sessionQuery) : null)
  if (!readSession) {
    const err = new Error('sessionQuery 不可用（V3b 降级：归档跳过，不阻塞）')
    err.code = 'NO_SESSION_QUERY'
    throw err
  }
  const p = runtimePaths(root)
  // t14 §4.4 判据 1（短路入口）：必须在任何日志读取 / LLM 抽取 / 写盘之前返回。
  // 判据只用 sessionId 这个稳定键——updatedAt/archivedAt 每次重算、md 哈希是产物不是输入，
  // 拿它们当"变了就再归档一次"的判据，重算漂移就会变成重复归档。
  const manifestRows = readJsonl(p.manifestFile)
  const prevRow = manifestRows.find((r) => r && r.sessionId === sessionId)
  // force 仅对 source:'archive' 保留旧语义（replaySessions 靠它重抽能力）；trash 不允许 force 绕过，
  // 否则同一段会话会以另一个 episodeId 再记一次，产生重复记忆。
  const allowReplay = force === true && src === 'archive'
  // v6.2 §A：草稿可刷新/可升级。episode id 由 episodeId(sessionId) 派生，同一个会话**永远只有一行**
  // （manifest/index/md 都是按 id upsert），所以「空闲草稿 → 归档终稿 → 回收站再读」只会覆盖同一行，
  // 不会重复记一遍。反过来：已是终稿的行，任何来源都不再重记（trash 也照旧跳过）。
  const isDraftRow = Boolean(prevRow) && prevRow.status === 'draft'
  const canRefresh = isDraftRow && (src === 'idle' || src === 'archive' || src === 'trash')
  if (prevRow && !allowReplay && !canRefresh) {
    // 返回体附带既有 manifest 行（只读、不重算）：契约要求 skipped/reason/episodeId，episode 为向后兼容字段。
    return {
      skipped: true,
      reason: 'already-archived',
      sessionId: String(sessionId),
      episodeId: prevRow.id || episodeId(sessionId),
      episode: prevRow
    }
  }
  const snapshot = await readSession(sessionId)
  // F1（t12）：子代理会话默认不归档（archive.archiveSkipDelegation）。
  // 与 trash-watch 的 trashSkipDelegation 同语义：captain 的一次委派会在同一个 memory 根下
  // 产出几十条「评审/汇报」噪声情节（真实库已污染）。闸放在读 snapshot 之后——
  // 这是唯一能看到 delegationDepth 的位置，且仍在任何写盘/LLM 抽取之前。
  if (resolveArchiveSkipDelegation(root, config) && delegationDepthOf(snapshot) > 0) {
    return { skipped: true, reason: 'delegation', sessionId: String(sessionId) }
  }
  let events = snapshot?.events
  if (!Array.isArray(events)) throw new Error('readSession 返回的 events 不是数组（V3b/S0 断言）')
  // 2026-12-20：归档/空闲草稿是敏感信息最容易外溢的路径（诉求摘录会把用户原话写进 md）。
  // 在提炼任何特征、调用能力抽取之前，先把事件流里字面出现的保险箱秘密值替换为「[已脱敏]」。
  // 只对内存中的副本做替换，不改 DSH 自己的会话记录。
  try { events = redactSecrets(root, events) } catch { /* fail-open：脱敏辅助失败不阻断归档 */ }

  const features = extractFeatures(events)
  // 05-VERIFY D5：真实归档事件里出现过 turns=0、无任何文本的会话（空会话/刚建就归档），
  // 结晶会产出一条标题"未命名会话"、摘要空、triggers 只有"未命/名会"的噪声情节。
  // 这类会话没有可记忆内容，直接跳过（不写 md/manifest/index），worker 视为 skipped。
  if (!features.userTexts.length && !features.assistantTexts.length) {
    return { skipped: true, reason: 'empty-session', sessionId: String(sessionId) }
  }
  // v3.2 §1.1：价值门控（空会话之后、摘要/写盘之前 = 唯一「零写入」位置；D36/D40）
  const hasEpisode = Boolean(prevRow)
  const vcfg = resolveValueGateSettings(root, config)
  if (!force && vcfg.valueGate && !hasEpisode) {
    const startedAt = Date.now()
      const signals = extractValueSignals(events, features, vcfg) // D-VG-01：把 valueSocialMaxChars 等配置真正喂进信号层
    let verdict = judgeValue(signals, vcfg)
    // §3.3 可选 LLM 复核：默认关（Q23），只救边界带 score∈[1,minScore)
    let llmNote = null
    if (!verdict.pass && verdict.score >= 1 && vcfg.valueGateLlm && ctx) {
      try {
        const r = await classifyByLlm(ctx, { signals })
        if (r.ok) {
          const pass = r.verdict === 'valuable'
          verdict = { ...verdict, pass, code: pass ? 'ok' : 'llm-skip' }
          llmNote = {
            action: 'llm',
            code: verdict.code,
            llmVerdict: r.verdict,
            model: r.model,
            tokens: { inputTokens: Number(r.usage?.inputTokens || 0), outputTokens: Number(r.usage?.outputTokens || 0) }
          }
        }
      } catch { /* LLM 失败回退规则结论 */ }
    }
    const pass = verdict.pass
    if (!pass || vcfg.valueAuditPass) {
      auditGate(root, {
        action: pass ? 'pass' : 'skip',
        code: verdict.code,
        sessionId,
        score: verdict.score,
        signals,
        parts: verdict.parts,
        config: { valueMinScore: vcfg.valueMinScore, valueMinUserChars: vcfg.valueMinUserChars },
        elapsedMs: Date.now() - startedAt
      })
    }
    if (llmNote) auditGate(root, { ...llmNote, sessionId, score: verdict.score, signals })
    state?.valueGateBump?.({ kind: pass ? 'pass' : 'skip', code: verdict.code, sessionId })
    if (!pass) {
      return { skipped: true, reason: `no-value:${verdict.code}`, sessionId: String(sessionId), signals } // D40：零写入
    }
  } else if (force && vcfg.valueGate && !hasEpisode) {
    // D41②：显式重放 = 用户认为有价值 → 强制绕过，留 bypass 审计
    auditGate(root, { action: 'bypass', code: 'ok', sessionId, reason: 'replay' })
    state?.valueGateBump?.({ kind: 'pass', code: 'bypass', sessionId })
  }
  const { title, summary, triggers, domains = [], bucket = [UNCLASSIFIED] } = summarize(features)
  const id = episodeId(sessionId)
  // v4 ③：长会话按话题拆子节点（纯规则；单话题返回 [] → episode 不写 topics 字段）
  const topics = buildTopics(features, { id, title })
  const archivedAt = nowIso()

  // 保留首次归档时间（幂等重跑不改 createdAt）
  const prev = prevRow
  const createdAt = prev?.createdAt || archivedAt

  const header = snapshot?.session || {}
  const scope = typeof header.cwd === 'string' && header.cwd ? header.cwd : (typeof header.workspace === 'string' ? header.workspace : 'global')

  const episode = {
    id,
    sessionId: String(sessionId),
    title,
    summary,
    triggers,
    // t27：tags 原来是原始工具名（pwsh/memory_search…），既不能检索也不能读；
    // 改为领域标签，与 domains/bucket 同源。
    tags: [src === 'idle' ? 'draft' : 'archived', ...(domains.length ? domains : [UNCLASSIFIED])],
    scope,
    // D-05（t26）：归档行补齐 link 契约字段（knowledge.link 直接读写 manifest 行）。
    domains: domains.slice(),
    // v3 §5.1 / U75：bucket 是"领域桶"数组（link 后 = domains；未 link = ['unclassified']），
    // 与 knowledge.js 的 linkKnowledge 口径一致（它写的也是数组）。
    bucket: bucket.slice(),
    pinned: false,
    createdAt,
    updatedAt: archivedAt,
    archivedAt,
    turns: features.turns,
    toolCalls: features.toolCalls,
    messageCount: features.messageCount,
    schema: 2,
    summaryVersion: 2,
    source: src,
    // v6.2 §A：draft = 空闲快照（会话还没归档）。召回默认不注入（router 过滤），
    // memory_search/UI 仍可查；归档或回收站重读时原地升级为 final，不再新增行。
    status: src === 'idle' ? 'draft' : 'final',
    ...(src === 'idle' ? { partial: true } : {}),
    ...(topics.length ? { topics } : {})
  }
  // t14 §5.5：回收站来源标记（只在前端可追溯的字段，不参与判据）
  if (src === 'trash' && trashEntryId) episode.trashEntryId = String(trashEntryId)

  // v1.5.15：LLM 精炼层（混合方案）——情节摘要。
  // 失败一律回退规则摘要；草稿不调模型；同一份源文本重放/重读时沿用已有 LLM 结果，不重复花钱。
  const distillStats = { summary: 'rule', skills: { evaluated: 0, changed: 0, archived: 0, cached: 0, skipped: 0, failed: 0 } }
  if (src !== 'idle') {
    try {
      const srcHash = sourceHashOfFeatures(features)
      const cachedRow = prev && prev.summaryBy === 'llm' && prev.distill
        && prev.distill.promptVersion === DISTILL_PROMPT_VERSION && prev.distill.srcHash === srcHash ? prev : null
      if (cachedRow) {
        episode.title = cachedRow.title || episode.title
        episode.summary = cachedRow.summary || episode.summary
        episode.summaryBy = 'llm'
        episode.distill = cachedRow.distill
        distillStats.summary = 'llm'
      } else {
        const r = await refineEpisodeWithLlm({ root, episode, features, ctx, config, logger: console })
        if (r?.ok) distillStats.summary = 'llm'
        else if (r?.code && r.code !== 'disabled' && r.code !== 'no-llm') distillStats.summary = 'rule'
      }
    } catch (err) {
      console?.warn?.(`[dsh-memory-spark] 情节摘要精炼异常（回退规则摘要）：${err?.message || err}`)
    }
  }

  // 1) 详情 md（t14 §5.5：内容不变就不落盘——md 里已无随落盘时刻漂移的字段）
  const mdPath = path.join(p.sessionsDir, `${safeFileName(id)}.md`)
  const md = renderSessionMarkdown(episode, features)
  episode.contentHash = createHash('sha256').update(md, 'utf8').digest('hex').slice(0, 16)
  const prevMd = (() => { try { return readFileSync(mdPath, 'utf8') } catch { return null } })()
  if (prevMd !== md) writeAtomic(mdPath, md)
  // 2) manifest（rebuild 唯一输入）
  const manifestCount = upsertManifest(p.manifestFile, episode)
  // 3) 检索投影 index
  const indexRows = readJsonl(p.indexFile).filter((r) => r && r.sessionId !== sessionId && r.id !== id)
  indexRows.push(episode)
  writeJsonlAtomic(p.indexFile, indexRows)
  // v7 记忆卷宗：终稿写入即整理（写时整理层），draft 不参与聚类，等终稿再重建
  if (src !== 'idle') {
    try {
      const dr = rebuildDossiers(root)
      if (dr && dr.ok === false) console?.warn?.(`[dsh-memory-spark] 卷宗重建失败（归档继续）：${dr.error || 'unknown'}`)
    } catch (err) {
      console?.warn?.(`[dsh-memory-spark] 卷宗重建失败（归档继续）：${err?.message || err}`)
    }
  }
  // 3.5) 能力提取（v2 §3；失败不阻断归档）
  // t14 §4.4：只在"首次归档"（或显式 replay）时抽取——否则每次重跑都会给能力库刷一版
  // t18 §4：抽取入口可替换（`opts.deps.extract`），与 t14 的 `opts.reader` 同一风格。
  // 包一层 try：注入的执行体抛错时，归档照旧往下走，但失败**必须留痕**（否则又回到静默 warn）。
  let capabilities = { created: 0, bumped: 0, skipped: 0, unchanged: 0, failures: 0, ids: [] }
  // v6.2 §A：空闲草稿不抽能力——半成品会话抽出来的技能名/脚本只会污染能力库，
  // 能力统一等终稿（归档/回收站重读）时抽一次；此时 hasEpisode 为真但 src 不是 idle，走这条。
  if ((!hasEpisode || allowReplay) && src !== 'idle') {
    const extract = typeof deps?.extract === 'function' ? deps.extract : extractCapabilitiesForSession
    try {
      // v3.10：provenance 必须跟着来源走——回收站删除的会话同样会走这里（trash-watch → digestSession），
      // 硬编码 'archive' 会让「删除来的能力」永远自称归档，清理/审计时就分不清来源了。
      capabilities = await extract(root, {
        sessionId: String(sessionId), events, features, title, kind: src, logger: console
      })
    } catch (err) {
      recordCapabilityFailure(root, {
        sessionId, code: err?.code || 'E_EXTRACT', phase: 'extract', reason: err?.message || String(err)
      })
      capabilities = { created: 0, bumped: 0, skipped: 0, unchanged: 0, failures: 1, ids: [], error: String(err?.message || err) }
      console?.warn?.(`[dsh-memory-spark] 能力提取失败（归档继续）：${err?.message || err}`)
    }
  }
  // 3.6) 技能复核（v1.5.15）：只复核本次新抽取/升级的能力；模型判「非技能」→ 归档；失败保留原能力。
  if (Array.isArray(capabilities?.ids) && capabilities.ids.length && src !== 'idle') {
    try {
      const refine = typeof deps?.refine === 'function' ? deps.refine : refineCapabilitiesWithLlm
      const rs = await refine(root, {
        ids: capabilities.ids,
        session: { sessionId: String(sessionId), title: episode.title, summary: episode.summary, features },
        ctx, config, logger: console
      })
      if (rs && typeof rs === 'object') distillStats.skills = { ...distillStats.skills, ...rs }
    } catch (err) {
      distillStats.skills.failed += 1
      console?.warn?.(`[dsh-memory-spark] 技能复核异常（保留原能力）：${err?.message || err}`)
    }
  }
  // 4) trigger 倒排
  const index = writeTriggerIndex(root)
  writeAtomic(p.triggersFile, index.text)
  // 5) 归档清单（人类可读）
  writeJsonAtomic(path.join(p.archiveDir, 'manifest.json'), {
    updatedAt: archivedAt,
    episodes: manifestCount,
    sessions: readJsonl(p.manifestFile).filter((r) => r && r.status !== 'forgotten').map((r) => ({ sessionId: r.sessionId, id: r.id, title: r.title, archivedAt: r.archivedAt }))
  })

  return { episode, manifestCount, indexRows: indexRows.length, capabilities, partial: src === 'idle', distill: distillStats }
}

/**
 * 从 manifest 重建派生索引（ISSUE-3：只读 manifest，不枚举 session log）。
 * @param {string} root
 * @param {{hard?: boolean}} [opts]
 */
/**
 * 重放已归档会话（v2 §7.2）：manifest 为唯一输入，幂等（能力按 extractHash 去重）。
 * 单个会话失败记 skipped 继续，不整体失败。
 */
export async function replaySessions(root, ids, { sessionQuery, logger = console, config = {}, state = null, ctx = null } = {}) {
  const p = runtimePaths(root)
  // 手动遗忘是用户意志：显式重放已归档会话也不能把它复活；只看活跃行。
  const manifest = readJsonl(p.manifestFile).filter((r) => r && r.sessionId && r.status !== 'forgotten')
  const targets = Array.isArray(ids) && ids.length
    ? manifest.filter((r) => ids.includes(r.sessionId) || ids.includes(r.id))
    : manifest
  let replayed = 0
  let capabilities = 0
  let bumped = 0
  let skipped = 0
  let note = ''
  for (const row of targets) {
    try {
      // D41②：replay 强制绕过门控（用户显式点名 = 认为有价值）
      const res = await digestSession(root, row.sessionId, sessionQuery, { force: true, config, state, ctx })
      if (res?.skipped) { skipped++; continue }
      replayed++
      capabilities += res.capabilities?.created || 0
      bumped += res.capabilities?.bumped || 0
    } catch (err) {
      skipped++
      if (!note) note = `${row.sessionId}: ${String(err?.message || err)}`
      logger?.warn?.(`[dsh-memory-spark] replay 跳过 ${row.sessionId}：${err?.message || err}`)
    }
  }
  const index = writeTriggerIndex(root)
  writeAtomic(p.triggersFile, index.text)
  return { replayed, capabilities, bumped, skipped, note }
}

export function rebuildFromManifest(root, opts = {}) {
  const p = runtimePaths(root)
  // t13（P2-5）：manifest 被截断/写坏时，坏 JSON 行与缺 id 行都要能报出来。
  // 旧实现用 readJsonl，坏行静默跳过，rebuild 只会安静地少几条 episode——
  // 调用方拿到 episodes:N 也说不清「本来就这么多」还是「丢了」。
  const report = readJsonlReport(p.manifestFile)
  const identified = report.rows.filter((r) => r && r.id)
  // manifest 保留墓碑供恢复/审计；活跃派生索引只收未被手动遗忘的行。
  const manifest = identified.filter((r) => r.status !== 'forgotten')
  const droppedNoId = report.rows.length - identified.length
  const droppedLines = report.malformedLines + droppedNoId
  if (droppedLines > 0 || report.readError) {
    const parts = []
    if (report.malformedLines) parts.push(`坏 JSON ${report.malformedLines} 行`)
    if (droppedNoId) parts.push(`缺 id ${droppedNoId} 行`)
    if (report.readError) parts.push(`读失败 ${report.readError.code}`)
    opts.logger?.warn?.(`[dsh-memory-spark] rebuild 只重建 ${manifest.length} 条 episode：manifest 有 ${droppedLines} 行不可用（${parts.join('、')}）`)
  }
  if (opts.hard) {
    // hard 只清理派生投影（index/triggers），manifest 与 sessions/*.md 是重建输入/底稿，保留。
    for (const file of listDirFiles(p.sessionsDir)) {
      if (!/\.md$/.test(file)) continue
      const owned = manifest.some((r) => `${safeFileName(r.id)}.md` === file)
      // 孤立 md 大概率是手工笔记 → 保留（记录在返回值里，便于人工判断）
      if (!owned) opts.orphans = (opts.orphans || 0) + 1
    }
  }
  writeJsonlAtomic(p.indexFile, manifest)
  const index = writeTriggerIndex(root)
  writeAtomic(p.triggersFile, index.text)
  // v7 记忆卷宗：index 重建后同步重建卷宗（fail-open）
  try {
    const dr = rebuildDossiers(root)
    if (dr && dr.ok === false) opts.logger?.warn?.(`[dsh-memory-spark] 卷宗重建失败（rebuild 继续）：${dr.error || 'unknown'}`)
  } catch (err) {
    opts.logger?.warn?.(`[dsh-memory-spark] 卷宗重建失败（rebuild 继续）：${err?.message || err}`)
  }
  // manifest.json 只是人类可读缓存（真相永远是 manifest.jsonl + session log），
  // 必须在每次重建时一并刷新，否则手工删改 jsonl 后会留下自相矛盾的摘要。
  writeJsonAtomic(path.join(p.archiveDir, 'manifest.json'), {
    updatedAt: new Date().toISOString(),
    episodes: manifest.length,
    sessions: manifest.map((r) => ({ sessionId: r.sessionId, id: r.id, title: r.title, archivedAt: r.archivedAt }))
  })
  // t20-F5：空 manifest 才带提示；非空时统一返回 ''，避免调用方拿到 null 写进 schema。
  // t13（P2-5）：空 manifest 但原因是「行坏掉/缺 id」时要说清楚，别让用户以为「本来就没归档过」。
  const note = manifest.length
    ? ''
    : (droppedLines > 0
      ? `manifest 有 ${droppedLines} 行不可用（坏 JSON/缺 id），重建结果为空（V4）`
      : 'manifest 为空：尚无归档会话（V4）')
  return { episodes: manifest.length, triggers: index.count, orphans: opts.orphans || 0, droppedLines, note }
}

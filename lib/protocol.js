/**
 * 消息形状适配与注入块构造（docs/03-spec §6 / D5 / D6）。
 *
 * 为什么需要这一层：
 * - 注入点 `agent/pre-step` 的 decision.messages 是 UserMessage[]，但 `MessageBase` 未公开，
 *   正文既可能是 string 也可能是 ContentBlock[]（dsh-context 对两种形状都做了容错）。
 * - 因此本模块只做 "读取文本 / 克隆首条 user 消息并前置一个 text 块"，未知形状一律 fail open
 *   （返回 null，调用方原样返回 decision，不注入）。
 * - 不伪造 MessageBase：只 spread 原消息，故 id/time 等未知字段全部保留。
 */

import { RECALL_MARKER, RECALL_MARKERS } from './brand.js'
export { RECALL_MARKER, LEGACY_RECALL_MARKER, RECALL_MARKERS } from './brand.js'

/**
 * 从消息 content（string 或 ContentBlock[]）中拼出纯文本。
 * 2026-12-26：assistant 消息的 content 里除 text 块外还有 reasoning 块（模型思考过程，同样带 .text；
 * 实测 44 份会话日志里 assistant/message 的 reasoning 块 8619 个、text 块仅 259 个、user/message 全是 text）。
 * 只认「正文」块：type 缺省或形如 text 的块；reasoning / thinking / tool-call 等一律跳过——
 * 否则思考过程会进入 assistantTexts，经 summarize / buildTopics / renderSessionMarkdown 污染
 * 摘要结论、话题结论与『助手结论（摘录）』（28/28 份有原始日志的 episode 实测受影响）。
 */
export function messageText(message) {
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const block of content) {
      if (!block || typeof block.text !== 'string' || !block.text) continue
      const type = typeof block.type === 'string' ? block.type.trim().toLowerCase() : ''
      if (type && !/text$/.test(type)) continue
      parts.push(block.text)
    }
    return parts.join('\n')
  }
  // 有些路径把正文放在 message.text 上（容错）
  if (typeof message.text === 'string') return message.text
  return ''
}

/** 取会话事件流里第一条 user/message 的正文（archive 用）。 */
export function firstUserText(events) {
  if (!Array.isArray(events)) return ''
  for (const event of events) {
    if (event && (event.type === 'user/message')) {
      const text = messageText(event.data)
      if (text && text.trim()) return text
    }
  }
  return ''
}

/**
 * 是否已经带过召回标记（防重复注入）。
 *
 * ISSUE-6（04b 补测发现）：不能扫全部消息。本插件自己的系统提示段正文里就写着这个标记串，
 * 而 pre-step 的 messages 可能含 system/其他角色的消息 —— 扫全文会把"系统提示提到标记"
 * 误判成"本轮已注入"，于是 markInjected 之后整条会话永久不再召回。
 * 正确判据：只看**首条 user 消息**的开头文本块。
 */
export function hasRecallMarker(messages, intent) {
  if (!Array.isArray(messages)) return false
  // t20-F3：优先检查传入的意图消息（召回块就挂在它上面）；缺省退回首条 user（兼容旧调用）
  const firstUser = intent && intent.role === 'user' ? intent : messages.find((m) => m && m.role === 'user')
  if (!firstUser) return false
  const content = firstUser.content
  // 只认"块首"，不认"正文里提到"：注入永远把召块放在首条 user 消息的最前面（prependRecallBlock）
  if (typeof content === 'string') return RECALL_MARKERS.some((marker) => content.startsWith(marker))
  if (Array.isArray(content)) {
    const firstText = content.find((b) => b && b.type === 'text' && typeof b.text === 'string')
    if (firstText) return RECALL_MARKERS.some((marker) => firstText.text.trimStart().startsWith(marker))
  }
  return false
}

/**
 * 宿主侧"非用户意图"的 user 消息：source.kind 已知的注入类型（真实会话日志实测值）。
 * 见 05-VERIFY D3/D4：宿主把 plugin 块、runtime-context、skill-catalog、time-context 都当 role=user 追加。
 */
const INJECTED_SOURCE_KINDS = new Set([
  'runtime-context',
  'skill-catalog',
  'time-context',
  'context-note',
  'session-context',
  // 2026-12-24：实测会话日志里宿主写成 role=user 的其它合成消息来源（dsh 版本自带，非用户输入）：
  //   tool-jobs        「background job <id> (…) finished [status: …]」后台任务通知
  //   goal / tool-goal 「<goal_round> Objective: …」/「<goal_complete> Objective: …」目标轮次消息
  //   subagent-settled 「Background subagent <name> finished … Its closing message: …」子代理结算回调
  // 它们混进 userTexts 会污染话题标题/「需求：」/诉求摘录（实测 ep-17re65o#t3、ep-tvsn2g#t3）。
  // 注意：agent-message / agent-teams **不能按 kind 整类过滤**——旧日志里真实用户意图也可能带
  //   kind:'agent-message', form:'relay'（selftest D3/D4 的真实形状）；这两类改按文本前缀判
  //   （'Agent <name> sent a message:'、'AgentTeams automatic task assignment / message from …'）。
  'tool-jobs',
  'goal',
  'tool-goal',
  'subagent-settled'
])

/**
 * 宿主把「审批/权限/模型/政策」变更提示写成 role=user 的消息。
 *
 * 实测原文（本机 2026-12-13 至 2026-12-16 的归档里几乎每份都有）：
 *   The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".
 *
 * 它不是用户说的话，但 `source.kind` 不带注入标记（实测抓不到原始事件，只能按文本兜底），
 * 于是被 extractFeatures 收进 userTexts —— 连锁污染三处：
 *   1) 会话标题直接写成这句话（ep-kns8iz）；
 *   2) 摘要「需求：」段以它开头，用户真实意图被挤到后面（ep-1gyz2ym / ep-1grkkgu）；
 *   3) 召回词法把 approval / policy / ask / never 当高频实词，挤占真实意图的权重。
 */
export const HARNESS_NOTICE_RE = /^the user\s+(?:changed|approved|denied|rejected|selected|switched|disabled|enabled|set)\b/i

/** 一条 role=user 的消息是否是宿主注入的上下文块（不是用户真正说的话）。 */
export function isInjectedMessage(m) {
  if (!m) return false
  const kind = String(m?.source?.kind || '')
  if (kind.startsWith('plugin:')) return true
  if (INJECTED_SOURCE_KINDS.has(kind)) return true
  // 2026-12-29：free-search 插件抓取失败时写的通知同样是 role=user 的合成消息
  // （实测 source={kind:'free-search', form:'notice'}，正文 "Parallel fallback is available: web_fetch failed to fetch …"），
  // 曾漏进 ep-1a3cr1z#t2/#t4 的「需求：」。只认插件通知本身，不按 kind 整类拦。
  if (kind === 'free-search' && String(m?.source?.form || '') === 'notice') return true
  const head = messageText(m).trimStart()
  const lower = head.toLowerCase()
  if (lower.startsWith('<system-reminder')) return true
  // E1（v2 §10）：宿主曾把 plugin:dsh-vision-router 的图片历史标记记成 user/message，
  // 导致会话标题被写成 "[DVR image-history format: stable-v2]"。source.kind 缺失时按文本兜底。
  if (/^\[dvr image-history format:/i.test(head)) return true
  if (/^\[plugin:/i.test(head)) return true
  // 2026-12-21：宿主在切模型时写一条「[model changed: assistant turns above this point were generated by …]」，
  // 同样是 role=user 的宿主提示，不是用户说的话（draft ep-6/t6 的「需求：」就是它）。
  if (/^\[model changed:/i.test(head)) return true
  // 2026-12-24：source.kind 缺失时的文本兜底（会话日志里这些消息的 source.kind 实测齐全，此处防旧日志/旁路写入）。
  if (/^<goal_(?:round|complete)\b/i.test(head)) return true
  if (/^background job\s+[\w-]+\s+(?:\([\s\S]*\)\s+)?finished\s+\[status:/i.test(head)) return true
  if (/^Background subagent\s+\S+\s+finished\b/i.test(head)) return true
  if (/^Agent\s+\S+\s+sent a message:/i.test(head)) return true
  if (/^AgentTeams\s+(?:automatic task assignment|message from)\b/i.test(head)) return true
  if (/^Parallel fallback is available:/i.test(head)) return true
  if (HARNESS_NOTICE_RE.test(head)) {
    // 只有「整条消息除宿主提示外别无他物」才算注入。宿主提示与真实用户文本混在同一条消息里时
    // 必须保留这条消息（那一行由 cleanUserText 逐行剥掉），否则会连用户的真话一起丢。
    const rest = head.split('\n').map((l) => l.trim()).filter(Boolean)
      .filter((l) => !HARNESS_NOTICE_RE.test(l.replace(/^[>#]+\s*/, '')))
    if (!rest.length) return true
  }
  return false
}

/** 去掉宿主注入的方括号标记行与 system-reminder 块，只留用户真的说过的话。 */
export function cleanUserText(text) {
  if (typeof text !== 'string' || !text) return ''
  let out = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
  out = out.split(/\r?\n/).filter((line) => {
    if (/^\s*\[(?:DVR image-history format|plugin[:/][^\]]*)\]/i.test(line)) return false
    if (/^\s*\[model changed:/i.test(line)) return false
    // 审批/权限变更提示常和真实诉求同批出现（同一段多行），逐行剥掉
    if (HARNESS_NOTICE_RE.test(line.trim())) return false
    return true
  }).join('\n')
  return out.trim()
}

/** 会话标题：首条非注入用户文本的首句（去标记、≤48 字）。 */
export function titleOf(texts, fallback = '未命名会话') {
  const list = Array.isArray(texts) ? texts : [texts]
  for (const raw of list) {
    // §3 A6：标题也入库，必须先脱敏
    const cleaned = redactSecrets(cleanUserText(String(raw || '')))
    if (!cleaned) continue
    const firstLine = cleaned.split(/\n/).find((line) => line.trim()) || ''
    const sentence = firstLine.split(/[。！？；!?;]/)[0] || firstLine
    const title = truncateChars(sentence.trim(), 48)
    if (title) return title
  }
  return fallback
}

/**
 * v2.1（§16.2）：从后往前取最后一条"非注入且含文本"的 user 消息。
 * 图片-only 消息跳过但不阻断同批后一条文本；全是注入块时返回 null。
 */
export function pickIntentMessageWithText(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (isInjectedMessage(m)) continue
    const text = cleanUserText(messageText(m))
    if (text.trim().length >= 2) return m
  }
  return null
}

/**
 * 选取"用户意图"消息：从后往前第一条非注入 user 消息；全是注入块时回退到最后一条 user。
 * 只取最后一条 user 会在宿主追加尾部 system-reminder 时把提醒文本当查询（05-VERIFY D3）。
 */
export function pickIntentMessage(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (!isInjectedMessage(m)) return m
  }
  // t20-F2：全是宿主注入块 → 没有用户意图，返回 null（调用方零注入、不记 miss）
  return null
}

/**
 * 克隆首条 user 消息并在其正文前插入召回块（D6）。
 * @returns {Array|null} 新数组；形状不认识时 null（fail open）
 */
export function prependRecallBlock(messages, recallText, intent) {
  if (!Array.isArray(messages) || !messages.length) return null
  // t20-F3：挂到意图消息上；找不到时退回首条 user（fail open）
  let index = intent ? messages.indexOf(intent) : -1
  if (index < 0) index = messages.findIndex((m) => m && m.role === 'user')
  if (index < 0) return null
  const target = messages[index]
  const block = `${RECALL_MARKER}\n${recallText}`
  let content
  if (typeof target.content === 'string') {
    content = [
      { type: 'text', text: block },
      { type: 'text', text: target.content }
    ]
  } else if (Array.isArray(target.content)) {
    content = [{ type: 'text', text: block }, ...target.content]
  } else {
    return null
  }
  const next = messages.slice()
  next[index] = { ...target, content }
  return next
}

/** 控制字符清理 + 折叠空白（避免把终端控制序列写进记忆或注入）。 */
export function sanitizeText(text, maxLen = 2000) {
  if (typeof text !== 'string') return ''
  let out = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (maxLen > 0 && out.length > maxLen) out = out.slice(0, maxLen - 1) + '…'
  return out
}

/**
 * 保留版式的控制字符清理（V2-02：脚本正文专用）。
 * 去掉 \r 与除 \n/\t 外的控制字符；**不折叠空白、不断行、不改缩进**。
 */
export function stripControlKeepLayout(text, maxLen = 0) {
  if (typeof text !== 'string') return ''
  let out = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  if (maxLen > 0 && out.length > maxLen) out = out.slice(0, maxLen - 1) + '…'
  return out
}

/* 18 位居民身份证号的校验位权重与校验码表（GB 11643 / ISO 7064 MOD 11-2）。 */
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const ID_CHECK = '10X98765432'

/**
 * 判断一串数字是否「像」真的居民身份证号。
 * 三重条件：18 位形态 + 出生日期落在 1900-2100 的合法月日 + 校验位对得上。
 * 只看位数会把 sha256 片段、长订单号一起误杀；三条同时成立时误杀概率可以忽略。
 */
export function looksLikeIdCard(raw) {
  const s = String(raw || '')
  if (!/^\d{17}[\dXx]$/.test(s)) return false
  const year = Number(s.slice(6, 10))
  const month = Number(s.slice(10, 12))
  const day = Number(s.slice(12, 14))
  if (!(year >= 1900 && year <= 2100) || month < 1 || month > 12 || day < 1 || day > 31) return false
  let sum = 0
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * ID_WEIGHTS[i]
  return ID_CHECK[sum % 11] === s[17].toUpperCase()
}

/**
 * 密钥与个人证件脱敏（红线：不把密钥、身份证号写入记忆）。
 * 覆盖常见形态：sk-xxx / api_key=xxx / Bearer xxx / ghp_xxx / xoxb-xxx / AKIAxxx / 私钥块，
 * 以及**校验位成立**的 18 位身份证号。
 * 身份证号不看标签、只看校验位：记忆里出现过一次真身份证号，那次就是被摘要原样抄进去的，
 * 「等标签在同一条目里」指望不上。
 */
export function redactSecrets(text) {
  if (typeof text !== 'string') return ''
  let out = text
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private-key]')
  out = out.replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, '[REDACTED:api-key]')
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED:github-token]')
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack-token]')
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]')
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '$1 [REDACTED]')
  // 身份证号：按校验位判定，命中即整段替换（与用户口径一致：[已脱敏]）。
  // 形态是 17 位数字 + 1 位校验码（数字或 X）；摘要里常和相邻数字粘在一起，
  // 所以对每一段长数字滚窗检查自 18 位起的所有窗口，任一窗口成立就整段抹掉。
  out = out.replace(/\d{17,22}[Xx]?/g, (run) => {
    for (let i = 0; i + 18 <= run.length; i++) if (looksLikeIdCard(run.slice(i, i + 18))) return '[已脱敏]'
    return run
  })
  // V2-02：保留值前引号（旧正则吃掉开引号 → 脚本 `$token = '[REDACTED]'` 变 `$token = [REDACTED]'`）
  out = out.replace(/((?:api[_-]?key|secret|passw(?:or)?d|token|access[_-]?key)\s*[:=]\s*)(["']?)[^\s"',;]{8,}/gi, '$1$2[REDACTED]')
  return out
}

/** 组合：脱敏 + 清理 + 截断。所有写入记忆与注入的文本都应经过它。 */
export function clean(text, maxLen = 2000) {
  return sanitizeText(redactSecrets(text), maxLen)
}

/** 超长文本按字符预算截断，保留开头（召回块预算用）。 */
export function truncateChars(text, maxChars) {
  if (!text) return ''
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(0, maxChars - 1)) + '…'
}

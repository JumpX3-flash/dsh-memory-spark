/**
 * v3.1 自动知识提取（memory-plan/16-v3.1-auto-knowledge-spec.md）。
 *
 * 触发：归档 digest 成功后，同队列追加 kind:'knowledge' job（见 index.js / scheduler.js）。
 * 流程：读 ep md → 拼输入（≤8000 字符）→ redactForModel → ctx.llm.stream → JSON → G1–G10 →
 *       去重/合并（§4）→ H1–H5 决定 draft/active（§5.7）→ 写版本 + 审计 + marker。
 *
 * 纪律：
 *  - 任何失败都不得抛到归档/召回主流程：外层 try/catch，只写 marker + 审计。
 *  - 不读 DSH 会话日志（只读 md + 索引行），与 session-query 解耦。
 *  - 预算：单会话 1 次调用；每日 ≤20 会话（state.autoExtract）。
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import {
  runtimePaths, readJsonl, readJson, writeJsonAtomic, writeAtomic, nowIso, safeFileName
} from './fs.js'
import { truncateChars, redactSecrets } from './protocol.js'
import { tokenize } from './lexical.js'
import {
  KNOWLEDGE_SCHEMA, buildKnowledgeIndexRow, knowledgeId, loadKnowledgeHead, listKnowledgeHeads,
  loadKnowledgeIndex, normalizeWeights, writeKnowledgeVersion, appendKnowledgeAudit, weightsMap
} from './knowledge.js'
import { PLUGIN_VERSION } from './version.js'

export const AUTO_DEFAULTS = Object.freeze({
  maxInputChars: 8000,
  // t27：800 对推理型模型不够（思考 token 也吃这个预算），实测 17 次自动抽取全部
  // reason='empty'（model=deepseek-flash）。抬到 2400，并为"被 maxTokens 截断"单独出码。
  maxOutputTokens: 2400,
  maxItems: 3,
  maxSessionsPerDay: 20,
  timeoutMs: 60_000,
  retryFailedOnce: true,
  autoMinConfidence: 0.6,
  autoActivateMinConfidence: 0.8,
  // 自动生效的第二把锁：模型自报“很确定”不算数，本地证据校准分也必须过线。
  autoActivateLocalFloor: 0.75,
  temperature: 0.1
})

export const AUTO_EXTRACT_SYSTEM_V1 = `你是「长期记忆」的知识抽取器。输入是一个已完成会话的归档摘要。你的任务是判断：这段对话里是否存在
**值得下次开工前复用的知识**，并把它结构化成 JSON。

只接受这五类（满足其一才产出）：
K1 方法：可复用的步骤序列（含前提与适用边界），不是"做了什么"的流水账。
K2 参数与方向：某个因素变化会推动结论朝哪个方向走（direction=up/down），可带相对权重。
K3 纠正：用户改口、推翻前结论、指出上一版错误——必须写清"旧说法 → 新说法"。
K4 决策与理由：在 A/B 之间选了 X，以及为什么（理由本身是可复用的判断）。
K5 有效事实：经过验证的阈值/配置/环境事实（例如"某操作在某条件下必然失败"）。

一律拒绝：空泛总结（"梳理了整体流程""按需求完成了改造"）、一次性事件（"今天装了 X"）、
无结论的代码/文件清单、未验证的猜测、凭证与个人信息、纯情绪表达。

硬规则：
1. 每个条目必须带至少 1 条 evidence.quote，且 quote 必须逐字摘自输入的原文（不要改写、不要拼接）。
2. 每条必须带至少 1 个 parameter（key 用小写英文与下划线，direction 取 up/down/none，weight 为 0.02–0.60）。
3. 最多 3 条；宁少勿多。没有知识就返回 {"knowledge":[]}。
4. 只输出 JSON，不要解释、不要 Markdown 代码围栏。

输出 schema：
{"knowledge":[{"domain":"≤24字","problemClass":"≤48字","title":"≤120字",
 "method":{"summary":"≤400字，一句话说清方法","steps":[{"action":"≤200字"}],"whenToUse":"≤300字","counterExamples":["≤200字"]},
 "parameters":[{"key":"snake_case","label":"≤40字","direction":"up|down|none","weight":0.02,"min":0,"max":1,"step":0.05}],
 "triggers":["≤6 个短词"],"evidence":[{"kind":"user|assistant","quote":"逐字原文 ≤200字"}],
 "confidence":0.0,"rationale":"≤200字，为什么这算知识"}]}`

const VAGUE_RE = /总结|整体|按要求|流程梳理|完善|优化了|跟进|推进/
const METHOD_VERB_RE = /先|再|用|改为|避免|优先|必须|应当/

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)) }

function stripWs(text) { return String(text || '').replace(/\s+/g, '') }

function round4(n) { return Math.round(Number(n) * 10000) / 10000 }

// ---------------------------------------------------------------------------
// P0-2 证据链：把模型给的 quote 锚回原文（quote/offset 一律取自原文本身）
// ---------------------------------------------------------------------------

const EVIDENCE_QUOTE_MAX = 160
const EVIDENCE_QUOTE_MIN = 8

function isHighSurrogate(text, index) {
  const code = String(text).charCodeAt(index)
  return code >= 0xd800 && code <= 0xdbff
}

/** 按 UTF-16 长度截断，且不把代理对劈成两半（劈开会让 quote 在原文里 indexOf 不到）。 */
function cutCharsSafely(text, max) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  let end = max
  if (end > 0 && end < s.length && isHighSurrogate(s, end - 1)) end -= 1
  return s.slice(0, end)
}

/** 空白序列折成单空格，并记录每个输出字符在原文里的下标。 */
function collapseWhitespace(text) {
  const md = String(text ?? '')
  const chars = []
  const map = []
  let prevSpace = false
  for (let i = 0; i < md.length; i += 1) {
    const ch = md[i]
    if (/\s/.test(ch)) {
      if (!prevSpace && chars.length) { chars.push(' '); map.push(i) }
      prevSpace = true
      continue
    }
    prevSpace = false
    chars.push(ch)
    map.push(i)
  }
  return { text: chars.join(''), map }
}

/** 去掉全部空白，并记录每个保留字符在原文里的下标。 */
function stripWhitespaceWithMap(text) {
  const md = String(text ?? '')
  const chars = []
  const map = []
  for (let i = 0; i < md.length; i += 1) {
    const ch = md[i]
    if (/\s/.test(ch)) continue
    chars.push(ch)
    map.push(i)
  }
  return { text: chars.join(''), map }
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let n = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return n
    n += 1
    from = at + Math.max(1, needle.length)
  }
}

/**
 * 证据定位器：md → (rawQuote → {ok, quote, offset, match, occurrences})。
 * 三级定位，越靠前越可信：exact（逐字命中）→ normalized（只差空白，折叠后命中）
 * → stripped（空白被吃掉，去空白后命中）。三级都把命中段落 **从原文切片** 回来，
 * 因此 `quote === md.slice(offset, offset + quote.length)` 恒成立，不存在拼接。
 */
export function createEvidenceMatcher(mdText) {
  const md = String(mdText ?? '')
  let collapsed = null
  let stripped = null

  const finish = (start, end, match, occurrences) => {
    let s = start
    const e = Math.min(end, start + EVIDENCE_QUOTE_MAX)
    while (s < e && /\s/.test(md[s])) s += 1
    const quote = cutCharsSafely(md.slice(s, e), EVIDENCE_QUOTE_MAX).replace(/\s+$/, '')
    if (stripWs(quote).length < EVIDENCE_QUOTE_MIN) return { ok: false, code: 'G7-evidence', reason: 'too-short' }
    return { ok: true, quote, offset: s, match, occurrences }
  }

  const attempt = (probe) => {
    if (!probe) return null
    // 1) exact：模型原样抄了原文（最常见，也最可信）
    const exactAt = md.indexOf(probe)
    if (exactAt >= 0) return finish(exactAt, exactAt + probe.length, 'exact', countOccurrences(md, probe))

    // 2) normalized：只差空白（换行/缩进/全角空格）→ 折叠空白定位后回填原文那一段
    if (!collapsed) collapsed = collapseWhitespace(md)
    const probeCollapsed = probe.replace(/\s+/g, ' ')
    if (probeCollapsed) {
      const at = collapsed.text.indexOf(probeCollapsed)
      if (at >= 0) {
        const last = at + probeCollapsed.length - 1
        return finish(collapsed.map[at], collapsed.map[last] + 1, 'normalized', countOccurrences(collapsed.text, probeCollapsed))
      }
    }

    // 3) stripped：模型把换行拼平了 → 去空白后定位（容忍度最高，评分最低）
    if (!stripped) stripped = stripWhitespaceWithMap(md)
    const probeStripped = stripWs(probe)
    const at3 = probeStripped ? stripped.text.indexOf(probeStripped) : -1
    if (at3 >= 0) {
      const last = at3 + probeStripped.length - 1
      return finish(stripped.map[at3], stripped.map[last] + 1, 'stripped', countOccurrences(stripped.text, probeStripped))
    }
    return null
  }

  return function locate(rawQuote) {
    const asked = String(rawQuote ?? '').trim()
    if (!asked) return { ok: false, code: 'G7-evidence', reason: 'empty' }
    const probe = cutCharsSafely(asked, EVIDENCE_QUOTE_MAX).trim()
    if (stripWs(probe).length < EVIDENCE_QUOTE_MIN) return { ok: false, code: 'G7-evidence', reason: 'too-short' }

    // 模型给了超长引文时：长前缀定位不到就退回更短前缀——退回的仍然是原文切片，不做任何拼接。
    const probes = [probe]
    for (const len of [120, 80, 60]) {
      if (asked.length > len && probe.length > len) probes.push(cutCharsSafely(asked, len).trim())
    }
    for (const p of probes) {
      if (stripWs(p).length < EVIDENCE_QUOTE_MIN) continue
      const hit = attempt(p)
      if (hit) return hit
    }
    return { ok: false, code: 'G7-evidence', reason: 'not-found' }
  }
}

// 否定 / 例外信号：只认"这条知识本身的适用性被打了折扣"的说法，
// 不把「避免追高」这类正常方法动词当否定（否则好知识反被扣分）。
const NEGATION_RE = /(不适用|不成立|失效|未必|不一定|不推荐|禁止|切勿)/
const EXCEPTION_RE = /(例外|除了|除非|但需注意|有时不)/

function linearScore(x, x0, y0, x1, y1) {
  if (!(x1 > x0)) return y1
  if (x <= x0) return y0
  if (x >= x1) return y1
  return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0)
}

/**
 * P0-2 置信度：把本地可核验的信号算成 0..1。
 * confidence = clamp(0.55·model + 0.45·quality − 惩罚, 0.05, 0.98)
 * quality = 0.30·证据条数 + 0.28·引文长度 + 0.18·原文长度 + 0.14·复现次数 + 0.10·匹配强度
 * 公式与取值理由见 docs/knowledge-evidence-2026-12-17.md。
 */
export function scoreConfidence({
  modelConfidence = 0,
  evidenceCount = 0,
  quoteChars = 0,
  mdChars = 0,
  occurrences = 1,
  matchScore = 1,
  summary = ''
} = {}) {
  const model = clamp(Number(modelConfidence) || 0, 0, 1)
  const n = Math.max(0, Number(evidenceCount) || 0)
  const evidenceScore = n >= 3 ? 1 : n === 2 ? 0.8 : n === 1 ? 0.6 : 0
  const quoteScore = quoteChars >= 60
    ? 1
    : quoteChars >= 12
      ? linearScore(quoteChars, 12, 0.6, 60, 1)
      : linearScore(quoteChars, 8, 0.45, 12, 0.6)
  const contextScore = mdChars >= 4000
    ? 1
    : mdChars >= 500
      ? linearScore(mdChars, 500, 0.75, 4000, 1)
      : linearScore(mdChars, 0, 0.5, 500, 0.75)
  const occurrenceScore = occurrences >= 3 ? 1 : occurrences === 2 ? 0.92 : occurrences === 1 ? 0.85 : 0.6
  const match = clamp(Number(matchScore) || 0, 0, 1)
  const quality = 0.30 * evidenceScore + 0.28 * quoteScore + 0.18 * contextScore + 0.14 * occurrenceScore + 0.10 * match
  const text = String(summary || '')
  const penalty = (NEGATION_RE.test(text) ? 0.03 : 0) + (EXCEPTION_RE.test(text) ? 0.03 : 0)
  const confidence = round4(clamp(0.55 * model + 0.45 * quality - penalty, 0.05, 0.98))
  return {
    confidence,
    modelConfidence: round4(model),
    quality: round4(quality),
    signals: {
      evidenceScore: round4(evidenceScore),
      quoteScore: round4(quoteScore),
      contextScore: round4(contextScore),
      occurrenceScore: round4(occurrenceScore),
      matchScore: round4(match),
      penalty: round4(penalty),
      evidenceCount: n,
      quoteChars: Math.round(Number(quoteChars) || 0),
      mdChars: Math.round(Number(mdChars) || 0),
      occurrences
    }
  }
}

export function autoMarkerDir(root) {
  return path.join(runtimePaths(root).knowledgeDir, '.auto')
}

export function autoMarkerFile(root, sessionId) {
  return path.join(autoMarkerDir(root), `${safeFileName(sessionId)}.json`)
}

export function readAutoMarker(root, sessionId) {
  return readJson(autoMarkerFile(root, sessionId), null)
}

export function writeAutoMarker(root, sessionId, marker) {
  mkdirSync(autoMarkerDir(root), { recursive: true })
  const file = autoMarkerFile(root, sessionId)
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeAtomic(tmp, JSON.stringify(marker, null, 2))
  try {
    // writeAtomic 已含 rename；这里再原子替换一次兼容 Windows
    writeJsonAtomic(file, marker)
    try { unlinkSync(tmp) } catch { /* ignore */ }
  } catch { /* marker 失败不影响主流程 */ }
}

/** v3.1 §2.2：模型输入脱敏（在 redactSecrets 之上扩展路径/邮箱/Bearer）。 */
export function redactForModel(text) {
  let out = redactSecrets(String(text || ''))
  out = out.replace(/sk-[A-Za-z0-9_-]{16,}/g, '‹secret›')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '‹secret›')
    .replace(/AKIA[0-9A-Z]{16}/g, '‹secret›')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '‹secret›')
    .replace(/((?:api[_-]?key|token|password|passwd|secret)\s*[:=]\s*)\S+/gi, '$1‹secret›')
    .replace(/Bearer\s+[A-Za-z0-9._-]{12,}/g, 'Bearer ‹secret›')
    .replace(/C:\\Users\\[^\\\s]+/g, '‹home›')
    .replace(/\/home\/[^/\s]+/g, '‹home›')
    .replace(/\/Users\/[^/\s]+/g, '‹home›')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '‹email›')
  return out
}

function hasSecret(text) {
  return /sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{12,}/.test(String(text || ''))
}

// ---------------------------------------------------------------------------
// §2.1 输入拼装
// ---------------------------------------------------------------------------

/** 把 md 按 `## ` 切节；返回 [{title, body}]。 */
export function splitMdSections(md) {
  const text = String(md || '')
  const parts = []
  let current = { title: '', body: '' }
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) {
      if (current.title || current.body) parts.push(current)
      current = { title: line.slice(3).trim(), body: '' }
    } else {
      current.body += `${line}\n`
    }
  }
  if (current.title || current.body) parts.push(current)
  return parts
}

const KEEP_ORDER = ['摘要', '用户诉求', '助手结论']

/** v3.1 §2.1：确定性截断（A + D + C 先占位，B 用余量；按节优先级砍，记截断段数）。 */
export function buildInput({ episode, md, rows = [], maxChars = AUTO_DEFAULTS.maxInputChars }) {
  const aLine = [
    `id: ${episode?.id || ''}`,
    `title: ${truncateChars(episode?.title || '', 200)}`,
    `summary: ${truncateChars(episode?.summary || '', 400)}`,
    `triggers: ${(episode?.triggers || []).slice(0, 8).join(', ')}`,
    `archivedAt: ${episode?.archivedAt || ''}`,
    `turns: ${episode?.turns ?? ''}`,
    `messageCount: ${episode?.messageCount ?? ''}`
  ].join('\n')
  const a = `## 情节摘要\n${truncateChars(aLine, 800)}\n`
  const cRows = rows.slice(0, 30).map((r) => `- ${r.domain || '?'} / ${r.problemClass || '?'} / ${truncateChars(r.title || '', 60)} [${r.status || 'active'}]`)
  const c = `## 现有知识清单（别重复造）\n${truncateChars(cRows.join('\n'), 1200)}\n`
  const d = `## 指令\n按 system 段规则，从上面的归档摘要中抽取可复用知识；只输出 JSON。\n`
  const fixed = a.length + c.length + d.length
  const budget = Math.max(0, maxChars - fixed)

  let b = ''
  let droppedSections = 0
  const sections = splitMdSections(md)
  if (sections.length === 0 && md) {
    b = truncateChars(String(md), budget)
  } else {
    const priority = (s) => {
      const i = KEEP_ORDER.findIndex((k) => s.title.includes(k))
      return i === -1 ? KEEP_ORDER.length : i
    }
    const sorted = [...sections].sort((x, y) => priority(x) - priority(y))
    const kept = []
    let used = 0
    let dropped = 0
    for (const s of sorted) {
      const piece = `## ${s.title}\n${s.body}`
      if (used + piece.length <= budget) {
        kept.push(piece)
        used += piece.length
      } else if (used + piece.length <= budget + 200 && kept.length === 0) {
        kept.push(truncateChars(piece, budget))
        used = budget
        dropped += 1
      } else {
        dropped += 1
      }
    }
    b = kept.join('\n')
    if (dropped) b += `\n…（已截断 ${dropped} 段）`
    if (b.length > budget) b = truncateChars(b, budget)
    droppedSections = dropped
  }
  droppedSections = droppedSections || 0
  const user = `${a}${c}${d}\n## 情节正文\n${b}`
  return {
    text: truncateChars(user, maxChars),
    chars: Math.min(user.length, maxChars),
    truncatedSections: droppedSections,
    sectionCount: sections.length
  }
}

// ---------------------------------------------------------------------------
// §2.4 模型路由
// ---------------------------------------------------------------------------

async function resolveModel(ctx, settings) {
  const explicit = String(settings.autoModel || '').trim()
  if (explicit && explicit.includes('/')) {
    const [provider, ...rest] = explicit.split('/')
    if (provider && rest.join('/')) return { provider, model: rest.join('/') }
  }
  try {
    const def = ctx?.get?.('agentDefaultModel')
    const sel = typeof def?.currentSelection === 'function' ? def.currentSelection() : def?.currentSelection
    if (sel && typeof sel === 'object' && sel.provider && sel.model) {
      return { provider: String(sel.provider), model: String(sel.model), reasoningEffort: sel.reasoningEffort }
    }
  } catch { /* ignore */ }
  try {
    const llm = ctx?.get?.('llm')
    if (!llm) return null
    let providers = typeof llm.listProviders === 'function' ? await llm.listProviders() : []
    if (!Array.isArray(providers)) providers = []
    for (const p of providers) {
      const id = typeof p === 'string' ? p : (p?.id || p?.provider)
      if (!id) continue
      if (p && typeof p === 'object' && p.ok === false) continue
      let models = typeof llm.listModels === 'function' ? await llm.listModels(id) : []
      if (!Array.isArray(models) || !models.length) continue
      const m = models[0]
      const model = typeof m === 'string' ? m : (m?.id || m?.model)
      if (model) return { provider: String(id), model: String(model) }
    }
  } catch { /* ignore */ }
  return null
}

// ---------------------------------------------------------------------------
// §2.5 调用
// ---------------------------------------------------------------------------

export async function callExtractLlm(ctx, { system, user, model, timeoutMs = AUTO_DEFAULTS.timeoutMs, maxTokens = AUTO_DEFAULTS.maxOutputTokens }) {
  const llm = ctx?.get?.('llm')
  if (!llm || typeof llm.stream !== 'function') return { ok: false, code: 'no-llm' }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs)
  timer?.unref?.()
  let out = ''
  let usage = null
  let finishReason = null
  try {
    const it = llm.stream({
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens,
      temperature: AUTO_DEFAULTS.temperature,
      purpose: 'dsh-memory-spark:auto-extract',
      signal: ac.signal
    })
    // t27：文本可能只以 block-end（完整文本块）形式到达，旧实现只认 text-delta，
    // 于是"有内容却判 empty"。两条路都收，按 index 排序兜底。
    const blocks = new Map()
    for await (const chunk of it) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        out += chunk.text
        if (typeof chunk.index === 'number') blocks.set(chunk.index, (blocks.get(chunk.index) || '') + chunk.text)
      } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
        const idx = typeof chunk.block.index === 'number' ? chunk.block.index : (typeof chunk.index === 'number' ? chunk.index : blocks.size)
        blocks.set(idx, chunk.block.text)
      } else if (chunk.type === 'finish') {
        usage = chunk.usage || usage
        finishReason = chunk.finish?.reason || finishReason
      }
    }
    if (!out.trim() && blocks.size) {
      out = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).join('')
    }
  } catch (err) {
    const aborted = ac.signal.aborted || /abort|timeout/i.test(String(err?.name || err?.message || ''))
    return { ok: false, code: aborted ? 'timeout' : 'llm-error', error: truncateChars(String(err?.message || err), 200), usage }
  } finally {
    clearTimeout(timer)
  }
  const reasonKind = typeof finishReason === 'string' ? finishReason : finishReason?.kind
  if (reasonKind === 'aborted' || reasonKind === 'timeout') return { ok: false, code: 'timeout', usage }
  if (reasonKind === 'error') return { ok: false, code: 'llm-error', usage }
  const text = out.trim()
  // 空文本分两种：被 maxTokens 截断（可诊断：调大预算/换模型）vs 真没输出
  if (!text) return { ok: false, code: reasonKind === 'length' ? 'truncated' : 'empty', usage, finishReason: reasonKind || null }
  return { ok: true, text, usage }
}

// ---------------------------------------------------------------------------
// §3.2 解析 + G1–G9
// ---------------------------------------------------------------------------

export function parseExtraction(text) {
  let raw = String(text || '').trim()
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start !== -1 && end > start) raw = raw.slice(start, end + 1)
  try {
    const obj = JSON.parse(raw)
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.knowledge)) return { ok: false, code: 'invalid-json' }
    return { ok: true, items: obj.knowledge }
  } catch {
    return { ok: false, code: 'invalid-json' }
  }
}

function normalizeTriggers(item) {
  const out = []
  for (const t of Array.isArray(item?.triggers) ? item.triggers : []) {
    const s = truncateChars(String(t || '').trim(), 40)
    if (s && !out.includes(s)) out.push(s)
  }
  if (out.length === 0) {
    const fallback = truncateChars(String(item?.problemClass || item?.title || '').replace(/[，,。.\/|]/g, ' ').trim(), 40)
    if (fallback) out.push(fallback)
  }
  return out.slice(0, 6)
}

/**
 * 单条闸门：返回 {ok, code, item}。
 * mdText 只用于 G7（去空白后 quote 是输入正文子串）。
 */
export function gateItem(raw, { md, minConfidence = AUTO_DEFAULTS.autoMinConfidence } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, code: 'G-schema' }

  const domain = truncateChars(String(raw.domain || '').trim(), 24) || '通用'
  const title = truncateChars(String(raw.title || '').trim(), 120)
  const problemClassRaw = truncateChars(String(raw.problemClass || '').trim(), 48)
  const problemClass = problemClassRaw || truncateChars(title, 20) || '未命名问题'
  if (!title) return { ok: false, code: 'G3-label' }
  if (domain.length < 1 || domain.length > 24) return { ok: false, code: 'G3-label' }
  if (problemClass.length < 1 || problemClass.length > 48) return { ok: false, code: 'G3-label' }

  const summary = truncateChars(String(raw.method?.summary || '').trim(), 400)
  if (summary.length < 12) return { ok: false, code: 'G4-vague' }
  if (VAGUE_RE.test(summary)) return { ok: false, code: 'G4-vague' }

  const stepsRaw = Array.isArray(raw.method?.steps) ? raw.method.steps : []
  if (stepsRaw.length < 1 || stepsRaw.length > 12) return { ok: false, code: 'G5-steps' }
  const steps = []
  for (const s of stepsRaw) {
    const action = truncateChars(String(s?.action || s || '').trim(), 200)
    if (action.length < 6 || action.length > 200) return { ok: false, code: 'G5-steps' }
    steps.push({ n: steps.length + 1, action })
  }

  const paramsRaw = Array.isArray(raw.parameters) ? raw.parameters : []
  if (paramsRaw.length < 1 || paramsRaw.length > 12) return { ok: false, code: 'G6-params' }
  const parameters = []
  const keys = new Set()
  for (const p of paramsRaw) {
    const key = String(p?.key || '').trim()
    if (!/^[a-z_]{2,32}$/.test(key) || keys.has(key)) return { ok: false, code: 'G6-params' }
    keys.add(key)
    const direction = String(p?.direction || 'none')
    if (!['up', 'down', 'none'].includes(direction)) return { ok: false, code: 'G6-params' }
    const weight = Number(p?.weight)
    if (!(Number.isFinite(weight) && weight >= 0.02 && weight <= 0.60)) return { ok: false, code: 'G6-params' }
    const min = Number.isFinite(Number(p?.min)) ? Number(p.min) : 0
    const max = Number.isFinite(Number(p?.max)) ? Number(p.max) : 1
    if (!(min >= 0 && min < max && max <= 1)) return { ok: false, code: 'G6-params' }
    parameters.push({
      key,
      label: truncateChars(String(p?.label || key).trim(), 40),
      direction,
      weight,
      min,
      max,
      step: Number.isFinite(Number(p?.step)) ? Number(p.step) : undefined
    })
  }
  const norm = normalizeWeights(parameters)
  if (!norm.ok) return { ok: false, code: 'G6-weights' }

  const evidenceRaw = Array.isArray(raw.evidence) ? raw.evidence : []
  if (evidenceRaw.length < 1) return { ok: false, code: 'G7-evidence' }
  // P0-2：不再只做"去空白子串"校验——把 quote 锚回原文并取回 offset。
  // 原文里找不到就是 G7；找到了也只能用原文切片（模型无法通过"改写"混进证据）。
  const locate = createEvidenceMatcher(md)
  const located = []
  for (const e of evidenceRaw) {
    const hit = locate(e?.quote)
    if (!hit.ok) return { ok: false, code: 'G7-evidence' }
    located.push({
      kind: ['user', 'assistant'].includes(e?.kind) ? e.kind : 'assistant',
      quote: hit.quote,
      offset: hit.offset,
      occurrences: hit.occurrences,
      matchScore: hit.match === 'exact' ? 1 : hit.match === 'normalized' ? 0.75 : 0.65
    })
  }
  const evidence = located.map((e) => ({ kind: e.kind, quote: e.quote, offset: e.offset }))

  const confidence = Number(raw.confidence)
  if (!(Number.isFinite(confidence) && confidence >= 0 && confidence <= 1)) return { ok: false, code: 'G8-confidence' }
  if (confidence < minConfidence) return { ok: false, code: 'G8-confidence' }

  // P0-2：模型自报的 confidence 只当信号（modelConfidence），
  // 落库的 confidence 由本地可核验的信号算出（引文长度/原文长度/复现次数/匹配强度/否定例外）。
  const scored = scoreConfidence({
    modelConfidence: confidence,
    evidenceCount: evidence.length,
    quoteChars: located.reduce((s, e) => s + e.quote.length, 0) / located.length,
    mdChars: String(md || '').length,
    occurrences: Math.max(...located.map((e) => e.occurrences || 1)),
    matchScore: located.reduce((s, e) => s + e.matchScore, 0) / located.length,
    summary
  })

  const joined = `${summary}\n${steps.map((s) => s.action).join('\n')}\n${evidence.map((e) => e.quote).join('\n')}`
  if (hasSecret(joined)) return { ok: false, code: 'G9-secret' }

  const item = {
    domain,
    problemClass,
    title,
    intent: truncateChars(String(raw.intent || summary), 400),
    method: {
      summary,
      steps,
      whenToUse: truncateChars(String(raw.method?.whenToUse || '').trim(), 300),
      counterExamples: (Array.isArray(raw.method?.counterExamples) ? raw.method.counterExamples : [])
        .map((s) => truncateChars(String(s || '').trim(), 200)).filter(Boolean).slice(0, 8)
    },
    parameters: norm.params,
    triggers: normalizeTriggers(raw),
    evidence,
    confidence: scored.confidence,
    modelConfidence: scored.modelConfidence,
    confidenceSignals: scored.signals,
    rationale: truncateChars(String(raw.rationale || '').trim(), 200)
  }
  return { ok: true, item }
}

// ---------------------------------------------------------------------------
// §4 键与决策
// ---------------------------------------------------------------------------

export function normalizeMethod(summary) {
  return String(summary || '').replace(/[\s\p{P}]/gu, '').toLowerCase()
}

export function methodKeyOf(domain, summary) {
  return sha256(`${domain}|${normalizeMethod(summary)}`).slice(0, 8)
}

export function contentHashOf(domain, methodKey, parameters) {
  const keys = (parameters || []).map((p) => p.key).sort().join(',')
  return sha256(`${domain}|${methodKey}|${keys}`).slice(0, 16)
}

/** §4.2 决策表：返回 {action:'create'|'merge'|'skip', matched, reason} */
export function planMerge(item, heads) {
  const mkey = methodKeyOf(item.domain, item.method.summary)
  const chash = contentHashOf(item.domain, mkey, item.parameters)
  const sameDomain = (heads || []).filter((r) => r && r.domain === item.domain && r.status !== 'deleted')
  const matched = sameDomain.find((r) => methodKeyOf(r.domain, r.method?.summary || '') === mkey)
  if (!matched) return { action: 'create', methodKey: mkey, contentHash: chash }
  const status = matched.status || 'active'
  if (status === 'draft') {
    if (matched.contentHash && matched.contentHash === chash) return { action: 'skip', reason: 'duplicate', matched: matched.id, methodKey: mkey, contentHash: chash }
    return { action: 'merge', matched: matched.id, methodKey: mkey, contentHash: chash }
  }
  return { action: 'skip', reason: 'shadowed', matched: matched.id, methodKey: mkey, contentHash: chash }
}

// ---------------------------------------------------------------------------
// §5.7 高置信自动生效
// ---------------------------------------------------------------------------

export function decideActivation(item, {
  mode = 'high',
  activateMin = AUTO_DEFAULTS.autoActivateMinConfidence,
  localFloor = AUTO_DEFAULTS.autoActivateLocalFloor
} = {}) {
  const reasons = []
  if (mode !== 'high') return { activate: false, reason: 'mode-draft', failed: reasons }
  if (!Array.isArray(item.evidence) || item.evidence.length < 1) { reasons.push('H1') }
  // P0-2：H2 判的是"模型有多确定"（modelConfidence），不是我们校准后的置信度；
  // 否则公式一改，自动生效的线上行为就跟着漂。缺 modelConfidence 的老 item 回退到 confidence。
  const activationConfidence = Number(item.modelConfidence ?? item.confidence)
  if (!(activationConfidence >= activateMin)) { reasons.push('H2') }
  const stepsOk = (item.method?.steps || []).length >= 1
  const paramsOk = (item.parameters || []).length >= 1
  const triggersOk = (item.triggers || []).length >= 1
  const summaryOk = String(item.method?.summary || '').length >= 12
  const whenOk = String(item.method?.whenToUse || '').trim().length > 0
  if (!(stepsOk && paramsOk && triggersOk && summaryOk && whenOk)) reasons.push('H3')
  if (VAGUE_RE.test(item.method?.summary || '') || !METHOD_VERB_RE.test(item.method?.summary || '')) reasons.push('H4')
  const rationaleOk = Number.isFinite(activationConfidence) && String(item.rationale || '').trim().length >= 10
  if (!rationaleOk) reasons.push('H5')
  // P1：模型自报高置信不等于证据充分；校准分不过线只进待确认，不自动写入 active 记忆。
  if (!(Number(item.confidence) >= Number(localFloor))) reasons.push('H6')
  if (reasons.length) return { activate: false, reason: 'low-confidence', failed: reasons }
  return { activate: true, reason: 'high-confidence', failed: [] }
}

// ---------------------------------------------------------------------------
// 记录写入
// ---------------------------------------------------------------------------

function buildAutoRecord(item, { id, version, parentVersion, status, episode, sessionId, model, usage, activated, reason, prev }) {
  const now = nowIso()
  const evidence = []
  const seen = new Set()
  const pushEvidence = (e) => {
    const key = `${e.episodeId || ''}|${stripWs(e.quote || e.note || '')}`
    if (seen.has(key)) return
    seen.add(key)
    evidence.push(e)
  }
  for (const e of (prev?.evidence || [])) pushEvidence(e)
  // P0-2：证据落库时带上 offset（quote 在会话 md 里的字符下标），这样"这条知识出自原文哪一段"
  // 是可复核的：md.slice(offset, offset + quote.length) === quote。
  for (const e of (item.evidence || [])) {
    pushEvidence({
      kind: e.kind,
      quote: e.quote,
      ...(Number.isInteger(e.offset) && e.offset >= 0 ? { offset: e.offset } : {}),
      episodeId: episode?.id || null,
      sessionId: String(sessionId),
      ts: now
    })
  }
  const triggers = []
  for (const t of [...(prev?.triggers || []), ...(item.triggers || [])]) {
    const s = truncateChars(String(t || ''), 40)
    if (s && !triggers.includes(s)) triggers.push(s)
  }
  const params = item.parameters.map((p) => ({
    key: p.key,
    label: p.label || p.key,
    direction: p.direction,
    weight: p.weight,
    min: p.min,
    max: p.max,
    ...(p.step != null ? { step: p.step } : {}),
    evidence: [],
    updatedAt: now
  }))
  return {
    schema: KNOWLEDGE_SCHEMA,
    id,
    version,
    parentVersion,
    status,
    domain: item.domain,
    domainAliases: prev?.domainAliases || [],
    problemClass: item.problemClass,
    problemClassAliases: prev?.problemClassAliases || [],
    title: item.title || prev?.title || '未命名',
    intent: item.intent || '',
    triggers: triggers.slice(0, 20),
    method: item.method,
    parameters: params,
    normalized: true,
    bias: 0,
    adjustRules: [],
    promptSnippet: '',
    evidence: evidence.slice(-20),
    reviews: [],
    stats: {
      runs: Math.min(20, Number(prev?.stats?.runs || 0) + 1),
      hits: 0,
      misses: 0,
      openReviews: 0,
      normalizeFailed: 0,
      lastRunAt: now,
      lastReviewAt: null
    },
    createdAt: prev?.createdAt || now,
    updatedAt: now,
    // confidence = 校准后的规则分（沿用"合并取 max"的旧语义）；modelConfidence = 模型自报值，两者都留档
    confidence: Math.max(Number(prev?.confidence || 0), Number(item.confidence || 0)),
    modelConfidence: Math.max(Number(prev?.modelConfidence || 0), Number(item.modelConfidence ?? item.confidence ?? 0)),
    // 最新一次打分的信号明细：让「为什么是这个 confidence」可解释（不参与合成，也不进索引）
    confidenceSignals: item.confidenceSignals || prev?.confidenceSignals || {},
    contentHash: contentHashOf(item.domain, methodKeyOf(item.domain, item.method.summary), item.parameters),
    sourceEpisodeId: prev?.sourceEpisodeId || episode?.id || null,
    auto: {
      at: now,
      model: { provider: model?.provider || '', model: model?.model || '' },
      tokens: {
        inputTokens: Number(usage?.inputTokens || usage?.promptTokens || 0),
        outputTokens: Number(usage?.outputTokens || usage?.completionTokens || 0)
      },
      runs: Math.min(20, Number(prev?.auto?.runs || 0) + 1),
      activated: activated ? 'active' : 'draft',
      reason
    },
    generator: { kind: 'auto-extract', at: now, pluginVersion: PLUGIN_VERSION, reason: 'archive-knowledge' }
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function okMarker(sessionId, patch) {
  return { v: 1, sessionId: String(sessionId), at: nowIso(), ...patch }
}

/**
 * 对一个已归档会话做自动知识提取。
 * @param {string} root
 * @param {string} sessionId
 * @param {object} opts {ctx, settings, state, logger, flags}
 * @returns {Promise<object>} marker
 */
export async function extractKnowledgeForSession(root, sessionId, opts = {}) {
  const { ctx, settings = {}, state, logger = console, flags = {} } = opts
  const sid = String(sessionId)
  const p = runtimePaths(root)
  let marker = okMarker(sid, { status: 'skipped', reason: '' })
  try {
    if (flags.importing) {
      marker = okMarker(sid, { status: 'skipped', reason: 'importing' })
      return marker
    }
    const episode = readJsonl(p.manifestFile).find((r) => r && r.sessionId === sid)
    if (!episode) return (marker = okMarker(sid, { status: 'skipped', reason: 'no-episode' }))
    const mdFile = path.join(p.sessionsDir, `${safeFileName(episode.id)}.md`)
    if (!existsSync(mdFile)) return (marker = okMarker(sid, { status: 'skipped', reason: 'no-episode' }))
    const md = readFileSync(mdFile, 'utf8')
    const episodeHash = sha256(md).slice(0, 16)

    const prev = readAutoMarker(root, sid)
    if (prev && prev.episodeHash === episodeHash) {
      const permanent = ['done', 'none', 'budget'].includes(prev.status)
        || (prev.status === 'skipped' && ['budget', 'no-llm', 'disabled', 'duplicate', 'shadowed', 'importing', 'no-episode', 'no-model'].includes(prev.reason))
      const retriedOut = prev.status === 'failed' && Number(prev.retried || 0) >= 1
      if (permanent || retriedOut || (prev.status === 'failed' && settings.autoRetryFailedOnce === false)) {
        return prev
      }
    }

    // 日预算
    let dayAllowed = true
    if (state && typeof state.autoExtractDay === 'function') {
      const day = state.autoExtractDay()
      dayAllowed = Number(day.sessions || 0) < Number(settings.maxSessionsPerDay || AUTO_DEFAULTS.maxSessionsPerDay)
    }
    if (!dayAllowed) {
      marker = okMarker(sid, { status: 'budget', reason: 'budget', episodeId: episode.id, episodeHash })
      writeAutoMarker(root, sid, marker)
      if (state?.autoExtractBump) state.autoExtractBump({ session: false, status: 'budget' })
      return marker
    }

    const rows = loadKnowledgeIndex(root, { includeDraft: true })
    const input = buildInput({ episode, md, rows, maxChars: Number(settings.maxInputChars || AUTO_DEFAULTS.maxInputChars) })
    const user = redactForModel(input.text)

    const model = await resolveModel(ctx, settings)
    if (!model) {
      marker = okMarker(sid, { status: 'skipped', reason: 'no-llm', episodeId: episode.id, episodeHash, inputChars: input.chars })
      writeAutoMarker(root, sid, marker)
      if (state?.autoExtractBump) state.autoExtractBump({ session: true, status: 'skipped' })
      return marker
    }

    const attempt = async () => callExtractLlm(ctx, { system: AUTO_EXTRACT_SYSTEM_V1, user, model, timeoutMs: Number(settings.timeoutMs || AUTO_DEFAULTS.timeoutMs), maxTokens: Number(settings.maxOutputTokens || AUTO_DEFAULTS.maxOutputTokens) })
    let llm = await attempt()
    let retried = 0
    if (!llm.ok && settings.autoRetryFailedOnce !== false && ['timeout', 'empty', 'llm-error'].includes(llm.code)) {
      retried = 1
      llm = await attempt()
    }
    if (!llm.ok) {
      const status = llm.code === 'no-llm' ? 'skipped' : 'failed'
      const reason = llm.code === 'no-llm' ? 'no-llm' : llm.code
      marker = okMarker(sid, { status, reason, episodeId: episode.id, episodeHash, retried, model, ...(llm.error ? { error: truncateChars(redactSecrets(llm.error), 200) } : {}) })
      writeAutoMarker(root, sid, marker)
      if (state?.autoExtractBump) state.autoExtractBump({ session: status === 'skipped', failure: status === 'failed', status })
      return marker
    }

    const parsed = parseExtraction(llm.text)
    if (!parsed.ok) {
      const retry2 = settings.autoRetryFailedOnce !== false && retried < 1
      if (retry2) {
        retried = 1   // 规格 §7：失败重试「一次」= 记入 marker，重启/重跑不再无限重试
        const again = await attempt()
        if (again.ok) {
          const p2 = parseExtraction(again.text)
          if (p2.ok) { parsed.ok = true; parsed.items = p2.items; llm = again }
        }
      }
      if (!parsed.ok) {
        marker = okMarker(sid, { status: 'failed', reason: 'invalid-json', episodeId: episode.id, episodeHash, retried, model })
        writeAutoMarker(root, sid, marker)
        if (state?.autoExtractBump) state.autoExtractBump({ session: true, failure: true, status: 'failed' })
        return marker
      }
    }

    const items = parsed.items.slice(0, AUTO_DEFAULTS.maxItems)
    const rejected = []
    if (parsed.items.length > AUTO_DEFAULTS.maxItems) rejected.push({ index: AUTO_DEFAULTS.maxItems, code: 'G2-too-many' })
    const created = []
    const skipped = []
    const heads = listKnowledgeHeads(root)

    for (let i = 0; i < items.length; i++) {
      const gate = gateItem(items[i], { md, minConfidence: Number(settings.autoMinConfidence || AUTO_DEFAULTS.autoMinConfidence) })
      if (!gate.ok) {
        rejected.push({ index: i, code: gate.code })
        appendKnowledgeAudit(root, { id: '*', action: 'auto-extract-reject', actor: 'auto', sessionId: sid, index: i, reason: gate.code })
        continue
      }
      const item = gate.item
      const plan = planMerge(item, heads)
      if (plan.action === 'skip') {
        skipped.push({ reason: plan.reason, matchedId: plan.matched })
        appendKnowledgeAudit(root, { id: plan.matched || '*', action: 'auto-extract-skip', actor: 'auto', sessionId: sid, reason: plan.reason, matchedId: plan.matched })
        continue
      }
      const activation = decideActivation(item, {
        mode: settings.autoActivate || 'high',
        activateMin: Number(settings.autoActivateMinConfidence || AUTO_DEFAULTS.autoActivateMinConfidence)
      })
      const status = activation.activate ? 'active' : 'draft'
      const prevHead = plan.action === 'merge' ? loadKnowledgeHead(root, plan.matched) : null
      const id = plan.action === 'merge' ? plan.matched : knowledgeId(root, item.problemClass)
      const rec = buildAutoRecord(item, {
        id,
        version: prevHead ? Number(prevHead.version) + 1 : 1,
        parentVersion: prevHead ? Number(prevHead.version) : null,
        status,
        episode,
        sessionId: sid,
        model,
        usage: llm.usage,
        activated: activation.activate,
        reason: activation.reason,
        prev: prevHead
      })
      const write = writeKnowledgeVersion(root, rec, {
        action: 'auto-extract',
        reason: prevHead ? `merged from ${plan.matched}` : 'archive-knowledge',
        sessionId: sid,
        actor: 'auto',
        diff: prevHead ? { mergedFrom: plan.matched, previousVersion: prevHead.version, activated: activation.activate, reason: activation.reason } : { created: true, activated: activation.activate, reason: activation.reason }
      })
      if (!write.ok) { rejected.push({ index: i, code: write.error || 'write-failed' }); continue }
      appendKnowledgeAudit(root, {
        id,
        action: 'auto-extract',
        actor: 'auto',
        from: rec.parentVersion,
        to: rec.version,
        sessionId: sid,
        episodeId: episode.id,
        confidence: item.confidence,
        model: { provider: model.provider, model: model.model },
        tokens: { inputTokens: Number(llm.usage?.inputTokens || 0), outputTokens: Number(llm.usage?.outputTokens || 0) },
        activated: activation.activate,
        reason: activation.reason,
        ...(activation.activate ? { linkedEpisode: episode.id } : {})
      })
      if (activation.activate) appendKnowledgeAudit(root, { id, action: 'link', actor: 'auto', from: rec.version, to: rec.version, reason: `episode=${episode.id} domain=${item.domain}` })
      created.push(id)
      heads.push(rec)
    }

    const allRejected = created.length === 0 && skipped.length === 0 && rejected.length > 0
    const allSkipped = created.length === 0 && skipped.length > 0
    const status = created.length ? 'done' : (allRejected || items.length === 0 ? 'none' : (allSkipped ? 'done' : 'none'))
    const reason = created.length ? (parsed.items.length ? 'suggested' : 'none') : (allSkipped ? 'duplicate' : 'none')
    marker = okMarker(sid, {
      status,
      ...(created.length === 0 ? { reason } : {}),
      episodeId: episode.id,
      episodeHash,
      model,
      inputChars: input.chars,
      outputTokens: Number(llm.usage?.outputTokens || 0),
      created,
      skipped,
      rejected,
      retried,
      activated: created.length > 0
    })
    writeAutoMarker(root, sid, marker)
    if (state?.autoExtractBump) state.autoExtractBump({ session: true, items: created.length, status })
    logger?.info?.(`[dsh-memory-spark] auto-extract ${sid}: ${status} created=${created.length} skipped=${skipped.length} rejected=${rejected.length}`)
    return marker
  } catch (err) {
    const failure = okMarker(sid, { status: 'failed', reason: 'io', error: truncateChars(redactSecrets(String(err?.message || err)), 200) })
    try { writeAutoMarker(root, sid, failure) } catch { /* ignore */ }
    try { if (state?.autoExtractBump) state.autoExtractBump({ session: true, failure: true, status: 'failed' }) } catch { /* ignore */ }
    appendKnowledgeAudit(root, { id: '*', action: 'auto-extract', actor: 'auto', sessionId: sid, reason: 'failed', error: failure.error })
    logger?.warn?.(`[dsh-memory-spark] auto-extract failed ${sid}: ${failure.error}`)
    return failure
  }
}

/** 供 /state 与诊断：读 marker 统计。 */
export function listAutoMarkers(root) {
  try {
    return readdirSync(autoMarkerDir(root))
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJson(path.join(autoMarkerDir(root), f), null))
      .filter(Boolean)
  } catch { return [] }
}

export { buildKnowledgeIndexRow, weightsMap, tokenize }

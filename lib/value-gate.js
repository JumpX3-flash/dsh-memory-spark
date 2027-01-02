/**
 * v3.2 归档价值门控（18-value-gate-spec §0–§5，E39）。
 *
 * 目的：归档事件到达后先判「这段对话值不值得变成记忆」。不值得 → 只写一行审计，
 * 不写 episode/manifest/index/triggers、不排 knowledge job（零写入，D40）。
 *
 * 纪律：
 *   1) 规则优先、零 token（D38）；valueGateLlm 默认 false，只对边界带（score∈[1,minScore)）复核；
 *   2) 审计是唯一副作用，正文只留 80 字前缀并过 redactSecrets（R34）；
 *   3) 任何异常都不阻断归档主流程（fail-open：判不了就放行，由调用方 try/catch）。
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { runtimePaths, nowIso, fileExists } from './fs.js'
import { clean, truncateChars } from './protocol.js'

/** 纯社交（单 token 判定；整段由 token + 标点组成才算 socialOnly，见 isSocialText）。 */
export const SOCIAL_RE = /^(谢谢|多谢|感谢|辛苦了?|好的?|收到|明白|了解|可以|没问题|行|嗯+|ok(ay)?|thanks?|thx|got it|cool|nice)[。！，,.!\s~～]*$/i
const SOCIAL_TOKEN_RE = /^(?:谢谢|多谢|感谢|辛苦|好的|好|收到|明白|了解|可以|没问题|行|嗯+|okay|ok|thanks|thank you|thankyou|thx|got ?it|cool|nice|了|啊|哦|啦|的|您|你|老师)/i

/**
 * 整段是否纯社交（18-spec §2.2）：去掉标点后能由社交 token 反复吃空。
 * 比单一正则宽一档，才能覆盖「谢谢，辛苦了」「好的，明白了，谢谢」这类真实寒暄。
 */
export function isSocialText(text) {
  let rest = String(text || '').replace(/[。！，,.!?\s~～;；:：、…—]/g, '')
  if (!rest) return false
  let guard = 0
  while (rest && guard++ < 64) {
    const m = rest.match(SOCIAL_TOKEN_RE)
    if (!m) return false
    rest = rest.slice(m[0].length)
  }
  return rest.length === 0
}
/** 任务目标 / 提问。 */
export const TASK_RE = /请|帮我|麻烦|能否|可否|怎么|如何|为什么|是否|需要|想要|实现|修复|改成|调整|增加|删除|写一个|做一个|查一下|调研|设计|规划|解释|对比|排查|优化|重构|迁移|验证|跑一下/gi
/** 偏好 / 纠正。 */
export const PREF_RE = /以后|下次|今后|记住|记得|不要再|别再|不要用|不能|必须|约定|习惯|偏好|纠正|不是.{0,12}而是|改成|统一用/gi
/** 决策与理由。 */
export const DECISION_RE = /决定|选择|采用|选 ?[AB]|方案 ?[AB]|权衡|取舍|因为|理由|结论|优先/gi
/** 结论 / 产出（与 archive.js 的 RESULT_HINTS 同源）。 */
export const RESULT_HINTS = ['完成', '交付', '验证', '结论', '已修复', '已落地', '通过']

/** 规格默认值（18-spec §4；Q21 已裁决，实现不得擅自改动）。 */
export const VALUE_GATE_DEFAULTS = Object.freeze({
  valueGate: true,
  valueMinScore: 2,
  valueMinUserChars: 8,
  valueMinAssistantChars: 120,
  valueMinTurns: 2,
  valueMinToolCalls: 1,
  valueSocialMaxChars: 40,
  valueGateLlm: false,
  valueAuditPass: true
})

const HIT_LIMIT = 6
const SAMPLE_CHARS = 80

function countChars(texts) {
  let n = 0
  for (const t of Array.isArray(texts) ? texts : []) n += String(t || '').replace(/\s+/g, '').length
  return n
}

function collectHits(re, texts, addQuestion = false) {
  const hits = []
  const seen = new Set()
  for (const text of Array.isArray(texts) ? texts : []) {
    const s = String(text || '')
    if (!s) continue
    re.lastIndex = 0
    let m
    while ((m = re.exec(s))) {
      const hit = m[0]
      if (!seen.has(hit)) { seen.add(hit); hits.push(hit) }
      if (hits.length >= HIT_LIMIT) return hits
      if (m.index === re.lastIndex) re.lastIndex++
    }
    if (addQuestion && /[？?]/.test(s) && s.replace(/\s+/g, '').length >= 6 && !seen.has('question')) {
      seen.add('question')
      hits.push('question')
      if (hits.length >= HIT_LIMIT) return hits
    }
  }
  return hits
}

function collectImages(events) {
  let images = 0
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'user/message') continue
    const data = event.data
    if (!data || typeof data !== 'object') continue
    const content = data?.message?.content ?? data?.content
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && ['image', 'file', 'attachment'].includes(part.type)) images++
      }
    }
    if (Array.isArray(data?.images)) images += data.images.length
  }
  return images
}

/**
 * 信号抽取（18-spec §2）：复用 extractFeatures 的文本，只补扫 images 与正则命中。
 * @param {object[]} events
 * @param {{userTexts:string[],assistantTexts:string[],turns:number,toolCalls:number,toolNames?:string[]}} features
 * @param {object} [cfg] 价值门控配置（D-VG-01：valueSocialMaxChars 可被 config 覆盖；缺省回默认值）
 */
export function extractValueSignals(events, features = {}, cfg = VALUE_GATE_DEFAULTS) {
  const userTexts = Array.isArray(features.userTexts) ? features.userTexts : []
  const assistantTexts = Array.isArray(features.assistantTexts) ? features.assistantTexts : []
  const userChars = countChars(userTexts)
  const assistantChars = countChars(assistantTexts)
  const assistantMaxChars = assistantTexts.reduce((n, t) => Math.max(n, String(t || '').length), 0)
  const turns = Number(features.turns) || 0
  const toolCalls = Number(features.toolCalls) || 0
  const toolNames = (Array.isArray(features.toolNames) ? features.toolNames : []).slice(0, 8)
  const images = collectImages(events)

  const socialMax = Number(cfg?.valueSocialMaxChars) > 0 ? Number(cfg.valueSocialMaxChars) : VALUE_GATE_DEFAULTS.valueSocialMaxChars
  const socialOnly = userTexts.length > 0 &&
    userChars <= socialMax &&
    userTexts.every((t) => isSocialText(String(t || '').trim()))

  const taskHits = collectHits(TASK_RE, userTexts, true)
  const prefHits = collectHits(PREF_RE, userTexts)
  const decisionHits = collectHits(DECISION_RE, userTexts)
  const outcomeHits = RESULT_HINTS.filter((h) => assistantTexts.some((t) => String(t || '').includes(h)))

  const lastAssistant = assistantTexts[assistantTexts.length - 1] || ''
  return {
    userMsgs: userTexts.length,
    userChars,
    assistantChars,
    assistantMaxChars,
    turns,
    toolCalls,
    toolNames,
    images,
    socialOnly,
    taskHits,
    prefHits,
    decisionHits,
    outcomeHits,
    firstUserText: truncateChars(clean(userTexts[0] || '', SAMPLE_CHARS * 2), SAMPLE_CHARS),
    lastAssistantTail: truncateChars(clean(lastAssistant, SAMPLE_CHARS * 2), SAMPLE_CHARS)
  }
}

/**
 * 判定（18-spec §3.1 / 附录 A）。纯函数，便于单测。
 * @returns {{pass:boolean, code:string, score:number, parts:object}}
 */
export function judgeValue(s, cfg = VALUE_GATE_DEFAULTS) {
  const c = { ...VALUE_GATE_DEFAULTS, ...(cfg || {}) }
  if (s.socialOnly && s.toolCalls === 0 && s.assistantMaxChars < c.valueMinAssistantChars) {
    return { pass: false, code: 'social', score: 0, parts: { task: 0, tool: 0, outcome: 0, pref: 0, decision: 0, multi: 0 } }
  }
  if (s.images > 0 && s.userChars === 0) {
    return { pass: false, code: 'image-only', score: 0, parts: { task: 0, tool: 0, outcome: 0, pref: 0, decision: 0, multi: 0 } }
  }
  const task = s.taskHits.length ? 1 : 0
  const tool = s.toolCalls >= c.valueMinToolCalls ? 2 : 0
  const outcome = s.outcomeHits.length && s.assistantMaxChars >= c.valueMinAssistantChars ? 2 : 0
  const pref = s.prefHits.length ? 3 : 0
  const decision = s.decisionHits.length ? 2 : 0
  const multi = s.turns >= c.valueMinTurns ? 1 : 0
  let score = task + tool + outcome + pref + decision + multi
  // 短消息惩罚只针对「有用户文本但太短」；纯自动化（无 user 文本）不受罚，否则 U128 会被误杀
  if ((Number(s.userMsgs) || 0) > 0 && s.userChars < c.valueMinUserChars) score = Math.max(0, score - 1)
  const pass = score >= c.valueMinScore
  return { pass, code: pass ? 'ok' : 'no-signal', score, parts: { task, tool, outcome, pref, decision, multi } }
}

/** 审计切片用的信号子集（不含正文）。 */
function auditSignals(s) {
  return {
    userChars: s.userChars,
    assistantChars: s.assistantChars,
    assistantMaxChars: s.assistantMaxChars,
    turns: s.turns,
    toolCalls: s.toolCalls,
    toolNames: s.toolNames,
    images: s.images,
    socialOnly: s.socialOnly,
    taskHits: s.taskHits,
    prefHits: s.prefHits,
    decisionHits: s.decisionHits,
    outcomeHits: s.outcomeHits,
    firstUserText: s.firstUserText,
    lastAssistantTail: s.lastAssistantTail
  }
}

const AUDIT_MAX_BYTES = 256 * 1024
const AUDIT_KEEP_LINES = 1000

/** 审计膨胀保护：> 256KB 时保留最后 1000 行（R34）。返回是否发生 rotate。 */
export function rotateAuditIfNeeded(root, { maxBytes = AUDIT_MAX_BYTES, keepLines = AUDIT_KEEP_LINES } = {}) {
  try {
    const p = runtimePaths(root)
    if (!fileExists(p.valueAuditFile)) return false
    const size = statSync(p.valueAuditFile).size
    if (size <= maxBytes) return false
    const lines = readFileSync(p.valueAuditFile, 'utf8').split('\n').filter(Boolean)
    writeFileSync(p.valueAuditFile, lines.slice(-keepLines).map((l) => `${l}\n`).join(''), 'utf8')
    return true
  } catch { return false }
}

/**
 * 写一行审计（18-spec §5.1）。审计失败不阻断归档。
 * @param {string} root
 * @param {object} row {action,code,sessionId,score,signals,config,elapsedMs,reason,...}
 */
export function auditGate(root, row = {}) {
  try {
    const p = runtimePaths(root)
    mkdirSync(path.dirname(p.valueAuditFile), { recursive: true })
    rotateAuditIfNeeded(root)
    const line = {
      ts: nowIso(),
      pluginVersion: row.pluginVersion || '',
      action: row.action || 'skip',
      code: row.code || '',
      sessionId: row.sessionId ? String(row.sessionId) : '',
      score: Number(row.score) || 0,
      ...(row.signals ? { signals: auditSignals(row.signals) } : {}),
      ...(row.parts ? { parts: row.parts } : {}),
      ...(row.config ? { config: row.config } : {}),
      ...(row.reason ? { reason: String(row.reason) } : {}),
      ...(row.llmVerdict ? { llmVerdict: String(row.llmVerdict) } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.tokens ? { tokens: row.tokens } : {}),
      ...(row.elapsedMs !== undefined ? { elapsedMs: Number(row.elapsedMs) || 0 } : {})
    }
    // 正文只存 80 字前缀，不存完整对话（R34）
    if (line.signals) {
      line.signals.firstUserText = truncateChars(line.signals.firstUserText || '', SAMPLE_CHARS)
      line.signals.lastAssistantTail = truncateChars(line.signals.lastAssistantTail || '', SAMPLE_CHARS)
    }
    appendFileSync(p.valueAuditFile, `${JSON.stringify(line)}\n`, 'utf8')
  } catch { /* 审计不致命 */ }
}

// ---------------------------------------------------------------------------
// §5.3 可观测：最近被 skip 的会话（UI 抽屉用；5s 内存缓存）
// ---------------------------------------------------------------------------

const recentCache = new Map() // root -> {at, rows}
const RECENT_TTL_MS = 5000

export function readSkippedRecent(root, n = 10) {
  const key = String(root)
  const hit = recentCache.get(key)
  const now = Date.now()
  if (hit && now - hit.at < RECENT_TTL_MS) return hit.rows.slice(0, n)
  let rows = []
  try {
    const p = runtimePaths(root)
    if (fileExists(p.valueAuditFile)) {
      const lines = readFileSync(p.valueAuditFile, 'utf8').split('\n').filter(Boolean)
      const skipped = []
      for (const line of lines) {
        try {
          const row = JSON.parse(line)
          if (row && row.action === 'skip') skipped.push(row)
        } catch { /* 坏行跳过 */ }
      }
      rows = skipped.slice(-n).reverse().map((row) => ({
        sessionId: row.sessionId || '',
        code: row.code || '',
        score: Number(row.score) || 0,
        at: row.ts || null,
        userChars: Number(row.signals?.userChars) || 0,
        turns: Number(row.signals?.turns) || 0,
        toolCalls: Number(row.signals?.toolCalls) || 0
      }))
    }
  } catch { rows = [] }
  recentCache.set(key, { at: now, rows })
  return rows.slice(0, n)
}

/**
 * v3.3：全量审计汇总（统计页用）。审计文件已 rotate 在 256KB 内，全量扫是安全的。
 * @returns {{skipped:number, passed:number, byReason:Record<string,number>, firstAt:string|null, lastAt:string|null}}
 */
export function readGateAuditSummary(root) {
  const out = { skipped: 0, passed: 0, byReason: {}, firstAt: null, lastAt: null }
  try {
    const p = runtimePaths(root)
    if (!fileExists(p.valueAuditFile)) return out
    for (const line of readFileSync(p.valueAuditFile, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (!row) continue
      // 只统计真正的判定（clear 之类的维护行不入账）
      if (row.action !== 'skip' && row.action !== 'pass') continue
      if (row.action === 'skip') {
        out.skipped += 1
        const code = row.code || 'other'
        out.byReason[code] = (out.byReason[code] || 0) + 1
      } else {
        out.passed += 1
      }
      if (row.ts) {
        if (!out.firstAt) out.firstAt = row.ts
        out.lastAt = row.ts
      }
    }
  } catch { /* fail open */ }
  return out
}

/**
 * v3.3：删除「跳过」审计记录（用户在抽屉里显式删除时才调）。
 * 保留 pass 行（判定统计的分母），删完清缓存，并补一行 clear 维护记录便于事后追溯。
 * @returns {{removed:number, kept:number}}
 */
export function clearSkippedAudit(root, { keepPass = true } = {}) {
  const p = runtimePaths(root)
  let removed = 0
  let kept = 0
  try {
    if (!fileExists(p.valueAuditFile)) return { removed: 0, kept: 0 }
    const out = []
    for (const line of readFileSync(p.valueAuditFile, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let row = null
      try { row = JSON.parse(line) } catch { /* 坏行按保留处理 */ }
      if (row && row.action === 'skip') removed += 1
      else if (row && !keepPass && (row.action === 'pass')) removed += 1
      else { out.push(line); kept += 1 }
    }
    if (removed > 0) {
      out.push(JSON.stringify({ ts: nowIso(), pluginVersion: '3.3', action: 'clear', removed }))
      writeFileSync(p.valueAuditFile, `${out.join('\n')}\n`, 'utf8')
    }
    clearValueGateCache(String(root))
  } catch { /* fail open：删不掉也不能让面板崩 */ }
  return { removed, kept }
}

/** 测试/换根用：清掉 skippedRecent 缓存。 */
export function clearValueGateCache(root = null) {
  if (root === null) recentCache.clear()
  else recentCache.delete(String(root))
}

// ---------------------------------------------------------------------------
// §3.3 可选 LLM 复核（默认关，D38/Q23：只有用户批准才允许开启）
// ---------------------------------------------------------------------------

async function resolveGateModel(ctx) {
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
      const models = typeof llm.listModels === 'function' ? await llm.listModels(id) : []
      if (!Array.isArray(models) || !models.length) continue
      const m = models[0]
      const model = typeof m === 'string' ? m : (m?.id || m?.model)
      if (model) return { provider: String(id), model: String(model) }
    }
  } catch { /* ignore */ }
  return null
}

const GATE_SYSTEM = '你是记忆价值裁判。只回答 valuable 或 skip 两个词之一，不要解释。'

/**
 * 边界样本复核（score ∈ [1,minScore) 才调用）。失败一律回退规则结论，不抛错、不重试。
 * @returns {Promise<{ok:boolean, verdict:'valuable'|'skip'|null, code?:string, model?:object, usage?:object}>}
 */
export async function classifyByLlm(ctx, { signals } = {}) {
  const llm = ctx?.get?.('llm')
  if (!llm || typeof llm.stream !== 'function') return { ok: false, code: 'no-llm' }
  const model = await resolveGateModel(ctx)
  if (!model) return { ok: false, code: 'no-model' }
  const user = [
    `用户：${truncateChars(signals?.firstUserText || '', 400)}`,
    `助手：${truncateChars(signals?.lastAssistantTail || '', 400)}`,
    '这段对话是否包含值得长期记忆的任务、偏好、决策或可复用产出？只答 valuable 或 skip。'
  ].join('\n')
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('timeout')), 15000)
  timer?.unref?.()
  let out = ''
  let usage = null
  let finishReason = null
  let failure = null
  const blocks = new Map()
  try {
    const it = llm.stream({
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      system: GATE_SYSTEM,
      // v1.5.2：与 auto-knowledge 同一处协议错配：content 必须是内容块数组；finish 的 reason 在顶层。
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      tools: [],
      maxTokens: 8,
      temperature: 0,
      signal: ac.signal
    })
    for await (const chunk of it) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        out += chunk.text
        if (typeof chunk.index === 'number') blocks.set(chunk.index, (blocks.get(chunk.index) || '') + chunk.text)
      } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
        const idx = typeof chunk.block.index === 'number' ? chunk.block.index : (typeof chunk.index === 'number' ? chunk.index : blocks.size)
        blocks.set(idx, chunk.block.text)
      } else if (chunk.type === 'usage') {
        usage = chunk.usage || usage
      } else if (chunk.type === 'finish') {
        usage = chunk.usage || usage
        finishReason = chunk.reason || chunk.finish?.reason || finishReason
        if (finishReason && typeof finishReason === 'object' && finishReason.failure) failure = finishReason.failure
      }
    }
    if (!out.trim() && blocks.size) out = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).join('')
  } catch (err) {
    const aborted = ac.signal.aborted || /abort|timeout/i.test(String(err?.name || err?.message || ''))
    return { ok: false, code: aborted ? 'timeout' : 'llm-error', model, usage }
  } finally {
    clearTimeout(timer)
  }
  const reasonKind = typeof finishReason === 'string' ? finishReason : finishReason?.kind
  if (reasonKind === 'error' || reasonKind === 'aborted') return { ok: false, code: reasonKind === 'aborted' ? 'timeout' : 'llm-error', model, usage, ...(failure?.message ? { error: failure.message } : {}) }
  const text = out.trim().toLowerCase()
  if (!text) return { ok: false, code: reasonKind === 'max-tokens' ? 'truncated' : 'empty', model, usage }
  const verdict = text.includes('valuable') ? 'valuable' : (text.includes('skip') ? 'skip' : null)
  if (!verdict) return { ok: false, code: 'bad-verdict', model, usage }
  return { ok: true, verdict, model, usage }
}

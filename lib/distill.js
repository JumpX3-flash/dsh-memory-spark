/**
 * lib/distill.js — v1.5.15 LLM 精炼层（混合方案）。
 *
 * 规则抽取为主、模型只做「理解型」的判断与改写：
 *   1) 情节摘要：规则摘要（首句截断拼贴）→ 模型改写成「需求 / 做法 / 结论 / 事实」自包含摘要；
 *   2) 技能：模型判断规则抽出的脚本簇是不是「可复用的技能」，是则按「动作+对象」命名并重写
 *      描述 / 何时用 / 用法 / 触发词；明确是一次性脚本的归档（只动 derived 能力）。
 *
 * 纪律：
 *   - 失败一律回退规则产物（调用失败、坏 JSON、字段不合法都不写坏数据）；
 *   - 结果按输入指纹（sourceHash / baseHash + 提示词版本）缓存，重放、重读、重复点击不重复花钱；
 *   - 脱敏只发 redactForModel 之后的文本（脚本内容只给模型看，不落任何新日志）。
 *
 * 本模块不 import archive.js（避免循环）：批量重提炼在 lib/redistill.js。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { callExtractLlm, redactForModel, resolveModel } from './auto-knowledge.js'
import { clean, truncateChars } from './protocol.js'
import { nowIso, writeJsonAtomic } from './fs.js'
import {
  archiveCapabilityEntry, clearDistillRejected, markDistillRejected, readLatestComplete, writeCapabilityVersion
} from './capability.js'

export const DISTILL_PROMPT_VERSION = 1

export const EPISODE_SYSTEM = `你是长期记忆的「会话摘要提炼器」。输入是一个已完成会话的规则摘要和对话摘录。你要输出一条自包含、可直接被人和未来检索使用的摘要。用中文，只依据给出的材料，不要编造。
要求：
- 不写工具调用的流水账，不写「用户询问了…」这类空话；
- 讲清：①用户最初要什么；②最终怎么做的（关键改动、命令、参数、文件/路径）；③结论或结果（修复了什么、验证了什么、还剩什么没解决）；④重要的事实/数字/版本；
- 总长 120–400 字；很短的会话可以更短，但不少于 40 字；
- 材料不足以得出做法或结论时，如实写「未完成 / 未验证」，不要编造。
只输出 JSON：{"title":"不超过 32 字、动词开头的具体主题","summary":"..."}`

export const SKILL_SYSTEM = `你是长期记忆的「技能复核器」。输入是按规则从单个会话提取出来的候选能力（名称、描述、用法、触发词、脚本摘录、会话摘要）。请判断它是不是「可复用的技能」，而不是一次性操作或普通脚本。
判定标准：
- 技能 = 未来在相似任务里可直接复用的做法或工具包（例如「生成公司新闻稿 Word 文档」「检查打印机状态」）；
- 名称用「动作+对象」的可读中文，4–16 个字，不要带路径、不要是英文文件名、不要是整句请求；
- 如果只是这次一次性跑的命令、临时脚本、项目内普通代码改动，或技能描述只是脚本文件名，判为不是技能；
- 是技能 → 给出规范的名称 name、一句话描述（做什么、解决什么问题，40–120 字）、whenToUse（何时该用，≤80 字）、howToUse（实际用法/步骤，≤300 字）、triggers（3–8 个检索词）。
只输出 JSON：
{"isSkill":true,"name":"动作+对象","description":"...","whenToUse":"...","howToUse":"...","triggers":["..."]}
或 {"isSkill":false,"reason":"..."}`

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function cjkCount(s) {
  return (String(s).match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length
}

function stripFences(text) {
  return String(text || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
}

function sliceCjk(text, max) {
  const s = clean(String(text || ''), max + 50)
  return truncateChars(s, max)
}

/** 情节输入指纹：只算发给模型的可见文本，不含时间戳。 */
export function sourceHashOfFeatures(features) {
  const f = features || {}
  const payload = JSON.stringify({
    u: (Array.isArray(f.userTexts) ? f.userTexts : []).slice(0, 5).map((t) => String(t || '').slice(0, 3000)),
    a: (Array.isArray(f.assistantTexts) ? f.assistantTexts : []).slice(-3).map((t) => String(t || '').slice(0, 3500)),
    tip: (Array.isArray(f.toolNames) ? f.toolNames : []).slice(0, 20),
    n: Number(f.turns) || 0
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 24)
}

/** 会话摘录（给模型看，已脱敏截断）。 */
function excerptOfFeatures(features) {
  const f = features || {}
  const users = (Array.isArray(f.userTexts) ? f.userTexts : [])
  const asst = (Array.isArray(f.assistantTexts) ? f.assistantTexts : [])
  const parts = []
  const pickUsers = users.length <= 3 ? users : [...users.slice(0, 2), ...users.slice(-1)]
  if (pickUsers.length) {
    parts.push('【用户消息摘录】')
    for (const t of pickUsers) parts.push('- ' + sliceCjk(redactForModel(String(t || '')), users.length <= 3 ? 800 : 500))
  }
  if (asst.length) {
    parts.push('【助手回复摘录】')
    for (const t of asst.slice(-3)) parts.push('- ' + sliceCjk(redactForModel(String(t || '')), 900))
  }
  if (Array.isArray(f.toolNames) && f.toolNames.length) parts.push('【使用的工具】' + f.toolNames.slice(0, 12).join('、'))
  return parts.join('\n')
}

function totalChars(features) {
  const f = features || {}
  let n = 0
  for (const t of (Array.isArray(f.userTexts) ? f.userTexts : [])) n += String(t || '').length
  for (const t of (Array.isArray(f.assistantTexts) ? f.assistantTexts : [])) n += String(t || '').length
  return n
}

/**
 * 模型调用 + 解析，统一重试一次：超时 / 空输出 / 截断 / llm-error / 坏 JSON 都值得重试；
 * 无模型、禁用不重试。返回 {ok, value, code?, usage?, attempts}。
 */
async function callAndParse(ctx, { system, user, model, timeoutMs, maxTokens, parse }) {
  let last = { ok: false, code: 'unknown' }
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await callExtractLlm(ctx, { system, user, model, timeoutMs, maxTokens })
    if (!r || !r.ok) {
      last = { ok: false, code: r?.code || 'llm-error', usage: r?.usage }
      if (last.code === 'no-llm') break
      continue
    }
    const p = parse(r.text)
    if (p.ok) return { ok: true, value: p.value, usage: r.usage, attempts: attempt }
    last = { ok: false, code: p.code || 'invalid-json', usage: r.usage }
  }
  return { ...last, attempts: 2 }
}

/* ------------------------------------------------------------------ */
/* 情节摘要精炼                                                        */
/* ------------------------------------------------------------------ */

export function buildEpisodeDistillInput({ episode, features }) {
  const f = features || {}
  const lines = []
  lines.push(`当前标题：${episode?.title || ''}`)
  lines.push(`规则摘要（内容可能只是首句拼贴，请重写，不要照抄）：`)
  lines.push(String(episode?.summary || '').slice(0, 600))
  lines.push('')
  lines.push(excerptOfFeatures(f) || '（无对话文本）')
  return lines.join('\n')
}

export function parseEpisodeDistill(text) {
  let raw = stripFences(text)
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) return { ok: false, code: 'invalid-json' }
  raw = raw.slice(start, end + 1)
  let obj
  try { obj = JSON.parse(raw) } catch { return { ok: false, code: 'invalid-json' } }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, code: 'invalid-shape' }
  const summary = clean(String(obj.summary || ''), 820).trim()
  if (summary.length < 15 || summary.length > 800) return { ok: false, code: 'invalid-shape' }
  const titleRaw = clean(String(obj.title || ''), 60).trim()
  const title = titleRaw.length >= 2 && titleRaw.length <= 40 ? titleRaw : ''
  return { ok: true, value: { title, summary } }
}

/**
 * 用模型精炼一条情节的标题/摘要（就地改 episode）。失败不动 episode，调用方回退规则产物。
 * @returns {Promise<{ok:boolean, changed?:boolean, unchanged?:boolean, cached?:boolean, code?:string}>}
 */
export async function refineEpisodeWithLlm({ root, episode, features, ctx, config = {}, logger = console }) {
  if (!episode) return { ok: false, code: 'E_BAD_ARGS' }
  let settings
  try {
    const { resolveDistillSettings } = await import('./config.js')
    settings = resolveDistillSettings(root, config)
  } catch {
    settings = { enabled: true, summarize: true, skills: true, model: '', timeoutMs: 60000, maxTokens: 1600, minChars: 120 }
  }
  if (!settings.enabled || !settings.summarize) return { ok: false, code: 'disabled' }
  if (!ctx) return { ok: false, code: 'no-llm' }
  if (episode.status === 'draft') return { ok: false, code: 'draft' }
  const srcHash = sourceHashOfFeatures(features)
  if (episode.summaryBy === 'llm' && episode.distill?.srcHash === srcHash && episode.distill?.promptVersion === DISTILL_PROMPT_VERSION) {
    return { ok: true, unchanged: true, cached: true }
  }
  if (totalChars(features) < Number(settings.minChars) || totalChars(features) < 40) return { ok: false, code: 'too-short' }
  let model = null
  try { model = await resolveModel(ctx, { autoModel: settings.model }) } catch { model = null }
  if (!model) return { ok: false, code: 'no-llm' }
  const user = buildEpisodeDistillInput({ episode, features })
  const r = await callAndParse(ctx, {
    system: EPISODE_SYSTEM,
    user,
    model,
    timeoutMs: settings.timeoutMs,
    maxTokens: settings.maxTokens,
    parse: parseEpisodeDistill
  })
  if (!r.ok) {
    logger?.warn?.(`[dsh-memory-spark] 情节摘要精炼失败（回退规则摘要）：${r.code}`)
    return { ok: false, code: r.code }
  }
  episode.title = r.value.title || episode.title
  episode.summary = r.value.summary
  episode.summaryBy = 'llm'
  episode.distill = {
    srcHash,
    promptVersion: DISTILL_PROMPT_VERSION,
    at: nowIso(),
    model: `${model.provider}/${model.model}`
  }
  return { ok: true, changed: true }
}

/* ------------------------------------------------------------------ */
/* 技能判定 / 精炼                                                     */
/* ------------------------------------------------------------------ */

/** 技能名合法性：「动作+对象」可读中文，4–24 字，不含路径/脚本扩展名。 */
export function validSkillName(name) {
  const s = String(name || '').trim()
  if (s.length < 4 || s.length > 24) return false
  if (cjkCount(s) < 2) return false
  if (/[\\/]|\.(py|js|mjs|cjs|ts|ps1|sh|bat|cmd|txt|md|json|exe)$/i.test(s)) return false
  if (/[\r\n\t]/.test(s)) return false
  return true
}

export function parseSkillDistill(text) {
  let raw = stripFences(text)
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) return { ok: false, code: 'invalid-json' }
  raw = raw.slice(start, end + 1)
  let obj
  try { obj = JSON.parse(raw) } catch { return { ok: false, code: 'invalid-json' } }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, code: 'invalid-shape' }
  if (obj.isSkill === false) {
    return { ok: true, value: { isSkill: false, reason: String(obj.reason || '').slice(0, 200) } }
  }
  if (obj.isSkill !== true) return { ok: false, code: 'invalid-shape' }
  const triggers = (Array.isArray(obj.triggers) ? obj.triggers : [])
    .map((t) => clean(String(t || ''), 40).trim())
    .filter((t) => t.length >= 2 && t.length <= 30)
  return {
    ok: true,
    value: {
      isSkill: true,
      name: String(obj.name || '').trim(),
      description: clean(String(obj.description || ''), 320).trim(),
      whenToUse: clean(String(obj.whenToUse || ''), 170).trim(),
      howToUse: clean(String(obj.howToUse || ''), 820).trim(),
      triggers
    }
  }
}

function buildSkillDistillInput({ record, scripts, session }) {
  const lines = []
  lines.push(`候选能力名称：${record.name || ''}`)
  lines.push(`当前描述：${truncateChars(String(record.description || ''), 400)}`)
  if (record.whenToUse) lines.push(`当前何时用：${truncateChars(String(record.whenToUse), 200)}`)
  if (record.howToUse) lines.push(`当前用法：${truncateChars(String(record.howToUse), 500)}`)
  lines.push(`当前触发词：${(record.triggers || []).slice(0, 12).join('、')}`)
  lines.push(`来源：${(record.sourceSessions || []).slice(0, 3).join(', ') || '未知'}；版本 v${record.version || 1}`)
  if (scripts && scripts.length) {
    lines.push('')
    lines.push('【脚本摘录】')
    for (const s of scripts.slice(0, 3)) {
      lines.push(`### ${s.name}（${s.chars || 0} 字符${s.originPath ? '，' + s.originPath : ''}）`)
      lines.push(String(s.text || '').slice(0, 1800))
    }
  }
  const sessionText = session?.features ? excerptOfFeatures(session.features) : (session?.summary ? `会话摘要：${session.summary}` : '')
  if (sessionText) {
    lines.push('')
    lines.push('【来源会话】')
    lines.push(sessionText.slice(0, 2600))
  }
  return lines.join('\n')
}

function readScriptTexts(latest, record) {
  const out = []
  for (const s of (record.scripts || []).slice(0, 3)) {
    const rel = s.storedAs || (s.name ? `scripts/${s.name}` : '')
    let text = ''
    try {
      if (rel) text = readFileSync(path.join(latest.dir, rel), 'utf8')
    } catch { text = '' }
    out.push({
      name: String(s.name || path.basename(rel || 'script')),
      text,
      chars: text.length,
      originPath: s.origin?.path || '',
      storedAs: s.storedAs,
      sha256: s.sha256
    })
  }
  return out
}

/** 不升版，仅把 refine 标记写回现有 capability.json（模型给出的字段与现状完全一致时用）。 */
function markRefinedInPlace(latest, baseHash, refine) {
  try {
    const recordFile = path.join(latest.dir, 'capability.json')
    const rec = JSON.parse(readFileSync(recordFile, 'utf8'))
    rec.baseHash = baseHash
    rec.refine = refine
    writeJsonAtomic(recordFile, rec)
    return true
  } catch { return false }
}

/**
 * 用模型复核/精炼一个能力（就地写新版本或归档）。
 * @param {{session?: {features?:object, summary?:string, sessionId?:string}, ctx?:object, config?:object, logger?:object, force?:boolean}} opts
 */
export async function refineCapabilityWithLlm(root, id, { session = null, ctx = null, config = {}, logger = console, force = false } = {}) {
  let settings
  try {
    const { resolveDistillSettings } = await import('./config.js')
    settings = resolveDistillSettings(root, config)
  } catch {
    settings = { enabled: true, summarize: true, skills: true, model: '', timeoutMs: 60000, maxTokens: 1600, minChars: 120 }
  }
  if (!settings.enabled || !settings.skills) return { ok: false, code: 'disabled' }
  if (!ctx) return { ok: false, code: 'no-llm' }
  const latest = readLatestComplete(root, id)
  if (!latest || !latest.record) return { ok: false, code: 'E_NOT_FOUND' }
  const record = latest.record
  if (record.confidence === 'explicit') return { ok: false, code: 'explicit' }
  const baseHash = record.baseHash || record.extractHash
  if (!force && record.refine?.baseHash === baseHash && record.refine?.promptVersion === DISTILL_PROMPT_VERSION) {
    return { ok: true, unchanged: true, cached: true, id }
  }
  let model = null
  try { model = await resolveModel(ctx, { autoModel: settings.model }) } catch { model = null }
  if (!model) return { ok: false, code: 'no-llm' }
  const scripts = readScriptTexts(latest, record)
  const user = buildSkillDistillInput({ record, scripts, session })
  const r = await callAndParse(ctx, {
    system: SKILL_SYSTEM,
    user,
    model,
    timeoutMs: settings.timeoutMs,
    maxTokens: settings.maxTokens,
    parse: parseSkillDistill
  })
  if (!r.ok) {
    logger?.warn?.(`[dsh-memory-spark] 技能复核失败（保留原能力 ${id}）：${r.code}`)
    return { ok: false, code: r.code, id }
  }
  const v = r.value
  const modelName = `${model.provider}/${model.model}`
  // 不是技能：只归档自动提取的 derived 能力，留下拒绝账本，规则重抽不再重建。
  if (v.isSkill === false) {
    // 先写账本再归档：即便归档搬家失败，规则重抽也会被账本拦住，不会重新建回来。
    markDistillRejected(root, id, { baseHash, promptVersion: DISTILL_PROMPT_VERSION, reason: 'llm-not-skill', name: record.name || '' })
    let ar = null
    try { ar = archiveCapabilityEntry(root, id, { reason: 'llm-not-skill' }) } catch (err) { ar = { ok: false, message: String(err?.message || err) } }
    if (ar && ar.ok === false && ar.code !== 'E_NOT_FOUND') {
      // 归档失败则撤回账本，保持原能力活跃，下次还能再试。
      clearDistillRejected(root, id)
      logger?.warn?.(`[dsh-memory-spark] 非技能归档失败（保留 ${id}）：${ar.message || ar.code}`)
      return { ok: false, code: ar.code || 'E_ARCHIVE_FAILED', id }
    }
    return { ok: true, changed: true, archived: true, id, name: record.name || '' }
  }
  // 是技能：合并字段。
  const name = validSkillName(v.name) ? v.name.trim() : record.name
  const description = v.description.length >= 8 ? truncateChars(v.description, 300) : record.description
  const whenToUse = v.whenToUse.length >= 2 ? truncateChars(v.whenToUse, 160) : record.whenToUse
  const howToUse = v.howToUse.length >= 4 ? truncateChars(v.howToUse, 800) : record.howToUse
  const trig = []
  for (const t of [...(v.triggers || []), ...(record.triggers || [])]) {
    const s = String(t || '').trim()
    if (s && !trig.includes(s)) trig.push(s)
    if (trig.length >= 12) break
  }
  const refine = { baseHash, promptVersion: DISTILL_PROMPT_VERSION, at: nowIso(), verdict: 'keep', model: modelName }
  // 脚本正文从磁盘读回（writeCapabilityVersion 需要 content 来算 sha256 / 写新版本）。
  const loadedScripts = []
  for (const s of (record.scripts || [])) {
    const rel = s.storedAs || (s.name ? `scripts/${s.name}` : '')
    let content = ''
    try { content = rel ? readFileSync(path.join(latest.dir, rel), 'utf8') : '' } catch { content = '' }
    if (!content && s.sha256) {
      logger?.warn?.(`[dsh-memory-spark] 技能复核读不到脚本正文（跳过改写 ${id}）`)
      return { ok: false, code: 'E_SCRIPT_READ', id }
    }
    loadedScripts.push({ ...s, content })
  }
  const write = writeCapabilityVersion(root, {
    id,
    name,
    description,
    triggers: trig,
    howToUse,
    whenToUse,
    preconditions: record.preconditions,
    confidence: record.confidence,
    scripts: loadedScripts,
    patches: record.patches,
    skipped: record.skipped,
    sourceSessions: record.sourceSessions,
    generator: { kind: record.generator?.kind || 'archive' },
    tags: record.tags,
    domains: record.domains,
    bucket: record.bucket,
    factsDigest: record.factsDigest,
    baseHash,
    refine
  }, { logger, reason: 'llm-refine' })
  if (!write || write.ok === false) {
    logger?.warn?.(`[dsh-memory-spark] 技能精炼写入失败（保留原能力 ${id}）：${write?.code || 'E_WRITE'}`)
    return { ok: false, code: write?.code || 'E_WRITE', id }
  }
  clearDistillRejected(root, id)
  if (write.unchanged) {
    markRefinedInPlace(latest, baseHash, refine)
    return { ok: true, unchanged: true, changed: false, id, name }
  }
  return { ok: true, changed: true, id, name, version: write.version }
}

/**
 * 对一组新抽取/重放的能力跑模型复核。
 * @returns {Promise<{evaluated:number, changed:number, archived:number, cached:number, skipped:number, failed:number}>}
 */
export async function refineCapabilitiesWithLlm(root, { ids = [], session = null, ctx = null, config = {}, logger = console, force = false } = {}) {
  const stats = { evaluated: 0, changed: 0, archived: 0, cached: 0, skipped: 0, failed: 0 }
  const seen = new Set()
  for (const id of (Array.isArray(ids) ? ids : [])) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    stats.evaluated += 1
    let r
    try {
      r = await refineCapabilityWithLlm(root, id, { session, ctx, config, logger, force })
    } catch (err) {
      logger?.warn?.(`[dsh-memory-spark] 技能复核异常（${id}）：${err?.message || err}`)
      r = { ok: false, code: 'E_REFINE' }
    }
    if (r?.ok && r.archived) stats.archived += 1
    else if (r?.ok && r.cached) stats.cached += 1
    else if (r?.ok && r.changed) stats.changed += 1
    else if (r?.ok) stats.cached += 1
    else if (r?.code === 'disabled' || r?.code === 'explicit' || r?.code === 'E_NOT_FOUND' || r?.code === 'no-llm') stats.skipped += 1
    else stats.failed += 1
  }
  return stats
}

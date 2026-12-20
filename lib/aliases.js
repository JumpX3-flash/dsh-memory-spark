/**
 * v6 · T0「说法映射」（别名表）：把**你自己的说法**补进记忆的检索词。
 *
 * 为什么不用微调：向量模型只能给「词法已经命中」的候选补分（见 lib/semantic.js），
 * 而真实的失败长尾是「词法一个 token 都没中」——`修订版本` 对 `表格`、`灵枢` 对 `记忆插件`
 * 这种，靠换模型、调阈值都救不了。这类映射本质上是一张**个人词表**，不需要训练，
 * 只需要从真实使用里把它挖出来。
 *
 * 信号来源（都已在库里，append-only、只读）：
 *   audit/calls.jsonl 的 `kind:"recall"` 行：{sessionId, query, hits[]}
 *   audit/reads.jsonl 的 `kind:"read"` 行：{sessionId, id}
 * 一条记忆在同一会话里**被召回又被真的读开** → 它对这个 query 是相关的（弱标签）。
 * 于是「query 里出现、而这条记忆自己的 trigger/title/tag 里没有」的 token，就是候选别名。
 *
 * 只做加法：别名表空 / 文件缺失 / 写坏 → 打分与 v5 逐字节一致。
 */

import path from 'node:path'
import { readFileSync, statSync } from 'node:fs'
import { readJsonl, writeJsonAtomic, runtimePaths } from './fs.js'
import { tokenize } from './lexical.js'
import { loadPreferences, loadEpisodes } from './router.js'
import { loadCapabilities } from './capability.js'

export const ALIAS_DEFAULTS = Object.freeze({
  // 同一 token 至少在几个**不同 query**（且不同会话）里被确认过才算数 ——
  // 只按会话数会放过「同一段话被粘两次」，按 query 去重才压得住巧合。
  minSessions: 2,
  maxPerDoc: 8,     // 单条记忆最多挂几个别名，防「什么都像」
  minTokenChars: 2, // 单字 CJK / 单字母 ASCII 一律不挂
  maxDf: 0.4        // 在超过 40% 的条目里都出现的 token 没有区分度，丢掉
})

/** 明显不是「说法」的 token：工具名、协议词、纯数字。 */
const NOISE_TOKENS = new Set([
  'memory', 'memory_read', 'memory_search', 'memory_correct', 'tool', 'tools', 'plugin', 'plugins',
  'json', 'jsonl', 'md', 'http', 'api', 'true', 'false', 'null', 'undefined', 'const', 'function'
])

/** 虚词 bigram：中文切词只看两个字，会切出一堆没有信息量的组合。 */
const STOP_BIGRAMS = new Set([
  '一个', '这个', '那个', '我们', '你们', '他们', '可以', '就是', '还是', '因为', '所以',
  '但是', '然后', '现在', '已经', '需要', '使用', '怎么', '什么', '时候', '问题', '东西',
  '地方', '样子', '办法', '情况', '内容', '功能', '方式', '上面', '下面', '里面', '前面',
  '后面', '第一', '第二', '第三', '如果', '这样', '那样', '一下', '一些', '这些', '那些'
])

export function aliasesPath(root) {
  return path.join(root, 'aliases.json')
}

let cache = null

/**
 * 读别名表（按 mtime+size 缓存）。任何异常都返回空表 —— 宁可没有别名，也不能让检索报错。
 * @returns {{version:number, updatedAt?:string, docs:Map<string, string[]>, stats?:object, raw:object|null}}
 */
export function loadAliases(root) {
  const file = aliasesPath(root)
  let st = null
  try { st = statSync(file) } catch { st = null }
  if (!st) return { version: 0, docs: new Map(), raw: null }
  if (cache && cache.file === file && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.value
  let raw = null
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    raw = null
  }
  const docs = new Map()
  try {
    for (const [id, list] of Object.entries(raw?.docs || {})) {
      const tokens = (Array.isArray(list) ? list : [])
        .map((item) => (typeof item === 'string' ? item : item?.t))
        .filter((t) => typeof t === 'string' && t)
      if (tokens.length) docs.set(String(id), tokens)
    }
  } catch { /* 坏一格就当没有 */ }
  const value = { version: Number(raw?.version) || 1, updatedAt: raw?.updatedAt || null, docs, stats: raw?.stats || null, raw }
  cache = { file, mtimeMs: st.mtimeMs, size: st.size, value }
  return value
}

/** 某条记忆的别名 token（没有就是空数组，调用方无需判空）。 */
export function aliasTokensFor(root, id) {
  if (!id) return []
  const table = loadAliases(root)
  return table.docs.get(String(id)) || []
}

/** 供测试/工具清缓存。 */
export function resetAliasesCache() {
  cache = null
}

/**
 * 挖别名：从审计日志里找「召回 + 真的读开」的确认对，抽出 query 侧的新说法。
 *
 * @param {string} root
 * @param {{minSessions?:number, maxPerDoc?:number, maxDf?:number}} [opts]
 * @returns {{ok:boolean, docs:Record<string, Array<{t:string, n:number, ex:string}>>, stats:object}}
 */
export function mineAliases(root, opts = {}) {
  const cfg = { ...ALIAS_DEFAULTS, ...opts }
  const p = runtimePaths(root)
  const calls = safeRows(path.join(p.auditDir, 'calls.jsonl'))
  const reads = safeRows(path.join(p.auditDir, 'reads.jsonl'))

  const recalls = calls.filter((r) => r && r.kind === 'recall' && typeof r.query === 'string' && Array.isArray(r.hits))
  const readBySession = new Map()
  for (const row of reads) {
    if (!row || row.kind !== 'read' || !row.sessionId || !row.id) continue
    const set = readBySession.get(row.sessionId) || new Set()
    set.add(String(row.id))
    readBySession.set(row.sessionId, set)
  }

  // 条目自己的词（trigger/title/tag/正文摘要）：用来判定「query 里这个词是新的」
  const docs = collectDocTokens(root)
  const df = new Map()
  for (const doc of docs.values()) for (const token of doc.ownTokens) df.set(token, (df.get(token) || 0) + 1)
  const dfLimit = Math.max(2, Math.floor(docs.size * cfg.maxDf))

  /** @type {Map<string, Map<string, {sessions:Set<string>, ex:string, n:number}>>} */
  const found = new Map()
  let pairs = 0
  for (const row of recalls) {
    const session = String(row.sessionId || '')
    if (!session) continue
    const confirmed = new Set([...(readBySession.get(session) || [])].filter((id) => row.hits.includes(id)))
    if (!confirmed.size) continue
    for (const id of confirmed) {
      const doc = docs.get(id)
      if (!doc) continue // 已删除 / 已归档：不产别名
      pairs += 1
      const candidateTokens = new Set(tokenize(String(row.query).slice(0, 500)))
      for (const token of candidateTokens) {
        if (!isUsefulToken(token, cfg)) continue
        if (doc.ownTokens.has(token)) continue
        if ((df.get(token) || 0) > dfLimit) continue // 「记忆」「插件」这种到处都有的词不算说法
        const per = found.get(id) || new Map()
        const entry = per.get(token) || { sessions: new Set(), queries: new Set(), ex: '', n: 0 }
        if (!entry.ex) entry.ex = cleanExcerpt(row.query)
        entry.sessions.add(session)
        // 计数看「不同 query」：同一段话被粘进两个会话只算一次证据
        entry.queries.add(normalizeQuery(row.query))
        entry.n = entry.queries.size
        per.set(token, entry)
        found.set(id, per)
      }
    }
  }

  const out = {}
  let aliasCount = 0
  for (const [id, per] of found) {
    const list = [...per.entries()]
      // 会话数护栏只在「默认口径」下生效：minSessions=1 是给人看的预览，别把它挡死
      .filter(([, e]) => e.queries.size >= cfg.minSessions && (cfg.minSessions < 2 || e.sessions.size >= 2))
      .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
      .slice(0, cfg.maxPerDoc)
      .map(([t, e]) => ({ t, n: e.n, ex: e.ex }))
    if (!list.length) continue
    out[id] = list
    aliasCount += list.length
  }

  // 预览：minSessions=1 时还能看到多少候选（工具里用来解释「再攒一攒就有」）
  let previewCount = 0
  for (const per of found.values()) {
    for (const [, e] of per) if (e.sessions.size >= 1) previewCount += 1
  }

  return {
    ok: true,
    docs: out,
    stats: {
      recallRows: recalls.length,
      readRows: reads.length,
      confirmedPairs: pairs,
      docsCovered: docs.size,
      docsWithAliases: Object.keys(out).length,
      aliases: aliasCount,
      previewCandidates: previewCount,
      minSessions: cfg.minSessions
    }
  }
}

/** 写别名表（原子写；只写 docs+stats，读侧按 mtime 缓存）。 */
export function writeAliases(root, mined, extra = {}) {
  const docs = {}
  for (const [id, list] of Object.entries(mined?.docs || {})) {
    if (!Array.isArray(list) || !list.length) continue
    docs[id] = list.map((item) => ({ t: item.t, n: item.n, ex: item.ex }))
  }
  const value = {
    version: 1,
    updatedAt: new Date().toISOString(),
    source: 'mined',
    ...extra,
    stats: mined?.stats || null,
    docs
  }
  const file = aliasesPath(root)
  writeJsonAtomic(file, value)
  cache = null
  return { file, docs: Object.keys(docs).length, aliases: Object.values(docs).reduce((s, l) => s + l.length, 0) }
}

/** 当前别名表概览（工具/README 用）。 */
export function aliasStatus(root) {
  const table = loadAliases(root)
  return {
    ok: true,
    path: aliasesPath(root),
    version: table.version,
    updatedAt: table.updatedAt,
    docs: table.docs.size,
    aliases: [...table.docs.values()].reduce((s, l) => s + l.length, 0),
    stats: table.stats
  }
}

// ---------------------------------------------------------------- 内部

function collectDocTokens(root) {
  const out = new Map()
  const push = (id, kind, fields) => {
    if (!id) return
    const ownTokens = new Set(tokenize(fields.filter(Boolean).join(' ')))
    out.set(String(id), { kind, ownTokens })
  }
  try {
    for (const pref of loadPreferences(root, { kind: 'all' })) {
      push(pref.id, pref.kind || 'pref', [pref.key, pref.title, pref.value, pref.summary,
        ...(Array.isArray(pref.triggers) ? pref.triggers : []),
        ...(Array.isArray(pref.tags) ? pref.tags : []),
        typeof pref.scope === 'string' ? pref.scope : ''])
    }
  } catch { /* 读不到这类就跳过 */ }
  try {
    for (const ep of loadEpisodes(root)) {
      push(ep.id, 'ep', [ep.title, ep.summary,
        ...(Array.isArray(ep.triggers) ? ep.triggers : []),
        ...(Array.isArray(ep.tags) ? ep.tags : [])])
    }
  } catch { /* 同上 */ }
  try {
    for (const cap of loadCapabilities(root)) {
      push(cap.id, 'cap', [cap.name, cap.title, cap.description,
        ...(Array.isArray(cap.triggers) ? cap.triggers : []),
        ...(Array.isArray(cap.tags) ? cap.tags : [])])
    }
  } catch { /* 同上 */ }
  return out
}

function isUsefulToken(token, cfg) {
  if (typeof token !== 'string') return false
  const t = token.trim()
  if (!t || t.length < cfg.minTokenChars) return false
  if (NOISE_TOKENS.has(t)) return false
  if (STOP_BIGRAMS.has(t)) return false
  if (/^\d+$/.test(t)) return false
  if (/^[a-z]$/.test(t)) return false
  if (/^memory_/.test(t)) return false
  return true
}

function cleanExcerpt(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > 40 ? `${s.slice(0, 40)}…` : s
}

/** query 归一化：只用来判「是不是同一句话」，不参与切词。 */
function normalizeQuery(text) {
  return String(text || '').replace(/\s+/g, '').slice(0, 200)
}

function safeRows(file) {
  try {
    return readJsonl(file) || []
  } catch {
    return []
  }
}

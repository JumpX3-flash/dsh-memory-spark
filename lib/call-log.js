/**
 * 调用审计（v3.3 统计）：append-only 记录每一次记忆调用，供面板「统计」聚合。
 *
 * 为什么单独一份文件（而不是复用 .state.json）：
 *   .state.json 的 recalls/misses 只留最近 50 条（注入去重/回合预算要它们小、要它们快），
 *   拿它做「历史统计」窗口一开始就只有 50 条。统计要的是"长期趋势"，
 *   所以另开 audit/calls.jsonl，append-only、可 rotate、不进检索、不进记忆包。
 *
 * 记什么（不记正文，R34 同口径）：
 *   kind=recall  召回注入：hits 条数/条目 id、字符数
 *   kind=miss    召回未命中：query 前 120 字
 *   kind=tool    memory_* 工具调用：工具名、成功与否、耗时
 *
 * v3.13（t14 账目重构）：tool 行补齐「回答『这条记忆有没有被用』所需的最小字段」——
 *   旧行 {kind,tool,ok,ms} 无法 join 回会话，也无法知道读的是哪条；
 *   新增 sessionId + argsHash/argsLen/argKeys（参数**只留指纹**：sha1 前 12 位 + 长度 + 键名，
 *   绝不落原文），recall/miss 行补 sessionId。
 *   同时新增读侧账本 audit/reads.jsonl（见 appendRead）：与 calls.jsonl 分开文件，
 *   避免动 byKind 键集（面板与历史行仍按 recall/miss/tool 三档聚合）。
 * 膨胀保护：> 512KB 保留最后 5000 行（与 value-gate 审计同策略）。
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { runtimePaths, nowIso, fileExists } from './fs.js'
import { redactSecretsInText } from './secret-guard.js'

const MAX_BYTES = 512 * 1024
const KEEP_LINES = 5000
/** 参数指纹里保留的顶层键名个数上限（够认工具，不够还原内容）。 */
export const MAX_ARG_KEYS = 8
const MAX_SESSION_ID = 64
/** 读侧账本（t14）：与 calls.jsonl 同目录、独立文件。 */
export const READS_AUDIT_NAME = 'reads.jsonl'

/** 确定性 JSON（键排序），保证同一份参数每次都算出同一指纹。 */
function stableStringify(value, depth = 0) {
  if (depth > 8) return '"[deep]"'
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') return '"[fn]"'
    return JSON.stringify(value === undefined ? null : value)
  }
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v, depth + 1)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k], depth + 1)}`).join(',')}}`
}

/**
 * 参数指纹：**不落原文**。返回 {argsHash, argsLen, argKeys}。
 * argsHash = sha1(稳定 JSON) 前 12 位；argsLen = 该 JSON 的字符数；argKeys = 顶层键名（≤8，排序）。
 * 这样「同一次调用重放」可对账（同 hash），但审计文件里读不到任何参数内容。
 */
export function argsFingerprint(args) {
  if (args === undefined || args === null) return null
  let text = ''
  try { text = stableStringify(args) } catch { return { argsHash: '', argsLen: 0, argKeys: [] } }
  const argKeys = args && typeof args === 'object' && !Array.isArray(args)
    ? Object.keys(args).sort().slice(0, MAX_ARG_KEYS)
    : []
  return {
    argsHash: createHash('sha1').update(text).digest('hex').slice(0, 12),
    argsLen: text.length,
    argKeys
  }
}

/** 审计膨胀保护：> maxBytes 时保留最后 keepLines 行。返回是否发生 rotate。 */
export function rotateCallLogIfNeeded(root, { maxBytes = MAX_BYTES, keepLines = KEEP_LINES } = {}) {
  try {
    const p = runtimePaths(root)
    if (!fileExists(p.callAuditFile)) return false
    if (statSync(p.callAuditFile).size <= maxBytes) return false
    const lines = readFileSync(p.callAuditFile, 'utf8').split('\n').filter(Boolean)
    writeFileSync(p.callAuditFile, lines.slice(-keepLines).map((l) => `${l}\n`).join(''), 'utf8')
    return true
  } catch { return false }
}

/**
 * 写一行调用审计。绝不抛：统计是旁路，不能拖垮召回/工具。
 * @param {string} root
 * @param {{kind:'recall'|'miss'|'tool', tool?:string, sessionId?:string, query?:string,
 *          hits?:string[], chars?:number, ok?:boolean, ms?:number, action?:string}} row
 */
export function appendCall(root, row = {}) {
  try {
    const p = runtimePaths(root)
    mkdirSync(path.dirname(p.callAuditFile), { recursive: true })
    rotateCallLogIfNeeded(root)
    const line = { ts: nowIso(), ...row }
    if (line.query) line.query = redactSecretsInText(root, String(line.query)).slice(0, 120)
    if (Array.isArray(line.hits)) line.hits = line.hits.slice(0, 20).map((s) => String(s))
    // t14：会话 id 一律留（长度截断）；旧行没有就继续没有，不回填、不伪造
    if (line.sessionId !== undefined && line.sessionId !== null) line.sessionId = String(line.sessionId).slice(0, MAX_SESSION_ID)
    // t14：参数只留指纹。row.args 是**调用方传进来给人看的**，落盘前必须换成指纹，原文绝不进审计
    if (line.args !== undefined) {
      const fp = argsFingerprint(line.args)
      delete line.args
      if (fp) { line.argsHash = fp.argsHash; line.argsLen = fp.argsLen; line.argKeys = fp.argKeys }
    }
    appendFileSync(p.callAuditFile, `${JSON.stringify(line)}\n`, 'utf8')
  } catch { /* 统计写失败不致命 */ }
}

/** 读侧账本路径（audit/reads.jsonl）。 */
export function readsAuditFile(root) {
  return path.join(runtimePaths(root).auditDir, READS_AUDIT_NAME)
}

/**
 * 记一次「读取」——回答「注入过的条目后来到底被读过没有」。
 *
 * 为什么单开一个文件而不复用 calls.jsonl 的 kind：
 *   /stats 的 byKind 键集是冻结契约（recall/miss/tool，面板与 selftest 都钉着），
 *   加一个 kind 会让历史行与新行对不上；读取是「另一条账」，本来就该独立。
 *
 * 只记 id + 工具名 + 会话 + 由 id 前缀推出的条目类型，**不记正文、不记参数**。
 * 绝不抛：统计是旁路。
 * @param {string} root
 * @param {{id?:string, tool?:string, sessionId?:string, at?:string}} row
 */
export function appendRead(root, row = {}) {
  try {
    const id = String(row.id || '').trim()
    if (!id) return null
    const p = runtimePaths(root)
    mkdirSync(path.dirname(readsAuditFile(root)), { recursive: true })
    const line = {
      ts: row.at ? String(row.at) : nowIso(),
      kind: 'read',
      id: id.slice(0, 64),
      itemKind: itemKindOf(id),
      tool: String(row.tool || 'memory_read').slice(0, 32),
      sessionId: String(row.sessionId || '').slice(0, MAX_SESSION_ID)
    }
    appendFileSync(readsAuditFile(root), `${JSON.stringify(line)}\n`, 'utf8')
    return line
  } catch { return null }
}

/** 由 id 前缀判定条目类型（pref/habit/ep/cap/kn/unknown）。id 本身就是前缀契约，不做模糊匹配。 */
export function itemKindOf(id) {
  const s = String(id || '')
  if (s.startsWith('habit-')) return 'habit'
  if (s.startsWith('pref-')) return 'pref'
  if (s.startsWith('ep-')) return 'ep'
  if (s.startsWith('cap-')) return 'cap'
  if (s.startsWith('kn-')) return 'kn'
  return 'unknown'
}

/** 读读侧账本；坏行跳过。 */
export function readReads(root, { limit = 20000 } = {}) {
  const file = readsAuditFile(root)
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const lines = text.split('\n')
  const start = Math.max(0, lines.length - Math.max(1, Number(limit) || 20000))
  const rows = []
  for (let i = start; i < lines.length; i += 1) {
    const t = lines[i].trim()
    if (!t) continue
    try { rows.push(JSON.parse(t)) } catch { /* 坏行跳过 */ }
  }
  return rows
}

/** 读全部（或末尾 limit 行）调用审计；坏行跳过。 */
export function readCalls(root, { limit = 20000 } = {}) {
  const p = runtimePaths(root)
  let text = ''
  try { text = readFileSync(p.callAuditFile, 'utf8') } catch { return [] }
  const lines = text.split('\n')
  const start = Math.max(0, lines.length - Math.max(1, Number(limit) || 20000))
  const rows = []
  for (let i = start; i < lines.length; i += 1) {
    const t = lines[i].trim()
    if (!t) continue
    try { rows.push(JSON.parse(t)) } catch { /* 坏行跳过 */ }
  }
  return rows
}

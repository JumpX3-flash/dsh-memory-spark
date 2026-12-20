/**
 * 记忆区文件系统布局与低层读写（docs/03-spec §3 / D2 / D4）。
 *
 * 真相 vs 派生（硬约束：session log 是唯一真相，插件记忆是派生缓存）：
 *   preferences.raw.jsonl   → 只追加的真相（用户纠正原文）
 *   preferences.jsonl       → 派生（一 key 一行当前有效 + superseded_by）
 *   episodes/index.jsonl    → 派生（每会话一条精简索引）
 *   episodes/sessions/*.md  → 派生（下钻详情）
 *   index/triggers.tsv      → 派生（trigger 倒排，grep 友好）
 *   archive/manifest.jsonl  → 派生（已归档会话清单，rebuild 的唯一输入，见 ISSUE-3）
 *   .state.json             → 运行时去重/审计
 *   .queue/jobs/*.json      → 归档任务队列
 * 全部派生文件可由 `memory_rebuild` 从 manifest/raw 重建。
 */

import os from 'node:os'
import path from 'node:path'
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, appendFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'

export const DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'memory')

export function runtimePaths(root) {
  const r = root || DEFAULT_ROOT
  return {
    root: r,
    indexDir: path.join(r, 'index'),
    indexFile: path.join(r, 'index', 'episodes.jsonl'),
    triggersFile: path.join(r, 'index', 'triggers.tsv'),
    preferencesFile: path.join(r, 'preferences.jsonl'),
    preferencesRawFile: path.join(r, 'preferences.raw.jsonl'),
    stateFile: path.join(r, '.state.json'),
    sessionsDir: path.join(r, 'episodes', 'sessions'),
    episodesDir: path.join(r, 'episodes'),
    archiveDir: path.join(r, 'archive'),
    manifestFile: path.join(r, 'archive', 'manifest.jsonl'),
    capabilitiesDir: path.join(r, 'capabilities'),
    capIndexFile: path.join(r, 'index', 'capabilities.jsonl'),
    capAuditFile: path.join(r, 'audit', 'capability-versions.jsonl'),
    // v3 知识库（11-v3-knowledge-spec §1.3）：与 capabilities/ 并列，独立目录、独立索引、独立审计
    knowledgeDir: path.join(r, 'knowledge'),
    knowledgeIndexFile: path.join(r, 'index', 'knowledge.jsonl'),
    knAuditFile: path.join(r, 'audit', 'knowledge-versions.jsonl'),
    // v3.2 价值门控（18-spec §5.1）：append-only，只记判定结果，不进检索/打包
    valueAuditFile: path.join(r, 'audit', 'value-gate.jsonl'),
    // v3.3 调用统计：append-only，只记"调用过什么"（不含正文），不进检索/打包
    callAuditFile: path.join(r, 'audit', 'calls.jsonl'),
    auditDir: path.join(r, 'audit'),
    // t14 §5.8：回收站索引（fileId → 归档 episode 的映射），与 manifest 同级、不进检索/打包
    trashIndexFile: path.join(r, 'archive', 'trash-index.json'),
    queueDir: path.join(r, '.queue'),
    jobsDir: path.join(r, '.queue', 'jobs'),
    cacheFile: path.join(r, 'search-cache.json'),
    decisionCacheFile: path.join(r, '.decision.json')
  }
}

export function ensureLayout(root) {
  const p = runtimePaths(root)
  for (const dir of [p.root, p.indexDir, p.sessionsDir, p.archiveDir, p.jobsDir, p.capabilitiesDir, p.knowledgeDir, p.auditDir]) mkdirSync(dir, { recursive: true })
  // 顺序有意为之：triggers.tsv 必须最后建（indexStale 用 mtime 判定，倒排最旧即 stale）
  for (const file of [p.indexFile, p.preferencesFile, p.preferencesRawFile, p.manifestFile, p.capIndexFile, p.capAuditFile, p.knowledgeIndexFile, p.knAuditFile, p.valueAuditFile, p.callAuditFile, p.triggersFile]) {
    if (!existsSync(file)) writeFileSync(file, '', 'utf8')
  }
  return p
}

export function nowIso() {
  return new Date().toISOString()
}

/* ---------------------------------------------------------------------------
 * t6（P0 修复）：可观测性登记处。
 * 改之前：readJsonl 读失败静默返回 []、writeAtomic 的回退写也 catch{} 空吞 —— 记忆会「凭空变空」
 * 而面板、召回、日志都没有信号。这里只做计数 + 环形错误表（最近 20 条），不改任何读写语义；
 * fsHealth() 供 /state 暴露（degraded 只看写/读失败；appendGuards 是能自愈的脏尾巴，单独可见）。
 * ------------------------------------------------------------------------- */
const MAX_HEALTH_ERRORS = 20
const health = { appendGuards: 0, writeFailures: 0, readFailures: 0, malformedLines: 0, errors: [] }

function noteError(op, file, err) {
  const message = String((err && err.message) || err || '').slice(0, 240)
  health.errors.push({ at: nowIso(), op, file: String(file || ''), message })
  if (health.errors.length > MAX_HEALTH_ERRORS) health.errors.splice(0, health.errors.length - MAX_HEALTH_ERRORS)
}

/** 运行时可观测性快照（形状是契约，/state 直接透传）。 */
export function fsHealth() {
  return {
    degraded: health.writeFailures > 0 || health.readFailures > 0,
    counters: {
      appendGuards: health.appendGuards,
      writeFailures: health.writeFailures,
      readFailures: health.readFailures,
      malformedLines: health.malformedLines
    },
    errors: health.errors.slice()
  }
}

export function safeFileName(id) {
  return String(id || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

/* ---------------------------------------------------------------------------
 * t13（P0-1 / P2-5）：告警出口 + 带计数的读取。
 * readJsonl 的返回形状不变（仍是数组），但读失败 / 坏行现在同时走 logger.warn；
 * 需要「这次到底丢了几行」的调用方（rebuild）用 readJsonlReport，不再靠全局计数相减。
 * 故意不给 fsHealth() 加字段：它的形状是 /state 契约，加键会连带改面板与其他测试。
 * ------------------------------------------------------------------------- */
let fsLogger = null
let fsWarnCount = 0

/** 接宿主 logger（未接也安全：回落 process.emitWarning）。 */
export function setFsLogger(logger) {
  fsLogger = logger && typeof logger.warn === 'function' ? logger : null
  return fsLogger !== null
}

/** 是否已接 logger（诊断/测试用）。 */
export function hasFsLogger() {
  return fsLogger !== null
}

/** 本进程累计发出过多少条 fs 告警（测试/诊断用；不进 fsHealth 契约）。 */
export function fsWarnTotal() {
  return fsWarnCount
}

function emitWarn(op, file, message) {
  const text = `[dsh-memory-spark] fs ${op} ${path.basename(String(file || ''))}: ${String(message || '').slice(0, 240)}`
  fsWarnCount += 1
  if (fsLogger) {
    try { fsLogger.warn(text); return true } catch { /* 落到下面的兜底 */ }
  }
  // 没接 logger 时也要「可观测」：走 Node 标准告警通道（stderr，不抛、不污染 stdout）。
  // 测试里若不想看噪声，用 setFsLogger({ warn() {} }) 接一个空实现即可。
  try { process.emitWarning(text, { code: 'DSH_MEMORY_SPARK_FS' }); return true } catch { return false }
}

/**
 * 对外可用的告警出口（t26）：config.js 等模块校验出非法配置时要留痕，
 * 但又不想各写一套 logger 兜底 —— 统一走 emitWarn（接不到 logger 时回落 process.emitWarning）。
 */
export function fsWarn(op, file, message) {
  return emitWarn(op, file, message)
}

/**
 * 宽容解析 JSONL，并回报「这次读失败 / 坏了几行」。
 * @returns {{rows:any[], malformedLines:number, readError:null|{code:string,message:string}}}
 */
export function readJsonlReport(file) {
  const out = { rows: [], malformedLines: 0, readError: null }
  if (!existsSync(file)) return out
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    // 竞态：existsSync 之后被删/改名，不算读失败，别制造噪声告警。
    if (err && err.code === 'ENOENT') return out
    health.readFailures += 1
    noteError('read-jsonl', file, err)
    out.readError = { code: (err && err.code) || 'E_READ', message: String((err && err.message) || err) }
    // t13：读失败不再只有计数——调用方拿得到 readError，日志里也有一条 warn
    emitWarn('read-jsonl', file, `读取失败，按空数据处理（degraded=true）：${out.readError.code} ${out.readError.message}`)
    return out
  }
  let bad = 0
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      out.rows.push(JSON.parse(t))
    } catch {
      // 坏行仍跳过（不因一行脏数据丢整份索引），但只计数、不占 errors 环，
      // 否则一次导入几十行坏数据会把真正的写/读错误挤出最近 20 条。
      bad += 1
    }
  }
  if (bad > 0) {
    out.malformedLines = bad
    health.malformedLines += bad
    emitWarn('malformed-lines', file, `${bad} 行不是合法 JSON，已跳过（readJsonlReport 可取数）`)
  }
  return out
}

/** 宽容解析 JSONL：坏行跳过（不因一行脏数据丢整个索引）。 */
export function readJsonl(file) {
  return readJsonlReport(file).rows
}

export function readJson(file, fallback = null) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch { return fallback }
}

/** 原子写：tmp + rename（跨盘 rename 失败时退化为直接写）。 */
/** 写失败错误对象（throwOnError 用）：带 code/op/file，调用方可按机器可读字段分流。 */
function fsWriteError(op, file, err) {
  const e = new Error(`[dsh-memory-spark] 写入失败(${op}) ${file}: ${String((err && err.message) || err)}`)
  e.code = (err && err.code) || 'E_WRITE'
  e.op = op
  e.file = String(file || '')
  try { e.cause = err } catch { /* ignore */ }
  return e
}

export function writeAtomic(file, text, opts = {}) {
  const throwOnError = opts && opts.throwOnError === true
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  // t6：tmp 落盘失败（目录只读、磁盘满）原来是直接上抛 —— 上抛没错，但要计数，
  // 否则「写失败」在 /state 上完全不可见
  try {
    writeFileSync(tmp, text, 'utf8')
  } catch (err) {
    health.writeFailures += 1
    noteError('write-tmp', file, err)
    emitWarn('write-tmp', file, `临时文件写入失败：${(err && err.code) || ''} ${(err && err.message) || err}`)
    if (throwOnError) throw fsWriteError('write-tmp', file, err)
    return { ok: false, error: { code: (err && err.code) || 'E_TMP_WRITE', message: String((err && err.message) || err) } }
  }
  try {
    renameSync(tmp, file)
    return { ok: true }
  } catch { /* 跨盘 / 目标被占用 / 目标是目录：回退直写（t6 起回退失败必须可见） */ }
  try {
    writeFileSync(file, text, 'utf8')
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    return { ok: true, fallback: true }
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    health.writeFailures += 1
    noteError('write-fallback', file, err)
    emitWarn('write-fallback', file, `rename 与回退直写都失败，内容未落盘：${(err && err.code) || ''} ${(err && err.message) || err}`)
    if (throwOnError) throw fsWriteError('write-fallback', file, err)
    return { ok: false, error: { code: (err && err.code) || 'E_WRITE', message: String((err && err.message) || err) } }
  }
}

export function writeJsonAtomic(file, value, opts = {}) {
  return writeAtomic(file, JSON.stringify(value, null, 2), opts)
}

export function writeJsonlAtomic(file, rows, opts = {}) {
  return writeAtomic(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), opts)
}

/** 追加一行（真相文件用；追加是原子的，避免 read-modify-write 竞争）。 */
export function appendJsonl(file, row) {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const line = JSON.stringify(row) + '\n'
    // t6（P0）：尾行缺 \n 时先补一个换行。否则下一次 append 会把「旧行 + 新行」黏成一行，
    // JSON.parse 失败后整行被当成坏行跳过 —— 新写入的那条记忆静默消失（正是 C-01 的放大路径）。
    let needsGuard = false
    if (existsSync(file)) {
      try {
        if (statSync(file).size > 0) {
          const buf = readFileSync(file)
          needsGuard = buf.length > 0 && buf[buf.length - 1] !== 0x0A
        }
      } catch (err) {
        health.readFailures += 1
        noteError('read-tail', file, err)
      }
    }
    if (needsGuard) {
      appendFileSync(file, '\n', 'utf8')
      health.appendGuards += 1
      noteError('append-guard', file, new Error('tail-missing-newline: 追加前已补换行'))
    }
    appendFileSync(file, line, 'utf8')
    return { ok: true }
  } catch (err) {
    health.writeFailures += 1
    noteError('append-jsonl', file, err)
    return { ok: false, error: { code: (err && err.code) || 'E_APPEND', message: String((err && err.message) || err) } }
  }
}

export function fileExists(file) {
  try { return statSync(file).isFile() } catch { return false }
}

/**
 * 删除派生数据（不清 preferences.raw.jsonl，那是真相；不清 queue）。
 * 用于 `memory_rebuild --hard` 与回滚清理。
 */
export function wipeDerived(root) {
  const p = runtimePaths(root)
  // 注意：archive/ 目录保留 —— manifest.jsonl 是 rebuild 的唯一输入（ISSUE-3），
  // 删了就只能靠 session log 重新归档。episodes/index 才是一次性派生。
  for (const dir of [p.episodesDir, p.indexDir]) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  for (const file of [p.stateFile, p.cacheFile, p.decisionCacheFile]) {
    try { rmSync(file, { force: true }) } catch { /* ignore */ }
  }
  ensureLayout(root)
}

export function listDirFiles(dir) {
  try { return readdirSync(dir) } catch { return [] }
}

/* ---------------------------------------------------------------------------
 * 索引指纹（t20 判据 / t23 下沉）：读写都在 fs.js，router.js 与 knowledge.js 共用。
 *
 * 为什么放在这里：knowledge.js 写完 index/knowledge.jsonl 必须刷新指纹，否则
 * `memory_upsert_knowledge` 之后 indexStale 仍为 false、漂移永远自愈不了；但
 * knowledge.js 不能 import router.js（router → knowledge 已是反向依赖，回指就成环）。
 * 指纹本身只是文件层事实（有效行数 / 全文件 sha256 前 16 位 / 字节数），下沉无副作用。
 *
 * t23（T21-3）：derived 从「只记行数」扩到「行数 + 全文件 sha256 前 16 位 + 字节数」。
 * 只记行数时，单行改写（改 knowledge.jsonl 某一行、改 capabilities.jsonl 首行）行数与
 * 字节数都不变，指纹看不出来 —— 那种漂移只能靠手工 rebuild 发现。
 * 成本：8 个文件 ~110KB，实测 < 3ms（远低于 recall 预算）。
 * ------------------------------------------------------------------------- */
export function fingerprintPath(root) {
  const p = runtimePaths(root)
  return path.join(p.indexDir, 'index.fp.json')
}

/** 单个文件的内容指纹（missing 表示读不到；读不到不算 stale 的充分条件）。 */
export function fileDigest(file) {
  let text = null
  try { text = readFileSync(file, 'utf8') } catch { return { missing: true, rows: 0, tail: '', sha: '', bytes: 0 } }
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  const tail = lines.length ? lines[lines.length - 1] : ''
  return {
    missing: false,
    rows: lines.length,
    tail: createHash('sha256').update(tail, 'utf8').digest('hex').slice(0, 16),
    sha: createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16),
    bytes: Buffer.byteLength(text, 'utf8')
  }
}

/** 沿用 router.js 的旧名字（raw 与派生都用同一套指纹）。 */
export const rawFingerprint = fileDigest

export function countTextRows(file) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '').length
  } catch { return 0 }
}

/** 派生文件清单（键是 fp 里的文件名，值是取路径的函数）—— 只此一处，避免两边走偏。 */
const DERIVED_FILES = [
  ['preferences.jsonl', (p) => p.preferencesFile],
  ['episodes.jsonl', (p) => path.join(p.indexDir, 'episodes.jsonl')],
  ['capabilities.jsonl', (p) => p.capIndexFile],
  ['knowledge.jsonl', (p) => path.join(p.indexDir, 'knowledge.jsonl')],
  ['triggers.tsv', (p) => p.triggersFile]
]

/** 当前「raw 指纹 + 派生指纹」快照：raw 是真相，派生是产物，两侧都记账。 */
export function indexFingerprint(root) {
  const p = runtimePaths(root)
  const files = {}
  const digests = {}
  for (const [name, pick] of DERIVED_FILES) {
    const d = fileDigest(pick(p))
    files[name] = d
    digests[name] = d
  }
  return {
    version: 1,
    raw: {
      preferences: fileDigest(p.preferencesRawFile),
      episodes: fileDigest(p.manifestFile)
    },
    derived: {
      prefRows: digests['preferences.jsonl'].rows,
      epRows: digests['episodes.jsonl'].rows,
      capRows: digests['capabilities.jsonl'].rows,
      knRows: digests['knowledge.jsonl'].rows,
      triggerRows: digests['triggers.tsv'].rows,
      // t23：内容级摘要（旧指纹没有这个键 → indexStale 判 stale，一次重建补齐）
      files
    }
  }
}

export function sameRaw(a, b) {
  if (!a || !b) return false
  if (Boolean(a.missing) !== Boolean(b.missing)) return false
  if (a.rows !== b.rows || a.tail !== b.tail || a.bytes !== b.bytes) return false
  if (a.sha && b.sha && a.sha !== b.sha) return false
  return true
}

/** 派生文件逐个比对：行数、字节数、全文件 sha（任一侧缺 sha 时退化为前两项）。 */
export function sameFiles(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const x = a[key]
    const y = b[key]
    if (!x || !y) return false
    if (Boolean(x.missing) !== Boolean(y.missing)) return false
    if (x.rows !== y.rows || x.bytes !== y.bytes) return false
    if (x.sha && y.sha && x.sha !== y.sha) return false
  }
  return true
}

/** 读回指纹；坏 JSON / 缺字段一律当「没有指纹」（调用方退回 mtime 判定）。 */
export function readFingerprint(root) {
  try {
    const obj = JSON.parse(readFileSync(fingerprintPath(root), 'utf8'))
    if (!obj || typeof obj !== 'object' || !obj.raw || !obj.derived) return null
    return obj
  } catch { return null }
}

/** 写指纹（失败不抛：指纹是加速器，不是正确性依赖）。 */
export function writeFingerprint(root, value) {
  try {
    writeJsonAtomic(fingerprintPath(root), value)
    return true
  } catch { return false }
}

/**
 * 重算并落盘指纹。两条用法：
 *   · 重建路径（writeTriggerIndex）→ 直接写，记的就是「此刻磁盘上的样子」；
 *   · 单点写路径（knowledge.js 的 rebuildKnowledgeIndex）→ onlyIfFresh:true，
 *     只有「除本次写到的文件之外，其余文件都没漂移」时才记账，避免把别处的
 *     stale 一并洗白（否则一次知识写入就能替一份失修的偏好索引背书）。
 * @param {{onlyIfFresh?:boolean, ignoreFiles?:string[]}} opts
 */
export function refreshIndexFingerprint(root, opts = {}) {
  const onlyIfFresh = opts.onlyIfFresh === true
  const ignoreFiles = Array.isArray(opts.ignoreFiles) ? opts.ignoreFiles : []
  const current = indexFingerprint(root)
  if (onlyIfFresh) {
    const recorded = readFingerprint(root)
    if (!recorded) return null
    if (!sameRaw(recorded.raw.preferences, current.raw.preferences)) return null
    if (!sameRaw(recorded.raw.episodes, current.raw.episodes)) return null
    const recDerived = recorded.derived || {}
    for (const key of ['prefRows', 'epRows', 'capRows', 'triggerRows']) {
      if (recDerived[key] !== current.derived[key]) return null
    }
    if (recDerived.files) {
      const a = { ...recDerived.files }
      const b = { ...current.derived.files }
      for (const name of ignoreFiles) {
        delete a[name]
        delete b[name]
      }
      if (!sameFiles(a, b)) return null
    }
  }
  const fp = { ...current, at: nowIso() }
  if (!writeFingerprint(root, fp)) return null
  return fp
}

/* ---------------------------------------------------------------------------
 * t26（F9 遗忘策略）：lastUsedAt 取数 + 衰减档位判定（纯函数，不写盘）。
 *
 * 取数优先级（用户拍板的顺序，别改）：
 *   audit/reads.jsonl 的 read 行  >  audit/calls.jsonl 的 recall 命中（取最近一次）>  条目 createdAt
 * reads 只有新代码在写，旧条目因此自然回落 createdAt —— 这是对的，不要为旧条目补假时间。
 * 本文件不 import call-log.js（那边 import 本文件，会成环）；两份审计的路径直接由 runtimePaths 拼。
 * ------------------------------------------------------------------------- */

/** 审计文件名（遗忘取数的两个事实源）。 */
export const FORGETTING_AUDIT_NAMES = Object.freeze({ reads: 'reads.jsonl', calls: 'calls.jsonl' })

/** 把时间戳归一成毫秒；认不出返回 null（调用方自行回落，不猜）。 */
export function tsToMs(value) {
  if (value == null || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const t = Date.parse(String(value))
  return Number.isFinite(t) ? t : null
}

/**
 * 遗忘档位判定（纯函数，可单测）。
 * 边界：ageDays >= archiveAfterDays → archive；>= decayAfterDays → expiring；否则 active。
 *   => 89 天 active / 90 天 expiring / 91 天 expiring / 179 天 expiring / 180 天 archive / 181 天 archive
 * @returns {{tier:'active'|'expiring'|'archive', ageDays:number, lastUsedAt:string|null, usedSource:string}}
 */
export function forgettingTier({ lastUsedAt = null, usedSource = null, createdAt = null, now = Date.now(), decayAfterDays = 90, archiveAfterDays = 180 } = {}) {
  const usedMs = tsToMs(lastUsedAt)
  const createdMs = tsToMs(createdAt)
  if (usedMs == null && createdMs == null) return { tier: 'active', ageDays: 0, lastUsedAt: null, usedSource: 'none' }
  const baseMs = usedMs != null ? usedMs : createdMs
  const usedSourceOut = usedMs != null ? (usedSource || 'lastUsed') : 'createdAt'
  const ageDays = Math.max(0, Math.floor((Number(now) - baseMs) / 86400000))
  const tier = ageDays >= Number(archiveAfterDays) ? 'archive' : ageDays >= Number(decayAfterDays) ? 'expiring' : 'active'
  return { tier, ageDays, lastUsedAt: new Date(baseMs).toISOString(), usedSource: usedSourceOut }
}

/**
 * 扫两份审计，得到 id → { at, source } 的最近使用表。
 * source 优先级 read(2) > recall(1)：同 id 两种来源都有时 read 胜出（即使用得比 recall 早）。
 * 读失败/坏行一律 fail-open（当作没证据），返回值里如实带 malformed 计数。
 */
export function readLastUsedIndex(root) {
  const p = runtimePaths(root)
  const byId = new Map()
  const rankOf = { recall: 1, read: 2 }
  const bump = (id, at, source) => {
    if (!id || !at) return
    const prev = byId.get(id)
    const next = { at: String(at), source, rank: rankOf[source] || 0 }
    if (!prev) { byId.set(id, next); return }
    if (next.rank > prev.rank) { byId.set(id, next); return }
    if (next.rank === prev.rank && next.at > prev.at) byId.set(id, next)
  }
  const reads = readJsonlReport(path.join(p.auditDir, FORGETTING_AUDIT_NAMES.reads))
  for (const row of reads.rows) {
    if (!row || row.kind !== 'read') continue
    bump(String(row.id || ''), row.ts || row.at, 'read')
  }
  const calls = readJsonlReport(path.join(p.auditDir, FORGETTING_AUDIT_NAMES.calls))
  for (const row of calls.rows) {
    if (!row || row.kind !== 'recall') continue
    const at = row.ts || row.at
    for (const hit of Array.isArray(row.hits) ? row.hits : []) {
      const id = typeof hit === 'string' ? hit : (hit && (hit.id || hit.hitId))
      bump(String(id || ''), at, 'recall')
    }
  }
  return { byId, malformed: reads.malformedLines + calls.malformedLines, readRows: reads.rows.length, callRows: calls.rows.length }
}

/**
 * 使用度账本（只读，v6.3）：把两份审计流水聚合成「每条记忆被用得怎么样」。
 *
 * 为什么要有它：缸中之脑的尺寸/亮度需要一条「真的被用过吗」的证据链，而这条链早就存在——
 * audit/calls.jsonl 记每次召回往 prompt 里注入了哪些 id，audit/reads.jsonl 记真正被 memory_read
 * 读开的 id。上面的 readLastUsedIndex 扫的是同一批文件，但只留了「最近一次」的时间戳，计数被扔了。
 * 本函数把被丢掉的计数留下来，除此之外不引入任何新的埋点、不写任何文件。
 *
 * 两条口径必须分开，不能合并：
 *   mass —— 累计证据量，只回答「被用过多少次」，不做时间衰减；
 *   heat —— 近期活跃度，按 halfLifeDays 指数衰减，回答「现在还在用吗」。
 * 两者组合才有诊断价值：mass 高 + heat 低 = 曾经的核心、现在已经闲置。
 *
 * 权重上「被读开」远强于「被注入」：曝光 ≠ 采纳。一个条目被注入了 20 次却一次都没被读开，
 * 它的实际价值是可疑的，不能和「真的被读开过」的条目同权。
 *
 * 边界：只读；坏行只影响计数精度，不会被放大成错误状态；坏时间戳只丢 heat 不丢 mass
 * （「用过」这件事仍是证据，只是不知道什么时候）。
 */
export const USAGE_SOURCE_WEIGHT = Object.freeze({ read: 1, recall: 0.35 })
export const USAGE_HALF_LIFE_DAYS = 30
/** 能力账本：只取「净省了多少 token」这个价值口径的文件名。 */
export const CAP_USAGE_AUDIT_NAME = 'capability-usage.jsonl'

export function readUsageIndex(root, { now = Date.now(), halfLifeDays = USAGE_HALF_LIFE_DAYS } = {}) {
  const p = runtimePaths(root)
  const half = Number(halfLifeDays) > 0 ? Number(halfLifeDays) : USAGE_HALF_LIFE_DAYS
  const byId = new Map()
  const entryOf = (id) => {
    let v = byId.get(id)
    if (!v) { v = { id, recalls: 0, reads: 0, mass: 0, heat: 0, lastUsedAt: null, savedTokens: 0 }; byId.set(id, v) }
    return v
  }
  const bump = (rawId, at, source) => {
    const id = String(rawId || '').trim()
    const w = USAGE_SOURCE_WEIGHT[source]
    if (!id || !w) return
    const v = entryOf(id)
    if (source === 'read') v.reads += 1
    else v.recalls += 1
    v.mass += w
    const ms = tsToMs(at)
    if (ms == null) return
    const ageDays = Math.max(0, (Number(now) - ms) / 86400000)
    v.heat += w * Math.pow(0.5, ageDays / half)
    const iso = new Date(ms).toISOString()
    if (!v.lastUsedAt || iso > v.lastUsedAt) v.lastUsedAt = iso
  }
  let malformed = 0
  try {
    const reads = readJsonlReport(path.join(p.auditDir, FORGETTING_AUDIT_NAMES.reads))
    malformed += reads.malformedLines
    for (const row of reads.rows) {
      if (!row || row.kind !== 'read') continue
      bump(row.id, row.ts || row.at, 'read')
    }
    const calls = readJsonlReport(path.join(p.auditDir, FORGETTING_AUDIT_NAMES.calls))
    malformed += calls.malformedLines
    for (const row of calls.rows) {
      if (!row || row.kind !== 'recall') continue
      const at = row.ts || row.at
      for (const hit of Array.isArray(row.hits) ? row.hits : []) {
        bump(typeof hit === 'string' ? hit : hit && (hit.id || hit.hitId), at, 'recall')
      }
    }
  } catch { /* 账本缺失/不可读 → 空表：图照画，只是没有使用度证据 */ }
  // 能力账本只取价值口径（净省 token）。次数口径上面两份账本已统一覆盖，
  // 这里绝不重复计数——同一件事在两份账本里各记一遍，会把能力节点的体量凭空翻倍。
  try {
    const capRows = readJsonlReport(path.join(p.auditDir, CAP_USAGE_AUDIT_NAME))
    for (const row of capRows.rows) {
      if (!row || !row.capId) continue
      const saved = Number(row.savedTokens)
      if (Number.isFinite(saved) && saved > 0) entryOf(String(row.capId)).savedTokens += saved
    }
  } catch { /* 同上 */ }
  return { byId, malformed }
}

/**
 * 回收站读取器（t15 §5.2 / plan-2026-12-15-archive-before-delete §4.3）。
 *
 * 背景：会话被「移入回收站」后，宿主 `sessionQuery.readSession` 对它返回 not-found
 * （目录已经不在 `sessions/` 下），所以只能**按路径**读原始日志。这个文件就是那条读取能力。
 *
 * 契约铁律（§4.3）：
 *   - 全部同步实现；
 *   - 失败一律返回 `{ok:false, reason}`，**绝不抛给调用方**（回收站里什么垃圾都可能有）；
 *   - 8 步判据一步都不能省，每步的失败原因都是稳定字符串（要进 trash-index，要给统计看）；
 *   - `.zstd` 只用 `zlib.zstdDecompressSync`：拿不到就 `no-decoder`，**不许自己写 zstd 帧解析**。
 *
 * 依赖白名单：`node:fs`、`node:path`、`node:zlib`、`./session-segment.js`。
 * 禁止依赖 sessionQuery / 第三方插件 / 任何网络。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { decodeSessionSegment } from './session-segment.js'

/** 回收站目录名（与第三方 `TRASH_DIR_NAME` 一致）。 */
export const TRASH_DIR_NAME = 'session-trash'
/** 宿主日志支持的格式版本上限（> 它一律拒绝，不猜新格式）。 */
export const MAX_LOG_VERSION = 4
/** 单日志默认上限 64 MiB（config.archive.trashMaxLogBytes 的缺省值）。 */
export const DEFAULT_MAX_LOG_BYTES = 64 * 1024 * 1024

/** entryId = `<UTC秒>-<已编码会话段>`（第三方 makeEntryId 的形状）。 */
const ENTRY_ID_RE = /^(\d{8})T(\d{6})Z-(.+)$/
/** `session.v<N>.jsonl` / `session.v<N>.jsonl.zstd`。 */
const LOG_NAME_RE = /^session\.v(\d+)\.jsonl(\.zstd)?$/

/** `$DSH_HOME/session-trash`。 */
export function trashRootOf(dshHome) {
  return path.join(String(dshHome), TRASH_DIR_NAME)
}

/**
 * 从记忆区根目录反推 `$DSH_HOME`：只认 `<...>/.dsh/memory` 这种形状，
 * 其他形状返回 `null`（**不猜**——多 profile 下猜错就是扫错目录，见规格 R3）。
 * @param {string} memoryRoot
 * @returns {string|null}
 */
export function resolveDshHome(memoryRoot) {
  const root = String(memoryRoot || '')
  if (!root) return null
  if (path.basename(root) !== 'memory') return null
  const home = path.dirname(root)
  return home && home !== root ? home : null
}

/**
 * entryId 形状校验 + 解出解码段（第 1 步）。
 * @param {string} entryId
 * @returns {{ok:true, segment:string, deletedAt:number} | {ok:false, reason:'bad-entry-id', detail?:string}}
 */
export function parseEntryId(entryId) {
  const id = String(entryId || '')
  const m = ENTRY_ID_RE.exec(id)
  if (!m) return { ok: false, reason: 'bad-entry-id', detail: 'shape' }
  const [, ymd, hms, segment] = m
  const year = Number(ymd.slice(0, 4))
  const month = Number(ymd.slice(4, 6))
  const day = Number(ymd.slice(6, 8))
  const hour = Number(hms.slice(0, 2))
  const minute = Number(hms.slice(2, 4))
  const second = Number(hms.slice(4, 6))
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return { ok: false, reason: 'bad-entry-id', detail: 'field-range' }
  }
  const deletedAt = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(deletedAt)
  if (!Number.isFinite(deletedAt)
    || check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return { ok: false, reason: 'bad-entry-id', detail: 'date' }
  }
  if (!segment) return { ok: false, reason: 'bad-entry-id', detail: 'no-segment' }
  return { ok: true, segment, deletedAt }
}

/**
 * 列出回收站条目（只认目录；回收站根不存在 → 空数组，**不创建**）。
 * @param {string} dshHome
 * @returns {{entryId:string, dir:string, mtimeMs:number}[]}
 */
export function listTrashEntries(dshHome) {
  const root = trashRootOf(dshHome)
  let names = []
  try { names = readdirSync(root) } catch { return [] }
  const out = []
  for (const name of names) {
    const dir = path.join(root, name)
    try {
      const st = statSync(dir)
      if (!st.isDirectory()) continue
      out.push({ entryId: name, dir, mtimeMs: st.mtimeMs || 0 })
    } catch { /* 正在被搬走/删掉：跳过 */ }
  }
  out.sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
  return out
}

/**
 * 按 sessionId 反查回收站条目（job 里只存 sessionId，不存会漂的路径）。
 * 匹配依据是 entryId 的**解码段**（与第三条 identity 判据同一口径）。
 * @param {string} dshHome
 * @param {string} sessionId
 * @returns {{entryId:string, dir:string} | null}
 */
export function findTrashEntryBySessionId(dshHome, sessionId) {
  const want = String(sessionId || '')
  if (!want) return null
  // 同一 sessionId 可能同时存在多个条目：restore（第三方迁回）后再被删一次，就会再移入一条新的。
  // 取**最新**的那条（entryId 前缀是 UTC 时间戳，字典序即时间序），否则会把旧条目重新读一遍，
  // 新条目永远停在 pending —— 接管幂等的账就记错了人。
  const matches = []
  for (const entry of listTrashEntries(dshHome)) {
    const parsed = parseEntryId(entry.entryId)
    if (!parsed.ok) continue
    if (decodeSessionSegment(parsed.segment) === want) matches.push({ entryId: entry.entryId, dir: entry.dir })
  }
  if (!matches.length) return null
  matches.sort((a, b) => (a.entryId < b.entryId ? 1 : a.entryId > b.entryId ? -1 : 0))
  return matches[0]
}

/**
 * 第 1–3 步：定位日志并过大小闸（只 `stat`，**不读内容**）。
 * 稳定性检查（两次 stat 相等）用它，避免为了一份注定重试的日志付出解压成本。
 * @param {string} dshHome
 * @param {string} entryId
 * @param {{maxLogBytes?:number}} [opts]
 */
export function locateTrashLog(dshHome, entryId, opts = {}) {
  const parsed = parseEntryId(entryId)
  if (!parsed.ok) return parsed

  const dir = path.join(trashRootOf(dshHome), String(entryId))
  let names = []
  try { names = readdirSync(dir) } catch {
    // 半成品（正在 rename）/ 已 purge：都不是错误，交给调用方记账
    return { ok: false, reason: 'no-log', detail: 'dir-missing' }
  }
  let bestName = null
  let bestVersion = -1
  for (const name of names) {
    const m = LOG_NAME_RE.exec(name)
    if (!m) continue
    const version = Number(m[1])
    const compressed = m[2] === '.zstd'
    if (version > bestVersion) {
      bestVersion = version
      bestName = name
    } else if (version === bestVersion && bestName && !bestName.endsWith('.zstd') && compressed) {
      // 同一代的明文与压缩件并存：明文是原始字节，优先（压缩件由宿主按需生成）
      continue
    } else if (version === bestVersion && bestName && bestName.endsWith('.zstd') && !compressed) {
      bestName = name
    }
  }
  if (!bestName) return { ok: false, reason: 'no-log', detail: 'no-session-log' }

  const logPath = path.join(dir, bestName)
  let logBytes = 0
  try {
    const st = statSync(logPath)
    if (!st.isFile()) return { ok: false, reason: 'no-log', detail: 'not-a-file' }
    logBytes = st.size
  } catch {
    return { ok: false, reason: 'no-log', detail: 'stat-failed' }
  }
  const maxLogBytes = Number(opts.maxLogBytes) > 0 ? Number(opts.maxLogBytes) : DEFAULT_MAX_LOG_BYTES
  if (logBytes > maxLogBytes) {
    return { ok: false, reason: 'too-large', detail: `${logBytes}>${maxLogBytes}`, logPath, logName: bestName, logBytes }
  }
  return { ok: true, logPath, logName: bestName, logBytes, compressed: bestName.endsWith('.zstd'), version: bestVersion }
}

/**
 * 按路径读一个回收站会话（§4.3 的 8 步判据）。
 *
 * @param {string} dshHome
 * @param {string} entryId
 * @param {{maxLogBytes?:number}} [opts]
 * @returns {{ok:true, sessionId:string, snapshot:{session:object, inheritedEventCount:number, events:object[]},
 *            logPath:string, logName:string, logBytes:number, badLines:number, totalLines:number}
 *          | {ok:false, reason:string, detail?:string}}
 */
export function readTrashSession(dshHome, entryId, opts = {}) {
  // 1–3：形状 / 枚举 / 大小闸
  const located = locateTrashLog(dshHome, entryId, opts)
  if (!located.ok) return located
  const { logPath, logName, logBytes, compressed } = located

  // 4：解码（只走 zlib；拿不到就 no-decoder）
  let text = ''
  try {
    const raw = readFileSync(logPath)
    if (compressed) {
      if (typeof zlib.zstdDecompressSync !== 'function') {
        return { ok: false, reason: 'no-decoder', detail: 'zstdDecompressSync 不可用（需要 Node ≥ 22.15/23.8）' }
      }
      // 实测 Node 24.22.3：一次调用解完拼接的多帧（T5 多帧用例守着这个前提，
      // 后代运行时若退化成"只回第一帧"，那条用例会红——那时再谈分帧，绝不在此写帧解析）。
      text = zlib.zstdDecompressSync(raw).toString('utf8')
    } else {
      text = raw.toString('utf8')
    }
  } catch (err) {
    return { ok: false, reason: 'no-decoder', detail: String(err?.message || err).slice(0, 200) }
  }

  // 5：按行解析，坏行跳过并计数（宽容口径对齐第三方 walkSessionLog）
  const rows = text.split('\n')
  let header = null
  let badLines = 0
  let totalLines = 0
  let firstSeen = false
  const events = []
  for (const line of rows) {
    if (!line) continue
    totalLines += 1
    if (!firstSeen) {
      // 第 0 条有效行必须是 session header
      firstSeen = true
      let parsedHeader = null
      try { parsedHeader = JSON.parse(line) } catch { parsedHeader = null }
      if (!parsedHeader || typeof parsedHeader !== 'object' || parsedHeader.type !== 'session') {
        return { ok: false, reason: 'corrupt-log', detail: 'header-not-session' }
      }
      header = parsedHeader
      continue
    }
    try {
      const parsed = JSON.parse(line)
      events.push(parsed !== null && typeof parsed === 'object' ? parsed : {})
    } catch {
      badLines += 1
    }
  }
  if (!header) return { ok: false, reason: 'corrupt-log', detail: 'no-header' }
  const contentLines = Math.max(1, totalLines - 1)
  if (badLines / contentLines > 0.5) {
    return { ok: false, reason: 'corrupt-log', detail: `bad-ratio ${badLines}/${contentLines}` }
  }

  // 6：版本闸（> 4 拒绝，< 4 照读）
  const version = Number(header.version)
  if (Number.isFinite(version) && version > MAX_LOG_VERSION) {
    return { ok: false, reason: 'unsupported-log-version', detail: String(version) }
  }

  // 7：身份校验（header.id 必须等于 entryId 解出的段；不做"将错就错"）
  const parsed = parseEntryId(entryId)
  if (!parsed.ok) return parsed
  const expected = decodeSessionSegment(parsed.segment)
  const sessionId = typeof header.id === 'string' ? header.id : ''
  if (!sessionId || sessionId !== expected) {
    return { ok: false, reason: 'identity-mismatch', detail: `${sessionId || '(none)'}!==${expected}` }
  }

  // 8：返回与 sessionQuery.readSession 同形的 snapshot（只对齐形状，不复制语义：
  //    不跑 validateSessionLog、不做 message adopt；inheritedEventCount 记 0）
  return {
    ok: true,
    sessionId,
    snapshot: {
      session: { ...header },
      inheritedEventCount: 0,
      events: events.map((e) => cloneDeep(e))
    },
    logPath,
    logName,
    logBytes,
    badLines,
    totalLines
  }
}

/** 事件深拷贝（`structuredClone` 在 Node 17+ 都有；这里只是防御：回收站的坏对象不该被后续改到）。 */
function cloneDeep(value) {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value))
  }
}

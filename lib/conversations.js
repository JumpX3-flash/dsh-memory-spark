/**
 * 宿主对话日志随记忆包迁移（v1.5.13）。
 *
 * 需求口径：周期性对话 + 未归档对话，在记忆打包时要打包到压缩包内。
 *  - 周期对话 = DSH schedule 的投递目标会话：target.sessionId（含 new_once 首次投递后改写为
 *    session 的形态）、旧版 sessionId、pendingDelivery.targetSessionId、lastDelivery /
 *    deliveryHistory.records[].targetSessionId。involvedSessionIds 里还可能有创建/编辑会话，
 *    不是投递目标，不据此判定。
 *  - 未归档对话 = 不在 workspace 全局 archivedSessionIds 里的会话；周期对话即使已归档也带上。
 *  - 日志原文是 <DSH_HOME>/sessions/<workspaceDir>/<sessionId>/session.vN.jsonl(.zstd)。
 *    单个周期会话已出现过 56MB+，导出按 16MB 分片写入包（manifest.conversations 记分片与整文件
 *    sha256），导入时按分片顺序拼回并校验整文件 sha256，写回 <DSH_HOME>/sessions/ 同形路径。
 *  - 导入永不动本机已存在的同名对话（相同 → 跳过；不同 → 保留本机 + W_CONVERSATION_LOCAL_KEPT）。
 *  - 导出失败时由调用方清理临时分片目录。
 */

import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, writeFileSync, unlinkSync, rmdirSync
} from 'node:fs'
import { ZipError } from './zip.js'
import { resolveDshHome } from './trash-reader.js'

export const CONVERSATION_PREFIX = 'conversations/'
/** 单分片字节数（须 < 单条目上限 64MB，留足余量）。 */
export const CONVERSATION_PART_BYTES = 16 * 1024 * 1024

const SESSION_LOG_RE = /^session\.v(\d+)\.jsonl(\.zstd)?$/
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

export function isSessionLogName(name) {
  return SESSION_LOG_RE.test(String(name || ''))
}

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** 单个路径段是否可安全用作包内路径/还原目标路径。 */
function safeSegment(seg) {
  const s = String(seg || '')
  if (!s || s === '.' || s === '..') return false
  if (s.length > 160) return false
  if (/[<>:"|?*\u0000-\u001f\u007f]/.test(s)) return false
  if (/[ .]$/.test(s)) return false
  if (RESERVED_NAME_RE.test(s)) return false
  if (s.includes('/') || s.includes('\\')) return false
  return true
}

function insideDir(child, parent) {
  const c = path.resolve(child).toLowerCase()
  const p = path.resolve(parent).toLowerCase()
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep)
}

/* ------------------------------------------------------------------ 宿主状态读取 */

function readStorageJson(dshHome, fileName) {
  const file = path.join(dshHome, 'storages', fileName)
  try {
    if (!existsSync(file)) return { ok: false, reason: 'missing', value: null }
    const raw = readFileSync(file, 'utf8')
    if (!raw.trim()) return { ok: false, reason: 'empty', value: null }
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false, reason: 'unreadable', value: null }
  }
}

/** 从 schedule 存储结构里收集全部「周期对话」会话 id。 */
export function periodicSessionIdsFromSchedule(schedule) {
  const ids = new Set()
  const add = (v) => {
    const s = typeof v === 'string' ? v.trim() : ''
    if (s) ids.add(s)
  }
  const tasksRaw = schedule?.tables?.tasks
  const tasks = Array.isArray(tasksRaw) ? tasksRaw : (tasksRaw && typeof tasksRaw === 'object' ? Object.values(tasksRaw) : [])
  for (const row of tasks) {
    if (!row || typeof row !== 'object') continue
    add(row.sessionId)
    add(row.target?.sessionId)
    add(row.pendingDelivery?.targetSessionId)
    add(row.lastDelivery?.targetSessionId)
    const receipts = row.deliveryHistory?.records
    if (Array.isArray(receipts)) {
      for (const r of receipts) add(r?.targetSessionId)
    }
  }
  return ids
}

/** 读 schedule/workspace 存储，得到周期 id 集、已归档 id 集（缺失/损坏容错）。 */
export function readConversationStores(dshHome, warnings = []) {
  const periodicIds = new Set()
  const archivedIds = new Set()
  const sch = readStorageJson(dshHome, 'schedule.json')
  if (!sch.ok) {
    warnings.push(sch.reason === 'missing' ? 'W_CONVERSATIONS_NO_SCHEDULE' : 'W_CONVERSATIONS_SCHEDULE_UNREADABLE')
  } else {
    for (const id of periodicSessionIdsFromSchedule(sch.value)) periodicIds.add(id)
  }
  const ws = readStorageJson(dshHome, 'workspace.json')
  let archiveKnown = false
  if (ws.ok) {
    const raw = ws.value?.global?.archivedSessionIds
    if (Array.isArray(raw)) {
      archiveKnown = true
      for (const id of raw) if (typeof id === 'string' && id) archivedIds.add(id)
    }
  }
  if (!archiveKnown) warnings.push('W_CONVERSATIONS_ARCHIVE_STATE_UNKNOWN')
  return { periodicIds, archivedIds, archiveKnown }
}

/* ------------------------------------------------------------------ 导出侧 */

/**
 * 收集要随包带走的宿主对话日志：周期性对话 ∪ 未归档对话。
 * @param {{dshHome:string, partBytes?:number}} opts
 */
export function collectHostConversations({ dshHome, partBytes = CONVERSATION_PART_BYTES } = {}) {
  const warnings = []
  const entries = []
  const sessions = []
  const meta = { sessions, bytes: 0, periodic: 0, unarchived: 0, both: 0, skippedArchived: 0 }
  if (!dshHome) return { entries, meta, warnings, tmpDir: '' }

  const chunkSize = Math.max(1024, Math.min(Number(partBytes) || CONVERSATION_PART_BYTES, 32 * 1024 * 1024))
  const sessionsRoot = path.join(dshHome, 'sessions')
  let wsDirs = []
  try {
    wsDirs = readdirSync(sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  } catch {
    return { entries, meta, warnings, tmpDir: '' }
  }
  if (wsDirs.length === 0) return { entries, meta, warnings, tmpDir: '' }

  const stores = readConversationStores(dshHome, warnings)

  let tmpDir = ''
  let seq = 0
  try {
    for (const workspace of wsDirs) {
      if (!safeSegment(workspace)) { warnings.push(`W_CONVERSATION_BAD_NAME ${workspace}`); continue }
      const wsAbs = path.join(sessionsRoot, workspace)
      let sessDirs = []
      try {
        sessDirs = readdirSync(wsAbs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
      } catch { continue }
      for (const sessionId of sessDirs) {
        if (!safeSegment(sessionId)) { warnings.push(`W_CONVERSATION_BAD_NAME ${sessionId}`); continue }
        const sessAbs = path.join(wsAbs, sessionId)
        let files = []
        try {
          files = readdirSync(sessAbs, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort()
        } catch { continue }
        for (const file of files) {
          if (!isSessionLogName(file)) continue
          const periodic = stores.periodicIds.has(sessionId)
          const archived = stores.archivedIds.has(sessionId)
          // 已归档且非周期 → 不在「周期 ∪ 未归档」范围内（归档内容本身仍以情节/摘要在记忆里）
          if (!periodic && archived) {
            if (stores.archiveKnown) meta.skippedArchived += 1
            continue
          }
          let data = null
          try {
            data = readFileSync(path.join(sessAbs, file))
          } catch {
            warnings.push(`W_CONVERSATION_UNREADABLE ${sessionId}/${file}`)
            continue
          }
          const relBase = `${CONVERSATION_PREFIX}${workspace}/${sessionId}/${file}`
          if (relBase.length + 5 > 240) {
            warnings.push(`W_CONVERSATION_PATH_TOO_LONG ${sessionId}/${file}`)
            continue
          }
          if (!tmpDir) tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dml-conv-'))
          const parts = []
          let off = 0
          let idx = 0
          do {
            const end = Math.min(data.length, off + chunkSize)
            const chunk = data.subarray(off, end)
            idx += 1
            const rel = `${relBase}.p${String(idx).padStart(3, '0')}`
            seq += 1
            const partAbs = path.join(tmpDir, `p-${seq}.bin`)
            writeFileSync(partAbs, chunk)
            entries.push({ rel, abs: partAbs, bytes: chunk.length, kind: 'conversation' })
            parts.push({ path: rel, bytes: chunk.length })
            off = end
          } while (off < data.length)
          const category = periodic && archived ? 'both' : periodic ? 'periodic' : 'unarchived'
          sessions.push({
            sessionId,
            workspace,
            file,
            category,
            periodic,
            archived,
            bytes: data.length,
            sha256: sha256Of(data),
            parts
          })
          meta.bytes += data.length
          if (periodic) meta.periodic += 1
          if (!archived) meta.unarchived += 1
          if (periodic && archived) meta.both += 1
        }
      }
    }
  } catch (err) {
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    throw err
  }
  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  return { entries, meta, warnings, tmpDir }
}

/* ------------------------------------------------------------------ 导入侧 */

/** 把 manifest.conversations.sessions 规范化成可安全还原的列表（拒绝越界/非法名）。 */
export function conversationLogsFromManifest(manifest) {
  const list = Array.isArray(manifest?.conversations?.sessions) ? manifest.conversations.sessions : []
  const out = []
  for (const s of list) {
    if (!s || typeof s !== 'object') continue
    const sessionId = String(s.sessionId || '')
    const workspace = String(s.workspace || '')
    const file = String(s.file || '')
    if (!safeSegment(workspace) || !safeSegment(sessionId) || !safeSegment(file) || !isSessionLogName(file)) continue
    const parts = []
    if (Array.isArray(s.parts)) {
      for (const p of s.parts) {
        const rel = String(p?.path || '')
        if (!rel.startsWith(CONVERSATION_PREFIX) || rel.includes('\\')) continue
        if (rel.split('/').some((seg) => !safeSegment(seg))) continue
        parts.push({ path: rel, bytes: Number(p?.bytes) || 0 })
      }
    }
    if (parts.length === 0) continue
    out.push({
      sessionId, workspace, file,
      bytes: Number(s.bytes) || 0,
      sha256: String(s.sha256 || ''),
      periodic: !!s.periodic,
      archived: !!s.archived,
      category: String(s.category || ''),
      parts
    })
  }
  return out
}

function targetPathOf(dshHome, log) {
  return path.join(dshHome, 'sessions', log.workspace, log.sessionId, log.file)
}

/**
 * 读取并按 manifest 顺序拼接某条对话日志的全部分片；校验整文件字节数 + sha256。
 * @returns {Buffer}
 */
function assembleLog(partsDir, log) {
  if (!partsDir) throw new ZipError('E_IMPORT_MISSING_ENTRY', `缺少对话日志分片目录：${log.sessionId}/${log.file}`)
  const chunks = []
  let total = 0
  for (const p of log.parts) {
    const abs = path.resolve(partsDir, ...p.path.split('/'))
    if (!insideDir(abs, partsDir)) throw new ZipError('E_IMPORT_ZIP_SLIP', `路径越界：${p.path}`)
    let buf = null
    try { buf = readFileSync(abs) } catch {
      throw new ZipError('E_IMPORT_MISSING_ENTRY', `包内缺少对话日志分片：${p.path}`)
    }
    if (p.bytes > 0 && buf.length !== p.bytes) {
      throw new ZipError('E_IMPORT_SHA_MISMATCH', `对话日志分片大小不符：${p.path}`)
    }
    chunks.push(buf)
    total += buf.length
  }
  const data = Buffer.concat(chunks, total)
  if (data.length !== log.bytes || sha256Of(data) !== log.sha256) {
    throw new ZipError('E_IMPORT_SHA_MISMATCH', `对话日志校验失败：${log.workspace}/${log.sessionId}/${log.file}`)
  }
  return data
}

function localFileSha(target) {
  try {
    if (!existsSync(target)) return null
    return sha256Of(readFileSync(target))
  } catch { return null }
}

function planFor(dshHome, manifest, partsDir) {
  const logs = conversationLogsFromManifest(manifest)
  return { logs, dshHome, partsDir }
}

/**
 * 预览：不写盘，返回将新增/已一致/保留本机的对话日志数量。
 * @returns {{available:boolean, add:number, identical:number, keptLocal:number, sessions:number, bytes:number, warnings:string[]}}
 */
export function planConversationImport({ root, manifest, partsDir } = {}) {
  const dshHome = resolveDshHome(root)
  const result = { available: false, add: 0, identical: 0, keptLocal: 0, sessions: 0, bytes: 0, warnings: [] }
  if (!dshHome) return result
  result.available = true
  const { logs } = planFor(dshHome, manifest, partsDir)
  if (logs.length === 0) return result
  for (const log of logs) {
    result.sessions += 1
    const data = assembleLog(partsDir, log) // 整文件 sha256 先验，篡改/缺件直接拒绝
    const target = targetPathOf(dshHome, log)
    const localSha = localFileSha(target)
    if (localSha === null) { result.add += 1; result.bytes += data.length }
    else if (localSha === log.sha256) result.identical += 1
    else {
      result.keptLocal += 1
      result.warnings.push(`W_CONVERSATION_LOCAL_KEPT ${log.sessionId}`)
    }
  }
  return result
}

function ensureDirTracked(dir, createdDirs) {
  const missing = []
  let cur = dir
  while (cur && !existsSync(cur)) {
    missing.push(cur)
    const up = path.dirname(cur)
    if (up === cur) break
    cur = up
  }
  missing.reverse()
  for (const d of missing) {
    try { mkdirSync(d) } catch (err) {
      if (String(err?.code || '') !== 'EEXIST') throw err
    }
    createdDirs.push(d)
  }
}

/**
 * 安装对话日志到本机 <DSH_HOME>/sessions/：
 *  - 目标不存在 → 原子写入（临时文件 + 校验整文件 sha256 → rename）；
 *  - 目标存在且内容相同 → 跳过；内容不同 → 不覆盖，记 W_CONVERSATION_LOCAL_KEPT。
 * 本函数内部失败时自行清理本次新建的文件与目录后再抛出；成功后若调用方还要继续做别的事且可能失败，
 * 可用 rollbackInstalledConversations(结果) 撤销。
 */
export function installConversations({ root, manifest, partsDir } = {}) {
  const dshHome = resolveDshHome(root)
  const res = {
    available: !!dshHome, added: 0, identical: 0, keptLocal: 0, sessions: 0, bytes: 0,
    warnings: [], createdFiles: [], createdDirs: []
  }
  if (!dshHome) return res
  const { logs } = planFor(dshHome, manifest, partsDir)
  if (logs.length === 0) return res
  try {
    for (const log of logs) {
      res.sessions += 1
      const target = targetPathOf(dshHome, log)
      const localSha = localFileSha(target)
      if (localSha !== null) {
        if (localSha === log.sha256) res.identical += 1
        else {
          res.keptLocal += 1
          res.warnings.push(`W_CONVERSATION_LOCAL_KEPT ${log.sessionId}`)
        }
        continue
      }
      const data = assembleLog(partsDir, log)
      const dir = path.dirname(target)
      ensureDirTracked(dir, res.createdDirs)
      const tmp = path.join(dir, `.${log.file}.import-${process.pid}-${Date.now()}.tmp`)
      try {
        writeFileSync(tmp, data)
        renameSync(tmp, target)
      } catch (err) {
        try { unlinkSync(tmp) } catch { /* ignore */ }
        throw err
      }
      res.createdFiles.push(target)
      res.added += 1
      res.bytes += data.length
    }
  } catch (err) {
    try { rollbackInstalledConversations(res) } catch { /* ignore */ }
    throw err
  }
  return res
}

/** 撤销 installConversations 新建的文件（只删本次新建的；目录非空则留着）。 */
export function rollbackInstalledConversations(installed) {
  if (!installed || typeof installed !== 'object') return { removed: 0 }
  let removed = 0
  const files = Array.isArray(installed.createdFiles) ? installed.createdFiles.slice().reverse() : []
  for (const f of files) {
    try { if (existsSync(f)) { unlinkSync(f); removed += 1 } } catch { /* ignore */ }
  }
  const dirs = Array.isArray(installed.createdDirs) ? installed.createdDirs.slice().reverse() : []
  for (const d of dirs) {
    try { rmdirSync(d) } catch { /* 非空/已删 → 留着 */ }
  }
  installed.createdFiles = []
  installed.createdDirs = []
  return { removed }
}

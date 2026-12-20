/**
 * 回收站监听 + 对账（t15 §5.3 / plan-2026-12-15-archive-before-delete §4.2 §4.5 §6.2）。
 *
 * 分层理由（§5.3 注）：这一层**只入队，不做 digest**。`scheduler.js:1-12` 的注释写死了
 * 「钩子里做磁盘 I/O 会拖住宿主归档事务」；回收站 rename 虽不在宿主事务里，
 * 保持同一条纪律最省心——所有真正的读盘/写记忆都发生在 worker 的单飞段里。
 *
 * 三条触发源：
 *   1. 两级 `fs.watch` + 300 ms debounce（t23）：
 *      - 回收站根**存在** → watch 根目录（条目 rename 进来即触发）；
 *      - 回收站根**还不存在**（首次使用的常见状态）→ watch 它的父目录 `$DSH_HOME`，
 *        **只认 `session-trash` 这一个 filename**（父目录是会话活动热区，不过滤会 300ms 一次扫描），
 *        目录一出现就自动改挂到子目录；
 *   2. 启动后 5 s 一次对账（等宿主稳定）；
 *   3. 周期对账（`trashScanIntervalMs`，0 = 只做启动对账）。
 * watch 报错（Windows 网络盘/杀软）→ 吞掉、关闭 watch、**永久退化纯轮询**，绝不抛给宿主。
 * 「回收站根还没出现」是**正常状态**，不是降级：`watchDegraded` 保持 false，
 * 只用 `watchReason='trash-root-missing'` 与 `'watch-error'` 区分（t23）。
 *
 * 幂等的两层保险（§4.4 + §6.2）：
 *   - 第一层：`digestSession` 入口短路（sessionId 已在 manifest → already-archived）；
 *   - 第二层：`archive/trash-index.json` 的 entryId 终态（同一条目不再入队）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { runtimePaths } from './fs.js'
import { resolveTrashSettings } from './config.js'
import { decodeSessionSegment } from './session-segment.js'
import { listTrashEntries, parseEntryId, resolveDshHome, trashRootOf } from './trash-reader.js'
import { findTrashEntryBySessionId, locateTrashLog, readTrashSession } from './trash-reader.js'
import { localDay, localDayOf } from './local-day.js'

/** trash-index 的大小闸：超过这么多条时丢最早的一批 `gone` 行（§6.2 写入纪律）。 */
const INDEX_MAX_ENTRIES = 5000
const DEBOUNCE_MS = 300
const STARTUP_DELAY_MS = 5000
/** §4.2 稳定性检查的两次 stat 间隔。 */
export const STABILITY_SLEEP_MS = 300

function sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** 终态判定：pending/failed 之外的都不再重试（failed 有退避窗口，允许重新入队）。 */
export function isTerminalEntry(row) {
  if (!row || typeof row !== 'object') return false
  const status = String(row.status || '')
  return status !== '' && status !== 'pending' && status !== 'failed'
}

/** 读 trash-index（坏文件/缺文件一律当作空索引，**不信任残file**，§6.2）。 */
export function readTrashIndex(root) {
  const file = runtimePaths(root).trashIndexFile
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      return { version: Number(parsed.version) || 1, entries: { ...parsed.entries }, lastScanAt: parsed.lastScanAt || null }
    }
  } catch { /* 缺文件/坏 JSON：空索引 */ }
  return { version: 1, entries: {}, lastScanAt: null }
}

/** 写 trash-index（原子写 + 大小闸）。绝不抛。 */
export function writeTrashIndex(root, index) {
  const file = runtimePaths(root).trashIndexFile
  try {
    const entries = { ...(index?.entries || {}) }
    const ids = Object.keys(entries)
    if (ids.length > INDEX_MAX_ENTRIES) {
      // 只丢 gone 行：活跃条目一条都不能丢
      const goneIds = ids.filter((id) => entries[id]?.status === 'gone').sort()
      const drop = new Set(goneIds.slice(0, ids.length - INDEX_MAX_ENTRIES))
      for (const id of drop) delete entries[id]
    }
    const payload = {
      version: 1,
      entries,
      ...(index?.lastScanAt ? { lastScanAt: index.lastScanAt } : {})
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
    try { fs.renameSync(tmp, file) } catch {
      try { fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8') } catch { /* ignore */ }
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    }
    return true
  } catch {
    return false
  }
}

/**
 * 记一个条目的一次处理结果（§6.2 的行形状）。
 * @param {string} root 记忆区根
 * @param {string} entryId
 * @param {{sessionId?:string, status:string, reason?:string|null, digestedAt?:string|null}} patch
 */
export function markTrashEntry(root, entryId, patch = {}) {
  const id = String(entryId || '')
  if (!id) return false
  const index = readTrashIndex(root)
  const prev = index.entries[id] || {}
  const now = new Date().toISOString()
  index.entries[id] = {
    sessionId: patch.sessionId || prev.sessionId || null,
    status: patch.status || prev.status || 'pending',
    reason: patch.reason === undefined ? (prev.reason ?? null) : patch.reason,
    seenAt: prev.seenAt || now,
    digestedAt: patch.digestedAt === undefined ? (prev.digestedAt ?? null) : patch.digestedAt,
    attempts: (Number(prev.attempts) || 0) + 1
  }
  return writeTrashIndex(root, index)
}

/** 当日（本地时区）已 digest 的条目数——`trashDailyMax` 的计数源（§6.2）。 */
export function countDigestedToday(index, nowMs = Date.now()) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const day = localDay(new Date(now))
  let n = 0
  for (const row of Object.values(index?.entries || {})) {
    const at = row?.digestedAt
    if (typeof at === 'string' && localDayOf(at) === day) n += 1
  }
  return n
}

/**
 * 供 `/stats` 直接渲染的六字段形状（§8 对 ② 的承诺：enabled/watchDegraded/lastScanAt/digested/skipped/gone）。
 * t23 注：`watchReason` **不进这六字段**——trash-selftest 的 STATS-a 把键集钉死成 6 个，
 * 面板契约也按六字段渲染。诊断用的 watchReason 挂在 `startTrashWatcher().stats` 上（见该函数）。
 * @param {string} root
 * @param {{enabled?:boolean, watchDegraded?:boolean, lastScanAt?:string|null}} [watchStats]
 */
export function trashStats(root, watchStats = {}) {
  const index = readTrashIndex(root)
  let digested = 0
  let skipped = 0
  let gone = 0
  for (const row of Object.values(index.entries)) {
    if (row?.status === 'done') digested += 1
    else if (row?.status === 'gone') gone += 1
    else if (row?.status === 'skipped' || (row?.status && row.status !== 'pending' && row.status !== 'failed')) skipped += 1
  }
  return {
    enabled: watchStats.enabled !== false,
    watchDegraded: watchStats.watchDegraded === true,
    lastScanAt: watchStats.lastScanAt || index.lastScanAt || null,
    digested,
    skipped,
    gone
  }
}

/**
 * 单轮对账：列出回收站条目 → 过滤终态 → 过配额 → 入队。
 * **只入队，不 digest**（§5.3）。
 * @param {{root:string, scheduler:{enqueue:Function}, logger?:object, config?:object, now?:number}} opts
 */
export function scanTrashOnce({ root, scheduler, logger = null, config = {}, now = Date.now() } = {}) {
  const out = { scannedAt: new Date(now).toISOString(), scanned: 0, enqueued: 0, skipped: 0, gone: 0, budget: 0, reason: null }
  const settings = resolveTrashSettings(root, config)
  if (!settings.trashArchive) { out.reason = 'disabled'; return out }
  const dshHome = resolveDshHome(root)
  if (!dshHome) { out.reason = 'no-dsh-home'; return out }
  const index = readTrashIndex(root)
  const entries = listTrashEntries(dshHome)
  out.scanned = entries.length
  const present = new Set(entries.map((e) => e.entryId))
  let dirty = false

  // purge 记账：索引里有终态行、目录却没了 ⇒ gone（不删行，只为「同一 entryId 不再重试」）
  for (const [entryId, row] of Object.entries(index.entries)) {
    if (present.has(entryId)) continue
    if (row?.status === 'gone') continue
    index.entries[entryId] = { ...row, status: 'gone', reason: row?.reason ?? null, seenAt: row?.seenAt || out.scannedAt }
    out.gone += 1
    dirty = true
  }

  let budget = settings.trashMaxEntriesPerScan
  let dailyLeft = settings.trashDailyMax - countDigestedToday(index, now)
  for (const entry of entries) {
    if (budget <= 0) break
    const entryId = entry.entryId
    const row = index.entries[entryId]
    if (isTerminalEntry(row)) continue
    const parsed = parseEntryId(entryId)
    if (!parsed.ok) {
      // JS 会在回收站根下看到各种临时目录：不是错误，记一笔就别再理它
      index.entries[entryId] = {
        sessionId: null, status: 'skipped', reason: 'bad-entry-id',
        seenAt: row?.seenAt || out.scannedAt, digestedAt: null, attempts: (Number(row?.attempts) || 0) + 1
      }
      out.skipped += 1
      budget -= 1
      dirty = true
      continue
    }
    if (dailyLeft <= 0) {
      index.entries[entryId] = {
        sessionId: decodeSessionSegment(parsed.segment), status: 'skipped', reason: 'trashDailyMax',
        seenAt: row?.seenAt || out.scannedAt, digestedAt: null, attempts: (Number(row?.attempts) || 0) + 1
      }
      out.skipped += 1
      budget -= 1
      dirty = true
      continue
    }
    const sessionId = decodeSessionSegment(parsed.segment)
    index.entries[entryId] = {
      sessionId,
      status: row?.status || 'pending',
      reason: row?.reason ?? null,
      seenAt: row?.seenAt || out.scannedAt,
      digestedAt: row?.digestedAt ?? null,
      attempts: Number(row?.attempts) || 0
    }
    try {
      scheduler.enqueue(sessionId, 'trash', 'trash')
      out.enqueued += 1
      dailyLeft -= 1
      budget -= 1
      dirty = true
    } catch (err) {
      logger?.warn?.('[dsh-memory-spark] trash enqueue failed (ignored):', String(err?.message || err))
    }
  }

  out.budget = Math.max(0, dailyLeft)
  index.lastScanAt = out.scannedAt
  writeTrashIndex(root, index)
  if (dirty) logger?.info?.(`[dsh-memory-spark] trash scan: scanned=${out.scanned} enqueued=${out.enqueued} skipped=${out.skipped} gone=${out.gone}`)
  return out
}

/**
 * 把一个回收站条目 digest 进记忆区（worker 里执行的那一段，§4.2/§4.3/§4.5 全部判据都在这儿）。
 *
 * `digest` 是依赖注入的 `digestSession` 同形函数（`(sessionId, opts) => Promise<result>`）：
 * 本文件不 import archive.js，测试才能只测这一层而不拖上整条价值门控/能力抽取链。
 *
 * @param {{root:string, dshHome:string, sessionId:string, digest:Function, config?:object,
 *          settings?:object, sessionQuery?:object, ctx?:object, state?:object, logger?:object,
 *          onDigested?:(sessionId:string)=>void, stabilitySleepMs?:number}} opts
 * @returns {Promise<object>} digest 的返回体，或 `{skipped:true, reason}`
 */
export async function digestTrashEntry({
  root, dshHome, sessionId, digest, config = {}, settings = null, sessionQuery = null,
  ctx = null, state = null, logger = null, onDigested = null, stabilitySleepMs = STABILITY_SLEEP_MS
} = {}) {
  if (typeof digest !== 'function') throw new Error('digestTrashEntry 需要注入 digest 函数')
  const settingsNow = settings || resolveTrashSettings(root, config)
  const entry = findTrashEntryBySessionId(dshHome, sessionId)
  // purge 后反查不到：不是错误（对账会把它记成 gone）
  if (!entry) return { skipped: true, reason: 'gone' }
  const entryId = entry.entryId
  const maxLogBytes = settingsNow.trashMaxLogBytes

  // §4.2 稳定性检查：第三方是"先 rename、后 emit/evict"，日志尾巴可能还在被写。
  // 两次 stat 大小相等才下结论；不等就抛给 scheduler，走它的指数退避重新入队。
  const before = locateTrashLog(dshHome, entryId, { maxLogBytes })
  if (stabilitySleepMs > 0) await sleepMs(stabilitySleepMs)
  const after = locateTrashLog(dshHome, entryId, { maxLogBytes })
  if (!after.ok || !before.ok) {
    const reason = (!after.ok && after.reason) || (!before.ok && before.reason) || 'no-log'
    markTrashEntry(root, entryId, { sessionId, status: 'skipped', reason })
    return { skipped: true, reason }
  }
  if (before.logBytes !== after.logBytes) {
    throw new Error(`trash-log-unstable(${before.logBytes}->${after.logBytes})`)
  }

  const read = readTrashSession(dshHome, entryId, { maxLogBytes })
  if (!read.ok) {
    markTrashEntry(root, entryId, { sessionId, status: 'skipped', reason: read.reason })
    return { skipped: true, reason: read.reason }
  }
  // 子代理会话不记（archive.trashSkipDelegation）
  if (settingsNow.trashSkipDelegation && Number(read.snapshot.session?.delegationDepth) > 0) {
    markTrashEntry(root, entryId, { sessionId, status: 'skipped', reason: 'delegation' })
    return { skipped: true, reason: 'delegation' }
  }

  const result = await digest(sessionId, {
    config, state, ctx, source: 'trash', trashEntryId: entryId,
    reader: async () => read.snapshot,
    sessionQuery
  })
  if (result && result.skipped) {
    markTrashEntry(root, entryId, { sessionId, status: 'skipped', reason: result.reason || 'skipped' })
  } else {
    markTrashEntry(root, entryId, { sessionId, status: 'done', reason: null, digestedAt: new Date().toISOString() })
    try { onDigested?.(sessionId) } catch (err) {
      logger?.warn?.('[dsh-memory-spark] trash onDigested failed (ignored):', String(err?.message || err))
    }
  }
  return result
}

/**
 * 启动回收站监听（§5.3 契约）。
 * @param {{root:string, rootRef?:{get:()=>string}, scheduler:{enqueue:Function},
 *          logger?:object, config?:object, state?:object}} opts
 * @returns {{stop:Function, scan:Function, stats:object}}
 */
export function startTrashWatcher({ root, rootRef = null, scheduler, logger = null, config = {}, fsImpl = fs, startupDelayMs = STARTUP_DELAY_MS } = {}) {
  const stats = {
    enabled: false, watchDegraded: false, watchActive: false,
    // t23：区分「根还没出现（正常）」与「watch 挂不上（异常）」。六字段之外只增不改。
    watchReason: null, watchTarget: null,
    scans: 0, enqueued: 0, skipped: 0, gone: 0, lastScanAt: null, lastError: null
  }
  const currentRoot = () => {
    if (rootRef && typeof rootRef.get === 'function') {
      try { return rootRef.get() } catch { return root } 
    }
    return root
  }
  let stopped = false
  let watcher = null
  /** 当前 watcher 挂在哪儿：'root' | 'parent' | null。切目标时先 close 旧的（任意时刻最多一个）。 */
  let watcherTarget = null
  let debounceTimer = null
  let scanTimer = null
  let startupTimer = null

  const closeWatcher = () => {
    try { watcher?.close() } catch { /* ignore */ }
    watcher = null
    watcherTarget = null
    stats.watchActive = false
    stats.watchTarget = null
  }

  const settings = () => resolveTrashSettings(currentRoot(), config)

  const runScan = (why = 'manual') => {
    if (stopped) return null
    const settingsNow = settings()
    if (!settingsNow.trashArchive) { stats.enabled = false; return null }
    stats.enabled = true
    try {
      const r = scanTrashOnce({ root: currentRoot(), scheduler, logger, config })
      stats.scans += 1
      stats.enqueued += r.enqueued
      stats.skipped += r.skipped
      stats.gone += r.gone
      stats.lastScanAt = r.scannedAt
      return r
    } catch (err) {
      // 对账失败不是致命：记下来，等下一轮
      stats.lastError = String(err?.message || err)
      logger?.warn?.(`[dsh-memory-spark] trash scan (${why}) failed (ignored):`, stats.lastError)
      return null
    }
  }

  const scheduleDebouncedScan = () => {
    if (stopped) return
    if (debounceTimer) return
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      attachWatch()
      runScan('watch')
    }, DEBOUNCE_MS)
    debounceTimer?.unref?.()
  }

  /**
   * 幂等挂 watch（t23 两级）。
   * - 根存在 → watch 根；根缺失 → watch 父目录并只认 `session-trash` 这个名字；
   * - 目标变化（父↔子）时先 close 旧 watcher，保证任意时刻最多一个；
   * - 「根还没出现」不置 watchDegraded（正常状态），真挂不上才算降级。
   */
  const attachWatch = () => {
    if (stopped) return
    if (!settings().trashWatch) return
    const dshHome = resolveDshHome(currentRoot())
    if (!dshHome) return
    const trashDir = trashRootOf(dshHome)
    const parentDir = path.dirname(trashDir)
    const baseName = path.basename(trashDir)
    const rootExists = fsImpl.existsSync(trashDir)
    // 父目录不存在（$DSH_HOME 都还没建）→ 什么都不挂；**绝不创建**回收站根（不建目录纪律）
    const target = rootExists ? 'root' : (fsImpl.existsSync(parentDir) ? 'parent' : null)
    if (!target) {
      closeWatcher()
      stats.watchReason = 'trash-root-missing'
      return
    }
    if (watcher && watcherTarget === target) return // 已经挂在正确目标上
    closeWatcher() // 切换（父 → 子 / 子 → 父）先关旧的
    const dir = target === 'root' ? trashDir : parentDir
    try {
      const w = fsImpl.watch(dir, { persistent: false }, (eventType, filename) => {
        // 父目录是会话活动热区（sessions/*.jsonl 高频写）：只认回收站根这一个名字。
        // 非字符串 filename（部分平台/网络盘给不出）一律忽略，宁可等周期兜底，也不要每 300ms 扫一次并重写 index。
        if (target === 'parent' && (typeof filename !== 'string' || filename !== baseName)) return
        scheduleDebouncedScan()
      })
      watcher = w
      watcherTarget = target
      w.on('error', (err) => {
        // 迟到的错误（已经切到新目标）不要误伤当前 watcher
        if (watcher !== w) return
        // Windows 网络盘/杀软下会丢事件甚至直接报错：吞掉，永久退化纯轮询
        stats.watchDegraded = true
        stats.watchReason = 'watch-error'
        stats.lastError = String(err?.message || err)
        logger?.warn?.('[dsh-memory-spark] trash watch degraded to polling:', stats.lastError)
        closeWatcher()
      })
      stats.watchActive = true
      stats.watchTarget = target
      // 根还没出现 → 这是正常状态，只换 reason，**不降级、不告警**
      stats.watchReason = target === 'parent' ? 'trash-root-missing' : null
      w?.unref?.()
    } catch (err) {
      stats.watchDegraded = true
      stats.watchReason = 'watch-error'
      stats.lastError = String(err?.message || err)
      logger?.warn?.('[dsh-memory-spark] trash watch unavailable, polling only:', stats.lastError)
      closeWatcher()
    }
  }

  const armPeriodic = () => {
    if (stopped) return
    const interval = settings().trashScanIntervalMs
    if (!(interval > 0)) return
    scanTimer = setTimeout(() => {
      scanTimer = null
      attachWatch()
      runScan('periodic')
      armPeriodic()
    }, interval)
    scanTimer?.unref?.()
  }

  // 启动对账：延迟 5 s（等宿主与第三方把目录搬完）；测试用 startupDelayMs=0 省等待
  startupTimer = setTimeout(() => {
    startupTimer = null
    attachWatch()
    runScan('startup')
    armPeriodic()
  }, Math.max(0, Number(startupDelayMs) || 0))
  startupTimer?.unref?.()

  stats.enabled = settings().trashArchive

  return {
    stats,
    scan: () => runScan('manual'),
    stop() {
      stopped = true
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
      if (scanTimer) { clearTimeout(scanTimer); scanTimer = null }
      if (startupTimer) { clearTimeout(startupTimer); startupTimer = null }
      closeWatcher()
    }
  }
}

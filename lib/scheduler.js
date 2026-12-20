/**
 * 归档任务队列（docs/03-spec §7 / D10，已按 03-review.md ISSUE-1 修正）。
 *
 * 关键约束（ISSUE-1）：`workspace/session-archived` 在 registry 的归档写队列内派发，
 * 监听器里做任何磁盘 I/O 都会拖住归档事务（慢盘/杀软）。因此：
 *   同步段 = push 内存数组 + setTimeout(0) 立即 return（不写盘、不 await）
 *   持久化 = 搬进 worker：drain() 先把内存 pending 落成 job 文件，再执行
 * 崩溃窗口 = 从 enqueue 到 worker 第一次 tick（≤5s）；接受该风险（评审已裁）。
 *
 * 单飞：进程内 busy 标记 + 磁盘 .running 租约（跨进程 V8 双窗口并发用）。
 * 崩溃续跑：租约 120s 过期视为上次崩溃，回收重跑；digest 幂等（按 sessionId upsert）。
 *
 * t15：第三种 kind —— `'trash'`（回收站归档）。它与 `'archive'` 共用一套入队/重试/退避，
 * 只是执行体不同：job 里**只存 sessionId**（entryId 会变：restore 后再移入是新 entryId，
 * purge 后反查不到 → 自然退化成 gone），执行时按 sessionId 反查回收站条目。
 */

import path from 'node:path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, statSync } from 'node:fs'
import { runtimePaths } from './fs.js'
import { resolveSavingsSettings } from './config.js'
import { savingsSnapshotFile, writeSavingsSnapshot } from './savings.js'

const LEASE_MS = 120_000
const MAX_ATTEMPTS = 3
const TICK_MS = 5_000
const SAVINGS_JOB_ID = '_savings'

function safeName(sessionId) {
  return String(sessionId || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  try { renameSync(tmp, file) } catch {
    try { writeFileSync(file, JSON.stringify(value, null, 2), 'utf8') } catch { /* ignore */ }
    try { unlinkSync(tmp) } catch { /* ignore */ }
  }
}

function runningFile(jobFile) { return `${jobFile}.running` }

function isLeaseFree(jobFile) {
  try {
    const st = statSync(runningFile(jobFile))
    if (Date.now() - st.mtimeMs < LEASE_MS) return false
    unlinkSync(runningFile(jobFile))
    return true
  } catch {
    return true
  }
}

function claim(jobFile) {
  try {
    writeFileSync(runningFile(jobFile), JSON.stringify({ pid: process.pid, at: Date.now() }), { encoding: 'utf8', flag: 'wx' })
    return true
  } catch {
    return false
  }
}

function release(jobFile) {
  try { unlinkSync(runningFile(jobFile)) } catch { /* 已被清理 */ }
}

export class ArchiveScheduler {
  /**
   * @param {object} opts
   * @param {string} opts.root  记忆区根目录
   * @param {(sessionId:string, root:string)=>Promise<object>} opts.build  digest 构建器
   * @param {{warn:Function, info:Function}} [opts.logger]
   */
  constructor({ root, build, buildKnowledge = null, buildTrash = null, buildSavings = null, buildIdle = null, logger }) {
    this.root = root
    this.build = build
    // v3.1 §1.1：归档成功后同队列追加 kind:'knowledge' job（digest 失败不追）
    this.buildKnowledge = buildKnowledge
    // t15：回收站归档（读原始 jsonl 后走同一条 digestSession，source:'trash'）
    this.buildTrash = buildTrash
    // t20：每 30 分钟一次的节省快照（kind:'savings'）；只做本地算术，零模型调用
    this.buildSavings = buildSavings
    // v6.2 §A：空闲结晶（kind:'idle'）——会话长时间不动时先落一份 draft 情节，
    // 归档时原地升级成终稿（同 sessionId 同一行），所以重复触发不会产生重复记忆。
    this.buildIdle = buildIdle
    this.logger = logger || { warn() {}, info() {} }
    this.pending = []        // 内存队列（同步段唯一动作）
    this.busy = false
    this.timer = null
    this.kicked = false
    this.stopped = false
    this.paused = false
    this.stats = { enqueued: 0, persisted: 0, processed: 0, skipped: 0, failed: 0, lastRunAt: null, lastError: null }
    this.savingsTimer = null
  }

  /**
   * 同步段：只入内存 + 尽快 kick。绝不做磁盘 I/O（ISSUE-1）。
   * @returns {number} 内存队列长度
   */
  enqueue(sessionId, reason = 'archive', kind = 'archive') {
    const id = String(sessionId || '')
    if (!id) return this.pending.length
    if (!this.pending.some((j) => j.sessionId === id && j.kind === kind)) {
      this.pending.push({ sessionId: id, reason, kind, discoveredAt: new Date().toISOString() })
      this.stats.enqueued++
    }
    this.kick()
    return this.pending.length
  }

  /** v2 §5.4：换根/迁移后 worker 跟随新根。 */
  setRoot(root) {
    this.root = String(root)
  }

  /** v2 §5.4：暂停（自动开关关闭时不再处理队列；待办 job 文件保留）。 */
  pause() {
    this.paused = true
  }

  resume() {
    this.paused = false
    this.kick()
  }

  /** 让 worker 在一个新 tick 里跑（setTimeout(0)：不占用同步段调用栈）。 */
  kick() {
    if (this.stopped || this.paused || this.kicked) return
    this.kicked = true
    const t = setTimeout(() => {
      this.kicked = false
      this.drain().catch((err) => this.logger.warn('[dsh-memory-spark] drain failed:', String(err?.message || err)))
    }, 0)
    t?.unref?.()
  }

  start() {
    if (this.timer) return
    this.stopped = false
    const tick = async () => {
      if (this.stopped) return
      if (this.paused) {
        this.timer = setTimeout(tick, TICK_MS)
        this.timer?.unref?.()
        return
      }
      try { await this.drain() } catch (err) { this.logger.warn('[dsh-memory-spark] worker tick failed:', String(err?.message || err)) }
      if (!this.stopped) {
        this.timer = setTimeout(tick, TICK_MS)
        this.timer?.unref?.()
      }
    }
    this.timer = setTimeout(tick, 300)
    this.timer?.unref?.()
    this.#startSavingsLoop(true)
    this.kick()
  }

  stop() {
    this.stopped = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (this.savingsTimer) { clearTimeout(this.savingsTimer); this.savingsTimer = null }
    this.pending = []
  }

  /**
   * t20：节省快照循环。
   * - 启用时按 config.savings.intervalMinutes（缺省 30）周期入队 kind:'savings'；
   * - 启动补算：快照缺失或早于 2 倍周期 → 立即入队一次；
   * - 每轮重读配置，关闭后不再入队（既有 timer 自然到期退出）。
   */
  #startSavingsLoop(isStartup = false) {
    if (this.stopped) return
    const settings = resolveSavingsSettings(this.root, {})
    if (!settings.enabled) return
    const intervalMs = settings.intervalMinutes * 60_000
    if (isStartup) {
      const mtimeMs = this.#savingsSnapshotMtime()
      const stale = !mtimeMs || Date.now() - mtimeMs > 2 * intervalMs
      if (stale) this.enqueue(SAVINGS_JOB_ID, 'savings-catchup', 'savings')
    }
    this.savingsTimer = setTimeout(() => {
      this.savingsTimer = null
      if (this.stopped) return
      const next = resolveSavingsSettings(this.root, {})
      if (!next.enabled) return
      this.enqueue(SAVINGS_JOB_ID, 'savings-tick', 'savings')
      this.#startSavingsLoop(false)
    }, intervalMs)
    this.savingsTimer?.unref?.()
  }

  #savingsSnapshotMtime() {
    try { return statSync(savingsSnapshotFile(this.root)).mtimeMs } catch { return 0 }
  }

  /** kind:'savings' 的执行体：默认写快照；构造时传 buildSavings 可覆盖（测试/注入）。 */
  #savingsBuilder() {
    if (typeof this.buildSavings === 'function') return this.buildSavings
    return async () => {
      const settings = resolveSavingsSettings(this.root, {})
      if (!settings.enabled) return { skipped: true, reason: 'savings-disabled' }
      writeSavingsSnapshot(this.root, { savings: settings })
      return { ok: true, at: new Date().toISOString() }
    }
  }

  /** 把内存 pending 落成 job 文件（只在 worker 里调用）。 */
  #persistPending() {
    if (!this.pending.length) return 0
    const jobsDir = runtimePaths(this.root).jobsDir
    mkdirSync(jobsDir, { recursive: true })
    let n = 0
    for (const job of this.pending.splice(0, this.pending.length)) {
      const kind = job.kind || 'archive'
      const jobFile = path.join(jobsDir, kind === 'archive' ? `${safeName(job.sessionId)}.json` : `${safeName(job.sessionId)}.${kind}.json`)
      const prev = readJson(jobFile, null)
      writeJsonAtomic(jobFile, {
        sessionId: job.sessionId,
        kind,
        reason: job.reason,
        discoveredAt: prev?.discoveredAt || job.discoveredAt,
        attempts: 0,
        nextRetryAt: 0,
        lastError: null
      })
      n++
    }
    this.stats.persisted += n
    return n
  }

  /**
   * 单飞跑一轮：持久化 pending → 扫描 job 目录 → 逐个执行。
   * @returns {Promise<{processed:number, failed:number, skipped:number}>}
   */
  async drain() {
    if (this.busy) return { processed: 0, failed: 0, skipped: 0, busy: true }
    this.busy = true
    const out = { processed: 0, failed: 0, skipped: 0 }
    try {
      this.#persistPending()
      const jobsDir = runtimePaths(this.root).jobsDir
      let entries = []
      try { entries = readdirSync(jobsDir) } catch { entries = [] }
      const jobFiles = entries
        .filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'))
        .map((f) => path.join(jobsDir, f))

      for (const jobFile of jobFiles) {
        if (this.stopped) break
        if (!isLeaseFree(jobFile)) { out.skipped++; continue }
        if (!claim(jobFile)) { out.skipped++; continue }
        try {
          const job = readJson(jobFile, null)
          if (!job || !job.sessionId) {
            release(jobFile)
            try { unlinkSync(jobFile) } catch { /* ignore */ }
            continue
          }
          if (job.nextRetryAt && Date.now() < job.nextRetryAt) { release(jobFile); out.skipped++; continue }
          const t0 = Date.now()
          const kind = job.kind || 'archive'
          const builder = kind === 'knowledge'
            ? this.buildKnowledge
            : kind === 'trash' ? this.buildTrash
              : kind === 'savings' ? this.#savingsBuilder()
                : kind === 'idle' ? this.buildIdle : this.build
          if (typeof builder !== 'function') {
            release(jobFile)
            try { unlinkSync(jobFile) } catch { /* ignore */ }
            continue
          }
          const result = await builder(job.sessionId, this.root)
          this.stats.lastRunAt = new Date().toISOString()
          if (result && result.skipped) {
            // 05-VERIFY D5：空会话等无可记忆内容 → 不算 processed，也不算 failed，直接出队
            this.stats.skipped++
            out.skipped++
            this.logger.info?.(`[dsh-memory-spark] skipped ${job.sessionId}: ${result.reason || 'skipped'}`)
          } else {
            this.stats.processed++
            out.processed++
            const verb = kind === 'knowledge' ? 'knowledge'
              : kind === 'trash' ? 'trashed'
                : kind === 'savings' ? 'savings snapshot'
                  : kind === 'idle' ? 'idle-draft' : 'archived'
            this.logger.info?.(`[dsh-memory-spark] ${verb} ${job.sessionId} in ${Date.now() - t0}ms`)
          }
          release(jobFile)
          try { unlinkSync(jobFile) } catch { /* ignore */ }
        } catch (err) {
          const job = readJson(jobFile, { attempts: 0 }) || {}
          const attempts = (job.attempts || 0) + 1
          this.stats.lastError = String(err?.message || err)
          if (attempts >= MAX_ATTEMPTS) {
            this.logger.warn(`[dsh-memory-spark] archive failed permanently after ${attempts}: ${this.stats.lastError}`)
            this.stats.failed++
            out.failed++
            release(jobFile)
            try { renameSync(jobFile, `${jobFile}.dead`) } catch { /* ignore */ }
          } else {
            writeJsonAtomic(jobFile, { ...job, attempts, nextRetryAt: Date.now() + 60_000 * Math.pow(2, attempts), lastError: this.stats.lastError })
            release(jobFile)
          }
        }
      }
    } finally {
      this.busy = false
    }
    return out
  }
}

export { TICK_MS, MAX_ATTEMPTS, LEASE_MS }

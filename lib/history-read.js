/**
 * 首次使用引导的持久标记 + 历史会话主动读取。
 *
 * 读取的产物始终走既有的记忆管线，不另造一套索引：
 *   sessionQuery.readSession → digestSession(force) → episode + 能力
 *   → extractKnowledgeForSession → 方法/知识（按现有门槛进入有效或草稿）
 *
 * 状态文件只记进度和计数，不落会话正文，也不落模型输入。整个批次顺序执行，
 * 单条失败不阻断其余会话；重启后再次读取靠既有幂等幂等键与 auto marker 续上。
 */
import path from 'node:path'
import { readdirSync } from 'node:fs'
import { runtimePaths, readJson, readJsonl, writeJsonAtomic } from './fs.js'
import { digestSession, extractCapabilitiesFromSnapshot } from './archive.js'
import { extractKnowledgeForSession } from './auto-knowledge.js'
import { resolveKnowledgeSettings } from './config.js'

export const ONBOARDING_FILE = '.onboarding.json'
export const HISTORY_FILE = '.history-read.json'

const nowIso = () => new Date().toISOString()
const onboardingPath = (root) => path.join(root, ONBOARDING_FILE)
const historyPath = (root) => path.join(root, HISTORY_FILE)

export function defaultOnboarding() {
  return { version: 1, seen: false, completedAt: null, choice: null }
}

export function readOnboarding(root) {
  const raw = readJson(onboardingPath(root), null)
  if (!raw || typeof raw !== 'object') return defaultOnboarding()
  return {
    version: 1,
    seen: raw.seen === true,
    completedAt: typeof raw.completedAt === 'string' ? raw.completedAt : null,
    choice: raw.choice === 'read' || raw.choice === 'skip' ? raw.choice : null
  }
}

/** 完成/跳过首次引导。引导内点「重播」不写此文件。 */
export function completeOnboarding(root, { choice = null } = {}) {
  if (choice !== null && choice !== 'read' && choice !== 'skip') {
    const err = new Error('choice 只能是 read 或 skip')
    err.code = 'E_BAD_REQUEST'
    throw err
  }
  const next = { ...defaultOnboarding(), seen: true, completedAt: nowIso(), choice }
  writeJsonAtomic(onboardingPath(root), next, { throwOnError: true })
  return next
}

export function defaultHistoryState() {
  return {
    version: 1,
    status: 'idle',
    source: null,
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
    total: 0,
    completed: 0,
    processed: 0,
    archivedOnly: 0,
    skipped: 0,
    failed: 0,
    unchanged: 0,
    summary: {
      sessionsRead: 0,
      episodes: 0,
      capabilitiesCreated: 0,
      capabilityBumps: 0,
      capabilitiesUnchanged: 0,
      capabilityFailures: 0,
      knowledgeCreated: 0,
      knowledgeActive: 0,
      knowledgeDrafts: 0,
      knowledgeNoop: 0,
      knowledgeSkipped: 0,
      knowledgeFailed: 0
    },
    knowledgeReasons: {},
    listingError: null
  }
}

/** 旧版本或半截文件一律回落到可重新开始的默认态；进度文件永远不是事实来源。 */
export function readHistoryState(root) {
  const raw = readJson(historyPath(root), null)
  if (!raw || typeof raw !== 'object') return defaultHistoryState()
  const base = defaultHistoryState()
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0)
  return {
    ...base,
    status: ['idle', 'running', 'completed', 'completed_with_errors', 'cancelled', 'interrupted'].includes(raw.status) ? raw.status : 'interrupted',
    source: raw.source === 'onboarding' || raw.source === 'settings' ? raw.source : null,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : null,
    total: num(raw.total), completed: num(raw.completed), processed: num(raw.processed),
    archivedOnly: num(raw.archivedOnly), skipped: num(raw.skipped), failed: num(raw.failed), unchanged: num(raw.unchanged),
    summary: Object.fromEntries(Object.keys(base.summary).map((k) => [k, num(raw.summary?.[k])])),
    knowledgeReasons: raw.knowledgeReasons && typeof raw.knowledgeReasons === 'object' && !Array.isArray(raw.knowledgeReasons)
      ? Object.fromEntries(Object.entries(raw.knowledgeReasons).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) > 0).slice(0, 12))
      : {},
    listingError: typeof raw.listingError === 'string' ? raw.listingError.slice(0, 80) : null
  }
}

function writeHistory(root, state) {
  writeJsonAtomic(historyPath(root), state, { throwOnError: true })
  return state
}

/**
 * 给 UI 的只读快照。运行标记在进程内：磁盘写着 running 但宿主已重启时，
 * 必须如实报 interrupted，让用户能重新点读取，而不是永久转圈。
 */
export function historyView(root, { running = false } = {}) {
  const s = readHistoryState(root)
  const active = running === true
  let status = s.status
  if (status === 'running' && !active) status = 'interrupted'
  if (active && status !== 'running') status = 'running'
  return { ...s, status, active }
}

/** 给任务用：启动时清掉上一次计数。 */
export function freshHistoryState(source) {
  const t = nowIso()
  return {
    ...defaultHistoryState(),
    status: 'running',
    source: source === 'onboarding' ? 'onboarding' : 'settings',
    startedAt: t,
    updatedAt: t
  }
}

export const historyFiles = { onboardingPath, historyPath }

/**
 * 完整枚举：宿主当前+持久化会话，再并上记忆归档 manifest 中的会话。
 * 后者即使原会话日志已被删除/回收，仍可从已存情节提炼方法；原文不可读时不再重建能力。
 */
export async function discoverHistoryTargets(root, sq) {
  const targets = new Map()
  let listingError = null
  if (!sq || typeof sq.listSessions !== 'function') {
    const err = new Error('sessionQuery.listSessions 不可用')
    err.code = 'E_NO_SESSION_QUERY'
    throw err
  }
  try {
    const records = await sq.listSessions()
    for (const rec of Array.isArray(records) ? records : []) {
      const h = rec?.header || rec?.session || rec
      const id = h?.id || rec?.sessionId
      if (!id) continue
      targets.set(String(id), { id: String(id), hasRaw: typeof sq.readSession === 'function', live: rec?.live === true, title: String(h?.title || '') })
    }
  } catch (err) {
    listingError = String(err?.code || err?.message || 'list-failed').slice(0, 80)
  }
  try {
    for (const row of readJsonl(runtimePaths(root).manifestFile)) {
      const id = row?.sessionId
      if (!id) continue
      const k = String(id)
      // 手动遗忘的会话即使用户仍能在本机原文里看到，也不再作为「历史读取」目标复活。
      if (row.status === 'forgotten') { targets.delete(k); continue }
      const old = targets.get(k)
      if (old) {
        old.archived = true; old.episodeFinal = row.status !== 'draft'
        if (!old.title && row.title) old.title = String(row.title)
      } else targets.set(k, { id: k, hasRaw: false, archived: true, episodeFinal: row.status !== 'draft', live: false, title: String(row.title || '') })
    }
  } catch { /* fail open：manifest 读失败不阻断 raw 读取 */ }
  return { targets: [...targets.values()], listingError }
}

const safeReason = (v) => String(v || 'error').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'error'

/**
 * 执行历史读取。默认依赖可注入，便于测试；生产调用由 HTTP 闭包持有 running 状态。
 * @param {string} root
 * @param {object} deps
 */
export async function runHistoryRead(root, deps = {}) {
  const {
    sq, ctx = null, config = {}, state = null, logger = console, flags = {},
    onChange = null, isCancelled = null, source = 'settings',
    digest = digestSession, knowledge = extractKnowledgeForSession, capabilities = extractCapabilitiesFromSnapshot
  } = deps
  const st = freshHistoryState(source)
  writeHistory(root, st)
  const changed = () => { st.updatedAt = nowIso(); writeHistory(root, st); try { onChange?.(historyView(root, { running: true })) } catch { /* UI callback must not break job */ } }
  const cancelled = () => { try { return typeof isCancelled === 'function' && isCancelled() === true } catch { return false } }

  try {
    if (!sq || typeof sq.listSessions !== 'function') {
      st.status = 'interrupted'
      st.listingError = 'no-session-query'
      st.updatedAt = nowIso(); st.finishedAt = st.updatedAt
      writeHistory(root, st)
      return st
    }
    if (flags?.importing) {
      st.status = 'interrupted'; st.listingError = 'importing'
      st.updatedAt = nowIso(); st.finishedAt = st.updatedAt
      writeHistory(root, st)
      return st
    }

    const { targets, listingError } = await discoverHistoryTargets(root, sq)
    st.total = targets.length
    st.listingError = listingError
    changed()

    for (const target of targets) {
      if (cancelled()) { st.status = 'cancelled'; st.finishedAt = nowIso(); changed(); return st }

      let readFailure = null
      // 已在记忆库里有终稿的会话不重复归档；原文仍可读时只补跑能力抽取（不重写情节），
      // 原文不可读时保留既有能力库，仅从终稿情节提炼方法/知识。新会话与空闲草稿才走 digest 补全。
      const alreadyFinal = target.archived === true && target.episodeFinal !== false
      const needsDigest = target.hasRaw === true && !alreadyFinal
      let snapshot = null
      if (target.hasRaw === true && (needsDigest || alreadyFinal)) {
        try { snapshot = await sq.readSession(target.id) }
        catch (err) { readFailure = safeReason(err?.code || err?.name || 'unreadable') }
      }

      let sessionReadable = false
      let knowledgeEligible = false

      if (needsDigest && snapshot) {
        try {
          const res = await digest(root, target.id, sq, {
            force: true, config, state, ctx, reader: async () => snapshot
          })
          if (res?.skipped) {
            st.skipped++
            // 不阻断后续会话；价值门控/子代理/空会话是预期跳过，不记为错误。
          } else if (res?.episode) {
            sessionReadable = true
            st.processed++
            st.summary.sessionsRead++
            st.summary.episodes++
            const cap = res.capabilities || {}
            st.summary.capabilitiesCreated += Number(cap.created || 0)
            st.summary.capabilityBumps += Number(cap.bumped || 0)
            st.summary.capabilityFailures += Number(cap.failures || 0)
            st.summary.capabilitiesUnchanged += Number(cap.unchanged || 0)
            knowledgeEligible = true
          } else {
            st.skipped++
          }
        } catch (err) {
          st.failed++
          st.listingError = st.listingError || safeReason(err?.code || err?.name || 'digest-failed')
          logger?.warn?.(`[dsh-memory-spark] history read digest failed: ${safeReason(err?.code || err?.name)}`)
        }
      } else if (alreadyFinal) {
        // 原文已不在，但情节 md 在：仍算已读到的历史记忆，可继续抽知识；不重建能力。
        sessionReadable = true
        st.archivedOnly++
        st.processed++
        knowledgeEligible = true
        // 终稿不重归档；但原文还在时，工具调用里的脚本仍可用于补齐历史能力（幂等去重）。
        if (snapshot && Array.isArray(snapshot.events)) {
          const cap = capabilities(root, { sessionId: target.id, snapshot, title: target.title || '', config, logger }) || {}
          st.summary.capabilitiesCreated += Number(cap.created || 0)
          st.summary.capabilityBumps += Number(cap.bumped || 0)
          st.summary.capabilityFailures += Number(cap.failures || 0)
          st.summary.capabilitiesUnchanged += Number(cap.unchanged || 0)
        }
      } else {
        st.skipped++
        logger?.warn?.(`[dsh-memory-spark] history read skipped unreadable session: ${readFailure || 'unavailable'}`)
      }

      if (knowledgeEligible && sessionReadable) {
        try {
          const settings = resolveKnowledgeSettings(root, config)
          const marker = await knowledge(root, target.id, {
            ctx, settings, state, logger, flags, ignoreBudget: true,
            sessionQuery: sq, snapshot: snapshot && Array.isArray(snapshot.events) ? snapshot : undefined
          })
          const created = Array.isArray(marker?.created) ? marker.created.length : 0
          if (marker?.status === 'done' && created > 0) {
            st.summary.knowledgeCreated += created
            const drafts = Array.isArray(marker.draftIds)
              ? marker.draftIds.length
              : (Array.isArray(marker.created) && marker.activated === false ? created : 0)
            st.summary.knowledgeDrafts += drafts
            st.summary.knowledgeActive += Math.max(0, created - drafts)
          } else if (marker?.status === 'none' || marker?.status === 'done') {
            st.summary.knowledgeNoop++
          } else if (marker?.status === 'failed') {
            st.summary.knowledgeFailed++
            // v1.5.14：失败也记原因码（timeout / empty / invalid-json / llm-error / io），
            // 供状态页与事后排查区分「模型超时」「返回空」「输出解析不了」。
            const why = safeReason(marker?.reason || 'failed')
            st.knowledgeReasons[why] = (st.knowledgeReasons[why] || 0) + 1
            logger?.warn?.(`[dsh-memory-spark] history read knowledge failed: ${why}`)
          } else {
            st.summary.knowledgeSkipped++
            const why = safeReason(marker?.reason || 'skipped')
            st.knowledgeReasons[why] = (st.knowledgeReasons[why] || 0) + 1
          }
        } catch (err) {
          st.summary.knowledgeFailed++
          st.knowledgeReasons.internal = (st.knowledgeReasons.internal || 0) + 1
          logger?.warn?.(`[dsh-memory-spark] history read knowledge failed: ${safeReason(err?.code || err?.name)}`)
        }
      }

      st.completed++
      changed()
    }

    if (cancelled()) st.status = 'cancelled'
    else if (st.failed > 0 || st.summary.capabilityFailures > 0 || st.summary.knowledgeFailed > 0) st.status = 'completed_with_errors'
    else st.status = 'completed'
    st.finishedAt = nowIso()
    changed()
    return st
  } catch (err) {
    st.status = 'interrupted'
    st.listingError = safeReason(err?.code || err?.name || 'job-failed')
    st.finishedAt = nowIso()
    try { changed() } catch { /* ignore */ }
    logger?.warn?.(`[dsh-memory-spark] history read stopped: ${st.listingError}`)
    return st
  }
}

// 供将来诊断：哪些隐藏状态文件属于该功能（不参与记忆包内容）。
export function historyReadFileNames(root) {
  try { return readdirSync(root).filter((n) => n === ONBOARDING_FILE || n === HISTORY_FILE) } catch { return [] }
}

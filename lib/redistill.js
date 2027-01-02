/**
 * lib/redistill.js — v1.5.15 存量记忆的批量 LLM 精炼（「重新提炼」）。
 *
 * 做什么：
 *   1) 备份（archive / episodes / index / capabilities）到 <root>/backups/redistill-<ts>/，失败即中止不写任何东西；
 *   2) 逐条读回原会话（sessionQuery.readSession）→ 重跑规则特征 → 模型重写标题/摘要（缓存命中跳过）；
 *      找到该会话关联的活跃能力，用同一份会话上下文复核/命名/归档；
 *   3) 其余未被会话覆盖的活跃能力单独复核一次；
 *   4) 写回 manifest / md / index / triggers / dossiers，状态落 <root>/.redistill.json 供 UI 轮询。
 *
 * 不做什么：不修改知识库（knowledge/），不删除任何脚本正文，不改用户手动遗忘（manualForget）能力。
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  ensureLayout, nowIso, readJson, readJsonl, runtimePaths, safeFileName, writeAtomic, writeJsonAtomic, writeJsonlAtomic
} from './fs.js'
import { extractFeatures, rebuildFromManifest, renderSessionMarkdown } from './archive.js'
import { redactSecrets } from './secret-guard.js'
import { resolveDistillSettings } from './config.js'
import { loadCapabilities } from './capability.js'
import {
  DISTILL_PROMPT_VERSION, refineCapabilityWithLlm, refineEpisodeWithLlm, sourceHashOfFeatures
} from './distill.js'
import { resolveModel } from './auto-knowledge.js'

export function redistillFile(root) {
  return path.join(root, '.redistill.json')
}

function emptySummary() {
  return {
    episodes: { total: 0, refined: 0, cached: 0, skipped: 0, failed: 0 },
    skills: { total: 0, evaluated: 0, refined: 0, archived: 0, cached: 0, skipped: 0, failed: 0 }
  }
}

export function readRedistillState(root) {
  const st = readJson(redistillFile(root), null)
  if (!st || typeof st !== 'object' || Array.isArray(st)) {
    return { schema: 1, status: 'idle', phase: 'done', done: 0, total: 0, startedAt: null, finishedAt: null, backupDir: null, error: null, summary: emptySummary() }
  }
  return { ...st, summary: { ...emptySummary(), ...(st.summary || {}) } }
}

export function redistillView(root, { running = false } = {}) {
  const st = readRedistillState(root)
  const status = st.status === 'running' && !running ? 'interrupted' : st.status
  return { ...st, status, active: running === true }
}

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`
}

function makeBackup(root) {
  const p = runtimePaths(root)
  const backupDir = path.join(root, 'backups', `redistill-${stampNow()}`)
  mkdirSync(backupDir, { recursive: true })
  const items = [['archive', p.archiveDir], ['episodes', p.episodesDir], ['index', p.indexDir], ['capabilities', p.capabilitiesDir]]
  for (const [label, src] of items) {
    if (!existsSync(src)) continue
    cpSync(src, path.join(backupDir, label), { recursive: true, filter: (s) => path.basename(s) !== '.staging' })
  }
  return backupDir
}

function tallySkill(r, skills) {
  skills.evaluated += 1
  if (r?.ok && r.archived) skills.archived += 1
  else if (r?.ok && r.cached) skills.cached += 1
  else if (r?.ok && r.changed) skills.refined += 1
  else if (r?.ok) skills.cached += 1
  else if (['disabled', 'explicit', 'E_NOT_FOUND', 'no-llm'].includes(r?.code)) skills.skipped += 1
  else skills.failed += 1
}

/**
 * 批量重新提炼存量记忆。
 * @param {string} root
 * @param {{sq?:object, ctx?:object, config?:object, logger?:console, isCancelled?:()=>boolean}} deps
 */
export async function runRedistill(root, { sq, ctx, config = {}, logger = console, isCancelled = () => false } = {}) {
  const p = ensureLayout(root)
  const settings = resolveDistillSettings(root, config)
  if (!settings.enabled) return { ok: false, code: 'disabled', message: '精炼层已关闭（distill.enabled=false）' }
  if (!sq || typeof sq.readSession !== 'function') return { ok: false, code: 'no-session-query', message: '会话读取不可用' }
  if (!ctx) return { ok: false, code: 'no-llm', message: '未配置可用模型' }
  let model = null
  try { model = await resolveModel(ctx, { autoModel: settings.model }) } catch { model = null }
  if (!model) return { ok: false, code: 'no-llm', message: '未配置可用模型' }
  const modelName = `${model.provider}/${model.model}`

  const startedAt = nowIso()
  const summary = emptySummary()
  const allRows = readJsonl(p.manifestFile)
  const rows = allRows.filter((r) => r && r.id && r.sessionId && r.status !== 'forgotten')
  let activeCaps = []
  try { activeCaps = loadCapabilities(root) } catch { activeCaps = [] }
  summary.episodes.total = rows.length
  summary.skills.total = activeCaps.length
  const totalUnits = rows.length + activeCaps.length

  let backupDir
  try {
    backupDir = makeBackup(root)
  } catch (err) {
    return { ok: false, code: 'E_BACKUP', message: `备份失败，已中止（未改动任何记忆）：${String(err?.message || err)}` }
  }

  const st = {
    schema: 1,
    status: 'running',
    phase: 'episodes',
    done: 0,
    total: totalUnits,
    startedAt,
    finishedAt: null,
    backupDir,
    model: modelName,
    error: null,
    summary
  }
  const save = (patch = {}) => {
    Object.assign(st, patch)
    try { writeJsonAtomic(redistillFile(root), st) } catch { /* 状态落盘失败不影响主线 */ }
  }
  save()

  const touchedCaps = new Set()
  let manifestDirty = false
  let cancelled = false

  const refineCap = async (id, session) => {
    if (touchedCaps.has(id)) return
    touchedCaps.add(id)
    let r
    try {
      r = await refineCapabilityWithLlm(root, id, { session, ctx, config, logger })
    } catch (err) {
      logger?.warn?.(`[dsh-memory-spark] 重新提炼：技能复核异常（${id}）：${err?.message || err}`)
      r = { ok: false, code: 'E_REFINE' }
    }
    tallySkill(r, summary.skills)
  }

  // ---- 第一阶段：逐条会话（摘要 + 关联技能） ----
  for (const row of rows) {
    if (isCancelled()) { cancelled = true; break }
    let features = null
    let snapshot = null
    try { snapshot = await sq.readSession(row.sessionId) } catch { snapshot = null }
    let events = snapshot?.events
    if (Array.isArray(events)) {
      try { events = redactSecrets(root, events) } catch { /* fail-open 与归档一致 */ }
      try { features = extractFeatures(events) } catch { features = null }
    }
    const usable = features && (features.userTexts.length || features.assistantTexts.length)
    if (!usable) {
      summary.episodes.skipped += 1
    } else {
      const srcHash = sourceHashOfFeatures(features)
      const cached = row.summaryBy === 'llm' && row.distill
        && row.distill.srcHash === srcHash && row.distill.promptVersion === DISTILL_PROMPT_VERSION
      let episodeSummaryText = row.summary
      if (cached) {
        summary.episodes.cached += 1
      } else {
        const ep = { ...row }
        let r
        try {
          r = await refineEpisodeWithLlm({ root, episode: ep, features, ctx, config, logger })
        } catch (err) {
          r = { ok: false, code: 'E_REFINE' }
          logger?.warn?.(`[dsh-memory-spark] 重新提炼：摘要提炼异常（${row.sessionId}）：${err?.message || err}`)
        }
        if (r?.ok && r.changed) {
          ep.updatedAt = nowIso()
          const md = renderSessionMarkdown(ep, features)
          ep.contentHash = createHash('sha256').update(md, 'utf8').digest('hex').slice(0, 16)
          writeAtomic(path.join(p.sessionsDir, `${safeFileName(ep.id)}.md`), md)
          Object.assign(row, ep)
          manifestDirty = true
          episodeSummaryText = ep.summary
          summary.episodes.refined += 1
        } else if (r?.ok) {
          summary.episodes.cached += 1
        } else if (r?.code === 'disabled' || r?.code === 'too-short') {
          summary.episodes.skipped += 1
        } else {
          summary.episodes.failed += 1
        }
      }
      // 该会话关联的活跃能力：用这轮会话上下文复核（每会话读到的 features 复用）。
      if (!cancelled) {
        const ids = activeCaps.filter((c) => c && c.id && !touchedCaps.has(c.id)
          && Array.isArray(c.sourceSessions) && c.sourceSessions.includes(row.sessionId)).map((c) => c.id)
        for (const id of ids) {
          if (isCancelled()) { cancelled = true; break }
          await refineCap(id, { sessionId: row.sessionId, title: row.title, summary: episodeSummaryText, features })
        }
      }
    }
    summary.skills.total = activeCaps.length
    save({ done: summary.episodes.total ? Math.min(rows.length, summary.episodes.refined + summary.episodes.cached + summary.episodes.skipped + summary.episodes.failed) : 0 })
    if (cancelled) break
  }

  // ---- 第二阶段：剩余未覆盖的活跃能力（只有元数据 + 脚本文本，无会话上下文） ----
  if (!cancelled) {
    save({ phase: 'skills' })
    for (const c of activeCaps) {
      if (isCancelled()) { cancelled = true; break }
      if (!c || !c.id || touchedCaps.has(c.id)) continue
      // 二次确认能力仍活跃（可能在本轮前半段被归档）
      if (c.status && c.status !== 'active') continue
      await refineCap(c.id, null)
    }
  }

  try {
    if (manifestDirty) writeJsonlAtomic(p.manifestFile, allRows)
    rebuildFromManifest(root, { logger })
  } catch (err) {
    logger?.warn?.(`[dsh-memory-spark] 重新提炼：重建索引失败：${err?.message || err}`)
  }

  const hadFailure = summary.episodes.failed > 0 || summary.skills.failed > 0
  const finalStatus = cancelled ? 'cancelled' : (hadFailure ? 'completed_with_errors' : 'completed')
  save({ status: finalStatus, phase: 'done', finishedAt: nowIso(), done: totalUnits })
  return { ok: true, status: finalStatus, backupDir, summary: st.summary, tookMs: Date.now() - Date.parse(startedAt) }
}

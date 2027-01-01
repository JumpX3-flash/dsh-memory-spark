/**
 * 手动遗忘：把用户判定为杂质的单条记忆从所有活跃面撤下，并保留可恢复的原始投影。
 *
 * 设计不是「删除文件」：
 *   - ep / 偏好 / 习惯 / 知识：复用各自的软状态（manifest.status、raw 墓碑、status=deleted）；
 *   - 能力：复用 .archived 原子搬家，但打上 manualForget 标记，防止自动重抽原地复活；
 *   - 向量索引同步剔除 id，卷宗/触发倒排/脑图缓存重建；
 *   - archive/forgotten.json 只保存恢复所需的快照与显示元信息，audit/manual-forget.jsonl 留操作流水。
 *
 * 明确边界：遗忘是可恢复的活跃面剔除，不是安全擦除；归档 md、版本文件与 raw 仍留在本机磁盘。
 */

import path from 'node:path'
import { mkdirSync } from 'node:fs'
import {
  runtimePaths, readJsonl, readJson, writeJsonlAtomic, writeJsonAtomic, appendJsonl, nowIso
} from './fs.js'
import { correctPreference, derivePreferences, syncIndexes } from './router.js'
import { loadCapabilities, readLatestComplete, archiveCapabilityEntry, restoreCapabilityEntry } from './capability.js'
import { loadKnowledgeHead, deleteKnowledge, restoreForgottenKnowledge } from './knowledge.js'
import { rebuildFromManifest } from './archive.js'
import { clearBrainCache } from './brain.js'
import { removeDocVectors } from './semantic.js'

const FORGET_ID_RE = /^(pref|habit|ep|cap|kn)-[A-Za-z0-9_-]{1,64}$/
const KIND_LABEL = { ep: '情节', pref: '偏好', habit: '习惯', cap: '能力', kn: '知识' }

export function forgottenRegistryFile(root) {
  return path.join(runtimePaths(root).archiveDir, 'forgotten.json')
}

function forgetAuditFile(root) {
  return path.join(runtimePaths(root).auditDir, 'manual-forget.jsonl')
}

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
}

function kindOfId(id) {
  return String(id || '').split('-')[0]
}

function registryItems(root) {
  const raw = readJson(forgottenRegistryFile(root), null)
  return Array.isArray(raw?.items) ? raw.items.filter((x) => x && FORGET_ID_RE.test(String(x.id || ''))) : []
}

function writeRegistry(root, items) {
  const file = forgottenRegistryFile(root)
  mkdirSync(path.dirname(file), { recursive: true })
  const res = writeJsonAtomic(file, { schema: 1, updatedAt: nowIso(), items })
  if (res && res.ok === false) return { ok: false, error: String(res.error?.message || res.error || 'write failed') }
  return { ok: true }
}

function auditEvent(root, event) {
  mkdirSync(runtimePaths(root).auditDir, { recursive: true })
  try { appendJsonl(forgetAuditFile(root), { at: nowIso(), ...event }) } catch { /* 主状态已变更；审计是尽力而为 */ }
}

/** 手动遗忘条目列表（新的在前）；只暴露恢复页需要的摘要。 */
export function listForgotten(root) {
  return registryItems(root)
    .map((x) => ({
      id: String(x.id), kind: String(x.kind || kindOfId(x.id)), title: cleanText(x.title, 160),
      forgottenAt: x.forgottenAt || null, reason: cleanText(x.reason, 200),
      previousStatus: cleanText(x.restore?.previousStatus || x.restore?.status || '', 24) || null
    }))
    .sort((a, b) => String(b.forgottenAt || '').localeCompare(String(a.forgottenAt || '')))
}

export function countForgotten(root) {
  return registryItems(root).length
}

function notFound(id) {
  return { ok: false, code: 'E_NOT_FOUND', message: `未找到可遗忘的条目：${id}` }
}

async function scrubVectors(root, id) {
  try { await removeDocVectors(root, [id]) } catch { /* 向量是可选增强；活跃集合过滤才是召回红线 */ }
}

function refreshAfterChange(root, reason) {
  try { syncIndexes(root, reason) } catch { /* 单条恢复路径各自已刷新主索引 */ }
  try { clearBrainCache() } catch { /* 缓存清不掉时 revision 仍会让下一次失效 */ }
}

/**
 * 遗忘一条。幂等：已遗忘会直接返回已有登记。
 * @param {string} root
 * @param {{id:string, reason?:string}} input
 */
export async function forgetMemory(root, { id, reason = '' } = {}) {
  id = String(id || '')
  if (!FORGET_ID_RE.test(id)) return { ok: false, code: 'E_BAD_REQUEST', message: 'id 必须是单条 pref/habit/ep/cap/kn 的合法 id' }
  const prior = registryItems(root).find((x) => String(x.id) === id)
  if (prior) {
    return {
      ok: true, id, kind: prior.kind || kindOfId(id), title: cleanText(prior.title, 160), action: 'forget',
      forgottenAt: prior.forgottenAt || null, recoverable: true, idempotent: true
    }
  }
  const p = runtimePaths(root)
  const at = nowIso()
  const why = cleanText(reason, 200) || 'manual-forget'
  const baseKind = kindOfId(id)
  let kind = baseKind
  let title = id
  let restore = null

  try {
    if (baseKind === 'ep') {
      const rows = readJsonl(p.manifestFile)
      const row = rows.find((r) => r && r.id === id)
      if (!row) return notFound(id)
      if (row.status === 'forgotten') return { ok: true, id, kind, title: cleanText(row.title, 160), action: 'forget', forgottenAt: row.forgottenAt || at, recoverable: true, idempotent: true }
      title = cleanText(row.title || row.id, 160)
      restore = { previousStatus: row.status === 'draft' ? 'draft' : 'final' }
      row.forgottenPreviousStatus = restore.previousStatus
      row.status = 'forgotten'
      row.forgottenAt = at
      row.forgottenReason = why
      const wr = writeJsonlAtomic(p.manifestFile, rows)
      if (wr && wr.ok === false) return { ok: false, code: 'E_WRITE_LOST', message: '写入遗忘状态失败' }
      // manifest 留墓碑，索引/倒排/卷宗只投影活跃行（router.syncIndexes 与 rebuildFromManifest 已过滤）。
      rebuildFromManifest(root)
      await scrubVectors(root, id)
    } else if (baseKind === 'pref' || baseKind === 'habit') {
      const derived = derivePreferences(p.preferencesRawFile)
      const row = derived.find((d) => d && d.id === id && d.status === 'active')
      if (!row) return notFound(id)
      kind = row.kind || baseKind
      title = cleanText(`${row.key || ''}：${row.value || ''}`, 160) || id
      restore = {
        id: row.id, kind: row.kind || baseKind, key: row.key, value: row.value || '',
        triggers: Array.isArray(row.triggers) ? row.triggers.slice() : [], tags: Array.isArray(row.tags) ? row.tags.slice() : [],
        scope: row.scope || 'global', pinned: row.pinned === true, source: row.source || 'user-correction'
      }
      const r = correctPreference(root, { id, kind: restore.kind, action: 'delete', reason: why })
      if (!r?.ok) return { ok: false, code: r?.error || 'E_WRITE_FAILED', message: '写入偏好墓碑失败' }
    } else if (baseKind === 'cap') {
      const row = loadCapabilities(root).find((x) => x && x.id === id)
      if (!row) return notFound(id)
      let latest = null
      try { latest = readLatestComplete(root, id) } catch { /* 用索引名兜底 */ }
      title = cleanText(latest?.record?.name || row.name || row.title || id, 160)
      restore = { previousStatus: 'active' }
      const r = archiveCapabilityEntry(root, id, { now: at, reason: 'manual-forget', decayState: { reason: 'manual-forget' } })
      if (!r?.ok) return { ok: false, code: r?.code || 'E_FORGET_FAILED', message: r?.message || '能力归档失败' }
    } else if (baseKind === 'kn') {
      const head = loadKnowledgeHead(root, id)
      if (!head) return notFound(id)
      if (head.status === 'deleted') return { ok: true, id, kind, title: cleanText(head.title || id, 160), action: 'forget', forgottenAt: head.updatedAt || at, recoverable: false, idempotent: true }
      title = cleanText(head.title || head.problemClass || id, 160)
      restore = { previousStatus: head.status || 'active' }
      const r = deleteKnowledge(root, { id, confirm: true, reason: why, manual: true })
      if (!r?.ok) return { ok: false, code: r?.error || r?.code || 'E_FORGET_FAILED', message: r?.message || '知识删除失败' }
    } else {
      return { ok: false, code: 'E_BAD_REQUEST', message: '不支持遗忘该类型' }
    }

    const record = { id, kind, title, forgottenAt: at, reason: why, restore }
    const next = [...registryItems(root).filter((x) => String(x.id) !== id), record]
    const saved = writeRegistry(root, next)
    if (!saved.ok) return { ok: false, code: 'E_WRITE_LOST', message: `条目已下架但遗忘登记写入失败：${saved.error}` }
    auditEvent(root, { action: 'forget', id, kind, title, reason: why, recoverable: true })
    // 所有类型共用：向量是可选派生投影，剔除目标 id，不碰其它条目的向量。
    await scrubVectors(root, id)
    refreshAfterChange(root, 'manual-forget')
    return { ok: true, id, kind, title, action: 'forget', forgottenAt: at, recoverable: true, idempotent: false }
  } catch (err) {
    return { ok: false, code: err?.code || 'E_INTERNAL', message: String(err?.message || err) }
  }
}

/** 从「已遗忘」恢复，不改变其它活跃记忆。 */
export async function restoreForgotten(root, { id, reason = '' } = {}) {
  id = String(id || '')
  const items = registryItems(root)
  const record = items.find((x) => String(x.id) === id)
  if (!record) return { ok: false, code: 'E_NOT_FOUND', message: `未找到手动遗忘记录：${id}` }
  const p = runtimePaths(root)
  const kind = record.kind || kindOfId(id)
  const why = cleanText(reason, 200) || 'manual-forget-restore'
  let restoredStatus = null
  try {
    if (kind === 'ep') {
      const rows = readJsonl(p.manifestFile)
      const row = rows.find((r) => r && r.id === id)
      if (!row) return notFound(id)
      if (row.status === 'forgotten') {
        row.status = record.restore?.previousStatus === 'draft' ? 'draft' : 'final'
        delete row.forgottenPreviousStatus
        delete row.forgottenAt
        delete row.forgottenReason
        const wr = writeJsonlAtomic(p.manifestFile, rows)
        if (wr && wr.ok === false) return { ok: false, code: 'E_WRITE_LOST', message: '写入恢复状态失败' }
        rebuildFromManifest(root)
      }
    } else if (kind === 'pref' || kind === 'habit') {
      const derived = derivePreferences(p.preferencesRawFile)
      const active = derived.find((d) => d && d.status === 'active' && d.id === id)
      if (!active) {
        const snap = record.restore
        if (!snap || !snap.key) return { ok: false, code: 'E_RESTORE_UNAVAILABLE', message: '缺少恢复快照，无法恢复该偏好' }
        const clash = derived.find((d) => d && d.status === 'active' && d.id !== id && d.key === snap.key && (d.kind || 'pref') === (snap.kind || kind))
        if (clash) return { ok: false, code: 'E_CONFLICT', message: `同一键已有新的生效记忆（${clash.id}），请先处理后再恢复` }
        const r = correctPreference(root, {
          id, kind: snap.kind || kind, action: 'restore', key: snap.key, value: snap.value || '',
          triggers: Array.isArray(snap.triggers) ? snap.triggers : [], tags: Array.isArray(snap.tags) ? snap.tags : [],
          scope: snap.scope || 'global', pinned: snap.pinned === true, source: snap.source || 'user-correction', reason: why
        })
        if (!r?.ok) return { ok: false, code: r?.error || 'E_WRITE_FAILED', message: '恢复偏好失败' }
      }
    } else if (kind === 'cap') {
      const active = loadCapabilities(root).some((x) => x && x.id === id)
      if (!active) {
        const r = restoreCapabilityEntry(root, id)
        if (!r?.ok) return { ok: false, code: r?.code || 'E_RESTORE_FAILED', message: r?.message || '恢复能力失败' }
      }
    } else if (kind === 'kn') {
      const r = restoreForgottenKnowledge(root, { id, reason: why, status: record.restore?.previousStatus || null })
      if (!r?.ok) return { ok: false, code: r?.error || r?.code || 'E_RESTORE_FAILED', message: r?.message || '恢复知识失败' }
      restoredStatus = r.status || null
    } else {
      return { ok: false, code: 'E_BAD_REQUEST', message: '不支持恢复该类型' }
    }
    const saved = writeRegistry(root, items.filter((x) => String(x.id) !== id))
    if (!saved.ok) return { ok: false, code: 'E_WRITE_LOST', message: `条目已恢复但登记清理失败：${saved.error}` }
    auditEvent(root, { action: 'restore', id, kind, title: record.title || id, reason: why })
    refreshAfterChange(root, 'manual-forget-restore')
    return { ok: true, id, kind, title: cleanText(record.title || id, 160), action: 'restore', restoredAt: nowIso(), restored: true, ...(restoredStatus ? { status: restoredStatus } : {}) }
  } catch (err) {
    return { ok: false, code: err?.code || 'E_INTERNAL', message: String(err?.message || err) }
  }
}

export const FORGET_KIND_LABEL = KIND_LABEL

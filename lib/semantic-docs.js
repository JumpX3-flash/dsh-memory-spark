/**
 * v5 语义索引的「文档侧」：把记忆区的四类条目拼成可嵌入文本，增量刷向量。
 *
 * 单拎出来的原因：semantic.js 只管向量化本身（不 import 任何存储层），
 * router.js 又被这些存储层 import —— 文档收集放在这里，才不会绕成环。
 *
 * 全部 fail-open：模型缺失 / 运行时没装 / 索引写坏，一律静默退回纯词法。
 */

import { loadPreferences, loadEpisodes } from './router.js'
import { loadCapabilities } from './capability.js'
import { loadKnowledgeIndex } from './knowledge.js'
import { semanticConfig, docTextFor, ensureDocVectors, loadDocIndex, warmStats, SEM_MODEL_ID } from './semantic.js'
import { aliasTokensFor } from './aliases.js'

/** 正在跑的批量刷新（单飞闸：同一时刻最多一个）。 */
let refreshInFlight = null

/** 条目文本 + 它的个人说法（v6 别名）：别名变了，文本就变，增量重嵌自动跟上。 */
function docTextWithAliases(root, kind, row, semCfg) {
  const base = docTextFor(kind, row, semCfg)
  if (!base) return base
  const aliases = aliasTokensFor(root, row?.id)
  return aliases.length ? `${base}\n${aliases.join(' ')}` : base
}

/**
 * 收集当前全部可检索条目（与 router.js 的检索口径一致：draft 知识不进索引）。
 * @param {string} root
 * @param {object} [cfg] 语义配置（只用来裁文本长度）
 * @returns {Array<{id:string, kind:string, text:string}>}
 */
export function collectMemoryDocs(root, cfg = {}) {
  const semCfg = semanticConfig(cfg)
  const docs = []
  try {
    for (const pref of loadPreferences(root, { kind: 'all' })) {
      if (!pref || !pref.id) continue
      docs.push({ id: pref.id, kind: pref.kind || 'pref', text: docTextWithAliases(root, pref.kind || 'pref', pref, semCfg) })
    }
  } catch { /* 读不到就跳过这类 */ }
  try {
    for (const ep of loadEpisodes(root)) {
      if (!ep || !ep.id) continue
      docs.push({ id: ep.id, kind: 'ep', text: docTextWithAliases(root, 'ep', ep, semCfg) })
    }
  } catch { /* 同上 */ }
  try {
    for (const cap of loadCapabilities(root)) {
      if (!cap || !cap.id) continue
      docs.push({ id: cap.id, kind: 'cap', text: docTextWithAliases(root, 'cap', cap, semCfg) })
    }
  } catch { /* 同上 */ }
  try {
    for (const row of loadKnowledgeIndex(root)) {
      if (!row || !row.id) continue
      if (String(row.status || 'active') === 'draft') continue
      docs.push({ id: row.id, kind: 'kn', text: docTextWithAliases(root, 'kn', row, semCfg) })
    }
  } catch { /* 同上 */ }
  return docs.filter((d) => d.text)
}

/**
 * 增量刷新文档向量（只嵌入文本变了的新条目）。
 * @param {string} root
 * @param {object} [config]
 * @returns {Promise<{ok:boolean, reason?:string, total:number, embedded:number, reused:number}>}
 */
export async function refreshDocVectors(root, config = {}) {
  const cfg = semanticConfig(config)
  if (!cfg.enabled) return { ok: false, reason: 'disabled', total: 0, embedded: 0, reused: 0 }
  // 单飞闸：warmup 每 30s 可能触发一次，归档/整理也会触发一次，两边撞上就会同时
  // 各跑一遍同样的批次（双倍 CPU、双份写盘）。一次只允许一个刷新在跑，后来的直接跳过。
  if (refreshInFlight) {
    warmStats.refresh.skipped++
    return { ok: true, reason: 'in-flight', total: 0, embedded: 0, reused: 0 }
  }
  const started = Date.now()
  warmStats.refresh.attempts++
  refreshInFlight = (async () => {
    const docs = collectMemoryDocs(root, cfg)
    return ensureDocVectors(root, docs, cfg)
  })()
  try {
    const result = await refreshInFlight
    warmStats.refresh.lastMs = Date.now() - started
    warmStats.refresh.lastAt = new Date().toISOString()
    if (result && result.reason === 'budget') warmStats.refresh.budget++
    else if (!result || result.ok === false) warmStats.refresh.errors++
    return result
  } catch (err) {
    warmStats.refresh.errors++
    warmStats.refresh.lastMs = Date.now() - started
    warmStats.refresh.lastAt = new Date().toISOString()
    throw err
  } finally {
    refreshInFlight = null
  }
}

/** 当前是否有一个批量刷新在跑（面板/测试用）。 */
export function refreshInFlightNow() {
  return Boolean(refreshInFlight)
}

/** `memory_semantic_refresh` / 设置页用：一次刷新并回状态。 */
export async function refreshAndReport(root, config = {}) {
  const started = Date.now()
  const result = await refreshDocVectors(root, config)
  const cfg = semanticConfig(config)
  const index = loadDocIndex(root, cfg)
  return {
    ...result,
    model: SEM_MODEL_ID,
    indexed: index?.count || 0,
    dim: index?.dim || null,
    ms: Date.now() - started
  }
}

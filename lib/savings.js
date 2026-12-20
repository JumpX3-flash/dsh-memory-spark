/**
 * t20：节省统计的本地快照聚合（零模型调用）。
 *
 * 口径（写死在这里，别在别处再定义一遍）：
 * v3.13（t14 三分法）：**两个账本分开记，绝不互相抵消**
 *   recallTaxTokens     = Σ recall 行 tokens（含按 chars/4 估算的行）= 每轮都要交的**持续税**
 *   oneOffSavedTokens   = Σ capability-usage 行 savedTokens = 复用一次抵一次重建的**一次性节省**
 *   capLoadTokens       = Σ capability-usage 行 loadedTokens = 为拿到这份节省当下付的**载入成本**
 *   netCapabilityTokens = oneOffSavedTokens - capLoadTokens = **能力账本内部**的净收益
 *   paybackRatio        = oneOffSavedTokens / recallTaxTokens（倍数；税为 0 → null）
 *
 *   为什么废弃「savedTokens - spentTokens」当净节省：13815（持续税）÷ 2188（一次性）= 0.158，
 *   看着像「节省率 15.8%」，实际把一类**持续支出**与一类**一次性收入**相除，量纲不同 → 伪造趋势。
 *   兼容：savedTokens / spentTokens / netTokens 三个旧键仍在（面板与历史行照读），
 *   但 netTokens 语义改为 netCapabilityTokens（不再减召回税）；spentTokens 只是求和（求和可以，对减不行）。
 *   旧口径原文（仅供追溯，勿再实现）：
 *   spentTokens = Σ loadedTokens + Σ recall tokens；savedTokens = Σ savedTokens；netTokens = savedTokens - spentTokens
 *   savedCny    = oneOffSavedTokens / 1e6 * savings.cnyPerMTokens（缺省 4，与 usage.js 同一公式）
 *   reuses/events = capability-usage 行数；recalls = recall 行数
 *   recallTokensUnavailable = 缺 tokens 字段的历史 recall 行数（按 0 计，不假装有数）
 *   orphanCapRows / orphanCapSavedTokens = 指向已删除能力的记账行（v3.12：保留历史、不计入 saving）
 *   ghostRows / ghostSavedTokens / ghostIds = 同一事实的 t14 新名字，与 orphan* 恒等（不产生第二笔账）
 *   mixedSubtraction = false（恒定）：显式声明本模块**不存在**「一次性节省 − 持续税」这种字段
 *
 * 纯算术：只读上面两个本地 jsonl，无网络、无 LLM、无 Date.now 隐式依赖（now 可注入）。
 * 分桶用**本地时区**（用户看到的"今天/本周"才是本地日界），周一首日，ISO 周键 `YYYY-Www`。
 */

import path from 'node:path'
import { statSync } from 'node:fs'
import { readJson, readJsonl, runtimePaths, writeJsonAtomic } from './fs.js'
import { knownCapabilityIds } from './usage.js'
import { pad2, localDay } from './local-day.js'

/** 桶保留上限：避免快照无限增长（90 天 / 26 周 / 12 月）。 */
export const BUCKET_LIMITS = Object.freeze({ daily: 90, weekly: 26, monthly: 12 })

const USAGE_FILE = 'audit/capability-usage.jsonl'
const DEFAULT_CNY_PER_MTOKENS = 4

export function savingsSnapshotFile(root) {
  return path.join(runtimePaths(root).root, 'stats', 'savings.json')
}

/** 本地时区 'YYYY-MM'。 */
function localMonth(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`
}

/** 本地时区 ISO 周（周一首日）：返回 { key:'YYYY-Www', weekStart:'YYYY-MM-DD' }。 */
function localWeek(d) {
  const day = (d.getDay() + 6) % 7 // 周一=0
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day)
  const thursday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3)
  const yearStart = new Date(thursday.getFullYear(), 0, 1)
  const week = Math.floor((thursday.getTime() - yearStart.getTime()) / 86400000 / 7) + 1
  return { key: `${thursday.getFullYear()}-W${pad2(week)}`, weekStart: localDay(monday) }
}

function emptyBucket(key) {
  return {
    key,
    spentTokens: 0,
    savedTokens: 0,
    netTokens: 0,
    reuses: 0,
    events: 0,
    recallTokens: 0,
    recallTokensEstimated: 0,
    // v3.13 三分法：桶里也分开，面板三档（日/周/月）都不能再拿「合计」冒充「净节省」
    recallTaxTokens: 0,
    capLoadTokens: 0,
    netCapabilityTokens: 0
  }
}

/**
 * 桶累加：saved / capLoad / tax 三个分量各自进桶，派生量只在最后算一次。
 * netTokens（兼容键）= saved - capLoad：**只减载入成本，绝不再减召回税**。
 */
function bump(bucket, saved, capLoad, tax) {
  bucket.savedTokens += saved
  bucket.capLoadTokens += capLoad
  bucket.recallTaxTokens += tax
  bucket.spentTokens += capLoad + tax
  bucket.netCapabilityTokens = bucket.savedTokens - bucket.capLoadTokens
  bucket.netTokens = bucket.netCapabilityTokens
}

function trimBuckets(list, limit) {
  const sorted = [...list].sort((a, b) => String(a.key).localeCompare(String(b.key)))
  return sorted.length > limit ? sorted.slice(sorted.length - limit) : sorted
}

function rateOf(config) {
  const v = Number(config?.savings?.cnyPerMTokens)
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_CNY_PER_MTOKENS
}

/**
 * 纯函数式聚合。
 * @param {string} root 记忆区根
 * @param {object} [config] 插件配置（只读 savings.cnyPerMTokens）
 * @param {{now?:number}} [opts] "现在"（测试可注入；本函数不使用它做窗口过滤，仅作签名一致性）
 * @returns {{totals:object, buckets:{daily:Array,weekly:Array,monthly:Array}}}
 */
export function computeSavings(root, config = {}, { now = Date.now() } = {}) {
  void now // 全量口径不需要窗口
  const p = runtimePaths(root)
  const usageRows = readJsonl(path.join(p.root, USAGE_FILE))
  const callRows = readJsonl(p.callAuditFile)

  const totals = {
    spentTokens: 0,
    savedTokens: 0,
    netTokens: 0,
    savedCny: 0,
    reuses: 0,
    events: 0,
    recalls: 0,
    recallTokens: 0,
    // v3.10（P1-10）：老行没 tokens 但有 chars 时按 ceil(chars/4) 估算，单列一栏，
    // 既不假装是实测，也不再把它们当 0 计——「41 条未记账」实际是「41 条可估算」。
    recallTokensEstimated: 0,
    recallTokensEstimatedRows: 0,
    recallTokensUnavailable: 0,
    invalidRows: 0,
    // v3.12：审计里指向已不存在能力的记账行——历史保留，但不计入 spent/saved/net，
    // 单独上报，避免「替幽灵能力记 2,188 B 节省」这种无法解释的数字。
    orphanCapRows: 0,
    orphanCapSavedTokens: 0,
    orphanCapIds: [],
    // v3.13（t14）三分法：三个分量 + 两个派生量（派生量只用一次减法，且只减自己账本里的成本）
    recallTaxTokens: 0,
    oneOffSavedTokens: 0,
    capLoadTokens: 0,
    netCapabilityTokens: 0,
    paybackRatio: null,
    // t14 验收要求的 ghost 口径：与 orphan* 恒等，只是多一个名字（旧键不删）
    ghostRows: 0,
    ghostSavedTokens: 0,
    ghostIds: [],
    // 显式声明：本对象里没有「一次性节省 − 持续税」这种跨账本对减字段
    mixedSubtraction: false,
    accountingPolicy: 'three-ledger'
  }
  const daily = new Map()
  const weekly = new Map()
  const monthly = new Map()
  const known = knownCapabilityIds(root)
  const orphanIds = new Set()

  // 能力复用行：每行 = 一次「复用事件」，三个桶必须同时累加 reuses 与 events，
  // 保证 Σ buckets.events === totals.events、且桶内 reuses 与 events 一一对应。
  // 边界：召回行不走这里（见下方 recall 循环），它只 bump spentTokens/recallTokens，
  //       绝不碰 events/reuses —— 「召回」不是「能力复用」，不能算进复用事件数。
  const addUsageRow = (bucketKeys, saved, spent) => {
    const d = daily.get(bucketKeys.day) || emptyBucket(bucketKeys.day)
    bump(d, saved, spent, 0); d.reuses += 1; d.events += 1; daily.set(bucketKeys.day, d)
    const w = weekly.get(bucketKeys.week.key) || { ...emptyBucket(bucketKeys.week.key), weekStart: bucketKeys.week.weekStart }
    bump(w, saved, spent, 0); w.reuses += 1; w.events += 1; weekly.set(bucketKeys.week.key, w)
    const m = monthly.get(bucketKeys.month) || emptyBucket(bucketKeys.month)
    bump(m, saved, spent, 0); m.reuses += 1; m.events += 1; monthly.set(bucketKeys.month, m)
  }

  for (const e of usageRows) {
    if (!e || typeof e !== 'object') continue
    const at = String(e.at || '')
    const t = Date.parse(at)
    if (!Number.isFinite(t)) { totals.invalidRows += 1; continue }
    const saved = Math.max(0, Number(e.savedTokens) || 0)
    const spent = Math.max(0, Number(e.loadedTokens) || 0)
    const capId = typeof e.capId === 'string' ? e.capId : ''
    if (known.size && capId && !known.has(capId)) {
      totals.orphanCapRows += 1
      totals.orphanCapSavedTokens += saved
      orphanIds.add(capId)
      continue
    }
    totals.savedTokens += saved
    totals.oneOffSavedTokens += saved
    totals.capLoadTokens += spent
    totals.spentTokens += spent
    totals.reuses += 1
    totals.events += 1
    const d = new Date(t)
    addUsageRow({ day: localDay(d), week: localWeek(d), month: localMonth(d) }, saved, spent)
  }

  for (const e of callRows) {
    if (!e || typeof e !== 'object' || String(e.kind) !== 'recall') continue
    totals.recalls += 1
    const hasTokens = e.tokens !== undefined && e.tokens !== null && Number.isFinite(Number(e.tokens))
    const rawChars = e.chars
    const hasChars = rawChars !== undefined && rawChars !== null && Number.isFinite(Number(rawChars))
    const estimated = !hasTokens && hasChars
    const spent = hasTokens
      ? Math.max(0, Number(e.tokens) || 0)
      : (estimated ? Math.ceil(Math.max(0, Number(rawChars)) / 4) : 0)
    if (hasTokens) totals.recallTokens += spent
    else if (estimated) { totals.recallTokensEstimated += spent; totals.recallTokensEstimatedRows += 1 }
    else totals.recallTokensUnavailable += 1
    const t = Date.parse(String(e.ts || e.at || ''))
    if (!Number.isFinite(t)) { totals.invalidRows += 1; continue }
    totals.spentTokens += spent
    const d = new Date(t)
    const keys = { day: localDay(d), week: localWeek(d), month: localMonth(d) }
    const db = daily.get(keys.day) || emptyBucket(keys.day)
    bump(db, 0, 0, spent); daily.set(keys.day, db)
    const wb = weekly.get(keys.week.key) || { ...emptyBucket(keys.week.key), weekStart: keys.week.weekStart }
    bump(wb, 0, 0, spent); weekly.set(keys.week.key, wb)
    const mb = monthly.get(keys.month) || emptyBucket(keys.month)
    bump(mb, 0, 0, spent); monthly.set(keys.month, mb)
    db.recallTokens += spent
    if (estimated) db.recallTokensEstimated += spent
    wb.recallTokens += spent
    if (estimated) wb.recallTokensEstimated += spent
    mb.recallTokens += spent
    if (estimated) mb.recallTokensEstimated += spent
  }

  // ── v3.13 三分法收口：三个分量先定死，派生量只做一次本账内的减法 ──────────────
  totals.recallTaxTokens = totals.recallTokens + totals.recallTokensEstimated
  totals.oneOffSavedTokens = totals.savedTokens
  totals.netCapabilityTokens = totals.savedTokens - totals.capLoadTokens
  // 兼容键（面板与历史行照读）：netTokens 现在等于能力账内净额，**不再减召回税**
  totals.netTokens = totals.netCapabilityTokens
  // spentTokens 保留为「载入 + 持续税」的求和（求和可以，对减不行）
  totals.spentTokens = totals.capLoadTokens + totals.recallTaxTokens
  // 抵扣倍数：一次性节省能顶几轮召回税。是**比值**，不是节省率；税为 0 时不可算 → null
  totals.paybackRatio = totals.recallTaxTokens > 0
    ? Math.round((totals.savedTokens / totals.recallTaxTokens) * 1000) / 1000
    : null
  totals.savedCny = Math.round((totals.savedTokens / 1e6) * rateOf(config) * 1000) / 1000
  totals.orphanCapIds = [...orphanIds]
  // t14：ghost* 与 orphan* 恒等（一个事实两个名字，绝不产生第二笔账）
  totals.ghostRows = totals.orphanCapRows
  totals.ghostSavedTokens = totals.orphanCapSavedTokens
  totals.ghostIds = totals.orphanCapIds

  return {
    totals,
    buckets: {
      daily: trimBuckets([...daily.values()], BUCKET_LIMITS.daily),
      weekly: trimBuckets([...weekly.values()], BUCKET_LIMITS.weekly),
      monthly: trimBuckets([...monthly.values()], BUCKET_LIMITS.monthly)
    }
  }
}

/**
 * 落一次快照（原子写）。返回写出的 payload，便于日志/测试。
 * 注意：面板展示出口 savingsView 已改为每次现场算（不再读快照，避免 30 分钟滞后）；
 * 本函数仍由定时任务照常落盘，供外部读取与排障。
 */
export function writeSavingsSnapshot(root, config = {}, { now = Date.now() } = {}) {
  const data = computeSavings(root, config, { now })
  const payload = { ...data, generatedAt: new Date(now).toISOString() }
  writeJsonAtomic(savingsSnapshotFile(root), payload)
  return payload
}

const SNAPSHOT_CACHE = new Map() // file -> { mtimeMs, size, data }

/**
 * 读快照（mtime+size 缓存）。不存在/损坏返回 null，由调用方回退现场算。
 * @returns {{data:object, generatedAt:string}|null}
 */
export function readSavingsSnapshot(root) {
  const file = savingsSnapshotFile(root)
  const st = statSyncSafe(file)
  if (!st) return null
  const hit = SNAPSHOT_CACHE.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data
  const data = readJson(file, null)
  if (!data || typeof data !== 'object' || !data.totals || !data.buckets) {
    SNAPSHOT_CACHE.delete(file)
    return null
  }
  SNAPSHOT_CACHE.set(file, { mtimeMs: st.mtimeMs, size: st.size, data })
  return data
}

function statSyncSafe(file) {
  try {
    const st = statSync(file)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

/** 测试用：清空快照缓存。 */
export function _clearSavingsSnapshotCache() {
  SNAPSHOT_CACHE.clear()
}

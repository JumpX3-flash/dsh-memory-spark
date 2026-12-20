/**
 * 统计聚合（v3.3 / GET /stats）：把三份审计汇成面板能直接渲染的一张表。
 *
 * 数据来源（都是 append-only，读失败一律 fail-open 成 0）：
 *   audit/calls.jsonl           调用流水：recall / miss / tool（v3.3 新增）
 *   audit/value-gate.jsonl      价值门控判定：skip / pass
 *   audit/capability-usage.jsonl 能力复用节省（t55 老口径，v3.5 起 7 天窗口 + byCap 明细）
 *
 * 口径纪律：
 *   - 只数"发生过什么"，不推测"该发生什么"；
 *   - 日界用**本地时区**日历日（与 savings 的本地分桶、.state.json 的 valueGate.day / autoExtract.day 一致）；
 *     流水里的时间戳仍是 UTC ISO，只在归日时换算，不改落盘事实；
 *   - token 一律标 est（按 4 字符/token 粗估），不装成精确值。
 *
 * v3.5（t2）：
 *   - `savingsView()` 是 savings 的**唯一出口**：lib/stats.js 的 buildStats 与 lib/http.js 的 buildState
 *     都只调它，保证 /stats.savings 与 /state.savings 同源同值（D-05 / CONTRACT §5.1/§5.2）。
 *     两者只差 byCap 截断长度（/stats ≤20 条，/state 前 5 条）。
 *   - `readHabitsSnapshot()`：习惯概览的防御式接线。真实数据源由 dev-habits 在 lib/state.js（或
 *     lib/router.js）导出 `loadHabits(root)` 后自动生效；未导出/抛错时返回全零，不影响 /state 其余字段。
 */

import { readCalls, readReads, itemKindOf } from './call-log.js'
import { readGateAuditSummary } from './value-gate.js'
import { readUsage, SAVINGS_WINDOW_DAYS } from './usage.js'
import { capabilityFailureSummary } from './archive.js'
import * as stateModule from './state.js'
import * as routerModule from './router.js'
import { computeSavings } from './savings.js'
import { runtimePaths, readJsonl } from './fs.js'
import { localDay, localDayOf, localDayWindow } from './local-day.js'

const CHARS_PER_TOKEN = 4
const KNOWN_KINDS = ['recall', 'miss', 'tool']
const DEFAULT_BY_CAP_LIMIT = 20

/**
 * 三分法账目视图（t14）：把 totals 归一成三个**互不抵消**的量 + 一个倍数。
 *
 * 为什么必须分开（06-usefulness.md §4 的真实数字）：
 *   recallTokens 13,815 是**每轮都交**的持续税，savedTokens 2,188 是**复用一次抵一次重建**的一次性收入。
 *   两者相除得 0.158，看起来像「节省率 15.8%」，实则量纲不同 → 是伪造的趋势。
 *   所以这里只给三个分量 + paybackRatio（倍数），并显式声明 mixedSubtraction=false。
 *
 * 旧快照兼容：v3.12 及以前的 stats/savings.json 没有新字段，按旧字段现场推导，
 * 并把 snapshotFields 标成 'derived-from-legacy'（不假装是一等字段）。
 */
export function accountingView(totals) {
  const t = totals && typeof totals === 'object' ? totals : {}
  const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0)
  const recallTaxTokens = t.recallTaxTokens !== undefined
    ? n(t.recallTaxTokens)
    : n(t.recallTokens) + n(t.recallTokensEstimated)
  const oneOffSavedTokens = t.oneOffSavedTokens !== undefined ? n(t.oneOffSavedTokens) : n(t.savedTokens)
  const capLoadTokens = t.capLoadTokens !== undefined
    ? n(t.capLoadTokens)
    : Math.max(0, n(t.spentTokens) - recallTaxTokens)
  const netCapabilityTokens = t.netCapabilityTokens !== undefined
    ? Math.round(Number(t.netCapabilityTokens) || 0)
    : oneOffSavedTokens - capLoadTokens
  const payback = t.paybackRatio
  const paybackRatio = payback !== undefined && payback !== null && Number.isFinite(Number(payback))
    ? Number(payback)
    : (recallTaxTokens > 0 ? Math.round((oneOffSavedTokens / recallTaxTokens) * 1000) / 1000 : null)
  return {
    policy: 'three-ledger',
    mixedSubtraction: false,
    recallTaxTokens,
    oneOffSavedTokens,
    capLoadTokens,
    netCapabilityTokens,
    paybackRatio,
    paybackRatioNote: '倍数 = 一次性节省 ÷ 持续税；税为 0 时 null。禁止当「节省率」展示',
    snapshotFields: t.recallTaxTokens !== undefined ? 'native' : 'derived-from-legacy'
  }
}

/**
 * 知识条目统计（t14）：把 hits（**实为「结算误差为 0 的次数」**，lib/knowledge.js 里
 * `hits += (error === 0 ? 1 : 0)`）与 reads（**真的被 memory_read 读了几次**）拆成两个字段。
 *
 * 旧字段只叫 hits，语义被名字骗了：一个「从未被读过、但每次预测都命中」的条目会有 hits>0、reads=0；
 * 反过来「读了很多次、每次都差」的条目 hits=0、reads 很高。两者必须并列，不能互相解释。
 * reads 来自 audit/reads.jsonl（读侧账本），写入点是 lib/tools.js 的 memory_read 包装层。
 */
const KNOWLEDGE_INDEX_CAP = 500

export function knowledgeView(root) {
  const empty = {
    n: 0,
    rows: [],
    settledHits: 0,
    reads: 0,
    misses: 0,
    openReviews: 0,
    hitsSemantics: 'settled-with-zero-error',
    readsSemantics: 'memory_read-calls',
    readsSource: 'audit/reads.jsonl'
  }
  if (!root) return empty
  let rows = []
  try { rows = readJsonl(runtimePaths(root).knowledgeIndexFile) } catch { return empty }
  if (!Array.isArray(rows)) return empty
  const readsById = new Map()
  for (const r of safeReads(root)) {
    const id = r && typeof r.id === 'string' ? r.id : ''
    if (!id) continue
    readsById.set(id, (readsById.get(id) || 0) + 1)
  }
  const out = []
  let settledHits = 0
  let reads = 0
  let misses = 0
  let openReviews = 0
  for (const r of rows.slice(0, KNOWLEDGE_INDEX_CAP)) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string') continue
    const hit = Number(r.hits) || 0
    const read = readsById.get(r.id) || 0
    const miss = Number(r.misses) || 0
    const open = Number(r.openReviews) || 0
    settledHits += hit
    reads += read
    misses += miss
    openReviews += open
    out.push({
      id: r.id,
      title: String(r.title || ''),
      problemClass: String(r.problemClass || ''),
      // 两个字段同时给：settledHits 是「结算误差=0」的次数，reads 是「被读过」的次数
      settledHits: hit,
      reads: read,
      misses: miss,
      openReviews: open,
      lastReviewAt: r.lastReviewAt || null
    })
  }
  return { ...empty, n: out.length, rows: out, settledHits, reads, misses, openReviews }
}

function safeReads(root) {
  try { return readReads(root) } catch { return [] }
}

/**
 * 条目类型占比（t14）：**只用地可落地的数字**——召回行里真实出现过的 id 个数。
 * 逐条「字符占比」做不到：recall 行只记一次注入的**总** chars，没按 id 分账，
 * 任何逐条字符占比都只能是猜的，所以 charsShare 恒 null 并写明原因（不猜、不装）。
 */
export function sectionsView(calls) {
  const counts = new Map()
  let total = 0
  for (const row of Array.isArray(calls) ? calls : []) {
    if (!row || row.kind !== 'recall') continue
    const hits = Array.isArray(row.hits) ? row.hits : []
    for (const id of hits) {
      const k = itemKindOf(id)
      counts.set(k, (counts.get(k) || 0) + 1)
      total += 1
    }
  }
  const order = ['pref', 'habit', 'ep', 'cap', 'kn', 'unknown']
  const rows = order
    .filter((k) => counts.has(k))
    .map((k) => ({
      kind: k,
      hits: counts.get(k),
      share: total ? Math.round((counts.get(k) / total) * 10000) / 10000 : 0
    }))
  return {
    basis: 'hitCount',
    total,
    rows,
    charsShareAvailable: false,
    charsShare: null,
    charsShareReason: 'recall 行只记整次注入的字符数，未按条目分账 → 逐条字符占比不可测（不猜）'
  }
}

function dayOf(ts) {
  return localDayOf(ts)
}

function emptyDay(day) {
  return { day, recall: 0, miss: 0, tool: 0 }
}

/** 最近 n 天（含今天）的日历，按时间正序；用于把稀疏流水铺成连续曲线。 */
function dayWindow(n) {
  return localDayWindow(n)
}

/**
 * savings 的唯一出口（/stats 与 /state 共用）。
 * 旧 4 字段（savedTokens/savedCny/reuses/lastAt）语义不变；新增 byCap/window/windowDays/events/floorSuspected。
 * @param {string} root
 * @param {object} config 插件配置（只读 savings.cnyPerMTokens）
 * @param {{byCapLimit?:number}} opts byCap 截断长度（/stats 20，/state 5）
 */
export function savingsView(root, config = {}, { byCapLimit = DEFAULT_BY_CAP_LIMIT } = {}) {
  const usage = readUsage(root, config?.savings?.cnyPerMTokens)
  const n = Number(byCapLimit)
  const limit = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : DEFAULT_BY_CAP_LIMIT
  // 节省账本一律现场算：旧实现优先读每 30 分钟才落一次的 stats/savings.json，面板最多滞后 30 分钟，
  // 刚发生的复用看不到。现在展示出口不再读快照（后台仍照常写，供外部/诊断读），口径完全由 computeSavings 决定。
  // snapshot/generatedAt 两键保留以兼容旧调用方：现场值不是快照，恒为 false / null。
  const live = computeSavings(root, config)
  const totalsBuckets = { totals: live.totals, buckets: live.buckets, generatedAt: null, snapshot: false }
  return {
    // t55 老口径：节省只来自"能力脚本/能力段复用"，不掺别的
    savedTokens: usage.savedTokens,
    savedCny: usage.savedCny,
    reuses: usage.reuses,
    lastAt: usage.lastAt || null,
    // v3.5 新增（只增不改）
    byCap: (usage.byCap || []).slice(0, limit),
    window: usage.window,
    windowDays: usage.windowDays ?? SAVINGS_WINDOW_DAYS,
    events: usage.events,
    floorSuspected: usage.floorSuspected,
    // v3.12：指向已删除能力的记账行（不计入上面任何合计，只如实上报）
    orphanRows: usage.orphanRows,
    orphanSavedTokens: usage.orphanSavedTokens,
    orphanCapIds: usage.orphanCapIds,
    // t14：ghost* 与 orphan* 同值（验收口径名），求和不含它们
    ghostRows: usage.ghostRows,
    ghostSavedTokens: usage.ghostSavedTokens,
    ghostIds: usage.ghostIds,
    // v3.13（t14）三分法账目：**唯一**的账目出口，/stats 与 /state 都读这里，面板按三段分别展示。
    // recallTax 是持续税、oneOff 是一次性节省、netCapability 是能力账内净收益；三者不互相抵消。
    accounting: accountingView(totalsBuckets.totals),
    // t20 新增（只增不改）：全量双向总计 + 日/周/月分桶；snapshot 标明数据来源
    totals: totalsBuckets.totals,
    buckets: totalsBuckets.buckets,
    generatedAt: totalsBuckets.generatedAt,
    snapshot: totalsBuckets.snapshot
  }
}

/** 全零概览。**每次都返回新对象**：调用方改坏它不能污染其它调用（/state 与 /stats 各自一份）。 */
function emptyHabits() {
  return { active: 0, deleted: 0, lastAt: null }
}

/** 把 loadHabits 的返回值（数组或 {active,deleted,lastAt}）归一成契约形状。 */
function normalizeHabits(raw) {
  if (!raw || typeof raw !== 'object') return emptyHabits()
  if (Array.isArray(raw)) return habitsFromList(raw)
  if (Array.isArray(raw.habits)) return habitsFromList(raw.habits)
  const active = Math.max(0, Math.round(Number(raw.active) || 0))
  const deleted = Math.max(0, Math.round(Number(raw.deleted) || 0))
  return { active, deleted, lastAt: raw.lastAt || null }
}

function habitsFromList(list) {
  const out = emptyHabits()
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    const superseded = String(row.superseded_by || '')
    const status = String(row.status || '')
    const at = row.lastAt || row.updatedAt || row.createdAt || row.at || null
    if (at && (!out.lastAt || String(at) > out.lastAt)) out.lastAt = String(at)
    if (superseded === 'deleted' || status === 'deleted') {
      out.deleted += 1
    } else if (!superseded && (status === '' || status === 'active')) {
      out.active += 1
    }
  }
  return out
}

/**
 * 习惯概览 {active, deleted, lastAt} —— 防御式接线（CONTRACT §5.1：顶层 habits，不进 counts）。
 * 数据源优先级：lib/state.js 的 loadHabits → lib/router.js 的 loadHabits（两侧都按计划书提过）。
 * 未导出、返回形状未知、抛错 → 一律返回全零，绝不冒泡（/state 是面板首屏主通道）。
 */
export function readHabitsSnapshot(root) {
  // 缺 root 视为**配置错误**，返回空而非回落真实数据。
  // 为什么必须挡在这里：runtimePaths(root) 的 `root || DEFAULT_ROOT` 会把空 root 静默解析成
  // 用户真实记忆区（~/.dsh/memory）——调用方漏传参数不会报错，而是悄悄读用户真实数据。
  // 这与「统计数字不得自己编」是同一条纪律：不猜、也不偷读。守卫放在最前面，不进 runtimePaths、
  // 不 require 任何模块、不读盘。
  if (root === null || root === undefined || root === '') return emptyHabits()
  for (const mod of [stateModule, routerModule]) {
    try {
      const fn = mod?.loadHabits
      if (typeof fn !== 'function') continue
      return normalizeHabits(fn(root))
    } catch { /* fail open：习惯概览是附加信息 */ }
  }
  return emptyHabits()
}

/**
 * @param {string} root 记忆区根
 * @param {object} config 插件配置（只读 savings.cnyPerMTokens）
 * @param {{days?:number, limit?:number}} opts days 只影响调用流水曲线；savings 固定 7 天（Q-3 裁决）
 */
export function buildStats(root, config = {}, { days = 7 } = {}) {
  const span = Math.min(90, Math.max(1, Number(days) || 7))
  const calls = readCalls(root)
  const today = localDay()

  const totals = { all: 0, today: 0, byKind: { recall: 0, miss: 0, tool: 0 }, ok: 0, failed: 0 }
  const windowDays = dayWindow(span)
  const byDay = new Map(windowDays.map((d) => [d, emptyDay(d)]))
  const tools = new Map()
  const missQueries = new Map()
  const recallChars = { chars: 0, n: 0, hits: 0 }
  // v6.3：召回质量口径。recall 行的 hits 是「这次注入带回几条」，与 miss 行
  //（工具翻找没找到）不是同一件事——旧 UI 把两者相加当分母，读起来像「用上率」，
  // 实际是「注入次数 /(注入次数 + 翻找失败次数)」。真正能反映质量的是每条带几回：
  // 命中深度分布 + 平均命中数。零命中率在这里**结构上恒为 0**（pinned 侧写每轮必注入），
  // 所以它不能当质量指标，只用 avgHits / hitDepth 说话。
  const hitDepth = { one: 0, two: 0, threePlus: 0 }
  let firstAt = null
  let lastAt = null

  for (const row of calls) {
    const kind = KNOWN_KINDS.includes(row.kind) ? row.kind : null
    if (!kind) continue
    totals.all += 1
    totals.byKind[kind] += 1
    const day = dayOf(row.ts)
    if (day === today) totals.today += 1
    if (row.ts) {
      if (!firstAt || row.ts < firstAt) firstAt = row.ts
      if (!lastAt || row.ts > lastAt) lastAt = row.ts
    }
    // 时间窗外的只入总数，不入曲线/分项（否则 7 天图会被历史撑爆）
    if (!day || day < windowDays[0] || day > today) continue
    const bucket = byDay.get(day)
    if (bucket) bucket[kind] += 1

    if (kind === 'tool') {
      const name = String(row.tool || 'unknown')
      const t = tools.get(name) || { tool: name, count: 0, failed: 0, msTotal: 0, msN: 0 }
      t.count += 1
      if (row.ok === false) { t.failed += 1; totals.failed += 1 } else totals.ok += 1
      const ms = Number(row.ms)
      if (Number.isFinite(ms) && ms >= 0) { t.msTotal += ms; t.msN += 1 }
      tools.set(name, t)
    }
    if (kind === 'miss') {
      const q = String(row.query || '').trim()
      if (q) missQueries.set(q, (missQueries.get(q) || 0) + 1)
    }
    if (kind === 'recall') {
      const chars = Math.max(0, Number(row.chars) || 0)
      recallChars.chars += chars
      recallChars.n += 1
      const hits = Array.isArray(row.hits) ? row.hits.length : 0
      recallChars.hits += hits
      if (hits <= 1) hitDepth.one += 1
      else if (hits === 2) hitDepth.two += 1
      else hitDepth.threePlus += 1
    }
  }

  const topMisses = [...missQueries.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([query, count]) => ({ query, count }))

  const toolList = [...tools.values()]
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool))
    .map((t) => ({
      tool: t.tool,
      count: t.count,
      failed: t.failed,
      avgMs: t.msN ? Math.round(t.msTotal / t.msN) : 0
    }))

  const gate = readGateAuditSummary(root)
  const gateTotal = gate.skipped + gate.passed

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    range: { days: span, from: windowDays[0], to: today },
    calls: {
      total: totals.all,
      today: totals.today,
      byKind: totals.byKind,
      toolOk: totals.ok,
      toolFailed: totals.failed,
      firstAt,
      lastAt
    },
    days: [...byDay.values()],
    recalls: {
      n: recallChars.n,
      chars: recallChars.chars,
      hits: recallChars.hits,
      // 粗估：注入进来的字 / 4（保守，不夸大）
      estTokens: Math.round(recallChars.chars / CHARS_PER_TOKEN),
      // v6.3：每次注入平均带回几条 + 命中深度分布。
      // 之所以不用零命中率：pinned 侧写每轮必注入，零命中在结构上不可能出现，
      // 那个数恒等于 0，拿它当质量指标只会自欺。质量要看「带回几条」。
      avgHits: recallChars.n ? Math.round((recallChars.hits / recallChars.n) * 100) / 100 : 0,
      hitDepth,
      qualityMetric: 'avgHits+hitDepth',
      qualityNote: '零命中率恒为 0（每轮都有必注侧写），不能当质量指标；看 avgHits / hitDepth。'
    },
    misses: { n: totals.byKind.miss, topQueries: topMisses },
    tools: toolList,
    // t18 新增（只加不删）：归档侧可观测性。capabilityExtract 只聚合
    // audit/capability-failures.jsonl 里**真实失败分支**写下的行，不按「没抽到能力」反推。
    archive: {
      capabilityExtract: capabilityFailureSummary(root, { days: span })
    },
    // t55 老口径原样透出 + v3.5 明细（唯一出口 savingsView，截断 ≤20）
    savings: savingsView(root, config, { byCapLimit: DEFAULT_BY_CAP_LIMIT }),
    // v3.5 新增：习惯概览（顶层，不进 counts；数据源由 dev-habits 提供，取不到为全零）
    habits: readHabitsSnapshot(root),
    // t14：知识条目 hits（结算误差=0 次数）与 reads（被读次数）分成两个字段并列上报
    knowledge: knowledgeView(root),
    // t14：条目类型占比，只用可落地数字（真实出现过的 id 个数）；逐条字符占比不可测 → null
    sections: sectionsView(calls),
    valueGate: {
      skipped: gate.skipped,
      passed: gate.passed,
      total: gateTotal,
      passRate: gateTotal ? Math.round((gate.passed / gateTotal) * 100) : 0,
      byReason: gate.byReason,
      firstAt: gate.firstAt,
      lastAt: gate.lastAt
    },
    // t26：遗忘侧可观测性（只加不删）。与 /state 顶层 forgetting 同一函数产出，避免两套口径。
    forgetting: routerModule.forgettingView(root, config)
  }
}

/** t26：/state 与 /stats 共用的遗忘视图出口（http.js 直接 import 这一个）。 */
export const forgettingView = routerModule.forgettingView

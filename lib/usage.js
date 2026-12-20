import fs from 'node:fs'
import path from 'node:path'
import { readLatestComplete } from './capability.js'
import { localDayOf, localDayWindow } from './local-day.js'

// t55：历史能力复用的“节省 Token”统计（保守估算，可解释、可重算）
// - 重建成本：脚本按 4 字符/token，每个脚本 +120（查找/试跑），说明与用法按 4 字符/token，+80 规划；
// - 本次加载成本：读到的脚本长度 / 4 + 40；
// - 节省 = max(0, 重建成本 - 加载成本)；
// - 人民币按可配置单价换算（缺省 4 元 / 百万 token，偏保守，脚本在 config.json 的 savings.cnyPerMTokens 可改）。
//
// v3.5（t2，能力复用节省实时化）口径补齐，**只增不改**：
//   - source 枚举（D-02）：memory_read | recall | search；旧行缺 source 按 memory_read 计。
//   - 会话内权重（D-03）：同一 (sessionId, capId) 第 1 次 weight=1，其后 0.2；
//     调用方显式传 weight 时以调用方为准（dev-habits 的 capSeen 可自己算）；
//     旧行缺 weight 按 1 计。savedTokens = round(max(0, buildTokens - loadedTokens) * weight)。
//   - 7 天窗口（D-05 / Q-3 裁决）：savedTokens / reuses / events / byCap 只统计近 7 天事件；
//     lastAt 固定取"全量最近一条"，不受窗口限制（否则一周不用就显示空，用户以为坏了）。
//   - byCap 明细：array<{capId, savedTokens, reuses, lastAt}>，savedTokens 降序（同值按 lastAt 降序），
//     Σ byCap.savedTokens === savedTokens（同一批整数 token 累加，硬不变式）。
//   - floorSuspected：buildTokens === 200（被 estimateBuildTokens 的 200 下限抬起）的窗口行数；只统计不改算法。
//
// 读侧实时性（A1-3 / A1-5）：
//   - 行缓存按 (mtimeMs, size) 失效：append-only 文件，size 必变，且写入路径成功后主动失效该 key，
//     因此"append 一条 → 下一次 readUsage 立刻可见"；不存在跨请求的陈旧读数。
//   - 缓存只存**解析后的行**，窗口/汇率每次现场派生，所以 /state 与 /stats 同源同值。
const USAGE_FILE = 'audit/capability-usage.jsonl'
const DEFAULT_CNY_PER_MTOKENS = 4

/** 节省统计窗口（天）。Q-3 裁决：固定 7 天，与 /stats?days 解耦。 */
export const SAVINGS_WINDOW_DAYS = 7
/** D-02 允许的复用来源；未知来源一律回落 memory_read（不让脏枚举进审计）。 */
export const REUSE_SOURCES = ['memory_read', 'recall', 'search']
/** D-03 会话内权重：首次 1，重复 0.2。 */
export const REUSE_WEIGHT_FIRST = 1
export const REUSE_WEIGHT_REPEAT = 0.2

// 行缓存：key = 绝对路径，value = {mtimeMs, size, rows}
const ROW_CACHE = new Map()
// 会话内去重表：key = `${sessionId}\u0000${capId}`，value = 已见次数（进程内，不落盘，重启归零）
const SESSION_SEEN = new Map()
const SESSION_SEEN_LIMIT = 10000

export function estimateBuildTokens(rec = {}) {
  const scripts = Array.isArray(rec.scripts) ? rec.scripts : []
  let bytes = 0
  for (const s of scripts) {
    const n = Number(s?.bytes)
    bytes += Number.isFinite(n) && n > 0 ? n : String(s?.content || '').length
  }
  const docs = String(rec.description || '').length + String(rec.howToUse || '').length + String(rec.name || '').length
  return Math.max(200, Math.ceil(bytes / 4) + scripts.length * 120 + Math.ceil(docs / 4) + 80)
}

function normalizeSource(source) {
  const s = String(source || '')
  return REUSE_SOURCES.includes(s) ? s : 'memory_read'
}

/**
 * 权重解析：显式 weight 优先；否则按会话内去重算（sessionId 缺省 → 恒为 1）。
 * 注意：这里只影响"下一次写审计行"，不会读历史文件，因此零 IO、进程内幂等。
 */
function normalizeWeight(weight, { sessionId, capId }) {
  const direct = Number(weight)
  if (Number.isFinite(direct)) return Math.min(1, Math.max(0, direct))
  const sid = String(sessionId || '')
  if (!sid) return REUSE_WEIGHT_FIRST
  const key = `${sid}\u0000${capId}`
  const seen = SESSION_SEEN.get(key) || 0
  if (SESSION_SEEN.size > SESSION_SEEN_LIMIT) SESSION_SEEN.clear()
  SESSION_SEEN.set(key, seen + 1)
  return seen === 0 ? REUSE_WEIGHT_FIRST : REUSE_WEIGHT_REPEAT
}

/**
 * 记一次能力复用事件（append-only）。
 *
 * 最终签名（dev-habits 照此调用，旧调用点零改动）：
 *   recordCapabilityReuse(root, {
 *     capId,                    // 必填，能力 id（cap-*）
 *     loadedChars = 0,          // 本次加载进上下文的字符数（注入段实际字符数，不是脚本全文）
 *     source = 'memory_read',   // 'memory_read' | 'recall' | 'search'；未知值回落 memory_read
 *     sessionId = '',           // 会话 id；给了才能触发"同会话同 cap 再次记 0.2 权重"
 *     section = '',             // 命中段名（Q-2：只记 capId + 段名，不写正文；段名截 64 字符）
 *     weight                    // 可选：不传则按 (sessionId, capId) 去重自动定 1 / 0.2
 *   })
 * 返回写入的审计行；root/capId 缺失或写盘失败返回 null / event（fail-open，绝不影响复用本身）。
 */
export function recordCapabilityReuse(root, { capId, loadedChars = 0, source = 'memory_read', sessionId = '', section = '', weight } = {}) {
  if (!root || !capId) return null
  const id = String(capId)
  let rec = null
  try { rec = readLatestComplete(root, id)?.record || null } catch { /* fail open */ }
  // v3.12 试过在写侧闸（读不到记录就不写），实测过界：记账本身不该依赖能力还在不在——
  // 「读到了但记录缺失」也是真实发生过的加载（stats.test 的 A1-2 就要求缺记录时仍可记账），
  // 而幽灵行是**事后删能力**造成的，写侧根本拦不住。所以只在读侧核对（knownCapabilityIds）。
  const buildTokens = estimateBuildTokens(rec || {})
  const loadedTokens = Math.ceil(Math.max(0, Number(loadedChars) || 0) / 4) + 40
  const w = normalizeWeight(weight, { sessionId, capId: id })
  const savedTokens = Math.round(Math.max(0, buildTokens - loadedTokens) * w)
  // Q-2：记账行只记 capId + 命中段名（不写正文），单行 ≤200 字符；
  // 超预算时先裁段名，再丢会话 id —— 数值字段永不裁剪（统计靠它们）。
  const event = encodeEvent({
    at: new Date().toISOString(),
    capId: id.slice(0, 48),
    source: normalizeSource(source),
    sessionId: String(sessionId || ''),
    section: String(section || ''),
    buildTokens,
    loadedTokens,
    savedTokens,
    weight: w
  })
  try {
    const dir = path.join(root, 'audit')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(root, USAGE_FILE)
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8')
    // 写后失效：否则"实时"反被缓存拖死（A1-3）
    invalidateUsageCache(file)
  } catch { /* fail open：统计失败不影响读取 */ }
  return event
}

const MAX_AUDIT_LINE = 200
const MAX_SECTION = 48

function encodeEvent(ev) {
  const line = (ev2) => JSON.stringify(ev2)
  let section = String(ev.section || '').slice(0, MAX_SECTION)
  let sessionId = ev.sessionId
  const bare = {
    at: ev.at,
    capId: ev.capId,
    source: ev.source,
    buildTokens: ev.buildTokens,
    loadedTokens: ev.loadedTokens,
    savedTokens: ev.savedTokens,
    weight: ev.weight
  }
  for (;;) {
    const candidate = { ...bare, ...(sessionId ? { sessionId } : {}), ...(section ? { section } : {}) }
    const text = line(candidate)
    if (text.length <= MAX_AUDIT_LINE || (!section && !sessionId)) return candidate
    if (section) {
      const cut = Math.max(0, section.length - (text.length - MAX_AUDIT_LINE))
      section = cut > 0 ? section.slice(0, cut) : ''
    } else {
      sessionId = ''
    }
  }
}

function invalidateUsageCache(file) {
  try { ROW_CACHE.delete(path.resolve(file)) } catch { /* ignore */ }
}

/**
 * 现存能力 id 集合（读 index/capabilities.jsonl）。
 *
 * 存在的理由：能力删掉后，审计里那几行 usage 还在，于是 savings 继续替「已不存在的 cap」
 * 记账（真实根上撞到过 `cap-cdc6edf6`：2,702/514 → 2,188 B 的幽灵节省）。合并口径只有一条——
 * **历史行保留（真相不删），但计入节省/复用前必须先核对能力还在**；对不上就单独报 orphan，
 * 不静默吞掉、也不假装省了。
 */
export function knownCapabilityIds(root) {
  const ids = new Set()
  if (!root) return ids
  const file = path.join(root, 'index', 'capabilities.jsonl')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return ids }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && typeof row.id === 'string' && row.id) ids.add(row.id)
    } catch { /* 坏行跳过：这里只是核对能力是否还在，不该因脏行崩掉统计 */ }
  }
  return ids
}

/** 读审计行；按 (mtimeMs, size) 判定文件是否变化（append-only → size 必变）。 */
function readRows(file) {
  const key = path.resolve(file)
  let st
  try {
    st = fs.statSync(file)
  } catch {
    ROW_CACHE.delete(key)
    return []
  }
  const hit = ROW_CACHE.get(key)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.rows
  const rows = []
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let e
      try { e = JSON.parse(line) } catch { continue }
      if (!e || typeof e.capId !== 'string') continue
      rows.push(e)
    }
  } catch { /* fail open */ }
  ROW_CACHE.set(key, { mtimeMs: st.mtimeMs, size: st.size, rows })
  return rows
}

/**
 * 聚合复用节省。
 * @param {string} root 记忆区根
 * @param {number} cnyPerMTokens 人民币单价（元 / 百万 token）
 * @param {{days?:number, now?:number}} opts 窗口天数（缺省 7，Q-3 固定口径）与"现在"（测试可注入）
 * @returns {{savedTokens:number, savedCny:number, reuses:number, lastAt:string, byCap:Array<{capId:string,savedTokens:number,reuses:number,lastAt:string}>, events:number, floorSuspected:number, windowDays:number, window:{days:number,from:string,to:string}}}
 */
export function readUsage(root, cnyPerMTokens = DEFAULT_CNY_PER_MTOKENS, { days = SAVINGS_WINDOW_DAYS, now = Date.now() } = {}) {
  const span = Math.min(90, Math.max(1, Math.round(Number(days) || SAVINGS_WINDOW_DAYS)))
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  // 窗口按**本地时区**日历日（与 savings 的本地分桶、/stats 的 days[] 同一套日界）
  const windowDays = localDayWindow(span, nowMs)
  const fromDay = windowDays[0]
  const toDay = windowDays[windowDays.length - 1]

  const out = {
    savedTokens: 0,
    savedCny: 0,
    reuses: 0,
    lastAt: '',
    byCap: [],
    events: 0,
    floorSuspected: 0,
    // v3.12：指向已不存在能力的记账行（不再计入 savedTokens/byCap，只如实上报）
    orphanRows: 0,
    orphanSavedTokens: 0,
    orphanCapIds: [],
    // t14：同一事实的 ghost 名字（验收口径叫 ghost；两个键名同时存在，永远同值）
    ghostRows: 0,
    ghostSavedTokens: 0,
    ghostIds: [],
    windowDays: span,
    window: { days: span, from: fromDay, to: toDay }
  }
  const byCap = new Map()
  const known = knownCapabilityIds(root)
  const orphanIds = new Set()
  let lastAtMs = -Infinity
  const rows = root ? readRows(path.join(root, USAGE_FILE)) : []

  for (const e of rows) {
    const at = String(e.at || '')
    const t = Date.parse(at)
    // lastAt：全量最近一条（不受窗口限制）；时间戳相同则后出现的胜出（与 append 顺序一致）
    if (Number.isFinite(t)) {
      if (t >= lastAtMs) { lastAtMs = t; out.lastAt = at }
    } else if (!out.lastAt) {
      out.lastAt = at
    }
    // 窗口：按本地日历日比较（与 /stats 的 range 用同一套日界）
    const day = localDayOf(at)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < fromDay || day > toDay) continue

    const capId = String(e.capId)
    const saved = Math.max(0, Number(e.savedTokens) || 0)
    if (known.size && !known.has(capId)) {
      out.orphanRows += 1
      out.orphanSavedTokens += saved
      orphanIds.add(capId)
      continue
    }
    out.reuses += 1
    out.events += 1
    out.savedTokens += saved
    if (Number(e.buildTokens) === 200) out.floorSuspected += 1

    const cur = byCap.get(capId) || { capId, savedTokens: 0, reuses: 0, lastAt: '', lastAtMs: -Infinity }
    cur.savedTokens += saved
    cur.reuses += 1
    if (Number.isFinite(t) && t >= cur.lastAtMs) { cur.lastAtMs = t; cur.lastAt = at }
    byCap.set(capId, cur)
  }

  out.byCap = [...byCap.values()]
    .map(({ capId, savedTokens, reuses, lastAt }) => ({ capId, savedTokens, reuses, lastAt }))
    .sort((a, b) => b.savedTokens - a.savedTokens
      || String(b.lastAt || '').localeCompare(String(a.lastAt || ''))
      || a.capId.localeCompare(b.capId))
  out.orphanCapIds = [...orphanIds]
  // t14：ghost* 恒等于 orphan*（同一个过滤动作的两个名字；不新增第二笔账）
  out.ghostRows = out.orphanRows
  out.ghostSavedTokens = out.orphanSavedTokens
  out.ghostIds = out.orphanCapIds
  // 求和不变式：进入 savedTokens 的行 = 全部窗口行 − 幽灵行（写死在这里，测试据此断言）
  out.rowsInWindow = out.events + out.orphanRows

  const rate = Number.isFinite(Number(cnyPerMTokens)) && Number(cnyPerMTokens) > 0 ? Number(cnyPerMTokens) : DEFAULT_CNY_PER_MTOKENS
  out.savedCny = Math.round((out.savedTokens / 1e6) * rate * 1000) / 1000
  return out
}

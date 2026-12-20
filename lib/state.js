/**
 * 运行时状态（docs/03-spec §6 / D7 / ISSUE-4）。
 *
 * 为什么 seenRaw 在启动时扫描 raw 文件而不是存进 .state.json：
 * - 状态文件会随时间漂移/被删/被并发覆盖，用它判断"这条 raw 是否已写"不可靠；
 * - preferences.raw.jsonl 是只追加的真相文件，本身就能回答这个问题。
 * 所以启动时把 raw 的 content-hash 读成一个 Set，写入前查这一份（重启后仍正确）。
 */

import { readJsonl, readJson, writeJsonAtomic, runtimePaths, nowIso } from './fs.js'
import { createHash } from 'node:crypto'
import { appendCall } from './call-log.js'
import { localDay } from './local-day.js'
import { redactSecrets } from './secret-guard.js'

export const STATE_VERSION = 1

/** v3.6 §5：行归属——kind='habit' 是使用者习惯，其余（含历史行无 kind）是偏好。 */
function habitOf(row) {
  return String(row?.kind || '') === 'habit' ? 'habit' : 'pref'
}

export function rawFingerprint(entry) {
  const h = createHash('sha1')
  // v3.6 §5：kind 进指纹——否则「同名 key 的习惯」与「同名 key 的偏好」会被判成同一条 raw 而幂等跳过
  h.update(JSON.stringify([habitOf(entry), entry.key || '', entry.value || '', entry.action || 'set', entry.at || '']))
  return h.digest('hex').slice(0, 16)
}

/**
 * 使用者习惯概览（v3.6 §5，/state.habits 的唯一数据源；由 lib/stats.js 的 readHabitsSnapshot 探测调用）。
 *
 * 数据源仍是派生表 preferences.jsonl（习惯与偏好同表，kind 区分）——复用 derive/tombstone/倒排/rebuild
 * 全套既有语义，不新增文件。取不到（目录未初始化、文件缺失）一律返回全零，绝不抛。
 *
 * @param {string} root 记忆区根
 * @returns {{active:number, deleted:number, lastAt:string|null, total:number, items:Array<object>}}
 */
export function loadHabits(root) {
  let rows = []
  try {
    rows = readJsonl(runtimePaths(root).preferencesFile).filter((r) => r && r.id && habitOf(r) === 'habit')
  } catch {
    rows = []
  }
  const items = []
  let active = 0
  let deleted = 0
  let lastAt = null
  let lastMs = -Infinity
  for (const row of rows) {
    const isDeleted = row.superseded_by === 'deleted' || row.status === 'deleted'
    if (isDeleted) deleted += 1
    else if (!row.superseded_by && (row.status === 'active' || !row.status)) {
      active += 1
      items.push({
        id: String(row.id),
        key: String(row.key || ''),
        value: String(row.value || ''),
        triggers: Array.isArray(row.triggers) ? row.triggers.map(String) : [],
        updatedAt: row.updatedAt || row.createdAt || null
      })
    }
    // lastAt：活动行取 updatedAt/createdAt，墓碑取 deletedAt/supersededAt —— 有动作就算一次
    const stamp = row.updatedAt || row.createdAt || row.deletedAt || row.supersededAt || null
    const ms = stamp ? Date.parse(String(stamp)) : NaN
    if (Number.isFinite(ms) ? ms >= lastMs : !lastAt) {
      if (Number.isFinite(ms)) lastMs = ms
      lastAt = stamp ? String(stamp) : lastAt
    }
  }
  return { active, deleted, lastAt, total: rows.length, items: items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))) }
}

export class MemoryState {
  constructor(root, logger) {
    this.root = root
    this.logger = logger || { warn() {} }
    this.injected = new Set()      // sessionId -> 已注入（进程内）
    this.recallLog = []            // 审计：最近召回
    this.missLog = []              // 审计：最近未命中
    this.seenRaw = new Set()       // raw 指纹（ISSUE-4：从文件重建）
    this.turns = new Map()         // v2.1 §16.3：`sessionId#turn` -> {chars, steps, lastIntentHash, ids, at}
    // v4 ②：本回合已携带过「使用者侧写常驻摘要」的回合键（进程内；重启后最坏重带一次，幂等无副作用）
    this.digestTurns = new Set()
    // v3.1 §2.3：自动知识提取的日计数（写进 .state.json，不进 marker）
    this.autoExtract = null
    // v3.2 §5.2：价值门控日计数（skip/pass 与原因分布；写进 .state.json）
    this.valueGate = null
    // v3.6 §5：最近一次处理的会话 id（进程内，不落盘）。
    // 用途：memory_search 的复用记账要带 sessionId，而工具执行时拿不到宿主 sessionId；
    // 不落盘是因为重启后第一条工具调用本就没有可靠的会话归属，宁缺勿错。
    this.lastSessionId = null
    this.timer = null
    this.load()
  }

  load() {
    const p = runtimePaths(this.root)
    const saved = readJson(p.stateFile, null)
    // ISSUE-6c（04b 复测）：落盘的 injected 只作诊断，**不回灌**到去重集合。
    // 原因：宿主在插件(重)载时会用兜底判据跑一次 pre-step，那次改写未必进历史；若把标记带过来，
    // 会话会被永久跳过召回（实测本会话反复被标）。代价是进程重启后同一会话可能多注入一次（幂等、代价极小）。
    void saved
    if (saved && Array.isArray(saved.recalls)) this.recallLog = saved.recalls.slice(-50)
    if (saved && Array.isArray(saved.misses)) this.missLog = saved.misses.slice(-50)
    if (saved && saved.turns && typeof saved.turns === 'object' && !Array.isArray(saved.turns)) {
      for (const [key, value] of Object.entries(saved.turns)) this.turns.set(key, value)
      while (this.turns.size > 16) this.turns.delete(this.turns.keys().next().value)
    }
    if (saved && saved.autoExtract && typeof saved.autoExtract === 'object') this.autoExtract = saved.autoExtract
    if (saved && saved.valueGate && typeof saved.valueGate === 'object') this.valueGate = saved.valueGate
    // ISSUE-4：从真相文件重建 seenRaw
    for (const entry of readJsonl(p.preferencesRawFile)) {
      if (entry && typeof entry === 'object') this.seenRaw.add(rawFingerprint(entry))
    }
  }

  /**
   * 标记"本会话已注入"。
   * ISSUE-6b（04b 复测）：宿主在插件(重)载时会用兜底判据（turn/step 皆 undefined）跑一次 pre-step，
   * 那次改写不会进入真实历史，但若把标记持久化，该会话之后永远不再召回。
   * 故 persist=false 只记内存（同进程去重仍有效），不落盘。
   */
  markInjected(sessionId, opts = {}) {
    this.injected.add(String(sessionId))
    if (opts.persist !== false) this.schedulePersist()
  }

  wasInjected(sessionId) {
    return this.injected.has(String(sessionId))
  }

  recordRecall(entry) {
    this.noteSession(entry?.sessionId)
    this.recallLog.push({ at: nowIso(), ...entry })
    if (this.recallLog.length > 50) this.recallLog = this.recallLog.slice(-50)
    // v3.3 统计：进程内只留 50 条，历史趋势落 append-only 审计
    // t20：tokens（注入块 token 估算）随行落盘，供 savings 双向总计；老行缺该字段由读侧按 0 计
    appendCall(this.root, {
      kind: 'recall',
      sessionId: entry?.sessionId,
      query: entry?.query,
      hits: entry?.hits,
      chars: entry?.chars,
      tokens: entry?.tokens,
      // v3.10 §5.2：命中理由（id/kind/score/分项命中）随行落盘，供面板抽屉与事后排障
      why: entry?.why,
      tokenEstimator: entry?.tokenEstimator,
      // 当时生效的预算上限（maxChars）：体检判「撞天花板」要看它，不能拿今天的上限去套历史行
      ...(Number(entry?.cap) > 0 ? { cap: Number(entry.cap) } : {})
    })
    this.schedulePersist()
  }

  recordMiss(entry) {
    this.noteSession(entry?.sessionId)
    this.missLog.push({ at: nowIso(), ...entry })
    if (this.missLog.length > 50) this.missLog = this.missLog.slice(-50)
    // t10：pinnedOnly —— 唯一命中是必注偏好（没有真正检索到东西）。字段只增不改，老行缺省即 false。
    appendCall(this.root, {
      kind: 'miss',
      sessionId: entry?.sessionId,
      query: entry?.query,
      tokens: entry?.tokens,
      ...(entry?.pinnedOnly === true ? { pinnedOnly: true } : {})
    })
    this.schedulePersist()
  }

  /** v3.6 §5：登记最近活跃会话（只记内存；'unknown' 之类的兜底值不记）。 */
  noteSession(sessionId) {
    const sid = String(sessionId || '')
    if (!sid || sid === 'unknown') return
    this.lastSessionId = sid
  }

  /** v3.6 §5：当前会话 id（拿不到返回空串，调用方自行决定是否记账）。 */
  currentSessionId() {
    return this.lastSessionId ? String(this.lastSessionId) : ''
  }

  hasRaw(entry) {
    return this.seenRaw.has(rawFingerprint(entry))
  }

  // ---- v3.1 autoExtract 日计数 ----
  autoExtractDay(day = localDay()) {
    const cur = this.autoExtract
    if (!cur || cur.day !== day) {
      this.autoExtract = { day, sessions: 0, calls: 0, items: 0, failures: 0, lastAt: null, lastStatus: null }
      this.schedulePersist()
    }
    return this.autoExtract
  }

  /** 记一次抽取结果（session=是否消耗会话额度；失败另计）。 */
  autoExtractBump({ session = false, items = 0, failure = false, status = null } = {}) {
    const day = this.autoExtractDay()
    if (session) day.sessions += 1
    day.calls += 1
    day.items += Number(items) || 0
    if (failure) day.failures += 1
    day.lastAt = nowIso()
    if (status) day.lastStatus = status
    this.schedulePersist()
    return day
  }

  // ---- v3.2 valueGate 日计数 ----
  valueGateDay(day = localDay()) {
    const cur = this.valueGate
    if (!cur || cur.day !== day) {
      this.valueGate = { day, skipped: 0, passed: 0, byReason: {}, lastAt: null, lastSessionId: null, lastCode: null, auditRotatedAt: cur?.auditRotatedAt || null }
      this.schedulePersist()
    }
    return this.valueGate
  }

  /**
   * 记一次门控判定。
   * @param {{kind:'skip'|'pass'|'bypass'|'llm', code?:string, sessionId?:string}} entry
   */
  valueGateBump({ kind = 'skip', code = '', sessionId = '' } = {}) {
    const day = this.valueGateDay()
    if (kind === 'skip') {
      day.skipped += 1
      const key = code || 'no-signal'
      day.byReason[key] = (Number(day.byReason[key]) || 0) + 1
    } else {
      day.passed += 1
    }
    day.lastAt = nowIso()
    day.lastSessionId = sessionId ? String(sessionId) : null
    day.lastCode = code || null
    this.schedulePersist()
    return day
  }

  noteRaw(entry) {
    this.seenRaw.add(rawFingerprint(entry))
    this.schedulePersist()
  }

  /** v2 §5.4：换根/迁移后把状态绑到新目录（内存集合保留，落盘路径随新根）。 */
  rebind(root) {
    this.root = String(root)
    this.persist()
  }

  // ---- v2.1 §16.3：回合态（键 `${sessionId}#${turn}`；值 {chars, steps, lastIntentHash, ids, at}） ----
  turnKey(sessionId, turn) {
    return `${String(sessionId)}#${String(turn ?? '?')}`
  }

  getTurn(sessionId, turn) {
    const entry = this.turns.get(this.turnKey(sessionId, turn))
    return entry && typeof entry === 'object' ? entry : undefined
  }

  /** 进入某一步：登记 steps[]（不写 chars）。 */
  beginStep(sessionId, turn, step) {
    const key = this.turnKey(sessionId, turn)
    let entry = this.turns.get(key)
    if (!entry || typeof entry !== 'object') entry = { chars: 0, steps: [], lastIntentHash: '', ids: [], at: nowIso() }
    if (!Array.isArray(entry.steps)) entry.steps = []
    if (Number.isInteger(step) && !entry.steps.includes(step)) entry.steps.push(step)
    if (!Array.isArray(entry.ids)) entry.ids = []
    if (typeof entry.chars !== 'number') entry.chars = 0
    entry.at = nowIso()
    this.turns.set(key, entry)
    return entry
  }

  seenStep(sessionId, turn, step) {
    const entry = this.getTurn(sessionId, turn)
    return Boolean(entry && Array.isArray(entry.steps) && entry.steps.includes(step))
  }

  /** 记一次注入：累计 chars、登记步骤、记录意图哈希与条目 id。 */
  noteTurn(sessionId, turn, step, chars, extra = {}) {
    const entry = this.beginStep(sessionId, turn, step)
    entry.chars = (Number(entry.chars) || 0) + (Number(chars) || 0)
    if (extra.intentHash) entry.lastIntentHash = String(extra.intentHash)
    for (const id of extra.ids || []) {
      const s = String(id)
      if (!entry.ids.includes(s)) entry.ids.push(s)
    }
    entry.at = nowIso()
    this.turns.set(this.turnKey(sessionId, turn), entry)
    // ≤16 条，最旧的先淘汰
    while (this.turns.size > 16) {
      const oldest = this.turns.keys().next().value
      this.turns.delete(oldest)
    }
    this.schedulePersist()
  }

  /** 同回合已注入字符总数（RECALL_TURN_BUDGET 用）。 */
  turnChars(sessionId, turn) {
    return Number(this.getTurn(sessionId, turn)?.chars) || 0
  }

  /** v4 ②：本回合（turnKey = sessionId#turn）是否已携带过常驻侧写摘要。 */
  hasDigestInjected(turnKey) {
    return this.digestTurns.has(String(turnKey))
  }

  /** v4 ②：记下本回合已携带常驻侧写摘要（≤32 回合，最旧的先淘汰；不落盘）。 */
  markDigestInjected(turnKey) {
    const k = String(turnKey)
    if (this.digestTurns.has(k)) return
    this.digestTurns.add(k)
    while (this.digestTurns.size > 32) this.digestTurns.delete(this.digestTurns.values().next().value)
  }

  /** v2.1 §16：该会话最近一次处理的 query（含 miss），用于识别"同一意图被重复召回"。 */
  lastQuery(sessionId) {
    let latest = null
    for (const entry of [...this.recallLog, ...this.missLog]) {
      if (!entry || entry.sessionId !== String(sessionId)) continue
      if (!latest || String(entry.at || '') >= String(latest.at || '')) latest = entry
    }
    return latest ? String(latest.query || '') : ''
  }

  /** v2.1 §16：本会话已注入过的条目 id（excludeIds，避免同回合重复推荐同一批记忆）。 */
  sessionInjectedIds(sessionId) {
    const ids = new Set()
    for (const entry of this.recallLog) {
      if (!entry || entry.sessionId !== String(sessionId)) continue
      for (const id of entry.hits || []) ids.add(String(id))
    }
    return [...ids]
  }

  schedulePersist() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.persist()
    }, 1000)
    this.timer?.unref?.()
  }

  persist() {
    const p = runtimePaths(this.root)
    try {
      const payload = redactSecrets(this.root, {
        version: STATE_VERSION,
        updatedAt: nowIso(),
        injected: [...this.injected],
        recalls: this.recallLog,
        misses: this.missLog,
        turns: Object.fromEntries(this.turns),
        seenRawCount: this.seenRaw.size,
        ...(this.autoExtract ? { autoExtract: this.autoExtract } : {}),
        ...(this.valueGate ? { valueGate: this.valueGate } : {})
      })
      writeJsonAtomic(p.stateFile, payload)
    } catch (err) {
      this.logger.warn?.('[dsh-memory-spark] state persist failed:', String(err?.message || err))
    }
  }

  dispose() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this.persist()
  }
}

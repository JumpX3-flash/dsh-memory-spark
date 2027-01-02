/**
 * dsh-memory-spark 只读 HTTP 端点（08-ui-spec §3.3/§3.4/§3.6）。
 *
 * 安全模型三件套（写进 code review）：
 *   1) 只回环（127.0.0.1 / ::1 / ::ffff:127.0.0.1）；
 *   2) 必须带自定义头 `x-dsh-memory-client: 1`（浏览器跨站请求因 CORS 预检而不可能带上该头）；
 *   3) 永不发任何 Access-Control-Allow-* 头，跨站 sec-fetch-site 直接 403。
 *
 * 端点面（客户端唯一数据通道）：
 *   GET  /memory-api/state   计数 / 最近召回 / 最近未命中 / 最近归档 / 队列 / 配置 / 开关
 *   GET  /memory-api/brain   记忆神经系统（缸中之脑）：节点 + 边 + revision（只读投影，供三维面板）
 *   GET  /memory-api/search  ?q=&kind=all|pref|ep&limit=1..20 —— 只返回行字段，不返回注入正文
 *   GET  /memory-api/list    ?kind=all|pref|ep|cap|kn&sort=grouped|recent&limit=&offset= —— 无查询词时按类型浏览
 *   GET  /memory-api/read    ?id=pref-xxx|ep-xxx —— 原文（出口脱敏 + 20000 字符截断）
 *   POST /memory-api/rebuild {hard?, confirm?} —— 幂等派生重建；hard 必须 confirm
 *   POST /memory-api/reveal  {target:'root'|'session', id?} —— 宿主侧打开目录（路径只由宿主拼装）
 *   POST /memory-api/config  {enabled:boolean} —— 设置页主开关（同一 localhost+头 守卫；无 CORS）
 *
 * 失败姿态：webServer 不存在 → 只 warn 不抛（工具/召回/归档照常工作）。
 */

import { execFile } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { runtimePaths, readJson, readJsonl, safeFileName, listDirFiles, fsHealth } from './fs.js'
import { searchMemories, readMemory, loadEpisodes, loadPreferences, indexStale, DEFAULTS, recallConfig } from './router.js'
import {
  exportMemoryPackage, importMemoryPackage, getPackageStatus, exportsDir, backupsDir
} from './packages.js'
import { rebuildFromManifest, replaySessions } from './archive.js'
import { loadCapabilities, readLatestComplete, readScript, deleteCapability, cleanupPending } from './capability.js'
import { readPointer, POINTER_FILE, assertUsableRoot, migrateRoot } from './root.js'
import { redactSecrets } from './protocol.js'
import { isAutoEnabled, writeRuntimeConfig, resolveKnowledgeSettings, resolveValueGateSettings, resolveDistillSettings } from './config.js'
import { redistillView, runRedistill } from './redistill.js'
import { readSkippedRecent, clearSkippedAudit } from './value-gate.js'
import { buildStats, savingsView, readHabitsSnapshot, forgettingView } from './stats.js'
import { loadKnowledgeIndex, confirmKnowledge, rejectKnowledgeDraft, listKnowledgeHeads } from './knowledge.js'
import { preferredCapabilityName } from './cap-name.js'
import { brainGraph } from './brain.js'
import { localDay } from './local-day.js'
import { vaultStatus, setRecoveryPassphrase, verifyRecoveryPassphrase, adoptWithPassphrase } from './vault.js'
import { readOnboarding, completeOnboarding, historyView, runHistoryRead } from './history-read.js'
import { forgetMemory, restoreForgotten, listForgotten, countForgotten } from './forget.js'

export const PREFIX = '/memory-api'
export const CLIENT_HEADER = 'x-dsh-memory-client'
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const ID_RE = /^(pref|habit|ep|cap|kn)-[A-Za-z0-9_-]{1,64}$/
const MAX_CONTENT = 20000
const MAX_BODY = 64 * 1024

export function isLoopback(req) {
  const addr = String(req?.socket?.remoteAddress || '')
  return LOOPBACK.has(addr) || addr.startsWith('127.')
}

function send(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders
  })
  res.end(body)
}

const fail = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } })

/** 三条件守卫；返回 true = 放行。 */
export function guard(req, res) {
  if (!isLoopback(req)) { fail(res, 403, 'E_LOOPBACK_ONLY', '只能从本机访问'); return false }
  if (req.headers[CLIENT_HEADER] !== '1') { fail(res, 403, 'E_GUARD_HEADER', '缺少客户端标识（请刷新页面）'); return false }
  const site = String(req.headers['sec-fetch-site'] || '')
  if (site === 'cross-site') { fail(res, 403, 'E_GUARD_ORIGIN', '跨站请求被拒绝'); return false }
  const origin = String(req.headers.origin || '')
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    fail(res, 403, 'E_GUARD_ORIGIN', '来源不在本机'); return false
  }
  return true
}

/**
 * 导出目录白名单（安全加固 S1）。
 *
 * 为什么收：`/export` 原来接受任意绝对路径，本地任何能调接口的东西都能把一整包
 * 明文记忆（含会话摘要正文）写到任意位置——比如启动目录、被静态托管的目录、
 * 别的程序会扫的落点上。包本身是合法产物，落点才是不该随便挑的那一环。
 *
 * 只放两个根：`~/.dsh/exports`（默认，用户可以自己往里建子目录）与系统临时目录
 * （自测与自动化本来就往这儿写）。两者都不在用户数据区，写歪了也炸不到别处。
 */
export function exportDirAllowed(candidate, { exports = exportsDir(), tmp = os.tmpdir() } = {}) {
  if (!candidate || !path.isAbsolute(String(candidate))) return false
  const target = path.resolve(String(candidate))
  return [exports, tmp].some((base) => {
    const rel = path.relative(path.resolve(base), target)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  })
}

export function redact(text) {
  return redactSecrets(String(text ?? ''))
}

export function validId(id) {
  return ID_RE.test(String(id || ''))
}

/**
 * v1.1.8 ②：知识证据闭环比例（只读，fail open）。
 * total = 非删除非草稿的知识条数；provenance = 至少一条证据带 sessionId（可回查会话）；
 * quote = 至少一条证据带原文引文。两个口径分开报：有出处 ≠ 有原文，别混成一个「可信」。
 * counts() 的键集被 test/http-selftest.mjs 深比对冻结，所以这一坨放顶层 evidence。
 */
export function knowledgeEvidence(root) {
  const out = { total: 0, provenance: 0, quote: 0 }
  try {
    for (const rec of listKnowledgeHeads(root)) {
      if (!rec || rec.status === 'deleted' || rec.status === 'draft') continue
      out.total += 1
      const ev = Array.isArray(rec.evidence) ? rec.evidence : []
      if (ev.some((e) => e && typeof e === 'object' && String(e.sessionId || '').trim())) out.provenance += 1
      if (ev.some((e) => e && String(e.quote || '').trim())) out.quote += 1
    }
  } catch { /* fail open：读不到就当没有，不拦面板 */ }
  return out
}

function counts(root) {
  const p = runtimePaths(root)
  // E18a：墓碑数（superseded_by='deleted'）从派生表读——delete 后 UI 要能显示"已删除 N（可审计）"
  const deleted = readJsonl(p.preferencesFile).filter((r) => r && r.superseded_by === 'deleted').length
  return {
    episodes: loadEpisodes(root).length,
    preferences: loadPreferences(root).filter((r) => r && r.status === 'active').length,
    preferencesDeleted: deleted,
    // 05-VERIFY D2：triggers.tsv 是 TSV 不是 JSONL —— 用 readJsonl 解析会静默失败恒为 0，
    // 导致 /state 计数字段长期失真（UI 与排障都读它）。这里按 TSV 行计数。
    triggers: countTsvRows(p.triggersFile),
    // v3：知识条目数（与 indexes.knRows 同源；失败 fail open）
    knowledge: (() => { try { return loadKnowledgeIndex(root).length } catch { return 0 } })(),
    // v3.1 §8：待确认草案数（draft 不注入，但 UI/排障要看）
    knowledgeDraft: (() => {
      try { return loadKnowledgeIndex(root, { includeDraft: true }).filter((r) => String(r.status) === 'draft' && !r.rejectedAt).length } catch { return 0 }
    })()
  }
}

export function countTsvRows(file) {
  try {
    return String(readFileSync(file, 'utf8'))
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length
  } catch {
    return 0
  }
}

// ── t17：投影读取失败必须可判别（不能把「读不到」伪装成「本来就是空的」）──────────
// 背景（docs/verify-u80c-flake.md）：旧实现各路都是 `try { … } catch { 0 }`，`stale` 另算，
// 于是「能力版本没落地导致读失败」与「索引真的为空」在 /state.indexes 上同形，排障时 1 分钟都看不出病因。
// 现在的契约：fail-open 的 0 保留（接口不能整体垮），但 0 必须伴随 stale:true + errors[] 明细，
// 且 errors 里带得出 errno/code（EPERM/ENOENT/解析失败可区分）。
export const INDEX_FIELDS = Object.freeze(['prefRows', 'epRows', 'capRows', 'knRows', 'triggersRows'])

// 测试专用注入入口（参照 t16 的 __setCommitRenameForTest）：传 null/undefined 复位，返回旧表。
// 用法：__setIndexSourcesForTest({ capRows: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }) } })
let indexSourceOverrides = null
export function __setIndexSourcesForTest(map) {
  const prev = indexSourceOverrides
  indexSourceOverrides = map && typeof map === 'object' ? { ...map } : null
  return prev
}

/** 严格读 TSV 行数：读失败上抛（与 fail-open 的 countTsvRows 区分开）。 */
function readTsvRowsStrict(file) {
  return String(readFileSync(file, 'utf8'))
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length
}

/**
 * 严格读 JSONL 行数：文件不存在 → 0（真的没有），存在但读不到/逐行解析失败 → 上抛。
 * 注意 readJsonl() 会吞掉读失败（fs.js:74），所以投影计数不能复用它，否则 EPERM 又变静默 0。
 */
function readJsonlRowsStrict(file, predicate) {
  if (!existsSync(file)) return 0
  const text = readFileSync(file, 'utf8')
  let n = 0
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const row = JSON.parse(t)
      if (predicate(row)) n += 1
    } catch { /* 坏行跳过：与 readJsonl 的宽容口径一致，不算整路失败 */ }
  }
  return n
}

function toIndexError(field, err) {
  const code = err instanceof SyntaxError
    ? 'E_PARSE'
    : String(err?.code || (err?.name === 'SyntaxError' ? 'E_PARSE' : 'E_UNKNOWN'))
  return { field, code, message: String(err?.message || err || '').slice(0, 240) }
}

/**
 * E18c：索引一致性快照（stale 只比 mtime，不逐行比对）。
 * t17：新增 indexesError / errors；任一路读失败 → 该路 0 + stale:true + errors 一条（fail-open 但可判别）。
 */
function buildIndexes(root) {
  const p = runtimePaths(root)
  const base = {
    prefRows: () => readJsonlRowsStrict(p.preferencesFile, (r) => r && r.status === 'active'),
    epRows: () => loadEpisodes(root).length,
    capRows: () => loadCapabilities(root).length,
    knRows: () => loadKnowledgeIndex(root).length,
    triggersRows: () => readTsvRowsStrict(p.triggersFile)
  }
  const readers = { ...base, ...(indexSourceOverrides || {}) }
  const rows = {}
  const errors = []
  for (const field of INDEX_FIELDS) {
    const read = typeof readers[field] === 'function' ? readers[field] : base[field]
    try {
      const n = Number(read(root))
      rows[field] = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
    } catch (err) {
      rows[field] = 0
      errors.push(toIndexError(field, err))
    }
  }
  let stale = false
  try { stale = Boolean(indexStale(root)) } catch (err) {
    stale = true
    errors.push(toIndexError('stale', err))
  }
  return {
    // 既有字段（顺序不变，面板不改也能渲染）
    prefRows: rows.prefRows,
    epRows: rows.epRows,
    capRows: rows.capRows,
    knRows: rows.knRows,
    triggersRows: rows.triggersRows,
    // t17：stale 语义扩为「待重建 或 读不到」；要区分原因看 indexesError/errors
    stale: Boolean(stale || errors.length > 0),
    indexesError: errors.length > 0,
    errors
  }
}
function lastArchiveEntry(root) {
  const p = runtimePaths(root)
  const rows = readJsonl(p.manifestFile)
  const last = rows[rows.length - 1]
  if (last) return { at: last.archivedAt || null, sessionId: last.sessionId || null }
  const meta = readJson(path.join(p.archiveDir, 'manifest.json'), null)
  return meta?.updatedAt ? { at: meta.updatedAt, sessionId: null } : null
}

function readStateFile(root) {
  const p = runtimePaths(root)
  return readJson(p.stateFile, null) || {}
}

function recallCfg(config) {
  const merged = recallConfig(config)
  return {
    threshold: merged.threshold,
    maxPrefs: merged.maxPrefs,
    maxEpisodes: merged.maxEpisodes,
    maxChars: merged.maxChars
  }
}

function queuePending(root) {
  try { return listDirFiles(runtimePaths(root).jobsDir).length } catch { return 0 }
}

/** E1：面板首屏数据（只读）。 */
export function buildState(root, config = {}, ctl = {}) {
  const saved = readStateFile(root)
  const recalls = Array.isArray(saved.recalls) ? saved.recalls : []
  const misses = Array.isArray(saved.misses) ? saved.misses : []
  const lastRecall = recalls[recalls.length - 1] || null
  const lastMiss = misses[misses.length - 1] || null
  const pointer = readPointer()
  const rootSource = pointer && pointer.root === root ? 'pointer' : (config?.root && String(config.root) === root ? 'config' : 'default')
  let capSummary = { count: 0, scripts: 0, totalBytes: 0 }
  try {
    const caps = loadCapabilities(root)
    capSummary = {
      count: caps.length,
      scripts: caps.reduce((n, c) => n + (c.scripts || []).length, 0),
      // V2-07：索引行没有 totalBytes 字段，按 scripts[].bytes 求和（运算符优先级坑：+ 先于 ||）
      totalBytes: caps.reduce((n, c) => {
        const direct = Number(c.totalBytes)
        if (Number.isFinite(direct) && direct > 0) return n + direct
        const scripts = Array.isArray(c.scripts) ? c.scripts : []
        return n + scripts.reduce((m, s) => m + (Number(s.bytes) || 0), 0)
      }, 0)
    }
  } catch { /* fail open */ }
  return {
    ok: true,
    version: 1,
    root,
    rootSource,
    pointerFile: POINTER_FILE,
    pointerStale: Boolean(pointer && pointer.root !== root),
    enabled: isAutoEnabled(root),
    // t55 / v3.5：历史能力复用的节省统计（Token / 人民币，按保守公式估算）
    // 唯一出口 savingsView()：与 GET /stats 同源同值（D-05），这里只截前 5 条 byCap（8s 轮询主通道，payload 别膨胀）。
    // 字段：savedTokens/savedCny/reuses/lastAt（旧 4 字段语义不变）+ byCap/window/windowDays/events/floorSuspected（新增）
    savings: savingsView(root, config, { byCapLimit: 5 }),
    // v3.5：习惯概览（顶层，**不进 counts**——counts 键集被 test/http-selftest.mjs:95 的 deepEqual 冻结）。
    // 数据源由 dev-habits 在 lib/state.js（或 lib/router.js）导出 loadHabits；取不到/抛错 → {active:0,deleted:0,lastAt:null}。
    habits: readHabitsSnapshot(root),
    // v1.1.8 ②：知识证据闭环（可追溯条数 / 带引文条数）。顶层，理由同上（counts 键集冻结）。
    evidence: knowledgeEvidence(root),
    // t30：遗忘态（顶层，**不进 counts**——理由同 habits/savings，counts 键集被深比对冻结）。
    // 与 GET /stats.forgetting 是同一个 forgettingView()（实现在 router.js，只由 stats.js 转出一次），
    // 两端点不各算一套：面板读这里，抽查值与 /stats 逐字段相等。
    forgetting: forgettingView(root, config),
    // 手动遗忘的可恢复条目数（顶层字段，不扩充被测试冻结的 counts 键集）。
    forgottenCount: countForgotten(root),
    counts: counts(root),
    // E18c：索引状态（UI 用 stale 显示"索引过期 · 重建"；triggersRows 与实际文件行数对齐）
    indexes: buildIndexes(root),
    capabilities: capSummary,
    // v3.10 §5.2：面板「上次注入了什么」抽屉——补 tokens（整块估算）与 why（每条命中理由：
    // score + trigger/title/tag/scope 分项命中数）。老会话行没有 why 时给空数组，不伪造。
    lastRecall: lastRecall ? {
      at: lastRecall.at || null,
      hits: lastRecall.hits || [],
      chars: lastRecall.chars || 0,
      tokens: Number.isFinite(Number(lastRecall.tokens)) ? Number(lastRecall.tokens) : null,
      tokenEstimator: lastRecall.tokenEstimator || 'chars/4',
      why: Array.isArray(lastRecall.why) ? lastRecall.why : [],
      // v1.1.8 ③：最近一次召回被证据门槛拦下的候选数（老行没有这个字段 → 0，不伪造）
      gateBlocked: Number(lastRecall.gateBlocked) || 0,
      gateCandidates: Number(lastRecall.gateCandidates) || 0
    } : null,
    // v3.10 §5.1：写/读失败的运行时可观测面（t6 提供 fsHealth；取不到时 fail open 为空健康）
    fs: (() => { try { return typeof fsHealth === 'function' ? fsHealth() : null } catch { return null } })(),
    lastMiss: lastMiss ? { at: lastMiss.at || null } : null,
    lastArchive: lastArchiveEntry(root),
    // v3.1 §8：自动抽取日计数快照（UI 显示与排障；未抽过则空对象）
    autoExtract: (() => {
      try {
        const axCfg = resolveKnowledgeSettings(root, config)
        const saved = readStateFile(root)
        const s = saved?.autoExtract
        const day0 = localDay()
        if (!s || typeof s !== 'object') {
          return { day: day0, sessions: 0, calls: 0, items: 0, failures: 0, lastAt: null, lastStatus: null, enabled: axCfg.autoExtract, mode: axCfg.autoActivate }
        }
        return {
          day: s.day || day0,
          sessions: Number(s.sessions) || 0,
          calls: Number(s.calls) || 0,
          items: Number(s.items) || 0,
          failures: Number(s.failures) || 0,
          lastAt: s.lastAt || null,
          lastStatus: s.lastStatus || null,
          enabled: axCfg.autoExtract,
          mode: axCfg.autoActivate
        }
      } catch { return null }
    })(),
    // v3.2 §5.3：价值门控计数 + 最近被 skip 的会话（UI 只读提示与抽屉的唯一出口）
    valueGate: (() => {
      try {
        const vcfg = resolveValueGateSettings(root, config)
        const s = readStateFile(root)?.valueGate
        const day0 = localDay()
        return {
          day: s?.day || day0,
          enabled: vcfg.valueGate,
          llmEnabled: vcfg.valueGateLlm,
          skipped: Number(s?.skipped) || 0,
          passed: Number(s?.passed) || 0,
          byReason: s && typeof s.byReason === 'object' && !Array.isArray(s.byReason) ? s.byReason : {},
          lastAt: s?.lastAt || null,
          lastCode: s?.lastCode || null
        }
      } catch {
        return { day: localDay(), enabled: true, llmEnabled: false, skipped: 0, passed: 0, byReason: {}, lastAt: null, lastCode: null }
      }
    })(),
    skippedRecent: readSkippedRecent(root, 10),
    lastRebuild: ctl.lastRebuild || null,
    queue: { pending: queuePending(root) },
    config: { recall: recallCfg(config) },
    features: { capability: true, replay: true, migration: true, busyInterject: true, package: true, autoKnowledge: resolveKnowledgeSettings(root, config).autoExtract, distill: resolveDistillSettings(root, config).enabled },
    onboarding: readOnboarding(root),
    historyRead: historyView(root, { running: typeof ctl.historyRunning === 'function' ? ctl.historyRunning() : false }),
    redistill: redistillView(root, { running: typeof ctl.redistillRunning === 'function' ? ctl.redistillRunning() : false }),
    package: {
      lastExportPath: ctl.lastExport?.path || null,
      lastExportAt: ctl.lastExport?.at || null,
      lastImport: ctl.lastImport || null,
      status: getPackageStatus()
    }
  }
}

/** E2：检索（只返回行字段；正文由 E3 提供）。 */
export function buildSearch(root, query, kind = 'all', limit = 8, config = {}, opts = {}) {
  const q = String(query || '').trim().slice(0, 200)
  if (q.length < 2) return { error: ['E_BAD_REQUEST', '查询至少 2 个字符'] }
  const cfg = recallConfig(config)
  const k = String(kind || 'all')
  // v3.4（需求③）：habit 进白名单（D-20：kind 严格语义，pref 不含 habit）
  if (!['all', 'pref', 'habit', 'ep', 'cap', 'kn'].includes(k)) return { error: ['E_BAD_REQUEST', 'kind 只能是 all|pref|habit|ep|cap|kn'] }
  const n = Math.min(20, Math.max(1, Number(limit) || 8))
  const t0 = Date.now()
  // v6.2 §A：UI 搜索是用户主动查询 → 草稿也要能搜到（自动注入路径另算，见 router）
  // v1.1.7：显式搜索不过情节证据门槛，理由同上——人手打的 query 不该被静默过滤。
  const result = searchMemories(root, q, { ...cfg, includeDrafts: true, explicitSearch: true })
  const hits = (result.hits || [])
    .filter((h) => (k === 'all' ? true : h.kind === k))
    .slice(0, n)
    .map((h) => ({
      kind: h.kind,
      id: h.id,
      title: redact(h.title || h.summary || ''),
      triggers: (h.triggers || []).slice(0, 6).map((t) => redact(t)),
      tags: (h.tags || []).slice(0, 6).map((t) => redact(t)),
      scope: h.scope || 'global',
      pinned: h.pinned === true,
      ...(h.kind === 'cap' ? { version: Number(h.version) || 1, scripts: Number(h.scripts) || 0 } : {}),
      ...(h.kind === 'kn' ? {
        version: Number(h.version) || 1,
        weightSummary: redact(String(h.weightSummary || '')),
        openReviews: Number(h.openReviews) || 0,
        status: h.status || null
      } : {}),
      updatedAt: h.updatedAt || h.archivedAt || null
    }))
  const out = { ok: true, hits, chars: result.chars || 0, tookMs: Date.now() - t0 }
  // v2 §5.5/§6.5：自省开关打开时附带"本次查到的可用性事实"（只读、按需扫描）
  if (opts.introspection === true) out.introspection = buildIntrospection(root)
  return out
}

/**
 * 浏览端点（UI 的「全部 / 偏好 / 情节 / 能力 / 知识 / 最近」段）：
 * 没有查询词时按类型列行，行形状与 /search 的 hit 同形（少 score 与正文，正文仍走 /read）。
 *
 * sort：
 *   grouped —— 按类型分组（pref → ep → cap → kn，组内按时间倒序），用作「全部」
 *   recent  —— 全部类型按 updatedAt 倒序，用作「最近」
 */
export function buildList(root, { kind = 'all', sort = 'grouped', limit = 20, offset = 0 } = {}) {
  const k = String(kind || 'all')
  // v3.4（需求③）：habit 进白名单，面板用 GET /list?kind=habit&sort=recent&limit=20 取习惯行
  if (!['all', 'pref', 'habit', 'ep', 'cap', 'kn'].includes(k)) return { error: ['E_BAD_REQUEST', 'kind 只能是 all|pref|habit|ep|cap|kn'] }
  const s = String(sort || 'grouped')
  if (!['grouped', 'recent'].includes(s)) return { error: ['E_BAD_REQUEST', 'sort 只能是 grouped|recent'] }
  const n = Math.min(50, Math.max(1, Number(limit) || 20))
  const off = Math.max(0, Number(offset) || 0)
  const timeOf = (value) => {
    const t = Date.parse(String(value || ''))
    return Number.isFinite(t) ? t : 0
  }
  const byTime = (a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt)
  const groups = []
  const push = (group) => { if (group.length) groups.push(group) }

  if (k === 'all' || k === 'pref') {
    let rows = []
    try { rows = loadPreferences(root) } catch { rows = [] }
    // D-20：kind 严格语义 —— kind=pref 只出偏好，习惯走 kind=habit
    push(rows.filter((p) => p && p.kind !== 'habit').map((p) => ({
      kind: 'pref',
      id: p.id,
      title: redact(p.key || p.id),
      // v3.4：行内带 value（redact + 截 160），面板 row.value || row.summary 才有东西可显示
      value: redact(String(p.value || '').slice(0, 160)),
      triggers: (p.triggers || []).slice(0, 6).map((x) => redact(x)),
      tags: (p.tags || []).slice(0, 6).map((x) => redact(x)),
      scope: p.scope || 'global',
      pinned: p.pinned === true,
      updatedAt: p.updatedAt || p.createdAt || null
    })))
  }
  if (k === 'habit' || k === 'all') {
    let rows = []
    try {
      // 数据源：习惯与偏好同表（preferences.jsonl 的 kind:'habit' 行），由 dev-habits 写入。
      // loadPreferences 的第 2 参（{kind}）由 dev-habits 提供；本侧再按 kind 过滤一次，
      // 这样它加不加过滤都对（防御式接线，不依赖其实现顺序）。
      rows = loadPreferences(root, { kind: 'habit' }).filter((p) => p && p.kind === 'habit')
    } catch { rows = [] }
    push(rows.map((p) => ({
      kind: 'habit',
      id: p.id,
      title: redact(p.key || p.id),
      value: redact(String(p.value || '').slice(0, 160)),
      triggers: (p.triggers || []).slice(0, 6).map((x) => redact(x)),
      tags: (p.tags || []).slice(0, 6).map((x) => redact(x)),
      scope: p.scope || 'global',
      pinned: p.pinned === true,
      updatedAt: p.updatedAt || p.createdAt || null
    })))
  }
  if (k === 'all' || k === 'ep') {
    let rows = []
    try { rows = loadEpisodes(root) } catch { rows = [] }
    push(rows.map((e) => ({
      kind: 'ep',
      id: e.id,
      title: redact(e.title || e.id),
      triggers: (e.triggers || []).slice(0, 6).map((x) => redact(x)),
      tags: (e.tags || []).slice(0, 6).map((x) => redact(x)),
      scope: e.scope || 'global',
      updatedAt: e.updatedAt || e.archivedAt || e.createdAt || null
    })))
  }
  if (k === 'all' || k === 'cap') {
    let rows = []
    try { rows = loadCapabilities(root) } catch { rows = [] }
    push(rows.map((row) => {
      let latest = null
      try { latest = readLatestComplete(root, row.id) } catch { /* fail open */ }
      const rec = latest?.record || {}
      const scriptNames = (Array.isArray(rec.scripts) && rec.scripts.length ? rec.scripts : (row.scripts || []))
        .map((x) => String(x?.name || ''))
        .filter(Boolean)
        // 已保存的名字可读就原样展示（不再用脚本名重算把它盖掉）；脏名才降级推导。
        const displayName = preferredCapabilityName(rec.name || row.name || '', scriptNames, rec.title || row.title || '')
      return {
        kind: 'cap',
        id: row.id,
        title: redact(displayName || row.name || row.id),
        triggers: (row.triggers || []).slice(0, 6).map((x) => redact(x)),
        tags: [],
        scope: 'global',
        version: Number(rec.version || row.version) || 1,
        scripts: scriptNames.length,
        updatedAt: row.updatedAt || rec.updatedAt || null
      }
    }))
  }
  if (k === 'all' || k === 'kn') {
    let rows = []
    try { rows = loadKnowledgeIndex(root, { includeDraft: true }) } catch { rows = [] }
    push(rows
      .filter((row) => row && row.status !== 'deleted')
      .map((row) => ({
        kind: 'kn',
        id: row.id,
        title: redact(row.title || row.id),
        triggers: (row.triggers || []).slice(0, 6).map((x) => redact(x)),
        tags: [],
        scope: 'global',
        domain: row.domain || 'unclassified',
        version: Number(row.version) || 1,
        weightSummary: redact(String(row.weightSummary || '')),
        openReviews: Array.isArray(row.pending) ? row.pending.length : Number(row.openReviews) || 0,
        status: row.status || null,
        updatedAt: row.updatedAt || null
      })))
  }

  const ordered = s === 'recent' ? [...groups.flat()].sort(byTime) : groups.flatMap((group) => [...group].sort(byTime))
  const page = ordered.slice(off, off + n)
  return { ok: true, kind: k, sort: s, total: ordered.length, offset: off, limit: n, rows: page, hasMore: off + page.length < ordered.length }
}

/**
 * v2 §5.5：自省——从已存记忆里提取可复用事实与失效项（只读，不产生新记忆）。
 * - cssVars：命中的样式变量（改主题/沿用风格时直接用）
 * - staleRoots：记忆里出现、但磁盘上已不存在的绝对路径（提示换根/更新）
 * - endpoints：记忆里出现的 HTTP 端点（复用 API 面）
 */
export function buildIntrospection(root, { limit = 12 } = {}) {
  const texts = []
  try {
    const p = runtimePaths(root)
    for (const row of loadPreferences(root)) {
      texts.push(`${row.key || ''} ${row.value || ''}`)
    }
    const dir = p.sessionsDir
    for (const file of listDirFiles(dir)) {
      if (!/\.md$/.test(file)) continue
      try { texts.push(readFileSync(path.join(dir, file), 'utf8').slice(0, 8000)) } catch { /* 跳过坏文件 */ }
    }
  } catch { /* 记忆区不可读时返回空结构 */ }
  const all = texts.join('\n')
  const uniq = (arr) => [...new Set(arr)]
  const cssVars = uniq((all.match(/--[a-z][a-z0-9-]{2,}/g) || [])).slice(0, limit)
  const endpoints = uniq((all.match(/\b(?:GET|POST|PUT|DELETE)\s+\/[A-Za-z0-9_/?=&.-]+/g) || []).map((s) => s.replace(/\s+/, ' '))).slice(0, limit)
  const roots = uniq((all.match(/\b[A-Za-z]:\\[^\s"'`<>|]+/g) || []).map((s) => s.replace(/[),.;]+$/, '')))
  const staleRoots = roots.filter((p) => {
    try { return !existsSync(p) } catch { return true }
  }).slice(0, limit)
  return { cssVars, endpoints, staleRoots, scannedRoots: roots.length }
}

/** E3：按 id 下钻原文（脱敏 + 截断）。 */
export function buildRead(root, id) {
  const key = String(id || '')
  if (!validId(key)) return { error: ['E_BAD_REQUEST', 'id 不合法'] }
  const r = readMemory(root, key)
  if (!r || r.ok !== true) return { error: ['E_NOT_FOUND', '没找到这条记忆'] }
  const raw = String(r.content || '')
  const truncated = raw.length > MAX_CONTENT
  const meta = r.meta || {}
  return {
    ok: true,
    kind: r.kind,
    id: r.id,
    title: redact(r.title || r.id),
    content: redact(truncated ? raw.slice(0, MAX_CONTENT) : raw),
    truncated,
    meta: {
      scope: meta.scope || 'global',
      triggers: (meta.triggers || []).slice(0, 20),
      tags: (meta.tags || []).slice(0, 20),
      archivedAt: meta.archivedAt || null,
      superseded_by: meta.superseded_by || null,
      status: meta.status || null,
      ...(r.kind === 'kn' ? {
        domain: meta.domain || '',
        problemClass: meta.problemClass || '',
        version: Number(meta.version) || 1,
        weightSummary: meta.weightSummary || '',
        parameters: (meta.parameters || []).map((p) => ({
          key: String(p.key || ''), label: String(p.label || p.key || ''),
          weight: Number(p.weight) || 0, min: Number(p.min) || 0, max: Number(p.max) || 0,
          direction: String(p.direction || 'up')
        })),
        reviews: (meta.reviews || []).slice(-8).map((v) => ({
          at: v.at || null, outcome: v.outcome || '', predicted: v.predicted || '',
          actual: v.actual || '', error: v.error ?? null, reflection: v.reflection || '', version: Number(v.version) || 1
        })),
        versions: (meta.versions || []).map((v) => Number(v) || 0).filter(Boolean),
        openReviews: (meta.reviews || []).filter((v) => v.outcome === 'pending').length
      } : {})
    }
  }
}

/** 读 JSON 请求体（支持 Node 流与 async iterator 两种 req）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    const onChunk = (c) => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('BODY_TOO_LARGE')); req.destroy?.(); return true }
      chunks.push(c)
      return false
    }
    const done = () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try { resolve(JSON.parse(text)) } catch { reject(new Error('BAD_JSON')) }
    }
    if (typeof req[Symbol.asyncIterator] === 'function') {
      ;(async () => {
        try {
          for await (const chunk of req) {
            if (onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) return
          }
          done()
        } catch (err) { reject(err) }
      })()
      return
    }
    req.on('data', (c) => onChunk(c))
    req.on('end', done)
    req.on('error', reject)
  })
}

// t30：把「打开目录」的成败回传给面板（旧实现吞掉 execFile 错误 → 用户看到"点了没反应"）
function openPath(target) {
  return new Promise((resolve) => {
    const platform = process.platform
    const cmd = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
    try {
      execFile(cmd, [target], { windowsHide: true }, (err) => {
        resolve(err ? { ok: false, error: String(err?.code || err?.message || err) } : { ok: true })
      })
    } catch (err) {
      resolve({ ok: false, error: String(err?.message || err) })
    }
  })
}

/**
 * 注册所有端点。返回路由数组（由 ctx.effect 兜住）。
 * ctl: { lastRebuild?: {at, hard} }
 */
export function createRoutes({ root, rootRef, config = {}, logger = console, ctl = {}, sessionQuery, historyDeps = null }) {
  const busy = { rebuilding: false, exporting: false, importing: false }
  // 历史读取是后台 job：HTTP 请求立即返回，UI 轮询 /state。运行态只活在本进程闭包；
  // 磁盘里的 running 遇到进程退出会在 historyView 中转为 interrupted。
  const historyRuntime = { running: false, cancelRequested: false }
  ctl.historyRunning = () => historyRuntime.running
  // v1.5.15：存量记忆批量精炼（后台 job，运行态只活在本进程闭包；磁盘 running 无进程认领时转 interrupted）
  const redistillRuntime = { running: false, cancelRequested: false }
  ctl.redistillRunning = () => redistillRuntime.running
  // v2 §5.5：自省开关（每个宿主进程一份；关闭时搜索不扫描记忆正文）
  let introspectionOn = false
  // v2 §8.2：所有端点经 rootRef 取当前根（迁移/换根后无需重建路由）
  const rootNow = () => (rootRef && typeof rootRef.get === 'function' ? rootRef.get() : root)

  const bodyOf = async (req, res) => {
    try { return { body: await readBody(req) } } catch (err) {
      fail(res, 400, 'E_BAD_REQUEST', err.message === 'BODY_TOO_LARGE' ? '请求体过大' : 'JSON 解析失败')
      return null
    }
  }

  // v3 t32：记忆包端点错误映射（13-memory-package-spec §8.2）
  function failPackage(res, err, extra = {}) {
    const code = String(err?.code || 'E_INTERNAL')
    let status = 400
    if (/BUSY|LOCKED/.test(code)) status = 409
    else if (/NOT_FOUND/.test(code)) status = 404
    else if (/TOO_LARGE|ENTRY_LIMIT|RATIO_LIMIT/.test(code)) status = 413
    else if (/(WRITE|_IO|INTERNAL|BACKUP_FAILED|REBUILD_FAILED|ROLLBACK_FAILED|NOT_WRITABLE)/.test(code) || code === 'E_IMPORT_FAILED') status = 500
    return send(res, status, {
      ok: false,
      error: { code, message: String(err?.message || code) },
      ...(err?.rollback ? { rollback: err.rollback } : {}),
      ...(err?.backupPath ? { backupPath: err.backupPath } : {}),
      ...extra
    })
  }

  async function handle(req, res) {
    if (!guard(req, res)) return
    const root = rootNow()
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const sub = url.pathname.slice(PREFIX.length).replace(/\/+$/, '') || '/'
    try {
      if (req.method === 'GET' && sub === '/state') {
        return send(res, 200, buildState(root, config, ctl))
      }
      // v3.7 缸中之脑：把记忆库当神经系统投出去（节点 + 边 + revision）。纯只读，不写盘。
      if (req.method === 'GET' && sub === '/brain') {
        // 面板的 api() 统一要求 { ok: true } 信封；少了它整张图会被判为 E_INTERNAL。
        return send(res, 200, { ok: true, ...brainGraph(root) })
      }
      // v3.3 统计：调用流水 / 价值门控 / 能力复用节省的聚合（只读）
      if (req.method === 'GET' && sub === '/stats') {
        const days = url.searchParams.get('days')
        return send(res, 200, buildStats(root, config, { days }))
      }
      // v3.3：删除「跳过」审计记录（UI 两步确认后才发；服务端再要 action 字段兜底）
      if (req.method === 'POST' && sub === '/value-gate') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const action = String(parsed.body?.action || '')
        if (action !== 'clear-skipped') {
          return fail(res, 400, 'E_BAD_REQUEST', 'action 只能是 clear-skipped')
        }
        const cleared = clearSkippedAudit(root)
        // 今天的活计数一起归零，否则横幅还会报着已删掉的条数
        try {
          const day = ctl.state?.valueGateDay?.()
          if (day) {
            day.skipped = 0
            day.byReason = {}
            day.lastAt = null
            day.lastCode = null
            ctl.state.schedulePersist?.()
          }
        } catch { /* 计数清理失败不影响删除结果 */ }
        return send(res, 200, { ok: true, removed: cleared.removed, kept: cleared.kept })
      }
      if (req.method === 'GET' && sub === '/search') {
        const r = buildSearch(root, url.searchParams.get('q'), url.searchParams.get('kind') || 'all', url.searchParams.get('limit'), config, { introspection: introspectionOn })
        if (r.error) return fail(res, 400, r.error[0], r.error[1])
        return send(res, 200, r)
      }
      if (req.method === 'GET' && sub === '/list') {
        const r = buildList(root, {
          kind: url.searchParams.get('kind') || 'all',
          sort: url.searchParams.get('sort') || 'grouped',
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset')
        })
        if (r.error) return fail(res, 400, r.error[0], r.error[1])
        return send(res, 200, r)
      }
      if (sub === '/introspection' && req.method === 'GET') {
        return send(res, 200, { ok: true, enabled: introspectionOn, ...buildIntrospection(root) })
      }
      if (sub === '/introspection' && req.method === 'POST') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        if (typeof parsed.body?.enabled !== 'boolean') return fail(res, 400, 'E_BAD_REQUEST', 'enabled 必须是布尔值')
        introspectionOn = parsed.body.enabled
        return send(res, 200, { ok: true, enabled: introspectionOn, ...buildIntrospection(root) })
      }
      if (req.method === 'GET' && sub === '/read') {
        const r = buildRead(root, url.searchParams.get('id'))
        if (r.error) return fail(res, r.error[0] === 'E_NOT_FOUND' ? 404 : 400, r.error[0], r.error[1])
        return send(res, 200, r)
      }
      if (req.method === 'GET' && sub === '/forgotten') {
        const items = listForgotten(root).map((x) => ({ ...x, title: redact(x.title || ''), reason: redact(x.reason || '') }))
        return send(res, 200, { ok: true, total: items.length, items })
      }
      if (req.method === 'POST' && sub === '/forget') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const body = (parsed && typeof parsed.body === 'object' && parsed.body) || {}
        const action = String(body.action || 'forget')
        const id = String(body.id || '')
        if (!['forget', 'restore'].includes(action)) return fail(res, 400, 'E_BAD_REQUEST', "action 只能是 'forget' | 'restore'")
        if (action === 'forget' && body.confirm !== true) return fail(res, 409, 'E_CONFIRM_REQUIRED', '遗忘需要二次确认（confirm=true）')
        const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : ''
        const r = action === 'forget' ? await forgetMemory(root, { id, reason }) : await restoreForgotten(root, { id, reason })
        if (!r?.ok) {
          const code = r?.code || 'E_INTERNAL'
          const status = code === 'E_BAD_REQUEST' ? 400 : (code === 'E_NOT_FOUND' ? 404 : (code === 'E_CONFLICT' ? 409 : 500))
          return fail(res, status, code, r?.message || '操作失败')
        }
        return send(res, 200, r)
      }
      // v3 E17：知识列表（只读，供 UI/排障；单条详情与历史仍走 /read）
      if (req.method === 'GET' && sub === '/knowledge') {
        const domain = String(url.searchParams.get('domain') || '')
        const q = String(url.searchParams.get('q') || '').toLowerCase()
        const status = String(url.searchParams.get('status') || 'all')   // v3.1：all|active|draft
        let rows = []
        try { rows = loadKnowledgeIndex(root, { includeDraft: true }) } catch { /* fail open */ }
        const entries = rows
          .filter((k) => k && k.status !== 'deleted')
          .filter((k) => (status === 'all' ? true : String(k.status || 'active') === status))
          .filter((k) => (domain ? String(k.domain || '') === domain : true))
          .filter((k) => (q ? `${k.title || ''} ${(k.triggers || []).join(' ')}`.toLowerCase().includes(q) : true))
          .map((k) => ({
            kind: 'kn',
            id: k.id,
            title: redact(k.title || ''),
            domain: k.domain || 'unclassified',
            problemClass: k.problemClass || '',
            version: Number(k.version) || 1,
            weightSummary: redact(String(k.weightSummary || '')),
            openReviews: Array.isArray(k.pending) ? k.pending.length : Number(k.openReviews) || 0,
            status: k.status || null,
            // UI 用 rejectedAt 区分「待确认」与「已丢弃」（两者在存储层都仍是 draft）。
            // 漏传这一位会让已丢弃的草稿在下次拉取时复活。
            rejectedAt: k.rejectedAt || null,
            claimType: k.claimType || '',
            tags: (k.tags || []).slice(0, 8).map((x) => redact(String(x))),
            confidence: Number.isFinite(Number(k.confidence)) ? Number(k.confidence) : null,
            auto: k.auto === true,
            sourceEpisodeId: k.sourceEpisodeId || null,
            triggers: (k.triggers || []).slice(0, 6).map((t) => redact(t)),
            updatedAt: k.updatedAt || null
          }))
        return send(res, 200, {
          ok: true, total: entries.length, entries,
          drafts: entries.filter((e) => e.status === 'draft' && !e.rejectedAt).length
        })
      }
      // v3.1 §5.7/§9：待确认草案 确认/拒绝
      if (req.method === 'POST' && sub === '/knowledge') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const body = (parsed && typeof parsed.body === 'object' && parsed.body) || {}
        const id = String(body.id || '')
        const action = String(body.action || '')
        if (!ID_RE.test(id) || !id.startsWith('kn-')) return fail(res, 400, 'E_BAD_REQUEST', 'id 不合法')
        if (!['confirm', 'reject'].includes(action)) return fail(res, 400, 'E_BAD_REQUEST', "action 只能是 'confirm' | 'reject'")
        if (action === 'confirm') {
          const r = confirmKnowledge(root, { id, confirmedBy: 'ui', reason: 'ui-confirm' })
          if (!r.ok) {
            const code = r.code || r.error
            return fail(res, code === 'E_NOT_FOUND' ? 404 : 409, code, r.message)
          }
          return send(res, 200, { ok: true, id, status: 'active', version: r.version })
        }
        const r = rejectKnowledgeDraft(root, { id, reason: String(body.reason || 'ui-reject') })
        if (!r.ok) {
          const code = r.code || r.error
          return fail(res, code === 'E_NOT_FOUND' ? 404 : 409, code, r.message)
        }
        return send(res, 200, { ok: true, id, status: 'draft', rejected: true })
      }
      // t35：技能 tab 的只读列表（规格 09 §11；不改既有端点语义）
      if (req.method === 'GET' && sub === '/capabilities') {
        let rows = []
        try { rows = loadCapabilities(root) } catch { /* fail open */ }
        const q = String(url.searchParams.get('q') || '').toLowerCase()
        const entries = rows
          .filter((row) => (q ? `${row.title || ''} ${(row.triggers || []).join(' ')} ${row.description || ''}`.toLowerCase().includes(q) : true))
          .slice(0, 50)
          .map((row) => {
            let latest = null
            try { latest = readLatestComplete(root, row.id) } catch { /* fail open */ }
            const rec = latest?.record || {}
            // 已保存的名字可读就原样展示；只有旧脏数据才走推导。
            const scriptNames = (Array.isArray(rec.scripts) && rec.scripts.length ? rec.scripts : (row.scripts || []))
              .map((s) => String(s?.name || ''))
              .filter(Boolean)
            const displayName = preferredCapabilityName(rec.name || row.name || '', scriptNames, rec.title || row.title || '')
            return {
              kind: 'cap',
              id: row.id,
              name: redact(displayName || rec.name || row.name || ''),
              title: redact(displayName || rec.title || row.title || ''),
              description: redact(rec.description || row.description || ''),
              howToUse: redact(String(rec.howToUse || '')),
              triggers: (row.triggers || []).slice(0, 8).map((t) => redact(t)),
              version: Number(rec.version || row.version) || 1,
              scripts: Array.isArray(rec.scripts) ? rec.scripts.map((s) => ({ name: s?.name || '', bytes: Number(s?.bytes) || String(s?.content || '').length })) : [],
              updatedAt: row.updatedAt || rec.updatedAt || null
            }
          })
        return send(res, 200, { ok: true, total: entries.length, entries })
      }
      if (req.method === 'GET' && sub === '/script') {
        const id = String(url.searchParams.get('id') || '')
        const name = String(url.searchParams.get('name') || '')
        if (!ID_RE.test(id) || !id.startsWith('cap-')) return fail(res, 400, 'E_BAD_REQUEST', 'id 不合法')
        if (!name) return fail(res, 400, 'E_BAD_REQUEST', 'name 必填')
        const r = readScript(root, id, name)
        if (!r.ok) return fail(res, r.code === 'E_NOT_FOUND' ? 404 : 400, r.code, r.message)
        return send(res, 200, {
          ok: true, id, name: r.name, bytes: r.bytes, sha256: r.sha256,
          redacted: r.redacted, truncated: r.truncated, version: r.version,
          content: redact(r.content)
        })
      }
      if (req.method === 'POST' && sub === '/capability') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const action = String(parsed.body.action || '')
        if (action !== 'delete') return fail(res, 400, 'E_BAD_REQUEST', 'action 只能是 delete')
        const id = String(parsed.body.id || '')
        if (!ID_RE.test(id)) return fail(res, 400, 'E_BAD_REQUEST', 'id 不合法')
        if (parsed.body.confirm !== true) return fail(res, 409, 'E_CONFIRM_REQUIRED', '删除能力需要二次确认（confirm=true）')
        const r = deleteCapability(root, id)
        if (!r.ok) return fail(res, r.code === 'E_NOT_FOUND' ? 404 : 500, r.code, r.message)
        return send(res, 200, { ok: true, id, deleted: true })
      }
      if (req.method === 'POST' && sub === '/root/validate') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const target = String(parsed.body.root || '')
        const r = assertUsableRoot(target, { current: root })
        // t30：失败保留 code/message（兼容 06 契约的 {ok:false,code,message}，面板才能显示原因）
        if (!r.ok) return send(res, 400, { ok: false, code: r.code || 'E_BAD_REQUEST', message: r.message || '目标路径不可用', root: target })
        return send(res, 200, { ok: true, root: target })
      }
      if (req.method === 'POST' && sub === '/root/migrate') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        if (parsed.body.confirm !== true) return fail(res, 409, 'E_CONFIRM_REQUIRED', '迁移需要二次确认（confirm=true）')
        const to = String(parsed.body.root || '')
        try {
          const r = await migrateRoot({
            from: root,
            to,
            // v7.6：换位置的默认语义 = 把已有记忆全部搬到新位置，旧路径不留活动记忆数据。
            // migrateRoot 缺省把旧根改名 .bak-<ts> 备份；只有显式 keepOld:true 才保留旧根。
            keepOld: parsed.body.keepOld === true,
            rootRef,
            state: ctl.state,
            scheduler: ctl.scheduler,
            logger
          })
          if (!r.ok) return fail(res, 500, r.code || 'E_MIGRATE_FAILED', r.message || '迁移失败')
          return send(res, 200, r)
        } catch (err) {
          return fail(res, 500, (err && err.code) || 'E_MIGRATE_FAILED', String(err?.message || err))
        }
      }
      if (req.method === 'POST' && sub === '/config') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const body = parsed.body || {}
        const hasEnabled = body.enabled !== undefined
        const hasKnowledge = body.knowledge !== undefined
        const hasArchive = body.archive !== undefined // v3.2 §4：归档价值门控开关
        const hasDistill = body.distill !== undefined // v1.5.15：LLM 精炼层开关
        if (!hasEnabled && !hasKnowledge && !hasArchive && !hasDistill) return fail(res, 400, 'E_BAD_REQUEST', '需要 enabled、knowledge、archive 或 distill')
        if (hasEnabled && typeof body.enabled !== 'boolean') return fail(res, 400, 'E_BAD_REQUEST', 'enabled 必须是布尔值')
        if (hasKnowledge && (body.knowledge === null || typeof body.knowledge !== 'object' || Array.isArray(body.knowledge))) {
          return fail(res, 400, 'E_BAD_REQUEST', 'knowledge 必须是对象')
        }
        const patch = {}
        if (hasEnabled) patch.enabled = body.enabled
        if (hasKnowledge) patch.knowledge = body.knowledge
        if (hasArchive) patch.archive = body.archive
        if (hasDistill) patch.distill = body.distill
        const w = writeRuntimeConfig(root, patch)
        if (!w.ok) return fail(res, w.code === 'E_BAD_REQUEST' ? 400 : 500, w.code, w.message)
        if (hasEnabled) logger.info?.(`[dsh-memory-spark] auto memory ${w.config.enabled ? 'enabled' : 'paused'} by user`)
        if (hasKnowledge) logger.info?.(`[dsh-memory-spark] knowledge settings ${JSON.stringify(body.knowledge)} by user`)
        return send(res, 200, { ok: true, enabled: w.config.enabled, knowledge: w.config.knowledge || null, archive: w.config.archive || null, distill: w.config.distill || null })
      }
      // v1.5.15：LLM 精炼层（存量重新提炼）
      if (req.method === 'GET' && sub === '/distill') {
        return send(res, 200, { ok: true, redistill: redistillView(rootNow(), { running: redistillRuntime.running }), distill: resolveDistillSettings(rootNow(), config) })
      }
      if (req.method === 'POST' && sub === '/distill') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const action = String(parsed.body?.action || 'start')
        if (action === 'cancel') {
          if (redistillRuntime.running) redistillRuntime.cancelRequested = true
          return send(res, 200, { ok: true, cancelling: redistillRuntime.running, redistill: redistillView(rootNow(), { running: redistillRuntime.running }) })
        }
        if (action !== 'start') return fail(res, 400, 'E_BAD_REQUEST', 'action 只能是 start 或 cancel')
        if (redistillRuntime.running) return fail(res, 429, 'E_BUSY', '正在重新提炼存量记忆，请稍候')
        if (historyRuntime.running) return fail(res, 429, 'E_BUSY', '历史读取仍在进行，请完成后再重新提炼')
        if (!resolveDistillSettings(rootNow(), config).enabled) return fail(res, 409, 'E_DISABLED', '精炼层已关闭（distill.enabled=false）')
        const sq = typeof sessionQuery === 'function' ? sessionQuery() : undefined
        if (!sq || typeof sq.readSession !== 'function') return fail(res, 503, 'E_NO_SESSION_QUERY', '宿主会话读取服务暂不可用，请稍后再试')
        const jobRoot = rootNow()
        redistillRuntime.running = true
        redistillRuntime.cancelRequested = false
        Promise.resolve(runRedistill(jobRoot, {
          sq, ctx: ctl.ctx || null, config, logger,
          isCancelled: () => redistillRuntime.cancelRequested
        })).then((r) => {
          if (r && r.ok === false) logger.warn?.(`[dsh-memory-spark] redistill job rejected: ${String(r.code || r.message || r)}`)
        }).catch((err) => {
          logger.warn?.(`[dsh-memory-spark] redistill job error: ${String(err?.code || err?.message || err)}`)
        }).finally(() => {
          redistillRuntime.running = false
          redistillRuntime.cancelRequested = false
        })
        return send(res, 200, { ok: true, redistill: redistillView(jobRoot, { running: true }) })
      }
      if (req.method === 'GET' && sub === '/history/read') {
        return send(res, 200, { ok: true, historyRead: historyView(rootNow(), { running: historyRuntime.running }) })
      }
      if (req.method === 'POST' && sub === '/onboarding') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        if (parsed.body?.seen !== true) return fail(res, 400, 'E_BAD_REQUEST', 'seen 必须为 true')
        const choice = parsed.body?.choice === undefined ? null : parsed.body.choice
        try {
          const onboarding = completeOnboarding(root, { choice })
          return send(res, 200, { ok: true, onboarding })
        } catch (err) {
          return fail(res, err?.code === 'E_BAD_REQUEST' ? 400 : 500, err?.code || 'E_INTERNAL', String(err?.message || err))
        }
      }
      if (req.method === 'POST' && sub === '/history/read') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const action = String(parsed.body?.action || 'start')
        if (action === 'cancel') {
          if (historyRuntime.running) historyRuntime.cancelRequested = true
          return send(res, 200, { ok: true, cancelling: historyRuntime.running, historyRead: historyView(rootNow(), { running: historyRuntime.running }) })
        }
        if (action !== 'start') return fail(res, 400, 'E_BAD_REQUEST', 'action 只能是 start 或 cancel')
        if (historyRuntime.running) return fail(res, 429, 'E_BUSY', '正在读取历史会话，请稍候')
        if (redistillRuntime.running) return fail(res, 429, 'E_BUSY', '正在重新提炼存量记忆，请稍候')
        const sq = typeof sessionQuery === 'function' ? sessionQuery() : undefined
        if (!sq || typeof sq.listSessions !== 'function' || typeof sq.readSession !== 'function') {
          return fail(res, 503, 'E_NO_SESSION_QUERY', '宿主会话读取服务暂不可用，请稍后再试')
        }
        const source = parsed.body?.source === 'onboarding' ? 'onboarding' : 'settings'
        historyRuntime.running = true
        historyRuntime.cancelRequested = false
        const jobRoot = rootNow()
        Promise.resolve(runHistoryRead(jobRoot, {
          ...(historyDeps || {}),
          sq, ctx: ctl.ctx || null, config, state: ctl.state, logger, flags: ctl.flags || {}, source,
          isCancelled: () => historyRuntime.cancelRequested
        })).catch((err) => {
          logger.warn?.(`[dsh-memory-spark] history read job error: ${String(err?.code || err?.message || err)}`)
        }).finally(() => {
          historyRuntime.running = false
          historyRuntime.cancelRequested = false
        })
        return send(res, 200, { ok: true, historyRead: historyView(jobRoot, { running: true }) })
      }
      if (req.method === 'POST' && sub === '/rebuild') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const hard = parsed.body.hard === true
        if (hard && parsed.body.confirm !== true) return fail(res, 409, 'E_CONFIRM_REQUIRED', '硬重建需要二次确认')
        if (busy.rebuilding) return fail(res, 429, 'E_BUSY', '正在重建，请稍等')
        busy.rebuilding = true
        const t0 = Date.now()
        try {
          if (parsed.body.replay === true) {
            // t23：replay 需要 sessionQuery 读 session log；此前没把 getter 传进来，HTTP 侧永远
            // 拿到 "sessionQuery 不可用" 的降级结果（工具侧正常）。缺省仍安全降级。
            const sq = typeof sessionQuery === 'function' ? sessionQuery() : undefined
            if (!sq) return fail(res, 503, 'E_NO_SESSION_QUERY', 'sessionQuery 不可用（V3b 降级）：无法 replay')
            const r = await replaySessions(root, Array.isArray(parsed.body.sessions) ? parsed.body.sessions : [], { sessionQuery: sq, logger, config, state: ctl.state })
            ctl.lastRebuild = { at: new Date().toISOString(), hard: false, replay: true }
            return send(res, 200, { ok: true, replay: true, ...r, tookMs: Date.now() - t0 })
          }
          const r = rebuildFromManifest(root, { hard })
          ctl.lastRebuild = { at: new Date().toISOString(), hard }
          return send(res, 200, {
            ok: true,
            hard,
            episodes: r?.episodes ?? counts(root).episodes,
            triggers: r?.triggers ?? counts(root).triggers,
            preferences: r?.preferences ?? counts(root).preferences,
            tookMs: Date.now() - t0
          })
        } finally {
          busy.rebuilding = false
        }
      }
      // ---- v3 t32：记忆包（导出/导入/进度） ----
      if (req.method === 'POST' && sub === '/export') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        if (busy.exporting || busy.importing) return fail(res, 409, 'E_EXPORT_BUSY', '正在处理另一个记忆包任务')
        busy.exporting = true
        try {
          // outDir 可选，但只认 ~/.dsh/exports 与系统临时目录下的路径（安全加固 S1）：
          // 这个接口能把整包明文记忆写到盘上，落点不该由调用方随便指定。
          const wanted = parsed.body?.outDir
          let outDir
          if (typeof wanted === 'string' && wanted) {
            if (!path.isAbsolute(wanted)) return fail(res, 400, 'E_EXPORT_DIR_INVALID', '导出目录必须是绝对路径')
            if (!exportDirAllowed(wanted)) {
              return fail(res, 403, 'E_EXPORT_DIR_OUTSIDE', `导出目录只允许在 ${exportsDir()} 或系统临时目录之内`)
            }
            outDir = path.resolve(wanted)
          }
          const r = await exportMemoryPackage({ root, scheduler: ctl.scheduler, logger, outDir })
          ctl.lastExport = { at: new Date().toISOString(), path: r.path }
          return send(res, 200, r)
        } catch (err) {
          return failPackage(res, err)
        } finally {
          busy.exporting = false
        }
      }
      if (req.method === 'POST' && sub === '/import') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        if (busy.importing || busy.exporting) return fail(res, 409, 'E_IMPORT_BUSY', '正在处理另一个记忆包任务')
        const zipPath = String(parsed.body?.path || '')
        if (!zipPath) return fail(res, 400, 'E_IMPORT_PATH_INVALID', 'path 必填（记忆包 .zip 的绝对路径）')
        busy.importing = true
        try {
          const r = await importMemoryPackage({
            root,
            zipPath,
            dryRun: parsed.body?.dryRun === true,
            // v7.5：口令只做本次请求的内存参数；失败信息绝不带口令，也不记日志。
            vaultPassphrase: typeof parsed.body?.vaultPassphrase === 'string' ? parsed.body.vaultPassphrase : '',
            scheduler: ctl.scheduler,
            flags: ctl.flags,
            state: ctl.state,
            logger
          })
          if (!r.dryRun) ctl.lastImport = { at: new Date().toISOString(), counts: r.counts }
          return send(res, 200, r)
        } catch (err) {
          return failPackage(res, err)
        } finally {
          busy.importing = false
        }
      }
      if (req.method === 'GET' && sub === '/package-status') {
        return send(res, 200, getPackageStatus())
      }
      // v7.4 保险箱恢复口令：输入 / 验证 / 换机接管全部在插件面板内完成。
      // 口令只在本次请求的内存里过一遍：不落盘、不回显、不写日志、不进审计。
      if (req.method === 'GET' && sub === '/vault') {
        return send(res, 200, { ok: true, status: vaultStatus(root) })
      }
      if (req.method === 'POST' && sub === '/vault/passphrase') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const passphrase = parsed.body?.passphrase
        const confirm = parsed.body?.confirm
        if (typeof passphrase !== 'string' || passphrase.length < 12) {
          return fail(res, 400, 'E_VAULT_PASSPHRASE', '恢复口令至少 12 个字符')
        }
        if (typeof confirm !== 'string' || confirm !== passphrase) {
          return fail(res, 400, 'E_VAULT_PASSPHRASE', '两次输入的口令不一致')
        }
        try {
          setRecoveryPassphrase(root, passphrase)
          return send(res, 200, { ok: true, status: vaultStatus(root) })
        } catch (err) {
          return fail(res, 400, 'E_VAULT_PASSPHRASE', String(err?.message || err))
        }
      }
      if (req.method === 'POST' && sub === '/vault/verify') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const passphrase = parsed.body?.passphrase
        if (typeof passphrase !== 'string' || !passphrase) return fail(res, 400, 'E_BAD_REQUEST', '请输入恢复口令')
        const st = vaultStatus(root)
        if (!st.exists) return fail(res, 404, 'E_VAULT_MISSING', '保险箱还不存在')
        if (!st.recoveryPassphrase) return fail(res, 400, 'E_VAULT_NO_PASSPHRASE', '还没有设置恢复口令')
        return send(res, 200, { ok: true, valid: verifyRecoveryPassphrase(root, passphrase) })
      }
      if (req.method === 'POST' && sub === '/vault/adopt') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const passphrase = parsed.body?.passphrase
        if (typeof passphrase !== 'string' || !passphrase) return fail(res, 400, 'E_BAD_REQUEST', '请输入恢复口令')
        try {
          adoptWithPassphrase(root, passphrase)
          return send(res, 200, { ok: true, adopted: true, status: vaultStatus(root) })
        } catch (err) {
          return fail(res, 400, 'E_VAULT_ADOPT', String(err?.message || err))
        }
      }
      if (req.method === 'POST' && sub === '/reveal') {
        const parsed = await bodyOf(req, res)
        if (!parsed) return
        const wanted = String(parsed.body.target || 'root')
        const target = ['session', 'capability', 'exports', 'backups'].includes(wanted) ? wanted : 'root'
        const p = runtimePaths(root)
        let dir = root
        if (target === 'exports') {
          dir = exportsDir()
          try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
        } else if (target === 'backups') {
          dir = backupsDir()
          try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
        } else if (target === 'session') {
          const id = String(parsed.body.id || '')
          if (!validId(id) && !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return fail(res, 400, 'E_BAD_REQUEST', 'id 不合法')
          dir = path.join(p.sessionsDir, `${safeFileName(id)}.md`)
        } else if (target === 'capability') {
          const id = String(parsed.body.id || '')
          if (!ID_RE.test(id)) return fail(res, 400, 'E_BAD_REQUEST', 'id 不合法')
          const latest = readLatestComplete(root, id)
          if (!latest) return fail(res, 404, 'E_NOT_FOUND', '能力不存在')
          dir = latest.dir
        }
        const opened = await openPath(dir)
        if (!opened.ok) {
          return fail(res, 500, 'E_OPEN_FAILED', `无法调用系统文件管理器（${opened.error}）；请手动打开：${dir}`)
        }
        return send(res, 200, { ok: true, path: dir })
      }
      return fail(res, 404, 'E_BAD_REQUEST', '未知端点')
    } catch (err) {
      logger.warn?.('[dsh-memory-spark] http error:', String(err?.message || err))
      if (!res.headersSent) return fail(res, 500, 'E_INTERNAL', '记忆区读写出错')
    }
  }

  return [{ kind: 'prefix', path: PREFIX, auth: 'anonymous', handler: handle }]
}

const NO_WEB_SERVER = '[dsh-memory-spark] webServer 不可用：UI 面板将显示 E_NO_ROUTE，其余功能不受影响'

/** 接线：webServer 缺失时只降级（不影响工具/召回/归档）。
 *
 * DSH 0.3 起 service-access 变严格：没在本插件 `inject` 里声明的服务，直接读属性会抛
 * "cannot get property 'webServer' without inject"（0.3.0-rc.1 重启后面板一进来就是
 * E_NO_ROUTE 就是这条）。所以分两步：服务已经就绪就立刻挂；没就绪就声明依赖，
 * 等 Composition 里 webServer 真正装好再挂 —— 重启不再漏路由。
 */
export function registerMemoryHttp(ctx, { root, rootRef, config = {}, logger = console, state, scheduler, sessionQuery, flags = null }) {
  const ctl = { lastRebuild: null, state, scheduler, flags, lastExport: null, lastImport: null, ctx }
  const routes = createRoutes({ root, rootRef, config, logger, ctl, sessionQuery })

  const mount = (server, owner) => {
    const bind = () => owner.effect(() => {
      const disposers = []
      for (const route of routes) {
        try {
          disposers.push(server.register(route))
          logger.info?.(`[dsh-memory-spark] http route: ${route.path}`)
        } catch (err) {
          logger.warn?.(`[dsh-memory-spark] route 注册失败 ${route.path}: ${String(err?.message || err)}`)
        }
      }
      return () => disposers.forEach((d) => { try { d() } catch { /* ignore */ } })
    })
    // 注入回调可能来自一个「已就绪」的子上下文，直接绑；否则先包一层 effect 兜住卸载。
    return typeof owner.effect === 'function' ? bind() : () => {}
  }

  const pick = (scope) => {
    let server = null
    try { server = scope?.webServer } catch { server = null } // 严格 service-access 会抛
    if (!server) { try { server = scope?.get?.('webServer') } catch { server = null } }
    return server && typeof server.register === 'function' ? server : null
  }

  // ① 服务已就绪：老路径，立刻挂（不产生额外子上下文）。
  const ready = pick(ctx)
  if (ready) return mount(ready, ctx)

  // ② 还没就绪 / 严格 service-access：声明依赖，等 webServer 出现再挂。
  if (typeof ctx.inject === 'function') {
    try {
      const dispose = ctx.inject(['webServer'], (webCtx) => {
        const server = pick(webCtx)
        if (!server) { logger.warn?.(NO_WEB_SERVER); return () => {} }
        return mount(server, webCtx)
      })
      return typeof dispose === 'function' ? dispose : () => {}
    } catch (err) {
      logger.warn?.(`[dsh-memory-spark] ctx.inject(webServer) 失败：${String(err?.message || err)}`)
    }
  }

  logger.warn?.(NO_WEB_SERVER)
  return () => {}
}

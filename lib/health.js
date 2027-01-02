/**
 * 一键体检：把「数据量 / 注入健康度 / 一致性」摊成一张能直接看的报告。
 *
 * 只读。不触发 syncIndexes（那是写操作），只报告索引是否陈旧，让用户自己决定修不修。
 *
 * 为什么要有这个：bench 那套是给开发者调参用的，用户不会跑 node 脚本。他们需要一个
 * 在对话里就能问的「我现在这套记忆健康吗」。
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

import { runtimePaths, fsHealth, fsWarnTotal } from './fs.js'
import { loadEpisodes, indexStale } from './router.js'
import { loadCapabilities } from './capability.js'
import { listKnowledgeIds, listKnowledgeHeads } from './knowledge.js'
import { loadDocIndex, semanticConfig, semanticWarmStats, modelDirOf } from './semantic.js'
import { resolveSemanticSettings } from './config.js'

/**
 * 降级链（v6.6）：把「哪个子系统正在走降级路径、为什么、还能不能自动恢复」集中成一块。
 *
 * 为什么要有：这套记忆有四五条「悄悄退回老路径」的分支（语义引擎不可用、索引没建、
 * 索引与磁盘不一致、JSONL 读不动、归档队列积压）。单看任何一块字段都看不出「所以现在
 * 到底有没有在正常工作」，用户只能猜。这里只做汇总与归因，不修也不改任何状态。
 */
function degradationReport(root, p) {
  // 「语义开没开」由运行期 config.json 决定（patch 层的 semantic 段也会兜底），
  // 所以这里走 resolveSemanticSettings 而不是只看 SEM_DEFAULTS——否则默认关的进程里
  // 永远读成 false，用户明明开了也看不见。
  const cfg = (() => { try { return resolveSemanticSettings(root, {}) } catch { return { enabled: false } } })()
  // 文件名（model.onnx / vocab.txt）是静态默认，resolveSemanticSettings 只回设置项不含它，
  // 所以另取一份 semanticConfig({}) —— 少了这一步会出现「模型明明在、却报模型文件不在」的误报。
  const files = (() => { try { return semanticConfig({}) } catch { return {} } })()
  const idx = (() => { try { return loadDocIndex(root, {}) } catch { return { count: 0, dim: 0 } } })()
  const warm = (() => { try { return semanticWarmStats() } catch { return { warm: {}, refresh: {} } } })()
  const fs = (() => { try { return fsHealth() } catch { return { degraded: false } } })()
  const modelDir = (() => { try { return modelDirOf(root, {}) } catch { return '' } })()
  const modelPresent = Boolean(files.modelFile && modelDir && existsSync(join(modelDir, files.modelFile)))
  const pending = (() => {
    try {
      const dir = p.jobsDir
      if (!dir || !existsSync(dir)) return 0
      return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).length
    } catch { return 0 }
  })()

  const notes = []
  const sem = {
    enabled: Boolean(cfg.enabled),
    modelPresent,
    docs: Number(idx.count) || 0,
    dim: Number(idx.dim) || 0,
    timeouts: Number(warm.warm?.timeouts) || 0,
    errors: Number(warm.warm?.errors) || 0,
    lastReason: warm.warm?.lastReason || ''
  }
  // 「语义默认为关」不写进 notes：它不是故障，写进去会让每次体检都多一行噪音；
  // 需要判断时看 semantic.enabled 字段即可。只报「开了但等于没开」这类真异常。
  if (sem.enabled && !modelPresent) notes.push('语义开着但模型文件不在：每次都会退回关键词，等于白开')
  else if (sem.docs === 0) notes.push('语义开着但索引里 0 条向量：还没刷新过，等于白开')
  if (sem.timeouts > 0) notes.push(`预热有 ${sem.timeouts} 次超时（最近一次：${sem.lastReason || '未记录'}），那几轮退回关键词`)
  if (sem.errors > 0) notes.push(`预热有 ${sem.errors} 次失败（最近一次：${sem.lastReason || '未记录'}）`)

  const stale = (() => { try { return Boolean(indexStale(root)) } catch { return false } })()
  if (stale) notes.push('索引与磁盘不一致：新写入的记忆要等 memory_rebuild 才会被召回')
  if (fs.degraded) notes.push('有 JSONL 读写失败被按空数据处理过：可能有记忆没读进来/没写进去')
  if (pending > 0) notes.push(`归档队列里还有 ${pending} 个任务没跑完`)

  // 语义「开了但等于没开」的两条路：模型文件不在、或索引 0 条向量。
  // 这两条在 notes 里已经报了原因，level 必须跟着升到 warn——
  // 只写 note 不升 level 会让面板显示绿灯、故障被埋在文字里。
  const semBroken = sem.enabled && (!modelPresent || sem.docs === 0)
  const warn = Boolean(fs.degraded) || semBroken
  return {
    level: warn ? 'warn' : notes.length ? 'info' : 'ok',
    semantic: sem,
    fs: { degraded: Boolean(fs.degraded), readFailures: Number(fs.readFailures) || 0, writeFailures: Number(fs.writeFailures) || 0, appendGuards: Number(fs.appendGuards) || 0, warns: (() => { try { return Number(fsWarnTotal()) || 0 } catch { return 0 } })() },
    index: { stale },
    archive: { pending },
    notes
  }
}

function readJsonl(file) {
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try { out.push(JSON.parse(t)) } catch { /* 坏行跳过，体检本身不该因为一行坏数据崩掉 */ }
  }
  return out
}

const INJECTED_MARK = /^>\s*##\s*记忆召回\s*·\s*dsh-memory-(?:spark|lite)\b/m

/* ------------------------------------------------------------------ 隐私面（S5） */

/**
 * 静态明文里真正危险的不是密钥（那类写入时就被 redactSecrets 摘掉了），
 * 而是**用户自己写进去的人事信息**：身份证号、银行卡号、手机号。
 * 这里只数不拦不改——体检的职责是让用户看见「这东西现在明文躺在盘上」。
 *
 * 绝不回显匹配到的原文：报告里只有「哪个文件、疑似哪几类、几条」，
 * 体检结果本身也可能被贴进对话或日志，回显等于又泄一次。
 */
const SENSITIVE_PATTERNS = [
  { kind: 'idCard', re: /(?<![0-9])[1-9][0-9]{5}(?:19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])[0-9]{3}[0-9Xx](?![0-9])/g },
  { kind: 'bankCard', re: /(?<![0-9])[3-6][0-9]{15,18}(?![0-9])/g },
  { kind: 'phone', re: /(?<![0-9])1[3-9][0-9]{9}(?![0-9])/g }
]

const CLOUD_SYNC_NAMES = [
  'onedrive', 'dropbox', 'google drive', 'google-drive', 'googledrive', 'icloud drive',
  'nutstore', '坚果云', 'baidunetdisk', '百度网盘', 'weiyun', '微云', 'pcloud', 'nextcloud',
  'syncthing', 'seafile', 'box sync', 'yandexdisk'
]

const PRIVACY_MAX_FILES = 400
const PRIVACY_MAX_BYTES = 12 * 1024 * 1024

/** 记忆根是否落在云同步目录里（落进去 = 自动上云，跟插件本身无关）。 */
export function cloudSyncName(p) {
  const low = String(p || '').toLowerCase()
  return CLOUD_SYNC_NAMES.find((n) => low.includes(n)) || ''
}

/** 先扫最可能藏人事信息的文件：偏好真相、知识、情节、会话摘要。 */
function privacyFiles(root) {
  const p = runtimePaths(root)
  const out = []
  const push = (f) => { if (f && existsSync(f)) out.push(f) }
  // 真相优先：raw 在就只扫 raw——派生文件是它的镜像，两份都扫会把同一条敏感内容
  // 数成两条，用户看到「3 条」会以为丢了三处。
  const raw = join(root, 'preferences.raw.jsonl')
  if (existsSync(raw)) push(raw)
  else push(p.preferencesFile)
  for (const sub of ['knowledge', 'episodes', 'index', 'capabilities']) {
    const dir = join(root, sub)
    if (!existsSync(dir)) continue
    const walk = (d, depth) => {
      if (depth > 3 || out.length >= PRIVACY_MAX_FILES) return
      let names = []
      try { names = readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of names) {
        if (out.length >= PRIVACY_MAX_FILES) return
        const full = join(d, e.name)
        if (e.isDirectory()) walk(full, depth + 1)
        else if (/\.(md|jsonl|json|txt)$/i.test(e.name)) out.push(full)
      }
    }
    walk(dir, 0)
  }
  const sessions = p.sessionsDir
  if (existsSync(sessions)) {
    let names = []
    try { names = readdirSync(sessions) } catch { names = [] }
    for (const name of names) {
      if (out.length >= PRIVACY_MAX_FILES) break
      if (name.endsWith('.md')) out.push(join(sessions, name))
    }
  }
  return out
}

/**
 * 扫一遍明文，数「疑似人事信息」。只返回计数与文件名，不回显匹配文本。
 * @returns {{sensitive:{total:number,byKind:Record<string,number>,filesHit:number,samples:Array,sampledFiles:number,sampledBytes:number,truncated:boolean},cloudSync:{hit:string}}}
 */
export function scanPrivacy(root, p = runtimePaths(root)) {
  const files = privacyFiles(root)
  const byKind = { idCard: 0, bankCard: 0, phone: 0 }
  const samples = []
  let bytes = 0
  let sampled = 0
  let truncated = false
  for (const file of files) {
    if (bytes >= PRIVACY_MAX_BYTES) { truncated = true; break }
    let text = ''
    try {
      const buf = readFileSync(file, 'utf8')
      bytes += buf.length
      text = buf
    } catch { continue }
    sampled += 1
    const kinds = []
    // 先认身份证再认银行卡：18 位身份证号本身也长得像银行卡号（首字 3~6、16~19 位），
    // 认过的先抹成等长空白，避免同一条被数成两类、把用户的恐慌翻倍。
    let rest = text
    for (const { kind, re } of SENSITIVE_PATTERNS) {
      const hits = rest.match(re)
      if (!hits || !hits.length) continue
      byKind[kind] += hits.length
      kinds.push(kind)
      rest = rest.replace(re, (m) => ' '.repeat(m.length))
    }
    if (kinds.length && samples.length < 5) {
      // 只回文件名（相对记忆根），不回掷匹配到的原文
      samples.push({ file: file.slice(root.length + 1) || file, kinds })
    }
  }
  const total = byKind.idCard + byKind.bankCard + byKind.phone
  return {
    sensitive: {
      total,
      byKind,
      sampleCount: samples.length,
      samples,
      sampledFiles: sampled,
      sampledBytes: bytes,
      truncated
    },
    cloudSync: { hit: cloudSyncName(root) }
  }
}

/** 扫 sessions/*.md，找注入块混进用户诉求的污染（归档时把注入块当成了用户内容）。 */
function findContamination(root) {
  const dir = runtimePaths(root).sessionsDir
  const hits = []
  if (!existsSync(dir)) return hits
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md')) continue
    const file = join(dir, name)
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { continue }
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (INJECTED_MARK.test(lines[i])) {
        hits.push({ file: name, line: i + 1 })
        break
      }
    }
  }
  return hits
}

function percentile(nums, p) {
  if (!nums.length) return 0
  const s = [...nums].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))
  return s[idx]
}

/**
 * @param {string} root 记忆区
 * @param {{recent?:number}} opts recent = 统计最近多少次召回（默认 200）
 */
export function healthReport(root, { recent = 200 } = {}) {
  const p = runtimePaths(root)
  const episodes = loadEpisodes(root)
  // 只数「当前有效」的偏好/习惯：被纠正后被取代的旧行（status:'superseded'）还留在派生表里
  // 作为历史记录，但不是活跃条目，不应计入体检的条目数（否则报出来的数比实际活跃数偏大）。
  const prefsAll = readJsonl(p.preferencesFile || join(root, 'preferences.jsonl'))
  const prefs = prefsAll.filter((x) => x && x.status !== 'superseded')
  const habits = prefs.filter((x) => x.kind === 'habit')
  const caps = loadCapabilities(root)
  let knIds = []
  try { knIds = listKnowledgeIds(root) || [] } catch { knIds = [] }
  // P0-2：证据链体检。knowledgeNoEvidence = active 且没有任何带 quote 的证据；
  // knowledgeLegacy = 所有未删除条目里同样没有 quote 的（自动抽取上线前抽出来的老条目）。
  let knHeads = []
  try { knHeads = listKnowledgeHeads(root) || [] } catch { knHeads = [] }
  const knAlive = knHeads.filter((r) => (r?.status || 'active') !== 'deleted')
  const hasQuote = (rec) => (rec?.evidence || []).some((e) => String(e?.quote || '').trim().length > 0)
  const knNoEvidence = knAlive.filter((r) => (r?.status || 'active') === 'active' && !hasQuote(r)).length
  const knLegacy = knAlive.filter((r) => !hasQuote(r)).length

  const calls = readJsonl(p.callAuditFile || join(root, 'audit', 'calls.jsonl'))
  const recalls = calls.filter((r) => r && r.kind === 'recall').slice(-recent)
  const chars = recalls.map((r) => Number(r.chars) || 0).filter((n) => n > 0)
  const counts = recalls.map((r) => (Array.isArray(r.hits) ? r.hits.length : Number(r.hits) || 0))
  const zero = counts.filter((n) => n === 0).length

  const recall = {
    sampled: recalls.length,
    hitRate: recalls.length ? 1 - zero / recalls.length : 0,
    zeroRate: recalls.length ? zero / recalls.length : 0,
    avgHits: counts.length ? counts.reduce((a, b) => a + b, 0) / counts.length : 0,
    avgChars: chars.length ? chars.reduce((a, b) => a + b, 0) / chars.length : 0,
    avgTokens: chars.length ? Math.round(chars.reduce((a, b) => a + b, 0) / chars.length / 4) : 0,
    p90Chars: percentile(chars, 90),
    maxChars: chars.length ? Math.max(...chars) : 0,
    // 撞天花板：字符数贴着「那次召回的实际上限」（97% 以上）。
    // 新审计行自带 cap（当时生效的 maxChars）；老行没有 cap：上限历史上是 1200，后来升到 1600，
    // 以第一条越过旧上限 1200 的召回的 ts 作为分代边界——此前按 1200、此后按 1600。
    // （旧实现用 `n >= 1164 || n >= 1552` 混判，把 1600 时代 1164~1552 的未撞顶记录也计了进去。）
    saturatedRate: (() => {
      if (!chars.length) return 0
      const EPOCH_1200 = 1200
      const EPOCH_1600 = 1600
      const RATIO = 0.97
      let epochTs = null
      for (const r of recalls) {
        if ((Number(r.chars) || 0) > EPOCH_1200) { epochTs = String(r.ts || r.at || ''); break }
      }
      const capOf = (r) => {
        const c = Number(r.cap)
        if (c > 0) return c
        const ts = String(r.ts || r.at || '')
        return epochTs && ts && ts >= epochTs ? EPOCH_1600 : EPOCH_1200
      }
      const sampled = recalls.filter((r) => (Number(r.chars) || 0) > 0)
      return sampled.length ? sampled.filter((r) => Number(r.chars) >= capOf(r) * RATIO).length / sampled.length : 0
    })()
  }

  const contaminated = findContamination(root)
  const issues = []
  if (contaminated.length) {
    issues.push({
      level: 'warn',
      code: 'contaminated-episodes',
      message: `${contaminated.length} 段归档情节的注入块混进了用户诉求（归档时把注入块当成了用户内容），会让后续召回读到自己的注入文本`,
      detail: contaminated.slice(0, 5)
    })
  }
  if (recall.sampled && recall.zeroRate > 0.2) {
    issues.push({
      level: 'info',
      code: 'high-zero-rate',
      message: `最近 ${recall.sampled} 次召回里 ${(recall.zeroRate * 100).toFixed(1)}% 一条都没命中，多为例行闲聊或记忆里确实没有`
    })
  }
  if (recall.sampled && recall.saturatedRate > 0.15) {
    issues.push({
      level: 'info',
      code: 'saturated',
      message: `${(recall.saturatedRate * 100).toFixed(1)}% 的召回撞到字符上限，说明命中条目多到放不下；bench 实测此时调大预算收益递减`,
      detail: { p90Chars: recall.p90Chars, maxChars: recall.maxChars }
    })
  }
  if (!episodes.length) {
    issues.push({ level: 'warn', code: 'no-episodes', message: '记忆库里还没有归档情节——归档任务可能没在跑' })
  }

  // 隐私面（S5）：只报不改。两件事值得让用户看见——
  // ① 记忆根落进了云同步目录（等于自动上云，跟插件本身无关）；
  // ② 明文里有疑似身份证/银行卡/手机号（这类东西 redactSecrets 认不出来）。
  let privacy = { sensitive: { total: 0, byKind: { idCard: 0, bankCard: 0, phone: 0 }, sampleCount: 0, samples: [], sampledFiles: 0, sampledBytes: 0, truncated: false }, cloudSync: { hit: '' } }
  try { privacy = scanPrivacy(root, p) } catch { /* 体检本身不该因为扫不动而崩 */ }
  if (privacy.cloudSync.hit) {
    issues.push({
      level: 'warn',
      code: 'root-in-cloud-sync',
      message: `记忆根在云同步目录里（命中「${privacy.cloudSync.hit}」）：明文会随同步上云，建议把根移出同步目录`,
      detail: { root }
    })
  }
  if (privacy.sensitive.total) {
    const k = privacy.sensitive.byKind
    issues.push({
      level: 'info',
      code: 'sensitive-plaintext',
      message: `明文里有疑似人事信息 ${privacy.sensitive.total} 条（身份证 ${k.idCard} / 银行卡 ${k.bankCard} / 手机号 ${k.phone}）。记忆是明文落盘的，这类内容写进去就等于留在盘上`,
      detail: { samples: privacy.sensitive.samples, sampledFiles: privacy.sensitive.sampledFiles, truncated: privacy.sensitive.truncated }
    })
  }

  // 索引陈旧：只报告，不修（修是写操作，该由用户在需要时决定）。
  // 用 router 的权威指纹判据（raw/derived 摘要 + 行数 + 字节），不再比 sessions 目录 mtime：
  // 会话内容更新不会改目录 mtime，旧的启发式会漏报；指纹缺失时 router 内部回退 mtime。
  let stale = false
  try { stale = Boolean(indexStale(root)) } catch { stale = false }

  const degradations = degradationReport(root, p)
  if (degradations.level === 'warn') {
    issues.push({
      level: 'warn',
      code: 'degraded',
      message: degradations.notes.join('；') || '有子系统在走降级路径',
      detail: { semantic: degradations.semantic, fs: degradations.fs, index: degradations.index, archive: degradations.archive }
    })
  }

  return {
    counts: {
      episodes: episodes.length,
      prefs: prefs.length - habits.length,
      habits: habits.length,
      caps: caps.length,
      // v1.5.4：只数未删除的知识（与 knNoEvidence/knLegacy 同口径）。旧实现用 listKnowledgeIds()
      // 直接数目录，软删除（status:'deleted'）的条目仍留在磁盘上会被算进去，导致体检报的条数比索引多。
      kn: knAlive.length,
      knowledgeNoEvidence: knNoEvidence,
      knowledgeLegacy: knLegacy
    },
    recall,
    integrity: { contaminated: contaminated.length, contaminatedSamples: contaminated.slice(0, 5), indexStale: stale },
    degradations,
    privacy,
    issues,
    ok: issues.every((i) => i.level !== 'warn')
  }
}

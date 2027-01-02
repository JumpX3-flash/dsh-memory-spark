/**
 * 运行时开关（t14）：~/.dsh/memory/config.json，只放用户可见的运行时设置，不写进 session 日志。
 *
 * 纪律：
 *   1) 缺省/缺失/损坏 = 默认开启（fail-open）——记忆层坏掉不能反向"惩罚"用户；
 *   2) 写入原子：tmp 文件 + rename（同目录，Windows 上 rename 覆盖同分区文件是原子的）；
 *   3) 只接受白名单字段（enabled:boolean / debug:boolean），避免把任意 JSON 写进记忆区；
 *   4) 读取不缓存：文件只有几十字节，每次 pre-step / 归档钩子读一次换取"改完立即生效"。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fsWarn } from './fs.js'

export const CONFIG_FILE = 'config.json'

/** 允许通过 API/工具改写的字段（其余一律丢弃，避免把任意 JSON 写进记忆区）。 */
export const CONFIG_KEYS = Object.freeze([
  'enabled', 'debug', 'capability', 'busyInterject', 'knowledge', 'archive', 'distill',
  // t26（F9 遗忘策略）：四个顶层标量键，POST /config 可改；非法值回落默认并走 fsWarn 留痕
  'forgettingEnabled', 'decayAfterDays', 'decayFactor', 'archiveAfterDays',
  // t31（F10 版本卫生）：知识版本保留上限（超出只归档不删盘），POST /config 可改
  'knowledgeMaxVersions'
])

/** v3.2 §4：价值门控白名单键（archive.*）。 */
export const VALUE_GATE_KEYS = Object.freeze([
  'valueGate', 'valueMinScore', 'valueMinUserChars', 'valueMinAssistantChars',
  'valueMinTurns', 'valueMinToolCalls', 'valueSocialMaxChars', 'valueGateLlm', 'valueAuditPass'
])

/**
 * t14 §4.5：回收站归档七键（archive.*）。与 valueGate 同住 archive 对象，
 * 但独立成组——valueGate 管"要不要记住"，trash 管"删了能不能救回来"，混在一起会让校验互相牵连。
 * t13：补登记 archiveSkipDelegation（archive.js 的子代理归档闸，默认 true）——
 * 它此前只有 resolveArchiveSkipDelegation 在读，不在任何白名单里，于是
 * POST /config {archive:{archiveSkipDelegation:false}} 会被静默丢弃（既没校验也没写盘）。
 */
export const ARCHIVE_TRASH_BOOLEAN_KEYS = Object.freeze(['trashArchive', 'trashWatch', 'trashSkipDelegation', 'archiveSkipDelegation'])

/** lo, hi, default；与 VALUE_GATE_RANGES 同格式（写入时 clamp，不留越界值）。 */
export const ARCHIVE_TRASH_RANGES = Object.freeze({
  trashScanIntervalMs: [0, 86400000, 600000], // 0 = 关闭周期扫描（合法值，不是"未设置"）
  trashMaxEntriesPerScan: [1, 10000, 20],
  trashDailyMax: [1, 1000, 50],
  trashMaxLogBytes: [1048576, 1073741824, 67108864]
})

export const ARCHIVE_TRASH_KEYS = Object.freeze([
  ...ARCHIVE_TRASH_BOOLEAN_KEYS, ...Object.keys(ARCHIVE_TRASH_RANGES)
])

/** 八键默认值（t15+ 的读写都从这里取，避免默认值散落到各调用点；t13 补 archiveSkipDelegation）。 */
export const ARCHIVE_TRASH_DEFAULTS = Object.freeze({
  trashArchive: true,
  trashWatch: true,
  trashScanIntervalMs: 600000,
  trashMaxEntriesPerScan: 20,
  trashDailyMax: 50,
  trashMaxLogBytes: 67108864,
  trashSkipDelegation: true,
  archiveSkipDelegation: true
})

const VALUE_GATE_RANGES = Object.freeze({
  valueMinScore: [0, 6, 2],
  valueMinUserChars: [0, 200, 8],
  valueMinAssistantChars: [0, 1000, 120],
  valueMinTurns: [0, 20, 2],
  valueMinToolCalls: [0, 10, 1],
  valueSocialMaxChars: [0, 200, 40]
})

/**
 * t26（F9 遗忘策略）四键：用进废退。
 *   forgettingEnabled 开关；decayAfterDays 90 天未用降权；decayFactor 0.5 降权系数；archiveAfterDays 180 天归档。
 * 与 trash.* 的差别：这里越界/非法一律**回落默认**（用户拍板的规则），不做 clamp ——
 * clamp 会把「decayAfterDays: 0」这种明显误写掰成 1 天，反而更像用户本意，是更危险的静默。
 */
export const FORGETTING_DEFAULTS = Object.freeze({
  forgettingEnabled: true,
  decayAfterDays: 90,
  decayFactor: 0.5,
  archiveAfterDays: 180
})

/** lo, hi, default；decayAfterDays / archiveAfterDays 取整；decayFactor 保留小数。 */
export const FORGETTING_RANGES = Object.freeze({
  decayAfterDays: [1, 3650, 90],
  decayFactor: [0.05, 1, 0.5],
  archiveAfterDays: [1, 3650, 180]
})

/**
 * t31（F10）：知识版本保留上限 [lo, hi, default]。
 * 超出上限的版本**只归档不删盘**（rename 到 versions/.archived-versions/），
 * 所以「上限」是「留在 versions/ 里能被 listVersions 看到」的条数，不是「磁盘上还剩几条」。
 */
export const KNOWLEDGE_MAX_VERSIONS_RANGE = Object.freeze([3, 5000, 50])

/**
 * v1.5.15：LLM 精炼层（混合方案）的设置。
 *   enabled 总开关；summarize 情节摘要精炼；skills 技能复核/命名；
 *   model 空=用 agentDefaultModel；timeoutMs/maxTokens 单次调用预算；minChars 少于该字符数不调模型。
 */
export const DISTILL_DEFAULTS = Object.freeze({
  enabled: true,
  summarize: true,
  skills: true,
  model: '',
  timeoutMs: 60000,
  maxTokens: 1600,
  minChars: 120
})

export const DISTILL_RANGES = Object.freeze({
  timeoutMs: [5000, 180000, 60000],
  maxTokens: [200, 8000, 1600],
  minChars: [0, 2000, 120]
})

export function configPath(root) {
  return path.join(root, CONFIG_FILE)
}

/**
 * t13（P1-4）：把 config.json 里「形状不对」的字段就地修掉，而不是原样透传。
 *
 * 背景（实测）：writeRuntimeConfig 用 `{...prev, ...allowed}` 合并，而 readRuntimeConfig 会把
 * 文件里的 null/数组/标量原样返回。于是只要配置被外部工具写坏一次：
 *   {"knowledge":null}  → 下一次 POST /config 只改 archive 时，prev 带着 knowledge:null 被写回，
 *   knowledge 永远变回 null，直到有人手删 config.json。
 * 这里只做「类型回落」、不猜用户意图，并把被改掉的键回报给上层（repaired）。
 *
 * @returns {{config:object, repaired:string[]}}
 */
export function sanitizeRuntimeConfig(input) {
  const repaired = []
  const obj = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {}
  // 标量开关：非布尔一律丢弃（调用方用 `!== false` 判真，丢弃即回落缺省 true）
  for (const key of ['enabled', 'debug', 'capability', 'busyInterject', 'forgettingEnabled']) {
    if (key in obj && typeof obj[key] !== 'boolean') {
      delete obj[key]
      repaired.push(key)
    }
  }
  // t26：遗忘策略的三个数值键，非数字一律丢弃（回落缺省，不留 NaN 给下游）
  for (const key of Object.keys(FORGETTING_RANGES)) {
    if (!(key in obj)) continue
    if (!Number.isFinite(Number(obj[key]))) {
      delete obj[key]
      repaired.push(key)
    }
  }
  // t31 / t35（F11-R2）：knowledgeMaxVersions 分两类处理，别把它们合并：
  //   垃圾值（非数字、null、空串、布尔）→ 丢弃并记 repaired，读侧回落缺省；
  //   越界值（例如手写 2 / 99999）→ 保留，读侧**夹紧**到 [3,5000]（夹紧，不回落——写 2 的人要的是"少留几版"）。
  if ('knowledgeMaxVersions' in obj) {
    const raw = obj.knowledgeMaxVersions
    const numish = (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')) && Number.isFinite(Number(raw))
    if (!numish) {
      delete obj.knowledgeMaxVersions
      repaired.push('knowledgeMaxVersions')
    }
  }
  // 嵌套对象：null / 数组 / 标量一律丢掉整个键，避免它作为 prev 被下次写入带回去
  for (const key of ['knowledge', 'archive', 'savings', 'semantic', 'rerank', 'distill']) {
    if (!(key in obj)) continue
    const v = obj[key]
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      delete obj[key]
      repaired.push(key)
    }
  }
  return { config: obj, repaired }
}

/** 原样读盘上的 config.json（不做任何修复）；缺失/坏 JSON/非对象一律返回 null。 */
function readRuntimeConfigRaw(root) {
  try {
    // 去掉 BOM：用记事本/PowerShell 5.1 保存过的 JSON 会带 \uFEFF，
    // 不清掉就会 JSON.parse 失败 → 整份配置被静默当成缺省（用户改的设置像没生效）。
    const obj = JSON.parse(readFileSync(configPath(root), 'utf8').replace(/^\uFEFF/, ''))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    return obj
  } catch {
    return null
  }
}

/** 读运行时配置；任何异常都回落 {enabled:true}（fail-open）。 */
export function readRuntimeConfig(root) {
  const raw = readRuntimeConfigRaw(root)
  if (!raw) return { enabled: true }
  // t13：形状不对的键在读取侧就修干净，读到的配置不再带 null/数组
  const { config } = sanitizeRuntimeConfig(raw)
  return { ...config, enabled: config.enabled !== false }
}

/** 自动记忆（召回 + 归档学习）是否开启。 */
export function isAutoEnabled(root) {
  return readRuntimeConfig(root).enabled !== false
}

/** 归档学习是否开启：插件级 config.archive.enabled 与运行时开关都要开。 */
export function isArchiveEnabled(root, config = {}) {
  if (config?.archive?.enabled === false) return false
  return isAutoEnabled(root)
}

/** v2：归档时是否抽取能力（缺省开；false 只停新抽取，已有能力仍可检索）。 */
export function isCapabilityEnabled(root) {
  return readRuntimeConfig(root).capability !== false
}

/** v2.1：是否允许忙碌插话二次召回（缺省开；false 回到「每轮只首步注入」）。 */
export function isBusyInterjectEnabled(root) {
  return readRuntimeConfig(root).busyInterject !== false
}

/**
 * v3.2 §4：价值门控设置。
 * 优先级：config.json 的 archive.*（用户/UI 改）> 插件 Config.archive > 规格缺省。
 * fail-open：非法值回落缺省，不抛错；阈值原样保留（Q21：默认 2/8/120/2/1/40 不得擅改）。
 */
export function resolveValueGateSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root)?.archive
  const cfg = pluginConfig?.archive || {}
  const pick = (key, fallback) => {
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? fallback : cv
  }
  const bool = (key, fallback) => {
    const v = pick(key, fallback)
    return v === false ? false : (v === true ? true : Boolean(fallback))
  }
  const num = (key) => {
    const [lo, hi, fallback] = VALUE_GATE_RANGES[key]
    const n = Number(pick(key, fallback))
    if (!Number.isFinite(n)) return fallback
    return Math.min(hi, Math.max(lo, Math.round(n)))
  }
  return {
    valueGate: bool('valueGate', true),
    valueMinScore: num('valueMinScore'),
    valueMinUserChars: num('valueMinUserChars'),
    valueMinAssistantChars: num('valueMinAssistantChars'),
    valueMinTurns: num('valueMinTurns'),
    valueMinToolCalls: num('valueMinToolCalls'),
    valueSocialMaxChars: num('valueSocialMaxChars'),
    valueGateLlm: bool('valueGateLlm', false),
    valueAuditPass: bool('valueAuditPass', true)
  }
}

/**
 * v5：语义增补（本地 embedding）的缺省值与合法区间。
 * 缺省**关**——没装 onnxruntime-node / 没放模型文件的机器上，开了也只是静默退回词法。
 */
export const SEMANTIC_DEFAULTS = Object.freeze({
  enabled: false,
  minCos: 0.52,
  // 2026-12-19：纯语义放行（无词法证据）的独立门槛，必须比 minCos 严（见 lib/semantic.js 注释）
  admitMinCos: 0.62,
  boost: 2,
  textChars: 480,
  maxLen: 512,
  // v6.1（T1.5）：语义放行（只补情节、只填空位）
  admit: true,
  admitMax: 0,
  // P0-1（2026-12-17）：语义独立召回臂 + RRF 融合（详见 lib/semantic.js 的 SEM_DEFAULTS）
  arm: 'rrf',
  armPool: 12,
  armAdmitMax: 0,
  // P0-1b：加权 RRF 的语义项权重（lexW 固定 1）→ fused = 1/(k+lexRank) + w/(k+semRank)
  armSemWeight: 0.5,
  armRrfK: 60,
  armKinds: 'ep,kn',
  // P0-3（2026-12-17）：要点臂（第三路 RRF，缺省 0 = 关）
  //   fused = 1/(k+lexRank) + armSemWeight/(k+semRank) + armKeyWeight/(k+keyRank)
  armKeyWeight: 0,
  armKeyPool: 12,
  // 注入预算（2026-12-17）：0 = 不限（老行为）；1200/20000 是老行为的「加保险」而非缩短
  warmBudgetMs: 1200,
  refreshBudgetMs: 20000,
  threads: 2,
  maxDocs: 2000
})

export const SEMANTIC_RANGES = Object.freeze({
  minCos: [0, 0.95],
  admitMinCos: [0, 0.95],
  boost: [0, 10],
  textChars: [80, 2000],
  maxLen: [16, 512],
  admitMax: [0, 5],
  armPool: [0, 64],
  armAdmitMax: [0, 10],
  armSemWeight: [0, 5],
  armRrfK: [1, 1000],
  armKeyWeight: [0, 5],
  armKeyPool: [0, 64],
  warmBudgetMs: [0, 600000],
  refreshBudgetMs: [0, 3600000],
  threads: [1, 8],
  maxDocs: [1, 20000]
})

/**
 * 语义增补的有效设置（运行期 config.json 的 `semantic` 段优先，其次插件 Config.semantic）。
 * 数字键一律夹紧到区间——手改坏值不会变成越界行为（minCos 写 5 → 0.95，而不是「永不命中」）。
 */
export function resolveSemanticSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root)?.semantic
  const cfg = pluginConfig?.semantic || {}
  const pick = (key, fallback) => {
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? fallback : cv
  }
  const out = { enabled: pick('enabled', SEMANTIC_DEFAULTS.enabled) === true }
  out.admit = pick('admit', SEMANTIC_DEFAULTS.admit) !== false
  // 字符串键不进数值区间循环：arm 认三值 ['off','floor','floor-min']，名单外的值一律回落 'rrf'；
  // floor / floor-min 是 promote-only 档（保持词法名次，语义/要点只做垫底与名次下限，见 router.js fuse），
  // floor-min 为名次下限的对照档，只在对账/证据口径里选，默认路径不选它；armKinds 原样透传。
  const armRaw = String(pick('arm', SEMANTIC_DEFAULTS.arm)).toLowerCase()
  out.arm = ['off', 'floor', 'floor-min'].includes(armRaw) ? armRaw : 'rrf'
  out.armKinds = String(pick('armKinds', SEMANTIC_DEFAULTS.armKinds) || '').trim() || SEMANTIC_DEFAULTS.armKinds
  for (const key of Object.keys(SEMANTIC_RANGES)) {
    const [lo, hi] = SEMANTIC_RANGES[key]
    const n = Number(pick(key, SEMANTIC_DEFAULTS[key]))
    const safe = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : SEMANTIC_DEFAULTS[key]
    // 浮点键保留小数：minCos / armSemWeight / armKeyWeight 四舍五入会直接把 0.5 变成 1（等权）
    out[key] = key === 'minCos' || key === 'admitMinCos' || key === 'armSemWeight' || key === 'armKeyWeight' ? safe : Math.round(safe)
  }
  return out
}

/** 价值门控是否开启（运行期开关优先；插件 Config.archive.enabled 关闭时整个归档都不跑，此处只管门控）。 */
export function isValueGateEnabled(root, config = {}) {
  return resolveValueGateSettings(root, config).valueGate
}

/**
 * v6.2 §A：空闲结晶设置。
 * 归档是宿主事件（会话被归档才结晶），长期活跃的会话可能几天都不归档；
 * 这里的闸给「会话静默 idleMinutes 分钟且期间有新消息」补一份 draft 情节，
 * 归档时原地升级成终稿（同 sessionId 同一行，不重复记忆）。
 * 键住在 archive 命名空间：{ "archive": { "idleDigest": true, "idleMinutes": 15 } }
 */
export const IDLE_DIGEST_DEFAULTS = Object.freeze({ idleDigest: true, idleMinutes: 15 })

export function resolveIdleDigestSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root)?.archive
  const cfg = pluginConfig?.archive || {}
  const pick = (key) => {
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? undefined : cv
  }
  const enabled = pick('idleDigest') !== false
  const n = Number(pick('idleMinutes'))
  const idleMinutes = Number.isFinite(n)
    ? Math.min(240, Math.max(5, Math.round(n)))
    : IDLE_DIGEST_DEFAULTS.idleMinutes
  return { enabled, idleMinutes }
}

/**
 * t14 §4.5：回收站七键的有效值（运行期 config.json 优先，其次插件 Config.archive，最后默认值）。
 * 数字键一律 clamp 到区间——用户手改坏的值不会变成越界行为（例如 period=1ms 打爆磁盘）。
 */
export function resolveTrashSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root)?.archive
  const cfg = pluginConfig?.archive || {}
  const pick = (key) => {
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? undefined : cv
  }
  const bool = (key) => {
    const v = pick(key)
    return v === false ? false : (v === true ? true : ARCHIVE_TRASH_DEFAULTS[key])
  }
  const num = (key) => {
    const [lo, hi, fallback] = ARCHIVE_TRASH_RANGES[key]
    const n = Number(pick(key))
    if (!Number.isFinite(n)) return fallback
    return Math.min(hi, Math.max(lo, Math.round(n)))
  }
  return {
    trashArchive: bool('trashArchive'),
    trashWatch: bool('trashWatch'),
    trashScanIntervalMs: num('trashScanIntervalMs'),
    trashMaxEntriesPerScan: num('trashMaxEntriesPerScan'),
    trashDailyMax: num('trashDailyMax'),
    trashMaxLogBytes: num('trashMaxLogBytes'),
    trashSkipDelegation: bool('trashSkipDelegation'),
    // t13：与 archive.js 的 resolveArchiveSkipDelegation 读同一个 archive.* 键，默认 true
    archiveSkipDelegation: bool('archiveSkipDelegation')
  }
}

/**
 * t20：节省统计设置。优先级 config.json 的 savings.* > 插件 Config.savings > 缺省。
 * 注意 savings.cnyPerMTokens 是既有键（usage.js/ stats.js 在用），默认值必须保留 4，
 * 不能被这里的默认对象覆盖成 undefined。
 */
export const SAVINGS_DEFAULTS = Object.freeze({ enabled: true, intervalMinutes: 30, cnyPerMTokens: 4 })

export function resolveSavingsSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root)?.savings
  const cfg = pluginConfig?.savings || {}
  const pick = (key) => {
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? undefined : cv
  }
  const enabled = pick('enabled') !== false
  const n = Number(pick('intervalMinutes'))
  const intervalMinutes = Number.isFinite(n) ? Math.min(1440, Math.max(1, Math.round(n))) : SAVINGS_DEFAULTS.intervalMinutes
  const rate = Number(pick('cnyPerMTokens'))
  const cnyPerMTokens = Number.isFinite(rate) && rate > 0 ? rate : SAVINGS_DEFAULTS.cnyPerMTokens
  return { enabled, intervalMinutes, cnyPerMTokens }
}

/**
 * v3.1 §2.3/§7：自动知识提取设置。
 * 优先级：config.json 的 knowledge.*（用户/UI 改）> 插件 Config.knowledge > 规格缺省。
 * fail-open：任何非法值回落缺省，不抛错。
 */
export function resolveKnowledgeSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root)?.knowledge
  const cfg = pluginConfig?.knowledge || {}
  const pick = (key, fallback) => {
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? fallback : cv
  }
  const autoExtract = pick('autoExtract', true) !== false
  const mode = String(pick('autoActivate', 'high'))
  const autoActivate = mode === 'draft' ? 'draft' : 'high'
  const clampConf = (v, lo = 0.70, hi = 0.95, fallback = 0.8) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return fallback
    return Math.min(hi, Math.max(lo, n))
  }
  return {
    autoExtract,
    autoActivate,
    autoActivateMinConfidence: clampConf(pick('autoActivateMinConfidence', 0.8)),
    autoMinConfidence: Math.min(0.95, Math.max(0.3, Number(pick('autoMinConfidence', 0.6)) || 0.6)),
    maxInputChars: Math.max(1000, Number(pick('autoMaxInputChars', 8000)) || 8000),
    // t27：800 会被推理型模型的思考段吃光（reason='empty'）；v1.5.3 实机重抽证明 2400 仍会被
    // deepseek-flash 截断（实测一条用 2736 token 才完成）→ 缺省抬到 8000，截断单独出码 truncated
    maxOutputTokens: Math.max(100, Number(pick('autoMaxTokens', 8000)) || 8000),
    maxSessionsPerDay: Math.max(1, Number(pick('autoSessionsPerDay', 20)) || 20),
    autoModel: String(pick('autoModel', '') || ''),
    autoRetryFailedOnce: pick('autoRetryFailedOnce', true) !== false,
    replayExtract: pick('replayExtract', false) === true
  }
}

/**
 * v1.5.15：LLM 精炼层设置。优先级：config.json 的 distill.* > 插件 Config.distill > 缺省。
 * fail-open：非法值回落缺省，不抛错。
 */
export function resolveDistillSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root)?.distill
  const cfg = pluginConfig?.distill || {}
  const pick = (key, fallback) => {
    const rt = runtime && typeof runtime === 'object' ? runtime[key] : undefined
    if (rt !== undefined && rt !== null) return rt
    const cv = cfg[key]
    return cv === undefined || cv === null ? fallback : cv
  }
  const num = (key) => {
    const [lo, hi, fallback] = DISTILL_RANGES[key]
    const n = Number(pick(key, fallback))
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback
  }
  return {
    enabled: pick('enabled', DISTILL_DEFAULTS.enabled) !== false,
    summarize: pick('summarize', DISTILL_DEFAULTS.summarize) !== false,
    skills: pick('skills', DISTILL_DEFAULTS.skills) !== false,
    model: String(pick('model', DISTILL_DEFAULTS.model) || ''),
    timeoutMs: num('timeoutMs'),
    maxTokens: num('maxTokens'),
    minChars: num('minChars')
  }
}

/**
 * t26（F9 遗忘策略）：四键的有效值。
 * 优先级：config.json（顶层键，用户/UI 改）> 插件 Config > 规格缺省。
 * 非法值（类型不对 / 越界 / 衰减窗口不小于归档窗口）一律**回落缺省并走 fsWarn 留痕**——
 * 「静默改口径」正是这轮要消灭的东西：结果可用，但日志里一定留下过一条。
 */
/**
 * t31（F10）/ t35（F11-R2）：知识版本保留上限（默认 50）。config.json 顶层 knowledgeMaxVersions
 * 优先，其次插件配置。两类坏值分开处理，**不合并**：
 *   - 越界值（2 / 99999）→ **夹紧**到 [3,5000] 并走 fsWarn 留痕。手写 2 的人要的是「少留几版」，
 *     回落到 50 等于告诉他上限不存在；夹到 3 至少让意图生效。
 *   - 垃圾值（非数字、null、空串、布尔）→ 回落默认（sanitizeRuntimeConfig 已把它从 config.json 里摘掉并记 repaired）。
 * API 写入路径（writeRuntimeConfig）对越界同样是夹紧；只有类型不对才 E_BAD_REQUEST。
 */
export function resolveKnowledgeMaxVersions(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root) || {}
  const cfgp = pluginConfig && typeof pluginConfig === 'object' ? pluginConfig : {}
  const [lo, hi, fallback] = KNOWLEDGE_MAX_VERSIONS_RANGE
  const raw = runtime.knowledgeMaxVersions !== undefined && runtime.knowledgeMaxVersions !== null
    ? runtime.knowledgeMaxVersions
    : cfgp.knowledgeMaxVersions
  if (raw === undefined || raw === null) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) {
    try { fsWarn('config-knowledge', configPath(root), `knowledgeMaxVersions=${JSON.stringify(raw)} 不是数字，回落默认 ${fallback}`) } catch { /* 留痕失败不影响读数 */ }
    return fallback
  }
  const rounded = Math.round(n)
  const clamped = Math.min(hi, Math.max(lo, rounded))
  if (clamped !== rounded) {
    try { fsWarn('config-knowledge', configPath(root), `knowledgeMaxVersions=${rounded} 越界 [${lo}, ${hi}]，夹紧到 ${clamped}`) } catch { /* 留痕失败不影响读数 */ }
  }
  return clamped
}

export function resolveForgettingSettings(root, pluginConfig = {}) {
  const runtime = readRuntimeConfig(root) || {}
  const cfg = pluginConfig && typeof pluginConfig === 'object' ? pluginConfig : {}
  const pick = (key) => {
    const rt = runtime[key]
    if (rt !== undefined && rt !== null) return { value: rt, from: 'config.json' }
    const cv = cfg[key]
    if (cv !== undefined && cv !== null) return { value: cv, from: 'plugin' }
    return { value: undefined, from: 'default' }
  }
  const warn = (key, raw, fallback, why) => {
    try {
      fsWarn('config-forgetting', configPath(root), `${key}=${JSON.stringify(raw)} ${why}，回落默认 ${JSON.stringify(fallback)}`)
    } catch { /* 留痕失败不影响读数 */ }
  }
  const bool = (key) => {
    const { value, from } = pick(key)
    if (from === 'default') return FORGETTING_DEFAULTS[key]
    if (typeof value === 'boolean') return value
    warn(key, value, FORGETTING_DEFAULTS[key], '不是布尔值')
    return FORGETTING_DEFAULTS[key]
  }
  const num = (key) => {
    const [lo, hi, fallback] = FORGETTING_RANGES[key]
    const { value, from } = pick(key)
    if (from === 'default') return fallback
    const n = Number(value)
    if (!Number.isFinite(n) || n < lo || n > hi) {
      warn(key, value, fallback, `不是 [${lo}, ${hi}] 区间内的数字`)
      return fallback
    }
    return key === 'decayFactor' ? n : Math.round(n)
  }
  const out = {
    forgettingEnabled: bool('forgettingEnabled'),
    decayAfterDays: num('decayAfterDays'),
    decayFactor: num('decayFactor'),
    archiveAfterDays: num('archiveAfterDays')
  }
  // 组合校验：衰减窗口必须早于归档窗口，否则「一次都没降过权，直接归档」。两个一起回落默认并留痕。
  if (out.decayAfterDays >= out.archiveAfterDays) {
    try {
      fsWarn('config-forgetting', configPath(root), `decayAfterDays(${out.decayAfterDays}) >= archiveAfterDays(${out.archiveAfterDays})，两者回落默认`)
    } catch { /* ignore */ }
    out.decayAfterDays = FORGETTING_DEFAULTS.decayAfterDays
    out.archiveAfterDays = FORGETTING_DEFAULTS.archiveAfterDays
  }
  return out
}

/**
 * 原子写入：合并现有配置后落盘。
 * @returns {{ok:true, config:object} | {ok:false, code:string, message:string}}
 */
export function writeRuntimeConfig(root, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'E_BAD_REQUEST', message: '配置必须是对象' }
  }
  if ('enabled' in patch && typeof patch.enabled !== 'boolean') {
    return { ok: false, code: 'E_BAD_REQUEST', message: 'enabled 必须是布尔值' }
  }
  if ('debug' in patch && typeof patch.debug !== 'boolean') {
    return { ok: false, code: 'E_BAD_REQUEST', message: 'debug 必须是布尔值' }
  }
  // t26（F9）：遗忘策略四键的写入校验——写错类型要拒绝，不能静默吞成默认值
  if ('forgettingEnabled' in patch && typeof patch.forgettingEnabled !== 'boolean') {
    return { ok: false, code: 'E_BAD_REQUEST', message: 'forgettingEnabled 必须是布尔值' }
  }
  for (const key of Object.keys(FORGETTING_RANGES)) {
    if (key in patch && !Number.isFinite(Number(patch[key]))) {
      return { ok: false, code: 'E_BAD_REQUEST', message: `${key} 必须是数字` }
    }
  }
  // v3.1 §5.7/§7：POST /config {knowledge:{autoExtract,autoActivate,...}} 白名单校验
  if ('knowledge' in patch) {
    const kn = patch.knowledge
    if (!kn || typeof kn !== 'object' || Array.isArray(kn)) {
      return { ok: false, code: 'E_BAD_REQUEST', message: 'knowledge 必须是对象' }
    }
    if ('autoExtract' in kn && typeof kn.autoExtract !== 'boolean') {
      return { ok: false, code: 'E_BAD_REQUEST', message: 'knowledge.autoExtract 必须是布尔值' }
    }
    if ('autoActivate' in kn && !['high', 'draft'].includes(kn.autoActivate)) {
      return { ok: false, code: 'E_BAD_REQUEST', message: "knowledge.autoActivate 只能是 'high' 或 'draft'" }
    }
    if ('autoActivateMinConfidence' in kn) {
      const n = Number(kn.autoActivateMinConfidence)
      if (!Number.isFinite(n)) return { ok: false, code: 'E_BAD_REQUEST', message: 'knowledge.autoActivateMinConfidence 必须是数字' }
    }
  }
  // v3.2 §4：POST /config {archive:{valueGate,...}} 白名单校验
  if ('archive' in patch) {
    const ar = patch.archive
    if (!ar || typeof ar !== 'object' || Array.isArray(ar)) {
      return { ok: false, code: 'E_BAD_REQUEST', message: 'archive 必须是对象' }
    }
    for (const key of ['valueGate', 'valueGateLlm', 'valueAuditPass']) {
      if (key in ar && typeof ar[key] !== 'boolean') {
        return { ok: false, code: 'E_BAD_REQUEST', message: `archive.${key} 必须是布尔值` }
      }
    }
    for (const key of Object.keys(VALUE_GATE_RANGES)) {
      if (key in ar && !Number.isFinite(Number(ar[key]))) {
        return { ok: false, code: 'E_BAD_REQUEST', message: `archive.${key} 必须是数字` }
      }
    }
    // t14 §4.5：回收站七键同类校验（布尔 3 个、数字 4 个）——写错类型要拒绝，不能静默吞成默认值
    for (const key of ARCHIVE_TRASH_BOOLEAN_KEYS) {
      if (key in ar && typeof ar[key] !== 'boolean') {
        return { ok: false, code: 'E_BAD_REQUEST', message: `archive.${key} 必须是布尔值` }
      }
    }
    for (const key of Object.keys(ARCHIVE_TRASH_RANGES)) {
      if (key in ar && !Number.isFinite(Number(ar[key]))) {
        return { ok: false, code: 'E_BAD_REQUEST', message: `archive.${key} 必须是数字` }
      }
    }
  }
  // v1.5.15：POST /config {distill:{...}} 校验
  if ('distill' in patch) {
    const di = patch.distill
    if (!di || typeof di !== 'object' || Array.isArray(di)) {
      return { ok: false, code: 'E_BAD_REQUEST', message: 'distill 必须是对象' }
    }
    for (const key of ['enabled', 'summarize', 'skills']) {
      if (key in di && typeof di[key] !== 'boolean') {
        return { ok: false, code: 'E_BAD_REQUEST', message: `distill.${key} 必须是布尔值` }
      }
    }
    for (const key of ['timeoutMs', 'maxTokens', 'minChars']) {
      if (key in di && !Number.isFinite(Number(di[key]))) {
        return { ok: false, code: 'E_BAD_REQUEST', message: `distill.${key} 必须是数字` }
      }
    }
    if ('model' in di && typeof di.model !== 'string') {
      return { ok: false, code: 'E_BAD_REQUEST', message: 'distill.model 必须是字符串' }
    }
  }
  // t31（F10）/ t37（F11R3-R1）：knowledgeMaxVersions 写入校验。
  // null/undefined = 显式「恢复默认」（删键），与「垃圾值」严格区分：
  //   - 以前用 Number.isFinite(Number(v)) 判，null/''/true/false 都会被放行并夹到最小 keep=3，
  //     用户想恢复默认反而触发最激进归档；文件侧同样值却回落 50，两条路径行为不一致。
  //   - 现在：非 number 一律 E_BAD_REQUEST；null/undefined 走删键分支。
  const knMaxReset = 'knowledgeMaxVersions' in patch
    && (patch.knowledgeMaxVersions === null || patch.knowledgeMaxVersions === undefined)
  if ('knowledgeMaxVersions' in patch && !knMaxReset
      && (typeof patch.knowledgeMaxVersions !== 'number' || !Number.isFinite(patch.knowledgeMaxVersions))) {
    return { ok: false, code: 'E_BAD_REQUEST', message: 'knowledgeMaxVersions 必须是数字（null 表示恢复默认）' }
  }
  try {
    const allowed = {}
    for (const key of CONFIG_KEYS) {
      if (key in patch) allowed[key] = patch[key]
    }
    // t13（P1-4）：prev 先过 sanitize，坏字段不会借着本次写入被带回去（自愈点）
    const { config: prevRaw, repaired } = sanitizeRuntimeConfig(readRuntimeConfigRaw(root) || {})
    const prev = { ...prevRaw, enabled: prevRaw.enabled !== false }
    const next = { ...prev, ...allowed }
    if (allowed.knowledge) {
      const merged = { ...(prev.knowledge && typeof prev.knowledge === 'object' ? prev.knowledge : {}) }
      for (const [k, v] of Object.entries(allowed.knowledge)) {
        if (['autoExtract', 'autoActivate', 'autoActivateMinConfidence', 'autoMinConfidence'].includes(k)) merged[k] = v
      }
      if (Number.isFinite(Number(merged.autoActivateMinConfidence))) {
        merged.autoActivateMinConfidence = Math.min(0.95, Math.max(0.70, Number(merged.autoActivateMinConfidence)))
      }
      next.knowledge = merged
    }
    if (allowed.archive) {
      const merged = { ...(prev.archive && typeof prev.archive === 'object' ? prev.archive : {}) }
      for (const key of [...VALUE_GATE_KEYS, ...ARCHIVE_TRASH_KEYS]) {
        if (!(key in allowed.archive)) continue
        const v = allowed.archive[key]
        if (key in VALUE_GATE_RANGES) {
          const [lo, hi] = VALUE_GATE_RANGES[key]
          merged[key] = Math.min(hi, Math.max(lo, Math.round(Number(v))))
        } else if (key in ARCHIVE_TRASH_RANGES) {
          const [lo, hi] = ARCHIVE_TRASH_RANGES[key]
          merged[key] = Math.min(hi, Math.max(lo, Math.round(Number(v))))
        } else {
          merged[key] = v === true
        }
      }
      next.archive = merged
    }
    if (allowed.distill) {
      const merged = { ...(prev.distill && typeof prev.distill === 'object' ? prev.distill : {}) }
      for (const key of ['enabled', 'summarize', 'skills']) {
        if (key in allowed.distill) merged[key] = allowed.distill[key] === true
      }
      for (const key of Object.keys(DISTILL_RANGES)) {
        if (!(key in allowed.distill)) continue
        const [lo, hi] = DISTILL_RANGES[key]
        merged[key] = Math.min(hi, Math.max(lo, Math.round(Number(allowed.distill[key]))))
      }
      if ('model' in allowed.distill) merged.model = String(allowed.distill.model || '').trim().slice(0, 120)
      next.distill = merged
    }
    // t26（F9）：遗忘策略四键落盘前收口——数值夹到区间内（写侧夹紧；读侧越界仍回落默认，
    // 这样「文件被外部工具写坏」和「用户经 API 写坏」两条路都不会留下越界行为）。
    for (const key of Object.keys(FORGETTING_RANGES)) {
      if (!(key in allowed)) continue
      const [lo, hi] = FORGETTING_RANGES[key]
      const n = Number(allowed[key])
      next[key] = Math.min(hi, Math.max(lo, key === 'decayFactor' ? n : Math.round(n)))
    }
    if ('forgettingEnabled' in allowed) next.forgettingEnabled = allowed.forgettingEnabled === true
    // t31：knowledgeMaxVersions 落盘前夹到区间内（写侧夹紧；读侧越界仍回落默认）
    // t37：null/undefined 显式恢复默认 —— 删键而不是写 null，避免读侧把 null 当垃圾值留痕。
    if ('knowledgeMaxVersions' in allowed) {
      if (knMaxReset) delete next.knowledgeMaxVersions
      else {
        const [lo, hi] = KNOWLEDGE_MAX_VERSIONS_RANGE
        next.knowledgeMaxVersions = Math.min(hi, Math.max(lo, Math.round(allowed.knowledgeMaxVersions)))
      }
    }
    mkdirSync(root, { recursive: true })
    const file = configPath(root)
    const tmp = `${file}.tmp`
    const text = `${JSON.stringify(next, null, 2)}\n`
    writeFileSync(tmp, text, 'utf8')
    // Windows：defender/杀软偶发锁住目标，rename 报 EPERM/EIO（t45 实测）；重试 3 次后回退直写
    let renamed = false
    for (let i = 0; i < 3 && !renamed; i++) {
      try { renameSync(tmp, file); renamed = true } catch { sleepMs(30) }
    }
    if (!renamed) {
      writeFileSync(file, text, 'utf8')
      try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    }
    // t13：本次写入顺手修掉的坏键（非空才带，保持既有响应形状不变）
    if (repaired.length) return { ok: true, config: next, repaired }
    return { ok: true, config: next }
  } catch (err) {
    return { ok: false, code: 'E_INTERNAL', message: String(err?.message || err) }
  }
}

/** 兼容检查：config.json 是否已存在（UI/诊断用）。 */
export function hasRuntimeConfig(root) {
  try { return existsSync(configPath(root)) } catch { return false }
}

/** 同步小睡（rename 重试用；ESM 里没有 sleep，用 Atomics.wait 不阻塞事件循环太久）。 */
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* ignore */ }
}


/**
 * lib/curate.js — 记忆库一次性整理（t27，2026-12-13 用户要求"把不合理的重新分类整理"）。
 *
 * 只做"重新分类 + 文本卫生 + 合并重复"，不改真相层语义：
 *   - manifest 行（episodes）：标题清洗、triggers 去噪、domains/bucket 重新分类；
 *   - 能力（capabilities）：同脚本集合并去重、垃圾名重命名、triggers 去噪、补 domains；
 *   - 偏好：重算派生表（修复同 id 两行的历史脏数据）。
 * 幂等：重复跑结果一致（标题/triggers/分类都是同一批纯函数的结果）。
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { ensureLayout, nowIso, readJsonl, runtimePaths, writeJsonAtomic, writeJsonlAtomic } from './fs.js'
import { cleanTitle, looksPolluted, sanitizeTriggers, classifyDoc, domainTriggerTokens, readableTriggerPhrases, UNCLASSIFIED, DOMAIN_LABEL } from './classify.js'
import { refineCapabilityName, isReadableCapabilityName, generalizeTaskName } from './cap-name.js'
import { rebuildCapabilityTriggers, safeScriptName } from './capability-extract.js'
import { auditRowsFor, capabilityId, deleteCapability, readLatestComplete, renderCapabilityMarkdown } from './capability.js'
import { syncIndexes } from './router.js'
import { HARNESS_NOTICE_RE } from './protocol.js'
import { resolveSemanticSettings } from './config.js'
import { refreshDocVectors } from './semantic-docs.js'
import { stripReasoningResidue } from './archive.js'
import { rebuildDossiers } from './dossier.js'

const CURATOR_VERSION = 2

/** 现行注入块的注释标记（lib/protocol.js RECALL_MARKER）。 */
const RECALL_MARK_RE = /<!-- dsh-memory-(?:spark|lite):recall -->/
/**
 * 旧世代注入块的裸标题：没有注释标记那一代，整块被 clean() 折叠成一行。
 * 真实库里 1/35 份归档就长这样：`> ## 记忆召回 · dsh-memory-lite### 偏好（长期有效）…`
 * ——它混在"用户诉求"摘录里，下次召回就把脏文本再喂回模型。只认注释标记会整片漏掉。
 */
const LEGACY_RECALL_HEAD_RE = /^[\s>|｜·:：\-—]*(?:需求[:：]\s*)?#+\s*记忆召回\s*·\s*dsh-memory-(?:spark|lite)\b/m

/**
 * 把归档 md 里残留的注入块按行剥掉（幂等）。
 * 规则：命中标题行即删；紧随其后的空行与 `> ` 引用行一并删（多行旧格式就是这个形状）；
 * 遇到第一条正常内容（如 `## 助手结论（摘录）`）立刻停，绝不越界吞正文。
 */
function stripInjectedLines(text) {
  const out = []
  let inBlock = false
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (RECALL_MARK_RE.test(t) || LEGACY_RECALL_HEAD_RE.test(t)) { inBlock = true; continue }
    if (inBlock) {
      if (t === '' || t.startsWith('>')) continue
      inBlock = false
    }
    // 审批/权限变更提示被当成"用户诉求"摘录进库（实测 2026-12-16 前几乎每份都有）：
    //   > The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".
    // 它不进 prompt 才是对的——留着会让召回把 approval/policy 当实词权重。
    if (t.startsWith('>') && HARNESS_NOTICE_RE.test(t.replace(/^>+\s*/, ''))) continue
    out.push(line)
  }
  return out.join('\n')
}

/** 摘要「需求：」段若是宿主提示，整段剥掉（保留后面的「结果：/事实：/工具：」）。 */
const HARNESS_DEMAND_RE = /需求：\s*The user\s+(?:changed|approved|denied|rejected|selected|switched|disabled|enabled|set)\b[^；\n]*[；\n]/gi
function stripHarnessDemand(text) {
  return text.replace(HARNESS_DEMAND_RE, '')
}

/**
 * 归档 md 的一级标题若就是那条宿主提示（实测 ep-kns8iz 整份 md 的标题就是它），
 * 用诉求段里第一条真实的话顶上——标题也进索引，留着等于给 approval/policy 加权。
 */
function fixArchiveHeading(text) {
  const lines = text.split('\n')
  const i = lines.findIndex((l) => /^#\s+/.test(l))
  if (i < 0) return text
  if (!HARNESS_NOTICE_RE.test(lines[i].replace(/^#\s+/, '').trim())) return text
  const demand = lines
    .map((l) => l.trim())
    .filter((l) => l.startsWith('>'))
    .map((l) => l.replace(/^>+\s*/, '').trim())
    .find((s) => s && !HARNESS_NOTICE_RE.test(s))
  lines[i] = demand ? `# ${cleanTitle(demand) || demand}` : '# 未命名会话'
  return lines.join('\n')
}

function asArray(v) {
  return Array.isArray(v) ? v : []
}

function capDirs(root) {
  const dir = runtimePaths(root).capabilitiesDir
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^cap-/.test(e.name))
    .map((e) => e.name)
}

/**
 * 扫 sessions/*.md，把残留的注入块剥掉。
 * 只碰"用户诉求 / 助手结论"摘录正文，不动 header 与 `- id:`/`- sessionId:` 行。
 */
function sanitizeArchivedSessions(root, { dryRun, report }) {
  const stats = { scanned: 0, cleaned: 0, samples: [] }
  const dir = runtimePaths(root).sessionsDir
  if (!existsSync(dir)) return stats
  let names = []
  try { names = readdirSync(dir) } catch { return stats }
  for (const name of names) {
    if (!/\.md$/.test(name)) continue
    const file = path.join(dir, name)
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    stats.scanned++
    const hasRecallBlock = RECALL_MARK_RE.test(text) || LEGACY_RECALL_HEAD_RE.test(text)
    const hasHarnessNotice = text.split('\n').some((line) => {
      // 前缀可能是引用符 `>`，也可能是标题符 `#`（实测整份 md 的一级标题就是这句）
      const t = line.trim().replace(/^[>#]+\s*/, '')
      return HARNESS_NOTICE_RE.test(t)
    })
    if (!hasRecallBlock && !hasHarnessNotice) continue
    const next = stripHarnessDemand(fixArchiveHeading(stripInjectedLines(text)))
    if (next === text) continue
    stats.cleaned++
    if (stats.samples.length < 10) stats.samples.push(`${name}: -${text.length - next.length} 字符`)
    if (!dryRun) writeFileSync(file, next, 'utf8')
  }
  if (stats.cleaned) pushChange(report, `归档清洗：${stats.cleaned}/${stats.scanned} 份 md 剥掉注入块`)
  return stats
}

/** 垃圾能力名：助手散文 / 截断残句 / 裸路径 / 超长。 */
// 开发脚手架留下的名字：判据是**形状**而不是词汇——存量脏名是「多件事用、/·拼在一起」
// （"安全加固回归、临时探针"、"检索层基准 · 一键跑、灌水曲线"、"…v4 ①② 自测"）。
// 只按动词+对象写的一句话（"校验记忆隐私并生成标签探针"）即使含"探针"也是合法任务名，
// 否则改名后的名字会被自己再判成垃圾，curate 每次跑都要改一遍。
const DEV_ARTIFACT_RE = /探针|灌水|基准|核对|自测|临时|回放|脚本|回归|密度/
function looksBundledName(s) {
  if (/①|②|③/.test(s)) return true
  if (/[·・]/.test(s)) return true
  if (/未命名/.test(s)) return true
  // 「、」+ 开发词 = 把几件事拼在一起（真任务名一般用「并」而不是顿号）
  return s.includes('、') && DEV_ARTIFACT_RE.test(s)
}
export function isJunkCapabilityName(name) {
  const s = String(name || '').trim()
  if (!s) return true
  if (looksBundledName(s)) return true
  if (/[.…]$/.test(s) && s.length > 12) return true
  if (/^@?(?:[A-Za-z]:[\\/]|\/)/.test(s)) return true
  if (s.length > 24) return true
  // 纯英文长句（无中文且 ≥5 个英文词）= 助手散文
  if (!/[\u3400-\u4dbf\u4e00-\u9fff]/.test(s) && (s.match(/[A-Za-z][A-Za-z'’-]*/g) || []).length >= 5) return true
  if (cleanTitle(s) === '') return true
  return false
}

/**
 * 从归档 md 的「用户诉求（摘录）」段取真实诉求（幂等读取，不改文件）。
 * 为什么需要：manifest.summary 的「需求：」段被宿主提示占掉时，剥掉后这条 episode
 * 就只剩助手散文——召回彻底没得匹配。诉求段里通常还留着用户真正说的话。
 */
function demandFromArchive(text) {
  const out = []
  let inDemand = false
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (/^##\s*用户诉求/.test(t)) { inDemand = true; continue }
    if (inDemand && /^##\s/.test(t)) break
    if (!inDemand || !t.startsWith('>')) continue
    const s = t.replace(/^>+\s*/, '').trim()
    if (!s) continue
    if (HARNESS_NOTICE_RE.test(s)) continue
    if (out.includes(s)) continue
    out.push(s)
  }
  return out
}

/** epId → md 里第一条真实诉求。 */
function loadArchiveDemands(root) {
  const map = new Map()
  const dir = runtimePaths(root).sessionsDir
  if (!existsSync(dir)) return map
  let names = []
  try { names = readdirSync(dir) } catch { return map }
  for (const name of names) {
    if (!/^ep-.+\.md$/.test(name)) continue
    let text
    try { text = readFileSync(path.join(dir, name), 'utf8') } catch { continue }
    const demands = demandFromArchive(text)
    if (demands.length) map.set(name.replace(/\.md$/, ''), demands[0])
  }
  return map
}

function needSegment(summary) {
  const m = String(summary || '').match(/需求[:：]\s*([\s\S]*?)(?:[；;]\s*结果[:：]|$)/)
  return m ? m[1] : ''
}

/** 纯应答（「可以」「继续」）不是能代表一段情节的诉求句；标题遇到它们要退回原标题。 */
const GENERIC_DEMAND_RE = /^(?:可以|好的?|行|嗯+|哦+|继续|开始|谢谢|是的|对|按你的建议来(?:操作|吧)?|按你的建议|按你说的(?:办|做)|就这么办|执行吧?|开工吧?|批准|同意|不了|不用|算了|好呀|好啊|来吧)$/

function isGenericDemand(s) {
  const t = String(s || '').replace(/[。.!！?？\s]+$/g, '')
  return !t || t.length < 3 || GENERIC_DEMAND_RE.test(t)
}

function episodeTitle(row, demand = '') {
  const rawTitle = String(row?.title || '').trim()
  const fromTitle = cleanTitle(rawTitle)
  const need = needSegment(row?.summary)
  const needClean = looksPolluted(need) ? '' : cleanTitle(need)
  const fromDemand = demand && !looksPolluted(demand) ? cleanTitle(demand) : ''
  // 「未命名会话」是占位符，不是标题：有真实诉求就该覆盖它
  const realTitle = fromTitle && fromTitle !== '未命名会话' ? fromTitle : ''
  // v1.2（2026-12-20）：标题优先用「用户诉求句」——用户当时怎么问的，既是给人看的摘要，
  // 也是词法打分里权重 2 的 title 字段（问法越像 query，召回越准）。
  // 归档里第一条真实诉求（fromDemand）最完整；其次是 summary 里的需求段（可能被截到 120 字）。
  // 纯应答（「可以」「继续」）不能当标题，退回原标题/需求段。
  const demandTitle = !isGenericDemand(fromDemand) ? fromDemand : (!isGenericDemand(needClean) ? needClean : '')
  const picked = demandTitle || realTitle || needClean || fromDemand
  return picked || '未命名会话'
}

/** 需求段被宿主提示挤掉时，用归档诉求补回前缀（召回靠这段文本）。 */
function ensureDemand(summary, demand) {
  const s = String(summary || '')
  if (!demand || /需求[:：]/.test(s)) return s
  const head = cleanTitle(demand) || String(demand).slice(0, 120)
  if (!head) return s
  return `需求：${head}；${s}`
}

/**
 * 清洗存量摘要里的推理残片（2026-12-20）。真实库有 3 条历史摘要把过程独白当成了「结论」：
 * "…ybe 2-3 short paragraphs. Let me write final answer." / "GenUI content: …"。
 * 只洗「结论/结果」段，其它段（需求/事实/工具/轮次）原样保留；洗净为空就丢掉这一段。
 */
function cleanEpisodeSummary(summary) {
  const s = String(summary || '')
  if (!s) return s
  return s
    .replace(/(结论|结果)[:：]([\s\S]*?)(?=；(?:结论|结果|事实|工具|轮次)[:：]|$)/g, (m, label, body) => {
      const cleaned = stripReasoningResidue(body).trim()
      return cleaned ? `${label}：${cleaned}` : ''
    })
    .replace(/；{2,}/g, '；')
    .replace(/^；+|；+$/g, '')
}

/**
 * 2026-12-21：概览触发词的唯一生成口径（归档、整理、存量迁移共用）。
 * - 父情节：完整可读标题分句 + 英文产品名 + 领域词；不再用旧 triggers 或正文高频 bigram；
 * - 话题：同样的标题规则，使用话题标题（28 字截断带的省略号会舍弃残句）；
 * - 只改展示/索引用的短语、分类与话题触发词，不改原文、ID、归档时间、版本或摘要。
 */
function episodeTriggerFields(row, title, summary) {
  const raw = readableTriggerPhrases(title, { maxChars: 36 })
  // 分类只看正文派生字段，不把上一轮写回的 tags 再当输入，否则第一轮新增的领域标签
  // 会让第二轮多出领域关键词（memory/记忆），破坏幂等。
  const cls = classifyDoc({ title, summary, triggers: raw, scope: row.scope })
  const domTokens = domainTriggerTokens(cls.domains, cls.keywords).map((t) => t.toLowerCase().trim())
  const triggers = sanitizeTriggers([...raw, ...domTokens], { maxChars: 36 })
  const domains = cls.domains
  const bucket = domains.length ? domains.slice() : [UNCLASSIFIED]
  const tags = ['archived', ...(domains.length ? domains : [UNCLASSIFIED])]
  return { triggers, domains, bucket, tags }
}

function retriggerTopic(tp) {
  if (!tp || !tp.title) return tp
  const raw = readableTriggerPhrases(String(tp.title), { maxChars: 29 })
  const cls = classifyDoc({ title: tp.title, summary: tp.summary || '', triggers: raw, scope: '' })
  const triggers = sanitizeTriggers([
    ...raw,
    ...domainTriggerTokens(cls.domains, cls.keywords).map((t) => t.toLowerCase().trim())
  ], { limit: 18, maxChars: 36 })
  return { ...tp, triggers, domains: cls.domains }
}

function retriggerEpisodeRow(row) {
  const title = String(row.title || '未命名会话')
  const summary = String(row.summary || '')
  const fields = episodeTriggerFields(row, title, summary)
  if (!Array.isArray(row.topics)) return { ...row, ...fields }
  return { ...row, ...fields, topics: row.topics.map(retriggerTopic) }
}

function curateEpisodeRow(row, demand = '') {
  // summary 是召回真正的打分文本（md 只是展示层）：宿主提示混在「需求：」段里时
  // 必须在这里剥掉，否则 approval/policy/ask/never 会一直占词法权重。
  const summary = cleanEpisodeSummary(ensureDemand(stripHarnessDemand(String(row?.summary || '')), demand))
  const title = episodeTitle({ ...row, summary }, demand)
  // 幂等：不再把上一轮写入的旧 triggers 当输入；每轮都从最终标题现算可读短语+领域词，
  // 所以旧碎片能被清掉，重复整理也不会越塞越多。
  const fields = episodeTriggerFields(row, title, summary)
  const nextTopics = Array.isArray(row.topics) ? row.topics.map(retriggerTopic) : row.topics
  return {
    ...row,
    title,
    summary,
    ...fields,
    ...(Array.isArray(nextTopics) ? { topics: nextTopics } : {}),
    curatorVersion: CURATOR_VERSION,
    curatedAt: row.curatedAt || nowIso()
  }
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * 整理记忆库。
 * @param {string} root
 * @param {{dryRun?:boolean, logger?:object}} [opts]
 */
export function curateStore(root, { dryRun = false, logger = console, config = {} } = {}) {
  ensureLayout(root)
  const p = runtimePaths(root)
  const report = {
    dryRun,
    episodes: { total: 0, retitled: 0, retriggered: 0, reclassified: 0, unclassified: 0 },
    capabilities: { total: 0, merged: 0, renamed: 0, retriggered: 0, reclassified: 0 },
    preferences: { total: 0 },
    archives: { scanned: 0, cleaned: 0, samples: [] },
    changes: []
  }

  // ---------- 0) 归档 md 清洗：剥掉旧世代注入块（幂等，只动摘录正文） ----------
  report.archives = sanitizeArchivedSessions(root, { dryRun, report })

  // ---------- 1) episodes（manifest 是唯一输入；诉求段用于修被宿主提示占掉的需求） ----------
  const manifest = readJsonl(p.manifestFile).filter((r) => r && r.id)
  const demands = loadArchiveDemands(root)
  const nextManifest = manifest.map((row) => {
    const next = curateEpisodeRow(row, demands.get(String(row.id)) || '')
    report.episodes.total++
    if (next.title !== row.title) { report.episodes.retitled++; pushChange(report, `episode ${row.id} 标题：${short(row.title)} → ${short(next.title)}`) }
    if (!sameJson(next.triggers, row.triggers)) report.episodes.retriggered++
    if (!sameJson(next.domains, row.domains) || !sameJson(next.bucket, row.bucket)) {
      report.episodes.reclassified++
      pushChange(report, `episode ${row.id} 分类：${fmtDomains(row)} → ${fmtDomains(next)}`)
    }
    if (!next.domains.length) report.episodes.unclassified++
    return next
  })
  if (!dryRun && nextManifest.length) writeJsonlAtomic(p.manifestFile, nextManifest)

  // ---------- 2) capabilities ----------
  const entries = []
  for (const id of capDirs(root)) {
    const latest = readLatestComplete(root, id)
    if (!latest) continue
    entries.push({ id, version: latest.version, record: latest.record })
  }
  report.capabilities.total = entries.length

  // 2.1 同脚本集去重：保留 createdAt 最早的一条，sourceSessions 取并集
  const byScripts = new Map()
  for (const e of entries) {
    const key = asArray(e.record.scripts).map((s) => String(s.sha256 || '')).sort().join(',')
    if (!key) continue
    if (!byScripts.has(key)) byScripts.set(key, [])
    byScripts.get(key).push(e)
  }
  const removed = new Set()
  for (const [, list] of byScripts) {
    if (list.length < 2) continue
    list.sort((a, b) => String(a.record.createdAt || '').localeCompare(String(b.record.createdAt || '')))
    const keeper = list[0]
    const sessions = new Set(asArray(keeper.record.sourceSessions).map(String))
    for (const dup of list.slice(1)) {
      for (const s of asArray(dup.record.sourceSessions)) sessions.add(String(s))
      removed.add(dup.id)
      report.capabilities.merged++
      pushChange(report, `能力去重：${dup.id}（${short(dup.record.name)}）合并进 ${keeper.id}（${short(keeper.record.name)}）`)
      if (!dryRun) {
        deleteCapability(root, dup.id, `merged-into:${keeper.id}`)
      }
    }
    keeper.record.sourceSessions = [...sessions].slice(0, 20)
  }

  // 2.2 先算出每条能力的最终名字 / triggers / 分类（不落盘，留给 2.3 合并用）
  const usedIds = new Set(capDirs(root))
  const finals = []
  for (const e of entries) {
    if (removed.has(e.id)) continue
    const record = e.record
    const diskId = e.id
    let id = e.id
    let name = record.name

    // 2026-12 可读性口径：旧脏名（整句请求/路径/散文）与不可读名（裸泛化词、口语…）都要重命名为任务名。
    if (isJunkCapabilityName(name) || !isReadableCapabilityName(name)) {
      // 带上脚本正文（头部注释写明了这个脚本能干嘛），推导不出来的再退到需求原文。
      const detailed = asArray(record.scripts).map((s) => {
        const abs = path.join(p.capabilitiesDir, diskId, `v${e.version}`, String(s.storedAs || ''))
        let content = ''
        try { if (s.storedAs && existsSync(abs)) content = readFileSync(abs, 'utf8') } catch { /* fail open */ }
        return { name: String(s.name || ''), content }
      })
      const needMatch = String(record.description || '').match(/需求[:：]\s*([\s\S]*?)(?:[；;]\s*结果[:：]|$)/)
      const needText = needMatch ? needMatch[1] : ''
      const derived = refineCapabilityName(detailed, needText, needText)
      // v3.16：脚本注释推不出名字时，至少把存量脏名里的引号/序号/文档位置/请求尾巴剥掉。
      const repaired = derived || generalizeTaskName(name) || generalizeTaskName(needText)
      if (repaired && repaired !== name) name = repaired
    }

    const newId = capabilityIdSafe(name, record, usedIds, id)
    if (newId !== id) {
      report.capabilities.renamed++
      pushChange(report, `能力改名：${id} ${short(record.name)} → ${newId} ${short(name)}`)
      usedIds.delete(id)
      usedIds.add(newId)
      id = newId
    } else if (name !== record.name) {
      report.capabilities.renamed++
      pushChange(report, `能力改名：${id} ${short(record.name)} → ${short(name)}`)
    }

    // 存量 triggers 里混着旧口径的路径/散文碎片，重建而不是追加。
    const rebuilt = rebuildCapabilityTriggers({
      name,
      description: record.description,
      scriptNames: asArray(record.scripts).map((s) => String(s?.name || ''))
    })
    const triggers = rebuilt.triggers
    const cls = { domains: rebuilt.domains }
    const before = { name: record.name, triggers: record.triggers, domains: record.domains }
    record.id = id
    record.name = name
    record.triggers = triggers
    record.domains = cls.domains
    record.bucket = cls.domains.length ? cls.domains.slice() : [UNCLASSIFIED]
    if (!sameJson(triggers, before.triggers)) report.capabilities.retriggered++
    if (!sameJson(record.domains, before.domains)) {
      report.capabilities.reclassified++
      pushChange(report, `能力分类：${id} ${fmtDomains({ domains: before.domains })} → ${fmtDomains({ domains: record.domains })}`)
    }
    finals.push({ diskId, id, record })
  }

  // 2.3 同名合并：不同会话重复抽出的能力脚本常不一样、名字却一致，
  //     只做脚本集去重会漏掉它们（实测同一批「整理图片」能力有三条）。
  const survivors = []
  const byName = new Map()
  for (const f of finals) {
    const key = String(f.record.name || '').replace(/\s+/g, '')
    if (!key || isJunkCapabilityName(f.record.name)) {
      survivors.push(f)
      continue
    }
    if (!byName.has(key)) byName.set(key, [])
    byName.get(key).push(f)
  }
  for (const [, list] of byName) {
    if (list.length < 2) {
      survivors.push(list[0])
      continue
    }
    list.sort((a, b) => String(a.record.createdAt || '').localeCompare(String(b.record.createdAt || '')))
    const keeper = list[0]
    const sessions = new Set(asArray(keeper.record.sourceSessions).map(String))
    const scripts = asArray(keeper.record.scripts).map((s) => ({ ...s }))
    const seen = new Set(scripts.map((s) => String(s.sha256 || '')).filter(Boolean))
    const files = asArray(keeper.record.manifest?.files).map((e) => ({ ...e }))
    const usedNames = new Set(scripts.map((s) => String(s.name || '')))
    const keeperDir = path.join(p.capabilitiesDir, keeper.diskId, `v${keeper.record.version}`)
    // 合并要有东西可并：把重复能力里的脚本文件真的搬进保留版本，并同步 manifest
    // （manifest 是完整性校验依据，少一条这版就被判不完整、能力直接读不出来）。
    for (const dup of list.slice(1)) {
      const dupDir = path.join(p.capabilitiesDir, dup.diskId, `v${dup.record.version}`)
      for (const s of asArray(dup.record.scripts)) {
        const rel = String(s.storedAs || '')
        const src = rel ? path.join(dupDir, rel) : ''
        if (!src || !existsSync(src)) continue
        const buf = readFileSync(src)
        const sha256 = createHash('sha256').update(buf).digest('hex')
        if (seen.has(sha256)) continue
        seen.add(sha256)
        const name = safeScriptName(String(s.name || path.basename(src)), usedNames)
        const storedAs = `scripts/${name}`
        if (!dryRun) {
          const dest = path.join(keeperDir, storedAs)
          mkdirSync(path.dirname(dest), { recursive: true })
          writeFileSync(dest, buf)
        }
        scripts.push({ ...s, name, storedAs, sha256, bytes: buf.length })
        files.push({ path: storedAs, bytes: buf.length, sha256 })
      }
      for (const s of asArray(dup.record.sourceSessions)) sessions.add(String(s))
    }
    keeper.record.scripts = scripts.slice(0, 40)
    keeper.record.manifest = { ...(keeper.record.manifest || {}), files, fileCount: files.length }
    keeper.record.sourceSessions = [...sessions].slice(0, 20)
    survivors.push(keeper)
    for (const dup of list.slice(1)) {
      report.capabilities.merged++
      pushChange(report, `能力合并：${dup.diskId}（${short(dup.record.name)}）并入 ${keeper.diskId}`)
      if (!dryRun) deleteCapability(root, dup.diskId, `merged-into:${keeper.diskId}`)
    }
  }

  // 2.4 落盘：需要改名的先搬目录，再写 capability.json / README
  if (!dryRun) {
    for (const f of survivors) {
      if (f.id !== f.diskId && existsSync(path.join(p.capabilitiesDir, f.diskId))) {
        renameSync(path.join(p.capabilitiesDir, f.diskId), path.join(p.capabilitiesDir, f.id))
      }
    }
    for (const f of survivors) {
      const versionDir = path.join(p.capabilitiesDir, f.id, `v${f.record.version}`)
      try {
        // README 是 manifest 里被哈希的一员：重写后必须同步 bytes/sha256，
        // 否则 isVersionComplete 判定这版不完整，能力直接读不出来。
        const readmeBytes = Buffer.from(renderCapabilityMarkdown(f.record, auditRowsFor(root, f.id)), 'utf8')
        writeFileSync(path.join(versionDir, 'README.md'), readmeBytes)
        const files = asArray(f.record.manifest?.files).map((entry) =>
          entry?.path === 'README.md'
            ? { ...entry, bytes: readmeBytes.length, sha256: createHash('sha256').update(readmeBytes).digest('hex') }
            : entry
        )
        if (f.record.manifest) f.record.manifest.files = files
        writeJsonAtomic(path.join(versionDir, 'capability.json'), f.record)
      } catch (err) {
        logger?.warn?.(`[dsh-memory-spark] 重写能力 ${f.id} 失败：${err?.message || err}`)
      }
    }
  }

  // ---------- 3) 派生索引 + 偏好 ----------
  if (!dryRun) {
    const idx = syncIndexes(root, 'curate')
    report.indexes = idx
    // v5：语义向量索引跟着重算（fire-and-forget）。整理改了标题/名称/分类，
    // 旧向量就过期了；这里不 await，避免同步的 curateStore 变成 async API。
    try {
      void refreshDocVectors(root, resolveSemanticSettings(root, config)).catch(() => {})
    } catch { /* 语义不可用 → 纯词法 */ }
  }
  const prefs = readJsonl(p.preferencesFile).filter((r) => r && r.status !== 'superseded')
  report.preferences.total = prefs.length
  return report
}

/**
 * 只重建存量能力的触发词（及同一纯函数随之得到的领域元数据），不碰会话标题、偏好或重复能力。
 * 用于修复旧版把中文任务名切成 bigram、把脚本文件名当口语词写进索引后留下的存量数据。
 * 幂等：触发词和领域都没变时不重写；重写 README 时同步 manifest 的 bytes/sha256。
 */
export function rebuildStoredCapabilityTriggers(root, { dryRun = false, logger = console } = {}) {
  ensureLayout(root)
  const p = runtimePaths(root)
  const report = { dryRun, total: 0, changed: 0, unchanged: 0, skipped: 0, reclassified: 0, changes: [] }
  for (const id of capDirs(root)) {
    const latest = readLatestComplete(root, id)
    if (!latest) { report.skipped++; continue }
    report.total++
    const record = latest.record
    const rebuilt = rebuildCapabilityTriggers({
      name: record.name,
      description: record.description,
      scriptNames: asArray(record.scripts).map((s) => String(s?.name || ''))
    })
    const triggers = rebuilt.triggers
    const domains = rebuilt.domains
    const bucket = domains.length ? domains.slice() : [UNCLASSIFIED]
    const triggersChanged = !sameJson(triggers, record.triggers)
    const domainsChanged = !sameJson(domains, record.domains) || !sameJson(bucket, record.bucket)
    if (!triggersChanged && !domainsChanged) { report.unchanged++; continue }
    report.changed++
    if (triggersChanged) {
      report.changes.push({ id, name: record.name, before: record.triggers || [], after: triggers })
    }
    if (domainsChanged) report.reclassified++
    if (dryRun) continue
    const versionDir = path.join(p.capabilitiesDir, id, `v${latest.version}`)
    try {
      // 先落能力元数据，再按新记录重画 README，最后同步 manifest 的摘要；任何一步失败都不动版本号。
      record.triggers = triggers
      record.domains = domains
      record.bucket = bucket
      const readmeBytes = Buffer.from(renderCapabilityMarkdown(record, auditRowsFor(root, id)), 'utf8')
      writeFileSync(path.join(versionDir, 'README.md'), readmeBytes)
      if (record.manifest) {
        record.manifest.files = asArray(record.manifest.files).map((entry) =>
          entry?.path === 'README.md'
            ? { ...entry, bytes: readmeBytes.length, sha256: createHash('sha256').update(readmeBytes).digest('hex') }
            : entry
        )
      }
      writeJsonAtomic(path.join(versionDir, 'capability.json'), record)
    } catch (err) {
      report.skipped++
      report.changed--
      if (domainsChanged) report.reclassified--
      logger?.warn?.(`[dsh-memory-spark] 重建能力触发词 ${id} 失败：${err?.message || err}`)
    }
  }
  if (!dryRun && report.changed > 0) {
    try { syncIndexes(root, 'trigger-cleanup') } catch (err) { logger?.warn?.(`[dsh-memory-spark] 触发词清理后同步索引失败：${err?.message || err}`) }
  }
  return report
}

/**
 * 2026-12-21：只重建存量情节（含草稿/已遗忘墓碑）与其话题的触发词及同源分类。
 * 不改标题、摘要、原文、ID、归档时间或遗忘状态，也不碰偏好/知识/能力；供概览旧 bigram 碎片一次性清理。
 * 幂等：同一纯函数重算后无变化不写盘；有变化时同步索引、重建卷宗并后台刷新语义向量。
 */
export function rebuildStoredEpisodeTriggers(root, { dryRun = false, logger = console, config = {} } = {}) {
  ensureLayout(root)
  const p = runtimePaths(root)
  const rows = readJsonl(p.manifestFile)
  const report = {
    dryRun, total: 0, changed: 0, unchanged: 0, skipped: 0,
    retriggered: 0, topicsRetriggered: 0, reclassified: 0, changes: []
  }
  const nextRows = rows.map((row) => {
    if (!row || !row.id) { report.skipped++; return row }
    report.total++
    const next = retriggerEpisodeRow(row)
    const triggersChanged = !sameJson(next.triggers, row.triggers)
    const topicsChanged = !sameJson(next.topics, row.topics)
    const domainsChanged = !sameJson(next.domains, row.domains) || !sameJson(next.bucket, row.bucket)
    if (!triggersChanged && !topicsChanged && !domainsChanged) { report.unchanged++; return next }
    report.changed++
    if (triggersChanged) report.retriggered++
    if (topicsChanged) report.topicsRetriggered++
    if (domainsChanged) report.reclassified++
    if (report.changes.length < 40 && (triggersChanged || topicsChanged)) {
      report.changes.push({
        id: row.id,
        title: short(row.title),
        triggersBefore: triggersChanged ? row.triggers || [] : undefined,
        triggersAfter: triggersChanged ? next.triggers : undefined,
        topicsBefore: topicsChanged ? (row.topics || []).map((tp) => ({ id: tp.id, title: tp.title, triggers: tp.triggers || [] })) : undefined,
        topicsAfter: topicsChanged ? (next.topics || []).map((tp) => ({ id: tp.id, title: tp.title, triggers: tp.triggers || [] })) : undefined
      })
    }
    return next
  })
  if (!dryRun && report.changed > 0) {
    writeJsonlAtomic(p.manifestFile, nextRows)
    try {
      syncIndexes(root, 'episode-trigger-cleanup')
      const ds = rebuildDossiers(root)
      report.dossiersRebuilt = ds.ok ? ds.dossiers.length : 0
      if (!ds.ok) logger?.warn?.(`[dsh-memory-spark] 触发词清理后重建卷宗失败：${ds.error}`)
    } catch (err) {
      logger?.warn?.(`[dsh-memory-spark] 触发词清理后同步索引失败：${err?.message || err}`)
    }
    try {
      void refreshDocVectors(root, resolveSemanticSettings(root, config)).catch(() => {})
    } catch { /* 语义不可用 → 纯词法 */ }
  }
  return report
}

function capabilityIdSafe(name, record, usedIds, currentId) {
  const raw = String(name || '')
  if (!raw) return currentId
  const id = capabilityId(raw)
  if (id === currentId) return currentId
  return usedIds.has(id) ? currentId : id
}

function pushChange(report, text) {
  if (report.changes.length < 40) report.changes.push(text)
}

function short(text, max = 22) {
  const s = String(text || '').replace(/\s+/g, ' ')
  const chars = Array.from(s)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s
}

function fmtDomains(row) {
  const list = asArray(row?.domains)
  if (!list.length) return '未分类'
  return list.map((d) => DOMAIN_LABEL.get(d) || d).join('+')
}

// 供 /state 与 tools 展示领域标签
export { DOMAIN_LABEL }

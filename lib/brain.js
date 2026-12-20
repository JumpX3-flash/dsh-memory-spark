/* 缸中之脑（brain）——把整个记忆库当成一张神经元网络，供面板做三维可视化。
 *
 * 为什么单独一个模块：它是**只读投影**，不写任何记忆文件、不改派生表、不参与召回打分。
 * 面板以外的任何路径都不需要它，所以不放进 router.js（那里是热路径）。
 *
 * 三类边（对应「神经元交错链接」）：
 *   derived —— 因果：某条能力/知识是从某个 episode 里长出来的（cap.sourceSessions / kn.sourceEpisodeId）。
 *              这是最像突触的一类，权重最高。
 *   trigger —— 共现：两个条目挂着同一个召回触发词。只取「稀有词」，否则常见词会把所有节点连成毛球。
 *   domain  —— 同类：共享 domain/scope，最弱（只提供一点视觉牵引，不让孤立节点飞出画面）。
 *
 * 输出契约（前端只依赖这个）：
 *   { revision, generatedAt, counts, nodes:[{id,kind,label,weight,baseWeight,usage,heat,recalls,reads,
 *     savedTokens,lastUsedAt,zone,triggers,tags,at,degree}], edges:[{a,b,w,kind}] }
 *   revision 变化 == 记忆库内容变化，前端据此判断「模型更新了」并重排。
 *
 * v6.3 使用度：weight 不再是「类别常数 + 体量」，而是 baseWeight × (1 + usageGain × usage)。
 *   尺寸 = 累计确认使用量（对数感的 0..1），亮度 = 近期热度（30 天半衰期衰减后归一的 0..1）。
 *   两个通道刻意分开：「大而暗」= 曾经是核心、现在闲置，这是整张图最有诊断价值的一格。
 *   注意：这里的 usage 只用于**画图**，绝不回流到 router 的召回打分——见本文件第 3 行。
 */
import fs from 'node:fs'
import path from 'node:path'
import { runtimePaths, readUsageIndex } from './fs.js'
import { loadEpisodes, loadPreferences } from './router.js'
import { loadCapabilities } from './capability.js'
import { loadKnowledgeIndex } from './knowledge.js'

const KINDS = { episode: 'episode', topic: 'topic', pref: 'pref', habit: 'habit', cap: 'cap', kn: 'kn' }

/** 邻里归属：只用于给力导向一个初始倾向，前端不硬性遵守。 */
const ZONES = {
  episode: 'cortex', // 大脑皮层：最外层，最密
  topic: 'cortex', // v4 ③：长会话拆出来的话题子节点，贴着父 episode 落在同一层
  pref: 'limbic', // 边缘系统：内层，偏好是决策核心
  habit: 'nucleus', // 核心核团：最少但最重
  cap: 'engine', // 运动区：能做事的
  kn: 'archive' // 联合区：知识
}

/** 单个节点最多保留几条边——防止枢纽节点把整张图拉塌。 */
const MAX_EDGES_PER_NODE = 7
/** 触发词的文档频率上限：超过它就算「通用词」，不据此建边。 */
const TRIGGER_DF_MAX = 6

/**
 * 使用度 → 体量的换算。
 *   usageGain：使用度最多把节点放大多少（0.45 = 最多 +45%，类别之间的体量差仍然保留）
 *   massFloor / heatFloor：归一化分母的地板。没有它，一个只有 1 次召回的小库会把那 1 次
 *     放大成「满血」，等于把噪声画成核心。有地板时，冷启动期整类节点会整体偏暗——这是诚实的。
 */
const USAGE = Object.freeze({ usageGain: 0.45, massFloor: 2, heatFloor: 1 })

function truncLabel(s, max = 42) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  if (!t) return ''
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function asList(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []
}

/** djb2，只求稳定不求加密。 */
function hash32(s) {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, '0')
}

/**
 * 记忆库版本号 = 参与建图的几个索引文件的 stat 摘要。
 * 只 stat 不读内容，所以轮询它很便宜；内容没变就复用上次算好的图。
 */
export function brainRevision(root) {
  const p = runtimePaths(root)
  const files = [
    p.indexFile, p.preferencesFile, p.capIndexFile, p.knowledgeIndexFile,
    // v6.3：使用度也算「图变了」——新的一次召回/读开会让节点变大变亮，
    // 前端就是靠 revision 决定要不要换图的，漏了这两份账本等于新数据永远画不出来。
    path.join(p.auditDir, 'calls.jsonl'),
    path.join(p.auditDir, 'reads.jsonl')
  ]
  const parts = []
  for (const f of files) {
    try {
      const st = fs.statSync(f)
      parts.push(`${Math.round(st.mtimeMs)}:${st.size}`)
    } catch {
      parts.push('-')
    }
  }
  return hash32(parts.join('|'))
}

function nodeOfEpisode(ep) {
  const turns = Number(ep.turns) || 0
  return {
    id: String(ep.id),
    kind: KINDS.episode,
    label: truncLabel(ep.title || ep.id),
    // 体量：聊得越久的会话越大，但 log 压缩，避免几条长会话把图撑爆
    weight: 1 + Math.log2(1 + turns) * 0.5,
    zone: ZONES.episode,
    triggers: asList(ep.triggers),
    tags: [...asList(ep.tags), ...asList(ep.domains)],
    at: ep.updatedAt || ep.archivedAt || ep.createdAt || null
  }
}

function nodeOfPref(pref, kind) {
  return {
    id: String(pref.id),
    kind,
    label: truncLabel(pref.key || pref.id),
    weight: kind === KINDS.habit ? 1.9 : 1.6, // 偏好/习惯比单次会话更「重」
    zone: ZONES[kind],
    triggers: asList(pref.triggers),
    tags: [...asList(pref.tags), asList(pref.scope).length ? String(pref.scope) : 'global'],
    at: pref.updatedAt || pref.createdAt || null
  }
}

/** v4 ③：长会话话题子节点——挂在父 episode 上（derived 边），比父节点轻，像它分叉出的突触。 */
function nodeOfTopic(tp, ep) {
  const n = Number(tp.userCount) || 1
  return {
    id: String(tp.id),
    kind: KINDS.topic,
    label: truncLabel(tp.title || tp.id, 32),
    weight: 0.75 + Math.min(n, 8) * 0.05,
    zone: ZONES.topic,
    triggers: asList(tp.triggers),
    tags: [...asList(ep.tags), ...asList(tp.domains)],
    at: ep.updatedAt || ep.archivedAt || ep.createdAt || null,
    parent: String(ep.id)
  }
}

function nodeOfCap(cap) {
  return {
    id: String(cap.id),
    kind: KINDS.cap,
    label: truncLabel(cap.name || cap.id),
    weight: 1.15 + Math.min(Number(cap.version) || 1, 6) * 0.08,
    zone: ZONES.cap,
    triggers: asList(cap.triggers),
    tags: asList(cap.domains),
    at: cap.updatedAt || cap.createdAt || null
  }
}

function nodeOfKn(kn) {
  const hits = Number(kn.hits) || 0
  return {
    id: String(kn.id),
    kind: KINDS.kn,
    label: truncLabel(kn.title || kn.id),
    weight: 1.1 + Math.log2(1 + hits) * 0.3,
    zone: ZONES.kn,
    triggers: asList(kn.triggers),
    tags: [...asList([kn.domain]), ...asList(kn.problemClass)],
    at: kn.updatedAt || null
  }
}

const clamp01 = (v) => (v > 0 ? (v > 1 ? 1 : v) : 0)
const r3 = (v) => Math.round(v * 1000) / 1000

/**
 * 把使用度账本挂到节点上。账本里没有这个 id 是最常见的情况（新节点、从未被召回），
 * 一律记 0 并把 heat 记 0 —— 不猜、不给新节点编一个「看起来还行」的初始值。
 */
function attachUsage(nodes, usage) {
  const byId = usage && usage.byId ? usage.byId : null
  for (const n of nodes) {
    const u = byId ? byId.get(n.id) : null
    n.recalls = u ? u.recalls : 0
    n.reads = u ? u.reads : 0
    n.lastUsedAt = u ? u.lastUsedAt : null
    if (u && u.savedTokens > 0) n.savedTokens = u.savedTokens
    n.usageMass = u ? u.mass : 0
    n.heatRaw = u ? u.heat : 0
  }
}

/**
 * 把原始计数换成前端能直接用的 0..1，并据此放大 weight。
 *
 * 归一化按**同类内**比较：偏好/习惯本来就每轮都被注入，跟情节比绝对次数只会让它们永远最大，
 * 那等于「常驻」这一事实被误读成「最有用」。同类内比较回答的才是真问题：
 * 这一堆偏好里，哪几条是真的在被反复读、哪几条只是挂着。
 * 分母取 max(同类最大值, 地板)：地板保证小库不会被一次噪声顶满，也让「整类都没在用」画得出来。
 */
function applyUsageScale(nodes) {
  const maxMass = new Map()
  const maxHeat = new Map()
  for (const n of nodes) {
    maxMass.set(n.kind, Math.max(maxMass.get(n.kind) || 0, n.usageMass))
    maxHeat.set(n.kind, Math.max(maxHeat.get(n.kind) || 0, n.heatRaw))
  }
  for (const n of nodes) {
    const usage = clamp01(n.usageMass / Math.max(maxMass.get(n.kind) || 0, USAGE.massFloor))
    const heat = clamp01(n.heatRaw / Math.max(maxHeat.get(n.kind) || 0, USAGE.heatFloor))
    n.usage = r3(usage)
    n.heat = r3(heat)
    n.baseWeight = r3(n.weight)
    n.weight = r3(n.weight * (1 + USAGE.usageGain * usage))
    delete n.usageMass
    delete n.heatRaw
  }
}

/** 尽力而为地取某一类数据：单个数据源坏了不能把整张图拖死。 */
function safely(fn, fallback) {
  try {
    const v = fn()
    return Array.isArray(v) ? v : fallback
  } catch {
    return fallback
  }
}

/**
 * 建图。纯函数式读取，不写盘。
 * @returns {{revision:string, generatedAt:string, counts:object, nodes:Array, edges:Array}}
 */
export function buildBrainGraph(root, { maxNodes = 600 } = {}) {
  const episodes = safely(() => loadEpisodes(root), [])
  const prefs = safely(() => loadPreferences(root, { kind: 'all' }), [])
  const caps = safely(() => loadCapabilities(root), [])
  const kns = safely(() => loadKnowledgeIndex(root), [])
  // 使用度账本坏了不能把图拖死：拿不到就当没有证据，照样出图。
  const usage = (() => { try { return readUsageIndex(root) } catch { return null } })()

  const nodes = []
  for (const ep of episodes) {
    if (!ep || !ep.id) continue
    nodes.push(nodeOfEpisode(ep))
    for (const tp of Array.isArray(ep.topics) ? ep.topics : []) {
      if (tp && tp.id) nodes.push(nodeOfTopic(tp, ep))
    }
  }
  for (const p of prefs) {
    if (!p || !p.id) continue
    nodes.push(nodeOfPref(p, p.kind === 'habit' ? KINDS.habit : KINDS.pref))
  }
  for (const c of caps) if (c && c.id) nodes.push(nodeOfCap(c))
  for (const k of kns) if (k && k.id) nodes.push(nodeOfKn(k))

  // 先挂使用度再截断：截断按 weight 排序，使用度必须参与，否则最常用的节点可能被先丢掉。
  attachUsage(nodes, usage)
  applyUsageScale(nodes)

  // 节点上限：按 weight 取最重的，避免异常大的库把前端画崩（正常库远低于此）
  const kept = nodes.length > maxNodes
    ? [...nodes].sort((a, b) => b.weight - a.weight).slice(0, maxNodes)
    : nodes
  const byId = new Map(kept.map((n) => [n.id, n]))

  const edgeMap = new Map() // "a|b"（字典序）→ { a, b, w, kind }
  const addEdge = (x, y, w, kind, replaceIfStronger = true) => {
    if (!x || !y || x === y || !byId.has(x) || !byId.has(y)) return
    const [a, b] = x < y ? [x, y] : [y, x]
    const key = `${a}|${b}`
    const prev = edgeMap.get(key)
    if (!prev) edgeMap.set(key, { a, b, w, kind })
    // 同一条边只保留最强的一种成因（derived > trigger > domain）；domain 边绝不覆写更强的边
    else if (w > prev.w) edgeMap.set(key, { a, b, w, kind })
  }

  // ---- 1) derived：因果边（最像真实突触）----
  // 能力记录来源会话（sessionId 列表），知识记录来源 episode（sourceEpisodeId）。
  const epBySession = new Map()
  for (const ep of episodes) if (ep && ep.sessionId) epBySession.set(String(ep.sessionId), String(ep.id))
  for (const cap of caps) {
    if (!cap || !cap.id) continue
    for (const sid of asList(cap.sourceSessions)) {
      const epId = epBySession.get(sid)
      if (epId) addEdge(String(cap.id), epId, 3.2, 'derived')
    }
  }
  for (const kn of kns) {
    if (!kn || !kn.id || !kn.sourceEpisodeId) continue
    addEdge(String(kn.id), String(kn.sourceEpisodeId), 3, 'derived')
  }
  for (const ep of episodes) {
    if (!ep || !ep.id) continue
    for (const tp of Array.isArray(ep.topics) ? ep.topics : []) {
      if (tp && tp.id) addEdge(String(ep.id), String(tp.id), 2.4, 'derived')
    }
  }

  // ---- 2) trigger：共现边（只取稀有词）----
  const df = new Map()
  for (const n of kept) for (const t of new Set(n.triggers)) df.set(t, (df.get(t) || 0) + 1)
  const byTrigger = new Map()
  for (const n of kept) {
    for (const t of new Set(n.triggers)) {
      const d = df.get(t) || 0
      if (d < 2 || d > TRIGGER_DF_MAX) continue // 独一份的连不起来，通用的会连成毛球
      if (!byTrigger.has(t)) byTrigger.set(t, [])
      byTrigger.get(t).push(n.id)
    }
  }
  for (const [t, ids] of byTrigger) {
    // 共同触发词越稀有，链接越强（1/d 归一，落在 [0.6, 1.6]）
    const w = Math.max(0.6, Math.min(1.6, 1.6 / (df.get(t) || 2)))
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) addEdge(ids[i], ids[j], w, 'trigger')
    }
  }

  // ---- 3) domain：同类边（弱，只为视觉牵引）----
  const byTag = new Map()
  for (const n of kept) {
    for (const t of new Set(n.tags)) {
      if (!byTag.has(t)) byTag.set(t, [])
      byTag.get(t).push(n.id)
    }
  }
  for (const [, ids] of byTag) {
    if (ids.length < 2 || ids.length > 10) continue // 标签过于通用就没有信息量
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) addEdge(ids[i], ids[j], 0.45, 'domain', false)
    }
  }

  // ---- 4) 度上限：每个节点只留最强的若干边 ----
  const all = [...edgeMap.values()]
  const perNode = new Map()
  for (const e of all) {
    for (const id of [e.a, e.b]) {
      if (!perNode.has(id)) perNode.set(id, [])
      perNode.get(id).push(e)
    }
  }
  const keptEdge = new Set()
  for (const [, list] of perNode) {
    list.sort((x, y) => y.w - x.w)
    for (const e of list.slice(0, MAX_EDGES_PER_NODE)) keptEdge.add(e)
  }
  const edges = [...keptEdge]

  // 只连上一条边的节点单独标一下（前端可以把它们画得更暗，像「还没被激活的神经元」）
  const degree = new Map()
  for (const e of edges) {
    degree.set(e.a, (degree.get(e.a) || 0) + 1)
    degree.set(e.b, (degree.get(e.b) || 0) + 1)
  }
  for (const n of kept) n.degree = degree.get(n.id) || 0

  const counts = {
    nodes: kept.length,
    edges: edges.length,
    byKind: kept.reduce((acc, n) => { acc[n.kind] = (acc[n.kind] || 0) + 1; return acc }, {}),
    byEdge: edges.reduce((acc, e) => { acc[e.kind] = (acc[e.kind] || 0) + 1; return acc }, {}),
    isolated: kept.filter((n) => n.degree === 0).length,
    truncated: Math.max(0, nodes.length - kept.length)
  }

  return {
    revision: brainRevision(root),
    generatedAt: new Date().toISOString(),
    counts,
    nodes: kept,
    edges
  }
}

// ---- 进程内缓存：轮询 /brain 时内容没变就直接回上一次的图 ----
const cache = new Map()
const CACHE_TTL_MS = 800

/** buildBrainGraph 的带缓存版本（HTTP 端点用这个）。 */
export function brainGraph(root) {
  const rev = brainRevision(root)
  const hit = cache.get(root)
  const now = Date.now()
  if (hit && hit.revision === rev && now - hit.at < CACHE_TTL_MS) return hit.graph
  const graph = buildBrainGraph(root)
  cache.set(root, { revision: rev, graph, at: now })
  return graph
}

export function clearBrainCache() {
  cache.clear()
}

export const BRAIN = { KINDS, ZONES, MAX_EDGES_PER_NODE, TRIGGER_DF_MAX, USAGE, brainGraph, buildBrainGraph, brainRevision, clearBrainCache }

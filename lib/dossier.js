/**
 * v7「记忆卷宗」（dossier）：写时整理层 —— 把同一主题的多段历史情节聚成一卷。
 *
 * 为什么另辟蹊径：调阈值/加条数/换向量都是在**读时排序**上做加法——条目越多，候选池越大，
 * 排名与预算天然被同主题重复记忆挤占（诊断：同主题克隆让 recall@1 从 60.9% 掉到 0%）。
 * 卷宗层改在**写时**做整理：归档/重建时把同一主题的终稿情节聚类成 ds-* 卷宗，
 * 召回时同一卷宗命中 ≥2 条只占 1 个名额、只注入一段主题导览，详情按需 memory_read 下钻。
 * 原始情节一条不删、不改，卷宗只是 index/dossiers.jsonl 派生投影（可随时重建）。
 *
 * 纯规则、确定性、零外部依赖、零网络/LLM。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { runtimePaths, readJsonl, writeJsonlAtomic, writeJsonAtomic } from './fs.js'
import { tokenizeAll } from './lexical.js'
import { sanitizeTriggers } from './classify.js'

export const DOSSIER_PREFIX = 'ds-'
export const SCHEMA = 'dossier-v1'

export const DOSSIER_DEFAULTS = Object.freeze({
  minMembers: 3,
  maxMembers: 16,
  sim: 0.17,
  gistMembers: 4,
  chars: 260,
  maxPerRecall: 2
})

/** 工具名/脚手架词：它们在几乎每段会话的 triggers 里都出现，聚类时必须忽略。 */
const NOISE = new Set([
  'skill', 'plugin_manager', 'list_agents', 'agent_teams_status', 'agent_teams_create', 'agent_teams_edit_plan',
  'agent_teams_send_message', 'memory_search', 'memory_read', 'memory_correct', 'memory_rebuild', 'memory_health',
  'memory_semantic_status', 'memory_semantic_refresh', 'memory_alias_status', 'memory_alias_mine', 'memory_curate',
  'memory_capability', 'memory_knowledge', 'memory_knowledge_close', 'memory_knowledge_rollback', 'ops_bash',
  'ops_inspect_local_file', 'web_search', 'web_fetch', 'advanced_search', 'multi_search', 'research', 'free_search_test',
  'cordis_inspect', 'validate_dsh_ui', 'windows_desktop', 'plugin_add', 'ask_user_question', 'request_user_input',
  'subagent', 'subagent_fork', 'send_message', 'job_list', 'job_output', 'job_kill', 'read_image', 'apply_patch',
  'load_workspace_dependencies', 'todo_write', 'compress', 'decompress', 'read', 'write', 'grep', 'glob', 'pwsh',
  'edit', 'changed', 'approval', 'policy', 'ask', 'true', 'false', 'read_file', 'search_context', 'acp_status',
  'stop_sequences', 'update_goal', 'create_goal', 'get_goal', 'weather', 'platform_search', 'video_search'
])

const DOMAIN_LABELS = {
  memory: '记忆系统', workflow: '工作流', ops: '运维', research: '调研', office: '办公',
  data: '数据', dev: '开发', unclassified: '综合'
}
/** 领域名的同义别名：已在标题里表达过，不再重复进关键词串。 */
const DOMAIN_ALIASES = {
  memory: ['memory', 'dsh', 'dsh-memory', 'dsh-memory-spark', 'dsh-memory-lite'], workflow: ['workflow'], ops: ['ops'],
  research: ['research'], office: ['office', 'docx', 'xlsx', 'pptx', 'word', 'excel'], data: ['data'], dev: ['dev', 'code']
}

const sha1 = (text) => createHash('sha1').update(String(text)).digest('hex')

/** 读取终稿情节（draft 不参与聚类），与 router.loadEpisodes 同口径：同 sessionId 取最后一行。 */
function finalEpisodes(root) {
  const p = runtimePaths(root)
  const bySession = new Map()
  for (const row of readJsonl(p.indexFile)) {
    if (!row || !row.id) continue
    bySession.set(row.sessionId || row.id, row)
  }
  return [...bySession.values()].filter((e) => e.status !== 'draft')
}

export function dossierPath(root) {
  return path.join(runtimePaths(root).indexDir, 'dossiers.jsonl')
}

export function dossierMetaPath(root) {
  return path.join(runtimePaths(root).indexDir, 'dossiers.meta.json')
}

/** 终稿集合的指纹：成员/文本摘要变了就重建。只覆盖聚类输入，不随草稿或审计行抖动。 */
export function episodesFingerprint(episodes) {
  const parts = episodes
    .map((e) => [
      e.id,
      e.contentHash || e.updatedAt || '',
      e.title || '',
      // 触发词也是聚类输入：存量短语卫生清理后指纹必须变化，否则 ensureDossiers 会继续用旧卷宗。
      ...(Array.isArray(e.triggers) ? e.triggers.map((t) => String(t || '')) : [])
    ].join('\u001f'))
    .sort()
  return sha1(parts.join('|'))
}

// ---------------------------------------------------------------------------
// 向量与相似度（稀疏 tf-idf；倒排累计点积，避免 N² 次全量扫描）
// ---------------------------------------------------------------------------

/** 文档词袋：标题权重最高、摘要次之、话题标题再次、触发词最后。噪声工具名剔除。 */
function termCounts(episode) {
  const counts = new Map()
  const add = (text, weight) => {
    for (const t of tokenizeAll(String(text || ''))) {
      if (!t || t.length < 2 || NOISE.has(t)) continue
      counts.set(t, (counts.get(t) || 0) + weight)
    }
  }
  add(episode.title || '', 3)
  add(episode.summary || '', 1)
  for (const tp of Array.isArray(episode.topics) ? episode.topics : []) {
    add(tp?.title || '', 1)
    add(tp?.summary || '', 0.5)
  }
  for (const tr of Array.isArray(episode.triggers) ? episode.triggers : []) add(tr || '', 2)
  return counts
}

/** 建稀疏向量（L2 归一化）。返回 {tokens:Map<token,weight>}。 */
function buildVectors(episodes) {
  const raw = episodes.map(termCounts)
  const df = new Map()
  for (const counts of raw) for (const t of counts.keys()) df.set(t, (df.get(t) || 0) + 1)
  const N = episodes.length
  return raw.map((counts) => {
    const vec = new Map()
    let norm = 0
    for (const [t, c] of counts) {
      const idf = Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1
      // 亚线性 tf：关键词条常出现 5~10 次，线性 tf 会让复读的条目支配相似度
      const w = (1 + Math.log(c)) * idf
      if (w > 0) { vec.set(t, w); norm += w * w }
    }
    norm = Math.sqrt(norm) || 1
    for (const [t, w] of vec) vec.set(t, w / norm)
    return vec
  })
}

/** 所有相似度 ≥ threshold 的文档对（i<j）。 */
function similarPairs(vectors, threshold) {
  const N = vectors.length
  const postings = new Map()
  for (let i = 0; i < N; i++) {
    for (const [t, w] of vectors[i]) {
      let arr = postings.get(t)
      if (!arr) { arr = []; postings.set(t, arr) }
      arr.push([i, w])
    }
  }
  const dots = new Map()
  // 高 df 词多是通用词，丢弃以免制造虚假边。但小语料（N≤40，例如刚开始积累的新库）里
  // 几乎每个主题词都会出现在所有文档中——此时「人人都有」恰恰就是同主题信号，不能丢。
  // 大语料下放宽到 0.75N 也仍能保证极少数主题词不会覆盖全库。
  const maxDf = N <= 40 ? Infinity : Math.max(8, Math.floor(N * 0.75))
  for (const arr of postings.values()) {
    if (arr.length < 2 || arr.length > maxDf) continue
    for (let a = 0; a < arr.length; a++) {
      const [i, wi] = arr[a]
      for (let b = a + 1; b < arr.length; b++) {
        const [j, wj] = arr[b]
        if (i === j) continue
        const key = i < j ? i * N + j : j * N + i
        dots.set(key, (dots.get(key) || 0) + wi * wj)
      }
    }
  }
  const pairs = []
  for (const [key, sim] of dots) {
    if (sim < threshold) continue
    const i = Math.floor(key / N)
    const j = key % N
    pairs.push([i, j, sim])
  }
  pairs.sort((a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1])
  return pairs
}

function components(N, pairs) {
  const parent = Array.from({ length: N }, (_, i) => i)
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] } return x }
  for (const [i, j] of pairs) {
    const a = find(i); const b = find(j)
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b)
  }
  const groups = new Map()
  for (let i = 0; i < N; i++) {
    const r = find(i)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r).push(i)
  }
  return [...groups.values()]
}

/** 太大的一组按「种子 + 最相近成员」拆开（每卷 ≤ maxMembers），确定性。 */
function splitLarge(group, vectors, pairSim, maxMembers, floor) {
  const rest = new Set(group)
  const out = []
  while (rest.size) {
    // 种子：组内与其它成员相似度总和最高者（并列取下标小者）
    let seed = -1; let bestSum = -1
    for (const i of [...rest].sort((a, b) => a - b)) {
      let sum = 0
      for (const j of rest) if (i !== j) sum += pairSim(i, j) || 0
      if (sum > bestSum) { bestSum = sum; seed = i }
    }
    rest.delete(seed)
    const scored = [...rest].map((i) => [i, pairSim(seed, i) || 0]).filter(([, s]) => s >= floor).sort((a, b) => b[1] - a[1] || a[0] - b[0])
    const members = [seed, ...scored.slice(0, maxMembers - 1).map(([i]) => i)]
    for (const i of members) rest.delete(i)
    out.push(members)
  }
  return out
}

/** 卷宗标题：领域中文名 · 最具代表性的 2~3 个关键词（来自成员 trigger 的公共词，去冗余/去噪）。 */
function labelOf(members, domainCounts) {
  const domain = [...domainCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'unclassified'
  const df = new Map()
  for (const e of members) {
    const seen = new Set()
    for (const raw of [...(Array.isArray(e.triggers) ? e.triggers : []), ...(Array.isArray(e.domains) ? e.domains : [])]) {
      // 标题选成员公开的整条触发词，而不是把触发词再切成 bigram：
      // 后者会产生「件优 / 化缓」这类跨词碎片，且同分时受 ICU 中文排序影响而因机器而异。
      for (const piece of String(raw || '').split(/[\/,，、;；|\r\n\t]+/)) {
        const t = piece.trim().replace(/\s+/g, ' ').toLowerCase()
        if (!t || t.length > 24 || t.length < 2 || NOISE.has(t) || seen.has(t)) continue
        if (!tokenizeAll(t).some((tok) => tok.length >= 2 && !NOISE.has(tok))) continue
        seen.add(t)
        df.set(t, (df.get(t) || 0) + 1)
      }
    }
  }
  const ranked = [...df.entries()].filter(([, n]) => n >= 2).sort((a, b) =>
    b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const base = DOMAIN_LABELS[domain] || DOMAIN_LABELS.unclassified
  const aliases = DOMAIN_ALIASES[domain] || []
  const redundant = (t) => base.includes(t) || t.includes(base) || aliases.includes(t)
  const picked = []
  for (const [t] of ranked) {
    if (picked.length >= 3) break
    if (redundant(t)) continue
    if (picked.some((p) => p.includes(t) || t.includes(p))) continue
    picked.push(t)
  }
  return picked.length ? `${base} · ${picked.join('/')}` : base
}

/**
 * 纯函数：从终稿情节列表构建卷宗（不读写盘）。
 * @returns {{dossiers: object[], stats: object}}
 */
export function buildDossiersFromEpisodes(episodes, opts = {}) {
  const opt = { ...DOSSIER_DEFAULTS, ...opts }
  const list = Array.isArray(episodes) ? episodes.filter((e) => e && e.id && e.status !== 'draft') : []
  const stats = { episodes: list.length, edges: 0, clusters: 0, membersCovered: 0, skipped: 0 }
  if (list.length < opt.minMembers) return { dossiers: [], stats }
  list.sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const vectors = buildVectors(list)
  const pairs = similarPairs(vectors, opt.sim)
  stats.edges = pairs.length
  const N = list.length
  const simOf = new Map()
  for (const [i, j, s] of pairs) simOf.set(i < j ? i * N + j : j * N + i, s)
  const pairSim = (i, j) => simOf.get(i < j ? i * N + j : j * N + i) || 0
  const raw = components(N, pairs)
  const groups = []
  for (const g of raw) {
    if (g.length < opt.minMembers) continue
    if (g.length > opt.maxMembers) {
      for (const part of splitLarge(g, vectors, pairSim, opt.maxMembers, opt.sim * 0.75)) {
        if (part.length >= opt.minMembers) groups.push(part)
      }
    } else groups.push(g)
  }
  const dossiers = []
  for (const idxs of groups) {
    const members = idxs.map((i) => list[i])
    // 组内中心度：与其它成员相似度之和
    const centrality = new Map(idxs.map((i) => [i, idxs.filter((j) => j !== i).reduce((s, j) => s + pairSim(i, j), 0)]))
    idxs.sort((a, b) => centrality.get(b) - centrality.get(a) || String(list[a].id).localeCompare(String(list[b].id)))
    const domainCounts = new Map()
    for (const e of members) for (const d of (Array.isArray(e.domains) ? e.domains : [])) if (d) domainCounts.set(d, (domainCounts.get(d) || 0) + 1)
    const memberIds = idxs.map((i) => list[i].id)
    const id = DOSSIER_PREFIX + sha1(memberIds.slice().sort().join(',')).slice(0, 8)
    const updatedAt = members.map((e) => e.updatedAt || e.archivedAt || e.createdAt || '').filter(Boolean).sort().pop() || null
    const createdAt = members.map((e) => e.createdAt || e.archivedAt || '').filter(Boolean).sort()[0] || null
    // 卷宗触发词：成员公共的完整可读短语（df 降序），上限 16。
    // 2026-12-21：旧实现把成员 triggers 再 tokenizeAll 成 bigram，等于把已修好的短语又切碎；
    // 现在成员 triggers 本身就是短语，直接用整条，不再二次分词制造「人说/件优」。
    const tdf = new Map()
    for (const e of members) {
      const seen = new Set()
      for (const tr of Array.isArray(e.triggers) ? e.triggers : []) {
        const t = String(tr || '').trim().replace(/\s+/g, ' ').toLowerCase()
        if (!t || t.length < 2 || NOISE.has(t) || seen.has(t)) continue
        seen.add(t); tdf.set(t, (tdf.get(t) || 0) + 1)
      }
    }
    const ordered = [...tdf.entries()].sort((a, b) =>
      b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    ).map(([t]) => t)
    const triggers = sanitizeTriggers(ordered, { limit: 16, maxChars: 36 })
    dossiers.push({
      id,
      schema: SCHEMA,
      title: labelOf(members, domainCounts),
      domains: [...domainCounts.entries()].sort((a, b) => b[1] - a[1]).map(([d]) => d),
      triggers,
      size: members.length,
      memberIds,
      members: members.map((e) => ({ id: e.id, title: e.title || e.id, updatedAt: e.updatedAt || e.archivedAt || e.createdAt || null })),
      createdAt,
      updatedAt
    })
    stats.membersCovered += members.length
  }
  dossiers.sort((a, b) => b.size - a.size || String(a.id).localeCompare(String(b.id)))
  stats.clusters = dossiers.length
  stats.skipped = N - stats.membersCovered
  return { dossiers, stats }
}

/**
 * 重建并落盘卷宗索引（archive / rebuild 后调用，或 ensure 发现指纹不一致时调用）。
 * fail-open：任何异常返回 {ok:false}，绝不阻断归档或检索。
 */
export function rebuildDossiers(root, opts = {}) {
  try {
    const p = runtimePaths(root)
    const episodes = finalEpisodes(root)
    const fingerprint = episodesFingerprint(episodes)
    const { dossiers, stats } = buildDossiersFromEpisodes(episodes, opts)
    writeJsonlAtomic(dossierPath(root), dossiers)
    writeJsonAtomic(dossierMetaPath(root), {
      schema: SCHEMA,
      fingerprint,
      builtAt: new Date().toISOString(),
      episodes: episodes.length,
      clusters: dossiers.length,
      membersCovered: stats.membersCovered,
      params: { ...DOSSIER_DEFAULTS, ...opts }
    })
    return { ok: true, dossiers, fingerprint, stats }
  } catch (err) {
    return { ok: false, dossiers: [], error: String(err?.message || err) }
  }
}

/** 读取已建卷宗索引（无文件 → []）。 */
export function loadDossiers(root) {
  try {
    return readJsonl(dossierPath(root)).filter((d) => d && d.id)
  } catch { return [] }
}

/**
 * 保证卷宗索引与当前终稿一致：meta 指纹一致直接返回已有索引；不一致（或缺失）→ 重建。
 * 只在终稿集合变化后的第一次检索触发一次重建；fail-open 返回 []。
 */
export function ensureDossiers(root, opts = {}) {
  try {
    const episodes = finalEpisodes(root)
    if (episodes.length < (opts.minMembers ?? DOSSIER_DEFAULTS.minMembers)) return []
    const fp = episodesFingerprint(episodes)
    const metaFile = dossierMetaPath(root)
    const want = {
      minMembers: opts.minMembers ?? DOSSIER_DEFAULTS.minMembers,
      maxMembers: opts.maxMembers ?? DOSSIER_DEFAULTS.maxMembers,
      sim: opts.sim ?? DOSSIER_DEFAULTS.sim
    }
    if (existsSync(metaFile) && existsSync(dossierPath(root))) {
      try {
        const meta = JSON.parse(readFileSync(metaFile, 'utf8').replace(/^\uFEFF/, ''))
        const sameParams = meta && meta.params && meta.params.sim === want.sim
          && meta.params.minMembers === want.minMembers && meta.params.maxMembers === want.maxMembers
        if (meta && meta.fingerprint === fp && sameParams) {
          // meta 是提交标记（先写索引后写 meta，两次落盘可能相隔几毫秒，不能拿 mtime 比大小）。
          // 索引被截断/手删时用「行数 == meta.clusters」兜底，不一致则重建。
          const ds = loadDossiers(root)
          if (ds.length === Number(meta.clusters ?? -1)) return ds
        }
      } catch { /* meta 坏了 → 重建 */ }
    }
    const res = rebuildDossiers(root, opts)
    return res.ok ? res.dossiers : []
  } catch { return [] }
}

/** 卷宗详情（memory_read 用）。 */
export function readDossier(root, id) {
  if (!String(id || '').startsWith(DOSSIER_PREFIX)) return null
  const d = loadDossiers(root).find((x) => x.id === id)
  if (!d) return null
  const lines = [
    `# 卷宗：${d.title || d.id}`,
    '',
    `记忆卷宗 · ${d.size} 条历史情节 · 更新于 ${d.updatedAt || '—'}`,
    `主题词：${(d.triggers || []).join('、') || '—'}`,
    '',
    '## 成员情节（按主题中心度排序，可分别 memory_read）',
    ''
  ]
  for (const m of d.members || []) {
    lines.push(`- [${m.id}] ${m.title}${m.updatedAt ? `（${String(m.updatedAt).slice(0, 10)}）` : ''}`)
  }
  lines.push('', '> 卷宗是自动整理的派生索引（dsh-memory-spark），成员情节的原文仍是各自 memory_read id=<ep-id>。')
  return { id: d.id, title: `卷宗：${d.title || d.id}`, content: lines.join('\n'), meta: d }
}

/** 供诊断/面板：卷宗概览。 */
export function dossierSummary(root) {
  const dossiers = loadDossiers(root)
  let meta = null
  try { meta = JSON.parse(readFileSync(dossierMetaPath(root), 'utf8').replace(/^\uFEFF/, '')) } catch { meta = null }
  return {
    clusters: dossiers.length,
    membersCovered: dossiers.reduce((s, d) => s + (d.size || 0), 0),
    dossiers: dossiers.map((d) => ({ id: d.id, title: d.title, size: d.size, domains: d.domains, updatedAt: d.updatedAt })),
    meta
  }
}

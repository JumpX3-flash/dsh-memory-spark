// lib/brain.js（缸中之脑 / 记忆神经系统建图）自测。
// 运行：node test/brain.test.mjs
//
// 这张图是**只读投影**：不写记忆文件、不参与召回打分。所以这里重点守三件事：
//   1) 数据坏了不能把面板拖死（单源坏 → 降级，全空 → 空图）；
//   2) 边的形状必须干净（无自环、无重复、无悬空、每节点度有上限）；
//   3) revision 必须真的跟着内容变——前端靠它判断「模型更新了」并重排。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic } from '../lib/fs.js'
import { buildBrainGraph, brainRevision, brainGraph, clearBrainCache, BRAIN } from '../lib/brain.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

function freshRoot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-brain-'))
  ensureLayout(tmp)
  return tmp
}

/** 往临时根里写一份可控的记忆库。 */
function seed(root, { episodes = [], prefs = [], caps = [], kns = [] } = {}) {
  const p = runtimePaths(root)
  writeJsonlAtomic(p.indexFile, episodes)
  writeJsonlAtomic(p.preferencesFile, prefs)
  writeJsonlAtomic(p.capIndexFile, caps)
  writeJsonlAtomic(p.knowledgeIndexFile, kns)
}

const ep = (id, extra = {}) => ({
  id, sessionId: `s-${id}`, title: `会话 ${id}`, turns: 4, triggers: [], tags: [], scope: 'global', ...extra
})
const prefRow = (id, extra = {}) => ({
  id, kind: 'pref', key: `偏好 ${id}`, value: 'v', status: 'active', triggers: [], tags: [], scope: 'global', ...extra
})
const capRow = (id, extra = {}) => ({
  id, name: `能力 ${id}`, status: 'active', version: 1, triggers: [], domains: [], scripts: [], ...extra
})
const knRow = (id, extra = {}) => ({
  id, kind: 'kn', status: 'active', title: `知识 ${id}`, triggers: [], domain: '', hits: 0, ...extra
})

// ---------------------------------------------------------------- 形状与降级
await check('B01 空库：返回空图且不抛错', async () => {
  const root = freshRoot()
  const g = buildBrainGraph(root)
  assert.equal(g.nodes.length, 0)
  assert.equal(g.edges.length, 0)
  assert.equal(g.counts.nodes, 0)
  assert.equal(typeof g.revision, 'string')
  assert.ok(g.revision.length > 0)
})

await check('B02 数据文件损坏：降级为空图而不是抛错', async () => {
  const root = freshRoot()
  const p = runtimePaths(root)
  fs.writeFileSync(p.indexFile, '{不是 JSON\n也不是\n', 'utf8')
  fs.writeFileSync(p.capIndexFile, '[]\n', 'utf8')
  const g = buildBrainGraph(root) // 不应 throw
  assert.ok(Array.isArray(g.nodes))
})

await check('B03 五类节点齐全，kind 与 zone 对应', async () => {
  const root = freshRoot()
  seed(root, {
    episodes: [ep('ep-1')],
    prefs: [prefRow('pref-1'), prefRow('habit-1', { kind: 'habit' })],
    caps: [capRow('cap-1')],
    kns: [knRow('kn-1')]
  })
  const g = buildBrainGraph(root)
  const kinds = new Set(g.nodes.map((n) => n.kind))
  for (const k of ['episode', 'pref', 'habit', 'cap', 'kn']) assert.ok(kinds.has(k), `缺 ${k}`)
  for (const n of g.nodes) {
    assert.ok(n.zone === BRAIN.ZONES[n.kind], `${n.kind} 的 zone 应为 ${BRAIN.ZONES[n.kind]}`)
    assert.ok(n.weight > 0, `${n.id} 权重应为正`)
    assert.ok(n.label.length > 0, `${n.id} 应有标签`)
    assert.ok(Number.isInteger(n.degree) && n.degree >= 0)
  }
})

// ---------------------------------------------------------------- 三类边
await check('B04 derived 边：能力源自某会话 → 建因果边且权重最高', async () => {
  const root = freshRoot()
  seed(root, {
    episodes: [ep('ep-a', { sessionId: 'session-a' })],
    caps: [capRow('cap-a', { sourceSessions: ['session-a'] })]
  })
  const g = buildBrainGraph(root)
  const e = g.edges.find((x) => x.kind === 'derived')
  assert.ok(e, '应有一条 derived 边')
  assert.deepEqual([e.a, e.b].sort(), ['cap-a', 'ep-a'].sort())
  assert.equal(e.w, 3.2)
})

await check('B05 derived 边：知识源自某 episode', async () => {
  const root = freshRoot()
  seed(root, { episodes: [ep('ep-b')], kns: [knRow('kn-b', { sourceEpisodeId: 'ep-b' })] })
  const g = buildBrainGraph(root)
  const e = g.edges.find((x) => x.kind === 'derived')
  assert.ok(e, '应有 derived 边')
  assert.deepEqual([e.a, e.b].sort(), ['ep-b', 'kn-b'].sort())
})

await check('B06 trigger 边：稀有共同触发词建边，越稀有越强', async () => {
  const root = freshRoot()
  seed(root, {
    episodes: [ep('ep-c', { triggers: ['缸中之脑'] }), ep('ep-d', { triggers: ['缸中之脑'] })],
    prefs: [prefRow('pref-c', { triggers: ['缸中之脑'] })]
  })
  const g = buildBrainGraph(root)
  const te = g.edges.filter((x) => x.kind === 'trigger')
  // 三者两两相连 → 3 条
  assert.equal(te.length, 3)
  // df=3 → 1.6/3 ≈ 0.53，被夹到下限 0.6
  for (const e of te) assert.ok(e.w >= 0.6 && e.w <= 1.6, `权重越界：${e.w}`)
})

await check('B07 trigger 边：通用触发词（df 超上限）不建边', async () => {
  const root = freshRoot()
  const many = Array.from({ length: BRAIN.TRIGGER_DF_MAX + 2 }, (_, i) => ep(`ep-g${i}`, { triggers: ['通用词'] }))
  seed(root, { episodes: many })
  const g = buildBrainGraph(root)
  assert.equal(g.edges.filter((x) => x.kind === 'trigger').length, 0, '通用词不该连成毛球')
})

await check('B08 domain 边：同类标签仅弱牵引', async () => {
  const root = freshRoot()
  seed(root, {
    caps: [capRow('cap-x', { domains: ['记忆'] }), capRow('cap-y', { domains: ['记忆'] })]
  })
  const g = buildBrainGraph(root)
  const de = g.edges.filter((x) => x.kind === 'domain')
  assert.equal(de.length, 1)
  assert.ok(de[0].w <= 0.5, 'domain 边应最弱')
})

// ---------------------------------------------------------------- 图的卫生
await check('B09 边集干净：无自环、无重复、无悬空', async () => {
  const root = freshRoot()
  seed(root, {
    episodes: [ep('ep-1', { triggers: ['a', 'b'] }), ep('ep-2', { triggers: ['a', 'b'] }), ep('ep-3', { triggers: ['b'] })],
    prefs: [prefRow('pref-1', { triggers: ['b'] })],
    caps: [capRow('cap-1', { sourceSessions: ['s-ep-1'], domains: ['a'] })]
  })
  const g = buildBrainGraph(root)
  const ids = new Set(g.nodes.map((n) => n.id))
  const seen = new Set()
  for (const e of g.edges) {
    assert.notEqual(e.a, e.b, `自环：${e.a}`)
    assert.ok(ids.has(e.a) && ids.has(e.b), `悬空边：${e.a}->${e.b}`)
    const k = [e.a, e.b].sort().join('|')
    assert.ok(!seen.has(k), `重复边：${k}`)
    seen.add(k)
    assert.ok(e.w > 0)
  }
})

await check('B10 每节点度数不超过上限', async () => {
  const root = freshRoot()
  // 造一个全连通的团，逼出度上限
  const eps = Array.from({ length: 10 }, (_, i) => ep(`ep-h${i}`, { triggers: ['同词'] }))
  seed(root, { episodes: eps })
  const g = buildBrainGraph(root)
  for (const n of g.nodes) {
    assert.ok(n.degree <= BRAIN.MAX_EDGES_PER_NODE, `${n.id} 度数 ${n.degree} 超上限`)
  }
})

await check('B11 孤立节点被计数而不是被丢弃', async () => {
  const root = freshRoot()
  seed(root, { episodes: [ep('ep-lone'), ep('ep-pair', { triggers: ['only'] }), ep('ep-pair2', { triggers: ['only'] })] })
  const g = buildBrainGraph(root)
  assert.equal(g.nodes.length, 3, '孤立节点必须保留（要画成未激活的神经元）')
  assert.ok(g.counts.isolated >= 1)
})

await check('B12 节点上限生效并如实报告截断数', async () => {
  const root = freshRoot()
  const eps = Array.from({ length: 12 }, (_, i) => ep(`ep-t${i}`))
  seed(root, { episodes: eps })
  const g = buildBrainGraph(root, { maxNodes: 5 })
  assert.equal(g.nodes.length, 5)
  assert.equal(g.counts.truncated, 7)
})

// ---------------------------------------------------------------- 版本与缓存
await check('B13 revision 随内容变化，内容不变则稳定', async () => {
  const root = freshRoot()
  seed(root, { episodes: [ep('ep-r1')] })
  const r1 = brainRevision(root)
  assert.equal(brainRevision(root), r1, '同一内容两次应一致')
  seed(root, { episodes: [ep('ep-r1'), ep('ep-r2')] })
  assert.notEqual(brainRevision(root), r1, '内容变了 revision 必须变')
})

await check('B14 brainGraph 缓存：同 revision 复用、revision 变了重算', async () => {
  clearBrainCache()
  const root = freshRoot()
  seed(root, { episodes: [ep('ep-c1')] })
  const g1 = brainGraph(root)
  const g2 = brainGraph(root)
  assert.equal(g1, g2, '未变时应返回同一对象（省重算）')
  seed(root, { episodes: [ep('ep-c1'), ep('ep-c2')] })
  const g3 = brainGraph(root)
  assert.notEqual(g1, g3, '内容变了应重算')
  assert.equal(g3.nodes.length, 2)
})

// ---------------------------------------------------------------- 真实库冒烟
await check('B15 真实库（若存在）能建出图且指标合理', async () => {
  const realRoot = process.env.DSH_MEMORY_ROOT || path.join(os.homedir(), '.dsh', 'memory')
  if (!fs.existsSync(path.join(realRoot, 'index'))) { console.log('   (跳过：本机无真实记忆区)'); return }
  const g = buildBrainGraph(realRoot) // 只读，绝不写
  assert.ok(g.nodes.length > 0, '真实库不该是空图')
  assert.equal(g.counts.nodes, g.nodes.length)
  assert.equal(g.counts.edges, g.edges.length)
  // 真实库必然有跨类因果边（能力/知识都是从会话里长出来的）
  assert.ok(g.counts.byEdge.derived > 0 || g.counts.byKind.cap === 0, '真实库应有 derived 边')
})

// ---------------------------------------------------------------- 使用度（v6.3）
const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString()
/** 往 audit/ 里写使用度账本；行形状与 fs.js 的 readUsageIndex 严格对齐。 */
function writeAudit(root, { reads = [], calls = [], caps = [] } = {}) {
  const dir = runtimePaths(root).auditDir
  fs.mkdirSync(dir, { recursive: true })
  if (reads.length) fs.writeFileSync(path.join(dir, 'reads.jsonl'), reads.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  if (calls.length) fs.writeFileSync(path.join(dir, 'calls.jsonl'), calls.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  if (caps.length) fs.writeFileSync(path.join(dir, 'capability-usage.jsonl'), caps.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}
const nodeById = (g, id) => g.nodes.find((n) => n.id === id)

await check('B16 没有使用度账本：usage/heat 记 0，weight 回到旧口径（不加权）', async () => {
  const root = freshRoot()
  seed(root, { prefs: [prefRow('pref-a'), prefRow('pref-b')] })
  const g = buildBrainGraph(root)
  for (const n of g.nodes) {
    assert.equal(n.usage, 0, '没有证据就该是 0，不许给新条目编一个初始值')
    assert.equal(n.heat, 0)
    assert.equal(n.recalls, 0)
    assert.equal(n.reads, 0)
    assert.equal(n.weight, n.baseWeight, '无证据时 weight 必须等于 baseWeight')
  }
})

await check('B17 读开强于注入，且同类内归一（最高者 usage=1）', async () => {
  const root = freshRoot()
  seed(root, { prefs: [prefRow('pref-read'), prefRow('pref-seen')] })
  writeAudit(root, {
    reads: [1, 2, 3].map(() => ({ kind: 'read', id: 'pref-read', ts: iso(1) })),
    calls: [1, 2, 3].map(() => ({ kind: 'recall', hits: ['pref-seen'], ts: iso(1) }))
  })
  const g = buildBrainGraph(root)
  const a = nodeById(g, 'pref-read')
  const b = nodeById(g, 'pref-seen')
  assert.equal(a.reads, 3)
  assert.equal(a.recalls, 0)
  assert.equal(b.recalls, 3)
  assert.equal(b.reads, 0)
  assert.equal(a.usage, 1, '同类最大者归一为 1')
  assert.ok(b.usage < a.usage, '注入 3 次的价值必须低于读开 3 次')
  assert.ok(a.weight > b.weight)
  assert.equal(a.baseWeight, b.baseWeight, '两者原始权重相同，差异只能来自使用度')
})

await check('B18 heat 按半衰期衰减：60 天前的读 ≈ 今天读的 1/4', async () => {
  const root = freshRoot()
  seed(root, { prefs: [prefRow('pref-old'), prefRow('pref-new')] })
  writeAudit(root, {
    reads: [
      { kind: 'read', id: 'pref-old', ts: iso(60) },
      { kind: 'read', id: 'pref-new', ts: iso(0) }
    ]
  })
  const g = buildBrainGraph(root)
  const old = nodeById(g, 'pref-old')
  const now = nodeById(g, 'pref-new')
  assert.equal(old.usage, now.usage, '累计证据量相同（都是一次读开）')
  assert.equal(now.heat, 1)
  assert.ok(Math.abs(old.heat - 0.25) < 0.02, `60 天前应衰减到约 0.25，实际 ${old.heat}`)
  // 尺寸只看累计证据量，所以两者一样大；「近期还在用」全部由 heat（亮度）承担——
  // 这正是「大而暗 = 曾经的核心、现在闲置」那一格能画出来的原因。
  assert.equal(now.weight, old.weight, '累计使用量相同 → 一样大')
  assert.ok(now.heat > old.heat, '近期用过的那条更亮')
})

await check('B19 使用度加权有界（≤1.45 倍）、能力净省 token 可见、revision 跟着账本变', async () => {
  const root = freshRoot()
  seed(root, { prefs: [prefRow('pref-a'), prefRow('pref-b')], caps: [capRow('cap-a')] })
  const r0 = brainRevision(root)
  writeAudit(root, {
    reads: Array.from({ length: 6 }, () => ({ kind: 'read', id: 'pref-a', ts: iso(1) })),
    caps: [{ at: iso(1), capId: 'cap-a', source: 'read', buildTokens: 2702, loadedTokens: 514, savedTokens: 2188 }]
  })
  const g = buildBrainGraph(root)
  const hot = nodeById(g, 'pref-a')
  assert.ok(hot.weight <= hot.baseWeight * 1.45 + 1e-9, '放大倍数必须有上限，否则常用条目会吃掉整张图')
  assert.equal(nodeById(g, 'cap-a').savedTokens, 2188)
  assert.notEqual(brainRevision(root), r0, '账本变了 revision 也要变，否则前端永远画不出新亮度')
})

// ---------------------------------------------------------------- 收尾
for (const [status, name, detail] of results) {
  console.log(`${status === 'PASS' ? '✅' : '❌'} ${name}${detail ? `\n   ${detail}` : ''}`)
}
const failed = results.filter((r) => r[0] === 'FAIL').length
console.log(`\n${failed === 0 ? 'brain PASS' : 'brain FAIL'}: ${passed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)

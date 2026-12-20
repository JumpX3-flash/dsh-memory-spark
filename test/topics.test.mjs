// v4 ③ 长会话话题切分（lib/topics.js + router/brain 接线）自测。
// 运行：node test/topics.test.mjs
//
// 守四件事：
//   1) 切分规则：显式切换词必切；语义漂移才切；回指/接续词不切；
//   2) 子节点形状：id = `<episodeId>#t<n>`，带独立 title/summary/triggers；
//   3) 检索链路：话题能被独立命中（父没命中也行），memory_read 能按话题 id 下钻；父 episode 原有行为不变；
//   4) 向后兼容：没有 topics 字段的旧 episode 一切照旧；单话题会话不写 topics。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic } from '../lib/fs.js'
import { splitTopicSegments, buildTopics, MAX_TOPICS, exchangesOf } from '../lib/topics.js'
import { extractFeatures } from '../lib/archive.js'
import { searchMemories, readMemory, collectTriggerRows } from '../lib/router.js'
import { buildBrainGraph } from '../lib/brain.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

function freshRoot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-topics-'))
  ensureLayout(tmp)
  return tmp
}

/** 用 user/assistant 交替的纯文本构造会话（不走事件格式，直测切分）。 */
function featuresOf(lines) {
  const exchanges = []
  let turns = 0
  for (const [role, text] of lines) {
    exchanges.push({ role, text })
    if (role === 'user') turns++
  }
  return { exchanges, userTexts: exchanges.filter((x) => x.role === 'user').map((x) => x.text), assistantTexts: exchanges.filter((x) => x.role === 'assistant').map((x) => x.text), turns }
}

const LONG_A = '请帮我看看 PostgreSQL 的索引为什么没有走，查询计划里 Seq Scan 的成本很高，表有三千万行'
const LONG_B = '我家阳台的月季花最近叶子发黄，浇水频率是两天一次，光照大概每天五小时，应该怎么处理'

// ---------------------------------------------------------------- 切分规则
await check('T01 显式切换词（另外/换个话题）一定切开', async () => {
  const f = featuresOf([
    ['user', '这是什么函数'],
    ['assistant', '这是求和函数'],
    ['user', '另外帮我看看日志'],
    ['assistant', '日志在目录里'],
    ['user', '换个话题，晚饭吃什么'],
    ['assistant', '可以吃面']
  ])
  const segs = splitTopicSegments(f)
  assert.equal(segs.length, 3)
})

await check('T02 语义漂移：两个足够长且无共同实词的话题自动切开', async () => {
  const f = featuresOf([
    ['user', LONG_A],
    ['assistant', '建议先看索引选择率和统计信息'],
    ['user', LONG_B],
    ['assistant', '可能是缺铁，用硫酸亚铁试试']
  ])
  const segs = splitTopicSegments(f)
  assert.equal(segs.length, 2)
  assert.ok(segs[0].userChars > 0 && segs[1].userChars > 0)
})

await check('T03 明确接续/回指/过短消息不切', async () => {
  const f = featuresOf([
    ['user', LONG_A],
    ['assistant', '建议先看索引选择率和统计信息'],
    ['user', '那它的统计信息怎么更新'],
    ['assistant', '用 ANALYZE'],
    ['user', '刚才你说的成本是什么意思'],
    ['assistant', '就是估算的行数代价'],
    ['user', '好的，谢谢'],
    ['assistant', '不客气']
  ])
  assert.equal(splitTopicSegments(f).length, 1)
})

await check('T04 单话题会话：buildTopics 返回空数组（调用方不写 topics 字段）', async () => {
  const f = featuresOf([['user', 'pnpm 怎么安装依赖'], ['assistant', 'pnpm install']])
  assert.deepEqual(buildTopics(f, { id: 'ep-x', title: 'pnpm' }), [])
})

await check('T05 话题子节点形状：id 格式、字段齐全、数量守恒', async () => {
  const f = featuresOf([
    ['user', LONG_A],
    ['assistant', '建议先看索引选择率和统计信息'],
    ['user', LONG_B],
    ['assistant', '可能是缺铁，用硫酸亚铁试试']
  ])
  const topics = buildTopics(f, { id: 'ep-abc123', title: '数据库与园艺' })
  assert.equal(topics.length, 2)
  assert.equal(topics[0].id, 'ep-abc123#t1')
  assert.equal(topics[1].id, 'ep-abc123#t2')
  for (const tp of topics) {
    assert.ok(tp.title && tp.title.length <= 28)
    assert.ok(tp.summary && tp.summary.startsWith('需求：'))
    assert.ok(Array.isArray(tp.triggers) && tp.triggers.length > 0)
    assert.ok(tp.userCount >= 1)
  }
  // 两段 user 消息总数守恒
  assert.equal(topics.reduce((n, t) => n + t.userCount, 0), 2)
})

await check('T06 超过 MAX_TOPICS：合并相邻最小段，话题数不超过上限', async () => {
  const lines = []
  for (let i = 0; i < 14; i++) {
    lines.push(['user', `换个话题，第${i}个问题的内容稍微长一点提到${['苹果', '香蕉', '橘子', '葡萄', '西瓜', '菠萝', '芒果', '草莓', '樱桃', '桃子', '梨子', '柠檬', '橙子', '柚子'][i]}`])
    lines.push(['assistant', `好的，第${i}个答复`])
  }
  const segs = splitTopicSegments(featuresOf(lines))
  assert.ok(segs.length <= MAX_TOPICS, `实际 ${segs.length} 段`)
  const topics = buildTopics(featuresOf(lines), { id: 'ep-many', title: '很多话题' })
  assert.ok(topics.length <= MAX_TOPICS)
})

await check('T07 exchangesOf：优先 features.exchanges；没有时退回 userTexts/assistantTexts', async () => {
  const a = exchangesOf({ exchanges: [{ role: 'user', text: 'u1' }, { role: 'assistant', text: 'a1' }] })
  assert.deepEqual(a.map((x) => x.text), ['u1', 'a1'])
  const b = exchangesOf({ userTexts: ['u1', 'u2'], assistantTexts: ['a1'] })
  assert.deepEqual(b.map((x) => x.role), ['user', 'assistant', 'user'])
  // extractFeatures 产出的 exchanges 按时间顺序
  const feats = extractFeatures([
    { type: 'user/message', data: { content: [{ type: 'text', text: '第一问' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一答' }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '第二问' }] } }
  ])
  assert.deepEqual(feats.exchanges.map((x) => x.role), ['user', 'assistant', 'user'])
  assert.equal(feats.exchanges[0].text, '第一问')
})

// ---------------------------------------------------------------- 检索链路
function seedRoot() {
  const root = freshRoot()
  const p = runtimePaths(root)
  const parent = {
    id: 'ep-db000001', sessionId: 's-db', title: '数据库调优与阳台园艺', turns: 8,
    triggers: ['PostgreSQL 索引', '数据库调优'], tags: ['技术'], scope: 'global', summary: '整场会话总摘要：数据库与园艺',
    archivedAt: '2026-12-01T00:00:00.000Z',
    topics: [
      { id: 'ep-db000001#t1', index: 1, title: '红烧肉做法', summary: '需求：红烧肉怎么做；结论：先炒糖色再小火慢炖收汁', triggers: ['红烧肉', '炒糖色'], domains: [], userCount: 3, userChars: 40 },
      { id: 'ep-db000001#t2', index: 2, title: '阳台月季黄叶', summary: '需求：月季叶子发黄；结论：缺铁用硫酸亚铁', triggers: ['月季黄叶', '硫酸亚铁'], domains: [], userCount: 2, userChars: 30 }
    ]
  }
  const legacy = {
    id: 'ep-old00002', sessionId: 's-old', title: '老数据会话', turns: 4, triggers: ['旧版触发词'], tags: [], scope: 'global',
    summary: '没有 topics 字段的旧 episode', archivedAt: '2026-11-01T00:00:00.000Z'
  }
  writeJsonlAtomic(p.indexFile, [parent, legacy])
  return root
}

await check('T08 话题独立命中：父节点没命中时，用话题自己的触发词命中并带 topicId', async () => {
  const root = seedRoot()
  const res = searchMemories(root, '红烧肉 做法', { trackReuse: false })
  const hit = res.hits.find((h) => h.id === 'ep-db000001')
  assert.ok(hit, '话题应被命中')
  assert.equal(hit.kind, 'ep')
  assert.equal(hit.topicId, 'ep-db000001#t1')
  assert.ok(hit.title.includes('红烧肉做法'), `title=${hit.title}`)
  assert.ok(hit.title.includes('›'))
  assert.ok(hit.text.includes('先炒糖色'))
  assert.ok(hit.triggers.includes('红烧肉'))
})

await check('T09 父节点分更高时仍走父节点（不带 topicId）', async () => {
  const root = seedRoot()
  const parentRes = searchMemories(root, '数据库调优', { trackReuse: false })
  const ph = parentRes.hits.find((h) => h.id === 'ep-db000001')
  assert.ok(ph)
  assert.equal(ph.topicId, undefined)
  assert.equal(ph.title, '数据库调优与阳台园艺')
  // 旧 episode 不带 topics，照常命中
  const oldRes = searchMemories(root, '旧版触发词', { trackReuse: false })
  assert.ok(oldRes.hits.some((h) => h.id === 'ep-old00002' && h.topicId === undefined))
})

await check('T10 memory_read 按话题 id 下钻，返回话题摘要 + 父 episode 指针', async () => {
  const root = seedRoot()
  const r = readMemory(root, 'ep-db000001#t1')
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'ep')
  assert.match(r.title, /红烧肉做法/)
  assert.ok(r.content.includes('先炒糖色'))
  assert.equal(r.meta.episodeId, 'ep-db000001')
  assert.equal(r.meta.episodeTitle, '数据库调优与阳台园艺')
  // 父 episode 本身照旧可读，meta 里带 topics
  const pr = readMemory(root, 'ep-db000001')
  assert.equal(pr.ok, true)
  assert.equal(pr.meta.topics.length, 2)
  // 不存在的话题 id 不报错崩溃
  assert.equal(readMemory(root, 'ep-db000001#t9').ok, false)
  assert.equal(readMemory(root, 'ep-nope#t1').ok, false)
})

await check('T11 倒排：话题触发词进 triggers 表，id 用话题 id', async () => {
  const root = seedRoot()
  const rows = collectTriggerRows(root)
  const row = rows.find((r) => r[2] === 'ep-db000001#t1' && r[0] === '红烧肉')
  assert.ok(row, '应有红烧肉 → ep-db000001#t1 的行')
  assert.equal(row[1], 'ep')
  // 父 episode 自己的触发行仍在
  assert.ok(rows.some((r) => r[2] === 'ep-db000001' && r[0] === 'database' || r[2] === 'ep-db000001' && r[0] === 'postgresql' || r[2] === 'ep-db000001'))
})

// ---------------------------------------------------------------- 脑图
await check('T12 脑图：话题成为独立节点（kind=topic），与父 episode 有 derived 边', async () => {
  const root = seedRoot()
  const g = buildBrainGraph(root)
  const topicNodes = g.nodes.filter((n) => n.kind === 'topic')
  assert.equal(topicNodes.length, 2)
  const tn = topicNodes.find((n) => n.id === 'ep-db000001#t1')
  assert.equal(tn.parent, 'ep-db000001')
  assert.equal(tn.zone, 'cortex')
  assert.ok(tn.label.includes('红烧肉'))
  assert.ok(g.edges.some((e) => ((e.a === 'ep-db000001' && e.b === 'ep-db000001#t1') || (e.b === 'ep-db000001' && e.a === 'ep-db000001#t1')) && e.kind === 'derived'))
  assert.ok(g.counts.byKind.topic === 2)
  // 旧 episode 无 topics：不凭空多出 topic 节点
  assert.ok(g.nodes.some((n) => n.id === 'ep-old00002' && n.kind === 'episode'))
})

console.log(results.map((r) => `${r[0]} ${r[1]}${r[2] ? ' — ' + r[2] : ''}`).join('\n'))
console.log(`topics: ${passed}/${results.length} passed`)
process.exit(passed === results.length ? 0 : 1)

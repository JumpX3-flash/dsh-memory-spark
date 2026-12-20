// v1.1.7 情节层「证据门槛」自测。
// 运行：node test/evidence-gate.test.mjs
//
// 守四件事：
//   1) 判定本身：至少两个不同 token 命中才算证据；单个 ASCII 标识符豁免；非数组 fail-open；
//   2) 计数口径：同一 token 重复出现（trigger + title + tag）只算一条证据；
//   3) 接线位置：门槛只作用于情节层，偏好层不受影响（否则「只提一个词」的偏好会被静默吞掉）；
//   4) 可关：evidenceMinTokens=1 回到 v1.1.6 行为，开关是配置而不是代码分支。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic } from '../lib/fs.js'
import { tokenize } from '../lib/lexical.js'
import {
  DEFAULTS,
  correctPreference,
  episodeEvidence,
  passesEpisodeEvidence,
  searchMemories
} from '../lib/router.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

function freshRoot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-evidence-'))
  ensureLayout(tmp)
  return tmp
}

function episode(patch = {}) {
  return {
    id: 'ep-a0000001',
    // 每条情节必须有自己的 sessionId：同一会话的多条情节在 routeHits 里会被收起一条，
    // 用同一个 sessionId 构造 fixture 会让「该命中的没命中」变成假故障。
    sessionId: `s-${patch.id || 'default'}`,
    title: '显卡显存排查',
    turns: 6,
    triggers: ['gpu'],
    tags: [],
    scope: 'global',
    summary: '需求：显存不够；结论：先看占用再降分辨率',
    archivedAt: '2026-12-10T00:00:00.000Z',
    ...patch
  }
}

/** 只用 ASCII 之外的词构造「单 token 重叠」：query 的 依赖 与 trigger 的 依赖管理 只共享一个 bigram。 */
const SINGLE = '依赖'
const DOUBLE = '显存'

// ---------------------------------------------------------------- 判定本身
await check('E01 DEFAULTS 默认开启门槛（2 个 token）', async () => {
  assert.equal(DEFAULTS.evidenceMinTokens, 2)
  assert.equal(DEFAULTS.evidenceAsciiSingle, true)
})

await check('E02 passesEpisodeEvidence：数量阈值 / ASCII 豁免 / fail-open', async () => {
  assert.equal(passesEpisodeEvidence(['a', 'b'], {}), true, '未配置=不开启，必须放过')
  assert.equal(passesEpisodeEvidence(['a', 'b'], { evidenceMinTokens: 1 }), true, '配成 1 = 关闭')
  assert.equal(passesEpisodeEvidence(['a'], { evidenceMinTokens: 2 }), false, '单 CJK token 不算证据')
  assert.equal(passesEpisodeEvidence(['a', 'b'], { evidenceMinTokens: 2 }), true)
  assert.equal(passesEpisodeEvidence(['gpu'], { evidenceMinTokens: 2 }), true, '单 ASCII 标识符豁免')
  assert.equal(passesEpisodeEvidence(['gpu'], { evidenceMinTokens: 2, evidenceAsciiSingle: false }), false, '豁免可关')
  assert.equal(passesEpisodeEvidence(['x-y_z.1'], { evidenceMinTokens: 3 }), true, 'ASCII 豁免不受 min 影响')
  assert.equal(passesEpisodeEvidence([], { evidenceMinTokens: 2 }), false, '零证据必须拒')
  assert.equal(passesEpisodeEvidence(null, { evidenceMinTokens: 2 }), true, '形状不对 → fail-open')
  assert.equal(passesEpisodeEvidence(['gpu'], { evidenceMinTokens: 'abc' }), true, '配置坏了 → 退回不开启')
})

await check('E03 episodeEvidence 去重：同一 token 出现在 trigger/title/tag 只算一条', async () => {
  const q = new Set(tokenize('显存不够怎么排查'))
  const ep = episode({ triggers: ['显存'], title: '显存排查', tags: ['显存'] })
  const matched = episodeEvidence(q, ep)
  const dup = matched.filter((t) => t === '显存')
  assert.equal(dup.length, 1, `matched=${JSON.stringify(matched)}`)
  assert.ok(matched.includes('显存') && matched.includes('排查'), `matched=${JSON.stringify(matched)}`)
})

await check('E04 episodeEvidence 话题命中：hit 的标题与 triggers 一并计入证据', async () => {
  const q = new Set(tokenize('红烧肉 炒糖色'))
  const ep = episode({ triggers: ['无关触发词'], title: '长会话总标题' })
  const hit = { title: '长会话总标题 › 红烧肉做法', triggers: ['炒糖色'] }
  const matched = episodeEvidence(q, ep, hit)
  assert.ok(matched.includes('红烧肉') || matched.includes('炒糖'), `matched=${JSON.stringify(matched)}`)
  assert.equal(passesEpisodeEvidence(matched, { evidenceMinTokens: 2 }), true)
})

// ---------------------------------------------------------------- 接线位置
function seed() {
  const root = freshRoot()
  const p = runtimePaths(root)
  writeJsonlAtomic(p.indexFile, [
    // 两个 token 命中：gpu(ASCII，且 title 里还有 显存/排查) → 应当被注入
    episode({ id: 'ep-double01', triggers: ['gpu'], title: '显卡显存排查', summary: '显存不够的先看占用' }),
    // 只共享一个 CJK token(显存) → 默认应被门槛拦下
    episode({ id: 'ep-single01', triggers: ['显存'], title: '显存那些事', summary: '显存相关的一段旧会话' }),
    // 只共享一个 ASCII token(gpu) → 豁免，仍应被注入
    episode({ id: 'ep-ascii001', triggers: ['gpu'], title: '显卡驱动安装', summary: '装驱动的步骤' })
  ])
  return root
}

// v7（2026-12-18）起，同卷命中 ≥2 条会折叠成一条卷宗导览（id 为 ds-*，命中明细在 matchedIds）。
// 证据门槛断言的是「哪些情节算命中」，所以把卷宗命中展开成它的 matchedIds 再比。
function episodeIds(res) {
  const out = []
  for (const h of res.hits) {
    if (h.kind !== 'ep') continue
    if (Array.isArray(h.matchedIds) && h.matchedIds.length) out.push(...h.matchedIds)
    else out.push(h.id)
  }
  return out
}

await check('E05 情节层：单 token 命中不注入，多 token / ASCII 单 token 仍注入', async () => {
  const root = seed()
  const res = searchMemories(root, 'gpu 显存 不够 怎么排查', { trackReuse: false })
  const ids = episodeIds(res)
  assert.ok(ids.includes('ep-double01'), `多 token 应命中，实际 ${JSON.stringify(ids)}`)
  assert.ok(ids.includes('ep-ascii001'), `ASCII 单 token 应豁免，实际 ${JSON.stringify(ids)}`)
  assert.ok(!ids.includes('ep-single01'), `单 CJK token 不该命中，实际 ${JSON.stringify(ids)}`)
})

await check('E06 evidenceMinTokens=1 回到旧行为（同一份 fixture）', async () => {
  const root = seed()
  const res = searchMemories(root, 'gpu 显存 不够 怎么排查', { trackReuse: false, evidenceMinTokens: 1 })
  const ids = episodeIds(res)
  assert.ok(ids.includes('ep-single01'), `关闭门槛后应命中，实际 ${JSON.stringify(ids)}`)
})

await check('E07 门槛不外溢：偏好只共享一个 token 仍然注入', async () => {
  const root = seed()
  correctPreference(root, { key: '依赖安装', value: '一律用 pnpm，不要用 npm install', triggers: ['依赖管理'] })
  const res = searchMemories(root, '依赖 这块有点乱', { trackReuse: false })
  const prefs = res.hits.filter((h) => h.kind === 'pref')
  assert.ok(prefs.length > 0, `偏好层不该被情节门槛影响，实际 ${JSON.stringify(res.hits.map((h) => h.id))}`)
})

await check('E08 门槛不误杀：gold 式多 token 命中在短 query 下也成立', async () => {
  const root = seed()
  const res = searchMemories(root, '显存 排查', { trackReuse: false })
  const ids = episodeIds(res)
  assert.ok(ids.includes('ep-double01'), `两个 token(显存/排查) 应算证据，实际 ${JSON.stringify(ids)}`)
})

await check('E09 explicitSearch：显式查询不过门槛（memory_search / 面板搜索不能静默变 0 条）', async () => {
  const root = seed()
  const res = searchMemories(root, 'gpu 显存 不够 怎么排查', { trackReuse: false, explicitSearch: true })
  const ids = episodeIds(res)
  assert.ok(ids.includes('ep-single01'), `显式查询应保留单 token 命中，实际 ${JSON.stringify(ids)}`)
})

const failed = results.filter((r) => r[0] === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  — ${r[2]}` : ''}`)
console.log(`\n${passed}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} failed:`)
  for (const f of failed) console.log(`  - ${f[1]}  — ${f[2]}`)
  process.exitCode = 1
}

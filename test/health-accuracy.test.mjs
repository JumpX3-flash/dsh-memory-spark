// 发布前回归：memory_health 的两个统计可靠性 bug（H-01..H-04）。
// 运行：node test/health-accuracy.test.mjs
//
// Bug A（饱和率虚高）：旧实现用 `chars >= 1200*0.97 || chars >= 1600*0.97` 混判两代上限，
//   把 1600 时代 1164~1552 之间的正常记录也当成撞顶。真实库 131 条召回里旧口径报 44%，正确值 29/131=22.1%。
// Bug B（索引陈旧漏报）：旧实现只比 sessions 目录 mtime 与 index/episodes.jsonl mtime：
//   会话内容更新不改目录 mtime；改用 router 的权威指纹判据（与 memory_read/sync 同一个 indexStale）。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, appendJsonl, readJsonl } from '../lib/fs.js'
import { correctPreference, indexStale } from '../lib/router.js'
import { MemoryState } from '../lib/state.js'
import { healthReport } from '../lib/health.js'
import { registerMemoryTools } from '../lib/tools.js'

let passed = 0
const results = []
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-health-'))
let seq = 0
function freshRoot() {
  seq += 1
  const root = path.join(TMP, `h${seq}`)
  fs.mkdirSync(root, { recursive: true })
  ensureLayout(root)
  return root
}
const logger = { info() {}, warn() {}, debug() {} }

/** 直接写审计行（绕过 recordRecall 的自动 ts 覆盖，方便构造历史分代）。 */
function writeRecalls(root, rows) {
  const p = runtimePaths(root)
  fs.mkdirSync(path.dirname(p.callAuditFile), { recursive: true })
  for (const r of rows) appendJsonl(p.callAuditFile, { kind: 'recall', sessionId: 's', query: 'q', hits: ['x'], tokens: 10, why: [], tokenEstimator: 'chars/4', ...r })
}
const hitRow = (chars) => ({ chars, hits: ['a'] })

await test('H-01 recordRecall 把当时生效的 cap 落盘（老调用方不传 cap 时不写该字段）', () => {
  const root = freshRoot()
  const state = new MemoryState(root, logger)
  state.recordRecall({ sessionId: 's1', query: 'q', hits: ['a'], chars: 100, tokens: 25, why: [], tokenEstimator: 'chars/4', cap: 1600 })
  state.recordRecall({ sessionId: 's1', query: 'q', hits: ['a'], chars: 100, tokens: 25, why: [], tokenEstimator: 'chars/4' })
  const rows = readJsonl(runtimePaths(root).callAuditFile).filter((r) => r.kind === 'recall')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].cap, 1600, '带 cap 的调用要落盘')
  assert.equal('cap' in rows[1], false, '不传 cap 的老调用方不凭空多字段')
})

await test('H-02 饱和率按每次召回自己的 cap 判（不会把 1600 时代 1164~1552 的未撞顶记录算进去）', () => {
  const root = freshRoot()
  writeRecalls(root, [
    { ...hitRow(1180), cap: 1600 }, // 未撞顶（旧实现会误计）
    { ...hitRow(1560), cap: 1600 }, // 撞顶
    { ...hitRow(1170), cap: 1200 }, // 撞顶（旧上限时代）
    { ...hitRow(900), cap: 1600 }   // 未撞顶
  ])
  const h = healthReport(root, { recent: 500 })
  assert.equal(h.recall.sampled, 4)
  assert.equal(h.recall.saturatedRate, 2 / 4, `应为 0.5，实际 ${h.recall.saturatedRate}`)
})

await test('H-03 老审计行（无 cap）按分代边界判定：首条 >1200 之前按 1200、之后按 1600', () => {
  const root = freshRoot()
  writeRecalls(root, [
    { ...hitRow(1180), ts: '2026-12-16T10:00:00.000Z' }, // 1200 时代，撞顶
    { ...hitRow(1250), ts: '2026-12-16T16:11:28.342Z' }, // 首条 >1200：1600 时代开始，但离 1600 还远，未撞顶
    { ...hitRow(1300), ts: '2026-12-16T16:12:00.000Z' }, // 1600 时代，未撞顶（旧实现会误计）
    { ...hitRow(1560), ts: '2026-12-16T16:13:00.000Z' }  // 1600 时代，撞顶
  ])
  const h = healthReport(root, { recent: 500 })
  assert.equal(h.recall.sampled, 4)
  assert.equal(h.recall.saturatedRate, 2 / 4, `应为 0.5，实际 ${h.recall.saturatedRate}`)
})

await test('H-04 索引陈旧：raw 追加但派生未重算时，health 必须报 indexStale=true（与 router.indexStale 同源）', () => {
  const root = freshRoot()
  const r = correctPreference(root, { action: 'set', key: '包管理器', value: 'pnpm', triggers: ['pnpm'] })
  assert.equal(r.ok, true)
  assert.equal(indexStale(root), false, '前提：刚写完是新鲜的')
  assert.equal(healthReport(root, { recent: 50 }).integrity.indexStale, false, '新鲜时不得误报')
  // 不走 syncIndexes，直接往 raw 追加一条（模拟归档/纠正后派生没来得及重算）
  const p = runtimePaths(root)
  const now = new Date().toISOString()
  appendJsonl(p.preferencesRawFile, {
    at: now, createdAt: now, updatedAt: now, action: 'set', kind: 'pref', id: null,
    key: '部署目标', value: 'staging', triggers: ['部署目标'], tags: [], scope: 'global',
    pinned: false, source: 'user-correction', evidence: [], reason: ''
  })
  assert.equal(indexStale(root), true, '前提：router 的权威判据已判定 stale')
  const h = healthReport(root, { recent: 50 })
  assert.equal(h.integrity.indexStale, true, 'health 必须同源采用 indexStale，不能因 sessions 目录 mtime 未变而漏报')
  assert.equal(h.recall.sampled, 0)
})

// P0-2：知识证据链统计。旧条目（无 quote）必须被如实计数，不因"读得出来"就假装有证据。
function writeKnowledgeHead(root, id, patch = {}) {
  const dir = path.join(runtimePaths(root).knowledgeDir, id)
  fs.mkdirSync(dir, { recursive: true })
  const rec = {
    schema: 4, id, version: 1, parentVersion: null, status: 'active',
    domain: '金融', problemClass: id, title: id, updatedAt: new Date().toISOString(), ...patch
  }
  fs.writeFileSync(path.join(dir, 'knowledge.json'), JSON.stringify(rec, null, 2), 'utf8')
}

await test('H-05 知识证据链：active 无证据与历史无证据分别计数（deleted 不计）', () => {
  const root = freshRoot()
  writeKnowledgeHead(root, 'kn-a-quote', { confidence: 0.8, evidence: [{ quote: '政策面偏暖时以多头为主', offset: 0, sessionId: 's1', kind: 'user' }] })
  writeKnowledgeHead(root, 'kn-b-empty', { evidence: [] })
  writeKnowledgeHead(root, 'kn-c-draft', { status: 'draft', evidence: [{ sessionId: 's1', kind: 'task' }] })
  writeKnowledgeHead(root, 'kn-d-deleted', { status: 'deleted', evidence: [] })
  const h = healthReport(root, { recent: 50 })
  assert.equal(h.counts.kn, 3, 'v1.5.4：软删除（status:deleted）的知识不计入体检条数，与索引口径一致')
  assert.equal(h.counts.knowledgeNoEvidence, 1, '只有 kn-b-empty 是 active 且无证据')
  assert.equal(h.counts.knowledgeLegacy, 2, 'kn-b-empty + kn-c-draft 都属于历史无证据')
})

await test('H-06 memory_health 渲染暴露证据链缺口（有缺口才出一行；全有证据时静默）', () => {
  const root = freshRoot()
  writeKnowledgeHead(root, 'kn-x-empty', { evidence: [] })
  const registered = []
  registerMemoryTools(
    { tools: { register: (t) => { registered.push(t); return () => {} } }, effect() {} },
    { root, state: new MemoryState(root, logger), logger }
  )
  const tool = registered.find((t) => t.name === 'memory_health')
  assert.ok(tool && typeof tool.output?.render === 'function', 'memory_health 必须注册且带 render')
  const text = (blocks) => (Array.isArray(blocks) ? blocks.map((b) => b.text || '').join('\n') : String(blocks || ''))
  const withGap = text(tool.output.render({}, healthReport(root, { recent: 20 })))
  assert.ok(withGap.includes('知识证据链'), `渲染里应出现证据链行，实际：\n${withGap}`)
  assert.ok(withGap.includes('仅有会话出处、无逐字引文的 active 知识 1 条'), `应报 1 条，实际：\n${withGap}`)

  // 补齐证据后不再出这一行（体检不制造噪音）
  writeKnowledgeHead(root, 'kn-x-empty', { evidence: [{ quote: '原文一句', offset: 3, sessionId: 's1' }] })
  const clean = text(tool.output.render({}, healthReport(root, { recent: 20 })))
  assert.ok(!clean.includes('知识证据链'), `全有证据时不该出现该行，实际：\n${clean}`)
})

await test('H-07 被纠正取代的旧偏好（status=superseded）不计入体检条目数', () => {
  const root = freshRoot()
  correctPreference(root, { action: 'set', key: '包管理器', value: 'npm', triggers: ['包管理器'] })
  correctPreference(root, { action: 'set', key: '包管理器', value: 'pnpm', triggers: ['包管理器'] })
  correctPreference(root, { action: 'set', kind: 'habit', key: '汇报方式', value: '先给结论', triggers: ['汇报方式'] })
  const rows = readJsonl(runtimePaths(root).preferencesFile)
  assert.equal(rows.filter((r) => r.kind !== 'habit' && r.status === 'superseded').length, 1, '前提：旧行以 superseded 保留在派生表里')
  const h = healthReport(root, { recent: 50 })
  assert.equal(h.counts.prefs, 1, `活跃偏好应为 1（旧值不算），实际 ${h.counts.prefs}`)
  assert.equal(h.counts.habits, 1, `习惯应为 1，实际 ${h.counts.habits}`)
})

console.log(results.map((r) => `${r[0]} ${r[1]}${r[2] ? ' — ' + r[2] : ''}`).join('\n'))
console.log(`health-accuracy: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(passed === results.length ? 0 : 1)

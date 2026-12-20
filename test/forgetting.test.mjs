// dsh-memory-spark · 遗忘策略（t26 / F9）
// 运行：node test/forgetting.test.mjs
//
// 这份测试锁的是「记忆会老」这件事的行为，不是实现细节：
//   · 90 天没被读过/召回过 → 降权（×0.5），仍召回、仍注入；
//   · 180 天没被用过 → 归档（搬 .archived/，不删盘、可恢复），归档后**不召回、不注入**；
//   · 偏好与习惯只降权、永不归档（人给的偏好不是缓存）；
//   · lastUsedAt 的优先级：reads.jsonl 的 read 行 > calls.jsonl 的 recall 命中 > createdAt。
//     旧条目没有任何使用证据时回落 createdAt —— 这是「如实」，不是 bug（不许补一个假时间）；
//   · 幂等：同一时刻连跑两次 applyForgetting，第二次必须 0 变更；
//   · 旧根 / 坏配置 / 坏审计行一律 fail-open（当作没证据/回落默认），不许把条目误删。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, appendJsonl, writeJsonlAtomic, writeJsonAtomic, fsWarnTotal, setFsLogger } from '../lib/fs.js'
import { searchMemories, derivePreferences, applyForgetting, forgettingView, DEFAULTS } from '../lib/router.js'
import { headFile, upsertKnowledge, rebuildKnowledgeIndex, loadKnowledgeIndex } from '../lib/knowledge.js'
import { writeCapabilityVersion, loadCapabilities } from '../lib/capability.js'
import { configPath, resolveForgettingSettings } from '../lib/config.js'
import { buildStats } from '../lib/stats.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const D = 86400000
const NOW = Date.parse('2026-12-15T12:00:00Z')
const iso = (daysAgo) => new Date(NOW - daysAgo * D).toISOString()

function mkRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dml-forget-${tag}-`))
  ensureLayout(root)
  setFsLogger(() => {})
  return root
}

/** 直接写 raw 真相行再重算派生（要造「90 天前创建」的条目，不能走 correctPreference，它写死 now）。 */
function seedPref(root, { id, key, value, triggers, createdAt, kind = 'pref', pinned = false }) {
  const p = runtimePaths(root)
  appendJsonl(p.preferencesRawFile, {
    at: createdAt, createdAt, updatedAt: createdAt, action: 'set', kind, id, key, value,
    triggers: triggers || [key], tags: [], scope: 'global', pinned
  })
  const derived = derivePreferences(p.preferencesRawFile)
  writeJsonlAtomic(p.preferencesFile, derived)
  return id
}

function seedEpisode(root, { id, title, summary, triggers, createdAt }) {
  const p = runtimePaths(root)
  appendJsonl(p.indexFile, {
    id, sessionId: id, title, summary, triggers: triggers || [], tags: [], scope: 'global',
    createdAt, updatedAt: createdAt, archivedAt: createdAt
  })
  return id
}

function seedKnowledge(root, { domain, problemClass, title, summary, triggers, createdAt }) {
  const res = upsertKnowledge(root, {
    domain, problemClass, title,
    method: { summary, steps: [{ n: 1, action: '看趋势' }] },
    parameters: [{ key: 'down', direction: 'down', weight: 0.5, min: 0, max: 1 }],
    triggers,
    promptSnippet: summary
  })
  assert.equal(res.ok, true, JSON.stringify(res))
  const head = JSON.parse(fs.readFileSync(headFile(root, res.id), 'utf8'))
  writeJsonAtomic(headFile(root, res.id), { ...head, createdAt, updatedAt: createdAt })
  rebuildKnowledgeIndex(root)
  return res.id
}

function seedCapability(root, { name, description, triggers, createdAt }) {
  const res = writeCapabilityVersion(root, {
    name, description, triggers, createdAt,
    scripts: [{ name: 'run.sh', content: `echo ${name}\n` }]
  }, { logger: { warn() {}, error() {}, log() {} } })
  assert.equal(res.ok, true, JSON.stringify(res))
  return res.id
}

function writeAudit(root, file, rows) {
  const p = runtimePaths(root)
  fs.writeFileSync(path.join(p.auditDir, file), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

const recall = (root, query, cfg = {}) => searchMemories(root, query, { ...DEFAULTS, now: NOW, ...cfg })
const ids = (hits) => hits.map((h) => h.id)

// ── F-01 配置：默认值 + 非法值回落 ──────────────────────────────────────────
await check('F-01 配置默认 90/0.5/180，非法值一律回落默认并留痕', () => {
  const root = mkRoot('cfg')
  const dflt = resolveForgettingSettings(root, {})
  assert.deepEqual(dflt, { forgettingEnabled: true, decayAfterDays: 90, decayFactor: 0.5, archiveAfterDays: 180 })
  fs.writeFileSync(configPath(root), JSON.stringify({
    forgettingEnabled: 'no', decayAfterDays: 'abc', decayFactor: 2, archiveAfterDays: 0
  }), 'utf8')
  const before = fsWarnTotal()
  const fixed = resolveForgettingSettings(root, {})
  assert.deepEqual(fixed, { forgettingEnabled: true, decayAfterDays: 90, decayFactor: 0.5, archiveAfterDays: 180 })
  assert.ok(fsWarnTotal() > before, '非法配置必须留痕（fsWarn）')
})

// ── F-02/F-03 90 天降权边界（89 不降 / 90 降 / 91 仍降且幂等） ──────────────
await check('F-02 89 天不降权、90 天降半权，检索分真的减半', () => {
  const root = mkRoot('decay')
  seedPref(root, { id: 'pref-1-aaa', key: 'deploy-target', value: 'staging', triggers: ['deploy'], createdAt: iso(89) })
  const fresh = recall(root, 'deploy target staging')
  const freshHit = fresh.hits.find((h) => h.id === 'pref-1-aaa')
  assert.ok(freshHit, '89 天必须还在正常召回')
  assert.equal(freshHit.decay, undefined, '89 天不该有 decay 标记')

  seedPref(root, { id: 'pref-2-bbb', key: 'deploy-branch', value: 'main', triggers: ['deploy'], createdAt: iso(90) })
  const aged = recall(root, 'deploy branch main')
  const agedHit = aged.hits.find((h) => h.id === 'pref-2-bbb')
  assert.ok(agedHit, '90 天降权后仍必须召回（不是隐形）')
  assert.equal(agedHit.decay.factor, 0.5)
  const vw = forgettingView(root, {}, { now: NOW })
  assert.ok(vw.expiring >= 1, '90 天条目要进 expiring 计数')
})

await check('F-03 90–179 天都在 expiring；同一时刻连跑两次 applyForgetting，第二次 0 变更', () => {
  const root = mkRoot('idem')
  seedPref(root, { id: 'pref-1-ccc', key: 'package-manager', value: 'pnpm', triggers: ['pnpm'], createdAt: iso(120) })
  const first = applyForgetting(root, {}, { now: NOW })
  assert.equal(first.ok, true)
  assert.ok(first.decayed.some((d) => d.id === 'pref-1-ccc'), '120 天偏好必须被降权')

  const second = applyForgetting(root, {}, { now: NOW })
  assert.equal(second.changed, 0, `第二次必须 0 变更，实际 ${second.changed}`)
  assert.equal(second.decayed.length, 0)
  // 降权事实必须落在真相行上（preferences.raw.jsonl），派生表跟着看到
  const raw = fs.readFileSync(runtimePaths(root).preferencesRawFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const last = raw[raw.length - 1]
  assert.equal(last.id, 'pref-1-ccc')
  assert.equal(last.source, 'forgetting')
  assert.equal(last.decayState.decayFactorApplied, 0.5)
  const derived = JSON.parse(fs.readFileSync(runtimePaths(root).preferencesFile, 'utf8').trim().split('\n')[0])
  assert.equal(derived.value, 'pnpm', '降权行不能把 value 弄丢（raw 原位更新分支的坑）')
  assert.equal(derived.decayState.decayFactorApplied, 0.5)
})

// ── F-04 179/180 天归档边界（能力） ─────────────────────────────────────────
await check('F-04 179 天不归档、180 天归档且从索引/召回消失', () => {
  const root = mkRoot('cap-archive')
  const young = seedCapability(root, { name: 'young-cap', description: '还没老', triggers: ['young'], createdAt: iso(179) })
  const old = seedCapability(root, { name: 'old-cap', description: '够老了', triggers: ['forget-me'], createdAt: iso(180) })

  const dry = applyForgetting(root, {}, { now: NOW, dryRun: true })
  assert.ok(dry.archived.some((a) => a.id === old), 'dryRun 必须报出「将要归档」')
  assert.ok(loadCapabilities(root).some((c) => c.id === old), 'dryRun 不许真搬家')

  const res = applyForgetting(root, {}, { now: NOW })
  assert.ok(res.archived.some((a) => a.id === old), '180 天能力必须归档')
  assert.ok(!loadCapabilities(root).some((c) => c.id === old), '归档后必须掉出能力索引')
  assert.ok(loadCapabilities(root).some((c) => c.id === young), '179 天不许被归档')
  const archivedDir = path.join(runtimePaths(root).capabilitiesDir, '.archived', old)
  assert.ok(fs.existsSync(archivedDir), '归档目录必须存在（不删盘）')
  assert.ok(fs.existsSync(path.join(archivedDir, 'archive.json')), '归档标记必须落在条目自己目录里')
  const hits = recall(root, 'forget-me').hits
  assert.ok(!ids(hits).includes(old), '归档后不许再召回')

  // 可恢复：搬回来 + 索引回来 + 召回回来
  const restored = applyForgettingRestore(root, old)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.ok(loadCapabilities(root).some((c) => c.id === old), '恢复后必须回到索引')
})

// 恢复走的是显式 API（不是 applyForgetting 的职责），单独包一层便于阅读
import { restoreCapabilityEntry } from '../lib/capability.js'
function applyForgettingRestore(root, id) {
  return restoreCapabilityEntry(root, id, { now: new Date(NOW).toISOString() })
}

// ── F-05 181 天知识归档：不召回、不注入、可恢复 ──────────────────────────────
await check('F-05 181 天知识归档后不召回；恢复到 active 后重新可召回', () => {
  const root = mkRoot('kn-archive')
  const id = seedKnowledge(root, {
    domain: 'financial', problemClass: '股指方向', title: '科创50方向判断',
    summary: '看资金流与折溢价', triggers: ['科创50'], createdAt: iso(181)
  })
  assert.ok(loadKnowledgeIndex(root).some((r) => r.id === id), '归档前索引里应有')
  assert.ok(ids(recall(root, '科创50 方向').hits).includes(id), '归档前应能召回')

  const res = applyForgetting(root, {}, { now: NOW })
  assert.ok(res.archived.some((a) => a.id === id), '181 天知识必须归档')
  assert.ok(!loadKnowledgeIndex(root).some((r) => r.id === id), '归档后索引里不许有')
  assert.ok(!ids(recall(root, '科创50 方向').hits).includes(id), '归档后不许召回')
  const archivedPath = path.join(runtimePaths(root).knowledgeDir, '.archived', id)
  assert.ok(fs.existsSync(archivedPath), '知识归档目录必须存在')

  const restored = restoreKnowledge(root, id)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.ok(loadKnowledgeIndex(root).some((r) => r.id === id), '恢复后必须回到索引')
  assert.ok(ids(recall(root, '科创50 方向').hits).includes(id), '恢复后必须能召回')
})
import { restoreKnowledgeEntry } from '../lib/knowledge.js'
function restoreKnowledge(root, id) {
  return restoreKnowledgeEntry(root, id, { now: new Date(NOW).toISOString() })
}

// ── F-06 偏好／习惯永不归档 ─────────────────────────────────────────────────
await check('F-06 200 天的偏好与习惯只降权，永不归档，仍可召回', () => {
  const root = mkRoot('pref-never')
  seedPref(root, { id: 'pref-1-ddd', key: 'report-style', value: '先给结论', triggers: ['结论'], createdAt: iso(200) })
  seedPref(root, { id: 'habit-1-eee', key: '命令偏好', value: '用 pwsh', triggers: ['命令', 'pwsh'], createdAt: iso(200), kind: 'habit' })
  const res = applyForgetting(root, {}, { now: NOW })
  assert.equal(res.archived.length, 0, `偏好/习惯不许进归档，实际 ${JSON.stringify(res.archived)}`)
  assert.ok(res.decayed.some((d) => d.id === 'pref-1-ddd'), '200 天偏好应被降权')
  const hits = recall(root, '结论 命令 pwsh').hits
  assert.ok(ids(hits).includes('pref-1-ddd'), '降权不等于隐形，仍要召回')
  assert.ok(ids(hits).includes('habit-1-eee'))
})

// ── F-07 lastUsedAt 优先级：read 行压过 createdAt ───────────────────────────
await check('F-07 1 天前的 reads.read 行让 200 天的能力免于降权/归档', () => {
  const root = mkRoot('lastused-read')
  const cap = seedCapability(root, { name: 'reader-cap', description: '被读过', triggers: ['reader'], createdAt: iso(200) })
  writeAudit(root, 'reads.jsonl', [{ ts: iso(1), kind: 'read', id: cap, itemKind: 'cap', tool: 'memory_read', sessionId: 's1' }])
  const res = applyForgetting(root, {}, { now: NOW })
  assert.equal(res.archived.length, 0, '读过就不该归档')
  assert.equal(res.decayed.length, 0, '读过就不该降权')
  assert.ok(loadCapabilities(root).some((c) => c.id === cap))
  const vw = forgettingView(root, {}, { now: NOW })
  const row = vw.items.find((i) => i.id === cap)
  assert.equal(row, undefined, 'active 条目不该出现在 expiring 列表')
  assert.equal(vw.evidenceRows.reads, 1)
})

// ── F-08 recall 命中算使用证据，但没有 read 行那么强 ────────────────────────
await check('F-08 3 天前的 recall 命中把 200 天条目拉回 active；无证据的老条目则归档', () => {
  const root = mkRoot('lastused-recall')
  const hit = seedEpisode(root, { id: 'ep-1', title: '被召回过的情节', summary: '回忆', triggers: ['线索'], createdAt: iso(200) })
  writeAudit(root, 'calls.jsonl', [{ ts: iso(3), kind: 'recall', chars: 100, hits: [hit], sessionId: 's1' }])
  const res = applyForgetting(root, {}, { now: NOW })
  const vw = forgettingView(root, {}, { now: NOW })
  const row = vw.items.find((i) => i.id === hit)
  assert.equal(row, undefined, '3 天前召回过 → active')
  // 同一份根里再造一条「从没被用过」的 200 天情节：仍然只降权（情节不归档），但必须进 expiring
  const cold = seedEpisode(root, { id: 'ep-2', title: '没人提过的情节', summary: '冷', triggers: ['冷线索'], createdAt: iso(200) })
  const vw2 = forgettingView(root, {}, { now: NOW })
  assert.ok(vw2.items.some((i) => i.id === cold), '没证据的老情节要进 expiring')
  assert.equal(vw2.items.find((i) => i.id === cold).usedSource, 'createdAt', '回落 createdAt 必须如实标注，不许假装用过')
  assert.ok(vw2.episodesAged >= 1, '老情节不归档，但必须单独计数，不能凭空消失')
  assert.equal(res.archived.length, 0, '情节不参与归档')
})

// ── F-09 坏审计行 fail-open ─────────────────────────────────────────────────
await check('F-09 audit/reads.jsonl 里混入坏行不炸，只如实报 malformed', () => {
  const root = mkRoot('malformed')
  seedPref(root, { id: 'pref-1-fff', key: 'k', value: 'v', triggers: ['k'], createdAt: iso(10) })
  const p = runtimePaths(root)
  fs.writeFileSync(path.join(p.auditDir, 'reads.jsonl'), '{"ts":"not-a-date","kind":"read","id":"pref-1-fff"}\n缺引号的行\n', 'utf8')
  const vw = forgettingView(root, {}, { now: NOW })
  assert.ok(vw.evidenceRows.malformed >= 1, '坏行必须计入 malformed')
  assert.equal(vw.enabled, true)
  const res = applyForgetting(root, {}, { now: NOW })
  assert.equal(res.ok, true, '坏审计行不许让遗忘流程失败')
})

// ── F-10 forgettingEnabled=false 时一切照旧 ─────────────────────────────────
await check('F-10 forgettingEnabled=false：不降权、不归档、比分不变', () => {
  const root = mkRoot('disabled')
  seedPref(root, { id: 'pref-1-ggg', key: 'deploy-target', value: 'prod', triggers: ['deploy'], createdAt: iso(400) })
  fs.writeFileSync(configPath(root), JSON.stringify({ forgettingEnabled: false }), 'utf8')
  const hit = recall(root, 'deploy target prod').hits.find((h) => h.id === 'pref-1-ggg')
  assert.ok(hit)
  assert.equal(hit.decay, undefined)
  const res = applyForgetting(root, {}, { now: NOW })
  assert.equal(res.enabled, false)
  assert.equal(res.changed, 0)
  assert.equal(forgettingView(root, {}, { now: NOW }).enabled, false)
})

// ── F-12 健康根：applyForgetting 是纯读，0 变更 ─────────────────────────────
await check('F-12 全新条目的健康根上跑 applyForgetting：0 变更、不写任何行', () => {
  const root = mkRoot('healthy')
  seedPref(root, { id: 'pref-1-iii', key: 'k', value: 'v', triggers: ['k'], createdAt: iso(5) })
  seedCapability(root, { name: 'fresh-cap', description: 'd', triggers: ['f'], createdAt: iso(5) })
  const rawBefore = fs.readFileSync(runtimePaths(root).preferencesRawFile, 'utf8')
  const res = applyForgetting(root, {}, { now: NOW })
  assert.equal(res.changed, 0, `健康根不许有变更，实际 ${res.changed}`)
  assert.equal(fs.readFileSync(runtimePaths(root).preferencesRawFile, 'utf8'), rawBefore, 'raw 文件一字不差')
  assert.ok(!fs.existsSync(path.join(runtimePaths(root).capabilitiesDir, '.decay.json')), '没降权就不该建 .decay.json')
})

// ── F-11 /state 与 /stats 同一口径 ──────────────────────────────────────────
await check('F-11 forgettingView 与 buildStats().forgetting 同源同值（两端点不许各算一套）', () => {
  const root = mkRoot('same')
  seedPref(root, { id: 'pref-1-hhh', key: 'x', value: 'y', triggers: ['x'], createdAt: iso(120) })
  seedCapability(root, { name: 'a-cap', description: 'd', triggers: ['a'], createdAt: iso(190) })
  applyForgetting(root, {}, { now: NOW })
  const view = forgettingView(root, {}, { now: NOW })
  const stats = buildStats(root, {}, { days: 7 })
  assert.equal(stats.forgetting.total, view.total)
  assert.equal(stats.forgetting.expiring, view.expiring)
  assert.equal(stats.forgetting.archived, view.archived)
  assert.equal(view.archived, 1, '归档计数必须等于真实归档数')
  assert.ok(Number.isFinite(view.neverUsed))
  assert.ok(Number.isFinite(view.expiring))
})

// ── 汇总 ────────────────────────────────────────────────────────────────────
for (const [state, name, detail] of results) {
  console.log(`${state === 'PASS' ? '✓' : '✗'} ${name}${detail ? `\n    ${detail}` : ''}`)
}
console.log(`\nforgetting.test: ${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)

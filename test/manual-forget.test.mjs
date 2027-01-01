// 手动遗忘：逐条从活跃投影撤下（偏好/习惯/情节/能力/知识），可恢复，且防止自动重抽复活。
// 运行：node test/manual-forget.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { ensureLayout, runtimePaths, readJsonl, writeJsonlAtomic, writeJsonAtomic, readJson, writeAtomic } from '../lib/fs.js'
import { correctPreference, derivePreferences, loadPreferences, loadEpisodes, collectTriggerRows } from '../lib/router.js'
import { forgetMemory, restoreForgotten, listForgotten, countForgotten, forgottenRegistryFile } from '../lib/forget.js'
import { writeCapabilityVersion, loadCapabilities, isManuallyForgottenCapability } from '../lib/capability.js'
import { upsertKnowledge, writeKnowledgeVersion, loadKnowledgeHead, loadKnowledgeIndex, loadKnowledgeIndex as knIndex } from '../lib/knowledge.js'
import { planMerge } from '../lib/auto-knowledge.js'
import { indexFilePath, secondaryFilePath } from '../lib/semantic.js'
import { discoverHistoryTargets } from '../lib/history-read.js'
import { replaySessions, rebuildFromManifest } from '../lib/archive.js'
import { loadDossiers } from '../lib/dossier.js'
import { createRoutes } from '../lib/http.js'

let passed = 0
const cases = []
function test(name, fn) { cases.push([name, fn]) }
const tempRoot = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-forget-')); ensureLayout(d); return d }
const at = '2026-12-21T06:00:00.000Z'

test('偏好与习惯：单条遗忘后从派生/倒排消失，raw 保留审计，恢复保持原 id 与内容', async () => {
  const root = tempRoot()
  const a = correctPreference(root, { key: '脏偏好', value: '这是一条待剔除的偏好', triggers: ['独特脏触发'], tags: ['junk'], pinned: true })
  const h = correctPreference(root, { kind: 'habit', key: '脏习惯', value: '不该保留的行为倾向', triggers: ['脏习惯触发'] })
  assert.equal(a.ok, true); assert.equal(h.ok, true)
  const before = derivePreferences(runtimePaths(root).preferencesRawFile).find((x) => x.id === a.id)
  assert.ok(before && before.status === 'active')
  const res = await forgetMemory(root, { id: a.id, reason: '用户判定为杂质' })
  assert.equal(res.ok, true); assert.equal(res.kind, 'pref'); assert.equal(res.recoverable, true)
  assert.deepEqual(loadPreferences(root, { kind: 'all' }).map((x) => x.id), [h.id])
  assert.deepEqual(loadPreferences(root, { kind: 'habit' }).map((x) => x.id), [h.id])
  assert.equal(collectTriggerRows(root).some((r) => r[2] === a.id), false)
  const tomb = derivePreferences(runtimePaths(root).preferencesRawFile).find((x) => x.id === a.id)
  assert.equal(tomb.superseded_by, 'deleted'); assert.equal(tomb.value, '这是一条待剔除的偏好', 'raw 真相仍可审计')
  assert.equal(countForgotten(root), 1); assert.equal(listForgotten(root)[0].reason, '用户判定为杂质')
  const again = await forgetMemory(root, { id: a.id })
  assert.equal(again.ok, true); assert.equal(again.idempotent, true); assert.equal(countForgotten(root), 1)

  const restored = await restoreForgotten(root, { id: a.id })
  assert.equal(restored.ok, true)
  const back = loadPreferences(root).find((x) => x.id === a.id)
  assert.ok(back, '恢复后回到原 id')
  assert.equal(back.value, '这是一条待剔除的偏好'); assert.deepEqual(back.triggers, ['独特脏触发']); assert.equal(back.pinned, true)
  assert.equal(collectTriggerRows(root).some((r) => r[2] === a.id && r[0] === '独特脏触发'), true)
  assert.equal(countForgotten(root), 0)
  const audit = readJsonl(path.join(runtimePaths(root).auditDir, 'manual-forget.jsonl'))
  assert.deepEqual(audit.map((x) => x.action), ['forget', 'restore'])
  assert.equal(readJson(forgottenRegistryFile(root)).items.length, 0)
})

test('偏好恢复冲突：同键已有新值时拒绝覆盖，恢复后不产生重复 active', async () => {
  const root = tempRoot()
  const first = correctPreference(root, { key: '会变化的口味', value: '旧偏好', triggers: ['旧口味'] })
  await forgetMemory(root, { id: first.id })
  const second = correctPreference(root, { key: '会变化的口味', value: '新偏好', triggers: ['新口味'] })
  assert.equal(second.ok, true); assert.notEqual(second.id, first.id)
  const res = await restoreForgotten(root, { id: first.id })
  assert.equal(res.ok, false); assert.equal(res.code, 'E_CONFLICT')
  assert.deepEqual(derivePreferences(runtimePaths(root).preferencesRawFile).filter((x) => x.status === 'active').map((x) => x.id), [second.id])
  assert.equal(countForgotten(root), 1, '恢复冲突时不丢遗忘登记')
})

function seedEpisodes(root) {
  const p = runtimePaths(root)
  const rows = [
    { id: 'ep-good0001', sessionId: 's-output-good', title: '保留的好情节', summary: 'good', triggers: ['好触发'], status: 'final', createdAt: at, archivedAt: at, updatedAt: at },
    { id: 'ep-dirty001', sessionId: 's-output-dirty', title: '要剔除的脏情节', summary: 'bad', triggers: ['坏触发'], status: 'final', createdAt: at, archivedAt: at, updatedAt: at },
    { id: 'ep-draft001', sessionId: 's-output-draft', title: '草稿脏情节', summary: 'draft', triggers: ['草稿触发'], status: 'draft', createdAt: at, updatedAt: at }
  ]
  writeJsonlAtomic(p.manifestFile, rows)
  rebuildFromManifest(root)
  for (const r of rows) writeAtomic(path.join(p.sessionsDir, `${r.id}.md`), `# ${r.title}\n\n## 摘要\n${r.summary}\n`)
  return rows
}

function seedVectors(root, ids) {
  writeJsonAtomic(indexFilePath(root, {}), { model: 'test', dim: 4, docs: Object.fromEntries(ids.map((id) => [id, { h: 'h-' + id, v: 'AAAAAA==' }])) })
  writeJsonAtomic(secondaryFilePath(root, {}), { version: 1, count: ids.length, keys: Object.fromEntries(ids.map((id) => [id, { key: 'key-' + id, h: 'kh-' + id, kind: id.split('-')[0] }])) })
}

test('情节：单条遗忘清理索引/倒排/卷宗/向量，manifest 留墓碑；重建、重放、历史读取均不复活', async () => {
  const root = tempRoot()
  seedEpisodes(root)
  seedVectors(root, ['ep-good0001', 'ep-dirty001', 'ep-draft001'])
  const res = await forgetMemory(root, { id: 'ep-dirty001', reason: '噪声会话' })
  assert.equal(res.ok, true); assert.equal(res.kind, 'ep'); assert.equal(res.title, '要剔除的脏情节')
  assert.deepEqual(loadEpisodes(root).map((x) => x.id).sort(), ['ep-draft001', 'ep-good0001'])
  const p = runtimePaths(root)
  assert.equal(readJsonl(p.indexFile).some((r) => r.id === 'ep-dirty001'), false)
  assert.equal(collectTriggerRows(root).some((r) => r[2] === 'ep-dirty001' || r[0] === '坏触发'), false)
  assert.ok(readJsonl(p.manifestFile).some((r) => r.id === 'ep-dirty001' && r.status === 'forgotten' && r.forgottenPreviousStatus === 'final'), 'manifest 保留墓碑用于恢复')
  assert.equal(readJson(path.join(p.archiveDir, 'manifest.json')).sessions.some((x) => x.id === 'ep-dirty001'), false)
  assert.equal(loadDossiers(root).some((d) => (d.members || []).some((m) => (m.id || m) === 'ep-dirty001')), false, '卷宗不投影遗忘情节')
  const vec = readJson(indexFilePath(root, {}))
  assert.equal('ep-dirty001' in vec.docs, false); assert.ok('ep-good0001' in vec.docs, '只剔除目标 id')
  assert.equal('ep-dirty001' in readJson(secondaryFilePath(root, {})).keys, false)
  rebuildFromManifest(root)
  assert.equal(loadEpisodes(root).some((x) => x.id === 'ep-dirty001'), false)
  let readCalls = 0
  const replayed = await replaySessions(root, ['s-output-dirty'], { sessionQuery: { readSession: async () => { readCalls++; return { events: [] } } }, logger: { warn() {} } })
  assert.equal(readCalls, 0); assert.equal(replayed.replayed, 0)
  const { targets } = await discoverHistoryTargets(root, { listSessions: async () => [{ header: { id: 's-output-dirty' } }, { header: { id: 's-output-good' } }] })
  assert.equal(targets.some((x) => x.id === 's-output-dirty'), false, '历史读取也不回收已遗忘会话')
  assert.ok(targets.some((x) => x.id === 's-output-good'))

  const restored = await restoreForgotten(root, { id: 'ep-dirty001' })
  assert.equal(restored.ok, true)
  assert.ok(loadEpisodes(root).some((x) => x.id === 'ep-dirty001' && x.status === 'final'))
  assert.ok(collectTriggerRows(root).some((r) => r[2] === 'ep-dirty001'))
  const draft = await forgetMemory(root, { id: 'ep-draft001' })
  assert.equal(draft.ok, true)
  await restoreForgotten(root, { id: 'ep-draft001' })
  assert.equal(loadEpisodes(root).find((x) => x.id === 'ep-draft001').status, 'draft', '草稿遗忘后仍恢复为草稿')
})

const capInput = (over = {}) => ({
  id: 'cap-dirtydemo', name: '整理脏数据能力', description: '一条待剔的能力', howToUse: '运行脚本', triggers: ['脏能力触发'],
  scripts: [{ name: 'run.mjs', content: 'console.log(1)' }], evidence: [], ...over
})

test('能力：遗忘是软归档且粘性阻止自动重建；倒排/索引/语义向量一起清，恢复后允许再提取', async () => {
  const root = tempRoot()
  writeCapabilityVersion(root, capInput())
  seedVectors(root, ['cap-dirtydemo'])
  const res = await forgetMemory(root, { id: 'cap-dirtydemo', reason: '误抽的能力' })
  assert.equal(res.ok, true); assert.equal(res.kind, 'cap'); assert.equal(res.title, '整理脏数据能力')
  assert.equal(loadCapabilities(root).some((x) => x.id === 'cap-dirtydemo'), false)
  assert.equal(collectTriggerRows(root).some((x) => x[2] === 'cap-dirtydemo'), false)
  assert.equal(isManuallyForgottenCapability(root, 'cap-dirtydemo'), true)
  const archived = path.join(runtimePaths(root).capabilitiesDir, '.archived', 'cap-dirtydemo')
  assert.ok(fs.existsSync(path.join(archived, 'archive.json')), '能力版本/脚本仍在可恢复归档目录')
  const marker = readJson(path.join(archived, 'archive.json'))
  assert.equal(marker.manualForget, true); assert.equal(marker.reason, 'manual-forget')
  assert.equal('cap-dirtydemo' in readJson(indexFilePath(root, {})).docs, false)

  const auto = writeCapabilityVersion(root, capInput({ description: '重放又抽到' }), { reason: 'auto-new' })
  assert.equal(auto.ok, true); assert.equal(auto.forgotten, true); assert.equal(auto.skipped, true)
  assert.equal(loadCapabilities(root).some((x) => x.id === 'cap-dirtydemo'), false, '自动重抽被粘性墓碑拦下')
  assert.ok(fs.existsSync(archived), '自动重抽不得破坏归档版本')

  const restored = await restoreForgotten(root, { id: 'cap-dirtydemo' })
  assert.equal(restored.ok, true)
  assert.equal(isManuallyForgottenCapability(root, 'cap-dirtydemo'), false)
  assert.equal(loadCapabilities(root).some((x) => x.id === 'cap-dirtydemo'), true)
  assert.equal(fs.existsSync(archived), false)
  const again = writeCapabilityVersion(root, capInput({ description: '恢复后显式升级' }), { reason: 'auto-upgrade' })
  assert.equal(again.ok, true); assert.equal(again.version, 2)
})

function knowledgeInput(over = {}) {
  return {
    domain: '测试领域', problemClass: '脏知识方法', title: '一条待剔的脏知识', intent: '验证手动遗忘',
    triggers: ['脏知识触发'], method: { summary: '先核对来源再下结论，这条用于验证手动遗忘不参与后续召回。', steps: [{ action: '核对来源' }] },
    parameters: [{ key: 'source', label: '来源', direction: 'up', weight: 0.95, min: 0, max: 1 }],
    evidence: [], ...over
  }
}

function makeDraft(root, id) {
  const head = loadKnowledgeHead(root, id)
  const w = writeKnowledgeVersion(root, { ...head, version: head.version + 1, parentVersion: head.version, status: 'draft', updatedAt: at }, { action: 'auto-extract', reason: 'test-draft', actor: 'auto' })
  assert.equal(w.ok, true); return loadKnowledgeHead(root, id)
}

test('知识：遗忘后活跃索引/倒排/向量移除，自动抽取计划跳过同法；active 恢复 active，draft 恢复仍为 draft', async () => {
  const root = tempRoot()
  const a = upsertKnowledge(root, knowledgeInput())
  assert.equal(a.ok, true)
  seedVectors(root, [a.id])
  const head = loadKnowledgeHead(root, a.id)
  assert.equal(head.status, 'active')
  const res = await forgetMemory(root, { id: a.id, reason: '错误方法' })
  assert.equal(res.ok, true); assert.equal(res.kind, 'kn'); assert.equal(res.title, '一条待剔的脏知识')
  assert.equal(loadKnowledgeHead(root, a.id).status, 'deleted'); assert.equal(loadKnowledgeHead(root, a.id).forgottenManual, true)
  assert.equal(knIndex(root, { includeDraft: true }).some((x) => x.id === a.id), false)
  assert.equal(collectTriggerRows(root).some((x) => x[2] === a.id), false)
  assert.equal('' + a.id in readJson(indexFilePath(root, {})).docs, false)
  const item = { domain: '测试领域', method: { summary: '先核对来源再下结论，这条用于验证手动遗忘不参与后续召回。' }, parameters: [{ key: 'source' }] }
  assert.equal(planMerge(item, [loadKnowledgeHead(root, a.id)]).reason, 'forgotten', '自动知识计划不得换 id 重长')

  const r1 = await restoreForgotten(root, { id: a.id })
  assert.equal(r1.ok, true); assert.equal(r1.status, 'active')
  assert.equal(loadKnowledgeHead(root, a.id).status, 'active'); assert.equal(loadKnowledgeHead(root, a.id).forgottenManual, undefined)
  assert.equal(knIndex(root, { includeDraft: true }).some((x) => x.id === a.id), true)

  // 新条目的 head 降为 draft，验证恢复不会把待确认草案偷偷激活
  const b = upsertKnowledge(root, knowledgeInput({ problemClass: '脏知识草稿', title: '待确认的脏知识' }))
  assert.equal(b.ok, true); makeDraft(root, b.id)
  assert.equal(loadKnowledgeHead(root, b.id).status, 'draft')
  await forgetMemory(root, { id: b.id })
  assert.equal(loadKnowledgeHead(root, b.id).status, 'deleted')
  const r2 = await restoreForgotten(root, { id: b.id })
  assert.equal(r2.ok, true); assert.equal(r2.status, 'draft')
  assert.equal(loadKnowledgeHead(root, b.id).status, 'draft')
})

test('HTTP：/forget 必须二次确认；/forgotten 可列可恢复；/state 暴露 forgottenCount；坏动作/不存在正确报错', async () => {
  const root = tempRoot()
  writeCapabilityVersion(root, capInput({ id: 'cap-httpdemo', name: 'HTTP待剔能力' }))
  const routes = createRoutes({ root, logger: { warn() {}, info() {}, error() {} } })
  const fakeRes = () => ({ status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; this.headers = h || {} }, end(b) { this.body = b || '' } })
  const call = async (method, sub, body) => {
    const res = fakeRes()
    const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-dsh-memory-client': '1' }, method, url: '/memory-api' + sub }
    if (body !== undefined) req[Symbol.asyncIterator] = async function* () { yield Buffer.from(JSON.stringify(body)) }
    await routes[0].handler(req, res)
    return { status: res.status, body: JSON.parse(res.body || '{}') }
  }
  let r = await call('POST', '/forget', { id: 'cap-httpdemo' })
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'E_CONFIRM_REQUIRED')
  r = await call('POST', '/forget', { id: 'cap-httpdemo', action: 'nonsense', confirm: true })
  assert.equal(r.status, 400)
  r = await call('POST', '/forget', { id: 'cap-httpdemo', action: 'forget', confirm: true, reason: 'UI 手动剔除' })
  assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(r.body.recoverable, true)
  r = await call('GET', '/forgotten')
  assert.equal(r.status, 200); assert.equal(r.body.total, 1); assert.equal(r.body.items[0].id, 'cap-httpdemo'); assert.equal(r.body.items[0].title, 'HTTP待剔能力')
  r = await call('GET', '/state')
  assert.equal(r.body.forgottenCount, 1); assert.equal(r.body.counts.capabilities, undefined, '不扩充冻结的 counts 键集')
  r = await call('POST', '/forget', { id: 'cap-httpdemo', action: 'restore' })
  assert.equal(r.status, 200); assert.equal(r.body.restored, true)
  r = await call('GET', '/forgotten'); assert.equal(r.body.total, 0)
  r = await call('POST', '/forget', { id: 'cap-httpdemo', action: 'restore' })
  assert.equal(r.status, 404)
})

for (const [name, fn] of cases) {
  try { await fn(); console.log('PASS ', name); passed++ } catch (err) { console.log('FAIL ', name, '\n     ', err?.stack || err) }
}
console.log(`\nmanual-forget: ${passed}/${cases.length} passed`)
if (passed !== cases.length) process.exit(1)

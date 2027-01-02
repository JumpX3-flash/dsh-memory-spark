// 首次使用引导 + 历史会话主动读取：状态、幂等边界、单条失败隔离、取消、HTTP 接线。
// 运行：node test/history-read.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { ensureLayout, runtimePaths } from '../lib/fs.js'
import {
  readOnboarding, completeOnboarding, readHistoryState, historyView, runHistoryRead, discoverHistoryTargets
} from '../lib/history-read.js'
import { createRoutes } from '../lib/http.js'

let passed = 0
const cases = []
function test(name, fn) { cases.push([name, fn]) }
const tempRoot = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-history-')); ensureLayout(d); return d }
const writeManifest = (root, rows) => fs.writeFileSync(runtimePaths(root).manifestFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = { warn() {}, info() {}, error() {} }

test('onboarding: 默认未完成；完成后落盘可见；拒绝未知选择', () => {
  const root = tempRoot()
  assert.deepEqual(readOnboarding(root), { version: 1, seen: false, completedAt: null, choice: null })
  const done = completeOnboarding(root, { choice: 'read' })
  assert.equal(done.seen, true); assert.equal(done.choice, 'read'); assert.ok(done.completedAt)
  assert.equal(readOnboarding(root).seen, true)
  assert.throws(() => completeOnboarding(root, { choice: 'weird' }), (e) => e.code === 'E_BAD_REQUEST')
  assert.equal(readOnboarding(root).choice, 'read', '错误请求不能覆盖已保存选择')
})

test('history state: 缺文件/坏文件回落 idle；磁盘 running 但无活动任务报 interrupted', () => {
  const root = tempRoot()
  assert.equal(readHistoryState(root).status, 'idle')
  fs.writeFileSync(path.join(root, '.history-read.json'), '{bad json')
  assert.equal(readHistoryState(root).status, 'idle')
  fs.writeFileSync(path.join(root, '.history-read.json'), JSON.stringify({ status: 'running', total: 5, completed: 2 }))
  const view = historyView(root, { running: false })
  assert.equal(view.status, 'interrupted'); assert.equal(view.active, false); assert.equal(view.total, 5); assert.equal(view.completed, 2)
  assert.equal(historyView(root, { running: true }).active, true)
})

test('discover: 合并 raw 会话与 manifest；已归档不再标 hasRaw，仅 manifest 也纳入', async () => {
  const root = tempRoot()
  writeManifest(root, [{ sessionId: 'both', status: 'active' }, { sessionId: 'only-archive', status: 'active' }])
  const sq = { listSessions: async () => [{ header: { id: 'both' } }, { header: { id: 'new' } }] }
  const { targets } = await discoverHistoryTargets(root, sq)
  assert.deepEqual(targets.map((t) => t.id), ['both', 'new', 'only-archive'])
  assert.equal(targets[0].archived, true); assert.equal(targets[1].archived, undefined); assert.equal(targets[2].hasRaw, false)
})

test('job: 终稿不重复 digest 但原文可读时补跑能力；新会话与草稿补全；失败隔离；已归档抽知识；计数准确', async () => {
  const root = tempRoot()
  writeManifest(root, [
    { sessionId: 's-final-both', status: 'active', title: '旧终稿' },
    { sessionId: 's-draft-old', status: 'draft' },
    { sessionId: 's-old-only', status: 'active' }
  ])
  const rawIds = ['s-final-both', 's-new-only', 's-draft-old', 's-empty', 's-fail', 's-unreadable']
  const sq = {
    listSessions: async () => rawIds.map((id) => ({ header: { id } })),
    readSession: async (id) => {
      if (id === 's-unreadable') { const e = new Error('locked'); e.code = 'ELOCKED'; throw e }
      return { events: [{ id, type: 'user' }] }
    }
  }
  const digested = []
  const asked = []
  const kbCalls = []
  const capCalls = []
  const capabilities = (_root, opts) => {
    capCalls.push(opts.sessionId)
    assert.equal(opts.title, '旧终稿', '沿用 manifest 的标题，不改写情节')
    return { created: 1, bumped: 2, unchanged: 3, failures: 0 }
  }
  const digest = async (_root, id) => {
    digested.push(id)
    if (id === 's-empty') return { skipped: true, reason: 'empty-session' }
    if (id === 's-fail') { const e = new Error('disk'); e.code = 'EDISK'; throw e }
    if (id === 's-new-only') return { episode: { id: 'ep-new' }, capabilities: { created: 2, bumped: 1, unchanged: 1, failures: 0 } }
    if (id === 's-draft-old') return { episode: { id: 'ep-draft' }, capabilities: { created: 1, bumped: 0, unchanged: 0, failures: 0 } }
    throw new Error('unexpected digest ' + id)
  }
  const knowledge = async (_root, id, opts) => {
    assert.equal(opts.ignoreBudget, true, '主动读取不受后台预算限制')
    kbCalls.push(id); asked.push(id)
    if (id === 's-final-both') return { status: 'done', created: ['k4'], activeIds: ['k4'], draftIds: [], activated: true }
    if (id === 's-new-only') return { status: 'done', created: ['k1', 'k2'], activeIds: ['k1'], draftIds: ['k2'], activated: true }
    if (id === 's-draft-old') return { status: 'done', created: ['k3'], activeIds: ['k3'], draftIds: [], activated: true }
    if (id === 's-old-only') return { status: 'done', created: ['k5', 'k6'], activeIds: ['k5'], draftIds: ['k6'], activated: true }
    throw new Error('knowledge should not run for ' + id)
  }
  const st = await runHistoryRead(root, { sq, digest, knowledge, capabilities, logger: log, source: 'onboarding' })
  assert.equal(st.status, 'completed_with_errors')
  assert.equal(st.source, 'onboarding')
  assert.equal(st.total, 7); assert.equal(st.completed, 7); assert.equal(st.processed, 4)
  assert.equal(st.archivedOnly, 2); assert.equal(st.skipped, 2); assert.equal(st.failed, 1)
  assert.equal(st.summary.sessionsRead, 2); assert.equal(st.summary.episodes, 2)
  assert.equal(st.summary.capabilitiesCreated, 4); assert.equal(st.summary.capabilityBumps, 3); assert.equal(st.summary.capabilitiesUnchanged, 4)
  assert.equal(st.summary.knowledgeCreated, 6); assert.equal(st.summary.knowledgeActive, 4); assert.equal(st.summary.knowledgeDrafts, 2)
  assert.equal(st.summary.knowledgeFailed, 0); assert.equal(st.summary.knowledgeSkipped, 0)
  assert.deepEqual(digested, ['s-new-only', 's-draft-old', 's-empty', 's-fail'])
  assert.deepEqual(capCalls, ['s-final-both'], '只有「终稿且原文可读」补跑能力；纯归档记忆不伪造脚本能力')
  assert.deepEqual(asked, ['s-final-both', 's-new-only', 's-draft-old', 's-old-only'])
  assert.deepEqual(kbCalls, asked)
  const persisted = readHistoryState(root)
  assert.equal(persisted.status, 'completed_with_errors'); assert.equal(persisted.summary.knowledgeCreated, 6)
  assert.ok(persisted.finishedAt); assert.equal(persisted.completed, persisted.total)
})

test('job: 知识跳过原因可见（无模型），无模型不等于会话读取失败', async () => {
  const root = tempRoot()
  writeManifest(root, [{ sessionId: 'old', status: 'active' }])
  const sq = { listSessions: async () => [], readSession: async () => null }
  const st = await runHistoryRead(root, {
    sq, logger: log,
    knowledge: async () => ({ status: 'skipped', reason: 'no-llm' })
  })
  assert.equal(st.status, 'completed')
  assert.equal(st.processed, 1); assert.equal(st.summary.knowledgeSkipped, 1); assert.equal(st.knowledgeReasons['no-llm'], 1)
})

test('job: 知识提炼失败原因可见（timeout/empty/invalid-json），标为部分未成功', async () => {
  const root = tempRoot()
  writeManifest(root, [
    { sessionId: 'a', status: 'active' },
    { sessionId: 'b', status: 'active' },
    { sessionId: 'c', status: 'active' }
  ])
  const sq = { listSessions: async () => [], readSession: async () => null }
  const reasons = { a: 'timeout', b: 'empty', c: 'invalid-json' }
  const st = await runHistoryRead(root, {
    sq, logger: log,
    knowledge: async (_root, id) => ({ status: 'failed', reason: reasons[id] })
  })
  assert.equal(st.status, 'completed_with_errors')
  assert.equal(st.summary.knowledgeFailed, 3)
  assert.equal(st.knowledgeReasons.timeout, 1)
  assert.equal(st.knowledgeReasons.empty, 1)
  assert.equal(st.knowledgeReasons['invalid-json'], 1)
  assert.ok(st.summary.capabilityFailures >= 0)
  // 视图要能把失败原因带到前端
  const view = historyView(root, { running: false })
  assert.equal(view.knowledgeReasons.timeout, 1)
  assert.equal(view.knowledgeReasons['invalid-json'], 1)
})

test('job: 终稿补跑能力失败会进入摘要并标为部分未成功，不被知识成功掩盖', async () => {
  const root = tempRoot()
  writeManifest(root, [{ sessionId: 'old', status: 'active', title: '旧会话' }])
  const sq = { listSessions: async () => [{ header: { id: 'old' } }], readSession: async () => ({ events: [] }) }
  const st = await runHistoryRead(root, {
    sq, logger: log,
    capabilities: () => ({ created: 0, bumped: 0, unchanged: 0, failures: 2 }),
    knowledge: async () => ({ status: 'done', created: ['k'], activeIds: ['k'], draftIds: [] })
  })
  assert.equal(st.status, 'completed_with_errors')
  assert.equal(st.summary.capabilityFailures, 2)
  assert.equal(st.processed, 1)
})

test('job: 取消在会话之间生效，状态 cancelled 且不继续后面的会话', async () => {
  const root = tempRoot()
  let cancel = false
  const sq = {
    listSessions: async () => ['a', 'b', 'c'].map((id) => ({ header: { id } })),
    readSession: async () => ({ events: [] })
  }
  const digest = async () => { cancel = true; return { skipped: true } }
  const st = await runHistoryRead(root, { sq, digest, logger: log, isCancelled: () => cancel })
  assert.equal(st.status, 'cancelled'); assert.equal(st.total, 3); assert.equal(st.completed, 1); assert.equal(st.skipped, 1)
  assert.ok(st.finishedAt)
})

test('historyDeps 可注入；空 sq 时如实 interrupted 并落盘原因', async () => {
  const root = tempRoot()
  const st = await runHistoryRead(root, { logger: log })
  assert.equal(st.status, 'interrupted'); assert.equal(st.listingError, 'no-session-query')
  assert.equal(readHistoryState(root).status, 'interrupted')
})

const fakeRes = () => ({ status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; this.headers = h || {} }, end(b) { this.body = b || '' } })
const fakeReq = (method, url, body) => ({
  method, url: '/memory-api' + url, socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-dsh-memory-client': '1' },
  async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) }
})
async function call(routes, method, url, body) {
  const res = fakeRes()
  await routes[0].handler(fakeReq(method, url, body), res)
  return { status: res.status, json: res.body ? JSON.parse(res.body) : null }
}

test('HTTP: state 暴露 onboarding/history；完成引导；启动/重复启动 429/轮询完成；取消空闲幂等', async () => {
  const root = tempRoot()
  let n = 0
  const sq = {
    listSessions: async () => ['h1', 'h2'].map((id) => ({ header: { id } })),
    readSession: async () => ({ events: [] })
  }
  const routes = createRoutes({ root, logger: log, sessionQuery: () => sq, historyDeps: {
    digest: async () => { await sleep(12); return { episode: { id: 'ep' }, capabilities: { created: 1 } } },
    knowledge: async () => { n++; await sleep(12); return { status: 'done', created: ['k' + n], activeIds: ['k' + n], draftIds: [] } }
  } })
  const state0 = await call(routes, 'GET', '/state')
  assert.equal(state0.status, 200)
  assert.equal(state0.json.onboarding.seen, false); assert.equal(state0.json.historyRead.status, 'idle'); assert.equal(state0.json.historyRead.active, false)

  assert.equal((await call(routes, 'POST', '/onboarding', { seen: false })).status, 400)
  assert.equal((await call(routes, 'POST', '/onboarding', { seen: true, choice: 'read' })).json.onboarding.seen, true)
  assert.equal(readOnboarding(root).choice, 'read')

  const start = await call(routes, 'POST', '/history/read', { action: 'start', source: 'onboarding' })
  assert.equal(start.status, 200); assert.equal(start.json.ok, true); assert.equal(start.json.historyRead.source, 'onboarding')
  const dup = await call(routes, 'POST', '/history/read', { action: 'start' })
  assert.equal(dup.status, 429); assert.equal(dup.json.error.code, 'E_BUSY')

  let view = null
  for (let i = 0; i < 120; i++) {
    await sleep(14)
    view = (await call(routes, 'GET', '/history/read')).json.historyRead
    if (!view.active) break
  }
  assert.ok(view && view.active === false, 'job must finish')
  assert.equal(view.status, 'completed'); assert.equal(view.total, 2); assert.equal(view.completed, 2)
  assert.equal(view.processed, 2); assert.equal(view.summary.knowledgeCreated, 2); assert.equal(n, 2)
  const after = await call(routes, 'GET', '/state')
  assert.equal(after.json.onboarding.seen, true); assert.equal(after.json.historyRead.completed, 2); assert.equal(after.json.historyRead.active, false)
  const idleCancel = await call(routes, 'POST', '/history/read', { action: 'cancel' })
  assert.equal(idleCancel.status, 200); assert.equal(idleCancel.json.cancelling, false)
})

test('HTTP: 宿主没有会话服务时 start 明确 503 E_NO_SESSION_QUERY，不启动空转', async () => {
  const root = tempRoot()
  const routes = createRoutes({ root, logger: log })
  const r = await call(routes, 'POST', '/history/read', { action: 'start' })
  assert.equal(r.status, 503); assert.equal(r.json.error.code, 'E_NO_SESSION_QUERY')
  assert.equal((await call(routes, 'POST', '/history/read', { action: 'weird' })).status, 400)
  assert.equal(readHistoryViewIdle(root), true)
})
function readHistoryViewIdle(root) { return historyView(root).status === 'idle' && historyView(root).active === false }

for (const [name, fn] of cases) {
  try { await fn(); passed++; console.log('PASS ' + name) }
  catch (err) { console.error('FAIL ' + name + ' :: ' + (err?.stack || err)); process.exitCode = 1 }
}
console.log(`\nhistory-read: ${passed}/${cases.length} passed`)
if (passed !== cases.length) process.exit(1)

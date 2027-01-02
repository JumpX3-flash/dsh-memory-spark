// dsh-memory-spark · HTTP 端点纯函数自测（08-ui-spec §8 步骤 2）
// 运行：node test/http-selftest.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import {
  __setIndexSourcesForTest, INDEX_FIELDS, isLoopback, guard, redact, validId, buildState, buildSearch, buildRead, createRoutes
} from '../lib/http.js'
import { ensureLayout, runtimePaths } from '../lib/fs.js'
import { buildStats } from '../lib/stats.js'
import { appendCall } from '../lib/call-log.js'
import { readGateAuditSummary } from '../lib/value-gate.js'
import { writeCapabilityVersion, loadCapabilities } from '../lib/capability.js'
import { upsertKnowledge, loadKnowledgeHead, writeKnowledgeVersion } from '../lib/knowledge.js'

let passed = 0
const results = []
function test(name, fn) {
  try { fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const fakeRes = () => {
  const r = { status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; this.headers = h || {} }, end(b) { this.body = b || '' } }
  return r
}
const req = (over = {}) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-dsh-memory-client': '1' }, ...over })

test('isLoopback: 127.0.0.1 / ::1 / ::ffff:127.0.0.1 放行，10.0.0.2 拒绝', () => {
  assert.equal(isLoopback({ socket: { remoteAddress: '127.0.0.1' } }), true)
  assert.equal(isLoopback({ socket: { remoteAddress: '::1' } }), true)
  assert.equal(isLoopback({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true)
  assert.equal(isLoopback({ socket: { remoteAddress: '10.0.0.2' } }), false)
})

test('guard: 回环+头 → 放行', () => {
  const res = fakeRes()
  assert.equal(guard(req(), res), true)
  assert.equal(res.status, 0)
})
test('guard: 非回环 → 403 E_LOOPBACK_ONLY', () => {
  const res = fakeRes()
  assert.equal(guard(req({ socket: { remoteAddress: '192.168.1.9' } }), res), false)
  assert.equal(res.status, 403)
  assert.equal(JSON.parse(res.body).error.code, 'E_LOOPBACK_ONLY')
})
test('guard: 缺自定义头 → 403 E_GUARD_HEADER', () => {
  const res = fakeRes()
  assert.equal(guard(req({ headers: {} }), res), false)
  assert.equal(JSON.parse(res.body).error.code, 'E_GUARD_HEADER')
})
test('guard: sec-fetch-site: cross-site → 403 E_GUARD_ORIGIN', () => {
  const res = fakeRes()
  assert.equal(guard(req({ headers: { 'x-dsh-memory-client': '1', 'sec-fetch-site': 'cross-site' } }), res), false)
  assert.equal(JSON.parse(res.body).error.code, 'E_GUARD_ORIGIN')
})
test('guard: 异地 Origin → 403；本机 Origin → 放行', () => {
  const bad = fakeRes()
  assert.equal(guard(req({ headers: { 'x-dsh-memory-client': '1', origin: 'http://evil.com' } }), bad), false)
  assert.equal(JSON.parse(bad.body).error.code, 'E_GUARD_ORIGIN')
  const good = fakeRes()
  assert.equal(guard(req({ headers: { 'x-dsh-memory-client': '1', origin: 'http://127.0.0.1:53243' } }), good), true)
})

test('redact: 6 条规则全覆盖', () => {
  const cases = [
    ['sk-abcdefghijklmnop', 'api-key'],
    ['ghp_' + 'abcdefghijklmnopqrstuvwxyz', 'github-token'],
    ['xoxb-1234567890-abcd', 'slack-token'],
    ['AKIA' + 'ABCDEFGHIJKLMNOP', 'aws-key'],
    ['Bearer abcdefghijklmnopqrstuvwxyz', 'Bearer [REDACTED]'],
    ['password: hunter2hunter2', 'password']
  ]
  for (const [input, expect] of cases) {
    const out = redact(input)
    assert.ok(out.includes('REDACTED') || out.includes('[REDACTED'), `未脱敏: ${input} → ${out}`)
    assert.ok(!out.includes(input.split(':').pop().split(' ').pop()) || expect === 'password', `残留: ${out}`)
  }
  assert.equal(redact('普通中文文本'), '普通中文文本')
})

test('validId: pref-/ep- 且字符集/长度受限', () => {
  assert.equal(validId('pref-0042'), true)
  assert.equal(validId('ep-191fcm4'), true)
  assert.equal(validId('pref-'), false)
  assert.equal(validId('ep-../../etc/passwd'), false)
  assert.equal(validId('x-123'), false)
})

// 空记忆区端到端（不污染真实库）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-http-'))
ensureLayout(tmp)

test('buildState: 空库返回计数 0 且结构齐全', () => {
  const s = buildState(tmp, { recall: { threshold: 3 } })
  assert.equal(s.ok, true)
  assert.equal(s.version, 1)
  assert.deepEqual(s.counts, { episodes: 0, preferences: 0, preferencesDeleted: 0, triggers: 0, knowledge: 0, knowledgeDraft: 0 })
  assert.equal(s.indexes.stale, false) // ensureLayout 已建空 triggers.tsv，与索引同代 → 不 stale
  assert.equal(s.indexes.triggersRows, 0)
  assert.equal(s.lastRecall, null)
  assert.ok(s.config.recall.threshold !== undefined)
  // t30：遗忘态是 /state 顶层键（**不进 counts** —— 上面那条 deepEqual 是防计数静默消失的闸）
  assert.ok(s.forgetting && typeof s.forgetting === 'object', '/state 必须带 forgetting 顶层键')
  for (const k of ['expiring', 'archived', 'neverUsed']) {
    assert.equal(typeof s.forgetting[k], 'number', `forgetting.${k} 必须是数值`)
  }
})

test('buildSearch: q 太短 → E_BAD_REQUEST；合法 → ok', () => {
  assert.equal(buildSearch(tmp, 'a')[1] === undefined ? buildSearch(tmp, 'a').error[0] : 'E_BAD_REQUEST', 'E_BAD_REQUEST')
  assert.equal(buildSearch(tmp, 'pnpm').ok, true)
  assert.equal(buildSearch(tmp, 'pnpm', 'bogus').error[0], 'E_BAD_REQUEST')
})

test('buildRead: 非法 id → 400；不存在 → 404；路径穿越被拒', () => {
  assert.equal(buildRead(tmp, '../../etc').error[0], 'E_BAD_REQUEST')
  assert.equal(buildRead(tmp, 'pref-9999').error[0], 'E_NOT_FOUND')
})

test('createRoutes: 返回一个 prefix 路由且 handler 可调用', async () => {
  const routes = createRoutes({ root: tmp, logger: { warn() {}, info() {} } })
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/memory-api')
  const res = fakeRes()
  await routes[0].handler({ ...req(), method: 'GET', url: '/memory-api/state' }, res)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.counts.episodes, 0)
})

test('t35 GET /capabilities：只读列表（空根 0 条，登记后含脚本/触发词）', async () => {
  const routes = createRoutes({ root: tmp, logger: { warn() {}, info() {} } })
  const res = fakeRes()
  await routes[0].handler({ ...req(), method: 'GET', url: '/memory-api/capabilities' }, res)
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), { ok: true, total: 0, entries: [] })
  writeCapabilityVersion(tmp, {
    id: 'cap-t35demo', name: 'render-report', description: '生成报告', howToUse: 'node gen.mjs',
    triggers: ['报告', 'report'], scripts: [{ name: 'gen.mjs', content: 'console.log(1)' }], evidence: []
  })
  const res2 = fakeRes()
  await routes[0].handler({ ...req(), method: 'GET', url: '/memory-api/capabilities' }, res2)
  const payload = JSON.parse(res2.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.total, 1)
  assert.equal(payload.entries[0].id, 'cap-t35demo')
  assert.equal(payload.entries[0].scripts[0].name, 'gen.mjs')
  assert.ok(payload.entries[0].triggers.includes('报告'))
})

// 回归：/brain 必须带 { ok: true } 信封（面板 api() 只认 ok===true，缺了会被误报 E_INTERNAL）
test('t49 GET /brain：返回 ok:true 信封 + 图数据（空库也不得被判为 E_INTERNAL）', async () => {
  const routes = createRoutes({ root: tmp, logger: { warn() {}, info() {} } })
  const res = fakeRes()
  await routes[0].handler({ ...req(), method: 'GET', url: '/memory-api/brain' }, res)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(typeof payload.revision, 'string')
  assert.ok(payload.counts && typeof payload.counts.nodes === 'number')
  assert.ok(Array.isArray(payload.nodes))
  assert.ok(Array.isArray(payload.edges))
})

// ---- t14：POST /memory-api/config 主开关（localhost+头守卫、无 CORS、写 config.json 免重启）----
async function acheck(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}
const routes14 = createRoutes({ root: tmp, logger: { warn() {}, info() {} } })
const postReq = (body, over = {}) => ({
  ...req(), method: 'POST', url: '/memory-api/config',
  async *[Symbol.asyncIterator]() { yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) },
  ...over
})
await acheck('t14 /state 默认 enabled=true', async () => {
  const res = fakeRes()
  await routes14[0].handler({ ...req(), method: 'GET', url: '/memory-api/state' }, res)
  assert.equal(JSON.parse(res.body).enabled, true)
})
await acheck('t14 POST /config {enabled:false} → 200，state 立即反映（免重启）', async () => {
  const res = fakeRes()
  await routes14[0].handler(postReq({ enabled: false }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).enabled, false)
  const s = fakeRes()
  await routes14[0].handler({ ...req(), method: 'GET', url: '/memory-api/state' }, s)
  assert.equal(JSON.parse(s.body).enabled, false)
})
await acheck('t14 POST /config 非布尔 → 400 E_BAD_REQUEST', async () => {
  const res = fakeRes()
  await routes14[0].handler(postReq({ enabled: 'nope' }), res)
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).error.code, 'E_BAD_REQUEST')
})
await acheck('t14 POST /config 跨站 → 403（同守卫）', async () => {
  const res = fakeRes()
  await routes14[0].handler(postReq({ enabled: true }, { headers: { 'x-dsh-memory-client': '1', 'sec-fetch-site': 'cross-site' } }), res)
  assert.equal(res.status, 403)
})
await acheck('t14 恢复开启 → 200 enabled=true', async () => {
  const res = fakeRes()
  await routes14[0].handler(postReq({ enabled: true }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).enabled, true)
})

// ---------- v2 §8 新端点 ----------
const routesV2 = createRoutes({ root: tmp, rootRef: { get: () => tmp, set() {} }, logger: { warn() {}, info() {} } })
const callV2 = async (method, url, body) => {
  const res = fakeRes()
  const handler = routesV2.find((r) => r.method === method && url.startsWith(r.path.replace(/\/$/, '')))
  const target = handler || routesV2[0]
  await target.handler(body === undefined ? { ...req(), method, url } : postReq(body, { method, url }), res)
  return res
}
const bodyOf = (res) => { try { return JSON.parse(res.body) } catch { return {} } }

await acheck('v2 /state 暴露 v2 能力标志与根来源', async () => {
  const res = await callV2('GET', '/memory-api/state')
  const b = bodyOf(res)
  assert.equal(b.features.capability, true)
  assert.equal(b.features.migration, true)
  assert.equal(b.features.busyInterject, true)
  assert.ok(typeof b.rootSource === 'string' && b.rootSource.length > 0)
})

await acheck('v2 /root/validate 拒绝非空未知目录（U11）', async () => {
  const stray = path.join(os.tmpdir(), `dml-stray-${Date.now()}`)
  fs.mkdirSync(stray, { recursive: true })
  fs.writeFileSync(path.join(stray, 'keep.txt'), 'x')
  const res = await callV2('POST', '/memory-api/root/validate', { root: stray })
  const b = bodyOf(res)
  assert.equal(res.status, 400)
  assert.equal(b.ok, false)
  assert.equal(b.code, 'E_NOT_EMPTY')
})

await acheck('v2 /root/migrate 无 confirm → 409', async () => {
  const res = await callV2('POST', '/memory-api/root/migrate', { to: path.join(tmp, 'new-root'), keepOld: true })
  assert.equal(res.status, 409)
})

await acheck('v2 /capability delete 无 confirm → 409', async () => {
  const res = await callV2('POST', '/memory-api/capability', { action: 'delete', id: 'cap-nope' })
  assert.equal(res.status, 409)
})

await acheck('v2 /script 未知能力 → 404', async () => {
  const res = await callV2('GET', '/memory-api/script?id=cap-nope&name=x.js')
  assert.equal(res.status, 404)
})

await acheck('v2 /introspection 开关 → 搜索返回 staleRoots/cssVars', async () => {
  const on = await callV2('POST', '/memory-api/introspection', { enabled: true })
  assert.equal(on.status, 200)
  const s = await callV2('GET', '/memory-api/search?q=%E8%AE%B0%E5%BF%86&kind=pref')
  const b = bodyOf(s)
  assert.ok(b.introspection && Array.isArray(b.introspection.staleRoots) && Array.isArray(b.introspection.cssVars))
  const off = await callV2('POST', '/memory-api/introspection', { enabled: false })
  assert.equal(bodyOf(off).enabled, false)
})

await acheck('v2 /search kind=cap 返回能力命中结构', async () => {
  const res = await callV2('GET', '/memory-api/search?q=%E5%AF%BC%E5%87%BA&kind=cap')
  const b = bodyOf(res)
  assert.equal(res.status, 200)
  assert.ok(Array.isArray(b.hits))
})

await acheck('V2-11 /search kind=cap 的 triggers 是字符串数组', async () => {
  writeCapabilityVersion(tmp, {
    name: '导出脚本', description: '把设置导出为 CSV', triggers: ['导出', 'csv'],
    howToUse: '', confidence: 'derived', sourceSessions: ['s1'], generator: { kind: 'archive' },
    scripts: [{ name: 'export.js', content: 'export const a = 1\n', lang: 'js' }]
  })
  const res = await callV2('GET', '/memory-api/search?q=%E5%AF%BC%E5%87%BA&kind=cap')
  const b = bodyOf(res)
  assert.equal(res.status, 200)
  const targets = b.hits.filter((h) => h.kind === 'cap')
  assert.ok(targets.length > 0, '应命中能力')
  for (const h of targets) {
    assert.ok(Array.isArray(h.triggers) && h.triggers.every((t) => typeof t === 'string'), `triggers 必须是字符串：${JSON.stringify(h.triggers)}`)
  }
})

/* ---- v3.2：/list 浏览端点（无查询词时按类型列行，UI 的「全部/偏好/情节/能力/知识/最近」段用） ---- */
await acheck('v3.2 /list kind=cap 只回能力行，且不带正文', async () => {
  const res = await callV2('GET', '/memory-api/list?kind=cap')
  const b = bodyOf(res)
  assert.equal(res.status, 200)
  assert.equal(b.ok, true)
  assert.ok(Array.isArray(b.rows), 'rows 必须是数组')
  assert.ok(b.rows.every((r) => r.kind === 'cap'), 'kind=cap 不允许混入其它类型')
  assert.ok(b.rows.every((r) => typeof r.title === 'string' && r.title.length > 0), '每行都要有标题')
  assert.ok(b.rows.every((r) => !('text' in r) && !('value' in r)), '浏览行不带正文（正文只走 /read）')
})

await acheck('v3.2 /list 非法 kind / sort → 400 E_BAD_REQUEST', async () => {
  const badKind = await callV2('GET', '/memory-api/list?kind=nope')
  assert.equal(badKind.status, 400)
  assert.equal(bodyOf(badKind).error.code, 'E_BAD_REQUEST')
  const badSort = await callV2('GET', '/memory-api/list?sort=nope')
  assert.equal(badSort.status, 400)
  assert.equal(bodyOf(badSort).error.code, 'E_BAD_REQUEST')
})

await acheck('v3.2 /list sort=recent 按时间倒序，offset 真的跳过第一行', async () => {
  const all = bodyOf(await callV2('GET', '/memory-api/list?kind=cap&sort=recent&limit=50'))
  const times = all.rows.map((r) => Date.parse(String(r.updatedAt || '')) || 0)
  for (let i = 1; i < times.length; i++) assert.ok(times[i] <= times[i - 1], '必须按 updatedAt 倒序')
  if (all.rows.length > 1) {
    const page = bodyOf(await callV2('GET', '/memory-api/list?kind=cap&sort=recent&limit=1&offset=1'))
    assert.equal(page.rows.length, 1)
    assert.equal(page.offset, 1)
    assert.equal(page.rows[0].id, all.rows[1].id, 'offset=1 必须跳过第一行')
    assert.equal(page.hasMore, all.rows.length > 2)
  }
})

await acheck('v3.2 /list 列表行的 id 能被 /read 下钻（与 /search 命中同形）', async () => {
  const b = bodyOf(await callV2('GET', '/memory-api/list?kind=all&limit=10'))
  const targets = b.rows.filter((r) => r.kind === 'cap' || r.kind === 'pref' || r.kind === 'ep')
  assert.ok(targets.length > 0, '前置数据里至少要有能力行')
  for (const row of targets) {
    const r = bodyOf(await callV2('GET', `/memory-api/read?id=${encodeURIComponent(String(row.id))}`))
    assert.equal(r.ok, true, `列表行的 id 必须能下钻：${row.id}`)
  }
})

/* ---- v3.1 t40：知识草案端点（GET 含 draft / POST confirm|reject / state.autoExtract） ---- */
const knRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-http-kn-'))
ensureLayout(knRoot)
const routesKn = createRoutes({ root: knRoot, logger: { warn() {}, info() {} } })
const callKn = async (method, url, body) => {
  const res = fakeRes()
  await routesKn[0].handler(body === undefined ? { ...req(), method, url } : postReq(body, { method, url }), res)
  return res
}
let knDraftId = ''

await acheck('v3.1 GET /knowledge 空库 → total 0 / drafts 0', async () => {
  const res = await callKn('GET', '/memory-api/knowledge?status=all')
  const b = bodyOf(res)
  assert.equal(res.status, 200)
  assert.equal(b.total, 0)
  assert.equal(b.drafts, 0)
})

await acheck('v3.1 POST /knowledge confirm：draft → active 且状态可见', async () => {
  const up = upsertKnowledge(knRoot, {
    domain: '金融', problemClass: '股指方向预测', title: '用政策面先判方向', intent: '判断方向',
    triggers: ['股指', '方向'], method: { summary: '先用政策面判方向，再用资金面确认，最后看情绪指标决定仓位。', steps: [{ action: '读政策公报判断基调' }, { action: '看资金流向' }, { action: '核对情绪指标' }], whenToUse: '判断大盘方向时' },
    parameters: [{ key: 'policy', label: '政策面', direction: 'up', weight: 0.5, min: 0, max: 1 }, { key: 'flow', label: '资金面', direction: 'up', weight: 0.5, min: 0, max: 1 }],
    evidence: [{ episodeId: 'ep-x', quote: '先用政策面判方向' }],
    schema: 4, status: 'draft', confidence: 0.82, generator: { kind: 'auto-extract', at: new Date().toISOString() }, sourceEpisodeId: 'ep-x'
  })
  assert.equal(up.ok, true)
  knDraftId = up.id
  // 模拟自动抽取产出：写成 draft 新版本（upsert 只能建 active）
  const head = loadKnowledgeHead(knRoot, up.id)
  const draft = writeKnowledgeVersion(knRoot, {
    ...head,
    version: Number(head.version) + 1,
    parentVersion: Number(head.version),
    status: 'draft',
    schema: 4,
    confidence: 0.82,
    generator: { kind: 'auto-extract', at: new Date().toISOString(), pluginVersion: 'test' },
    sourceEpisodeId: 'ep-x'
  }, { action: 'auto-extract', reason: 'test-draft', actor: 'auto' })
  assert.equal(draft.ok, true)
  const list = bodyOf(await callKn('GET', '/memory-api/knowledge?status=all'))
  assert.equal(list.drafts, 1)
  assert.equal(list.entries[0].status, 'draft')
  assert.equal(list.entries[0].confidence, 0.82)
  assert.equal(list.entries[0].auto, true)
  assert.equal(list.entries[0].sourceEpisodeId, 'ep-x')
  const onlyActive = bodyOf(await callKn('GET', '/memory-api/knowledge?status=active'))
  assert.equal(onlyActive.total, 0)
  const confirm = bodyOf(await callKn('POST', '/memory-api/knowledge', { id: knDraftId, action: 'confirm' }))
  assert.equal(confirm.ok, true)
  assert.equal(confirm.status, 'active')
  const after = bodyOf(await callKn('GET', '/memory-api/knowledge?status=active'))
  assert.equal(after.total, 1)
  assert.equal(after.drafts, 0)
})

await acheck('v3.1 POST /knowledge：坏 action/非法 id → 400；拒绝非 draft → 409', async () => {
  const bad1 = bodyOf(await callKn('POST', '/memory-api/knowledge', { id: 'kn-00000000', action: 'oops' }))
  assert.equal(bad1.error.code, 'E_BAD_REQUEST')
  const bad2 = bodyOf(await callKn('POST', '/memory-api/knowledge', { id: '../x', action: 'confirm' }))
  assert.equal(bad2.error.code, 'E_BAD_REQUEST')
  const bad3 = bodyOf(await callKn('POST', '/memory-api/knowledge', { id: knDraftId, action: 'reject' }))
  assert.equal(bad3.error.code, 'E_NOT_DRAFT')
})

await acheck('regression GET /knowledge：拒绝后的草稿带 rejectedAt，不复活、不计入待确认', async () => {
  const head = loadKnowledgeHead(knRoot, knDraftId)
  const made = writeKnowledgeVersion(knRoot, {
    ...head, version: Number(head.version) + 1, parentVersion: Number(head.version), status: 'draft'
  }, { action: 'auto-extract', reason: 'reject-regression', actor: 'auto' })
  assert.equal(made.ok, true)
  const before = bodyOf(await callKn('GET', '/memory-api/knowledge?status=all'))
  assert.equal(before.drafts, 1)
  const rejected = bodyOf(await callKn('POST', '/memory-api/knowledge', { id: knDraftId, action: 'reject' }))
  assert.equal(rejected.ok, true)
  const after = bodyOf(await callKn('GET', '/memory-api/knowledge?status=all'))
  const row = after.entries.find((e) => e.id === knDraftId)
  assert.ok(row && row.rejectedAt, 'GET 必须返回 rejectedAt，否则已丢弃草案刷新后复活')
  assert.equal(row.status, 'draft')
  assert.equal(after.drafts, 0, '已拒绝的不计入待确认')
})

await acheck('v3.1 GET /state：autoExtract 快照 + counts.knowledgeDraft', async () => {
  const st = bodyOf(await callKn('GET', '/memory-api/state'))
  assert.equal(st.ok, true)
  assert.ok(st.counts.knowledgeDraft === 0)
  assert.ok(st.features.autoKnowledge === true)
  assert.ok(st.autoExtract === null || typeof st.autoExtract === 'object')
})

await acheck('v3.1 POST /config：knowledge 白名单（autoActivate）可单独更新并持久化', async () => {
  const r1 = bodyOf(await callKn('POST', '/memory-api/config', { knowledge: { autoActivate: 'draft' } }))
  assert.equal(r1.ok, true)
  assert.equal(r1.knowledge.autoActivate, 'draft')
  const st1 = bodyOf(await callKn('GET', '/memory-api/state'))
  assert.equal(st1.autoExtract.enabled, true)
  const r2 = bodyOf(await callKn('POST', '/memory-api/config', { knowledge: { autoActivate: 'high' } }))
  assert.equal(r2.ok, true)
  assert.equal(r2.knowledge.autoActivate, 'high')
  const bad = bodyOf(await callKn('POST', '/memory-api/config', {}))
  assert.equal(bad.error.code, 'E_BAD_REQUEST')
  const bad2 = bodyOf(await callKn('POST', '/memory-api/config', { knowledge: 'x' }))
  assert.equal(bad2.error.code, 'E_BAD_REQUEST')
})

await acheck('v3.2 POST /config：archive 价值门控开关可单独更新并持久化；非法类型 400', async () => {
  const r1 = bodyOf(await callKn('POST', '/memory-api/config', { archive: { valueGate: false, valueMinScore: 4 } }))
  assert.equal(r1.ok, true)
  assert.equal(r1.archive.valueGate, false)
  assert.equal(r1.archive.valueMinScore, 4)
  const st1 = bodyOf(await callKn('GET', '/memory-api/state'))
  assert.equal(st1.valueGate.enabled, false)
  const r2 = bodyOf(await callKn('POST', '/memory-api/config', { archive: { valueGate: true, valueMinScore: 2 } }))
  assert.equal(r2.ok, true)
  const bad = bodyOf(await callKn('POST', '/memory-api/config', { archive: { valueGate: 'yes' } }))
  assert.equal(bad.error.code, 'E_BAD_REQUEST')
  const bad2 = bodyOf(await callKn('POST', '/memory-api/config', { archive: { valueMinScore: 'x' } }))
  assert.equal(bad2.error.code, 'E_BAD_REQUEST')
  const st2 = bodyOf(await callKn('GET', '/memory-api/state'))
  assert.equal(st2.valueGate.enabled, true)
})

/* ---- v3 t32：记忆包端点（导出 / 导入 / 进度） ---- */
const pkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-http-pkg-'))
ensureLayout(pkgRoot)
fs.writeFileSync(path.join(pkgRoot, 'preferences.raw.jsonl'), JSON.stringify({ at: '2026-12-01T00:00:00.000Z', action: 'set', id: 'pref-p1', key: 'pkg', value: 'pnpm' }) + '\n')
const routesPkg = createRoutes({ root: pkgRoot, logger: { warn() {}, info() {} } })
const callPkg = async (method, url, body) => {
  const res = fakeRes()
  await routesPkg[0].handler(body === undefined ? { ...req(), method, url } : postReq(body, { method, url }), res)
  return res
}
const outDirPkg = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-http-out-'))
let PKG_PATH = ''

await acheck('t32 POST /export 产出记忆包并回传路径/计数', async () => {
  const res = await callPkg('POST', '/memory-api/export', { outDir: outDirPkg })
  const b = bodyOf(res)
  assert.equal(res.status, 200)
  assert.equal(b.ok, true)
  assert.ok(fs.existsSync(b.path), '包文件应存在')
  assert.ok(b.counts && b.counts.files >= 4)
  PKG_PATH = b.path
})

await acheck('t32 GET /package-status 回传阶段与上次导出', async () => {
  const res = await callPkg('GET', '/memory-api/package-status')
  const b = bodyOf(res)
  assert.equal(res.status, 200)
  assert.equal(b.ok, true)
  assert.ok(typeof b.phase === 'string')
})

await acheck('t32b POST /export 拒绝不在白名单里的落点（S1）', async () => {
  const winRoot = process.env.SystemRoot || path.parse(process.execPath).root
  const outside = path.join(winRoot, 'System32', 'dml-should-not-exist')
  const res = await callPkg('POST', '/memory-api/export', { outDir: outside })
  const b = bodyOf(res)
  assert.equal(res.status, 403)
  assert.equal(b.error.code, 'E_EXPORT_DIR_OUTSIDE')
  assert.equal(fs.existsSync(outside), false, '被拒的落点不得被创建')
})

await acheck('t32 POST /import dryRun 只预览不落盘', async () => {
  const before = fs.readdirSync(pkgRoot).sort().join(',')
  const res = await callPkg('POST', '/memory-api/import', { path: PKG_PATH, dryRun: true })
  const b = bodyOf(res)
  assert.equal(res.status, 200)
  assert.equal(b.dryRun, true)
  assert.ok(b.preview && typeof b.preview.preferences === 'object')
  assert.equal(fs.readdirSync(pkgRoot).sort().join(','), before, 'dryRun 不应改根目录')
})

await acheck('t32 POST /import 缺 path → 400 E_IMPORT_PATH_INVALID', async () => {
  const res = await callPkg('POST', '/memory-api/import', {})
  const b = bodyOf(res)
  assert.equal(res.status, 400)
  assert.equal(b.error.code, 'E_IMPORT_PATH_INVALID')
})

await acheck('t32 POST /import 不存在的包 → 4xx 且 error.code 明确', async () => {
  const res = await callPkg('POST', '/memory-api/import', { path: path.join(outDirPkg, 'nope.zip') })
  const b = bodyOf(res)
  assert.ok(res.status >= 400 && res.status < 500)
  assert.ok(/E_IMPORT/.test(b.error.code), `应带 E_IMPORT_* 错误码，实际 ${b.error.code}`)
})

fs.rmSync(pkgRoot, { recursive: true, force: true })
fs.rmSync(outDirPkg, { recursive: true, force: true })

// ---- t47d：DSH 0.3 严格 service-access 下的 webServer 接线 ----
// 0.3.0-rc.1 起，没写进 inject 的服务直接取会抛 "cannot get property 'webServer' without inject"。
// 旧实现一次性 ctx.get('webServer') 拿到 null 就放弃 → 重启后面板整块 E_NO_ROUTE。
await acheck('t47d 取不到 webServer 时声明依赖，就绪后再挂满路由', async () => {
  const { registerMemoryHttp } = await import('../lib/http.js')
  const registered = []
  const logs = []
  let injectDeps = null
  let injectCb = null
  const ctx = {
    // 严格 service-access：读属性 / get 都抛
    get webServer() { throw new Error("cannot get property 'webServer' without inject") },
    get(name) { throw new Error(`cannot get property '${name}' without inject`) },
    inject(deps, cb) { injectDeps = deps; injectCb = cb; return () => {} },
    effect(fn) { fn(); return () => {} }
  }
  const dispose = registerMemoryHttp(ctx, { root: tmp, logger: { warn: (m) => logs.push(String(m)), info() {} } })
  assert.equal(typeof dispose, 'function', '返回 disposer')
  assert.deepEqual(injectDeps, ['webServer'], '声明 webServer 依赖而不是直接判死')
  assert.ok(!logs.some((l) => l.includes('E_NO_ROUTE')), '未就绪时不再提前报警')
  assert.equal(registered.length, 0, '就绪前不挂载')

  injectCb({
    webServer: { register: (route) => { registered.push(route.path); return () => {} } },
    effect: (fn) => { fn(); return () => {} }
  })
  assert.ok(registered.length >= 1, 'webServer 就绪后挂上路由')
  assert.ok(registered.every((p) => String(p).startsWith('/memory-api')), '挂的都是 /memory-api 前缀')
})

await acheck('t47d 已就绪时同步挂载，不额外产生注入', async () => {
  const { registerMemoryHttp } = await import('../lib/http.js')
  const registered = []
  let injected = false
  const ctx = {
    webServer: { register: (route) => { registered.push(route.path); return () => {} } },
    get() { throw new Error('已就绪时不应回退到 get') },
    inject() { injected = true; return () => {} },
    effect(fn) { fn(); return () => {} }
  }
  registerMemoryHttp(ctx, { root: tmp, logger: { warn() {}, info() {} } })
  assert.equal(injected, false, '不走 inject')
  assert.ok(registered.length >= 1, '同步挂载成功')
})

// ---- v3.3：调用统计 + 删除跳过记录 ----
const routesNoState = createRoutes({ root: tmp, logger: { warn() {}, info() {} } })
const fakeState = {
  day: { skipped: 5, byReason: { social: 5 }, lastAt: '2026-12-13T10:00:00Z', lastCode: 'social' },
  persisted: 0,
  valueGateDay() { return this.day },
  schedulePersist() { this.persisted++ }
}
const routesWithState = createRoutes({ root: tmp, logger: { warn() {}, info() {} }, ctl: { state: fakeState } })
const getReq = (p) => ({ ...req(), method: 'GET', url: '/memory-api' + p })
const postBody = (p, body) => ({
  ...req(), method: 'POST', url: '/memory-api' + p,
  async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) }
})

await acheck('v3.3 GET /stats 空库也返回完整骨架（不裂）', async () => {
  const res = fakeRes()
  await routesNoState[0].handler(getReq('/stats?days=7'), res)
  assert.equal(res.status, 200)
  const b = JSON.parse(res.body)
  for (const k of ['range', 'calls', 'days', 'recalls', 'misses', 'tools', 'savings', 'valueGate']) assert.ok(k in b, `${k} 字段在`)
  assert.equal(b.range.days, 7)
  assert.equal(b.days.length, 7, '近 7 天补齐连续日历')
  assert.equal(b.calls.total, 0)
  assert.deepEqual(b.tools, [])
})

await acheck('v3.3 GET /stats 汇总调用流水：today / byKind / 工具成功失败 / 注入估算', async () => {
  const now = new Date().toISOString()
  appendCall(tmp, { kind: 'recall', ts: now, sessionId: 's1', query: '包管理器', hits: ['ep-a', 'ep-b', 'ep-c'], chars: 800 })
  appendCall(tmp, { kind: 'recall', ts: now, sessionId: 's2', query: '锁文件', hits: ['ep-a'], chars: 400 })
  appendCall(tmp, { kind: 'miss', ts: now, sessionId: 's2', query: 'pnpm 锁文件' })
  appendCall(tmp, { kind: 'tool', ts: now, tool: 'memory_search', ok: true, ms: 10 })
  appendCall(tmp, { kind: 'tool', ts: now, tool: 'memory_search', ok: true, ms: 20 })
  appendCall(tmp, { kind: 'tool', ts: now, tool: 'memory_read', ok: false, ms: 30 })
  const res = fakeRes()
  await routesNoState[0].handler(getReq('/stats'), res)
  const b = JSON.parse(res.body)
  assert.equal(b.calls.total, 6)
  assert.equal(b.calls.today, 6)
  assert.deepEqual(b.calls.byKind, { recall: 2, miss: 1, tool: 3 })
  assert.equal(b.recalls.hits, 4)
  assert.equal(b.recalls.chars, 1200)
  assert.equal(b.recalls.estTokens, 300, 'chars/4 估算注入 token')
  assert.equal(b.misses.topQueries[0].query, 'pnpm 锁文件')
  const search = b.tools.find((x) => x.tool === 'memory_search')
  assert.equal(search.count, 2)
  assert.equal(search.failed, 0)
  assert.equal(search.avgMs, 15)
  assert.equal(b.tools.find((x) => x.tool === 'memory_read').failed, 1)
  assert.equal(b.days[b.days.length - 1].tool, 3, '今天那一天计入工具数')
})

await acheck('v3.3 POST /value-gate 缺/错 action → 400；守卫同 t14（跨站 403）', async () => {
  const r1 = fakeRes()
  await routesNoState[0].handler(postBody('/value-gate', {}), r1)
  assert.equal(r1.status, 400)
  assert.equal(JSON.parse(r1.body).error.code, 'E_BAD_REQUEST')
  const r2 = fakeRes()
  await routesNoState[0].handler(postBody('/value-gate', { action: 'nope' }), r2)
  assert.equal(r2.status, 400)
  const r3 = fakeRes()
  await routesNoState[0].handler({
    ...postBody('/value-gate', { action: 'clear-skipped' }),
    headers: { 'x-dsh-memory-client': '1', 'sec-fetch-site': 'cross-site' }
  }, r3)
  assert.equal(r3.status, 403, '跨站被守卫拦下')
})

await acheck('v3.3 POST /value-gate clear-skipped：只删 skip 行、pass 保留，活计数归零并落盘', async () => {
  const file = runtimePaths(tmp).valueAuditFile
  const rows = [
    { ts: '2026-12-13T09:00:00Z', pluginVersion: '3.2', action: 'skip', code: 'social', sessionId: 'session-a', userChars: 12, turns: 1, toolCalls: 0 },
    { ts: '2026-12-13T09:01:00Z', pluginVersion: '3.2', action: 'skip', code: 'short', sessionId: 'session-b', userChars: 8, turns: 0, toolCalls: 0 },
    { ts: '2026-12-13T09:02:00Z', pluginVersion: '3.2', action: 'pass', sessionId: 'session-c', userChars: 400, turns: 3, toolCalls: 2 }
  ]
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const before = readGateAuditSummary(tmp)
  assert.equal(before.skipped, 2)
  assert.equal(before.passed, 1)
  const res = fakeRes()
  await routesWithState[0].handler(postBody('/value-gate', { action: 'clear-skipped' }), res)
  assert.equal(res.status, 200)
  const b = JSON.parse(res.body)
  assert.equal(b.ok, true)
  assert.equal(b.removed, 2, '删掉两条 skip')
  assert.equal(b.kept, 1, 'pass 那条留着算放行率')
  const after = readGateAuditSummary(tmp)
  assert.equal(after.skipped, 0)
  assert.equal(after.passed, 1, '放行率历史不被抹掉')
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.equal(lines.filter((l) => l.action === 'skip').length, 0, '文件里已无 skip 行')
  assert.equal(lines.filter((l) => l.action === 'clear').length, 1, '留一条 clear 痕迹（可追溯）')
  assert.equal(fakeState.day.skipped, 0, '今天的活计数归零')
  assert.deepEqual(fakeState.day.byReason, {})
  assert.equal(fakeState.day.lastAt, null)
  assert.equal(fakeState.persisted, 1, '触发一次持久化')
  // /stats 立刻反映删除后的门控数
  const s = fakeRes()
  await routesWithState[0].handler(getReq('/stats'), s)
  const st = JSON.parse(s.body)
  assert.equal(st.valueGate.skipped, 0)
  assert.equal(st.valueGate.passed, 1)
  assert.equal(st.valueGate.passRate, 100)
})

await acheck('v3.3 POST /value-gate 在没有 state（未注入）时也不炸', async () => {
  fs.writeFileSync(runtimePaths(tmp).valueAuditFile, JSON.stringify({ ts: 'x', action: 'skip', code: 'social' }) + '\n')
  const res = fakeRes()
  await routesNoState[0].handler(postBody('/value-gate', { action: 'clear-skipped' }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).removed, 1)
})

// ── t17：/state.indexes 读失败必须可判别（不能与「本来就是空的」同形）──────────────
const idxErr = (code, message = `injected ${code}`) => Object.assign(new Error(message), { code })

test('t17 无失败：既有字段齐全、errors 为空数组、indexesError false', () => {
  const s = buildState(tmp)
  for (const f of ['prefRows', 'epRows', 'capRows', 'knRows', 'triggersRows', 'stale']) {
    assert.ok(Object.prototype.hasOwnProperty.call(s.indexes, f), `既有字段缺失: ${f}`)
  }
  assert.deepEqual(s.indexes.errors, [])
  assert.equal(s.indexes.indexesError, false)
})

test('t17 单路失败（capRows EPERM）：该路 0 + stale:true + errors 恰 1 条，其他路不受牵连', () => {
  const p = runtimePaths(tmp)
  fs.writeFileSync(p.triggersFile, 'a\tb\nc\td\n', 'utf8')
  __setIndexSourcesForTest({ capRows: () => { throw idxErr('EPERM', 'operation not permitted') } })
  try {
    const ix = buildState(tmp).indexes
    assert.equal(ix.capRows, 0, 'fail-open 仍给 0')
    assert.equal(ix.stale, true, '读失败必须 stale:true')
    assert.equal(ix.indexesError, true)
    assert.equal(ix.errors.length, 1)
    assert.equal(ix.errors[0].field, 'capRows')
    assert.equal(ix.errors[0].code, 'EPERM')
    assert.ok(ix.errors[0].message.includes('permitted'))
    assert.equal(ix.triggersRows, 2, '未失败的路照常读数（不被连坐清零）')
  } finally {
    __setIndexSourcesForTest(null)
  }
})

test('t17 多路失败：errors 覆盖全部失败路，每路都是 0', () => {
  const boom = (code) => () => { throw idxErr(code) }
  __setIndexSourcesForTest({
    prefRows: boom('EACCES'),
    capRows: boom('EPERM'),
    knRows: boom('ENOENT'),
    triggersRows: boom('EBUSY')
  })
  try {
    const ix = buildState(tmp).indexes
    assert.equal(ix.prefRows + ix.capRows + ix.knRows + ix.triggersRows, 0)
    assert.deepEqual(ix.errors.map((e) => e.field).sort(), ['capRows', 'knRows', 'prefRows', 'triggersRows'])
    assert.equal(ix.stale, true)
    assert.equal(ix.indexesError, true)
  } finally {
    __setIndexSourcesForTest(null)
  }
})

test('t17 errno/解析失败可区分：EPERM / ENOENT / E_PARSE 各自带得出来', () => {
  __setIndexSourcesForTest({
    capRows: () => { throw idxErr('EPERM') },
    knRows: () => { throw idxErr('ENOENT') },
    epRows: () => { throw new SyntaxError('Unexpected token < in JSON at position 0') }
  })
  try {
    const ix = buildState(tmp).indexes
    const byField = Object.fromEntries(ix.errors.map((e) => [e.field, e.code]))
    assert.equal(byField.capRows, 'EPERM')
    assert.equal(byField.knRows, 'ENOENT')
    assert.equal(byField.epRows, 'E_PARSE')
    assert.equal(ix.indexesError, true)
  } finally {
    __setIndexSourcesForTest(null)
  }
})

test('t17 stale 语义可区分：「待重建」不报 indexesError，「读不到」才报', () => {
  const p = runtimePaths(tmp)
  fs.writeFileSync(p.triggersFile, 'a\tb\n', 'utf8')
  const future = new Date(Date.now() + 60_000)
  fs.utimesSync(p.preferencesFile, future, future) // 偏好比 triggers 新 → indexStale 为真（待重建）
  const ix = buildState(tmp).indexes
  assert.equal(ix.stale, true, '只有待重建时 stale 仍为真（向后兼容）')
  assert.equal(ix.indexesError, false, '没有读取失败时不得报 indexesError')
  assert.deepEqual(ix.errors, [])
})

test('t17 注入入口复位后回到真实读取（errors 清空、字段与真实文件一致）', () => {
  const p = runtimePaths(tmp)
  fs.writeFileSync(p.triggersFile, 'a\tb\nc\td\ne\tf\n', 'utf8')
  const ix = buildState(tmp).indexes
  assert.equal(ix.triggersRows, 3)
  assert.deepEqual(ix.errors, [])
  assert.equal(ix.indexesError, false)
  assert.deepEqual([...INDEX_FIELDS], ['prefRows', 'epRows', 'capRows', 'knRows', 'triggersRows'])
})

test('t17 真实文件系统错误（非注入）也被捕获：preferences.jsonl 变成目录 → EISDIR 可判别', () => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-http-idx-'))
  try {
    ensureLayout(probe)
    const p = runtimePaths(probe)
    fs.rmSync(p.preferencesFile, { force: true })
    fs.mkdirSync(p.preferencesFile) // 读它必抛 EISDIR（Windows/macOS/Linux 一致）
    const ix = buildState(probe).indexes
    assert.equal(ix.prefRows, 0, 'fail-open 仍给 0，接口不垮')
    assert.equal(ix.stale, true)
    assert.equal(ix.indexesError, true)
    assert.equal(ix.errors.length, 1)
    assert.equal(ix.errors[0].field, 'prefRows')
    assert.equal(ix.errors[0].code, 'EISDIR', 'errno 原样带出，不被吞成 E_UNKNOWN')
  } finally {
    fs.rmSync(probe, { recursive: true, force: true })
  }
})

// ── t20：/stats.savings 与 /state.savings 的 totals/buckets 逐字段相等（D-05）────────
test('t20 /stats.savings === /state.savings（totals/buckets 逐字段）', async () => {
  // 独立临时根：本文件前序用例会清空/挪动 tmp 的 audit 目录，这里不蹭它
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-http-sav-'))
  const at = new Date(Date.now() - 60_000).toISOString()
  try {
    ensureLayout(probe)
    const p = runtimePaths(probe)
    fs.appendFileSync(path.join(probe, 'audit', 'capability-usage.jsonl'),
      `${JSON.stringify({ at, capId: 'cap-t20', source: 'memory_read', loadedTokens: 100, buildTokens: 900, savedTokens: 800, weight: 1 })}\n`, 'utf8')
    fs.appendFileSync(p.callAuditFile,
      `${JSON.stringify({ ts: at, kind: 'recall', sessionId: 's-t20', chars: 120, tokens: 30 })}\n`, 'utf8')
    const routes = createRoutes({ root: probe, logger: { warn() {}, info() {} } })
    const statsRes = fakeRes()
    await routes[0].handler({ ...req(), method: 'GET', url: '/memory-api/stats' }, statsRes)
    const stateRes = fakeRes()
    await routes[0].handler({ ...req(), method: 'GET', url: '/memory-api/state' }, stateRes)
    const st = JSON.parse(statsRes.body).savings
    const se = JSON.parse(stateRes.body).savings
    assert.deepEqual(st.totals, se.totals, 'totals 同源同值')
    assert.deepEqual(st.buckets, se.buckets, 'buckets 同源同值')
    assert.equal(st.savedTokens, se.savedTokens)
    assert.equal(st.windowDays, 7)
    assert.equal(st.totals.savedTokens, 800)
    assert.equal(st.totals.spentTokens, 130)
    // v3.13（t14）三分法：netTokens 语义改为「能力账内净额」（800 − 100），不再减召回税；
    // 旧期望 670 = 800 − (100 + 30) 是把持续税与一次性节省对减，已废弃。
    assert.equal(st.totals.netTokens, 700)
    assert.equal(st.totals.netTokens, st.totals.netCapabilityTokens)
    assert.equal(st.accounting.recallTaxTokens, 30)
    assert.equal(st.accounting.oneOffSavedTokens, 800)
    assert.equal(st.accounting.capLoadTokens, 100)
    assert.equal(st.accounting.mixedSubtraction, false)
    assert.deepEqual(st.accounting, se.accounting, '/stats 与 /state 的账目视图同源同值')
    assert.ok(Array.isArray(st.buckets.daily))
  } finally {
    fs.rmSync(probe, { recursive: true, force: true })
  }
})

// ── t30：/state.forgetting 与 /stats.forgetting 同源（同一个 forgettingView）──────────
test('t30 buildState().forgetting === buildStats().forgetting（逐字段，不许两套算法）', () => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-http-fgt-'))
  try {
    ensureLayout(probe)
    const p = runtimePaths(probe)
    const old = new Date(Date.now() - 200 * 86_400_000).toISOString()
    fs.appendFileSync(p.capIndexFile,
      `${JSON.stringify({ id: 'cap-t30', name: 'old-cap', description: 'd', triggers: ['t30trig'], createdAt: old, version: 1, extractHash: 'h', bytes: 1, scripts: 0 })}\n`, 'utf8')
    const cfg = { recall: { threshold: 3 } }
    const se = buildState(probe, cfg).forgetting
    const st = buildStats(probe, cfg).forgetting
    assert.ok(se && typeof se === 'object', '/state 必须带 forgetting')
    assert.ok(st && typeof st === 'object', '/stats 必须带 forgetting')
    assert.deepEqual(se, st, '/state.forgetting 与 /stats.forgetting 必须逐字段相等')
    for (const k of ['expiring', 'archived', 'neverUsed', 'pendingArchive']) {
      assert.equal(typeof se[k], 'number', `forgetting.${k} 必须是数值`)
    }
    // 200 天未用的能力落在 archive 档（>180）：总数与分档数字两端点必须一模一样
    assert.equal(se.expiring, st.expiring)
    assert.equal(se.archived, st.archived)
    assert.equal(se.total, st.total)
    assert.ok(se.total >= 1, `至少数进 1 条老能力，实际 ${se.total}`)
    assert.ok(se.pendingArchive >= 1, `200 天的能力应进 pendingArchive，实际 ${se.pendingArchive}`)
  } finally {
    fs.rmSync(probe, { recursive: true, force: true })
  }
})

const failed = results.filter(([s]) => s === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  ← ${r[2]}` : ''}`)
console.log(`\n${passed}/${results.length} PASS`)
fs.rmSync(tmp, { recursive: true, force: true })
if (failed.length) process.exit(1)

// v1.5.15 LLM 精炼层（混合方案）测试：
//   1) 解析/校验/指纹（纯函数）
//   2) 情节摘要精炼：成功改写、缓存命中、坏 JSON 重试后成功、两次坏 JSON 回退规则不写坏数据、草稿/无模型跳过
//   3) 技能精炼：保留→升版（新名称/描述/用法，脚本正文保留）、缓存命中、explicit 能力不碰
//   4) 非技能判定：归档 derived 能力 + 拒绝账本拦住规则重抽
//   5) 存量重新提炼 runRedistill：备份、逐条重读会话、摘要+关联技能复核、幂等缓存、失败计数
//   6) HTTP：GET /distill、distill.enabled=false 时 409、cancel 幂等、非法 action 400
// 运行：node test/distill.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { ensureLayout, runtimePaths, readJsonl, writeJsonAtomic } from '../lib/fs.js'
import {
  writeCapabilityVersion, readLatestComplete, loadCapabilities, readDistillRejected
} from '../lib/capability.js'
import {
  refineEpisodeWithLlm, refineCapabilityWithLlm, refineCapabilitiesWithLlm,
  parseEpisodeDistill, parseSkillDistill, validSkillName, sourceHashOfFeatures, DISTILL_PROMPT_VERSION
} from '../lib/distill.js'
import { runRedistill, readRedistillState, redistillView } from '../lib/redistill.js'
import { createRoutes } from '../lib/http.js'

let passed = 0
const cases = []
function test(name, fn) { cases.push([name, fn]) }
const tempRoot = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-distill-')); ensureLayout(d); return d }
const log = { warn() {}, info() {}, error() {} }

function fakeCtx(replies) {
  const queue = [...replies]
  const ctx = {
    calls: 0,
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: { provider: 'fake', model: 'fake-1' } }
      if (name === 'llm') {
        return {
          stream(req) {
            ctx.calls += 1
            const next = queue.length ? queue.shift() : (() => { throw new Error('unexpected extra LLM call') })()
            const text = typeof next === 'string' ? next : JSON.stringify(next)
            return (async function* () {
              yield { type: 'text-delta', text }
              yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
              yield { type: 'finish', reason: 'stop', usage: { inputTokens: 10, outputTokens: 10 } }
            })()
          }
        }
      }
      return null
    }
  }
  return ctx
}

const USER_TEXT = '请把归档历史的摘要改写清楚，不要只贴第一句话。现在每条摘要都像截断的流水账，看不出用户要什么、最后怎么做的、结论是什么。'
const ASST_TEXT = '已完成排查：问题出在规则摘要按首字符数截断拼贴，导致结论缺失。修复方案是调用模型把规则摘要改写为需求、做法、结论四段式，并加入缓存与失败回退；验证通过，测试全部绿色。'

function fakeEvents(suffix = '') {
  return [
    { type: 'turn/start' },
    { type: 'user/message', data: { content: USER_TEXT + suffix } },
    { type: 'tool/call', data: { name: 'pwsh' } },
    { type: 'assistant/message', data: { content: ASST_TEXT + suffix } }
  ]
}

const FEATURES = {
  userTexts: [USER_TEXT],
  assistantTexts: [ASST_TEXT],
  toolNames: ['pwsh'],
  turns: 1
}

test('parse: episode/skill 解析与技能名校验、输入指纹', () => {
  const ep = parseEpisodeDistill('```json\n{"title":"修复归档摘要截断","summary":"用户提出修复摘要截断问题；做法是引入模型改写并加缓存；验证通过。"}\n```')
  assert.equal(ep.ok, true); assert.equal(ep.value.title, '修复归档摘要截断'); assert.ok(ep.value.summary.length >= 15)
  assert.equal(parseEpisodeDistill('not json').ok, false)
  assert.equal(parseEpisodeDistill('not json').code, 'invalid-json')
  assert.equal(parseEpisodeDistill('{"summary":"太短"}').code, 'invalid-shape')
  assert.equal(parseEpisodeDistill('{"summary":"' + '很长的摘要'.repeat(300) + '"}').code, 'invalid-shape')

  const no = parseSkillDistill('{"isSkill":false,"reason":"一次性脚本"}')
  assert.equal(no.ok, true); assert.equal(no.value.isSkill, false); assert.equal(no.value.reason, '一次性脚本')
  const yes = parseSkillDistill('```json\n{"isSkill":true,"name":"检查打印机状态","description":"检查本机打印机是否在线并返回状态。","whenToUse":"打印机离线或卡纸时","howToUse":"运行脚本并查看输出。","triggers":["打印机","状态检查","离线"]}\n```')
  assert.equal(yes.ok, true); assert.equal(yes.value.isSkill, true); assert.deepEqual(yes.value.triggers, ['打印机', '状态检查', '离线'])
  assert.equal(parseSkillDistill('{"isSkill":true}').ok, true, 'parse 只做形状解析，名称合法性由 validSkillName 校验')
  assert.equal(validSkillName(yes.value.name), true)
  assert.equal(validSkillName('check-printer.js'), false)
  assert.equal(validSkillName('x'), false)
  assert.equal(validSkillName('修复打印机'), true)

  const a = sourceHashOfFeatures(FEATURES)
  assert.equal(a, sourceHashOfFeatures(FEATURES), '同一输入指纹稳定')
  assert.notEqual(a, sourceHashOfFeatures({ ...FEATURES, userTexts: ['另一段需求'] }))
  assert.notEqual(a, sourceHashOfFeatures({ ...FEATURES, turns: 2 }))
})

test('episode: 模型改写成功；二次命中缓存不再调用；输入变了才重新调用', async () => {
  const root = tempRoot()
  const reply = { title: '修复归档摘要截断问题', summary: '用户提出修复归档摘要只贴首句的问题；做法是引入模型把规则摘要改写为需求/做法/结论并加缓存；验证通过，失败回退规则摘要。' }
  const ctx = fakeCtx([reply, reply])
  const ep = { id: 'ep-a', title: '旧标题', summary: '旧规则摘要', status: 'final' }
  const r = await refineEpisodeWithLlm({ root, episode: ep, features: FEATURES, ctx, config: {}, logger: log })
  assert.equal(r.ok, true); assert.equal(r.changed, true)
  assert.equal(ep.summaryBy, 'llm'); assert.equal(ep.summary, reply.summary); assert.equal(ep.title, reply.title)
  assert.equal(ep.distill.srcHash, sourceHashOfFeatures(FEATURES)); assert.equal(ep.distill.promptVersion, DISTILL_PROMPT_VERSION)
  assert.equal(ctx.calls, 1)
  const again = await refineEpisodeWithLlm({ root, episode: ep, features: FEATURES, ctx, config: {}, logger: log })
  assert.equal(again.ok, true); assert.equal(again.cached, true); assert.equal(ctx.calls, 1, '缓存命中不花钱')
  const changed = await refineEpisodeWithLlm({ root, episode: ep, features: { ...FEATURES, userTexts: ['新的需求文本'.repeat(10)] }, ctx, config: {}, logger: log })
  assert.equal(changed.ok, true); assert.equal(changed.changed, true); assert.equal(ctx.calls, 2)
})

test('episode: 坏 JSON 重试一次后成功；两次坏 JSON 回退（不写坏数据）；草稿/无模型/太短跳过', async () => {
  const root = tempRoot()
  const good = { title: '重试后成功', summary: '用户提出修复摘要；第一次模型输出不是合法 JSON，重试一次后成功改写为自包含摘要；验证通过。' }
  const ctx1 = fakeCtx(['不是 JSON', '```json\n' + JSON.stringify(good) + '\n```'])
  const ep1 = { id: 'ep-b', title: 't', summary: '规则', status: 'final' }
  const r1 = await refineEpisodeWithLlm({ root, episode: ep1, features: FEATURES, ctx: ctx1, config: {}, logger: log })
  assert.equal(r1.ok, true); assert.equal(ctx1.calls, 2); assert.equal(ep1.summary, good.summary)

  const ctx2 = fakeCtx(['坏一', '坏二'])
  const ep2 = { id: 'ep-c', title: '原标题', summary: '原规则摘要', status: 'final' }
  const r2 = await refineEpisodeWithLlm({ root, episode: ep2, features: FEATURES, ctx: ctx2, config: {}, logger: log })
  assert.equal(r2.ok, false); assert.equal(r2.code, 'invalid-json'); assert.equal(ctx2.calls, 2)
  assert.equal(ep2.summary, '原规则摘要'); assert.equal(ep2.title, '原标题'); assert.equal(ep2.summaryBy, undefined, '失败不写缓存标记')

  const ctx3 = fakeCtx([good])
  const draft = { id: 'ep-d', title: 't', summary: 's', status: 'draft' }
  const r3 = await refineEpisodeWithLlm({ root, episode: draft, features: FEATURES, ctx: ctx3, config: {}, logger: log })
  assert.equal(r3.ok, false); assert.equal(r3.code, 'draft'); assert.equal(ctx3.calls, 0)
  const r4 = await refineEpisodeWithLlm({ root, episode: { ...ep2 }, features: FEATURES, ctx: null, config: {}, logger: log })
  assert.equal(r4.code, 'no-llm')
  const r5 = await refineEpisodeWithLlm({ root, episode: { ...ep2 }, features: { userTexts: ['短'], assistantTexts: [] }, ctx: ctx3, config: {}, logger: log })
  assert.equal(r5.ok, false); assert.equal(r5.code, 'too-short')
  const r6 = await refineEpisodeWithLlm({ root, episode: { ...ep2 }, features: FEATURES, ctx: ctx3, config: { distill: { enabled: false } }, logger: log })
  assert.equal(r6.code, 'disabled'); assert.equal(ctx3.calls, 0)
})

function addCap(root, { id = 'cap-printer', name = 'check-printer', sourceSessions = ['s-1'], confidence = 'derived', script = 'console.log("printer ok")\n' } = {}) {
  const w = writeCapabilityVersion(root, {
    id, name, description: '检查打印机状态的脚本', triggers: ['打印机', 'printer'],
    howToUse: 'node scripts/check-printer.js', whenToUse: '打印机离线时', confidence,
    scripts: [{ name: 'check-printer.js', content: script }],
    sourceSessions, generator: { kind: 'archive' }, tags: ['系统与环境']
  }, { logger: log, reason: 'test' })
  assert.equal(w.ok, true, 'cap seed: ' + JSON.stringify(w))
  return w
}

test('skill: 判定为技能→新名称/描述/用法落成新版本且保留脚本正文；二次命中缓存', async () => {
  const root = tempRoot()
  const seed = addCap(root)
  const reply = {
    isSkill: true, name: '检查打印机状态', description: '检查本机打印机是否在线、是否卡纸，并返回当前状态供后续决策。',
    whenToUse: '打印机离线或卡纸时', howToUse: '运行脚本 scripts/check-printer.js 并查看输出状态。', triggers: ['打印机状态', '卡纸检查']
  }
  const ctx = fakeCtx([reply])
  const r = await refineCapabilityWithLlm(root, 'cap-printer', { ctx, config: {}, logger: log, session: { sessionId: 's-1', summary: '用户提出检查打印机。', features: FEATURES } })
  assert.equal(r.ok, true); assert.equal(r.changed, true); assert.equal(r.archived, undefined); assert.equal(r.version, 2)
  const latest = readLatestComplete(root, 'cap-printer')
  assert.equal(latest.record.name, '检查打印机状态')
  assert.equal(latest.record.refine?.verdict, 'keep'); assert.equal(latest.record.baseHash, seed.record.extractHash)
  assert.equal(latest.record.description, reply.description)
  assert.ok((latest.record.triggers || []).includes('打印机状态'))
  const scriptFile = path.join(latest.dir, 'scripts', 'check-printer.js')
  assert.equal(fs.readFileSync(scriptFile, 'utf8'), 'console.log("printer ok")\n', '脚本正文必须保留')
  const names = loadCapabilities(root).map((c) => c.name)
  assert.ok(names.includes('检查打印机状态'))
  const r2 = await refineCapabilityWithLlm(root, 'cap-printer', { ctx, config: {}, logger: log })
  assert.equal(r2.ok, true); assert.equal(r2.cached, true); assert.equal(ctx.calls, 1, '缓存命中不重复花钱')
})

test('skill: 模型给出的名称不合法→保留原名；explicit 能力不被复核', async () => {
  const root = tempRoot()
  addCap(root, { id: 'cap-badname', name: 'check-printer' })
  const reply = { isSkill: true, name: 'check-printer.js', description: '检查本机打印机状态并报告的脚本工具。', whenToUse: '需要看打印机状态时', howToUse: '运行脚本查看输出。', triggers: ['打印机'] }
  const ctx = fakeCtx([reply])
  const r = await refineCapabilityWithLlm(root, 'cap-badname', { ctx, config: {}, logger: log })
  assert.equal(r.ok, true); assert.equal(r.name, 'check-printer', '非法名称回退原名')
  assert.equal(readLatestComplete(root, 'cap-badname').record.name, 'check-printer')

  addCap(root, { id: 'cap-explicit', name: '用户显式要求技能', confidence: 'explicit' })
  const before = ctx.calls
  const r2 = await refineCapabilityWithLlm(root, 'cap-explicit', { ctx, config: {}, logger: log })
  assert.equal(r2.ok, false); assert.equal(r2.code, 'explicit'); assert.equal(ctx.calls, before)
})

test('skill: 判定非技能→归档该项并留拒绝账本；规则重抽不会把它建回来', async () => {
  const root = tempRoot()
  addCap(root, { id: 'cap-once', name: 'run-once-tmp', sourceSessions: ['s-9'] })
  const ctx = fakeCtx([{ isSkill: false, reason: '一次性临时脚本，不可复用' }])
  const r = await refineCapabilityWithLlm(root, 'cap-once', { ctx, config: {}, logger: log })
  assert.equal(r.ok, true); assert.equal(r.archived, true)
  assert.ok(!loadCapabilities(root).some((c) => c.id === 'cap-once'), '已归档不再活跃')
  const ledger = readDistillRejected(root)
  assert.ok(ledger['cap-once'], '拒绝账本必须有记录')
  assert.equal(ledger['cap-once'].reason, 'llm-not-skill')

  // 规则重抽同一能力（同 id/同内容）：writeCapabilityVersion 应被账本拦住
  const again = addCap(root, { id: 'cap-once', name: 'run-once-tmp', sourceSessions: ['s-9'] })
  assert.equal(again.ok, true)
  assert.equal(again.skipped, true, '拒绝账本应拦截规则重建')
  assert.equal(again.rejected, true)
  assert.ok(!loadCapabilities(root).some((c) => c.id === 'cap-once'), '重抽后仍不活跃')
})

test('skill: refineCapabilitiesWithLlm 统计 evaluated/changed/archived/cached/skipped/failed', async () => {
  const root = tempRoot()
  addCap(root, { id: 'cap-a', name: 'check-printer', sourceSessions: ['s-1'] })
  addCap(root, { id: 'cap-b', name: 'check-printer-two', sourceSessions: ['s-1'] })
  const ctx = fakeCtx([
    { isSkill: true, name: '检查打印机状态', description: '检查本机打印机状态并回报结果。', whenToUse: '需要看打印机时', howToUse: '运行脚本。', triggers: ['打印机'] },
    { isSkill: false, reason: '一次性' }
  ])
  const stats = await refineCapabilitiesWithLlm(root, { ids: ['cap-a', 'cap-b', 'cap-a', '', 'cap-missing'], ctx, config: {}, logger: log })
  assert.equal(stats.evaluated, 3, '去重且忽略空 id')
  assert.equal(stats.changed, 1); assert.equal(stats.archived, 1)
  assert.equal(stats.skipped, 1, 'cap-missing 的 E_NOT_FOUND 属于 skipped')
  assert.equal(stats.failed, 0)
})

function writeManifest(root, rows) {
  const p = runtimePaths(root)
  fs.writeFileSync(p.manifestFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

function seedRows() {
  const now = new Date().toISOString()
  return [
    { id: 'ep-s1', sessionId: 's-1', title: '旧标题一', summary: '旧规则摘要一', status: 'final', createdAt: now, archivedAt: now, triggers: ['打印机'], tags: ['归档'] },
    { id: 'ep-s2', sessionId: 's-2', title: '旧标题二', summary: '旧规则摘要二', status: 'final', createdAt: now, archivedAt: now, triggers: ['摘要'], tags: ['归档'] }
  ]
}

test('redistill: 备份→逐条重读会话→摘要精炼 + 关联技能复核→写回 manifest/md；二次运行全部缓存命中', async () => {
  const root = tempRoot()
  const rows = seedRows()
  writeManifest(root, rows)
  addCap(root, { id: 'cap-linked', name: 'check-printer', sourceSessions: ['s-1'] })
  const epReply = (suffix) => ({
    title: '修复归档摘要' + suffix,
    summary: `用户提出清晰改写会话摘要；做法是按需求、做法、结论、事实组织内容并加入缓存；验证通过，结论可检索${suffix}。`
  })
  const skillReply = {
    isSkill: true, name: '检查打印机状态', description: '检查本机打印机是否在线并返回状态结果。',
    whenToUse: '打印机离线时', howToUse: '运行 scripts/check-printer.js 查看输出。', triggers: ['打印机状态']
  }
  const ctx = fakeCtx([
    epReply('甲'), skillReply, epReply('乙')
  ])
  const sq = { readSession: async (sid) => ({ events: fakeEvents(sid === 's-2' ? '乙' : '') }) }
  const res = await runRedistill(root, { sq, ctx, config: {}, logger: log })
  assert.equal(res.ok, true, JSON.stringify(res)); assert.equal(res.status, 'completed')
  assert.ok(fs.existsSync(res.backupDir), '备份目录存在')
  assert.ok(fs.existsSync(path.join(res.backupDir, 'archive')))
  assert.ok(fs.existsSync(path.join(res.backupDir, 'capabilities')))
  assert.equal(res.summary.episodes.total, 2); assert.equal(res.summary.episodes.refined, 2); assert.equal(res.summary.episodes.failed, 0)
  assert.equal(res.summary.skills.total, 1); assert.equal(res.summary.skills.evaluated, 1); assert.equal(res.summary.skills.refined, 1)
  assert.equal(ctx.calls, 3, '2 条摘要 + 1 条关联技能，每个一次调用')

  const manifest = readJsonl(runtimePaths(root).manifestFile)
  assert.equal(manifest.length, 2)
  for (const row of manifest) {
    assert.equal(row.summaryBy, 'llm'); assert.equal(row.distill.promptVersion, DISTILL_PROMPT_VERSION)
    const md = fs.readFileSync(path.join(runtimePaths(root).sessionsDir, `${row.id}.md`), 'utf8')
    assert.ok(md.includes(row.summary), 'md 里是精炼后的摘要')
    assert.ok(md.includes(row.title), 'md 里是精炼后的标题')
  }
  assert.ok(manifest.find((r) => r.id === 'ep-s1').summary.includes('甲'))
  assert.ok(manifest.find((r) => r.id === 'ep-s2').summary.includes('乙'))
  assert.equal(readLatestComplete(root, 'cap-linked').record.name, '检查打印机状态')
  assert.equal(readRedistillState(root).status, 'completed')
  assert.equal(redistillView(root, { running: false }).active, false)

  const before = ctx.calls
  const again = await runRedistill(root, { sq, ctx, config: {}, logger: log })
  assert.equal(again.ok, true)
  assert.equal(again.summary.episodes.cached, 2); assert.equal(again.summary.episodes.refined, 0)
  assert.equal(again.summary.skills.cached, 1); assert.equal(again.summary.skills.refined, 0)
  assert.equal(ctx.calls, before, '第二次全部缓存命中，0 次 LLM 调用')
})

test('redistill: 模型失败→回退保留旧数据、状态 completed_with_errors；无模型/关闭时拒绝且不写任何东西', async () => {
  const root = tempRoot()
  const rows = seedRows()
  writeManifest(root, rows)
  const ctx = fakeCtx(['坏一', '坏二', '坏三', '坏四'])
  const sq = { readSession: async () => ({ events: fakeEvents() }) }
  const res = await runRedistill(root, { sq, ctx, config: {}, logger: log })
  assert.equal(res.ok, true); assert.equal(res.status, 'completed_with_errors')
  assert.equal(res.summary.episodes.failed, 2); assert.equal(res.summary.episodes.refined, 0)
  const manifest = readJsonl(runtimePaths(root).manifestFile)
  assert.equal(manifest[0].summary, '旧规则摘要一'); assert.equal(manifest[0].summaryBy, undefined, '失败不写缓存标记')
  assert.equal(manifest[1].summary, '旧规则摘要二')

  const root2 = tempRoot()
  writeManifest(root2, seedRows())
  const originalManifest = fs.readFileSync(runtimePaths(root2).manifestFile, 'utf8')
  const noCtx = await runRedistill(root2, { sq, ctx: null, config: {}, logger: log })
  assert.equal(noCtx.ok, false); assert.equal(noCtx.code, 'no-llm')
  assert.equal(readRedistillState(root2).status, 'idle', '被拒绝的启动不留下 running 状态')
  const off = await runRedistill(root2, { sq, ctx: fakeCtx([]), config: { distill: { enabled: false } }, logger: log })
  assert.equal(off.ok, false); assert.equal(off.code, 'disabled')
  assert.ok(!fs.existsSync(path.join(root2, 'backups')), '拒绝时不产生备份目录')
  assert.equal(fs.readFileSync(runtimePaths(root2).manifestFile, 'utf8'), originalManifest, 'manifest 原样未动')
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

test('HTTP: GET /distill 暴露精炼设置与状态；关闭时 start 409；取消空闲幂等；非法 action 400', async () => {
  const root = tempRoot()
  const routes = createRoutes({ root, logger: log })
  const g = await call(routes, 'GET', '/distill')
  assert.equal(g.status, 200); assert.equal(g.json.ok, true)
  assert.equal(g.json.distill.enabled, true); assert.equal(g.json.redistill.status, 'idle'); assert.equal(g.json.redistill.active, false)

  const cancel = await call(routes, 'POST', '/distill', { action: 'cancel' })
  assert.equal(cancel.status, 200); assert.equal(cancel.json.cancelling, false)
  const bad = await call(routes, 'POST', '/distill', { action: 'weird' })
  assert.equal(bad.status, 400)

  const set = await call(routes, 'POST', '/config', { distill: { enabled: false } })
  assert.equal(set.status, 200, JSON.stringify(set.json)); assert.equal(set.json.distill.enabled, false)
  const start = await call(routes, 'POST', '/distill', { action: 'start' })
  assert.equal(start.status, 409); assert.equal(start.json.error.code, 'E_DISABLED')

  const state = await call(routes, 'GET', '/state')
  assert.equal(state.status, 200); assert.ok(state.json.redistill && typeof state.json.redistill === 'object', '/state 暴露 redistill')
})

for (const [name, fn] of cases) {
  try { await fn(); passed++; console.log('PASS ' + name) }
  catch (err) { console.error('FAIL ' + name + ' :: ' + (err?.stack || err)); process.exitCode = 1 }
}
console.log(`\ndistill: ${passed}/${cases.length} passed`)
if (passed !== cases.length) process.exit(1)

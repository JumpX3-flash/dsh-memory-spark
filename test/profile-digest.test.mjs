// dsh-memory-spark v4 ①② 自测：使用者侧写常驻摘要（规则压缩）+ 检索分路（routeHits）
// 运行：node test/profile-digest.test.mjs（cwd 无关）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ensureLayout } from '../lib/fs.js'
import { correctPreference, routeHits, DEFAULTS } from '../lib/router.js'
import { MemoryState } from '../lib/state.js'
import { createPreStepHandler, createRecallContext } from '../lib/inject.js'
import { buildProfileDigest, ruleExcerpt, PROFILE_DIGEST_HEADER } from '../lib/profile.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-profile-test-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}
const logger = { info() {}, warn() {}, debug() {} }
const recallCfg = (extra = {}) => ({ ...DEFAULTS, ...extra })
const mk = (text) => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }] }] })

await test('P-01 ruleExcerpt：折叠空白、超长截断带省略号、句读处收尾', () => {
  assert.equal(ruleExcerpt('  短句  ', 26), '短句')
  const long = ruleExcerpt('汇报工作时先给一句话结论，再给三到五条要点，最后给出需要拍板的选项清单', 26)
  assert.ok(long.length <= 27 && long.endsWith('…'), `长度与省略号：${long}`)
  assert.ok(!long.includes(' '), '折叠空白')
  assert.equal(ruleExcerpt('', 26), '')
  assert.equal(ruleExcerpt('内容', 0), '')
  const tail = ruleExcerpt('一二三四五六七八九十，'.repeat(5), 20)
  assert.ok(!/[，、；：]…$/.test(tail), `句读处收尾去尾标点：${tail}`)
})

await test('P-02 buildProfileDigest：空根返回空（fail open）', () => {
  const root = newRoot('empty')
  const d = buildProfileDigest(root, recallCfg())
  assert.equal(d.text, '')
  assert.deepEqual(d.ids, [])
  assert.equal(d.chars, 0)
  assert.equal(d.omitted, 0)
})

await test('P-03 buildProfileDigest：包含 active 偏好与习惯、pinned 排最前、带 id 可下钻', () => {
  const root = newRoot('basic')
  correctPreference(root, { key: '包管理器', value: 'pnpm（本机装依赖一律用 pnpm，不要 npm/yarn）', triggers: ['pnpm'], tags: ['t'] })
  correctPreference(root, { key: '汇报方式', kind: 'habit', value: '先给一句话结论，再给要点', triggers: ['汇报'], tags: ['t'] })
  correctPreference(root, { key: '界面配色硬闸门', value: '改配色前必须过五道闸门', triggers: ['配色'], pinned: true, tags: ['t'] })
  const d = buildProfileDigest(root, recallCfg())
  assert.ok(d.text.startsWith(PROFILE_DIGEST_HEADER), '带固定标题')
  const lines = d.text.split('\n').slice(1)
  assert.equal(lines.length, 3)
  assert.ok(lines[0].includes('界面配色硬闸门'), 'pinned 排第一')
  assert.ok(lines.some((l) => l.includes('[pref-')), '偏好 id 在行内')
  assert.ok(lines.some((l) => l.includes('[habit-')), '习惯 id 在行内')
  assert.ok(lines.every((l) => /^- \[[^ \]]+\] /.test(l)), '一行一条，带方括号 id')
  assert.equal(d.ids.length, 3)
  assert.equal(d.omitted, 0)
  assert.equal(d.chars, d.text.length)
  assert.ok(d.chars <= recallCfg().profileDigestChars)
})

await test('P-04 buildProfileDigest：硬预算 + maxItems 超限标「另有 N 条未列出」', () => {
  const root = newRoot('budget')
  for (let i = 0; i < 12; i++) {
    correctPreference(root, { key: `条目${i}`, value: `这是第 ${i} 条偏好的正文内容，用来把摘要预算填满`, triggers: [`t${i}`], tags: ['t'] })
  }
  const cfg = recallCfg({ profileDigestChars: 300, profileDigestMaxItems: 5, profileDigestItemChars: 20 })
  const d = buildProfileDigest(root, cfg)
  assert.ok(d.chars <= 300, `不越界：${d.chars}`)
  assert.ok(d.ids.length <= 5)
  assert.ok(d.omitted >= 7, `omitted=${d.omitted}`)
  assert.ok(d.text.includes(`另有 ${d.omitted} 条未列出`), '尾部有未列出提示')
})

await test('P-05 buildProfileDigest：已删除/被替换条目不出现、profileDigest=false 关闭', () => {
  const root = newRoot('filter')
  correctPreference(root, { key: '包管理器', value: 'pnpm', triggers: ['pnpm'], tags: ['t'] })
  correctPreference(root, { key: '包管理器', value: '改用 bun', triggers: ['bun'], tags: ['t'] })
  const d = buildProfileDigest(root, recallCfg())
  assert.equal(d.ids.length, 1, '同 key 旧行被 supersede 不出现')
  assert.ok(d.text.includes('bun') && !d.text.includes('pnpm'))
  assert.equal(buildProfileDigest(root, recallCfg({ profileDigest: false })).text, '', '显式关闭 → 空')
  assert.equal(buildProfileDigest(root, recallCfg({ profileDigestChars: 0 })).text, '', '预算 0 → 空')
})

await test('P-06 pre-step：未命中仍注入常驻摘要（无召回段）、记 miss、用户原文不动', async () => {
  const root = newRoot('inject-miss')
  correctPreference(root, { key: '界面配色硬闸门', value: '改配色前必须过五道闸门', triggers: ['配色'], tags: ['t'] })
  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: {}, state, logger })
  const dec = mk('今天北京天气怎么样')
  const out = await handler({ turn: 1, step: 1, agent: { id: 's-dg-miss' } }, async () => dec)
  const text = out.messages?.[0]?.content?.[0]?.text || ''
  assert.ok(text.startsWith('<!-- dsh-memory-spark:recall -->'))
  assert.ok(text.includes(PROFILE_DIGEST_HEADER))
  assert.ok(text.includes('界面配色硬闸门'))
  assert.ok(!text.includes('## 记忆召回'))
  assert.equal(out.messages?.[0]?.content?.[1]?.text, '今天北京天气怎么样')
  assert.equal(state.missLog.filter((m) => m.sessionId === 's-dg-miss').length, 1)
  assert.equal(state.recallLog.length, 0)
})

await test('P-07 pre-step：命中 = 摘要 + 召回段；同回合忙碌插话不再重复带摘要', async () => {
  const root = newRoot('inject-hit')
  correctPreference(root, { key: '包管理器', value: 'pnpm（本机装依赖一律用 pnpm）', triggers: ['pnpm'], tags: ['t'] })
  correctPreference(root, { key: '汇报方式', kind: 'habit', value: '先给一句话结论，再给要点', triggers: ['汇报'], tags: ['t'] })
  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: {}, state, logger })
  const d1 = mk('pnpm 装依赖用什么')
  const o1 = await handler({ turn: 1, step: 1, agent: { id: 's-dg-hit' } }, async () => d1)
  const t1 = o1.messages?.[0]?.content?.[0]?.text || ''
  assert.ok(t1.includes(PROFILE_DIGEST_HEADER) && t1.includes('## 记忆召回'), '首步：摘要 + 召回段')
  assert.ok(t1.indexOf(PROFILE_DIGEST_HEADER) < t1.indexOf('## 记忆召回'), '摘要排在召回段前')
  assert.ok(t1.includes('汇报方式'), '零词法命中的习惯也在常驻摘要里')
  assert.equal(state.recallLog.length, 1)
  assert.ok(state.recallLog[0].chars > 0, '召回记账只记命中文本字符')
  // 忙碌插话（step 2，新用户消息）：命中仍注入，但摘要不重复携带
  const d2 = mk('汇报要求是什么')
  const o2 = await handler({ turn: 1, step: 2, agent: { id: 's-dg-hit' } }, async () => ({ kind: 'enter', messages: [d1.messages[0], d2.messages[0]] }))
  const t2 = o2.messages?.at(-1)?.content?.[0]?.text || ''
  assert.ok(t2.includes('## 记忆召回'), '第二步仍可注入召回')
  assert.ok(!t2.includes(PROFILE_DIGEST_HEADER), '同回合不重复带摘要')
})

await test('P-08 pre-step：摘要不占召回回合预算（命中文本仍可注入），命中文本超预算才拦', async () => {
  const root = newRoot('inject-budget')
  correctPreference(root, { key: 'alpha', value: '甲'.repeat(1100), triggers: ['alpha'], tags: ['t'] })
  correctPreference(root, { key: 'beta', value: '乙'.repeat(1100), triggers: ['beta'], tags: ['t'] })
  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: {}, state, logger })
  // 人为把预算推到只剩 900：摘要（~100+）不应把它拦下
  state.noteTurn('s-dg-bud', 5, 1, 1500, {})
  const out = await handler({ turn: 5, step: 2, agent: { id: 's-dg-bud' } }, async () => ({ kind: 'enter', messages: [mk('上一句').messages[0], mk('alpha 是什么').messages[0]] }))
  const text = out?.messages?.at(-1)?.content?.[0]?.text || ''
  assert.ok(text.includes('## 记忆召回'), '预算余量 900 仍能注入命中（摘要没挤掉召回）')
  assert.ok(text.includes(PROFILE_DIGEST_HEADER), '本回合首次注入仍带摘要')
  const used = state.turnChars('s-dg-bud', 5)
  assert.ok(used <= 2400, `回合命中字符仍受 2400 预算约束：${used}`)
})

await test('P-09 profileDigest=false：回到旧行为——未命中原样返回（零注入）', async () => {
  const root = newRoot('inject-off')
  correctPreference(root, { key: '包管理器', value: 'pnpm', triggers: ['pnpm'], tags: ['t'] })
  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: { recall: { profileDigest: false } }, state, logger })
  const dec = mk('今天北京天气怎么样')
  const out = await handler({ turn: 1, step: 1, agent: { id: 's-dg-off' } }, async () => dec)
  assert.equal(out, dec, '关闭摘要后未命中零注入（同引用）')
})

await test('P-10 context 通道：未命中携摘要、命中摘要+召回，开启/关闭一致', () => {
  const root = newRoot('ctx')
  correctPreference(root, { key: '包管理器', value: 'pnpm', triggers: ['pnpm'], tags: ['t'] })
  const fakeSession = (id, text) => ({
    id,
    sessionId: id,
    snapshotEvents: () => [{ type: 'user/message', seq: 1, data: { id: createHash('sha1').update(text).digest('hex').slice(0, 8), source: { kind: 'user' }, content: [{ type: 'text', text }] } }]
  })
  const state = new MemoryState(root, logger)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const missText = contributor.text({ session: fakeSession('s-ctx-1', '今天北京天气怎么样') })
  assert.ok(missText.startsWith('<!-- dsh-memory-spark:recall -->') && missText.includes(PROFILE_DIGEST_HEADER) && !missText.includes('## 记忆召回'))
  const hitText = contributor.text({ session: fakeSession('s-ctx-2', 'pnpm 装依赖用什么') })
  assert.ok(hitText.includes(PROFILE_DIGEST_HEADER) && hitText.includes('## 记忆召回'))
})

await test('P-11 routeHits：pref+habit 同属 rule 组；低于头名×ratio 的组整组出局；ratio≤0 原样', () => {
  const hits = [
    { id: 'p1', kind: 'pref', score: 10 },
    { id: 'h1', kind: 'habit', score: 8 },
    { id: 'e1', kind: 'episode', score: 4 },
    { id: 'c1', kind: 'cap', score: 6 },
    { id: 'k1', kind: 'kn', score: 2 }
  ]
  const routed = routeHits(hits, { routeRatio: 0.5 })
  const ids = routed.map((h) => h.id)
  assert.deepEqual(ids, ['p1', 'h1', 'c1'], 'pref 与 habit 合并为 rule 组（按 rule 组最高分 10 判定），cap 6≥5 保留，episode/kn 出局')
  assert.deepEqual(routeHits(hits, { routeRatio: 0 }).map((h) => h.id), hits.map((h) => h.id), 'ratio≤0 关闭分路')
  assert.deepEqual(routeHits(hits, { routeRatio: 0.7 }).map((h) => h.id), ['p1', 'h1'], '0.7 阈值下 cap 出局')
  assert.deepEqual(routeHits([], { routeRatio: 0.5 }), [])
  // 原数组不被改写
  assert.equal(hits.length, 5)
})

for (const [status, name, detail] of results) console.log(`${status}  ${name}${detail ? ` — ${detail}` : ''}`)
console.log(`profile-digest: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(passed === results.length ? 0 : 1)

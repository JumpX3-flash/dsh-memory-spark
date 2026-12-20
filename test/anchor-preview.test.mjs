// 发布前回归：锚点预览窗（A-01..A-05）。
// 运行：node test/anchor-preview.test.mjs
//
// 借鉴竞品「命中锚点」思路：长文本截断不再永远只留开头——命中词落在正文后半段时，
// 预览窗以命中词为锚（约 30% 位置），前后用 … 标注截断；打分与排序不受影响。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout } from '../lib/fs.js'
import { clean } from '../lib/protocol.js'
import { correctPreference, searchMemories, DEFAULTS } from '../lib/router.js'

let passed = 0
const results = []
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-anchor-'))
let seq = 0
function seedRoot(value, triggers = ['部署流程']) {
  seq += 1
  const root = path.join(TMP, `r${seq}`)
  fs.mkdirSync(root, { recursive: true })
  ensureLayout(root)
  const r = correctPreference(root, { key: `长文锚点测试${seq}`, value, triggers, tags: ['发布'] })
  assert.equal(r.ok, true, JSON.stringify(r))
  return root
}
const cfgWith = (prefChars, extra = {}) => ({
  ...DEFAULTS,
  maxChars: 100000,
  maxPrefs: 20,
  maxHabits: 0,
  maxEpisodes: 0,
  maxCaps: 0,
  maxKn: 0,
  prefChars,
  trackReuse: false,
  recallDedupe: false,
  ...extra
})

await test('A-01 命中词在开头窗口之外：预选取锚点窗，含命中词与邻近关键句，长度不越界', () => {
  const filler = '无关的开头铺垫内容。'.repeat(40) // 440 字符
  const value = filler + '这里先备份数据库，然后按部署流程灰度切换，切换后核对关键指标。' + '尾部补充说明。'.repeat(10)
  const root = seedRoot(value)
  const limit = 180
  const res = searchMemories(root, '部署流程', cfgWith(limit))
  assert.equal(res.hits.length, 1)
  const hit = res.hits[0]
  assert.ok(hit.text.length <= limit, `预览长度 ${hit.text.length} 不得越界`)
  assert.ok(hit.text.includes('部署流程'), '预览必须包含命中词')
  assert.ok(hit.text.includes('灰度切换'), '命中词之后的邻近关键句也应在窗口内')
  assert.ok(hit.text.startsWith('…'), '截掉了开头应以前导 … 标注')
  assert.ok(hit.text.endsWith('…'), '截掉了尾部应以后导 … 标注')
  // 打分/排序口径不受锚点窗影响：触发器原样命中
  assert.equal(hit.id, res.hits[0].id)
  assert.ok(hit.score > 0)
})

await test('A-02 短文本不超过上限：与 clean(value, limit) 逐字一致', () => {
  const value = '短文本：部署流程说明。'
  const root = seedRoot(value)
  const res = searchMemories(root, '部署流程', cfgWith(180))
  assert.equal(res.hits.length, 1)
  assert.equal(res.hits[0].text, clean(value, 180))
})

await test('A-03 命中词就在开头窗口内：保持旧的「只留开头」行为，无前导省略号', () => {
  const value = '开头就提到部署流程。' + '后续琐碎细节。'.repeat(60)
  const root = seedRoot(value)
  const res = searchMemories(root, '部署流程', cfgWith(180))
  assert.equal(res.hits.length, 1)
  assert.equal(res.hits[0].text, clean(value, 180), '命中在开头窗口内必须与旧 clean 行为逐字一致')
  assert.ok(!res.hits[0].text.startsWith('…'))
})

await test('A-04 正文里没有任何查询词（仅触发器命中）：退回旧的开头截断', () => {
  const value = '没有任何锚词的正文开头。' + '无关内容。'.repeat(60)
  const root = seedRoot(value, ['发布检查'])
  const res = searchMemories(root, '发布检查', cfgWith(180))
  assert.equal(res.hits.length, 1)
  assert.equal(res.hits[0].text, clean(value, 180))
  assert.ok(res.hits[0].text.endsWith('…'))
})

await test('A-05 命中词跨在上限边界附近：任意位置都包含完整锚点且长度 ≤ 上限', () => {
  const limit = 180
  for (let pos = 140; pos <= 260; pos += 7) {
    const value = '甲'.repeat(pos) + '部署流程' + '乙'.repeat(120)
    const root = seedRoot(value)
    const res = searchMemories(root, '部署流程', cfgWith(limit))
    assert.equal(res.hits.length, 1)
    const text = res.hits[0].text
    assert.ok(text.length <= limit, `pos=${pos} 长度 ${text.length} 越界`)
    assert.ok(text.includes('部署流程'), `pos=${pos} 预览必须含完整命中词：${text}`)
  }
})

console.log(results.map((r) => `${r[0]} ${r[1]}${r[2] ? ' — ' + r[2] : ''}`).join('\n'))
console.log(`anchor-preview: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(passed === results.length ? 0 : 1)

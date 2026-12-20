// 发布前回归：召回块头部计数必须与正文真实渲染的条目一致（R-01..R-04）。
// 运行：node test/recall-honesty.test.mjs
//
// 背景（2026-12-17 实测的真实库 bug）：formatRecall 的头部「调用 N 条记忆」一直按 selected hits 算，
// 预算放不下的条目被丢弃后头部不改口——1600 预算下头部说 13 条、正文只有 6 条；300 预算下正文一条没有、
// 头部仍宣称 13 条。现在头部必须由真实渲染结果生成；一条都渲染不出来时整块返回空串，不产生「幽灵召回」。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout } from '../lib/fs.js'
import { correctPreference, searchMemories, DEFAULTS } from '../lib/router.js'

let passed = 0
const results = []
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-honesty-'))
let seq = 0
function seedRoot(n = 12) {
  seq += 1
  const root = path.join(TMP, `r${seq}`)
  fs.mkdirSync(root, { recursive: true })
  ensureLayout(root)
  for (let i = 0; i < n; i++) {
    const r = correctPreference(root, {
      key: `发布检查${i}`,
      value: `第 ${i} 条发布前必须核对的说明文本：` + '细节内容'.repeat(8) + ` 编号${i}`,
      triggers: ['发布检查'],
      tags: ['发布']
    })
    assert.equal(r.ok, true, JSON.stringify(r))
  }
  return root
}
const baseCfg = (maxChars, extra = {}) => ({
  ...DEFAULTS,
  maxChars,
  maxPrefs: 20,
  maxHabits: 0,
  maxEpisodes: 0,
  maxCaps: 0,
  maxKn: 0,
  trackReuse: false,
  recallDedupe: false,
  ...extra
})

function bulletsOf(text) {
  return text.split('\n').filter((l) => l.startsWith('- ['))
}
function countInHeader(text) {
  const m = text.match(/调用 (\d+) 条记忆/)
  return m ? Number(m[1]) : null
}

await test('R-01 大预算全量渲染：头部条数 = 返回 hits 数 = 正文条目数（原本就成立，防回归）', () => {
  const root = seedRoot()
  const res = searchMemories(root, '发布检查', baseCfg(100000))
  assert.equal(res.hits.length, 12)
  assert.equal(res.text.length <= 100000, true)
  assert.equal(countInHeader(res.text), res.hits.length)
  assert.equal(bulletsOf(res.text).length, res.hits.length)
})

await test('R-02 预算不足部分渲染：头部只报真实进了正文的条数，不再按 selected 虚报', () => {
  const root = seedRoot()
  const full = searchMemories(root, '发布检查', baseCfg(100000))
  const totalSelected = full.hits.length
  for (const maxChars of [2000, 900, 600, 420]) {
    const res = searchMemories(root, '发布检查', baseCfg(maxChars))
    assert.ok(res.text.length <= maxChars, `maxChars=${maxChars} 不得越界：${res.text.length}`)
    assert.ok(res.hits.length <= totalSelected)
    assert.equal(countInHeader(res.text), res.hits.length, `maxChars=${maxChars} 头部应等于返回 hits`)
    const bullets = bulletsOf(res.text)
    assert.equal(bullets.length, res.hits.length, `maxChars=${maxChars} 正文条目应等于 hits`)
    for (const h of res.hits) assert.ok(res.text.includes(`[${h.id}]`), `hits 中 ${h.id} 必须在正文出现`)
    // 头部「其中 偏好 N 条」的小计数也必须等于正文里真实的偏好条数
    const n = res.text.match(/偏好 (\d+) 条/)
    if (n) assert.equal(Number(n[1]), bullets.length, '分项计数也必须等于真实渲染条数')
  }
  // 必须真的走到「部分渲染」分支，否则测试没有咬到 bug
  const partial = [2000, 900, 600, 420].map((c) => searchMemories(root, '发布检查', baseCfg(c)).hits.length)
  assert.ok(partial.some((n) => n > 0 && n < totalSelected), `应有一档部分渲染：${partial.join(',')} / ${totalSelected}`)
})

await test('R-03 预算极小一条都放不下：返回空串 + 0 条，不产生只剩头部的幽灵召回', () => {
  const root = seedRoot()
  for (const maxChars of [220, 160, 20]) {
    const res = searchMemories(root, '发布检查', baseCfg(maxChars))
    assert.equal(res.hits.length, 0, `maxChars=${maxChars}`)
    assert.equal(res.chars, 0, `maxChars=${maxChars}`)
    assert.equal(res.text, '', `maxChars=${maxChars} 不得把头部注进 prompt`)
  }
})

await test('R-04 不残留空段标题：有标题的段下面至少有一条条目', () => {
  const root = seedRoot()
  for (const maxChars of [2000, 900, 700, 600, 520, 420, 350]) {
    const res = searchMemories(root, '发布检查', baseCfg(maxChars))
    const lines = res.text ? res.text.split('\n') : []
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('### ')) continue
      const next = lines[i + 1] || ''
      assert.ok(next.startsWith('- ['), `maxChars=${maxChars} 段标题「${lines[i]}」后必须紧跟条目`)
    }
  }
})

await test('R-05 预算自适应：每段前 detailLimit 条给全文，其余只留 id+标题（id 必须还在，否则 hits 说谎）', () => {
  const root = seedRoot()
  const res = searchMemories(root, '发布检查', baseCfg(100000, { detailLimit: 3 }))
  assert.equal(res.hits.length, 12)
  const bullets = bulletsOf(res.text)
  assert.equal(bullets.length, 12, '压缩不能减少条目数')
  const compact = bullets.filter((l) => l.includes('（摘要略'))
  assert.equal(compact.length, 9, `应压掉 9 条，实际 ${compact.length}`)
  for (const h of res.hits) assert.ok(res.text.includes(`[${h.id}]`), `${h.id} 压缩后仍必须可下钻`)
  // 前 3 条保持全文，第 4 条起才有省略标记
  assert.equal(bullets.slice(0, 3).some((l) => l.includes('（摘要略')), false)
  assert.equal(bullets.slice(3).every((l) => l.includes('（摘要略')), true)
  // detailLimit 越大注入越长（单调）——这个旋钮真的在控成本
  const wide = searchMemories(root, '发布检查', baseCfg(100000, { detailLimit: 99 }))
  assert.ok(wide.text.length > res.text.length)
})

console.log(results.map((r) => `${r[0]} ${r[1]}${r[2] ? ' — ' + r[2] : ''}`).join('\n'))
console.log(`recall-honesty: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(passed === results.length ? 0 : 1)

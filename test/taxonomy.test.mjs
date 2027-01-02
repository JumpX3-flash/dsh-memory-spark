// dsh-memory-spark 再次分类（2026-12-20）：知识主张类型/标签/成立前提 + 技能标签/何时用/前提 + 检索层过滤
// 运行：node test/taxonomy.test.mjs（Windows 用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout } from '../lib/fs.js'
import { normalizeClaimType, normalizeTags, normalizeSkillTags, passesFacetFilter, claimTypeKey, claimTypeLabel, tagErrors } from '../lib/taxonomy.js'
import { upsertKnowledge, loadKnowledgeIndex, renderReadme, readKnowledge } from '../lib/knowledge.js'
import { writeCapabilityVersion, loadCapabilities, readLatestComplete } from '../lib/capability.js'
import { searchMemories } from '../lib/router.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-taxonomy-test-'))
const root = path.join(TMP, 'root')
fs.mkdirSync(root, { recursive: true })
ensureLayout(root)

function kn(extra = {}) {
  return {
    domain: '金融', domainAliases: ['股市'],
    problemClass: '股指方向预测', problemClassAliases: ['复盘'],
    title: '股指次日方向预测', intent: '预测下一交易日方向',
    triggers: ['预测走势', '股市'],
    method: { summary: '取三源事实→情绪打分→加权→输出方向', steps: [{ action: '抓新闻' }, { action: '加权打分' }], whenToUse: '预测方向', counterExamples: ['要精确点位'] },
    parameters: [
      { key: 'news', label: '新闻情绪', direction: 'up', weight: 0.6, min: 0.1, max: 0.8 },
      { key: 'mood', label: '市场情绪', direction: 'up', weight: 0.4, min: 0.1, max: 0.6 }
    ],
    normalized: true,
    ...extra
  }
}

function cap(extra = {}) {
  return {
    name: '转换Word为PDF文档', description: '把 Word 文档稳定转为 PDF',
    triggers: ['转pdf', 'word转pdf'], howToUse: '运行 soffice --convert-to pdf',
    scripts: [{ name: 'convert.js', content: 'console.log("convert")\n' }],
    confidence: 'explicit', sourceSessions: [], forceVersion: true,
    generator: { kind: 'explicit', at: new Date().toISOString() },
    ...extra
  }
}

// ---------------------------------------------------------------------------
await test('T01 claimType 归一：key/中文/别名，认不出返回空', () => {
  assert.equal(normalizeClaimType('method'), 'method')
  assert.equal(normalizeClaimType('方法'), 'method')
  assert.equal(normalizeClaimType('待验证'), 'prediction')
  assert.equal(normalizeClaimType('胡说八道'), '')
  assert.equal(normalizeClaimType(''), '')
})

await test('T02 标签规整：去重/小写/去#/上限，技能别名归词表', () => {
  assert.deepEqual(normalizeTags(['#走势分析', '复盘', '走势分析', '  复盘  ']), ['走势分析', '复盘'])
  assert.deepEqual(normalizeTags('文档处理, 复盘、excel'), ['文档处理', '复盘', 'excel'])
  assert.equal(normalizeTags(Array.from({ length: 12 }, (_, i) => `t${i}`)).length, 8)
  assert.deepEqual(normalizeSkillTags(['excel', '数据', 'Excel', ' 记忆 ']), ['数据与表格', '记忆与知识'])
  assert.equal(tagErrors('not-array')[0].includes('数组'), true)
  assert.equal(tagErrors(Array.from({ length: 9 }, (_, i) => `t${i}`)).length, 1)
})

await test('T03 过滤判定：标签 AND、claimType 精确（只认已标注）', () => {
  const item = { domain: '金融', problemClass: '股指方向预测', claimType: 'prediction', tags: ['走势分析', '复盘'] }
  assert.equal(passesFacetFilter({ domain: '金融' }, item), true)
  assert.equal(passesFacetFilter({ domain: '文档' }, item), false)
  assert.equal(passesFacetFilter({ claimType: '预测' }, item), true)
  assert.equal(passesFacetFilter({ claimType: 'fact' }, item), false)
  assert.equal(passesFacetFilter({ claimType: 'fact' }, { domain: 'x', tags: [] }), false)
  assert.equal(passesFacetFilter({ tag: '复盘' }, item), true)
  assert.equal(passesFacetFilter({ tags: ['复盘', '走势分析'] }, item), true)
  assert.equal(passesFacetFilter({ tags: ['复盘', '不存在'] }, item), false)
})

let kn1 = ''
let kn2 = ''
await test('T04 知识写入：claimType/tags/assumptions 落盘并进索引，README 标注类型与前提', () => {
  const r1 = upsertKnowledge(root, kn({ claimType: 'prediction', tags: ['走势分析', '复盘'], method: { summary: '取三源事实→加权', steps: [{ action: '抓新闻' }, { action: '加权' }], whenToUse: '预测方向', counterExamples: [], assumptions: ['消息面平稳时成立', '流动性正常'] } }))
  assert.equal(r1.ok, true, JSON.stringify(r1))
  kn1 = r1.id
  const rec = readKnowledge(root, kn1).knowledge
  assert.equal(rec.claimType, 'prediction')
  assert.deepEqual(rec.tags, ['走势分析', '复盘'])
  assert.deepEqual(rec.method.assumptions, ['消息面平稳时成立', '流动性正常'])
  const row = loadKnowledgeIndex(root).find((r) => r.id === kn1)
  assert.equal(row.claimType, 'prediction')
  assert.deepEqual(row.tags, ['走势分析', '复盘'])
  const readme = renderReadme(root, rec)
  assert.ok(readme.includes('预测（待验证）'), readme.slice(0, 300))
  assert.ok(readme.includes('成立前提'))
  assert.ok(readme.includes('消息面平稳时成立'))
  assert.ok(readme.includes('待验证/经验性主张'))

  const r2 = upsertKnowledge(root, kn({ domain: '文档', domainAliases: [], problemClass: '排版规范', problemClassAliases: [], title: '合同字号规范', intent: '说明合同排版字号', triggers: ['合同字号', '规范'], claimType: 'fact', tags: ['排版'], method: { summary: '正文用宋体小四', steps: [{ action: '设字号' }], whenToUse: '排版合同', counterExamples: [] } }))
  assert.equal(r2.ok, true, JSON.stringify(r2))
  kn2 = r2.id
})

await test('T05 未标注 claimType 的旧式知识可写入；读侧推断但不写死进记录', () => {
  const r3 = upsertKnowledge(root, kn({ problemClass: '市场情绪观察', problemClassAliases: [], title: '情绪指标观察口径', intent: '说明情绪指标的观察方式', triggers: ['情绪指标观察'], parameters: [{ key: 'mood', label: '情绪', direction: 'up', weight: 0.5, min: 0, max: 1 }], method: { summary: '情绪极值往往反转', steps: [{ action: '看情绪' }], whenToUse: '观察情绪', counterExamples: [] } }))
  assert.equal(r3.ok, true, JSON.stringify(r3))
  const rec = readKnowledge(root, r3.id).knowledge
  assert.equal(rec.claimType, '')
  assert.ok(['method', 'fact', 'parameter', 'prediction', 'heuristic', 'other'].includes(claimTypeKey(rec.claimType, rec)), claimTypeKey(rec.claimType, rec))
  assert.ok(renderReadme(root, rec).includes('未标注'))
})

await test('T06 非法 claimType 被校验拒绝', () => {
  const r = upsertKnowledge(root, kn({ title: '非法分类样本', triggers: ['非法分类'], claimType: '乱写的类型' }))
  assert.equal(r.ok, false)
  assert.ok(String(r.message || '').includes('claimType'), JSON.stringify(r))
})

let cap1 = ''
let cap2 = ''
await test('T07 技能写入：tags 按别名归词表、whenToUse/preconditions 落盘；升级未给分类字段沿用旧值', () => {
  const w1 = writeCapabilityVersion(root, cap({ tags: ['word', '文档处理'], whenToUse: '需要把 Word 稳定转成 PDF 时', preconditions: '需安装 LibreOffice' }), { logger: { warn() {}, error() {} }, reason: 'explicit' })
  assert.equal(w1.ok, true, JSON.stringify(w1))
  cap1 = w1.id
  const idxRow = loadCapabilities(root).find((c) => c.id === cap1)
  assert.deepEqual(idxRow.tags, ['文档处理'])
  assert.equal(idxRow.whenToUse, '需要把 Word 稳定转成 PDF 时')
  assert.equal(idxRow.preconditions, '需安装 LibreOffice')
  // 第二版：只改脚本，不给分类字段 → 沿用
  const w2 = writeCapabilityVersion(root, cap({ id: cap1, scripts: [{ name: 'convert.js', content: 'console.log("v2")\n' }] }), { logger: { warn() {}, error() {} }, reason: 'explicit' })
  assert.equal(w2.ok, true, JSON.stringify(w2))
  const rec2 = readLatestComplete(root, cap1).record
  assert.deepEqual(rec2.tags, ['文档处理'])
  assert.equal(rec2.whenToUse, '需要把 Word 稳定转成 PDF 时')
  assert.equal(rec2.preconditions, '需安装 LibreOffice')

  const w3 = writeCapabilityVersion(root, cap({ name: '抓取商品历史价格', description: '抓取商品价格历史并整理', triggers: ['抓价格'], tags: ['excel'], scripts: [{ name: 'fetch.js', content: 'console.log("fetch")\n' }] }), { logger: { warn() {}, error() {} }, reason: 'explicit' })
  assert.equal(w3.ok, true, JSON.stringify(w3))
  cap2 = w3.id
  assert.deepEqual(loadCapabilities(root).find((c) => c.id === cap2).tags, ['数据与表格'])
})

await test('T08 召回层按 kind 集合过滤：kinds=[cap] 只出技能，不占名额也不混入知识', () => {
  const res = searchMemories(root, 'Word 文档', { kinds: ['cap'], includeDrafts: false, explicitSearch: true })
  assert.ok(res.hits.length >= 1, JSON.stringify(res.hits))
  assert.ok(res.hits.every((h) => h.kind === 'cap'))
  assert.ok(res.hits.some((h) => h.id === cap1))
  assert.ok(res.hits.some((h) => h.tags.includes('文档处理')))
  const resKn = searchMemories(root, '股指方向预测', { kinds: ['kn', 'cap'], includeDrafts: false, explicitSearch: true })
  assert.ok(resKn.hits.every((h) => h.kind === 'kn' || h.kind === 'cap'))
  assert.ok(resKn.hits.some((h) => h.id === kn1))
})

await test('T09 按标签过滤：tag=文档处理 只出带该标签的技能；tags 数组 AND', () => {
  const res = searchMemories(root, '转换 Word PDF 文档', { tag: '文档处理', includeDrafts: false, explicitSearch: true })
  assert.ok(res.hits.length >= 1, JSON.stringify(res.hits))
  assert.ok(res.hits.every((h) => h.kind === 'cap' && h.tags.includes('文档处理')))
  assert.ok(!res.hits.some((h) => h.id === cap2))
  const andRes = searchMemories(root, '转换 Word PDF 文档', { tags: ['文档处理', 'excel'], includeDrafts: false, explicitSearch: true })
  assert.equal(andRes.hits.filter((h) => h.kind === 'cap').length, 0, JSON.stringify(andRes.hits))
})

await test('T10 按知识分类过滤：domain / problemClass / claimType 只作用于知识', () => {
  const res = searchMemories(root, '股指方向预测 预测走势', { claimType: 'prediction', includeDrafts: false, explicitSearch: true })
  assert.ok(res.hits.length >= 1, JSON.stringify(res.hits))
  assert.ok(res.hits.every((h) => h.kind === 'kn'))
  assert.ok(res.hits.some((h) => h.id === kn1))
  assert.ok(res.hits.every((h) => h.claimType === 'prediction'))
  assert.ok(!res.hits.some((h) => h.id === kn2))

  const doc = searchMemories(root, '合同字号规范', { domain: '文档', claimType: 'fact', includeDrafts: false, explicitSearch: true })
  assert.ok(doc.hits.length >= 1, JSON.stringify(doc.hits))
  assert.ok(doc.hits.every((h) => h.kind === 'kn' && h.domain === '文档与办公'))
  assert.ok(doc.hits.some((h) => h.id === kn2))

  const wrong = searchMemories(root, '合同字号规范', { domain: '研究与决策', includeDrafts: false, explicitSearch: true })
  assert.ok(!wrong.hits.some((h) => h.id === kn2), JSON.stringify(wrong.hits))

  const tagKn = searchMemories(root, '股指次日方向预测 走势分析 复盘', { tag: '复盘', includeDrafts: false, explicitSearch: true })
  assert.ok(tagKn.hits.length >= 1, JSON.stringify(tagKn.hits))
  assert.ok(tagKn.hits.every((h) => h.kind === 'kn' || h.kind === 'cap'))
  assert.ok(tagKn.hits.some((h) => h.id === kn1 && h.tags.includes('复盘')))
})

await test('T11 无过滤时老行为不变：query 仍能同时召回两类，渲染带类型/标签', () => {
  const res = searchMemories(root, '转换 Word 文档', { includeDrafts: false, explicitSearch: true })
  assert.ok(res.hits.some((h) => h.kind === 'cap' && h.id === cap1), JSON.stringify(res.hits.map((h) => [h.kind, h.id])))
  assert.ok(res.text.includes('#'))
  assert.equal(claimTypeLabel('prediction'), '预测（待验证）')
})

// ---------------------------------------------------------------------------
for (const [status, name, msg] of results) console.log(`${status === 'PASS' ? '✅' : '❌'} ${name}${msg ? ` — ${msg}` : ''}`)
console.log(`\ntaxonomy: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
process.exit(passed === results.length ? 0 : 1)

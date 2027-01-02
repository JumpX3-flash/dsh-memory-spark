#!/usr/bin/env node
// taxonomy v2：受控主领域 + 多值标签/主张类型分面 + 宽领域加分门控 + 迁移可回退。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureLayout, runtimePaths } from '../lib/fs.js'
import {
  KNOWLEDGE_DOMAINS, KNOWLEDGE_AUTO_DOMAINS, KNOWLEDGE_DOMAIN_SPECS,
  normalizeKnowledgeDomain, knowledgeDomainTerms, passesFacetFilter
} from '../lib/taxonomy.js'
import { upsertKnowledge, scoreKnowledge, headFile, loadKnowledgeHead, loadKnowledgeIndex } from '../lib/knowledge.js'
import { tokenize } from '../lib/lexical.js'
import { AUTO_EXTRACT_SYSTEM_V1 } from '../lib/auto-knowledge.js'
import { planMigration, applyMigration } from '../scripts/migrate-taxonomy-v2.mjs'

let passed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed++ } catch (err) { failures.push([name, String(err?.message || err)]) }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-taxonomy-v2-'))
const root = path.join(TMP, 'root')
fs.mkdirSync(root, { recursive: true })
ensureLayout(root)

await test('V01 受控主领域只有 8 个实质类 + 其他；别名不串类', () => {
  assert.equal(KNOWLEDGE_DOMAINS.length, 9)
  assert.equal(KNOWLEDGE_AUTO_DOMAINS.length, 8)
  assert.equal(KNOWLEDGE_AUTO_DOMAINS.includes('其他'), false)
  assert.equal(new Set(KNOWLEDGE_DOMAINS).size, 9)
  for (const spec of KNOWLEDGE_DOMAIN_SPECS) {
    assert.equal(normalizeKnowledgeDomain(spec.name), spec.name)
    assert.equal(normalizeKnowledgeDomain(spec.name.toLowerCase()), spec.name)
    for (const a of spec.aliases) assert.equal(normalizeKnowledgeDomain(a), spec.name, `${a} 应归 ${spec.name}`)
  }
})

await test('V02 旧域映射 + 过滤严格性 + 文本兜底', () => {
  assert.equal(normalizeKnowledgeDomain('金融'), '研究与决策')
  assert.equal(normalizeKnowledgeDomain('DSH 插件运维'), '软件工程')
  assert.equal(normalizeKnowledgeDomain('Word 表格文档编辑'), '文档与办公')
  assert.equal(normalizeKnowledgeDomain('文档工程 / Excel 整理'), '数据与统计')
  assert.equal(normalizeKnowledgeDomain('AI 使用/性能诊断'), '流程与协作')
  assert.equal(normalizeKnowledgeDomain('完全不存在'), '', '过滤时未知域必须不匹配，不能当通配')
  assert.equal(normalizeKnowledgeDomain('完全不存在', '', { fallback: true }), '其他')
  assert.equal(normalizeKnowledgeDomain('', 'Windows 权限与网络诊断', { fallback: true }), '系统与环境')
})

await test('V03 分面过滤：旧筛选词与新规范名等价、不串到别的领域', () => {
  const item = { domain: '研究与决策', domainAliases: ['金融'], claimType: 'prediction', tags: ['走势预测', '科创50'] }
  assert.equal(passesFacetFilter({ domain: '金融', claimType: '预测', tags: ['走势预测'] }, item), true)
  assert.equal(passesFacetFilter({ domain: '研究与决策' }, item), true)
  assert.equal(passesFacetFilter({ domain: '软件工程' }, item), false)
  assert.equal(passesFacetFilter({ claimType: 'method' }, item), false)
  assert.equal(passesFacetFilter({ tags: ['不存在'] }, item), false)
})

await test('V04 宽领域/标签不能单独召回；真实内容证据仍然命中', () => {
  const row = {
    domain: '软件工程', domainAliases: ['插件工程'], tags: ['代码与开发', '发布'],
    problemClass: 'xq', problemClassAliases: [], title: '插件的本地发布流程', triggers: ['发布流程'],
    summary: '先本地打包预览，再发包', promptSnippet: '', weights: {}
  }
  assert.equal(normalizeKnowledgeDomain('软件工程'), '软件工程')
  assert.ok(knowledgeDomainTerms('软件工程').includes('插件工程'))
  const broad = scoreKnowledge(new Set(tokenize('软件工程')), { ...row, domainAliases: [] }, '软件工程')
  assert.equal(broad.matched, false, '只问宽领域名不能召回同领域全部条目')
  const tagOnly = scoreKnowledge(new Set(tokenize('代码与开发')), { ...row, title: 'x', triggers: [] }, '代码与开发')
  assert.equal(tagOnly.matched, false, '只有标签命中、无正文证据不得召回')
  const aliasOnly = scoreKnowledge(new Set(tokenize('插件工程')), { ...row, title: 'x', triggers: [] }, '插件工程')
  assert.equal(aliasOnly.matched, false)
  const real = scoreKnowledge(new Set(tokenize('插件发布流程')), row, '插件发布流程')
  assert.equal(real.matched, true)
  assert.ok(real.score >= 3)
})

await test('V05 自动抽取提示只给受控 8 域，并要求具体主题标签', () => {
  for (const d of KNOWLEDGE_AUTO_DOMAINS) assert.ok(AUTO_EXTRACT_SYSTEM_V1.includes(d), `提示缺受控领域 ${d}`)
  assert.ok(AUTO_EXTRACT_SYSTEM_V1.includes('只能选上面 8 个受控主领域之一'))
  assert.ok(AUTO_EXTRACT_SYSTEM_V1.includes('跨领域的主题也写进 tags'))
})

await test('V06 迁移 dry-run 只读；apply 升版留痕、保留旧域别名、可重复执行', async () => {
  const base = {
    problemClass: '会话日志排查', title: '会话日志压缩格式排查', intent: '确认明文grep为什么漏检',
    triggers: ['zstd 日志', 'grep 漏检'], domainAliases: [],
    parameters: [{ key: 'grep', label: '明文检索', direction: 'both', weight: 0.5, min: 0.02, max: 0.95 }],
    method: { summary: '先查文件头魔数确认压缩格式，再解压后检索', steps: [{ action: '检查魔数' }, { action: '解压再检索' }] }
  }
  const written = await upsertKnowledge(root, { ...base, id: 'kn-grep-id', domain: 'DSH 插件运维' })
  assert.equal(written.ok, true, JSON.stringify(written.errors || written))
  const written2 = await upsertKnowledge(root, { ...base, id: 'kn-cpu', domain: '插件工程', title: '语义臂注入预算', problemClass: '语义检索预算', triggers: ['语义臂预算'] })
  assert.equal(written2.ok, true, JSON.stringify(written2.errors || written2))
  // 模拟迁移前的旧头：自由域名、没有 claimType/tags。
  for (const [id, oldDomain] of [['kn-grep-id', 'DSH 插件运维'], ['kn-cpu', '插件工程']]) {
    const file = headFile(root, id)
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
    rec.domain = oldDomain
    rec.domainAliases = []
    delete rec.claimType
    rec.tags = []
    fs.writeFileSync(file, JSON.stringify(rec, null, 2))
  }
  const before = loadKnowledgeIndex(root, { includeDraft: true })
  const plan = planMigration(root)
  assert.equal(plan.total, 2)
  assert.equal(plan.plans.length, 2)
  assert.equal(plan.plans.find((p) => p.id === 'kn-grep-id').to, '系统与环境')
  assert.equal(plan.plans.find((p) => p.id === 'kn-cpu').to, '记忆与检索', '语义校正优先于旧域映射')
  assert.deepEqual(loadKnowledgeIndex(root, { includeDraft: true }), before, 'dry-run 不得改索引')
  assert.equal(loadKnowledgeHead(root, 'kn-grep-id').domain, 'DSH 插件运维')
  const res = applyMigration(root, plan)
  assert.equal(res.ok, true)
  assert.equal(res.written, 2)
  assert.ok(fs.existsSync(path.join(res.backupDir, 'index', 'knowledge.jsonl')), 'apply 必须先备份')
  assert.ok(fs.existsSync(path.join(res.backupDir, 'knowledge', 'kn-grep-id', 'knowledge.json')))
  const migrated = loadKnowledgeHead(root, 'kn-grep-id')
  assert.equal(migrated.domain, '系统与环境')
  assert.ok(migrated.domainAliases.includes('DSH 插件运维'), '旧域保留为别名，旧搜索词仍可命中')
  assert.equal(migrated.claimType, 'method')
  assert.ok(migrated.tags.includes('系统与环境'))
  assert.equal(migrated.version, 2, '迁移写新版本，不丢旧版')
  const audit = fs.readFileSync(runtimePaths(root).knAuditFile, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
  assert.ok(audit.some((r) => r.id === 'kn-grep-id' && r.action === 'taxonomy-v2'), '迁移有审计留痕')
  assert.equal(planMigration(root).plans.length, 0, '迁移幂等')
})

if (failures.length) {
  console.error(`taxonomy-v2: ${passed} passed, ${failures.length} failed`)
  for (const [name, msg] of failures) console.error(`FAIL ${name}: ${msg}`)
  process.exit(1)
}
console.log(`taxonomy-v2: ${passed} passed, 0 failed`)
fs.rmSync(TMP, { recursive: true, force: true })

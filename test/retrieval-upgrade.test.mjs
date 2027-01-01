#!/usr/bin/env node
// v1.5 检索升级回归：词法缓存有界且透明、长请求意图拆分、跨意图 RRF 合并。
// 只用 eval/data.json 合成夹具；不读写真实记忆。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tokenize, lexicalCacheSize } from '../lib/lexical.js'
import { DEFAULTS, planQueryIntents, searchMemories } from '../lib/router.js'
import { upsertKnowledge } from '../lib/knowledge.js'
import { writeCapabilityVersion } from '../lib/capability.js'

let passed = 0
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-upgrade-'))
const HERE = path.dirname(fileURLToPath(import.meta.url))
const data = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'eval', 'data.json'), 'utf8'))
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '')
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }

try {
  // 1. 切词是纯函数：相同文本复用同一个只读结果，大小写归一；缓存有上限。
  const a = tokenize('缓存 Test 世界')
  assert.equal(Object.isFrozen(a), true)
  assert.strictEqual(tokenize('缓存 test 世界'), a, '同一文本的缓存命中应返回同一引用')
  assert.deepEqual([...a], [...new Set([...tokenize('缓存 test 世界')])])
  assert.deepEqual(tokenize(''), [])
  for (let i = 0; i < 4300; i++) tokenize(`cacheprobe${i} arbitrary`)
  assert.equal(lexicalCacheSize() <= 4096, true, '词法缓存必须有界，防止长期运行无限增长')
  passed++

  // 2. 短句、普通逗号、句内“同时”都不应被误拆；显式换行和句界/递进连接词可以拆。
  assert.deepEqual(planQueryIntents('内存'), { multi: false, parts: ['内存'] })
  assert.equal(planQueryIntents('下个月要去杭州出差，带上家人一起玩玩').multi, false)
  assert.equal(planQueryIntents('我想同时了解杭州和苏州两地的天气情况').multi, false)
  const lines = planQueryIntents('第一件事想优化 React 首屏请求串行\n第二件事安装依赖用 npm 还是 pnpm')
  assert.equal(lines.multi, true)
  assert.deepEqual(lines.parts, ['第一件事想优化 React 首屏请求串行', '第二件事安装依赖用 npm 还是 pnpm'])
  const transition = planQueryIntents('下个月要跨城搬去杭州怎么安排比较稳妥？另外我平时喝咖啡喜欢什么口味？')
  assert.equal(transition.multi, true)
  assert.deepEqual(transition.parts, ['下个月要跨城搬去杭州怎么安排比较稳妥', '我平时喝咖啡喜欢什么口味'])
  assert.equal(planQueryIntents('帮我看看这个报错是什么原因，谢谢。').multi, false, '短碎片并回，不产生无意义的第二路')
  const many = '第一件要处理的事情比较长一些。第二件要处理的事情也比较长。第三件要处理的事情也很重要。第四件要处理的事情同样重要。'
  const three = planQueryIntents(many)
  assert.equal(three.parts.length, 3)
  assert.match(three.parts[2], /第三件.*第四件/s, '超出上限的尾部意图片段并入最后一路，不丢正文')
  assert.equal(planQueryIntents(many, { maxParts: 2 }).parts.length, 2)
  assert.equal(planQueryIntents(many, { enabled: false }).multi, false)
  assert.equal(DEFAULTS.multiIntent, true)
  passed++

  // 合成夹具与 eval/multi-intent.mjs 相同；已废止旧知识不重建成 active。
  write(path.join(root, 'preferences.jsonl'), jsonl(data.preferences))
  write(path.join(root, 'episodes', 'index.jsonl'), jsonl(data.episodes))
  write(path.join(root, 'index', 'episodes.jsonl'), jsonl(data.episodes))
  write(path.join(root, 'index', 'knowledge.jsonl'), '')
  write(path.join(root, 'index', 'capabilities.jsonl'), '')
  for (const cap of data.capabilities) writeCapabilityVersion(root, { ...cap, confidence: 'explicit' }, { reason: 'upgrade test', logger: null })
  for (const row of data.knowledge) {
    if (row.status === 'superseded') continue
    upsertKnowledge(root, { ...row, reason: 'upgrade test', parameters: row.parameters || [{ key: 'scope', label: '适用范围', weight: 0.5, direction: 'both', min: 0, max: 1, step: 0.1 }] })
  }
  const base = { trackReuse: false, recallDedupe: false, includeDrafts: false, semanticEnabled: false, rerankEnabled: false, now: '2026-12-20T12:00:00.000Z' }

  // 3. 旧管线只能召回搬家；多意图应同时召回咖啡偏好，且不放进已废止的旧知识。
  const coffee = '下个月要跨城搬去杭州怎么安排比较稳妥？另外我平时喝咖啡喜欢什么口味？'
  const oldOnly = searchMemories(root, coffee, { ...base, multiIntent: false })
  assert.deepEqual(oldOnly.hits.map((h) => h.id), ['ep-move-hangzhou'])
  const merged = searchMemories(root, coffee, { ...base, multiIntent: true })
  assert.deepEqual(new Set(merged.hits.map((h) => h.id)), new Set(['ep-move-hangzhou', 'pref-coffee']))
  assert.equal(merged.intentPlan.multi, true)
  assert.equal(merged.intentPlan.rrfK, 60)
  assert.deepEqual(merged.intentPlan.parts.length, 2)
  for (const hit of merged.hits) {
    assert.equal(Number.isInteger(hit.intentPart), true)
    assert.equal(hit.intentRank > 0, true)
    assert.equal('_rrf' in hit, false, '内部融合分不应泄漏到调用方')
  }
  assert.equal(merged.hits.find((h) => h.id === 'pref-coffee').intentPart, 1)
  assert.equal(merged.hits.find((h) => h.id === 'ep-move-hangzhou').intentPart, 0)
  passed++

  // 4. 同一分路内的多类需求也能各自保留：退款/编码 -> 情节 + 偏好 + 能力。
  const json = '租房押金纠纷退租时房东乱扣怎么办？另外JSON文件应该用utf8编码吗？'
  const oldJson = searchMemories(root, json, { ...base, multiIntent: false })
  assert.equal(oldJson.hits.some((h) => h.id === 'cap-safe-json-edit'), false)
  const newJson = searchMemories(root, json, { ...base, multiIntent: true })
  assert.deepEqual(new Set(newJson.hits.map((h) => h.id)), new Set(['pref-json', 'ep-lease-deposit', 'cap-safe-json-edit']))
  passed++

  // 5. 配置关闭退回旧路径；默认开启；单意图不会多跑任何一路。
  const disabled = searchMemories(root, coffee, { ...base, multiIntent: false })
  assert.deepEqual(disabled.hits.map((h) => h.id), oldOnly.hits.map((h) => h.id))
  assert.equal(disabled.intentPlan, undefined)
  const single = searchMemories(root, '多肉烂根叶片发软怎么办', base)
  assert.equal(single.intentPlan, undefined)
  passed++

  // 6. 融合后仍统一做会话级去重：同会话同请求第二次不再注入。
  const dedupeCfg = { ...base, sessionId: 'upgrade-dedupe-session', recallDedupe: true, trackReuse: true }
  const first = searchMemories(root, coffee, dedupeCfg)
  assert.equal(first.hits.length > 0, true)
  const second = searchMemories(root, coffee, dedupeCfg)
  assert.equal(second.deduped, true)
  assert.equal(second.hits.length, 0)
  passed++

  console.log(`retrieval-upgrade tests: ${passed}/6 passed`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

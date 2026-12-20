// dsh-memory-spark · 改名兼容自测
// 新写一律 spark；旧归档里的 lite 召回标记、注入标题和旧记忆包仍必须可读。
// 运行：node test/rename-compat.test.mjs
import assert from 'node:assert/strict'
import {
  PLUGIN_NAME, LEGACY_PLUGIN_NAMES, RECALL_MARKER, LEGACY_RECALL_MARKER,
  RECALL_MARKERS, findRecallMarker, hasRecallMarkerPrefix, isSupportedPluginName
} from '../lib/brand.js'
import { hasRecallMarker } from '../lib/protocol.js'
import { stripRecallBlocks } from '../lib/archive.js'
import { looksPolluted } from '../lib/classify.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

await check('品牌常量：现行名 spark，旧名 lite 只作为兼容别名', () => {
  assert.equal(PLUGIN_NAME, 'dsh-memory-spark')
  assert.deepEqual([...LEGACY_PLUGIN_NAMES], ['dsh-memory-lite'])
  assert.equal(RECALL_MARKER, '<!-- dsh-memory-spark:recall -->')
  assert.equal(LEGACY_RECALL_MARKER, '<!-- dsh-memory-lite:recall -->')
  assert.deepEqual([...RECALL_MARKERS], [RECALL_MARKER, LEGACY_RECALL_MARKER])
})

await check('findRecallMarker：新旧单标记、混合顺序和缺失输入', () => {
  assert.deepEqual(findRecallMarker(`前言 ${LEGACY_RECALL_MARKER} 后文`), { at: 3, marker: LEGACY_RECALL_MARKER })
  const mixed = `开头 ${LEGACY_RECALL_MARKER} 中段 ${RECALL_MARKER}`
  assert.equal(findRecallMarker(mixed).marker, LEGACY_RECALL_MARKER)
  assert.equal(findRecallMarker(mixed).at, mixed.indexOf(LEGACY_RECALL_MARKER))
  assert.equal(findRecallMarker(null), null)
  assert.equal(findRecallMarker('dsh-memory-lite 只是普通正文'), null)
})

await check('hasRecallMarkerPrefix / hasRecallMarker：旧 lite 注入仍识别', () => {
  const legacy = { role: 'user', content: `${LEGACY_RECALL_MARKER}\n## 记忆召回 · dsh-memory-lite` }
  const current = { role: 'user', content: [{ type: 'text', text: `\n${RECALL_MARKER}\n## 记忆召回 · dsh-memory-spark` }] }
  assert.equal(hasRecallMarkerPrefix(legacy.content), true)
  assert.equal(hasRecallMarkerPrefix(current.content[0].text), true)
  assert.equal(hasRecallMarker([null, legacy]), true)
  assert.equal(hasRecallMarker([null, current]), true)
  assert.equal(hasRecallMarker([{ role: 'user', content: '正文里提到 ' + LEGACY_RECALL_MARKER }]), false)
  assert.equal(hasRecallMarkerPrefix('普通用户消息'), false)
})

await check('stripRecallBlocks：剥旧 lite 标记与旧标题块，保留块后的用户正文', () => {
  const oldBody = [
    LEGACY_RECALL_MARKER,
    '## 记忆召回 · dsh-memory-lite',
    '调用 1 条记忆（其中 偏好 1 条）；明细见下。',
    '### 偏好（长期有效）',
    '- [pref-old] 包管理器 ｜ 使用 pnpm',
    '',
    '顺便把这份周报也更新一下'
  ].join('\n')
  const out = stripRecallBlocks(oldBody)
  assert.equal(out.includes('dsh-memory-lite'), false)
  assert.equal(out.includes('调用 1 条记忆'), false)
  assert.equal(out.includes('pref-old'), false)
  assert.equal(out.includes('顺便把这份周报也更新一下'), true)
})

await check('stripRecallBlocks：同一文本混入新旧块和嵌套旧块，剥完且不吞真正文', () => {
  const mixed = [
    `第一段 ${LEGACY_RECALL_MARKER}`,
    '## 记忆召回 · dsh-memory-lite',
    '- [ep-old] 旧情节 ｜需求：把导出功能修好',
    '### 助手结论（摘录）',
    '真实工作量在后面',
    RECALL_MARKER,
    '## 记忆召回 · dsh-memory-spark',
    '- [ep-new] 新情节',
    '请继续处理旧任务'
  ].join('\n')
  const out = stripRecallBlocks(mixed)
  assert.equal(out.includes('dsh-memory-'), false)
  assert.equal(out.includes('ep-old'), false)
  assert.equal(out.includes('ep-new'), false)
  assert.equal(out.includes('请继续处理旧任务'), true)
  assert.equal(findRecallMarker(out), null)
})

await check('stripRecallBlocks：用户只提到旧标记时仅删标记，不吞正文', () => {
  const text = `我记得以前是 ${LEGACY_RECALL_MARKER} 这个标记，帮我核对`
  const out = stripRecallBlocks(text)
  assert.equal(out.includes('dsh-memory-lite'), false)
  assert.equal(out.includes('我记得以前是'), true)
  assert.equal(out.includes('这个标记，帮我核对'), true)
})

await check('looksPolluted：旧 lite 注入标记和旧裸标题仍判为污染', () => {
  assert.equal(looksPolluted(LEGACY_RECALL_MARKER), true)
  assert.equal(looksPolluted('> ## 记忆召回 · dsh-memory-lite### 偏好（长期有效）'), true)
  assert.equal(looksPolluted(RECALL_MARKER), true)
  assert.equal(looksPolluted('普通的长期记忆内容'), false)
})

await check('记忆包插件名校验：接受 spark 与 lite，拒绝陌生名', () => {
  assert.equal(isSupportedPluginName(PLUGIN_NAME), true)
  assert.equal(isSupportedPluginName('dsh-memory-lite'), true)
  for (const bad of ['dsh-memory-lite-other', 'other-plugin', '', null, undefined, 123]) {
    assert.equal(isSupportedPluginName(bad), false, `不应接受 ${String(bad)}`)
  }
})

for (const row of results) console.log(`${row[0]} ${row[1]}${row[2] ? ` — ${row[2]}` : ''}`)
console.log(`\nrename-compat: ${passed}/${results.length} groups passed`)
if (passed !== results.length) process.exit(1)

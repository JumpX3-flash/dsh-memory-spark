// dsh-memory-spark v3.6 使用者习惯（意图校准）自测
// 规格：docs/plan-2026-12-15-live-stats-and-habits.md §5（记录/检索/注入/计数）与 §6（注入位置与预算）
// 运行：node test/habits.test.mjs（Windows 下用宿主内置 node.exe；测试自锚定路径，cwd 无关）
//
// 覆盖（契约逐条）：
//   H-01 写入 kind='habit' → raw 真相行字段齐、派生行 id 前缀 habit-
//   H-02 老数据零迁移：raw 行无 kind → 派生 kind='pref'、id 前缀 pref-
//   H-03 跨 kind 隔离：同名 key 的习惯与偏好共存、互不 supersede（最危险的一处）
//   H-04 同 kind 同 key 二次写入 → 旧行 superseded_by 指向新 id
//   H-05 memory_search 三态过滤（habit / pref / all）不串味
//   H-06 memory_read 按 habit id 下钻，kind 回报 'habit'
//   H-07 注入段「### 使用者习惯（意图校准）」排在偏好段之前，行含 key + trigger
//   H-08 无命中习惯 → 整段不输出（零 token）
//   H-09 预算：与偏好共用 maxChars，预算不足时整段被裁、总字符不越界
//   H-10 删除墓碑 + 二次 delete 幂等（raw 不增行）
//   H-11 memory_rebuild 幂等（连跑两次字节一致、倒排无残留）
//   H-12 loadHabits 概览 {active,deleted,lastAt,items}（/state.habits 数据源，不进 counts）
//   H-13 召回记账：withReuseSession 下命中能力 → source='recall'（同会话第二次 weight=0.2），无会话上下文不记
//   H-14 memory_search 命中能力 → source='search'，且不产生 recall 行（同一事件只记一次）
//   T10  未命中口径（t10）：必注(pinned)偏好不算命中 —— 三态 + t6 context 通道同口径
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import {
  correctPreference, derivePreferences, searchMemories, readMemory, loadPreferences,
  collectTriggerRows, habitOf, withReuseSession, substantiveHits, DEFAULTS,
  recallDedupeReset, recallDedupeSize
} from '../lib/router.js'
import { MemoryState, loadHabits, rawFingerprint } from '../lib/state.js'
import { createPreStepHandler, createRecallContext } from '../lib/inject.js'
import { readCalls } from '../lib/call-log.js'
import { registerMemoryTools } from '../lib/tools.js'
import { writeCapabilityVersion } from '../lib/capability.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-habits-test-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}
const pathsOf = (root) => runtimePaths(root)
const rawRows = (root) => readJsonl(pathsOf(root).preferencesRawFile)
const derivedRows = (root) => readJsonl(pathsOf(root).preferencesFile)
const usageRows = (root) => {
  const file = path.join(root, 'audit', 'capability-usage.jsonl')
  return fs.existsSync(file) ? readJsonl(file) : []
}
const logger = { info() {}, warn() {}, debug() {} }

/** 注册工具面（宿主 ctx 的最小等价实现，与 knowledge.test.mjs / D-10 同风格）。 */
function toolsOf(root, config = {}, state = new MemoryState(root, logger)) {
  const reg = {}
  const ctx = { tools: { register: (tool) => { reg[tool.name] = tool; return () => {} } }, effect() {} }
  registerMemoryTools(ctx, { root, config, state, logger })
  return { reg, state }
}

// 工具参数表有两种形状：宿主 defineTool 会把它规范化成 JSON Schema
// （{type:'object',properties:{...}}，见 node_modules/@deepseek-ai/dsh-tools），
// 本地兜底桩则原样保留属性表。断言只关心「某个参数在不在、枚举是什么」，两种都认，
// 否则同一个用例会因为仓库有没有 node_modules 而红。
const paramsOf = (tool) => tool?.parameters?.properties ?? tool?.parameters ?? {}

const HABIT_STRUCT = {
  kind: 'habit',
  key: '汇报方式',
  value: '先给结论再给依据；长任务在末尾附证据链，不要复述需求',
  triggers: ['汇报', '结论'],
  scope: 'global',
  pinned: false
}

// ---------------------------------------------------------------------------
await test('H-01 写入 kind=habit：raw 真相行字段齐（kind/key/value/triggers/scope/pinned/createdAt/updatedAt），派生 id 前缀 habit-', () => {
  const root = newRoot('h01')
  const r = correctPreference(root, HABIT_STRUCT)
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'habit', '出参回报 kind')
  assert.ok(String(r.id).startsWith('habit-'), `id 前缀 habit-，实际 ${r.id}`)

  const raw = rawRows(root)
  assert.equal(raw.length, 1)
  const row = raw[0]
  assert.equal(row.kind, 'habit', 'raw 行带 kind')
  assert.equal(row.key, '汇报方式')
  assert.ok(String(row.value).includes('先给结论'))
  assert.deepEqual(row.triggers, ['汇报', '结论'])
  assert.equal(row.scope, 'global')
  assert.equal(typeof row.pinned, 'boolean')
  for (const field of ['at', 'createdAt', 'updatedAt']) assert.ok(row[field], `raw 行带 ${field}`)
  assert.equal(row.source, 'user-correction', 'raw 行带 source')
  assert.deepEqual(row.evidence, [], 'raw 行 evidence 缺省为空数组')

  const der = derivedRows(root)
  assert.equal(der.length, 1)
  assert.equal(der[0].kind, 'habit', '派生行透传 kind')
  assert.equal(der[0].status, 'active')
  assert.ok(der[0].createdAt && der[0].updatedAt, '派生行有 createdAt/updatedAt')
  assert.equal(der[0].id, r.id, '返回值 id 与派生行一致')
})

await test('H-01b memory_correct 工具：kind 白名单透传、出参带 kind、旧调用（不传 kind）仍写偏好', async () => {
  const root = newRoot('h01b')
  const { reg } = toolsOf(root)
  assert.ok(paramsOf(reg.memory_correct).kind, 'parameters 新增 kind')
  assert.deepEqual(paramsOf(reg.memory_correct).kind.enum, ['pref', 'habit'])
  assert.ok(reg.memory_correct.output.schema.properties.kind, '出参 schema 声明 kind（additionalProperties:false 会打回）')

  const habit = await reg.memory_correct.execute({ ...HABIT_STRUCT })
  assert.equal(habit.ok, true)
  assert.equal(habit.kind, 'habit')
  assert.ok(String(habit.id).startsWith('habit-'))

  const pref = await reg.memory_correct.execute({ key: '包管理器', value: 'pnpm' })
  assert.equal(pref.ok, true)
  assert.equal(pref.kind, 'pref', '不传 kind 缺省为偏好（零破坏）')
  assert.ok(String(pref.id).startsWith('pref-'))

  const kinds = derivedRows(root).map((d) => d.kind).sort()
  assert.deepEqual(kinds, ['habit', 'pref'])
})

await test('H-01c 只给 id 也能纠正/删除（F1 回归）：模型从命中行只拿得到 [habit-xxx]；key 与 id 都缺才报错', async () => {
  const root = newRoot('h01c')
  const { reg } = toolsOf(root)
  const habit = await reg.memory_correct.execute({ ...HABIT_STRUCT })
  assert.equal(habit.ok, true)
  assert.ok(String(habit.id).startsWith('habit-'))
  assert.ok(searchMemories(root, '汇报结论').text.includes('### 使用者习惯'), '删除前：习惯段在注入里')

  const before = loadPreferences(root, { kind: 'habit' }).length
  assert.equal(before, 1)

  // 只给 id：不给 key、不给 kind —— 正是模型从检索命中行能拿到的全部信息
  const del = await reg.memory_correct.execute({ action: 'delete', id: habit.id })
  assert.equal(del.ok, true, `只给 id 删除必须成功（此前被「key 必填」挡下）：${JSON.stringify(del)}`)
  assert.equal(del.kind, 'habit', 'kind 从既有行反查（不会当成删偏好）')
  assert.equal(loadPreferences(root, { kind: 'habit' }).length, before - 1, 'active 减一')
  assert.equal(derivedRows(root).find((d) => d.id === habit.id).superseded_by, 'deleted', '墓碑生效')
  assert.equal(searchMemories(root, '汇报结论').text.includes('### 使用者习惯'), false, '删除后不再注入习惯段')

  // 二次只给 id 删除：必须落到库层幂等分支（不能被 raw 指纹去重抢成 duplicate）
  const again = await reg.memory_correct.execute({ action: 'delete', id: habit.id })
  assert.equal(again.ok, true)
  assert.equal(again.idempotent, true, '二次只给 id 删除幂等，不报 duplicate')

  // 同类路径：只给 id 改值不能写出空键行（key 从既有行反查后落回同一个 slot）
  const pref = await reg.memory_correct.execute({ key: '包管理器', value: 'pnpm' })
  const upd = await reg.memory_correct.execute({ id: pref.id, value: 'npm' })
  assert.equal(upd.ok, true)
  const slot = loadPreferences(root, { kind: 'pref' }).filter((r) => r.key === '包管理器')
  assert.equal(slot.length, 1, '同一个 key 只有一条有效行')
  assert.equal(slot[0].value, 'npm', '只给 id 改值落到同一个 key')
  assert.equal(derivedRows(root).some((d) => d.status === 'active' && !d.key), false, '不产生空键行')

  // 既有断言保留：key 与 id 都缺才是真的没目标
  const missing = await reg.memory_correct.execute({ action: 'delete' })
  assert.equal(missing.ok, false)
  assert.match(String(missing.error), /key 必填/)
})

await test('H-02 老数据零迁移：raw 行缺 kind → 派生 kind=pref、id 前缀 pref-（历史 id 公式不变）', () => {
  const root = newRoot('h02')
  // 模拟历史 raw（旧版本写入：无 kind / 无 createdAt）
  const legacy = [
    { at: '2026-01-01T00:00:00.000Z', action: 'set', id: null, key: '包管理器', value: 'pnpm', triggers: ['pnpm'], tags: [], scope: 'global', pinned: false },
    { at: '2026-01-02T00:00:00.000Z', action: 'set', id: null, key: '记忆区位置', value: 'C:/x', triggers: ['记忆'], tags: [], scope: 'global', pinned: false }
  ]
  fs.writeFileSync(pathsOf(root).preferencesRawFile, legacy.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  const der = derivePreferences(pathsOf(root).preferencesRawFile)
  fs.writeFileSync(pathsOf(root).preferencesFile, der.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  assert.equal(der.length, 2)
  assert.ok(der.every((d) => habitOf(d) === 'pref'), '旧行一律按偏好解释')
  assert.ok(der.every((d) => String(d.id).startsWith('pref-')), '旧行 id 仍是 pref- 前缀')
  // 历史 id 公式逐字节不变（外部引用稳定）
  assert.equal(der[0].id, `pref-${(1).toString(36)}-${Math.abs(fnv(legacy[0].key + legacy[0].at)).toString(36).slice(0, 5)}`)
  assert.equal(der[0].source, 'user-correction', '旧行 source 缺省 user-correction')
  assert.equal(loadPreferences(root).length, 2, '缺省 loadPreferences 返回偏好')
  assert.equal(loadPreferences(root, { kind: 'habit' }).length, 0)
})

/** 与 router.js 内部同实现的 FNV-1a（只为断言历史 id 公式未变）。 */
function fnv(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h | 0
}

await test('H-03 跨 kind 隔离：同名 key 的习惯与偏好共存，写习惯不 supersede 偏好（byKey 按 kind 命名空间）', () => {
  const root = newRoot('h03')
  const pref = correctPreference(root, { key: '汇报方式', value: '用中文，简洁', triggers: ['汇报'] })
  assert.equal(pref.ok, true)
  const habit = correctPreference(root, { kind: 'habit', key: '汇报方式', value: '先给结论再给依据', triggers: ['汇报', '结论'] })
  assert.equal(habit.ok, true)
  assert.notEqual(pref.id, habit.id)

  const der = derivedRows(root)
  assert.equal(der.length, 2, '两行都在（没有互相 supersede）')
  const prefRow = der.find((d) => d.id === pref.id)
  const habitRow = der.find((d) => d.id === habit.id)
  assert.equal(prefRow.status, 'active', '偏好仍然 active')
  assert.equal(prefRow.superseded_by, null, '偏好没有被习惯 supersede')
  assert.equal(prefRow.value, '用中文，简洁', '偏好值未被覆盖')
  assert.equal(prefRow.kind, 'pref')
  assert.equal(habitRow.status, 'active')
  assert.equal(habitRow.kind, 'habit')

  // 反向再写同名偏好，也不能吃掉习惯
  correctPreference(root, { key: '汇报方式', value: '改成英文也行' })
  const after = derivedRows(root)
  const habitStill = after.find((d) => d.id === habit.id)
  assert.equal(habitStill.status, 'active', '写同名偏好后习惯仍在')
  assert.equal(habitStill.value, '先给结论再给依据')

  // 漏斗口径：缺省只出偏好、{kind:'habit'} 只出习惯
  assert.equal(loadPreferences(root).filter((p) => p.key === '汇报方式').length, 1)
  assert.equal(loadPreferences(root, { kind: 'habit' }).length, 1)
  assert.equal(loadPreferences(root, { kind: 'all' }).length, 2)
})

await test('H-04 同 kind 同 key 二次写入：旧行 superseded_by 指向新 id（与偏好同规则）', () => {
  const root = newRoot('h04')
  const first = correctPreference(root, HABIT_STRUCT)
  const second = correctPreference(root, { ...HABIT_STRUCT, value: '先给结论；证据链放附录' })
  assert.equal(second.ok, true)
  assert.notEqual(first.id, second.id, '不同 id（不同 raw 行）')
  const der = derivedRows(root)
  assert.equal(der.length, 2)
  assert.equal(der.find((d) => d.id === first.id).status, 'superseded')
  assert.equal(der.find((d) => d.id === first.id).superseded_by, second.id)
  assert.equal(der.find((d) => d.id === second.id).status, 'active')
  // 同 id 原位更新：raw 显式给 id 时不新增行
  const createdBefore = derivedRows(root).find((d) => d.id === second.id).createdAt
  const third = correctPreference(root, { ...HABIT_STRUCT, id: second.id, value: '先给结论' })
  assert.equal(third.id, second.id)
  assert.equal(derivedRows(root).length, 2, '同 id 纠正不产生新行')
  assert.equal(derivedRows(root).find((d) => d.id === second.id).value, '先给结论')
  assert.equal(derivedRows(root).find((d) => d.id === second.id).createdAt, createdBefore, '同 id 纠正保留 createdAt')
  assert.equal(derivedRows(root).find((d) => d.id === second.id).kind, 'habit', 'kind 不因纠正丢失')
})

await test('H-05 memory_search 三态过滤：kind=habit 只出习惯、kind=pref 不含习惯、all 两类都在', async () => {
  const root = newRoot('h05')
  correctPreference(root, HABIT_STRUCT)
  correctPreference(root, { key: '汇报偏好', value: '中文，给结论', triggers: ['汇报', '结论'] })
  const { reg } = toolsOf(root)
  assert.deepEqual(paramsOf(reg.memory_search).kind.enum, ['all', 'pref', 'habit', 'ep', 'cap', 'kn'], 'kind 白名单扩 habit')

  const habits = await reg.memory_search.execute({ query: '汇报结论', kind: 'habit' })
  assert.ok(habits.hits.length >= 1)
  assert.ok(habits.hits.every((h) => h.kind === 'habit'), 'kind=habit 不串味')
  assert.ok(habits.hits.some((h) => String(h.id).startsWith('habit-')))

  const prefs = await reg.memory_search.execute({ query: '汇报结论', kind: 'pref' })
  assert.ok(prefs.hits.length >= 1)
  assert.ok(prefs.hits.every((h) => h.kind === 'pref'), 'kind=pref 不含习惯')

  const all = await reg.memory_search.execute({ query: '汇报结论', kind: 'all' })
  const kinds = new Set(all.hits.map((h) => h.kind))
  assert.ok(kinds.has('habit') && kinds.has('pref'), 'kind=all 两类都可见')

  // 注入文本里两段都在（习惯段在前）
  assert.ok(all.text.includes('### 使用者习惯（意图校准）'))
  assert.ok(all.text.includes('### 偏好（长期有效）'))
})

await test('H-06 memory_read 按 habit id 下钻：kind 回报 habit、内容为 value', async () => {
  const root = newRoot('h06')
  const habit = correctPreference(root, HABIT_STRUCT)
  const direct = readMemory(root, habit.id)
  assert.equal(direct.ok, true)
  assert.equal(direct.kind, 'habit', 'readMemory 不再硬编码 pref')
  assert.equal(direct.title, '汇报方式')
  assert.ok(String(direct.content).includes('先给结论'))
  assert.equal(direct.meta.kind, 'habit')

  const { reg } = toolsOf(root)
  const out = await reg.memory_read.execute({ id: habit.id })
  assert.equal(out.ok, true)
  assert.equal(out.kind, 'habit')
  assert.ok(String(out.content).includes('先给结论'))
})

await test('H-07 注入段：主题召回块里出现「### 使用者习惯（意图校准）」且在偏好段之前，行含 key 与触发词', () => {
  const root = newRoot('h07')
  correctPreference(root, HABIT_STRUCT)
  correctPreference(root, { key: '汇报偏好', value: '中文，给结论', triggers: ['汇报', '结论'] })
  const r = searchMemories(root, '汇报结论')
  const text = r.text
  assert.ok(text.startsWith('## 记忆召回 · dsh-memory-spark'), '块首仍是召回标记头')
  const habitAt = text.indexOf('### 使用者习惯（意图校准）')
  const prefAt = text.indexOf('### 偏好（长期有效）')
  assert.ok(habitAt > 0, '习惯段存在')
  assert.ok(prefAt > habitAt, '习惯段必须在偏好段之前（先校准意图，再读具体偏好）')
  const habitLine = text.split('\n').find((l) => l.includes('汇报方式'))
  assert.ok(habitLine, '习惯行在注入文本里')
  assert.ok(habitLine.includes('trigger: 汇报'), '行内含触发词线索')
  assert.ok(habitLine.includes('先给结论再给依据'), '行内含行为倾向正文')
  assert.ok(/^- \[habit-/.test(habitLine), '行首是 [habit-…] 形式的下钻句柄')
  assert.ok(text.includes('习惯 1 条'), '首行计数含习惯')
  assert.ok(r.hits.some((h) => h.kind === 'habit'), 'hits 里 kind=habit')
  console.log(`    ↳ 注入样例：\n${text.split('\n').slice(0, 5).map((l) => `      ${l}`).join('\n')}`)
})

await test('H-08 无命中习惯 → 整段不输出（零 token，不留空标题）', () => {
  const root = newRoot('h08')
  correctPreference(root, { key: '包管理器', value: 'pnpm', triggers: ['pnpm'] })
  const r = searchMemories(root, 'pnpm')
  assert.ok(r.text.includes('### 偏好（长期有效）'))
  assert.equal(r.text.includes('使用者习惯'), false, '没有习惯就没有这一段')
  assert.equal(r.text.includes('习惯 0 条'), false, '计数也不出现 0 条噪声')
})

await test('H-09 预算：习惯段与偏好段共用 maxChars；预算不足时整段被裁、总字符不越界', () => {
  const root = newRoot('h09')
  for (let i = 0; i < 5; i++) {
    correctPreference(root, { kind: 'habit', key: `习惯${i}`, value: `行为倾向${i}：${'长'.repeat(120)}`, triggers: ['汇报', '结论'] })
  }
  correctPreference(root, { key: '汇报偏好', value: `中文${'长'.repeat(120)}`, triggers: ['汇报', '结论'] })
  const full = searchMemories(root, '汇报结论')
  assert.ok(full.chars <= DEFAULTS.maxChars, `全量也在上限内：${full.chars}`)
  assert.ok(full.text.includes('### 使用者习惯（意图校准）') && full.text.includes('### 偏好（长期有效）'))

  // 收紧预算到"只够放段标题、放不下任何一条完整条目"：
  // 新契约（2026-12-17 召回诚实化，见 test/recall-honesty.test.mjs）——
  // 一条都渲染不出来就整块返回空串：不再留下只有段标题的壳，头部也不再宣称「调用 N 条」。
  const cut = full.text.indexOf('### 使用者习惯（意图校准）') + 40
  const tight = searchMemories(root, '汇报结论', { maxChars: cut })
  assert.ok(tight.chars <= cut, `预算硬边界：${tight.chars} <= ${cut}`)
  assert.equal(tight.hits.length, 0, '放不下任何一条完整条目 → hits 为空')
  assert.equal(tight.text, '', '不留只有标题的壳（既有行为已按诚实化契约更新）')

  // 更小的预算：连段标题都放不下 → 同样整块不输出
  const tiny = searchMemories(root, '汇报结论', { maxChars: 60 })
  assert.equal(tiny.chars, 0, `字符预算：${tiny.chars} <= 60`)
  assert.equal(tiny.text, '', '预算不足时整块不输出')
  assert.equal(tiny.hits.length, 0)
})

await test('H-10 删除墓碑：delete→墓碑 + triggers 清空；二次 delete 幂等（raw 不增行、摘要不变）', () => {
  const root = newRoot('h10')
  const habit = correctPreference(root, HABIT_STRUCT)
  const rawBefore = rawRows(root).length
  const del = correctPreference(root, { kind: 'habit', id: habit.id, action: 'delete' })
  assert.equal(del.ok, true)
  assert.equal(del.kind, 'habit')
  const row = derivedRows(root).find((d) => d.id === habit.id)
  assert.equal(row.status, 'superseded')
  assert.equal(row.superseded_by, 'deleted', '墓碑语义与偏好一致')
  assert.ok(row.deletedAt, '留 deletedAt 可审计')
  assert.deepEqual(row.triggers, [], '墓碑清空 triggers（不再进倒排）')
  assert.equal(loadPreferences(root, { kind: 'habit' }).length, 0)
  const trigs = collectTriggerRows(root).filter((r) => r[2] === habit.id)
  assert.equal(trigs.length, 0, '倒排里没有残留')

  const again = correctPreference(root, { kind: 'habit', id: habit.id, action: 'delete' })
  assert.equal(again.ok, true)
  assert.equal(again.idempotent, true, '二次 delete 幂等')
  assert.equal(rawRows(root).length, rawBefore + 1, '二次 delete 只在第一次追加 raw（第二次直接返回）')
  assert.equal(derivedRows(root).find((d) => d.id === habit.id).deletedAt, row.deletedAt, 'deletedAt 不被二次 delete 覆盖')

  // 只给 id（不给 key、不给 kind）删习惯：kind 从既有行反查，墓碑照常生效
  const other = correctPreference(root, { ...HABIT_STRUCT, key: '命令偏好', value: '用 pwsh' })
  const byId = correctPreference(root, { id: other.id, action: 'delete' })
  assert.equal(byId.ok, true)
  assert.equal(byId.kind, 'habit', '按 id 删时 kind 从既有行反查')
  assert.equal(derivedRows(root).find((d) => d.id === other.id).superseded_by, 'deleted', '按 id 删也能立墓碑')
})

await test('H-11 memory_rebuild 幂等：连跑两次结果字节一致、倒排无残留', async () => {
  const root = newRoot('h11')
  const { reg } = toolsOf(root)
  const kept = correctPreference(root, HABIT_STRUCT)
  const gone = correctPreference(root, { kind: 'habit', key: '临时习惯', value: '随手写的', triggers: ['临时词'] })
  correctPreference(root, { kind: 'habit', id: gone.id, action: 'delete' })

  const r1 = await reg.memory_rebuild.execute({})
  assert.equal(r1.ok, true)
  const prefs1 = fs.readFileSync(pathsOf(root).preferencesFile, 'utf8')
  const trigs1 = fs.readFileSync(pathsOf(root).triggersFile, 'utf8')

  const r2 = await reg.memory_rebuild.execute({})
  assert.equal(r2.ok, true)
  const prefs2 = fs.readFileSync(pathsOf(root).preferencesFile, 'utf8')
  const trigs2 = fs.readFileSync(pathsOf(root).triggersFile, 'utf8')
  assert.equal(prefs2, prefs1, '派生偏好表字节一致（幂等）')
  assert.equal(trigs2, trigs1, 'triggers.tsv 字节一致（幂等）')

  assert.equal(prefs2.includes(gone.id), true, '墓碑行仍在派生表里（可审计）')
  assert.equal(trigs2.includes(gone.id), false, '倒排里没有墓碑残留')
  assert.ok(trigs2.includes(kept.id), '存活习惯的 trigger 在倒排里')
  const der = JSON.parse(`[${prefs2.trim().split('\n').join(',')}]`)
  const ids = der.map((d) => d.id)
  assert.equal(new Set(ids).size, ids.length, '派生表 id 唯一')
  assert.ok(der.filter((d) => d.kind === 'habit').length === 2, '两条习惯行（一条墓碑）')
})

await test('H-12 loadHabits 概览：{active,deleted,lastAt,items}，不进 counts 口径', () => {
  const root = newRoot('h12')
  assert.deepEqual(pick(loadHabits(root)), { active: 0, deleted: 0, lastAt: null }, '空区全零')
  const a = correctPreference(root, HABIT_STRUCT)
  correctPreference(root, { kind: 'habit', key: '命令偏好', value: '用 pwsh 不用 bash', triggers: ['pwsh', 'bash'] })
  correctPreference(root, { kind: 'habit', key: '临时', value: 'x', triggers: ['临时词'] })
  correctPreference(root, { kind: 'habit', key: '临时', action: 'delete', value: 'x' })
  const snap = loadHabits(root)
  assert.equal(snap.active, 2, '两条 active 习惯')
  assert.equal(snap.deleted, 1, '一条墓碑')
  assert.equal(snap.total, 3, '派生表里共三条习惯行')
  assert.ok(snap.lastAt, 'lastAt 有值')
  assert.equal(snap.items.length, 2)
  assert.ok(snap.items.some((i) => i.id === a.id && i.key === '汇报方式' && i.triggers.includes('汇报')))
  assert.ok(snap.items.every((i) => !String(i.key).includes('临时')), '墓碑不进 items')
  // 偏好不进习惯概览
  correctPreference(root, { key: '包管理器', value: 'pnpm' })
  assert.equal(loadHabits(root).total, 3, '偏好不算习惯')
})
function pick(habits) {
  return { active: habits.active, deleted: habits.deleted, lastAt: habits.lastAt }
}

await test('H-13 召回记账：命中能力记 source=recall（带 sessionId，同会话第二次 weight=0.2）；无会话上下文不记', () => {
  const root = newRoot('h13')
  makeCapability(root)
  const before = usageRows(root).length
  assert.equal(before, 0)

  // 没有会话上下文（http /search、createMemoryCore 这类浏览型调用）→ 不记账
  const browse = searchMemories(root, '记账能力')
  assert.ok(browse.hits.some((h) => h.kind === 'cap'), '浏览型调用也命中能力')
  assert.equal(usageRows(root).length, 0, '浏览型调用不产生 recall 记账')

  // 带会话上下文（index.js 的 pre-step 包裹层）→ 每次注入记一行，同会话第二次折 0.2
  const first = withReuseSession('sess-recall-1', () => searchMemories(root, '记账能力'))
  assert.ok(first.hits.some((h) => h.kind === 'cap'))
  const rows1 = usageRows(root)
  assert.equal(rows1.length, 1, '一次注入记一行')
  assert.equal(rows1[0].source, 'recall')
  assert.equal(rows1[0].sessionId, 'sess-recall-1', '必须带 sessionId（否则节省数字虚高）')
  assert.equal(rows1[0].weight, 1)
  assert.equal(rows1[0].section, 'capabilities')
  assert.ok(rows1[0].loadedTokens > 0)

  // v3.11 F4：同一个问题在同一会话里重复注入会被吸收（不再烧 token），因此也不产生记账事件
  const again = withReuseSession('sess-recall-1', () => searchMemories(root, '记账能力'))
  assert.equal(again.deduped, true, '同区同会话同一问题 → 去重')
  assert.equal(again.hits.length, 0, '去重时不能再注入一遍')
  assert.equal(again.text, '')
  assert.equal(usageRows(root).length, 1, '被去重的一次不记账（没有真的注入）')

  // 换了问题（命中集合不同）→ 照常注入，同会话同能力才折 0.2（D-03）
  withReuseSession('sess-recall-1', () => searchMemories(root, '记账 脚本'))
  const rows2 = usageRows(root)
  assert.equal(rows2.length, 2, '不同注入事件各行一行（事件级记账）')
  assert.equal(rows2[1].weight, 0.2, '同会话同能力第二次权重 0.2（D-03）')
  assert.ok(rows2[1].savedTokens < rows1[0].savedTokens)

  // 换会话 → 重新按全额记
  withReuseSession('sess-recall-2', () => searchMemories(root, '记账能力'))
  const rows3 = usageRows(root)
  assert.equal(rows3.length, 3)
  assert.equal(rows3[2].sessionId, 'sess-recall-2')
  assert.equal(rows3[2].weight, 1, '新会话重新按首次计')
})

await test('H-14 memory_search 命中能力记 source=search（携带会话），且不额外产生 recall 行', async () => {
  const root = newRoot('h14')
  makeCapability(root)
  const { reg, state } = toolsOf(root)
  state.noteSession('sess-search-1')   // 模拟"本进程最近处理过该会话"
  assert.equal(state.currentSessionId(), 'sess-search-1')

  const out = await reg.memory_search.execute({ query: '记账能力' })
  assert.ok(out.hits.some((h) => h.kind === 'cap'), '检索命中能力')
  const rows = usageRows(root)
  assert.equal(rows.length, 1, '一次检索只记一行（同一事件不重复记账）')
  assert.equal(rows[0].source, 'search')
  assert.equal(rows[0].sessionId, 'sess-search-1')
  assert.equal(rows[0].section, 'capabilities')
  assert.equal(rows.filter((r) => r.source === 'recall').length, 0, '工具路径不产生 recall 行')

  // 过滤掉能力（kind=pref）时，不应该记任何"看见能力"的行
  const before = usageRows(root).length
  await reg.memory_search.execute({ query: '记账能力', kind: 'pref' })
  assert.equal(usageRows(root).length, before, '没把能力返回给模型就不算复用')
})

await test('H-15 触发词倒排：习惯与偏好共用一张表但第二列各写 kind（不串味）', () => {
  const root = newRoot('h15')
  const habit = correctPreference(root, HABIT_STRUCT)
  const pref = correctPreference(root, { key: '汇报偏好', value: '中文', triggers: ['汇报', '结论'] })
  const rows = collectTriggerRows(root)
  const habitRows = rows.filter((r) => r[2] === habit.id)
  const prefRows = rows.filter((r) => r[2] === pref.id)
  assert.ok(habitRows.length > 0 && prefRows.length > 0)
  assert.ok(habitRows.every((r) => r[1] === 'habit'), '习惯行第二列是 habit')
  assert.ok(prefRows.every((r) => r[1] === 'pref'), '偏好行第二列是 pref')
  assert.equal(habitRows[0][0], '汇报', 'trigger 小写归一')
})

// ---------------------------------------------------------------------------
// t10 / t15：未命中口径与 pinned 语义
// 旧缺陷：必注偏好跳过阈值无条件进 hits（`if (!scored.matched && !pref.pinned) continue`），
//   于是旧判定 `!result.hits.length` 恒假 → 面板「未命中」永远是 0；
//   且每一轮都无条件注入同一条 pinned = 固定税。
// 新口径（v3.11 F4，config.recall.pinnedOnHit 默认 true）：
//   pinned 只影响「命中后的排序与不淘汰」，不影响「是否命中」。
//   → 零相关 + 必注 = 普通 miss（hits 为空、pinnedOnly 不出现、注入里没有召回块）；
//   → 必注真命中但没有其它命中 = miss(pinnedOnly) 且该条照常注入（pinnedOnly 这个观测保留）；
//   → pinnedOnHit=false 时回到 v3.10「每轮必注」老行为（向后兼容）。
// ---------------------------------------------------------------------------

/** pre-step 决策的最小等价形状（与 selftest 的 V1/V2 同构）。 */
const userDecision = (text) => ({
  kind: 'enter',
  messages: [{ role: 'user', content: [{ type: 'text', text }] }]
})

/** t6 context 通道用的最小 session 形状（lastUserIntent 只读 snapshotEvents）。 */
const fakeSession = (id, messageId, text) => ({
  id,
  sessionId: id,
  snapshotEvents: () => [{
    type: 'user/message',
    seq: 1,
    data: { id: messageId, source: { kind: 'user' }, content: [{ type: 'text', text }] }
  }]
})

await test('T10-1 零相关 + 必注偏好 → hits 为空、记普通 miss（无 pinnedOnly）、不注入召回', async () => {
  const root = newRoot('t10-pinned')
  correctPreference(root, {
    key: '知识参数集维护',
    value: '维护参数集时按季度复盘',
    triggers: ['参数集'],
    pinned: true
  })

  // 新语义的证据：pinned 也要真命中才进 hits（问题与偏好零相关）
  const probe = searchMemories(root, '今天北京天气怎么样')
  assert.equal(probe.hits.length, 0, 'pinned 不再无条件进 hits（pinnedOnHit 默认 true）')
  assert.equal(probe.text, '', '没命中就没有召回块')
  assert.equal(substantiveHits(probe.hits).length, 0)

  // 反向兼容：显式关掉 pinnedOnHit 才回到老行为
  const legacy = searchMemories(root, '今天北京天气怎么样', { pinnedOnHit: false })
  assert.equal(legacy.hits.length, 1, 'pinnedOnHit=false 时仍无条件注入（v3.10 语义）')
  assert.equal(legacy.hits[0].pinned, true)

  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: {}, state, logger })
  const out = await handler({ turn: 1, step: 1, agent: { id: 'sess-t10-pinned' } },
    async () => userDecision('今天北京天气怎么样'))

  const miss = state.missLog.filter((m) => m.sessionId === 'sess-t10-pinned')
  assert.equal(miss.length, 1, '记一条 miss')
  assert.equal(miss[0].pinnedOnly, undefined, '零相关不再标 pinnedOnly（它就是普通未命中）')
  assert.equal(state.recallLog.length, 0, '不记 recall')

  const calls = readCalls(root)
  const missRows = calls.filter((r) => r.kind === 'miss' && r.sessionId === 'sess-t10-pinned')
  assert.equal(missRows.length, 1, '审计落一行 miss')
  assert.equal(missRows[0].pinnedOnly, undefined, '审计行是普通 miss（零相关不标 pinnedOnly）')
  assert.equal(calls.filter((r) => r.kind === 'recall').length, 0, '审计无 recall 行')

  // v4 ②：零相关不注入召回段，但仍携带「使用者侧写常驻摘要」（走同一召回块标记；用户原文逐字不变）
  const text = out.messages?.[0]?.content?.[0]?.text || ''
  assert.ok(text.startsWith('<!-- dsh-memory-spark:recall -->'), 'v4 ②：摘要仍以召回标记开头')
  assert.ok(text.includes('### 使用者侧写'), 'v4 ②：零相关时仍携常驻侧写摘要')
  assert.ok(!text.includes('## 记忆召回'), '零相关不注入召回段')
  assert.equal(out.messages?.[0]?.content?.[1]?.text, '今天北京天气怎么样', '用户原文逐字不变')
})

await test('T10-5 必注真命中但无其它命中 → pinnedOnly 仍成立、且该条照常注入', async () => {
  const root = newRoot('t10-pinned-hit')
  correctPreference(root, {
    key: '知识参数集维护',
    value: '维护参数集时按季度复盘',
    triggers: ['参数集'],
    pinned: true
  })

  const probe = searchMemories(root, '参数集怎么维护')
  assert.equal(probe.hits.length, 1, '真命中才进 hits')
  assert.equal(probe.hits[0].pinned, true)
  assert.equal(substantiveHits(probe.hits).length, 0, '仍不算「除必注外的命中」')

  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: {}, state, logger })
  const out = await handler({ turn: 1, step: 1, agent: { id: 'sess-t10-pinned-hit' } },
    async () => userDecision('参数集怎么维护'))

  const miss = state.missLog.filter((m) => m.sessionId === 'sess-t10-pinned-hit')
  assert.equal(miss.length, 1, 'pinnedOnly 仍记 miss')
  assert.equal(miss[0].pinnedOnly, true, 'miss 带 pinnedOnly（这个概念保留，只是不再由零相关触发）')
  assert.equal(state.recallLog.length, 0, '不记 recall（除必注外无命中）')

  const calls = readCalls(root).filter((r) => r.kind === 'miss' && r.sessionId === 'sess-t10-pinned-hit')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].pinnedOnly, true, '审计行同样带 pinnedOnly')

  const text = out.messages?.[0]?.content?.[0]?.text || ''
  assert.ok(text.includes('<!-- dsh-memory-spark:recall -->'), '命中的必注条目照常注入')
  assert.ok(text.includes('知识参数集维护'), '注入里含该条')
})

await test('T10-2 有任一非必注命中 → 记 recall、不记 miss（必注共存时亦然）', async () => {
  const root = newRoot('t10-real')
  correctPreference(root, { key: '知识参数集维护', value: '维护参数集时按季度复盘', triggers: ['参数集'], pinned: true })
  correctPreference(root, { key: '包管理器', value: '只用 pnpm，禁止 npm/yarn', triggers: ['pnpm', '安装依赖'] })

  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: {}, state, logger })
  const out = await handler({ turn: 1, step: 1, agent: { id: 'sess-t10-real' } },
    async () => userDecision('用 pnpm 安装依赖报错了'))

  assert.equal(state.missLog.length, 0, '有真实命中 → 不算未命中')
  assert.equal(state.recallLog.length, 1, '记一次召回')
  assert.ok(state.recallLog[0].hits.length >= 1)
  const text = out.messages?.[0]?.content?.[0]?.text || ''
  assert.ok(text.includes('<!-- dsh-memory-spark:recall -->'), '照旧注入')
})

await test('T10-3 无必注且零命中 → 仍记 miss，且不带 pinnedOnly（向后兼容）', async () => {
  const root = newRoot('t10-nohit')
  correctPreference(root, { key: '包管理器', value: '只用 pnpm', triggers: ['pnpm'] })

  const state = new MemoryState(root, logger)
  const handler = createPreStepHandler({ root, config: {}, state, logger })
  await handler({ turn: 1, step: 1, agent: { id: 'sess-t10-nohit' } },
    async () => userDecision('今天北京天气怎么样'))

  const miss = state.missLog.filter((m) => m.sessionId === 'sess-t10-nohit')
  assert.equal(miss.length, 1, '零命中仍记 miss（同现状）')
  assert.equal(miss[0].pinnedOnly, undefined, '零命中不是 pinnedOnly')
  assert.equal(state.recallLog.length, 0)
  const rows = readCalls(root).filter((r) => r.kind === 'miss')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].pinnedOnly, undefined, '老口径审计行不带该字段')
})

await test('T10-4 t6 context 通道同口径：零相关 + 必注 → 普通 miss、不注入', async () => {
  const root = newRoot('t10-ctx')
  correctPreference(root, { key: '知识参数集维护', value: '维护参数集时按季度复盘', triggers: ['参数集'], pinned: true })

  const state = new MemoryState(root, logger)
  const contributor = createRecallContext({ root, config: {}, state, logger })
  const text = contributor.text({ session: fakeSession('sess-t10-ctx', 'm1', '今天北京天气怎么样') })

  assert.equal(typeof text, 'string')
  assert.equal(state.recallLog.length, 0, '不记 recall')
  const miss = state.missLog.filter((m) => m.sessionId === 'sess-t10-ctx')
  assert.equal(miss.length, 1, '记 miss')
  assert.equal(miss[0].pinnedOnly, undefined, '同口径：零相关是普通 miss')
  // v4 ②：零相关不注入召回段，但仍携带「使用者侧写常驻摘要」（两条通道口径一致）
  assert.ok(text.startsWith('<!-- dsh-memory-spark:recall -->'), 'v4 ②：摘要仍以召回标记开头')
  assert.ok(text.includes('### 使用者侧写'), 'v4 ②：零相关时仍携常驻侧写摘要')
  assert.ok(!text.includes('## 记忆召回'), '零相关不注入召回段（两条通道口径一致）')
})

/** 造一条可被 '记账能力' 命中的能力（title bigram 命中 2 个 → score 4 ≥ thresholdCap 2）。 */
function makeCapability(root) {
  const res = writeCapabilityVersion(root, {
    name: '记账能力',
    description: '重复劳动打包成脚本，省掉重建成本',
    triggers: ['记账', '节省'],
    howToUse: 'memory_read id=<cap> script=<name>',
    confidence: 'explicit',
    sourceSessions: ['sess-cap'],
    generator: { kind: 'explicit' },
    scripts: [{ name: 'reuse.js', content: 'console.log("reuse")\n'.repeat(20) }]
  })
  assert.equal(res.ok, true, `造能力失败：${JSON.stringify(res)}`)
  return res.id
}

await test('T15-1 并发扇出：同会话同一问题连发 4 次只注入一次，其余全部 deduped、只记一次复用', () => {
  const root = newRoot('t15-fanout')
  makeCapability(root)

  // 模拟子代理扇出：同一个 turn 内同一 id 集被反复请求（v3.11 F4 之前是 4 份相同召回块）
  const outs = withReuseSession('sess-fanout-1', () =>
    [0, 1, 2, 3].map(() => searchMemories(root, '记账能力')))

  const injected = outs.filter((o) => typeof o.text === 'string' && o.text.length > 0)
  assert.equal(injected.length, 1, '扇出 4 次只真正注入 1 次')
  for (const o of outs.slice(1)) {
    assert.equal(o.deduped, true, '重复的都在 TTL 窗口内被吸收')
    assert.equal(o.hits.length, 0, '被吸收的不返回 hits（否则调用方仍会拼一遍）')
  }
  assert.equal(usageRows(root).length, 1, '被吸收的 3 次不记账（没真的注入）')

  // TTL 之外（显式 reset 模拟窗口过期）→ 允许再次注入
  withReuseSession('sess-fanout-1', () => recallDedupeReset('sess-fanout-1'))
  const later = withReuseSession('sess-fanout-1', () => searchMemories(root, '记账能力'))
  assert.ok(later.text.length > 0, '窗口过期后重新注入')
  assert.equal(usageRows(root).length, 2)
})

await test('T15-2 触发词索引去重：同一 id 的重复/等价 trigger 只留一份，宽泛词不进倒排', () => {
  const root = newRoot('t15-trig')
  const pref = correctPreference(root, {
    key: '包管理器',
    value: '只用 pnpm，禁止 npm/yarn',
    // 内联重复（大小写/首尾空格）+ 宽泛词（『记忆』在 BROAD_TRIGGERS 里）
    triggers: ['pnpm', 'PNPM', ' pnpm ', '记忆', '包管理器']
  })

  const rows = collectTriggerRows(root).filter((r) => r[2] === pref.id)
  const keys = rows.map((r) => r[0])
  assert.deepEqual(keys, [...new Set(keys)], '同一 id 下没有重复键')
  assert.equal(keys.length, 2, `等价 trigger 收敛成 2 条，实际 ${JSON.stringify(keys)}`)
  assert.ok(keys.includes('pnpm'), '归一化后的小写 pnpm 保留')
  assert.ok(keys.includes('包管理器'), '正常触发词照常保留')
  assert.ok(!keys.includes('记忆'), '宽泛词不入倒排（否则几乎每条消息都命中）')

  // 不同 id 的相同触发词各自保留（去重只在 id 维度内收敛，不做跨 id 合并）
  const other = correctPreference(root, { key: 'pnpm 用法', value: '用 pnpm 装依赖', triggers: ['pnpm'] })
  const otherKeys = collectTriggerRows(root).filter((r) => r[2] === other.id).map((r) => r[0])
  assert.deepEqual(otherKeys, ['pnpm'], '另一个 id 的 pnpm 不被前一条吞掉')
})

// ---------------------------------------------------------------------------
const failed = results.filter(([s]) => s === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  ← ${r[2]}` : ''}`)
console.log(`\nhabits: ${passed}/${results.length} passed`)
fs.rmSync(TMP, { recursive: true, force: true })
if (failed.length) process.exit(1)

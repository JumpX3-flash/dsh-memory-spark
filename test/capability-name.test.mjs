// t54 可读技能名 + 改名迁移（lib/cap-name.js / renameCapability）回归测试
// 运行：node test/capability-name.test.mjs（Windows 用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout } from '../lib/fs.js'
import { readJsonl } from '../lib/fs.js'
import { refineCapabilityName, validateCapabilityName, generalizeTaskName, preferredCapabilityName } from '../lib/cap-name.js'
import { summarizeCapability } from '../lib/capability-extract.js'
import { writeCapabilityVersion, renameCapability, loadCapabilities, readLatestComplete, capabilityId } from '../lib/capability.js'
import { recordCapabilityReuse, readUsage } from '../lib/usage.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const NOOP = { info() {}, warn() {}, error() {}, log() {} }
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-capname-'))
function newRoot(tag) {
  const dir = path.join(TMP, tag)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

await test('validateCapabilityName：可读任务名通过，泛化/口语/过短被拒', () => {
  for (const good of ['生成公司内部新闻稿Word文档', '清理低质技能并压缩记忆记录', '检查并生成公文格式证明文件']) {
    assert.equal(validateCapabilityName(good).ok, true, `应接受：${good}`)
  }
  for (const bad of ['生成文档', '测试', '未命名技能', '未命名会话', '帮我做个事', '这是一个非常非常非常非常非常非常非常非常长的名字超过二十四个字']) {
    const v = validateCapabilityName(bad)
    assert.equal(v.ok, false, `应拒绝：${bad}`)
    assert.ok(v.reason, '拒绝时要给出原因')
  }
})

// v3.16：用户指着技能列表说「第7章这种字眼很泛用吗，不同文本第7章内容一样吗」——
// 名字里带文档内具体位置（第X章/表6-1/图3）与「改为…」请求尾巴的一律不可读，必须压成可复用任务名。
await test('validateCapabilityName：引号/列表序号/文档位置/「改为…」整句被拒', () => {
  const bad = [
    '“调整：1、将第七章节的所有表格标识编号改为表',
    '1、整理测试用例',
    '调整第3章格式',
    '把表6-1改成宋体五号',
    '调整：将表格编号改为对应编号'
  ]
  for (const name of bad) {
    const v = validateCapabilityName(name)
    assert.equal(v.ok, false, `应拒绝：${name}`)
    assert.ok(v.reason, `拒绝要说明原因：${name}`)
  }
  assert.equal(validateCapabilityName('调整表格编号').ok, true, '泛化后的任务名应通过')
})

await test('generalizeTaskName：整句请求压成「动作+对象」，剥掉引号/序号/文档位置/请求尾巴', () => {
  const cases = [
    ['" 调整：1、将第七章节的所有表格标识编号改为表', '调整表格标识编号'],
    ['调整：1、将第七章的所有表格标识编号改为表6-1测试用例编号对应编号；2、全文所有题注黑体五号加粗', '调整表格标识编号'],
    ['请帮我生成一个公司内部新闻稿 Word 文档，要求正式。', '生成公司内部新闻稿Word文档']
  ]
  for (const [input, want] of cases) {
    assert.equal(generalizeTaskName(input), want, `输入：${input}`)
  }
  // 「把第3章的表2改成宋体五号」剥完只剩「宋体五号」这种**值**，不是任务名——宁可不给名。
  assert.equal(generalizeTaskName('把第3章的表2改成宋体五号'), '')
  assert.equal(generalizeTaskName('未命名会话'), '')
  assert.equal(generalizeTaskName(''), '')
})

await test('preferredCapabilityName：存量脏名先剥壳，推不出新名也不把原话端给用户', () => {
  const dirty = '“调整：1、将第七章节的所有表格标识编号改为表'
  const repaired = preferredCapabilityName(dirty, [])
  assert.equal(validateCapabilityName(repaired).ok, true, `修复后应可读：${repaired}`)
  assert.ok(!/第[一二三四五六七八九十\d]+\s*章/.test(repaired), '不得留下章节位置')
  assert.equal(preferredCapabilityName('生成公司内部新闻稿Word文档', []), '生成公司内部新闻稿Word文档')
})

await test('refineCapabilityName：用途注释 → 任务名（支持「用途：」标签与单行 docstring）', () => {
  const purpose = refineCapabilityName([{ name: 'summarize.py', content: '# 用途：汇总会议记录并生成周报\nprint(1)' }], '', '')
  assert.equal(purpose, '汇总会议记录并生成周报')
  const doc = refineCapabilityName([{ name: 'dump_docx.py', content: '"""汇总各部门数据生成月度经营分析报告"""\nprint(1)' }], '', '')
  assert.equal(doc, '汇总各部门数据生成月度经营分析报告')
})

await test('refineCapabilityName：无用途注释时用用户需求生成可读任务名', () => {
  const prose = refineCapabilityName(
    [{ name: 'build_weekly.py', content: 'import os\nprint(1)' }],
    '<',
    '请帮我生成一个公司内部新闻稿 Word 文档，要求正式。'
  )
  assert.equal(prose, '生成公司内部新闻稿Word文档')
  const label = refineCapabilityName([{ name: 'printer_check.py', content: 'print(1)' }], '', '帮我检查打印机为什么连不上')
  assert.equal(label, '打印机检查')
})

await test('refineCapabilityName：推不出可读名返回空串（调用方落占位「未命名技能」）', () => {
  const none = refineCapabilityName([{ name: 'x.py', content: 'print(1)' }], 'The user changed the approval policy from ask to never', 'The user changed the approval policy')
  assert.equal(none, '')
})

await test('summarizeCapability：从需求生成任务名，描述仍是 需求：… 证据', () => {
  const out = summarizeCapability({
    group: { scripts: [{ origin: { path: 'C:\\work\\build_weekly.py' }, content: 'import os\nprint(1)' }] },
    features: { userTexts: ['请帮我生成一个公司内部新闻稿 Word 文档，要求正式。'], assistantTexts: [], toolNames: [], turns: 1 },
    title: '<',
    sessionId: 's-test'
  })
  assert.equal(out.name, '生成公司内部新闻稿Word文档')
  assert.match(out.description, /^需求：请帮我生成/)
  assert.ok(out.howToUse.includes('python build_weekly.py'))
  const junk = summarizeCapability({
    group: { scripts: [{ origin: { path: 'C:\\work\\x.py' }, content: 'print(1)' }] },
    features: { userTexts: ['The user changed the approval policy from ask to never'], assistantTexts: [], toolNames: [], turns: 2 },
    title: '',
    sessionId: 's-test'
  })
  assert.equal(junk.name, '未命名技能')
})

await test('renameCapability：新 id 目录 + 索引更新 + 复用账本迁到新 id', () => {
  const root = newRoot('rename')
  const oldName = '生成新闻简报'
  const newName = '生成公司内部新闻稿Word文档'
  const seeded = writeCapabilityVersion(root, {
    name: oldName,
    description: '需求：整理并输出公司新闻简报',
    triggers: ['新闻', '简报'],
    howToUse: 'node render.mjs',
    scripts: [{ name: 'render.mjs', content: '// 渲染新闻简报\nconsole.log(1)\n' }]
  }, { logger: NOOP, reason: 'test' })
  assert.equal(seeded.ok, true)
  const oldId = capabilityId(oldName)
  assert.equal(seeded.id, oldId)
  const ev = recordCapabilityReuse(root, { capId: oldId, loadedChars: 200, source: 'recall', sessionId: 's1' })
  assert.ok(ev, '记账应成功')
  const before = readUsage(root)
  assert.equal(before.events, 1)
  assert.ok(before.savedTokens > 0)

  const bad = renameCapability(root, oldId, '帮我做个事', { logger: NOOP })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'E_NAME_UNREADABLE')
  assert.equal(loadCapabilities(root).length, 1)

  const res = renameCapability(root, oldId, newName, { logger: NOOP })
  assert.equal(res.ok, true)
  assert.equal(res.id, capabilityId(newName))
  assert.equal(res.oldId, oldId)
  assert.notEqual(res.id, oldId)
  const caps = loadCapabilities(root)
  assert.equal(caps.length, 1)
  assert.equal(caps[0].id, res.id)
  assert.equal(caps[0].name, newName)
  assert.equal(fs.existsSync(path.join(root, 'capabilities', res.id)), true)
  assert.equal(fs.existsSync(path.join(root, 'capabilities', oldId)), false)
  assert.equal(readLatestComplete(root, res.id).record.name, newName)

  const rows = readJsonl(path.join(root, 'audit', 'capability-usage.jsonl'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].capId, res.id)
  const after = readUsage(root)
  assert.equal(after.reuses, 1)
  assert.equal(after.savedTokens, before.savedTokens)
  assert.equal(after.orphanRows, 0)
  assert.equal(after.byCap[0].capId, res.id)

  const again = renameCapability(root, res.id, newName, { logger: NOOP })
  assert.equal(again.ok, true)
  assert.equal(again.unchanged, true)
  assert.equal(again.id, res.id)
  assert.equal(loadCapabilities(root).length, 1)
})

await test('renameCapability：重名/不存在被拒', () => {
  const root = newRoot('rename-dup')
  const a = writeCapabilityVersion(root, { name: '生成公司内部新闻稿Word文档', description: '需求：甲', triggers: ['新闻'], howToUse: 'node a.js', scripts: [{ name: 'a.js', content: 'console.log(1)\n' }] }, { logger: NOOP, reason: 'test' })
  const b = writeCapabilityVersion(root, { name: '生成月度经营分析报告', description: '需求：乙', triggers: ['报告'], howToUse: 'node b.js', scripts: [{ name: 'b.js', content: 'console.log(2)\n' }] }, { logger: NOOP, reason: 'test' })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  const dup = renameCapability(root, b.id, '生成公司内部新闻稿Word文档', { logger: NOOP })
  assert.equal(dup.ok, false)
  assert.equal(dup.code, 'E_NAME_EXISTS')
  assert.equal(loadCapabilities(root).length, 2)
  assert.equal(readLatestComplete(root, b.id).record.name, '生成月度经营分析报告')
  const missing = renameCapability(root, 'cap-doesnotexist', '生成可读的任务名', { logger: NOOP })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'E_NOT_FOUND')
})

for (const [status, name, err] of results) {
  console.log(`${status}  ${name}${err ? `  —  ${err}` : ''}`)
}
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exitCode = 1

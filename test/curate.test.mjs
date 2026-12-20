// dsh-memory-spark t27 存量整理（lib/curate.js）自测
// 运行：node test/curate.test.mjs（Windows 用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic, readJsonl } from '../lib/fs.js'
import { curateStore, isJunkCapabilityName } from '../lib/curate.js'
import { writeCapabilityVersion, readLatestComplete, capabilityId } from '../lib/capability.js'
import { rebuildCapabilityTriggers } from '../lib/capability-extract.js'
import { cleanTitle, looksPolluted, sanitizeTriggers, classifyDoc } from '../lib/classify.js'
import { registerMemoryTools } from '../lib/tools.js'
import { MemoryState } from '../lib/state.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-curate-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

function seedEpisode(root, row) {
  writeJsonlAtomic(runtimePaths(root).manifestFile, [{ ...row }])
}

function junkCap(root, name, scripts, { description = '', id } = {}) {
  return writeCapabilityVersion(root, {
    id,
    name,
    description,
    triggers: ['the', 'ap…', 'read', '比正'],
    howToUse: 'node x.mjs',
    scripts: scripts.map((s, i) => ({ name: s, content: `// ${s}\nconsole.log(${i})\n` }))
  })
}

await test('cleanTitle/looksPolluted：注入召回块不算标题', () => {
  assert.equal(looksPolluted('## 记忆召回 · dsh-memory-spark 命中 3 条'), true)
  assert.equal(looksPolluted('<!-- dsh-memory-spark:recall -->'), true)
  assert.equal(looksPolluted('整理参考文件夹里的图片'), false)
  assert.equal(cleanTitle('## 记忆召回 · dsh-memory-spark'), '记忆召回 · dsh-memory-spark')
  assert.equal(cleanTitle('@"会议日程_FAT Part B（公开） 2.pdf" 根据这个写一篇'), '会议日程_FAT Part B（公开） 2.pdf 根据这个写一篇')
  assert.equal(cleanTitle('@xx卫星项目地面系统非交付证明.docx 把这个'), 'xx卫星项目地面系统非交付证明.docx 把这个')
})

await test('cleanTitle/looksPolluted：整段粘贴的工具报表快照不算标题', () => {
  // 真实脏数据：草稿标题落成 memory_search 的输出行
  assert.equal(cleanTitle('命中 10 条（词法 trigger/title/tag）'), '')
  assert.equal(looksPolluted('命中 10 条（词法 trigger/title/tag）'), true)
  assert.equal(cleanTitle('| 检查 | 结果 |'), '')
  // 真人带请求语气的句子必须放行，别被报表规则误杀
  assert.equal(cleanTitle('共 3 个问题要改，先从标题开始') !== '', true)
  assert.equal(looksPolluted('共 3 个问题要改，先从标题开始'), false)
})

await test('rebuildCapabilityTriggers：丢旧口径碎片，留名字/脚本/领域词', () => {
  const out = rebuildCapabilityTriggers({ name: '检查打印机', description: '需求：帮我看看打印机能不能连上', scriptNames: ['check_printer.ps1'] })
  assert.ok(out.triggers.includes('检查打印机'))
  assert.ok(out.triggers.includes('check_printer.ps1'))
  assert.ok(!out.triggers.includes('the'), 'the 不该出现')
  assert.ok(!out.triggers.some((t) => /[.…]$/.test(t)), '不该留截断碎片')
  assert.ok(out.domains.length >= 1)
})

await test('isJunkCapabilityName：路径/散文/超长算垃圾名', () => {
  assert.equal(isJunkCapabilityName('@C:\\Users\\x\\a.docx 把这个表格…'), true)
  assert.equal(isJunkCapabilityName('请为我安装当前惠普打印机的所有驱动程序，当前打印机的型号为color laserjet ent'), true)
  assert.equal(isJunkCapabilityName('检查打印机'), false)
  assert.equal(isJunkCapabilityName('扫描'), false)
  // 开发脚手架名（存量库里真实存在）读着像任务，其实是测试脚本，算垃圾名
  assert.equal(isJunkCapabilityName('安全加固回归、临时探针'), true)
  assert.equal(isJunkCapabilityName('检索层基准 · 一键跑、灌水曲线'), true)
  assert.equal(isJunkCapabilityName('未命名技能'), true)
  // 判据是"拼包"形状而不是词汇：一句话的「动词+对象」任务名即使含"探针"也合法，
  // 否则改名后的名字会被自己再判成垃圾（curate 每次跑都改名）
  assert.equal(isJunkCapabilityName('校验记忆隐私并生成标签探针'), false)
  assert.equal(isJunkCapabilityName('生成记忆探针并灌水记录'), false)
})

await test('curate：episode 标题/分类/triggers 被重算，派生索引同步', async () => {
  const root = newRoot('ep')
  seedEpisode(root, {
    id: 'ep-curate1',
    title: '<',
    summary: '需求：<!-- dsh-memory-spark:recall --> ## 记忆召回 · dsh-memory-spark 命中 3 条；结果：整理插件；工具：plugin_manager/pwsh；轮次：1',
    triggers: ['read', 'the', '比正', '插件'],
    domains: [],
    bucket: ['unclassified'],
    tags: ['archived', 'unclassified']
  })
  const report = curateStore(root)
  assert.equal(report.episodes.total, 1)
  const [row] = readJsonl(runtimePaths(root).manifestFile)
  assert.equal(row.title, '未命名会话', '注入块不能当标题')
  assert.deepEqual(row.domains, ['memory'])
  assert.deepEqual(row.bucket, ['memory'])
  assert.ok(row.tags.includes('memory'))
  assert.ok(!row.triggers.includes('read'), '工具名要滤掉')
  assert.ok(!row.triggers.includes('the'))
  assert.equal(row.curatorVersion, 1)
  assert.ok(report.indexes)
  // 回归：index/episodes.jsonl 必须跟着 manifest 一起刷新，否则整理结果进不了召回
  const [indexRow] = readJsonl(runtimePaths(root).indexFile)
  assert.equal(indexRow.title, '未命名会话', '派生索引标题必须与 manifest 一致')
  assert.deepEqual(indexRow.domains, ['memory'])
})

await test('curate：路径标题改用完整需求段，首句可读', async () => {
  const root = newRoot('ep2')
  seedEpisode(root, {
    id: 'ep-curate2',
    title: '@C:\\Users\\x\\Desktop\\从业审查表—扫描（公开）.docx 把这个表格…',
    summary: '需求：@C:\\Users\\x\\Desktop\\从业审查表—扫描（公开）.docx 把这个表格内容错误的地方优化一下；结果：改好了',
    triggers: [],
    domains: [],
    bucket: ['unclassified'],
    tags: ['archived']
  })
  curateStore(root)
  const [row] = readJsonl(runtimePaths(root).manifestFile)
  assert.equal(row.title, '把这个表格内容错误的地方优化一下')
  assert.deepEqual(row.domains, ['office'])
})

await test('curate：能力垃圾名被重命名并换 id，triggers 重建', async () => {
  const root = newRoot('cap')
  const created = junkCap(root, '请为我安装当前惠普打印机的所有驱动程序，当前打印机的型号为color laserjet ent', ['check_printer.ps1', 'check_printer2.ps1'])
  const report = curateStore(root)
  assert.equal(report.capabilities.total, 1)
  assert.equal(report.capabilities.renamed, 1)
  const dirs = fs.readdirSync(runtimePaths(root).capabilitiesDir).filter((d) => d.startsWith('cap-'))
  assert.equal(dirs.length, 1)
  const latest = readLatestComplete(root, dirs[0])
  assert.ok(latest, '迁移后的能力必须仍可读（版本完整）')
  assert.equal(latest.record.name, '检查打印机')
  assert.equal(dirs[0], capabilityId('检查打印机'), 'id 与名字同口径')
  assert.ok(!latest.record.triggers.includes('the'))
  assert.ok(fs.existsSync(path.join(runtimePaths(root).capabilitiesDir, dirs[0], 'v1', 'README.md')))
  assert.ok(created.id !== dirs[0])
})

await test('curate：同名能力合并（不同脚本集也不留两条）', async () => {
  const root = newRoot('merge')
  // 同一个名字被两次抽取成两个 id（不同会话各写一条），整理时应合并
  const a = junkCap(root, '整理图片输出', ['a1.py'], { id: 'cap-aaaa1111' })
  const b = junkCap(root, '整理图片输出', ['b1.py'], { id: 'cap-bbbb2222' })
  assert.notEqual(a.id, b.id, '两个不同 id 才能测合并')
  const report = curateStore(root)
  assert.equal(report.capabilities.merged, 1)
  const dirs = fs.readdirSync(runtimePaths(root).capabilitiesDir).filter((d) => d.startsWith('cap-'))
  assert.equal(dirs.length, 1)
  const latest = readLatestComplete(root, dirs[0])
  const names = latest.record.scripts.map((s) => s.name).sort()
  assert.deepEqual(names, ['a1.py', 'b1.py'], '脚本集应并集保留')
})

await test('curate：同 id 重复偏好只留一行 active', async () => {
  const root = newRoot('pref')
  const raw = runtimePaths(root).preferencesRawFile
  writeJsonlAtomic(raw, [
    { id: 'pref-x', key: '记忆组件选型', value: '旧值', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'pref-x', key: '记忆组件选型', value: '新值', status: 'active', createdAt: '2026-02-01T00:00:00.000Z' }
  ])
  curateStore(root)
  const rows = readJsonl(runtimePaths(root).preferencesFile).filter((r) => r.id === 'pref-x' && r.status === 'active')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].value, '新值')
})

await test('curate：幂等——二次整理 0 变更、能力版本不升', async () => {
  const root = newRoot('idem')
  seedEpisode(root, { id: 'ep-i', title: '整理参考文件夹', summary: '需求：整理参考文件夹；结果：完成', triggers: [], domains: [], bucket: ['unclassified'], tags: [] })
  junkCap(root, '请为我安装当前惠普打印机的所有驱动程序，当前打印机的型号为color laserjet ent', ['check_printer.ps1'])
  curateStore(root)
  const before = fs.readdirSync(runtimePaths(root).capabilitiesDir).sort()
  const report = curateStore(root)
  assert.equal(report.episodes.retitled, 0)
  assert.equal(report.episodes.reclassified, 0)
  assert.equal(report.capabilities.renamed, 0)
  assert.equal(report.capabilities.merged, 0)
  assert.equal(report.capabilities.retriggered, 0)
  assert.deepEqual(fs.readdirSync(runtimePaths(root).capabilitiesDir).sort(), before)
})

await test('curate：领域触发词不反复累积——多次整理 triggers 稳定、二次 retriggered 0', async () => {
  const root = newRoot('idem-triggers')
  seedEpisode(root, {
    id: 'ep-t', title: '接续上个任务当前打印机，当前已改用网线连接',
    summary: '需求：接续打印机以太网连接；结果：完成',
    triggers: ['接续', '任务', '打印机', '已改', '改用', '用网', '网线', '线连', '太网', '连接', '打印', '流程与协作'],
    domains: ['workflow'], bucket: ['workflow'], tags: []
  })
  curateStore(root)
  const [row1] = readJsonl(runtimePaths(root).manifestFile)
  const r2 = curateStore(root)
  const [row2] = readJsonl(runtimePaths(root).manifestFile)
  assert.equal(r2.episodes.retriggered, 0, `二次整理的 episode 重算触发词应为 0，实际 ${r2.episodes.retriggered}`)
  assert.deepEqual(row2.triggers, row1.triggers, '两次整理后的 triggers 必须一致（不能每轮多塞几个领域词）')
  assert.ok(row2.triggers.length <= 14, `triggers 不应超过上限，实际 ${row2.triggers.length}`)
})

await test('sanitizeTriggers：新工具家族的 snake_case 标识与文件名不进触发词', () => {
  const out = sanitizeTriggers(['bcdp_help', 'ops_bash', 'list_agents', 'plugin_manager', 'web_search', 'probe_tb.txt', 'capability-name.test.mjs', '图标', '桌面'])
  assert.deepEqual(out, ['图标', '桌面'])
})

await test('classifyDoc：标题命中比冗长摘要更能定领域（「导出文档·Word」归办公文档）', () => {
  const cls = classifyDoc({
    title: '导出文档·Word',
    summary: '记忆模块界面与统计页层级，数据、日志',
    scripts: ['rewrite_ooxml.py', 'send_wechat.mjs']
  })
  assert.equal(cls.domains[0], 'office', `应归办公文档，实际 ${JSON.stringify(cls.domains)} scores=${JSON.stringify(cls.scores.slice(0, 3))}`)
})

await test('curate：dryRun 不动磁盘', async () => {
  const root = newRoot('dry')
  seedEpisode(root, { id: 'ep-d', title: '<', summary: '需求：随便；结果：x', triggers: ['read'], domains: [], bucket: ['unclassified'], tags: [] })
  const report = curateStore(root, { dryRun: true })
  assert.equal(report.dryRun, true)
  assert.ok(report.episodes.retitled >= 1)
  const [row] = readJsonl(runtimePaths(root).manifestFile)
  assert.equal(row.title, '<', 'dryRun 不写盘')
})

await test('curate：归档 md 里的旧世代注入块被剥掉，正文与小标题保留', async () => {
  const root = newRoot('sanitize')
  const file = path.join(runtimePaths(root).sessionsDir, 'ep-1gos63u.md')
  fs.writeFileSync(file, [
    '# 某会话',
    '- id: ep-1gos63u',
    '',
    '## 用户诉求（摘录）',
    '',
    '> ## 记忆召回 · dsh-memory-spark### 偏好（长期有效）### 历史情节（已归档会话）用户真正说的话',
    '',
    '## 助手结论（摘录）',
    '> 结论正文保留',
    ''
  ].join('\n'), 'utf8')
  const report = curateStore(root)
  assert.equal(report.archives.cleaned, 1)
  const after = fs.readFileSync(file, 'utf8')
  assert.ok(!after.includes('记忆召回'), '注入块标题被删')
  assert.ok(after.includes('## 助手结论（摘录）'), '小标题保留')
  assert.ok(after.includes('> 结论正文保留'), '正文保留')
})

await test('curate：归档清洗幂等（再跑一次字节不变）', async () => {
  const root = newRoot('sanitize-idem')
  const file = path.join(runtimePaths(root).sessionsDir, 'ep-1x.md')
  fs.writeFileSync(file, '# t\n- id: ep-1x\n\n## 用户诉求（摘录）\n\n> ## 记忆召回 · dsh-memory-spark 折叠正文\n\n## 助手结论（摘录）\n正文\n', 'utf8')
  curateStore(root)
  const once = fs.readFileSync(file, 'utf8')
  const second = curateStore(root)
  assert.equal(second.archives.cleaned, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), once)
})

await test('curate：宿主审批提示从存档与 manifest 里清掉，真实需求补回', async () => {
  const root = newRoot('harness-notice')
  const notice = 'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".'
  const sessions = runtimePaths(root).sessionsDir
  fs.mkdirSync(sessions, { recursive: true })
  fs.writeFileSync(path.join(sessions, 'ep-hn1.md'), [
    `# ${notice}`,
    '- id: ep-hn1',
    '- sessionId: s-hn1',
    '',
    '## 用户诉求（摘录）',
    '',
    `> ${notice}`,
    '',
    '> 灵枢是哪个插件，有啥用？没用就帮我卸载了',
    '',
    '## 助手结论（摘录）',
    '结论正文',
    ''
  ].join('\n'), 'utf8')
  const manifestFile = runtimePaths(root).manifestFile
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true })
  fs.writeFileSync(manifestFile, `${JSON.stringify({
    id: 'ep-hn1', sessionId: 's-hn1', title: '未命名会话',
    summary: `需求：${notice}；结果：卸载完成`, triggers: [], tags: [], scope: 'global'
  })}\n`, 'utf8')

  const report = curateStore(root)
  assert.equal(report.archives.cleaned, 1, '含宿主提示的归档要洗')
  const md = fs.readFileSync(path.join(sessions, 'ep-hn1.md'), 'utf8')
  assert.ok(!md.includes('approval policy'), '归档诉求段里的宿主提示被删')
  assert.ok(md.includes('灵枢是哪个插件'), '真实诉求保留')

  const row = JSON.parse(fs.readFileSync(manifestFile, 'utf8').trim())
  assert.ok(!row.summary.includes('approval policy'), 'manifest 摘要里的宿主提示被删')
  assert.ok(row.summary.startsWith('需求：灵枢是哪个插件'), `需求段用真实诉求补回，实际：${row.summary.slice(0, 40)}`)
  assert.equal(row.title, '灵枢是哪个插件，有啥用', '占位标题被真实诉求覆盖')
})

await test('curate：摘要结论里的推理残片被剥掉，真实结论保留', async () => {
  const root = newRoot('residue')
  seedEpisode(root, {
    id: 'ep-res1', sessionId: 's-res1', title: '整理桌面图标',
    summary: '需求：帮我整理一下桌面图标；结论：…ybe 2-3 short paragraphs. Let me write final answer. 桌面整理已完成：文件已按类型收进 4 个新文件夹；事实：C:\\x；工具：pwsh；轮次：3',
    triggers: [], domains: [], bucket: ['unclassified'], tags: ['archived']
  })
  curateStore(root)
  const [row] = readJsonl(runtimePaths(root).manifestFile)
  assert.ok(row.summary.includes('桌面整理已完成'), `真实结论必须保留：${row.summary}`)
  assert.ok(!/Let me write final answer/i.test(row.summary), `推理残片要剥掉：${row.summary}`)
  assert.ok(!/ybe 2-3/i.test(row.summary), `残片句要剥掉：${row.summary}`)
  assert.ok(row.summary.includes('需求：帮我整理一下桌面图标'), '需求段不动')
  // 只剩残片的结论整段丢弃（宁可不给结论，也不把独白当结论）
  const root2 = newRoot('residue2')
  seedEpisode(root2, {
    id: 'ep-res2', sessionId: 's-res2', title: '网络排查',
    summary: '需求：网络排查；结论：Still disconnected at 12:56:03, three+ minutes after the user plugged in. Let me write the reply with evidence. GenUI content: - callout error: 链路仍然没起来；工具：pwsh；轮次：2',
    triggers: [], domains: [], bucket: ['unclassified'], tags: ['archived']
  })
  curateStore(root2)
  const [row2] = readJsonl(runtimePaths(root2).manifestFile)
  assert.ok(!/GenUI content|Let me write|Still disconnected/i.test(row2.summary), `全残片的结论应丢弃：${row2.summary}`)
  assert.ok(!row2.summary.includes('结论：'), `不该留空结论段：${row2.summary}`)
})

await test('curate：工具出参全部落在 output schema 里（宿主 additionalProperties:false 不打回）', async () => {
  const root = newRoot('tool-schema')
  const reg = {}
  const ctx = { tools: { register: (tool) => { reg[tool.name] = tool; return () => {} } }, effect() {} }
  const logger = { info() {}, warn() {}, debug() {} }
  registerMemoryTools(ctx, { root, config: {}, state: new MemoryState(root, logger), logger })
  const tool = reg['memory_curate']
  assert.ok(tool, 'memory_curate 已注册')
  const declared = tool.output.schema.properties
  assert.ok('archivesScanned' in declared && 'archivesCleaned' in declared, 'schema 声明归档清洗字段')
  assert.ok('episodesRetriggered' in declared && 'capabilitiesRetriggered' in declared, 'schema 声明触发词重算计数')
  const out = await tool.execute({ dryRun: true })
  assert.equal(out.ok, true)
  assert.equal(typeof out.episodesRetriggered, 'number')
  assert.equal(typeof out.capabilitiesRetriggered, 'number')
  const extras = Object.keys(out).filter((k) => !(k in declared))
  assert.deepEqual(extras, [], `出参含未声明字段：${extras.join(', ')}`)
})

for (const [status, name, detail] of results) {
  console.log(`${status}  ${name}${detail ? `\n      ${detail}` : ''}`)
}
console.log(`\ncurate: ${passed}/${results.length} passed`)
if (passed !== results.length) process.exitCode = 1

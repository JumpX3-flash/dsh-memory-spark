// dsh-memory-spark · 2027-01-01 巡检：旧情节 md『## 摘要』英文思考残片修复
// 运行：node test/md-summary-repair.test.mjs
//
// 病灶（真实库 4 条：ep-2jtx4r / ep-lhomje / ep-k8w8ia / ep-kns8iz）：
//   旧版 md 的摘要区早于 manifest.summary 一代（"结果：…" 无「需求：」前缀），manifest 后来被清洗/重概括，
//   但 md 没跟着重写 —— md 里还留着 "Let me write final answer." / "Hmm, do not bypass…" 一类英文独白。
//   现行 renderSessionMarkdown 写的 md 摘要就是 episode.summary，所以 md 应恒等于 manifest.summary。
// 钉住：只改「md 摘要 ≠ manifest.summary 且带残留」的行；良性旧格式漂移不碰；只写摘要区；dry-run 零写；重跑幂等。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { summarySection, rewriteSummary, mdSummaryResidue, planMdSummaryResidue } from '../scripts/repair-md-summary-residue.mjs'
import { ensureLayout, writeJsonlAtomic, readJsonl, runtimePaths } from '../lib/fs.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

await check('mdSummaryResidue：旧「结果：」残留/新格式残留 判得出，干净摘要与良性漂移不误判', async () => {
  assert.ok(mdSummaryResidue('结果：…ybe 2-3 short paragraphs. Let me write final answer. 桌面整理已完成。'), '旧格式英文独白应命中')
  assert.ok(mdSummaryResidue('需求：做体检；结果：… → 实际未暴露). Write final answer. 用 39 个会话做了体检。'), '新格式结论位英文残留应命中')
  assert.ok(mdSummaryResidue('需求：连打印机；结果：Still disconnected at 12:56:03. Let me write the reply with evidence. 后续。'), '新格式 Let me write 应命中')
  assert.equal(mdSummaryResidue('需求：帮我对桌面图标进行整理；结果：桌面整理已完成：文件已按类型收进 4 个新文件夹。'), null, '干净摘要不误判')
  assert.equal(mdSummaryResidue('需求：灵枢是哪个插件，有啥用；结果：… → 实际未暴露).用 39 个会话、约 3500 次真实工具调用做了体检。'), null, '良性截断/空格漂移不误判')
  assert.equal(mdSummaryResidue('需求：连打印机；结果：Two issues: 1.WU search hung (background job).2.The second bash call failed.；工具：ops_bash', 'ep-2jtx4r'), null, 'KNOWN_LEGIT 豁免的英文终答不误判')
})

await check('summarySection/rewriteSummary：只换摘要正文，其它区段一字不动', async () => {
  const md = '# t\n\n## 摘要\n结果：Hmm, Let me write final answer. 完成了。\n\n## 话题\n- x#t1 标题：需求：某需求\n\n## 用户诉求（摘录）\n> 原始诉求\n'
  const s = summarySection(md)
  assert.equal(s.body, '结果：Hmm, Let me write final answer. 完成了。')
  const out = rewriteSummary(md, '需求：某需求；结果：完成了。')
  assert.equal(summarySection(out).body, '需求：某需求；结果：完成了。')
  assert.equal(out.split('\n## ').slice(2).join('\n## '), md.split('\n## ').slice(2).join('\n## '), '摘要区之后的内容应原样保留')
  assert.equal(rewriteSummary(md, '需求：某需求；结果：完成了。').slice(0, md.indexOf('## 摘要')), md.slice(0, md.indexOf('## 摘要')), '摘要区之前的内容应原样保留')
})

await check('scripts/repair-md-summary-residue.mjs：dry-run 零写 → --apply 只修残留行 → 重跑幂等（临时树）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-mdsummary-'))
  ensureLayout(root)
  const p = runtimePaths(root)
  const now = new Date().toISOString()
  const mkMd = (id, summary) => [
    '# 某会话', '', `- id: ${id}`, '- sessionId: s-x', `- createdAt: ${now}`, '- turns: 3 ｜ toolCalls: 9', '',
    '## 摘要', summary, '',
    '## 话题', `- ${id}#t1 某话题：需求：某需求`, '',
    '## 用户诉求（摘录）', '> 原始诉求', '',
    '## 助手结论（摘录）', '> 最终结论', ''
  ].join('\n')
  const dirtySummary = '需求：帮我对桌面图标进行整理；结果：桌面整理已完成：文件已归入 4 个文件夹。'
  const dirtyMdSummary = '结果：…ybe 2-3 short paragraphs. Let me write final answer. 桌面整理已完成：文件已归入 4 个文件夹。'
  const driftSummary = '需求：灵枢是哪个插件，有啥用；结果：… → 实际未暴露).用 39 个会话、约 3500 次真实工具调用做了体检。'
  const driftMdSummary = '需求：灵枢是哪个插件，有啥用；结果：… → 实际未暴露).用 39 个会话、约 3500 次真实工具…'
  const cleanSummary = '需求：查天气；结果：明天晴。'
  const rows = [
    { id: 'ep-dirty', title: '整理桌面', summary: dirtySummary, source: 'archive', createdAt: now, archivedAt: now },
    { id: 'ep-drift', title: '灵枢体检', summary: driftSummary, source: 'archive', createdAt: now, archivedAt: now },
    { id: 'ep-clean', title: '查天气', summary: cleanSummary, source: 'archive', createdAt: now, archivedAt: now }
  ]
  writeJsonlAtomic(p.manifestFile, rows)
  writeJsonlAtomic(p.indexFile, rows)
  const mdOf = { 'ep-dirty': mkMd('ep-dirty', dirtyMdSummary), 'ep-drift': mkMd('ep-drift', driftMdSummary), 'ep-clean': mkMd('ep-clean', cleanSummary) }
  for (const [id, md] of Object.entries(mdOf)) fs.writeFileSync(path.join(p.sessionsDir, `${id}.md`), md, 'utf8')

  const scriptPath = fileURLToPath(new URL('../scripts/repair-md-summary-residue.mjs', import.meta.url))
  const run = (...extra) => execFileSync(process.execPath, [scriptPath, '--root', root, ...extra], { encoding: 'utf8' })

  const dry = run()
  assert.match(dry, /md 摘要待修=1/, `dry-run 应只找出 1 行残留：\n${dry}`)
  assert.match(dry, /纯格式漂移.*跳过 1 行：ep-drift/, '良性漂移行应被跳过并报告')
  assert.equal(fs.readFileSync(path.join(p.sessionsDir, 'ep-dirty.md'), 'utf8'), mdOf['ep-dirty'], 'dry-run 不许写盘')
  assert.deepEqual(planMdSummaryResidue(root).plan.map((x) => x.row.id), ['ep-dirty'])

  run('--apply')
  const after = fs.readFileSync(path.join(p.sessionsDir, 'ep-dirty.md'), 'utf8')
  assert.equal(summarySection(after).body, dirtySummary, 'dirty 行摘要区应写成 manifest.summary')
  assert.equal(after.slice(after.indexOf('\n## 话题')), mdOf['ep-dirty'].slice(mdOf['ep-dirty'].indexOf('\n## 话题')), '其它区段应一字不动')
  assert.equal(fs.readFileSync(path.join(p.sessionsDir, 'ep-drift.md'), 'utf8'), mdOf['ep-drift'], '良性漂移行不应被改')
  assert.equal(fs.readFileSync(path.join(p.sessionsDir, 'ep-clean.md'), 'utf8'), mdOf['ep-clean'], '干净行不应被改')
  assert.deepEqual(readJsonl(p.manifestFile), rows, 'manifest 不应被改')
  const dirs = fs.readdirSync(p.archiveDir).filter((x) => x.startsWith('backup-md-summary-'))
  assert.equal(dirs.length, 1, '应生成 1 个备份目录')
  assert.ok(fs.existsSync(path.join(p.archiveDir, dirs[0], 'episodes', 'ep-dirty.md')), '备份里应有原 md')
  assert.equal(fs.readFileSync(path.join(p.archiveDir, dirs[0], 'episodes', 'ep-dirty.md'), 'utf8'), mdOf['ep-dirty'], '备份应为修复前原文')
  assert.match(run(), /md 摘要待修=0/, '重跑应幂等（0 待修）')
  fs.rmSync(root, { recursive: true, force: true })
})

for (const [status, name, detail] of results) console.log(`${status === 'PASS' ? '✅' : '❌'} ${name}${detail ? `\n   ${detail}` : ''}`)
const failed = results.filter((r) => r[0] === 'FAIL').length
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed}/${results.length} 通过`)
if (failed) process.exit(1)

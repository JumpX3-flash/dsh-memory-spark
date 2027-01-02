// dsh-memory-spark · 无日志旧 episode 的思考残留判据（lib/reasoning-residue.js）
// 运行：node test/reasoning-residue.test.mjs
// 判据只用于「原始会话日志已不在、无法重刷」的旧数据；有日志的一律走 digestSession 重刷。
import assert from 'node:assert/strict'
import { latinRatio, looksLikeReasoning, looksLikeReasoningConclusion, splitReasoningPrefix, resultClauseOf, stripResultClause } from '../lib/reasoning-residue.js'

let passed = 0
const results = []
function check(name, fn) {
  try { fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

check('英文独白整段 → reasoning', () => {
  assert.equal(looksLikeReasoning('The user says "现在网络通了". And the watcher job failed — let me check the log again.'), true)
  assert.equal(looksLikeReasoning('Now write the final answer with a dsh-ui fence. Validate the fence first.'), true)
  assert.equal(looksLikeReasoning('Present.'), true)
  assert.equal(looksLikeReasoning('Now validate the second fence.'), true)
})

check('reasoning 会把 dsh-ui 围栏推演一遍：围栏不豁免整段', () => {
  const t = 'Now emit final answer: brief text, image, UI fence. Also mention screenshot is enough.\n```dsh-ui\n{"title":"x","items":[]}\n```\n'
  assert.equal(looksLikeReasoning(t), true)
})

check('中文正式答复 / 含代码围栏的中文终答 → 不是 reasoning', () => {
  assert.equal(looksLikeReasoning('**结论：你的会话数据已经真正从磁盘上删掉了；侧栏那一行是宿主进程内存里没有刷掉的残留列表。**'), false)
  assert.equal(looksLikeReasoning('两份文件中的证明正文已按公文语体重写，版式、字号、页码和盖章位置未变。\n```dsh-ui\n{"title":"对照"}\n```'), false)
  assert.equal(looksLikeReasoning('**timeoutMs** 里的 `Ms` 是毫秒（milliseconds），表示这次工具调用最多允许运行多久。'), false)
})

check('表格 / 标题开头不算 reasoning', () => {
  assert.equal(looksLikeReasoning('| Satellite | Imaging mode ID |\n|---|---|\n| RSS1B | SP1 |'), false)
  assert.equal(looksLikeReasoning('## 结论 **dsh-pua 有用，但作用有限**，属于提示词层面的插件。'), false)
})

check('topic 结论：英文代码/命令碎片 → 残留；带链接的中文交付 → 正常', () => {
  assert.equal(looksLikeReasoningConclusion('candidates show mapped port;no IPv6 global add'), true)
  assert.equal(looksLikeReasoningConclusion('Why file missing?Job computes `$out=Join-Path .tmp "dml-test.out"`.'), true)
  assert.equal(looksLikeReasoningConclusion('已完成并部署到运行中的记忆插件：v1.5.0。[发布记录](<C:/x/y.md>)'), false)
  assert.equal(looksLikeReasoningConclusion('**结论：12 个可更新插件已全部更新**，并按日常需求新增了 6 个插件。'), false)
})

check('混合块：英文推理前缀剥离，中文终答保留', () => {
  const t = 'Done. Report: decision rationale + what changed + tests + requires one more restart to take effect. Keep short and plain. 按我的推荐做了：**上限从 0.60 抬到 0.95**，下限 0.02 不动。'
  const sp = splitReasoningPrefix(t)
  assert.ok(sp, '应识别出英文前缀')
  assert.match(sp.prefix, /^Done\. Report:/)
  assert.ok(sp.rest.startsWith('按我的推荐做了：'), '中文终答应从第一个汉字起保留：' + sp.rest.slice(0, 20))
  assert.equal(splitReasoningPrefix('**timeoutMs** 里的 Ms 是毫秒。'), null, '英文术语开头的正常中文块不剥')
  assert.equal(splitReasoningPrefix('已按上一轮口径做好 Excel，共两个工作表。'), null)
  assert.equal(splitReasoningPrefix('English only block with no Chinese at all.'), null)
})

check('latinRatio 基本性质', () => {
  assert.equal(latinRatio('纯中文'), 0)
  assert.equal(latinRatio('abc'), 1)
  assert.ok(Math.abs(latinRatio('中文ab') - 0.5) < 1e-9)
})

check('旧版摘要「结果：」分句（12-28 存量漏网）：抽得出、剥得掉，其余分句原样保留', () => {
  const old = '需求：接续上个任务当前打印机，当前已改用网线连接；结果：This full scan in C# is sequential per port with 220ms timeout worst case: 254*4*0.22 = 223s worst.Too slow if many timeouts.；工具：ops_bash/read；轮次：1，工具调用：13'
  const clause = resultClauseOf(old)
  assert.match(clause, /^This full scan in C#/)
  assert.equal(looksLikeReasoningConclusion(clause), true, '该分句应被判为推理残留')
  assert.equal(stripResultClause(old), '需求：接续上个任务当前打印机，当前已改用网线连接；工具：ops_bash/read；轮次：1，工具调用：13')
  const cur = '需求：部署完成；结论：已发布 v1.5.8；事实：a、b；工具：pwsh；轮次：2，工具调用：5'
  assert.equal(resultClauseOf(cur), '已发布 v1.5.8')
  assert.equal(stripResultClause(cur), '需求：部署完成；事实：a、b；工具：pwsh；轮次：2，工具调用：5')
  assert.equal(resultClauseOf('需求：只有需求；工具：pwsh'), null)
  assert.equal(resultClauseOf(''), null)
  assert.equal(stripResultClause('需求：只有需求；工具：pwsh'), '需求：只有需求；工具：pwsh', '没有结论位时不得改动')
})

for (const [status, name, detail] of results) console.log(`${status === 'PASS' ? '✅' : '❌'} ${name}${detail ? `\n   ${detail}` : ''}`)
const failed = results.filter((r) => r[0] === 'FAIL').length
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)

// dsh-memory-spark · F1（t12）：召回块注入污染 —— 归档入口剥离 + 子代理闸 + 存量去污染脚本
// 运行：node test/decontaminate.test.mjs
//
// 这条链的病因（真实库实证，ep-32zzi.md 最典型）：
//   召回块是独立 content block 注入的（prependRecallBlock），但 messageText 把多块拼成一串，
//   isInjectedMessage 只看 source.kind/前缀白名单 → 整段召回块被当"用户诉求"写进 md 摘录与
//   manifest 摘要；下次召回又把脏文本喂回模型 → 越滚越脏（真实库 9/25 个情节，最深 int5）。
//
// 钉住的五件事：
//   1) stripRecallBlocks 能剥多行块、也能剥已被 clean() 折叠成一行的块；纯注入 → ''；
//   2) 5 层嵌套注入块剥完不留标记、不留召回正文碎片；块后面的真实用户文本要保住；
//   3) 归档端到端：md 摘录、manifest 摘要、index 行都不许出现召回标记；
//   4) 子代理闸：delegationDepth>0 默认不归档（archiveSkipDelegation 默认 true），
//      显式置 false 时照原逻辑归档（含 md/manifest 产出）；
//   5) 存量脚本：默认 dry-run 零写入、--apply 才写、重跑幂等。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import {
  digestSession, episodeId, extractFeatures, summarize, renderSessionMarkdown, stripRecallBlocks, conclusionOf, stripReasoningResidue
} from '../lib/archive.js'
import { ensureLayout, runtimePaths, readJsonl, writeJsonlAtomic } from '../lib/fs.js'
import { RECALL_MARKER, HARNESS_NOTICE_RE, isInjectedMessage, cleanUserText } from '../lib/protocol.js'
import { execFileSync } from 'node:child_process'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-inject-'))
ensureLayout(tmp)
const p = runtimePaths(tmp)
const now = () => new Date().toISOString()
const RECALL_HEAD = '## 记忆召回 · dsh-memory-spark'

/** 与 lib/router.js formatRecall 同构的一段召回正文。 */
function recallBody(depth) {
  return [
    RECALL_HEAD,
    `调用 ${depth} 条记忆（其中 情节 1 条 · 能力 1 条）；明细见下，需要原文用 memory_read id=<方括号内 id>，与当前说法冲突以用户为准（memory_correct）。`,
    '',
    '### 历史情节（已归档会话）',
    `- [ep-n${depth}] 第 ${depth} 层归档会话 ｜需求：${depth > 1 ? nestedRecall(depth - 1) : '第一层真实需求：把导出脚本补上'}`,
    '### 已实现能力（可直接复用脚本）',
    `- [cap-n${depth}] 第 ${depth} 层能力 ｜1 脚本 ｜导出脚本，参数 -o`
  ].join('\n')
}

/** 5 层嵌套注入块（内层块被上一层情节摘要整段引用，和真实库同形）。 */
function nestedRecall(depth) {
  if (depth <= 0) return '真实需求：把导出脚本补上'
  return `${RECALL_MARKER}\n${recallBody(depth)}`
}

/** 折叠成一行（模拟 clean() 的 \s+ → 空格）。 */
const collapse = (s) => s.replace(/\s+/g, ' ').trim()

const countMarkers = (s) => s.split(RECALL_MARKER).length - 1

/** 一组"本来会正常结晶"的事件（断言只关心文本，不关心能力抽取）。 */
function events({ userContent, assistant }) {
  const t = now()
  return [
    { type: 'user/message', seq: 1, time: t, data: { role: 'user', content: userContent } },
    { type: 'assistant/message', seq: 2, time: t, data: { message: { role: 'assistant', content: [{ type: 'text', text: assistant }] } } }
  ]
}

function makeQuery(session, ev) {
  return { readSession: async (id) => ({ session: { id, cwd: 'C:/w', ...(session || {}) }, events: ev }) }
}

// ---------------------------------------------------------------- 1) 纯函数
await check('stripRecallBlocks：无标记文本原样返回', () => {
  const text = '把表格里的金额列按月份汇总，导出成 xlsx'
  assert.equal(stripRecallBlocks(text), text)
})

await check('stripRecallBlocks：纯注入（多行块）→ 空串', () => {
  const out = stripRecallBlocks(nestedRecall(3))
  assert.equal(out, '')
})

await check('stripRecallBlocks：5 层嵌套剥完不留标记与召回正文', () => {
  const out = stripRecallBlocks(nestedRecall(5))
  assert.equal(countMarkers(out), 0, `残留标记：${out.slice(0, 200)}`)
  assert.ok(!out.includes(RECALL_HEAD), '残留召回标题')
  assert.ok(!out.includes('历史情节（已归档会话）'), '残留召回段落标题')
  assert.ok(!/调用\s*\d+\s*条记忆/.test(out), '残留召回计数行')
  assert.ok(!out.includes('cap-n1'), `残留能力行：${out.slice(0, 200)}`)
})

await check('stripRecallBlocks：块后面的真实用户文本要保住（多行）', () => {
  const text = `${nestedRecall(2)}\n\n顺便把上周那份周报也一起更新一下`
  const out = stripRecallBlocks(text)
  assert.equal(countMarkers(out), 0)
  assert.ok(out.includes('顺便把上周那份周报也一起更新一下'), `正文丢了：${JSON.stringify(out.slice(0, 300))}`)
  assert.ok(!out.includes(RECALL_HEAD))
})

await check('stripRecallBlocks：已被折叠成一行的块 → 整段丢弃（不清半截）', () => {
  const text = collapse(nestedRecall(5))
  assert.ok(text.includes(RECALL_MARKER))
  assert.equal(stripRecallBlocks(text), '')
})

await check('stripRecallBlocks：用户正文里只是提到标记串 → 只删标记，不吃正文', () => {
  const text = '我怀疑是 <!-- dsh-memory-spark:recall --> 这个标记被写进了记忆，帮我查一下'
  const out = stripRecallBlocks(text)
  assert.ok(out.includes('我怀疑是'), '正文被吃了')
  assert.ok(out.includes('这个标记被写进了记忆'), '正文被吃了')
  assert.ok(!out.includes('dsh-memory-spark:recall'), '标记没删掉')
})

// ---------------------------------------------------------------- 2) extract / summarize / md
await check('extractFeatures：纯注入消息不计入 userTexts/messageCount', () => {
  const feats = extractFeatures(events({
    userContent: [{ type: 'text', text: `${RECALL_MARKER}\n${recallBody(4)}` }, { type: 'text', text: '真实需求：把导出脚本补上' }],
    assistant: '已完成：导出脚本落在 scripts/export.mjs'
  }))
  assert.equal(feats.userTexts.length, 1)
  assert.equal(countMarkers(feats.userTexts[0]), 0)
  assert.ok(feats.userTexts[0].includes('真实需求：把导出脚本补上'))
  assert.equal(feats.messageCount, 2)
})

await check('summarize：摘要/标题不含标记，也不拿召回块当需求', () => {
  const feats = extractFeatures(events({
    userContent: [{ type: 'text', text: `${RECALL_MARKER}\n${recallBody(5)}` }, { type: 'text', text: '把 csv 导出逻辑抽成脚本，并写清楚怎么用' }],
    assistant: '已完成：导出脚本落在 scripts/export.mjs，用法 node scripts/export.mjs -i a.csv -o b.xlsx'
  }))
  const s = summarize(feats)
  assert.equal(countMarkers(s.summary), 0, '摘要里还有标记')
  assert.equal(countMarkers(s.title), 0, '标题里还有标记')
  assert.ok(!s.title.includes('记忆召回'), `标题被污染：${s.title}`)
  assert.ok(s.summary.includes('需求：'), `摘要丢了需求段：${s.summary}`)
})

await check('renderSessionMarkdown：摘录里不留标记（纵深防御，直传脏 features）', () => {
  const dirty = {
    userTexts: [`${RECALL_MARKER}\n${recallBody(3)}`, '把 csv 导出逻辑抽成脚本'],
    assistantTexts: ['已完成：脚本落在 scripts/export.mjs'],
    toolNames: ['write'],
    turns: 1,
    toolCalls: 1
  }
  const md = renderSessionMarkdown({ id: 'ep-x', sessionId: 's-x', title: 'T', summary: 'S', createdAt: now() }, dirty)
  assert.equal(countMarkers(md), 0, 'md 里还有标记')
  assert.ok(!md.includes(RECALL_HEAD))
  assert.ok(md.includes('把 csv 导出逻辑抽成脚本'))
})

// ---------------------------------------------------------------- 3) 端到端 digest
await check('digestSession：污染会话归档后 md/manifest/index 全链无标记', async () => {
  const ev = events({
    userContent: [
      { type: 'text', text: `${RECALL_MARKER}\n${nestedRecall(5)}` },
      { type: 'text', text: '把 csv 导出逻辑抽成脚本，参数 -i/-o，并写清楚怎么用' }
    ],
    assistant: '已完成：导出脚本落在 scripts/export.mjs，用法 node scripts/export.mjs -i a.csv -o b.xlsx'
  })
  const sid = 's-inject-e2e'
  const r = await digestSession(tmp, sid, { readSession: async () => ({ session: { id: sid, cwd: 'C:/w' }, events: ev }) }, { force: true })
  assert.ok(!r.skipped, `应为成功结晶，实际 skipped=${r.reason}`)
  const mdFile = path.join(p.sessionsDir, `${r.episode.id}.md`)
  const md = fs.readFileSync(mdFile, 'utf8')
  assert.equal(countMarkers(md), 0, 'md 里还有标记')
  assert.ok(!md.includes(RECALL_HEAD))
  const rows = readJsonl(p.manifestFile).filter((x) => x && x.sessionId === sid)
  assert.equal(rows.length, 1)
  assert.equal(countMarkers(JSON.stringify(rows[0])), 0, 'manifest 行里还有标记')
  const idx = readJsonl(p.indexFile).filter((x) => x && x.sessionId === sid)
  assert.equal(countMarkers(JSON.stringify(idx)), 0, 'index 行里还有标记')
})

// ---------------------------------------------------------------- 4) 子代理闸
await check('digestSession：delegationDepth>0 默认跳过（reason=delegation，零写入）', async () => {
  const sid = 's-sub-default'
  const ev = events({
    userContent: [{ type: 'text', text: '子代理：把 lib/archive.js 的注入过滤补上，并跑测试' }],
    assistant: '已完成：补了 stripRecallBlocks 并跑通测试'
  })
  const r = await digestSession(tmp, sid, makeQuery({ delegationDepth: 1 }, ev), { force: true })
  assert.equal(r.skipped, true)
  assert.equal(r.reason, 'delegation')
  assert.equal(readJsonl(p.manifestFile).filter((x) => x && x.sessionId === sid).length, 0, '子代理会话不应写 manifest')
  assert.ok(!fs.existsSync(path.join(p.sessionsDir, `${episodeId(sid)}.md`)), '子代理会话不应写 md')
})

await check('digestSession：archiveSkipDelegation=false 时子代理照原逻辑归档', async () => {
  const sid = 's-sub-allowed'
  const ev = events({
    userContent: [{ type: 'text', text: '子代理：把导出脚本补上，并写清楚参数' }],
    assistant: '已完成：导出脚本落在 scripts/export.mjs'
  })
  const cfg = { archive: { archiveSkipDelegation: false } }
  const r = await digestSession(tmp, sid, makeQuery({ delegationDepth: 2 }, ev), { force: true, config: cfg })
  assert.ok(!r.skipped, `关闸后应正常归档，实际 skipped=${r.reason}`)
  const rows = readJsonl(p.manifestFile).filter((x) => x && x.sessionId === sid)
  assert.equal(rows.length, 1, '关闸后应有 manifest 行')
  assert.ok(fs.existsSync(path.join(p.sessionsDir, `${r.episode.id}.md`)), '关闸后应有 md')
})

await check('digestSession：普通会话（无 delegationDepth）不受影响', async () => {
  const sid = 's-normal'
  const ev = events({
    userContent: [{ type: 'text', text: '把月度报表按部门汇总，导出一张透视表' }],
    assistant: '已完成：透视表落在 report.xlsx 的「透视表」工作表'
  })
  const r = await digestSession(tmp, sid, makeQuery({}, ev), { force: true })
  assert.ok(!r.skipped, `普通会话应归档，实际 skipped=${r.reason}`)
})

// ---------------------------------------------------------------- 5) 存量去污染脚本
await check('scripts/decontaminate-episodes.mjs：dry-run 零写入 → --apply 清洗 → 重跑幂等', async () => {
  const droot = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-decon-test-'))
  ensureLayout(droot)
  const dp = runtimePaths(droot)
  const sid = 's-decon'
  const id = episodeId(sid)
  const mdFile = path.join(dp.sessionsDir, `${id}.md`)
  const pollutedMd = [
    '# 某会话', '',
    '## 摘要',
    `需求：${RECALL_MARKER} ${collapse(recallBody(2))}`,
    '',
    '## 用户诉求（摘录）',
    '> 把 csv 导出逻辑抽成脚本，参数 -i/-o',
    '> 保留这一行（真实正文）'
  ].join('\n')
  fs.writeFileSync(mdFile, pollutedMd, 'utf8')
  const row = {
    id,
    sessionId: sid,
    title: '某会话',
    summary: `需求：${RECALL_MARKER} ${collapse(recallBody(1))}`,
    archivedAt: now(),
    createdAt: now(),
    triggers: []
  }
  writeJsonlAtomic(dp.manifestFile, [row])
  const scriptPath = new URL('../scripts/decontaminate-episodes.mjs', import.meta.url).pathname
    .replace(/^\/([A-Za-z]:)/, '$1')
  const run = (...extra) => execFileSync(process.execPath, [scriptPath, '--root', droot, ...extra], { encoding: 'utf8' })

  const dry = run()
  assert.match(dry, /污染 1 个/)
  assert.equal(countMarkers(fs.readFileSync(mdFile, 'utf8')), 2, 'dry-run 不许写盘')

  const applied = run('--apply', '--yes')
  assert.match(applied, /APPLY/)
  const after = fs.readFileSync(mdFile, 'utf8')
  assert.equal(countMarkers(after), 0, 'md 清洗后仍有标记')
  assert.ok(after.includes('保留这一行（真实正文）'), '真实正文被吃掉')
  const rows = readJsonl(dp.manifestFile)
  assert.equal(countMarkers(JSON.stringify(rows)), 0, 'manifest 清洗后仍有标记')

  const again = run()
  assert.match(again, /污染 0 个/, '重跑应幂等（0 污染）')
  fs.rmSync(droot, { recursive: true, force: true })
})

// ---------------------------------------------------------------- F10（t29）：摘要结论优先
// 病灶：旧 summarize 把「选中的助手文本」按信号词开窗塞进 400 字预算，末尾再从前缀 truncateChars，
// 真实库里 20/26 条摘要正好顶到 400，被砍掉的恰好是结尾的结论 —— 召回时只能看到过程。
// 这组断言就是防退化闸：摘要一旦又退回「原文前缀」，下面第一条就会红。
{
  const parseMd = (md) => {
    const blocks = md.split(/^## /m)
    const pick = (name) => {
      const b = blocks.find((x) => x.startsWith(name))
      if (!b) return []
      return b.split('\n').filter((l) => l.trim().startsWith('>'))
        .map((l) => l.replace(/^\s*>\s?/, '').trim()).filter(Boolean)
    }
    return { userTexts: pick('用户诉求'), assistantTexts: pick('助手结论'), toolNames: [], turns: 0, toolCalls: 0 }
  }
  const corpusOf = (feats) => [...feats.userTexts, ...feats.assistantTexts].join('\n')
  const assertConclusionFirst = (feats, label) => {
    const out = summarize(feats)
    const corpus = corpusOf(feats)
    assert.ok(out.summary.length <= 400, `${label}：摘要超 400（${out.summary.length}）`)
    assert.notEqual(out.summary, corpus.slice(0, out.summary.length),
      `${label}：摘要退化成了原文前缀（F10 缺陷复现）：${out.summary}`)
    const concl = conclusionOf(feats.assistantTexts[feats.assistantTexts.length - 1] || '')
    if (concl) {
      const tail = concl.replace(/[。！？；;，,.\s]+$/, '').slice(-10)
      assert.ok(tail && out.summary.includes(tail), `${label}：摘要丢了末段结论（缺「${tail}」）：${out.summary}`)
      assert.ok(out.summary.includes('结论：'), `${label}：没有结论段：${out.summary}`)
    }
    assert.equal(JSON.stringify(summarize(feats)), JSON.stringify(out), `${label}：重复 summarize 输出不一致`)
    assert.ok(!out.summary.includes(RECALL_MARKER), `${label}：摘要里混进召回标记`)
    return out
  }

  await check('F10 合成样本：结论优先（3 条）', async () => {
    const cases = [
      {
        name: '结论在末尾',
        keyword: '不再被前缀截断',
        feats: {
          userTexts: ['把 summarize 改成结论优先'],
          assistantTexts: ['先读 lib/archive.js，再跑 node test/selftest.mjs。'.repeat(10) +
            '最终结论：摘要改为结论优先，长文本不再被前缀截断，26 条真实样本已复核。'],
          toolNames: ['read'], turns: 7, toolCalls: 18
        }
      },
      {
        name: '长前缀+短结论',
        keyword: '真实根未写入任何字节',
        feats: {
          userTexts: ['确认真实根没被改动'],
          assistantTexts: ['x'.repeat(300) + '。核查结果：真实根未写入任何字节，13 个文件按预期改写。'],
          toolNames: [], turns: 3, toolCalls: 4
        }
      },
      {
        name: '无助手文本（不编造结论）',
        keyword: '',
        feats: { userTexts: ['只有需求没有回复'], assistantTexts: [], toolNames: [], turns: 1, toolCalls: 0 }
      }
    ]
    for (const c of cases) {
      const out = assertConclusionFirst(c.feats, c.name)
      if (c.keyword) assert.ok(out.summary.includes(c.keyword), `${c.name}：缺关键词 ${c.keyword}：${out.summary}`)
      else assert.ok(!out.summary.includes('结论：'), `${c.name}：无助手文本却编造了结论：${out.summary}`)
    }
  })

  await check('F10 真实样本：5 条归档 episode 结论优先', async () => {
    const realRoot = process.env.DSH_MEMORY_ROOT || path.join(os.homedir(), '.dsh', 'memory')
    const sessionsDir = path.join(realRoot, 'episodes', 'sessions')
    if (!fs.existsSync(sessionsDir)) { console.log('   (跳过：本机无真实记忆区)'); return }
    const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.md'))
    const picked = []
    for (const f of files) {
      const feats = parseMd(fs.readFileSync(path.join(sessionsDir, f), 'utf8')) // 只读，绝不写真实根
      if (!feats.userTexts.length && !feats.assistantTexts.length) continue
      assertConclusionFirst(feats, `真实 ${f}`)
      picked.push(f)
      if (picked.length >= 5) break
    }
    assert.ok(picked.length >= 5, `真实样本不足 5 条（取到 ${picked.length}）`)
  })

  // F12（2026-12-20）：推理残片不是结论。真实库里 3 条历史摘要把 "…ybe 2-3 short paragraphs.
  // Let me write final answer." / "GenUI content: - callout …" 当成了「结论」，召回时是纯噪声。
  await check('F12 推理残片不算结论：生成摘要时剥掉，真实结论保留', async () => {
    const raw = '…ybe 2-3 short paragraphs. Let me write final answer. 桌面整理已完成：文件已按类型收进 4 个新文件夹，快捷方式全部保留。'
    assert.equal(stripReasoningResidue(raw), '桌面整理已完成：文件已按类型收进 4 个新文件夹，快捷方式全部保留。')
    const env = 'Still disconnected at 12:56:03, three+ minutes after the user plugged in. Let me write the reply with evidence. GenUI content: - callout error: 链路仍然没起来'
    assert.equal(stripReasoningResidue(env), '')
    const s = summarize({
      userTexts: ['帮我对桌面图标进行整理'],
      assistantTexts: [`${raw} 最终共重排 27 个图标。`],
      toolNames: ['pwsh'], turns: 5, toolCalls: 12
    })
    assert.ok(s.summary.includes('桌面整理已完成'), `真实结论要保留：${s.summary}`)
    assert.ok(!/Let me write final answer|ybe 2-3|GenUI content/i.test(s.summary), `残片不该进摘要：${s.summary}`)
    const s2 = summarize({
      userTexts: ['当前电脑IP配置成172.19.1.198'],
      assistantTexts: [env],
      toolNames: ['pwsh'], turns: 3, toolCalls: 8
    })
    assert.ok(!/GenUI content|Let me write|Still disconnected/i.test(s2.summary), `全残片时不给结论：${s2.summary}`)
    assert.ok(!s2.summary.includes('结论：'), `不该留空结论段：${s2.summary}`)
  })

  // F11：宿主自己写的「审批策略变更」提示以 role=user 落进会话流，不是用户的话。
  // 真实库实测 18/35 份归档中招：标题、摘要的「需求：」段、诉求摘录都被它顶掉，
  // 召回词法还把它当高频实词（approval / policy / ask / never）。
  await check('F11 宿主审批提示不被当成用户消息', async () => {
    const notice = 'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".'
    const msg = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
    assert.ok(HARNESS_NOTICE_RE.test(notice), '正则应命中宿主提示')
    assert.equal(isInjectedMessage(msg(notice)), true, '纯宿主提示应判定为注入')
    assert.equal(isInjectedMessage(msg('行文方面再调整下，措辞正式些')), false, '真实用户话不应误判')
    // 与真实用户文本混在一条消息里：整条保留（有其他内容），但 cleanUserText 剥掉那一行
    assert.equal(isInjectedMessage(msg(`${notice}\n行文方面再调整下`)), false, '混有真实内容时不得整条丢弃')
    const cleaned = cleanUserText(`${notice}\n行文方面再调整下，措辞正式些`)
    assert.ok(!/approval policy/i.test(cleaned), `宿主提示行应被剥掉：${JSON.stringify(cleaned)}`)
    assert.ok(cleaned.includes('措辞正式些'), `真实用户行应保留：${JSON.stringify(cleaned)}`)
  })
}

// ---------------------------------------------------------------- 收尾
fs.rmSync(tmp, { recursive: true, force: true })
for (const [status, name, detail] of results) {
  console.log(`${status === 'PASS' ? '✅' : '❌'} ${name}${detail ? `\n   ${detail}` : ''}`)
}
const failed = results.filter((r) => r[0] === 'FAIL').length
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)

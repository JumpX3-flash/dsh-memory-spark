// dsh-memory-spark v3.2 归档价值门控自测（18-value-gate-spec §10/§11：V62–V68 / U123–U134 核心）
// 运行：node test/value-gate.test.mjs
// 若本机只有 DSH 桌面端自带的 Node，可将 node 换成本机 DSH 可执行文件的绝对路径并设置 ELECTRON_RUN_AS_NODE=1。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ensureLayout, runtimePaths, readJsonl, readJson } from '../lib/fs.js'
import { digestSession, replaySessions } from '../lib/archive.js'
import { judgeValue, extractValueSignals, classifyByLlm, VALUE_GATE_DEFAULTS } from '../lib/value-gate.js'
import { MemoryState } from '../lib/state.js'
import { resolveValueGateSettings, writeRuntimeConfig } from '../lib/config.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-vg-test-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

// ---- 事件构造 ----
function userText(text) {
  return { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } }
}
function userImage() {
  return { type: 'user/message', data: { role: 'user', content: [{ type: 'image', source: { kind: 'file', path: 'x.png' } }] } }
}
function assistantText(text) {
  return { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }
}
function toolCall(name = 'bash') {
  return { type: 'tool/call', data: { name } }
}
function turn() {
  return { type: 'turn/start', data: {} }
}
function snapshot(events) {
  return { session: { id: 's', cwd: 'C:/tmp', title: 't' }, events }
}
function sqFor(map) {
  return { readSession: async (id) => map[id] || snapshot([]) }
}
function featuresOf(events) {
  // 与 archive.extractFeatures 同构的最小实现（测试不依赖注入过滤细节）
  const userTexts = []
  const assistantTexts = []
  const toolNames = []
  let turns = 0
  let toolCalls = 0
  for (const e of events) {
    if (e.type === 'turn/start') turns++
    if (e.type === 'user/message') {
      const parts = e.data?.content || []
      const text = parts.map((p) => p.text || '').join('\n')
      if (text.trim()) userTexts.push(text)
    }
    if (e.type === 'assistant/message') {
      const text = (e.data?.message?.content || []).map((p) => p.text || '').join('\n')
      if (text.trim()) assistantTexts.push(text)
    }
    if (e.type === 'tool/call') { toolCalls++; toolNames.push(e.data?.name) }
  }
  return { userTexts, assistantTexts, toolNames, turns, toolCalls }
}
function signalsOf(events, cfg = {}) {
  const s = extractValueSignals(events, featuresOf(events), { ...VALUE_GATE_DEFAULTS, ...cfg })
  // social 判定用的社交上限来自配置（缺省=默认值；D-VG-01 起 config 真正生效）
  return judgeValue(s, { ...VALUE_GATE_DEFAULTS, ...cfg })
}

function fileTree(root) {
  const out = {}
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      const st = fs.statSync(full)
      if (st.isDirectory()) { if (name !== 'audit') walk(full); continue }
      const rel = path.relative(root, full).replace(/\\/g, '/')
      out[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(root)
  return out
}
function auditRows(root) {
  return readJsonl(runtimePaths(root).valueAuditFile)
}

// ============================================================ V62 规则
await test('V62 social-only → code=social；寒暄+任务 → 非 social 走打分', () => {
  const social = [turn(), userText('谢谢，辛苦了'), assistantText('不客气！')]
  assert.equal(signalsOf(social).code, 'social')
  // D-VG-01：valueSocialMaxChars 必须是活键——同一句寒暄（6 字符）默认=social，上限调到 5 → 不再判 social
  assert.equal(extractValueSignals(social, featuresOf(social)).socialOnly, true, '默认 40 字符内纯寒暄 → social')
  const raised = extractValueSignals(social, featuresOf(social), { ...VALUE_GATE_DEFAULTS, valueSocialMaxChars: 5 })
  assert.equal(raised.socialOnly, false, 'valueSocialMaxChars=5 时 6 字符寒暄不判 social（键生效）')
  assert.notEqual(signalsOf(social, { valueSocialMaxChars: 5 }).code, 'social', 'judgeValue 同样不再给 social 短路')
  const mixed = [turn(), userText('谢谢！另外帮我修一下构建报错'), assistantText('结论：构建报错是缺依赖，补上就能通过。'.repeat(8))]
  const s = extractValueSignals(mixed, featuresOf(mixed))
  assert.equal(s.socialOnly, false)
  const v = judgeValue(s, VALUE_GATE_DEFAULTS)
  assert.equal(v.pass, true, `mixed 应通过打分（task+outcome），实得 ${JSON.stringify(v)}`)
})

// ============================================================ D-VG-01 配置键生效
await test('D-VG-01 valueSocialMaxChars 是活键：默认→social，调到 5→不判 social（extract+judge 两段都生效）', () => {
  const social = [turn(), userText('谢谢，辛苦了'), assistantText('不客气！')]
  assert.equal(extractValueSignals(social, featuresOf(social)).socialOnly, true, '默认上限 40：6 字符寒暄 = social')
  const strict = { ...VALUE_GATE_DEFAULTS, valueSocialMaxChars: 5 }
  assert.equal(extractValueSignals(social, featuresOf(social), strict).socialOnly, false, '上限 5：同句不再 social')
  assert.notEqual(judgeValue(extractValueSignals(social, featuresOf(social), strict), strict).code, 'social', 'judgeValue 不再 social 短路')
  // 缺省参数（不传 cfg）= 默认值，保证旧调用兼容
  assert.equal(extractValueSignals(social, featuresOf(social)).socialOnly, true, '不传 cfg 时回默认值')
})

// ============================================================ V63 打分矩阵
await test('V63 打分：task 单独 skip；task+tool pass；pref 单独 pass；outcome 需 ≥120 字符', () => {
  // task 单独（userChars ≥ 8，1 轮，0 工具，无结论词）
  const taskOnly = [turn(), userText('怎么配置这个构建脚本'), assistantText('先看文档。')]
  assert.equal(signalsOf(taskOnly).code, 'no-signal')
  assert.equal(signalsOf(taskOnly).score, 1)

  const taskTool = [turn(), userText('帮我修这个 bug'), toolCall('bash'), toolCall('bash'), assistantText('修好了。')]
  assert.equal(signalsOf(taskTool).pass, true, 'task(1)+tool(2)=3')

  const prefOnly = [turn(), userText('以后不要用 PowerShell 写中文文件'), assistantText('记住。')]
  const pv = signalsOf(prefOnly)
  assert.equal(pv.pass, true)
  assert.ok(pv.parts.pref === 3)

  // outcome 需 assistantMaxChars ≥ 120
  const shortOut = [turn(), userText('改一下这个函数'), assistantText('完成')]
  assert.equal(signalsOf(shortOut).parts.outcome, 0)
  const longOut = [turn(), userText('改一下这个函数'), assistantText(`完成。${'细节说明'.repeat(40)}`)]
  assert.equal(signalsOf(longOut).parts.outcome, 2)
})

// ============================================================ V64 短消息惩罚
await test('V64 短消息 −1：pref 3→2 仍 pass；task 1→0 skip', () => {
  const shortPref = [turn(), userText('记住用 pnpm'), assistantText('好')]
  const sp = signalsOf(shortPref)
  assert.equal(sp.parts.pref, 3)
  assert.equal(sp.score, 2, '短消息惩罚后 3-1=2')
  assert.equal(sp.pass, true)

  const shortTask = [turn(), userText('改下'), assistantText('好')]
  const st = signalsOf(shortTask)
  assert.equal(st.score, 0)
  assert.equal(st.pass, false)
})

// ============================================================ V65 图片
await test('V65 image-only → image-only；图片+文本 → 正常打分', () => {
  const imgOnly = [turn(), userImage(), assistantText('收到')]
  assert.equal(signalsOf(imgOnly).code, 'image-only')

  const imgText = [turn(), userImage(), userText('这张图里的报错怎么修？'), assistantText('结论：这是用法错误，改成 X 即可。'.repeat(10))]
  const it = signalsOf(imgText)
  assert.notEqual(it.code, 'image-only')
  assert.equal(it.pass, true)
})

// ============================================================ V66 LLM 边界复核（stub）
function llmCtx(script) {
  return {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'm1' }) }
      if (name === 'llm') {
        return {
          async listProviders() { return ['stub'] },
          async listModels() { return ['m1'] },
          stream() {
            return (async function* () {
              if (script === 'throw') throw new Error('boom')
              if (script === 'valuable') yield { type: 'text-delta', text: 'valuable' }
              else yield { type: 'text-delta', text: 'skip' }
              yield { type: 'finish', usage: { inputTokens: 12, outputTokens: 1 } }
            })()
          }
        }
      }
      return undefined
    }
  }
}
async function digestWithLlm(root, sid, behavior, cfg = {}) {
  const events = [turn(), userText('这里这个报错怎么弄呢'), assistantText('这样。')] // score=1（task，够长不被罚）
  const sq = sqFor({ [sid]: snapshot(events) })
  const state = new MemoryState(root, { warn() {} })
  const res = await digestSession(root, sid, sq, { config: { archive: { valueGateLlm: true, ...cfg } }, state, ctx: llmCtx(behavior) })
  return { res, state, sq }
}

await test('V66 stub llm：valuable → pass + 审计 action:llm；skip → llm-skip；抛错 → 回退 no-signal', async () => {
  const r1 = newRoot('vg-llm-ok')
  const a = await digestWithLlm(r1, 's-ok', 'valuable')
  assert.ok(a.res?.episode, 'valuable 应写 episode')
  const rows1 = auditRows(r1)
  assert.ok(rows1.some((r) => r.action === 'llm' && r.llmVerdict === 'valuable' && r.code === 'ok'), JSON.stringify(rows1))

  const r2 = newRoot('vg-llm-skip')
  const b = await digestWithLlm(r2, 's-skip', 'skip')
  assert.equal(b.res?.skipped, true)
  assert.equal(b.res.reason, 'no-value:llm-skip')
  assert.ok(auditRows(r2).some((r) => r.action === 'llm' && r.code === 'llm-skip'))

  const r3 = newRoot('vg-llm-throw')
  const c = await digestWithLlm(r3, 's-throw', 'throw')
  assert.equal(c.res?.skipped, true)
  assert.equal(c.res.reason, 'no-value:no-signal')
})

// ============================================================ V67 + U134 零写入
await test('U123/U134 skip 零写入：除 audit 外文件字节/sha 完全一致', async () => {
  const root = newRoot('vg-zero')
  const before = fileTree(root)
  const state = new MemoryState(root, { warn() {} })
  const sq = sqFor({ s1: snapshot([turn(), userText('谢谢，辛苦了'), assistantText('不客气。')]) })
  const res = await digestSession(root, 's1', sq, { config: {}, state })
  assert.equal(res.skipped, true)
  assert.equal(res.reason, 'no-value:social')
  const after = fileTree(root)
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), '不得新增任何文件/目录（audit 已排除）')
  for (const k of Object.keys(before)) assert.equal(after[k], before[k], `${k} 字节变化`)
  assert.equal(readJsonl(runtimePaths(root).manifestFile).length, 0)
  assert.equal(fs.existsSync(path.join(runtimePaths(root).sessionsDir)), true)
  assert.equal(fs.readdirSync(runtimePaths(root).sessionsDir).length, 0)
  // 审计 1 行 skip
  const rows = auditRows(root)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].action, 'skip')
  assert.equal(rows[0].code, 'social')
  assert.ok(rows[0].signals && rows[0].signals.userChars > 0)
  // state 计数
  state.persist()
  const saved = readJson(runtimePaths(root).stateFile, {})
  assert.equal(saved.valueGate?.skipped, 1)
  assert.equal(saved.valueGate?.byReason?.social, 1)
})

await test('U125 短问短答 → no-signal + signals 全量落审计', async () => {
  const root = newRoot('vg-short')
  const state = new MemoryState(root, { warn() {} })
  const sq = sqFor({ s2: snapshot([turn(), userText('改下这个'), assistantText('好。')]) })
  const res = await digestSession(root, 's2', sq, { config: {}, state })
  assert.equal(res.reason, 'no-value:no-signal')
  const row = auditRows(root)[0]
  assert.equal(row.code, 'no-signal')
  for (const key of ['userChars', 'assistantChars', 'turns', 'toolCalls', 'taskHits', 'prefHits', 'decisionHits', 'outcomeHits']) {
    assert.ok(key in row.signals, `审计缺少 signals.${key}`)
  }
})

// ============================================================ U126/U127/U128 通过路径
await test('U126/U127/U128 pass：任务+工具 / 偏好 / 只有工具', async () => {
  const root = newRoot('vg-pass')
  const state = new MemoryState(root, { warn() {} })
  const map = {
    s3: snapshot([turn(), userText('帮我修这个 bug'), toolCall(), toolCall(), assistantText('已修复：原因是 ……'.repeat(8))]),
    s4: snapshot([turn(), userText('以后统一用 pnpm 安装依赖'), assistantText('记住。')]),
    s5: snapshot([turn(), toolCall(), toolCall(), toolCall(), assistantText('产出：报告已生成')])
  }
  const sq = sqFor(map)
  for (const sid of ['s3', 's4', 's5']) {
    const res = await digestSession(root, sid, sq, { config: {}, state })
    assert.ok(res?.episode, `${sid} 应通过（实得 ${JSON.stringify(res)}）`)
  }
  assert.equal(readJsonl(runtimePaths(root).manifestFile).length, 3)
  assert.equal(fs.readdirSync(runtimePaths(root).sessionsDir).length, 3)
  // 偏好会话摘要里能读到偏好句
  const md = fs.readFileSync(path.join(runtimePaths(root).sessionsDir, `${res1Id(root)}.md`), 'utf8')
  assert.match(md, /pnpm/)
  function res1Id(r) {
    const row = readJsonl(runtimePaths(r).manifestFile).find((x) => x.sessionId === 's4')
    return row.id
  }
})

// ============================================================ U130 开关关闭
await test('U130 valueGate=false → 回 v3.1 行为且不写 value-gate 审计', async () => {
  const root = newRoot('vg-off')
  const state = new MemoryState(root, { warn() {} })
  const sq = sqFor({ s6: snapshot([turn(), userText('谢谢，辛苦了'), assistantText('不客气。')]) })
  const res = await digestSession(root, 's6', sq, { config: { archive: { valueGate: false } }, state })
  assert.ok(res?.episode, '关闭门控后寒暄也应归档')
  assert.equal(auditRows(root).length, 0)
})

// ============================================================ U132 误杀恢复（replay 强制）
await test('U132 replay 强制绕过：skip 的会话可恢复 + 审计 bypass', async () => {
  const root = newRoot('vg-replay')
  const state = new MemoryState(root, { warn() {} })
  const events = [turn(), userText('谢谢，辛苦了'), assistantText('不客气。')]
  const sq = sqFor({ s7: snapshot(events) })
  const first = await digestSession(root, 's7', sq, { config: {}, state })
  assert.equal(first.skipped, true)
  // manifest 为空 → replay 的 targets 由调用方 ids 直接给（replaySessions 默认走 manifest）
  const r = await replaySessions(root, ['s7'], { sessionQuery: sq, logger: { warn() {}, info() {} }, config: {}, state })
  // replaySessions 只遍历 manifest → 空 manifest 不会重放；直接 force 验证强制路径
  void r
  const forced = await digestSession(root, 's7', sq, { force: true, config: {}, state })
  assert.ok(forced?.episode, 'force 应强制写 episode')
  const bypass = auditRows(root).find((x) => x.action === 'bypass')
  assert.ok(bypass && bypass.reason === 'replay')
})

// ============================================================ U133 已归档直通
await test('U133 已归档直通：valueMinScore=6 重跑仍写盘且 createdAt 不变', async () => {
  const root = newRoot('vg-direct')
  const state = new MemoryState(root, { warn() {} })
  const events = [turn(), userText('帮我修这个 bug'), toolCall(), assistantText('已修复：……'.repeat(8))]
  const sq = sqFor({ s8: snapshot(events) })
  const a = await digestSession(root, 's8', sq, { config: {}, state })
  assert.ok(a.episode)
  await new Promise((r) => setTimeout(r, 5))
  const b = await digestSession(root, 's8', sq, { config: { archive: { valueMinScore: 6 } }, state })
  assert.ok(b.episode)
  assert.equal(b.episode.createdAt, a.episode.createdAt)
  assert.equal(readJsonl(runtimePaths(root).manifestFile).length, 1)
})

// ============================================================ 配置解析 / 运行时开关
await test('config：resolveValueGateSettings 默认值 + config.json 覆盖 + 非法值 clamp', () => {
  const root = newRoot('vg-cfg')
  const d = resolveValueGateSettings(root, {})
  assert.equal(d.valueGate, true)
  assert.equal(d.valueMinScore, 2)
  assert.equal(d.valueMinUserChars, 8)
  assert.equal(d.valueMinAssistantChars, 120)
  assert.equal(d.valueGateLlm, false)
  const w = writeRuntimeConfig(root, { archive: { valueGate: false, valueMinScore: 99, valueGateLlm: true } })
  assert.equal(w.ok, true)
  const r = resolveValueGateSettings(root, {})
  assert.equal(r.valueGate, false)
  assert.equal(r.valueMinScore, 6, 'clamp 到 6')
  assert.equal(r.valueGateLlm, true)
  const bad = writeRuntimeConfig(root, { archive: { valueGate: 'yes' } })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'E_BAD_REQUEST')
})

await test('审计 rotate：> 阈值只保留最后 N 行', async () => {
  const root = newRoot('vg-rotate')
  const state = new MemoryState(root, { warn() {} })
  const sq = sqFor({
    s9: snapshot([turn(), userText('谢谢'), assistantText('好')])
  })
  // 直接压入 30 行再 rotate（keepLines=10）
  const file = runtimePaths(root).valueAuditFile
  fs.writeFileSync(file, Array.from({ length: 30 }, (_, i) => JSON.stringify({ ts: 'x', action: 'skip', code: 'social', sessionId: `r${i}` })).join('\n') + '\n', 'utf8')
  const { rotateAuditIfNeeded } = await import('../lib/value-gate.js')
  const rotated = rotateAuditIfNeeded(root, { maxBytes: 1, keepLines: 10 })
  assert.equal(rotated, true)
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 10)
  void state; void sq
})

// ---- v1.5.2 classifyByLlm：真实流协议（content 块数组 / 顶层 reason / block-end 兜底）----
await test('v1.5.2 classifyByLlm：请求按真实协议（content 块数组、无 purpose），block-end 也能判 valuable', async () => {
  let seen = null
  const llm = {
    async *stream(opts) {
      seen = opts
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', index: 0, text: 'valuable' } }
      yield { type: 'usage', usage: { outputTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const ctx = { get: (n) => (n === 'llm' ? llm : (n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) } : null)) }
  const r = await classifyByLlm(ctx, { signals: { firstUserText: '用户问题', lastAssistantTail: '助手结论' } })
  assert.equal(r.ok, true)
  assert.equal(r.verdict, 'valuable')
  assert.equal(seen.messages.length, 1)
  assert.equal(seen.messages[0].role, 'user')
  assert.ok(Array.isArray(seen.messages[0].content))
  assert.equal(seen.messages[0].content[0].type, 'text')
  assert.ok(seen.messages[0].content[0].text.includes('用户问题'))
  assert.equal('purpose' in seen, false)
})

await test('v1.5.2 classifyByLlm：顶层 reason.error → llm-error（带 failure 文案），不再误报 empty', async () => {
  const llm = {
    async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'E', message: 'gate down' } } } }
  }
  const ctx = { get: (n) => (n === 'llm' ? llm : (n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'stub', model: 'stub-1' }) } : null)) }
  const r = await classifyByLlm(ctx, { signals: {} })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'llm-error')
  assert.equal(r.error, 'gate down')
})

// ============================================================ 汇总
for (const [status, name, err] of results) {
  console.log(`${status} ${name}${err ? ` :: ${err}` : ''}`)
}
console.log(`\n${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(passed === results.length ? 0 : 1)

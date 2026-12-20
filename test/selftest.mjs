/**
 * 自测（不依赖 DSH 宿主，直接跑 lib 模块）。
 * 覆盖 03-spec 的 V1–V10 与 03-review 的 ISSUE-1/2/3/4、V3b、V8 降级分支。
 * 运行：node test/selftest.mjs
 */

import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { ensureLayout, runtimePaths, readJsonl, writeJsonlAtomic, appendJsonl, nowIso } from '../lib/fs.js'
import { MemoryState } from '../lib/state.js'
import { correctPreference, searchMemories, readMemory, writeTriggerIndex } from '../lib/router.js'
import { createPreStepHandler } from '../lib/inject.js'
import { isArchiveEnabled, isAutoEnabled, readRuntimeConfig, writeRuntimeConfig } from '../lib/config.js'
import { digestSession, rebuildFromManifest, episodeId, extractFeatures, summarize, extractCapabilitiesForSession, replaySessions } from '../lib/archive.js'
import { extractFromEvents } from '../lib/capability-extract.js'
import { loadCapabilities, readScript, writeCapabilityVersion, deleteCapability } from '../lib/capability.js'
import { assertUsableRoot } from '../lib/root.js'
import { ArchiveScheduler } from '../lib/scheduler.js'
import { tokenizeAll } from '../lib/lexical.js'
import { cjkTokens } from '../lib/lexical-stopwords.js'
import { derivePreferences, collectTriggerRows, syncIndexes } from '../lib/router.js'
import { createHash } from 'node:crypto'
import { migrateRoot, pointerFile, readPointer, resolveRoot } from '../lib/root.js'
import { buildState } from '../lib/http.js'
import { clean } from '../lib/protocol.js'
import { DOMAINS, cleanTitle, sanitizeTriggers, classifyDoc } from '../lib/classify.js'
import { encodeSessionSegment } from '../lib/session-segment.js'
import { digestTrashEntry, scanTrashOnce, readTrashIndex } from '../lib/trash-watch.js'
import { resolveDshHome, trashRootOf } from '../lib/trash-reader.js'
import { healthReport } from '../lib/health.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// t15：fixture 放系统临时目录并退出即清，绝不留在工作树里（.selftest-tmp 是历史遗留，不再使用）
const WORK = mkdtempSync(path.join(os.tmpdir(), 'dml-selftest-'))
process.on('exit', () => { try { rmSync(WORK, { recursive: true, force: true }) } catch { /* ignore */ } })
const ROOT = path.join(WORK, 'memory')

let pass = 0
const failures = []
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`) } else { failures.push({ name, detail }); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
function eq(name, actual, expected) { check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`) }

const log = { info() {}, warn() {} }

function fakeLog(overrides = {}) {
  return {
    readSession: async (sessionId) => ({
      session: { id: sessionId, cwd: 'C:/work/demo' },
      inheritedEventCount: 0,
      events: [
        { type: 'turn/start', seq: 1, time: nowIso(), data: {} },
        { type: 'user/message', seq: 2, time: nowIso(), data: { role: 'user', content: [{ type: 'text', text: '把归档后的对话做成长期记忆，先调研现成插件，再落地实现' }] } },
        { type: 'tool/call', seq: 3, time: nowIso(), data: { turn: 1, step: 1, callId: 'c1', name: 'web_search', arguments: '{}' } },
        { type: 'assistant/message', seq: 4, time: nowIso(), data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '结论：自建 thin bundle dsh-memory-spark，记忆区放 ~/.dsh/memory' }] } } },
        { type: 'turn/end', seq: 5, time: nowIso(), data: {} }
      ],
      ...overrides
    })
  }
}

async function main() {
  mkdirSync(WORK, { recursive: true })
  ensureLayout(ROOT)
  const p = runtimePaths(ROOT)
  const state = new MemoryState(ROOT, log)

  // ---------- 种子数据：两条偏好 ----------
  correctPreference(ROOT, { key: '包管理器', value: '只用 pnpm，禁止 npm/yarn', triggers: ['pnpm', 'npm', 'yarn', '安装依赖'], tags: ['deploy'], scope: 'global' })
  correctPreference(ROOT, { key: '记忆区位置', value: 'C:/Users/example/.dsh/memory', triggers: ['记忆', 'memory', '索引'], tags: ['memory'] })

  // ---------- V1 命中：开场召回 ----------
  const handler = createPreStepHandler({ root: ROOT, config: {}, state, logger: log })
  let nextCalled = 0
  const decision1 = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '用 pnpm 安装依赖报错了' }] }], startsRequestSeries: true }
  const out1 = await handler({ turn: 1, step: 1, agent: { id: 'sess-hit' } }, async () => { nextCalled++; return decision1 })
  const text1 = out1.messages?.[0]?.content?.[0]?.text || ''
  check('V1 命中注入（含标记）', text1.includes('<!-- dsh-memory-spark:recall -->'), text1.slice(0, 80))
  check('V1 命中内容正确', text1.includes('pnpm') || text1.includes('包管理器'), text1.slice(0, 200))
  check('V1 保留 startsRequestSeries', out1.startsRequestSeries === true)
  check('V1 保留原消息', out1.messages[0].content.length === 2)
  eq('V1 next 只调用一次', nextCalled, 1)
  const out1b = await handler({ turn: 1, step: 1, agent: { id: 'sess-hit' } }, async () => decision1)
  check('V1 同会话二次调用不重复注入', (out1b.messages?.[0]?.content?.[0]?.text || '').includes('recall') === false)

  // ---------- V2 未命中：v4 ② 起仍携带「使用者侧写常驻摘要」（不再零注入） ----------
  const decision2 = { kind: 'enter', messages: [{ role: 'user', content: '今天北京天气怎么样' }] }
  const out2 = await handler({ turn: 1, step: 1, agent: { id: 'sess-miss' } }, async () => decision2)
  const missText2 = out2?.messages?.[0]?.content?.[0]?.text || ''
  check('V2 未命中仅携常驻侧写摘要（无召回段）',
    out2 !== decision2 && missText2.startsWith('<!-- dsh-memory-spark:recall -->') && missText2.includes('使用者侧写') && !missText2.includes('## 记忆召回'),
    missText2.slice(0, 160))
  check('V2 未命中保留用户原文', (out2?.messages?.[0]?.content?.[1]?.text || '') === '今天北京天气怎么样')
  check('V2 未命中写入 miss 审计', state.missLog.some((m) => m.sessionId === 'sess-miss'))

  // ---------- V2b 非「回合首步」不注入 ----------
  const decision3 = { kind: 'enter', messages: [{ role: 'user', content: 'pnpm 又报错了' }] }
  const out3 = await handler({ turn: 2, step: 2, agent: { id: 'sess-step2' } }, async () => decision3)
  check('V2b step≠1 且无新意图消息 → 不注入（v2.1 起：重复意图不注入）', out3 === decision3)

  // ---------- ISSUE-2：reject 决策原样返回 ----------
  const reject = { kind: 'reject', reason: 'blocked' }
  const out4 = await handler({ turn: 1, step: 1, agent: { id: 'sess-reject' } }, async () => reject)
  check('ISSUE-2 reject 原样返回（不 spread）', out4 === reject && !('messages' in out4))

  // ---------- V9a fork/resume：turn>1 但 step=1 仍应召回（04c 缺陷 A）----------
  const forkDecision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'pnpm 安装依赖又失败了' }] }] }
  const outFork = await handler({ turn: 15, step: 1, agent: { id: 'sess-fork' } }, async () => forkDecision)
  check('V9a fork/resume（turn=15,step=1）命中注入', (outFork.messages?.[0]?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'))

  // ---------- V9b 前插 plugin:/runtime-context 消息不影响查询（04c 缺陷 B）----------
  const prefixed = {
    kind: 'enter',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'plugin:/runtime-context 以下是运行时说明，请忽略' }] },
      { role: 'user', content: [{ type: 'text', text: 'pnpm 安装依赖报错了怎么修' }] }
    ]
  }
  const outPrefixed = await handler({ turn: 1, step: 1, agent: { id: 'sess-prefixed' } }, async () => prefixed)
  const prefixedText = outPrefixed.messages?.[1]?.content?.[0]?.text || ''
  const prefixedHead = outPrefixed.messages?.[0]?.content?.[0]?.text || ''
  check('V9b 前插消息时仍按最后一条 user 命中（注入落在意图消息，t20-F3）',
    prefixedText.includes('dsh-memory-spark:recall') && /pnpm|包管理器/.test(prefixedText) && prefixedHead.startsWith('plugin:/runtime-context'),
    prefixedText.slice(0, 120))

  // ---------- V9c 同会话第二个用户回合（turn2）仍可召回（04c 缺陷 C）----------
  const turn2Decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'pnpm 安装依赖又报错了' }] }] }
  const outTurn2 = await handler({ turn: 2, step: 1, agent: { id: 'sess-hit' } }, async () => turn2Decision)
  check('V9c 同会话 turn2 再次命中（去重键 sessionId#turn）', (outTurn2.messages?.[0]?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'))
  const outTurn2b = await handler({ turn: 2, step: 1, agent: { id: 'sess-hit' } }, async () => turn2Decision)
  check('V9c 同 turn 重复调用仍去重', outTurn2b === turn2Decision)

  // ---------- V9d 未命中仍零注入；V9e 空 messages 原样返回 ----------
  const missFork = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '今天北京天气怎么样' }] }] }
  const outMissFork = await handler({ turn: 9, step: 1, agent: { id: 'sess-miss-fork' } }, async () => missFork)
  const missForkText = outMissFork?.messages?.[0]?.content?.[0]?.text || ''
  check('V9d 未命中仅携常驻侧写摘要（无召回段）',
    outMissFork !== missFork && missForkText.startsWith('<!-- dsh-memory-spark:recall -->') && missForkText.includes('使用者侧写') && !missForkText.includes('## 记忆召回'),
    missForkText.slice(0, 160))
  const empty = { kind: 'enter', messages: [] }
  const outEmpty = await handler({ turn: 1, step: 1, agent: { id: 'sess-empty' } }, async () => empty)
  check('V9e 空 messages 原样返回', outEmpty === empty)

  // ---------- t14 主开关：config fail-open / off 零注入 / off→on 恢复 ----------
  eq('t14 config 缺省=开启（fail-open）', readRuntimeConfig(ROOT).enabled, true)
  writeFileSync(path.join(ROOT, 'config.json'), '{ 这不是 JSON', 'utf8')
  eq('t14 config 损坏仍按开启（fail-open）', isAutoEnabled(ROOT), true)
  const wr = writeRuntimeConfig(ROOT, { enabled: false })
  check('t14 写开关成功', wr.ok === true && wr.config.enabled === false, JSON.stringify(wr))
  check('t14 原子写无 tmp 残留', existsSync(path.join(ROOT, 'config.json.tmp')) === false)
  eq('t14 落盘内容可解析', JSON.parse(readFileSync(path.join(ROOT, 'config.json'), 'utf8')).enabled, false)

  const missBefore = state.missLog.length
  const offDecision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'pnpm 安装依赖报错了' }] }] }
  const outOff = await handler({ turn: 1, step: 1, agent: { id: 'sess-off' } }, async () => offDecision)
  check('t14 关闭时零注入（同引用）', outOff === offDecision)
  eq('t14 关闭时不记 miss（.state 不出现半注入记录）', state.missLog.length, missBefore)
  check('t14 关闭时归档门关', isArchiveEnabled(ROOT, {}) === false)
  check('t14 关闭时手动检索仍可用', searchMemories(ROOT, 'pnpm 安装依赖', {}).hits.length > 0)

  writeRuntimeConfig(ROOT, { enabled: true })
  const onDecision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'pnpm 安装依赖报错了' }] }] }
  const outOn = await handler({ turn: 1, step: 1, agent: { id: 'sess-on' } }, async () => onDecision)
  check('t14 重新开启后免重启恢复注入', (outOn.messages?.[0]?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'))
  check('t14 重新开启后归档门开', isArchiveEnabled(ROOT, {}) === true)
  check('t14 插件级 archive.enabled=false 优先关闭', isArchiveEnabled(ROOT, { archive: { enabled: false } }) === false)

  // ---------- t19 诊断日志 + 真实插话形状（05-VERIFY D6） ----------
  const dbgFile = path.join(ROOT, '.debug-prestep.jsonl')
  rmSync(dbgFile, { force: true })
  const quietDecision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'pnpm 安装依赖又报错了' }] }] }
  await handler({ turn: 3, step: 1, agent: { id: 'sess-dbg-off' } }, async () => quietDecision)
  check('t19 debug 默认关闭：不写 .debug-prestep.jsonl', existsSync(dbgFile) === false)

  const wrDebug = writeRuntimeConfig(ROOT, { debug: true })
  check('t19 debug 开关可写（白名单）', wrDebug.ok === true && wrDebug.config.debug === true, JSON.stringify(wrDebug))
  const wrBad = writeRuntimeConfig(ROOT, { debug: 'yes' })
  check('t19 debug 非布尔被拒', wrBad.ok === false && wrBad.code === 'E_BAD_REQUEST', JSON.stringify(wrBad))
  const wrUnknown = writeRuntimeConfig(ROOT, { enabled: true, evil: 'x' })
  check('t19 未知字段被过滤（不写任意 JSON）',
    wrUnknown.ok === true && !('evil' in readRuntimeConfig(ROOT)), JSON.stringify(readRuntimeConfig(ROOT)))

  // 真实形状（会话 ac3c54e5 seq904）：图片块 + 文本块，尾部还有 time-context（role=user）
  const realShape = {
    kind: 'enter',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'sha256:probe', mediaType: 'image/png', width: 1156, height: 846 } },
          { type: 'text', text: '记忆区路径要对应电脑真实路径，并可检索更换地址' }
        ]
      },
      { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '<system-reminder>Time sampled</system-reminder>' }] }
    ]
  }
  const outDbg = await handler({ turn: 21, step: 1, agent: { id: 'sess-dbg-hit' } }, async () => realShape)
  check('t19 图片+文本+尾部 time-context 仍按用户正文命中',
    (outDbg.messages?.[0]?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'),
    (outDbg.messages?.[0]?.content?.[0]?.text || '').slice(0, 100))
  const dbgRows = readFileSync(dbgFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const hitRow = dbgRows.find((r) => r.sessionId === 'sess-dbg-hit')
  check('t19 诊断日志记录命中（turn/step/n/outcome/intent）',
    !!hitRow && hitRow.outcome === 'hit' && hitRow.turn === 21 && hitRow.step === 1 && hitRow.n === 2 &&
      String(hitRow.intent).startsWith('记忆区路径'), JSON.stringify(hitRow))

  // 真实「忙碌中插话」形状（会话 ac3c54e5 seq904：turn=21 step=2，用户消息并入同一回合后继步）
  // v2.1 §16：同回合 step=2 出现"新"用户消息（忙碌插话）→ 允许迷你注入；同一条消息重复 → 不注入
  const midTurn = {
    kind: 'enter',
    messages: [
      realShape.messages[0],
      { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '<system-reminder>Time sampled</system-reminder>' }] },
      { role: 'user', content: [{ type: 'text', text: '记忆库路径要对应电脑真实路径，另外怎么重建索引？' }] }
    ]
  }
  const outMid = await handler({ turn: 22, step: 2, agent: { id: 'sess-dbg-mid' } }, async () => midTurn)
  check('t19/v2.1 忙碌插话（step=2 新消息）允许迷你注入',
    outMid !== midTurn && (outMid.messages?.[2]?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'),
    (outMid.messages?.[2]?.content?.[0]?.text || '').slice(0, 100))
  const midRow = readFileSync(dbgFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .find((r) => r.sessionId === 'sess-dbg-mid')
  check('t19/v2.1 诊断日志记录插话命中与预算字段',
    !!midRow && midRow.outcome === 'hit' && midRow.step === 2, JSON.stringify(midRow))

  // step=2 但没有新的用户消息（时间提示不算）→ repeat-intent
  const midSame = {
    kind: 'enter',
    messages: [
      realShape.messages[0],
      { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '<system-reminder>Time sampled</system-reminder>' }] }
    ]
  }
  const outSame = await handler({ turn: 24, step: 2, agent: { id: 'sess-dbg-same' } }, async () => midSame)
  check('t19/v2.1 step2 无新用户消息 → 不注入', outSame === midSame)

  // 纯图片（无文本）→ 查询过短，静默跳过但留诊断
  const imageOnly = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:only' } }] }] }
  const outImg = await handler({ turn: 23, step: 1, agent: { id: 'sess-dbg-img' } }, async () => imageOnly)
  check('t19 纯图片消息 fail open（零注入）', outImg === imageOnly)
  const imgRow = readFileSync(dbgFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .find((r) => r.sessionId === 'sess-dbg-img')
  check('t19/v2.1 纯图片记录 no-intent（v2.1 起优先取有文本的用户消息）', !!imgRow && imgRow.outcome === 'no-intent', JSON.stringify(imgRow))
  writeRuntimeConfig(ROOT, { debug: false })

  // ---------- V5 纠正：supersede 且不再召回旧值 ----------
  correctPreference(ROOT, { key: '包管理器', value: '改用 cargo（这是纠正后的新值）', triggers: ['pnpm', '安装依赖'], tags: ['deploy'] })
  const prefs = readJsonl(p.preferencesFile)
  const sameKey = prefs.filter((r) => r.key === '包管理器')
  eq('V5 同 key 两条历史', sameKey.length, 2)
  const active = sameKey.find((r) => r.status === 'active')
  const old = sameKey.find((r) => r.status === 'superseded')
  check('V5 旧值被 supersede 且指针指向新 id', !!old && old.superseded_by === active.id, JSON.stringify({ old: old?.superseded_by, active: active?.id }))
  const r5 = searchMemories(ROOT, 'pnpm 安装依赖', {})
  const prefHit = r5.hits.find((h) => h.kind === 'pref' && h.title === '包管理器')
  check('V5 召回只给新值', !!prefHit && prefHit.text.includes('cargo'), prefHit?.text)

  // ---------- V3 归档：幂等 ----------
  const sq = fakeLog()
  // v3.2 起归档默认过价值门控；本套测归档/注入语义，门控有独立套件（value-gate.test.mjs），此处显式关掉
  const GATE_OFF = { config: { archive: { valueGate: false } } }
  const d1 = await digestSession(ROOT, 'sess-arch-1', sq, GATE_OFF)
  const d2 = await digestSession(ROOT, 'sess-arch-1', sq, GATE_OFF)
  const idxRows = readJsonl(p.indexFile).filter((r) => r.sessionId === 'sess-arch-1')
  eq('V3 重复归档只留一条索引', idxRows.length, 1)
  eq('V3 重复归档 id 稳定', d1.episode.id, d2.episode.id)
  eq('V3 manifest 只有一条', readJsonl(p.manifestFile).filter((r) => r.sessionId === 'sess-arch-1').length, 1)
  check('V3 会话 md 已生成', existsSync(path.join(p.sessionsDir, `${d1.episode.id}.md`)))
  check('V3 摘要非空且含关键词', d1.episode.summary.length > 10 && d1.episode.summary.includes('归档'), d1.episode.summary.slice(0, 120))
  check('V3 triggers 非空', d1.episode.triggers.length > 0, JSON.stringify(d1.episode.triggers))
  const r3 = searchMemories(ROOT, '归档 长期记忆 插件', {})
  check('V3 归档后能被检索命中', r3.hits.some((h) => h.kind === 'ep'), JSON.stringify(r3.hits.map((h) => h.id)))
  const readBack = readMemory(ROOT, d1.episode.id)
  check('V3 memory_read 能下钻到 md', readBack.ok && readBack.content.includes('## 摘要'), readBack.ok ? '' : readBack.error)

  // ---------- V3b 无 sessionQuery 降级 ----------
  let v3bCode = ''
  try { await digestSession(ROOT, 'sess-x', undefined) } catch (err) { v3bCode = err.code || '' }
  eq('V3b 无 sessionQuery 抛 NO_SESSION_QUERY', v3bCode, 'NO_SESSION_QUERY')

  // ---------- ISSUE-3：rebuild 只依赖 manifest ----------
  writeJsonlAtomic(p.indexFile, [])
  const rebuilt = rebuildFromManifest(ROOT, {})
  const afterRebuild = readJsonl(p.indexFile)
  eq('ISSUE-3 rebuild 从 manifest 恢复索引', afterRebuild.length, readJsonl(p.manifestFile).length)
  check('ISSUE-3 rebuild 计数正确', rebuilt.episodes === afterRebuild.length, JSON.stringify(rebuilt))
  check('ISSUE-3 trigger 倒排已写', readFileSync(p.triggersFile, 'utf8').split('\n').filter(Boolean).length > 0)

  // ---------- ISSUE-4：seenRaw 从 raw 文件重建（重启后不重复写） ----------
  const rawRows = readJsonl(p.preferencesRawFile)
  const state2 = new MemoryState(ROOT, log)
  check('ISSUE-4 新实例能从 raw 重建 seenRaw', state2.seenRaw.size === rawRows.length, `${state2.seenRaw.size} vs ${rawRows.length}`)
  const dupEntry = { at: rawRows[0].at, action: 'set', key: rawRows[0].key, value: rawRows[0].value }
  check('ISSUE-4 相同 raw 被识别为已存在', state2.hasRaw(dupEntry))

  // ---------- 密钥不入库 ----------
  const sqSecret = fakeLog({
    events: [
      { type: 'user/message', seq: 1, time: nowIso(), data: { role: 'user', content: [{ type: 'text', text: '帮我配 key sk-ABCDEFGHIJKLMNOPQRSTUV123456 和 password: hunter2hunter2' }] } },
      { type: 'assistant/message', seq: 2, time: nowIso(), data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } }
    ]
  })
  const dSecret = await digestSession(ROOT, 'sess-secret', sqSecret, GATE_OFF)
  const md = readFileSync(path.join(p.sessionsDir, `${dSecret.episode.id}.md`), 'utf8')
  check('红线 密钥已脱敏（sk-）', !md.includes('sk-ABCDEFGHIJKLMNOPQRSTUV123456'), md.slice(0, 120))
  check('红线 密钥已脱敏（password）', !md.includes('hunter2hunter2'))
  check('红线 脱敏占位存在', md.includes('[REDACTED'))

  // ---------- V7 预算上限（字符） ----------
  for (let i = 0; i < 20; i++) {
    correctPreference(ROOT, { key: `预算键-${i}`, value: `预算测试的值 ${i} `.repeat(10), triggers: ['预算测试'], tags: ['budget'] })
  }
  const r7 = searchMemories(ROOT, '预算测试', { maxChars: 1200 })
  check('V7 注入文本不超过 1200 字符', r7.chars <= 1200, `chars=${r7.chars}`)

  // ---------- ISSUE-1：enqueue 不写盘，persist 在 worker ----------
  const sched = new ArchiveScheduler({ root: ROOT, build: (sid) => digestSession(ROOT, sid, sq, GATE_OFF), logger: log })
  sched.enqueue('sess-sched-1')
  const jobsNow = readdirSync(p.jobsDir).filter((f) => f.endsWith('.json'))
  eq('ISSUE-1 enqueue 同步段不落盘', jobsNow.length, 0)
  const drain1 = await sched.drain()
  eq('ISSUE-1 worker 处理 1 个任务', drain1.processed, 1)
  eq('ISSUE-1 job 文件处理完即删', readdirSync(p.jobsDir).filter((f) => f.endsWith('.json')).length, 0)
  check('ISSUE-1 归档结果落库', readJsonl(p.indexFile).some((r) => r.sessionId === 'sess-sched-1'))

  // ---------- V8 双 worker 并发（租约） ----------
  const a = new ArchiveScheduler({ root: ROOT, build: (sid) => digestSession(ROOT, sid, sq, GATE_OFF), logger: log })
  const b = new ArchiveScheduler({ root: ROOT, build: (sid) => digestSession(ROOT, sid, sq, GATE_OFF), logger: log })
  a.enqueue('sess-race'); b.enqueue('sess-race')
  const [ra, rb] = await Promise.all([a.drain(), b.drain()])
  eq('V8 双 worker 合计只处理一次', ra.processed + rb.processed, 1)
  eq('V8 幂等：索引仍只有一条', readJsonl(p.indexFile).filter((r) => r.sessionId === 'sess-race').length, 1)

  // ---------- 未知消息形状 fail open ----------
  const weird = { kind: 'enter', messages: [{ role: 'user' }] }
  const out7 = await handler({ turn: 1, step: 1, agent: { id: 'sess-weird' } }, async () => weird)
  check('D6 未知消息形状 fail open', out7 === weird)

  // ---------- ISSUE-6：标记检测只看首条 user 消息（04b 补测） ----------
  {
    const { hasRecallMarker } = await import('../lib/protocol.js')
    const MARK = '<!-- dsh-memory-spark:recall -->'
    const sysOnly = [
      { role: 'system', content: [{ type: 'text', text: `说明：注入块以 ${MARK} 开头` }] },
      { role: 'user', content: [{ type: 'text', text: '包管理器用什么' }] }
    ]
    check('ISSUE-6 系统提示提到标记不算已注入', hasRecallMarker(sysOnly) === false)
    check('ISSUE-6 首条 user 带标记才算已注入',
      hasRecallMarker([{ role: 'user', content: [{ type: 'text', text: `${MARK}\nxxx` }] }]) === true)
    check('ISSUE-6 string 形状首条 user 带标记也算',
      hasRecallMarker([{ role: 'user', content: `${MARK}\nxxx` }]) === true)

    // 端到端：messages 里带 system（含标记串）时仍然要注入
    const withSys = [{ role: 'system', content: [{ type: 'text', text: `提示：${MARK} 是块首标记` }] },
      { role: 'user', content: [{ type: 'text', text: '包管理器怎么装依赖' }] }]
    const dec = await handler({ turn: 1, step: 1, agent: { id: 'sess-issue6' } }, async () => ({ kind: 'enter', messages: withSys }))
    const injectedUser = dec.messages?.find((m) => m.role === 'user')
    const injected = injectedUser?.content?.[0]?.text || ''
    check('ISSUE-6 有 system 提示时首轮仍注入到首条 user 消息',
      injected.startsWith(MARK) && dec.messages.length === 2 && dec.messages[0].content[0].text.includes('提示：'),
      injected.slice(0, 60))
  }

  // ---------- ISSUE-5：3 字以上 trigger 可命中（04b 补测） ----------
  {
    const r = searchMemories(ROOT, '包管理器用什么装依赖', {})
    check('ISSUE-5 三字 trigger 命中', r.hits.length > 0, JSON.stringify(r.queryTokens))
  }

  // ---------- 05-VERIFY D3：宿主真实首步消息形状（尾部 time-context 提醒） ----------
  {
    const { pickIntentMessage } = await import('../lib/inject.js')
    // 真实形状（会话 3e97d393 的 seq10–14，全部 role=user）：
    //   plugin:dsh-vision-router → 用户意图 → runtime-context → skill-catalog → time-context
    const realShape = () => [
      { role: 'user', id: 'u-plugin', source: { kind: 'plugin:dsh-vision-router', form: 'text' },
        content: [{ type: 'text', text: '[DVR image-history format: stable-v2]' }] },
      { role: 'user', id: 'u-intent', source: { kind: 'agent-message', form: 'relay' },
        content: [{ type: 'text', text: '包管理器用什么装依赖，顺便看下记忆区' }] },
      { role: 'user', id: 'u-runtime', source: { kind: 'runtime-context', form: 'snapshot' },
        content: [{ type: 'text', text: '<system-reminder>session info</system-reminder>' }] },
      { role: 'user', id: 'u-skill', source: { kind: 'skill-catalog', form: 'catalog' },
        content: [{ type: 'text', text: 'available skills...' }] },
      { role: 'user', id: 'u-time', source: { kind: 'time-context', form: 'snapshot' },
        content: [{ type: 'text', text: '<system-reminder>Time sampled while preparing turn 1, step 1</system-reminder>' }] }
    ]
    const picked = pickIntentMessage(realShape())
    check('D3 真实首步形状：取到用户意图而非尾部提醒', picked?.id === 'u-intent', String(picked?.id))

    // t20-F2：全是注入块 → 没有用户意图，返回 null（全注入模式不再拿提醒文本当查询）
    const allInjected = [
      { role: 'user', id: 'x1', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>a</system-reminder>' }] },
      { role: 'user', id: 'x2', source: { kind: 'time-context' }, content: [{ type: 'text', text: '<system-reminder>b</system-reminder>' }] }
    ]
    check('F2 全为注入块时返回 null', pickIntentMessage(allInjected) === null)
    {
      const bare = { kind: 'enter', messages: allInjected }
      const out = await handler({ turn: 1, step: 1, agent: { id: 'sess-all-injected' } }, async () => bare)
      check('F2 全注入回合零注入（决策原样返回）', out === bare && out.messages === allInjected)
    }
    check('D3 无 user 消息返回 null', pickIntentMessage([{ role: 'system', content: 'x' }]) === null)

    // 端到端：真实形状下首个用户回合能命中并注入，且提醒/目录消息保持原样
    const dec = await handler({ turn: 1, step: 1, agent: { id: 'sess-real-shape' } }, async () => ({ kind: 'enter', messages: realShape() }))
    const pluginKept = (dec.messages?.find((m) => m.id === 'u-plugin')?.content?.[0]?.text) || ''
    const injected = (dec.messages?.find((m) => m.id === 'u-intent')?.content?.[0]?.text) || ''
    const timeKept = dec.messages?.find((m) => m.id === 'u-time')?.content?.[0]?.text || ''
    check('D3 真实形状首步注入命中（落在意图消息上，t20-F3）', injected.includes('dsh-memory-spark:recall'), injected.slice(0, 60))
    check('F3 宿主 plugin 块不被改写', pluginKept === '[DVR image-history format: stable-v2]', pluginKept)
    {
      const { hasRecallMarker } = await import('../lib/protocol.js')
      const intent = dec.messages?.find((m) => m.id === 'u-intent')
      check('F3 标记判据跟着意图消息走', hasRecallMarker(dec.messages, intent) === true)
      // 只有 plugin 块被写成标记、意图消息未变 → 不算已注入（旧实现会误判）
      const fake = realShape().map((m) => (m.id === 'u-plugin' ? { ...m, content: [{ type: 'text', text: `${'<!-- dsh-memory-spark:recall -->'}\nx` }] } : m))
      check('F3 plugin 块上的标记不算意图已注入', hasRecallMarker(fake, fake.find((m) => m.id === 'u-intent')) === false)
    }
    check('D3 注入后尾部 time-context 原样保留', timeKept.includes('Time sampled'), timeKept.slice(0, 40))
    check('D3 真实形状不改写非首条消息数量', dec.messages?.length === 5, String(dec.messages?.length))
  }

  // ---------- 05-VERIFY D2：triggers.tsv 计数（/state 契约字段） ----------
  {
    const { countTsvRows } = await import('../lib/http.js')
    const tsvFile = path.join(ROOT, 'tsv-count-probe.tsv')
    writeFileSync(tsvFile, 'a\tb\tc\nd\te\tf\n\n', 'utf8')
    check('D2 TSV 按非空行计数', countTsvRows(tsvFile) === 2, String(countTsvRows(tsvFile)))
    check('D2 不存在的文件计 0', countTsvRows(path.join(ROOT, 'nope.tsv')) === 0)
    rmSync(tsvFile, { force: true })
  }

  // ---------- 05-VERIFY D4/D5：归档提取跳过注入块、空会话不产情节 ----------
  {
    const { extractFeatures } = await import('../lib/archive.js')
    const events = () => [
      { type: 'turn/start' },
      { type: 'user/message', data: { role: 'user', source: { kind: 'plugin:dsh-vision-router' },
        content: [{ type: 'text', text: '[DVR image-history format: stable-v2]' }] } },
      { type: 'user/message', data: { role: 'user', source: { kind: 'agent-message' },
        content: [{ type: 'text', text: '把归档对话做成长期记忆，先调研现成方案再落地' }] } },
      { type: 'user/message', data: { role: 'user', source: { kind: 'time-context' },
        content: [{ type: 'text', text: '<system-reminder>Time sampled</system-reminder>' }] } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论：自建 thin bundle' }] } } }
    ]
    const f = extractFeatures(events())
    check('D4 提取跳过注入块只留用户意图',
      f.userTexts.length === 1 && f.userTexts[0].startsWith('把归档'), JSON.stringify(f.userTexts))
    check('F4 真实消息条数不含注入块（1 user + 1 assistant）', f.messageCount === 2, String(f.messageCount))

    const root2 = path.join(WORK, 'memory-d4')
    rmSync(root2, { recursive: true, force: true })
    ensureLayout(root2)
  const out = await digestSession(root2, 'sess-d4', { readSession: async (id) => ({ session: { id, cwd: 'C:/w' }, events: events() }) }, { config: { archive: { valueGate: false } } })
    check('D4 情节标题取自用户意图而非 plugin 块', out.episode.title.startsWith('把归档'), out.episode.title)
    check('D4 摘要只含用户意图（无 DVR 串）', out.episode.summary.includes('把归档') && !out.episode.summary.includes('DVR'),
      out.episode.summary.slice(0, 100))

  const skipped = await digestSession(root2, 'sess-empty', { readSession: async (id) => ({ session: { id }, events: [{ type: 'turn/start' }] }) }, { config: { archive: { valueGate: false } } })
    check('D5 空会话返回 skipped', skipped.skipped === true && skipped.reason === 'empty-session', JSON.stringify(skipped))
    check('D5 空会话不写 manifest', readJsonl(runtimePaths(root2).manifestFile).every((r) => r.sessionId !== 'sess-empty'))

    const onlyInjected = events().filter((e) => {
      const kind = String(e.data?.source?.kind || '')
      return kind.startsWith('plugin:') || kind === 'time-context' || kind === 'runtime-context'
    })
  const skipped2 = await digestSession(root2, 'sess-only-injected', { readSession: async (id) => ({ session: { id }, events: onlyInjected }) }, { config: { archive: { valueGate: false } } })
    check('D5b 只有注入块的会话也算空会话', skipped2.skipped === true, JSON.stringify(skipped2))
  }


  // ---------- 汇总 ----------
  // ---------- t20-F1 trigger 抽取质量 ----------
  {
    const events = [
      { type: 'turn/start', data: {} },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '归档流程要幂等，归档失败要能重试' }] } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '补充一下 markeronlyonce 这词只出现一次' }] } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '归档幂等已完成，重试策略按退避 60s' }] } } },
      { type: 'tool/call', data: { name: 'memory_search', arguments: '{}' } },
      { type: 'tool/call', data: { name: 'memory_search', arguments: '{}' } }
    ]
    const f1 = extractFeatures(events)
    const s1 = summarize(f1)
    // t27：契约反转——工具名是噪声，不该再进 triggers（旧断言"工具名进入 triggers"已废弃）
    check('F1 工具名不进 triggers（memory_search）', !s1.triggers.includes('memory_search'), JSON.stringify(s1.triggers))
    check('F1 高频 bigram(≥2) 进入 triggers', s1.triggers.includes('归档'), JSON.stringify(s1.triggers))
    check('F1 停用词不进 triggers（不是）', !s1.triggers.includes('不是'), JSON.stringify(s1.triggers))
    check('F1 只出现一次的词不进 triggers（markeronlyonce）', !s1.triggers.includes('markeronlyonce'), JSON.stringify(s1.triggers))
    check('F1 triggers 无重复且 ≤14', s1.triggers.length <= 14 && new Set(s1.triggers).size === s1.triggers.length, JSON.stringify(s1.triggers))
    check('t27 归档会话被归到 memory 领域', s1.domains.includes('memory') && s1.bucket.includes('memory'), JSON.stringify({ domains: s1.domains, bucket: s1.bucket }))
    check('t27 triggers 无截断碎片（以 … 或 ... 结尾）', s1.triggers.every((t) => !/[.…]$/.test(t)), JSON.stringify(s1.triggers))

    // 旧实现拿 title+summary（200/220 字截断）做 tokenFrequency，截断处会切出"回与/档学"这类
    // 摘要里根本不存在的词。新实现只从 标题 / 工具名 / 原文高频(≥2) 取三个来源，这里用集合包含
    // 关系守住这条不变量（若有人回退成 tokenFrequency(title+summary)，本测试会失败）。
    const longText = '关时暂停召回与归档学习，'.repeat(30)
    const events2 = [
      { type: 'turn/start', data: {} },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: longText }] } }
    ]
    const f2 = extractFeatures(events2)
    const s2 = summarize(f2)
    const counts = new Map()
    for (const t of tokenizeAll(longText)) counts.set(t, (counts.get(t) || 0) + 1)
    // t27：来源收缩为 标题 / 高频(≥2) / 领域关键词（工具名已排除）
    const domainKeys = new Set(DOMAINS.flatMap((d) => d.keys.map((k) => k.toLowerCase())))
    const allowed = new Set([...tokenizeAll(s2.title), ...[...counts].filter(([, c]) => c >= 2).map(([t]) => t), ...domainKeys])
    check('F1 triggers 只来自 标题/高频(≥2)/领域关键词 三个来源', s2.triggers.every((t) => tokenizeAll(t).every((x) => allowed.has(x))), JSON.stringify(s2.triggers))
    check('t27 摘要里不出现工具名当触发词', !s2.triggers.some((t) => /^(memory_|pwsh|read|write|grep|glob)$/.test(t)), JSON.stringify(s2.triggers))
  }

  // ---------- t27 文本卫生：标题 / 触发词 / 领域分类 ----------
  {
    // 真实坏样本（来自 ~/.dsh/memory 的 manifest）
    check('t27-clean 助手散文标题被丢弃', cleanTitle('The user changed the approval policy for basin and high approval') === '')
    check('t27-clean 只有符号的标题被丢弃', cleanTitle('<') === '')
    check('t27-clean 截断的英文残句被丢弃', cleanTitle('Pulling the file…') === '')
    check('t27-clean 英文碎句被丢弃', cleanTitle('给 more than a guess, likely because') === '')
    check('t27-clean 正常中文标题保留', cleanTitle('归档后的对话当前可作为历史记忆吗？') === '归档后的对话当前可作为历史记忆吗')
    check('t27-clean 去上传路径前缀', cleanTitle('@C:\\Users\\example\\AppData\\Local\\Temp\\dsh-upload-x.docx 把这个表格按月份汇总') === '把这个表格按月份汇总')
    check('t27-clean 去标记行', cleanTitle('<!-- dsh-memory-spark:recall -->记忆插件梳理') === '记忆插件梳理')
    check('t27-clean 长度上限', cleanTitle('长'.repeat(80)).length <= 36)

    const tg = sanitizeTriggers(['memory_search', 'pwsh', 'the ap…', '侧', '两侧', '不是', '归档', '归档', 'memory', '归档幂等'])
    check('t27-trigger 滤掉工具名', !tg.includes('memory_search') && !tg.includes('pwsh'), JSON.stringify(tg))
    check('t27-trigger 滤掉截断碎片', !tg.some((t) => /[.…]$/.test(t)), JSON.stringify(tg))
    check('t27-trigger 滤掉噪声词与单字', !tg.includes('两侧') && !tg.includes('侧') && !tg.includes('不是'), JSON.stringify(tg))
    check('t27-trigger 去重且保留有效词', tg.includes('归档') && tg.filter((t) => t === '归档').length === 1 && tg.includes('归档幂等'), JSON.stringify(tg))

    const cOffice = classifyDoc({ title: '把 excel 表格按月份汇总', triggers: ['excel', '表格'] })
    check('t27-classify 办公文档归 office', cOffice.bucket === 'office' && cOffice.domains.includes('office'), JSON.stringify(cOffice.domains))
    const cNone = classifyDoc({ title: '继续', summary: '嗯' })
    check('t27-classify 无信号落 unclassified 且 domains 为空', cNone.bucket === 'unclassified' && cNone.domains.length === 0, JSON.stringify(cNone.domains))
    const cFin = classifyDoc({ title: '判断大盘方向', triggers: ['股指', '仓位'] })
    check('t27-classify 金融归 finance', cFin.bucket === 'finance', JSON.stringify(cFin.domains))
    const cMem = classifyDoc({ title: '记忆插件召回注入', triggers: ['记忆', '插件'] })
    check('t27-classify 记忆插件归 memory', cMem.bucket === 'memory', JSON.stringify(cMem.domains))
    const cWord = classifyDoc({ title: 'password reset docs' })
    check('t27-classify 英文整词边界（password 不命中 word）', !cWord.domains.includes('office'), JSON.stringify(cWord.domains))
  }

  // ---------- t23：episode 摘要选段（结果段信号词 / 长度预算 / 不编造） ----------
  {
    const mono = 'Now: engineer is working (t20). t18 pending — scheduler might dispatch while t20 in_progress, so wait. ' + 'x'.repeat(90)
    const good = 't20 已完成：F1–F5 全部修复并取证，selftest 96/96 ALL GREEN，http 17/17，client 12/12；ep-7bfnld 已重结晶，标题去掉 DVR 前缀，triggers 无退化，召回块不再出现内部独白。'
    const s1 = summarize({ userTexts: ['归档后的对话当前可作为历史记忆吗？'], assistantTexts: [mono, good], toolNames: ['read'], turns: 20, toolCalls: 90 })
    check('t23-1 结果段优先含信号词且 ≥120 字符的助手文本', s1.summary.includes('已重结晶') && !s1.summary.includes('Now: engineer'), s1.summary.slice(0, 80))
    check('t23-1b 结果段不含独白内容', !s1.summary.includes('scheduler might dispatch'), s1.summary.slice(0, 80))

    const s2b = summarize({ userTexts: ['问'], assistantTexts: ['y'.repeat(210)], toolNames: [], turns: 1, toolCalls: 0 })
    // F10（t29）：结果段改名为「结论：」，且只取末段 1–2 句（不再从前缀截窗口）
    check('t23-2 无信号词时退回最后一条 ≥200 字符助手文本', s2b.summary.includes('结论：yyy'), s2b.summary.slice(0, 40))

    const s3 = summarize({ userTexts: ['问'], assistantTexts: ['short answer'], toolNames: [], turns: 1, toolCalls: 0 })
    check('t23-3 都不满足时省略结论段（不编造）', !s3.summary.includes('结论：'), s3.summary)

    const long = Array.from({ length: 40 }, (_, i) => '第' + i + '段：' + '细节'.repeat(80)).join('\n')
    const s4 = summarize({ userTexts: ['问'], assistantTexts: [long], toolNames: ['read'], turns: 3, toolCalls: 5 })
    check('t23-4 摘要总长 ≤400 字符', s4.summary.length <= 400, String(s4.summary.length))

    const s5 = summarize({ userTexts: ['长'.repeat(500)], assistantTexts: [], toolNames: [], turns: 0, toolCalls: 0 })
    check('t23-5 需求段截 150 字符', s5.summary.length <= 153, String(s5.summary.length))

    const mid = '甲'.repeat(400) + '结论：已落地并通过验证。' + '乙'.repeat(400)
    const s6 = summarize({ userTexts: ['问'], assistantTexts: [mid], toolNames: [], turns: 1, toolCalls: 0 })
    check('t23-6 超长助手文本以信号词为中心截窗口', s6.summary.includes('已落地并通过验证'), s6.summary.slice(0, 40))
  }

  // ---------- v2 §13：能力结晶（E0–E6）+ 迁移守卫 + 重放 ----------
  {
    const capRoot = path.join(WORK, 'memory-cap')
    rmSync(capRoot, { recursive: true, force: true })
    ensureLayout(capRoot)
    const evs = [
      { type: 'turn/start', seq: 1, time: nowIso(), data: {} },
      { type: 'user/message', seq: 2, time: nowIso(), data: { role: 'user', content: [{ type: 'text', text: '给设置页加导出 CSV，风格沿用现有样式变量' }] } },
    // v3.11 密度门槛：能力脚本要 ≥1024B 才算有效件，否则 E2 会被判 scratch 跳过（这里补足正文，语义不变）
    { type: 'tool/call', seq: 3, time: nowIso(), data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: JSON.stringify({ file_path: 'C:/p/lib/export.js', content: 'export function exportCsv() { return 1 } // password: "hunter2hunter2"\n' + Array.from({ length: 40 }, (_, i) => `// column ${i + 1}: id,name,amount,createdAt,updatedAt,owner`).join('\n') }) } },
      { type: 'tool/call', seq: 4, time: nowIso(), data: { turn: 1, step: 1, callId: 'c2', name: 'write', arguments: JSON.stringify({ file_path: 'C:/p/node_modules/x/index.js', content: 'module.exports=1' }) } },
      { type: 'tool/call', seq: 5, time: nowIso(), data: { turn: 1, step: 1, callId: 'c3', name: 'read', arguments: JSON.stringify({ file_path: 'C:/p/lib/nope.js' }) } },
      { type: 'assistant/message', seq: 6, time: nowIso(), data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已加 POST /memory/export?dry=1，端口 53243。' }] } } },
      { type: 'turn/end', seq: 7, time: nowIso(), data: {} }
    ]
    const ext = extractFromEvents(evs, { sessionId: 'sess-cap' })
    const scriptNames = ext.scripts.map((s) => s.origin.path)
    check('v2 E1 只收 write 的脚本文件', scriptNames.some((p) => /export\.js$/.test(p)), JSON.stringify(scriptNames))
    check('v2 E1 不收 node_modules / 非脚本工具', !scriptNames.some((p) => p.includes('node_modules') || /nope\.js$/.test(p)), JSON.stringify(scriptNames))
    check('v2 E4 脚本落库前脱敏', ext.scripts.length > 0 && ext.scripts[0].redacted === true && !ext.scripts[0].content.includes('hunter2hunter2'))

    const features = extractFeatures(evs)
    const first = extractCapabilitiesForSession(capRoot, {
      sessionId: 'sess-cap', events: evs, features, title: '设置页导出 CSV', kind: 'archive', logger: log
    })
    check('v2 E2 首次归档结晶 1 个能力', first.created === 1 && first.ids.length === 1, JSON.stringify(first))
    const capRows = loadCapabilities(capRoot)
    check('v2 E2 能力索引行（id/triggers/版本）', capRows.length === 1 && capRows[0].version === 1 && (capRows[0].triggers || []).length > 0, JSON.stringify(capRows))
    const capId = capRows[0].id
    const r1 = readScript(capRoot, capId, 'export.js')
    check('v2 E5 readScript 可读且脱敏', r1.ok && r1.content.includes('exportCsv') && !r1.content.includes('hunter2hunter2'), JSON.stringify(r1).slice(0, 120))

    const same = extractCapabilitiesForSession(capRoot, {
      sessionId: 'sess-cap', events: evs, features, title: '设置页导出 CSV', kind: 'archive', logger: log
    })
    check('v2 E3 同一会话重跑是幂等 unchanged', same.created === 0 && same.bumped === 0 && same.unchanged === 1, JSON.stringify(same))

    const evs2 = evs.concat([{ type: 'assistant/message', seq: 8, time: nowIso(), data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '另加 GET /memory/export/status，返回 taskId 53244。' }] } } }])
    const bump = extractCapabilitiesForSession(capRoot, {
      sessionId: 'sess-cap', events: evs2, features: extractFeatures(evs2), title: '设置页导出 CSV', kind: 'archive', logger: log
    })
    check('v2 E3 新事实触发版本 bump 且写审计', bump.bumped === 1, JSON.stringify(bump))
    const v2 = loadCapabilities(capRoot)[0]
    check('v2 E3 版本号递增到 2', v2.version === 2, JSON.stringify(v2))
  }

  // 迁移守卫（U11）：非空且无 manifest 的目录拒绝当记忆根
  {
    const shortPath = path.join(WORK, 'RUNNER~1', 'memory')
    const shortRes = assertUsableRoot(shortPath)
    check('v2 U11a Windows 8.3 短名（含 ~）可作为绝对记忆根', shortRes.ok === true && shortRes.root === path.resolve(shortPath), JSON.stringify(shortRes))
    const tildeHome = assertUsableRoot('C:\\~\\memory')
    check('v2 U11b 未展开的 ~ 简写路径段仍被拒绝', tildeHome.ok === false && tildeHome.code === 'E_NOT_ABSOLUTE', JSON.stringify(tildeHome))
    const stray = path.join(WORK, 'stray-dir')
    rmSync(stray, { recursive: true, force: true })
    mkdirSync(stray, { recursive: true })
    writeFileSync(path.join(stray, 'keep.txt'), 'x')
    const res = assertUsableRoot(stray, { current: ROOT })
    check('v2 U11 非空未知目录拒绝作为记忆根', res.ok === false && res.code === 'E_NOT_EMPTY', JSON.stringify(res))
  }

  // 重放重建（U10）：同会话重放不重复 episode
  {
    const rpRoot = path.join(WORK, 'memory-replay')
    rmSync(rpRoot, { recursive: true, force: true })
    ensureLayout(rpRoot)
    const fake = fakeLog()
    await digestSession(rpRoot, 'sess-replay', fake)
    const one = await replaySessions(rpRoot, ['sess-replay'], { sessionQuery: fake, logger: log })
    check('v2 U10 重放首次重建 episode', one.replayed === 1, JSON.stringify(one))
    const two = await replaySessions(rpRoot, ['sess-replay'], { sessionQuery: fake, logger: log })
    const manifestRows = readJsonl(runtimePaths(rpRoot).manifestFile).filter((r) => r && r.sessionId)
    check('v2 U10 重放幂等（不重复 episode）', manifestRows.length === 1, JSON.stringify({ two, rows: manifestRows.length }))
  }

  // ---------- v2 缺陷回归（t28 / V2-01…V2-11） ----------
  {
    // V2-01 / V2-09：v7.6 迁移缺省=搬运（旧路径不再有记忆数据，旧根只改名 .bak 备份）；
    // 显式 keepOld:true 才保留旧根；指针文件可注入（不碰线上指针），重启时 resolveRoot 应解析到新根
    const mSrc = path.join(WORK, 'mig-src')
    const mDst = path.join(WORK, 'mig-dst')
    const mDst2 = path.join(WORK, 'mig-dst2')
    const mDst3 = path.join(WORK, 'mig-dst3')
    const ptrFile = path.join(WORK, 'pointer-test.json')
    for (const d of [mSrc, mDst, mDst2, mDst3]) rmSync(d, { recursive: true, force: true })
    for (const n of readdirSync(WORK)) if (/^mig-(src|dst\d*)\.bak-/.test(n)) rmSync(path.join(WORK, n), { recursive: true, force: true })
    rmSync(ptrFile, { force: true })
    ensureLayout(mSrc)
    correctPreference(mSrc, { key: '迁移键', value: '迁移值', triggers: ['mig'] })
    const mig1 = await migrateRoot({ from: mSrc, to: mDst, pointerFile: ptrFile, rootRef: { get: () => mSrc, set() {} }, logger: log })
    const bak1 = readdirSync(WORK).find((n) => n.startsWith('mig-src.bak-'))
    check('V7.6 缺省换位置=搬运：旧路径不再存在，旧根仅以 .bak 备份保留，新根拥有全部记忆',
      mig1.ok === true && mig1.note === 'old-root-moved' && Boolean(bak1) && !existsSync(mSrc) && existsSync(path.join(mDst, 'preferences.jsonl')) && existsSync(path.join(WORK, bak1, 'preferences.jsonl')),
      JSON.stringify(mig1))
    const rr = resolveRoot({ configRoot: '', pointerFile: ptrFile })
    check('V7.6 重启解析根：resolveRoot 走 pointer 指向新根（优先于 config/默认）', rr.root === path.resolve(mDst) && rr.rootSource === 'pointer', JSON.stringify(rr))
    check('V2-09 指针写入注入路径', readPointer(ptrFile)?.root === path.resolve(mDst), JSON.stringify(readPointer(ptrFile)))
    const migKeep = await migrateRoot({ from: mDst, to: mDst3, keepOld: true, pointerFile: ptrFile, rootRef: { get: () => mDst, set() {} }, logger: log })
    check('V7.6 显式 keepOld:true 才保留旧根（兼容旧调用）', migKeep.ok === true && migKeep.note === 'old-root-kept' && existsSync(mDst) && existsSync(path.join(mDst3, 'preferences.jsonl')), JSON.stringify(migKeep))
    const mig2 = await migrateRoot({ from: mDst, to: mDst2, pointerFile: ptrFile, rootRef: { get: () => mDst, set() {} }, logger: log })
    const bak = readdirSync(WORK).find((n) => n.startsWith('mig-dst.bak-'))
    check('V7.6 再次迁移同样缺省改名旧根（mig-dst → mig-dst2）', mig2.ok === true && mig2.note === 'old-root-moved' && !existsSync(mDst) && Boolean(bak), JSON.stringify({ mig2, bak }))
    const prevEnv = process.env.DSH_MEMORY_POINTER
    process.env.DSH_MEMORY_POINTER = ptrFile
    check('V2-09 DSH_MEMORY_POINTER 覆盖生效', pointerFile() === path.resolve(ptrFile), pointerFile())
    if (prevEnv === undefined) delete process.env.DSH_MEMORY_POINTER
    else process.env.DSH_MEMORY_POINTER = prevEnv

    // V2-02：脚本正文保留多行 + 脱敏不吃引号
    const scriptBody = 'const a = 1\nconst token = \'sk-live-abcdefghijklmnopqrstuvwx\'\nconsole.log(a, token)\n'
    const evScript = [
      { type: 'user/message', seq: 1, time: nowIso(), data: { role: 'user', content: [{ type: 'text', text: '写个脚本' }] } },
      { type: 'tool/call', seq: 2, time: nowIso(), data: { turn: 1, step: 1, callId: 'w1', name: 'write', arguments: JSON.stringify({ file_path: 'C:/p/tok.js', content: scriptBody }) } }
    ]
    const exScript = extractFromEvents(evScript, { sessionId: 'sess-script' })
    const sc = exScript.scripts[0]
    check('V2-02 脚本保留换行（多行落盘）', Boolean(sc) && sc.content.split('\n').length >= 3, JSON.stringify(sc?.content))
    check('V2-02 脱敏保留引号', Boolean(sc) && sc.content.includes("'[REDACTED") && !sc.content.includes("= [REDACTED]'"), sc?.content)
    let scriptParses = true
    try { new Function(sc.content) } catch { scriptParses = false }
    check('V2-02 脱敏后脚本仍可解析', scriptParses, sc?.content)

    // V2-03 / V2-11：正文变化必须升版；索引 triggers 全为字符串
    const capRoot2 = path.join(WORK, 'memory-cap-v3')
    rmSync(capRoot2, { recursive: true, force: true })
    ensureLayout(capRoot2)
    const base = { name: '版本指纹脚本', description: '测试正文变化', triggers: ['指纹'], howToUse: '', confidence: 'derived', sourceSessions: ['s'], generator: { kind: 'archive' } }
    const w1 = writeCapabilityVersion(capRoot2, { ...base, scripts: [{ name: 'a.js', content: 'console.log(1)\n', lang: 'js' }] })
    const w2 = writeCapabilityVersion(capRoot2, { ...base, scripts: [{ name: 'a.js', content: 'console.log(2)\n', lang: 'js' }] })
    check('V2-03 仅正文变化必须升版', w1.ok === true && w2.ok === true && w2.version === 2 && w2.unchanged !== true, JSON.stringify(w2))
    const diskScript = readScript(capRoot2, w2.id, 'a.js')
    check('V2-03 新正文已落盘', diskScript.ok === true && diskScript.content.includes('console.log(2)'), JSON.stringify(diskScript).slice(0, 120))
    const w3 = writeCapabilityVersion(capRoot2, { ...base, scripts: [{ name: 'a.js', content: 'console.log(2)\n', lang: 'js' }] })
    check('V2-03 内容等价仍幂等 unchanged', w3.unchanged === true && w3.version === 2, JSON.stringify(w3))
    const capRows2 = loadCapabilities(capRoot2)
    check('V2-11 索引 triggers 全为字符串',
      (capRows2[0].triggers || []).length > 0 && capRows2[0].triggers.every((t) => typeof t === 'string'),
      JSON.stringify(capRows2[0].triggers))
    const capSearch = searchMemories(capRoot2, '版本指纹脚本', { kinds: ['cap'] })
    check('V2-11 /search kind=cap 命中 triggers 为字符串',
      capSearch.hits.length > 0 && capSearch.hits.every((h) => (h.triggers || []).every((t) => typeof t === 'string')),
      JSON.stringify(capSearch.hits.map((h) => h.triggers)))
    const st = buildState(capRoot2, {}, {})
    check('V2-07 /state.capabilities.totalBytes 非 0', Number(st.capabilities?.totalBytes) > 0, JSON.stringify(st.capabilities))

    // V2-04/05/06：回合预算计入首步 / 回合态契约 / 插话小文本照注入
    const injRoot = path.join(WORK, 'memory-v2inj')
    rmSync(injRoot, { recursive: true, force: true })
    ensureLayout(injRoot)
    // 三条互不共享词元的长偏好：excludeIds 只在"本回合已注入"时生效，共享词元会互相掩护
    correctPreference(injRoot, { key: 'alpha 长偏好', value: '长'.repeat(1100), triggers: ['alpha'], tags: ['t'] })
    correctPreference(injRoot, { key: 'beta 长偏好', value: '长'.repeat(1100), triggers: ['beta'], tags: ['t'] })
    correctPreference(injRoot, { key: 'gamma 长偏好', value: '长'.repeat(1100), triggers: ['gamma'], tags: ['t'] })
    const st2 = new MemoryState(injRoot, log)
    const h2 = createPreStepHandler({ root: injRoot, config: {}, state: st2, logger: log })
    const mk = (text) => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
    st2.noteTurn('sess-u', 9, 1, 500, { intentHash: 'h1', ids: ['p1'] })
    st2.noteTurn('sess-u', 9, 2, 400, { intentHash: 'h2', ids: ['p2'] })
    const ts = st2.getTurn('sess-u', 9)
    eq('V2-05 turnKey 为 sessionId#turn', st2.turnKey('sess-u', 9), 'sess-u#9')
    check('V2-05 回合态字段完整（chars/steps/lastIntentHash/ids）',
      Boolean(ts) && ts.chars === 900 && Array.isArray(ts.steps) && ts.steps.join(',') === '1,2' && ts.lastIntentHash === 'h2' && ts.ids.length === 2,
      JSON.stringify(ts))
    check('V2-05 seenStep 生效', st2.seenStep('sess-u', 9, 2) === true && st2.seenStep('sess-u', 9, 3) === false)

    const d1 = mk('alpha 怎么设置')
    const o1 = await h2({ turn: 40, step: 1, agent: { id: 'sess-budget' } }, async () => d1)
    const injected1 = o1.messages?.[0]?.content?.[0]?.text || ''
    check('V2-04 首步注入计入回合预算', injected1.includes('dsh-memory-spark:recall') && st2.turnChars('sess-budget', 40) > 0,
      JSON.stringify({ chars: st2.turnChars('sess-budget', 40) }))
    const step2Msg = mk('beta 还有什么要求')
    // 忙碌插话：宿主会带上本回合已有消息，最后一条是新插话
    const o2 = await h2({ turn: 40, step: 2, agent: { id: 'sess-budget' } }, async () => ({ kind: 'enter', messages: [d1.messages[0], step2Msg.messages[0]] }))
    const lastText = (o) => o.messages?.at(-1)?.content?.[0]?.text || ''
    check('V2-04 第二步仍可注入（预算未超）', lastText(o2).includes('dsh-memory-spark:recall'),
      JSON.stringify({ chars: st2.turnChars('sess-budget', 40) }))
    // 人为把同回合预算推到只剩 <200，再让第三步命中一条新记忆 → 必须被拦下
    st2.noteTurn('sess-budget', 40, 2, 1600, {})
    const o3 = await h2({ turn: 40, step: 3, agent: { id: 'sess-budget' } }, async () => ({ kind: 'enter', messages: [d1.messages[0], mk('gamma 怎么弄').messages[0]] }))
    check('V2-04 第三步被回合预算拦下（≤2400）', o3 === undefined || !lastText(o3).includes('dsh-memory-spark:recall'),
      JSON.stringify({ chars: st2.turnChars('sess-budget', 40) }))
    check('V2-04 回合累计字符 ≤ 2400', st2.turnChars('sess-budget', 40) <= 2400, String(st2.turnChars('sess-budget', 40)))

    // V2-06：小文本插话照注入（旧实现 <200 直接丢弃）
    const smallRoot = path.join(WORK, 'memory-v2small')
    rmSync(smallRoot, { recursive: true, force: true })
    ensureLayout(smallRoot)
    correctPreference(smallRoot, { key: 'mini1 偏好', value: '只用 pnpm', triggers: ['mini1'], tags: ['t'] })
    correctPreference(smallRoot, { key: 'mini2 偏好', value: '禁止 npm', triggers: ['mini2'], tags: ['t'] })
    const st3 = new MemoryState(smallRoot, log)
    const h3 = createPreStepHandler({ root: smallRoot, config: {}, state: st3, logger: log })
    const s1 = mk('mini1 是什么')
    const so1 = await h3({ turn: 50, step: 1, agent: { id: 'sess-small' } }, async () => s1)
    const s2msg = mk('mini2 还有别的吗')
    const so2 = await h3({ turn: 50, step: 2, agent: { id: 'sess-small' } }, async () => ({ kind: 'enter', messages: [s1.messages[0], s2msg.messages[0]] }))
    check('V2-06 插话小文本照注入（不再 <200 丢弃）',
      lastText(so1).includes('dsh-memory-spark:recall') && lastText(so2).includes('dsh-memory-spark:recall'),
      JSON.stringify({ chars: st3.turnChars('sess-small', 50) }))

    // V2-05 §16.1：同回合同意图指纹不重复注入
    const hashOf = (t) => createHash('sha1').update(clean(t), 'utf8').digest('hex').slice(0, 16)
    st2.noteTurn('sess-hash', 60, 1, 100, { intentHash: hashOf('alpha 怎么设置') })
    const ho = await h2({ turn: 60, step: 2, agent: { id: 'sess-hash' } }, async () => mk('alpha 怎么设置'))
    check('V2-05 同回合同意图指纹不重复注入', !(ho.messages?.[0]?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'))

    // V2-08：spec §13.6 声称的 U54–U58 / V21–V26 覆盖，这里补齐（此前只有文档、无断言）
    const mtRoot = path.join(WORK, 'memory-v21')
    rmSync(mtRoot, { recursive: true, force: true })
    ensureLayout(mtRoot)
    correctPreference(mtRoot, { key: 'zeta 偏好', value: 'zeta 长值 '.repeat(60), triggers: ['zeta'], tags: ['t'] })
    correctPreference(mtRoot, { key: 'delta 偏好', value: 'delta 长值 '.repeat(60), triggers: ['delta'], tags: ['t'] })
    correctPreference(mtRoot, { key: 'omega 偏好', value: 'omega 长值 '.repeat(60), triggers: ['omega'], tags: ['t'] })
    const st4 = new MemoryState(mtRoot, log)
    const h4 = createPreStepHandler({ root: mtRoot, config: {}, state: st4, logger: log })
    const imgOnly = { role: 'user', content: [{ type: 'image', url: 'file:///tmp/x.png' }] }
    const v21first = mk('zeta 怎么配')
    const v21r1 = await h4({ turn: 70, step: 1, agent: { id: 'sess-v21' } }, async () => v21first)
    check('U54/V21 忙碌插话 step2 注入（图片+文本取文本）', lastText(v21r1).includes('dsh-memory-spark:recall'),
      JSON.stringify({ chars: st4.turnChars('sess-v21', 70) }))
    const v21r2 = await h4({ turn: 70, step: 2, agent: { id: 'sess-v21' } }, async () => ({
      // 真实历史里首条 user 是更早的普通消息（不是本回合带标记的那条），否则 no-new-intent 会提前返回
      kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '更早的一个问题' }] }, v21r1.messages.at(-1), imgOnly, mk('delta 怎么配').messages[0]]
    }))
    check('U54/V21 step2 查询取文本那条（不是图片）', lastText(v21r2).includes('dsh-memory-spark:recall'),
      JSON.stringify({ chars: st4.turnChars('sess-v21', 70) }))
    const v21r3 = await h4({ turn: 70, step: 3, agent: { id: 'sess-v21' } }, async () => ({
      kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '更早的一个问题' }] }, v21r2.messages.at(-1), mk('omega 怎么配').messages[0]]
    }))
    const t21 = st4.getTurn('sess-v21', 70)
    check('U55/V22 同回合第二次注入 + steps=[1,2,3]', lastText(v21r3).includes('dsh-memory-spark:recall') && t21?.steps.join(',') === '1,2,3',
      JSON.stringify({ chars: st4.turnChars('sess-v21', 70), steps: t21?.steps }))
    const v21r4 = await h4({ turn: 71, step: 1, agent: { id: 'sess-v21b' } }, async () => mk('zeta 再来一次'))
    const v21r5 = await h4({ turn: 71, step: 2, agent: { id: 'sess-v21b' } }, async () => ({ kind: 'enter', messages: [v21r4.messages.at(-1), imgOnly] }))
    check('U57/V23 图片-only 步零注入', !(v21r5.messages?.at(-1)?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'))
    const v21r6 = await h4({ turn: 72, step: 1, agent: { id: 'sess-v21c' } }, async () => mk('omega 怎么配'))
    const v21r7 = await h4({ turn: 72, step: 2, agent: { id: 'sess-v21c' } }, async () => ({
      kind: 'enter', messages: [v21r6.messages.at(-1), { role: 'assistant', content: [{ type: 'text', text: '处理中' }] }]
    }))
    check('U58/V25 无新 user 消息零注入', !(v21r7.messages?.at(-1)?.content?.[0]?.text || '').includes('dsh-memory-spark:recall'))
    check('U56/V24 单步重复调用幂等（同 step 第二次不注入）', await (async () => {
      const again = await h4({ turn: 70, step: 3, agent: { id: 'sess-v21' } }, async () => ({ kind: 'enter', messages: [mk('zeta 又来了').messages[0]] }))
      return !(again.messages?.[0]?.content?.[0]?.text || '').includes('dsh-memory-spark:recall')
    })())
  }

  // ---------------- v3 §17（E18a/b/c）：偏好墓碑 / 停用词 / 索引同步 ----------------
  {
    const T = path.join(WORK, 'v3-errata')
    rmSync(T, { recursive: true, force: true })
    ensureLayout(T)
    const p = runtimePaths(T)
    const at = ['2026-12-13T00:00:01Z', '2026-12-13T00:00:02Z', '2026-12-13T00:00:03Z', '2026-12-13T00:00:04Z']
    appendJsonl(p.preferencesRawFile, { at: at[0], action: 'set', key: 'k1', value: 'A', triggers: ['甲词'], tags: ['t'] })
    appendJsonl(p.preferencesRawFile, { at: at[1], action: 'set', key: 'k1', value: 'B', triggers: ['乙词'], tags: ['t'] })
    appendJsonl(p.preferencesRawFile, { at: at[2], action: 'delete', key: 'k1' })
    appendJsonl(p.preferencesRawFile, { at: at[3], action: 'delete', key: 'k1' })
    const d = derivePreferences(p.preferencesRawFile)
    const rowA = d.find((r) => r.value === 'A')
    const rowB = d.find((r) => r.value === 'B')
    check('V31a 墓碑：二次 delete 不新增行、superseded_by=deleted、triggers 清空',
      d.length === 2 &&
      rowA?.status === 'superseded' && rowA?.superseded_by === rowB?.id &&
      rowB?.status === 'superseded' && rowB?.superseded_by === 'deleted' &&
      rowB?.deletedAt === at[2] && (rowB?.triggers || []).length === 0 && (rowB?.tags || []).length === 0,
      JSON.stringify({ len: d.length, A: rowA, B: rowB }))
    check('V31a 墓碑行不进 trigger 倒排', writeTriggerIndex(T).count === 0, String(writeTriggerIndex(T).count))
    appendJsonl(p.preferencesRawFile, { at: at[0], action: 'set', key: 'k2', value: 'secret', triggers: ['丙'] })
    appendJsonl(p.preferencesRawFile, { at: at[1], action: 'revoke', key: 'k2' })
    const d2 = derivePreferences(p.preferencesRawFile)
    const revoked = d2.find((r) => r.key === 'k2')
    check('V31a revoke：value 脱敏为 "" 且留 valueSha256',
      revoked?.value === '' && /^[0-9a-f]{64}$/.test(String(revoked?.valueSha256 || '')), JSON.stringify(revoked))

    // t27：同 key 同 id 的二次纠正必须原位更新（历史 bug：派生表出现两行同 id 的 active）
    const T2 = path.join(WORK, 't27-pref-dup')
    rmSync(T2, { recursive: true, force: true })
    ensureLayout(T2)
    const p2 = runtimePaths(T2)
    const dupAt = ['2026-12-13T01:00:00Z', '2026-12-13T02:00:00Z']
    appendJsonl(p2.preferencesRawFile, { at: dupAt[0], action: 'set', id: 'pref-dup1', key: '记忆组件选型', value: '自建 A', triggers: ['记忆插件'], tags: [] })
    appendJsonl(p2.preferencesRawFile, { at: dupAt[1], action: 'set', id: 'pref-dup1', key: '记忆组件选型', value: '自建 B', triggers: ['记忆插件'], tags: [] })
    const d3 = derivePreferences(p2.preferencesRawFile)
    const dupRows = d3.filter((r) => r.key === '记忆组件选型')
    check('t27-pref 同 key 同 id 只留一行 active', dupRows.length === 1 && dupRows[0].status === 'active' && dupRows[0].value === '自建 B', JSON.stringify(dupRows))
    check('t27-pref 原位更新保留 createdAt、刷新 updatedAt', dupRows[0].createdAt === dupAt[0] && dupRows[0].updatedAt === dupAt[1], JSON.stringify({ c: dupRows[0].createdAt, u: dupRows[0].updatedAt }))
    check('t27-pref 派生表 id 唯一', new Set(d3.map((r) => r.id)).size === d3.length, JSON.stringify(d3.map((r) => r.id)))

    const cases = [
      ['的对', []], ['了吗', []], ['的呢', []],
      ['把配置改好', ['配置']], ['这个方案可行吗', ['方案']],
      ['归档后的对话', ['归档']],
      ['sha256:abcdef0123456789abcdef0123456789', ['sha256']],
      ['deploy-target', ['deploy-target']],
      ['archive the conversation', ['archive', 'conversation']],
      ['a1 b2 123', ['a1', 'b2']]
    ]
    const bad = cases.filter(([input, expect]) => {
      const got = tokenizeAll(input)
      if (!expect.length) return got.length !== 0
      return !expect.every((t) => got.includes(t))
    })
    check('V31b 表驱动 10 条：停用串为空 / 混合含实词 / 超长 ASCII 过滤', bad.length === 0, JSON.stringify(bad))
    const longTokens = tokenizeAll('sha256:abcdef0123456789abcdef0123456789 /usr/local/bin/x')
    check('V31b 超长串/路径片段不进 token（>24 或含 : / \\ 全过滤）',
      longTokens.every((t) => t.length <= 24 && !/[/\\:]/.test(t)), JSON.stringify(longTokens))

    const title = '归档后的对话当前可作为历史记忆吗'
    const tt = tokenizeAll(title)
    check('U80b 标题不含跨词碎片，含实词',
      ['档后', '后的', '的对', '话当', '当作', '记忆吗'].every((x) => !tt.includes(x)) &&
      ['归档', '历史', '记忆'].every((x) => tt.includes(x)),
      JSON.stringify(tt))
    check('U80b tokenizeAll 只有调用点无第二套规则（cjkTokens 与 tokenizeAll 一致）',
      JSON.stringify(cjkTokens('归档后的对话').filter((t) => t.length > 1)) === JSON.stringify(tokenizeAll('归档后的对话').filter((t) => t.length > 1)),
      JSON.stringify(cjkTokens('归档后的对话')))

    // U80a：三处 delete 派生 tombstone，重建幂等
    appendJsonl(p.preferencesRawFile, { at: at[0], action: 'set', key: 'k3', value: 'C', triggers: ['丁'], pinned: true })
    appendJsonl(p.preferencesRawFile, { at: at[1], action: 'delete', key: 'k3', reason: 'test' })
    const t1 = syncIndexes(T, 'u80a-1')
    const bytes1 = readFileSync(p.triggersFile, 'utf8')
    const t2 = syncIndexes(T, 'u80a-2')
    const bytes2 = readFileSync(p.triggersFile, 'utf8')
    const stateU80a = buildState(T, {})
    check('U80a 墓碑计数 + rebuild 幂等 + 倒排无残留',
      t1.ok === true && t2.ok === true && bytes1 === bytes2 &&
      stateU80a.counts.preferencesDeleted === 3 && !bytes1.includes('丁'),
      JSON.stringify({ deleted: stateU80a.counts.preferencesDeleted, rows: t1.triggersRows }))

    // U80c：删能力后索引同步
    const C = path.join(WORK, 'v3-sync-caps')
    rmSync(C, { recursive: true, force: true })
    ensureLayout(C)
    const base = { description: 'd', triggers: ['同步甲'], howToUse: '', confidence: 'derived', sourceSessions: [], generator: { kind: 'explicit' } }
    const c1 = writeCapabilityVersion(C, { ...base, name: '同步能力一', scripts: [{ name: 'a.js', content: 'console.log(1)\n' }] })
    const c2 = writeCapabilityVersion(C, { ...base, name: '同步能力二', triggers: ['同步乙'], scripts: [{ name: 'b.js', content: 'console.log(2)\n' }] })
    deleteCapability(C, c1.id)
    const s1 = syncIndexes(C, 'u80c-1')
    const s2 = syncIndexes(C, 'u80c-2')
    const ts = readFileSync(runtimePaths(C).triggersFile, 'utf8')
    const stateU80c = buildState(C, {})
    check('U80c 删能力后 triggers 无残留 + /state.indexes 一致',
      s1.ok === true && s2.ok === true &&
      !ts.includes(c1.id) && ts.includes(c2.id) &&
      stateU80c.indexes.stale === false &&
      stateU80c.indexes.triggersRows === ts.split('\n').filter((l) => l.trim()).length &&
      collectTriggerRows(C).length === stateU80c.indexes.triggersRows,
      JSON.stringify({ ts, indexes: stateU80c.indexes }))

    // V31c：syncIndexes 两次字节一致；删后 cap 行为 0
    const before = readFileSync(runtimePaths(C).triggersFile, 'utf8')
    syncIndexes(C, 'v31c')
    const after = readFileSync(runtimePaths(C).triggersFile, 'utf8')
    check('V31c syncIndexes 幂等且 collectTriggerRows 行数与倒排一致',
      before === after && !after.includes(c1.id) && collectTriggerRows(C).every((r) => r[0].length > 0),
      JSON.stringify({ before: before.length, after: after.length }))
  }

  // ---------- I1：回收站归档端到端（第三方移入 → 扫描 → 调度 → 归档 → 接管幂等） ----------
  {
    const home = path.join(WORK, 'integ-home')
    const dshHome = path.join(home, '.dsh')
    const iRoot = path.join(dshHome, 'memory')
    ensureLayout(iRoot)
    const TRASH = trashRootOf(dshHome)
    const sid = 'session-integ-t15'
    const evts = (await fakeLog().readSession(sid)).events

    /** 在回收站造一个条目（明文 session.v4.jsonl）。 */
    function putTrashEntry(stamp, sessionId) {
      const entryId = `${stamp}-${encodeSessionSegment(sessionId)}`
      const dir = path.join(TRASH, entryId)
      mkdirSync(dir, { recursive: true })
      const header = { type: 'session', version: 4, id: sessionId, createdAt: 1768000000000, cwd: 'C:/work/demo', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
      const body = [JSON.stringify(header), ...evts.map((e) => JSON.stringify(e))].join('\n') + '\n'
      writeFileSync(path.join(dir, 'session.v4.jsonl'), body, 'utf8')
      return { entryId, dir }
    }

    const trashCfg = { archive: { valueGate: false, enabled: true } }
    const mkSched = () => new ArchiveScheduler({
      root: iRoot,
      logger: log,
      build: async () => ({ skipped: true, reason: 'unused' }),
      buildTrash: async (sessionId) => digestTrashEntry({
        root: iRoot,
        dshHome,
        sessionId,
        config: trashCfg,
        digest: (s, opts) => digestSession(iRoot, s, fakeLog(), opts),
        stabilitySleepMs: 0
      })
    })

    const e1 = putTrashEntry('20260115T050102Z', sid)
    const sched = mkSched()
    const scan1 = scanTrashOnce({ root: iRoot, scheduler: sched, logger: log, config: trashCfg })
    check('I1-a 扫描发现并入队回收站条目', scan1.scanned === 1 && scan1.enqueued === 1, JSON.stringify(scan1))
    const d1 = await sched.drain()
    const p1 = runtimePaths(iRoot)
    const rows1 = readJsonl(p1.manifestFile)
    check('I1-b 归档产出 md + manifest 1 行(source=trash)',
      d1.processed === 1 && rows1.length === 1 && rows1[0].source === 'trash' && rows1[0].sessionId === sid,
      JSON.stringify({ d1, rows1 }))
    const mdText = existsSync(path.join(p1.sessionsDir, `${rows1[0].id}.md`))
      ? readFileSync(path.join(p1.sessionsDir, `${rows1[0].id}.md`), 'utf8') : ''
    check('I1-c md 落在 sessions/ 且有正文与 createdAt（不含 archivedAt）',
      mdText.length > 100 && mdText.includes('- createdAt: ') && !mdText.includes('- archivedAt: '),
      `${rows1[0].id} len=${mdText.length}`)
    check('I1-d trash-index 标 done', readTrashIndex(iRoot).entries[e1.entryId]?.status === 'done',
      JSON.stringify(readTrashIndex(iRoot).entries))

    // restore → 再移入：同 sessionId 新 entryId，不得产生第二条记忆
    const mdPath = path.join(p1.sessionsDir, `${rows1[0].id}.md`)
    const mdBefore = readFileSync(mdPath, 'utf8')
    /** 知识点区（含草案/索引/审计）的字节快照：接管幂等要求这些字节一字不动。 */
    const knSnapshot = () => {
      const out = {}
      const walk = (dir) => {
        if (!existsSync(dir)) return
        for (const name of readdirSync(dir)) {
          const full = path.join(dir, name)
          if (readdirSync(path.dirname(full)).includes(name) && existsSync(full)) {
            try {
              const st = readFileSync(full)
              out[path.relative(p1.root, full)] = createHash('sha256').update(st).digest('hex')
            } catch { /* 目录：忽略 */ }
          }
        }
      }
      walk(p1.knowledgeDir); walk(p1.knowledgeIndexFile.replace(/\\[^\\]+$/, '')); walk(p1.capabilitiesDir)
      return out
    }
    const knBefore = knSnapshot()
    const e2 = putTrashEntry('20260115T060000Z', sid)
    const sched2 = mkSched()
    scanTrashOnce({ root: iRoot, scheduler: sched2, logger: log, config: trashCfg })
    const d2 = await sched2.drain()
    const rows2 = readJsonl(p1.manifestFile)
    check('I1-e 再移入：任务被跳过且 manifest 仍 1 行、md 字节不变（接管幂等）',
      d2.processed === 0 && d2.skipped === 1 && rows2.length === 1 && readFileSync(mdPath, 'utf8') === mdBefore,
      JSON.stringify({ d2, rows: rows2.length }))
    check('I1-e2 知识点区字节不变（不重复抽能力/草案）',
      JSON.stringify(knSnapshot()) === JSON.stringify(knBefore),
      JSON.stringify({ before: knBefore, after: knSnapshot() }))
    const rowE2 = readTrashIndex(iRoot).entries[e2.entryId]
    check('I1-f 新 entryId 记 already-archived（旧条目不被重读）',
      rowE2?.status === 'skipped' && rowE2?.reason === 'already-archived',
      JSON.stringify(rowE2))

    // 第三方 purge 掉条目：记忆还在，index 标 gone
    rmSync(e2.dir, { recursive: true, force: true })
    scanTrashOnce({ root: iRoot, scheduler: { enqueue() {} }, logger: log, config: trashCfg })
    check('I1-g purge 后 md 仍在、index 标 gone',
      existsSync(mdPath) && readTrashIndex(iRoot).entries[e2.entryId]?.status === 'gone',
      JSON.stringify(readTrashIndex(iRoot).entries[e2.entryId]))
  }

  // memory_health：空库也要返回完整结构，且不能因为"库里什么都没有"就崩
  {
    const h = healthReport(ROOT)
    check('health 返回完整结构',
      h && typeof h.counts === 'object' && typeof h.recall === 'object' &&
      Array.isArray(h.issues) && h.integrity && typeof h.integrity.contaminated === 'number',
      JSON.stringify(Object.keys(h || {})))
    check('health 数值字段都是有限数',
      ['hitRate', 'zeroRate', 'avgHits', 'avgChars', 'avgTokens', 'p90Chars', 'maxChars', 'saturatedRate']
        .every((k) => Number.isFinite(h.recall[k])),
      JSON.stringify(h.recall))
    check('health ok 与 issues 自洽',
      h.ok === h.issues.every((i) => i.level !== 'warn'),
      `ok=${h.ok} issues=${h.issues.map((i) => i.level).join(',')}`)
    // 降级链（v6.6）：结构必须齐、notes 必须是字符串数组、level 三值之一
    check('health 有降级链结构',
      h.degradations && typeof h.degradations === 'object' &&
      typeof h.degradations.semantic === 'object' && typeof h.degradations.fs === 'object' &&
      typeof h.degradations.index === 'object' && typeof h.degradations.archive === 'object' &&
      Array.isArray(h.degradations.notes),
      JSON.stringify(Object.keys(h.degradations || {})))
    check('降级链 level 只取三值',
      ['ok', 'info', 'warn'].includes(h.degradations.level),
      String(h.degradations.level))
    check('降级链 notes 全是非空字符串',
      h.degradations.notes.every((n) => typeof n === 'string' && n.trim().length > 0),
      JSON.stringify(h.degradations.notes))
    check('降级链 warn 时必须同时有 warn 级 issue',
      h.degradations.level !== 'warn' || h.issues.some((i) => i.level === 'warn'),
      `level=${h.degradations.level} issues=${h.issues.map((i) => i.level).join(',')}`)

    // 降级链要能真的报出病因：语义开着但模型文件不在 = 白开
    const brokenRoot = mkdtempSync(path.join(os.tmpdir(), 'dml-health-dg-'))
    writeFileSync(path.join(brokenRoot, 'config.json'), JSON.stringify({ semantic: { enabled: true } }), 'utf8')
    const hb = healthReport(brokenRoot)
    check('降级链：语义开但无模型 → warn 且标出 modelPresent=false',
      hb.degradations.level === 'warn' && hb.degradations.semantic.enabled === true &&
      hb.degradations.semantic.modelPresent === false,
      JSON.stringify(hb.degradations.semantic))
    check('降级链：warn 时 notes 说清原因',
      hb.degradations.notes.some((n) => n.includes('模型文件不在')),
      JSON.stringify(hb.degradations.notes))
    check('降级链：warn 会进 issues（能被面板看见）',
      hb.issues.some((i) => i.level === 'warn' && i.code === 'degraded'),
      JSON.stringify(hb.issues.map((i) => i.code)))
    rmSync(brokenRoot, { recursive: true, force: true })
  }

  const total = pass + failures.length
  console.log(`\n${pass}/${total} passed`)
  if (failures.length) {
    console.log('FAILURES:')
    for (const f of failures) console.log(` - ${f.name} :: ${f.detail}`)
    process.exitCode = 1
  } else {
    console.log('ALL GREEN')
  }
}

main().catch((err) => {
  console.error('selftest crashed:', err)
  process.exitCode = 2
})

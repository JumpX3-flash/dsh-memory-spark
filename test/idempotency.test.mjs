// dsh-memory-spark · 归档幂等（t14 / plan-2026-12-15-archive-before-delete §4.4 §4.5 §5.5 §5.8）
// 运行：node test/idempotency.test.mjs
//
// 这一套专测「同一个 sessionId 被 digest 第二次时不许再干活」：
//   判据顺序（already-archived → empty-session → 价值门控 → 原路径）、
//   md 不再随落盘时刻漂移（archivedAt → createdAt）、能力不再重复抽取、
//   reader 注入口（回收站按路径读）、manifest/index 不重复写。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { digestSession, episodeId, rebuildFromManifest, resolveArchiveSkipDelegation } from '../lib/archive.js'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import {
  writeRuntimeConfig, resolveTrashSettings, readRuntimeConfig,
  ARCHIVE_TRASH_KEYS, ARCHIVE_TRASH_DEFAULTS, ARCHIVE_TRASH_BOOLEAN_KEYS
} from '../lib/config.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}
function eq(name, actual, expected) {
  return check(name, () => assert.deepEqual(actual, expected))
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-idem-'))
const layout = ensureLayout(tmp)
const p = runtimePaths(tmp)
const GATE_OFF = { config: { archive: { valueGate: false } } }
const now = () => new Date().toISOString()

// 一段会真的抽出能力的会话（3 个 write → 1 个能力组）：用来证明"第二次不再抽取"不是空转
function events() {
  const t = now()
  const w = (n) => ({
    type: 'tool/call',
    seq: n,
    time: t,
    data: {
      turn: 1,
      step: 1,
      callId: `w${n}`,
      name: 'write',
      arguments: JSON.stringify({
        file_path: `C:/p/lib/mod${n}.mjs`,
        // v3.11 密度门槛：脚本要 ≥1024B 才算有效件（补足正文，语义不变）
        content: `export function fn${n}(x) { return x + ${n} }\nexport const k${n} = ${n}\n` +
          Array.from({ length: 40 }, (_, i) => `// field ${i + 1}: id,name,amount,createdAt,owner`).join('\n') + '\n'
      })
    }
  })
  return [
    { type: 'user/message', seq: 1, time: t, data: { role: 'user', content: [{ type: 'text', text: '帮我把解析逻辑抽成脚本，处理 csv 导出与字段清洗，并写清楚怎么用' }] } },
    w(2), w(3), w(4),
    { type: 'assistant/message', seq: 5, time: t, data: { message: { role: 'assistant', content: [{ type: 'text', text: '已经写好三个模块：导出、清洗、字段映射，用法是先 import 再调用 fn2/fn3。' }] } } }
  ]
}

/** 计数式 sessionQuery：短路正确时，第二次的读取次数必须保持 1。 */
function countingQuery() {
  const counter = { reads: 0, lastId: null }
  const sq = {
    readSession: async (id) => {
      counter.reads += 1
      counter.lastId = id
      return { session: { id, cwd: 'C:/w' }, events: events() }
    }
  }
  return { sq, counter }
}

const SID = 'sess-idem-1'

// ---------- T14-1 首次归档：正常写盘 ----------
const { sq, counter } = countingQuery()
const first = await digestSession(tmp, SID, sq, GATE_OFF)
await check('T14-1a 首归档不 skipped 且 episode 有 id', () => {
  assert.equal(first.skipped, undefined, JSON.stringify(first?.reason))
  assert.equal(first.episode.id, episodeId(SID))
})
await check('T14-1b 首归档调用一次读取', () => assert.equal(counter.reads, 1))
const mdPath = path.join(p.sessionsDir, `${first.episode.id}.md`)
const mdFirst = fs.readFileSync(mdPath, 'utf8')
const mdStatFirst = fs.statSync(mdPath)
await check('T14-1c md 里是 createdAt、不再是 archivedAt', () => {
  assert.ok(mdFirst.includes('- createdAt: '), mdFirst.slice(0, 200))
  assert.ok(!mdFirst.includes('- archivedAt: '), 'md 仍含 archivedAt → 每次重跑都会漂移')
})
await check('T14-1d manifest 行仍保留 archivedAt（语义没变）', () => {
  const row = readJsonl(p.manifestFile).find((r) => r.sessionId === SID)
  assert.ok(row && row.archivedAt && row.createdAt, JSON.stringify(row))
})
await check('T14-1e contentHash = sha256(md) 前 16 位', () => {
  const want = createHash('sha256').update(mdFirst, 'utf8').digest('hex').slice(0, 16)
  assert.equal(first.episode.contentHash, want)
  assert.match(first.episode.contentHash, /^[0-9a-f]{16}$/)
})
await check('T14-1f 首归档抽出了能力（否则后面的"不再抽取"是空转）', () => {
  assert.ok(first.capabilities.created >= 1, JSON.stringify(first.capabilities))
})

// ---------- T14-2 第二次归档：短路，不读日志、不写盘 ----------
const second = await digestSession(tmp, SID, sq, GATE_OFF)
await eq('T14-2a 返回 skipped/reason/sessionId', [second.skipped, second.reason, second.sessionId], [true, 'already-archived', SID])
await eq('T14-2b episodeId 与首次一致', second.episodeId, first.episode.id)
await check('T14-2c 短路在读日志之前（读取次数仍是 1）', () => assert.equal(counter.reads, 1))
await check('T14-2d md 未被重写（mtimeMs 不变）', () => assert.equal(fs.statSync(mdPath).mtimeMs, mdStatFirst.mtimeMs))
await check('T14-2e md 内容不变', () => assert.equal(fs.readFileSync(mdPath, 'utf8'), mdFirst))
await eq('T14-2f manifest 仍只有一条', readJsonl(p.manifestFile).filter((r) => r.sessionId === SID).length, 1)
await eq('T14-2g index 仍只有一条', readJsonl(p.indexFile).filter((r) => r.sessionId === SID).length, 1)
await check('T14-2h 短路时不进能力抽取（返回体根本没有 capabilities）', () => {
  assert.equal('capabilities' in second, false, JSON.stringify(second))
})
await check('T14-2i 返回体带既有 episode 行（向后兼容，不重算）', () => {
  assert.equal(second.episode?.id, first.episode.id)
  assert.equal(second.episode?.createdAt, first.episode.createdAt)
})

// ---------- T14-3 判据顺序：already-archived 优先于 empty-session ----------
const emptyReader = async (id) => ({ session: { id }, events: [] })
const order = await digestSession(tmp, SID, { readSession: emptyReader }, GATE_OFF)
await eq('T14-3 已归档判定先于空会话判定', order.reason, 'already-archived')

// ---------- T14-4 source:'trash' 不允许 force 绕过 ----------
const trashForce = await digestSession(tmp, SID, sq, { ...GATE_OFF, force: true, source: 'trash', trashEntryId: 'fe-1' })
await eq('T14-4 trash 来源 + force 仍短路（不给重复记忆开口）', [trashForce.skipped, trashForce.reason], [true, 'already-archived'])

// ---------- T14-5 force + source:'archive' 保留 replay 语义 ----------
const replayed = await digestSession(tmp, SID, sq, { ...GATE_OFF, force: true })
await check('T14-5a replay 不被短路', () => assert.equal(replayed.skipped, undefined))
await check('T14-5b replay 仍重抽能力（replay 的意义就是重抽）', () => {
  const c = replayed.capabilities
  assert.equal(c.created + c.bumped + c.unchanged, 1, JSON.stringify(c))
})
await check('T14-5c replay 后 md 内容不变（createdAt 稳定，哈希不漂移）', () => {
  assert.equal(fs.readFileSync(mdPath, 'utf8'), mdFirst)
  assert.equal(replayed.episode.contentHash, first.episode.contentHash)
  assert.equal(fs.statSync(mdPath).mtimeMs, mdStatFirst.mtimeMs)
})
await check('T14-5d replay 不新增 manifest 行', () =>
  assert.equal(readJsonl(p.manifestFile).filter((r) => r.sessionId === SID).length, 1))

// ---------- T14-6 reader 注入口：没有 sessionQuery 也能归档（回收站场景） ----------
const freshSid = 'sess-idem-reader'
const seen = []
const viaReader = await digestSession(tmp, freshSid, undefined, {
  ...GATE_OFF,
  source: 'trash',
  trashEntryId: 'fe-9',
  reader: async (id) => { seen.push(id); return { session: { id, cwd: 'C:/w' }, events: events() } }
})
await check('T14-6a reader 注入可独立完成归档', () => {
  assert.equal(viaReader.skipped, undefined, JSON.stringify(viaReader))
  assert.equal(viaReader.episode.sessionId, freshSid)
})
await eq('T14-6b reader 收到 sessionId', seen, [freshSid])
await eq('T14-6c trash 来源与 entryId 落行', [viaReader.episode.source, viaReader.episode.trashEntryId], ['trash', 'fe-9'])
await check('T14-6c2 trash 行能从 manifest 读回（旧行读取不报错）', () => {
  const rows = readJsonl(p.manifestFile)
  const row = rows.find((r) => r.sessionId === freshSid)
  assert.ok(row, 'manifest 里没有 trash 行')
  assert.equal(row.source, 'trash')
  assert.equal(row.trashEntryId, 'fe-9')
  // 旧行（无 contentHash/trashEntryId 的 trash 无关行）读取不报错
  assert.ok(rows.every((r) => typeof r.sessionId === 'string'))
})
await check('T14-6d archive 来源无 trashEntryId', () => {
  assert.equal(first.episode.source, 'archive')
  assert.equal('trashEntryId' in first.episode, false)
})

// ---------- T14-7 无 reader 且无 sessionQuery：仍是 NO_SESSION_QUERY（V3b 回归） ----------
let code = ''
try { await digestSession(tmp, 'sess-idem-none', undefined, GATE_OFF) } catch (err) { code = err.code || '' }
await eq('T14-7 缺读取入口抛 NO_SESSION_QUERY', code, 'NO_SESSION_QUERY')

// ---------- T14-8 fs：trashIndexFile ----------
await eq('T14-8 trashIndexFile = archive/trash-index.json', p.trashIndexFile, path.join(tmp, 'archive', 'trash-index.json'))

// ---------- T14-9 config 七键：键集/默认值/边界 ----------
await eq('T14-9a 八键键集（t13 补 archiveSkipDelegation）', [...ARCHIVE_TRASH_KEYS].sort(), [
  'archiveSkipDelegation',
  'trashArchive', 'trashDailyMax', 'trashMaxEntriesPerScan', 'trashMaxLogBytes',
  'trashScanIntervalMs', 'trashSkipDelegation', 'trashWatch'
])
await eq('T14-9b 无配置时取默认值', resolveTrashSettings(tmp, {}), { ...ARCHIVE_TRASH_DEFAULTS })
await check('T14-9c trashScanIntervalMs=0 是合法值（不是"未设置"）', () => {
  const r = writeRuntimeConfig(tmp, { archive: { trashScanIntervalMs: 0 } })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(resolveTrashSettings(tmp, {}).trashScanIntervalMs, 0)
})
await check('T14-9d 数字越界被 clamp（不留越界值）', () => {
  writeRuntimeConfig(tmp, { archive: { trashDailyMax: 99999, trashMaxLogBytes: 1 } })
  const s = resolveTrashSettings(tmp, {})
  assert.equal(s.trashDailyMax, 1000)
  assert.equal(s.trashMaxLogBytes, 1048576)
})
await check('T14-9e 运行期值优先于插件 Config（未覆盖的键取插件值）', () => {
  const s = resolveTrashSettings(tmp, { archive: { trashDailyMax: 7, trashMaxEntriesPerScan: 7, trashWatch: false } })
  assert.equal(s.trashDailyMax, 1000) // T14-9d 已写进运行期（99999→clamp 1000），运行期优先
  assert.equal(s.trashMaxEntriesPerScan, 7) // 运行期没这个键 → 插件值生效
  assert.equal(s.trashWatch, false)
})

// ---------- T14-10 config 类型校验：写错类型被拒 ----------
await check('T14-10a 布尔键写字符串被拒', () => {
  const r = writeRuntimeConfig(tmp, { archive: { trashArchive: 'yes' } })
  assert.equal(r.ok, false, JSON.stringify(r))
  assert.equal(r.code, 'E_BAD_REQUEST')
})
await check('T14-10b 数字键写非数字被拒', () => {
  const r = writeRuntimeConfig(tmp, { archive: { trashMaxLogBytes: 'x' } })
  assert.equal(r.ok, false, JSON.stringify(r))
  assert.equal(r.code, 'E_BAD_REQUEST')
})
await check('T14-10c 合法写入与 valueGate 共存（不互相清洗）', () => {
  const r = writeRuntimeConfig(tmp, { archive: { trashArchive: false, valueMinScore: 3 } })
  assert.equal(r.ok, true, JSON.stringify(r))
  const cfg = readRuntimeConfig(tmp).archive
  assert.equal(cfg.trashArchive, false)
  assert.equal(cfg.valueMinScore, 3)
  assert.equal(resolveTrashSettings(tmp, {}).trashArchive, false)
})

// ---------- T14-11 同一秒内重复 digest 不会产生两条 episode（真实缺陷场景） ----------
const twice = 'sess-idem-twice'
const r1 = await digestSession(tmp, twice, sq, GATE_OFF)
const r2 = await digestSession(tmp, twice, sq, GATE_OFF)
await check('T14-11 紧邻两次 digest 只留一条，且第二次短路', () => {
  assert.equal(r2.reason, 'already-archived')
  assert.equal(readJsonl(p.manifestFile).filter((r) => r.sessionId === twice).length, 1)
  assert.equal(r1.episode.id, r2.episodeId)
})

// ---------- 汇总 ----------
// ---------- T13-1 config.json 撕裂自愈（P1-4） ----------
await check('T13-1 config 被写坏（knowledge:null / enabled:"yes"）→ 读回已修，下次写入不再把 null 带回去', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-cfg-'))
  // 模拟外部工具/半截写入留下的坏配置
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    enabled: 'yes', knowledge: null, archive: [1, 2], savings: 3, busyInterject: false
  }), 'utf8')
  const cfg = readRuntimeConfig(root)
  assert.equal(cfg.enabled, true, 'enabled 非布尔应回落 true')
  assert.equal('knowledge' in cfg, false, 'knowledge:null 不应原样透传')
  assert.equal('archive' in cfg, false, 'archive 数组不应原样透传')
  assert.equal(cfg.busyInterject, false, '合法字段必须保留')

  const r = writeRuntimeConfig(root, { debug: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual([...r.repaired].sort(), ['archive', 'enabled', 'knowledge', 'savings'],
    `应回报修掉的键，实际 ${JSON.stringify(r.repaired)}`)
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.equal('knowledge' in onDisk, false)
  assert.equal('archive' in onDisk, false)
  assert.equal(onDisk.enabled, true)
  assert.equal(onDisk.debug, true)
  assert.equal(onDisk.busyInterject, false)
  fs.rmSync(root, { recursive: true, force: true })
})

// ---------- T13-2 manifest 有坏行/缺 id → rebuild 报 droppedLines（P2-5） ----------
await check('T13-2 manifest 坏行/缺 id → 返回 droppedLines，空结果时 note 说明「坏掉」而非「没归档过」', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-rb-'))
  ensureLayout(root)
  const lay = runtimePaths(root)
  fs.writeFileSync(lay.manifestFile, '{"id":"a","sessionId":"s1","title":"t"}\nBROKEN\n{"sessionId":"no-id"}\n', 'utf8')
  const r1 = rebuildFromManifest(root)
  assert.equal(r1.episodes, 1, '只有 1 行可用')
  assert.equal(r1.droppedLines, 2, `1 坏 JSON + 1 缺 id，实际 ${r1.droppedLines}`)
  assert.equal(r1.note, '', '非空 manifest 时 note 仍为空串（t20-F5 契约）')

  // 全坏：结果为空，但必须说清是「坏掉了」而不是「本来就没归档过」
  fs.writeFileSync(lay.manifestFile, 'BROKEN\n', 'utf8')
  const r2 = rebuildFromManifest(root)
  assert.equal(r2.episodes, 0)
  assert.equal(r2.droppedLines, 1)
  assert.match(r2.note, /不可用/, `note 应说明坏行，实际 ${r2.note}`)

  // 干净的空 manifest：保持原提示
  fs.writeFileSync(lay.manifestFile, '', 'utf8')
  const r3 = rebuildFromManifest(root)
  assert.equal(r3.droppedLines, 0)
  assert.match(r3.note, /尚无归档会话/, `实际 ${r3.note}`)
  fs.rmSync(root, { recursive: true, force: true })
})

// ---------- T13-3 archive.archiveSkipDelegation 登记进配置白名单（t12 的闸原先写不进去） ----------
await check('T13-3 archiveSkipDelegation 已在白名单：默认 true、可写、类型错拒绝，且 archive.js 能读到', () => {
  assert.equal(ARCHIVE_TRASH_KEYS.includes('archiveSkipDelegation'), true, 'ARCHIVE_TRASH_KEYS 应列出该键')
  assert.equal(ARCHIVE_TRASH_BOOLEAN_KEYS.includes('archiveSkipDelegation'), true, '应作为布尔键登记')
  assert.equal(ARCHIVE_TRASH_DEFAULTS.archiveSkipDelegation, true, '默认值必须是 true（子代理会话默认不归档）')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-skip-'))
  // 默认：闸是开的
  assert.equal(resolveTrashSettings(root, {}).archiveSkipDelegation, true)
  assert.equal(resolveArchiveSkipDelegation(root, {}), true)
  // 旧行为下这里会被静默丢弃（键不在任何白名单里）
  const r = writeRuntimeConfig(root, { archive: { archiveSkipDelegation: false } })
  assert.equal(r.ok, true, JSON.stringify(r))
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.equal(onDisk.archive.archiveSkipDelegation, false, '必须真的落盘，不能被白名单吞掉')
  assert.equal(resolveArchiveSkipDelegation(root, {}), false, 'archive.js 的闸要跟着变')
  assert.equal(resolveTrashSettings(root, {}).archiveSkipDelegation, false)
  // 类型错要拒绝，不能静默吞成默认值
  const bad = writeRuntimeConfig(root, { archive: { archiveSkipDelegation: 'yes' } })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'E_BAD_REQUEST')
  fs.rmSync(root, { recursive: true, force: true })
})

for (const [status, name, detail] of results) {
  if (status === 'FAIL') console.log(`FAIL ${name}\n     ${detail}`)
}
console.log(`\nidempotency: ${passed}/${results.length} passed`)
process.exit(passed === results.length ? 0 : 1)

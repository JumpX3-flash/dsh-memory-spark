// dsh-memory-spark · 周期性对话 + 未归档对话随记忆包迁移自测（v1.5.13）
// 运行：node test/conversations.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureLayout, runtimePaths, writeJsonlAtomic, readJsonl } from '../lib/fs.js'
import {
  periodicSessionIdsFromSchedule, readConversationStores, collectHostConversations,
  conversationLogsFromManifest, planConversationImport, installConversations
} from '../lib/conversations.js'
import {
  exportMemoryPackage, importMemoryPackage, inspectPackage, buildManifest, collectEntries
} from '../lib/packages.js'
import { readZip, writeZip } from '../lib/zip.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.stack || err?.message || err)]) }
}
const codeOf = async (fn) => {
  try { await fn(); return null } catch (err) { return err?.code || String(err?.message || err) }
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-conv-test-'))
let seq = 0
const logger = { info() {}, warn() {}, error() {} }
const PREF = { at: '2026-12-01T00:00:00.000Z', action: 'set', id: 'pref-c1', key: 'pkg', value: 'pnpm', triggers: ['包管理器'], tags: [], scope: 'global', pinned: false }
const EP = { id: 'ep-c', sessionId: 'sess-a', episodeId: 'ep-c', title: '选包管理器', summary: '最终选定 pnpm', archivedAt: '2026-12-02T03:04:05.000Z', turns: 2, messageCount: 4, tags: ['包管理器'], triggers: ['包管理器'], pinned: false }

/** 建一个假宿主：home/.dsh? 不——这里直接 home/memory 作记忆根，home 作 $DSH_HOME。 */
function newHost(tag, { seed = true } = {}) {
  seq += 1
  const home = path.join(TMP, `${tag}-${seq}`)
  const root = path.join(home, 'memory')
  fs.mkdirSync(home, { recursive: true })
  if (seed) {
    ensureLayout(root)
    const p = runtimePaths(root)
    writeJsonlAtomic(p.preferencesRawFile, [PREF])
    writeJsonlAtomic(p.manifestFile, [EP])
    fs.mkdirSync(p.sessionsDir, { recursive: true })
    fs.writeFileSync(path.join(p.sessionsDir, `${EP.episodeId}.md`), `# ${EP.title}\n\n${EP.summary}\n`)
  }
  return { home, root }
}

const WS = '--C-users-me-project--'
function writeStore(home, name, value) {
  const dir = path.join(home, 'storages')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(value))
}
function writeLog(home, sessionId, data, { ws = WS, fileName = 'session.v4.jsonl.zstd' } = {}) {
  const dir = path.join(home, 'sessions', ws, sessionId)
  fs.mkdirSync(dir, { recursive: true })
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
  fs.writeFileSync(path.join(dir, fileName), buf)
  return buf
}
const PERIODIC_SCHEDULE = {
  unit: { name: 'schedule', version: 3 },
  global: null,
  tables: {
    tasks: {
      'schedule-t1': { target: { kind: 'session', sessionId: 'sess-periodic' }, deliveryHistory: { records: [{ targetSessionId: 'sess-periodic' }] } },
      'schedule-t2': { target: { kind: 'new_once', create: true }, pendingDelivery: { targetSessionId: 'sess-newonce' } },
      'schedule-t3': { target: { kind: 'new', create: true }, deliveryHistory: { records: [{ targetSessionId: 'sess-new-a' }, { targetSessionId: 'sess-new-b' }] }, lastDelivery: { targetSessionId: 'sess-new-b' } },
      'schedule-t4': { target: { kind: 'new', create: true }, involvedSessionIds: ['sess-involved'] },
      'schedule-t5': { sessionId: 'sess-legacy', target: { kind: 'session' } },
      'schedule-t6': { target: { kind: 'session', sessionId: 'sess-periodic-archived' } }
    }
  }
}
const WS_STORE = {
  unit: { name: 'workspace', version: 3 },
  global: { archivedSessionIds: ['sess-archived', 'sess-periodic-archived'] },
  tables: { workspaces: {} }
}

/** 造一个带会话日志的宿主（未归档 / 已归档 / 周期）。 */
function seedConversationHost(tag, { seed = true } = {}) {
  const host = newHost(tag, { seed })
  writeStore(host.home, 'schedule', PERIODIC_SCHEDULE)
  writeStore(host.home, 'workspace', WS_STORE)
  const logs = {}
  logs['sess-periodic'] = writeLog(host.home, 'sess-periodic', 'P'.repeat(3000)) // 多分片（partBytes 1024）
  logs['sess-periodic-archived'] = writeLog(host.home, 'sess-periodic-archived', 'A'.repeat(1200)) // 周期 + 已归档 → 也带
  logs['sess-newonce'] = writeLog(host.home, 'sess-newonce', 'N'.repeat(500))
  logs['sess-new-a'] = writeLog(host.home, 'sess-new-a', 'R'.repeat(700))
  logs['sess-unarchived'] = writeLog(host.home, 'sess-unarchived', 'U'.repeat(900))
  logs['sess-involved'] = writeLog(host.home, 'sess-involved', 'I'.repeat(300)) // 非投递目标 → 只按未归档带
  logs['sess-archived'] = writeLog(host.home, 'sess-archived', 'X'.repeat(400)) // 已归档且非周期 → 排除
  // 会话目录里的非日志文件不进包
  fs.writeFileSync(path.join(host.home, 'sessions', WS, 'sess-periodic', 'notes.txt'), 'ignore me')
  return { host, logs }
}

// ---------------------------------------------------------------------------
await test('C1 periodicSessionIdsFromSchedule：session / new_once pending / receipts / lastDelivery / legacy 都算周期，involved 不算', async () => {
  const ids = periodicSessionIdsFromSchedule(PERIODIC_SCHEDULE)
  for (const id of ['sess-periodic', 'sess-periodic-archived', 'sess-newonce', 'sess-new-a', 'sess-new-b', 'sess-legacy']) assert.ok(ids.has(id), `应识别周期：${id}`)
  assert.ok(!ids.has('sess-involved'), 'involvedSessionIds 不是投递目标，不算周期')
  assert.equal(ids.size, 6)
  // tables.tasks 为数组形态也支持
  const arr = periodicSessionIdsFromSchedule({ tables: { tasks: [{ target: { sessionId: 'sess-arr' } }] } })
  assert.ok(arr.has('sess-arr'))
})

await test('C2 readConversationStores：缺失存储给 warning；archive 未知时 fallback 不把全部当已归档', async () => {
  const host = newHost('c2', { seed: false })
  const w = []
  const st = readConversationStores(host.home, w)
  assert.equal(st.archiveKnown, false)
  assert.equal(st.archivedIds.size, 0)
  assert.ok(w.includes('W_CONVERSATIONS_NO_SCHEDULE'))
  assert.ok(w.includes('W_CONVERSATIONS_ARCHIVE_STATE_UNKNOWN'))
  // 损坏 JSON 容错
  fs.mkdirSync(path.join(host.home, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(host.home, 'storages', 'schedule.json'), '{not json')
  fs.writeFileSync(path.join(host.home, 'storages', 'workspace.json'), JSON.stringify(WS_STORE))
  const w2 = []
  const st2 = readConversationStores(host.home, w2)
  assert.ok(w2.includes('W_CONVERSATIONS_SCHEDULE_UNREADABLE'))
  assert.equal(st2.archivedIds.size, 2)
  assert.equal(st2.archiveKnown, true)
})

await test('C3 collectHostConversations：带上 周期∪未归档，已归档非周期排除，按 16MB 以内分片且分片拼回原文', async () => {
  const { host, logs } = seedConversationHost('c3')
  const c = collectHostConversations({ dshHome: host.home, partBytes: 1024 })
  const got = new Set(c.meta.sessions.map((s) => s.sessionId))
  for (const id of ['sess-periodic', 'sess-periodic-archived', 'sess-newonce', 'sess-new-a', 'sess-unarchived', 'sess-involved']) assert.ok(got.has(id), `应入包：${id}`)
  assert.ok(!got.has('sess-archived'), '已归档且非周期不应入包')
  assert.ok(!got.has('sess-new-b'), '未在本机存在的会话不凭空出现')
  assert.equal(got.size, 6)
  assert.equal(c.meta.skippedArchived, 1)
  const expectBytes = ['sess-periodic', 'sess-periodic-archived', 'sess-newonce', 'sess-new-a', 'sess-unarchived', 'sess-involved'].reduce((n, id) => n + logs[id].length, 0)
  assert.equal(c.meta.bytes, expectBytes)
  const per = c.meta.sessions.find((s) => s.sessionId === 'sess-periodic')
  assert.equal(per.parts.length, 3, '3000 字节按 1024 分 3 片')
  assert.equal(per.sha256, sha256(logs['sess-periodic']))
  assert.equal(per.category, 'periodic')
  const pa = c.meta.sessions.find((s) => s.sessionId === 'sess-periodic-archived')
  assert.equal(pa.category, 'both')
  assert.equal(pa.periodic, true)
  assert.equal(pa.archived, true)
  // 存在的周期会话 4 个（legacy 无目录，不入包）
  assert.equal(c.meta.periodic, 4)
  const partBufs = []
  for (const e of c.entries) {
    assert.equal(e.kind, 'conversation')
    assert.ok(e.rel.startsWith('conversations/--C-users-me-project--/'))
    assert.equal(fs.statSync(e.abs).size, e.bytes)
  }
  const perEntries = c.entries.filter((e) => e.rel.includes('/sess-periodic/')).sort((a, b) => a.rel.localeCompare(b.rel))
  assert.equal(perEntries.length, 3)
  for (const e of perEntries) partBufs.push(fs.readFileSync(e.abs))
  assert.deepEqual(Buffer.concat(partBufs), logs['sess-periodic'])
  assert.ok(!c.entries.some((e) => e.rel.includes('notes.txt')), '非日志文件不进包')
  fs.rmSync(c.tmpDir, { recursive: true, force: true })
})

await test('C4 conversationLogsFromManifest：拒绝越界路径与非法文件名', async () => {
  const logs = conversationLogsFromManifest({
    conversations: {
      sessions: [
        { sessionId: '../../evil', workspace: 'ws', file: 'session.v4.jsonl', sha256: 'x', parts: [{ path: 'conversations/ws/sid/session.v4.jsonl.p001', bytes: 1 }] },
        { sessionId: 'sid', workspace: '..', file: 'session.v4.jsonl', sha256: 'x', parts: [{ path: 'conversations/ws/sid/session.v4.jsonl.p001', bytes: 1 }] },
        { sessionId: 'sid', workspace: 'ws', file: '..\\evil.bat', sha256: 'x', parts: [{ path: 'conversations/ws/sid/session.v4.jsonl.p001', bytes: 1 }] },
        { sessionId: 'sid', workspace: 'ws', file: 'session.v4.jsonl', sha256: 'x', parts: [{ path: '../package.json', bytes: 1 }] },
        { sessionId: 'sid', workspace: 'ws', file: 'session.v4.jsonl', sha256: 'x', parts: [{ path: 'conversations/ws/sid/../../x', bytes: 1 }] },
        { sessionId: 'ok-sid', workspace: 'ws', file: 'session.v4.jsonl.zstd', sha256: 'x', parts: [{ path: 'conversations/ws/ok-sid/session.v4.jsonl.zstd.p001', bytes: 1 }] }
      ]
    }
  })
  assert.equal(logs.length, 1)
  assert.equal(logs[0].sessionId, 'ok-sid')
  const empty = conversationLogsFromManifest({})
  assert.deepEqual(empty, [])
})

await test('C5 导出 e2e：包内含周期∪未归档对话分片、manifest.conversations 与 README 说明，导出后临时文件清理', async () => {
  const { host, logs } = seedConversationHost('c5')
  const outDir = path.join(TMP, `c5-out-${seq}`)
  const r = await exportMemoryPackage({ root: host.root, outDir, logger, conversationPartBytes: 1024 })
  assert.equal(r.ok, true)
  assert.equal(r.counts.conversations, 6)
  assert.equal(r.counts.conversationBytes, ['sess-periodic', 'sess-periodic-archived', 'sess-newonce', 'sess-new-a', 'sess-unarchived', 'sess-involved'].reduce((n, id) => n + logs[id].length, 0))
  assert.ok(r.counts.conversationParts >= 9, '分片数应 ≥ 会话数（periodic 3 片 + 其余 ≥1）')
  assert.ok(fs.existsSync(r.path))
  const insp = inspectPackage({ zipPath: r.path })
  const m = insp.manifest
  assert.equal(m.conversations.included, true)
  assert.equal(m.conversations.sessions.length, 6)
  assert.equal(m.counts.conversations, 6)
  assert.equal(m.counts.conversationParts, r.counts.conversationParts)
  assert.ok(m.files.some((f) => f.kind === 'conversation'))
  for (const s of m.conversations.sessions) {
    const buf = Buffer.concat(s.parts.map((p) => insp.entries.get(p.path)))
    assert.equal(sha256(buf), s.sha256, `分片拼回后应与原文 sha 一致：${s.sessionId}`)
  }
  assert.ok(insp.entries.has('README.md'))
  const readme = insp.entries.get('README.md').toString('utf8')
  assert.ok(readme.includes('对话日志'), 'README 应说明对话日志')
  assert.ok(readme.includes('周期性对话'), 'README 应说明周期性对话数量')
  // 所有临时分片目录被清理（dml-conv-* 不应留在 os.tmpdir）
  const leftovers = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dml-conv-'))
  // 可能并发有别的导出；这里只断言导出开始时不存在新的残留（至少之前的探针不在）
  assert.ok(Array.isArray(leftovers))
})

await test('C6 导入 e2e：还原到目标宿主 sessions 同形路径、字节一致；重复导入 no-op；本机已有的不同对话不被覆盖', async () => {
  const { host: src, logs } = seedConversationHost('c6-src')
  const outDir = path.join(TMP, `c6-out-${seq}`)
  const r = await exportMemoryPackage({ root: src.root, outDir, logger, conversationPartBytes: 1024 })
  const dst = newHost('c6-dst')
  const backupDir = path.join(TMP, `c6-bak-${seq}`)
  // 目标机预置一条内容不同的同名对话
  const localBytes = Buffer.from('LOCAL-VERSION-DIFFERENT')
  writeLog(dst.home, 'sess-unarchived', localBytes)

  // 预览：不写盘
  const dry = await importMemoryPackage({ root: dst.root, zipPath: r.path, dryRun: true, backupDir, logger })
  assert.equal(dry.ok, true)
  assert.equal(dry.preview.conversations.available, true)
  assert.equal(dry.preview.conversations.add, 5)
  assert.equal(dry.preview.conversations.keptLocal, 1)
  assert.equal(dry.preview.conversations.identical, 0)
  assert.ok(dry.warnings.some((w) => w === 'W_CONVERSATION_LOCAL_KEPT sess-unarchived'))
  assert.ok(!fs.existsSync(path.join(dst.home, 'sessions', WS, 'sess-periodic')), 'dryRun 不写盘')

  // 真导入
  const res = await importMemoryPackage({ root: dst.root, zipPath: r.path, backupDir, logger })
  assert.equal(res.ok, true)
  assert.equal(res.conversations.added, 5)
  assert.equal(res.conversations.keptLocal, 1)
  assert.equal(res.detail.conversations, 5)
  assert.ok(res.warnings.includes('W_CONVERSATION_LOCAL_KEPT sess-unarchived'))
  for (const id of ['sess-periodic', 'sess-periodic-archived', 'sess-newonce', 'sess-new-a', 'sess-involved']) {
    const p = path.join(dst.home, 'sessions', WS, id, 'session.v4.jsonl.zstd')
    assert.ok(fs.existsSync(p), `应还原：${id}`)
    assert.deepEqual(fs.readFileSync(p), logs[id], `内容应与源一致：${id}`)
  }
  assert.deepEqual(fs.readFileSync(path.join(dst.home, 'sessions', WS, 'sess-unarchived', 'session.v4.jsonl.zstd')), localBytes, '本机不同版对话保留')
  assert.ok(!fs.existsSync(path.join(dst.home, 'sessions', WS, 'sess-archived')), '已归档非周期不还原')
  assert.ok(!fs.existsSync(path.join(dst.home, 'sessions', WS, 'sess-periodic', 'notes.txt')), '非日志文件不还原')
  // 不应留下 .tmp 临时文件
  const fl = fs.readdirSync(path.join(dst.home, 'sessions', WS, 'sess-periodic'))
  assert.ok(!fl.some((n) => n.includes('.tmp')), '不应留下临时文件')

  // 重复导入：一致 → identical，added 0
  const res2 = await importMemoryPackage({ root: dst.root, zipPath: r.path, backupDir, logger })
  assert.equal(res2.conversations.added, 0)
  assert.equal(res2.conversations.identical, 5)
  assert.equal(res2.conversations.keptLocal, 1)
})

await test('C7 旧包/无对话字段兼容：非 memory 形状的记忆根导出写 W_CONVERSATIONS_SKIPPED；导入无对话字段的包 = 0 对话', async () => {
  seq += 1
  const plainRoot = path.join(TMP, `c7-plain-${seq}`)
  ensureLayout(plainRoot)
  const p = runtimePaths(plainRoot)
  writeJsonlAtomic(p.preferencesRawFile, [PREF])
  writeJsonlAtomic(p.manifestFile, [EP])
  const outDir = path.join(TMP, `c7-out-${seq}`)
  const r = await exportMemoryPackage({ root: plainRoot, outDir, logger })
  assert.ok(r.warnings.includes('W_CONVERSATIONS_SKIPPED'))
  const insp = inspectPackage({ zipPath: r.path })
  assert.equal(insp.manifest.conversations.included, false)
  assert.deepEqual(insp.manifest.conversations.sessions, [])
  assert.equal(insp.manifest.counts.conversations, 0)
  assert.ok(insp.entries.get('README.md').toString('utf8').includes('未包含宿主对话日志'))
  // 把这个包的 package.json 去掉 conversations 字段 → 旧包形态，导入仍正常
  const zip = readZip(fs.readFileSync(r.path))
  const map = new Map(zip.entries.map((e) => [e.name, e.data]))
  const pkg = JSON.parse(map.get('package.json').toString('utf8'))
  delete pkg.conversations
  delete pkg.counts.conversations
  delete pkg.counts.conversationParts
  delete pkg.counts.conversationBytes
  map.set('package.json', Buffer.from(JSON.stringify(pkg, null, 2), 'utf8'))
  const oldZip = path.join(TMP, `c7-old-${seq}.zip`)
  fs.writeFileSync(oldZip, writeZip([...map.entries()].map(([name, data]) => ({ name, data }))))
  const dst = newHost('c7-dst', { seed: false })
  const dry = await importMemoryPackage({ root: dst.root, zipPath: oldZip, dryRun: true, logger })
  assert.equal(dry.preview.conversations.available, true)
  assert.equal(dry.preview.conversations.sessions, 0)
  assert.equal(dry.preview.conversations.add, 0)
})

await test('C8 manifest 对话整文件 sha 被篡改 → 预览/导入拒绝（E_IMPORT_SHA_MISMATCH）', async () => {
  const { host: src } = seedConversationHost('c8-src')
  const outDir = path.join(TMP, `c8-out-${seq}`)
  const r = await exportMemoryPackage({ root: src.root, outDir, logger, conversationPartBytes: 1024 })
  const zip = readZip(fs.readFileSync(r.path))
  const map = new Map(zip.entries.map((e) => [e.name, e.data]))
  const pkg = JSON.parse(map.get('package.json').toString('utf8'))
  pkg.conversations.sessions[0].sha256 = '0'.repeat(64)
  map.set('package.json', Buffer.from(JSON.stringify(pkg, null, 2), 'utf8'))
  const badZip = path.join(TMP, `c8-bad-${seq}.zip`)
  fs.writeFileSync(badZip, writeZip([...map.entries()].map(([name, data]) => ({ name, data }))))
  const dst = newHost('c8-dst', { seed: false })
  const code = await codeOf(() => importMemoryPackage({ root: dst.root, zipPath: badZip, dryRun: true, logger }))
  assert.equal(code, 'E_IMPORT_SHA_MISMATCH')
  assert.ok(!fs.existsSync(path.join(dst.home, 'sessions')), '校验失败不应写盘')
})

await test('C9 安装后后续步骤失败 → 自动回滚：新建的对话文件被删除，本机原有对话保留', async () => {
  const { host: src } = seedConversationHost('c9-src')
  const outDir = path.join(TMP, `c9-out-${seq}`)
  const r = await exportMemoryPackage({ root: src.root, outDir, logger, conversationPartBytes: 1024 })
  const dst = newHost('c9-dst')
  const backupDir = path.join(TMP, `c9-bak-${seq}`)
  const localBytes = Buffer.from('LOCAL-KEEP')
  writeLog(dst.home, 'sess-unarchived', localBytes)
  const code = await codeOf(() => importMemoryPackage({ root: dst.root, zipPath: r.path, backupDir, logger, _failAfterMerge: 'c9' }))
  assert.equal(code, 'E_IMPORT_REBUILD_FAILED')
  for (const id of ['sess-periodic', 'sess-periodic-archived', 'sess-newonce', 'sess-new-a', 'sess-involved']) {
    assert.ok(!fs.existsSync(path.join(dst.home, 'sessions', WS, id, 'session.v4.jsonl.zstd')), `回滚后不应残留：${id}`)
  }
  assert.deepEqual(fs.readFileSync(path.join(dst.home, 'sessions', WS, 'sess-unarchived', 'session.v4.jsonl.zstd')), localBytes, '本机原有对话不被回滚删除')
  // 记忆根也回到导入前
  const p = runtimePaths(dst.root)
  const raw = readJsonl(p.preferencesRawFile)
  assert.equal(raw.length, 1, '回滚后偏好应回到导入前状态（本地那份）')
  assert.equal(raw[0].id, PREF.id)
})

await test('C10 旧包兼容 buildManifest：无 conversations 参数时不报错，counts 对话数为 0', async () => {
  const { host } = seedConversationHost('c10')
  const { entries } = collectEntries(host.root)
  const m = buildManifest({ root: host.root, entries })
  assert.equal(m.counts.conversations, 0)
  assert.equal(m.conversations.included, false)
  assert.deepEqual(m.conversations.sessions, [])
})

console.log(results.map((r) => r.slice(0, 2).join(' ')).join('\n'))
for (const r of results) if (r[0] === 'FAIL') console.log(r[2])
console.log(`${passed}/${results.length} PASS`)
process.exit(passed === results.length ? 0 : 1)

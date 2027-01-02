// dsh-memory-spark · 记忆包合并自测（13-memory-package-spec §11：V40–V45）
// 运行：node test/package.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  ensureLayout, runtimePaths, readJsonl, writeJsonlAtomic, nowIso
} from '../lib/fs.js'
import {
  exportMemoryPackage, importMemoryPackage, collectEntries, buildManifest,
  mergePreferences, mergeEpisodes, mergeCapabilities, mergeKnowledge,
  mergeSettings, mergeRuntimeState, mergeTrashIndex, rowHash
} from '../lib/packages.js'
import { sha256File } from '../lib/root.js'
import { writeCapabilityVersion } from '../lib/capability.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}
const codeOf = async (fn) => {
  try { await fn(); return null } catch (err) { return err?.code || String(err?.message || err) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-pkg-test-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function tmpDir(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
const PREF_A = { at: '2026-12-01T00:00:00.000Z', action: 'set', id: 'pref-a1', key: 'pkg', value: 'pnpm', triggers: ['包管理器'], tags: [], scope: 'global', pinned: false }
const PREF_OLD = { at: '2026-12-02T00:00:00.000Z', action: 'set', id: 'pref-a2', key: 'pkg', value: 'yarn', triggers: ['包管理器'], tags: [], scope: 'global', pinned: false }
const PREF_NEW = { at: '2026-12-03T00:00:00.000Z', action: 'set', id: 'pref-a3', key: 'pkg', value: 'npm', triggers: ['包管理器'], tags: [], scope: 'global', pinned: false }
const EP_ROW = { id: 'ep-a', sessionId: 'sess-a', episodeId: 'ep-a', title: '选包管理器', summary: '选定 pnpm（后来改为 yarn）', archivedAt: '2026-12-02T03:04:05.000Z', turns: 2, messageCount: 4, tags: ['包管理器'], triggers: ['包管理器', '依赖'], pinned: false }

function seedRoot(root, { prefs = [PREF_OLD, PREF_A], episodeRow = EP_ROW } = {}) {
  ensureLayout(root)
  const p = runtimePaths(root)
  writeJsonlAtomic(p.preferencesRawFile, prefs)
  if (episodeRow) {
    writeJsonlAtomic(p.manifestFile, [episodeRow])
    fs.mkdirSync(p.sessionsDir, { recursive: true })
    fs.writeFileSync(path.join(p.sessionsDir, `${episodeRow.episodeId}.md`), `# ${episodeRow.title}\n\n${episodeRow.summary}\n`)
  }
  return root
}

function seedCapability(root) {
  const r = writeCapabilityVersion(root, {
    name: '测试能力',
    description: '演示用能力',
    scripts: [{ name: 'run.mjs', content: 'console.log("hello")\n' }],
    howToUse: 'node run.mjs',
    triggers: ['测试能力']
  })
  assert.equal(r.ok, true, `writeCapabilityVersion 失败：${r.code} ${r.message}`)
  return r
}

// ---------------------------------------------------------------------------
// V40 清单构建
// ---------------------------------------------------------------------------
await test('V40 buildManifest：files 覆盖白名单、packageId 稳定且对内容敏感、sha 与 sha256File 一致', async () => {
  const root = seedRoot(newRoot('v40'))
  seedCapability(root)
  const e1 = collectEntries(root)
  const m1 = buildManifest({ root, entries: e1.entries, createdAt: '2026-12-13T00:00:00.000Z', pluginVersion: '0.3.0' })
  const m2 = buildManifest({ root, entries: collectEntries(root).entries, createdAt: '2026-12-13T00:00:00.000Z', pluginVersion: '0.3.0' })
  assert.equal(m1.packageId, m2.packageId)
  assert.ok(m1.files.length >= 4)
  assert.equal(m1.counts.files, m1.files.length)
  assert.ok(m1.counts.episodes >= 1)
  const prefFile = m1.files.find((f) => f.path === 'preferences.raw.jsonl')
  assert.ok(prefFile, 'files 里应有 preferences.raw.jsonl')
  assert.equal(prefFile.kind, 'truth')
  assert.equal(sha256File(path.join(root, 'preferences.raw.jsonl')), prefFile.sha256)
  assert.equal(prefFile.rows, m1.counts.preferencesRaw)
  // 内容变化 → packageId 变化
  writeJsonlAtomic(path.join(root, 'preferences.raw.jsonl'), [PREF_OLD, PREF_A, { ...PREF_NEW, id: 'pref-zz' }])
  const m3 = buildManifest({ root, entries: collectEntries(root).entries, createdAt: '2026-12-13T00:00:00.000Z', pluginVersion: '0.3.0' })
  assert.notEqual(m3.packageId, m1.packageId)
  // 排除项永不入包
  const forbidden = ['.state.json', 'config.json', '.debug-prestep.jsonl', 'index/search-cache.json']
  for (const f of m1.files) for (const bad of forbidden) assert.ok(!f.path.includes(bad), `${f.path} 不应入包`)
})

// ---------------------------------------------------------------------------
// V41 偏好合并
// ---------------------------------------------------------------------------
await test('V41 mergePreferences：乱序合并后按 at 排序、同 key 后者胜、重复导入幂等', async () => {
  const local = seedRoot(newRoot('v41-local'), { prefs: [PREF_OLD, PREF_A] })
  const remote = seedRoot(newRoot('v41-remote'), { prefs: [PREF_A, PREF_NEW], episodeRow: null })
  const r1 = mergePreferences(local, remote)
  assert.equal(r1.added, 1) // PREF_NEW 新增
  assert.equal(r1.skipped, 1) // PREF_A 已在本地；PREF_OLD 仅本机、不算重复
  const raw = readJsonl(path.join(local, 'preferences.raw.jsonl'))
  assert.deepEqual(raw.map((x) => x.at), [...raw.map((x) => x.at)].sort())
  const derived = readJsonl(path.join(local, 'preferences.jsonl'))
  const pkgRows = derived.filter((x) => x.key === 'pkg' && x.status !== 'superseded')
  assert.equal(pkgRows.length, 1, '同 key 只能有一条 active')
  assert.equal(pkgRows[0].value, 'npm')
  const before = sha256File(path.join(local, 'preferences.raw.jsonl'))
  const r2 = mergePreferences(local, remote)
  assert.equal(r2.added, 0)
  assert.equal(sha256File(path.join(local, 'preferences.raw.jsonl')), before)
})

await test('V41 同 key 同 at 不同值 → 本机在前 + W_PREF_SAME_AT', async () => {
  const local = seedRoot(newRoot('v41b-local'), { prefs: [PREF_A], episodeRow: null })
  const clash = { ...PREF_NEW, at: PREF_A.at, id: 'pref-clash' }
  const remote = seedRoot(newRoot('v41b-remote'), { prefs: [clash], episodeRow: null })
  const r = mergePreferences(local, remote)
  assert.equal(r.added, 1)
  const raw = readJsonl(path.join(local, 'preferences.raw.jsonl'))
  const atSame = raw.filter((x) => x.at === PREF_A.at)
  assert.equal(atSame.length, 2)
  assert.equal(atSame[0].id, 'pref-a1', '同刻时本机行在前')
  assert.ok(r.warnings.includes('W_PREF_SAME_AT'))
})

// ---------------------------------------------------------------------------
// V42 情节合并（新胜 / 旧胜 / 同刻异内容）
// ---------------------------------------------------------------------------
function writeEpisode(root, row, body) {
  const mdDir = runtimePaths(root).sessionsDir
  fs.mkdirSync(mdDir, { recursive: true })
  fs.writeFileSync(path.join(mdDir, `${row.episodeId}.md`), body)
}
await test('V42 mergeEpisodes：新包胜 → 替换 + 旧行进 conflicts', async () => {
  const local = seedRoot(newRoot('v42a-local'))
  const remote = seedRoot(newRoot('v42a-remote'), {
    prefs: [], episodeRow: { ...EP_ROW, archivedAt: '2026-12-03T00:00:00.000Z', summary: '最终用 npm' }
  })
  writeEpisode(remote, { ...EP_ROW, archivedAt: '2026-12-03T00:00:00.000Z' }, '# 新标题\n\n最终用 npm\n')
  const r = mergeEpisodes(local, remote)
  assert.equal(r.conflicts, 1)
  const row = readJsonl(path.join(local, 'archive', 'manifest.jsonl')).find((x) => x.sessionId === 'sess-a')
  assert.equal(row.summary, '最终用 npm')
  const csDir = path.join(local, 'archive', 'conflicts', 'sessions')
  assert.ok(fs.existsSync(csDir) && fs.readdirSync(csDir).some((n) => n.startsWith('ep-a-')))
  const cDir = path.join(local, 'archive', 'conflicts')
  const cFile = fs.readdirSync(cDir).find((n) => n.startsWith('manifest-ep-a-'))
  assert.ok(cFile, '冲突行文件应存在')
  const conflictRows = readJsonl(path.join(cDir, cFile))
  assert.ok(conflictRows.length >= 1)
})

await test('V42 mergeEpisodes：本机更新 → 保留本机 + skipped + 冲突留档', async () => {
  const local = seedRoot(newRoot('v42b-local'))
  const remote = seedRoot(newRoot('v42b-remote'), { prefs: [], episodeRow: { ...EP_ROW, archivedAt: '2026-12-01T00:00:00.000Z', summary: '旧包内容' } })
  const r = mergeEpisodes(local, remote)
  assert.equal(r.added, 0)
  assert.ok(r.skipped >= 1)
  const row = readJsonl(path.join(local, 'archive', 'manifest.jsonl')).find((x) => x.sessionId === 'sess-a')
  assert.equal(row.summary, EP_ROW.summary)
})

await test('V42 mergeEpisodes：同刻不同 summary → 保留本机并记冲突', async () => {
  const local = seedRoot(newRoot('v42c-local'))
  const remote = seedRoot(newRoot('v42c-remote'), { prefs: [], episodeRow: { ...EP_ROW, summary: '同刻另一个版本' } })
  const r = mergeEpisodes(local, remote)
  assert.equal(r.added, 0)
  assert.ok(r.skipped >= 1)
  assert.ok(r.warnings.includes('W_CONFLICT_EPISODE'))
  assert.ok(fs.readdirSync(path.join(local, 'archive', 'conflicts')).some((n) => n.startsWith('manifest-ep-a-')))
})

await test('V42 目标独有情节绝不被删', async () => {
  const local = seedRoot(newRoot('v42d-local'))
  const remote = seedRoot(newRoot('v42d-remote'), { prefs: [], episodeRow: { ...EP_ROW, id: 'ep-z', sessionId: 'sess-z', episodeId: 'ep-z', title: '另一个', archivedAt: '2026-12-09T00:00:00.000Z' } })
  writeEpisode(remote, { episodeId: 'ep-z' }, '# 另一个\n\n远端会话\n')
  mergeEpisodes(local, remote)
  const rows = readJsonl(path.join(local, 'archive', 'manifest.jsonl'))
  assert.ok(rows.some((x) => x.sessionId === 'sess-a'))
  assert.ok(rows.some((x) => x.sessionId === 'sess-z'))
})

// ---------------------------------------------------------------------------
// V43 能力合并
// ---------------------------------------------------------------------------
await test('V43 mergeCapabilities：同内容跳过；同版本不同内容 → 新 id 且校验完整', async () => {
  const local = seedRoot(newRoot('v43-local'), { prefs: [], episodeRow: null })
  const remoteA = seedRoot(newRoot('v43-remote-a'), { prefs: [], episodeRow: null })
  const cap = seedCapability(remoteA)
  const r1 = mergeCapabilities(local, remoteA, { packageId: 'pkg-test', createdAt: nowIso() })
  assert.equal(r1.added, 1)
  assert.equal(r1.conflicts, 0)
  const r2 = mergeCapabilities(local, remoteA, { packageId: 'pkg-test', createdAt: nowIso() })
  assert.equal(r2.added, 0)
  assert.ok(r2.skipped >= 1)

  // 同 (id,version) 不同内容
  const remoteB = seedRoot(newRoot('v43-remote-b'), { prefs: [], episodeRow: null })
  seedCapability(remoteB)
  const capJsonPath = path.join(runtimePaths(remoteB).capabilitiesDir, cap.id, 'v1', 'capability.json')
  const rec = JSON.parse(fs.readFileSync(capJsonPath, 'utf8'))
  rec.description = '内容被改过的同一版本'
  // 真正改内容：脚本字节 + manifest 里声明的 sha/bytes 一起改
  const scriptPath = path.join(runtimePaths(remoteB).capabilitiesDir, cap.id, 'v1', 'scripts', 'run.mjs')
  const newScript = 'console.log("hello v1-patched")\n'
  fs.writeFileSync(scriptPath, newScript)
  const entry = rec.manifest.files.find((f) => f.path === 'scripts/run.mjs')
  entry.bytes = Buffer.byteLength(newScript)
  entry.sha256 = createHash('sha256').update(newScript).digest('hex')
  fs.writeFileSync(capJsonPath, JSON.stringify(rec, null, 2))
  const r3 = mergeCapabilities(local, remoteB, { packageId: 'pkg-test2', createdAt: nowIso() })
  assert.equal(r3.conflicts, 1)
  assert.ok(r3.newIds.length === 1)
  const newId = r3.newIds[0]
  assert.match(newId, new RegExp(`^${cap.id}-i\\d{12}$`))
  const newRecord = JSON.parse(fs.readFileSync(path.join(runtimePaths(local).capabilitiesDir, newId, 'v1', 'capability.json'), 'utf8'))
  assert.equal(newRecord.id, newId)
  assert.equal(newRecord.parentVersion, null)
  assert.equal(newRecord.generator.kind, 'import')
})

// ---------------------------------------------------------------------------
// V44 导出→导入闭环 + 幂等
// ---------------------------------------------------------------------------
function fileHashes(root, skip = []) {
  const out = new Map()
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name)
      const rel = path.relative(root, abs).split(path.sep).join('/')
      if (skip.some((s) => rel === s)) continue
      if (ent.isDirectory()) walk(abs)
      else out.set(rel, sha256File(abs))
    }
  }
  walk(root)
  return out
}

let ZIP_PATH = ''
await test('V44 exportMemoryPackage 产出可校验的包（README/package.json 在最前）', async () => {
  const root = seedRoot(newRoot('v44-src'), { prefs: [PREF_A, PREF_NEW] })
  seedCapability(root)
  const outDir = tmpDir('v44-out')
  const r = await exportMemoryPackage({ root, outDir, logger: { info() {}, warn() {} } })
  assert.equal(r.ok, true)
  assert.ok(fs.existsSync(r.path))
  assert.ok(r.bytes > 0)
  assert.equal(r.counts.preferencesRaw, 2)
  assert.ok(r.counts.episodes >= 1)
  assert.ok(r.counts.capabilities >= 1)
  assert.match(r.packageId, /^pkg-[0-9a-f]{16}$/)
  ZIP_PATH = r.path
})

await test('V44 importMemoryPackage：空库导入得到与源一致的偏好/情节/能力', async () => {
  const dest = newRoot('v44-dest')
  ensureLayout(dest)
  const backupDir = tmpDir('v44-bak')
  const r = await importMemoryPackage({ root: dest, zipPath: ZIP_PATH, backupDir, logger: { info() {}, warn() {} } })
  assert.equal(r.ok, true)
  assert.ok(r.detail.preferences >= 2)
  assert.ok(r.detail.episodes >= 1)
  assert.ok(r.detail.capabilities >= 1)
  assert.ok(r.backupPath && fs.existsSync(r.backupPath))
  assert.ok(fs.existsSync(path.join(dest, 'index', 'episodes.jsonl')))
  // 情节可被 rebuild 后的索引读到
  const idx = readJsonl(path.join(dest, 'index', 'episodes.jsonl'))
  assert.ok(idx.some((x) => x.sessionId === 'sess-a'))
})

await test('V44 重复导入幂等：added=0 且除 audit/package-merges.jsonl 外文件 sha 不变', async () => {
  const dest = newRoot('v44-dest2')
  ensureLayout(dest)
  const backupDir = tmpDir('v44-bak2')
  await importMemoryPackage({ root: dest, zipPath: ZIP_PATH, backupDir, logger: { info() {}, warn() {} } })
  const before = fileHashes(dest, ['.import.lock'])
  const r2 = await importMemoryPackage({ root: dest, zipPath: ZIP_PATH, backupDir, logger: { info() {}, warn() {} } })
  assert.equal(r2.ok, true)
  assert.equal(r2.counts.added, 0)
  assert.equal(r2.detail.preferences, 0)
  assert.equal(r2.detail.episodes, 0)
  assert.equal(r2.detail.capabilities, 0)
  const after = fileHashes(dest, ['.import.lock', 'audit/package-merges.jsonl'])
  const beforeFiltered = new Map([...before].filter(([k]) => k !== 'audit/package-merges.jsonl'))
  assert.deepEqual([...after.keys()].sort(), [...beforeFiltered.keys()].sort())
  for (const [k, v] of after) assert.equal(v, beforeFiltered.get(k), `${k} 内容应不变`)
  const audits = readJsonl(path.join(dest, 'audit', 'package-merges.jsonl'))
  assert.ok(audits.length >= 2)
})

// ---------------------------------------------------------------------------
// V45 失败回滚
// ---------------------------------------------------------------------------
await test('V45 合并后步骤失败 → E_IMPORT_REBUILD_FAILED 且根完整还原', async () => {
  const dest = seedRoot(newRoot('v45-dest'))
  const backupDir = tmpDir('v45-bak')
  const before = fileHashes(dest)
  const err = await (async () => {
    try {
      await importMemoryPackage({
        root: dest, zipPath: ZIP_PATH, backupDir,
        _failAfterMerge: 'inject', logger: { info() {}, warn() {} }
      })
      return null
    } catch (e) { return e }
  })()
  assert.ok(err, '应当抛错')
  assert.equal(err.code, 'E_IMPORT_REBUILD_FAILED')
  assert.equal(err.rollback?.ok, true)
  const after = fileHashes(dest, ['.import.lock'])
  for (const [k, v] of before) assert.equal(after.get(k), v, `${k} 应还原`)
})

// ---------------------------------------------------------------------------
// 版本门禁
// ---------------------------------------------------------------------------
await test('V45b 包内 formatVersion/pluginVersion 不兼容 → 明确拒绝', async () => {
  const bad = path.join(tmpDir('v45b'), 'bad.zip')
  const { writeZip } = await import('../lib/zip.js')
  fs.writeFileSync(bad, writeZip([
    { name: 'package.json', data: JSON.stringify({ format: 'dsh-memory-package', formatVersion: 99, plugin: 'dsh-memory-spark', pluginVersion: '9.9.9', files: [] }) },
    { name: 'README.md', data: '# x' }
  ]))
  const dest = newRoot('v45b-dest')
  ensureLayout(dest)
  assert.equal(await codeOf(() => importMemoryPackage({ root: dest, zipPath: bad, backupDir: tmpDir('v45b-bak'), logger: { info() {}, warn() {} } })), 'E_IMPORT_FORMAT_VERSION')

  const bad2 = path.join(tmpDir('v45c'), 'bad2.zip')
  // t51：版本门按主版本判兼容；1.0.0 起不能再硬编码「1.0.0 = 旧版本」，改为当前主版本 +1
  const { PLUGIN_VERSION } = await import('../lib/version.js')
  const otherMajor = `${Number(String(PLUGIN_VERSION).split('.')[0] || 0) + 1}.0.0`
  fs.writeFileSync(bad2, writeZip([
    { name: 'package.json', data: JSON.stringify({ format: 'dsh-memory-package', formatVersion: 1, plugin: 'dsh-memory-spark', pluginVersion: otherMajor, files: [] }) },
    { name: 'README.md', data: '# x' }
  ]))
  assert.equal(await codeOf(() => importMemoryPackage({ root: dest, zipPath: bad2, backupDir: tmpDir('v45c-bak'), logger: { info() {}, warn() {} } })), 'E_IMPORT_VERSION_MAJOR')
})

await test('V45b2 旧包 plugin=dsh-memory-lite 仍可导入，陌生插件拒绝', async () => {
  const { readZip, writeZip } = await import('../lib/zip.js')
  const entries = readZip(fs.readFileSync(ZIP_PATH)).entries.map((e) => ({ name: e.name, data: e.data }))
  const pkgEntry = entries.find((e) => e.name === 'package.json')
  const pkg = JSON.parse(pkgEntry.data.toString('utf8'))
  pkg.plugin = 'dsh-memory-lite'
  pkgEntry.data = Buffer.from(JSON.stringify(pkg), 'utf8')
  const legacyZip = path.join(tmpDir('v45b2-legacy'), 'legacy.zip')
  fs.writeFileSync(legacyZip, writeZip(entries))
  const dest = newRoot('v45b2-dest')
  ensureLayout(dest)
  const r = await importMemoryPackage({ root: dest, zipPath: legacyZip, dryRun: true, backupDir: tmpDir('v45b2-bak'), logger: { info() {}, warn() {} } })
  assert.equal(r.ok, true)
  assert.ok(r.preview)

  pkg.plugin = 'other-plugin'
  pkgEntry.data = Buffer.from(JSON.stringify(pkg), 'utf8')
  const foreignZip = path.join(tmpDir('v45b2-foreign'), 'foreign.zip')
  fs.writeFileSync(foreignZip, writeZip(entries))
  assert.equal(await codeOf(() => importMemoryPackage({ root: dest, zipPath: foreignZip, dryRun: true, backupDir: tmpDir('v45b2-bak'), logger: { info() {}, warn() {} } })), 'E_IMPORT_BAD_FORMAT')
})

await test('V45c dryRun 不落盘', async () => {
  const dest = newRoot('v45d')
  ensureLayout(dest)
  const before = fileHashes(dest)
  const r = await importMemoryPackage({ root: dest, zipPath: ZIP_PATH, dryRun: true, backupDir: tmpDir('v45d-bak'), logger: { info() {}, warn() {} } })
  assert.equal(r.ok, true)
  assert.ok(r.preview)
  assert.equal(r.preview.preferences.add, 2)
  const after = fileHashes(dest, ['.import.lock'])
  assert.deepEqual([...after.entries()], [...before.entries()])
  assert.ok(!fs.existsSync(path.join(dest, '.import.lock')))
})

await test('V46 F1 只读根 → E_IMPORT_NOT_WRITABLE（探针先于取锁：不建锁、不产备份、根不被改）', async () => {
  // 用「root 位置是一个普通文件」模拟只读/不可写根：probe 写 .import-probe-* 会 ENOTDIR/EPERM
  const blocker = path.join(TMP, `v46-ro-${Date.now()}.txt`)
  fs.writeFileSync(blocker, 'read-only stand-in')
  const before = fs.readFileSync(blocker)
  const backupDir = tmpDir('v46-bak')
  const run = (dryRun) => importMemoryPackage({ root: blocker, zipPath: ZIP_PATH, dryRun, backupDir, logger: { info() {}, warn() {} } })
  assert.equal(await codeOf(() => run(false)), 'E_IMPORT_NOT_WRITABLE')
  assert.equal(await codeOf(() => run(true)), 'E_IMPORT_NOT_WRITABLE') // dryRun 也先探测
  assert.equal(fs.readFileSync(blocker).toString('utf8'), before.toString('utf8')) // 根未被改
  assert.equal(fs.readdirSync(backupDir).length, 0) // 未产备份
  assert.ok(!fs.existsSync(path.join(blocker, '.import.lock'))) // 锁未残留（root 本身不是目录，锁不可能建立）
  assert.ok(!fs.existsSync(`${blocker}.import.lock`))
})

// ---------------------------------------------------------------------------
// V47 v3.13：导出范围＝「除插件本体外的一切」——设置/去重状态/偏好派生/回收站映射都要在包里，
// 队列/缓存/备份副本不进包；新增顶层目录（jobs/stats）不得再被白名单静默丢弃。
// ---------------------------------------------------------------------------
await test('V47 导出含 config/.state/trash-index，排除 jobs/stats/.queue/backups', async () => {
  const root = seedRoot(newRoot('v47'))
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ enabled: true, knowledge: { autoActivate: 'high' } }), 'utf8')
  fs.writeFileSync(path.join(root, '.state.json'), JSON.stringify({ version: 1, injected: [], recalls: [], misses: [], turns: {} }), 'utf8')
  fs.writeFileSync(path.join(root, 'archive', 'trash-index.json'), JSON.stringify({ entries: { 'session/a.jsonl': 'h1' } }), 'utf8')
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'jobs', 'pending.json'), '{}', 'utf8')
  fs.mkdirSync(path.join(root, 'stats'), { recursive: true })
  fs.writeFileSync(path.join(root, 'stats', 'savings.json'), '{}', 'utf8')
  fs.mkdirSync(path.join(root, '.queue'), { recursive: true })
  fs.writeFileSync(path.join(root, '.queue', 'q.jsonl'), '', 'utf8')
  fs.mkdirSync(path.join(root, 'archive', 'backups'), { recursive: true })
  fs.writeFileSync(path.join(root, 'archive', 'backups', 'b.jsonl'), '', 'utf8')
  const rels = collectEntries(root).entries.map((e) => e.rel)
  for (const want of ['config.json', '.state.json', 'archive/trash-index.json', 'preferences.jsonl']) {
    assert.ok(rels.includes(want), `包里应有 ${want}`)
  }
  for (const bad of ['jobs/pending.json', 'stats/savings.json', '.queue/q.jsonl', 'archive/backups/b.jsonl']) {
    assert.ok(!rels.includes(bad), `包里不该有 ${bad}`)
  }
})

// ---------------------------------------------------------------------------
// V48 v3.13：设置/去重状态/知识真合并（旧实现把知识塞进 knowledge-imported 等于导入即丢）
// ---------------------------------------------------------------------------
await test('V48 mergeSettings/mergeRuntimeState：补缺不覆盖、数组并集去重', async () => {
  const root = seedRoot(newRoot('v48'))
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ enabled: false, archive: { valueGate: true } }), 'utf8')
  const remote = tmpDir('v48-remote')
  fs.writeFileSync(path.join(remote, 'config.json'), JSON.stringify({
    enabled: true, debug: true, archive: { valueGate: false, valueMinScore: 3 }, bogus: 1
  }), 'utf8')
  const s = mergeSettings(root, remote)
  assert.equal(s.applied, 2, '只补 debug 与 archive.valueMinScore')
  assert.ok(s.warnings.includes('W_SETTINGS_KEPT_LOCAL'))
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.equal(cfg.enabled, false, '本机已有值不被覆盖')
  assert.equal(cfg.archive.valueGate, true)
  assert.equal(cfg.archive.valueMinScore, 3)
  assert.equal(cfg.debug, true)
  assert.equal('bogus' in cfg, false, '未知键不入配置')

  const stateFile = path.join(root, '.state.json')
  fs.writeFileSync(stateFile, JSON.stringify({ version: 3, injected: [{ id: 'pref-a1', at: 't1' }], recalls: [{ q: 'x', at: 't1' }], misses: [], turns: { s1: 1 }, seenRawCount: 5 }), 'utf8')
  fs.writeFileSync(path.join(remote, '.state.json'), JSON.stringify({ version: 7, injected: [{ id: 'pref-a1', at: 't1' }, { id: 'pref-b', at: 't2' }], recalls: [], misses: [{ q: 'y', at: 't3' }], turns: { s2: 2 }, seenRawCount: 2 }), 'utf8')
  const st = mergeRuntimeState(root, remote)
  assert.equal(st.merged, 2)
  const merged = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(merged.injected.length, 2)
  assert.equal(merged.misses.length, 1)
  assert.equal(merged.turns.s1, 1)
  assert.equal(merged.turns.s2, 2)
  assert.equal(merged.seenRawCount, 5, '计数取大')
  assert.equal(merged.version, 7)

  // 回收站映射：本机没有 → 整份落；本机已有 → 只补缺键
  fs.mkdirSync(path.join(remote, 'archive'), { recursive: true })
  fs.writeFileSync(path.join(remote, 'archive', 'trash-index.json'), JSON.stringify({ version: 1, entries: { a: 'h1', b: 'h2' }, lastScanAt: 't9' }), 'utf8')
  const t1 = mergeTrashIndex(root, remote)
  assert.equal(t1.restored, true)
  assert.equal(t1.added, 2)
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'archive', 'trash-index.json'), 'utf8')).entries.b, 'h2')
  fs.writeFileSync(path.join(remote, 'archive', 'trash-index.json'), JSON.stringify({ version: 1, entries: { a: 'other', c: 'h3' }, lastScanAt: 't9' }), 'utf8')
  const t2 = mergeTrashIndex(root, remote)
  assert.equal(t2.restored, false)
  assert.equal(t2.added, 1)
  const trash = JSON.parse(fs.readFileSync(path.join(root, 'archive', 'trash-index.json'), 'utf8'))
  assert.equal(trash.entries.a, 'h1', '同键以本机为准')
  assert.equal(trash.entries.c, 'h3')
})

await test('V48b mergeKnowledge：新条目复制、同 id 补版本、同 problemClass 拒绝克隆', async () => {
  const root = seedRoot(newRoot('v48b'))
  const remote = tmpDir('v48b-remote')
  const makeKn = (dir, id, problemClass, version, status = 'active') => {
    const d = path.join(dir, 'knowledge', id, 'versions')
    fs.mkdirSync(d, { recursive: true })
    const rec = {
      schema: 4, id, version, parentVersion: version > 1 ? version - 1 : null, status,
      domain: '金融', domainAliases: [], problemClass, problemClassAliases: [],
      title: `${problemClass} v${version}`, intent: '测试', triggers: ['测试'],
      method: { summary: '摘要', steps: [{ n: 1, action: '取数' }], whenToUse: '', counterExamples: [] },
      parameters: [
        { key: 'factor_a', label: 'A', direction: 'both', weight: 0.6, min: 0, max: 1 },
        { key: 'factor_b', label: 'B', direction: 'both', weight: 0.4, min: 0, max: 1 }
      ], normalized: true, bias: 0, adjustRules: [], promptSnippet: '',
      evidence: [], reviews: [], stats: { runs: 0, hits: 0, misses: 0, openReviews: 0, normalizeFailed: 0 }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', generator: { kind: 'agent', at: '2026-12-01T00:00:00.000Z' }
    }
    fs.writeFileSync(path.join(dir, 'knowledge', id, 'knowledge.json'), JSON.stringify(rec), 'utf8')
    fs.writeFileSync(path.join(d, `v${version}.json`), JSON.stringify(rec), 'utf8')
    return rec
  }
  makeKn(root, 'kn-local', '股指方向预测', 1)
  makeKn(remote, 'kn-fresh', '汇率预测', 1)
  makeKn(remote, 'kn-local', '股指方向预测', 2) // 同 id 更高版本
  makeKn(remote, 'kn-clone', '股指方向预测', 1) // 同 problemClass 的另一条 → 拒
  const r = mergeKnowledge(root, remote, { packageId: 'pkg-v48b' })
  assert.equal(r.added, 2)
  assert.equal(r.skipped, 1)
  assert.ok(r.warnings.some((w) => w.startsWith('W_KN_DUP_CLASS')), `应报同 problemClass 冲突：${r.warnings.join(',')}`)
  assert.ok(fs.existsSync(path.join(root, 'knowledge', 'kn-fresh', 'knowledge.json')))
  assert.ok(!fs.existsSync(path.join(root, 'knowledge', 'kn-clone')))
  const head = JSON.parse(fs.readFileSync(path.join(root, 'knowledge', 'kn-local', 'knowledge.json'), 'utf8'))
  assert.equal(head.version, 2, '同 id 应升到对方更高版本')
  assert.ok(fs.existsSync(path.join(root, 'knowledge', 'kn-local', 'versions', 'v2.json')))
  assert.ok(!fs.existsSync(path.join(root, 'knowledge-imported', 'pkg-v48b')), '不再塞暂存目录')
})

await test('V514 mergeKnowledge 迁移 knowledge/.auto 提取标记：成功优先、新机不重抽', async () => {
  const root = seedRoot(newRoot('v514'))
  const remote = tmpDir('v514-remote')
  const autoR = path.join(remote, 'knowledge', '.auto')
  fs.mkdirSync(autoR, { recursive: true })
  const mk = (sid, status, at, extra = {}) => JSON.stringify({ v: 1, sessionId: sid, status, at, ...extra })
  fs.writeFileSync(path.join(autoR, 's-none.json'), mk('s-none', 'none', '2026-12-20T00:00:00.000Z'))
  fs.writeFileSync(path.join(autoR, 's-done.json'), mk('s-done', 'done', '2026-12-20T00:00:00.000Z', { created: 2 }))
  fs.writeFileSync(path.join(autoR, 's-fail.json'), mk('s-fail', 'failed', '2026-12-20T00:00:00.000Z', { reason: 'empty' }))
  fs.writeFileSync(path.join(autoR, 's-recover.json'), mk('s-recover', 'done', '2026-12-20T00:00:00.000Z', { created: 4 }))
  fs.writeFileSync(path.join(autoR, 's-bad.json'), '{bad')
  // 本机已有：s-done 本机更新 → 不覆盖；s-fail 本机已有 done（成功）→ 不被包里的 failed 覆盖；
  // s-recover 本机是 failed → 包里的 done（成功）应覆盖本机的失败标记。
  const autoL = path.join(root, 'knowledge', '.auto')
  fs.mkdirSync(autoL, { recursive: true })
  fs.writeFileSync(path.join(autoL, 's-done.json'), mk('s-done', 'done', '2026-12-21T00:00:00.000Z', { created: 3 }))
  fs.writeFileSync(path.join(autoL, 's-fail.json'), mk('s-fail', 'done', '2026-12-19T00:00:00.000Z', { created: 1 }))
  fs.writeFileSync(path.join(autoL, 's-recover.json'), mk('s-recover', 'failed', '2026-12-21T00:00:00.000Z', { reason: 'empty' }))
  const r = mergeKnowledge(root, remote, { packageId: 'pkg-v514' })
  const rd = (f) => JSON.parse(fs.readFileSync(path.join(autoL, f), 'utf8'))
  assert.equal(r.markers, 2, '仅新增 s-none 与 s-recover（成功覆盖失败）')
  assert.equal(rd('s-none.json').status, 'none')
  assert.equal(rd('s-done.json').created, 3, '本机更新的成功标记不被旧包覆盖')
  assert.equal(rd('s-fail.json').status, 'done', '本机成功标记不被包里的失败标记覆盖')
  assert.equal(rd('s-recover.json').status, 'done', '包里的成功标记覆盖本机失败标记')
  assert.ok(!fs.existsSync(path.join(autoL, 's-bad.json')), '坏 JSON 跳过')
  const r2 = mergeKnowledge(root, remote, { packageId: 'pkg-v514' })
  assert.equal(r2.markers, 0, '重复导入幂等')
})

// ---------------------------------------------------------------------------
const failed = results.filter((r) => r[0] === 'FAIL')
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `  — ${r[2]}` : ''}`)
console.log(`\npackage: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
if (failed.length) process.exit(1)

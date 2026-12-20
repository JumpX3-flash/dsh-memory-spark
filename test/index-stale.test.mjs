// dsh-memory-spark · 派生索引自愈判据（t20）
// 运行：node test/index-stale.test.mjs
//
// 专测一件事：indexStale() 认不认得出「raw 变了但派生没重算」。
// 旧实现只比 mtime（triggers.tsv 比任一索引新即 stale），在下面这些真实场景里会漏或会误报：
//   · raw 追加一行，同秒写入 / 时间戳精度 → mtime 可能与 triggers 持平（漏）
//   · 从备份还原、整目录复制 → 带上旧 mtime（漏）
//   · 内容没变但派生被重写 → mtime 变新（误报，让 maybeRepairIndexes 白跑）
// 新实现记「内容指纹」：raw 的有效行数 + 末行 sha256 前 16 位 + 字节数，派生记行数。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, appendJsonl, readJsonl, readJsonlReport, setFsLogger, fsWarnTotal } from '../lib/fs.js'
import { correctPreference, indexStale, indexFingerprint, writeTriggerIndex, writeIndexFingerprint, syncIndexes } from '../lib/router.js'
import { upsertKnowledge } from '../lib/knowledge.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

function mkRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dml-stale-${tag}-`))
  ensureLayout(root)
  return root
}
const now = () => new Date().toISOString()
function addPref(root, key, value, triggers = [key]) {
  const r = correctPreference(root, { action: 'set', key, value, triggers })
  assert.equal(r.ok, true, JSON.stringify(r))
  return r
}
const fpFile = (root) => path.join(runtimePaths(root).indexDir, 'index.fp.json')

/**
 * 旧判据的等价实现，用来证明「新判据抓到的是 mtime 抓不到的」。
 * 断言时两边一起看：新 true 而旧 false = 修好了漏报；新 false 而旧 true = 修好了误报。
 */
function legacyStale(root) {
  const p = runtimePaths(root)
  const mt = (f) => { try { return fs.statSync(f).mtimeMs } catch { return 0 } }
  const triggerAt = mt(p.triggersFile)
  if (!triggerAt) return true
  const newest = Math.max(
    mt(p.preferencesFile),
    mt(path.join(p.indexDir, 'episodes.jsonl')),
    mt(p.capIndexFile),
    mt(p.knowledgeIndexFile)
  )
  return newest > triggerAt + 1
}
/** 把某个文件的 mtime 钉到指定时刻（模拟时钟回拨 / 备份还原）。 */
function freezeMtime(file, ms) {
  const t = new Date(ms)
  fs.utimesSync(file, t, t)
}

// ── S-01 重建后必须记指纹，并且当场不 stale ─────────────────────────────────
await check('S-01 写路径结束（syncIndexes）后 indexStale=false 且指纹落盘', () => {
  const root = mkRoot('01')
  addPref(root, '包管理器', 'pnpm')
  assert.equal(fs.existsSync(fpFile(root)), true, 'derived/index.fp.json 必须写出来')
  const fp = JSON.parse(fs.readFileSync(fpFile(root), 'utf8'))
  assert.equal(fp.version, 1)
  assert.equal(fp.raw.preferences.rows, 1, 'raw 偏好 1 行')
  assert.equal(fp.raw.preferences.tail.length, 16, '末行 sha 取前 16 位')
  assert.equal(fp.derived.triggerRows >= 1, true, '倒排行数必须记账')
  assert.equal(indexStale(root), false)
  assert.equal(legacyStale(root), false)
})

// ── S-02 核心回归：raw 追加、派生没动、mtime 还被钉成更旧 ────────────────────
await check('S-02 raw 追加但派生未重算 → indexStale=true（mtime 判据会漏）', () => {
  const root = mkRoot('02')
  addPref(root, '包管理器', 'pnpm')
  const p = runtimePaths(root)
  appendJsonl(p.preferencesRawFile, {
    at: now(), createdAt: now(), updatedAt: now(), action: 'set', kind: 'pref', id: null,
    key: '部署目标', value: 'staging', triggers: ['部署目标'], tags: [], scope: 'global',
    pinned: false, source: 'user-correction', evidence: [], reason: ''
  })
  // 时钟回拨 / 还原：raw 的 mtime 比 triggers 还旧，旧判据必然判 false
  freezeMtime(p.preferencesRawFile, fs.statSync(p.triggersFile).mtimeMs - 60000)
  assert.equal(legacyStale(root), false, '前提：旧 mtime 判据在这里确实会漏报')
  assert.equal(indexStale(root), true, '新判据必须抓到 raw 多了一行')
})

// ── S-03 反向：只 touch、内容没变，不该报 stale ─────────────────────────────
await check('S-03 派生被重写但内容不变 → indexStale=false（mtime 判据会误报）', () => {
  const root = mkRoot('03')
  addPref(root, '包管理器', 'pnpm')
  const p = runtimePaths(root)
  const later = fs.statSync(p.triggersFile).mtimeMs + 5000
  freezeMtime(p.preferencesFile, later)
  assert.equal(legacyStale(root), true, '前提：旧 mtime 判据在这里会误报')
  assert.equal(indexStale(root), false, '内容没变就是新鲜')
})

// ── S-04 派生被清掉 ────────────────────────────────────────────────────────
await check('S-04 派生索引被清空 → indexStale=true', () => {
  const root = mkRoot('04')
  addPref(root, '包管理器', 'pnpm')
  const p = runtimePaths(root)
  fs.writeFileSync(p.preferencesFile, '', 'utf8')
  assert.equal(indexStale(root), true)
})

// ── S-05 老根兼容：没有指纹文件时退回 mtime，重建后补上指纹 ────────────────
await check('S-05 指纹缺失 → 退回 mtime 判定；重建后恢复 false', () => {
  const root = mkRoot('05')
  addPref(root, '包管理器', 'pnpm')
  const p = runtimePaths(root)
  fs.rmSync(fpFile(root), { force: true })
  freezeMtime(p.preferencesFile, fs.statSync(p.triggersFile).mtimeMs + 5000)
  assert.equal(indexStale(root), true, '无指纹时按旧判据（此处 true）')
  syncIndexes(root, 'test-backfill')
  assert.equal(fs.existsSync(fpFile(root)), true, '重建会补指纹')
  assert.equal(indexStale(root), false)
})

// ── S-06 末行被改（行数、字节数都不变）──────────────────────────────────
await check('S-06 末行内容改写（行数/字节数不变）→ indexStale=true', () => {
  const root = mkRoot('06')
  addPref(root, '包管理器', 'pnpm')
  const p = runtimePaths(root)
  const before = fs.readFileSync(p.preferencesRawFile, 'utf8')
  const after = before.replace('"value":"pnpm"', '"value":"yarn"')
  assert.notEqual(after, before, '前提：替换真的发生了')
  assert.equal(Buffer.byteLength(after), Buffer.byteLength(before), '前提：字节数不变')
  fs.writeFileSync(p.preferencesRawFile, after, 'utf8')
  freezeMtime(p.preferencesRawFile, fs.statSync(p.triggersFile).mtimeMs - 60000)
  assert.equal(legacyStale(root), false)
  assert.equal(indexStale(root), true, '末行 sha 变了就是 stale')
})

// ── S-07 幂等：连续重建不抖动 ─────────────────────────────────────────────
await check('S-07 连续两次 syncIndexes：indexStale 恒 false，指纹除时间戳外一致', () => {
  const root = mkRoot('07')
  addPref(root, '包管理器', 'pnpm')
  addPref(root, '部署目标', 'staging')
  syncIndexes(root, 'a')
  const first = indexFingerprint(root)
  assert.equal(indexStale(root), false)
  writeTriggerIndex(root)
  syncIndexes(root, 'b')
  const second = indexFingerprint(root)
  assert.deepEqual(second, first, '两次重建的指纹内容必须相同（不含 at）')
  assert.equal(indexStale(root), false)
})

// ── S-08 空根：没有倒排就是 stale（保守，宁可多修一次）──────────────────
await check('S-08 全新空 root（无 triggers.tsv）→ indexStale=true', () => {
  const root = mkRoot('08')
  const p = runtimePaths(root)
  fs.rmSync(p.triggersFile, { force: true })
  fs.rmSync(fpFile(root), { force: true })
  assert.equal(indexStale(root), true)
})

// ── S-09 fs 告警接线：有 logger 走 logger.warn，没接才回落 process.emitWarning ──
await check('S-09 setFsLogger 接线后 emitWarn 走 logger.warn，不落到 process.emitWarning', () => {
  const root = mkRoot('09')
  const p = runtimePaths(root)
  const warnings = []
  const before = fsWarnTotal()

  let fellBack = 0
  const origEmit = process.emitWarning
  process.emitWarning = (...args) => { fellBack += 1; void args }
  try {
    setFsLogger({ info() {}, debug() {}, warn: (t) => warnings.push(String(t)) })
    fs.writeFileSync(path.join(p.indexDir, 'bad.jsonl'), '{"ok":1}\nnot-json\n', 'utf8')
    const rep = readJsonlReport(path.join(p.indexDir, 'bad.jsonl'))
    assert.equal(rep.rows.length, 1)
    assert.equal(rep.malformedLines, 1)
    assert.equal(warnings.length >= 1, true, 'logger.warn 必须收到坏行告警')
    assert.equal(fellBack, 0, '接了 logger 就不该再 process.emitWarning')
    assert.equal(fsWarnTotal() > before, true, '计数照旧累加')

    // 没接 logger 时必须回落——证明上面的 0 不是因为根本没告警
    setFsLogger(null)
    readJsonlReport(path.join(p.indexDir, 'bad.jsonl'))
    assert.equal(fellBack >= 1, true, '无 logger 时回落 process.emitWarning')
  } finally {
    process.emitWarning = origEmit
    setFsLogger(null)
  }

  // 静态接线断言：index.js 依赖宿主 @deepseek-ai/schemastery（本地未安装），
  // 测试里无法直接 import 插件入口，因此对装配点做源码级断言 + 上面已证明 fs 侧行为。
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.match(src, /export function wireFsLogger\(ctx\)/, 'index.js 必须导出 wireFsLogger')
  assert.match(src, /setFsLogger\(logger\)/, 'wireFsLogger 必须真的调用 setFsLogger')
  assert.match(src, /const logger = wireFsLogger\(ctx\)/, 'apply 入口必须走 wireFsLogger（而不是裸 makeLogger）')
})

// ── S-10 t23（T21-1）：知识写路径必须刷指纹 ─────────────────────────────────
// 修之前：knowledge.js 写完 index/knowledge.jsonl 不记账，indexStale 仍为 false，
// 面板看不出「知识索引已过期」，maybeRepairIndexes 也永远不会来修。
const knBase = (extra = {}) => ({
  domain: '金融',
  domainAliases: ['股市'],
  problemClass: '股指方向预测',
  problemClassAliases: ['复盘'],
  title: '股指次日方向预测',
  intent: '预测下一交易日方向',
  triggers: ['预测走势', '方向'],
  method: { summary: '取三源事实→情绪打分→加权→输出方向', steps: [{ action: '抓新闻', tool: 'web' }], whenToUse: '预测方向', counterExamples: [] },
  parameters: [
    { key: 'news', label: '新闻情绪', direction: 'up', weight: 0.5, min: 0.1, max: 0.6 },
    { key: 'mood', label: '市场情绪', direction: 'up', weight: 0.5, min: 0.1, max: 0.6 }
  ],
  normalized: true,
  ...extra
})

await check('S-10 写知识（upsertKnowledge）后指纹被刷新，indexStale 仍 false', () => {
  const root = mkRoot('10')
  addPref(root, '包管理器', 'pnpm')
  assert.equal(indexStale(root), false, '前提：偏好写完后是新鲜的')
  const before = JSON.parse(fs.readFileSync(fpFile(root), 'utf8'))
  assert.equal(before.derived.knRows, 0, '前提：还没有知识行')
  const up = upsertKnowledge(root, knBase())
  assert.equal(up.ok, true, JSON.stringify(up))
  const after = JSON.parse(fs.readFileSync(fpFile(root), 'utf8'))
  assert.equal(after.derived.knRows, 1, '知识索引行数必须进指纹')
  assert.notEqual(after.at, before.at, '指纹时间戳必须被刷新（证明真的重记过）')
  assert.equal(indexStale(root), false, '写知识后不能立刻变成 stale')
  // 顺带记录旧判据在这条路径上的表现：知识索引写得更晚，mtime 判据会误报 stale
  // （数据其实完全一致），这正是换内容指纹要解决的噪声。
  assert.equal(legacyStale(root), true, '旧 mtime 判据在这里会误报 stale')
})

// ── S-11 t23（T21-3）：只改一行、行数与字节数都不变，旧行数口径看不出来 ──────
await check('S-11 单行改写 knowledge.jsonl（行数/字节数不变）→ indexStale=true', () => {
  const root = mkRoot('11')
  addPref(root, '包管理器', 'pnpm')
  const up = upsertKnowledge(root, knBase())
  assert.equal(up.ok, true, JSON.stringify(up))
  assert.equal(indexStale(root), false, '前提：写完之后是新鲜的')
  const knFile = runtimePaths(root).knowledgeIndexFile
  const before = fs.readFileSync(knFile, 'utf8')
  const after = before.replace('股指', '大盘')
  assert.notEqual(after, before, '前提：替换真的发生了')
  assert.equal(Buffer.byteLength(after), Buffer.byteLength(before), '前提：字节数不变')
  const rows = (t) => t.split(/\r?\n/).filter((l) => l.trim() !== '').length
  assert.equal(rows(after), rows(before), '前提：行数不变（旧口径完全看不见这次改动）')
  fs.writeFileSync(knFile, after, 'utf8')
  freezeMtime(knFile, fs.statSync(runtimePaths(root).triggersFile).mtimeMs - 60000)
  assert.equal(legacyStale(root), false, '前提：mtime 判据在这里会漏')
  assert.equal(indexStale(root), true, '全文件 sha 变了就是 stale')
})

// ── S-12 t23（T21-3）：capabilities.jsonl 首行改写同样要被抓到 ──────────────
await check('S-12 单行改写 capabilities.jsonl 首行（行数/字节数不变）→ indexStale=true', () => {
  const root = mkRoot('12')
  addPref(root, '包管理器', 'pnpm')
  const capFile = runtimePaths(root).capIndexFile
  fs.writeFileSync(capFile, `${JSON.stringify({ id: 'cap-x', name: '甲能力', triggers: ['甲'], version: 1 })}\n`, 'utf8')
  // 指纹实现无条件记账：把「含 cap-x 行」的当前磁盘状态设成基线
  writeIndexFingerprint(root)
  assert.equal(indexStale(root), false, '前提：基线自己是对的')
  const before = fs.readFileSync(capFile, 'utf8')
  const after = before.replace('甲能力', '乙能力')
  assert.equal(Buffer.byteLength(after), Buffer.byteLength(before), '前提：字节数不变')
  assert.equal(after.split('\n').length, before.split('\n').length, '前提：行数不变')
  fs.writeFileSync(capFile, after, 'utf8')
  freezeMtime(capFile, fs.statSync(runtimePaths(root).triggersFile).mtimeMs - 60000)
  assert.equal(legacyStale(root), false, '前提：mtime 判据在这里会漏')
  assert.equal(indexStale(root), true, '首行改写也必须判 stale')
})

// ── S-13 t23：指纹形状（内容级摘要必须真的落进去，且不只是一串 0）──────────
await check('S-13 派生指纹含 5 个文件的全文件 sha256 前 16 位 + 字节数', () => {
  const root = mkRoot('13')
  addPref(root, '包管理器', 'pnpm')
  const fp = JSON.parse(fs.readFileSync(fpFile(root), 'utf8'))
  const names = Object.keys(fp.derived.files || {})
  assert.deepEqual(names.sort(), ['capabilities.jsonl', 'episodes.jsonl', 'knowledge.jsonl', 'preferences.jsonl', 'triggers.tsv'], '五个派生文件都要记账')
  for (const name of names) {
    const d = fp.derived.files[name]
    assert.match(String(d.sha), /^[0-9a-f]{16}$/, `${name} 的 sha 必须是 16 位十六进制`)
    assert.equal(typeof d.bytes, 'number', `${name} 要记字节数`)
    assert.equal(d.missing, false, `${name} 在布局建好后不该 missing`)
  }
  // 与 raw 侧同一套摘要：preferencesRawFile 的 sha 也要在
  assert.match(String(fp.raw.preferences.sha), /^[0-9a-f]{16}$/, 'raw 侧同样要记全文件 sha')
})

for (const [status, name, detail] of results) {
  if (status === 'FAIL') console.log(`FAIL ${name}\n     ${detail}`)
}
console.log(`\nindex-stale: ${passed}/${results.length} passed`)
process.exit(passed === results.length ? 0 : 1)

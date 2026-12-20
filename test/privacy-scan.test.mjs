// 安全加固回归（S1 导出目录白名单 + S5 隐私面体检）。
// 运行：node test/privacy-scan.test.mjs
//
// 这两条都不是「拦截」而是「收窄 + 可见」：S1 把 /export 的落点从任意绝对路径
// 收进 ~/.dsh/exports 与系统临时目录；S5 让 memory_health 把「明文里有疑似人事信息」
// 和「记忆根落进了云同步目录」报出来——但绝不回显匹配到的原文。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, appendJsonl, runtimePaths } from '../lib/fs.js'
import { correctPreference } from '../lib/router.js'
import { healthReport, scanPrivacy, cloudSyncName } from '../lib/health.js'
import { exportDirAllowed } from '../lib/http.js'
import { redactSecrets, looksLikeIdCard } from '../lib/protocol.js'
import { exportsDir } from '../lib/packages.js'

let passed = 0
const results = []
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-privacy-'))
let seq = 0
function freshRoot() {
  seq += 1
  const root = path.join(TMP, `p${seq}`)
  fs.mkdirSync(root, { recursive: true })
  ensureLayout(root)
  return root
}

/* ---- S1：导出落点白名单 ---- */

await test('S1-01 默认导出目录与临时目录内的子路径放行', () => {
  assert.equal(exportDirAllowed(exportsDir()), true, '默认目录必须放行')
  assert.equal(exportDirAllowed(path.join(exportsDir(), '2026-12')), true, '默认目录的子目录必须放行')
  assert.equal(exportDirAllowed(path.join(os.tmpdir(), 'dml-out-x')), true, '临时目录必须放行')
})

await test('S1-02 系统目录 / 用户数据区 / 相对路径一律拒绝', () => {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  assert.equal(exportDirAllowed(path.join(sysRoot, 'System32')), false, '系统目录必须拒绝')
  assert.equal(exportDirAllowed(path.join(os.homedir(), 'Desktop')), false, '桌面这类落点必须拒绝')
  assert.equal(exportDirAllowed('relative/out'), false, '相对路径必须拒绝')
  assert.equal(exportDirAllowed(''), false, '空值必须拒绝')
  assert.equal(exportDirAllowed(exportsDir() + '-evil'), false, '前缀相近的兄弟目录不得被当成子目录')
})

/* ---- S5：云同步目录识别 ---- */

await test('S5-01 认出常见云同步目录，普通路径返回空串', () => {
  assert.equal(cloudSyncName('C:\\Users\\x\\OneDrive\\记忆'), 'onedrive')
  assert.equal(cloudSyncName('D:\\坚果云\\dsh\\memory'), '坚果云')
  assert.equal(cloudSyncName('C:\\Users\\x\\Dropbox\\mem'), 'dropbox')
  assert.equal(cloudSyncName('C:\\Users\\x\\.dsh\\memory'), '')
})

/* ---- S5：明文人事信息计数（且绝不回显原文） ---- */

await test('S5-02 scanPrivacy 数出身份证/手机号/银行卡，报告里不含原文', () => {
  const root = freshRoot()
  const idCard = '310101199001011234'
  const phone = '13800138000'
  const bank = '6222021234567890123'
  // 直接写原始文件：写入口现在会把身份证号抹掉（S6），体检要覆盖的是「旧数据已躺在盘上」。
  fs.appendFileSync(
    runtimePaths(root).preferencesRawFile,
    JSON.stringify({ id: 'pref-t-1', kind: 'pref', key: '收货信息', value: `身份证 ${idCard}，电话 ${phone}，卡号 ${bank}`, triggers: [], tags: [] }) + '\n',
    'utf8'
  )
  const r = scanPrivacy(root)
  assert.equal(r.sensitive.byKind.idCard, 1, '身份证应计 1 条')
  assert.equal(r.sensitive.byKind.phone, 1, '手机号应计 1 条')
  assert.equal(r.sensitive.byKind.bankCard, 1, '银行卡应计 1 条')
  assert.equal(r.sensitive.total, 3)
  const dumped = JSON.stringify(r)
  assert.equal(dumped.includes(idCard), false, '报告不得回显身份证原文')
  assert.equal(dumped.includes(phone), false, '报告不得回显手机号原文')
  assert.equal(dumped.includes(bank), false, '报告不得回显银行卡原文')
  assert.ok(r.sensitive.samples.length >= 1, '至少给出一条命中文件（只有文件名与类别）')
})

await test('S5-03 healthReport 把隐私面带进报告并给出 issue', () => {
  const root = freshRoot()
  correctPreference(root, { action: 'set', key: '手机', value: '13900139000', triggers: [], tags: [] })
  const h = healthReport(root, { recent: 50 })
  assert.ok(h.privacy && h.privacy.sensitive, '报告必须有 privacy 段')
  assert.equal(h.privacy.sensitive.byKind.phone >= 1, true)
  const codes = h.issues.map((i) => i.code)
  assert.ok(codes.includes('sensitive-plaintext'), '应给出 sensitive-plaintext 提示')
  assert.equal(JSON.stringify(h).includes('13900139000'), false, '整份体检报告不得回显敏感原文')
})

await test('S5-04 干净的库不误报', () => {
  const root = freshRoot()
  correctPreference(root, { action: 'set', key: '包管理器', value: 'pnpm', triggers: ['pnpm'], tags: [] })
  const h = healthReport(root, { recent: 50 })
  assert.equal(h.privacy.sensitive.total, 0)
  const codes = h.issues.map((i) => i.code)
  assert.equal(codes.includes('sensitive-plaintext'), false, '没有敏感内容就不该报')
})

await test('S5-05 记忆根落在云同步目录时报 warn', () => {
  const cloudRoot = path.join(TMP, 'OneDrive', 'memory')
  fs.mkdirSync(cloudRoot, { recursive: true })
  ensureLayout(cloudRoot)
  const h = healthReport(cloudRoot, { recent: 50 })
  assert.equal(h.privacy.cloudSync.hit, 'onedrive')
  const issue = h.issues.find((i) => i.code === 'root-in-cloud-sync')
  assert.ok(issue, '应给出 root-in-cloud-sync')
  assert.equal(issue.level, 'warn')
  assert.equal(h.ok, false, 'warn 级问题要让整体 ok 变 false')
})

/* ---- S6：写入口按校验位抹身份证号（2026-12-17 真实库里漏过一条 19 位号码） ---- */
// 这两条号码都是「17 位 + 校验码」形态，且校验位按 GB 11643 MOD 11-2 算得成立，
// 因此可以放心当夹具：它们不是任何真实个人的号码。
const ID_A = '11010519491231002X'
const ID_B = '310101199001011234'

await test('S6-01 校验位成立的身份证号，无论有没有标签都抹掉', () => {
  assert.equal(redactSecrets(`身份证号","苏皓元 · 男 · 中国 · 汉族 · ${ID_A}","身份证正反面`), '身份证号","苏皓元 · 男 · 中国 · 汉族 · [已脱敏]","身份证正反面')
  assert.equal(redactSecrets(`随手记 ${ID_B} 收尾`), '随手记 [已脱敏] 收尾')
  assert.equal(looksLikeIdCard(ID_A), true)
  assert.equal(looksLikeIdCard(ID_B), true)
})

await test('S6-02 只是「看起来像」的数字一律不动：sha256 片段 / 订单号 / 校验位不对的号', () => {
  const sha = 'ec516dd1f6cf338174fcaef5f4a2fdedcbee32bcadcca'
  assert.equal(redactSecrets(`sha256:"${sha}"`), `sha256:"${sha}"`, 'sha256 里的数字段不得被改坏')
  assert.equal(redactSecrets('订单 123456789012345678'), '订单 123456789012345678', '校验位不成立的长订单号不得误杀')
  assert.equal(redactSecrets('310199199001011234'), '310199199001011234', '校验位不成立的号不得误杀')
  assert.equal(looksLikeIdCard('ec516dd1f6cf338174fcaef5f4a2fdedcbee32bcadcca'), false)
})

await test('S6-03 号码和相邻数字粘在一起也能整段抹掉', () => {
  assert.equal(redactSecrets(`9${ID_A}`), '[已脱敏]', '前一位粘连')
  assert.equal(redactSecrets(`${ID_A}9 结尾`), '[已脱敏]9 结尾', '后一位粘连')
})

await test('S6-04 写入口生效：偏好里带了身份证号，落盘的是脱敏后的文本', () => {
  const root = freshRoot()
  correctPreference(root, { action: 'set', key: '证件', value: `身份证 ${ID_A}`, triggers: [], tags: [] })
  const raw = fs.readFileSync(path.join(runtimePaths(root).preferencesRawFile), 'utf8')
  assert.equal(raw.includes(ID_A), false, '落盘的偏好原文里不得出现身份证号')
  assert.equal(raw.includes('[已脱敏]'), true, '应落成 [已脱敏]')
})

console.log(results.map((r) => `${r[0]} ${r[1]}${r[2] ? ' — ' + r[2] : ''}`).join('\n'))
console.log(`privacy-scan: ${passed}/${results.length} passed`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(passed === results.length ? 0 : 1)

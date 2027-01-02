// dsh-memory-spark v7.5 · 记忆包 × 保险箱 联动自测
// 覆盖：导出包携带 vault 的元信息/提示 → 新电脑导入必须提供原电脑恢复口令 → 校验通过自动 adopt → 二次导入/冲突/无口令/无保险箱/HTTP 通路。
// 运行：ELECTRON_RUN_AS_NODE=1 %DSH_NODE_EXECUTABLE% test/vault-migration-selftest.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureLayout, runtimePaths, readJsonl, writeJsonlAtomic } from '../lib/fs.js'
import { exportMemoryPackage, importMemoryPackage } from '../lib/packages.js'
import { vaultSet, vaultGet, vaultStatus, setRecoveryPassphrase, vaultPaths } from '../lib/vault.js'
import { createRoutes } from '../lib/http.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-vault-migration-'))
const BACKUPS = path.join(TMP, 'backups')
const OUT = path.join(TMP, 'exports')
let pass = 0
const ok = (name) => { pass++; console.log('  ✓ ' + name) }
const PHRASE = 'vault-migration passphrase 2026!'
const SECRET = ['MIGR', 'secret', Date.now()].join('-')
const OTHER = 'C-own-secret-' + Date.now()

const PREF = { at: '2026-12-20T00:00:00.000Z', action: 'set', id: 'pref-mig', key: 'mig', value: 'yes', triggers: ['迁移'], tags: [], scope: 'global', pinned: false }
function seedRoot(dir) {
  ensureLayout(dir)
  writeJsonlAtomic(runtimePaths(dir).preferencesRawFile, [PREF])
  return dir
}
const prefCount = (root) => readJsonl(path.join(root, 'preferences.raw.jsonl')).length

const fakeRes = () => ({
  status: 0, headers: {}, body: '',
  writeHead(s, headers) { this.status = s; this.headers = headers || {} },
  end(b) { this.body = b || '' }
})
const post = (p, body) => ({
  socket: { remoteAddress: '127.0.0.1' }, method: 'POST', url: '/memory-api' + p,
  headers: { 'x-dsh-memory-client': '1' },
  async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) }
})
const call = async (routes, r) => {
  const res = fakeRes()
  await routes[0].handler(r, res)
  let json = null
  try { json = JSON.parse(res.body) } catch { /* keep null */ }
  return { status: res.status, json, raw: res.body }
}

try {
  // 1) 旧电脑：种子记忆 + 保险箱（尚未设恢复口令）
  const A = seedRoot(path.join(TMP, 'A'))
  vaultSet(A, { id: 'github', title: 'GitHub', fields: { account: 'alice', password: SECRET } })
  assert.equal(vaultStatus(A).itemCount, 1)
  const rNoPass = await exportMemoryPackage({ root: A, outDir: OUT, logger: { info() {}, warn() {} } })
  assert.equal(rNoPass.vault.included, true)
  assert.equal(rNoPass.vault.hasPassphrase, false)
  assert.equal(rNoPass.vault.itemCount, 1)
  assert.ok(rNoPass.warnings.includes('W_VAULT_NO_PASSPHRASE'), '未设口令导出应有 W_VAULT_NO_PASSPHRASE')
  ok('导出·未设口令：包已含保险箱，manifest/返回带 vault 元信息并 warning')

  // 2) 旧电脑设恢复口令后再导出
  setRecoveryPassphrase(A, PHRASE)
  assert.equal(vaultStatus(A).recoveryPassphrase, true)
  const r = await exportMemoryPackage({ root: A, outDir: OUT, logger: { info() {}, warn() {} } })
  assert.notEqual(r.path, rNoPass.path, '同一秒内两次导出不得互相覆盖')
  assert.equal(fs.existsSync(rNoPass.path), true)
  assert.equal(r.vault.included, true)
  assert.equal(r.vault.hasPassphrase, true)
  assert.equal(r.vault.itemCount, 1)
  assert.ok(!r.warnings.includes('W_VAULT_NO_PASSPHRASE'))
  ok('导出·已设口令：vault.included/hasPassphrase/itemCount 正确，无缺口令 warning')

  // 3) 新电脑：预检显示包内有保险箱且需要口令
  const B = path.join(TMP, 'B')
  const dry = await importMemoryPackage({ root: B, zipPath: r.path, dryRun: true, backupDir: BACKUPS, logger: { info() {}, warn() {} } })
  assert.equal(dry.ok, true)
  assert.equal(dry.preview.vault.included, true)
  assert.equal(dry.preview.vault.hasPassphrase, true)
  assert.equal(dry.preview.vault.action, 'adopt')
  assert.equal(dry.preview.vault.needsPassphrase, true)
  assert.equal(dry.preview.vault.localState, 'absent')
  assert.equal(vaultStatus(B).exists, false)
  ok('新电脑预检：preview.vault → action=adopt / needsPassphrase=true / 本机无保险箱')

  // 4) 不给口令就直接导入 → 报错且不写任何东西（没有备份、没有合入偏好）
  let err = null
  try { await importMemoryPackage({ root: B, zipPath: r.path, backupDir: BACKUPS, logger: { info() {}, warn() {} } }) } catch (e) { err = e }
  assert.equal(err?.code, 'E_VAULT_PASSPHRASE_REQUIRED')
  assert.equal(vaultStatus(B).exists, false)
  assert.equal(prefCount(B), 0)
  assert.equal(fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS).length : 0, 0)
  ok('不给口令：E_VAULT_PASSPHRASE_REQUIRED，未备份、未写入、未导入偏好')

  // 5) 口令错误 → 报错且同样不写盘；错误信息不回显口令
  err = null
  try { await importMemoryPackage({ root: B, zipPath: r.path, vaultPassphrase: 'wrong-passphrase-xx', backupDir: BACKUPS, logger: { info() {}, warn() {} } }) } catch (e) { err = e }
  assert.equal(err?.code, 'E_VAULT_PASSPHRASE_WRONG')
  assert.ok(!String(err?.message).includes('wrong-passphrase-xx'))
  assert.equal(vaultStatus(B).exists, false)
  assert.equal(prefCount(B), 0)
  ok('口令错误：E_VAULT_PASSPHRASE_WRONG，不写盘不回显口令')

  // 6) 口令正确 → 导入记忆 + 自动接管保险箱（改用本机 DPAPI 重新封装），可读回秘密
  const rOk = await importMemoryPackage({ root: B, zipPath: r.path, vaultPassphrase: PHRASE, backupDir: BACKUPS, logger: { info() {}, warn() {} } })
  assert.equal(rOk.ok, true)
  assert.equal(rOk.vault.included, true)
  assert.equal(rOk.vault.action, 'adopted')
  assert.equal(rOk.vault.itemCount, 1)
  assert.equal(rOk.vault.recoveryPassphrase, true)
  assert.equal(prefCount(B), 1)
  assert.equal(vaultStatus(B).exists, true)
  assert.equal(vaultGet(B, 'github').fields.password, SECRET)
  const resultText = JSON.stringify(rOk)
  assert.ok(!resultText.includes(SECRET), '返回值不得包含保险箱秘密值')
  assert.ok(!resultText.includes(PHRASE), '返回值不得包含恢复口令')
  ok('口令正确：自动 adopt 成功，记忆合并完成；新机可 vaultGet 读回秘密；返回值无密码/无口令')

  // 7) 同一台新电脑再导入同一个包 → 识别为同一保险箱，保留本机、不需口令、不重复接管
  const again = await importMemoryPackage({ root: B, zipPath: r.path, backupDir: BACKUPS, logger: { info() {}, warn() {} } })
  assert.equal(again.ok, true)
  assert.equal(again.vault.action, 'keep-local')
  assert.equal(again.vault.localState, 'same')
  assert.ok(!again.warnings.includes('W_VAULT_KEPT_LOCAL'))
  assert.equal(vaultGet(B, 'github').fields.password, SECRET)
  ok('重复导入同包：localState=same → keep-local，无需口令，本机保险箱可读')

  // 8) 本机已有不同的保险箱 → 保留本机的，不覆盖、不合并，并 warning
  const C = seedRoot(path.join(TMP, 'C'))
  vaultSet(C, { id: 'other', title: 'Other', fields: { password: OTHER } })
  setRecoveryPassphrase(C, 'C-own-passphrase-2026')
  const beforeC = fs.readFileSync(vaultPaths(C).file, 'utf8')
  const rC = await importMemoryPackage({ root: C, zipPath: r.path, backupDir: BACKUPS, logger: { info() {}, warn() {} } })
  assert.equal(rC.ok, true)
  assert.equal(rC.vault.action, 'keep-local')
  assert.equal(rC.vault.localState, 'conflict')
  assert.ok(rC.warnings.includes('W_VAULT_KEPT_LOCAL'))
  assert.equal(fs.readFileSync(vaultPaths(C).file, 'utf8'), beforeC, '本机 vault.dat 不得被覆盖')
  assert.equal(vaultGet(C, 'other').fields.password, OTHER)
  assert.equal(vaultGet(C, 'github').found, false)
  ok('本机已有不同保险箱：保留本机（字节不变）并 warning W_VAULT_KEPT_LOCAL，包内保险箱不合并')

  // 9) 包内保险箱没设恢复口令 + 新电脑没有本机保险箱 → 跳过保险箱（其他记忆照常导入）并 warning
  const D = path.join(TMP, 'D')
  const rD = await importMemoryPackage({ root: D, zipPath: rNoPass.path, backupDir: BACKUPS, logger: { info() {}, warn() {} } })
  assert.equal(rD.ok, true)
  assert.equal(rD.vault.action, 'skip-no-passphrase')
  assert.ok(rD.warnings.includes('W_VAULT_NO_PASSPHRASE'))
  assert.equal(vaultStatus(D).exists, false)
  assert.equal(prefCount(D), 1)
  ok('包内保险箱无恢复口令：skip-no-passphrase + warning，其他记忆照常导入')

  // 10) 不含保险箱的包：导出 included:false，导入照旧、不会凭空造保险箱
  const E = seedRoot(path.join(TMP, 'E'))
  const rE = await exportMemoryPackage({ root: E, outDir: OUT, logger: { info() {}, warn() {} } })
  assert.equal(rE.vault.included, false)
  assert.ok(!rE.warnings.some((w) => /^W_VAULT/.test(w)))
  const F = path.join(TMP, 'F')
  const rF = await importMemoryPackage({ root: F, zipPath: rE.path, backupDir: BACKUPS, logger: { info() {}, warn() {} } })
  assert.equal(rF.ok, true)
  assert.equal(rF.vault.included, false)
  assert.equal(vaultStatus(F).exists, false)
  assert.equal(prefCount(F), 1)
  ok('无保险箱的包：export vault.included=false；import 正常且不创建保险箱')

  // 11) 被改坏的 vault.dat → 导入在写盘前拒绝，不备份不写盘
  const G = seedRoot(path.join(TMP, 'G'))
  const gPass = ['g', 'secret', Date.now()].join('-')
  vaultSet(G, { id: 'g', title: 'G', fields: { password: gPass } })
  const rG = await exportMemoryPackage({ root: G, outDir: OUT, logger: { info() {}, warn() {} } })
  assert.equal(rG.vault.included, true)
  assert.equal(rG.vault.hasPassphrase, false)
  // 把旧电脑的 vault.dat 改坏后再导出：manifest.vault.error + warning
  fs.writeFileSync(vaultPaths(G).file, '{not-json')
  const rBad = await exportMemoryPackage({ root: G, outDir: OUT, logger: { info() {}, warn() {} } })
  assert.equal(rBad.vault.included, true)
  assert.ok(rBad.vault.error)
  assert.ok(rBad.warnings.includes('W_VAULT_UNREADABLE'))
  const G2 = path.join(TMP, 'G2')
  const dryBad = await importMemoryPackage({ root: G2, zipPath: rBad.path, dryRun: true, backupDir: BACKUPS, logger: { info() {}, warn() {} } })
  assert.equal(dryBad.ok, true)
  assert.equal(dryBad.preview.vault.action, 'blocked')
  assert.ok(dryBad.preview.vault.error)
  err = null
  try { await importMemoryPackage({ root: G2, zipPath: rBad.path, backupDir: BACKUPS, logger: { info() {}, warn() {} } }) } catch (e) { err = e }
  assert.equal(err?.code, 'E_VAULT_INVALID')
  assert.equal(vaultStatus(G2).exists, false)
  assert.equal(prefCount(G2), 0)
  ok('坏 vault.dat：导出带 error + W_VAULT_UNREADABLE；预检 action=blocked；导入写盘前拒绝 E_VAULT_INVALID')

  // 12) HTTP：POST /import 透传 vaultPassphrase；错误码/成功结果形状正确
  const H = path.join(TMP, 'H')
  const routes = createRoutes({ root: H, logger: { info() {}, warn() {} } })
  let res = await call(routes, post('/import', { path: r.path }))
  assert.equal(res.status, 400)
  assert.equal(res.json.error.code, 'E_VAULT_PASSPHRASE_REQUIRED')
  assert.equal(vaultStatus(H).exists, false)
  res = await call(routes, post('/import', { path: r.path, vaultPassphrase: PHRASE }))
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.vault.action, 'adopted')
  assert.equal(vaultGet(H, 'github').fields.password, SECRET)
  assert.ok(!res.raw.includes(PHRASE))
  res = await call(routes, post('/export', {}))
  assert.equal(res.status, 200)
  assert.equal(res.json.vault.included, true)
  assert.equal(res.json.vault.hasPassphrase, true)
  assert.ok(!res.raw.includes(SECRET))
  ok('HTTP 通路：缺口令 400 E_VAULT_PASSPHRASE_REQUIRED；带口令 200 接管成功；/export 带回 vault 元信息；响应无口令/秘密')

  // 13) 前端静态契约：迁移卡片内嵌口令输入与提示文案，zh/en 字典齐全
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  const client = fs.readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')
  assert.ok(client.includes('function PackageSection('))
  assert.ok(client.includes('vaultPass, onVaultPass, askVaultPass'))
  assert.ok(client.includes("className: 'dml-pkg-vault'"), '缺少迁移卡片内的保险箱提示区')
  assert.ok(client.includes("t('pkg.vault.passLabel')"), '缺少迁移卡片内的口令输入')
  assert.ok(client.includes("api('/import', { method: 'POST', body: { path: pkgPath.trim(), dryRun: true } })"))
  assert.ok(client.includes('body.vaultPassphrase = pkgVaultPass'), '导入未带 vaultPassphrase')
  assert.ok(client.includes("refreshKey: props.vaultRev"), '设置页导入后未通知保险箱卡片刷新')
  const zhBlock = client.slice(client.indexOf('const zh = {'), client.indexOf('const en = {'))
  const enBlock = client.slice(client.indexOf('const en = {'))
  const zhKeys = new Set([...zhBlock.matchAll(/'(pkg\.vault\.[A-Za-z.]+)'/g)].map((m) => m[1]))
  const enKeys = new Set([...enBlock.matchAll(/'(pkg\.vault\.[A-Za-z.]+)'/g)].map((m) => m[1]))
  const used = new Set([...client.matchAll(/t\('(pkg\.(?:vault|export)\.[A-Za-z.]+)'\)/g)].map((m) => m[1]))
  assert.ok(used.size >= 14, 'pkg.vault.* 文案使用过少')
  for (const k of used) {
    assert.ok(zhKeys.has(k) || zhBlock.includes(`'${k}'`), 'zh 字典缺 ' + k)
    assert.ok(enKeys.has(k) || enBlock.includes(`'${k}'`), 'en 字典缺 ' + k)
  }
  assert.ok(zhKeys.size >= 11 && enKeys.size >= 11, 'pkg.vault.* 中英文字典不齐全')
  ok('前端契约：迁移卡片内嵌保险箱提示 + password 口令输入、/import 带 vaultPassphrase、pkg.* 中英文案齐全')

  console.log(`PASS ${pass} checks — tmp=${TMP}`)
} catch (err) {
  console.error('FAIL:', err && err.stack || err)
  process.exitCode = 1
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
}

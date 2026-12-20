// 保险箱数据层自测：node test/vault-selftest.mjs（在 DSH 下用 ELECTRON_RUN_AS_NODE 运行）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  vaultPaths, createVault, vaultStatus, vaultList, vaultGet, vaultSet, vaultDelete,
  setRecoveryPassphrase, verifyRecoveryPassphrase, adoptWithPassphrase
} from '../lib/vault.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-selftest-'))
let pass = 0
const ok = (name) => { pass++; console.log('  ✓ ' + name) }

try {
  const p = vaultPaths(root)
  assert.equal(vaultStatus(root).exists, false); ok('初始不存在')
  createVault(root)
  assert.equal(vaultStatus(root).exists, true)
  assert.equal(vaultStatus(root).itemCount, 0)
  assert.equal(vaultStatus(root).recoveryPassphrase, false); ok('创建空库')

  const secret = 'S3cr3t-Passw0rd-测试-' + Date.now()
  const s1 = vaultSet(root, {
    id: 'github', title: 'GitHub 账号', category: '账号', tags: ['git'],
    fields: { account: 'alice', password: secret, login_email: 'a@example.com' },
    notes: ['备注一']
  })
  assert.equal(s1.created, true); ok('首次 set 自动建条目')
  const raw = fs.readFileSync(p.file, 'utf8')
  assert.ok(!raw.includes(secret), '密文文件不能出现明文密码')
  assert.ok(!raw.includes('a@example.com'), '密文文件不能出现明文邮箱')
  assert.ok(!raw.includes('github'), '连条目 id 也不应以明文出现')
  ok('磁盘密文不含明文（密码/邮箱/id）')

  assert.equal(vaultStatus(root).itemCount, 1)
  const lst = vaultList(root)
  assert.equal(lst.count, 1)
  assert.equal(lst.items[0].id, 'github')
  assert.deepEqual(lst.items[0].fieldNames.sort(), ['account', 'login_email', 'password'])
  assert.ok(!JSON.stringify(lst).includes(secret)); ok('list 不含字段值')

  const g = vaultGet(root, 'github')
  assert.equal(g.found, true)
  assert.equal(g.fields.password, secret)
  assert.equal(g.title, 'GitHub 账号')
  assert.deepEqual(g.notes, ['备注一']); ok('get 返回完整字段')

  const g2 = vaultGet(root, 'github', ['account'])
  assert.deepEqual(g2.fields, { account: 'alice' })
  assert.ok(!JSON.stringify(g2).includes(secret)); ok('fieldNames 白名单')

  vaultSet(root, { id: 'github', fields: { account: null, extra: { nested: 1 } }, notes: ['改备注'] })
  const g3 = vaultGet(root, 'github')
  assert.equal(g3.fields.account, undefined)
  assert.equal(g3.fields.password, secret)
  assert.deepEqual(g3.fields.extra, { nested: 1 })
  assert.deepEqual(g3.notes, ['改备注']); ok('fields 浅合并 / null 删除字段 / notes 替换')

  assert.throws(() => vaultSet(root, { id: 'Bad ID', fields: {} }), /id 不合法/)
  assert.throws(() => vaultSet(root, { id: 'x1', fields: [] }), /fields 必须是对象/)
  ok('非法输入被拒绝')

  // 恢复口令
  assert.throws(() => setRecoveryPassphrase(root, 'short'), /至少 12/)
  const phrase = 'correct horse battery staple 42'
  setRecoveryPassphrase(root, phrase)
  assert.equal(vaultStatus(root).recoveryPassphrase, true)
  assert.equal(verifyRecoveryPassphrase(root, phrase), true)
  assert.equal(verifyRecoveryPassphrase(root, phrase + 'x'), false)
  assert.ok(!fs.readFileSync(p.file, 'utf8').includes(phrase)); ok('恢复口令封装（不落盘口令）')

  // 模拟“换机”：把 dpapi 封装改坏（无法用本机解开），再用恢复口令 adopt 接管
  const env = JSON.parse(fs.readFileSync(p.file, 'utf8'))
  env.wraps.dpapi = Buffer.from('not-a-valid-dpapi-blob').toString('base64')
  fs.writeFileSync(p.file, JSON.stringify(env))
  assert.throws(() => vaultList(root), /DPAPI|无法用当前 Windows 用户解开/)
  assert.throws(() => adoptWithPassphrase(root, 'wrong passphrase!!'), /恢复口令不正确/)
  adoptWithPassphrase(root, phrase)
  assert.equal(vaultGet(root, 'github').fields.password, secret)
  ok('DPAPI 封装失效后可用恢复口令接管并读回')

  assert.equal(vaultDelete(root, 'github').deleted, true)
  assert.equal(vaultDelete(root, 'github').deleted, false)
  assert.equal(vaultGet(root, 'github').found, false)
  assert.equal(vaultStatus(root).itemCount, 0); ok('删除幂等')

  // 审计/恢复文件不应在 self-test 根目录外产生
  assert.ok(fs.existsSync(p.file))
  console.log(`PASS ${pass} checks — root=${root}`)
} catch (err) {
  console.error('FAIL:', err && err.stack || err)
  process.exitCode = 1
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

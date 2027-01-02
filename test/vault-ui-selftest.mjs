// 保险箱 · 恢复口令 UI 的数据通路自测：HTTP 端点（createRoutes）+ 前端静态契约。
// 运行：node test/vault-ui-selftest.mjs（在 DSH 下用 ELECTRON_RUN_AS_NODE 运行）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRoutes } from '../lib/http.js'
import { vaultSet, vaultGet, vaultStatus, vaultPaths } from '../lib/vault.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-ui-selftest-'))
let pass = 0
const ok = (name) => { pass++; console.log('  ✓ ' + name) }

const fakeRes = () => ({
  status: 0, headers: {}, body: '',
  writeHead(s, headers) { this.status = s; this.headers = headers || {} },
  end(b) { this.body = b || '' }
})
const baseReq = (over = {}) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-dsh-memory-client': '1' }, ...over })
const get = (p) => ({ ...baseReq(), method: 'GET', url: '/memory-api' + p })
const post = (p, body, extraHeaders = {}) => ({
  ...baseReq({ headers: { 'x-dsh-memory-client': '1', ...extraHeaders } }),
  method: 'POST', url: '/memory-api' + p,
  async *[Symbol.asyncIterator]() { yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }
})

const routes = createRoutes({ root, logger: { warn() {}, info() {} } })
const call = async (r) => {
  const res = fakeRes()
  await routes[0].handler(r, res)
  let json = null
  try { json = JSON.parse(res.body) } catch { /* keep null */ }
  return { status: res.status, json, raw: res.body }
}

const SECRET = ['VAULTUI', 's3cret', Date.now()].join('-')
const PHRASE = 'vault-ui test passphrase 42!'
const bodies = []

try {
  // 1) 空库状态
  let r = await call(get('/vault'))
  bodies.push(r.raw)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.status.exists, false)
  ok('GET /vault 空库 → exists:false')

  // 2) 还没建库时设置口令 → 400 且不产生任何文件
  r = await call(post('/vault/passphrase', { passphrase: PHRASE, confirm: PHRASE }))
  bodies.push(r.raw)
  assert.equal(r.status, 400)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error.code, 'E_VAULT_PASSPHRASE')
  assert.equal(vaultStatus(root).exists, false)
  ok('无保险箱时 /vault/passphrase → 400，不建库')

  // 3) 建一个条目（不经过审批层，这里只测 HTTP 口令通路）
  vaultSet(root, { id: 'github', title: 'GitHub', fields: { account: 'alice', password: SECRET } })
  r = await call(get('/vault'))
  bodies.push(r.raw)
  assert.equal(r.json.status.exists, true)
  assert.equal(r.json.status.itemCount, 1)
  assert.equal(r.json.status.recoveryPassphrase, false)
  assert.ok(!r.raw.includes(SECRET), 'GET /vault 不得泄露条目字段值')
  ok('GET /vault 只给元信息：exists/itemCount/recoveryPassphrase，无密文值')

  // 4) 口令校验：太短 / 两次不一致
  r = await call(post('/vault/passphrase', { passphrase: 'short', confirm: 'short' }))
  bodies.push(r.raw)
  assert.equal(r.status, 400)
  assert.equal(r.json.error.message, '恢复口令至少 12 个字符')
  r = await call(post('/vault/passphrase', { passphrase: PHRASE, confirm: PHRASE + 'x' }))
  bodies.push(r.raw)
  assert.equal(r.status, 400)
  assert.equal(r.json.error.message, '两次输入的口令不一致')
  assert.equal(vaultStatus(root).recoveryPassphrase, false)
  ok('POST /vault/passphrase 拒绝太短与两次不一致')

  // 5) 设置成功：信封里出现口令封装，但明文口令不落盘
  r = await call(post('/vault/passphrase', { passphrase: PHRASE, confirm: PHRASE }))
  bodies.push(r.raw)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.status.recoveryPassphrase, true)
  assert.ok(!r.raw.includes(PHRASE), '响应不得回显口令')
  const fileRaw = fs.readFileSync(vaultPaths(root).file, 'utf8')
  assert.ok(JSON.parse(fileRaw).wraps.passphrase, '信封里应有 wraps.passphrase')
  assert.ok(!fileRaw.includes(PHRASE), 'vault.dat 不得出现明文口令')
  assert.ok(!fileRaw.includes(SECRET), 'vault.dat 不得出现明文秘密')
  ok('设置恢复口令 → 200；口令只以 scrypt 封装存在，不回显不落明文')

  // 6) 验证：错误口令 valid:false；正确口令 valid:true；之后 vault 仍可读
  r = await call(post('/vault/verify', { passphrase: 'definitely-wrong-phrase' }))
  bodies.push(r.raw)
  assert.equal(r.status, 200)
  assert.equal(r.json.valid, false)
  r = await call(post('/vault/verify', { passphrase: PHRASE }))
  bodies.push(r.raw)
  assert.equal(r.status, 200)
  assert.equal(r.json.valid, true)
  assert.ok(!r.raw.includes(PHRASE))
  assert.equal(vaultGet(root, 'github').fields.password, SECRET)
  ok('POST /vault/verify → {valid} 正确；不回显口令，保险箱仍可解开')

  // 7) 换个“电脑”：把本机 DPAPI 封装改坏 → 用恢复口令 adopt 接管
  const envPath = vaultPaths(root).file
  const env = JSON.parse(fs.readFileSync(envPath, 'utf8'))
  env.wraps.dpapi = Buffer.from('broken-dpapi-for-test').toString('base64')
  fs.writeFileSync(envPath, JSON.stringify(env))
  assert.throws(() => vaultGet(root, 'github'), /DPAPI|无法用当前 Windows 用户解开/)
  r = await call(post('/vault/adopt', { passphrase: 'wrong-passphrase-xx' }))
  bodies.push(r.raw)
  assert.equal(r.status, 400)
  assert.equal(r.json.error.code, 'E_VAULT_ADOPT')
  assert.match(r.json.error.message, /恢复口令不正确/)
  r = await call(post('/vault/adopt', { passphrase: PHRASE }))
  bodies.push(r.raw)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.adopted, true)
  assert.equal(r.json.status.exists, true)
  assert.equal(vaultGet(root, 'github').fields.password, SECRET)
  ok('POST /vault/adopt：错口令 400 E_VAULT_ADOPT；对口令重新用本机 DPAPI 封装并读回')

  // 8) 安全：口令端点同样受回环 + 自定义头守卫，跨站请求被拒
  r = await call(post('/vault/passphrase', { passphrase: PHRASE, confirm: PHRASE }, { 'x-dsh-memory-client': '' }))
  assert.equal(r.status, 403)
  r = await call({ ...post('/vault/verify', { passphrase: PHRASE }), headers: { 'x-dsh-memory-client': '1', 'sec-fetch-site': 'cross-site' } })
  assert.equal(r.status, 403)
  ok('口令端点受 guard 保护（缺头 / 跨站 → 403）')

  // 9) 全程任何响应都不包含口令或秘密值
  for (const b of bodies) {
    assert.ok(!b.includes(PHRASE), '响应泄露了口令')
    assert.ok(!b.includes(SECRET), '响应泄露了秘密')
  }
  ok('所有响应体均不含口令 / 秘密值')

  // 10) 前端静态契约：VaultSection 用的是 password 输入框 + 三个端点，且中英文字典齐全
  const client = fs.readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')
  assert.ok(client.includes('function VaultSection('), '缺少 VaultSection 组件')
  assert.ok(client.includes("api('/vault')"), '缺少 GET /vault 读取状态')
  assert.ok(client.includes("api('/vault/passphrase'"), '缺少设置口令调用')
  assert.ok(client.includes("api('/vault/verify'"), '缺少验证口令调用')
  assert.ok(client.includes("api('/vault/adopt'"), '缺少换机接管调用')
  assert.ok(client.includes("type: 'password'"), '口令输入必须是 password 类型')
  assert.ok(client.includes("h(VaultSection, { key: 'vault', t, refreshKey: props.vaultRev })"), '精简后的设置页未挂载 VaultSection（仍带 refreshKey 以便导入后刷新）')
  const zhBlock = client.slice(client.indexOf('const zh = {'), client.indexOf('const en = {'))
  const enBlock = client.slice(client.indexOf('const en = {'))
  const zhKeys = new Set([...zhBlock.matchAll(/'(vault\.[A-Za-z.]+)'/g)].map((m) => m[1]))
  const enKeys = new Set([...enBlock.matchAll(/'(vault\.[A-Za-z.]+)'/g)].map((m) => m[1]))
  const usedKeys = new Set([...client.matchAll(/t\('(vault\.[A-Za-z.]+)'\)/g)].map((m) => m[1]))
  for (const k of usedKeys) {
    assert.ok(zhKeys.has(k), 'zh 字典缺 ' + k)
    assert.ok(enKeys.has(k), 'en 字典缺 ' + k)
  }
  assert.ok(usedKeys.size >= 30, 'VaultSection 使用的 vault.* 文案数量不足')
  ok('前端契约：VaultSection 挂载在设置页、password 输入、四端点齐全、zh/en 文案无缺')

  console.log(`PASS ${pass} checks — root=${root}`)
} catch (err) {
  console.error('FAIL:', err && err.stack || err)
  process.exitCode = 1
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

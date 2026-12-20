// memory_vault 工具自测（mock ctx + mock approval 服务，不依赖宿主）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { vaultStatus } from '../lib/vault.js'
import { registerVaultTools } from '../lib/vault-tools.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vault-tools-selftest-'))
let pass = 0
const ok = (name) => { pass++; console.log('  ✓ ' + name) }

const events = []
const approvalSvc = {
  config: { policy: 'never' },
  override: undefined,
  overrideOf() { return this.override },
  setPolicy(agent, policy) { this.override = policy; events.push('setPolicy:' + policy) },
  async request(req) {
    events.push('request:' + req.toolName)
    assert.ok(req.agent && req.agent.session, 'request 必须带 agent')
    assert.ok(req.displayReason && req.displayReason.zh, 'request 必须带中文说明')
    return this.nextOutcome || 'allowed-once'
  }
}
let registeredTool = null
const ctx = {
  get(name) { return name === 'approval' ? approvalSvc : undefined },
  tools: { register(t) { registeredTool = t; return () => {} } },
  effect(fn) { return fn() }
}
try {
  registerVaultTools(ctx, { root, rootRef: { get: () => root }, logger: console })
  assert.ok(registeredTool && registeredTool.name === 'memory_vault')
  assert.equal(typeof registeredTool.execute, 'function')
  ok('注册 memory_vault 工具')
  const exec = { agent: { session: {} }, callId: 'call-1' }

  // status 不需要审批
  events.length = 0
  const st0 = await registeredTool.execute({ action: 'status' }, exec)
  assert.equal(st0.exists, false)
  assert.equal(events.length, 0); ok('status 不触发审批且不含密钥')

  // set 需要审批（ask → allowed-once → 恢复 never）
  events.length = 0
  approvalSvc.nextOutcome = 'allowed-once'
  const s = await registeredTool.execute({ action: 'set', id: 'github', title: 'GitHub', fields: { account: 'alice', password: 'top-secret-123' } }, exec)
  assert.equal(s.ok, true)
  assert.deepEqual(events, ['setPolicy:ask', 'request:memory_vault', 'setPolicy:never'])
  assert.equal(approvalSvc.override, 'never')
  assert.ok(vaultStatus(root).exists); ok('set 走 ask→allowed-once→恢复 never')

  // 文件里没有明文、审计也不含明文
  const vaultRaw = fs.readFileSync(path.join(root, 'vault', 'vault.dat'), 'utf8')
  const auditRaw = fs.readFileSync(path.join(root, 'vault', 'audit.jsonl'), 'utf8')
  assert.ok(!vaultRaw.includes('top-secret-123'))
  assert.ok(!auditRaw.includes('top-secret-123'))
  assert.ok(auditRaw.includes('"action":"set"')); ok('磁盘与审计均无明文值')

  // 拒绝（rejected）→ 抛错且不返回数据
  events.length = 0
  approvalSvc.nextOutcome = 'rejected'
  await assert.rejects(() => registeredTool.execute({ action: 'get', id: 'github' }, exec), /未获得用户批准/)
  assert.deepEqual(events, ['setPolicy:ask', 'request:memory_vault', 'setPolicy:never']); ok('rejected 拒绝读取 + 恢复策略')

  // 用户取消（cancelled）→ 拒绝
  approvalSvc.nextOutcome = 'cancelled'
  await assert.rejects(() => registeredTool.execute({ action: 'list' }, exec), /未获得用户批准/); ok('cancelled 拒绝')

  // 允许后 get 返回字段
  approvalSvc.nextOutcome = 'allowed-once'
  const g = await registeredTool.execute({ action: 'get', id: 'github' }, exec)
  assert.equal(g.fields.password, 'top-secret-123'); ok('allowed-once 后 get 可读')

  // 无 approval 服务 → fail closed
  const ctx2 = { get() { return undefined }, tools: { register(t) { globalThis.__t = t; return () => {} } }, effect(fn) { return fn() } }
  registerVaultTools(ctx2, { root, rootRef: { get: () => root }, logger: console })
  approvalSvc.override = 'never'
  events.length = 0
  await assert.rejects(() => globalThis.__t.execute({ action: 'get', id: 'github' }, exec), /审批服务（approval）当前不可用/); ok('审批服务缺失时 fail closed')

  // 无 agent 上下文 → 拒绝（且不触发 setPolicy）
  events.length = 0
  await assert.rejects(() => registeredTool.execute({ action: 'get', id: 'github' }, {}), /没有会话上下文/); ok('无 agent 上下文时拒绝')

  // 未知 action
  await assert.rejects(() => registeredTool.execute({ action: 'nope' }, exec), /invalid arguments|未知的 action/); ok('未知 action 报错')

  console.log(`PASS ${pass} checks — root=${root}`)
} catch (err) {
  console.error('FAIL:', err && err.stack || err)
  process.exitCode = 1
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

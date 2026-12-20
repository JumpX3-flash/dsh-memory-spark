// dsh-memory-spark v7.6 · 换位置 × 记忆包 全链路自测
// 用户口径（m01817）：
//  1) 记忆包只带用户独有部分（记忆、能力技能脚本、保险箱…），不带公共模型/备份/插件代码；
//  2) 换过位置之后导出的记忆包必须是新根里的全部记忆；
//  3) 换位置 = 把已有记忆搬到新路径，旧位置不再有记忆数据（旧根只改名 .bak 备份，不再是活动根）。
//  4) 重启后 resolveRoot（指针）仍指向新根（index.js 必须接线 resolveRoot）。
// 运行：ELECTRON_RUN_AS_NODE=1 "%DSH_NODE_EXECUTABLE%" test/root-move-package-selftest.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic, readJsonl } from '../lib/fs.js'
import { migrateRoot, resolveRoot } from '../lib/root.js'
import { writeCapabilityVersion, loadCapabilities } from '../lib/capability.js'
import { exportMemoryPackage, importMemoryPackage, collectEntries } from '../lib/packages.js'
import { vaultSet, vaultGet, vaultStatus, setRecoveryPassphrase } from '../lib/vault.js'
import { readZip } from '../lib/zip.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-root-move-package-'))
const logger = { info() {}, warn() {} }
const OUT = path.join(TMP, 'exports')
const BACKUPS = path.join(TMP, 'backups')
const PHRASE = 'root-move passphrase 2026!'
let pass = 0
const ok = (name) => { pass++; console.log('  ✓ ' + name) }
const PREF = { at: '2026-12-20T00:00:00.000Z', action: 'set', id: 'pref-move', key: '换位置测试', value: '全部记忆跟着走', triggers: ['换位置'], tags: [], scope: 'global', pinned: false }

try {
  // A = 旧电脑当前记忆根
  const A = path.join(TMP, 'A-memory')
  const B = path.join(TMP, 'B-memory')
  const C = path.join(TMP, 'C-new-pc')
  const ptr = path.join(TMP, 'memory-root.json')
  ensureLayout(A)
  writeJsonlAtomic(runtimePaths(A).preferencesRawFile, [PREF])

  const cap = writeCapabilityVersion(A, {
    name: '换位置测试技能', description: '换位置后技能脚本必须跟着记忆包走',
    triggers: ['换位置测试'], howToUse: '运行 hello.ps1', confidence: 'derived',
    sourceSessions: [], generator: { kind: 'explicit' },
    scripts: [{ name: 'hello.ps1', content: 'Write-Output "hello after move"\n', lang: 'ps1' }]
  })
  assert.equal(cap.ok, true, JSON.stringify(cap))

  vaultSet(A, { id: 'demo', title: '演示账号', fields: { account: 'alice', login_email: 'alice@example.invalid', password: 'pw-' + Date.now() } })
  setRecoveryPassphrase(A, PHRASE)
  assert.equal(vaultStatus(A).itemCount, 1)

  // 公共模型（应只跟随“移动根”的整目录复制，但绝不能进记忆包）
  fs.mkdirSync(path.join(A, '.models', 'embed'), { recursive: true })
  fs.writeFileSync(path.join(A, '.models', 'embed', 'model.onnx'), 'PUBLIC-MODEL-' + 'x'.repeat(2048))
  // 历史备份目录（同样不能进记忆包）
  fs.mkdirSync(path.join(A, '.backup-old'), { recursive: true })
  fs.writeFileSync(path.join(A, '.backup-old', 'old.bin'), 'OLD-BACKUP-' + 'y'.repeat(512))

  // 1) 缺省迁移 = 搬运：新根拥有全部已有数据，旧路径消失（只剩 .bak 备份，不是活动记忆）
  let refSet = ''
  const rootRef = { get: () => A, set: (v) => { refSet = v } }
  const mig = await migrateRoot({ from: A, to: B, pointerFile: ptr, rootRef, logger })
  assert.equal(mig.ok, true, JSON.stringify(mig))
  assert.equal(mig.note, 'old-root-moved')
  assert.equal(mig.oldRootKept, false)
  assert.ok(mig.backup && mig.backup.startsWith(A + '.bak-'), '返回的 backup 应是旧根改名后的同级备份')
  assert.equal(fs.existsSync(A), false, '旧位置不应再存在任何记忆数据')
  assert.equal(fs.existsSync(mig.backup), true)
  assert.equal(refSet, path.resolve(B))
  assert.equal(readJsonl(path.join(B, 'preferences.raw.jsonl')).length, 1)
  assert.ok(fs.existsSync(path.join(B, 'capabilities', cap.id)), '新根缺少能力目录')
  const capFiles = fs.readdirSync(path.join(B, 'capabilities', cap.id), { recursive: true }).map(String)
  assert.ok(capFiles.some((f) => f.includes('hello.ps1')), '新根缺少技能脚本文件: ' + capFiles.join(','))
  assert.equal(vaultStatus(B).itemCount, 1, '新根应能直接读本机 DPAPI 封装的保险箱')
  assert.ok(fs.existsSync(path.join(B, '.models', 'embed', 'model.onnx')), '整目录搬运应包含原根下的公共模型文件（不丢任何文件）')
  ok('缺省换位置=搬运：旧路径消失只留 .bak；新根有偏好/技能脚本/保险箱/其余文件，rootRef 已切换')

  // 2) “重启”后：resolveRoot 必须按指针回到 B（即使 config.root 指向别处）
  const rr = resolveRoot({ configRoot: path.join(TMP, 'some-other-config-root'), pointerFile: ptr })
  assert.equal(rr.root, path.resolve(B))
  assert.equal(rr.rootSource, 'pointer')
  const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.ok(/resolveRoot\(\{\s*configRoot:\s*config\.root/.test(indexSrc), 'lib/index.js 启动时未调用 resolveRoot 读指针')
  assert.ok(!/current:\s*\(config\.root && String\(config\.root\)\) \|\| DEFAULT_ROOT/.test(indexSrc), 'lib/index.js 仍用旧的根初始化')
  ok('重启解析：resolveRoot 走 pointer → 新根 B；index.js 已接线 resolveRoot')

  // 3) 从“迁移后的活动根”收集：只含用户记忆/技能/保险箱；不含公共模型、备份目录、插件代码
  const collected = collectEntries(B).entries.map((e) => e.rel)
  assert.ok(collected.includes('preferences.raw.jsonl'))
  assert.ok(collected.some((r) => r.startsWith(`capabilities/${cap.id}/`) && r.endsWith('hello.ps1')))
  assert.ok(collected.includes('vault/vault.dat'))
  assert.ok(!collected.some((r) => r.startsWith('.models')), '公共模型不应进记忆包: ' + collected.filter((r) => r.startsWith('.models')).slice(0, 3))
  assert.ok(!collected.some((r) => r.startsWith('.backup-old')), '备份目录不应进记忆包')
  assert.ok(!collected.some((r) => /^(lib|src|node_modules)\//.test(r) || r === 'package.json' || r === 'index.js'), '插件公开代码/清单不应进记忆包')
  ok('导出选材：偏好 + 能力技能脚本 + vault 在包内；.models / .backup-* / 插件代码不在包内')

  // 4) 导出的是当前活动根（B）的数据 —— 旧电脑“换过位置”后打的包，新电脑导入能拿到全部记忆
  const exp = await exportMemoryPackage({ root: B, outDir: OUT, logger })
  assert.equal(exp.ok, true)
  const zip = readZip(fs.readFileSync(exp.path))
  const names = zip.entries.map((e) => e.name)
  assert.ok(names.includes('package.json') && names.includes('README.md'))
  assert.ok(names.includes('preferences.raw.jsonl'))
  assert.ok(names.some((n) => n.startsWith(`capabilities/${cap.id}/`) && n.endsWith('hello.ps1')), '包内缺技能脚本')
  assert.ok(names.includes('vault/vault.dat'))
  assert.ok(!names.some((n) => n.startsWith('.models/')), '包内混入公共模型')
  assert.ok(!names.some((n) => n.startsWith('.backup-old/')), '包内混入旧备份')
  assert.ok(!names.some((n) => n.startsWith('lib/') || n === 'lib/index.js'), '包内混入插件代码')
  assert.equal(exp.vault.included, true)
  assert.equal(exp.vault.hasPassphrase, true)
  ok('导出：从迁移后的新根 B 打包，包内有偏好/技能脚本/vault；无模型/备份/插件代码')

  // 5) 新电脑 C 导入：偏好、技能脚本、保险箱全部到位；公共模型与备份没有被带进来
  const imp = await importMemoryPackage({ root: C, zipPath: exp.path, vaultPassphrase: PHRASE, backupDir: BACKUPS, logger })
  assert.equal(imp.ok, true)
  assert.equal(imp.vault.action, 'adopted')
  assert.equal(readJsonl(path.join(C, 'preferences.raw.jsonl')).length, 1)
  assert.ok(fs.existsSync(path.join(C, 'capabilities', cap.id)), '导入后缺少能力目录')
  const cCaps = loadCapabilities(C)
  assert.ok(cCaps.some((c) => c.id === cap.id && String(c.name).includes('换位置测试技能')), '导入后能力索引里找不到该技能: ' + JSON.stringify(cCaps.map((c) => c.name)))
  assert.equal(vaultGet(C, 'demo').fields.login_email, 'alice@example.invalid')
  assert.equal(vaultStatus(C).recoveryPassphrase, true)
  assert.equal(fs.existsSync(path.join(C, '.models')), false, '公共模型不应随包到新机器')
  assert.equal(fs.existsSync(path.join(C, '.backup-old')), false, '旧备份不应随包到新机器')
  ok('新电脑导入：偏好 + 技能脚本(+索引) + 保险箱全部接管；公共模型/备份未混入')

  console.log(`PASS ${pass} checks — tmp=${TMP}`)
} catch (err) {
  console.error('FAIL:', err && err.stack || err)
  process.exitCode = 1
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
}

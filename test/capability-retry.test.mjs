/**
 * test/capability-retry.test.mjs — t16：能力版本提交抗瞬时错误（U80c 数据丢失链）
 *
 * 锁死的因果（全部走注入，不靠真实 EPERM 碰运气）：
 *   1) 一次 EPERM → 重试 → 成功：ok:true、版本完整（manifest/脚本字节一致）、无 .staging 残留
 *   2) 持续 EPERM → 重试耗尽：ok:false/E_COMMIT_FAILED、staging 已清、vN 目录不存在、旧版可读
 *   3) 非目标 errno（ENOSPC）→ 立即失败：rename 调用次数恰为 1，不被重试掩盖
 *   4) EACCES / EBUSY 同样在重试集合内
 *   5) 成功路径也回收空 .staging/
 *   6) 退避节奏：10/30/90ms，共 3 次重试（1 次首发 + 3 次重试 = 4 次尝试）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  __setCommitRenameForTest,
  capabilityId,
  COMMIT_RETRY_DELAYS,
  RETRYABLE_COMMIT_CODES,
  isVersionComplete,
  listVersions,
  loadCapabilities,
  readLatestComplete,
  readScript,
  writeCapabilityVersion
} from '../lib/capability.js'
import { ensureLayout } from '../lib/fs.js'

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push(['PASS', name])
    console.log(`PASS  ${name}`)
  } catch (err) {
    results.push(['FAIL', name, err])
    console.log(`FAIL  ${name}  ← ${err?.message || err}`)
  }
}

const nodeErr = (code, message = `injected ${code}`) => Object.assign(new Error(message), { code })

const roots = []
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-cap-retry-'))
  roots.push(root)
  ensureLayout(root)
  return root
}

const quiet = { logger: { warn() {}, info() {}, error() {} } }

const input = (content) => ({
  name: '重试脚本',
  description: 't16 注入测试',
  triggers: ['重试'],
  howToUse: '',
  confidence: 'explicit',
  sourceSessions: ['t16'],
  generator: { kind: 'manual' },
  scripts: [{ name: 'a.js', content, lang: 'js' }]
})

function paths(root, id, version) {
  const cap = path.join(root, 'capabilities', id)
  return {
    cap,
    stagingRoot: path.join(cap, '.staging'),
    versionDir: path.join(cap, `v${version}`)
  }
}

await check('常量化：重试集合 = EPERM|EACCES|EBUSY，退避 = 10/30/90ms', async () => {
  assert.deepEqual([...RETRYABLE_COMMIT_CODES], ['EPERM', 'EACCES', 'EBUSY'])
  assert.deepEqual([...COMMIT_RETRY_DELAYS], [10, 30, 90])
})

await check('一次 EPERM 后成功：ok:true、内容完整、无 .staging 残留', async () => {
  const root = makeRoot()
  let calls = 0
  let midState = null
  __setCommitRenameForTest((from, to) => {
    calls += 1
    if (calls === 1) {
      // 中间态：失败瞬间 staging 在、目标版本目录不在
      midState = { staging: fs.existsSync(from), target: fs.existsSync(to) }
      throw nodeErr('EPERM', 'ReplaceFileW EIO (Win32 1175)')
    }
    fs.renameSync(from, to)
  })
  try {
    const w = writeCapabilityVersion(root, input('console.log(1)\n'), quiet)
    assert.equal(w.ok, true, JSON.stringify(w))
    assert.equal(w.version, 1)
    assert.equal(w.record.manifest.fileCount, w.record.manifest.files.length)
    assert.equal(w.record.manifest.fileCount >= 2, true, 'manifest 至少含脚本 + README')
    assert.equal(calls, 2, '第 1 次失败 + 第 2 次成功 → 恰好 2 次 rename')
    assert.deepEqual(midState, { staging: true, target: false }, '失败瞬间：staging 存在、v1 不存在')

    // 版本内容完整：目录存在、脚本字节一致、isVersionComplete 通过
    const p = paths(root, w.id, 1)
    assert.equal(fs.existsSync(p.versionDir), true)
    assert.equal(isVersionComplete(root, w.id, 1), true)
    const disk = readScript(root, w.id, 'a.js')
    assert.equal(disk.ok, true, JSON.stringify(disk))
    assert.equal(disk.content, 'console.log(1)\n', '脚本字节一致')
    const manifest = JSON.parse(fs.readFileSync(path.join(p.versionDir, 'capability.json'), 'utf8'))
    for (const f of manifest.manifest.files) {
      assert.equal(fs.statSync(path.join(p.versionDir, f.path)).size, f.bytes, `manifest bytes 一致: ${f.path}`)
    }
    assert.equal(fs.existsSync(p.stagingRoot), false, '成功路径不留空 .staging/')
    assert.equal(loadCapabilities(root).filter((r) => r.id === w.id).length, 1)
  } finally {
    __setCommitRenameForTest(null)
  }
})

await check('EACCES / EBUSY 同样重试（各失败一次后成功）', async () => {
  for (const code of ['EACCES', 'EBUSY']) {
    const root = makeRoot()
    let calls = 0
    __setCommitRenameForTest((from, to) => {
      calls += 1
      if (calls === 1) throw nodeErr(code)
      fs.renameSync(from, to)
    })
    try {
      const w = writeCapabilityVersion(root, input('console.log(2)\n'), quiet)
      assert.equal(w.ok, true, `${code}: ${JSON.stringify(w)}`)
      assert.equal(calls, 2, `${code}: 失败一次后成功应恰为 2 次 rename`)
      assert.equal(fs.existsSync(paths(root, w.id, w.version).stagingRoot), false)
    } finally {
      __setCommitRenameForTest(null)
    }
  }
})

await check('持续 EPERM：E_COMMIT_FAILED、staging 已清、vN 不存在、旧版仍可读', async () => {
  const root = makeRoot()
  // 先用真实 rename 落一版 v1
  const first = writeCapabilityVersion(root, input('console.log("v1")\n'), quiet)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.version, 1)

  let calls = 0
  __setCommitRenameForTest((from, to) => {
    calls += 1
    // 每次失败前都断言：staging 在、目标 v2 不在（没有半个版本）
    assert.equal(fs.existsSync(from), true, '重试期间 staging 必须还在')
    assert.equal(fs.existsSync(to), false, '重试期间不得出现半个 v2')
    throw nodeErr('EPERM')
  })
  const t0 = Date.now()
  let w
  try {
    w = writeCapabilityVersion(root, input('console.log("v2-different")\n'), quiet)
  } finally {
    __setCommitRenameForTest(null)
  }
  const elapsed = Date.now() - t0

  assert.equal(w.ok, false, JSON.stringify(w))
  assert.equal(w.code, 'E_COMMIT_FAILED')
  assert.equal(w.detail.attempts, 4, '1 次首发 + 3 次重试 = 4 次尝试')
  assert.equal(w.detail.errno, 'EPERM')
  assert.deepEqual(w.detail.retryDelaysMs, [10, 30, 90])
  assert.equal(calls, 4, 'rename 恰好被调用 4 次')
  assert.ok(elapsed >= 130, `退避应累计 ≥130ms（实测 ${elapsed}ms）`)

  const p = paths(root, first.id, 2)
  assert.equal(fs.existsSync(p.versionDir), false, '失败不得留下 v2 目录')
  assert.equal(fs.existsSync(p.stagingRoot), false, '失败路径必须清 staging（不留垃圾）')
  assert.equal(fs.existsSync(p.cap), true, '能力目录本身保留')

  // 旧版可读、索引仍只指向 v1
  assert.deepEqual(listVersions(root, first.id), [1])
  const latest = readLatestComplete(root, first.id)
  assert.ok(latest, '旧版必须仍可读（readLatestComplete 返回 v1）')
  assert.equal(latest.version, 1)
  assert.equal(readScript(root, first.id, 'a.js').content, 'console.log("v1")\n')
})

await check('非目标 errno（ENOSPC）：不重试，rename 调用次数恰为 1', async () => {
  const root = makeRoot()
  let calls = 0
  __setCommitRenameForTest(() => {
    calls += 1
    throw nodeErr('ENOSPC', 'no space left on device')
  })
  let w
  try {
    w = writeCapabilityVersion(root, input('console.log(3)\n'), quiet)
  } finally {
    __setCommitRenameForTest(null)
  }
  assert.equal(w.ok, false, JSON.stringify(w))
  assert.equal(w.code, 'E_COMMIT_FAILED')
  assert.equal(calls, 1, 'ENOSPC 必须立即失败，不得被重试掩盖')
  assert.equal(w.detail.attempts, 1)
  assert.equal(w.detail.errno, 'ENOSPC')
  const id = capabilityId('重试脚本')
  assert.equal(fs.existsSync(paths(root, id, 1).versionDir), false, 'ENOSPC 不落半个版本')
  assert.equal(fs.existsSync(paths(root, id, 1).stagingRoot), false, '失败路径清 staging')
})

await check('正常成功路径：写入后 .staging/ 被回收（连续两次写都不残留）', async () => {
  const root = makeRoot()
  const w1 = writeCapabilityVersion(root, input('console.log("a")\n'), quiet)
  assert.equal(w1.ok, true, JSON.stringify(w1))
  assert.equal(fs.existsSync(paths(root, w1.id, w1.version).stagingRoot), false, '首次成功不残留 .staging')
  const w2 = writeCapabilityVersion(root, input('console.log("b")\n'), quiet)
  assert.equal(w2.ok, true, JSON.stringify(w2))
  assert.equal(w2.version, 2)
  assert.equal(fs.existsSync(paths(root, w2.id, 2).stagingRoot), false, '升版成功不残留 .staging')
  assert.deepEqual(listVersions(root, w1.id), [2], '旧版清理仍按原语义执行')
})

const failed = results.filter(([s]) => s === 'FAIL')
for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }) } catch { /* ignore */ } }
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length) {
  for (const [, name, err] of failed) console.log(`  - ${name}: ${err?.stack || err}`)
  process.exitCode = 1
}

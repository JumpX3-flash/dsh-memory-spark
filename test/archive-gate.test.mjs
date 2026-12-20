#!/usr/bin/env node
/**
 * t24：F1 入口闸的自动化覆盖 —— session-archived 委派跳过归档的三态
 *
 * 为什么要有这个测试（t22 变异测试的结论）：
 *   把 lib/index.js:236 那道入口闸（delegationDepth>0 且 archiveSkipDelegation 时直接 return）
 *   整段删掉，全仓没有一个测试转红 —— 因为没有任何测试 import lib/index.js。
 *   功能上不致命（digestSession 里还有一道兜底闸），但「F1 最重要的那道闸」没有自动化覆盖。
 *
 * 判据为什么不是「有没有 md」：
 *   兜底闸会把「入口闸被删」完全遮住 —— 归档不归档结果一样，只有**有没有入队**不一样。
 *   所以本测试看 sessionQuery.readSession 有没有被调用：
 *     · 没被调用 = 根本没进归档流水线（入口闸拦住了）
 *     · 被调用   = 进了流水线（入口闸没拦住；之后落不落盘是 digest 的事）
 *   同时断言 token 级副作用（md / manifest / 队列）与入口日志，避免只测实现细节。
 *
 * 只 stub 边界，其余真实现：
 *   · 宿主 ctx：只给 apply() 真正用到的 5 个口（effect/get/inject/logger/on/tools），
 *     不起真插件、不 mount profile（inject 不注入 webServer → HTTP 端点不注册，本测试用不到）
 *   · sessionQuery：宿主「读会话日志」的能力，stub 成「记录调用 + 返回固定快照」
 *   归档链路（ensureLayout / ArchiveScheduler / digestSession / manifest / md 写盘）全走真代码。
 *
 * 三态：
 *   (a) payload.delegationDepth=1 + archiveSkipDelegation=缺省(true)  → 不归档
 *   (b) payload.delegationDepth=2 + archiveSkipDelegation=false       → 归档
 *   (c) 顶层会话（payload 没有 delegationDepth）                       → 归档
 *
 * 价值门（archive.valueGate）在临时根里关掉：它属于 digestSession 的另一层关注点，
 * 开着会让 (b)(c) 因「会话价值不够」被跳过，与本测试要验的入口闸无关。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { register } from 'node:module'

import { ensureLayout, runtimePaths } from '../lib/fs.js'
import { writeRuntimeConfig } from '../lib/config.js'

// 宿主的 @deepseek-ai/schemastery 不在插件 node_modules 里：用解析钩子指到最小替身，
// 否则 lib/index.js 连 import 都过不去（ERR_MODULE_NOT_FOUND）。必须在 import 之前注册。
register('./support/schemastery-loader.mjs', import.meta.url)

const { apply } = await import('../lib/index.js')

const EVT = 'workspace/session-archived'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(pred, { timeoutMs = 4000, stepMs = 25 } = {}) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (pred()) return true
    await sleep(stepMs)
  }
  return pred()
}

// ---------------------------------------------------------------- 夹具

/** 一个「有内容」的最小会话快照：多轮 + 工具调用，够 digestSession 正常结晶。 */
function snapshot(sessionId, delegationDepth) {
  const turn1 = '帮我把周报里的三段结论压成两句，重点保留数据口径、口径来源和负责人，别改数字。'
  const reply1 = '压成两句：一、本周三个投产项都按计划上线，数据口径沿用上周的取数规则；二、风险项只剩灰度回滚未演练，负责人是我，周四前补上演练记录。'
  const turn2 = '再帮我确认一下，灰度回滚演练需要谁签字？'
  const reply2 = '按你贴的流程，灰度回滚演练需要值班 owner 与服务负责人双签：值班 owner 记录演练开始/结束时间，服务负责人确认回滚脚本可用。'
  const session = { id: sessionId, cwd: 'C:/work/demo', title: '周报压缩与演练确认' }
  if (delegationDepth !== undefined) session.delegationDepth = delegationDepth
  return {
    session,
    events: [
      { type: 'user/message', seq: 1, time: '2026-12-15T10:00:00.000Z', data: { role: 'user', content: [{ type: 'text', text: turn1 }] } },
      { type: 'assistant/message', seq: 2, time: '2026-12-15T10:00:04.000Z', data: { message: { role: 'assistant', content: [{ type: 'text', text: reply1 }] } } },
      { type: 'tool/call', seq: 3, time: '2026-12-15T10:00:05.000Z', data: { name: 'read', args: { path: 'weekly.md' } } },
      { type: 'tool/result', seq: 4, time: '2026-12-15T10:00:06.000Z', data: { name: 'read', ok: true, chars: 1200 } },
      { type: 'user/message', seq: 5, time: '2026-12-15T10:01:00.000Z', data: { role: 'user', content: [{ type: 'text', text: turn2 }] } },
      { type: 'assistant/message', seq: 6, time: '2026-12-15T10:01:05.000Z', data: { message: { role: 'assistant', content: [{ type: 'text', text: reply2 }] } } }
    ]
  }
}

/**
 * 宿主替身：只提供 apply() 真正用到的口（见 lib/index.js 与 tools/http/inject 的 ctx.* 清单）。
 * reads 是本测试的核心观测量：sessionQuery.readSession 被调用 = 会话进了归档流水线。
 */
function makeHost({ depthOf = {} } = {}) {
  const host = { reads: [], logs: [], handlers: new Map(), disposers: [] }
  host.sessionQuery = {
    readSession: async (sessionId) => {
      host.reads.push(sessionId)
      return snapshot(sessionId, depthOf[sessionId])
    }
  }
  const logger = {
    info: (...args) => host.logs.push(args.map(String).join(' ')),
    warn: (...args) => host.logs.push(args.map(String).join(' ')),
    debug: () => {}
  }
  host.ctx = {
    logger: () => logger,
    get: (name) => (name === 'sessionQuery' ? host.sessionQuery : undefined),
    on: (event, fn) => {
      if (!host.handlers.has(event)) host.handlers.set(event, [])
      host.handlers.get(event).push(fn)
      return () => {}
    },
    // 不注入 webServer/纯内存端点：本测试只验归档闸，HTTP 不在关注面
    inject: () => () => {},
    effect: (fn) => {
      let dispose
      try { dispose = fn() } catch { dispose = undefined }
      if (typeof dispose === 'function') host.disposers.push(dispose)
      return () => {}
    },
    tools: { register: () => () => {} }
  }
  host.emit = (event, payload) => {
    for (const fn of host.handlers.get(event) || []) fn(payload)
  }
  host.dispose = () => {
    while (host.disposers.length) {
      const d = host.disposers.pop()
      try { d() } catch { /* 卸载失败不影响断言 */ }
    }
  }
  return host
}

function newRoot(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dml-gate-${tag}-`))
  ensureLayout(dir)
  // 价值门/回收站都不在本测试关注面：关掉，隔离变量
  const written = writeRuntimeConfig(dir, { archive: { valueGate: false, trashArchive: false } })
  assert.equal(written.ok, true, `临时根配置写失败：${written.message || written.code}`)
  return dir
}

const paths = (root) => runtimePaths(root)

function readText(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

function manifestRows(root) {
  return readText(paths(root).manifestFile)
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
}

const sessionRows = (root, sessionId) => manifestRows(root).filter((row) => row?.sessionId === sessionId)

function sessionFiles(root) {
  try { return new Set(fs.readdirSync(paths(root).sessionsDir)) } catch { return new Set() }
}

const newFiles = (before, after) => [...after].filter((name) => !before.has(name))

function queueFiles(root) {
  // 队列落盘目录：能数到就数（作业存在 = 确实入队过）；路径不存在时返回空
  const dir = path.join(root, '.queue', 'jobs')
  try { return fs.readdirSync(dir) } catch { return [] }
}

// ---------------------------------------------------------------- 断言

let passed = 0
const failed = []

async function step(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (err) {
    failed.push({ name, err })
    console.log(`  FAIL ${name}`)
    console.log(`         ${err?.message || err}`)
  }
}

console.log('archive-gate: F1 入口闸三态（session-archived → delegationDepth / archiveSkipDelegation）')

try {
  // ---------- 情形 (a) + (c)：同一个实例，缺省 archiveSkipDelegation=true ----------
  const rootA = newRoot('a')
  const hostA = makeHost({ depthOf: { 'sess-deleg-a': 1 } })
  apply(hostA.ctx, { root: rootA })
  await sleep(50) // 让 ctx.effect 里的注册全部跑完

  await step('(a) 委派会话（delegationDepth=1，skip=true）：不进归档流水线', async () => {
    const mdBefore = sessionFiles(rootA)
    hostA.emit(EVT, { sessionId: 'sess-deleg-a', delegationDepth: 1 })
    await sleep(500)

    assert.deepEqual(hostA.reads, [], '入口闸失效：委派会话被送进了归档流水线（readSession 被调用）')
    assert.deepEqual([...sessionFiles(rootA)], [...mdBefore], '入口闸失效：委派会话写了 md')
    assert.equal(sessionRows(rootA, 'sess-deleg-a').length, 0, '入口闸失效：委派会话进了 manifest')
    assert.deepEqual(queueFiles(rootA), [], '入口闸失效：委派会话留下了队列作业文件')
    assert.ok(
      hostA.logs.some((line) => line.includes('skip archive (delegation depth 1)')),
      '入口闸跳过了却没有留下可观测日志（skip archive …）'
    )
  })

  await step('(c) 顶层会话（无 delegationDepth）：照常归档', async () => {
    const mdBefore = sessionFiles(rootA)
    hostA.emit(EVT, { sessionId: 'sess-top-a' })
    const done = await waitFor(() => sessionRows(rootA, 'sess-top-a').length > 0)

    assert.equal(done, true, '顶层会话没有被归档（manifest 里没有 sess-top-a）')
    assert.deepEqual(hostA.reads.filter((id) => id === 'sess-top-a'), ['sess-top-a'], '顶层会话没有走归档流水线，或被重复读取')
    const written = newFiles(mdBefore, sessionFiles(rootA))
    assert.equal(written.length, 1, `顶层会话应写 1 个 md，实际 ${written.length} 个`)
    assert.ok(readText(path.join(paths(rootA).sessionsDir, written[0])).includes('周报'), 'md 里没有会话正文')
  })

  // ---------- 情形 (b)：archiveSkipDelegation=false，委派会话也要归档 ----------
  const rootB = newRoot('b')
  const off = writeRuntimeConfig(rootB, { archive: { archiveSkipDelegation: false } })
  assert.equal(off.ok, true, `archiveSkipDelegation=false 落盘失败：${off.message || off.code}`)

  const hostB = makeHost({ depthOf: { 'sess-deleg-b': 2 } })
  apply(hostB.ctx, { root: rootB })
  await sleep(50)

  await step('(b) 委派会话（delegationDepth=2，skip=false）：照常归档', async () => {
    hostB.emit(EVT, { sessionId: 'sess-deleg-b', delegationDepth: 2 })
    const done = await waitFor(() => sessionRows(rootB, 'sess-deleg-b').length > 0)

    assert.equal(done, true, 'skip=false 时委派会话仍被丢弃（manifest 里没有 sess-deleg-b）')
    assert.deepEqual(hostB.reads.filter((id) => id === 'sess-deleg-b'), ['sess-deleg-b'], 'skip=false 时委派会话没有走归档流水线')
    assert.equal(
      hostB.logs.some((line) => line.includes('skip archive (delegation depth 2)')),
      false,
      'skip=false 却仍然走了「跳过归档」分支（开关反了）'
    )
    assert.ok(
      sessionFiles(rootB).size >= 1,
      'skip=false 归档了却没有 md 产物'
    )
  })

  await step('(b2) 委派深度来自 payload.session.delegationDepth 也认', async () => {
    const before = hostB.reads.length
    hostB.emit(EVT, { sessionId: 'sess-deleg-b2', session: { delegationDepth: 1 } })
    const done = await waitFor(() => hostB.reads.length > before)
    assert.equal(done, true, 'payload.session.delegationDepth 未被识别（skip=false 时应入队）')
  })

  hostA.dispose()
  hostB.dispose()
} catch (err) {
  failed.push({ name: 'setup', err })
  console.log(`  FAIL setup\n         ${err?.stack || err}`)
}

const total = passed + failed.length
console.log(`\n${passed}/${total} passed`)
if (failed.length) process.exitCode = 1

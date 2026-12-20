#!/usr/bin/env node
// 能力密度门槛（v3.11）：探针脚本 / 同族迭代件 / 碎片化不该进能力库。
// 背景：真实根 16 条能力 1.09MB，其中 `tmp names`（_tmp-names.mjs 457B）、`脚本集（3）`（_repro*）
// 这类探针占了多半字节，而每次会话都把它们整包注入 —— 密度门槛就是这条线的证据。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureLayout } from '../lib/fs.js'
import { DENSITY, groupDensity, isScratchScript, scriptFamily, selectDenseScripts } from '../lib/capability-extract.js'

const s = (file, bytes, extra = {}) => ({ origin: { path: file }, bytes, ...extra })
let pass = 0
const fails = []
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`PASS  ${name}`) } catch (e) { fails.push([name, e]); console.log(`FAIL  ${name}\n    ${e.message}`) }
}

await check('D-01 探针命名判为 scratch', async () => {
  for (const f of ['C:/w/_tmp-names.mjs', 'C:/w/_preview.mjs', 'C:/w/_repro.mjs', 'C:/w/scan2.ps1', 'C:/w/inspect4.py', 'C:/w/repair17.py', 'C:/w/tmp_tool.py']) {
    assert.equal(isScratchScript(s(f, 9_000)), true, f)
  }
  // 整体匹配才杀：带业务后缀的 inspect/check/dump 是干活的工具，不能误杀
  for (const f of ['C:/w/build_news.py', 'C:/w/inspect_doc.py', 'C:/w/check_printer.ps1', 'C:/w/net_diag.ps1', 'C:/w/dump_doc.ps1']) {
    assert.equal(isScratchScript(s(f, 9_000)), false, f)
  }
})

await check('D-02 小脚本判为 scratch，1024B 边界保留', async () => {
  assert.equal(isScratchScript(s('C:/w/tiny_helper.py', DENSITY.minScriptBytes - 1)), true)
  assert.equal(isScratchScript(s('C:/w/tiny_helper.py', DENSITY.minScriptBytes)), false)
})

await check('D-03 同族迭代件只留最大那份', async () => {
  assert.equal(scriptFamily('C:/w/fix_spacing-2.py'), scriptFamily('C:/w/fix_spacing.py'))
  // 裸数字不是副本戳：mod2/mod3 是并列模块，不能被折成同族
  assert.notEqual(scriptFamily('C:/w/mod2.mjs'), scriptFamily('C:/w/mod3.mjs'))
  const kept = selectDenseScripts([s('C:/w/fix_docx.py', 5_000), s('C:/w/fix_docx-2.py', 9_000), s('C:/w/fix_docx-3.py', 3_000)])
  assert.equal(kept.length, 1)
  assert.equal(kept[0].bytes, 9_000)
})

await check('D-04 一簇最多 6 个脚本且按字节降序', async () => {
  const list = Array.from({ length: 9 }, (_, i) => s(`C:/w/tool_${String.fromCharCode(97 + i)}.py`, 2_000 + i * 1_000))
  const kept = selectDenseScripts(list)
  assert.equal(kept.length, DENSITY.maxScriptsPerCapability)
  assert.deepEqual(kept.map((x) => x.bytes), [...kept.map((x) => x.bytes)].sort((a, b) => b - a))
})

await check('D-05 簇总字节低于下限不算能力', async () => {
  assert.equal(groupDensity([s('C:/w/a.py', 1_200)]).dense, false)
  // 2100 ≥ 2048（调用方负责先剔除 scratch；这里只验阈值判断本身）
  assert.equal(groupDensity([s('C:/w/a.py', 1_200), s('C:/w/b.py', 900)]).dense, true)
  assert.equal(groupDensity([]).dense, false)
})

await check('D-06 端到端：小探针会话不产能力，大脚本会话产 1 条', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-density-'))
  try {
    ensureLayout(tmp)
    const { digestSession } = await import('../lib/archive.js')
    const user = (seq, text) => ({ seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } })
    const ev = (seq, file, content) => ({ seq, type: 'tool/call', data: { name: 'write', turn: 1, step: 1, arguments: JSON.stringify({ file_path: file, content }) } })
    const small = [user(0, '帮我把这几个名字整理成临时表'), ev(1, 'C:/w/_tmp-names.mjs', 'console.log(1)\n'.repeat(40))]
    const r1 = await digestSession(tmp, 'sess-small', () => '密度小', { force: true, config: {}, state: null, ctx: null, reader: async () => ({ events: small }) })
    assert.equal(r1.capabilities.created, 0)

    const big = [user(0, '把新闻站抓下来整理成日报'), ev(1, 'C:/w/build_news.py', 'print("x")\n'.repeat(400))]
    const r2 = await digestSession(tmp, 'sess-big', () => '密度大', { force: true, config: {}, state: null, ctx: null, reader: async () => ({ events: big }) })
    assert.equal(r2.capabilities.created, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// v3.12：记录里不留正文（正文在 scripts/<name>，记录只留 storedAs/bytes/sha256），
// 但 readScript 仍要能读到正文——这两件事必须同时成立，否则要么磁盘翻倍、要么读不出脚本。
await check('D-07 能力记录不存 content，readScript 仍能从磁盘读到正文', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-density-'))
  try {
    ensureLayout(tmp)
    const { digestSession } = await import('../lib/archive.js')
    const { loadCapabilities, readScript } = await import('../lib/capability.js')
    const body = 'print("report")\n'.repeat(400)
    const events = [
      { seq: 0, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把新闻站抓下来整理成日报' }] } },
      { seq: 1, type: 'tool/call', data: { name: 'write', turn: 1, step: 1, arguments: JSON.stringify({ file_path: 'C:/w/build_news.py', content: body }) } }
    ]
    await digestSession(tmp, 'sess-d7', () => '记录瘦身', { force: true, config: {}, state: null, ctx: null, reader: async () => ({ events }) })
    const cap = loadCapabilities(tmp)[0]
    assert.ok(cap, '应产出一条能力')
    const dir = path.join(tmp, 'capabilities', cap.id)
    const vdir = fs.readdirSync(dir).filter((n) => /^v\d+$/.test(n)).sort().pop()
    const rec = JSON.parse(fs.readFileSync(path.join(dir, vdir, 'capability.json'), 'utf8'))
    for (const s of rec.scripts) {
      assert.equal(s.content, undefined, `记录里不该有正文：${s.name}`)
      assert.ok(s.storedAs && s.sha256, '定位字段与校验字段必须留下')
    }
    const read = readScript(tmp, cap.id, rec.scripts[0].name)
    assert.equal(read.ok, true)
    assert.equal(read.content.length > 0, true, 'readScript 必须从磁盘读到正文')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

console.log(`\ncapability-density: ${pass} passed`)
if (fails.length) {
  for (const [name, e] of fails) console.error(`\n${name}\n${e.stack}`)
  process.exit(1)
}

// dsh-memory-spark · 空闲结晶（v6.2 §A）
// 运行：node test/idle-digest.test.mjs
//
// 这一套守的是两件事：
//   ① 归档不再是唯一的结晶闸门——会话静默时先落一份 draft，长期活跃会话也能进记忆；
//   ② 严格去重——episode id 由 sessionId 派生，草稿 → 归档 → 回收站重读只会**覆盖同一行**，
//      能力只在终稿抽一次，知识抽取不追草稿（否则同一段会话会记两遍）。
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { digestSession, episodeId } from '../lib/archive.js'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import { resolveIdleDigestSettings, configPath } from '../lib/config.js'
import { searchMemories } from '../lib/router.js'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-idle-'))
ensureLayout(tmp)
const p = runtimePaths(tmp)
// 价值门控关掉：本套只测「结晶时机 + 去重」，门控本身有 value-gate.test.mjs
const OFF = { config: { archive: { valueGate: false } } }
const SID = 'sess-idle-1'
const ID = episodeId(SID)

const events = () => {
  const t = new Date().toISOString()
  return [
    {
      type: 'user/message', seq: 1, time: t,
      data: { role: 'user', content: [{ type: 'text', text: '帮我梳理记忆插件的空闲结晶方案，并给出取舍和推荐顺序' }] }
    },
    {
      type: 'assistant/message', seq: 2, time: t,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '三个方案：空闲结晶、分段 checkpoint、行为层实时记忆；推荐先 C 后 A。' }] } }
    }
  ]
}
const sq = { readSession: async (id) => ({ session: { id, cwd: 'C:/w' }, events: events() }) }
const rowsOf = (file) => readJsonl(file).filter((r) => r && r.sessionId === SID)

// ---------- 1. 空闲结晶：落草稿 ----------
const d1 = await digestSession(tmp, SID, sq, { ...OFF, source: 'idle' })
await check('1a 草稿不 skipped，且 partial=true', () => {
  assert.equal(d1.skipped, undefined, String(d1.reason))
  assert.equal(d1.partial, true)
})
await check('1b episode 标 draft / partial，id 仍由 sessionId 派生', () => {
  assert.equal(d1.episode.id, ID)
  assert.equal(d1.episode.status, 'draft')
  assert.equal(d1.episode.partial, true)
  assert.ok(d1.episode.tags.includes('draft'), JSON.stringify(d1.episode.tags))
})
await check('1c 草稿不抽能力（能力库零写入）', () => {
  assert.equal(d1.capabilities.created, 0)
  assert.equal(d1.capabilities.bumped, 0)
  assert.deepEqual(d1.capabilities.ids, [])
})
await check('1d manifest / index 各 1 行', () => {
  assert.equal(rowsOf(p.manifestFile).length, 1)
  assert.equal(rowsOf(p.indexFile).length, 1)
})

// ---------- 2. 第二段静默：覆盖同一行，不新增 ----------
const d2 = await digestSession(tmp, SID, sq, { ...OFF, source: 'idle' })
await check('2a 再跑一次 idle 不是 already-archived，而是刷新草稿', () => {
  assert.equal(d2.skipped, undefined, String(d2.reason))
  assert.equal(d2.episode.id, ID)
  assert.equal(d2.episode.status, 'draft')
})
await check('2b 仍然只有 1 行（没有重复记忆）', () => {
  assert.equal(rowsOf(p.manifestFile).length, 1)
  assert.equal(rowsOf(p.indexFile).length, 1)
})
await check('2c 会话 md 只有 1 个文件', () => {
  const mds = fs.readdirSync(p.sessionsDir).filter((f) => f.endsWith('.md'))
  assert.equal(mds.length, 1, JSON.stringify(mds))
})

// ---------- 3. 召回：草稿默认不注入，显式搜索可见 ----------
const q = '空闲结晶方案'
const injected = searchMemories(tmp, q, { trackReuse: false })
const searched = searchMemories(tmp, q, { trackReuse: false, includeDrafts: true })
await check('3a 自动注入路径看不到草稿', () => {
  assert.equal(injected.hits.filter((h) => h.kind === 'ep').length, 0)
})
await check('3b memory_search / UI 路径（includeDrafts）能看到草稿', () => {
  assert.ok(searched.hits.some((h) => h.id === ID), JSON.stringify(searched.hits.map((h) => h.id)))
})

// ---------- 4. 归档：草稿原地升级为终稿 ----------
const final1 = await digestSession(tmp, SID, sq, { ...OFF, source: 'archive' })
await check('4a 归档不再被 already-archived 挡住（草稿可升级）', () => {
  assert.equal(final1.skipped, undefined, String(final1.reason))
  assert.equal(final1.partial, false)
  assert.equal(final1.episode.status, 'final')
  assert.equal(final1.episode.partial, undefined)
})
await check('4b 升级后仍只有 1 行、md 仍 1 个（同一 id 覆盖）', () => {
  assert.equal(rowsOf(p.manifestFile).length, 1)
  assert.equal(rowsOf(p.indexFile).length, 1)
  assert.equal(fs.readdirSync(p.sessionsDir).filter((f) => f.endsWith('.md')).length, 1)
})
await check('4c createdAt 保留首次草稿时间（不因升级漂移）', () => {
  assert.equal(final1.episode.createdAt, d1.episode.createdAt)
})
await check('4d 终稿开始注入', () => {
  const again = searchMemories(tmp, q, { trackReuse: false })
  assert.ok(again.hits.some((h) => h.id === ID))
})

// ---------- 5. 终稿之后：任何来源都不再重记 ----------
const again = await digestSession(tmp, SID, sq, { ...OFF, source: 'archive' })
const viaTrash = await digestSession(tmp, SID, sq, { ...OFF, source: 'trash', trashEntryId: 't1' })
const idleAfter = await digestSession(tmp, SID, sq, { ...OFF, source: 'idle' })
await check('5a 重复归档 → already-archived', () => assert.equal(again.reason, 'already-archived'))
await check('5b 回收站重读终稿 → 跳过（不再记一遍）', () => assert.equal(viaTrash.reason, 'already-archived'))
await check('5c 终稿后再空闲结晶 → 同样跳过', () => assert.equal(idleAfter.reason, 'already-archived'))
await check('5d 全过程 manifest / index 始终 1 行', () => {
  assert.equal(rowsOf(p.manifestFile).length, 1)
  assert.equal(rowsOf(p.indexFile).length, 1)
})

// ---------- 6. 设置闸：默认开、可关、越界 clamp ----------
await check('6a 默认 15 分钟、开启', () => {
  const s = resolveIdleDigestSettings(tmp, {})
  assert.deepEqual(s, { enabled: true, idleMinutes: 15 })
})
await check('6b config.json 覆盖 + 越界 clamp（1→5，300→240）', () => {
  // 直接写 config.json：idle 两键不走 POST /config 白名单（那是回收站七键的地盘）
  const put = (archive) => fs.writeFileSync(configPath(tmp), JSON.stringify({ enabled: true, archive }), 'utf8')
  put({ idleMinutes: 30 })
  assert.equal(resolveIdleDigestSettings(tmp, {}).idleMinutes, 30)
  put({ idleMinutes: 1 })
  assert.equal(resolveIdleDigestSettings(tmp, {}).idleMinutes, 5)
  put({ idleMinutes: 300 })
  assert.equal(resolveIdleDigestSettings(tmp, {}).idleMinutes, 240)
})
await check('6c idleDigest:false 关闭', () => {
  fs.writeFileSync(configPath(tmp), JSON.stringify({ enabled: true, archive: { idleDigest: false } }), 'utf8')
  assert.equal(resolveIdleDigestSettings(tmp, {}).enabled, false)
})

// ---------- 汇总 ----------
const failed = results.filter((r) => r[0] === 'FAIL')
for (const [status, name, detail] of results) {
  if (status === 'FAIL') console.log(`FAIL  ${name}\n      ${detail}`)
}
console.log(`\n空闲结晶：${passed}/${results.length} 通过${failed.length ? `（${failed.length} 失败）` : ''}`)
process.exit(failed.length ? 1 : 0)

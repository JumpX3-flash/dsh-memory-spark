// dsh-memory-spark t31 / F10 版本卫生自测：内容等价去重 + revertsTo + 版本上限 + 同锁重读
// 运行：node test/knowledge-version-hygiene.test.mjs（Windows 下用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import {
  upsertKnowledge, loadKnowledgeHead, listVersions, knowledgePath, versionFile, headFile,
  writeKnowledgeVersion, contentDigest, canonicalContent, findEquivalentVersion, pruneKnowledgeVersions,
  readKnowledge, listArchivedVersions, restoreKnowledgeVersion, rollbackKnowledge
} from '../lib/knowledge.js'
import { configPath, resolveKnowledgeMaxVersions, writeRuntimeConfig } from '../lib/config.js'

const results = []
let passed = 0
let assertions = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}
function ok(cond, msg) { assertions++; assert.ok(cond, msg) }
function eq(a, b, msg) { assertions++; assert.equal(a, b, msg) }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-kn-ver-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function base(over = {}) {
  return {
    domain: '金融', domainAliases: ['股市'],
    problemClass: '股指方向预测', problemClassAliases: ['复盘'],
    title: '股指次日方向预测', intent: '预测下一交易日方向',
    triggers: ['预测走势', '股市'],
    method: { summary: '取三源事实→情绪打分→加权→输出方向', steps: [{ action: '抓新闻', tool: 'web' }], whenToUse: '预测方向' },
    parameters: [
      { key: 'news', label: '新闻情绪', direction: 'up', weight: 0.5, min: 0.1, max: 0.9 },
      { key: 'mood', label: '市场情绪', direction: 'up', weight: 0.5, min: 0.1, max: 0.9 }
    ],
    normalized: true, evidence: [{ sessionId: 's1', kind: 'task' }],
    ...over
  }
}
const auditRows = (root, id) => readJsonl(runtimePaths(root).knAuditFile).filter((a) => a && a.id === id)
const archivedDir = (root, id) => path.join(knowledgePath(root, id), 'versions', '.archived-versions')
function allVersionFiles(root, id) {
  const dir = path.join(knowledgePath(root, id), 'versions')
  const out = { live: [], archived: [] }
  try {
    for (const n of fs.readdirSync(dir)) if (/^v\d+\.json$/.test(n)) out.live.push(n)
  } catch { /* ignore */ }
  try {
    for (const n of fs.readdirSync(archivedDir(root, id))) if (/^v\d+.*\.json$/.test(n)) out.archived.push(n)
  } catch { /* ignore */ }
  return out
}

// ---------------------------------------------------------------------------
// A1 内容等价 → unchanged，且磁盘零写入
// ---------------------------------------------------------------------------
await test('A1 同一 body 连写两次：第二次 unchanged / 版本不动 / 磁盘零写入 / 审计不追加', async () => {
  const root = newRoot('a1')
  const first = upsertKnowledge(root, base())
  eq(first.ok, true, 'first ok')
  eq(first.version, 1, 'first version=1')
  const headBefore = fs.readFileSync(headFile(root, first.id), 'utf8')
  const mtimeBefore = fs.statSync(headFile(root, first.id)).mtimeMs
  const auditBefore = auditRows(root, first.id).length
  const filesBefore = allVersionFiles(root, first.id).live.length
  await sleep(25)
  const second = upsertKnowledge(root, base())
  eq(second.ok, true, 'second ok')
  eq(second.unchanged, true, 'second unchanged')
  eq(second.version, 1, 'unchanged 报头版本 v1')
  eq(loadKnowledgeHead(root, first.id).version, 1, 'head 仍是 v1')
  eq(fs.readFileSync(headFile(root, first.id), 'utf8'), headBefore, 'head 字节未变')
  eq(fs.statSync(headFile(root, first.id)).mtimeMs, mtimeBefore, 'head mtime 未变')
  eq(auditRows(root, first.id).length, auditBefore, '审计未追加')
  eq(allVersionFiles(root, first.id).live.length, filesBefore, 'versions 文件数未变')
})

// ---------------------------------------------------------------------------
// A2 内容有变 → 照常升版
// ---------------------------------------------------------------------------
await test('A2 改 title 之后仍升版（去重不等于禁止升版）', async () => {
  const root = newRoot('a2')
  const a = upsertKnowledge(root, base())
  const b = upsertKnowledge(root, base({ title: '股指方向预测（改）' }))
  ok(!b.unchanged, '有内容差异不得报 unchanged')
  eq(b.version, 2, '第二次 version=2')
  eq(loadKnowledgeHead(root, a.id).title, '股指方向预测（改）', 'head 采用新内容')
  eq(listVersions(root, a.id).join(','), '1,2', 'versions 1,2 都在')
})

// ---------------------------------------------------------------------------
// A3 回到历史版本 → revertsTo
// ---------------------------------------------------------------------------
await test('A3 写回历史内容：新版本带 revertsTo，审计行可查', async () => {
  const root = newRoot('a3')
  const a = upsertKnowledge(root, base())
  const b = upsertKnowledge(root, base({ title: '改过的标题' }))
  eq(b.version, 2, 'v2')
  const c = upsertKnowledge(root, base())   // 回到 v1 内容
  eq(c.ok, true, 'revert ok')
  ok(!c.unchanged, '回退不是 unchanged（此刻头是 v2）')
  eq(c.version, 3, '回退生成 v3')
  eq(c.revertsTo, 1, '返回值带 revertsTo=1')
  const row = auditRows(root, a.id).find((r) => r.to === 3)
  ok(row, 'v3 审计行存在')
  eq(Number(row.revertsTo), 1, '审计行 revertsTo=1')
})

// ---------------------------------------------------------------------------
// A4 版本上限：只归档不删盘，v1 与 head 不被剪
// ---------------------------------------------------------------------------
await test('A4 版本上限（config=4）：写入路径自动归档、磁盘不丢、审计带 prunedVersions', async () => {
  const root = newRoot('a4')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 4 }), 'utf8')
  const a = upsertKnowledge(root, base())
  for (let i = 1; i <= 6; i++) {
    const r = upsertKnowledge(root, base({ title: '标题-' + i }))
    eq(r.ok, true, 'upsert ' + i + ' ok')
  }
  eq(loadKnowledgeHead(root, a.id).version, 7, 'head=v7')
  const after = allVersionFiles(root, a.id)
  eq(after.live.length + after.archived.length, 7, '版本总数守恒（只移动不删除）')
  ok(after.archived.length >= 2, '写入路径自动把超出部分归档')
  // t33（F11-R2）：口径锁定为「精确 keep」——窗口取最后 keep-1 个再并 v1，故 live 恰为 4
  eq(after.live.length, 4, 'live 恰为 keep=4（v1 + 最新 3）')
  ok(after.live.includes('v1.json'), 'v1 永不剪')
  ok(after.live.includes('v7.json'), 'head v7 永不剪')
  const row = auditRows(root, a.id).find((r) => Array.isArray(r.prunedVersions) && r.prunedVersions.length)
  ok(row, '审计行带 prunedVersions')
  ok(row.prunedVersions.every((v) => after.archived.some((n) => n.startsWith('v' + v))), 'prunedVersions 与归档目录一致')
  // 重跑幂等：再次直接调 prune 不会重复复制/丢版本
  const before = allVersionFiles(root, a.id)
  pruneKnowledgeVersions(root, a.id, { keep: 4 })
  const twice = allVersionFiles(root, a.id)
  eq(twice.live.length, before.live.length, '二次 prune 不再动 live')
  eq(twice.archived.length, before.archived.length, '二次 prune 不重复归档')
})

// ---------------------------------------------------------------------------
// A5 上限来自 config.json 顶层 knowledgeMaxVersions；非法值回落默认并留痕
// ---------------------------------------------------------------------------
await test('A5 knowledgeMaxVersions：config.json 覆盖默认 / 非法值回落 50 / API 拒写非数字', async () => {
  const root = newRoot('a5')
  eq(resolveKnowledgeMaxVersions(root), 50, '默认 50')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 4 }), 'utf8')
  eq(resolveKnowledgeMaxVersions(root), 4, 'config.json 覆盖为 4')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 2 }), 'utf8')
  // t35（F11-R2）：越界不再回落默认，改成夹紧——写 2 的人要的是「少留几版」，回落到 50 等于上限不存在
  eq(resolveKnowledgeMaxVersions(root), 3, '文件里写 2（低于下界）→ 夹紧到 3，不回落默认')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 99999 }), 'utf8')
  eq(resolveKnowledgeMaxVersions(root), 5000, '文件里写 99999 → 夹紧到上界 5000')
  // 垃圾值（非数字）仍回落默认：这类不是「越界意图」，是坏数据
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 'abc' }), 'utf8')
  eq(resolveKnowledgeMaxVersions(root), 50, '文件里写 "abc" → 回落默认 50')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: null }), 'utf8')
  eq(resolveKnowledgeMaxVersions(root), 50, '文件里写 null → 回落默认 50')
  const bad = writeRuntimeConfig(root, { knowledgeMaxVersions: 'abc' })
  eq(bad.ok, false, '非数字写入被拒')
  eq(bad.code, 'E_BAD_REQUEST', 'E_BAD_REQUEST')
  const clamped = writeRuntimeConfig(root, { knowledgeMaxVersions: 99999 })
  eq(clamped.ok, true, '越界数字写入成功但夹紧')
  eq(JSON.parse(fs.readFileSync(configPath(root), 'utf8')).knowledgeMaxVersions, 5000, '夹到上界 5000')

  // t37（F11R3-R1）：null/''/true 曾经被 Number() 放行并夹到最小 keep=3 ——
  // 「恢复默认」反而触发最激进归档。现在 null/undefined = 恢复默认（删键），其余非 number 一律拒绝。
  const reset = writeRuntimeConfig(root, { knowledgeMaxVersions: null })
  eq(reset.ok, true, 'null 写入 ok（表示恢复默认）')
  eq('knowledgeMaxVersions' in JSON.parse(fs.readFileSync(configPath(root), 'utf8')), false, 'null → 删键，不落盘')
  eq(resolveKnowledgeMaxVersions(root), 50, 'null 之后回落默认 50')
  for (const badValue of ['', true, false]) {
    const r = writeRuntimeConfig(root, { knowledgeMaxVersions: badValue })
    eq(r.ok, false, `${JSON.stringify(badValue)} 被拒`)
    eq(r.code, 'E_BAD_REQUEST', `${JSON.stringify(badValue)} → E_BAD_REQUEST`)
  }
  const small = writeRuntimeConfig(root, { knowledgeMaxVersions: 2 })
  eq(small.ok, true, '下界内的越界数字写入成功')
  eq(JSON.parse(fs.readFileSync(configPath(root), 'utf8')).knowledgeMaxVersions, 3, '夹到 3（不是回落 50）')
})

// ---------------------------------------------------------------------------
// A6 同锁重读：本地快照过期不得覆盖（renumbered）
// ---------------------------------------------------------------------------
await test('A6 过期快照写入：按磁盘真实头上调版本号，不覆盖、不跳号', async () => {
  const root = newRoot('a6')
  const a = upsertKnowledge(root, base())
  upsertKnowledge(root, base({ title: 'b2' }))
  upsertKnowledge(root, base({ title: 'b3' }))
  // 现场：磁盘已到 v3。写方 A 拿着"以为自己是 v4"的快照去写，写方 B 先把 v5 提交了
  const staleRec = { ...loadKnowledgeHead(root, a.id), version: 4, parentVersion: 3, title: '我的过期内容' }
  upsertKnowledge(root, base({ title: 'b4' }))
  const head4 = loadKnowledgeHead(root, a.id)
  eq(head4.version, 4, 'v4 已落盘')
  const v5 = { ...head4, version: 5, parentVersion: 4, title: '别人的 v5' }
  const w = writeKnowledgeVersion(root, v5, { action: 'manual' })
  eq(w.ok, true, 'v5 写入 ok')
  const r = writeKnowledgeVersion(root, staleRec, { action: 'manual', skipEquivalence: true })
  eq(r.ok, true, '过期写入 ok')
  eq(r.version, 6, '被上调到 v6（而非覆盖 v5）')
  eq(r.renumbered, true, '带 renumbered 标记')
  eq(loadKnowledgeHead(root, a.id).version, 6, 'head=v6')
  eq(loadKnowledgeHead(root, a.id).title, '我的过期内容', '最终 head = 后提交者')
  const live = allVersionFiles(root, a.id).live
  ok(live.includes('v5.json') && live.includes('v6.json'), 'v5/v6 两份内容都在（无覆盖丢失）')
  eq(listVersions(root, a.id).join(','), '1,2,3,4,5,6', '版本号连续无跳号')
})

// ---------------------------------------------------------------------------
// A7 写锁被占 → E_BUSY（不静默丢）
// ---------------------------------------------------------------------------
await test('A7 写锁被占：upsert 返回 E_BUSY；释放后可写', async () => {
  const root = newRoot('a7')
  const a = upsertKnowledge(root, base())
  const lock = path.join(knowledgePath(root, a.id), '.write.lock')
  fs.writeFileSync(lock, 'busy', 'utf8')
  const busy = upsertKnowledge(root, base({ title: '抢锁' }))
  eq(busy.ok, false, '被锁时失败')
  eq(busy.error, 'E_BUSY', 'E_BUSY')
  fs.rmSync(lock, { force: true })
  const after = upsertKnowledge(root, base({ title: '抢锁' }))
  eq(after.ok, true, '释放后成功')
})

// ---------------------------------------------------------------------------
// A8 规范化哈希本身：易变字段不参与，语义字段参与
// ---------------------------------------------------------------------------
await test('A8 canonicalContent/contentDigest：剥掉 version/updatedAt/嵌套 updatedAt，保留语义', async () => {
  const root = newRoot('a8')
  const a = upsertKnowledge(root, base())
  const head = loadKnowledgeHead(root, a.id)
  const mutated = {
    ...head,
    version: 99, updatedAt: '2099-01-01T00:00:00.000Z', createdAt: '2099-01-01T00:00:00.000Z',
    parameters: head.parameters.map((p) => ({ ...p, updatedAt: '2099-01-01T00:00:00.000Z' })),
    generator: { ...(head.generator || {}), at: '2099-01-01T00:00:00.000Z' }
  }
  eq(contentDigest(mutated), contentDigest(head), '只有易变字段不同 → 摘要相同')
  const changed = { ...head, title: '语义变了' }
  ok(contentDigest(changed) !== contentDigest(head), '语义字段变化 → 摘要不同')
  const eqv = findEquivalentVersion(root, a.id, mutated)
  eq(eqv?.kind, 'head', 'findEquivalentVersion 认出等价头')
  eq(canonicalContent({ ...head, reviews: undefined }).reviews, undefined, 'canonicalContent 不改其它字段')
})

// ---------------------------------------------------------------------------
// A9 交替 120 写（t33 / F11-R1 回归）：保护集不随写入膨胀
//   旧实现 auditRevertsTargets() 全量收集历史 revertsTo 目标 → 120 写后 120 live / 0 archived（上限永不触发）。
// ---------------------------------------------------------------------------
await test('A9 交替 120 写：live === keep、archived > 0、总数守恒、v1 与 head 在位', async () => {
  const root = newRoot('a9')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 4 }), 'utf8')
  const bodyA = base({ title: '体A' })
  const bodyB = base({ title: '体B' })
  const a = upsertKnowledge(root, bodyA)
  const reports = []
  for (let i = 1; i <= 120; i++) {
    const r = upsertKnowledge(root, i % 2 ? bodyB : bodyA)
    eq(r.ok, true, '交替写 ' + i + ' ok')
    if (r.pruning) reports.push(r.pruning)
  }
  eq(loadKnowledgeHead(root, a.id).version, 121, '交替写必然升版：head=v121')
  const after = allVersionFiles(root, a.id)
  // t35（F11-R1 定稿）：live === keep 严格等式——不给任何版本（含 revertsTo 目标）开后门
  eq(after.live.length, 4, `live === keep=4（实际 ${after.live.length}；旧实现会是 121）`)
  ok(after.archived.length > 0, 'archived > 0（上限真的触发了）')
  eq(after.live.length + after.archived.length, 121, '总版本数守恒（只移动不删除）')
  ok(after.live.includes('v1.json'), 'v1 仍在位')
  ok(after.live.includes('v121.json'), 'head v121 仍在位')
  const rows = auditRows(root, a.id).filter((r) => Array.isArray(r.prunedVersions) && r.prunedVersions.length)
  ok(rows.length > 0, '审计行带 prunedVersions')
  const archivedNames = new Set(after.archived.map((n) => 'v' + String(n).replace(/^v/, '').replace(/\.json$/, '').replace(/-.*$/, '')))
  const prunedAll = rows.flatMap((r) => r.prunedVersions.map(Number))
  ok(prunedAll.length > 0, 'prunedVersions 非空（可对账）')
  ok(prunedAll.every((v) => archivedNames.has('v' + v)), 'prunedVersions 每一行都能在归档目录里找到')

  // 返回值带上 protectedCount / protectedReasons，供 /state 回答「为什么没剪」
  ok(reports.length > 0, '写入路径返回 pruning 报告')
  const last = reports[reports.length - 1]
  eq(last.limit, 4, 'pruning.limit=4')
  ok(last.protectedCount >= 2, 'protectedCount ≥ 2（v1 + head 至少两个）')
  ok(last.protectedReasons.some((x) => x.why === 'v1'), 'protectedReasons 标出 v1')
  ok(last.protectedReasons.some((x) => x.why === 'head'), 'protectedReasons 标出 head')
  ok(!reports.some((p) => p.protectedReasons.some((x) => x.why === 'revertsTo')), '不再有 revertsTo 豁免（保护集不因回退膨胀）')
  const rep = pruneKnowledgeVersions(root, a.id, { keep: 4 })
  ok(Array.isArray(rep.archived), 'prune 返回 { archived: [] }')
  eq(rep.limit, 4, 'prune limit=4')
  eq(rep.live, allVersionFiles(root, a.id).live.length, 'rep.live 与磁盘一致')
})

// ---------------------------------------------------------------------------
// A11 写回窗口外老版本（t35 / F11-R1 定稿）：live 仍严格 === keep，revertsTo 照记进审计
//   这是「保护 revertsTo 目标」被取消的直接回归：回退不给上限开后门。
// ---------------------------------------------------------------------------
await test('A11 写回窗口外的老版本：live === keep、archived 增 1、revertsTo 仍记在审计里', async () => {
  const root = newRoot('a11')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 3 }), 'utf8')
  const bodies = [base({ title: '体1' }), base({ title: '体2' }), base({ title: '体3' }), base({ title: '体4' })]
  const a = upsertKnowledge(root, bodies[0])
  for (let i = 1; i < 4; i++) eq(upsertKnowledge(root, bodies[i]).ok, true, `写 v${i + 1} ok`)
  const before = allVersionFiles(root, a.id)
  eq(before.live.length, 3, 'live === keep=3')
  ok(before.archived.includes('v2.json'), 'v2 已出窗口被归档')

  // 写回已归档的 v2 内容：新版本 v5、revertsTo=2，但 live 不许因回退变成 4
  const back = upsertKnowledge(root, bodies[1])
  eq(back.ok, true, '写回老版本 ok')
  eq(back.version, 5, '作为新版本 v5 写回（不是覆盖）')
  eq(back.revertsTo, 2, 'revertsTo=2（归档里的历史也能认出等价）')
  const after = allVersionFiles(root, a.id)
  eq(after.live.length, 3, '写回窗口外老版本后 live 仍严格 === keep=3')
  eq(after.archived.length, before.archived.length + 1, 'archived 增 1（v3 出窗口）')
  ok(after.archived.includes('v2.json'), 'v2 仍在归档里（只移动不删除）')
  const row = auditRows(root, a.id).at(-1)
  eq(Number(row.revertsTo), 2, '审计行记 revertsTo=2')
  eq(Number(row.to), 5, '审计行 to=5')
  ok(!(row.prunedVersions || []).map(Number).includes(2), '本次 revertsTo 目标没有被豁免（v2 没被特殊保护）')
})

// ---------------------------------------------------------------------------
// A12 归档可检索（t35 / F11-R3）：listArchivedVersions + restoreKnowledgeVersion + readKnowledge 回退
// ---------------------------------------------------------------------------
await test('A12 归档找回：列清单 / 按归档号读回成新版本 / 不删归档文件', async () => {
  const root = newRoot('a12')
  fs.writeFileSync(configPath(root), JSON.stringify({ knowledgeMaxVersions: 3 }), 'utf8')
  const bodies = [base({ title: '体1' }), base({ title: '体2' }), base({ title: '体3' }), base({ title: '体4' }), base({ title: '体5' })]
  const a = upsertKnowledge(root, bodies[0])
  for (let i = 1; i < 5; i++) upsertKnowledge(root, bodies[i])
  const list = listArchivedVersions(root, a.id)
  ok(list.length >= 1, `归档清单非空（${list.length}）`)
  ok(list.every((x) => Number.isInteger(x.version) && x.bytes > 0 && typeof x.at === 'string'), '每项都有 version/bytes/at')
  ok(list.map((x) => x.version).join(',').split(',').every((n, i, arr) => i === 0 || Number(n) >= Number(arr[i - 1])), '按版本号升序')
  const target = list[0].version
  const archivedBefore = list.length

  // readKnowledge 对已归档的版本号也能读到（不报「未找到版本」）
  const rd = readKnowledge(root, a.id, target)
  eq(rd.ok, true, 'readKnowledge 能读归档版本')
  eq(rd.archived, true, '带 archived 标记')

  const headBefore = loadKnowledgeHead(root, a.id)
  const res = restoreKnowledgeVersion(root, a.id, target, { reason: 't35 A12' })
  eq(res.ok, true, 'restore ok')
  eq(res.version, Number(headBefore.version) + 1, '读回成新版本（head+1）')
  eq(res.restoredFrom, target, '返回值带 restoredFrom')
  const restored = loadKnowledgeHead(root, a.id)
  eq(restored.title, bodies[target - 1].title, 'head 内容 = 归档版本内容')
  const row = auditRows(root, a.id).at(-1)
  eq(row.action, 'restore', '审计 action=restore')
  eq(Number(row.restoredFrom), target, '审计记 restoredFrom')
  eq(listArchivedVersions(root, a.id).length >= archivedBefore, true, '归档文件没被删（只读回，不搬迁）')
  eq(restoreKnowledgeVersion(root, a.id, 999).error, 'E_NOT_FOUND', '不存在的归档号 → E_NOT_FOUND')
})

// ---------------------------------------------------------------------------
// A10 权重冲突显式化（t33 / F11-R3②）：以最新为准 + 审计 diff，不再靠版本堆积表达
// ---------------------------------------------------------------------------
await test('A10 权重变化：审计行 diff 记 latest-wins 的 before/after', async () => {
  const root = newRoot('a10')
  const a = upsertKnowledge(root, base())
  const heavy = base({
    parameters: [
      { key: 'news', label: '新闻情绪', direction: 'up', weight: 0.4, min: 0.1, max: 0.9 },
      { key: 'mood', label: '市场情绪', direction: 'up', weight: 0.6, min: 0.1, max: 0.9 }
    ]
  })
  const b = upsertKnowledge(root, heavy)
  eq(b.ok, true, '权重变化写入 ok')
  eq(b.version, 2, '权重变化照常升版（不是 unchanged）')
  const row = auditRows(root, a.id).find((r) => r.to === 2)
  ok(row, 'v2 审计行存在')
  eq(row.diff?.policy, 'latest-wins', '审计 diff 标 latest-wins')
  ok(row.diff?.weights?.news, '审计 diff 记下 news 的 before/after')
  ok(Number(row.diff.weights.news.before) !== Number(row.diff.weights.news.after), 'before ≠ after')
  // 完全同权重再写 → unchanged，不产生新版本（口径回归 A1）
  const again = upsertKnowledge(root, heavy)
  eq(again.unchanged, true, '同权重同内容 → unchanged')
})

// ---------------------------------------------------------------------------
// A13 P0-2 证据链字段保真：quote/offset/confidence 在升版、版本文件、rollback 后都原样保留；
//     旧条目（无 quote、无 confidence）零迁移照常读/照常升版。
// ---------------------------------------------------------------------------
await test('A13 证据链字段版本化保真：升版/版本文件/rollback 都不丢 quote+offset+confidence；旧条目零迁移', async () => {
  const root = newRoot('a13')
  const QUOTE = '政策面偏暖时以多头为主'
  const a = upsertKnowledge(root, base({
    evidence: [{ sessionId: 's1', kind: 'user', quote: `  ${QUOTE}  `, offset: 12, ts: '2026-12-01T00:00:00.000Z' }],
    confidence: 0.83
  }))
  eq(a.ok, true, '首写 ok')
  const v1 = loadKnowledgeHead(root, a.id)
  eq(v1.evidence[0].quote, QUOTE, 'quote 落盘前规整首尾空白')
  eq(v1.evidence[0].offset, 12, 'offset 落盘')
  eq(v1.confidence, 0.83, 'confidence 落盘')

  // 升版且不动证据：partial 重建不得把 quote/offset 洗掉
  const b = upsertKnowledge(root, { id: a.id, title: '改过的标题' })
  eq(b.version, 2, '升到 v2')
  const v2 = loadKnowledgeHead(root, a.id)
  eq(v2.title, '改过的标题', 'v2 内容生效')
  eq(v2.evidence[0].quote, QUOTE, '升版后 quote 不丢')
  eq(v2.evidence[0].offset, 12, '升版后 offset 不丢')
  eq(v2.confidence, 0.83, '未显式改 confidence 时沿用旧值')

  // 版本文件（rollback 的数据源）也带这两个字段
  const v1file = JSON.parse(fs.readFileSync(versionFile(root, a.id, 1), 'utf8'))
  eq(v1file.evidence[0].quote, QUOTE, 'v1 版本文件带 quote')
  eq(v1file.evidence[0].offset, 12, 'v1 版本文件带 offset')
  eq(v1file.confidence, 0.83, 'v1 版本文件带 confidence')

  // rollback 回 v1：base 展开 + 重校验，两个字段必须活下来
  const rb = rollbackKnowledge(root, { id: a.id, toVersion: 1, reason: 'A13 证据保真' })
  eq(rb.ok, true, 'rollback ok')
  const v3 = loadKnowledgeHead(root, a.id)
  eq(v3.evidence[0].quote, QUOTE, 'rollback 后 quote 仍在')
  eq(v3.evidence[0].offset, 12, 'rollback 后 offset 仍在')
  eq(v3.confidence, 0.83, 'rollback 后 confidence 仍在')

  // 旧条目零迁移：只有 episodeId/kind/note、无 confidence 的历史证据，读得出来、也还能升版
  const legacyWrite = upsertKnowledge(root, base({
    problemClass: '旧类无证据',
    evidence: [{ sessionId: 's9', kind: 'task', note: '抽自归档' }]
  }))
  eq(legacyWrite.ok, true, '旧式证据照常写入（校验不因缺 quote 拒绝）')
  const legacy = loadKnowledgeHead(root, legacyWrite.id)
  eq(legacy.evidence[0].quote, undefined, '旧条目没有 quote 也照常读')
  eq(legacy.evidence[0].note, '抽自归档', 'note 保留')
  ok(legacy.confidence == null, `旧条目无 confidence 照常（${legacy.confidence}）`)
  const legacyUp = upsertKnowledge(root, { id: legacyWrite.id, title: '旧条目标题改' })
  eq(legacyUp.version, 2, '旧条目照常升版')
  eq(loadKnowledgeHead(root, legacyWrite.id).evidence[0].note, '抽自归档', '升版后 note 仍在')
})

for (const [status, name, err] of results) {
  console.log(`${status}  ${name}${err ? `  — ${err}` : ''}`)
}
if (results.some(([s]) => s === 'FAIL')) process.exitCode = 1
console.log(`\nknowledge-version-hygiene: ${passed}/${results.length} passed, ${assertions} assertions`)

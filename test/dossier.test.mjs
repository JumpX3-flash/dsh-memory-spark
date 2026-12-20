// dsh-memory-spark v7 记忆卷宗（lib/dossier.js + router 折叠 + archive 写时整理 hook）自测
// 运行：node test/dossier.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout, runtimePaths, writeJsonlAtomic, readJsonl, writeJsonAtomic, readJson } from '../lib/fs.js'
import {
  DOSSIER_PREFIX, DOSSIER_DEFAULTS, dossierPath, dossierMetaPath,
  buildDossiersFromEpisodes, episodesFingerprint,
  rebuildDossiers, loadDossiers, ensureDossiers, readDossier, dossierSummary
} from '../lib/dossier.js'
import { searchMemories, readMemory, collapseByDossier } from '../lib/router.js'
import { rebuildFromManifest } from '../lib/archive.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.stack || err)]) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-dossier-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

// ---------- 夹具：两类可聚类主题（共享核心词）+ 一个不足 minMembers 的小主题 + 无关填充 ----------
const T0 = '2026-12-10T00:00:00.000Z'
const UNIQ_A = ['甲乙丙丁戊', '己庚辛壬癸', '子丑寅卯辰', '巳午未申酉']
function mkA(i) {
  const id = `ep-aaaaaaa${i}`
  return {
    id, sessionId: `s-${id}`, status: 'final', scope: 'global',
    title: `记忆插件 界面统计 优化 卷宗 ${UNIQ_A[i]}`,
    summary: `记忆插件界面统计优化缓存卷宗整理经验 ${UNIQ_A[i]} 结论：界面统计优化可行`,
    triggers: ['记忆插件', '界面统计', '统计优化', '优化缓存', '缓存卷宗', '插件优化'],
    tags: ['archived', 'memory'], domains: ['memory'], pinned: false,
    archivedAt: T0, updatedAt: T0, createdAt: T0, contentHash: `hash-a-${i}`
  }
}
const UNIQ_B = ['金木水火土', '土金木水火', '水火土金木', '木水火土金']
function mkB(i) {
  const id = `ep-bbbbbbb${i}`
  return {
    id, sessionId: `s-${id}`, status: 'final', scope: 'global',
    title: `激光打印机 驱动安装 耗材更换 ${UNIQ_B[i]}`,
    summary: `激光打印机驱动安装耗材更换硒鼓墨粉排障步骤 ${UNIQ_B[i]}`,
    triggers: ['激光打印机', '驱动安装', '耗材更换', '硒鼓墨粉', '排障步骤'],
    tags: ['archived', 'ops'], domains: ['ops'], pinned: false,
    archivedAt: T0, updatedAt: T0, createdAt: T0, contentHash: `hash-b-${i}`
  }
}
function mkC(i) {
  const id = `ep-ccccccc${i}`
  return {
    id, sessionId: `s-${id}`, status: 'final', scope: 'global',
    title: `机票改签 酒店预订 行程规划 ${i === 0 ? '东西南北中' : '中南北西东'}`,
    summary: `机票改签酒店预订行程规划注意事项 ${i === 0 ? '东西南北中' : '中南北西东'}`,
    triggers: ['机票改签', '酒店预订', '行程规划'], tags: ['archived', 'research'], domains: ['research'],
    pinned: false, archivedAt: T0, updatedAt: T0, createdAt: T0, contentHash: `hash-c-${i}`
  }
}
const POOL = '星海月风雨云山川木火土金石光声味香甜苦辣酸咸秋冬春夏东西南北'.split('')
function filler(i) {
  // 每条填充用一段只属于它自己的字符序列（不共享二字组），避免相互成簇
  const chars = Array.from({ length: 9 }, (_, j) => POOL[(i * 9 + j * 5) % POOL.length]).join('')
  const id = `ep-fffffff${String(i).padStart(2, '0')}`
  return {
    id, sessionId: `s-${id}`, status: 'final', scope: 'global', title: `杂项记录 ${chars}`, summary: `杂项记录内容 ${chars}`,
    triggers: [chars], tags: ['archived'], domains: ['unclassified'], pinned: false,
    archivedAt: T0, updatedAt: T0, createdAt: T0, contentHash: `hash-f-${i}`, _chars: chars
  }
}
const FILLERS = (() => {
  // 逐步挑选：与已选填充不共享任何二字组的才收（保证填充之间绝不成簇，也不误伤 A/B/C）
  const usedBigrams = new Set()
  const out = []
  for (let i = 0; out.length < 24 && i < 400; i++) {
    const f = filler(i)
    const bags = new Set()
    for (let j = 0; j + 1 < f._chars.length; j++) bags.add(f._chars.slice(j, j + 2))
    if ([...bags].some((b) => usedBigrams.has(b))) continue
    for (const b of bags) usedBigrams.add(b)
    out.push(f)
  }
  return out
})()
const ALL = [...[0, 1, 2, 3].map(mkA), ...[0, 1, 2, 3].map(mkB), mkC(0), mkC(1), ...FILLERS]
const SIM = 0.3

await test('聚类：同主题成卷、小主题不成卷、确定性（两次构建结果完全一致）', () => {
  const r1 = buildDossiersFromEpisodes(ALL, { sim: SIM })
  const r2 = buildDossiersFromEpisodes(ALL, { sim: SIM })
  assert.deepEqual(r1, r2)
  assert.equal(r1.stats.clusters, 2)
  assert.equal(r1.stats.membersCovered, 8)
  const a = r1.dossiers.find((d) => d.domains.includes('memory'))
  const b = r1.dossiers.find((d) => d.domains.includes('ops'))
  assert.ok(a && b, '应有两个卷宗：记忆 + 运维')
  assert.equal(a.size, 4)
  assert.equal(b.size, 4)
  assert.deepEqual(a.memberIds.slice().sort(), ['ep-aaaaaaa0', 'ep-aaaaaaa1', 'ep-aaaaaaa2', 'ep-aaaaaaa3'])
  assert.deepEqual(b.memberIds.slice().sort(), ['ep-bbbbbbb0', 'ep-bbbbbbb1', 'ep-bbbbbbb2', 'ep-bbbbbbb3'])
  assert.ok(a.id.startsWith(DOSSIER_PREFIX) && /^ds-[0-9a-f]{8}$/.test(a.id))
  assert.ok(a.title.startsWith('记忆系统'), `卷宗标题应带领域中文名: ${a.title}`)
  assert.ok(a.title.includes('插件'), `卷宗标题应带主题词: ${a.title}`)
  // 标题用公开的整条触发词，且同分时按码点稳定排序；不能依赖机器 ICU 中文排序。
  assert.equal(a.title, '记忆系统 · 优化缓存/插件优化/界面统计')
  // 不足 minMembers 的小主题与无关填充不得成卷
  for (const d of r1.dossiers) {
    for (const id of d.memberIds) assert.ok(!id.startsWith('ep-ccccccc') && !id.startsWith('ep-fffffff'), `不应入卷: ${id}`)
  }
  // 成员按中心度排序（首成员应是组内中心度最高者）；至少不抛错且是成员集合
  assert.equal(new Set(a.memberIds).size, 4)
})

await test('阈值：极小 sim 合并更多，高 sim 不成卷；draft 不参与', () => {
  const low = buildDossiersFromEpisodes(ALL, { sim: 0.01 })
  const high = buildDossiersFromEpisodes(ALL, { sim: 0.5 })
  assert.ok(low.stats.clusters >= 2, '低阈值应仍能成卷')
  assert.equal(high.stats.clusters, 2, 'sim=0.5 高于 A/B 主题内相似度？至少不新增簇')
  const draft = { ...mkA(9), id: 'ep-draftxx0', status: 'draft', title: mkA(0).title }
  const withDraft = buildDossiersFromEpisodes([...ALL, draft], { sim: SIM })
  assert.equal(withDraft.stats.membersCovered, 8)
  for (const d of withDraft.dossiers) assert.ok(!d.memberIds.includes('ep-draftxx0'))
  const tooHigh = buildDossiersFromEpisodes(ALL, { sim: 0.9999 })
  assert.equal(tooHigh.stats.clusters, 0, '几乎不相似的阈值下不应成卷')
})

await test('maxMembers：超大主题被拆成不超过上限的卷，成员不重不漏', () => {
  const big = []
  const uniqs = '乾坤震巽坎离艮兑'.split('')
  for (let i = 0; i < 20; i++) {
    const u = `${uniqs[i % 8]}${uniqs[(i + 3) % 8]}${uniqs[(i + 5) % 8]}子`
    big.push({ ...mkA(0), id: `ep-big000${String(i).padStart(2, '0')}`, title: `记忆插件 界面统计 优化 卷宗 ${u}`, summary: `记忆插件界面统计优化缓存卷宗整理 ${u}`, contentHash: `hash-big-${i}`, _u: u })
  }
  const res = buildDossiersFromEpisodes(big, { sim: SIM, maxMembers: 8, minMembers: 3 })
  assert.ok(res.dossiers.length >= 2, '20 条应被拆成多个卷宗')
  const seen = new Set()
  for (const d of res.dossiers) {
    assert.ok(d.size <= 8 && d.size >= 3, `卷宗大小应在 [3,8]: ${d.size}`)
    for (const id of d.memberIds) { assert.ok(!seen.has(id), `成员重复: ${id}`); seen.add(id) }
    assert.ok(/^ds-[0-9a-f]{8}$/.test(d.id))
  }
  assert.equal(res.stats.membersCovered, seen.size)
  assert.ok(seen.size >= 16, `绝大多数成员应入卷: ${seen.size}`)
})

await test('ensureDossiers：首次自动建、二次命中缓存不重写、终稿变化后自动失效重建、草稿不触发', () => {
  const root = newRoot('ensure')
  const p = runtimePaths(root)
  // 不足 minMembers：返回空且不落盘
  writeJsonlAtomic(p.indexFile, [mkA(0), mkA(1)])
  assert.deepEqual(ensureDossiers(root, { sim: SIM }), [])
  assert.equal(fs.existsSync(dossierPath(root)), false, '条目不足时不应生成卷宗文件')
  // 达到 minMembers：自动构建并写盘
  writeJsonlAtomic(p.indexFile, [...[0, 1, 2, 3].map(mkA), ...[0, 1, 2, 3].map(mkB)])
  const first = ensureDossiers(root, { sim: SIM })
  assert.equal(first.length, 2)
  assert.ok(fs.existsSync(dossierPath(root)) && fs.existsSync(dossierMetaPath(root)))
  const meta1 = readJson(dossierMetaPath(root))
  assert.equal(meta1.params.sim, SIM)
  assert.equal(meta1.episodes, 8)
  // 二次调用走缓存：meta 不变（builtAt 不变）
  const second = ensureDossiers(root, { sim: SIM })
  assert.deepEqual(second.map((d) => d.id), first.map((d) => d.id))
  assert.equal(readJson(dossierMetaPath(root)).builtAt, meta1.builtAt)
  // 追加草稿：指纹不变、不重建、草稿不入卷
  const rows = readJsonl(p.indexFile)
  writeJsonlAtomic(p.indexFile, [...rows, { ...mkA(0), id: 'ep-draftzz9', sessionId: 's-draft', status: 'draft', title: '记忆插件 界面统计 草稿' }])
  const afterDraft = ensureDossiers(root, { sim: SIM })
  assert.equal(readJson(dossierMetaPath(root)).builtAt, meta1.builtAt)
  assert.ok(afterDraft.every((d) => !d.memberIds.includes('ep-draftzz9')))
  // 追加终稿：指纹变化 → 自动重建，新成员入卷
  const rows2 = readJsonl(p.indexFile)
  const a5 = { ...mkA(0), id: 'ep-aaaaaaa4', sessionId: 's-ep-aaaaaaa4', contentHash: 'hash-a-4', title: `记忆插件 界面统计 优化 卷宗 戌亥子丑寅` }
  writeJsonlAtomic(p.indexFile, [...rows2, a5])
  const third = ensureDossiers(root, { sim: SIM })
  const a = third.find((d) => d.domains.includes('memory'))
  assert.ok(a.memberIds.includes('ep-aaaaaaa4'), '新终稿应触发重建并进入卷宗')
  assert.equal(a.size, 5)
  assert.notEqual(readJson(dossierMetaPath(root)).builtAt, meta1.builtAt)
  // readDossier / dossierSummary
  const doc = readDossier(root, a.id)
  assert.ok(doc && doc.title.startsWith('卷宗：'))
  for (const id of a.memberIds) assert.ok(doc.content.includes(id), `卷宗正文应列出成员 ${id}`)
  assert.equal(readDossier(root, 'ds-notexist'), null)
  const sum = dossierSummary(root)
  assert.equal(sum.clusters, 2)
  assert.equal(sum.membersCovered, 9)
  assert.equal(loadDossiers(root).length, 2)
})

await test('searchMemories：同卷命中 ≥2 → 折叠成一条卷宗导览（占 1 个情节名额）；关闭开关回到原行为', () => {
  const root = newRoot('fold')
  const p = runtimePaths(root)
  writeJsonlAtomic(p.indexFile, ALL)
  const q = '记忆插件 界面统计 优化'
  const on = searchMemories(root, q, { trackReuse: false, recallDedupe: false, explicitSearch: true, dossierMinMembers: 3, dossierSim: SIM, maxEpisodes: 5 })
  const eps = on.hits.filter((h) => h.kind === 'ep')
  assert.equal(eps.length, 1, `应只折叠成 1 条卷宗命中，实得 ${eps.map((h) => h.id).join(',')}`)
  const ds = eps[0]
  assert.equal(ds.dossier, true)
  assert.ok(ds.id.startsWith('ds-'))
  assert.equal(ds.size, 4)
  assert.equal(ds.memberIds.length, 4)
  assert.ok(ds.matchedIds.length >= 2 && ds.matchedIds.length <= 4)
  for (const id of ds.matchedIds) assert.ok(ds.memberIds.includes(id))
  assert.ok(ds.text.includes('本次命中'), `导览正文: ${ds.text}`)
  assert.ok(ds.text.includes('优化'), `导览应带成员标题: ${ds.text}`)
  assert.ok(on.text.includes('### 历史情节'), '注入块应有历史情节段')
  assert.ok(on.text.includes('卷宗：') && on.text.includes(ds.id), '注入块应渲染卷宗行')
  assert.ok(on.text.includes('4 条历史情节'), '注入块应标出卷宗规模')
  for (const id of ds.memberIds) assert.ok(!on.text.includes(`- [${id}]`), `被折叠成员不应再单独占行: ${id}`)
  assert.equal(on.hits.filter((h) => h.id === ds.id).length, 1)
  // maxEpisodes=1：1 条卷宗导览即可覆盖 4 条同主题记忆（原行为只给 1 条）
  const on1 = searchMemories(root, q, { trackReuse: false, recallDedupe: false, explicitSearch: true, dossierMinMembers: 3, dossierSim: SIM, maxEpisodes: 1 })
  assert.equal(on1.hits.filter((h) => h.kind === 'ep').length, 1)
  assert.equal(on1.hits.find((h) => h.kind === 'ep').dossier, true)
  // 关闭开关：回到原行为（≥2 条原 ep-* 命中，无卷宗命中）
  const off = searchMemories(root, q, { trackReuse: false, recallDedupe: false, explicitSearch: true, dossierEnabled: false, dossierMinMembers: 3, dossierSim: SIM, maxEpisodes: 5 })
  const offEps = off.hits.filter((h) => h.kind === 'ep')
  assert.ok(offEps.length >= 2, '关闭卷宗后应返回多条原情节')
  assert.ok(offEps.every((h) => h.id.startsWith('ep-') && !h.dossier))
  assert.ok(!off.text.includes('卷宗：'))
  // readMemory 下钻卷宗
  const doc = readMemory(root, ds.id)
  assert.equal(doc.ok, true)
  assert.equal(doc.kind, 'dossier')
  assert.ok(doc.content.includes(ds.memberIds[0]))
  // 不存在的卷宗 id：明确报未找到
  const miss = readMemory(root, 'ds-deadbeef')
  assert.equal(miss.ok, false)
  assert.ok(String(miss.error).includes('未找到卷宗'))
})

await test('searchMemories：只命中卷宗里 1 条 → 不折叠，仍直达原情节（精确检索口径不变）', () => {
  const root = newRoot('single')
  const p = runtimePaths(root)
  writeJsonlAtomic(p.indexFile, ALL)
  // 唯一词只出现在 ep-aaaaaaa1 的标题与摘要里（UNIQ_A[1]）
  const q = '己庚辛壬癸'
  const r = searchMemories(root, q, { trackReuse: false, recallDedupe: false, explicitSearch: true, dossierMinMembers: 3, dossierSim: SIM, maxEpisodes: 5 })
  const eps = r.hits.filter((h) => h.kind === 'ep')
  assert.ok(eps.length >= 1, '应命中唯一条目')
  assert.ok(eps.every((h) => !h.dossier), '单命中不应折叠')
  const hit = eps.find((h) => h.id === 'ep-aaaaaaa1')
  assert.ok(hit, `应直达 ep-aaaaaaa1，实得 ${eps.map((h) => h.id).join(',')}`)
  assert.ok(!r.text.includes('卷宗：'))
})

await test('collapseByDossier：保持融合后的既有顺序与组内头名位置；导览标题按分数优先', () => {
  const root = newRoot('collapse')
  const p = runtimePaths(root)
  writeJsonlAtomic(p.indexFile, ALL)
  const routed = [
    { kind: 'ep', id: 'ep-aaaaaaa2', title: mkA(2).title, score: 9, text: 'T2', updatedAt: T0 },
    { kind: 'ep', id: 'ep-aaaaaaa0', title: mkA(0).title, score: 7, text: 'T0', updatedAt: T0 },
    { kind: 'pref', id: 'pref-x', title: '偏好X', score: 8, text: 'P' },
    { kind: 'ep', id: 'ep-aaaaaaa3', title: mkA(3).title, score: 6, text: 'T3', updatedAt: T0 },
    { kind: 'ep', id: 'ep-aaaaaaa1', title: mkA(1).title, score: 5, text: 'T1', updatedAt: T0 }
  ]
  const out = collapseByDossier(root, routed, { dossierMinMembers: 3, dossierSim: SIM, dossierGistMembers: 2, dossierChars: 200 })
  assert.equal(out.length, 2, `应折叠为卷宗 + 偏好两条，实得 ${out.map((h) => h.id).join(',')}`)
  assert.ok(out[0].dossier === true && out[0].id.startsWith('ds-'), '卷宗应出现在组内首条命中的位置（最前）')
  assert.equal(out[1].id, 'pref-x', '非情节命中位置不受影响')
  assert.deepEqual(out[0].matchedIds, ['ep-aaaaaaa2', 'ep-aaaaaaa0', 'ep-aaaaaaa3', 'ep-aaaaaaa1'])
  assert.equal(out[0].size, 4)
  assert.ok(out[0].text.startsWith('本次命中 4 条：'), out[0].text)
  assert.ok(out[0].text.includes('甲乙丙丁戊') && out[0].text.includes('子丑寅卯辰'), '导览前 2 条标题应是组内分数最高的两条')
  assert.ok(!out[0].text.includes('己庚辛壬癸'), '未进前 gistMembers 的成员标题不展开')
  assert.ok(out[0].text.includes('…'))
  assert.equal(out[0].score, 9 + 0.35 * 3, '导览分 = 头名分 + 0.35×(k-1)')
  assert.equal(out[0].matchedIds.includes('ep-aaaaaaa1'), true)
  // 不修改入参对象
  assert.equal(routed[0].dossier, undefined)
})

await test('rebuildFromManifest hook：重建索引后同步重建卷宗投影（fail 也不阻断）', () => {
  const root = newRoot('hook')
  const p = runtimePaths(root)
  writeJsonlAtomic(p.manifestFile, ALL)
  const res = rebuildFromManifest(root)
  assert.equal(res.episodes, ALL.length)
  assert.ok(fs.existsSync(dossierPath(root)), 'rebuild 后应有 dossiers.jsonl')
  const ds = loadDossiers(root)
  assert.equal(ds.length, 2)
  assert.equal(ds.reduce((n, d) => n + d.size, 0), 8)
  assert.ok(readJson(dossierMetaPath(root)).fingerprint === episodesFingerprint(ALL))
})

fs.rmSync(TMP, { recursive: true, force: true })
for (const [status, name, err] of results) console.log(`${status}  ${name}${err ? `\n   ${err}` : ''}`)
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)

/**
 * v6 · T0「说法映射」单测：挖掘 → 落盘 → 打分 → 检索闭环，以及「没有别名时逐字节回到 v5」。
 *
 * 关键回归护栏：
 * - 别名表缺失/写坏 → 检索结果必须与无别名时完全一致；
 * - 别名只作辅助说法，累计封顶 2 分，不能自己越过阈值 3 —— 防「一句模糊的话就把记忆全拉起来」；
 * - 只出现一个会话的候选不落盘（防一次性巧合）；
 * - 工具名/纯数字/到处都是的泛词不许当别名。
 */

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  mineAliases, writeAliases, loadAliases, aliasTokensFor, aliasStatus, resetAliasesCache,
  aliasesPath, ALIAS_DEFAULTS
} from '../lib/aliases.js'
import { scoreDoc, tokenize } from '../lib/lexical.js'
import { searchMemories, DEFAULTS } from '../lib/router.js'
import { runtimePaths, writeJsonlAtomic } from '../lib/fs.js'
import { collectMemoryDocs } from '../lib/semantic-docs.js'

let pass = 0
let fail = 0
function ok(cond, name) {
  if (cond) { pass++; console.log(`PASS  ${name}`) } else { fail++; console.log(`FAIL  ${name}`) }
}
function eq(a, b, name) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${name} (got ${JSON.stringify(a)})`)
}

function newRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-alias-'))
  const p = runtimePaths(root)
  mkdirSync(p.auditDir, { recursive: true })
  writeJsonlAtomic(p.indexFile, [])
  writeJsonlAtomic(p.capIndexFile, [])
  writeJsonlAtomic(p.preferencesFile, [])
  writeJsonlAtomic(path.join(p.auditDir, 'calls.jsonl'), [])
  writeJsonlAtomic(path.join(p.auditDir, 'reads.jsonl'), [])
  resetAliasesCache()
  return root
}

function seedPref(root, row) {
  const p = runtimePaths(root)
  writeJsonlAtomic(p.preferencesFile, [{
    id: row.id,
    kind: row.kind || 'pref',
    key: row.key,
    value: row.value || '',
    triggers: row.triggers || [],
    tags: row.tags || [],
    scope: row.scope || 'global',
    status: 'active',
    pinned: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...row
  }])
}

function seedAudit(root, { recalls = [], reads = [] }) {
  const p = runtimePaths(root)
  writeJsonlAtomic(path.join(p.auditDir, 'calls.jsonl'), recalls.map((r) => ({
    ts: r.ts || '2026-12-10T00:00:00.000Z',
    kind: 'recall',
    sessionId: r.sessionId,
    query: r.query,
    hits: r.hits,
    chars: 100,
    tokens: 25
  })))
  writeJsonlAtomic(path.join(p.auditDir, 'reads.jsonl'), reads.map((r) => ({
    ts: r.ts || '2026-12-10T00:00:01.000Z',
    kind: 'read',
    id: r.id,
    itemKind: 'pref',
    tool: 'memory_read',
    sessionId: r.sessionId
  })))
}

// ── 1. 挖掘：召回 + 读开 = 确认对；query 侧新说法进别名
{
  const root = newRoot()
  seedPref(root, { id: 'pref-tbl', key: '表格偏好', value: '做表格时用紧凑排版', triggers: ['表格'] })
  seedAudit(root, {
    recalls: [
      { sessionId: 's1', query: '帮我把那个修订版本弄一下', hits: ['pref-tbl'] },
      { sessionId: 's2', query: '上次说的修订版本还要看', hits: ['pref-tbl'] }
    ],
    reads: [
      { sessionId: 's1', id: 'pref-tbl' },
      { sessionId: 's2', id: 'pref-tbl' }
    ]
  })
  resetAliasesCache()
  const mined = mineAliases(root)
  const list = (mined.docs['pref-tbl'] || []).map((a) => a.t)
  ok(list.includes('版本') || list.includes('修订'), 'mined：query 里的新说法成为别名')
  ok(!list.includes('表格'), 'mined：条目自己的 trigger 不会被当成别名')
  eq(mined.stats.confirmedPairs, 2, 'mined：两条确认对')
  ok((mined.docs['pref-tbl'] || []).every((a) => a.n >= 2), 'mined：每条别名都有 ≥2 个会话确认')
  eq(mined.stats.minSessions, 2, 'mined：默认阈值 2 个会话')
}

// ── 2. 过滤：只 1 个会话 / 工具名 / 纯数字 / 泛词 都不许进
{
  const root = newRoot()
  seedPref(root, { id: 'pref-a', key: '甲', value: '记录一', triggers: ['甲'] })
  seedAudit(root, {
    recalls: [
      { sessionId: 's1', query: '记忆 对话 2026 记忆追忆 甲', hits: ['pref-a'] }
    ],
    reads: [{ sessionId: 's1', id: 'pref-a' }]
  })
  resetAliasesCache()
  const mined = mineAliases(root)
  eq(mined.docs['pref-a'] || [], [], 'filter：单会话候选不落盘')

  const loose = mineAliases(root, { minSessions: 1 })
  const tokens = (loose.docs['pref-a'] || []).map((a) => a.t)
  ok(tokens.length > 0, 'filter：minSessions=1 时能露出候选')
  ok(!tokens.some((t) => /^\d+$/.test(t)), 'filter：纯数字不入表')
  ok(!tokens.some((t) => /^memory_/.test(t)), 'filter：工具名不入表')
}

// ── 3. 落盘 / 读回 / 坏文件 fail-open
{
  const root = newRoot()
  seedPref(root, { id: 'pref-b', key: '乙', value: '记录二', triggers: ['乙'] })
  seedAudit(root, {
    recalls: [
      { sessionId: 's1', query: '那个口径问题再聊聊', hits: ['pref-b'] },
      { sessionId: 's2', query: '口径问题你上次怎么说的', hits: ['pref-b'] }
    ],
    reads: [{ sessionId: 's1', id: 'pref-b' }, { sessionId: 's2', id: 'pref-b' }]
  })
  resetAliasesCache()
  const mined = mineAliases(root)
  const written = writeAliases(root, mined)
  ok(written.aliases >= 1, 'write：至少写入 1 个别名')
  resetAliasesCache()
  const loaded = loadAliases(root)
  ok(loaded.docs.get('pref-b')?.length >= 1, 'read：能读回别名')
  ok(aliasTokensFor(root, 'pref-b').length >= 1, 'read：aliasTokensFor 命中')
  ok(aliasStatus(root).aliases >= 1, 'read：aliasStatus 汇总')

  writeFileSync(aliasesPath(root), '{坏掉的 json', 'utf8')
  resetAliasesCache()
  eq(loadAliases(root).docs.size, 0, 'corrupt：坏文件当空表，不抛错')
  eq(aliasTokensFor(root, 'pref-b'), [], 'corrupt：aliasTokensFor 返回空数组')
}

// ── 4. 打分：别名累计封顶一票 2 分，自己到不了阈值 3；必须再叠 trigger/title/tag
{
  const q = new Set(tokenize('修订版本'))
  const one = scoreDoc(q, { title: '', triggers: [], tags: [], aliasTriggers: ['版本'] }, { threshold: 3 })
  eq(one.score, 2, 'score：单个别名命中 2 分')
  ok(!one.matched, 'score：单个别名命中不达标（防过度召回）')
  eq(one.breakdown.aliasHits, 1, 'score：breakdown 报告 aliasHits')
  const two = scoreDoc(q, { title: '', triggers: [], tags: [], aliasTriggers: ['版本', '修订'] }, { threshold: 3 })
  eq(two.score, 2, 'score：多个别名仍封顶 2 分（防相邻 bigram 凑票）')
  ok(!two.matched, 'score：只靠别名不达标')
  const assisted = scoreDoc(q, { title: '', triggers: [], tags: ['版本'], aliasTriggers: ['修订'] }, { threshold: 3 })
  eq(assisted.score, 3, 'score：别名 2 分 + tag 1 分 = 3 分')
  ok(assisted.matched, 'score：别名作为辅助证据可以达标')
  const dup = scoreDoc(q, { title: '', triggers: ['版本'], tags: [], aliasTriggers: ['版本'] }, { threshold: 3 })
  eq(dup.breakdown.aliasHits, 0, 'score：与 trigger 重复的别名不重复计分')
}

// ── 5. 检索闭环：有别名能召回，没别名 / 关开关 一律回到 v5
{
  const root = newRoot()
  seedPref(root, { id: 'pref-tbl', key: '表格偏好', value: '做表格时用紧凑排版', triggers: ['表格'] })
  const query = '帮我把那个修订版本弄一下'
  const before = searchMemories(root, query, { ...DEFAULTS })
  ok(!before.hits.some((h) => h.id === 'pref-tbl'), 'router：无别名时召回不到（基线）')

  seedAudit(root, {
    recalls: [
      { sessionId: 's1', query, hits: ['pref-tbl'] },
      { sessionId: 's2', query, hits: ['pref-tbl'] }
    ],
    reads: [{ sessionId: 's1', id: 'pref-tbl' }, { sessionId: 's2', id: 'pref-tbl' }]
  })
  resetAliasesCache()
  writeAliases(root, mineAliases(root, { minSessions: 2, maxPerDoc: 20 }))
  // 自动挖出的别名是 token：不论撞上几个，累计封顶 2 分，不能把只沾边的偏好拉进来。
  const after = searchMemories(root, query, { ...DEFAULTS })
  const hit = after.hits.find((h) => h.id === 'pref-tbl')
  ok(!hit, 'router：只靠别名（即使多个 mined token）不越过阈值')

  const off = searchMemories(root, query, { ...DEFAULTS, aliasesEnabled: false })
  eq(off.hits.map((h) => h.id), before.hits.map((h) => h.id), 'router：aliasesEnabled=false 与基线一致')
}

// ── 6. 语义文档文本带上别名（别名变化 → 文本变化 → 增量重嵌）
{
  const root = newRoot()
  seedPref(root, { id: 'pref-c', key: '丙', value: '记录三', triggers: ['丙'] })
  writeAliases(root, { docs: { 'pref-c': [{ t: '口径口径', n: 2, ex: '' }] }, stats: {} })
  resetAliasesCache()
  const docs = collectMemoryDocs(root, {})
  const doc = docs.find((d) => d.id === 'pref-c')
  ok(doc && doc.text.includes('口径口径'), 'semantic-docs：文档文本包含别名')
}

eq(ALIAS_DEFAULTS.maxDf, 0.4, 'defaults：df 上限 40%')
ok(readFileSync(new URL('../lib/aliases.js', import.meta.url), 'utf8').includes('aliases.json'), 'file：别名表文件名')

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)

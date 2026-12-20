#!/usr/bin/env node
// 可移植的「实际注入」回归评测。只读 eval/data.json，写临时夹具与 results/；不读取真实记忆库。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const label = opt('label', 'baseline')
const dataPath = path.resolve(opt('data', path.join(HERE, 'data.json')))
const resultsDir = path.resolve(opt('out-dir', path.join(HERE, 'results')))
const noWrite = argv.includes('--no-write')
const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'))
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const { searchMemories, DEFAULTS } = await import('../lib/router.js')
const { upsertKnowledge, loadKnowledgeHead, writeKnowledgeVersion, loadKnowledgeIndex } = await import('../lib/knowledge.js')
const { writeCapabilityVersion } = await import('../lib/capability.js')

const sha = (text) => createHash('sha256').update(text).digest('hex')
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '')
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf8') }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-spark-eval-'))
const fixtureDir = path.join(tmp, 'root')
let sourceDigest, fixtureDigest
try {
  // 基础偏好/情节：沿用各 loader 的派生格式，前提条件由断言保证，防止夹具悄悄变空。
  write(path.join(fixtureDir, 'preferences.jsonl'), jsonl(data.preferences))
  write(path.join(fixtureDir, 'episodes', 'index.jsonl'), jsonl(data.episodes))
  write(path.join(fixtureDir, 'index', 'episodes.jsonl'), jsonl(data.episodes))
  write(path.join(fixtureDir, 'index', 'knowledge.jsonl'), jsonl([]))
  write(path.join(fixtureDir, 'index', 'capabilities.jsonl'), jsonl([]))
  // 能力和知识走正式写入/索引路径，而不是手写「看起来像索引」的行。
  for (const cap of data.capabilities) {
    const r = writeCapabilityVersion(fixtureDir, { ...cap, confidence: 'explicit' }, { reason: 'eval fixture', logger: null })
    if (!r.ok) throw new Error(`capability fixture failed: ${JSON.stringify(r)}`)
  }
  for (const row of data.knowledge) {
    const r = upsertKnowledge(fixtureDir, {
      ...row, reason: 'eval fixture',
      parameters: row.parameters || [{ key: 'scope', label: '适用范围', weight: 0.5, direction: 'both', min: 0, max: 1, step: 0.1 }]
    })
    if (!r.ok) throw new Error(`knowledge fixture failed: ${JSON.stringify(r)}`)
    if (row.status === 'draft' || row.status === 'superseded') {
      // upsertKnowledge 总是写 active；通过正式的版本写入转成待确认/已替代。
      // draft 通常不进正常索引，这里另保留一条派生 draft 行，专门验证读侧双保险。
      const head = loadKnowledgeHead(fixtureDir, row.id)
      const next = { ...head, status: row.status, version: Number(head.version) + 1, parentVersion: Number(head.version), updatedAt: row.updatedAt }
      const changed = writeKnowledgeVersion(fixtureDir, next, { reason: `fixture status ${row.status}`, skipEquivalence: true })
      if (!changed.ok) throw new Error(`knowledge status fixture failed: ${JSON.stringify(changed)}`)
      if (row.status === 'draft') fs.appendFileSync(path.join(fixtureDir, 'index', 'knowledge.jsonl'), JSON.stringify(next) + '\n')
    }
  }
  const countRows = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length
  if (countRows(path.join(fixtureDir, 'index', 'capabilities.jsonl')) !== data.capabilities.length) throw new Error('capability fixture did not materialize')
  const loadedKn = loadKnowledgeIndex(fixtureDir)
  if (loadedKn.filter((k) => k.status === 'active').length !== data.knowledge.filter((k) => k.kind === 'kn' && k.status === 'active').length) throw new Error('knowledge fixture did not materialize active rows')

  const libDir = path.join(ROOT, 'lib')
  sourceDigest = sha(fs.readdirSync(libDir).filter((f) => f.endsWith('.js')).sort().map((f) => `${f}\0${sha(fs.readFileSync(path.join(libDir, f)))}`).join('\n'))
  fixtureDigest = sha(fs.readFileSync(dataPath))

  // 自动注入路径：不开显式搜索、不去重、不记账，不留任何真实配置影响。
  // semantic/rerank 在隔离 root 下缺省关闭；显式写 false 让未来默认值变化也不会悄悄改变基线。
  const explicit = {
    trackReuse: false, recallDedupe: false, includeDrafts: false,
    semanticEnabled: false, rerankEnabled: false,
    now: '2026-12-20T12:00:00.000Z'
  }
  // 暖机覆盖加载器和模块级缓存；结果以正式一遍为准，延迟取 5 次中位数。
  searchMemories(fixtureDir, data.queries[0].query, explicit)
  const details = []
  for (const q of data.queries) {
    const expected = q.expected || []
    const forbidden = q.forbidden || []
    const times = []
    let res
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      res = searchMemories(fixtureDir, q.query, { ...explicit, parentSessionId: `eval-${q.id}` })
      times.push(performance.now() - t0)
    }
    times.sort((a, b) => a - b)
    const hits = (res.hits || []).map((h) => ({ id: h.id, kind: h.kind, title: h.title, score: h.score, why: h.why }))
    const ids = hits.map((h) => h.id)
    const relevantRanks = ids.map((id, i) => expected.includes(id) ? i + 1 : null).filter(Boolean)
    const rank = relevantRanks.length ? Math.min(...relevantRanks) : null
    const relevantHits = ids.filter((id) => expected.includes(id))
    const extra = ids.filter((id) => !expected.includes(id) && !forbidden.includes(id))
    const leaked = ids.filter((id) => forbidden.includes(id))
    // 同一 id 不会重复进 hits；relevantHits 保留注射出现次数（理论上每条一次）。
    details.push({
      ...q, rank, recallAt1: rank === 1, recallAt3: rank != null && rank <= 3, recallAt5: rank != null && rank <= 5,
      reciprocalRank: rank ? 1 / rank : 0, hitCount: hits.length, relevantCount: relevantHits.length,
      extraIds: extra, leakedForbidden: leaked, injectedChars: res.chars || 0,
      tokenEstimate: Math.ceil((res.chars || 0) / 4), latencyMs: +times[2].toFixed(3),
      hits, text: res.text || '', evidenceGate: res.evidenceGate || null
    })
  }
  const positives = details.filter((d) => (d.expected || []).length > 0)
  const negatives = details.filter((d) => !(d.expected || []).length)
  const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
  const rounded = (x) => +x.toFixed(4)
  const summarize = (rows) => {
    const pos = rows.filter((d) => (d.expected || []).length > 0)
    const neg = rows.filter((d) => !(d.expected || []).length)
    const all = rows
    const rel = all.reduce((s, d) => s + d.relevantCount, 0)
    const injected = all.reduce((s, d) => s + d.hitCount, 0)
    return {
      queries: rows.length, positives: pos.length, negatives: neg.length,
      hitAt1: pos.length ? rounded(pos.filter((d) => d.recallAt1).length / pos.length) : null,
      hitAt3: pos.length ? rounded(pos.filter((d) => d.recallAt3).length / pos.length) : null,
      hitAt5: pos.length ? rounded(pos.filter((d) => d.recallAt5).length / pos.length) : null,
      mrr: pos.length ? rounded(avg(pos.map((d) => d.reciprocalRank))) : null,
      falseInjectionRate: neg.length ? rounded(neg.filter((d) => d.hitCount > 0).length / neg.length) : null,
      forbiddenLeakage: all.reduce((s, d) => s + d.leakedForbidden.length, 0),
      microPrecision: injected ? rounded(rel / injected) : null,
      relevantInjected: rel, totalInjected: injected, extraInjected: injected - rel,
      avgInjectedTokens: rounded(avg(all.map((d) => d.tokenEstimate))),
      medianLatencyMs: +avg(all.map((d) => d.latencyMs).sort((a, b) => a - b).slice(Math.floor(all.length / 2), Math.floor(all.length / 2) + 1)).toFixed(3)
    }
  }
  const categories = {}
  for (const c of [...new Set(details.map((d) => d.category))]) categories[c] = summarize(details.filter((d) => d.category === c))
  const summary = summarize(details)
  const result = {
    schema: 1, label, generatedAt: new Date().toISOString(), corpus: data.name,
    caveat: 'Synthetic engineering regression with author-defined labels, not an independent human-blind benchmark. Latency is single-process descriptive only. Tokens are chars/4 estimates, not tokenizer counts. Extra hits may include genuinely useful supporting evidence not anticipated by single-gold labels.',
    environment: { node: process.version, platform: process.platform, arch: process.arch, release: os.release(), cpus: os.cpus().length, model: os.cpus()[0]?.model || null },
    versions: { plugin: pkg.version, fixtureSchema: data.schema, fixtureSha256: fixtureDigest, sourceSha256: sourceDigest, sourceHashScope: 'SHA-256 of sorted lib/*.js filename+content hashes' },
    config: { ...explicit, profileDigest: DEFAULTS.profileDigest, routeRatio: DEFAULTS.routeRatio, threshold: DEFAULTS.threshold, thresholdCap: DEFAULTS.thresholdCap, thresholdKn: DEFAULTS.thresholdKn, maxChars: DEFAULTS.maxChars, maxEpisodes: DEFAULTS.maxEpisodes, maxKn: DEFAULTS.maxKn, evidenceMinTokens: DEFAULTS.evidenceMinTokens, evidenceAsciiSingle: DEFAULTS.evidenceAsciiSingle },
    summary, categories, details
  }
  const stamp = result.generatedAt.replace(/[:.]/g, '-')
  const base = `${label}-${stamp}`
  const lines = [
    `# Memory Lite effective-recall: ${label}`, '',
    `- 语料：${data.name}（fixture SHA-256 前 12 位 ${fixtureDigest.slice(0, 12)}）`,
    `- 插件版本：${pkg.version}；源码 hash 前 12 位：${sourceDigest.slice(0, 12)}`,
    `- 时间：${result.generatedAt}；Node ${process.version}；${process.platform}/${process.arch}；${os.cpus().length} CPU；默认配置，语义与重排关闭`,
    '- 口径：仅计实际渲染进注入块的命中；`extra` 不一定无关，因此 precision 是严格下界。合成回归集不是独立盲测；token 为 chars/4 粗估，不替代真实 tokenizer。', '',
    '## 汇总', '',
    '| 指标 | 值 |', '|---|---|',
    `| 正例（有期望记忆） | ${summary.positives} |`,
    `| Hit@1 / @3 / @5 | ${summary.hitAt1} / ${summary.hitAt3} / ${summary.hitAt5} |`,
    `| MRR | ${summary.mrr} |`,
    `| 硬负例误注入 | ${summary.falseInjectionRate}（${summary.negatives} 条中） |`,
    `| 被禁止的旧/草稿/混淆条目泄漏 | ${summary.forbiddenLeakage} 条 |`,
    `| 微平均精度（严格下界） | ${summary.microPrecision}（${summary.relevantInjected}/${summary.totalInjected}） |`,
    `| 平均注入估算 token / chars | ${summary.avgInjectedTokens} / 约 ${Math.round(summary.avgInjectedTokens * 4)} |`,
    `| 中位耗时 | ${summary.medianLatencyMs} ms/query（单机参考） |`, '',
    '## 分类', '',
    '| 类别 | 查询 | 正例 | Hit@1 | Hit@3 | Hit@5 | MRR | 负例 | 误注入率 | 精度 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...Object.entries(categories).map(([name, s]) => `| ${name} | ${s.queries} | ${s.positives} | ${s.hitAt1 ?? '—'} | ${s.hitAt3 ?? '—'} | ${s.hitAt5 ?? '—'} | ${s.mrr ?? '—'} | ${s.negatives} | ${s.falseInjectionRate ?? '—'} | ${s.microPrecision ?? '—'} |`), '',
    '## 逐题', '',
    '| id | 类别 | 查询 | 期望 | 实际注入（有效块顺序） | 正确/漏/额外/禁止 |',
    '|---|---|---|---|---|---|',
    ...details.map((d) => `| ${d.id} | ${d.category} | ${d.query.replace(/\|/g, '\\|')} | ${(d.expected || []).join(', ') || '—'} | ${d.hits.map((h) => h.id).join(', ') || '（无）'} | ${d.relevantCount}/${(d.expected || []).filter((id) => !d.hits.some((h) => h.id === id)).join(', ') || '0'}/${d.extraIds.join(', ') || '0'}/${d.leakedForbidden.join(', ') || '0'} |`), ''
  ]
  if (!noWrite) {
    fs.mkdirSync(resultsDir, { recursive: true })
    write(path.join(resultsDir, `${base}.json`), JSON.stringify(result, null, 2) + '\n')
    write(path.join(resultsDir, `${base}.md`), lines.join('\n') + '\n')
  }
  // 控制台给紧凑摘要与失败清单；完整正文在版本化结果中。
  console.log(JSON.stringify({ label, version: pkg.version, fixtureSha256: fixtureDigest, sourceSha256: sourceDigest, summary, categories }, null, 2))
  console.log('\nFAILED / EXTRA:')
  for (const d of details) {
    const ok = d.relevantCount > 0 || d.expected.length === 0
    const clean = d.extraIds.length === 0 && d.leakedForbidden.length === 0
    if (!ok || !clean || d.hitCount) console.log(`${d.id} ${d.category} ${JSON.stringify(d.query)} -> ${d.hits.map((h) => `${h.id}:${h.score}`).join(', ') || '(none)'}  miss=${d.expected.filter((id) => !d.hits.some((h) => h.id === id)).join(',') || '-'}`)
  }
  if (!noWrite) console.log(`\nSaved ${base}.json + .md to ${resultsDir}`)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

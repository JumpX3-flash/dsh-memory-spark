/**
 * v7.3（B）交叉编码器重排（bge-reranker-base）：不依赖模型文件/onnxruntime 的纯逻辑单测。
 *
 * 回归护栏：
 * - 默认关；参数夹紧；config.json.rerank 可开；
 * - Unigram 分词（▁ 前缀 + 最长匹配得分）与 [CLS]…[SEP] 拼接/截断；
 * - 没预热缓存 / 缓存无 scores → 检索结果与关重排逐条一致（fail-open）；
 * - 预热过的候选：score >= minScore 才新增、最多 maxAdmit 条、pinned 不占名额且排最前；
 * - 未预热 warmRerank：关开关 / 语义关 / 模型不在 → 安静返回 null，不抛。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  resolveRerankSettings, buildUnigramTrie, tokenizeUnigram, encodePair, rerankText,
  rerankCached, seedRerankEntry, resetReranker, warmRerank, rerankModelDir,
  RERANK_DEFAULTS, RERANK_MODEL_ID
} from '../lib/rerank.js'
import { sanitizeRuntimeConfig } from '../lib/config.js'
import { searchMemories } from '../lib/router.js'

let pass = 0
let fail = 0
function ok(cond, name) {
  if (cond) { pass++; console.log(`PASS  ${name}`) } else { fail++; console.log(`FAIL  ${name}`) }
}
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), `${name} (got ${JSON.stringify(a)})`) }
const ids = (r) => r.hits.map((h) => h.id)

// ── 配置 ────────────────────────────────────────────────────────────────
{
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-rr-cfg-'))
  const d = resolveRerankSettings(root, {})
  sec(d.enabled === false, 'rerank：默认关')
  eq([d.pool, d.minScore, d.maxAdmit, d.maxTok, d.textChars, d.threads], [20, 0.5, 2, 384, 800, 2], 'rerank：缺省参数')
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ rerank: { enabled: true, pool: 50, minScore: 0.33, maxAdmit: 1 } }))
  const r = resolveRerankSettings(root, {})
  ok(r.enabled === true && r.pool === 50 && Math.abs(r.minScore - 0.33) < 1e-9 && r.maxAdmit === 1, 'rerank：config.json.rerank 生效（小数 minScore 保留）')
  const clamped = resolveRerankSettings(root, {}, { pool: 999, maxAdmit: 99, minScore: -1, threads: 0, maxTok: 9999, textChars: 1 })
  ok(clamped.pool === 64 && clamped.maxAdmit === 5 && clamped.minScore === 0 && clamped.threads === 1 && clamped.maxTok === 512 && clamped.textChars === 120, 'rerank：越界值夹紧到区间')
  const explicitOff = resolveRerankSettings(root, {}, { enabled: false })
  eq(explicitOff.enabled, false, 'rerank：显式 enabled:false 压过 config.json')
  const root2 = mkdtempSync(path.join(tmpdir(), 'dsh-rr-cfg2-'))
  eq(resolveRerankSettings(root2, { rerank: { pool: 7, enabled: true } }).pool, 7, 'rerank：插件 Config.rerank 兜底')
  const san = sanitizeRuntimeConfig({ rerank: null })
  ok(san.repaired.includes('rerank') && !('rerank' in san.config), 'rerank：sanitizeRuntimeConfig 丢弃形状不对的 rerank 段')
  rmSync(root, { recursive: true, force: true }); rmSync(root2, { recursive: true, force: true })
}

// ── Unigram 分词器 ───────────────────────────────────────────────────────
{
  const vocab = [['<unk>', 0], ['<s>', 0], ['</s>', 0], ['▁hello', -1], ['▁wor', -1.5], ['ld', -1.5], ['▁中', -2], ['文', -2]]
  const trie = buildUnigramTrie(vocab)
  eq(tokenizeUnigram('hello world', trie), [3, 4, 5], 'tokenizeUnigram：▁ 前缀 + 最长匹配拆词（hello world）')
  eq(tokenizeUnigram('中文', trie), [6, 7], 'tokenizeUnigram：中文逐片切分')
  eq(tokenizeUnigram('zzz', trie, 0), [0, 0, 0, 0], 'tokenizeUnigram：未登录字符回 unkId（▁ 前缀 + 三字符）')
  eq(tokenizeUnigram('  ', trie), [], 'tokenizeUnigram：空白 → 空')
  eq(tokenizeUnigram('ＡＢＣ', trie, 0).length, 4, 'tokenizeUnigram：NFKC 后 ＡＢＣ → ▁abc 四个未知片（逐字符）')
}

// ── 拼接与截断 ──────────────────────────────────────────────────────────
{
  const fn = (s) => s.split(' ').filter(Boolean).map((x) => x.length)
  const full = encodePair(fn, 'ab', 'cde', 64)
  eq([full[0], full[full.length - 1]], [0, 2], 'encodePair：[CLS] 开头、[SEP] 结尾')
  eq(full.length, 1 + 1 + 1 + 1 + 1, 'encodePair：CLS + q(1) + SEP + d(1) + SEP')
  const cut = encodePair(fn, 'ab', 'cde fgh', 5)
  ok(cut.length === 5 && cut[0] === 0 && cut[cut.length - 1] === 2, 'encodePair：超长截断后仍以 [SEP] 结尾')
}

// ── rerankText ──────────────────────────────────────────────────────────
{
  const t = rerankText({ title: '标题', summary: '第一行\n  第二行\t第三行' }, 800)
  ok(t.includes('标题') && t.includes('第一行') && t.includes('第三行'), 'rerankText：标题 + 摘要')
  ok(!/[\n\t]| {2,}/.test(t), 'rerankText：空白折叠')
  eq(rerankText({ title: '', summary: 'x'.repeat(500) }, 10).length, 60, 'rerankText：下限 60 字符')
  eq(rerankText({ title: 'a', summary: 'b'.repeat(500) }, 200).length, 200, 'rerankText：按 textChars 截断')
  eq(RERANK_MODEL_ID, 'bge-reranker-base', 'rerank：模型 id 固定')
}

// ── 缓存与 fail-open ────────────────────────────────────────────────────
{
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-rr-srch-'))
  mkdirSync(path.join(root, 'index'), { recursive: true })
  const eps = [
    { id: 'ep-r1', sessionId: 's1', title: '季度汇报排版', summary: '季度汇报排版规范', triggers: ['汇报'], scope: 'global', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'ep-r2', sessionId: 's2', title: '导航栏间距', summary: '导航栏图标间距统一为 24 像素', triggers: ['导航'], scope: 'global', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'ep-r3', sessionId: 's3', title: '发布流程核对', summary: '发布前检查清单', triggers: ['发布'], pinned: true, scope: 'global', createdAt: '2026-01-01T00:00:00Z' }
  ]
  writeFileSync(path.join(root, 'index', 'episodes.jsonl'), eps.map((e) => JSON.stringify(e)).join('\n') + '\n')
  resetReranker()
  const q = '模糊查询xyz'
  const plain = searchMemories(root, q, { rerankEnabled: false })
  resetReranker()
  const noCache = searchMemories(root, q, { rerankEnabled: true, rerankPool: 20, rerankMinScore: 0.5, rerankMaxAdmit: 2 })
  eq(ids(noCache), ids(plain), 'rerank：没预热缓存 → 结果与关重排一致（fail-open）')
  ok(rerankCached(root, q) === null, 'rerankCached：未种入返回 null')

  seedRerankEntry(root, q, { at: Date.now(), order: ['ep-r1', 'ep-r2', 'ep-r3'], scores: { 'ep-r1': 0.91, 'ep-r2': 0.3, 'ep-r3': 0.8 }, cos: { 'ep-r1': 0.7, 'ep-r2': 0.6, 'ep-r3': 0.5 }, poolRank: { 'ep-r1': 1, 'ep-r2': 2, 'ep-r3': 3 }, pool: 3 })
  ok(rerankCached(root, q)?.scores?.['ep-r1'] === 0.91, 'rerankCached：种入后可读（按 root+query 哈希）')
  const on = searchMemories(root, q, { rerankEnabled: true, rerankPool: 3, rerankMinScore: 0.5, rerankMaxAdmit: 1 })
  // order: ep-r1(0.91, 普通) 占掉 1 个名额；ep-r2 低于门槛；ep-r3(pinned, 0.8) 不占名额 → 两条都进；pinned 排最前
  eq(ids(on), ['ep-r3', 'ep-r1'], 'rerank：过门槛的候选按分放行（普通占名额、pinned 不占名额且排最前）')
  const r1 = on.hits.find((h) => h.id === 'ep-r1')
  ok(r1?.rerankOnly === true && r1?.why?.rerank?.score === 0.91 && r1?.why?.rerank?.admitted === true, 'rerank：新增条目带 rerankOnly 与 why.rerank 审计')
  ok(!ids(on).includes('ep-r2'), 'rerank：低于 minScore 的候选不放行')

  const strict = searchMemories(root, q, { rerankEnabled: true, rerankMinScore: 0.95, rerankMaxAdmit: 2 })
  eq(ids(strict), [], 'rerank：minScore 调高后无人过线 → 不新增')
  const zero = searchMemories(root, q, { rerankEnabled: true, rerankMinScore: 0.5, rerankMaxAdmit: 0 })
  eq(ids(zero), ['ep-r3'], 'rerank：maxAdmit=0 → 普通候选全不放行（pinned 仍可必注）')
  const off = searchMemories(root, q, { rerankEnabled: false })
  eq(ids(off), ids(plain), 'rerank：显式关 → 有缓存也不生效')

  resetReranker()
  ok(rerankCached(root, q) === null, 'resetReranker：清缓存')
  const offAfterReset = searchMemories(root, q, { rerankEnabled: true, rerankMinScore: 0.5, rerankMaxAdmit: 2 })
  eq(ids(offAfterReset), ids(plain), 'resetReranker：清缓存后回到 fail-open')

  // 已有词法命中时：rerank 只改排序与补分，不删命中；进池且分数高的排前面
  const q2 = '导航栏间距'
  const lexOnly = searchMemories(root, q2, { rerankEnabled: false })
  ok(ids(lexOnly).includes('ep-r2'), 'rerank：词法命中 ep-r2')
  resetReranker()
  seedRerankEntry(root, q2, { at: Date.now(), order: ['ep-r1', 'ep-r2'], scores: { 'ep-r1': 0.95, 'ep-r2': 0.4 }, cos: {}, poolRank: {}, pool: 2 })
  const reordered = searchMemories(root, q2, { rerankEnabled: true, rerankMinScore: 0.5, rerankMaxAdmit: 2 })
  ok(ids(reordered).includes('ep-r2') && ids(reordered).includes('ep-r1'), 'rerank：原词法命中保留 + 高分候选补入')
  eq(ids(reordered)[0], 'ep-r1', 'rerank：rerank 分高的排前面')
  ok(reordered.hits.find((h) => h.id === 'ep-r2')?.why?.rerank?.score === 0.4, 'rerank：原命中回写 why.rerank.score')
  rmSync(root, { recursive: true, force: true })
}

// ── warmRerank 的安静失败路径 ────────────────────────────────────────────
{
  resetReranker()
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-rr-warm-'))
  eq(await warmRerank(root, '任何问题', null, { enabled: false }), null, 'warmRerank：关开关 → null 不抛')
  eq(await warmRerank(root, '任何问题', { enabled: false }, { enabled: true }), null, 'warmRerank：语义关 → null 不抛')
  eq(rerankCached(root, '任何问题'), null, 'warmRerank：失败不写缓存')
  ok(rerankModelDir(root).includes('.models') && rerankModelDir(root).includes('bge-reranker-base'), 'rerankModelDir：模型目录 .models/bge-reranker-base')
  ok(RERANK_DEFAULTS.enabled === false, 'RERANK_DEFAULTS：默认关闭')
  rmSync(root, { recursive: true, force: true })
}

function sec(cond, name) { ok(cond, name) }

console.log(`\nrerank.test: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)

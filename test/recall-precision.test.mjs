/**
 * P1 召回精度回归：原文短触发词、滑动 bigram 去重、偏好意图闸、别名辅助计票。
 * 这些规则只收紧「弱证据也注入」的路径；真实命中（标题/触发/正文/别名有支撑）必须保留。
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

import { tokenize, scoreDoc, rawTriggerHits, matchedAliasHits } from '../lib/lexical.js'
import {
  episodeEvidence, independentEvidence, passesEpisodeEvidence,
  passesPreferenceIntent, searchMemories, DEFAULTS
} from '../lib/router.js'
import { resetAliasesCache } from '../lib/aliases.js'
import { runtimePaths, writeJsonlAtomic } from '../lib/fs.js'

const roots = []
function newRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-precision-'))
  roots.push(root)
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

let passed = 0
try {
  // ── 1. 两字中文 trigger：bigram 切不出整词，但原文里明明出现了，不能丢 ──
  {
    const q = '京都赏樱住哪里方便'
    const qt = new Set(tokenize(q))
    assert.equal(qt.has('京都'), false, '前提：bigram 分词不会产出完整的两字词京都')
    assert.deepEqual(rawTriggerHits(qt, ['京都'], q), ['京都'])
    assert.deepEqual(rawTriggerHits(qt, ['京都'], ''), [], '没有原文时不凭空兜底')
    assert.deepEqual(rawTriggerHits(qt, ['京都杯'], q), [], '不能把更长 trigger 的前半截当命中')
    assert.deepEqual(rawTriggerHits(new Set(tokenize('cnpm install')), ['pnpm'], 'cnpm install'), [], 'ASCII 标识符不能子串误撞')
    const scored = scoreDoc(qt, { title: '', triggers: ['京都'], tags: [] }, { queryText: q })
    assert.equal(scored.breakdown.triggerHits, 1)
    assert.equal(scored.score, 3, '原文兜底的完整 trigger 按真实 trigger 计 3 分')
    assert.equal(scored.matched, true)
    passed++
  }

  // ── 2. 同一段中文词的滑动窗口只算一条证据；真正分开的词区仍各算一条 ──
  {
    assert.deepEqual(independentEvidence(['保温', '温杯'], '怎么清洗保温杯的茶垢'), ['保温'], '三字词的两个重叠 bigram 合一')
    assert.deepEqual(independentEvidence(['京都', '赏樱'], '京都赏樱住哪里方便'), ['京都', '赏樱'], '两个独立词都保留')
    assert.deepEqual(independentEvidence(['gpu', 'pnpm'], '装 pnpm 之前先看 gpu 型号'), ['gpu', 'pnpm'], '两个独立 ASCII 标识都保留')
    assert.equal(passesEpisodeEvidence(independentEvidence(['保温', '温杯'], '怎么清洗保温杯的茶垢'), { evidenceMinTokens: 2 }), false)
    assert.equal(passesEpisodeEvidence(['gpu'], { evidenceMinTokens: 2 }), true, '单个明确 ASCII 标识仍保留旧例外')
    const ep = { title: '京都赏樱行程', summary: '', triggers: ['京都'], tags: [] }
    const evidence = episodeEvidence(new Set(tokenize('京都赏樱住哪里方便')), ep, null, { query: '京都赏樱住哪里方便' })
    assert.ok(evidence.includes('京都') && evidence.includes('赏樱'))
    assert.equal(passesEpisodeEvidence(evidence, { evidenceMinTokens: 2 }), true)
    passed++
  }

  // ── 3. 别名只是辅助：无论多个 mined bigram 还是长 phrase，都不能自己越过阈值 3 ──
  {
    const qt = new Set(tokenize('这个文档写作的口径'))
    const mined = ['文档', '档写', '写作']
    assert.ok(matchedAliasHits(qt, mined).length >= 2, '前提：同一段词确实会撞上多个 mined token')
    const aliasOnly = scoreDoc(qt, { title: '', triggers: [], tags: [], aliasTriggers: mined }, { threshold: 3 })
    assert.equal(aliasOnly.breakdown.aliasHits, 1, '所有别名累计只给一票')
    assert.equal(aliasOnly.score, 2)
    assert.equal(aliasOnly.matched, false, '只靠别名不能自己过阈值')
    const phraseOnly = scoreDoc(qt, { title: '', triggers: [], tags: [], aliasTriggers: ['文档写作'] }, { threshold: 3 })
    assert.equal(phraseOnly.breakdown.aliasHits, 1, '三字以上别名切出的重叠 bigram 也只算一票')
    assert.equal(phraseOnly.matched, false)
    const assisted = scoreDoc(qt, { title: '写作口径', triggers: [], tags: [], aliasTriggers: mined }, { threshold: 3 })
    assert.equal(assisted.breakdown.aliasHits, 1)
    assert.equal(assisted.matched, true, '别名 + 真实标题命中可以作为辅助达标')
    const sep = scoreDoc(new Set(tokenize('修订版本')), { title: '', triggers: ['修订'], tags: [], aliasTriggers: ['修订'] }, { threshold: 3 })
    assert.equal(sep.breakdown.aliasHits, 0, '与自身 trigger 同名的那一条不再算别名')
    const ep = { title: '', summary: '', triggers: [], tags: [] }
    assert.equal(episodeEvidence(qt, ep, null, { query: '这个文档写作的口径', aliases: mined }).length, 1, '别名对情节证据闸最多补一条')
    passed++
  }

  // ── 4. 偏好意图闸：只拦无个人线索的泛问句 ──
  {
    const weak = { breakdown: { triggerHits: 1, aliasHits: 0 } }
    assert.equal(passesPreferenceIntent('咖啡怎么喝才健康？', weak), false)
    assert.equal(passesPreferenceIntent('咖啡和茶有什么区别', weak), false)
    assert.equal(passesPreferenceIntent('推荐下咖啡', weak), true, '不是问句时不拦')
    assert.equal(passesPreferenceIntent('我平时喜欢怎么喝咖啡？', weak), true, '第一人称偏好线索保留')
    assert.equal(passesPreferenceIntent('咖啡怎么喝才健康？', { breakdown: { triggerHits: 2, aliasHits: 0 } }), true, '多个独立 trigger 更可信')
    assert.equal(passesPreferenceIntent('咖啡怎么喝才健康？', { score: 13, breakdown: { triggerHits: 1, aliasHits: 0 } }), true, '高分（例如经语义补分）不按弱命中拦')
    assert.equal(passesPreferenceIntent('咖啡怎么喝才健康？', weak, { explicitSearch: true }), true, '显式搜索不拦')
    assert.equal(passesPreferenceIntent('咖啡怎么喝才健康？', weak, { prefIntentGate: false }), true, '可关闭该闸回退')
    assert.equal(passesPreferenceIntent('pnpm 怎么配置', weak, {}, { triggers: ['pnpm'] }), true, '精确 ASCII 技术标识符触发保留')
    assert.equal(passesPreferenceIntent('github 怎么配置', weak, {}, { triggers: ['git'] }), false, 'ASCII 标识符按完整 token 比，不能子串豁免')
    assert.equal(passesPreferenceIntent('汇报要求是什么', weak), true, '明确询问规范/要求本身时保留单触发命中')
    assert.equal(passesPreferenceIntent('需要清理缓存吗？', weak), false, '泛化的“需要”不等同于询问个人要求')
    passed++
  }

  // ── 5. 检索闭环：泛问句不拿个人拿铁偏好当事实；本人偏好问题与显式搜索仍召回 ──
  {
    const root = newRoot()
    const p = runtimePaths(root)
    const now = '2026-12-01T00:00:00.000Z'
    writeJsonlAtomic(p.preferencesFile, [
      { id: 'pref-coffee', kind: 'pref', key: '咖啡口味', value: '用户平时喜欢喝拿铁，不喜欢美式，也不喝黑咖啡。', triggers: ['咖啡'], tags: [], scope: 'global', status: 'active', pinned: false, createdAt: now, updatedAt: now },
      { id: 'pref-coffee2', kind: 'pref', key: '喝咖啡的习惯', value: '下午喝咖啡会睡不着，所以只在上午喝。', triggers: ['咖啡'], tags: [], scope: 'global', status: 'active', pinned: false, createdAt: now, updatedAt: now }
    ])
    const general = searchMemories(root, '咖啡怎么喝才健康？', { ...DEFAULTS })
    assert.equal(general.hits.some((h) => h.kind === 'pref' || h.kind === 'habit'), false, '泛问句不注入两条咖啡偏好')
    const personal = searchMemories(root, '我平时喜欢怎么喝咖啡？', { ...DEFAULTS })
    assert.ok(personal.hits.some((h) => h.id === 'pref-coffee'), '第一人称偏好问题仍召回')
    const explicit = searchMemories(root, '咖啡怎么喝才健康？', { ...DEFAULTS, explicitSearch: true })
    assert.ok(explicit.hits.some((h) => h.id === 'pref-coffee'), '显式搜索仍能查到')
    passed++
  }

  console.log(`recall-precision: ${passed}/5 groups passed`)
} finally {
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best-effort temp cleanup */ }
  }
}

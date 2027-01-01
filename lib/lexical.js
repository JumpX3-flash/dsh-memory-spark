/**
 * v0.1 纯词法检索（docs/03-spec §6 / D8）。
 *
 * 为什么不上向量：
 * - 记忆区规模小（几十~几百条），词法已足够；embedding 需要网络或本地模型，
 *   会把"开场 0 成本"变成"开场先算向量"，与 D5 的零注入/低延迟目标冲突。
 * - 词法可解释、可 grep、可复现，坏了能一眼看出是 trigger 没命中。
 *
 * 打分（文档侧字段 -> 权重）：trigger 3 / title 2 / tag 1 / scope 命中 +2 / pinned 必注。
 * 阈值 3：任一 trigger 命中即达标；只靠 tag 命中（1 分）不够，避免噪声。
 */

const ASCII_WORD = /[a-z0-9][a-z0-9_+.#-]{1,}/g
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g

import { cjkTokens, keepAsciiToken } from './lexical-stopwords.js'

/** 是否含 CJK 字符。 */
export function hasCjk(text) {
  return /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text || '')
}

/**
 * 切词：ASCII 词（长度>=2）+ 中文 bigram（单字 run 保留单字）。
 * 中文用 bigram 是为了不上分词器也能有合理的召回粒度（"归档"→"归档"）。
 */
// 检索是每轮都要跑的热路径：同一条记忆的标题/触发词/摘要会被反复切词。
// 切词是纯函数，按规范化文本做有界缓存；返回的数组只读（调用方只遍历或转 Set）。
// 不缓存整份记忆或检索结果，所以记忆更新后下一次查询立即看到新内容，没有失效竞态。
const TOKEN_CACHE_MAX = 4096
const tokenCache = new Map()

export function tokenize(text) {
  const key = String(text || '').toLowerCase()
  if (!key) return []
  const hit = tokenCache.get(key)
  if (hit) return hit
  const out = Object.freeze([...new Set(tokenizeAll(key))])
  if (tokenCache.size >= TOKEN_CACHE_MAX) tokenCache.delete(tokenCache.keys().next().value)
  tokenCache.set(key, out)
  return out
}

/** 测试/诊断用：当前切词缓存条目数。 */
export function lexicalCacheSize() { return tokenCache.size }

/**
 * 切词但保留重复（t20-F1）：`tokenize` 用 Set 去重，直接拿来做词频统计永远是 1 次，
 * 导致"高频 bigram(≥2)"永不成立、triggers 只能退化成标题词。
 */
export function tokenizeAll(text) {
  const out = []
  const s = String(text || '').toLowerCase()
  if (!s) return out
  for (const match of s.match(ASCII_WORD) || []) {
    if (keepAsciiToken(match)) out.push(match)
  }
  // E18b：CJK 走"停用字切段 + 段内 bigram"，不再对整段 run 滑动（避免 档后/后的 碎片）。
  for (const run of s.match(CJK_RUN) || []) out.push(...cjkTokens(run))
  return out
}

/** 词频统计（archive 生成 triggers 用）。 */
export function tokenFrequency(text, limit = 16) {
  const counts = new Map()
  for (const token of tokenizeAll(text)) counts.set(token, (counts.get(token) || 0) + 1)
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([token, count]) => ({ token, count }))
}

/**
 * 打分权重。`alias` 是 v6 的「说法映射」（lib/aliases.js 挖出来的个人词表）：
 * 比真 trigger（3）低一档，避免一句「你上次那个表格」把不相关的条目全拉起来；
 * 单个别名命中（2）也够不到阈值（3），至少要再叠一个 title/tag 命中。
 */
const WEIGHTS = { trigger: 3, title: 2, tag: 1, scope: 2, alias: 2, summary: 1 }
const CJK_ONLY = /^[\u3400-\u4dbf\u4e00-\u9fff]+$/

function asArray(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string')
  if (typeof value === 'string') return value ? [value] : []
  return []
}

function hitsOf(queryTokens, fieldTokens) {
  if (!queryTokens.size || !fieldTokens.length) return 0
  let hits = 0
  for (const token of fieldTokens) if (queryTokens.has(token)) hits++
  return hits
}

/**
 * 原文兜底：停用字切段会把“京都”整词切没（京都 → 空），于是 trigger 明明逐字出现在
 * query 里却一分不得。只对「纯中文、至少两字、现有 token 一个都没命中」的完整 trigger
 * 做原文包含检查；ASCII 走标识符边界，绝不能拿 git 去命中 github。
 * 返回被兜底救起的 trigger 原文（小写），供打分与证据门槛共用，避免两处口径漂移。
 */
export function rawTriggerHits(queryTokens, triggers, queryText) {
  const rawQuery = String(queryText || '').toLowerCase()
  if (!rawQuery) return []
  const rescued = new Set()
  for (const trigger of asArray(triggers)) {
    const phrase = trigger.trim().toLowerCase()
    if (!CJK_ONLY.test(phrase) || phrase.length < 2) continue
    const ownTokens = tokenize(phrase)
    if (ownTokens.some((t) => queryTokens.has(t))) continue
    if (rawQuery.includes(phrase)) rescued.add(phrase)
  }
  return [...rescued]
}

/**
 * 命中的别名条目列表（每条别名最多算一票）。不能按别名切出的 bigram 计数。
 * 注意：自动挖出的别名本身就是 bigram token，「文档写作」会被拆成文档/档写/写作多条；
 * 所以这里只负责返回命中了哪些条目，具体给几分由调用方封顶（当前封顶 1 票）。
 * 与自身 trigger/title/tag 重合的 token 不再算别名（避免同一概念重复计分）。
 */
export function matchedAliasHits(queryTokens, aliases, coveredTokens = new Set()) {
  const out = []
  for (const raw of asArray(aliases)) {
    const phrase = raw.trim()
    if (!phrase) continue
    const fresh = tokenize(phrase).filter((t) => !coveredTokens.has(t))
    if (fresh.length && fresh.some((t) => queryTokens.has(t))) out.push(phrase)
  }
  return out
}

/**
 * 给一条记忆打分。doc 形状：{ triggers?, title?, tags?, scope? , pinned? }
 *
 * ISSUE-5（04b 补测发现）：trigger 也必须切词后再比。旧实现拿 trigger 原文直接和 query 的
 * bigram token 比，只有 1–2 字 trigger（"记忆""归档"）能命中，3 字以上（"包管理器""记忆插件"）
 * 永远比不中 → 真实偏好整条召回失败。现在 trigger 走同一个 tokenize()，并去重 + 封顶 3 次，
 * 避免一个多词 trigger 把分数刷爆。
 * options.queryText 是可选原文：仅用来捞回被停用字切段切没的纯中文 trigger。
 * @returns {{score:number, breakdown:object, matched:boolean}}
 */
export function scoreDoc(queryTokens, doc, options = {}) {
  const threshold = options.threshold ?? 3
  const triggers = asArray(doc?.triggers)
  const titleTokens = tokenize(doc?.title || '')
  const tagTokens = asArray(doc?.tags).flatMap((t) => tokenize(t))
  const scopeTokens = asArray(typeof doc?.scope === 'string' ? [doc.scope] : doc?.scope).flatMap((t) => tokenize(t))

  const triggerTokens = [...new Set(triggers.flatMap((t) => tokenize(t)))]
  const rawTriggerCount = rawTriggerHits(queryTokens, triggers, options.queryText).length
  const triggerHits = Math.min(hitsOf(queryTokens, triggerTokens) + rawTriggerCount, 3)
  const titleHits = hitsOf(queryTokens, titleTokens)
  const tagHits = hitsOf(queryTokens, tagTokens)
  const scopeHits = hitsOf(queryTokens, scopeTokens)
  // 别名 token 与自身 trigger/title/tag 重复时不再计一次（否则同一个词被算两遍）
  const covered = new Set([...triggerTokens, ...titleTokens, ...tagTokens])
  const aliasTriggers = asArray(doc?.aliasTriggers)
  const aliasTokens = [...new Set(aliasTriggers.flatMap((t) => tokenize(t)))].filter((t) => !covered.has(t))
  // 别名是「辅助说法」，不能自己把候选抬过注入阈值：无论 mined 出多少相邻 bigram，
  // 也无论调用方手动给几个别名，单靠别名的贡献最多 2 分（1 票），到不了默认阈值 3。
  const aliasHits = Math.min(matchedAliasHits(queryTokens, aliasTriggers, covered).length, 1)
  // v1.2（2026-12-20）：「用户当时怎么问的」（summary 里的需求原文）也入打分。
  // 权重 1、封顶 3——单靠 summary 要命中 3 个不同 token 才够阈值（3），不给结论里的泛词开后门；
  // 已被 trigger/title/tag/alias 覆盖的 token 不再重复计分。
  const summaryCovered = new Set([...covered, ...aliasTokens])
  const summaryTokens = [...new Set(tokenize(doc?.summary || ''))].filter((t) => !summaryCovered.has(t))
  const summaryHits = Math.min(hitsOf(queryTokens, summaryTokens), 3)

  const score =
    WEIGHTS.trigger * triggerHits +
    WEIGHTS.title * titleHits +
    WEIGHTS.tag * tagHits +
    (scopeHits > 0 ? WEIGHTS.scope : 0) +
    WEIGHTS.alias * aliasHits +
    WEIGHTS.summary * summaryHits

  return {
    score,
    breakdown: { triggerHits, titleHits, tagHits, scopeHits, aliasHits, summaryHits },
    matched: score >= threshold || (doc?.pinned === true && triggerHits + titleHits > 0)
  }
}

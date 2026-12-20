/**
 * v4 ③ 长会话话题切分（「拆书」）：一条 episode 下面按话题拆出子段（topics），
 * 每段有自己的标题、摘要与触发词（能被独立命中），父 episode 的摘要/触发词/ID 全不变。
 *
 * 为什么是纯规则：只在归档结晶时（digestSession）跑一次、零模型零网络零延迟；
 * 旧 episode（没有 topics 字段）检索/下钻/面板全走老路径 —— 向后兼容。
 *
 * 切分只看「用户消息」：
 *   1. 显式切换词（另外/顺便问/换个话题/还有个问题…）→ 一定切；
 *   2. 语义漂移：足够长的新消息 + 与当前话题几乎无共同实词 + 无回指词（刚才/上面/这个/它…）→ 切；
 *   3. 明确接续（那…/继续/然后/还有这个…）或过短的消息 → 不切。
 * 切完做两件事：极小段并入邻段；超过 MAX_TOPICS 时把相邻最小的一对反复合并。
 */

import { clean, truncateChars } from './protocol.js'
import { tokenize, tokenFrequency } from './lexical.js'
import { splitSegments } from './lexical-stopwords.js'
import { cleanTitle, looksPolluted, sanitizeTriggers, classifyDoc, domainTriggerTokens } from './classify.js'

export const MAX_TOPICS = 8
export const TOPIC_TITLE_MAX = 28
export const TOPIC_SUMMARY_MAX = 200
/** 短于这个长度的用户消息不触发「语义漂移」切分（多半是追问/确认）。 */
const MIN_SWITCH_CHARS = 12
/** 新消息与当前话题实词重合率低于它 → 判为换了话题。 */
const OVERLAP_SPLIT_BELOW = 0.08
/** 极小段阈值：整段用户字数（CJK）不足它 → 并入邻段。 */
const MIN_SEGMENT_USER_CHARS = 14

/** 显式切换词（只认句首）。 */
const SWITCH_RE = /^(?:另外|对了[，,。\s]|对了$|顺便(?:问|说|看|提|帮)?|换个话题|换一个话题|换个问题|换个思路|题外话|突然想到|再问一个|下一个问题|另一个问题|有个新问题|新问题|还有个?问题|还有一个|还有一点|还有件事|说个别的)/
/** 明确接续词（只认句首）：出现就不做语义漂移切分。 */
const CONTINUE_RE = /^(?:那|这|它|其|继续|然后|接着|那么|所以|但是|不过|以及|还有这|同样|刚才|上面|前面|那个|比如|例如|至于|如果|假如|一旦|同时|并且|而且|对此|关于|针对|把|将|先|还有)/
/** 回指：出现在句首附近说明在说前面的话题，不算换题。 */
const ANAPHORA_RE = /(?:刚才|刚刚|上面|前面|之前|你说的|你提到|这个|那个|它|上述|该方案|上一条|上一|此前的)/

const ASCII_STOP = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'you', 'are', 'was', 'not', 'have', 'from', 'will',
  'can', 'all', 'but', 'its', 'our', 'has', 'had', 'were', 'been', 'they', 'their', 'there', 'what',
  'how', 'why', 'when', 'where', 'which', 'who', 'please', 'help', 'could', 'would', 'should',
  'does', 'just', 'like', 'about', 'into', 'than', 'then', 'them', 'some', 'more', 'very', 'also',
  'only', 'over', 'such', 'you', 'your', 'use', 'using', 'used', 'tell', 'make', 'want', 'need'
])
const CJK_GENERIC = new Set([
  '一下', '这个', '那个', '什么', '怎么', '可以', '请问', '没有', '一个', '我们', '你们', '现在',
  '然后', '因为', '所以', '但是', '如果', '应该', '需要', '如何', '是否', '能否', '或者', '还是',
  '已经', '这样', '那样', '时候', '问题', '东西', '地方', '结果', '需求', '工具', '麻烦', '谢谢',
  '好的', '明白', '以及', '并且', '而且', '不过', '只是', '其实', '主要', '具体', '看看', '说说',
  '帮我', '帮忙', '想问', '还有', '另外', '简单', '直接', '告诉', '解释', '介绍', '比较', '一下'
])

/** 实词 token（去虚词/通用词），用于重合率与触发词。 */
function contentTokens(text) {
  const out = new Set()
  for (const t of tokenize(text || '')) {
    if (ASCII_STOP.has(t) || CJK_GENERIC.has(t)) continue
    if (/^[a-z0-9]/.test(t) && t.length < 2) continue
    out.add(t)
  }
  return out
}

/**
 * 还原按时间顺序的消息序列。新数据用 features.exchanges（extractFeatures 逐条记的 role+text）；
 * 旧/手写 features 只有 userTexts/assistantTexts 时按出现顺序交错还原（近似）。
 */
export function exchangesOf(features) {
  const ex = features && features.exchanges
  if (Array.isArray(ex) && ex.length) {
    return ex
      .filter((x) => x && (x.role === 'user' || x.role === 'assistant') && typeof x.text === 'string' && x.text.trim())
      .map((x) => ({ role: x.role, text: x.text }))
  }
  const users = Array.isArray(features?.userTexts) ? features.userTexts : []
  const assts = Array.isArray(features?.assistantTexts) ? features.assistantTexts : []
  const out = []
  const n = Math.max(users.length, assts.length)
  for (let i = 0; i < n; i++) {
    if (users[i] && String(users[i]).trim()) out.push({ role: 'user', text: String(users[i]) })
    if (assts[i] && String(assts[i]).trim()) out.push({ role: 'assistant', text: String(assts[i]) })
  }
  return out
}

function newSegment() {
  return { items: [], tokens: new Set(), userCount: 0, userChars: 0, asstCount: 0, firstUserOrdinal: 0, explicit: false }
}

function absorb(a, b) {
  // 把 b 并进 a（保持消息顺序）；返回 a
  for (const it of b.items) a.items.push(it)
  for (const t of b.tokens) a.tokens.add(t)
  a.userCount += b.userCount
  a.userChars += b.userChars
  a.asstCount += b.asstCount
  if (!a.firstUserOrdinal) a.firstUserOrdinal = b.firstUserOrdinal
  return a
}

function splitReason(text, toks, cur) {
  if (!cur.userCount) return ''
  const head = String(text || '').trim()
  if (!head) return ''
  if (SWITCH_RE.test(head)) return 'switch'
  if (CONTINUE_RE.test(head)) return ''
  if (head.length < MIN_SWITCH_CHARS || toks.size < 2 || cur.tokens.size < 2) return ''
  if (ANAPHORA_RE.test(head.slice(0, 16))) return ''
  let overlap = 0
  for (const t of toks) if (cur.tokens.has(t)) overlap++
  return overlap / toks.size < OVERLAP_SPLIT_BELOW ? 'drift' : ''
}

/**
 * 把消息序列切成话题段（不生成摘要）。导出来便于单测直接看切分结果。
 * @returns {{items:Array<{role:string,text:string}>, userCount:number, userChars:number, asstCount:number, tokens:Set<string>}[]}
 */
export function splitTopicSegments(features) {
  const ex = exchangesOf(features)
  if (!ex.length) return []
  const segs = []
  let cur = newSegment()
  let ordinal = 0
  for (const item of ex) {
    if (item.role === 'user') {
      ordinal++
      const toks = contentTokens(item.text)
      const reason = cur.items.length ? splitReason(item.text, toks, cur) : ''
      if (reason) {
        segs.push(cur)
        cur = newSegment()
        // 只有「显式切换词」开的段才受保护不被极小段合并规则吞掉
        if (reason === 'switch') cur.explicit = true
      }
      if (!cur.firstUserOrdinal) cur.firstUserOrdinal = ordinal
      cur.items.push(item)
      cur.userCount++
      cur.userChars += item.text.length
      for (const t of toks) cur.tokens.add(t)
    } else {
      cur.items.push(item)
      cur.asstCount++
    }
  }
  if (cur.items.length) segs.push(cur)

  // 极小段并入前一段（第一段太小则并入后一段）
  const merged = []
  for (const seg of segs) {
    if (!seg.userCount && merged.length) { absorb(merged[merged.length - 1], seg); continue }
    if (!seg.explicit && seg.userCount && seg.userChars < MIN_SEGMENT_USER_CHARS && merged.length) { absorb(merged[merged.length - 1], seg); continue }
    merged.push(seg)
  }
  if (merged.length >= 2 && merged[0].userCount && merged[0].userChars < MIN_SEGMENT_USER_CHARS && !merged[0].explicit && !merged[1].explicit) {
    merged[1] = absorb(merged[1], merged[0])
    // absorb(b,a) 会把 a 的消息追加在 b 后面；第一段在前，需要重排回时间顺序
    merged[1].items = [...merged[0].items, ...merged[1].items.filter((x) => !merged[0].items.includes(x))]
    merged.shift()
  }
  // 超过上限：反复把「相邻两段合计用户字数最小」的一对合并
  while (merged.length > MAX_TOPICS) {
    let pick = 0
    let best = Infinity
    for (let i = 0; i + 1 < merged.length; i++) {
      const cost = merged[i].userChars + merged[i + 1].userChars
      if (cost < best) { best = cost; pick = i }
    }
    const a = merged[pick]
    const b = merged[pick + 1]
    absorb(a, b)
    merged.splice(pick + 1, 1)
  }
  return merged
}

/** 标题取词：ASCII 词 + CJK 段（≤6 字段整段保留，长段内 bigram）——与 archive.titleWords 同口径。 */
function topicTitleWords(text) {
  const s = String(text || '').toLowerCase()
  const out = []
  for (const word of s.match(/[a-z][a-z0-9_.-]+/g) || []) if (word.length >= 2) out.push(word)
  for (const run of s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) || []) {
    for (const seg of splitSegments(run)) {
      if (seg.length < 2) continue
      if (seg.length <= 6) { out.push(seg); continue }
      for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2))
    }
  }
  return out
}

/** 结论取尾 1–2 句（不 import archive 以免循环依赖）。 */
function tailConclusion(text, max) {
  const s = clean(text || '', 2000)
  if (!s) return ''
  const sents = s.split(/(?<=[。！？!?；;\n])|\n+/).map((x) => x.trim()).filter(Boolean)
  if (!sents.length) return ''
  return truncateChars(sents.slice(-2).join(''), max)
}

function topicFromSegment(seg, index, episodeId, parentTitle) {
  const users = seg.items.filter((x) => x.role === 'user').map((x) => x.text)
  const assts = seg.items.filter((x) => x.role === 'assistant').map((x) => x.text)
  const first = clean(users[0] || '', 120)
  const rawTitle = cleanTitle(first) || cleanTitle(parentTitle) || `话题 ${index + 1}`
  const title = truncateChars(rawTitle, TOPIC_TITLE_MAX)
  const need = truncateChars(first, 80)
  let conclusion = ''
  for (let i = assts.length - 1; i >= 0; i--) {
    if (looksPolluted(assts[i])) continue
    const c = tailConclusion(assts[i], 90)
    if (c) { conclusion = c; break }
  }
  const summary = truncateChars([need ? `需求：${need}` : '', conclusion ? `结论：${conclusion}` : ''].filter(Boolean).join('；'), TOPIC_SUMMARY_MAX)
  const cls = classifyDoc({ title, summary, triggers: [], scope: '' })
  const hot = tokenFrequency([...users.slice(0, 3), ...assts.slice(-2)].join(' '), 60)
    .filter((x) => x.count >= 2 && /[\u3400-\u4dbf\u4e00-\u9fff]/.test(x.token))
    .map((x) => x.token)
  const triggers = sanitizeTriggers([
    ...topicTitleWords(title).slice(0, 8),
    ...hot.slice(0, 8),
    ...domainTriggerTokens(cls.domains, cls.keywords)
  ]).slice(0, 18)
  return {
    id: `${episodeId}#t${index + 1}`,
    index: index + 1,
    title,
    summary,
    triggers,
    domains: cls.domains,
    userCount: seg.userCount,
    userChars: seg.userChars,
    firstUserOrdinal: seg.firstUserOrdinal
  }
}

/**
 * 生成一条 episode 的话题子节点列表。
 * 单话题会话返回 []（调用方不写 topics 字段 → 老数据结构原样）。
 * @param {object} features
 * @param {{id?:string, title?:string}} meta
 */
export function buildTopics(features, { id = '', title = '' } = {}) {
  const segs = splitTopicSegments(features)
  if (segs.length < 2) return []
  const out = []
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    if (!seg.userCount && !seg.asstCount) continue
    out.push(topicFromSegment(seg, i, id || 'ep', title))
  }
  return out.length >= 2 ? out : []
}

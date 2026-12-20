/**
 * 中文停用字与词边界（v3 §17.2 K2 / E18b）。
 *
 * 目的：`tokenizeAll` 对 CJK run 做滑动 bigram 时会产出 `档后 / 后的 / 的对`
 * 这类跨词碎片（"归档后的对话"），污染 triggers 与检索。这里把停用表和
 * "按停用字切段、只在段内出 bigram"的规则单独放一个文件，便于用户增补。
 *
 * 规则（与 11-v3-knowledge-spec §17.2 一致）：
 *   1. 段 = CJK run 按 STOP_CHARS 切开的连续实词；
 *   2. 段长 ≥2 → 段内相邻 bigram；段长 1 → 只有整个 run 就是单字时才保留；
 *   3. 单字若属 STOP_CHARS → 丢弃（切段后自然不出现）。
 *
 * 注意：这是"词边界近似"，不是分词器；宁少不错——多出的碎片只会降低精度。
 */

/** 停用字：虚词/代词/介词/连词/叹词，见规格 §17.2 规则 1（可增补，勿删）。 */
export const STOP_CHARS =
  '的了是在我你他她它这那就都也和与对把被让给从到当后前时有无不没要会能可请帮们吗呢吧啊呀着过地得而或及其之为以于上下里个些么什怎如若'

const STOP_SET = new Set([...STOP_CHARS])

/** 是否停用字。 */
export function isStopChar(ch) {
  return STOP_SET.has(ch)
}

/**
 * 把一个 CJK run 按停用字切成实词段（保留顺序，丢弃空段）。
 * "归档后的对话" → ['归档', '话']
 */
export function splitSegments(run) {
  const out = []
  let cur = ''
  for (const ch of String(run || '')) {
    if (STOP_SET.has(ch)) {
      if (cur) out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

/**
 * 生成一个 CJK run 的 token（E18b 主入口，lexical.tokenizeAll 调用）。
 * - run 长 1：非停用字保留单字；停用字丢弃。
 * - run 长 ≥2：按段出 bigram；单字段丢弃（来自更长的词边界，属碎片）。
 */
export function cjkTokens(run) {
  const text = String(run || '')
  if (!text) return []
  if (text.length === 1) return STOP_SET.has(text) ? [] : [text]
  const out = []
  for (const seg of splitSegments(text)) {
    if (seg.length < 2) continue
    for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2))
  }
  return out
}

/**
 * ASCII/路径类 token 过滤（§17.2 规则 4）：
 * 纯数字、URL/路径片段（含 / \ :）、超长串（>24）都不进 token 流。
 */
export function keepAsciiToken(token) {
  const t = String(token || '')
  if (t.length < 2 || t.length > 24) return false
  if (/^\d+$/.test(t)) return false
  if (/[/\\:]/.test(t)) return false
  return true
}

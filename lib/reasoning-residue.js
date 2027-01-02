// 思考过程残留（reasoning residue）判据：给「无原始日志可重刷」的旧 episode 做存量清理用。
// 背景：lib/protocol.js 的 messageText 曾把 assistant 的 reasoning 块拼进正文；有日志的行重刷即可，
// 没有日志的行只能按文本形态摘除明显是「模型独白」的段落。判据保守：中文正式答复、表格、链接不动。
// 纯函数、无 I/O，可单测（test/reasoning-residue.test.mjs）。

const EN_WORDS = /\b(?:the|to|of|and|is|are|this|that|with|for|it|be|should|need|will|can|if|not|but|then|so|now|let|done|okay|hmm|maybe|wait|actually|probably|check|write|answer|reply|verify|make|add|delete|clean|fix|read|run|test|great|good|valid|final|user|assistant|we|our|my|you|your|have|has|was|were|do|does|did|just|still|only|also|again|first|next|last)\b/gi
const META_EN = /\b(?:Let me|Let us|Let's|I should|I need|I will|I'll|I'm|I think|I can|I have|I've|I want|I don't|I cannot|We need|We should|We'll|We've|We can|We have|We don't|The user|User asks|User says|User wants|User asked|User sent|User is|User restarted|The assistant|Now I|Now write|Now emit|Now answer|Now let|Need to|Hmm|Okay|Alright|Done\.|Done,|All good|All green|Great|Excellent|Confirmed:|Final answer|Final message|Task is done|Two issues|Latest|Always|Wait|This is|That's|Actually|Probably|Perhaps|Looks good|Looks fine|Sounds good|No need|Make sure|Note that|If the|If it|If we|If you)\b/
const DIRECTIVE = /^(?:Now|Next|Then|Finally|Great|Valid|Okay|OK|Done|Good|Excellent|Perfect|Right|So|Also|Check|Write|Emit|Present|Continue|Ready|All|Two|Task|Let|Need|Confirmed|Looks|Hmm|Wait|First|Second|Both|Everything|This|That)\b/

export function latinRatio(s) {
  const latin = (s.match(/[A-Za-z]/g) || []).length
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  return latin + cjk === 0 ? 0 : latin / (latin + cjk)
}

/** 整段是否是英文推理独白 / 英文过程指令（含被 dsh-ui 代码围栏包着的推演）。 */
export function looksLikeReasoning(text) {
  const t = String(text || '').trim()
  // 结构化正文（表格 / 标题）不算
  if (/^\|/.test(t) || /^#{1,4}\s/.test(t)) return false
  // 去掉代码围栏再判：reasoning 会把 dsh-ui 围栏/命令原样推演一遍，围栏本身不算「结构化正文」
  const prose = t.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ').trim()
  if (!prose) return false
  const ratio = latinRatio(prose)
  if (ratio <= 0.12) return false
  const cjk = (prose.match(/[\u4e00-\u9fff]/g) || []).length
  const words = (prose.match(EN_WORDS) || []).length
  if (ratio > 0.35 && words >= 3) return true
  if (META_EN.test(prose)) return true
  // 短英文指令碎片（"Present." / "Now validate the second fence."）
  if (cjk === 0 && prose.length <= 80 && DIRECTIVE.test(prose)) return true
  if (ratio > 0.35 && DIRECTIVE.test(prose) && words >= 1) return true
  return false
}

/** topic 的「结论」：英文推理残留常是代码/命令碎片（无链接），比 md 段落更宽松一点。 */
export function looksLikeReasoningConclusion(text) {
  const t = String(text || '').trim()
  if (looksLikeReasoning(t)) return true
  if (t.length < 20) return false
  if (/\]\(/.test(t) || /https?:\/\//.test(t)) return false // 链接 / 图片是正常交付正文
  if (/^#{1,4}\s/.test(t)) return false
  const prose = t.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ').trim()
  if (latinRatio(prose) > 0.6 && /[A-Za-z]{3,}/.test(prose)) return true
  return false
}

/**
 * 旧版摘要的结论位叫「结果：」（现行 summarize 叫「结论：」）；返回该分句，没有则 null。
 * 2026-12-28 发现的存量漏网：md『助手结论（摘录）』早已清空（旧版没有终答块）的 12-13 历史行，
 * 行摘要里的「结果：」仍是英文推理独白——12-26 的 legacy 修复只扫了 md 摘录与 topic 结论。
 */
export function resultClauseOf(summary) {
  const m = /；(?:结果|结论)：([\s\S]*?)(?=；(?:事实|工具|轮次)：|$)/.exec(String(summary || ''))
  return m ? m[1] : null
}

/** 剥掉摘要里的「结果/结论」分句（仅在该分句判定为推理残留时用），需求/事实/工具/轮次原样保留。 */
export function stripResultClause(summary) {
  return String(summary || '').replace(/；(?:结果|结论)：[\s\S]*?(?=；(?:事实|工具|轮次)：|$)/, '')
}

/** 混合块：英文推理前缀 + 中文正式答复（如 "Done. Report: … Keep short and plain. 按我的推荐做了：…"）。 */
export function splitReasoningPrefix(text) {
  const t = String(text || '')
  const m = t.match(/^([\s\S]*?)(?=[\u4e00-\u9fff])/)
  if (!m) return null
  const prefix = m[1]
  const tokens = prefix.replace(/[`*_>#\[\]()]/g, ' ').match(/[A-Za-z][A-Za-z'’\-]{1,}/g) || []
  if (prefix.length < 20 || tokens.length < 4) return null
  const rest = t.slice(prefix.length).trim()
  if (rest.length < 20) return null
  return { prefix: prefix.trim(), rest }
}

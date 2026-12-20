/**
 * v4 ②：使用者侧写常驻摘要（规则型压缩，每轮携带，原文按需）。
 *
 * 为什么要有它：偏好/习惯区此前只在「词法命中」时才进召回块——一句「配色别太艳」
 * 未必命中「界面配色硬闸门」的 trigger，硬约束就静默失效。把全部 active 的偏好+习惯
 * 压成一份**固定预算**的一行式索引，每轮跟着召回块走；模型需要细则时用 memory_read 取原文。
 *
 * 纪律：
 *   1) 纯规则、零 LLM、确定性（同一份数据 → 同一段文字，宿主 context 的 deepEqual 才稳定）；
 *   2) 硬预算 profileDigestChars（含标题），超预算就停，绝不挤掉 recall 本体；
 *   3) 只读 active（loadPreferences 已过滤 superseded / unsuperseded_by）；读失败 fail open 返回空。
 */

import { loadPreferences } from './router.js'

export const PROFILE_DIGEST_HEADER = '### 使用者侧写（常驻摘要；完整原文用 memory_read id=<方括号内 id>）'

/** 规则压缩：折叠空白 → 截断到 max → 尽量在句读处收尾（≥60% 处）→ 去尾标点 → 加省略号。 */
export function ruleExcerpt(text, max) {
  const limit = Math.max(0, Number(max) || 0)
  if (!limit) return ''
  let t = String(text == null ? '' : text).replace(/[\s\u3000]+/g, ' ').trim()
  if (t.length <= limit) return t
  let cut = t.slice(0, limit)
  const stops = ['；', '。', '，', '、', '：', '!', '?', ';', '.', ',']
  let at = -1
  for (const s of stops) at = Math.max(at, cut.lastIndexOf(s))
  if (at >= Math.floor(limit * 0.6)) cut = cut.slice(0, at)
  cut = cut.replace(/[，、；：,.;:!?\s\u3000]+$/, '')
  return `${cut}…`
}

/**
 * 生成常驻侧写摘要。顺序：pinned 优先 → 习惯优先 → 其余保持文件原序（稳定）。
 * @param {string} root 记忆根
 * @param {object} cfg 已合并的检索配置（recallConfig 产物）
 * @returns {{text:string, ids:string[], chars:number, omitted:number}}
 */
export function buildProfileDigest(root, cfg = {}) {
  const empty = { text: '', ids: [], chars: 0, omitted: 0 }
  try {
    if (cfg.profileDigest === false) return empty
    const total = Number(cfg.profileDigestChars)
    if (!(total > 0)) return empty
    const perItem = Math.max(8, Number(cfg.profileDigestItemChars) || 40)
    const maxItems = Math.max(1, Number(cfg.profileDigestMaxItems) || 12)
    const rows = loadPreferences(root, { kind: 'all' })
    if (!rows.length) return empty
    const ordered = [...rows].sort((a, b) =>
      Number(b.pinned === true) - Number(a.pinned === true) ||
      (a.kind === 'habit' ? 0 : 1) - (b.kind === 'habit' ? 0 : 1))
    const lines = [PROFILE_DIGEST_HEADER]
    let used = PROFILE_DIGEST_HEADER.length
    const ids = []
    for (const row of ordered) {
      if (ids.length >= maxItems) break
      const title = String(row.key || row.id || '').replace(/[\s\u3000]+/g, ' ').trim().slice(0, 24)
      const excerpt = ruleExcerpt(row.value ?? row.summary ?? '', perItem)
      const line = `- [${row.id}] ${title}${excerpt ? `：${excerpt}` : ''}`
      if (used + 1 + line.length > total) break
      lines.push(line)
      used += 1 + line.length
      ids.push(row.id)
    }
    if (!ids.length) return empty
    const omitted = Math.max(0, rows.length - ids.length)
    if (omitted > 0) {
      const tail = `（另有 ${omitted} 条未列出：memory_list 查看）`
      if (used + 1 + tail.length <= total) {
        lines.push(tail)
        used += 1 + tail.length
      }
    }
    const text = lines.join('\n')
    return { text, ids, chars: text.length, omitted }
  } catch {
    return empty
  }
}

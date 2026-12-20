/**
 * 本地日历日工具（统计口径的唯一日界定义）。
 *
 * 审计流水里的时间一律是 UTC ISO 时间戳（落盘事实，不改）；但"今天/本周/单日配额"
 * 是给用户看的本地日历概念，必须按本地时区换算。直接对 ISO 串 slice(0, 10) 会在
 * 东八区 00:00–08:00 把今天的调用算到昨天，与 savings 的本地分桶对不上。
 */

export function pad2(n) {
  return String(n).padStart(2, '0')
}

/** Date → 本地时区 'YYYY-MM-DD'。 */
export function localDay(d = new Date()) {
  const date = d instanceof Date ? d : new Date(d)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/**
 * 时间戳 → 本地日历日 'YYYY-MM-DD'。
 * 已是日期-only 的字符串原样保留（避免 new Date('YYYY-MM-DD') 按 UTC 零点解析后
 * 在西半球被换算成前一天）；无法解析的输入回退为空串，由调用方按"不落桶"处理。
 */
export function localDayOf(ts) {
  const s = String(ts || '')
  if (!s) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const date = new Date(s)
  if (Number.isNaN(date.getTime())) return ''
  return localDay(date)
}

/** 最近 n 天（含今天）的本地日历日，正序。用本地正午做日期加减，避开夏令时跳变。 */
export function localDayWindow(n, now = Date.now()) {
  const span = Math.max(1, Math.floor(Number(n) || 0))
  const baseMs = Number(now)
  const base = new Date(Number.isFinite(baseMs) ? baseMs : Date.now())
  const out = []
  for (let i = span - 1; i >= 0; i -= 1) {
    out.push(localDay(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i, 12)))
  }
  return out
}

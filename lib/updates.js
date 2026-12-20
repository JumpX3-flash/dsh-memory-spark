/**
 * 更新日志（<root>/updates/log.jsonl）——插件记录自己的「更新内容 / 更新时间 / 尝试的方法 / 效果 / 能不能行 / 教训」。
 *
 * 目的：后续对记忆插件做优化前先查历史（memory_update_log list），知道哪些路走通过、哪些路是死胡同，少走弯路。
 * 只追加、不改历史；不参与检索打分（不占注入块），由 memory_update_log 工具读写。
 */
import path from 'node:path'
import { appendJsonl, readJsonl, nowIso } from './fs.js'

export const UPDATE_VERDICTS = ['可行', '部分可行', '不可行', '待观察']

export function updatesFile(root) {
  return path.join(root, 'updates', 'log.jsonl')
}

function asList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x ?? '').trim()).filter(Boolean)
  if (typeof v === 'string' && v.trim()) return [v.trim()]
  return []
}

function str(v, max = 3000) {
  return String(v ?? '').trim().slice(0, max)
}

/** 规范化一条更新记录（校验必填 title）。 */
export function normalizeUpdate(input = {}) {
  const title = str(input.title, 200)
  if (!title) throw new Error('title 必填：一句话说清这次更新做了什么')
  const verdictRaw = str(input.verdict, 20)
  return {
    id: '',
    date: str(input.date, 40) || nowIso(),
    version: str(input.version, 30),
    kind: str(input.kind, 30) || 'other',
    title,
    changed: asList(input.changed),
    method: str(input.method),
    effect: str(input.effect),
    verdict: UPDATE_VERDICTS.includes(verdictRaw) ? verdictRaw : '待观察',
    lesson: str(input.lesson, 2000),
    files: asList(input.files),
    evidence: asList(input.evidence)
  }
}

/** 追加一条更新记录；返回 { entry, total, file }。写失败抛错。 */
export function appendUpdate(root, input = {}) {
  const entry = normalizeUpdate(input)
  const file = updatesFile(root)
  const existing = readJsonl(file).filter((r) => r && r.title)
  const seq = existing.length + 1
  entry.id = `upd-${String(seq).padStart(4, '0')}`
  const res = appendJsonl(file, entry)
  if (!res || !res.ok) throw new Error(res?.error?.message || '写入更新日志失败')
  return { entry, total: seq, file }
}

/** 读取更新日志：最新在前；query 对整条记录做忽略大小写的子串匹配；verdict 精确过滤。 */
export function loadUpdates(root, { limit = 10, query = '', verdict = '' } = {}) {
  const all = readJsonl(updatesFile(root)).filter((r) => r && r.title)
  let rows = all
  const q = String(query || '').trim().toLowerCase()
  if (q) rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q))
  if (verdict) rows = rows.filter((r) => r.verdict === verdict)
  const n = Number(limit)
  const lim = Number.isFinite(n) && n > 0 ? Math.min(200, Math.floor(n)) : 10
  const newestFirst = [...rows].reverse()
  return { total: rows.length, allCount: all.length, entries: newestFirst.slice(0, lim) }
}

/** 单条记录的人话渲染（工具 render / 人读两用）。 */
export function renderUpdate(entry) {
  const lines = []
  lines.push(`[${entry.id}] ${String(entry.date || '').slice(0, 10)}${entry.version ? ' ' + entry.version : ''} ${entry.title}（${entry.verdict || '待观察'}）`)
  if (entry.changed?.length) lines.push('  改了什么：' + entry.changed.join('；'))
  if (entry.method) lines.push('  方法/路径：' + entry.method)
  if (entry.effect) lines.push('  效果：' + entry.effect)
  if (entry.lesson) lines.push('  教训：' + entry.lesson)
  if (entry.files?.length) lines.push('  涉及文件：' + entry.files.join(', '))
  if (entry.evidence?.length) lines.push('  证据：' + entry.evidence.join(', '))
  return lines.join('\n')
}

/** 按 id 找一条更新记录（供 memory_read id=upd-* 下钻）。 */
export function findUpdate(root, id) {
  const wanted = String(id || '').trim().toLowerCase()
  if (!wanted) return null
  const all = readJsonl(updatesFile(root)).filter((r) => r && r.title)
  return all.find((r) => String(r.id || '').toLowerCase() === wanted) || null
}

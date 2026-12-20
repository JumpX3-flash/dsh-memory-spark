/**
 * 对外品牌与冻结的旧标识。
 *
 * 新写入一律用 spark；lite 只为兼容旧归档、旧召回标记与旧记忆包而永久识别。
 * 保险箱 AAD 是加密域绑定值，不在此列，必须保持 lib/vault.js 中的历史常量不变。
 */

export const PLUGIN_NAME = 'dsh-memory-spark'
export const LEGACY_PLUGIN_NAMES = Object.freeze(['dsh-memory-lite'])
/** 包格式接受现行名和曾用名；陌生插件仍然拒绝。 */
export function isSupportedPluginName(value) {
  return value === PLUGIN_NAME || LEGACY_PLUGIN_NAMES.includes(value)
}

export const RECALL_MARKER = '<!-- dsh-memory-spark:recall -->'
export const LEGACY_RECALL_MARKER = '<!-- dsh-memory-lite:recall -->'
export const RECALL_MARKERS = Object.freeze([RECALL_MARKER, LEGACY_RECALL_MARKER])

/** 找最早出现的召回标记（新旧都认）；没找到返回 null。 */
export function findRecallMarker(text) {
  const s = String(text ?? '')
  let best = null
  for (const marker of RECALL_MARKERS) {
    const at = s.indexOf(marker)
    if (at >= 0 && (!best || at < best.at)) best = { at, marker }
  }
  return best
}

export function hasRecallMarkerPrefix(text) {
  const s = String(text ?? '').trimStart()
  return RECALL_MARKERS.some((marker) => s.startsWith(marker))
}

/**
 * 宿主会话目录「段编码」的逐字镜像（t15 §5.1）。
 *
 * 为什么自己抄一份：编码算法活在宿主的 `dsh-session-persistence-jsonl/src/format.ts`
 * 的 `encodeSegment` 里，跨插件包不能 import；而回收站条目的目录名是
 * `<UTC秒>-<已编码会话段>`（第三方 `makeEntryId`），我们**只能**从 entryId 里解回
 * sessionId，所以必须跟前者的口径逐字节一致。
 *
 * 出处：
 *   - 宿主（权威）：asar 内 `dsh-session-persistence-jsonl/src/format.ts` 的 `encodeSegment`
 *   - 第三方镜像（可读参考）：`@xrn1997/dsh-session-delete/lib/index.js:7080-7097`
 *
 * ★ 宿主换代时必须复核本文件：这是本插件唯一"抄"来的算法，抄错了不会报错，
 *   只会让 entryId → sessionId 的映射悄悄对不上（结果就是 identity-mismatch 或读错目录）。
 *
 * 口径（与宿主逐字一致）：
 *   - 空串直接抛（宿主行为，不猜）；
 *   - 整段 `.` → `~002E`，`..` → `~002E~002E`（否则拼路径会变成上跳）；
 *   - 安全字符 `[A-Za-z0-9._-]` 且不是字面 `~` 时原样；
 *   - 其余一律 `~` + 4 位**大写**十六进制（按 UTF-16 码元 `charCodeAt`；代理对会被拆成两个转义）。
 */

const SAFE_CHAR_RE = /^[A-Za-z0-9._-]$/

/**
 * sessionId → 宿主会话目录里的那一段（`sessions/<projectDir>/<seg>`）。
 * @param {string} raw
 * @returns {string}
 */
export function encodeSessionSegment(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError(`会话目录段必须是字符串：${typeof raw}`)
  }
  if (raw.length === 0) {
    throw new TypeError('会话目录段不能为空：宿主 encodeSegment 对空串直接抛')
  }
  // 整段特判：'.' / '..' 是路径语义，不是文件名
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && SAFE_CHAR_RE.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * {@link encodeSessionSegment} 的逆：每个 `~` + 4 位**大写**十六进制都一定是转义
 * （小写十六进制不解——对齐宿主口径；手改目录留下的 `a~007Eb` 这类文本会误判，刻意接受）。
 * @param {string} encoded
 * @returns {string}
 */
export function decodeSessionSegment(encoded) {
  if (typeof encoded !== 'string') return ''
  return encoded.replace(/~([0-9A-F]{4})/g, (_whole, hex) => String.fromCharCode(parseInt(hex, 16)))
}

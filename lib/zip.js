/**
 * 零依赖 ZIP 读写（v3 记忆包导出/导入，13-memory-package-spec §1 / E19）。
 *
 * 只做标准 ZIP：store(0) / deflate(8)、UTF-8 文件名标记（bit 11）、DOS 时间、
 * 中央目录 + EOCD、CRC32；无 ZIP64（>4GB 或 >65535 条目直接拒绝，包上限远低于此）。
 * 读取侧做防御性校验：越界路径、重复（大小写不敏感）、NUL/Windows 非法字符、
 * 保留名、符号链接、压缩比炸弹、截断/中央目录与本地头不一致。
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const FLAG_UTF8 = 0x0800

const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const ILLEGAL_CHARS = /[<>:"|?*\u0000-\u001f]/

export class ZipError extends Error {
  constructor(code, message) {
    super(message || code)
    this.code = code
  }
}

/* ------------------------------------------------------------------ CRC32 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* ------------------------------------------------------------------ 时间 */

function dosDateTime(date = new Date()) {
  const y = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = date.getDate()
  const month = date.getMonth() + 1
  return { time, date: ((y - 1980) << 9) | (month << 5) | day }
}

function dosToDate(time, date) {
  const y = 1980 + ((date >> 9) & 0x7f)
  const m = (date >> 5) & 0x0f
  const d = date & 0x1f
  const h = (time >> 11) & 0x1f
  const mi = (time >> 5) & 0x3f
  const s = (time & 0x1f) * 2
  return new Date(y, Math.max(0, m - 1), Math.max(1, d), h, mi, s)
}

/* ------------------------------------------------------------------ 名称校验 */

/**
 * 校验包内条目名（POSIX 风格，`/` 分隔）。
 * @param {string} name
 * @param {{maxPathLen?:number}} [opts]
 */
function assertSafeName(name, opts = {}) {
  const maxPathLen = opts.maxPathLen || 240
  if (typeof name !== 'string' || !name) throw new ZipError('E_IMPORT_ZIP_SLIP', '空条目名')
  if (name.length > maxPathLen) throw new ZipError('E_IMPORT_ZIP_SLIP', `路径过长：${name.slice(0, 40)}…`)
  if (name.includes('\u0000')) throw new ZipError('E_IMPORT_ZIP_SLIP', '条目名含 NUL')
  if (name.startsWith('/') || name.startsWith('\\')) throw new ZipError('E_IMPORT_ZIP_SLIP', `绝对路径：${name}`)
  if (/^[A-Za-z]:/.test(name)) throw new ZipError('E_IMPORT_ZIP_SLIP', `盘符路径：${name}`)
  if (name.includes('\\')) throw new ZipError('E_IMPORT_ZIP_SLIP', `条目名含反斜杠：${name}`)
  const parts = name.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new ZipError('E_IMPORT_ZIP_SLIP', `非法路径段：${name}`)
  for (const part of parts) {
    if (ILLEGAL_CHARS.test(part)) throw new ZipError('E_IMPORT_ZIP_SLIP', `非法字符：${name}`)
    if (/[ .]$/.test(part)) throw new ZipError('E_IMPORT_ZIP_SLIP', `条目名以空格/点结尾：${name}`)
    if (RESERVED_NAMES.test(part)) throw new ZipError('E_IMPORT_ZIP_SLIP', `Windows 保留名：${name}`)
  }
  return name
}

/* ------------------------------------------------------------------ 写 */

/**
 * 写 ZIP。
 * @param {{name:string, data:Buffer|string, mtime?:number}[]} entries
 * @returns {Buffer}
 */
export function writeZip(entries) {
  if (!Array.isArray(entries)) throw new ZipError('E_ZIP_INVALID', 'entries 必须是数组')
  if (entries.length > 65535) throw new ZipError('E_ZIP_LIMIT', '条目数超过 65535（不支持 ZIP64）')
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = assertSafeName(String(entry.name || ''))
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8')
    const crc = crc32(data)
    // 总是尝试 deflate；只有当它确实更小（< 95% 原长）才用压缩，否则 store
    const deflated = data.length > 0 ? deflateRawSync(data, { level: 6 }) : Buffer.alloc(0)
    const useDeflate = data.length > 0 && deflated.length < data.length * 0.95
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? deflated : data
    const { time, date } = dosDateTime(entry.mtime ? new Date(entry.mtime) : new Date())
    const flags = FLAG_UTF8
    if (data.length > 0xffffffff || payload.length > 0xffffffff) throw new ZipError('E_ZIP_LIMIT', '单条超过 4GB')

    const local = Buffer.alloc(30)
    local.writeUInt32LE(SIG_LOCAL, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, payload)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(SIG_CENTRAL, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(time, 12)
    cd.writeUInt16LE(date, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(payload.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)

    offset += local.length + nameBuf.length + payload.length
  }

  const cdBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, cdBuf, eocd])
}

/* ------------------------------------------------------------------ 读 */

function findEocd(buf) {
  const min = Math.max(0, buf.length - 66 * 1024)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i
  }
  return -1
}

/**
 * 读 ZIP（严格模式：默认校验条目名/重复/链接/炸弹）。
 * @param {Buffer} buffer
 * @param {{maxEntries?:number,maxEntryBytes?:number,maxUnzippedBytes?:number,maxRatio?:number,validateNames?:boolean}} [opts]
 * @returns {{entries:{name:string,data:Buffer,bytes:number,crc32:number,mtime:Date}[], warnings:string[]}}
 */
export function readZip(buffer, opts = {}) {
  if (!Buffer.isBuffer(buffer)) throw new ZipError('E_IMPORT_NOT_ZIP', '不是有效的 ZIP')
  const maxEntries = opts.maxEntries || 20000
  const maxEntryBytes = opts.maxEntryBytes || 64 * 1024 * 1024
  const maxUnzipped = opts.maxUnzippedBytes || 512 * 1024 * 1024
  const maxRatio = opts.maxRatio || 200
  const validate = opts.validateNames !== false

  const eocd = findEocd(buffer)
  if (eocd < 0) throw new ZipError('E_IMPORT_NOT_ZIP', '未找到 ZIP 结束记录（EOCD）')
  const totalEntries = buffer.readUInt16LE(eocd + 10)
  const cdSize = buffer.readUInt32LE(eocd + 12)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  if (totalEntries === 0xffff || cdSize === 0xffffffff) throw new ZipError('E_IMPORT_ENTRY_LIMIT', '不支持 ZIP64')
  if (totalEntries > maxEntries) throw new ZipError('E_IMPORT_ENTRY_LIMIT', `条目数超过上限（${totalEntries}）`)
  if (cdOffset + cdSize > buffer.length) throw new ZipError('E_IMPORT_NOT_ZIP', '中央目录越界')

  const warnings = []
  const names = new Set()
  const entries = []
  let totalUnzipped = 0
  let p = cdOffset
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipError('E_IMPORT_NOT_ZIP', '中央目录损坏')
    const flags = buffer.readUInt16LE(p + 8)
    const method = buffer.readUInt16LE(p + 10)
    const time = buffer.readUInt16LE(p + 12)
    const date = buffer.readUInt16LE(p + 14)
    const crc = buffer.readUInt32LE(p + 16)
    const compSize = buffer.readUInt32LE(p + 20)
    const uncompSize = buffer.readUInt32LE(p + 24)
    const nameLen = buffer.readUInt16LE(p + 28)
    const extraLen = buffer.readUInt16LE(p + 30)
    const commentLen = buffer.readUInt16LE(p + 32)
    const extAttr = buffer.readUInt32LE(p + 38)
    const localOffset = buffer.readUInt32LE(p + 42)
    const rawName = buffer.subarray(p + 46, p + 46 + nameLen)
    const name = rawName.toString((flags & FLAG_UTF8) ? 'utf8' : 'utf8')
    p += 46 + nameLen + extraLen + commentLen

    if (validate) assertSafeName(name, { maxPathLen: opts.maxPathLen })
    const lower = name.toLowerCase()
    if (names.has(lower)) throw new ZipError('E_IMPORT_DUP_ENTRY', `条目重名：${name}`)
    names.add(lower)
    // 外部属性高 16 位：0xA000 = 符号链接（Unix 传统）；Windows 不写
    const unixMode = (extAttr >>> 16) & 0xffff
    if ((unixMode & 0xf000) === 0xa000) throw new ZipError('E_IMPORT_SYMLINK', `含符号链接：${name}`)
    if (method !== 0 && method !== 8) throw new ZipError('E_IMPORT_NOT_ZIP', `不支持的压缩方法 ${method}：${name}`)
    if (compSize === 0 && uncompSize > 0) throw new ZipError('E_IMPORT_ENTRY_LIMIT', `空压缩条目：${name}`)
    if (uncompSize > maxEntryBytes) throw new ZipError('E_IMPORT_ENTRY_LIMIT', `单条超过 64MB：${name}`)
    if (compSize > 0 && uncompSize > 8 * 1024 * 1024 && uncompSize / compSize > maxRatio) {
      throw new ZipError('E_IMPORT_RATIO_LIMIT', `压缩比异常：${name}`)
    }
    totalUnzipped += uncompSize
    if (totalUnzipped > maxUnzipped) throw new ZipError('E_IMPORT_TOO_LARGE', '解压后总大小超过 512MB')

    // 本地文件头：确认数据偏移与名称一致（防中央目录伪造）
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw new ZipError('E_IMPORT_NOT_ZIP', `本地文件头损坏：${name}`)
    }
    const lNameLen = buffer.readUInt16LE(localOffset + 26)
    const lExtraLen = buffer.readUInt16LE(localOffset + 28)
    const lName = buffer.subarray(localOffset + 30, localOffset + 30 + lNameLen).toString('utf8')
    if (lName !== name) throw new ZipError('E_IMPORT_NOT_ZIP', `条目名不一致：${name}`)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const raw = buffer.subarray(dataStart, dataStart + compSize)
    if (raw.length !== compSize) throw new ZipError('E_IMPORT_NOT_ZIP', `数据被截断：${name}`)
    let data
    try {
      data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw)
    } catch (err) {
      throw new ZipError('E_IMPORT_NOT_ZIP', `解压失败：${name}（${String(err?.message || err)}）`)
    }
    if (data.length !== uncompSize) throw new ZipError('E_IMPORT_NOT_ZIP', `解压大小不符：${name}`)
    const actual = crc32(data)
    if (actual !== crc) {
      warnings.push(`CRC 不符：${name}`)
      throw new ZipError('E_IMPORT_SHA_MISMATCH', `CRC 校验失败：${name}`)
    }
    entries.push({ name, data, bytes: data.length, crc32: actual, mtime: dosToDate(time, date) })
  }
  return { entries, warnings }
}

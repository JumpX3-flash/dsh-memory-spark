/**
 * dsh-memory-spark 私人加密保险箱（vault）—— 数据层。
 *
 * 设计目标（用户 2026-12-20 指示）：
 *   - 所有个人敏感信息集中在一个地方：<memory root>/vault/vault.dat（随 ~/.dsh/memory 迁移，不进插件工程/发布包）。
 *   - 静态加密：整包 JSON 用 AES-256-GCM；随机 DEK（32 字节）用 Windows DPAPI(CurrentUser) 封装在信封里。
 *   - 迁移用的可选恢复口令封装（scrypt + AES-256-GCM），见 setRecoveryPassphrase / adoptWithPassphrase。
 *   - 只有通过 memory_vault 工具才能读；该工具在 vault-tools.js 里每次读取/写入前先走 DSH 原生审批。
 *
 * 本文件是纯 Node 逻辑（不依赖 cordis / dsh-tools），便于自测与命令行迁移脚本复用。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

export const VAULT_VERSION = 1
export const VAULT_SCHEME = 'aes-256-gcm+dpapi'
export const VAULT_FILENAME = 'vault.dat'
export const VAULT_PASSPHRASE_HINT = '至少 12 个字符；在插件「概览 → 保险箱 · 迁移恢复口令」里输入（vault-admin 脚本仅供救援）'

const PAYLOAD_SCHEMA = 1
// 冻结的 AES-GCM AAD：旧保险箱密文绑定的是历史包名，品牌迁移不得改动这两行。
const AAD_PAYLOAD = Buffer.from('dsh-memory-lite:vault:payload:v1', 'utf8')
const AAD_PASSPHRASE = Buffer.from('dsh-memory-lite:vault:passphrase-wrap:v1', 'utf8')
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MAX_ITEM_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_ITEMS = 512
const SCRYPT_N = 1 << 15
const SCRYPT_R = 8
const SCRYPT_P = 1
// 默认脱敏时跳过的非敏感字段（面向未来未显式声明 secretKeys 的条目）
const NON_SECRET_FIELD_KEYS = new Set(['service', 'login_url', 'two_factor', 'two_factor_note', 'recovery_codes_note', 'ssh_key_title', 'ssh', 'ssh_public_key', 'website', 'notes', 'title', 'category'])

function nowIso() { return new Date().toISOString() }
function b64u8(buf) { return Buffer.from(buf).toString('base64') }
function fromB64(s) { return Buffer.from(String(s || ''), 'base64') }
function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }

/** 保险箱相关路径（固定放在记忆库根目录下，不依赖插件安装位置）。 */
export function vaultPaths(root) {
  const dir = path.join(root, 'vault')
  return { dir, file: path.join(dir, VAULT_FILENAME), audit: path.join(dir, 'audit.jsonl') }
}

// ---------------------------------------------------------------------------
// Windows DPAPI（当前 Windows 用户）。用 Windows PowerShell 5.1 的 ProtectedData；
// DEK 只在 stdin/stdout 的 base64 里过一下，不进命令行参数、不写临时文件。
// ---------------------------------------------------------------------------
function powershellPath() {
  const sysroot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const p = path.join(sysroot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return fs.existsSync(p) ? p : 'powershell.exe'
}

function dpapi(mode, inputBuf) {
  if (process.platform !== 'win32') throw new Error('保险箱的本机密钥封装依赖 Windows DPAPI，当前平台不支持')
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in=[Console]::In.ReadToEnd().Trim()',
    'if(-not $in){ exit 2 }',
    '$b=[Convert]::FromBase64String($in)',
    `$o=[System.Security.Cryptography.ProtectedData]::${mode}($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($o))'
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const r = spawnSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    input: b64u8(inputBuf), encoding: 'utf8', windowsHide: true, timeout: 30000
  })
  if (r.error) throw new Error('DPAPI 调用失败：' + r.error.message)
  if (r.status !== 0) throw new Error('DPAPI 调用失败（exit ' + r.status + '）')
  return fromB64(String(r.stdout || '').trim())
}

function protectDek(dek) {
  const out = dpapi('Protect', dek)
  if (!out.length) throw new Error('DPAPI 保护结果为空')
  return b64u8(out)
}

function unprotectDek(wrappedB64) {
  const out = dpapi('Unprotect', fromB64(wrappedB64))
  if (out.length !== 32) throw new Error('DPAPI 解出的数据密钥长度异常')
  return out
}

// ---------------------------------------------------------------------------
// 文件权限：Windows 上只保留当前用户 + SYSTEM + Administrators；其它平台 chmod 700。
// ---------------------------------------------------------------------------
export function tightenAcl(dir) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700) } catch { /* ignore */ }
    return { ok: true, mode: 'posix-700' }
  }
  const sysroot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const exe = path.join(sysroot, 'System32', 'icacls.exe')
  const user = os.userInfo().username
  const args = [dir, '/inheritance:r', '/grant:r',
    `${user}:(OI)(CI)F`,
    '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F']
  const r = spawnSync(existsIcacls(exe) ? exe : 'icacls.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  return { ok: r.status === 0, mode: 'windows-acl' }
}
function existsIcacls(p) { try { return fs.existsSync(p) } catch { return false } }

function ensureVaultDir(root) {
  const p = vaultPaths(root)
  fs.mkdirSync(p.dir, { recursive: true })
  try { tightenAcl(p.dir) } catch { /* 权限收紧失败不阻断，稍后由调用方报告 */ }
  return p
}

// ---------------------------------------------------------------------------
// 信封 / 载荷加解密
// ---------------------------------------------------------------------------
function encryptGcm(key, iv, plaintext, aad) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  if (aad) cipher.setAAD(aad)
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { iv: b64u8(iv), tag: b64u8(cipher.getAuthTag()), data: b64u8(data) }
}

function decryptGcm(key, payload, aad) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, fromB64(payload.iv))
  if (aad) decipher.setAAD(aad)
  decipher.setAuthTag(fromB64(payload.tag))
  return Buffer.concat([decipher.update(fromB64(payload.data)), decipher.final()])
}

function encryptPayload(data, dek) {
  const iv = crypto.randomBytes(12)
  return encryptGcm(dek, iv, Buffer.from(JSON.stringify(data), 'utf8'), AAD_PAYLOAD)
}

function decryptPayload(payload, dek) {
  let raw
  try { raw = decryptGcm(dek, payload, AAD_PAYLOAD) } catch { throw new Error('保险箱密文校验失败（数据被改动或密钥不匹配）') }
  let data
  try { data = JSON.parse(raw.toString('utf8')) } catch { throw new Error('保险箱载荷解析失败') }
  if (!data || data.schema !== PAYLOAD_SCHEMA) throw new Error('保险箱载荷 schema 不受支持')
  if (!Array.isArray(data.items)) data.items = []
  return data
}

export function readEnvelope(root) {
  const p = vaultPaths(root)
  let raw
  try { raw = fs.readFileSync(p.file, 'utf8') } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
  let env
  try { env = JSON.parse(raw) } catch { throw new Error('保险箱文件损坏（不是有效 JSON）') }
  if (!env || env.version !== VAULT_VERSION || env.scheme !== VAULT_SCHEME) throw new Error('保险箱格式/版本不受支持')
  return env
}

function writeEnvelope(root, env) {
  const p = ensureVaultDir(root)
  const tmp = p.file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(env), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, p.file)
}

/** 读取并解密。返回 { env, dek, data }。 */
function loadUnlocked(root) {
  const env = readEnvelope(root)
  if (!env) throw new Error('保险箱还不存在：' + vaultPaths(root).file)
  const wrapped = env.wraps && env.wraps.dpapi
  if (!wrapped) {
    throw new Error('保险箱没有本机 DPAPI 密钥封装。这台电脑可能不是创建它的电脑；请在插件「概览 → 保险箱 · 迁移恢复口令」里用恢复口令接管。')
  }
  let dek
  try { dek = unprotectDek(wrapped) } catch (err) {
    throw new Error('无法用当前 Windows 用户解开保险箱密钥（可能换了电脑/用户，或 DPAPI 密钥不可用）。可在插件「概览 → 保险箱 · 迁移恢复口令」用恢复口令接管。（' + String(err && err.message || err) + '）')
  }
  const data = decryptPayload(env.payload, dek)
  return { env, dek, data }
}

function persist(root, env, data, dek) {
  const now = nowIso()
  const next = { ...env, updatedAt: now, meta: { schema: 1, count: data.items.length, updatedAt: now } }
  next.payload = encryptPayload(data, dek)
  writeEnvelope(root, next)
  return next
}

/** 创建空保险箱（已存在则抛错）。返回状态对象（不含任何条目内容）。 */
export function createVault(root) {
  const p = ensureVaultDir(root)
  if (fs.existsSync(p.file)) throw new Error('保险箱已存在，拒绝覆盖：' + p.file)
  const now = nowIso()
  const dek = crypto.randomBytes(32)
  const data = { schema: PAYLOAD_SCHEMA, createdAt: now, updatedAt: now, items: [] }
  const env = {
    version: VAULT_VERSION,
    scheme: VAULT_SCHEME,
    createdAt: now,
    updatedAt: now,
    wraps: { dpapi: protectDek(dek) },
    meta: { schema: 1, count: 0, updatedAt: now },
    payload: encryptPayload(data, dek)
  }
  fs.writeFileSync(p.file, JSON.stringify(env), { encoding: 'utf8', mode: 0o600 })
  tightenAcl(p.dir)
  return vaultStatus(root)
}

/** 无审批可读的元信息：不含条目 id/title/字段值。 */
export function vaultStatus(root) {
  const p = vaultPaths(root)
  let env = null
  try { env = readEnvelope(root) } catch (err) { return { exists: fs.existsSync(p.file), error: String(err && err.message || err) } }
  if (!env) return { exists: false, dir: p.dir, hint: '尚未创建：首次 memory_vault set 会自动创建' }
  return {
    exists: true,
    dir: p.dir,
    scheme: env.scheme,
    createdAt: env.createdAt || null,
    updatedAt: env.updatedAt || null,
    itemCount: env.meta && Number.isFinite(env.meta.count) ? env.meta.count : null,
    recoveryPassphrase: !!(env.wraps && env.wraps.passphrase),
    platform: process.platform
  }
}

// ---------------------------------------------------------------------------
// 条目 CRUD
// ---------------------------------------------------------------------------
function assertId(id) {
  const s = String(id || '').trim().toLowerCase()
  if (!ID_RE.test(s)) throw new Error('条目 id 不合法：须为小写字母/数字开头、仅含小写字母数字 . _ -，最长 64 字符')
  return s
}
function assertFieldKey(k) {
  if (typeof k !== 'string' || !k || k.length > 128 || /[\u0000-\u001f]/.test(k)) throw new Error('字段名不合法')
  return k
}
function cleanStringArray(v, fieldName) {
  if (!Array.isArray(v)) throw new Error(fieldName + ' 必须是字符串数组')
  return v.map((x) => String(x))
}

/** 列出条目摘要（不含 fields 与 notes 正文）。 */
export function vaultList(root) {
  const { data } = loadUnlocked(root)
  return {
    count: data.items.length,
    items: data.items.map((it) => ({
      id: it.id,
      title: it.title || it.id,
      category: it.category || '',
      tags: Array.isArray(it.tags) ? it.tags : [],
      fieldNames: Object.keys(isPlainObject(it.fields) ? it.fields : {}),
      notesCount: Array.isArray(it.notes) ? it.notes.length : 0,
      updatedAt: it.updatedAt || null
    }))
  }
}

/** 取一个条目的完整内容（或 fields 白名单）。找不到返回 {found:false}。 */
export function vaultGet(root, id, fieldNames) {
  const { data } = loadUnlocked(root)
  const key = assertId(id)
  const it = data.items.find((x) => x.id === key)
  if (!it) return { found: false, id: key }
  const out = { found: true, id: it.id, title: it.title || it.id, category: it.category || '', tags: Array.isArray(it.tags) ? it.tags : [], updatedAt: it.updatedAt || null }
  const fields = isPlainObject(it.fields) ? it.fields : {}
  if (Array.isArray(fieldNames) && fieldNames.length) {
    const picked = {}
    for (const f of fieldNames) {
      const k = assertFieldKey(String(f))
      if (Object.prototype.hasOwnProperty.call(fields, k)) picked[k] = fields[k]
    }
    out.fields = picked
    out.missingFields = fieldNames.filter((f) => !Object.prototype.hasOwnProperty.call(fields, String(f)))
  } else {
    out.fields = fields
  }
  if (Array.isArray(it.notes)) out.notes = it.notes
  if (it.createdAt) out.createdAt = it.createdAt
  return out
}

/**
 * 新增或更新条目（不存在则自动创建保险箱）。
 * patch: { id, title?, category?, tags?, fields?, notes? }
 *   - fields 采用浅合并：新键加入/覆盖；值为 null 表示删除该字段。
 *   - tags/notes 给出则整体替换。
 */
export function vaultSet(root, patch) {
  if (!isPlainObject(patch)) throw new Error('set 需要对象参数')
  const id = assertId(patch.id)
  const p = vaultPaths(root)
  let env, dek, data
  if (!fs.existsSync(p.file)) {
    createVault(root)
  }
  ;({ env, dek, data } = loadUnlocked(root))
  const now = nowIso()
  let it = data.items.find((x) => x.id === id)
  const created = !it
  if (!it) {
    if (data.items.length >= MAX_TOTAL_ITEMS) throw new Error('保险箱条目数已达上限')
    it = { id, title: id, category: '', tags: [], fields: {}, notes: [], createdAt: now, updatedAt: now }
    data.items.push(it)
  }
  if (patch.title !== undefined) it.title = String(patch.title).slice(0, 200)
  if (patch.category !== undefined) it.category = String(patch.category).slice(0, 100)
  if (patch.tags !== undefined) it.tags = cleanStringArray(patch.tags, 'tags')
  if (patch.notes !== undefined) it.notes = Array.isArray(patch.notes) ? cleanStringArray(patch.notes, 'notes') : [String(patch.notes)]
  // 显式声明哪些字段算秘密（脱敏用）。不给则回退为「除已知非敏感字段外的全部字段」。
  if (patch.secretKeys !== undefined) {
    if (!Array.isArray(patch.secretKeys)) throw new Error('secretKeys 必须是字符串数组')
    it.secretKeys = patch.secretKeys.map(String).filter(Boolean).slice(0, 200)
  }
  if (patch.fields !== undefined) {
    if (!isPlainObject(patch.fields)) throw new Error('fields 必须是对象（键值对）')
    const merged = isPlainObject(it.fields) ? { ...it.fields } : {}
    for (const [k0, v] of Object.entries(patch.fields)) {
      const k = assertFieldKey(k0)
      if (v === null) delete merged[k]
      else merged[k] = v
    }
    it.fields = merged
  }
  it.updatedAt = now
  data.updatedAt = now
  const itemBytes = Buffer.byteLength(JSON.stringify(it), 'utf8')
  if (itemBytes > MAX_ITEM_BYTES) throw new Error('该条目过大（上限 2MB）')
  persist(root, env, data, dek)
  return { ok: true, id, created, title: it.title, fieldNames: Object.keys(it.fields || {}), updatedAt: now }
}

/** 删除条目（不存在则 deleted:false，幂等）。 */
export function vaultDelete(root, id) {
  const { env, dek, data } = loadUnlocked(root)
  const key = assertId(id)
  const idx = data.items.findIndex((x) => x.id === key)
  if (idx < 0) return { ok: true, id: key, deleted: false }
  data.items.splice(idx, 1)
  data.updatedAt = nowIso()
  persist(root, env, data, dek)
  return { ok: true, id: key, deleted: true }
}

/** 仅测试/管理用：解密后全量导出（不经过工具层）。 */
export function vaultExportData(root) {
  const { data } = loadUnlocked(root)
  return JSON.parse(JSON.stringify(data))
}

// ---------------------------------------------------------------------------
// 恢复口令封装（跨电脑/跨用户迁移用）。口令永不落盘、不进信封。
// ---------------------------------------------------------------------------
function derivePassphraseKey(passphrase, salt, N, r, p) {
  return crypto.scryptSync(String(passphrase), salt, 32, { N, r, p, maxmem: 256 * 1024 * 1024 })
}

/** 为现有保险箱追加一个口令封装（不改载荷/DEK）。口令只用于迁移救援。 */
export function setRecoveryPassphrase(root, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) throw new Error('恢复口令至少 12 个字符')
  const { env, dek } = loadUnlocked(root)
  const salt = crypto.randomBytes(16)
  const key = derivePassphraseKey(passphrase, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P)
  const wrap = encryptGcm(key, crypto.randomBytes(12), dek, AAD_PASSPHRASE)
  const next = { ...env, updatedAt: nowIso(), wraps: { ...env.wraps, passphrase: { kdf: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: b64u8(salt), ...wrap } } }
  writeEnvelope(root, next)
  return { ok: true, recoveryPassphrase: true }
}

/** 新电脑/新 Windows 用户接管：用恢复口令解出口令封装里的 DEK，再重新用本机 DPAPI 封装。 */
export function adoptWithPassphrase(root, passphrase) {
  const env = readEnvelope(root)
  if (!env) throw new Error('找不到保险箱文件')
  const w = env.wraps && env.wraps.passphrase
  if (!w) throw new Error('这个保险箱没有设置恢复口令封装，无法在换机后解密。请回到原电脑，在插件「概览 → 保险箱 · 迁移恢复口令」设置后再复制。')
  let dek
  try {
    const salt = fromB64(w.salt)
    const key = derivePassphraseKey(passphrase, salt, w.N || SCRYPT_N, w.r || SCRYPT_R, w.p || SCRYPT_P)
    dek = decryptGcm(key, w, AAD_PASSPHRASE)
  } catch { throw new Error('恢复口令不正确，或口令封装已损坏') }
  if (dek.length !== 32) throw new Error('恢复口令解出的数据密钥长度异常')
  dataSanity(root, env, dek) // 校验载荷能解开
  const next = { ...env, updatedAt: nowIso(), wraps: { ...env.wraps, dpapi: protectDek(dek) } }
  writeEnvelope(root, next)
  return { ok: true, adopted: true }
}

function dataSanity(root, env, dek) {
  const data = decryptPayload(env.payload, dek)
  return data
}

/** 检查恢复口令是否正确（不落盘）。 */
export function verifyRecoveryPassphrase(root, passphrase) {
  const env = readEnvelope(root)
  const w = env && env.wraps && env.wraps.passphrase
  if (!w) return false
  try {
    const key = derivePassphraseKey(passphrase, fromB64(w.salt), w.N || SCRYPT_N, w.r || SCRYPT_R, w.p || SCRYPT_P)
    const dek = decryptGcm(key, w, AAD_PASSPHRASE)
    decryptPayload(env.payload, dek)
    return true
  } catch { return false }
}

// ---------------------------------------------------------------------------
// 脱敏支持：把保险箱里的秘密值收集出来，供记忆写入层（归档/状态/工具入参）做字面替换。
// 这不是新的读取接口——调用方拿不到条目 id/字段名，只能拿到「替换列表」；列表不落盘、不打日志。
// ---------------------------------------------------------------------------
export function vaultSecretValues(root) {
  let data
  try { ({ data } = loadUnlocked(root)) } catch { return [] }
  const out = new Set()
  const add = (v) => {
    if (typeof v === 'string') {
      const s = v.trim()
      if (s.length >= 6 && !s.startsWith('（')) out.add(s)
    } else if (Array.isArray(v)) {
      for (const x of v) add(x)
    }
  }
  for (const it of data.items || []) {
    const fields = isPlainObject(it.fields) ? it.fields : {}
    const keys = Array.isArray(it.secretKeys) && it.secretKeys.length
      ? it.secretKeys
      : Object.keys(fields).filter((k) => !NON_SECRET_FIELD_KEYS.has(k))
    for (const k of keys) if (Object.prototype.hasOwnProperty.call(fields, k)) add(fields[k])
  }
  return [...out].sort((a, b) => b.length - a.length)
}

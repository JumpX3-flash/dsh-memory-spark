/**
 * 记忆包（跨机导出/导入/合并）—— v3 t32，按 memory-plan/13-memory-package-spec.md 实现。
 *
 * 设计要点（规格 §0）：
 *  - 包 = ZIP（lib/zip.js 自实现），只放「真相 + 证据 + 审计」，派生索引随包但导入永不信任；
 *  - 导出落 %USERPROFILE%\.dsh\exports（根之外）；导入只合并进当前活动根，永不改指针/根；
 *  - 导入先全量备份 → 合并 → 重建；任何失败自动回滚；
 *  - 并发：进程内互斥 + 根内 .import.lock；导入期间 scheduler.pause + flags.importing（pre-step 零注入）。
 */

import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync,
  cpSync, copyFileSync, rmSync, renameSync, openSync, writeSync, closeSync, unlinkSync
} from 'node:fs'
import {
  runtimePaths, ensureLayout, readJsonl, readJson, writeJsonlAtomic,
  writeJsonAtomic, appendJsonl, nowIso, safeFileName
} from './fs.js'
import { statTree, sha256File } from './root.js'
import { rebuildFromManifest } from './archive.js'
import { derivePreferences } from './router.js'
import { isVersionComplete, rebuildCapabilityIndex } from './capability.js'
import { CONFIG_KEYS, configPath } from './config.js'
import {
  KN_ID_RE, listKnowledgeHeads, writeKnowledgeVersion, rebuildKnowledgeIndex,
  normalizeProblemClassKey, appendKnowledgeAudit
} from './knowledge.js'
import { readZip, writeZip, ZipError } from './zip.js'
import { PLUGIN_VERSION } from './version.js'
import { PLUGIN_NAME, isSupportedPluginName } from './brand.js'
import {
  readEnvelope, adoptWithPassphrase, verifyRecoveryPassphrase,
  vaultStatus, vaultPaths, tightenAcl
} from './vault.js'
import { resolveDshHome } from './trash-reader.js'
import {
  collectHostConversations, planConversationImport, installConversations,
  rollbackInstalledConversations
} from './conversations.js'

export const FORMAT = 'dsh-memory-package'
export const FORMAT_VERSION = 1
export { PLUGIN_NAME } from './brand.js'

export const LIMITS = {
  maxFiles: 20000,
  maxTotalBytes: 256 * 1024 * 1024,
  maxEntryBytes: 64 * 1024 * 1024,
  maxUnzippedBytes: 512 * 1024 * 1024,
  maxEntries: 20000,
  maxRatio: 200,
  maxPackageJsonBytes: 1024 * 1024,
  maxPathLen: 240,
  queueQuietMs: 30000,
  lockTtlMs: 30000,
  keepBackups: 3,
  backupsMaxBytes: 2 * 1024 * 1024 * 1024
}

// v3.13：导出范围从「白名单」改成「黑名单」——除插件本体（本就在记忆根之外）与
// 瞬时运行时（队列/锁/缓存/备份副本）外，用户积累的全部信息（偏好真相、会话归档、
// 章节 md、能力脚本、知识版本史、审计、**设置**、**召回去重状态**）都要进包。
// 白名单的旧毛病：新增顶层目录（如 jobs/stats/preferences.jsonl）会被静默丢掉。
const EXCLUDES = [
  '.debug-prestep.jsonl', '.decision.json', 'search-cache.json',
  '.queue', 'jobs', 'stats', '.migrating', '.import.lock',
  '.models',   // v7.6：公共语义模型/运行时下载物，不属于用户独有记忆（换机自动重下）
  'capabilities/**/.staging', 'capabilities/**/cleanup.json',
  'archive/conflicts', 'archive/backups', 'knowledge-imported', 'exports', 'backups'
]
// v7.6：记忆根里历史上出现过的旧备份目录（如 .backup-harness-clean-20261216）也不进包。
const BACKUP_DIR_RE = /^\.backup[-_.]/

export function exportsDir() { return path.join(os.homedir(), '.dsh', 'exports') }
export function backupsDir() { return path.join(os.homedir(), '.dsh', 'backups') }

const ARCHIVE_ALLOW = new Set(['manifest.jsonl', 'manifest.json', 'trash-index.json'])
const TOP_SKIP = new Set(EXCLUDES)

/* ------------------------------------------------------------------ 小工具 */

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** 规范化 JSON：对象键升序（UTF-16 code unit），无空格；用于行哈希/packageId。 */
export function canonicalJson(value) {
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map(walk)
    const out = {}
    for (const key of Object.keys(v).sort()) out[key] = walk(v[key])
    return out
  }
  return JSON.stringify(walk(value))
}

export function rowHash(row) {
  return sha256(Buffer.from(canonicalJson(row), 'utf8'))
}

function norm(p) { return path.resolve(String(p || '')).toLowerCase() }

function inside(child, parent) {
  const c = norm(child)
  const par = norm(parent)
  if (!c || !par) return false
  return c === par || c.startsWith(par.endsWith(path.sep) ? par : par + path.sep)
}

function rowsInFile(file) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  return text.split(/\r?\n/).filter((l) => l.trim()).length
}

function tsFile(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[:.]/g, '-')
}

function packageIdOf(files) {
  const parts = files.slice().sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}\0${f.sha256}\0${f.bytes}`)
  return 'pkg-' + sha256(Buffer.from(parts.join(''), 'utf8')).slice(0, 16)
}

function sourceRootHash(root) {
  return sha256(Buffer.from(norm(root), 'utf8')).slice(0, 16)
}

function kindOf(rel) {
  if (rel === 'preferences.raw.jsonl' || rel === 'archive/manifest.jsonl') return 'truth'
  if (rel.startsWith('capabilities/') || rel.startsWith('knowledge/')) return 'truth'
  if (rel.startsWith('episodes/')) return 'evidence'
  if (rel.startsWith('audit/')) return 'audit'
  return 'derived'
}

/* ------------------------------------------------------------------ 进度状态 */

const packageStatus = {
  phase: 'idle',
  stage: '',
  processed: 0,
  total: 0,
  startedAt: null,
  error: null
}

export function getPackageStatus() { return { ok: true, ...packageStatus } }

function setPhase(phase, stage = '', total = 0) {
  packageStatus.phase = phase
  packageStatus.stage = stage
  packageStatus.processed = 0
  packageStatus.total = total
  packageStatus.startedAt = new Date().toISOString()
  packageStatus.error = null
}

function stage(name, processed = 0, total = packageStatus.total) {
  packageStatus.stage = name
  packageStatus.processed = processed
  packageStatus.total = total
}

/* ------------------------------------------------------------------ 导出（选材/清单/打包） */

/**
 * 遍历记忆根，按白名单收集包内条目。
 * @returns {{entries:{rel:string,abs:string,bytes:number,kind:string}[], warnings:string[]}}
 */
export function collectEntries(root) {
  const warnings = []
  const entries = []
  const skips = []
  const walk = (abs, rel) => {
    let list = []
    try { list = readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const ent of list) {
      const nextRel = rel ? `${rel}/${ent.name}` : ent.name
      const nextAbs = path.join(abs, ent.name)
      if (!rel) {
        if (TOP_SKIP.has(ent.name) || BACKUP_DIR_RE.test(ent.name)) { skips.push(ent.name); continue }
      } else if (rel === 'archive' && !ARCHIVE_ALLOW.has(ent.name)) {
        // 包内只带清单；archive/ 下的 sessions 走 episodes/、冲突/备份不入包
        continue
      }
      if (/^archive\/(conflicts|backups)(\/|$)/.test(nextRel)) continue
      if (/\/\.staging(\/|$)/.test(nextRel) || /\/cleanup\.json$/.test(nextRel)) continue
      if (rel === 'stats' || /^\.queue\//.test(nextRel) || /^jobs\//.test(nextRel)) continue
      if (ent.isDirectory()) walk(nextAbs, nextRel)
      else if (ent.isFile()) {
        let bytes = 0
        try { bytes = statSync(nextAbs).size } catch { bytes = 0 }
        entries.push({ rel: nextRel, abs: nextAbs, bytes, kind: kindOf(nextRel) })
      }
    }
  }
  walk(root, '')
  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  return { entries, warnings, skippedTop: skips }
}

/* ------------------------------------------------------------------ 保险箱随包迁移（v7.5）
 * 用户口径：新电脑的迁移方式就是「导入记忆包」。所以：
 *  - 导出：vault.dat 本来就会被 collectEntries 收进包；再在 manifest/README 里写明「有没有保险箱、多少条、有没有恢复口令」。
 *  - 预览：preview.vault 说明包内保险箱与本机的关系（absent/same/conflict）以及导入要做什么（adopt/keep-local/skip-no-passphrase）。
 *  - 导入：新电脑（本机没有保险箱）+ 包里有口令封装的保险箱 → 必须提供原电脑的恢复口令，
 *    校验通过后把包内 vault.dat 放进本机根，再用 adoptWithPassphrase 重新用本机 DPAPI 封装（数据相同，换机可读）。
 *    没给口令/口令错 → 导入开始前就报错，不写任何东西。本机已有不同保险箱 → 保留本机的（W_VAULT_KEPT_LOCAL），绝不覆盖。
 */
function vaultSummaryFromEnv(env) {
  const e = env && typeof env === 'object' ? env : {}
  return {
    included: true,
    scheme: e.scheme || null,
    createdAt: e.createdAt || null,
    updatedAt: e.updatedAt || null,
    itemCount: e.meta && Number.isFinite(e.meta.count) ? e.meta.count : null,
    hasPassphrase: !!(e.wraps && e.wraps.passphrase)
  }
}

function inspectVaultInDir(root) {
  const file = vaultPaths(root).file
  if (!existsSync(file)) return { included: false }
  try {
    return vaultSummaryFromEnv(readEnvelope(root))
  } catch (err) {
    return { included: true, error: String(err?.message || err), hasPassphrase: false }
  }
}

function sameVaultPayload(a, b) {
  if (!a || !b) return false
  try {
    return String(a.payload || '') === String(b.payload || '') && String(a.createdAt || '') === String(b.createdAt || '')
  } catch { return false }
}

/** 只看元信息 + 密文载荷（不解密），判断包内保险箱在本机应如何处理。 */
function vaultMergePlan(root, tmpDir) {
  const incoming = inspectVaultInDir(tmpDir)
  if (!incoming.included) return { included: false }
  if (incoming.error) return { ...incoming, localState: 'unknown', action: 'blocked', needsPassphrase: false }
  const localFile = vaultPaths(root).file
  let localState = 'absent'
  if (existsSync(localFile)) {
    try {
      const localEnv = readEnvelope(root)
      const incomingEnv = readEnvelope(tmpDir)
      localState = sameVaultPayload(localEnv, incomingEnv) ? 'same' : 'conflict'
    } catch { localState = 'conflict' }
  }
  let action
  if (localState === 'absent') action = incoming.hasPassphrase ? 'adopt' : 'skip-no-passphrase'
  else action = 'keep-local'
  return { ...incoming, localState, action, needsPassphrase: action === 'adopt' }
}

/** 把包里的 vault.dat 安装到本机根并改绑本机 DPAPI。只在 vaultMergePlan.action==='adopt' 时调用。 */
function installVaultFromPackage(root, tmpDir, passphrase) {
  const p = vaultPaths(root)
  mkdirSync(p.dir, { recursive: true })
  const tmpFile = p.file + '.import-' + process.pid + '-' + Date.now()
  writeFileSync(tmpFile, readFileSync(vaultPaths(tmpDir).file), { mode: 0o600 })
  renameSync(tmpFile, p.file)
  try {
    tightenAcl(p.dir)
    adoptWithPassphrase(root, passphrase)
    tightenAcl(p.dir)
  } catch (err) {
    try { unlinkSync(p.file) } catch { /* ignore */ }
    throw err
  }
  const st = vaultStatus(root)
  if (!st.exists || st.error) throw new Error(st.error || '保险箱接管后无法读取')
  return st
}

/** 汇总清单（package.json 内容）。 */
export function buildManifest({ root, entries, createdAt = new Date(), pluginVersion = PLUGIN_VERSION, conversations = null }) {
  const at = createdAt instanceof Date ? createdAt : new Date(createdAt)
  const files = entries.map((e) => ({
    path: e.rel,
    kind: e.kind,
    bytes: e.bytes,
    sha256: sha256File(e.abs),
    rows: /\.jsonl$/.test(e.rel) ? rowsInFile(e.abs) : 0
  }))
  const byPath = new Map(files.map((f) => [f.path, f]))
  const manifestRel = byPath.get('archive/manifest.jsonl')
  const epIds = new Set(
    entries.filter((e) => /^capabilities\/cap-[^/]+\/v\d+\/[^/]+$/.test(e.rel)).map((e) => e.rel.split('/')[1])
  )
  const capVersions = new Set(
    entries.filter((e) => /^capabilities\/cap-[^/]+\/v\d+\//.test(e.rel)).map((e) => e.rel.split('/').slice(0, 3).join('/'))
  )
  const convMeta = conversations && typeof conversations === 'object' ? conversations : {}
  const convSessions = Array.isArray(convMeta.sessions) ? convMeta.sessions : []
  const convBytes = convSessions.reduce((n, s) => n + (Number(s?.bytes) || 0), 0)
  const counts = {
    preferencesRaw: byPath.get('preferences.raw.jsonl')?.rows || 0,
    episodes: manifestRel?.rows || 0,
    capabilities: epIds.size,
    capabilityVersions: capVersions.size,
    knowledge: entries.filter((e) => /^knowledge\/[^/]+\/knowledge\.json$/.test(e.rel)).length,
    conversations: convSessions.length,
    conversationParts: entries.filter((e) => e.kind === 'conversation').length,
    conversationBytes: convBytes,
    files: files.length,
    bytes: files.reduce((n, f) => n + f.bytes, 0)
  }
  const vaultEntry = entries.find((e) => e.rel === 'vault/vault.dat')
  let vault = { included: false }
  if (vaultEntry) {
    try { vault = vaultSummaryFromEnv(JSON.parse(readFileSync(vaultEntry.abs, 'utf8'))) }
    catch (err) { vault = { included: true, error: String(err?.message || err), hasPassphrase: false } }
  }
  const pkg = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    plugin: PLUGIN_NAME,
    pluginVersion,
    createdAt: at.toISOString(),
    sourceRoot: root,
    sourceRootHash: sourceRootHash(root),
    platform: `${process.platform}-${process.arch}`,
    counts,
    vault,
    schema: { episodes: 2, preferences: 1, capabilities: 2, knowledge: 3 },
    conversations: {
      included: convSessions.length > 0,
      bytes: convBytes,
      periodic: convSessions.filter((s) => s && s.periodic).length,
      unarchived: convSessions.filter((s) => s && !s.archived).length,
      both: convSessions.filter((s) => s && s.periodic && s.archived).length,
      skippedArchived: Number(convMeta.skippedArchived) || 0,
      sessions: convSessions
    },
    files,
    excludes: EXCLUDES,
    generator: { tool: PLUGIN_NAME, action: 'export', at: at.toISOString() },
    packageId: packageIdOf(files)
  }
  return pkg
}

/** 包内 README（人类可读；导入不解析）。 */
export function buildReadme(manifest) {
  const c = manifest.counts
  const v = manifest.vault || { included: false }
  const cv = manifest.conversations || { included: false, sessions: [] }
  const convLine = cv.included
    ? `- 对话日志：${cv.sessions?.length || 0} 个会话（周期性对话 ${cv.periodic || 0} 个 · 未归档对话 ${cv.unarchived || 0} 个）· 原始 ${(Number(cv.bytes || 0) / 1048576).toFixed(1)} MB —— 导入时还原到 <DSH_HOME>/sessions/<工作区>/<会话>/，本机已存在的同名对话不覆盖；DSH 若正在运行，重启后看到还原的对话`
    : '- 对话日志：本包未包含宿主对话日志'
  const vaultLine = !v.included
    ? '- 保险箱：本包未包含保险箱（导出时记忆区还没有保险箱）'
    : v.error
      ? `- 保险箱：包内 vault.dat 无法解析（${v.error}），新电脑导入时会拒绝接管`
      : `- 保险箱：已包含 · ${v.itemCount ?? '?'} 条记录 · ${v.hasPassphrase ? '已设恢复口令（新电脑导入时会要求输入原电脑设置的恢复口令，并自动改用新电脑的 DPAPI 加密）' : '⚠ 未设恢复口令：新电脑无法解密这个保险箱！请先在旧电脑「概览 → 保险箱 · 迁移恢复口令」设置口令，再重新导出'}`
  return [
    `# ${PLUGIN_NAME} 记忆包 · ${manifest.createdAt}`,
    '',
    `- 来源机器/根：${manifest.platform} · ${manifest.sourceRoot}`,
    `- 插件版本：${manifest.pluginVersion}（formatVersion ${manifest.formatVersion}）`,
    `- 内容：偏好 ${c.preferencesRaw} 条 · 已归档会话 ${c.episodes} 个 · 能力 ${c.capabilities} 项（${c.capabilityVersions} 版）· 知识 ${c.knowledge} 条`,
    convLine,
    vaultLine,
    `- 恢复：在目标机打开 设置 → 记忆 → 「导入记忆包」，选择本 zip；或 POST /memory-api/import {"path":"…"}`,
    '',
    '注意：本包含原始对话摘录与偏好，属私有数据，请勿公开分享。',
    ''
  ].join('\n')
}

/**
 * 导出入口（E0–E7）。
 * @returns {Promise<{ok:true,path:string,bytes:number,counts:object,files:number,packageId:string,warnings:string[],tookMs:number}>}
 */
export async function exportMemoryPackage({ root, scheduler, logger = console, onStage, outDir = '', conversationPartBytes = 0 } = {}) {
  const t0 = Date.now()
  const warnings = []
  let convTmpDir = ''
  setPhase('exporting', 'collect', 0)
  const report = (s, p, t) => { stage(s, p, t); try { onStage?.(s, p, t) } catch { /* ignore */ } }
  try {
    try { scheduler?.pause?.() } catch { /* ignore */ }
    const deadline = Date.now() + LIMITS.queueQuietMs
    while (scheduler && Array.isArray(scheduler.pending) && scheduler.pending.length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    if (scheduler && Array.isArray(scheduler.pending) && scheduler.pending.length > 0) warnings.push('W_QUEUE_BUSY')

    ensureLayout(root)
    report('collect')
    const { entries: memoryEntries, warnings: collectWarnings } = collectEntries(root)
    const entries = memoryEntries.slice()
    warnings.push(...collectWarnings)
    // v1.5.13：周期性对话 ∪ 未归档对话一并随包（原始宿主日志，按 16MB 分片）
    const dshHome = resolveDshHome(root)
    let convMeta = { sessions: [], skippedArchived: 0 }
    if (dshHome) {
      report('conversations')
      const conv = collectHostConversations({ dshHome, ...(conversationPartBytes > 0 ? { partBytes: conversationPartBytes } : {}) })
      convTmpDir = conv.tmpDir || ''
      convMeta = conv.meta
      warnings.push(...conv.warnings)
      entries.push(...conv.entries)
      entries.sort((a, b) => a.rel.localeCompare(b.rel))
    } else {
      warnings.push('W_CONVERSATIONS_SKIPPED')
    }
    if (entries.length > LIMITS.maxFiles) {
      throw new ZipError('E_EXPORT_TOO_LARGE', `文件数 ${entries.length} 超过上限 ${LIMITS.maxFiles}`)
    }
    const totalBytes = entries.reduce((n, e) => n + e.bytes, 0)
    if (totalBytes > LIMITS.maxTotalBytes) {
      throw new ZipError('E_EXPORT_TOO_LARGE', `总大小 ${totalBytes} 超过上限 ${LIMITS.maxTotalBytes}`)
    }
    const truthRows = entries
      .filter((e) => e.kind === 'truth')
      .reduce((n, e) => n + (/\.jsonl$/.test(e.rel) ? rowsInFile(e.abs) : 1), 0)
    if (truthRows === 0 && entries.length === 0) {
      throw new ZipError('E_EXPORT_EMPTY', '记忆区还没有可导出的内容')
    }
    if (truthRows === 0) {
      throw new ZipError('E_EXPORT_EMPTY', '记忆区还没有可导出的内容')
    }

    report('manifest', 0, entries.length)
    const manifest = buildManifest({ root, entries, conversations: convMeta })
    const readme = buildReadme(manifest)
    if (manifest.vault?.included && manifest.vault.error) warnings.push('W_VAULT_UNREADABLE')
    if (manifest.vault?.included && !manifest.vault.error && !manifest.vault.hasPassphrase) warnings.push('W_VAULT_NO_PASSPHRASE')

    report('zip', 0, entries.length + 2)
    const zipEntries = [
      { name: 'package.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'README.md', data: Buffer.from(readme, 'utf8') },
      ...entries.map((e) => ({ name: e.rel, data: readFileSync(e.abs) }))
    ]
    const buf = writeZip(zipEntries)

    const dir = outDir || exportsDir()
    mkdirSync(dir, { recursive: true })
    // v7.5：文件名只精确到秒，同一秒内连续导出两次会互相覆盖（第一份包被第二份悄悄顶掉）。
    // 导出是用户的备份/迁移文件，绝不能覆盖既有包：同名就追加 -2、-3 …
    const stem = `memory-${tsFile()}`
    let out = path.join(dir, `${stem}.zip`)
    for (let n = 2; existsSync(out); n++) out = path.join(dir, `${stem}-${n}.zip`)
    const tmp = path.join(dir, `.tmp-${Date.now()}.zip`)
    writeFileSync(tmp, buf)
    renameSync(tmp, out)

    report('done', zipEntries.length, zipEntries.length)
    return {
      ok: true,
      path: out,
      bytes: buf.length,
      counts: manifest.counts,
      files: zipEntries.length,
      packageId: manifest.packageId,
      vault: manifest.vault || { included: false },
      warnings,
      tookMs: Date.now() - t0
    }
  } catch (err) {
    packageStatus.error = String(err?.code || err?.message || err)
    logger?.warn?.('[dsh-memory-spark] export failed:', String(err?.message || err))
    throw err
  } finally {
    if (convTmpDir) { try { rmSync(convTmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    try { scheduler?.resume?.() } catch { /* ignore */ }
    if (packageStatus.phase === 'exporting') packageStatus.phase = 'idle'
  }
}

/* ------------------------------------------------------------------ 导入（校验/解压） */

function assertZipPath(root, zipPath) {
  const raw = String(zipPath || '')
  if (!raw || !path.isAbsolute(raw) || raw.includes('..') || !/\.zip$/i.test(raw)) {
    throw new ZipError('E_IMPORT_PATH_INVALID', '必须是 .zip 的绝对路径')
  }
  if (inside(raw, root)) throw new ZipError('E_IMPORT_INSIDE_ROOT', '请把记忆包放到记忆根之外')
  let st = null
  try { st = statSync(raw) } catch { throw new ZipError('E_IMPORT_NOT_FOUND', '找不到记忆包文件') }
  if (!st.isFile()) throw new ZipError('E_IMPORT_NOT_FOUND', '不是文件')
  if (st.size > LIMITS.maxTotalBytes) throw new ZipError('E_IMPORT_TOO_LARGE', `包文件超过 ${LIMITS.maxTotalBytes} 字节`)
  return raw
}

function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((n) => Number(n) || 0)
  const pb = String(b || '0').split('.').map((n) => Number(n) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1
  }
  return 0
}

export function checkPluginVersion(remote, local = PLUGIN_VERSION) {
  const r = String(remote || '').split('.')
  const l = String(local || '').split('.')
  if (Number(r[0]) !== Number(l[0])) {
    return { ok: false, code: 'E_IMPORT_VERSION_MAJOR', message: `插件大版本不兼容（包 ${remote}，本机 ${local}），请升级插件` }
  }
  if (Number(r[1]) !== Number(l[1])) {
    return { ok: false, code: 'E_IMPORT_VERSION_MISMATCH', message: `插件版本不匹配（包 ${remote}，本机 ${local}），请先升级插件` }
  }
  return { ok: true, warning: Number(r[2]) !== Number(l[2]) ? 'W_VERSION_PATCH' : '' }
}

/**
 * 读取并校验包（I2–I4，不写盘）。
 * @returns {{manifest:object,warnings:string[],entries:Map<string,Buffer>,totalBytes:number}}
 */
export function inspectPackage({ zipPath }) {
  const warnings = []
  const buf = readFileSync(zipPath)
  const { entries, warnings: zipWarnings } = readZip(buf, {
    maxEntries: LIMITS.maxEntries,
    maxEntryBytes: LIMITS.maxEntryBytes,
    maxUnzippedBytes: LIMITS.maxUnzippedBytes,
    maxRatio: LIMITS.maxRatio,
    maxPathLen: LIMITS.maxPathLen
  })
  warnings.push(...zipWarnings)
  const map = new Map(entries.map((e) => [e.name, e.data]))
  const pkgRaw = map.get('package.json')
  if (!pkgRaw) throw new ZipError('E_IMPORT_BAD_FORMAT', '包内缺少 package.json')
  if (pkgRaw.length > LIMITS.maxPackageJsonBytes) throw new ZipError('E_IMPORT_BAD_FORMAT', 'package.json 过大')
  let manifest = null
  try { manifest = JSON.parse(pkgRaw.toString('utf8')) } catch { throw new ZipError('E_IMPORT_BAD_FORMAT', 'package.json 不是合法 JSON') }
  if (!manifest || manifest.format !== FORMAT) throw new ZipError('E_IMPORT_BAD_FORMAT', '不是 dsh-memory-spark 记忆包')
  if (!isSupportedPluginName(manifest.plugin)) throw new ZipError('E_IMPORT_BAD_FORMAT', '包来自其它插件')
  const fv = Number(manifest.formatVersion || 0)
  if (!Number.isInteger(fv) || fv > FORMAT_VERSION) {
    throw new ZipError('E_IMPORT_FORMAT_VERSION', `包格式版本 ${manifest.formatVersion} 过新，请升级插件`)
  }
  const ver = checkPluginVersion(manifest.pluginVersion)
  if (!ver.ok) throw new ZipError(ver.code, ver.message)
  if (ver.warning) warnings.push(ver.warning)
  if (!map.has('README.md')) throw new ZipError('E_IMPORT_MISSING_ENTRY', '包内缺少 README.md')

  const declared = new Set()
  const bad = []
  for (const f of Array.isArray(manifest.files) ? manifest.files : []) {
    if (!f || typeof f.path !== 'string') continue
    declared.add(f.path)
    const data = map.get(f.path)
    if (!data) { bad.push(f.path); continue }
    if (typeof f.bytes === 'number' && data.length !== f.bytes) bad.push(f.path)
    else if (f.sha256 && sha256(data) !== f.sha256) bad.push(f.path)
  }
  if (bad.length) {
    throw new ZipError('E_IMPORT_SHA_MISMATCH', `包内文件校验失败：${bad.slice(0, 5).join(', ')}`)
  }
  for (const name of map.keys()) {
    if (name === 'package.json' || name === 'README.md') continue
    if (!declared.has(name)) warnings.push(`W_EXTRA_ENTRY ${name}`)
  }
  const createdAt = Date.parse(manifest.createdAt || '')
  if (Number.isFinite(createdAt) && Math.abs(Date.now() - createdAt) > 10 * 60 * 1000) {
    warnings.push('W_CLOCK_SKEW')
  }
  return { manifest, warnings, entries: map, totalBytes: buf.length }
}

function extractToTmp(entries, zipName) {
  const dir = path.join(os.tmpdir(), `dml-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  for (const [name, data] of entries) {
    const target = path.resolve(dir, ...name.split('/'))
    if (!inside(target, dir)) throw new ZipError('E_IMPORT_ZIP_SLIP', `路径越界：${name}`)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, data)
  }
  return dir
}

/* ------------------------------------------------------------------ 合并规则（§5） */

function conflictsDir(root) { return path.join(runtimePaths(root).archiveDir, 'conflicts') }
function conflictSessionsDir(root) { return path.join(conflictsDir(root), 'sessions') }

function saveConflict(root, name, rows) {
  const dir = conflictsDir(root)
  mkdirSync(dir, { recursive: true })
  writeJsonlAtomic(path.join(dir, name), rows)
}

export function mergePreferences(root, tmpDir) {
  const p = runtimePaths(root)
  const local = readJsonl(p.preferencesRawFile)
  const incoming = readJsonl(path.join(tmpDir, 'preferences.raw.jsonl'))
  const warnings = []
  const seen = new Set(local.map((r) => rowHash(r)))
  const merged = local.map((r, i) => ({ row: r, origin: 0, i }))
  let added = 0
  let skipped = 0
  let corrupt = 0
  let sameAt = 0
  for (const row of incoming) {
    if (!row || typeof row !== 'object' || typeof row.key !== 'string' || !row.key) { corrupt++; continue }
    const h = rowHash(row)
    if (seen.has(h)) { skipped++; continue }
    const dupKeyAt = local.some((l) => l.key === row.key && l.at === row.at && rowHash(l) !== h)
    if (dupKeyAt) sameAt++
    seen.add(h)
    merged.push({ row, origin: 1, i: merged.length })
    added++
  }
  merged.sort((a, b) => {
    const at = String(a.row.at || '').localeCompare(String(b.row.at || ''))
    if (at) return at
    const key = String(a.row.key || '').localeCompare(String(b.row.key || ''))
    if (key) return key
    const hash = rowHash(a.row).localeCompare(rowHash(b.row))
    if (hash) return hash
    if (a.origin !== b.origin) return a.origin - b.origin
    return a.i - b.i
  })
  if (added > 0 || sameAt > 0) {
    writeJsonlAtomic(p.preferencesRawFile, merged.map((m) => m.row))
    writeJsonlAtomic(p.preferencesFile, derivePreferences(p.preferencesRawFile))
  }
  if (sameAt) warnings.push('W_PREF_SAME_AT')
  if (corrupt) warnings.push(`W_ITEM_CORRUPT preferences.raw.jsonl x${corrupt}`)
  return { added, skipped, corrupt, sameAt, warnings }
}

export function mergeEpisodes(root, tmpDir) {
  const p = runtimePaths(root)
  const local = readJsonl(p.manifestFile)
  const incoming = readJsonl(path.join(tmpDir, 'archive/manifest.jsonl'))
  const warnings = []
  const byId = new Map()
  for (const row of local) if (row && (row.id || row.sessionId)) byId.set(String(row.id || row.sessionId), row)
  const localRows = local.slice()
  let added = 0
  let skipped = 0
  let conflicts = 0
  let corrupt = 0
  const stamp = tsFile()
  const tmpSessions = path.join(tmpDir, 'episodes', 'sessions')
  for (const row of incoming) {
    const key = String(row?.id || row?.sessionId || '')
    if (!row || !key || !row.sessionId) { corrupt++; continue }
    const mdName = `${safeFileName(row.episodeId || row.id || row.sessionId)}.md`
    const mdTmp = path.join(tmpSessions, mdName)
    if (!existsSync(mdTmp)) { corrupt++; continue }
    const localRow = byId.get(key)
    if (!localRow) {
      byId.set(key, row)
      localRows.push(row)
      mkdirSync(p.sessionsDir, { recursive: true })
      cpSync(mdTmp, path.join(p.sessionsDir, mdName), { force: true })
      added++
      continue
    }
    const sameTime = String(localRow.archivedAt || '') === String(row.archivedAt || '')
    const sameSummary = String(localRow.summary || '') === String(row.summary || '')
    if (sameTime && sameSummary) { skipped++; continue }
    const localNewer = String(localRow.archivedAt || '') > String(row.archivedAt || '')
    const localMd = path.join(p.sessionsDir, mdName)
    if (!localNewer && !sameTime) {
      // incoming 更新：替换行；旧行/旧 md 存档
      saveConflict(root, `manifest-${safeFileName(row.episodeId || row.id || row.sessionId)}-${stamp}.jsonl`, [localRow])
      if (existsSync(localMd) && sha256(readFileSync(localMd)) !== sha256(readFileSync(mdTmp))) {
        mkdirSync(conflictSessionsDir(root), { recursive: true })
        cpSync(localMd, path.join(conflictSessionsDir(root), `${safeFileName(row.episodeId || row.id || row.sessionId)}-${stamp}.md`))
      }
      const idx = localRows.indexOf(localRow)
      if (idx >= 0) localRows[idx] = row
      byId.set(key, row)
      cpSync(mdTmp, localMd, { force: true })
      conflicts++
    } else {
      saveConflict(root, `manifest-${safeFileName(row.episodeId || row.id || row.sessionId)}-${stamp}.jsonl`, [row])
      if (existsSync(localMd) && sha256(readFileSync(localMd)) !== sha256(readFileSync(mdTmp))) {
        mkdirSync(conflictSessionsDir(root), { recursive: true })
        cpSync(mdTmp, path.join(conflictSessionsDir(root), `${safeFileName(row.episodeId || row.id || row.sessionId)}-${stamp}.md`))
      }
      skipped++
      warnings.push('W_CONFLICT_EPISODE')
    }
  }
  // 只在新行/替换发生时才重写（纯 skipped 的重导必须字节与 mtime 不变，U85）
  if (added || conflicts) writeJsonlAtomic(p.manifestFile, localRows)
  if (corrupt) warnings.push(`W_ITEM_CORRUPT archive/manifest.jsonl x${corrupt}`)
  return { added, skipped, conflicts, corrupt, warnings }
}

function capContentHash(record) {
  const files = (Array.isArray(record?.manifest?.files) ? record.manifest.files : [])
    .map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))
    .sort((a, b) => String(a.path).localeCompare(String(b.path)))
  return sha256(Buffer.from(canonicalJson(files), 'utf8'))
}

function copyDir(src, dest) {
  mkdirSync(dest, { recursive: true })
  for (const ent of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name)
    const d = path.join(dest, ent.name)
    if (ent.isDirectory()) copyDir(s, d)
    else if (ent.isFile()) cpSync(s, d, { force: true })
  }
}

export function mergeCapabilities(root, tmpDir, { packageId = '', createdAt = '' } = {}) {
  const p = runtimePaths(root)
  const incomingRoot = path.join(tmpDir, 'capabilities')
  const localRoot = p.capabilitiesDir
  const warnings = []
  const auditFile = p.capAuditFile
  let added = 0
  let skipped = 0
  let conflicts = 0
  let corrupt = 0
  const newIds = []
  const suffix = `i${String(createdAt || '').replace(/\D/g, '').slice(0, 12) || Date.now().toString().slice(-12)}`
  if (!existsSync(incomingRoot)) return { added, skipped, conflicts, corrupt, newIds, warnings }
  const ids = readdirSync(incomingRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith('cap-')).map((e) => e.name).sort()
  for (const id of ids) {
    const inIdDir = path.join(incomingRoot, id)
    const versions = readdirSync(inIdDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^v\d+$/.test(e.name))
      .map((e) => Number(e.name.slice(1)))
      .sort((a, b) => a - b)
    for (const version of versions) {
      const src = path.join(inIdDir, `v${version}`)
      let record = null
      try { record = JSON.parse(readFileSync(path.join(src, 'capability.json'), 'utf8')) } catch { record = null }
      if (!record || record.id !== id || Number(record.version) !== version) { corrupt++; continue }
      const inHash = capContentHash(record)
      const destDir = path.join(localRoot, id, `v${version}`)
      const destRecord = readJson(path.join(destDir, 'capability.json')) || null
      let targetId = id
      let copied = false
      if (!existsSync(destDir)) {
        copyDir(src, destDir)
        added++
        copied = true
      } else if (destRecord && capContentHash(destRecord) === inHash) {
        skipped++
        continue
      } else {
        // 同 (id,version) 不同内容 → 导入为新 id（§5.3.4）
        targetId = `${id}-${suffix}`
        const newDir = path.join(localRoot, targetId, `v${version}`)
        copyDir(src, newDir)
        const rewritten = {
          ...record,
          id: targetId,
          name: `${record.name || id}（导入副本 ${String(createdAt).slice(0, 10)}）`,
          parentVersion: null,
          generator: { kind: 'import', at: createdAt || nowIso(), pluginVersion: PLUGIN_VERSION }
        }
        writeJsonAtomic(path.join(newDir, 'capability.json'), rewritten)
        conflicts++
        newIds.push(targetId)
        copied = true
        try {
          appendJsonl(auditFile, { at: nowIso(), action: 'import-conflict', id: targetId, sourceId: id, version, packageId, pluginVersion: PLUGIN_VERSION })
        } catch { /* audit 不致命 */ }
      }
      if (copied && !isVersionComplete(root, targetId, version)) {
        try { rmSync(path.join(localRoot, targetId, `v${version}`), { recursive: true, force: true }) } catch { /* ignore */ }
        corrupt++
        warnings.push(`W_ITEM_CORRUPT capabilities/${targetId}/v${version}`)
      }
    }
  }
  if (corrupt) warnings.push(`W_ITEM_CORRUPT capabilities x${corrupt}`)
  return { added, skipped, conflicts, corrupt, newIds, warnings }
}

export function mergeAudit(root, tmpDir, { packageId = '' } = {}) {
  const auditDir = path.join(tmpDir, 'audit')
  if (!existsSync(auditDir)) return { added: 0, skipped: 0 }
  const p = runtimePaths(root)
  let added = 0
  let skipped = 0
  for (const name of readdirSync(auditDir)) {
    if (!/\.jsonl$/.test(name)) continue
    const incoming = readJsonl(path.join(auditDir, name))
    const dest = path.join(p.auditDir, name)
    const local = readJsonl(dest)
    // 去重不看 importedFrom：否则每次导入都会把上一轮的副本当成「新行」再追加一遍（U85 幂等）。
    const strip = (r) => { const { importedFrom, ...rest } = r; return rest }
    const seen = new Set(local.map((r) => rowHash(strip(r))))
    const rows = local.slice()
    let fileAdded = 0
    for (const row of incoming) {
      const h = rowHash(strip(row))
      if (seen.has(h)) { skipped++; continue }
      seen.add(h)
      rows.push({ ...row, importedFrom: packageId })
      added++
      fileAdded++
    }
    if (fileAdded) writeJsonlAtomic(dest, rows)
  }
  return { added, skipped }
}

export function mergeKnowledge(root, tmpDir, { packageId = '', createdAt = '' } = {}) {
  // v3.13：知识真合并（旧实现只会把整目录塞进 knowledge-imported 当「暂存」，等于导入后知识消失）。
  // 规则：同 id → 只补对方更高的版本；不同 id 但 problemClass 归一后撞车 → 不导入（避免克隆）；
  // 全新 → 整目录复制（含 versions/ 与 README）。
  const src = path.join(tmpDir, 'knowledge')
  if (!existsSync(src)) return { added: 0, skipped: 0, conflicts: 0, deferred: 0, markers: 0, warnings: [] }
  const warnings = []
  let added = 0
  let skipped = 0
  let markers = 0
  let localHeads = []
  try { localHeads = listKnowledgeHeads(root) } catch { localHeads = [] }
  const byId = new Map(localHeads.map((r) => [r.id, r]))
  const byClass = new Map()
  for (const r of localHeads) {
    if (r.status === 'superseded' || r.status === 'deleted') continue
    const key = normalizeProblemClassKey(r.problemClass)
    if (key && !byClass.has(key)) byClass.set(key, r)
  }
  let ids = []
  try { ids = readdirSync(src).filter((n) => /^kn-/.test(n)).sort() } catch { ids = [] }
  for (const dirId of ids) {
    const head = path.join(src, dirId, 'knowledge.json')
    if (!existsSync(head)) continue
    let rec = null
    try { rec = JSON.parse(readFileSync(head, 'utf8')) } catch { warnings.push(`W_KN_UNREADABLE ${dirId}`); continue }
    if (!rec || !KN_ID_RE.test(String(rec.id || ''))) { warnings.push(`W_KN_BAD_ID ${dirId}`); continue }
    const id = rec.id
    const local = byId.get(id)
    if (local) {
      const localVersion = Number(local.version || 0)
      if (Number(rec.version || 0) <= localVersion) { skipped += 1; continue }
      const srcVers = path.join(src, id, 'versions')
      let files = []
      try { files = readdirSync(srcVers) } catch { files = [] }
      const incoming = files
        .map((n) => Number(/^v(\d+)\.json$/.exec(n)?.[1]))
        .filter((n) => Number.isInteger(n) && n > localVersion)
        .sort((a, b) => a - b)
      if (!incoming.length && Number(rec.version) > localVersion) incoming.push(Number(rec.version))
      for (const v of incoming) {
        let vr = null
        try { vr = JSON.parse(readFileSync(path.join(srcVers, `v${v}.json`), 'utf8')) } catch { vr = v === Number(rec.version) ? rec : null }
        if (!vr) { warnings.push(`W_KN_VERSION_UNREADABLE ${id} v${v}`); continue }
        const w = writeKnowledgeVersion(root, { ...vr, id, version: v }, {
          action: 'import', reason: `导入记忆包 ${packageId}`, actor: 'import'
        })
        if (!w.ok) warnings.push(`W_KN_WRITE_FAILED ${id} v${v}`)
      }
      added += 1
      continue
    }
    const key = normalizeProblemClassKey(rec.problemClass)
    if (key && byClass.has(key)) {
      warnings.push(`W_KN_DUP_CLASS ${id}`)
      skipped += 1
      continue
    }
    copyDir(path.join(src, dirId), path.join(root, 'knowledge', dirId))
    byId.set(id, rec)
    if (key) byClass.set(key, rec)
    added += 1
  }
  if (added) {
    try { rebuildKnowledgeIndex(root, { quiet: true }) } catch { warnings.push('W_KN_INDEX_REBUILD_FAILED') }
  }
  // v1.5.14：自动知识提取标记（knowledge/.auto/<会话>.json）也必须随包迁移。
  // 旧实现只合并 kn-* 目录，新机丢标记后会把每条「已归档终稿」当成没抽取过，
  // 整批重新调用模型；超时/空响应/JSON 不可解析就显示成「知识提炼失败」，并重复产出候选。
  // 按会话合并：成功标记（done/none）优先于失败/跳过；同类取较新的 at，本机有效标记不被旧失败覆盖。
  const autoSrc = path.join(src, '.auto')
  if (existsSync(autoSrc)) {
    try {
      const autoDst = path.join(root, 'knowledge', '.auto')
      mkdirSync(autoDst, { recursive: true })
      const good = (m) => (m && (m.status === 'done' || m.status === 'none') ? 1 : 0)
      const atOf = (m) => { const t = Date.parse(m?.at || ''); return Number.isFinite(t) ? t : 0 }
      let names = []
      try { names = readdirSync(autoSrc).filter((n) => n.endsWith('.json')).sort() } catch { names = [] }
      for (const name of names) {
        const inFile = path.join(autoSrc, name)
        let incoming = null
        try { incoming = JSON.parse(readFileSync(inFile, 'utf8')) } catch { continue }
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) continue
        const dstFile = path.join(autoDst, name)
        let local = null
        try { local = JSON.parse(readFileSync(dstFile, 'utf8')) } catch { local = null }
        if (local && (good(local) > good(incoming) || (good(local) === good(incoming) && atOf(local) >= atOf(incoming)))) continue
        copyFileSync(inFile, dstFile)
        markers += 1
      }
    } catch { warnings.push('W_AUTO_MARKERS_FAILED') }
  }
  try {
    appendKnowledgeAudit(root, { at: nowIso(), action: 'import', packageId, createdAt, added, skipped })
  } catch { /* ignore */ }
  return { added, skipped, conflicts: 0, deferred: 0, markers, warnings }
}

/**
 * v3.13：设置迁移（config.json）。目标机已有的值不覆盖，只补缺；
 * 冲突时记 W_SETTINGS_KEPT_LOCAL，让用户知道「本机设置优先」。
 */
export function mergeSettings(root, tmpDir) {
  const src = path.join(tmpDir, 'config.json')
  if (!existsSync(src)) return { applied: 0, kept: 0, warnings: [] }
  let incoming = null
  try { incoming = JSON.parse(readFileSync(src, 'utf8')) } catch { return { applied: 0, kept: 0, warnings: ['W_SETTINGS_UNREADABLE'] } }
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return { applied: 0, kept: 0, warnings: ['W_SETTINGS_UNREADABLE'] }
  const target = configPath(root)
  let local = {}
  try { if (existsSync(target)) local = JSON.parse(readFileSync(target, 'utf8')) || {} } catch { local = {} }
  let applied = 0
  let kept = 0
  const fillMissing = (dst, srcObj) => {
    for (const key of Object.keys(srcObj)) {
      const next = srcObj[key]
      if (!(key in dst)) { dst[key] = next; applied += 1; continue }
      const isObj = next && typeof next === 'object' && !Array.isArray(next)
        && dst[key] && typeof dst[key] === 'object' && !Array.isArray(dst[key])
      if (isObj) { fillMissing(dst[key], next); continue }
      if (canonicalJson(dst[key]) !== canonicalJson(next)) kept += 1
    }
  }
  for (const key of Object.keys(incoming)) {
    if (!CONFIG_KEYS.includes(key)) continue
    const next = incoming[key]
    if (!(key in local)) { local[key] = next; applied += 1; continue }
    const isObj = next && typeof next === 'object' && !Array.isArray(next)
      && local[key] && typeof local[key] === 'object' && !Array.isArray(local[key])
    if (isObj) { fillMissing(local[key], next); continue }
    if (canonicalJson(local[key]) !== canonicalJson(next)) kept += 1
  }
  if (applied) writeJsonAtomic(target, local)
  const warnings = kept ? ['W_SETTINGS_KEPT_LOCAL'] : []
  return { applied, kept, warnings }
}

/**
 * v3.13：召回去重状态迁移（.state.json）。挪机后「哪些记忆已经注入过」不该从零开始，
 * 否则同一批偏好会被重复注入一遍。数组做并集（按行哈希去重），计数取较大值，
 * turns/autoExtract/valueGate 以本机为准（只补缺）。
 */
export function mergeRuntimeState(root, tmpDir, state = null) {
  const src = path.join(tmpDir, '.state.json')
  if (!existsSync(src)) return { merged: 0, warnings: [] }
  let incoming = null
  try { incoming = JSON.parse(readFileSync(src, 'utf8')) } catch { return { merged: 0, warnings: ['W_STATE_UNREADABLE'] } }
  if (!incoming || typeof incoming !== 'object') return { merged: 0, warnings: ['W_STATE_UNREADABLE'] }
  const paths = runtimePaths(root)
  let target = state
  if (!target || typeof target !== 'object') {
    try { target = existsSync(paths.stateFile) ? JSON.parse(readFileSync(paths.stateFile, 'utf8')) : {} } catch { target = {} }
  }
  if (!target || typeof target !== 'object') target = {}
  let merged = 0
  for (const key of ['injected', 'recalls', 'misses']) {
    const mine = Array.isArray(target[key]) ? target[key] : []
    const theirs = Array.isArray(incoming[key]) ? incoming[key] : []
    if (!theirs.length) continue
    const seen = new Set(mine.map((row) => rowHash(row)))
    for (const row of theirs) {
      if (!row || typeof row !== 'object') continue
      const h = rowHash(row)
      if (seen.has(h)) continue
      seen.add(h)
      mine.push(row)
      merged += 1
    }
    target[key] = mine
  }
  if (incoming.turns && typeof incoming.turns === 'object' && !Array.isArray(incoming.turns)) {
    target.turns = { ...incoming.turns, ...(target.turns || {}) }
  }
  if (Number.isFinite(Number(incoming.seenRawCount))) {
    target.seenRawCount = Math.max(Number(target.seenRawCount) || 0, Number(incoming.seenRawCount))
  }
  for (const key of ['autoExtract', 'valueGate']) {
    const next = incoming[key]
    if (next && typeof next === 'object' && !Array.isArray(next)) {
      target[key] = { ...next, ...(target[key] || {}) }
    }
  }
  target.version = Math.max(Number(target.version) || 0, Number(incoming.version) || 0)
  target.updatedAt = nowIso()
  if (!state) {
    try { writeJsonAtomic(paths.stateFile, target) } catch { return { merged, warnings: ['W_STATE_WRITE_FAILED'] } }
  }
  return { merged, warnings: [] }
}

/**
 * v3.13：回收站映射（archive/trash-index.json）。挪机后「哪些会话已被用户删掉」必须跟着走，
 * 否则新机器会把这些会话当成待归档的活会话重新学一遍。本机没有就整份落，有就只补缺键。
 */
export function mergeTrashIndex(root, tmpDir) {
  const src = path.join(tmpDir, 'archive', 'trash-index.json')
  if (!existsSync(src)) return { restored: false, added: 0 }
  let incoming = null
  try { incoming = JSON.parse(readFileSync(src, 'utf8')) } catch { return { restored: false, added: 0, warnings: ['W_TRASH_INDEX_UNREADABLE'] } }
  if (!incoming || typeof incoming !== 'object') return { restored: false, added: 0, warnings: ['W_TRASH_INDEX_UNREADABLE'] }
  const dest = path.join(root, 'archive', 'trash-index.json')
  let local = null
  try { if (existsSync(dest)) local = JSON.parse(readFileSync(dest, 'utf8')) } catch { local = null }
  if (!local || typeof local !== 'object') {
    mkdirSync(path.dirname(dest), { recursive: true })
    writeJsonAtomic(dest, incoming)
    return { restored: true, added: Object.keys(incoming.entries || {}).length }
  }
  const mine = local.entries && typeof local.entries === 'object' && !Array.isArray(local.entries) ? local.entries : (local.entries = {})
  let added = 0
  for (const [key, val] of Object.entries(incoming.entries || {})) {
    if (key in mine) continue
    mine[key] = val
    added += 1
  }
  if (added) {
    local.lastScanAt = incoming.lastScanAt || local.lastScanAt || nowIso()
    writeJsonAtomic(dest, local)
  }
  return { restored: false, added }
}

/* ------------------------------------------------------------------ 备份/回滚/锁 */

export function backupRoot(root, { logger = console, dir = '' } = {}) {
  const base = dir || backupsDir()
  mkdirSync(base, { recursive: true })
  const dest = path.join(base, `memory-preimport-${tsFile()}`)
  mkdirSync(dest, { recursive: true })
  const skip = /[\\/]archive[\\/]backups([\\/]|$)/i
  cpSync(root, dest, {
    recursive: true,
    force: true,
    filter: (src) => !skip.test(src)
  })
  const t = statTree(dest)
  const files = t.files
  const bytes = t.bytes
  writeJsonAtomic(path.join(dest, 'backup.json'), { at: nowIso(), files, bytes })
  return { path: dest, files, bytes }
}

export function rollbackFromBackup(root, backupPath, { logger = console, state } = {}) {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  cpSync(backupPath, root, {
    recursive: true,
    force: true,
    filter: (src) => path.basename(src) !== 'backup.json'
  })
  try { ensureLayout(root) } catch { /* ignore */ }
  try { if (existsSync(path.join(root, 'vault'))) tightenAcl(path.join(root, 'vault')) } catch { /* ignore */ }
  try { state?.rebind?.(root) } catch { /* ignore */ }
  // 备份内含完整派生投影，逐字节还原即可；不再 rebuild（rebuild 会重写 index，破坏 U85 的字节/mtime 判据）
  return { ok: true, restored: backupPath }
}

function lockPath(root) { return path.join(root, '.import.lock') }

/** 文件系统权限类错误（F1：只读根归一为 E_IMPORT_NOT_WRITABLE，而不是裸 EPERM）。 */
function isFsPermissionError(err) {
  return ['EPERM', 'EACCES', 'EROFS', 'ENOTDIR'].includes(String(err?.code || ''))
}

/** 可写性预检（必须在 acquireLock 之前跑：只读根上 openSync(wx) 会先抛裸 EPERM）。 */
function assertWritableRoot(root) {
  try {
    if (!existsSync(root)) ensureLayout(root)
  } catch (err) {
    if (isFsPermissionError(err)) throw new ZipError('E_IMPORT_NOT_WRITABLE', '记忆区不可写：无法创建记忆根')
    throw err
  }
  const probe = path.join(root, `.import-probe-${process.pid}-${Date.now()}.tmp`)
  try { writeFileSync(probe, 'ok'); unlinkSync(probe) } catch {
    throw new ZipError('E_IMPORT_NOT_WRITABLE', '记忆区不可写')
  }
}

function acquireLock(root) {
  const file = lockPath(root)
  mkdirSync(path.dirname(file), { recursive: true })
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() })
  try {
    const fd = openSync(file, 'wx')
    writeSync(fd, payload, 0, 'utf8')
    closeSync(fd)
    return
  } catch (err) {
    if (isFsPermissionError(err)) throw new ZipError('E_IMPORT_NOT_WRITABLE', '记忆区不可写：无法创建导入锁')
    let info = null
    try { info = JSON.parse(readFileSync(file, 'utf8')) } catch { info = null }
    const age = Date.now() - Number(info?.at || 0)
    if (!info || age > LIMITS.lockTtlMs) {
      writeFileSync(file, payload, 'utf8')
      return
    }
    throw new ZipError('E_IMPORT_LOCKED', `另一个会话正在导入（pid ${info.pid}，${Math.round(age / 1000)}s 前）`)
  }
}

function releaseLock(root) {
  try { unlinkSync(lockPath(root)) } catch { /* ignore */ }
}

/** 清理备份（保留最近 N 个、不删 24h 内、总量 ≤2GB）。 */
export function cleanupBackups({ logger = console, dir = '' } = {}) {
  const base = dir || backupsDir()
  let names = []
  try { names = readdirSync(base) } catch { return { removed: 0 } }
  const entries = names
    .filter((n) => /^memory-preimport-/.test(n))
    .map((n) => {
      const abs = path.join(base, n)
      let bytes = 0
      try { bytes = statTree(abs).bytes } catch { bytes = 0 }
      let mtime = 0
      try { mtime = statSync(abs).mtimeMs } catch { mtime = 0 }
      return { name: n, abs, bytes, mtime }
    })
    .sort((a, b) => b.name.localeCompare(a.name))
  let removed = 0
  let total = entries.reduce((s, e) => s + e.bytes, 0)
  const keepUntil = Date.now() - 24 * 60 * 60 * 1000
  entries.forEach((e, i) => {
    const over = i >= LIMITS.keepBackups || total > LIMITS.backupsMaxBytes
    if (!over) return
    if (e.mtime > keepUntil) return
    try { rmSync(e.abs, { recursive: true, force: true }); removed++; total -= e.bytes } catch { /* ignore */ }
  })
  return { removed }
}

/* ------------------------------------------------------------------ 导入编排 */

function dryRunPreview(root, tmpDir, manifest = null) {
  const p = runtimePaths(root)
  const localPrefs = readJsonl(p.preferencesRawFile)
  const incomingPrefs = readJsonl(path.join(tmpDir, 'preferences.raw.jsonl'))
  const prefHashes = new Set(localPrefs.map((r) => rowHash(r)))
  const preferences = { add: 0, dup: 0 }
  for (const row of incomingPrefs) {
    if (!row || typeof row.key !== 'string') continue
    if (prefHashes.has(rowHash(row))) preferences.dup++
    else preferences.add++
  }
  const localEps = new Map(readJsonl(p.manifestFile).map((r) => [String(r.id || r.sessionId), r]))
  const episodes = { add: 0, skip: 0, conflict: 0 }
  for (const row of readJsonl(path.join(tmpDir, 'archive/manifest.jsonl'))) {
    const key = String(row?.id || row?.sessionId || '')
    if (!key) continue
    const local = localEps.get(key)
    if (!local) episodes.add++
    else if (String(local.archivedAt) === String(row.archivedAt) && String(local.summary) === String(row.summary)) episodes.skip++
    else if (String(row.archivedAt) > String(local.archivedAt)) episodes.conflict++
    else episodes.skip++
  }
  const capabilities = { add: 0, skip: 0, conflict: 0 }
  const inCaps = path.join(tmpDir, 'capabilities')
  if (existsSync(inCaps)) {
    for (const id of readdirSync(inCaps)) {
      const idDir = path.join(inCaps, id)
      if (!statSync(idDir).isDirectory()) continue
      for (const v of readdirSync(idDir)) {
        if (!/^v\d+$/.test(v)) continue
        const record = readJson(path.join(idDir, v, 'capability.json'))
        if (!record) continue
        const local = readJson(path.join(p.capabilitiesDir, id, v, 'capability.json'))
        if (!local) capabilities.add++
        else if (capContentHash(local) === capContentHash(record)) capabilities.skip++
        else capabilities.conflict++
      }
    }
  }
  return {
    preferences, episodes, capabilities,
    knowledge: { deferred: existsSync(path.join(tmpDir, 'knowledge')) ? 1 : 0 },
    conversations: planConversationImport({ root, manifest, partsDir: tmpDir }),
    vault: vaultMergePlan(root, tmpDir)
  }
}

/**
 * 导入入口（I0–I11）。
 * @param {{root:string, zipPath:string, dryRun?:boolean, scheduler?:object, flags?:object, state?:object, logger?:object, onStage?:Function, _failAfterMerge?:string}} opts
 */
export async function importMemoryPackage({
  root, zipPath, dryRun = false, scheduler, flags, state, logger = console, onStage, _failAfterMerge, backupDir = '',
  vaultPassphrase = ''
} = {}) {
  const t0 = Date.now()
  const warnings = []
  const report = (s, p, t) => { stage(s, p, t); try { onStage?.(s, p, t) } catch { /* ignore */ } }
  setPhase('importing', 'validate')
  const file = assertZipPath(root, zipPath)
  // F1：先探测可写性再取锁——否则只读根上会先抛裸 EPERM，且锁也不该在不可写根里出现
  assertWritableRoot(root)
  acquireLock(root)
  let tmpDir = ''
  let backup = null
  let merged = null
  let installedConversations = null
  try {
    report('inspect')
    const inspected = inspectPackage({ zipPath: file })
    warnings.push(...inspected.warnings)
    const manifest = inspected.manifest
    report('extract', 0, inspected.entries.size)
    tmpDir = extractToTmp(inspected.entries, file)
    const vaultPlan = vaultMergePlan(root, tmpDir)

    if (dryRun) {
      const preview = dryRunPreview(root, tmpDir, manifest)
      warnings.push(...(preview.conversations?.warnings || []))
      return { ok: true, dryRun: true, packageId: manifest.packageId, manifest, preview, warnings, tookMs: Date.now() - t0 }
    }

    // 保险箱随包迁移：在备份/写盘之前完成「包内保险箱要不要接管、口令对不对」的判定。
    // 口令只在本进程内存里用于校验，不写日志/不写审计/不回显。
    if (vaultPlan.included) {
      if (vaultPlan.error) {
        throw new ZipError('E_VAULT_INVALID', `包内保险箱无法读取，已取消导入（未改动任何数据）：${vaultPlan.error}`)
      }
      if (vaultPlan.action === 'adopt') {
        if (typeof vaultPassphrase !== 'string' || !vaultPassphrase) {
          throw new ZipError('E_VAULT_PASSPHRASE_REQUIRED', '这个记忆包包含加密保险箱：请输入原电脑设置的恢复口令，再执行导入')
        }
        if (!verifyRecoveryPassphrase(tmpDir, vaultPassphrase)) {
          throw new ZipError('E_VAULT_PASSPHRASE_WRONG', '恢复口令不正确，无法接管包内保险箱；本次导入已取消，未改动任何数据')
        }
      } else if (vaultPlan.action === 'skip-no-passphrase') {
        warnings.push('W_VAULT_NO_PASSPHRASE')
      } else if (vaultPlan.action === 'keep-local' && vaultPlan.localState === 'conflict') {
        warnings.push('W_VAULT_KEPT_LOCAL')
      }
    }

    report('backup')
    try { backup = backupRoot(root, { logger, dir: backupDir }) } catch (err) {
      throw new ZipError('E_IMPORT_BACKUP_FAILED', `备份当前记忆失败：${String(err?.message || err)}`)
    }

    try { scheduler?.pause?.() } catch { /* ignore */ }
    if (flags) flags.importing = true

    // v7.5：保险箱先落地（只在 action==='adopt' 时），后面的合并若失败会被 backup 的 rollback 一并回滚。
    let vaultResult = { included: !!vaultPlan.included }
    if (vaultPlan.included) {
      if (vaultPlan.action === 'adopt') {
        report('vault-adopt')
        try { installVaultFromPackage(root, tmpDir, vaultPassphrase) } catch (err) {
          if (err instanceof ZipError) throw err
          throw new ZipError('E_VAULT_ADOPT_FAILED', `接管包内保险箱失败：${String(err?.message || err)}`)
        }
        const st = vaultStatus(root)
        vaultResult = { included: true, action: 'adopted', itemCount: st.itemCount, recoveryPassphrase: st.recoveryPassphrase }
      } else {
        vaultResult = {
          included: true,
          action: vaultPlan.action,
          localState: vaultPlan.localState,
          itemCount: vaultPlan.itemCount
        }
      }
    }

    report('merge-preferences')
    const prefs = mergePreferences(root, tmpDir)
    warnings.push(...prefs.warnings)
    report('merge-episodes')
    const eps = mergeEpisodes(root, tmpDir)
    warnings.push(...eps.warnings)
    report('merge-capabilities')
    const caps = mergeCapabilities(root, tmpDir, { packageId: manifest.packageId, createdAt: manifest.createdAt })
    warnings.push(...caps.warnings)
    report('merge-audit')
    const audit = mergeAudit(root, tmpDir, { packageId: manifest.packageId })
    report('merge-knowledge')
    const knowledge = mergeKnowledge(root, tmpDir, { packageId: manifest.packageId, createdAt: manifest.createdAt })
    warnings.push(...knowledge.warnings)
    // v3.13：设置与召回去重状态也属于「用户信息」，一并迁移
    const settings = mergeSettings(root, tmpDir)
    warnings.push(...settings.warnings)
    const runtimeState = mergeRuntimeState(root, tmpDir, state)
    warnings.push(...runtimeState.warnings)
    const trashIndex = mergeTrashIndex(root, tmpDir)
    warnings.push(...(trashIndex.warnings || []))

    // v1.5.13：周期性对话 ∪ 未归档对话还原到 <DSH_HOME>/sessions/（不改本机已有同名对话）
    report('merge-conversations')
    let conversationsResult = { available: false, added: 0, identical: 0, keptLocal: 0, sessions: 0, bytes: 0 }
    if (resolveDshHome(root)) {
      const conv = installConversations({ root, manifest, partsDir: tmpDir })
      installedConversations = conv
      warnings.push(...(conv.warnings || []))
      conversationsResult = {
        available: true, added: conv.added, identical: conv.identical,
        keptLocal: conv.keptLocal, sessions: conv.sessions, bytes: conv.bytes
      }
    }

    merged = {
      added: prefs.added + eps.added + caps.added + knowledge.added,
      skipped: prefs.skipped + eps.skipped + caps.skipped + audit.skipped,
      conflicts: eps.conflicts + caps.conflicts + knowledge.conflicts,
      preferences: prefs.added,
      episodes: eps.added,
      capabilities: caps.added
    }

    if (_failAfterMerge) {
      // 仅测试注入：模拟 I10 重建失败，验证自动回滚
      throw new ZipError('E_IMPORT_REBUILD_FAILED', `注入失败（${_failAfterMerge}）`)
    }

    report('rebuild')
    let rebuilt = null
    const changedAny = merged.added > 0 || merged.conflicts > 0 || (knowledge.deferred || 0) > 0
    if (changedAny) {
      try {
        rebuilt = rebuildFromManifest(root, { hard: true })
        rebuildCapabilityIndex(root)
      } catch (err) {
        throw new ZipError('E_IMPORT_REBUILD_FAILED', `合并后重建失败：${String(err?.message || err)}`)
      }
    } else {
      // 重复导入 = 纯 no-op：不重写任何派生文件（U85 字节/mtime 不变）
      rebuilt = { episodes: readJsonl(path.join(root, 'archive', 'manifest.jsonl')).length }
    }

    // 对账（truth 类）：实际 manifest 行数应等于本地行数（merge 已保证），
    // 与包内 counts 不一致只记 warning（对方导出后又有新归档是正常的）。
    const localManifestRows = readJsonl(path.join(root, 'archive', 'manifest.jsonl')).length
    if (Number.isFinite(Number(manifest.counts?.episodes)) && localManifestRows < Number(manifest.counts.episodes)) {
      warnings.push('W_COUNT_MISMATCH')
    }

    report('finalize')
    const mergeRow = {
      at: nowIso(),
      action: 'import',
      packageId: manifest.packageId,
      packagePath: file,
      packageCreatedAt: manifest.createdAt,
      pluginVersion: manifest.pluginVersion,
      formatVersion: manifest.formatVersion,
      sourceRootHash: manifest.sourceRootHash,
      counts: { preferences: prefs.added, episodes: eps.added, capabilities: caps.added, knowledge: knowledge.added, conversations: conversationsResult.added },
      added: merged.added,
      skipped: merged.skipped,
      conflicts: merged.conflicts,
      vault: vaultResult,
      backupPath: backup.path,
      warnings: warnings.filter((w) => w.startsWith('W_')),
      tookMs: Date.now() - t0
    }
    try { appendJsonl(path.join(runtimePaths(root).auditDir, 'package-merges.jsonl'), mergeRow) } catch { /* ignore */ }

    return {
      ok: true,
      dryRun: false,
      packageId: manifest.packageId,
      counts: { added: merged.added, skipped: merged.skipped, conflicts: merged.conflicts, rebuilt: rebuilt?.episodes ?? 0 },
      detail: {
        preferences: prefs.added,
        episodes: eps.added,
        capabilities: caps.added,
        knowledge: knowledge.added,
        skippedPrefs: prefs.skipped,
        skippedEpisodes: eps.skipped,
        skippedCapabilities: caps.skipped,
        settings: settings.applied,
        settingsKeptLocal: settings.kept,
        stateRows: runtimeState.merged,
        trashIndexRows: trashIndex.added,
        knowledgeMarkers: knowledge.markers || 0,
        conversations: conversationsResult.added,
        conversationSessions: conversationsResult.sessions
      },
      conversations: conversationsResult,
      backupPath: backup.path,
      vault: vaultResult,
      warnings,
      tookMs: Date.now() - t0
    }
  } catch (err) {
    packageStatus.error = String(err?.code || err?.message || err)
    if (installedConversations) {
      try { rollbackInstalledConversations(installedConversations) } catch (rollErr) {
        logger?.warn?.('[dsh-memory-spark] conversation rollback failed:', String(rollErr?.message || rollErr))
      }
      installedConversations = null
    }
    // I8 之后失败 → 回滚；I8 前失败（无备份）→ 未写盘，直接抛出
    if (backup) {
      let rb = { ok: false }
      try {
        rb = rollbackFromBackup(root, backup.path, { logger, state })
        try {
          appendJsonl(path.join(runtimePaths(root).auditDir, 'package-merges.jsonl'), {
            at: nowIso(), action: 'rollback', error: String(err?.code || err?.message || err),
            backupPath: backup.path, restoredBytes: rb.ok ? backup.bytes : 0
          })
        } catch { /* ignore */ }
      } catch (rollErr) {
        logger?.warn?.('[dsh-memory-spark] rollback failed:', String(rollErr?.message || rollErr))
        const e = new ZipError('E_IMPORT_ROLLBACK_FAILED', `导入失败且回滚失败，请用备份恢复：${backup.path}`)
        e.backupPath = backup.path
        throw e
      }
      err.rollback = { ok: rb.ok }
      err.backupPath = backup.path
    }
    throw err
  } finally {
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    try { releaseLock(root) } catch { /* ignore */ }
    try { scheduler?.resume?.() } catch { /* ignore */ }
    if (flags) flags.importing = false
    if (packageStatus.phase === 'importing') packageStatus.phase = 'idle'
    try { cleanupBackups({ logger, dir: backupDir }) } catch { /* ignore */ }
  }
}

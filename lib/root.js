/**
 * lib/root.js — 记忆根解析 / 可用性校验 / 迁移状态机（v2 §5）
 *
 * 解析优先级：指针文件（根之外）→ Config.root → DEFAULT_ROOT。
 * 指针放在记忆根之外是刻意的：换根后仍能知道"当前该用哪个根"。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, cpSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_ROOT, fileExists, readJson, readJsonl, runtimePaths, writeAtomic } from './fs.js'

export const POINTER_FILE = path.join(os.homedir(), '.dsh', 'memory-root.json')
export const ROOT_SCHEMA = 1

/** 当前生效的指针文件路径：允许 DSH_MEMORY_POINTER 覆盖（V2-09：测试/脚本不得改线上指针）。 */
export function pointerFile() {
  const env = process.env.DSH_MEMORY_POINTER
  return typeof env === 'string' && env.trim() ? path.resolve(env.trim()) : POINTER_FILE
}

/** 记忆根内的合法顶层条目（用于 E_NOT_EMPTY 的 adopt 判定）。 */
const PLUGIN_ENTRIES = new Set([
  'config.json', '.state.json', '.debug-prestep.jsonl', '.decision.json', '.queue', '.migrating',
  'preferences.jsonl', 'preferences.raw.jsonl', 'index', 'episodes', 'capabilities', 'archive', 'audit', 'README.md',
  'knowledge', 'jobs', 'stats', 'updates', 'vault', 'aliases.json', '.models', 'search-cache.json',
  '.import.lock', 'config.json.bak-sem', 'exports', 'backups', 'knowledge-imported'
])

/** 系统/敏感目录（大小写不敏感，按解析后的真实路径比）。 */
function systemDirs() {
  const home = os.homedir()
  const dirs = [
    process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.ProgramData, path.join(home, '.dsh')
  ].filter(Boolean)
  const out = []
  for (const d of dirs) {
    if (!d) continue
    out.push(path.resolve(d))
  }
  // %USERPROFILE%\.dsh 下的敏感子目录
  for (const sub of ['sessions', 'profiles', 'logs', 'attachments', 'cache', 'storages']) {
    out.push(path.resolve(home, '.dsh', sub))
  }
  return out
}

export function isAbsoluteWin(p) {
  return typeof p === 'string' && /^[A-Za-z]:[\\/]/.test(p)
}

function norm(p) {
  return path.resolve(String(p || '')).replace(/[\\/]+$/, '')
}

export function readPointer(file = pointerFile()) {
  if (!fileExists(file)) return null
  const raw = readJson(file, null)
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.root !== 'string' || !isAbsoluteWin(raw.root)) return null
  return raw
}

export function writePointer(root, previous, file = pointerFile()) {
  const payload = { version: ROOT_SCHEMA, root: norm(root), updatedAt: new Date().toISOString(), previous: previous || '' }
  mkdirSync(path.dirname(file), { recursive: true })
  writeAtomic(file, JSON.stringify(payload, null, 2))
  return payload
}

/**
 * 解析当前记忆根。
 * @returns {{root:string, rootSource:'pointer'|'config'|'default', pointerFile:string, pointerStale:boolean}}
 */
export function resolveRoot({ configRoot = '', pointerFile: file = pointerFile() } = {}) {
  const pointer = readPointer(file)
  let pointerStale = false
  if (pointer) {
    // v7.6：指针/显式 config 指向的是「已经在用的根」——里面可能还有 .models / vault / updates /
    // 历史 .backup-* 等非基础条目，不能套用「接管陌生目录」的非空白名单检查，否则真实根会被判 stale
    // 而退回默认根（重启后看起来像新位置是空的）。
    const check = assertUsableRoot(pointer.root, { adopt: true, assumeRoot: true })
    if (check.ok) return { root: norm(pointer.root), rootSource: 'pointer', pointerFile: file, pointerStale: false }
    pointerStale = true
  }
  if (typeof configRoot === 'string' && configRoot.trim()) {
    const check = assertUsableRoot(configRoot, { adopt: true, assumeRoot: true })
    if (check.ok) return { root: norm(configRoot), rootSource: 'config', pointerFile: file, pointerStale }
  }
  return { root: norm(DEFAULT_ROOT), rootSource: 'default', pointerFile: file, pointerStale }
}

function insideAny(target, parents) {
  const t = norm(target).toLowerCase()
  return parents.some((p) => t === p.toLowerCase() || t.startsWith(p.toLowerCase() + path.sep))
}

/**
 * 目标根是否可用（§5.2）。
 * @returns {{ok:boolean, code?:string, message?:string, root?:string}}
 */
export function assertUsableRoot(target, { current = '', adopt = false, assumeRoot = false } = {}) {
  const raw = typeof target === 'string' ? target.trim() : ''
  // 只拒绝未展开的 home 简写（单独的 ~ 路径段），不要误伤 Windows 8.3 短名（如 RUNNER~1）。
  const homeShorthandSegment = /(?:^|[\\/])~(?=$|[\\/])/.test(raw)
  if (!raw || !isAbsoluteWin(raw) || homeShorthandSegment) {
    return { ok: false, code: 'E_NOT_ABSOLUTE', message: '必须是完整的绝对路径（例如 C:\\Users\\你\\memory）' }
  }
  const resolved = norm(raw)
  if (resolved.length < 4 || /^[A-Za-z]:[\\/]?$/.test(resolved)) {
    return { ok: false, code: 'E_SYSTEM_DIR', message: '不能用盘符根目录' }
  }
  if (insideAny(resolved, systemDirs()) || /[\\/]node_modules([\\/]|$)/i.test(resolved) || /[\\/]\.git([\\/]|$)/i.test(resolved)) {
    return { ok: false, code: 'E_SYSTEM_DIR', message: '不能放在系统目录或 .dsh 内部' }
  }
  if (current) {
    const cur = norm(current).toLowerCase()
    const t = resolved.toLowerCase()
    if (t === cur || t.startsWith(cur + path.sep) || cur.startsWith(t + path.sep)) {
      return { ok: false, code: 'E_NESTED_ROOT', message: '目标与当前记忆根互相嵌套' }
    }
  }
  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    return { ok: false, code: 'E_NOT_DIR', message: '目标已存在且不是目录' }
  }
  // 可写探测
  try {
    mkdirSync(resolved, { recursive: true })
    const probe = path.join(resolved, `.write-probe-${process.pid}-${Date.now()}`)
    writeFileSync(probe, 'ok', 'utf8')
    rmSync(probe, { force: true })
  } catch (err) {
    return { ok: false, code: 'E_NOT_WRITABLE', message: `目录不可写：${err?.code || err?.message || 'unknown'}` }
  }
  // 非空目录：只允许"本插件数据"且需要 adopt
  try {
    const entries = readdirSync(resolved)
    const foreign = entries.filter((name) => !PLUGIN_ENTRIES.has(name))
    // 已在用的根（assumeRoot）：只做可写/路径合法性检查，不因为包含额外用户文件而拒绝
    if (!assumeRoot) {
      if (entries.length && foreign.length && !adopt) {
        return { ok: false, code: 'E_NOT_EMPTY', message: `目标目录非空（含 ${foreign.slice(0, 3).join('/')}）` }
      }
      if (entries.length && foreign.length && adopt) {
        return { ok: false, code: 'E_NOT_EMPTY', message: '目标目录含非记忆文件，adopt 也不接管' }
      }
    }
  } catch (err) {
    return { ok: false, code: 'E_NOT_WRITABLE', message: String(err?.message || err) }
  }
  return { ok: true, root: resolved }
}

/** 递归统计文件数与字节数。 */
export function statTree(dir, { skip = ['.queue'] } = {}) {
  const list = []
  const walk = (cur, rel) => {
    let entries = []
    try { entries = readdirSync(cur, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (rel === '' && skip.includes(ent.name)) continue
      const abs = path.join(cur, ent.name)
      const relPath = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(abs, relPath)
      else if (ent.isFile()) {
        let bytes = 0
        try { bytes = statSync(abs).size } catch { bytes = 0 }
        list.push({ rel: relPath, abs, bytes })
      }
    }
  }
  walk(dir, '')
  return { files: list.length, bytes: list.reduce((n, f) => n + f.bytes, 0), list }
}

export function sha256File(file) {
  const h = createHash('sha256')
  h.update(readFileSync(file))
  return h.digest('hex')
}

function removeCreated(target, created) {
  for (const rel of created) {
    try { rmSync(path.join(target, rel), { force: true }) } catch { /* best effort */ }
  }
  // 递归删空目录（best effort）
  const prune = (dir) => {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) if (ent.isDirectory()) prune(path.join(dir, ent.name))
    try { if (!readdirSync(dir).length && dir !== target) rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  prune(target)
}

/** 迁移校验：文件数/字节/JSONL 逐行/JSON 解析/关键文件 sha。 */
export function verifyMigrated(src, dst, { created = [] } = {}) {
  const a = statTree(src)
  const b = statTree(dst, { skip: [] })
  const srcSet = new Map(a.list.map((f) => [f.rel, f]))
  const problems = []
  for (const f of b.list) {
    const s = srcSet.get(f.rel)
    if (!s) continue // dst 里 adopt 的额外文件不参与
    if (s.bytes !== f.bytes) problems.push({ file: f.rel, kind: 'bytes', expect: s.bytes, actual: f.bytes })
    else if (/\.(jsonl|json|tsv|ps1|js|mjs|cjs|ts|sh|py|md|txt|yml|yaml)$/i.test(f.rel)) {
      try {
        const x = readFileSync(s.abs)
        const y = readFileSync(path.join(dst, f.rel))
        if (!x.equals(y)) problems.push({ file: f.rel, kind: 'sha' })
      } catch (err) {
        problems.push({ file: f.rel, kind: 'read', detail: String(err?.message || err) })
      }
    }
  }
  for (const f of a.list) if (!b.list.some((g) => g.rel === f.rel)) problems.push({ file: f.rel, kind: 'missing' })
  // JSONL 行数与解析
  for (const f of a.list.filter((x) => x.rel.endsWith('.jsonl'))) {
    try {
      const lines = readJsonl(path.join(dst, f.rel))
      const srcLines = readJsonl(f.abs)
      if (lines.length !== srcLines.length) problems.push({ file: f.rel, kind: 'jsonl-lines', expect: srcLines.length, actual: lines.length })
    } catch (err) {
      problems.push({ file: f.rel, kind: 'jsonl-parse', detail: String(err?.message || err) })
    }
  }
  return { ok: problems.length === 0, problems, files: b.files, bytes: b.bytes, created }
}

/**
 * 迁移 M1–M7（§5.3）。失败时尽力回滚到旧根。
 *
 * v7.6（用户口径）：换位置 = 把已有全部记忆搬到新位置，旧位置不再留任何记忆数据。
 * 缺省 keepOld=false：复制并校验成功后把旧根改名为同级 `<旧根>.bak-<时间>` 备份（旧路径不存在、不再是记忆根）。
 * 只有显式 keepOld:true 才保留旧根（仅兼容旧调用/测试）。
 * @returns {Promise<object>}
 */
export async function migrateRoot({ from, to, keepOld = false, rootRef, state, scheduler, logger = console, onProgress, pointerFile: file = pointerFile() } = {}) {
  const src = norm(from)
  const dst = norm(to)
  if (rootRef && rootRef.get() === dst) return { ok: true, noop: true, from: src, to: dst }
  const check = assertUsableRoot(dst, { current: src })
  if (!check.ok) return { ok: false, code: check.code, message: check.message }
  if (!existsSync(src)) return { ok: false, code: 'E_NOT_SOURCE', message: '当前记忆根不存在' }

  const progress = typeof onProgress === 'function' ? onProgress : () => {}
  scheduler?.pause?.('migrating')
  const created = []
  let backup = ''
  let oldRootKept = false
  try {
    progress({ stage: 'M2', phase: 'plan' })
    const plan = statTree(src)
    const free = (() => { try { return null } catch { return null } })()
    progress({ stage: 'M3', phase: 'copy', files: plan.files, bytes: plan.bytes, free })
    cpSync(src, dst, { recursive: true, force: false, errorOnExist: false })
    // cpSync 不回报逐文件清单 → 用"迁移后 dst 中 src 里有、且之前不存在"的差集估计
    const before = new Set()
    for (const f of plan.list) {
      const abs = path.join(dst, f.rel)
      if (!existsSync(abs)) created.push(f.rel)
      else before.add(f.rel)
    }
    progress({ stage: 'M4', phase: 'verify' })
    const verify = verifyMigrated(src, dst, { created })
    if (!verify.ok) {
      removeCreated(dst, created)
      return { ok: false, code: 'E_MIGRATE_VERIFY', message: '迁移校验失败，已回滚（旧根未动）', problems: verify.problems.slice(0, 5) }
    }
    progress({ stage: 'M5', phase: 'switch' })
    const previous = rootRef?.get?.() || src
    try {
      writePointer(dst, previous, file)
    } catch (err) {
      removeCreated(dst, created)
      return { ok: false, code: 'E_POINTER_FAILED', message: `指针写入失败：${err?.message || err}` }
    }
    rootRef?.set?.(dst)
    state?.rebind?.(dst)
    scheduler?.setRoot?.(dst)
    if (keepOld === false) {
      try {
        const bak = `${src}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
        renameSync(src, bak)
        backup = bak
        progress({ stage: 'M7', phase: 'archive', bak })
      } catch (err) {
        oldRootKept = true
        logger?.warn?.(`[dsh-memory-spark] 旧根改名失败（已保留）：${err?.message || err}`)
      }
    }
    progress({ stage: 'M6', phase: 'done', files: verify.files, bytes: verify.bytes })
    return {
      ok: true, from: src, to: dst, files: verify.files, bytes: verify.bytes,
      verify: { files: verify.files, sha: true, jsonl: true }, tookMs: 0,
      backup,
      oldRootKept: keepOld === true || oldRootKept,
      note: keepOld === true ? 'old-root-kept' : (oldRootKept ? 'old-root-keep-failed' : 'old-root-moved')
    }
  } finally {
    scheduler?.resume?.()
  }
}

/** 启动清理：删掉超过 1 小时的 .staging 残留。 */
export function cleanupStaging(root) {
  const base = path.join(root, 'capabilities')
  if (!existsSync(base)) return 0
  let removed = 0
  for (const id of readdirSafe(base)) {
    const staging = path.join(base, id, '.staging')
    if (!existsSync(staging)) continue
    for (const name of readdirSafe(staging)) {
      const abs = path.join(staging, name)
      try {
        if (Date.now() - statSync(abs).mtimeMs > 3600_000) { rmSync(abs, { recursive: true, force: true }); removed++ }
      } catch { /* ignore */ }
    }
  }
  return removed
}

function readdirSafe(dir) {
  try { return readdirSync(dir) } catch { return [] }
}

export function rootPaths(root) {
  return runtimePaths(root)
}

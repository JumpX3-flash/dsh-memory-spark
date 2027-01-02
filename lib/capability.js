/**
 * lib/capability.js — 能力索引 / 版本迭代 S1–S6 / 删除 / 审计（v2 §2、§4）
 *
 * 硬约束：先校验新版完整，再删旧版；任一校验失败保留旧版并报错（禁止半删）。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  appendJsonl, ensureLayout, nowIso, readJson, readJsonl, runtimePaths, writeAtomic, writeJsonAtomic
} from './fs.js'
import { clean, truncateChars } from './protocol.js'
import { extractHash, rebuildCapabilityTriggers, safeScriptName } from './capability-extract.js'
import { validateCapabilityName } from './cap-name.js'
import { normalizeSkillTags } from './taxonomy.js'
import { PLUGIN_VERSION } from './version.js'

const INDEX_MAX_LINE = 2048

// ── 提交抗瞬时文件系统错误（t16 / U80c）──────────────────────────────────────
// 现场：renameSync(staging → vN) 只有一次尝试，一次 EPERM 就返回 E_COMMIT_FAILED，
// 既绕过外层 staging 清理（留下垃圾目录），也让一次毫秒级自愈的替换失败变成"版本没落地"。
// 口径对齐 lib/fs.js:91-99 的 writeAtomic：rename 失败属于可恢复/可重试，而不是直接放弃。
// t16：3 次重试（首次尝试之外的额外尝试），退避 10/30/90ms；只重试 EPERM|EACCES|EBUSY，
// 其它 errno（ENOSPC/EROFS/EXDEV…）立即失败，绝不被重试掩盖。
export const RETRYABLE_COMMIT_CODES = Object.freeze(['EPERM', 'EACCES', 'EBUSY'])
export const COMMIT_RETRY_DELAYS = Object.freeze([10, 30, 90])

let commitRename = (from, to) => renameSync(from, to)

/**
 * 测试专用：替换「提交版本目录」用的 rename 实现（传 null/undefined 复位）。
 * 返回旧实现，便于测试后还原（ESM 下不要靠真实 EPERM 碰运气）。
 */
export function __setCommitRenameForTest(fn) {
  const prev = commitRename
  commitRename = typeof fn === 'function' ? fn : (from, to) => renameSync(from, to)
  return prev
}

/** 同步退避等待（提交是同步 API，不引入 async 传染）。 */
function sleepSync(ms) {
  if (!(ms > 0)) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 把 staging 目录提交成版本目录：对瞬时错误做有限重试。
 * @returns {{ok:true, attempts:number}|{ok:false, attempts:number, code:string, error:any}}
 */
function commitVersionDir(from, to) {
  let attempts = 0
  for (let i = 0; ; i += 1) {
    attempts += 1
    try {
      commitRename(from, to)
      return { ok: true, attempts }
    } catch (err) {
      const code = String(err?.code || '')
      if (!RETRYABLE_COMMIT_CODES.includes(code) || i >= COMMIT_RETRY_DELAYS.length) {
        return { ok: false, attempts, code, error: err }
      }
      sleepSync(COMMIT_RETRY_DELAYS[i])
    }
  }
  // for 循环没有退出条件，只能经上面的 return 离开；此兜底让静态分析器也能确认全路径有返回值。
  return { ok: false, attempts, code: 'E_UNREACHABLE', error: new Error('commit retry loop exited unexpectedly') }
}

/**
 * 尽力回收空的 `.staging/`（成功与失败路径都要；非空/不存在时静默忽略）。
 * 用 rmdirSync 而非 rmSync(recursive)：只会删空目录，绝不误删并行写入还没提交的 staging。
 */
function pruneStagingRoot(stagingRoot) {
  try { rmdirSync(stagingRoot) } catch { /* ENOTEMPTY/ENOENT/EPERM：留给使用方或下次 */ }
}

export function slug(name) {
  const s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return s || 'capability'
}

export function normalizeName(name) {
  return String(name || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000·•\-_/、，。,:：;；()（）[\]【】"'“”‘’]/g, '')
    .slice(0, 60)
}

export function capabilityId(name) {
  return `cap-${createHash('sha1').update(normalizeName(name), 'utf8').digest('hex').slice(0, 8)}`
}

export const CAPABILITIES = Symbol('capabilities-index')

/** 读索引（只返回 active 行，坏行跳过）。 */
export function loadCapabilities(root) {
  const p = runtimePaths(root)
  const rows = readJsonl(p.capIndexFile)
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.status && row.status !== 'active') continue
    if (typeof row.id !== 'string' || !row.id.startsWith('cap-')) continue
    out.push({ ...row, triggers: normalizeTriggers(row.triggers) })
  }
  // V2-11：历史索引里若是 {token,count} 对象，读到时顺手把索引文件修一次（之后写入也走 projectRow 规整）
  try {
    const needsRepair = rows.some((row) => row && Array.isArray(row.triggers) && row.triggers.some((t) => t && typeof t !== 'string'))
    if (needsRepair) writeIndexRows(root, out)
  } catch { /* 修不成就只做投影规整，不影响读 */ }
  return out
}

export const loadCapabilityIndex = loadCapabilities

function writeIndexRows(root, rows) {
  const p = runtimePaths(root)
  const lines = rows.map((row) => {
    let line = JSON.stringify(projectRow(row))
    if (line.length > INDEX_MAX_LINE) line = JSON.stringify({ ...projectRow(row), description: truncateChars(row.description, 300) })
    return line
  })
  writeAtomic(p.capIndexFile, lines.join('\n') + (lines.length ? '\n' : ''))
}

export function normalizeTriggers(list) {
  return (Array.isArray(list) ? list : [])
    .map((t) => (typeof t === 'string' ? t : t && typeof t.token === 'string' ? t.token : ''))
    .filter(Boolean)
}

function projectRow(record) {
  return {
    schema: 2,
    id: record.id,
    name: record.name,
    description: truncateChars(record.description || '', 400),
    triggers: normalizeTriggers(record.triggers).slice(0, 12),
    status: 'active',
    version: record.version,
    parentVersion: record.parentVersion ?? null,
    confidence: record.confidence || 'derived',
    // t27：领域分类（与 manifest 行同口径；缺省空数组表示未分类）
    domains: Array.isArray(record.domains) ? record.domains.slice(0, 2) : [],
    bucket: Array.isArray(record.bucket) ? record.bucket.slice(0, 2) : [],
    // 2026-12-20 再次分类：技能标签（固定词表建议 + 自定标签规整）
    ...(Array.isArray(record.tags) && record.tags.length ? { tags: normalizeSkillTags(record.tags) } : {}),
    ...(record.whenToUse ? { whenToUse: truncateChars(String(record.whenToUse), 200) } : {}),
    ...(record.preconditions ? { preconditions: truncateChars(String(record.preconditions), 300) } : {}),
    scripts: (record.scripts || []).map((s) => ({ name: s.name, bytes: s.bytes, sha256: s.sha256, lang: s.lang })),
    sourceSessions: (record.sourceSessions || []).slice(0, 20),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  }
}

function capDir(root, id) {
  return path.join(runtimePaths(root).capabilitiesDir, id)
}

function versionDir(root, id, version) {
  return path.join(capDir(root, id), `v${version}`)
}

export function listVersions(root, id) {
  const dir = capDir(root, id)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((name) => name.match(/^v(\d+)$/))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b)
}

function readVersionRecord(root, id, version) {
  const file = path.join(versionDir(root, id, version), 'capability.json')
  return readJson(file, null)
}

/** §4.3：版本"完整"的判据。 */
export function isVersionComplete(root, id, version) {
  const dir = versionDir(root, id, version)
  const record = readVersionRecord(root, id, version)
  if (!record || record.schema !== 2 || record.id !== id || record.version !== version) return false
  const files = (record.manifest && record.manifest.files) || []
  const scripts = record.scripts || []
  if (record.manifest?.fileCount !== files.length) return false
  if (files.length !== scripts.length + 1) return false // scripts/** + README.md（capability.json 不自哈希）
  for (const entry of files) {
    const abs = path.join(dir, entry.path)
    if (!existsSync(abs)) return false
    const buf = readFileSync(abs)
    if (buf.length !== entry.bytes) return false
    const sha = createHash('sha256').update(buf).digest('hex')
    if (sha !== entry.sha256) return false
  }
  for (const s of scripts) {
    const abs = path.join(dir, String(s.storedAs || ''))
    if (!existsSync(abs) || statSync(abs).size === 0) return false
  }
  return true
}

/** 该 id 的最大完整版本（无则 null）。 */
export function readLatestComplete(root, id) {
  const versions = listVersions(root, id).filter((v) => isVersionComplete(root, id, v))
  if (!versions.length) return null
  const version = versions[versions.length - 1]
  const record = readVersionRecord(root, id, version)
  return record ? { version, record, dir: versionDir(root, id, version) } : null
}

/** §2.4：同一性判定。 */
export function resolveCapabilityId(root, { id = '', name = '', triggers = [], scriptNames = [] } = {}) {
  const caps = loadCapabilities(root)
  if (id) {
    const hit = caps.find((c) => c.id === id)
    if (hit) return { id: hit.id, existing: hit, reason: 'id' }
  }
  const norm = normalizeName(name)
  if (norm) {
    const hit = caps.find((c) => normalizeName(c.name) === norm)
    if (hit) return { id: hit.id, existing: hit, reason: 'name' }
  }
  const trig = new Set((triggers || []).map((t) => String(t).toLowerCase()))
  const scripts = new Set((scriptNames || []).map((s) => String(s).toLowerCase()))
  if (trig.size >= 2 && scripts.size >= 1) {
    for (const cap of caps) {
      const inter = (cap.triggers || []).filter((t) => trig.has(String(t).toLowerCase()))
      const names = (cap.scripts || []).map((s) => String(s.name).toLowerCase())
      const nameHit = names.some((n) => scripts.has(n))
      if (inter.length >= 2 && nameHit) return { id: cap.id, existing: cap, reason: 'triggers+scripts' }
    }
  }
  return { id: id || capabilityId(name || `capability-${Date.now()}`), existing: null, reason: 'new' }
}

function audit(root, row) {
  const p = runtimePaths(root)
  try { appendJsonl(p.capAuditFile, { at: nowIso(), pluginVersion: PLUGIN_VERSION, ...row }) } catch { /* audit 不致命 */ }
}

export function renderCapabilityMarkdown(record, auditRows = []) {
  const lines = []
  lines.push(`# ${record.name}（v${record.version}）`)
  lines.push('')
  lines.push(record.description || '')
  lines.push('')
  if ((record.tags || []).length) lines.push(`- 标签：${record.tags.join('、')}`)
  if (record.whenToUse) lines.push(`- 何时用：${record.whenToUse}`)
  if (record.preconditions) lines.push(`- 前提：${record.preconditions}`)
  lines.push(`- 能力 id：\`${record.id}\``)
  lines.push(`- 版本：v${record.version}${record.parentVersion ? `（上一版 v${record.parentVersion}）` : ''}`)
  lines.push(`- 来源：${record.confidence === 'explicit' ? '显式登记' : '会话自动提取'}`)
  lines.push(`- 触发词：${(record.triggers || []).join('、')}`)
  if (record.howToUse) lines.push(`- 用法：\`${record.howToUse}\``)
  lines.push('')
  lines.push('## 脚本')
  if (!(record.scripts || []).length) lines.push('（本条能力没有可复用脚本）')
  for (const s of record.scripts || []) {
    lines.push(`- \`${s.storedAs || s.name}\` · ${s.bytes}B · ${s.lang}${s.redacted ? ' · 已脱敏' : ''}`)
    if (s.origin?.path) lines.push(`  - 来源：${s.origin.tool} · ${s.origin.path}`)
  }
  if ((record.patches || []).length) {
    lines.push('')
    lines.push('## 增量修改（不当作脚本）')
    for (const p of record.patches.slice(0, 10)) lines.push(`- ${p.tool} · ${p.path} · ${p.hunks} hunk`)
  }
  if ((record.sourceSessions || []).length) {
    lines.push('')
    lines.push('## 来源会话')
    for (const sid of record.sourceSessions.slice(0, 10)) lines.push(`- ${sid}`)
  }
  if (auditRows.length) {
    lines.push('')
    lines.push('## 变更历史')
    for (const row of auditRows.slice(-8)) lines.push(`- ${row.at} · v${row.from}→v${row.to ?? '?'} · ${row.reason || ''}`)
  }
  return lines.join('\n')
}

/** 该 id 的审计行。 */
export function auditRowsFor(root, id) {
  return readJsonl(runtimePaths(root).capAuditFile).filter((r) => r && r.id === id)
}

/** 组一个版本记录（脱敏/截断已在提取层做过）。 */
function buildRecord({ id, version, parentVersion, name, description, triggers, howToUse, confidence, scripts, patches, skipped, sourceSessions, generator, createdAt, domains, bucket, tags, whenToUse, preconditions, factsDigest, baseHash, refine }) {
  return {
    schema: 2,
    id,
    version,
    parentVersion: parentVersion ?? null,
    name,
    description: truncateChars(clean(description || '', 400), 400),
    // V2-11：triggers 一律规整成字符串数组（历史版本可能残留 {token,count} 对象行）
    triggers: (triggers || []).slice(0, 12)
      .map((t) => (typeof t === 'string' ? t : t && typeof t.token === 'string' ? t.token : ''))
      .filter(Boolean),
    status: 'active',
    confidence: confidence || 'derived',
    // t27：领域分类（未分类留空数组，不做假分类）
    domains: Array.isArray(domains) ? domains.slice(0, 2) : [],
    bucket: Array.isArray(bucket) ? bucket.slice(0, 2) : [],
    // 2026-12-20 再次分类：标签 + 何时用 + 前提。都是可选字段，旧能力没有就保持缺省（不回填假分类）。
    tags: normalizeSkillTags(tags || []),
    whenToUse: truncateChars(clean(whenToUse || '', 200), 200),
    preconditions: truncateChars(clean(preconditions || '', 300), 300),
    howToUse: howToUse || '',
    scripts,
    patches: (patches || []).slice(0, 20),
    skipped: (skipped || []).slice(0, 20),
    sourceSessions: (sourceSessions || []).slice(0, 20),
    // v1.5.2：会话末条结论（剥掉推理残片后）的摘要指纹；只进 extractHash，不渲染给用户。
    factsDigest: typeof factsDigest === 'string' ? factsDigest.slice(0, 80) : '',
    extractHash: '',
    manifest: { files: [], fileCount: 0, totalBytes: 0 },
    createdAt: createdAt || nowIso(),
    updatedAt: nowIso(),
    generator: { kind: generator?.kind || 'archive', at: nowIso(), pluginVersion: PLUGIN_VERSION },
    // v1.5.15：baseHash 是「规则产物」的提取指纹（LLM 改名/改写前的原样），用来让规则重抽
    // 不覆盖已精炼的版本；refine 记录精炼裁决（keep / not-skill + 输入指纹），用于缓存与审计。
    ...(typeof baseHash === 'string' && baseHash ? { baseHash } : {}),
    ...(refine && typeof refine === 'object' && !Array.isArray(refine) ? { refine } : {})
  }
}

/**
 * S1–S6：写一个能力版本。
 * @returns {{ok:true, id, version, record}|{ok:false, code, message, detail?}}
 */
export function writeCapabilityVersion(root, input, { logger = console, reason = 'auto' } = {}) {
  ensureLayout(root)
  const id = input.id || capabilityId(input.name)
  const existing = readLatestComplete(root, id)
  // 手动遗忘的能力留下粘性墓碑：历史重放/再次自动抽取不得把同一 id 重新建成活跃能力。
  // 用户显式从「已遗忘」恢复时 restoreCapabilityEntry 会移除标记，之后又正常允许写入。
  if (isManuallyForgottenCapability(root, id)) {
    return { ok: true, skipped: true, unchanged: true, forgotten: true, id, version: existing?.version || 0 }
  }
  const version = existing ? existing.version + 1 : 1
  const parentVersion = existing ? existing.version : null
  const baseDir = capDir(root, id)
  const targetDir = versionDir(root, id, version)
  const stagingRoot = path.join(baseDir, '.staging')
  const staging = path.join(stagingRoot, `v${version}-${Date.now()}`)
  const scriptsDir = path.join(staging, 'scripts')

  const record = buildRecord({
    ...input, id, version, parentVersion,
    // 2026-12-20 再次分类：升级版本时若本次没给分类字段，沿用上一版（否则自动提取/改脚本会把标签抹掉）
    ...(input.tags === undefined && existing?.record?.tags ? { tags: existing.record.tags } : {}),
    ...(input.whenToUse === undefined && existing?.record?.whenToUse ? { whenToUse: existing.record.whenToUse } : {}),
    ...(input.preconditions === undefined && existing?.record?.preconditions ? { preconditions: existing.record.preconditions } : {}),
    createdAt: existing?.record?.createdAt || input.createdAt
  })
  if (existing && existing.record.confidence === 'explicit') record.confidence = 'explicit'

  // 脚本命名（A5：basename + 冲突后缀 + 写盘路径断言）
  const used = new Set()
  const stored = []
  let totalBytes = 0
  for (const s of (input.scripts || []).slice(0, 24)) {
    const name = safeScriptName(s.name || s.origin?.path || 'script.txt', used)
    if (totalBytes + (s.bytes || Buffer.byteLength(s.content || '')) > 1024 * 1024) {
      record.skipped.push({ path: s.name || '', reason: 'total-too-large', bytes: s.bytes || 0 })
      continue
    }
    const rel = `scripts/${name}`
    stored.push({ ...s, name, storedAs: rel })
    totalBytes += s.bytes || Buffer.byteLength(s.content || '')
  }
  record.scripts = stored
  // §4.5 幂等：自动提取/重放时内容等价则不升版（显式 upsert 传 forceVersion 强制升版）
  // V2-03：extractHash 取 scripts[].sha256，而 sha256 原本要等 staging 写盘才填 → 指纹恒等。
  // 这里先按 content 计算 sha256，再算指纹（staging 段会用磁盘字节复核，值一致）。
  for (const s of record.scripts) {
    if (!s.sha256) s.sha256 = createHash('sha256').update(String(s.content || ''), 'utf8').digest('hex')
  }
  record.manifest = { files: [], fileCount: 0, totalBytes }
  record.extractHash = extractHash(record)
  if (!record.baseHash) record.baseHash = record.extractHash
  if (!input.forceVersion) {
    // v1.5.15：LLM 已判「不是技能」并归档的规则指纹——同一份规则产物不再重建。
    const rejected = readDistillRejected(root)[id]
    if (rejected && rejected.baseHash && rejected.baseHash === record.extractHash) {
      return { ok: true, skipped: true, unchanged: true, rejected: true, id, version: existing?.version || 0 }
    }
  }
  if (existing && !input.forceVersion) {
    const sameByExtract = existing.record.extractHash && existing.record.extractHash === record.extractHash
    // v1.5.15：已精炼版本（改名/改写）的 extractHash 与规则产物不同，但 baseHash 仍等于规则指纹 → 幂等。
    const sameByRule = existing.record.baseHash && existing.record.baseHash === record.extractHash
    if (sameByExtract || sameByRule) {
      return { ok: true, skipped: true, unchanged: true, id, version: existing.version, record: existing.record }
    }
  }

  try {
    // S2 stage
    mkdirSync(scriptsDir, { recursive: true })
    const manifestFiles = []
    for (const s of stored) {
      const abs = path.join(staging, s.storedAs)
      const resolved = path.resolve(abs)
      if (!resolved.startsWith(path.resolve(staging) + path.sep)) {
        throw Object.assign(new Error('path traversal'), { code: 'E_TRAVERSAL' })
      }
      writeAtomic(abs, s.content || '')
      const bytes = statSync(abs).size
      manifestFiles.push({ path: s.storedAs, bytes, sha256: createHash('sha256').update(readFileSync(abs)).digest('hex') })
      s.bytes = bytes
      s.sha256 = manifestFiles[manifestFiles.length - 1].sha256
    }
    const readme = renderCapabilityMarkdown(record, auditRowsFor(root, id))
    writeAtomic(path.join(staging, 'README.md'), readme)
    manifestFiles.push({ path: 'README.md', bytes: Buffer.byteLength(readme, 'utf8'), sha256: createHash('sha256').update(readme, 'utf8').digest('hex') })
    record.manifest = { files: manifestFiles, fileCount: manifestFiles.length, totalBytes }
    // v3.12：记录里不留脚本正文 —— 正文已经落在 scripts/<name> 上（manifest 带 bytes+sha256），
    // 再存一份 content 只是把每条能力放大几十 KB（cap-dd24b34b 的记录 101 KB、其中 scripts 64 KB）。
    // 读侧唯一入口 readScript() 是读磁盘的，upsert --replaceScripts=false 也是先 readScript 再回填，
    // 所以这里去掉 content 不影响任何读取路径；sha256/bytes/name/storedAs/lang 全部保留。
    record.scripts = record.scripts.map(stripScriptContent)
    writeJsonAtomic(path.join(staging, 'capability.json'), record)

    // S3 verify（在 staging 上）
    const problems = []
    const parsed = readJson(path.join(staging, 'capability.json'), null)
    if (!parsed || parsed.schema !== 2 || parsed.id !== id || parsed.version !== version) problems.push('capability.json')
    if (record.manifest.fileCount !== manifestFiles.length) problems.push('fileCount')
    for (const f of manifestFiles) {
      const abs = path.join(staging, f.path)
      if (!existsSync(abs)) { problems.push(`missing:${f.path}`); continue }
      const buf = readFileSync(abs)
      if (buf.length !== f.bytes) problems.push(`bytes:${f.path}`)
    }
    if (new Set(stored.map((s) => s.name.toLowerCase())).size !== stored.length) problems.push('duplicate-script-names')
    if (problems.length) {
      rmSync(staging, { recursive: true, force: true })
      return { ok: false, code: 'E_VERSION_VERIFY', message: '新版校验失败，旧版保留', detail: problems }
    }

    // S4 commit（t16：瞬时 EPERM|EACCES|EBUSY 有限重试；失败必须清 staging，不留垃圾）
    let commit
    try {
      mkdirSync(baseDir, { recursive: true })
      commit = commitVersionDir(staging, targetDir)
    } catch (err) {
      commit = { ok: false, attempts: 0, code: String(err?.code || ''), error: err }
    }
    if (!commit.ok) {
      try { rmSync(staging, { recursive: true, force: true }) } catch { /* ignore */ }
      pruneStagingRoot(stagingRoot)
      return {
        ok: false,
        code: 'E_COMMIT_FAILED',
        message: String(commit.error?.message || commit.error || commit.code),
        detail: { attempts: commit.attempts, errno: commit.code, retryDelaysMs: [...COMMIT_RETRY_DELAYS] }
      }
    }
    // 成功路径同样回收残留的空 .staging/（实测成功写入也会留下空目录）
    pruneStagingRoot(stagingRoot)

    // S5 index
    try {
      const rows = loadCapabilities(root).filter((row) => row.id !== id)
      rows.push(projectRow(record))
      rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      writeIndexRows(root, rows)
    } catch (err) {
      // t16：成功路径已回收 .staging/，回滚前要先把它建回来（仍为尽力而为，不改变失败语义）
      try {
        mkdirSync(stagingRoot, { recursive: true })
        renameSync(targetDir, staging)
      } catch { /* keep best effort */ }
      return { ok: false, code: 'E_INDEX_FAILED', message: String(err?.message || err) }
    }

    // S6 cleanup（新版已可用；失败写 cleanup.json，不回滚）
    let deleted = []
    if (existing) {
      try {
        for (const v of listVersions(root, id).filter((x) => x < version)) {
          rmSync(versionDir(root, id, v), { recursive: true, force: true })
          deleted.push(`v${v}`)
        }
      } catch (err) {
        writeJsonAtomic(path.join(baseDir, 'cleanup.json'), { id, pending: [`v${version - 1}`], at: nowIso(), reason: String(err?.code || 'delete-failed') })
        logger?.warn?.(`[dsh-memory-spark] 旧版删除失败（已记录 cleanup.json）：${err?.message || err}`)
      }
    }
    clearDistillRejected(root, id)
    audit(root, { id, from: parentVersion ?? 0, to: version, deleted, reason, verify: { files: manifestFiles.length, manifest: true, readable: true } })
    return { ok: true, id, version, record, deleted }
  } catch (err) {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* ignore */ }
    pruneStagingRoot(stagingRoot)
    return { ok: false, code: err?.code || 'E_WRITE_FAILED', message: String(err?.message || err) }
  }
}

/** 记录里的脚本条目：去掉正文，只留定位与校验字段（storedAs 指向 scripts/ 下的实体）。 */
function stripScriptContent(entry = {}) {
  const { content, ...rest } = entry
  void content
  return rest
}

/** 从磁盘重建索引（取每个 id 的最大完整版本）。 */
export function rebuildCapabilityIndex(root) {
  const p = runtimePaths(root)
  if (!existsSync(p.capabilitiesDir)) { writeIndexRows(root, []); return 0 }
  const rows = []
  for (const name of readdirSync(p.capabilitiesDir, { withFileTypes: true })) {
    if (!name.isDirectory() || !name.name.startsWith('cap-')) continue
    const latest = readLatestComplete(root, name.name)
    if (latest) rows.push(projectRow(latest.record))
  }
  rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  writeIndexRows(root, rows)
  return rows.length
}

/**
 * 改名（显示名 + 目录/ID 一起按既有口径走：id = capabilityId(name)，与 curate 一致）。
 * 流程：校验可读名 → 查重 → 用新 id 走 writeCapabilityVersion 的 staging→verify→commit→index 写入新版本
 *       → 删除旧 id 目录（失败则回滚新目录并重建索引）→ 把能力复用账本里的旧 capId 迁到新 id
 *       （否则历史节省会变成「指向已删除能力」的孤儿行，用户看到收益消失）。
 * 校验/写入失败时旧能力原样保留。
 * @returns {{ok:true,id,oldId,version,name,record,deleted,unchanged?:boolean}|{ok:false,code,message,id?}}
 */
export function renameCapability(root, id, newName, { logger = console } = {}) {
  const displayName = String(newName ?? '').replace(/\s+/g, ' ').trim()
  const v = validateCapabilityName(displayName)
  if (!v.ok) return { ok: false, code: 'E_NAME_UNREADABLE', message: `技能名称不可读：${v.reason}` }
  const oldId = String(id || '')
  const latest = readLatestComplete(root, oldId)
  if (!latest) return { ok: false, code: 'E_NOT_FOUND', message: `能力不存在或版本不完整：${oldId}` }
  const record = latest.record
  const newId = capabilityId(displayName)
  if (record.name === displayName && newId === oldId) {
    return { ok: true, unchanged: true, id: oldId, oldId, version: latest.version, name: displayName, record, deleted: [] }
  }
  if (newId !== oldId && existsSync(capDir(root, newId))) {
    const other = loadCapabilities(root).find((c) => c.id === newId)
    return { ok: false, code: 'E_NAME_EXISTS', message: `已有同名技能「${other?.name || displayName}」，请换一个名字`, id: newId }
  }
  const dup = loadCapabilities(root).find((c) => c.id !== oldId && normalizeName(c.name) === normalizeName(displayName))
  if (dup) return { ok: false, code: 'E_NAME_EXISTS', message: `已有同名技能「${dup.name}」（${dup.id}），请换一个名字`, id: dup.id }

  const scriptNames = (record.scripts || []).map((s) => String(s.name || ''))
  const scripts = []
  for (const entry of record.scripts || []) {
    const abs = path.join(latest.dir, String(entry.storedAs || ''))
    if (!existsSync(abs)) return { ok: false, code: 'E_SCRIPT_MISSING', message: `脚本文件缺失：${entry.name || entry.storedAs}` }
    scripts.push({ ...entry, content: readFileSync(abs, 'utf8') })
  }
  // 触发词随新名字重算，保证「按新名字去搜」能命中；描述保留（它是这个技能干什么的原始证据）。
  const rebuilt = rebuildCapabilityTriggers({ name: displayName, description: record.description || '', scriptNames })
  const res = writeCapabilityVersion(root, {
    id: newId,
    name: displayName,
    description: record.description || '',
    triggers: rebuilt.triggers?.length ? rebuilt.triggers : record.triggers || [],
    howToUse: record.howToUse || '',
    confidence: record.confidence || 'derived',
    scripts,
    patches: record.patches || [],
    skipped: record.skipped || [],
    sourceSessions: record.sourceSessions || [],
    domains: Array.isArray(rebuilt.domains) && rebuilt.domains.length ? rebuilt.domains : record.domains || [],
    bucket: Array.isArray(rebuilt.domains) && rebuilt.domains.length ? rebuilt.bucket : record.bucket || [],
    generator: record.generator || { kind: 'rename' },
    createdAt: record.createdAt,
    forceVersion: true
  }, { logger, reason: newId === oldId ? 'rename' : `rename-from:${oldId}` })
  if (!res.ok) return res
  let deleted = res.deleted || []
  if (newId !== oldId) {
    const del = deleteCapability(root, oldId, `renamed-to:${newId}`)
    if (!del.ok) {
      try { deleteCapability(root, newId, `rollback-rename:${oldId}`) } catch { /* best effort */ }
      try { rebuildCapabilityIndex(root) } catch { /* best effort */ }
      return { ok: false, code: 'E_RENAME_FAILED', message: `改名未完成，已还原：${del.message || '旧记录删除失败'}` }
    }
    deleted = [...deleted, `old-id:${oldId}`]
    // 复用账本按 capId 归集：把旧 id 的历史记账迁到新 id，保住已统计的节省。
    try {
      const usageFile = path.join(root, 'audit', 'capability-usage.jsonl')
      if (existsSync(usageFile)) {
        const rows = readJsonl(usageFile)
        let changed = 0
        const next = rows.map((r) => {
          if (r && r.capId === oldId) { changed++; return { ...r, capId: newId } }
          return r
        })
        if (changed) writeAtomic(usageFile, next.map((r) => JSON.stringify(r)).join('\n') + '\n')
      }
    } catch (err) {
      logger?.warn?.(`[dsh-memory-spark] 迁移能力复用账本失败（${oldId} → ${newId}）：${err?.message || err}`)
    }
  }
  return { ...res, id: newId, oldId, name: displayName, deleted }
}

/** 显式删除。reason 缺省 'explicit-delete'，供调用方标注删除缘由（如 t29 噪声能力清理）。 */
export function deleteCapability(root, id, reason = 'explicit-delete') {
  const dir = capDir(root, id)
  if (!existsSync(dir)) return { ok: false, code: 'E_NOT_FOUND', message: '能力不存在' }
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    return { ok: false, code: 'E_DELETE_FAILED', message: String(err?.message || err) }
  }
  const rows = loadCapabilities(root).filter((row) => row.id !== id)
  writeIndexRows(root, rows)
  audit(root, { id, from: 0, to: 0, deleted: ['*'], reason })
  return { ok: true, deleted: true, id }
}

/** cleanup.json 重试。 */
export function cleanupPending(root, { logger = console } = {}) {
  const base = runtimePaths(root).capabilitiesDir
  if (!existsSync(base)) return 0
  let done = 0
  for (const id of readdirSync(base)) {
    const file = path.join(base, id, 'cleanup.json')
    if (!existsSync(file)) continue
    const pending = readJson(file, null)
    const keep = []
    for (const v of pending?.pending || []) {
      const dir = path.join(base, id, v)
      try {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
        done++
      } catch { keep.push(v) }
    }
    if (keep.length) writeJsonAtomic(file, { ...pending, pending: keep, at: nowIso() })
    else { rmSync(file, { force: true }); audit(root, { id, from: 0, to: 0, deleted: pending?.pending || [], reason: 'cleanup-retry' }) }
  }
  return done
}

/** 读脚本正文（脱敏后存储的原文）。 */
export function readScript(root, id, name, maxChars = 24000) {
  const latest = readLatestComplete(root, id)
  if (!latest) return { ok: false, code: 'E_NOT_FOUND', message: '能力不存在或版本不完整' }
  const entry = (latest.record.scripts || []).find((s) => s.name === name || s.storedAs === name)
  if (!entry) return { ok: false, code: 'E_NOT_FOUND', message: `脚本不存在：${name}` }
  const abs = path.join(latest.dir, entry.storedAs)
  if (!existsSync(abs)) return { ok: false, code: 'E_NOT_FOUND', message: '脚本文件缺失' }
  const text = readFileSync(abs, 'utf8')
  return {
    ok: true, id, name: entry.name, bytes: entry.bytes, sha256: entry.sha256,
    redacted: Boolean(entry.redacted), truncated: text.length > maxChars,
    content: truncateChars(text, maxChars), version: latest.version
  }
}

// ---------------------------------------------------------------------------
// t26（F9 遗忘策略）：归档 / 恢复。归档 = 目录搬进 capabilities/.archived/<id>/ + 写归档标记，不删盘。
// ---------------------------------------------------------------------------

/** 归档根目录（rebuildCapabilityIndex 只认 cap- 前缀的目录，天然跳过 .archived）。 */
export function archivedCapabilitiesDir(root) {
  return path.join(runtimePaths(root).capabilitiesDir, '.archived')
}

// ---------------------------------------------------------------------------
// v1.5.15：LLM 精炼层的「非技能」拒绝账本。
// 规则重抽（重放/再次归档）会再次产出同一份脚本簇；账本按「规则指纹 baseHash」拦住它，
// 避免把模型判过的一次性脚本又建回活跃能力库。规则内容变了（指纹不同）才允许重新评审。
// ---------------------------------------------------------------------------
export function distillRejectedFile(root) {
  return path.join(runtimePaths(root).capabilitiesDir, '.distill-rejected.json')
}

export function readDistillRejected(root) {
  const obj = readJson(distillRejectedFile(root), {})
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
}

export function markDistillRejected(root, id, { baseHash = '', promptVersion = 0, reason = 'llm-not-skill', name = '' } = {}) {
  try {
    const all = readDistillRejected(root)
    all[id] = { baseHash, promptVersion, reason, name, at: nowIso() }
    return writeJsonAtomic(distillRejectedFile(root), all)
  } catch { return null }
}

export function clearDistillRejected(root, id) {
  try {
    const all = readDistillRejected(root)
    if (!(id in all)) return true
    delete all[id]
    return writeJsonAtomic(distillRejectedFile(root), all)
  } catch { return false }
}

/** 该 id 是否处于「用户手动遗忘」的粘性归档态；仅用于阻止自动重建，显式恢复会清标记。 */
export function isManuallyForgottenCapability(root, id) {
  const marker = readJson(path.join(archivedCapabilitiesDir(root), String(id || ''), CAP_ARCHIVE_FILE), null)
  return Boolean(marker && marker.status === 'archived' && marker.manualForget === true)
}

/** 改名后的能力按展示名兜底识别手动墓碑，防止重放从原会话抽出旧名字另起新 id。 */
export function hasManuallyForgottenCapabilityName(root, name) {
  const target = normalizeName(name || '')
  if (!target) return false
  for (const id of listArchivedCapabilities(root)) {
    const marker = readJson(path.join(archivedCapabilitiesDir(root), id, CAP_ARCHIVE_FILE), null)
    if (marker?.manualForget === true && marker.status === 'archived' && normalizeName(marker.name || '') === target) return true
  }
  return false
}

/** 已归档的能力 id 列表（磁盘事实）。 */
export function listArchivedCapabilities(root) {
  try {
    return readdirSync(archivedCapabilitiesDir(root)).filter((name) => name.startsWith('cap-')).sort()
  } catch { return [] }
}

/** 归档标记文件名：跟着目录走，恢复后一眼能看出「这条被遗忘流程动过」。 */
export const CAP_ARCHIVE_FILE = 'archive.json'

/**
 * 把一条能力归档（幂等）：
 *   1) 目录 rename 进 capabilities/.archived/<id>/（版本、脚本原样跟着走）；
 *   2) 在归档目录里写 archive.json（status/archivedAt/decayState）——索引行是派生投影，
 *      「status=archived」这个事实必须落在条目自己的目录里，重建索引也冲不掉；
 *   3) 重建能力索引（搬家后的目录已不在 capabilities/ 下 ⇒ 自动掉出索引 ⇒ 不召回、不注入）。
 */
export function archiveCapabilityEntry(root, id, { now = nowIso(), decayState = {}, reason = '' } = {}) {
  if (!String(id || '').startsWith('cap-')) return { ok: false, code: 'E_BAD_ID', message: `非法能力 id：${id}` }
  const from = capDir(root, id)
  const to = path.join(archivedCapabilitiesDir(root), id)
  const archivedAt = String(decayState.archivedAt || now)
  let displayName = ''
  try { displayName = String(readLatestComplete(root, id)?.record?.name || '') } catch { /* 名称仅用于防重，缺了不影响归档 */ }
  const existed = existsSync(from)
  if (!existed && !existsSync(to)) return { ok: false, code: 'E_NOT_FOUND', message: `能力不存在：${id}` }
  try {
    mkdirSync(archivedCapabilitiesDir(root), { recursive: true })
    if (existed && !existsSync(to)) renameSync(from, to)
  } catch (err) {
    return { ok: false, code: 'E_MOVE_FAILED', message: `归档搬家失败：${id}（${String(err?.message || err)}）` }
  }
  const manualForget = reason === 'manual-forget'
  const marker = {
    schema: 1, id, status: 'archived', archivedAt, ...(displayName ? { name: displayName } : {}),
    ...(reason ? { reason } : {}), ...(manualForget ? { manualForget: true } : {}),
    decayState: { ...decayState, archivedAt }
  }
  const wrote = writeJsonAtomic(path.join(to, CAP_ARCHIVE_FILE), marker)
  if (wrote && wrote.ok === false) {
    return { ok: false, code: 'E_WRITE_LOST', message: `归档标记写失败：${id}`, detail: { file: path.join(to, CAP_ARCHIVE_FILE) } }
  }
  writeIndexRows(root, loadCapabilities(root).filter((row) => row.id !== id))
  return { ok: true, id, status: 'archived', archivedAt, dir: to }
}

/**
 * 从归档恢复（幂等）：目录搬回 capabilities/<id>/，删掉 archive.json，重建索引。
 * 恢复时刻记进 decayState.restoredAt，遗忘判定把它当作「人为使用证据」的下限，
 * 避免恢复完下一轮又按老时间归档（乒乓）。
 */
export function restoreCapabilityEntry(root, id, { now = nowIso() } = {}) {
  const from = path.join(archivedCapabilitiesDir(root), id)
  if (!existsSync(from)) return { ok: false, code: 'E_NOT_FOUND', message: `未找到已归档能力：${id}` }
  const to = capDir(root, id)
  if (existsSync(to)) return { ok: false, code: 'E_CONFLICT', message: `目标 id 已存在：${id}` }
  try {
    renameSync(from, to)
  } catch (err) {
    return { ok: false, code: 'E_MOVE_FAILED', message: `恢复搬家失败：${id}（${String(err?.message || err)}）` }
  }
  try { rmSync(path.join(to, CAP_ARCHIVE_FILE), { force: true }) } catch { /* 标记删不掉也不影响恢复 */ }
  rebuildCapabilityIndex(root)
  audit(root, { id, from: 0, to: 0, deleted: [], reason: 'forgetting-restore', at: now })
  return { ok: true, id, status: 'active', restoredAt: now }
}

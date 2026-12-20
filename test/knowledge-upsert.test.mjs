// dsh-memory-spark t7 / P0-3：upsertKnowledge 语义去重 + weightSummary 结构化 + dedupe 脚本 dry-run
// 运行：node test/knowledge-upsert.test.mjs（Windows 下用宿主内置 node.exe）
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ensureLayout, runtimePaths, readJsonl } from '../lib/fs.js'
import {
  upsertKnowledge, loadKnowledgeHead, loadKnowledgeIndex,
  normalizeProblemClassKey, findActiveByProblemClass, weightSummary, roundWeightsToHundredths
} from '../lib/knowledge.js'

const results = []
let passed = 0
async function test(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SCRIPT = path.join(REPO, 'scripts', 'dedupe-knowledge.mjs')
const NODE = process.execPath

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-knupsert-test-'))
let seq = 0
function newRoot(tag) {
  seq += 1
  const dir = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(dir, { recursive: true })
  ensureLayout(dir)
  return dir
}

const PC = '股指方向预测'
function base(extra = {}) {
  return {
    domain: '金融', domainAliases: ['股市', '大盘'],
    problemClass: PC, problemClassAliases: ['复盘'],
    title: '股指次日方向预测', intent: '预测下一交易日方向',
    triggers: ['预测走势', '股市', '方向'],
    method: { summary: '取三源事实→情绪打分→加权→输出方向', steps: [{ action: '抓新闻', tool: 'web' }], whenToUse: '预测方向', counterExamples: ['要精确点位'] },
    parameters: [
      { key: 'news', label: '新闻情绪', direction: 'up', weight: 0.28, min: 0.10, max: 0.45 },
      { key: 'mood', label: '市场情绪', direction: 'up', weight: 0.22, min: 0.05, max: 0.40 },
      { key: 'flow', label: '资金面', direction: 'up', weight: 0.20, min: 0.05, max: 0.35 },
      { key: 'policy', label: '政策', direction: 'down', weight: 0.15, min: 0.05, max: 0.35 },
      { key: 'momentum', label: '动量', direction: 'up', weight: 0.15, min: 0.05, max: 0.30 }
    ],
    normalized: true,
    ...extra
  }
}
const auditOf = (root, id) => readJsonl(runtimePaths(root).knAuditFile).filter((a) => a && a.id === id)
const activeRows = (root) => loadKnowledgeIndex(root, {}).filter((r) => r.status === 'active')
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

// ---------------------------------------------------------------------------
// 1. 同 problemClass 连续 upsert 3 次：只有 1 条 active、version=3、audit 3 行
// ---------------------------------------------------------------------------
await test('P0-3a 同 problemClass 连续 upsert 3 次 → 1 条 active / version=3 / audit 3 行', async () => {
  const root = newRoot('up3')
  const a = upsertKnowledge(root, base({ evidence: [{ sessionId: 's-a', kind: 'task' }] }))
  assert.equal(a.ok, true, JSON.stringify(a))
  const b = upsertKnowledge(root, base({ evidence: [{ sessionId: 's-b', kind: 'task' }] }))
  const c = upsertKnowledge(root, base({ evidence: [{ sessionId: 's-c', kind: 'task' }] }))
  assert.equal(b.ok, true); assert.equal(c.ok, true)
  // 同一个 id（旧实现这里会造出 -2 / -3 副本）
  assert.equal(b.id, a.id, '第二次 upsert 必须复用同一个 id')
  assert.equal(c.id, a.id, '第三次 upsert 必须复用同一个 id')
  const rows = activeRows(root)
  assert.equal(rows.length, 1, `同题只应剩 1 条 active，实际 ${rows.length}：${rows.map((r) => r.id).join(',')}`)
  assert.equal(rows[0].version, 3)
  assert.equal(auditOf(root, a.id).length, 3, '同一个 id 应有 3 行 audit')
  // 只留下一个知识目录
  const dirs = fs.readdirSync(path.join(root, 'knowledge'), { withFileTypes: true }).filter((d) => d.isDirectory())
  assert.equal(dirs.length, 1, `knowledge/ 下应只有 1 个条目目录，实际：${dirs.map((d) => d.name).join(',')}`)
})

// ---------------------------------------------------------------------------
// 2. problemClass 归一化（大小写 / 空白）命中同一条
// ---------------------------------------------------------------------------
await test('P0-3b problemClass 归一化（空白/全角空格/大小写）命中同一条，不新建', async () => {
  const root = newRoot('norm')
  const a = upsertKnowledge(root, base())
  const b = upsertKnowledge(root, base({ problemClass: ' 股指 方向预测\u3000' }))
  const c = upsertKnowledge(root, base({ problemClass: '股指方向预测' }))
  assert.equal(a.ok, true); assert.equal(b.ok, true); assert.equal(c.ok, true)
  assert.equal(b.id, a.id)
  assert.equal(c.id, a.id)
  assert.equal(activeRows(root).length, 1)
  assert.equal(normalizeProblemClassKey(' 股指 方向预测\u3000'), normalizeProblemClassKey(PC))
})

// ---------------------------------------------------------------------------
// 3. 不同 problemClass → 两条 id
// ---------------------------------------------------------------------------
await test('P0-3c 不同 problemClass → 两条独立 id', async () => {
  const root = newRoot('diff')
  const a = upsertKnowledge(root, base())
  const b = upsertKnowledge(root, base({ problemClass: '板块轮动节奏', title: '板块轮动', domainAliases: ['板块'] }))
  assert.equal(a.ok, true); assert.equal(b.ok, true)
  assert.notEqual(a.id, b.id)
  assert.equal(activeRows(root).length, 2)
})

// ---------------------------------------------------------------------------
// 4. 已有多条同题 active（历史克隆）：命中多条 → 取最新为基准合并，其余 superseded 且报 mergedFrom
// ---------------------------------------------------------------------------
await test('P0-3d 多命中：mergedFrom 返回其余 id，其余不再 active（标 superseded、文件保留）', async () => {
  const root = newRoot('merge')
  const r1 = upsertKnowledge(root, base({ id: 'kn-dup-a', title: '克隆A' }))
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.id, 'kn-dup-a')
  const r2 = upsertKnowledge(root, base({ id: 'kn-dup-b', title: '克隆B' }))
  assert.equal(r2.ok, true, JSON.stringify(r2))
  // 两条同题 active 已就位（显式 id 路径不去重——这是 D-01 的既有语义）
  const before = findActiveByProblemClass(root, PC)
  assert.equal(before.length, 2, `准备阶段应有 2 条同题 active，实际 ${before.length}`)
  // 未传 id 的一次 upsert：应合并而不是再造第三条
  const m = upsertKnowledge(root, base({ title: '合并后' }))
  assert.equal(m.ok, true, JSON.stringify(m))
  assert.ok(['kn-dup-a', 'kn-dup-b'].includes(m.id), `基准应为已存在的两条之一，实际 ${m.id}`)
  const other = ['kn-dup-a', 'kn-dup-b'].find((x) => x !== m.id)
  assert.deepEqual(m.mergedFrom, [other], `mergedFrom 应只含 ${other}，实际 ${JSON.stringify(m.mergedFrom)}`)
  assert.equal(m.merged, 1)
  // 被并入的那条：status=superseded、version 升过、文件还在、audit 记了 superseded
  const otherHead = loadKnowledgeHead(root, other)
  assert.equal(otherHead.status, 'superseded')
  assert.equal(otherHead.version, 2)
  assert.ok(fs.existsSync(path.join(root, 'knowledge', other, 'knowledge.json')), '被并入条目的文件必须保留')
  assert.ok(auditOf(root, other).some((a) => a.action === 'superseded'), 'audit 应有 superseded 记录')
  // 索引里只剩 1 条 active，且 version=2（基准升版本）
  const rows = activeRows(root)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, m.id)
  assert.equal(rows[0].version, 2)
})

// ---------------------------------------------------------------------------
// 5. weightSummary：12 个参数逐行「标签 0.xx」，无硬切残片，Σ=1.00
// ---------------------------------------------------------------------------
await test('P0-3e weightSummary：12 参数每行匹配 /^\\S+\\s+[0-9.]+$/、Σ=1.00、无「缩0.1」式残片', async () => {
  const parameters = Array.from({ length: 12 }, (_, i) => ({
    // 真实残片来源：标签「量能性质（缩量）」「隔夜美股/费半」被旧实现按字符切掉
    key: `p${i}`, label: i === 3 ? '量能性质（缩量）' : (i === 7 ? '隔夜美股/费半' : `参数${i}`), direction: 'up', weight: i + 1
  }))
  const out = weightSummary({ parameters })
  const lines = out.split('\n')
  assert.equal(lines.length, 12, `应有 12 行，实际 ${lines.length} 行：${JSON.stringify(out)}`)
  for (const line of lines) {
    assert.match(line, /^\S+\s+[0-9.]+$/, `行格式不对：${JSON.stringify(line)}`)
  }
  // 标签完整保留（括号、斜杠都在，没有被切断或替换成半个）
  assert.ok(out.includes('量能性质（缩量）'), `标签应完整：${JSON.stringify(out)}`)
  assert.ok(out.includes('隔夜美股/费半'), `标签应完整：${JSON.stringify(out)}`)
  const weights = roundWeightsToHundredths(parameters).map(Number)
  assert.equal(weights.reduce((s, w) => s + w, 0).toFixed(2), '1.00', `权重和应为 1.00：${weights}`)
  // 单行注入场景可传 sep:' '
  const oneLine = weightSummary({ parameters }, { sep: ' ' })
  assert.ok(!oneLine.includes('\n'))
  // 旧实现的两种真实残片形态：「缩0.16」「隔夜美股/费0.08」
  assert.ok(!/缩\d/.test(out) && !/费\d\.\d/.test(out))
})

await test('P0-3f weightSummary 超长按参数粒度省略（≤600 字符 + …(+n)），不切字符', async () => {
  const parameters = Array.from({ length: 12 }, (_, i) => ({
    key: `q${i}`, label: `很${'长'.repeat(50)}${i}`, direction: 'up', weight: 1
  }))
  const out = weightSummary({ parameters })
  assert.ok(out.length <= 600, `长度应 ≤600，实际 ${out.length}`)
  assert.match(out, /…\(\+\d+\)$/, `应以 …(+n) 收尾：${JSON.stringify(out.slice(-30))}`)
  for (const line of out.split('\n')) {
    assert.ok(/^\S+(\s+[0-9.]+)?$/.test(line.trim()) || /^…\(\+\d+\)$/.test(line.trim()), `行格式不对：${JSON.stringify(line)}`)
  }
  // 没有半截字符：每条非省略行都以 ` 0.08`/` 0.09`（12 等分后的最大余数分配）收尾
  const kept = out.split('\n').filter((l) => !l.startsWith('…'))
  for (const line of kept) assert.match(line, /^\S+\s+0\.0[89]$/)
})

// ---------------------------------------------------------------------------
// 6. 迁移脚本：默认 dry-run 不写文件；--apply 需要 --yes；--root 必填
// ---------------------------------------------------------------------------
function runScript(args) {
  try {
    const stdout = execFileSync(NODE, [SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { code: 0, stdout }
  } catch (err) {
    return { code: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }
  }
}

await test('P0-3g dedupe-knowledge.mjs：--root 必填、--apply 未加 --yes 拒绝、dry-run 不改文件', async () => {
  assert.ok(fs.existsSync(SCRIPT), `脚本不存在：${SCRIPT}`)
  // 缺 --root（不允许任何默认根兜底）
  const noRoot = runScript([])
  assert.notEqual(noRoot.code, 0, '--root 缺失时应非 0 退出')
  assert.match(noRoot.stdout, /--root/, '应提示 --root 必填')
  // 准备一个含重复的根
  const root = newRoot('dedupe')
  upsertKnowledge(root, base({ id: 'kn-dp-a', title: '克隆A' }))
  upsertKnowledge(root, base({ id: 'kn-dp-b', title: '克隆B' }))
  const idxFile = runtimePaths(root).knowledgeIndexFile
  const before = { sha: sha(idxFile), mtime: fs.statSync(idxFile).mtimeMs }
  // --apply 但没 --yes：必须拒绝
  const noYes = runScript(['--root', root, '--apply'])
  assert.notEqual(noYes.code, 0, '--apply 缺 --yes 时应非 0 退出')
  assert.match(noYes.stdout + (noYes.stderr || ''), /--yes/, '应提示需要 --yes')
  // dry-run：只打印，不写
  const dry = runScript(['--root', root, '--dry-run'])
  assert.equal(dry.code, 0, `dry-run 应成功：${dry.stdout}${dry.stderr || ''}`)
  assert.match(dry.stdout, /dry-run/i, '默认应走 dry-run')
  assert.match(dry.stdout, /kn-dp-a/, '应列出要合并的 id')
  assert.match(dry.stdout, /kn-dp-b/)
  assert.equal(sha(idxFile), before.sha, 'dry-run 不得改 index 文件')
  assert.equal(fs.statSync(idxFile).mtimeMs, before.mtime, 'dry-run 不得改 index mtime')
  assert.equal(activeRows(root).length, 2, 'dry-run 后两条仍 active')
})

await test('P0-3h dedupe-knowledge.mjs --apply --yes 在临时根上真的合并（真实根绝不触碰）', async () => {
  const root = newRoot('dedupe-apply')
  upsertKnowledge(root, base({ id: 'kn-dp-c', title: '克隆C' }))
  upsertKnowledge(root, base({ id: 'kn-dp-d', title: '克隆D' }))
  const r = runScript(['--root', root, '--apply', '--yes'])
  assert.equal(r.code, 0, `apply 应成功：${r.stdout}${r.stderr || ''}`)
  const rows = activeRows(root)
  assert.equal(rows.length, 1, `apply 后应只剩 1 条 active，实际 ${rows.map((x) => x.id).join(',')}`)
  const all = ['kn-dp-c', 'kn-dp-d']
  const dropped = all.find((x) => x !== rows[0].id)
  assert.equal(loadKnowledgeHead(root, dropped).status, 'superseded')
  assert.ok(fs.existsSync(path.join(root, 'knowledge', dropped, 'knowledge.json')))
  // 再跑一次：幂等（没有可合并项时也应正常退出）
  const again = runScript(['--root', root, '--apply', '--yes'])
  assert.equal(again.code, 0, `重跑应成功：${again.stdout}${again.stderr || ''}`)
  assert.equal(activeRows(root).length, 1)
})

// ---------------------------------------------------------------------------
process.stdout.write(`\n${results.map(([s, n, e]) => `${s} ${n}${e ? `\n    ${e}` : ''}`).join('\n')}\n`)
const failed = results.filter(([s]) => s === 'FAIL').length
process.stdout.write(`\nknowledge-upsert: ${passed}/${results.length} passed${failed ? `, ${failed} failed` : ''}\n`)
fs.rmSync(TMP, { recursive: true, force: true })
if (failed) process.exit(1)

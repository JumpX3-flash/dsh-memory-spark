/**
 * 更新日志（lib/updates.js + memory_update_log 工具）自测：
 * 追加 → 落盘位置 → 顺序与过滤 → 校验 → 渲染 → 工具面读写。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ensureLayout } from '../lib/fs.js'
import { appendUpdate, findUpdate, loadUpdates, renderUpdate, updatesFile, normalizeUpdate, UPDATE_VERDICTS } from '../lib/updates.js'
import { registerMemoryTools } from '../lib/tools.js'
import { MemoryState } from '../lib/state.js'

const logger = { info() {}, warn() {}, debug() {} }
let pass = 0; let fail = 0
function ok(cond, name) { if (cond) { pass++; console.log(`PASS  ${name}`) } else { fail++; console.log(`FAIL  ${name}`) } }
function newRoot() { const r = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-updlog-')); ensureLayout(r); return r }

const root = newRoot()
ok(updatesFile(root) === path.join(root, 'updates', 'log.jsonl'), '日志落在 <root>/updates/log.jsonl')

const r1 = appendUpdate(root, { version: 'v7.1', kind: 'code', title: '反省修正：纯语义自动注入缺省关闭', changed: ['admitMax 缺省 0', '补测试'], method: '调门槛→复跑→缺省关闭', effect: '纯语义噪声归零', verdict: '可行', lesson: '没有词法证据别自动注入', files: ['lib/router.js'], evidence: ['test/semantic.test.mjs'] })
ok(r1.entry.id === 'upd-0001' && r1.total === 1, '第一条 id=upd-0001')
ok(/^\d{4}-\d{2}-\d{2}T/.test(r1.entry.date), 'date 缺省写当前 ISO 时间')
ok(fs.existsSync(updatesFile(root)), '文件已落盘')
const r2 = appendUpdate(root, { title: '换大模型 bge-base T2 评估', verdict: '不可行', method: '下载 400MB 模型 + 复跑 36 探针', effect: 'recall@3 +0.0' })
ok(r2.entry.id === 'upd-0002' && r2.total === 2, '第二条 id=upd-0002 且 total=2')
ok(r2.entry.verdict === '不可行' && r2.entry.kind === 'other', 'verdict 保留 / kind 缺省 other')

const bad = appendUpdate(root, { title: '乱填结论', verdict: '一定行' })
ok(UPDATE_VERDICTS.includes(bad.entry.verdict) && bad.entry.verdict === '待观察', '非法 verdict 归一为 待观察')
let threw = false
try { normalizeUpdate({ title: '   ' }) } catch { threw = true }
ok(threw, 'title 为空时抛错')

const all = loadUpdates(root)
ok(all.total === 3 && all.allCount === 3, 'loadUpdates 总数正确')
ok(all.entries[0].id === 'upd-0003' && all.entries[2].id === 'upd-0001', '最新在前')
const q = loadUpdates(root, { query: 'bge-base' })
ok(q.total === 1 && q.entries[0].id === 'upd-0002', 'query 按整条记录匹配')
const lim = loadUpdates(root, { limit: 2 })
ok(lim.entries.length === 2 && lim.total === 3, 'limit 限制显示条数但 total 反映全部命中')
const vv = loadUpdates(root, { verdict: '不可行' })
ok(vv.total === 1 && vv.entries[0].id === 'upd-0002', 'verdict 精确过滤')
const text = renderUpdate(all.entries[2])
ok(text.includes('upd-0001') && text.includes('改了什么：') && text.includes('方法/路径：') && text.includes('效果：') && text.includes('教训：'), 'renderUpdate 包含全部要点')

// 工具面：append / list / render
const reg = {}
const ctx = { tools: { register: (tool) => { reg[tool.name] = tool; return () => {} } }, effect() {} }
const state = new MemoryState(root, logger)
registerMemoryTools(ctx, { root, config: {}, state, logger })
const tool = reg['memory_update_log']
ok(Boolean(tool), 'memory_update_log 已注册')
const out = await tool.execute({ action: 'append', title: '工具面追加一条', changed: ['x'], method: 'm', effect: 'e', verdict: '部分可行', lesson: 'l' })
ok(out.ok === true && out.action === 'append' && out.total === 4 && out.entries[0].title === '工具面追加一条', '工具 append 返回新记录与总数')
const list = await tool.execute({ action: 'list', query: '工具面追加', limit: 5 })
ok(list.ok === true && list.action === 'list' && list.total === 1 && list.entries[0].verdict === '部分可行', '工具 list 支持 query')
const rendered = tool.output.render({}, list)
ok(Array.isArray(rendered) && rendered[0].type === 'text' && rendered[0].text.includes('更新日志'), '工具 render 返回 text 块')
const badOut = await tool.execute({ action: 'append' })
ok(badOut.ok === false && badOut.message.includes('title'), '工具 append 缺 title 时返回 ok:false 而非抛错')

// memory_read 下钻 upd-*
ok(findUpdate(root, 'upd-0001')?.title === '反省修正：纯语义自动注入缺省关闭', 'findUpdate 按 id 找到记录')
const readTool = reg['memory_read']
const readOut = await readTool.execute({ id: 'upd-0001' })
ok(readOut.ok === true && readOut.kind === 'code' && readOut.title.includes('反省修正') && readOut.content.includes('改了什么：') && readOut.content.includes('"verdict": "可行"'), 'memory_read id=upd-* 返回更新记录全文')
const missOut = await readTool.execute({ id: 'upd-9999' })
ok(missOut.ok === false && missOut.error.includes('upd-9999'), 'memory_read 不存在的 upd id 返回 ok:false')

fs.rmSync(root, { recursive: true, force: true })
console.log(`updates-log: ${pass}/${pass + fail} passed`)
if (fail) process.exit(1)

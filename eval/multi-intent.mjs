#!/usr/bin/env node
// 可移植的多意图回归：同一份合成夹具，只打开/关闭 multiIntent，比较实际注入与耗时。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { searchMemories, planQueryIntents } from '../lib/router.js'
import { upsertKnowledge } from '../lib/knowledge.js'
import { writeCapabilityVersion } from '../lib/capability.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const data = JSON.parse(fs.readFileSync(path.join(HERE, 'data.json'), 'utf8'))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-multi-'))
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '')
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
// 合成测试夹具，全部来自 eval/data.json，不读取也不写入真实记忆。
const queries = [
  ['下个月要跨城搬去杭州怎么安排比较稳妥？另外我平时喝咖啡喜欢什么口味？', ['ep-move-hangzhou', 'pref-coffee']],
  ['改配置前怕改坏要留什么退路？同时帮我看看周报要导出成Word怎么做。', ['pref-snapshot', 'cap-weekly-doc']],
  ['多肉烂根叶片发软怎么办？另外检索评测怎么避免同源偏差？', ['ep-succulent-root', 'kn-rag-leakage']],
  ['React首屏请求串行怎么优化？另外安装JavaScript依赖用npm还是pnpm？', ['ep-react-waterfall', 'pref-pnpm']],
  ['租房押金纠纷退租时房东乱扣怎么办？另外JSON文件应该用utf8编码吗？', ['ep-lease-deposit', 'pref-json', 'cap-safe-json-edit']],
  ['K8s pod频繁重启探针失败；还有办公室打印机显示离线怎么处理？', ['ep-k8s-restart', 'ep-printer-offline']],
  ['git已经跟踪的文件怎么忽略规则，顺便路由器管理密码忘了怎么重置', ['ep-gitignore', 'ep-router-reset']],
  ['给妈妈过生日想要惊喜？同时咖啡因会不会影响睡眠，我想改善作息。', ['ep-mom-birthday', 'kn-sleep-hygiene']],
  ['帮我做幻灯片给客户演示，另外Excel多个表合并去重保留最新', ['cap-deck-export', 'ep-excel-dedupe']],
  ['明天要面试了，紧张得睡不着怎么办？另外后端面试怎么复盘', ['kn-sleep-hygiene', 'ep-interview-review']],
  ['阳台上番茄黄叶有小飞虫怎么办，另外忘记路由器管理密码怎么重置', ['ep-tomato-leaves', 'ep-router-reset']]
]
try {
  write(path.join(root, 'preferences.jsonl'), jsonl(data.preferences))
  write(path.join(root, 'episodes', 'index.jsonl'), jsonl(data.episodes))
  write(path.join(root, 'index', 'episodes.jsonl'), jsonl(data.episodes))
  write(path.join(root, 'index', 'knowledge.jsonl'), '')
  write(path.join(root, 'index', 'capabilities.jsonl'), '')
  for (const cap of data.capabilities) writeCapabilityVersion(root, { ...cap, confidence: 'explicit' }, { reason: 'eval fixture', logger: null })
  for (const row of data.knowledge) {
    // 夹具里故意保留的已废止旧说法不应被重新建成 active：memory 的 upsert 是「发布新版本」接口，
    // 不负责恢复历史状态。真实检索同样只加载 active 知识，这里保持夹具与真实状态一致。
    if (row.status === 'superseded') continue
    upsertKnowledge(root, { ...row, reason: 'eval fixture', parameters: row.parameters || [{ key: 'scope', label: '适用范围', weight: 0.5, direction: 'both', min: 0, max: 1, step: 0.1 }] })
  }
  const base = { trackReuse: false, recallDedupe: false, includeDrafts: false, semanticEnabled: false, rerankEnabled: false, now: '2026-12-20T12:00:00.000Z' }
  const result = { baseline: [], multiIntent: [] }
  for (const [q, expected] of queries) {
    const row = { query: q, expected, plan: planQueryIntents(q) }
    for (const mode of ['baseline', 'multiIntent']) {
      const cfg = { ...base, multiIntent: mode === 'multiIntent' }
      searchMemories(root, q, cfg) // 暖缓存；两边都使用同一已优化的词法缓存
      const times = []
      let res
      for (let i = 0; i < 5; i++) { const t = performance.now(); res = searchMemories(root, q, cfg); times.push(performance.now() - t) }
      times.sort((a, b) => a - b)
      const ids = res.hits.map((h) => h.id)
      result[mode].push({ ...row, ids, recalled: expected.filter((id) => ids.includes(id)), extra: ids.filter((id) => !expected.includes(id)), ms: +times[2].toFixed(3), why: Object.fromEntries(res.hits.map((h) => [h.id, { score: h.score, why: h.why, intentPart: h.intentPart }])) })
    }
  }
  for (const mode of ['baseline', 'multiIntent']) {
    const rows = result[mode]
    const recalled = rows.reduce((n, r) => n + r.recalled.length, 0)
    const injected = rows.reduce((n, r) => n + r.ids.length, 0)
    const total = rows.reduce((n, r) => n + r.expected.length, 0)
    result[mode + 'Summary'] = { queries: rows.length, expected: total, recalled, hitRate: +(recalled / total).toFixed(4), injected, precision: +(recalled / injected).toFixed(4), medianMs: rows.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)] }
  }
  const outDir = path.join(HERE, 'results')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `multi-intent-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
  console.log('Saved', out)
} finally { fs.rmSync(root, { recursive: true, force: true }) }

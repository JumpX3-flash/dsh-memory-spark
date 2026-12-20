#!/usr/bin/env node
// dsh-memory-spark 发行前自检：挡住「BOM 把插件整包打死」这类静默故障。
//
// 事故背景（2026-12-17）：改版本号时用 PowerShell 5.1 的 ConvertTo-Json + Set-Content
// 重写了 package.json，文件开头被写入 UTF-8 BOM（EF BB BF）。DSH 读 bundle 清单走
// JSON.parse，BOM 让它直接抛错 → bundle availability "missing" → 整行插件不进插件图，
// 记忆工具与开场召回全部消失，而界面没有任何报错提示。
//
// 查什么（任一不过即退出码 1）：
//   1. JSON / YAML 首字节不是 EF BB BF（排除 node_modules、备份与归档目录）
//   2. 所有 JSON 可被 JSON.parse（顺带挡住截断、尾逗号、注释等手写错误）
//   3. package.json 的 name / version / main / dsh.bundle.patch 齐备，引用文件存在且非空
//   4. lib/*.js 全部通过 node --check（语法门，--no-syntax 可跳过）
//
// 用法：
//   node scripts/check-manifest.mjs              # 检查本仓库，0 = 通过
//   node scripts/check-manifest.mjs --root DIR   # 检查指定目录（自测用）
//   node scripts/check-manifest.mjs --no-syntax  # 跳过 node --check，更快

import path from 'node:path'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const rootIdx = args.indexOf('--root')
const ROOT = rootIdx >= 0 ? path.resolve(args[rootIdx + 1] ?? '.') : path.resolve(__dirname, '..')
const skipSyntax = args.includes('--no-syntax')

const BOM = [0xef, 0xbb, 0xbf]
const SKIP_DIR = /^(node_modules|\.git|\.models|\.pnpm|\.backup.*|\.archived.*|\.pruned.*|\.selftest.*)$/i
const IS_JSON = /\.json$/i
const IS_YAML = /\.ya?ml$/i

const problems = []
let fileCount = 0
let jsonOk = 0
let syntaxOk = 0

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/') || '.'

function fail(file, msg, hint = '') {
  problems.push({ file: rel(file), msg, hint })
}

function inspect(file) {
  fileCount++
  let buf
  try {
    buf = readFileSync(file)
  } catch (err) {
    fail(file, `读取失败：${err.message}`)
    return
  }
  const hasBom = buf.length >= 3 && buf[0] === BOM[0] && buf[1] === BOM[1] && buf[2] === BOM[2]
  if (hasBom) {
    fail(
      file,
      '首字节是 UTF-8 BOM（EF BB BF）——DSH 的 JSON.parse 会直接拒绝，整个插件 bundle 变 unavailable',
      `node -e "const fs=require('fs');const p=process.argv[1];const b=fs.readFileSync(p);if(b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)fs.writeFileSync(p,b.subarray(3))" "${file}"`
    )
  }
  if (!IS_JSON.test(file)) return
  const text = buf.toString('utf8').replace(/^\uFEFF/, '')
  try {
    JSON.parse(text)
    jsonOk++
  } catch (err) {
    fail(file, `JSON 解析失败：${err.message}`)
  }
}

function walk(dir, depth = 0) {
  if (depth > 6) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIR.test(entry.name)) continue
      walk(full, depth + 1)
    } else if (entry.isFile() && (IS_JSON.test(entry.name) || IS_YAML.test(entry.name))) {
      inspect(full)
    }
  }
}

walk(ROOT)

// 清单本身的关键字段：缺一个同样是「静默不可用」
const pkgPath = path.join(ROOT, 'package.json')
if (!existsSync(pkgPath)) {
  fail(pkgPath, '找不到 package.json —— DSH 无法识别这个插件包')
} else {
  let pkg = null
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    /* 解析失败已在 inspect 阶段报过 */
  }
  if (pkg) {
    for (const key of ['name', 'version', 'main']) {
      if (!pkg[key]) fail(pkgPath, `package.json 缺少 "${key}"`)
    }
    if (pkg.main && !existsSync(path.join(ROOT, pkg.main))) {
      fail(pkgPath, `main "${pkg.main}" 指向的文件不存在`)
    }
    const patch = pkg?.dsh?.bundle?.patch
    if (!patch) {
      fail(pkgPath, 'package.json 缺少 dsh.bundle.patch —— DSH 不会载入任何插件行')
    } else if (!existsSync(path.join(ROOT, patch))) {
      fail(pkgPath, `dsh.bundle.patch "${patch}" 指向的文件不存在`)
    } else if (readFileSync(path.join(ROOT, patch)).length === 0) {
      fail(path.join(ROOT, patch), 'bundle patch 文件为空')
    }
  }
}

// 语法门：lib 下每个模块都要能被 node 解析，否则宿主加载时才炸
const libDir = path.join(ROOT, 'lib')
if (!skipSyntax && existsSync(libDir)) {
  for (const name of readdirSync(libDir).filter((n) => n.endsWith('.js')).sort()) {
    const full = path.join(libDir, name)
    const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' })
    if (r.status !== 0) {
      const first = String(r.stderr || '').split('\n').find((l) => l.trim()) || 'node --check 失败'
      fail(full, first.trim())
    } else {
      syntaxOk++
    }
  }
}

if (problems.length === 0) {
  console.log(
    `✅ dsh-memory-spark 自检通过：${fileCount} 个清单/配置文件无 BOM，${jsonOk} 个 JSON 可解析，${syntaxOk} 个模块语法 OK`
  )
  process.exit(0)
}

console.error(`❌ 自检发现 ${problems.length} 个问题（任意一个都会让 DSH 静默丢掉整个插件 bundle）：`)
for (const p of problems) {
  console.error(`  ✗ ${p.file} — ${p.msg}`)
  if (p.hint) console.error(`     修法：${p.hint}`)
}
console.error('\n改完重跑：node scripts/check-manifest.mjs')
process.exit(1)

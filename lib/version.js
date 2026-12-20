/**
 * 版本单一来源（13-memory-package-spec D22 / E25）。
 * 从插件 package.json 读 version；capability.js 与 packages.js 都引用这里，
 * 避免「package.json 0.2.0 vs PLUGIN_VERSION 0.3.0」式的漂移。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// t51：两种布局都要能读到 package.json——
//   1) 工作区：<root>/lib/version.js  → <root>/package.json
//   2) 安装副本（扁平）：<bundle>/version.js → <bundle>/package.json
// 只找 '..' 会在安装副本里读到 @dsh-external/package.json（不存在）而回落 0.0.0，
// 导致发布包 manifest 写错版本（发布前一致性核对会抓）。
const candidates = [
  path.join(here, 'package.json'),
  path.join(here, '..', 'package.json')
]

let version = '0.0.0'
for (const file of candidates) {
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    if (pkg && typeof pkg.version === 'string' && pkg.version) {
      version = pkg.version
      break
    }
  } catch {
    // 继续试下一个候选；最终回落 0.0.0（fail-open，不抛错）
  }
}

export const PLUGIN_VERSION = version

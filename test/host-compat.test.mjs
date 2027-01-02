// dsh-memory-spark · 宿主兼容自检（2026-12-28 事故回归：engines.dsh 上限写死 <0.4.0-0，DSH 0.4.0-rc.1 一升即静默停用）
// 运行：node test/host-compat.test.mjs
// 钉住：semver 比较口径（预发布参与比较）、satisfies 的 AND/OR 语义、engines.dsh 必须覆盖实测宿主版本。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSemver, compareSemver, satisfies } from '../scripts/check-host-compat.mjs'

let passed = 0
const results = []
async function check(name, fn) {
  try { await fn(); passed++; results.push(['PASS', name]) } catch (err) { results.push(['FAIL', name, String(err?.message || err)]) }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

await check('parseSemver：正式版 / 预发布 / v 前缀 / 构建元数据 / 非法输入', () => {
  assert.deepEqual(parseSemver('0.4.0-rc.1'), { major: 0, minor: 4, patch: 0, pre: ['rc', '1'] })
  assert.deepEqual(parseSemver('v1.2.3').pre, [])
  assert.deepEqual(parseSemver('1.2.3-beta.2+build.7').pre, ['beta', '2'])
  assert.equal(parseSemver('0.4'), null)
  assert.equal(parseSemver(''), null)
})

await check('compareSemver：主次补丁 / 预发布低于正式版 / 标识符比较规则', () => {
  assert.equal(compareSemver('0.3.0', '0.4.0'), -1)
  assert.equal(compareSemver('0.4.0-rc.1', '0.4.0'), -1)
  assert.equal(compareSemver('0.4.0-rc.1', '0.4.0-rc.2'), -1)
  assert.equal(compareSemver('0.4.0-rc.1', '0.4.0-rc.1'), 0)
  assert.equal(compareSemver('0.4.0-rc', '0.4.0-rc.1'), -1)     // 短者先到先小
  assert.equal(compareSemver('0.4.0-rc.1', '0.4.0-0'), 1)         // 字母标识符 > 数字标识符
  assert.equal(compareSemver('0.3.0-rc.4', '0.3.0-rc.10'), -1)    // 数字按数值比
  assert.equal(compareSemver('2.0.0', '10.0.0'), -1)             // 按数值不比字典序
})

await check('satisfies：0.4.0-rc.1 事故回归——必须落在 >=0.3.0-rc.4 <0.5.0-0 内', () => {
  const range = '>=0.3.0-rc.4 <0.5.0-0'
  assert.equal(satisfies('0.4.0-rc.1', range), true)
  assert.equal(satisfies('0.4.0', range), true)
  assert.equal(satisfies('0.4.99', range), true)
  assert.equal(satisfies('0.3.0-rc.4', range), true)
  assert.equal(satisfies('0.3.0', range), true)
  assert.equal(satisfies('0.3.0-rc.3', range), false)
  assert.equal(satisfies('0.5.0-rc.1', range), false)
  assert.equal(satisfies('0.5.0', range), false)
  assert.equal(satisfies('0.2.9', range), false)
})

await check('satisfies：or / 单边 / 精确 / ^ ~ / 非法范围报错', () => {
  assert.equal(satisfies('0.6.0', '>=0.3.0-rc.4 <0.5.0-0 || >=0.6.0'), true)
  assert.equal(satisfies('0.6.0', '>=0.3.0-rc.4 <0.5.0-0'), false)
  assert.equal(satisfies('0.4.0', '>=0.4.0'), true)
  assert.equal(satisfies('0.4.0', '=0.4.0'), true)
  assert.equal(satisfies('0.4.1', '=0.4.0'), false)
  assert.equal(satisfies('1.9.0', '^1.2.3'), true)
  assert.equal(satisfies('2.0.0', '^1.2.3'), false)
  assert.equal(satisfies('0.4.9', '~0.4.1'), true)
  assert.equal(satisfies('0.5.0', '~0.4.1'), false)
  assert.throws(() => satisfies('0.4.0', '>=abc'), /无法解析/)
  assert.throws(() => satisfies('0.4.0', ''), /空的范围/)
})

await check('package.json 的 engines.dsh 覆盖全部实测宿主：0.3.0-rc.4、0.4.0-rc.1 通过，0.5.0-rc.1 不通过', () => {
  const range = pkg.engines?.dsh
  assert.ok(range, 'engines.dsh 不能缺')
  assert.equal(satisfies('0.3.0-rc.4', range), true)
  assert.equal(satisfies('0.4.0-rc.1', range), true, '当前宿主 0.4.0-rc.1 必须被 engines.dsh 覆盖，否则宿主门禁会静默停用插件')
  assert.equal(satisfies('0.5.0-rc.1', range), false, '0.5 预发布应拒之门外：升级后须先跑 check-host-compat 与升级指引再放宽')
  assert.equal(satisfies('0.5.0', range), false)
})

await check('README / CONTRIBUTING 记录的实测宿主版本被 engines.dsh 覆盖（防文档与 engines 脱节）', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  const range = pkg.engines.dsh
  const m = /\*\*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?)\s*~\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?)\*\*/.exec(readme)
  assert.ok(m, 'README 应记录实测宿主范围（形如 **0.3.0-rc.4 ~ 0.4.0-rc.1**）')
  assert.equal(satisfies(m[1], range), true, `实测宿主下限 ${m[1]} 必须被 engines.dsh 覆盖`)
  assert.equal(satisfies(m[2], range), true, `实测宿主上限 ${m[2]} 必须被 engines.dsh 覆盖（文档写了实测却不在范围内=一升级就停用）`)
})

for (const [status, name, detail] of results) {
  console.log(`${status === 'PASS' ? '✅' : '❌'} ${name}${detail ? `\n   ${detail}` : ''}`)
}
const failed = results.filter((r) => r[0] === 'FAIL').length
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)

/**
 * secret-guard.js —— 记忆写入层的「秘密脱敏」守卫（2026-12-20）。
 *
 * 目标：保险箱（vault/vault.dat）是个人敏感信息的唯一存放处。
 *  - 会话归档（archive/）、状态/审计（.state.json、audit/calls.jsonl）、
 *    普通记忆工具入参（memory_knowledge / memory_correct / memory_capability ...）
 *    在落盘前，都会把字面出现的保险箱秘密值替换为「[已脱敏]」。
 *  - 只做字面替换：不做语义判断、不改 id/结构；值长度 < 6 的过短串不收集，避免误伤正常文本。
 *  - 读取保险箱密钥列表需要本机 DPAPI；失败时 fail-open（返回原文），绝不让记忆功能因此中断。
 *    （正常读写 vault 的批准闸在 vault-tools.js，不在这里。）
 */
import fs from 'node:fs'
import { vaultSecretValues } from './vault.js'

let cache = { root: '', stamp: '', values: [] }

function secretList(root) {
  const r = String(root || '')
  if (!r) return []
  let stamp = ''
  try { const st = fs.statSync(r + '/vault/vault.dat'); stamp = st.mtimeMs + ':' + st.size } catch { stamp = 'missing' }
  if (cache.root === r && cache.stamp === stamp) return cache.values
  let values = []
  if (stamp !== 'missing') {
    try { values = vaultSecretValues(r) } catch { values = [] }
  }
  cache = { root: r, stamp, values }
  return values
}

/** 让缓存失效（测试或刚改 vault 后非必需：每次调用会按 mtime 自动判断）。 */
export function clearSecretGuardCache() { cache = { root: '', stamp: '', values: [] } }

/** 对任意 JSON 结构做秘密脱敏（返回新对象；数组/对象递归；字符串值逐个替换）。 */
export function redactSecrets(root, value) {
  const secrets = secretList(root)
  if (!secrets.length) return value
  const repl = (s) => { let out = s; for (const v of secrets) if (out.includes(v)) out = out.split(v).join('[已脱敏]'); return out }
  return walk(value, repl)
}

/** 对单段文本脱敏（导出给 call-log 等轻量场景）。 */
export function redactSecretsInText(root, text) {
  if (typeof text !== 'string' || !text) return text
  const secrets = secretList(root)
  if (!secrets.length) return text
  let out = text
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join('[已脱敏]')
  return out
}

function walk(value, repl) {
  if (typeof value === 'string') return repl(value)
  if (Array.isArray(value)) return value.map((x) => walk(x, repl))
  if (value && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value)) out[k] = walk(value[k], repl)
    return out
  }
  return value
}

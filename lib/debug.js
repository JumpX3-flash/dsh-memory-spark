/**
 * pre-step 诊断日志（05-VERIFY D6 / t19）。
 *
 * 为什么需要它：真实会话里「用户消息到达但没召回」有多种原因——步不是本回合首步、
 * 主开关关闭、去重命中、查询太短、未命中、形状未知……只看 .state.json（只记命中/未命中）
 * 无法区分，t19 排查时就是因为少了一条记录而只能反查 8.9MB 会话日志。
 *
 * 纪律（与记忆层其他部分一致：绝不拖垮对话）：
 *   1) 默认关闭：只有 config.json 里 `debug:true`（或插件 config.debug）才写，正常使用零开销；
 *   2) 只追加一行 JSON，任何异常静默吞掉；
 *   3) 文件超过 256KB 时只保留最近 100 行（防止长会话把磁盘写满）；
 *   4) 记录里只放 sessionId/turn/step/消息条数/查询前 40 字/结论，不放正文。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { readRuntimeConfig } from './config.js'

export const DEBUG_FILE = '.debug-prestep.jsonl'
const MAX_BYTES = 256 * 1024
const KEEP_LINES = 100

/** 诊断日志是否开启（运行时 config.debug 优先，其次插件 config.debug）。 */
export function isDebugEnabled(root, config = {}) {
  try {
    if (config && config.debug === true) return true
    return readRuntimeConfig(root).debug === true
  } catch {
    return false
  }
}

/**
 * 追加一条 pre-step 诊断记录。
 * @returns {boolean} 是否真的写入了（关闭或失败都返回 false）
 */
export function appendDebugRecord(root, record = {}, config = {}) {
  try {
    if (!isDebugEnabled(root, config)) return false
    mkdirSync(root, { recursive: true })
    const file = path.join(root, DEBUG_FILE)
    if (existsSync(file) && statSync(file).size > MAX_BYTES) {
      const kept = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-KEEP_LINES)
      writeFileSync(file, kept.length ? `${kept.join('\n')}\n` : '', 'utf8')
    }
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 读取诊断记录（诊断脚本用；异常返回空数组）。 */
export function readDebugRecords(root, limit = 200) {
  try {
    const file = path.join(root, DEBUG_FILE)
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-limit).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

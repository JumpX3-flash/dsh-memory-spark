/**
 * memory_vault 工具：加密保险箱的唯一读取/写入入口。
 *
 * 安全闸门（用户 2026-12-20 指示：读取前需用户批准）：
 *   - 每次 list / get / set / delete 前，先在当前会话里通过 DSH 原生 ApprovalService 弹出审批卡片
 *     （“仅本次允许”），用户点批准才继续；拒绝/取消/无审批 UI → fail closed。
 *   - 当前会话默认审批策略是 never（danger-full-access 预设）。本工具在请求期间临时把本会话
 *     策略切到 ask，请求结束后立即恢复原值；不改变磁盘上的 preset / 设置。
 *   - status 只返回元信息（是否存在、条目数、是否已设恢复口令），不含任何条目内容，不需审批。
 *   - 本工具不经过 tools.js 的 appendCall 包装：调用日志绝不记录参数/返回值；只写 vault/audit.jsonl
 *     的「动作 + 条目 id + 成败」流水，不写字段值。
 */

import fs from 'node:fs'
import { vaultPaths, vaultStatus, vaultList, vaultGet, vaultSet, vaultDelete } from './vault.js'

let defineTool
try {
  ;({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  defineTool = (spec) => ({ __stubTool: true, ...spec })
}

function textBlocks(lines) { return [{ type: 'text', text: lines.join('\n') }] }

function audit(root, row) {
  try {
    const p = vaultPaths(root)
    fs.mkdirSync(p.dir, { recursive: true })
    fs.appendFileSync(p.audit, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n', { encoding: 'utf8' })
  } catch { /* 审计失败不阻断，也不回显值 */ }
}

function errText(err) { return String((err && err.message) || err || 'unknown error').slice(0, 500) }

export function registerVaultTools(ctx, deps = {}) {
  const { root, rootRef, logger } = deps
  const getRoot = () => (rootRef && typeof rootRef.get === 'function' ? rootRef.get() : root)

  /**
   * 走一次原生审批（仅本次）。outcome 不是 allowed-once 就抛错。
   */
  async function askApproval(exec, action, zh, en) {
    const agent = exec && exec.agent
    if (!agent || !agent.session) {
      throw new Error('memory_vault 需要在会话回合内由 agent 调用才能请求用户批准；当前没有会话上下文，已拒绝访问保险箱。')
    }
    const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined
    if (!approval || typeof approval.request !== 'function' || typeof approval.setPolicy !== 'function') {
      throw new Error('审批服务（approval）当前不可用；为保护敏感数据，已拒绝本次保险箱操作。')
    }
    const before = typeof approval.overrideOf === 'function' ? approval.overrideOf(agent.session) : undefined
    const cfgPolicy = (approval.config && approval.config.policy) || 'ask'
    const effective = before ?? cfgPolicy
    let changed = false
    if (effective !== 'ask') {
      approval.setPolicy(agent, 'ask')
      changed = true
    }
    try {
      const outcome = await approval.request({
        agent,
        toolName: 'memory_vault',
        callId: exec.callId,
        reason: zh,
        displayReason: { en, zh },
        signal: exec.signal
      })
      if (outcome !== 'allowed-once') {
        throw new Error('未获得用户批准（' + outcome + '），本次保险箱操作未执行：' + zh)
      }
    } finally {
      if (changed) {
        try { approval.setPolicy(agent, before ?? cfgPolicy) } catch (err) {
          try { logger?.warn?.('[dsh-memory-spark] vault approval policy restore failed:', errText(err)) } catch { /* ignore */ }
        }
      }
    }
    return action
  }

  const tool = defineTool({
    name: 'memory_vault',
    description: [
      '个人敏感信息保险箱（加密）：用户密码、恢复码、恢复口令、证件/银行卡、API Key、Token 等敏感信息统一存这里，不要写进 memory_knowledge / memory_correct / 普通文件。',
      '底层文件 <记忆根>/vault/vault.dat 用 AES-256-GCM 加密，密钥由 Windows DPAPI（当前用户）封装；仅本插件在获得用户单次批准后可读。',
      'action：status（只看元信息，无需审批）、list（列出条目摘要）、get（读取一个条目，可用 fieldNames 只取指定字段）、set（新增/更新条目；fields 为键值对，浅合并，新值为 null 删除该字段；notes 为字符串或字符串数组）、delete（删除条目）。',
      '每次 list/get/set/delete 都会在聊天里弹出审批卡片，用户必须点击「仅本次允许」才会执行；被拒绝/取消/无审批卡片一律按失败处理，不要绕过、不要改存明文。',
      '首次使用 set 会自动建库。也可以在获得用户同意后把已有明文凭据迁入并删除明文原件。'
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['status', 'list', 'get', 'set', 'delete'], description: 'status | list | get | set | delete' },
      id: { type: 'string', description: '条目 id（get/set/delete 必填），如 github；小写字母数字 . _ -，最长 64' },
      title: { type: 'string', description: '条目标题（set 可选）' },
      category: { type: 'string', description: '条目分类（set 可选），如 账号/金融/证件' },
      tags: { type: 'array', items: { type: 'string' }, description: '标签（set 可选，整体替换）' },
      fields: { type: 'object', additionalProperties: true, description: '字段键值对，如 { "password": "...", "login_email": "..." }；set 时浅合并，新值为 null 表示删除该字段' },
      fieldNames: { type: 'array', items: { type: 'string' }, description: 'get 时可选：只返回这些字段' },
      notes: { type: 'array', items: { type: 'string' }, description: '备注行（set 可选，整体替换）' },
      secretKeys: { type: 'array', items: { type: 'string' }, description: 'set 可选：哪些字段是秘密（写入记忆日志/归档时会被自动替换为[已脱敏]）。不填时除已知非敏感字段外默认都算秘密' }
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        if (!value || typeof value !== 'object') return textBlocks([String(value)])
        if (value.found === false) return textBlocks(['保险箱里没有条目：' + (args && args.id ? String(args.id) : '')])
        return textBlocks([JSON.stringify(value, null, 2)])
      }
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      const a = args && typeof args === 'object' ? args : {}
      const action = String(a.action || '').toLowerCase()
      const rootPath = getRoot()
      try {
        if (action === 'status') {
          return vaultStatus(rootPath)
        }
        if (action === 'list') {
          await askApproval(exec, action, '读取加密保险箱：列出全部敏感条目摘要', 'Read the encrypted vault: list all sensitive item summaries')
          const out = vaultList(rootPath)
          audit(rootPath, { action, ok: true, itemCount: out.count })
          return out
        }
        if (action === 'get') {
          const id = String(a.id || '')
          await askApproval(exec, action, '读取加密保险箱中的敏感条目：' + id, 'Read a sensitive item from the encrypted vault: ' + id)
          const out = vaultGet(rootPath, id, Array.isArray(a.fieldNames) ? a.fieldNames.map(String) : undefined)
          audit(rootPath, { action, id: out.id || id, ok: true, found: out.found !== false })
          return out
        }
        if (action === 'set') {
          const id = String(a.id || '')
          const patch = { id }
          if (a.title !== undefined) patch.title = a.title
          if (a.category !== undefined) patch.category = a.category
          if (a.tags !== undefined) patch.tags = a.tags
          if (a.fields !== undefined) patch.fields = a.fields
          if (a.notes !== undefined) patch.notes = a.notes
          if (a.secretKeys !== undefined) patch.secretKeys = a.secretKeys
          await askApproval(exec, action, '写入加密保险箱条目：' + id, 'Write to the encrypted vault item: ' + id)
          const out = vaultSet(rootPath, patch)
          audit(rootPath, { action, id: out.id, ok: true, created: out.created })
          return out
        }
        if (action === 'delete') {
          const id = String(a.id || '')
          await askApproval(exec, action, '从加密保险箱删除条目：' + id, 'Delete an item from the encrypted vault: ' + id)
          const out = vaultDelete(rootPath, id)
          audit(rootPath, { action, id: out.id, ok: true, deleted: out.deleted })
          return out
        }
        throw new Error('未知的 action：' + action + '（可用：status / list / get / set / delete）')
      } catch (err) {
        audit(rootPath, { action, id: a && a.id ? String(a.id) : undefined, ok: false, error: errText(err) })
        throw err
      }
    }
  })

  let dispose = null
  try { dispose = ctx.tools.register(tool) } catch (err) {
    try { logger?.warn?.('[dsh-memory-spark] register memory_vault failed:', errText(err)) } catch { /* ignore */ }
    throw err
  }
  return typeof dispose === 'function' ? dispose : () => {}
}

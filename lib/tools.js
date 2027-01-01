/**
 * 工具注册（docs/03-spec §8 / D11）。
 *
 * 形态照抄 dsh-free-search（同宿主版本验证过）：
 *   defineTool({ name, description, parameters: <属性表>, output: { schema, render }, execute })
 * 注意 parameters 是"属性表"而非完整 JSON Schema；render 必须返回 ContentBlock[]。
 *
 * disposer：每个 register 的返回值都经 ctx.effect 回收（评审低危项）。
 */

// 宿主内由 DSH 注入 @deepseek-ai/dsh-tools；纯 node 自测环境（test/*.mjs）没有该包，
// 用最小等价实现兜底，保证同一份代码可被测试直接 import（宿主路径行为不变）。
let defineTool
try {
  ;({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  defineTool = (spec) => ({ __stubTool: true, ...spec })
}
import { searchMemories, readMemory, correctPreference, syncIndexes, indexStale, DEFAULTS, recallConfig, recordReuseForCaps, currentReuseSession, habitOf, loadPreferences, semanticDiagnosis } from './router.js'
import { semanticConfig, warmQuery, semanticStatus } from './semantic.js'
import { resolveRerankSettings, warmRerank } from './rerank.js'
import { refreshAndReport } from './semantic-docs.js'
import { mineAliases, writeAliases, aliasStatus, ALIAS_DEFAULTS } from './aliases.js'
import { resolveSemanticSettings, resolveKnowledgeSettings } from './config.js'
import { extractKnowledgeForSession } from './auto-knowledge.js'
import { rebuildFromManifest, replaySessions } from './archive.js'
import { curateStore } from './curate.js'
import { appendUpdate, findUpdate, loadUpdates, renderUpdate } from './updates.js'
import { writeCapabilityVersion, deleteCapability, readLatestComplete, loadCapabilities, readScript, renameCapability } from './capability.js'
import { validateCapabilityName } from './cap-name.js'
import { recordCapabilityReuse } from './usage.js'
import { extractFromEvents } from './capability-extract.js'
import { upsertKnowledge, closeKnowledge, rollbackKnowledge, deleteKnowledge, linkKnowledge, loadKnowledgeIndex, readKnowledge, weightSummary, rebuildKnowledgeIndex, confirmKnowledge, rejectKnowledgeDraft } from './knowledge.js'
import { writeAtomic, runtimePaths, readJsonl, nowIso } from './fs.js'
import { appendCall, appendRead } from './call-log.js'
import { clean } from './protocol.js'
import { derivePreferences } from './router.js'
import { healthReport } from './health.js'
import { writeJsonlAtomic } from './fs.js'
import { KNOWLEDGE_CLAIM_TYPES, normalizeClaimType, claimTypeLabel } from './taxonomy.js'
import { redactSecrets } from './secret-guard.js'

function textBlocks(lines) {
  return [{ type: 'text', text: lines.join('\n') }]
}

// E18c 懒修复节流：root -> 上次修复时间（5 分钟内不重复扫）
const repairAt = new Map()
function maybeRepairIndexes(root) {
  try {
    const now = Date.now()
    const last = repairAt.get(root) || 0
    if (now - last < 5 * 60 * 1000) return
    if (!indexStale(root)) return
    repairAt.set(root, now)
    syncIndexes(root, 'lazy_repair')
  } catch { /* 懒修复失败不阻断检索 */ }
}

/**
 * 按 id 反查派生行（供「只给 id」的纠正/删除用）。
 * 模型从检索命中行只拿得到 `[habit-xxx]` / `[pref-xxx]`，没有 key —— 拿不到真实 key/kind 就无法纠错。
 * 查不到返回 null，任何异常也返回 null（fail-open：交给库层自己的判定，绝不因反查失败而阻断）。
 */
function findDerivedById(root, id) {
  if (!id) return null
  try {
    return loadPreferences(root, { kind: 'all' }).find((r) => r && r.id === id) || null
  } catch {
    return null
  }
}

export function registerMemoryTools(ctx, deps) {
  const { root, config = {}, state, logger } = deps
  const cfg = recallConfig(config)
  // v2 §8.2：统一走 rootRef getter（迁移/换根后无需重建工具）
  const getRoot = () => (deps.rootRef && typeof deps.rootRef.get === 'function' ? deps.rootRef.get() : root)
  // 出处补链：工具内部要用的会话 id（与 call-log 同一口径）。注意 wrapper 里的 auditSession 是
  // execute 的局部函数，工具闭包里看不到它 —— 这里另起一个，别再引用那个名字（会 ReferenceError）。
  const sessionIdOf = () => {
    try { return currentReuseSession() || (state?.currentSessionId ? state.currentSessionId() : '') } catch { return '' }
  }
  const disposers = []
  const register = (tool) => {
    // v3.3 统计：这里是全插件唯一的工具注册漏斗，统一包一层 execute 记"每次调用"。
    // 只记工具名/成败/耗时（不记参数正文），供面板「统计」聚合；审计失败不影响调用。
    const wrapped = tool && typeof tool.execute === 'function'
      ? {
          ...tool,
          async execute(...args) {
            const started = Date.now()
            // t14：审计行带上「哪个会话 + 什么参数（仅指纹）」，否则「注入后有没有被用」永远算不出来。
            // 会话 id 取不到就留空，绝不编一个。
            const auditSession = () => {
              try {
                return currentReuseSession() || (state?.currentSessionId ? state.currentSessionId() : '')
              } catch { return '' }
            }
            // execute(...args) 的第一个参数是工具入参（与 defineTool 契约一致）；拿不到就当没传
            const input = args && args.length && args[0] && typeof args[0] === 'object' ? args[0] : undefined
            // 保险箱秘密值绝不进普通记忆工具：入参里出现就先用「[已脱敏]」替换（保险箱工具不走这个包装）。
            let safeInput = input
            let callArgs = args
            try {
              if (input) { safeInput = redactSecrets(getRoot(), input); callArgs = [safeInput, ...args.slice(1)] }
            } catch { /* 脱敏失败不阻断；正常场景 vaultSecretValues 自身 fail-open */ }
            try {
              // 用 tool 自身当 this：注册时的执行上下文原本就是它，包一层不能改语义
              const out = await tool.execute.apply(tool, callArgs)
              appendCall(getRoot(), { kind: 'tool', tool: tool.name, ok: true, ms: Date.now() - started, sessionId: auditSession(), args: safeInput })
              if (tool.name === 'memory_read' && input && input.id) {
                appendRead(getRoot(), { id: String(input.id), tool: 'memory_read', sessionId: auditSession() })
              }
              return out
            } catch (err) {
              appendCall(getRoot(), { kind: 'tool', tool: tool.name, ok: false, ms: Date.now() - started, sessionId: auditSession(), args: safeInput })
              throw err
            }
          },
        }
      : tool
    const dispose = ctx.tools.register(wrapped)
    if (typeof dispose === 'function') {
      disposers.push(dispose)
      // 交给 cordis 管生命周期：插件卸载/重载时自动回收
      try { ctx.effect(() => dispose) } catch { /* 非 cordis ctx（测试）时忽略 */ }
    }
  }

  register(defineTool({
    name: 'memory_health',
    description: '记忆体检：数据量、最近召回健康度（命中率 / token / 撞顶）、污染与索引一致性、隐私面（明文里的疑似身份证/银行卡/手机号条数、记忆根是否落在云同步目录）。只读，不修任何东西，也不回显敏感原文。',
    parameters: {
      recent: { type: 'number', description: '统计最近多少次召回（默认 200）' }
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const c = value.counts || {}
        const r = value.recall || {}
        const lines = [
          `记忆库：情节 ${c.episodes ?? 0} · 偏好 ${c.prefs ?? 0} · 习惯 ${c.habits ?? 0} · 能力 ${c.caps ?? 0} · 知识 ${c.kn ?? 0}`,
          `最近 ${r.sampled ?? 0} 次召回：命中率 ${((r.hitRate ?? 0) * 100).toFixed(0)}% · ` +
            `平均 ${(r.avgHits ?? 0).toFixed(1)} 条 / ${r.avgTokens ?? 0} token · P90 ${r.p90Chars ?? 0} 字符`
        ]
        const pv = value.privacy || {}
        const sens = pv.sensitive || {}
        let privacyLines = 0
        let detailLines = 0
        if (sens.total) {
          const k = sens.byKind || {}
          lines.push(`隐私面：明文里疑似人事信息 ${sens.total} 条（身份证 ${k.idCard ?? 0} / 银行卡 ${k.bankCard ?? 0} / 手机号 ${k.phone ?? 0}），只报不改`)
          privacyLines += 1
          detailLines += 1
        }
        if (pv.cloudSync && pv.cloudSync.hit) {
          lines.push(`隐私面：记忆根在云同步目录里（${pv.cloudSync.hit}），明文会随同步上云`)
          privacyLines += 1
          detailLines += 1
        }
        // P0-2：知识证据链。只在真有缺口时出一行（全有证据 = 静默），避免体检报告变成噪音。
        const knNoEvidence = Number(c.knowledgeNoEvidence) || 0
        const knLegacy = Number(c.knowledgeLegacy) || 0
        if (knNoEvidence > 0 || knLegacy > 0) {
          lines.push(`知识证据链：仅有会话出处、无逐字引文的 active 知识 ${knNoEvidence} 条 · 同类条目合计 ${knLegacy} 条（只报不改）`)
          detailLines += 1
        }
        // 隐私面已在上面单独成行，这里跳过 codes 避免同一件事说两遍
        const issues = (value.issues || []).filter((i) => !['sensitive-plaintext', 'root-in-cloud-sync'].includes(i.code))
        // 降级链（v6.6）：只在真有「子系统在走下坡路」时说，全正常就一个字都不出
        const dg = value.degradations
        if (dg && Array.isArray(dg.notes) && dg.notes.length) {
          for (const note of dg.notes) {
            lines.push(`[降级] ${note}`)
            detailLines += 1
          }
        }
        if (!issues.length && !detailLines) lines.push('未发现问题')
        else for (const i of issues) lines.push(`[${i.level}] ${i.message}`)
        return textBlocks(lines)
      }
    },
    async execute(args) {
      const recent = Number.isFinite(args.recent) ? Math.max(1, Math.min(5000, args.recent)) : 200
      return healthReport(getRoot(), { recent })
    }
  }))

  register(defineTool({
    name: 'memory_search',
    description: '检索长期记忆（使用者习惯 + 偏好 + 已归档会话情节 + 能力 + 知识）。同一主题卷宗（ds-*）本次命中多条时折叠为一条导览，详情用 memory_read 下钻卷宗或原情节。返回精简命中与可直接使用的注入文本；需要原文再用 memory_read。',
    parameters: {
      query: { type: 'string', description: '自然语言查询，通常是用户当前诉求' },
      kind: { type: 'string', description: 'all | pref | habit | ep | cap | kn（habit=使用者行为习惯）', enum: ['all', 'pref', 'habit', 'ep', 'cap', 'kn'] },
      kinds: { type: 'array', items: { type: 'string' }, description: '多选类型：pref / habit / ep / cap / kn 的任意组合（与 kind 同时给时以 kinds 为准）' },
      domain: { type: 'string', description: '分类过滤（只作用于知识 kn）：领域精确匹配，如「金融」' },
      problemClass: { type: 'string', description: '分类过滤（只作用于知识 kn）：问题类精确匹配，如「股指方向预测」' },
      claimType: { type: 'string', description: '分类过滤（只作用于知识 kn）：主张类型 method | fact | parameter | prediction | heuristic | other' },
      tag: { type: 'string', description: '分类过滤：标签命中（技能只看技能标签，知识看主题标签），如「文档处理」' },
      tags: { type: 'array', items: { type: 'string' }, description: '分类过滤：标签数组，需全部命中（AND）' },
      limit: { type: 'number', description: '最多返回条数（默认 8）' },
      debug: { type: 'boolean', description: '调试：每条命中带上语义补分明细（默认 false）' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                kind: { type: 'string' },
                title: { type: 'string' },
                score: { type: 'number' },
                text: { type: 'string' },
                pinned: { type: 'boolean' },
                triggers: { type: 'array', items: { type: 'string' } },
                tags: { type: 'array', items: { type: 'string' } },
                scope: { type: 'string' },
                updatedAt: { type: 'string' },
                version: { type: 'number' },
                scripts: { type: 'number' },
                domain: { type: 'string' },
                problemClass: { type: 'string' },
                weightSummary: { type: 'string' },
                openReviews: { type: 'number' },
                claimType: { type: 'string' },
                whenToUse: { type: 'string' },
                topicId: { type: 'string' },
                topicTitle: { type: 'string' },
                semanticOnly: { type: 'boolean' },
                dossier: { type: 'boolean' },
                size: { type: 'number' },
                memberIds: { type: 'array', items: { type: 'string' } },
                matchedIds: { type: 'array', items: { type: 'string' } }
              }
            }
          },
          text: { type: 'string' },
          chars: { type: 'number' },
          semantic: {
            type: 'object',
            additionalProperties: false,
            properties: {
              enabled: { type: 'boolean' },
              minCos: { type: 'number' },
              admitMinCos: { type: 'number' },
              boost: { type: 'number' },
              admit: { type: 'boolean' },
              admitMax: { type: 'number' },
              queryVec: { type: 'boolean' },
              warm: { type: 'object', additionalProperties: true, description: '预热/刷新运行时计数' },
              indexDim: { type: 'number' },
              dim: { type: 'number' },
              modelDir: { type: 'string' }
            }
          }
        }
      },
      render(args, value) {
        if (!value.hits || value.hits.length === 0) {
          const f = []
          if (args.kind && args.kind !== 'all') f.push(`kind=${args.kind}`)
          if (Array.isArray(args.kinds) && args.kinds.length) f.push(`kinds=${args.kinds.join(',')}`)
          for (const k of ['domain', 'problemClass', 'claimType', 'tag']) if (args[k]) f.push(`${k}=${args[k]}`)
          if (Array.isArray(args.tags) && args.tags.length) f.push(`tags=${args.tags.join(',')}`)
          return textBlocks([`未命中记忆（query: ${String(args.query).slice(0, 80)}）${f.length ? `｜已应用过滤：${f.join(' / ')} ｜可去掉过滤或放开 kind 重试` : ''}`])
        }
        const lines = [`记忆命中 ${value.hits.length} 条（${value.chars} 字符）：`]
        for (const hit of value.hits) lines.push(`- [${hit.kind}] ${hit.id} · ${hit.title} · score=${hit.score}`)
        if (value.semantic) {
          const s = value.semantic
          lines.push(`语义诊断：enabled=${s.enabled} minCos=${s.minCos} boost=${s.boost} admit=${s.admit !== false} admitMax=${s.admitMax} queryVec=${s.queryVec} dim=${s.dim} indexDim=${s.indexDim}`)
          if (s.warm) {
            const w = s.warm.warm || {}
            const r = s.warm.refresh || {}
            lines.push(`预热计数：查询 尝试${w.attempts}/就绪${w.ready}/缓存${w.cached}/超时${w.timeouts}/失败${w.errors} 上次${w.lastMs}ms${w.lastReason ? `(${w.lastReason})` : ''}；刷新 尝试${r.attempts}/跳过${r.skipped}/预算${r.budget}/失败${r.errors} 上次${r.lastMs}ms`)
          }
        }
        return textBlocks(lines)
      }
    },
    async execute(args) {
      // E18c 懒修复兜底：索引过期时先同步（同一 root 5 分钟内只修一次，避免每步重扫）
      maybeRepairIndexes(getRoot())
      // v5：语义增补——工具路径本身就是 async，可以先把查询向量算出来（召回期只读缓存）
      const rootForSem = getRoot()
      try {
        const semCfg = { ...semanticConfig(cfg), ...resolveSemanticSettings(rootForSem, cfg) }
        if (semCfg.enabled) {
          await warmQuery(rootForSem, String(args.query || ''), semCfg)
          // v7.3（B）：显式检索是 rerank 的主战场——查询就是模型刚写的这句，缓存里通常没有，
          // 所以在同步的 searchMemories 之前先 await 一次预热（~1–2s，取决于 CPU/线程数）；失败静默退回。
          const rrCfg = resolveRerankSettings(rootForSem, cfg)
          if (rrCfg.enabled) {
            try { await warmRerank(rootForSem, String(args.query || ''), semCfg, rrCfg) } catch { /* 重排不可用 → 原顺序 */ }
          }
        }
      } catch { /* 语义不可用 → 纯词法 */ }
      // v3.6：本路径的复用记账改记 source='search'（只算真正返回给模型的命中），
      // 故关掉 searchMemories 内部的 recall 记账，保证同一事件只记一次。
      // v6.2 §A：工具搜索显式带上草稿（draft 情节 = 会话进行中的空闲快照）。
      // 注入路径不带（见 router.searchMemories 的 includeDrafts），避免半成品结论进每回合上下文。
      // explicitSearch：显式查询不过「情节证据门槛」（v1.1.7）——人主动问的词，不该被静默过滤成 0 条。
      // 2026-12-20 再次分类：类型集合 + 分类维度过滤在召回层做（而不是召回后再筛）——
      // 否则「找文档处理类的技能」会被偏好/情节/其它技能的分数挤掉名额。
      const facetOpts = {}
      if (args.domain) facetOpts.domain = String(args.domain)
      if (args.problemClass) facetOpts.problemClass = String(args.problemClass)
      if (args.claimType) facetOpts.claimType = String(args.claimType)
      if (args.tag) facetOpts.tag = String(args.tag)
      if (Array.isArray(args.tags) && args.tags.length) facetOpts.tags = args.tags
      const kindsArg = args.kinds !== undefined ? args.kinds : args.kind
      const result = searchMemories(getRoot(), String(args.query || ''), { ...cfg, trackReuse: false, includeDrafts: true, explicitSearch: true, ...(kindsArg !== undefined && kindsArg !== 'all' ? { kinds: kindsArg } : {}), ...facetOpts })
      const kind = args.kind
      const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 8
      let hits = result.hits
      if (!(Array.isArray(args.kinds) && args.kinds.length)) {
        // kinds 优先：给了 kinds 时召回层已按集合筛过，不再叠加单值 kind
        if (kind === 'pref') hits = hits.filter((h) => h.kind === 'pref')
        else if (kind === 'habit') hits = hits.filter((h) => h.kind === 'habit')
        else if (kind === 'ep') hits = hits.filter((h) => h.kind === 'ep')
        else if (kind === 'cap') hits = hits.filter((h) => h.kind === 'cap')
        else if (kind === 'kn') hits = hits.filter((h) => h.kind === 'kn')
      }
      if (facetOpts.domain || facetOpts.problemClass || facetOpts.claimType || facetOpts.tag || facetOpts.tags) {
        // 分类过滤已经由召回层保证；这里的兜底只防未来新增 kind 破坏 additionalProperties=false 的 schema
        hits = hits.filter((h) => (h.kind === 'kn' || h.kind === 'cap'))
      }
      hits = hits.slice(0, limit).map((hit) => ({
        id: String(hit.id),
        kind: String(hit.kind),
        title: String(hit.title || ''),
        score: Number(hit.score) || 0,
        text: String(hit.text || ''),
        pinned: hit.pinned === true,
        triggers: (hit.triggers || []).map(String).slice(0, 12),
        tags: (hit.tags || []).map(String).slice(0, 12),
        scope: String(hit.scope || 'global'),
        ...(hit.semanticOnly ? { semanticOnly: true } : {}),
        ...(hit.updatedAt ? { updatedAt: String(hit.updatedAt) } : {}),
        ...(hit.topicId ? { topicId: String(hit.topicId), topicTitle: String(hit.topicTitle || '') } : {}),
        // v7 记忆卷宗：同卷命中 ≥2 条折叠后的导览命中
        ...(hit.dossier === true ? {
          dossier: true,
          size: Number(hit.size) || 0,
          memberIds: (hit.memberIds || []).map(String),
          matchedIds: (hit.matchedIds || []).map(String)
        } : {}),
        ...(hit.kind === 'cap' ? { version: Number(hit.version) || 1, scripts: Number(hit.scripts) || 0 } : {}),
        ...(hit.kind === 'cap' && hit.whenToUse ? { whenToUse: String(hit.whenToUse) } : {}),
        ...(hit.kind === 'kn' ? { version: Number(hit.version) || 1, domain: String(hit.domain || ''), problemClass: String(hit.problemClass || ''), weightSummary: String(hit.weightSummary || ''), openReviews: Number(hit.openReviews) || 0, claimType: String(hit.claimType || ''), ...(hit.whenToUse ? { whenToUse: String(hit.whenToUse) } : {}) } : {})
      }))
      // v3.6 / D-02：检索命中能力即"看见了可复用的脚本"——按返回值（而非全部评分命中）记一次 source='search'
      try {
        const capChars = result.capChars || {}
        const reused = {}
        for (const hit of hits) {
          if (hit.kind === 'cap' && capChars[hit.id] != null) reused[hit.id] = capChars[hit.id]
        }
        if (Object.keys(reused).length) {
          const sessionId = currentReuseSession() || (state?.currentSessionId ? state.currentSessionId() : '')
          recordReuseForCaps(getRoot(), reused, { source: 'search', sessionId, section: 'capabilities' })
        }
      } catch { /* 统计失败不影响检索 */ }
      return {
        hits,
        text: result.text,
        chars: result.chars,
        // v6：debug=true 时如实报告语义这一路的生效条件（为什么加分/为什么没加）
        ...(args.debug === true ? { semantic: semanticDiagnosis(getRoot(), String(args.query || ''), cfg) } : {})
      }
    }
  }))

  register(defineTool({
    name: 'memory_read',
    description: '按 id 下钻读取一条记忆的完整内容（偏好原文 / 使用者习惯 / 已归档会话 md / 卷宗 ds-* 导览 / 能力 README / 领域知识 / 更新日志 upd-*）。能力脚本用 script 参数读取。',
    parameters: {
      id: { type: 'string', description: 'memory_search 返回的方括号内 id（也接受 sessionId；更新日志条目用 upd-*，来自 memory_update_log list）' },
      script: { type: 'string', description: '能力脚本文件名（v2 §6.2，仅 cap-* 有效）' },
      version: { type: 'number', description: '知识历史版本（仅 kn-* 有效；缺省读最新）' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          id: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          error: { type: 'string' }
        }
      },
      render(args, value) {
        if (!value.ok) return textBlocks([`读取失败：${value.error || '未知错误'}`])
        return textBlocks([`# ${value.title || value.id} (${value.kind})`, '', value.content || ''])
      }
    },
    async execute(args) {
      const targetId = String(args.id || '')
      if (args.script && targetId.startsWith('cap-')) {
        const script = readScript(getRoot(), targetId, String(args.script))
        if (!script || !script.ok) {
          return { ok: false, kind: 'cap', id: targetId, title: '', content: '', error: String(script?.error || '脚本不存在') }
        }
        try {
          recordCapabilityReuse(getRoot(), { capId: targetId, loadedChars: String(script.content || '').length, source: 'memory_read' })
        } catch { /* 统计失败不影响读取 */ }
        return { ok: true, kind: 'cap-script', id: targetId, title: String(script.name), content: String(script.content) }
      }
      if (targetId.startsWith('upd-')) {
        const entry = findUpdate(getRoot(), targetId)
        if (!entry) return { ok: false, kind: 'none', id: targetId, title: '', content: '', error: `未找到更新记录：${targetId}` }
        return {
          ok: true,
          kind: String(entry.kind || 'other'),
          id: String(entry.id),
          title: `更新日志 ${entry.version || ''} ${entry.title}`.trim(),
          content: [renderUpdate(entry), '', JSON.stringify(entry, null, 2)].join('\n')
        }
      }
      const result = readMemory(getRoot(), targetId, Number.isInteger(Number(args.version)) && Number(args.version) > 0 ? Number(args.version) : null)
      // 只回投影字段：output schema 是 additionalProperties:false（宿主会严格校验）
      return result.ok
        ? { ok: true, kind: String(result.kind), id: String(result.id), title: String(result.title || ''), content: String(result.content || '') }
        : { ok: false, kind: 'none', id: String(args.id || ''), title: '', content: '', error: String(result.error || '未知错误') }
    }
  }))

  register(defineTool({
    name: 'memory_correct',
    description: '记录/纠正一条长期记忆（偏好或使用者习惯）。用户改变主意或纠正你时调用：写入 raw 真相并重算派生表（同 kind 同 key 旧值自动 supersede）。kind="habit" 时记「使用者行为习惯」——写成「行为倾向 + 适用场景」，用来校准对用户指令真实意图的理解。',
    parameters: {
      kind: { type: 'string', enum: ['pref', 'habit'], description: "记忆类别：'pref'=偏好（缺省），'habit'=使用者行为习惯（如「偏好先给结论再给依据」）" },
      key: { type: 'string', description: '键名，如 包管理器 / deploy-target；习惯写行为倾向，如 汇报方式 / 命令偏好' },
      value: { type: 'string', description: '当前有效的值；习惯要写「行为倾向 + 适用场景」，让注入时能校准意图' },
      triggers: { type: 'array', items: { type: 'string' }, description: '触发词（query 命中即召回）' },
      tags: { type: 'array', items: { type: 'string' }, description: '标签' },
      scope: { type: 'string', description: '作用域，默认 global' },
      pinned: { type: 'boolean', description: '是否必注' },
      action: { type: 'string', description: 'set | delete', enum: ['set', 'delete'] },
      id: { type: 'string', description: '要纠正的既有条目 id（可选；习惯 id 以 habit- 开头）' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          // v3.6：出参回报 kind，调用方据此确认写的是偏好还是习惯（additionalProperties:false，缺了会被打回）
          kind: { type: 'string' },
          // delete 没有新 id：router 侧返回空串而不是 null，否则出参校验打回整条删除调用
          id: { type: 'string' },
          count: { type: 'number' },
          action: { type: 'string' },
          duplicate: { type: 'boolean' },
          idempotent: { type: 'boolean' },
          indexesRefreshed: { type: 'boolean' },
          triggersRows: { type: 'number' },
          stale: { type: 'boolean' },
          error: { type: 'string' }
        }
      },
      render(args, value) {
        if (!value.ok) return textBlocks([`纠正失败：${value.error || '未知错误'}`])
        const label = value.kind === 'habit' ? '习惯' : '偏好'
        if (value.duplicate) return textBlocks([`已存在完全相同的记录（幂等跳过）：${args.key}`])
        if (args.action === 'delete') {
          return textBlocks([value.idempotent
            ? `该${label}本就无效，无需删除：${args.key || args.id || ''}`
            : `已删除${label} "${args.key || args.id}"（当前有效 ${value.count} 条）`])
        }
        return textBlocks([`已记录${label} "${args.key}" → ${String(args.value ?? '').slice(0, 120)}（当前有效 ${value.count} 条）`])
      }
    },
    async execute(args) {
      // F1（t8）：只给 id 也要能纠正/删除。模型从检索命中行只拿得到 `[habit-xxx]` / `[pref-xxx]`，
      // 没有 key —— 这里先按 id 反查真实 kind/key 再交给库层（库层 router.js:408-413 也会按 id 反查 kind，
      // 与之对齐是为了 noteRaw 指纹与落盘 raw 行的 kind/key 正确，避免 set 写出空键行）。
      const known = args.key ? null : findDerivedById(getRoot(), args.id)
      const kind = args.kind === 'habit' || args.kind === 'pref' ? args.kind : (known ? habitOf(known) : 'pref')
      const entry = {
        at: nowIso(),
        action: args.action === 'delete' ? 'delete' : 'set',
        kind,
        key: clean(args.key || known?.key || '', 120),
        value: clean(args.value || '', 600)
      }
      // key 与 id 都缺才是真的没目标；只给 id 时走库层的 id 反查路径（此前这里误挡，静默纠错失效）
      if (!entry.key && !args.id) return { ok: false, error: 'key 必填' }
      // ISSUE-4：以 raw 指纹去重（启动时从文件重建，重启后仍正确）。
      // 只对「按 key 追加新值」有意义：只给 id 的操作必须落库层，否则二次删除会报 duplicate 而不是 idempotent。
      if (entry.key && state?.hasRaw?.(entry)) return { ok: true, kind, duplicate: true, count: readJsonl(runtimePaths(getRoot()).preferencesFile).length }
      const result = correctPreference(getRoot(), { ...args, kind, key: entry.key || args.key || '' })
      if (result.ok) state?.noteRaw?.({ ...entry, triggers: args.triggers, tags: args.tags, scope: args.scope, pinned: args.pinned })
      return result
    }
  }))

  register(defineTool({
    name: 'memory_rebuild',
    description: '从 archive/manifest.jsonl 重建派生索引（index/episodes.jsonl、triggers.tsv、能力索引）与偏好派生表。重放已归档会话（补提取能力）用 replay=true，可传 sessions 限定。硬删除派生数据用 hard=true。',
    parameters: {
      hard: { type: 'boolean', description: '先清空派生投影再重建（manifest 与 raw 真相保留）' },
      replay: { type: 'boolean', description: '重放已归档会话（补提取能力脚本；幂等，不升版）' },
      sessions: { type: 'array', items: { type: 'string' }, description: 'replay 时限定会话 id（缺省全部 manifest）' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          episodes: { type: 'number' },
          triggers: { type: 'number' },
          preferences: { type: 'number' },
          note: { type: 'string' },
          replayed: { type: 'number' },
          capabilities: { type: 'number' },
          bumped: { type: 'number' },
          skipped: { type: 'number' },
          knowledge: { type: 'number' },
          indexesRefreshed: { type: 'boolean' },
          triggersRows: { type: 'number' },
          stale: { type: 'boolean' }
        }
      },
      render(args, value) {
        return textBlocks([
          `重建完成：episodes=${value.episodes}, triggers=${value.triggers}, preferences=${value.preferences}`,
          `领域知识索引：${value.knowledge || 0} 条`,
          (value.replayed || value.capabilities) ? `能力重放：replayed=${value.replayed || 0}, capabilities=${value.capabilities || 0}, bumped=${value.bumped || 0}, skipped=${value.skipped || 0}` : '',
          value.note ? `说明：${value.note}` : ''
        ].filter(Boolean))
      }
    },
    async execute(args) {
      try {
        const p = runtimePaths(getRoot())
        const prefs = derivePreferences(p.preferencesRawFile)
        writeJsonlAtomic(p.preferencesFile, prefs)
        const result = rebuildFromManifest(getRoot(), { hard: args.hard === true })
        // E18c：统一走 syncIndexes（派生偏好 → trigger 倒排 → 能力索引 → 知识索引）
        const idx = syncIndexes(getRoot(), 'memory_rebuild')
        const knRows = loadKnowledgeIndex(getRoot())
        let replay = null
        if (args.replay === true) {
          replay = await replaySessions(getRoot(), Array.isArray(args.sessions) ? args.sessions : [], { sessionQuery: deps.sessionQuery, logger })
        }
      logger?.info?.(`[dsh-memory-spark] rebuild: ${result.episodes} episodes, ${prefs.length} prefs`)
        // 05-VERIFY D1：note 必须是 string —— 原来的 `|| undefined` 会让返回对象带 undefined 值，
        // 宿主(output.schema 严格校验)报 "value is not lossless JSON"，工具在 manifest 非空时必坏。
        return {
          ok: true, episodes: result.episodes, triggers: idx.triggersRows, preferences: prefs.length, note: result.note || '',
          replayed: replay ? replay.replayed : 0,
          capabilities: replay ? replay.capabilities : 0,
          bumped: replay ? replay.bumped : 0,
          skipped: replay ? replay.skipped : 0,
          knowledge: knRows.length,
          indexesRefreshed: idx.ok === true, triggersRows: idx.triggersRows, stale: idx.ok !== true
        }
      } catch (err) {
        return { ok: false, episodes: 0, triggers: 0, preferences: 0, note: String(err?.message || err), replayed: 0, capabilities: 0, bumped: 0, skipped: 0 }
      }
    }
  }))

  // ── v5：本地语义检索（可选，默认关）的服务工具 ───────────────────────────
  register(defineTool({
    name: 'memory_semantic_status',
    description: '查看本地语义检索（embedding）状态：是否启用、模型是否就位、运行时是否可用、向量索引条数。只读。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          model: { type: 'string' },
          modelDir: { type: 'string' },
          modelPresent: { type: 'boolean' },
          vocabPresent: { type: 'boolean' },
          runtimeInstalled: { type: 'boolean' },
          engine: { type: 'string' },
          dim: { type: 'number' },
          indexed: { type: 'number' },
          minCos: { type: 'number' },
          boost: { type: 'number' }
        }
      },
      render(args, v) {
        return textBlocks([
          `语义检索：${v.enabled ? '已启用' : '未启用（默认关）'} · 引擎=${v.engine}`,
          `模型：${v.model} ${v.modelPresent ? '✓' : '✗'} · 词表 ${v.vocabPresent ? '✓' : '✗'} · 运行时 ${v.runtimeInstalled ? '✓' : '✗'}`,
          `已索引 ${v.indexed} 条 · dim=${v.dim} · minCos=${v.minCos} · boost=${v.boost}`,
          `模型目录：${v.modelDir}`
        ])
      }
    },
    async execute() {
      const root = getRoot()
      const semCfg = { ...semanticConfig(cfg), ...resolveSemanticSettings(root, cfg) }
      const st = await semanticStatus(root, semCfg)
      return {
        enabled: st.enabled === true,
        model: String(st.model || 'bge-small-zh-v1.5'),
        modelDir: String(st.modelDir || ''),
        modelPresent: st.modelPresent === true,
        vocabPresent: st.vocabPresent === true,
        runtimeInstalled: st.runtimeInstalled === true,
        engine: String(st.engine || 'unknown'),
        dim: Number(st.dim) || 0,
        indexed: Number(st.docs) || 0,
        minCos: Number(st.minCos) || 0,
        boost: Number(st.boost) || 0
      }
    }
  }))

  register(defineTool({
    name: 'memory_semantic_refresh',
    description: '刷新本地语义向量索引（只嵌入文本有变化的新条目，增量）。语义检索关闭或运行时缺失时如实返回原因，不报错。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          total: { type: 'number' },
          embedded: { type: 'number' },
          reused: { type: 'number' },
          indexed: { type: 'number' },
          dim: { type: 'number' },
          ms: { type: 'number' }
        }
      },
      render(args, v) {
        if (v.ok === false) return textBlocks([`未刷新：${v.reason || 'unknown'}`])
        return textBlocks([`语义索引已刷新：总 ${v.total} 条（新嵌入 ${v.embedded} / 复用 ${v.reused}），索引 ${v.indexed} 条，dim=${v.dim}，耗时 ${v.ms}ms`])
      }
    },
    async execute() {
      const root = getRoot()
      const semCfg = { ...semanticConfig(cfg), ...resolveSemanticSettings(root, cfg) }
      const r = await refreshAndReport(root, semCfg)
      return {
        ok: r.ok === true,
        ...(r.reason ? { reason: String(r.reason) } : {}),
        total: Number(r.total) || 0,
        embedded: Number(r.embedded) || 0,
        reused: Number(r.reused) || 0,
        indexed: Number(r.indexed) || 0,
        dim: Number(r.dim) || 0,
        ms: Number(r.ms) || 0
      }
    }
  }))

  // ── v6：说法映射（个人词表）─────────────────────────────────────────────
  register(defineTool({
    name: 'memory_alias_status',
    description: '查看「说法映射」（别名表）现状：已经给多少条记忆挂了别名、上次更新时间、还能再挖出多少候选。只读。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          updatedAt: { type: 'string' },
          docs: { type: 'number' },
          aliases: { type: 'number' },
          minSessions: { type: 'number' },
          candidates: { type: 'number' },
          recallRows: { type: 'number' },
          confirmedPairs: { type: 'number' }
        }
      },
      render(args, v) {
        if (!v.aliases) {
          return textBlocks([
            '说法映射：还没有别名（不影响检索，行为与纯词法一致）',
            `可挖的审计记录：召回 ${v.recallRows || 0} 次 · 确认对 ${v.confirmedPairs || 0} 个 · 候选 ${v.candidates || 0} 个（阈值 ${v.minSessions} 个会话）`,
            '攒够就用 memory_alias_mine 落盘。'
          ])
        }
        return textBlocks([
          `说法映射：${v.docs} 条记忆 · ${v.aliases} 个别名 · 更新于 ${v.updatedAt || '未知'}`,
          `文件：${v.path}`,
          `待挖候选（阈值 ${v.minSessions} 个会话）：${v.candidates || 0} 个`
        ])
      }
    },
    async execute() {
      const root = getRoot()
      const st = aliasStatus(root)
      const mined = mineAliases(root)
      return {
        ok: true,
        path: String(st.path),
        ...(st.updatedAt ? { updatedAt: String(st.updatedAt) } : {}),
        docs: Number(st.docs) || 0,
        aliases: Number(st.aliases) || 0,
        minSessions: Number(mined.stats?.minSessions ?? ALIAS_DEFAULTS.minSessions),
        candidates: Number(mined.stats?.previewCandidates) || 0,
        recallRows: Number(mined.stats?.recallRows) || 0,
        confirmedPairs: Number(mined.stats?.confirmedPairs) || 0
      }
    }
  }))

  register(defineTool({
    name: 'memory_alias_mine',
    description: '从审计日志挖「说法映射」：同一会话里被召回又被真的读开＝确认相关，query 里那些记忆自己没有的说法就成了别名。dryRun=true 只回报候选，不落盘。',
    parameters: {
      dryRun: { type: 'boolean', description: '只预演不落盘（默认 true）' },
      minSessions: { type: 'number', description: `同一说法至少被几个会话确认才算数（默认 ${ALIAS_DEFAULTS.minSessions}）` }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          dryRun: { type: 'boolean' },
          docs: { type: 'number' },
          aliases: { type: 'number' },
          confirmedPairs: { type: 'number' },
          recallRows: { type: 'number' },
          minSessions: { type: 'number' },
          samples: { type: 'array' }
        }
      },
      render(args, v) {
        if (!v.aliases) {
          return textBlocks([
            `没挖到可用的说法（召回 ${v.recallRows} 次 / 确认对 ${v.confirmedPairs} 个 / 阈值 ${v.minSessions} 个会话）`,
            '继续用一段时间，积累更多「召回→读开」记录后再跑。'
          ])
        }
        const head = v.dryRun
          ? `预演：将给 ${v.docs} 条记忆挂 ${v.aliases} 个别名（未落盘）`
          : `已落盘：${v.docs} 条记忆 · ${v.aliases} 个别名`
        return textBlocks([head, ...v.samples])
      }
    },
    async execute(args) {
      const root = getRoot()
      const dryRun = args?.dryRun !== false
      const minSessions = Number.isFinite(Number(args?.minSessions)) ? Math.max(1, Math.floor(Number(args.minSessions))) : ALIAS_DEFAULTS.minSessions
      const mined = mineAliases(root, { minSessions })
      const docs = Object.keys(mined.docs || {})
      const aliases = docs.reduce((s, id) => s + mined.docs[id].length, 0)
      if (!dryRun && aliases) writeAliases(root, mined)
      const samples = []
      for (const id of docs.slice(0, 10)) {
        const list = mined.docs[id].slice(0, 4).map((a) => `${a.t}(${a.n})`).join('、')
        samples.push(`· ${id} ← ${list}`)
      }
      if (docs.length > 10) samples.push(`… 其余 ${docs.length - 10} 条同理`)
      return {
        ok: true,
        dryRun,
        docs: docs.length,
        aliases,
        confirmedPairs: Number(mined.stats?.confirmedPairs) || 0,
        recallRows: Number(mined.stats?.recallRows) || 0,
        minSessions,
        samples
      }
    }
  }))

  register(defineTool({
    name: 'memory_curate',
    description: '整理存量记忆：重算归档会话的标题/分类/触发词（去注入块与截断残句），给能力重命名并剔除重复能力，最后同步派生索引。幂等；dryRun=true 只回报将要做的改动。',
    parameters: {
      dryRun: { type: 'boolean', description: '只预演不落盘（默认 false）' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          dryRun: { type: 'boolean' },
          episodesTotal: { type: 'number' },
          episodesRetitled: { type: 'number' },
          episodesRetriggered: { type: 'number' },
          episodesReclassified: { type: 'number' },
          capabilitiesTotal: { type: 'number' },
          capabilitiesMerged: { type: 'number' },
          capabilitiesRenamed: { type: 'number' },
          capabilitiesRetriggered: { type: 'number' },
          preferencesTotal: { type: 'number' },
          archivesScanned: { type: 'number' },
          archivesCleaned: { type: 'number' },
          changes: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' }
        }
      },
      render(args, value) {
        const head = value.dryRun ? '预演（未落盘）' : '整理完成'
        return textBlocks([
          `${head}：会话 ${value.episodesTotal} 条（改标题 ${value.episodesRetitled}、重算触发词 ${value.episodesRetriggered}、改分类 ${value.episodesReclassified}）`,
          `能力 ${value.capabilitiesTotal} 条（合并 ${value.capabilitiesMerged}、改名 ${value.capabilitiesRenamed}、重算触发词 ${value.capabilitiesRetriggered}）；偏好 ${value.preferencesTotal} 条`,
          ...(value.archivesCleaned ? [`归档清洗：${value.archivesCleaned}/${value.archivesScanned} 份 md 剥掉注入块`] : []),
          ...(value.changes.length ? ['', '主要改动：', ...value.changes.slice(0, 12).map((c) => `- ${c}`)] : []),
          value.message ? `\n${value.message}` : ''
        ].filter(Boolean))
      }
    },
    async execute(args) {
      const dryRun = args.dryRun === true
      try {
        const report = curateStore(getRoot(), { dryRun, logger })
        return {
          ok: true,
          dryRun: report.dryRun,
          episodesTotal: report.episodes.total,
          episodesRetitled: report.episodes.retitled,
          episodesRetriggered: report.episodes.retriggered,
          episodesReclassified: report.episodes.reclassified,
          capabilitiesTotal: report.capabilities.total,
          capabilitiesMerged: report.capabilities.merged,
          capabilitiesRenamed: report.capabilities.renamed,
          capabilitiesRetriggered: report.capabilities.retriggered,
          preferencesTotal: report.preferences.total,
          archivesScanned: report.archives?.scanned ?? 0,
          archivesCleaned: report.archives?.cleaned ?? 0,
          changes: report.changes.slice(0, 40),
          message: dryRun ? '这是预演结果，未改动任何文件；确认后去掉 dryRun 再跑一次。' : '派生索引已同步。'
        }
      } catch (err) {
        return {
          ok: false, dryRun, episodesTotal: 0, episodesRetitled: 0, episodesRetriggered: 0, episodesReclassified: 0,
          capabilitiesTotal: 0, capabilitiesMerged: 0, capabilitiesRenamed: 0, capabilitiesRetriggered: 0, preferencesTotal: 0,
          archivesScanned: 0, archivesCleaned: 0,
          changes: [], message: String(err?.message || err)
        }
      }
    }
  }))

  register(defineTool({
    name: 'memory_update_log',
    description: '记忆插件的更新日志：append 记录一次对插件本体的更新（改了什么/怎么改的・试过哪些路径/效果如何/能不能行/教训）；list 查阅历史更新（最新在前，可按关键词过滤）。目的：后续优化前先查它，知道哪些路走通过、哪些是死胡同，少走弯路。',
    parameters: {
      action: { type: 'string', enum: ['append', 'list'], description: 'append=记一条更新；list=查阅（缺省 list）' },
      title: { type: 'string', description: 'append 必填：一句话标题（这次更新做了什么）' },
      version: { type: 'string', description: '版本/轮次标记，如 v7.1' },
      kind: { type: 'string', description: '类别：code / config / data / model / docs / other' },
      date: { type: 'string', description: '更新时间（缺省当前时间，ISO）' },
      changed: { type: 'array', items: { type: 'string' }, description: '改了什么（逐条）' },
      method: { type: 'string', description: '怎么做的 / 试过哪些更新路径（含失败路径与先后顺序）' },
      effect: { type: 'string', description: '效果（前后指标、实测结果）' },
      verdict: { type: 'string', enum: ['可行', '部分可行', '不可行', '待观察'], description: '这条路行不行' },
      lesson: { type: 'string', description: '教训：一句话让下次少走弯路' },
      files: { type: 'array', items: { type: 'string' }, description: '涉及的文件/路径' },
      evidence: { type: 'array', items: { type: 'string' }, description: '证据：文档/基准/命令' },
      query: { type: 'string', description: 'list 过滤词（匹配整条记录任意字段）' },
      limit: { type: 'number', description: 'list 返回上限（缺省 10）' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          total: { type: 'number' },
          entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
          message: { type: 'string' }
        }
      },
      render(args, value) {
        if (!value.ok) return textBlocks([`更新日志操作失败：${value.message || ''}`])
        if (value.action === 'append') return textBlocks([`已记入更新日志（共 ${value.total} 条）：`, renderUpdate(value.entries[0])])
        if (!value.entries?.length) return textBlocks([`更新日志共 ${value.total ?? 0} 条命中；暂无记录。`])
        return textBlocks([`更新日志：命中 ${value.total} 条（显示最新 ${value.entries.length} 条）`, '', ...value.entries.map(renderUpdate)])
      }
    },
    async execute(args = {}) {
      const root = getRoot()
      const action = args.action === 'append' ? 'append' : 'list'
      try {
        if (action === 'append') {
          const { entry, total } = appendUpdate(root, args)
          return { ok: true, action, total, entries: [entry], message: '' }
        }
        const r = loadUpdates(root, { limit: args.limit ?? 10, query: args.query || '' })
        return { ok: true, action, total: r.total, entries: r.entries, message: '' }
      } catch (err) {
        return { ok: false, action, total: 0, entries: [], message: String(err?.message || err) }
      }
    }
  }))

  register(defineTool({
    name: 'memory_capability',
    description: '登记/查询可复用能力（脚本包 + 用法）。upsert 存脚本与触发词（name 必须是可读的任务名）；rename 改名；inspect 看详情与脚本；list 浏览；delete 删除（需 confirm）。',
    parameters: {
      action: { type: 'string', enum: ['upsert', 'inspect', 'list', 'delete', 'rename'] },
      id: { type: 'string', description: '能力 id（cap-*）' },
      name: { type: 'string', description: '技能名称：可读的中文任务名，「动作+对象」(4–24字，如「生成公司新闻稿Word文档」)，禁止整句请求/路径/「测试」「生成文档」这类泛化词。upsert 必填；rename 时为新名称；inspect 可替代 id' },
      description: { type: 'string', description: '一句话说明' },
      triggers: { type: 'array', items: { type: 'string' }, description: '触发词（缺省从名称/描述抽取）' },
      scripts: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', description: '文件名（含扩展名）' },
            content: { type: 'string', description: '脚本全文' }
          },
        },
        description: '脚本列表（upsert）'
      },
      howToUse: { type: 'string', description: '使用方法（命令/参数/前提）' },
      tags: { type: 'array', items: { type: 'string' }, description: '技能分类标签（建议词表：文档处理/数据与表格/检索与调研/代码与开发/系统与环境/金融与量化/设计与图表/记忆与知识/流程与协作/通讯与集成/自动化与定时；也可自定）' },
      whenToUse: { type: 'string', description: '何时用这条技能（一句话，≤200字）' },
      preconditions: { type: 'string', description: '前置条件（环境/权限/输入要求，≤300字）' },
      replaceScripts: { type: 'boolean', description: '是否用本次脚本替换旧集合（默认 true）' },
      query: { type: 'string', description: 'list 过滤词' },
      limit: { type: 'number', description: 'list 返回上限（1-50，默认 20）' },
      script: { type: 'string', description: 'inspect 时直接读取某脚本内容' },
      confirm: { type: 'boolean', description: 'delete 必填 true' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          version: { type: 'number' },
          message: { type: 'string' },
          capabilities: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                version: { type: 'number' },
                description: { type: 'string' },
                scripts: { type: 'number' },
                triggers: { type: 'array', items: { type: 'string' } },
                tags: { type: 'array', items: { type: 'string' } },
                whenToUse: { type: 'string' },
                preconditions: { type: 'string' }
              }
            }
          },
          howToUse: { type: 'string' },
          scriptName: { type: 'string' },
          scriptContent: { type: 'string' },
          indexesRefreshed: { type: 'boolean' },
          triggersRows: { type: 'number' },
          stale: { type: 'boolean' }
        }
      },
      render(args, value) {
        if (!value.ok) return textBlocks([`能力操作失败：${value.message || '未知错误'}`])
        if (args.action === 'list') {
          const lines = [`能力 ${value.capabilities.length} 项：`]
          for (const c of value.capabilities) lines.push(`- [${c.id}] ${c.name} v${c.version}${(c.tags || []).length ? ` #${c.tags.join('/')}` : ''} · ${c.scripts} 脚本 · ${c.description}${c.whenToUse ? ` · 何时用：${c.whenToUse}` : ''}`)
          return textBlocks(lines)
        }
        if (args.action === 'inspect') {
          const lines = [`# ${value.id}（v${value.version}）`, '', value.howToUse || '', '']
          if (value.scriptName) lines.push(`## ${value.scriptName}`, '```', value.scriptContent, '```')
          return textBlocks(lines)
        }
        return textBlocks([value.message || `已处理 ${value.id}`])
      }
    },
    async execute(args) {
      const rootNow = getRoot()
      const action = String(args.action || 'list')
      if (action === 'list') {
        const q = String(args.query || '').toLowerCase()
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 20
        const caps = loadCapabilities(rootNow)
          .filter((c) => !q || `${c.id} ${c.name} ${c.description || ''} ${(c.triggers || []).join(' ')} ${(c.tags || []).join(' ')} ${c.whenToUse || ''}`.toLowerCase().includes(q))
          .slice(0, limit)
          .map((c) => ({ id: String(c.id), name: String(c.name || ''), version: Number(c.version) || 1, description: String(c.description || ''), scripts: (c.scripts || []).length, triggers: (c.triggers || []).map(String).slice(0, 12), tags: (c.tags || []).map(String).slice(0, 12), whenToUse: String(c.whenToUse || ''), preconditions: String(c.preconditions || '') }))
        return { ok: true, id: '', version: 0, message: '', capabilities: caps, howToUse: '', scriptName: '', scriptContent: '' }
      }
      if (action === 'inspect') {
        const found = loadCapabilities(rootNow).find((c) => (args.id && c.id === args.id) || (args.name && c.name === args.name))
        const id = found ? found.id : String(args.id || '')
        const latest = id ? readLatestComplete(rootNow, id) : null
        if (!latest) return { ok: false, id, version: 0, message: `未找到能力：${args.id || args.name || ''}`, capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
        let scriptName = ''
        let scriptContent = ''
        if (args.script) {
          const s = readScript(rootNow, id, String(args.script))
          if (!s.ok) return { ok: false, id, version: latest.version, message: s.message, capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
          scriptName = String(s.name)
          scriptContent = String(s.content)
        }
        return {
          ok: true, id, version: latest.version, message: '',
          capabilities: [], howToUse: `${latest.record.whenToUse ? `何时用：${latest.record.whenToUse}\n` : ''}${latest.record.preconditions ? `前提：${latest.record.preconditions}\n` : ''}${String(latest.record.howToUse || '')}${(latest.record.tags || []).length ? `\n标签：${latest.record.tags.join('、')}` : ''}`, scriptName, scriptContent
        }
      }
      if (action === 'delete') {
        const id = String(args.id || '')
        if (!id) return { ok: false, id: '', version: 0, message: 'id 必填', capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
        if (args.confirm !== true) return { ok: false, id, version: 0, message: '删除需 confirm=true（E_CONFIRM_REQUIRED）', capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
        const res = deleteCapability(rootNow, id)
        if (!res.ok) return { ok: false, id, version: 0, message: String(res.message || '删除失败'), capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
        // E18c：删能力后必须刷 triggers.tsv，否则倒排残留该 cap 的 trigger 行
        const idx = syncIndexes(rootNow, 'memory_capability_delete')
        return {
          ok: true, id, version: 0, message: `已删除 ${id}`, capabilities: [], howToUse: '', scriptName: '', scriptContent: '',
          indexesRefreshed: idx.ok === true, triggersRows: idx.triggersRows, stale: false
        }
      }

      if (action === 'rename') {
        const id = String(args.id || '')
        const res = renameCapability(rootNow, id, String(args.name || ''), { logger })
        if (!res.ok) return { ok: false, id, version: 0, message: `${res.code || 'E_RENAME_FAILED'}: ${res.message || '改名失败'}`, capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
        const idx = syncIndexes(rootNow, 'memory_capability_rename')
        return {
          ok: true, id: String(res.id), version: Number(res.version) || 1,
          message: `技能已改名为「${res.name}」${res.id !== id ? `（id ${id} → ${res.id}）` : ''}`,
          capabilities: [], howToUse: '', scriptName: '', scriptContent: '',
          indexesRefreshed: idx.ok === true, triggersRows: idx.triggersRows, stale: false
        }
      }

      // upsert
      const name = String(args.name || '').trim()
      if (!name) return { ok: false, id: '', version: 0, message: 'name 必填', capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
      const nameCheck = validateCapabilityName(name)
      if (!nameCheck.ok) {
        return { ok: false, id: '', version: 0, message: `技能名称不可读：${nameCheck.reason}。请用「动作+对象」的可读任务名（4–24字，如「生成公司新闻稿Word文档」）`, capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
      }
      const provided = Array.isArray(args.scripts) ? args.scripts : []
      if (!provided.length && args.replaceScripts !== false) {
        return { ok: false, id: '', version: 0, message: 'scripts 为空（E_NO_SCRIPTS）', capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
      }
      // A5–A7 护栏复用：把脚本当作 write 工具调用过一遍提取器（白名单/大小/重名/密钥脱敏）
      const synthetic = provided.map((s) => ({
        type: 'tool/call',
        data: { name: 'write', arguments: JSON.stringify({ file_path: String(s.name || ''), content: String(s.content || '') }) }
      }))
      const extracted = extractFromEvents(synthetic, { sessionId: `upsert-${Date.now()}` })
      let scripts = extracted.scripts
      if (args.replaceScripts === false) {
        const prev = args.id ? readLatestComplete(rootNow, String(args.id)) : null
        if (prev) {
          for (const entry of prev.record.scripts || []) {
            if (scripts.some((s) => s.name === entry.name)) continue
            const s = readScript(rootNow, prev.record.id, entry.name)
            if (s.ok) scripts.push({ name: s.name, content: s.content, bytes: Buffer.byteLength(s.content), sha256: s.sha256, redacted: s.redacted, origin: { path: s.name } })
          }
        }
      }
      if (!scripts.length) {
        return { ok: false, id: '', version: 0, message: `没有可用脚本（被拒：${extracted.skipped.map((s) => s.reason).join(',') || '空'}）`, capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
      }
      const result = writeCapabilityVersion(rootNow, {
        id: args.id ? String(args.id) : '',
        name,
        description: String(args.description || ''),
        triggers: Array.isArray(args.triggers) ? args.triggers.map(String) : [],
        howToUse: String(args.howToUse || ''),
        scripts,
        // 2026-12-20 再次分类：三个字段都可缺省；给 id 且未给时沿用上一版的值，避免改脚本把分类抹掉
        ...(args.tags !== undefined ? { tags: args.tags } : (args.id ? { tags: readLatestComplete(rootNow, String(args.id))?.record?.tags || [] } : {})),
        ...(args.whenToUse !== undefined ? { whenToUse: String(args.whenToUse) } : (args.id ? { whenToUse: readLatestComplete(rootNow, String(args.id))?.record?.whenToUse || '' } : {})),
        ...(args.preconditions !== undefined ? { preconditions: String(args.preconditions) } : (args.id ? { preconditions: readLatestComplete(rootNow, String(args.id))?.record?.preconditions || '' } : {})),
        confidence: 'explicit',
        sourceSessions: [],
        patches: extracted.patches || [],
        forceVersion: true,
        generator: { kind: 'explicit', at: nowIso() }
      }, { logger, reason: 'explicit' })
      if (!result.ok) {
        return { ok: false, id: String(args.id || ''), version: 0, message: `${result.code}: ${result.message}`, capabilities: [], howToUse: '', scriptName: '', scriptContent: '' }
      }
      const idx = syncIndexes(rootNow, 'memory_capability_upsert')
      return {
        ok: true, id: String(result.id), version: Number(result.version) || 1,
        message: `已登记能力 ${name} v${result.version}（${scripts.length} 脚本，跳过 ${extracted.skipped.length}）`,
        capabilities: [], howToUse: '', scriptName: '', scriptContent: '',
        indexesRefreshed: idx.ok === true, triggersRows: idx.triggersRows, stale: false
      }
    }
  }))

  // v3 §7：领域知识（方法 + 参数权重 + 复盘闭环）
  const knEmpty = (extra = {}) => ({
    ok: false, id: '', version: 0, message: '', openReviews: 0, weightSummary: '', knowledge: [],
    ...extra
  })
  // -------------------------------------------------------------------------
  // 领域知识工具面（t38 / D-08：以 spec §7 为基线；旧 action 名保留为别名转发）
  // -------------------------------------------------------------------------
  const knAttribution = {
    type: 'array',
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        key: { type: 'string' },
        sign: { type: 'number', enum: [-1, 1], description: '方向：1 沿用参数方向；-1 反向使用（调权方向随之取反）' },
        share: { type: 'number' },
        note: { type: 'string', description: '可选说明' }
      }
    },
    description: '归因（参数 key + 方向 sign + 份额 share）'
  }
  const knCloseParams = {
    id: { type: 'string', description: '知识 id（kn-*）' },
    outcome: { type: 'string', enum: ['pending', 'settled', 'void', 'degraded'], description: 'pending=写 checkpoint；settled=结算升版；void/degraded=核销不升版' },
    sessionId: { type: 'string', description: '会话 id（缺省空）' },
    predicted: { type: 'string', description: '预测值（pending 必填；settled 可省略取最近 checkpoint）' },
    actual: { type: 'string', description: '实际值（settled/degraded 必填）' },
    metric: { type: 'string', description: '度量（direction/mae/custom，默认 direction）' },
    error: { type: 'number', description: 'metric=custom 时的误差（∈[-1,1]）' },
    attribution: knAttribution,
    reflection: { type: 'string', description: '复盘结论（settled 必填，≤1500）' },
    nextPrompt: { type: 'string', description: '下次改善（≤800，追加到 promptSnippet 的 ## 下次改善）' },
    note: { type: 'string', description: '备注（可选）' },
    force: { type: 'boolean', description: '跳过单日配额/变化上限（需配 reason）' },
    reason: { type: 'string', description: 'force 时的理由' }
  }

  const knProjection = (r) => ({
    id: String(r.id), title: String(r.title || ''), domain: String(r.domain || ''),
    problemClass: String(r.problemClass || ''), version: Number(r.version) || 1,
    status: String(r.status || 'active'), openReviews: Number(r.openReviews) || 0,
    weightSummary: String(r.weightSummary || ''), summary: String(r.summary || '')
  })

  async function runKnClose(args) {
    const rootNow = getRoot()
    if (!args.id) return knEmpty({ message: 'id 必填' })
    const res = closeKnowledge(rootNow, {
      id: String(args.id), outcome: String(args.outcome || 'pending'), sessionId: args.sessionId ? String(args.sessionId) : '',
      predicted: args.predicted, actual: args.actual, metric: args.metric, error: args.error,
      attribution: Array.isArray(args.attribution) ? args.attribution : [],
      reflection: args.reflection, nextPrompt: args.nextPrompt, note: args.note,
      force: args.force === true, reason: args.reason
    })
    if (!res.ok) return knEmpty({ id: String(args.id), outcome: String(args.outcome || ''), message: `${res.error}: ${res.message || ''}` })
    const suffix = res.outcome === 'settled'
      ? `（误差 ${res.error ?? '—'}，v${res.versionBefore ?? ''}→v${res.version}）`
      : res.outcome === 'pending' ? `（待复盘 ${res.openReviews}）` : '（已核销，不升版）'
    return knEmpty({
      ok: true, id: String(args.id), version: Number(res.version) || 0, outcome: String(res.outcome || ''),
      openReviews: Number(res.openReviews) || 0,
      idempotent: res.idempotent === true,
      weightsBefore: res.weightsBefore || undefined, weightsAfter: res.weightsAfter || undefined,
      delta: res.delta || undefined,
      message: `${res.idempotent ? '幂等命中：' : ''}${res.outcome === 'settled' ? '已结算' : res.outcome === 'pending' ? '已记录未结算预测' : '已核销'} ${args.id} ${suffix}`
    })
  }

  async function runKnRollback(args) {
    const rootNow = getRoot()
    if (!args.id) return knEmpty({ message: 'id 必填' })
    const res = rollbackKnowledge(rootNow, { id: String(args.id), toVersion: Number(args.toVersion) || 0, reason: String(args.reason || args.reflection || 'rollback') })
    return res.ok
      ? knEmpty({ ok: true, id: String(args.id), version: Number(res.version) || 0, message: `已回滚 ${args.id} → v${res.version}（基于 v${res.basedOn}）` })
      : knEmpty({ id: String(args.id), message: `${res.error}: ${res.message || ''}` })
  }

  async function runKnInspect(args) {
    const rootNow = getRoot()
    const id = String(args.id || '')
    if (!id) return knEmpty({ message: 'inspect 需要 id' })
    const version = Number.isInteger(Number(args.version)) && Number(args.version) > 0 ? Number(args.version) : null
    const res = readKnowledge(rootNow, id, version)
    if (!res.ok) return knEmpty({ id, message: `${res.error}: ${res.message || ''}` })
    const rec = res.knowledge
    return knEmpty({
      ok: true, id: String(rec.id), version: Number(rec.version) || 1,
      knowledge: [knProjection({ ...rec, weightSummary: weightSummary(rec), openReviews: rec.stats?.openReviews })],
      detail: {
        title: rec.title, intent: rec.intent, method: rec.method, promptSnippet: rec.promptSnippet,
        parameters: rec.parameters, reviews: (rec.reviews || []).slice(-5), status: rec.status
      },
      message: `知识 ${rec.domain}/${rec.problemClass} v${rec.version}（${(rec.parameters || []).length} 参数）`
    })
  }

  const knTool = (spec) => register(defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' }, id: { type: 'string' }, version: { type: 'number' },
          outcome: { type: 'string' }, message: { type: 'string' }, openReviews: { type: 'number' },
          idempotent: { type: 'boolean' },
          weightsBefore: { type: 'object', additionalProperties: true },
          weightsAfter: { type: 'object', additionalProperties: true },
          delta: { type: 'object', additionalProperties: true },
          // D-10（t26/attempt2）：knEmpty 的输出恒带这两个字段，schema 必须显式声明，
          // 否则宿主严格校验（K8）会判 invalid output。数组元素用 additionalProperties:true（t38 类型坑）。
          weightSummary: { type: 'string' },
          knowledge: { type: 'array', items: { type: 'object', additionalProperties: true } }
        }
      },
      render(args, value) {
        if (!value.ok) return textBlocks([`知识操作失败：${value.message || '未知错误'}`])
        return textBlocks([value.message || `已处理 ${value.id}`])
      }
    },
    async execute(args) { return spec.execute(args) }
  }))

  // spec §7.2 / §7.3：独立工具（新口径；字面 name 便于工具面契约断言）
  knTool({
    name: 'memory_knowledge_close',
    description: '知识复盘结算：checkpoint（pending）/ 结算（settled，自动调权）/ 核销（void|degraded，不升版）。',
    parameters: knCloseParams,
    execute: (args) => runKnClose(args)
  })
  knTool({
    name: 'memory_knowledge_rollback',
    description: '把知识条目回滚到旧版本（基于 versions/vN.json 写入新版本）。',
    parameters: {
      id: { type: 'string', description: '知识 id（kn-*）' },
      toVersion: { type: 'number', description: '回滚目标版本' },
      reason: { type: 'string', description: '回滚理由（必填）' }
    },
    execute: (args) => runKnRollback(args)
  })

  register(defineTool({
    name: 'memory_knowledge',
    description: '登记/查询/关联领域知识（方法 + 参数权重 + 未结算预测）。upsert 创建或人工改；inspect 看详情；list 浏览（含待确认草案）；confirm/reject 处理自动抽取草案；link 关联情节；delete 删除；close/rollback 为 memory_knowledge_close / memory_knowledge_rollback 的等价别名；retry-extract 对任意会话立即重跑一次自动知识抽取（未归档、已归档、已删除进回收站均可；来源依次取已有情节 / 活会话原文 / 回收站原文；不受每日预算限制，忽略旧的失败标记，同一输入重跑幂等）。',
    parameters: {
      action: { type: 'string', enum: ['upsert', 'inspect', 'list', 'confirm', 'reject', 'close', 'rollback', 'link', 'delete', 'retry-extract'], description: '动作（close/rollback 与独立工具等价；confirm/reject 处理 draft；retry-extract 对 sessionId 指定的会话重跑自动抽取，不要求已归档）' },
      version: { type: 'number', description: 'inspect 时可读历史版本（vN）' },
      id: { type: 'string', description: '知识 id（kn-*；upsert 可省略 = 新建）' },
      domain: { type: 'string', description: '领域（如 金融）' },
      domainAliases: { type: 'array', items: { type: 'string' }, description: '领域别名（命中即召回，如 股市、大盘）' },
      problemClass: { type: 'string', description: '问题类（如 股指方向预测）' },
      problemClassAliases: { type: 'array', items: { type: 'string' }, description: '问题类别名（如 复盘）' },
      title: { type: 'string', description: '标题' },
      intent: { type: 'string', description: '意图（一句话）' },
      triggers: { type: 'array', items: { type: 'string' }, description: '触发词' },
      claimType: { type: 'string', enum: KNOWLEDGE_CLAIM_TYPES.slice(), description: '主张类型：method=方法 / fact=事实 / parameter=参数口径 / prediction=预测（待验证） / heuristic=经验法则 / other=其他' },
      tags: { type: 'array', items: { type: 'string' }, description: '主题标签（≤8 条，如「走势分析」「复盘」；可缺省）' },
      method: {
        type: 'object', additionalProperties: false,
        properties: {
          summary: { type: 'string' },
          steps: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { action: { type: 'string' }, tool: { type: 'string' } } } },
          whenToUse: { type: 'string' },
          counterExamples: { type: 'array', items: { type: 'string' } },
          assumptions: { type: 'array', items: { type: 'string' }, description: '成立前提（≤6 条，如「仅在 X 条件下成立」）' }
        },
        description: '方法（摘要/步骤/适用/反例/成立前提）'
      },
      parameters: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            key: { type: 'string' }, label: { type: 'string' },
            direction: { type: 'string', enum: ['up', 'down', 'both'] },
            weight: { type: 'number' }, min: { type: 'number' }, max: { type: 'number' }, step: { type: 'number' }
          }
        },
        description: '参数权重（weight 为权重，Σ=1；direction 上行/下行）'
      },
      normalized: { type: 'boolean', description: 'weight 是否为归一化权重（默认 true）' },
      adjustRules: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '调整规则' },
      promptSnippet: { type: 'string', description: '一句话提示（注入时展示）' },
      evidence: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '证据（sessionId/kind）' },
      outcome: { type: 'string', enum: ['pending', 'settled', 'void', 'degraded'], description: 'close 时的结局' },
      sessionId: { type: 'string', description: 'close 时的会话 id；retry-extract 时必填，指定要重抽的会话（未归档 / 已归档 / 已删除均可，凭原文或已有情节抽取）' },
      predicted: { type: 'string', description: '预测值（如 +0.6%）' },
      actual: { type: 'string', description: '实际值（settled 必填）' },
      metric: { type: 'string', description: '度量（direction/percent/…，默认 direction）' },
      error: { type: 'number', description: '显式误差（覆盖自动计算）' },
      // spec §7.2：close 的归因可带 sign（-1|1）表达方向；与 memory_knowledge_close 的 attribution 同 schema
      attribution: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            key: { type: 'string' },
            sign: { type: 'number', enum: [-1, 1], description: '方向：1 沿用参数方向；-1 反向使用' },
            share: { type: 'number' },
            note: { type: 'string', description: '可选说明' }
          }
        },
        description: '归因（参数 key + 方向 sign + 份额 share）'
      },
      reflection: { type: 'string', description: '复盘结论（一句话）' },
      nextPrompt: { type: 'string', description: '下次改善（≤800）' },
      note: { type: 'string', description: '备注（可选）' },
      force: { type: 'boolean', description: '跳过单日配额/变化上限（需配 reason）' },
      reason: { type: 'string', description: 'force/rollback 的理由' },
      toVersion: { type: 'number', description: 'rollback 目标版本' },
      targetEpisodeId: { type: 'string', description: 'link 目标情节 id' },
      targetDomain: { type: 'string', description: 'link 目标领域' },
      query: { type: 'string', description: 'list 过滤词' },
      status: { type: 'string', description: 'list 状态过滤：all|active|draft（默认 all）' },
      limit: { type: 'number', description: 'list 返回上限（1-50，默认 20）' },
      confirm: { type: 'boolean', description: 'delete 必填 true' }
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          version: { type: 'number' },
          outcome: { type: 'string' },
          message: { type: 'string' },
          openReviews: { type: 'number' },
          idempotent: { type: 'boolean' },
          weightSummary: { type: 'string' },
          detail: { type: 'object', additionalProperties: true },
          knowledge: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                id: { type: 'string' }, title: { type: 'string' }, domain: { type: 'string' },
                problemClass: { type: 'string' }, version: { type: 'number' }, status: { type: 'string' },
                openReviews: { type: 'number' }, weightSummary: { type: 'string' }, summary: { type: 'string' },
                confidence: { type: 'number' }, auto: { type: 'boolean' },
                sourceEpisodeId: { type: 'string' }, rejectedAt: { type: 'string' },
                claimType: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } }
              }
            }
          }
        }
      },
      render(args, value) {
        if (!value.ok) return textBlocks([`知识操作失败：${value.message || '未知错误'}`])
        if (args.action === 'list') {
          const lines = [`领域知识 ${value.knowledge.length} 项：`]
          for (const k of value.knowledge) {
            const flags = [k.status === 'draft' ? '待确认' : '', k.auto ? 'A' : '', k.rejectedAt ? '已拒绝' : ''].filter(Boolean).join('/')
            const typeLabel = k.claimType ? claimTypeLabel(k.claimType) : ''
            const tagText = (k.tags || []).length ? ` · #${k.tags.join('/')}` : ''
            lines.push(`- [${k.id}] ${k.domain}/${k.problemClass}${typeLabel ? ` · ${typeLabel}` : ''}${tagText} v${k.version}${flags ? ` · ${flags}` : ''}${k.confidence > 0 ? ` · conf ${k.confidence}` : ''} · 待复盘 ${k.openReviews}`)
          }
          return textBlocks(lines)
        }
        const tail = value.weightSummary ? `\n权重：${value.weightSummary}（待复盘 ${value.openReviews}）` : ''
        return textBlocks([value.message || `已处理 ${value.id}${tail}`])
      }
    },
    async execute(args) {
      const rootNow = getRoot()
      const action = String(args.action || 'list')
      if (action === 'retry-extract') {
        // 显式入口：对任意会话立即重跑知识抽取（不受每日预算限制，忽略旧失败标记）。
        // 来源与归档状态解耦：未归档会话读活会话原文，已删除会话读回收站原文，已有情节 md 时沿用。
        const sid = String(args.sessionId || '').trim()
        if (!sid) return knEmpty({ message: 'retry-extract 需要 sessionId' })
        const llmSvc = ctx?.get?.('llm')
        if (!llmSvc || typeof llmSvc.stream !== 'function') return knEmpty({ message: 'retry-extract 不可用：当前上下文没有 LLM 服务' })
        const ks = resolveKnowledgeSettings(rootNow, config)
        let mk
        try {
          mk = await extractKnowledgeForSession(rootNow, sid, { ctx, settings: ks, state, logger, ignoreBudget: true, sessionQuery: ctx?.get?.('sessionQuery') })
        } catch (e) {
          return knEmpty({ message: `重抽失败：${e?.message || e}` })
        }
        const st = String(mk?.status || 'unknown')
        const created = Array.isArray(mk?.created) ? mk.created : []
        const line = `重抽 ${sid}：${st}${mk?.reason ? `（${mk.reason}）` : ''} · 新建 ${created.length} · 激活 ${(mk?.activeIds || []).length} · 草案 ${(mk?.draftIds || []).length}${(mk?.rejected || []).length ? ` · 拒绝 ${mk.rejected.length}` : ''}${(mk?.skipped || []).length ? ` · 跳过 ${mk.skipped.length}` : ''}${mk?.retried ? ` · 模型重试 ${mk.retried}` : ''}${mk?.error ? ` · 错误 ${mk.error}` : ''}`
        return knEmpty({
          ok: st === 'done' || st === 'none',
          message: line,
          detail: {
            sessionId: sid, status: st, reason: String(mk?.reason || ''),
            created, activeIds: mk?.activeIds || [], draftIds: mk?.draftIds || [],
            rejected: mk?.rejected || [], skipped: mk?.skipped || []
          }
        })
      }
      if (action === 'list') {
        const q = String(args.query || '').toLowerCase()
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 20
        const status = String(args.status || 'all')
        const rows = loadKnowledgeIndex(rootNow, { includeDraft: true })
          .filter((r) => (status === 'all' ? true : String(r.status || 'active') === status))
          .filter((r) => !q || `${r.id} ${r.title} ${r.domain} ${r.problemClass} ${(r.triggers || []).join(' ')} ${(r.tags || []).join(' ')} ${claimTypeLabel(r.claimType, r)}`.toLowerCase().includes(q))
          .filter((r) => !args.domain || String(r.domain || '').toLowerCase() === String(args.domain).toLowerCase())
          .filter((r) => !args.problemClass || String(r.problemClass || '').toLowerCase() === String(args.problemClass).toLowerCase())
          .filter((r) => !args.claimType || String(r.claimType || '') === (normalizeClaimType(args.claimType) || String(args.claimType)))
          .filter((r) => !args.tag || (r.tags || []).includes(String(args.tag).toLowerCase()))
          .slice(0, limit)
          .map((r) => ({
            id: String(r.id), title: String(r.title || ''), domain: String(r.domain || ''),
            problemClass: String(r.problemClass || ''), version: Number(r.version) || 1,
            status: String(r.status || 'active'), openReviews: Number(r.openReviews) || 0,
            weightSummary: String(r.weightSummary || ''), summary: String(r.summary || ''),
            confidence: Number(r.confidence) || 0,
            auto: r.auto === true,
            sourceEpisodeId: String(r.sourceEpisodeId || ''),
            rejectedAt: String(r.rejectedAt || ''),
            claimType: String(r.claimType || ''),
            tags: (r.tags || []).map(String).slice(0, 12)
          }))
        return knEmpty({ ok: true, knowledge: rows })
      }
      if (action === 'confirm') {
        const r = confirmKnowledge(rootNow, { id: String(args.id || ''), confirmedBy: 'agent', reason: String(args.reason || 'agent-confirm') })
        if (!r.ok) return knEmpty({ ok: false, message: r.message })
        return knEmpty({ ok: true, id: r.id, version: r.version, message: `已确认草案 → active（v${r.version}）` })
      }
      if (action === 'reject') {
        const r = rejectKnowledgeDraft(rootNow, { id: String(args.id || ''), reason: String(args.reason || 'agent-reject') })
        if (!r.ok) return knEmpty({ ok: false, message: r.message })
        return knEmpty({ ok: true, id: r.id, version: r.version, message: `已拒绝草案（保留 draft，不注入）` })
      }
      if (action === 'close') {
        return runKnClose(args) // 别名转发：与 memory_knowledge_close 语义逐项等价
      }
      if (action === 'rollback') {
        return runKnRollback(args) // 别名转发：与 memory_knowledge_rollback 语义逐项等价
      }
      if (action === 'inspect') {
        return runKnInspect(args)
      }
      if (action === 'link') {
        if (!args.id || !args.targetEpisodeId) return knEmpty({ message: 'id 与 targetEpisodeId 必填' })
        const res = linkKnowledge(rootNow, { id: String(args.id), targetEpisodeId: String(args.targetEpisodeId), targetDomain: String(args.targetDomain || ''), note: String(args.reflection || '') })
        return res.ok
          ? knEmpty({ ok: true, id: String(args.id), message: `已关联 ${args.id} → ${args.targetEpisodeId}` })
          : knEmpty({ id: String(args.id), message: `${res.error}: ${res.message || ''}` })
      }
      if (action === 'delete') {
        if (!args.id) return knEmpty({ message: 'id 必填' })
        if (args.confirm !== true) return knEmpty({ id: String(args.id), message: '删除需 confirm=true（E_CONFIRM_REQUIRED）' })
        const res = deleteKnowledge(rootNow, { id: String(args.id), confirm: true, reason: String(args.reflection || ''), manual: true })
        return res.ok
          ? knEmpty({ ok: true, id: String(args.id), message: `已删除 ${args.id}` })
          : knEmpty({ id: String(args.id), message: `${res.error}: ${res.message || ''}` })
      }

      // upsert
      if (!args.domain || !args.problemClass) return knEmpty({ message: 'domain 与 problemClass 必填' })
      const res = upsertKnowledge(rootNow, {
        id: args.id ? String(args.id) : '',
        domain: String(args.domain), domainAliases: Array.isArray(args.domainAliases) ? args.domainAliases.map(String) : [],
        problemClass: String(args.problemClass), problemClassAliases: Array.isArray(args.problemClassAliases) ? args.problemClassAliases.map(String) : [],
        title: String(args.title || ''), intent: String(args.intent || ''),
        triggers: Array.isArray(args.triggers) ? args.triggers.map(String) : [],
        method: args.method || {}, parameters: Array.isArray(args.parameters) ? args.parameters : [],
        // 2026-12-20 再次分类：未给则不带键（回落到 prev 原值）；claimType 先归一再交给校验
        ...(args.claimType !== undefined ? { claimType: normalizeClaimType(args.claimType) || String(args.claimType) } : {}),
        ...(args.tags !== undefined ? { tags: args.tags } : {}),
        normalized: args.normalized !== false,
        adjustRules: Array.isArray(args.adjustRules) ? args.adjustRules : [],
        promptSnippet: String(args.promptSnippet || ''),
        evidence: Array.isArray(args.evidence) ? args.evidence : [],
        // 出处补链：把「这一版是在哪个会话里写的」带进知识审计行，否则事后无法追溯结论出处。
        sessionId: sessionIdOf()
      })
      if (!res.ok) return knEmpty({ id: res.id ? String(res.id) : '', message: `${res.error}: ${res.message || ''}` })
      const head = readKnowledge(rootNow, res.id)
      return knEmpty({
        ok: true, id: String(res.id), version: Number(res.version) || 1,
        openReviews: 0,
        weightSummary: head?.ok ? weightSummary(head.knowledge) : '',
        message: `已登记领域知识 ${args.domain}/${args.problemClass} v${res.version}（${(args.parameters || []).length} 参数）`
      })
    }
  }))

  return () => {
    for (const dispose of disposers.splice(0, disposers.length)) {
      try { dispose() } catch { /* ignore */ }
    }
  }
}

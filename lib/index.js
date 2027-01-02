/**
 * dsh-memory-spark 插件入口（docs/03-spec §5 / D11）。
 *
 * 接线四件事：
 *   1) 记忆区布局（ensureLayout）+ 运行时状态（MemoryState，ISSUE-4 从 raw 重建 seenRaw）
 *   2) 工具：memory_search / memory_read / memory_correct / memory_rebuild
 *   3) 开场召回：agent/pre-step（waterfall，prepend）
 *   4) 归档更新：workspace/session-archived（同步段只入内存队列，ISSUE-1）
 *
 * 失败姿态：任何依赖缺失（sessionQuery 后端未装载、systemPrompt 无 section API）都降级 + 日志，
 * 不阻断宿主；记忆层自己是派生缓存，丢了能从 session log 重建。
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_ROOT, ensureLayout, runtimePaths, readJsonl, setFsLogger } from './fs.js'
import { MemoryState } from './state.js'
import { registerRecall } from './inject.js'
import { ArchiveScheduler } from './scheduler.js'
import { digestSession, rebuildFromManifest, resolveArchiveSkipDelegation } from './archive.js'
import { registerMemoryTools } from './tools.js'
import { registerVaultTools } from './vault-tools.js'
import { cleanupPending } from './capability.js'
import { cleanupStaging, resolveRoot } from './root.js'
import { registerMemoryHttp } from './http.js'
import { isArchiveEnabled, isAutoEnabled, resolveIdleDigestSettings, resolveKnowledgeSettings, resolveTrashSettings } from './config.js'
import { rotateAuditIfNeeded } from './value-gate.js'
import { extractKnowledgeForSession, knowledgeEligibleAfterDigest } from './auto-knowledge.js'
import { searchMemories, loadEpisodes, loadPreferences, readMemory, recallConfig, withReuseSession } from './router.js'
import { DEFAULTS } from './router.js'
// t15：回收站归档（第二归档源）——读取器按路径读原始 jsonl，监听层只入队
import { resolveDshHome } from './trash-reader.js'
import { digestTrashEntry, startTrashWatcher } from './trash-watch.js'
import { repairSidebarEntries } from './sidebar-guard.js'
import { PLUGIN_NAME } from './brand.js'

export const name = PLUGIN_NAME
export const inject = ['tools']

export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关；关闭后不注册工具/钩子'),
  root: z.string().default('').description('记忆区根目录，缺省 ~/.dsh/memory'),
  recall: z.object({
    threshold: z.number().default(DEFAULTS.threshold).description('检索阈值（D8）'),
    maxPrefs: z.number().default(DEFAULTS.maxPrefs).description('最多注入偏好条数'),
    // v3.6：使用者习惯（行为倾向）注入配额——与偏好共用同一份 maxChars 预算
    maxHabits: z.number().default(DEFAULTS.maxHabits).description('最多注入使用者习惯条数'),
    habitChars: z.number().default(DEFAULTS.habitChars).description('单条习惯截断字符'),
    maxEpisodes: z.number().default(DEFAULTS.maxEpisodes).description('最多注入情节条数'),
    maxChars: z.number().default(DEFAULTS.maxChars).description('注入硬上限（字符，约 400 token）'),
    prefChars: z.number().default(DEFAULTS.prefChars).description('单条偏好截断'),
    episodeChars: z.number().default(DEFAULTS.episodeChars).description('单条情节截断'),
    // v4 ①：检索分路系数（0=关闭）
    routeRatio: z.number().default(DEFAULTS.routeRatio).description('检索分路系数：分区最高分须达到全局头名的这个比例才出场（0=关闭）'),
    // v4 ②：使用者侧写常驻摘要（规则压缩、每轮携带、原文按需）
    profileDigest: z.boolean().default(DEFAULTS.profileDigest).description('使用者侧写常驻摘要（规则压缩，每轮携带）'),
    profileDigestChars: z.number().default(DEFAULTS.profileDigestChars).description('常驻侧写摘要总字符上限（含标题）'),
    profileDigestItemChars: z.number().default(DEFAULTS.profileDigestItemChars).description('常驻侧写单条摘要字符上限'),
    profileDigestMaxItems: z.number().default(DEFAULTS.profileDigestMaxItems).description('常驻侧写最多列出的条数')
  }),
  archive: z.object({
    enabled: z.boolean().default(true).description('归档钩子开关'),
    debounceMs: z.number().default(500).description('入队后合并窗口（毫秒）'),
    // v3.2（18-spec §4）：归档价值门控 —— 低价值会话只留审计、零写入
    valueGate: z.boolean().default(true).description('归档价值门控（false = v3.1 行为）'),
    valueMinScore: z.number().default(2).description('通过阈值（0–6；0=永不 skip）'),
    valueMinUserChars: z.number().default(8).description('用户文本总字符下限（低于则 −1 分）'),
    valueMinAssistantChars: z.number().default(120).description('outcome/social 判定的助手文本门槛'),
    valueMinTurns: z.number().default(2).description('multiTurn 信号门槛'),
    valueMinToolCalls: z.number().default(1).description('tool 信号门槛'),
    valueSocialMaxChars: z.number().default(40).description('social-only 总字数上限'),
    valueGateLlm: z.boolean().default(false).description('边界样本 LLM 复核（必须用户批准才开）'),
    valueAuditPass: z.boolean().default(true).description('通过样本是否也写审计')
  }),
  // v1.5.15：LLM 精炼层（混合方案）——规则抽取为主，模型只改写摘要 / 复核技能；失败回退规则。
  distill: z.object({
    enabled: z.boolean().default(true).description('归档后用模型精炼摘要与复核技能（关=纯规则）'),
    summarize: z.boolean().default(true).description('用模型重写会话摘要（需求/做法/结论/事实）'),
    skills: z.boolean().default(true).description('用模型判定技能并命名/改写描述'),
    model: z.string().default('').description('"provider/model" 覆盖；空=用 agentDefaultModel'),
    timeoutMs: z.number().default(60000).description('单次模型调用超时（毫秒）'),
    maxTokens: z.number().default(1600).description('单次模型输出上限（token）'),
    minChars: z.number().default(120).description('会话文本少于该字符数不调模型')
  }),
  // v3 §6.5：知识库（领域方法 + 参数权重）；关闭只停检索/注入，工具仍可登记
  knowledge: z.object({
    enabled: z.boolean().default(true).description('知识库总开关（false 时不检索不注入，工具仍可登记）'),
    maxKnow: z.number().default(2).description('单次注入知识条目上限'),
    knChars: z.number().default(260).description('单条知识注入字符上限'),
    thresholdKn: z.number().default(3).description('知识检索阈值'),
    extractFromSession: z.boolean().default(false).description('是否从会话 tool/call 结果自动提取 actual（D12，默认关）'),
    maxUpdatesPerDay: z.number().default(3).description('同一条目单日升版上限'),
    // v3.1（16-spec §2.3）：归档后自动知识提取
    autoExtract: z.boolean().default(true).description('归档后自动抽取知识（默认开；关=不调 LLM）'),
    // 注：宿主 schemastery 版本无 z.enum → 用 string + 运行时 coerce（resolveKnowledgeSettings 只认 'draft'，其余按 'high'）
    autoActivate: z.string().default('high').description("生效模式：'high'=高置信自动 active；'draft'=全部待确认"),
    autoActivateMinConfidence: z.number().default(0.8).description('自动生效置信阈值（0.70–0.95，越界 clamp）'),
    autoMinConfidence: z.number().default(0.6).description('低于此置信度直接丢弃'),
    autoMaxInputChars: z.number().default(8000).description('单次输入上限（字符）'),
    autoMaxTokens: z.number().default(800).description('单次输出上限（token）'),
    autoSessionsPerDay: z.number().default(20).description('每日自动抽取会话上限'),
    autoModel: z.string().default('').description('"provider/model" 覆盖；空=用 agentDefaultModel'),
    autoRetryFailedOnce: z.boolean().default(true).description('失败（超时/坏 JSON）重试一次'),
    replayExtract: z.boolean().default(false).description('replay 是否补跑抽取（默认关）')
  }),
  // P0-1（2026-12-17）：语义召回臂。只暴露臂相关开关；模型/阈值等仍走记忆区 config.json 的 semantic 段。
  // 注：宿主 schemastery 无 z.enum/union → arm 用 string + 运行时规范化
  //     （只认 'off' / 'floor' / 'floor-min'，其余按 'rrf'）
  semantic: z.object({
    arm: z.string().default('rrf').description("召回臂：'rrf'=语义独立一路 + 加权 RRF 融合（默认）；'floor'=promote-only 零回归档（保持词法名次，纯语义垫底）；'floor-min'=名次下限对照档；'off'=回到 v6.1 补分/admit 行为（逃生舱）"),
    armPool: z.number().default(12).description('语义臂候选池大小（cos 降序取前 N 参与融合）'),
    armAdmitMax: z.number().default(1).description('纯语义候选（词法未命中）每次最多放行条数'),
    armSemWeight: z.number().default(0.5).description('加权 RRF 的语义项权重（词法项固定 1；0=纯词法排序，1=等权融合）'),
  armRrfK: z.number().default(60).description('RRF 平滑常数 k'),
  armKinds: z.string().default('ep,kn').description('允许纯语义放行的条目类型（逗号分隔）'),
  armKeyWeight: z.number().default(0).description('要点臂（第三路 RRF）权重：0=关闭（默认，输出与上线前一致）；>0 时要点向量与正文/词法三路融合'),
  armKeyPool: z.number().default(12).description('要点臂候选池大小（要点 cos 降序取前 N 参与融合）')
  })
})

function makeLogger(ctx) {
  let raw = null
  try { raw = typeof ctx.logger === 'function' ? ctx.logger(PLUGIN_NAME) : ctx.logger } catch { raw = null }
  const emit = (level) => (...args) => {
    try {
      if (raw && typeof raw[level] === 'function') raw[level](...args)
      else if (level === 'warn') console.warn(...args)
    } catch { /* logging must never break the plugin */ }
  }
  return { info: emit('info'), warn: emit('warn'), debug: emit('debug') }
}

/**
 * t20：把 fs 层告警接到宿主日志。
 *
 * t13 给 fs.js 加了 emitWarn，但没接 logger 时它回落 process.emitWarning ——
 * 在宿主里只会变成 stderr 噪声，宿主日志里反而看不到「读失败/坏行/写回退」。
 * 这里在装配入口接一次；setFsLogger 自身幂等，多实例/热重载重复调用无副作用。
 */
export function wireFsLogger(ctx) {
  const logger = makeLogger(ctx)
  try { setFsLogger(logger) } catch { /* fs.js 没有该出口时静默（旧版本兼容） */ }
  return logger
}

export function apply(ctx, config = {}) {
  // 本地定制：宿主每次启动时自检并回补「团队 / 代码评审 / 免费搜索」三个侧栏入口的隐藏
  try {
    repairSidebarEntries()
  } catch {
    /* 守护失败不影响记忆功能 */
  }
  const logger = wireFsLogger(ctx)
  // v2 §8.2：rootRef 是唯一可变引用；迁移/换根只改它，工具/端点/召回/worker 全部跟随
  // v7.6：启动时必须走 resolveRoot 读指针（指针文件在记忆根之外，重启后靠它回到迁移后的新根）；
  // 旧实现只看 config.root / DEFAULT_ROOT，换根重启后会退回默认根（旧的 .bak 路径/默认旧根）。
  const rootInfo = resolveRoot({ configRoot: config.root || '' })
  if (rootInfo.rootSource === 'pointer') logger.info?.(`[dsh-memory-spark] memory root from pointer: ${rootInfo.root}`)
  else if (rootInfo.pointerStale) logger.warn?.(`[dsh-memory-spark] memory root pointer stale, fallback=${rootInfo.rootSource}: ${rootInfo.root}`)
  const rootRef = {
    current: rootInfo.root,
    get() { return this.current },
    set(next) { this.current = String(next) }
  }
  const root = rootRef.get()
  if (config.enabled === false) {
    logger.info?.('[dsh-memory-spark] disabled by config')
    return
  }

  // v3 t32：跨机导入期间的共享开关（pre-step 零注入、归档不 enqueue；http 导入端点会置位）
  const flags = { importing: false }

  ensureLayout(root)
  const state = new MemoryState(root, logger)
  const sessionQuery = () => {
    try { return ctx.get('sessionQuery') } catch { return undefined }
  }

  // v3.1：知识设置随 config.json 动态变化（UI 切换 autoActivate / 关 autoExtract 立即生效）
  const knowledgeSettings = () => resolveKnowledgeSettings(rootRef.get(), config)
  // 知识抽取入队：与是否归档解耦；只看知识自己的 autoExtract 开关与导入锁。
  // job 内 extractKnowledgeForSession 自带同内容去重（episodeHash 相同直接跳过），多入队不会重复记。
  const enqueueKnowledge = (sessionId, why = '') => {
    try {
      const settings = knowledgeSettings()
      if (!settings.autoExtract || flags.importing) return false
      scheduler.enqueue(sessionId, 'knowledge', 'knowledge')
      if (why) logger.debug?.(`[dsh-memory-spark] knowledge queued (${why}): ${sessionId}`)
      return true
    } catch { return false }
  }

  // ---- 归档 worker（先建实例：工具/端点/钩子的 ctl 都引用它，迁移时暂停/换根） ----
  const scheduler = new ArchiveScheduler({
    root,
    logger,
    build: async (sessionId) => {
      // v3.2 §1.1：门控在 digest 内执行；传 config/state/ctx（LLM 复核可选）
      const result = await digestSession(rootRef.get(), sessionId, sessionQuery(), { config, state, ctx })
      // 知识抽取与归档状态/价值门控解耦：归档被门控跳过（no-value）或已有终稿时也照样可抽；
      // 空会话（没内容）与子代理（delegation 噪声闸）维持不抽。
      try {
        if (knowledgeEligibleAfterDigest(result)) enqueueKnowledge(sessionId, 'archive')
      } catch { /* 追加入队失败不阻断归档 */ }
      return result
    },
    buildKnowledge: async (sessionId) => {
      const settings = knowledgeSettings()
      if (!settings.autoExtract) return { skipped: true, reason: 'disabled' }
      return extractKnowledgeForSession(rootRef.get(), sessionId, { ctx, settings, state, logger, flags, sessionQuery: sessionQuery() })
    },
    // v6.2 §A：空闲结晶（draft）。不抽能力；半成品只在会话静默时补一份情节，
    // 归档/回收站重读时同一 sessionId 原地升级为终稿。
    // 知识抽取与归档解耦：空闲结晶后即追 knowledge job；没写成草稿（低价值/已有终稿）也从原文/已有情节抽。
    buildIdle: async (sessionId) => {
      const result = await digestSession(rootRef.get(), sessionId, sessionQuery(), { config, state, ctx, source: 'idle' })
      try {
        if (knowledgeEligibleAfterDigest(result)) enqueueKnowledge(sessionId, 'idle')
      } catch { /* 追加入队失败不阻断归档 */ }
      return result
    },
    // t15 §5.6：回收站归档。job 里只有 sessionId（路径会漂），执行时按 sessionId 反查条目。
    // 具体判据（稳定性检查 / 8 步读取 / delegation 闸 / trash-index 记账）都在
    // lib/trash-watch.js 的 digestTrashEntry 里，这里只负责接线与"结晶后追 knowledge job"。
    buildTrash: async (sessionId) => {
      const memoryRoot = rootRef.get()
      const dshHome = resolveDshHome(memoryRoot)
      if (!dshHome) return { skipped: true, reason: 'no-dsh-home' }
      if (!isArchiveEnabled(memoryRoot, config)) {
        // 归档总开关关闭：不写情节，但已删除会话仍作为知识来源（从回收站原文抽取）
        enqueueKnowledge(sessionId, 'trash')
        return { skipped: true, reason: 'archive-disabled' }
      }
      const result = await digestTrashEntry({
        root: memoryRoot,
        dshHome,
        sessionId,
        config,
        state,
        ctx,
        logger,
        sessionQuery: sessionQuery(),
        digest: (sid, opts) => digestSession(memoryRoot, sid, sessionQuery(), opts),
        onDigested: (sid) => {
          // 结晶完成即追 knowledge job（与归档同样与状态解耦，空会话由 extract 自身判定 no-source）
          enqueueKnowledge(sid, 'trash')
        }
      })
      // 价值门控/已有终稿导致没结晶 → 知识仍从回收站原文或已有情节抽取
      try {
        if (result && result.skipped && knowledgeEligibleAfterDigest(result)) {
          enqueueKnowledge(sessionId, 'trash-salvage')
        }
      } catch { /* 追加入队失败不阻断 */ }
      return result
    }
  })
  // v2 §4.2/§5：启动清理（staging 残留、capability cleanup.json 重试）
  try {
    cleanupPending(root, { logger })
    cleanupStaging(root)
    // v3.2 §5.1：启动时 rotate 审计（>256KB 保留最后 1000 行）
    if (rotateAuditIfNeeded(root)) state.valueGateDay().auditRotatedAt = new Date().toISOString()
  } catch (err) {
    logger.warn?.('[dsh-memory-spark] startup cleanup failed (ignored):', String(err?.message || err))
  }

  ctx.effect(() => {
    logger.info?.(`[dsh-memory-spark] memory root: ${root}`)
    return () => {
      logger.info?.('[dsh-memory-spark] unloading')
      state.dispose()
    }
  })

  // ---- 工具 ----
  ctx.effect(() => registerMemoryTools(ctx, { root, rootRef, config, state, logger, sessionQuery }))

  // ---- 加密保险箱（memory_vault）：敏感信息单点存放；每次读/写/删先弹原生审批，仅本次有效 ----
  try {
    ctx.effect(() => registerVaultTools(ctx, { root, rootRef, logger }))
  } catch (err) {
    logger.warn?.('[dsh-memory-spark] vault tools registration failed (ignored):', String(err?.message || err))
  }

  // ---- 只读 HTTP 端点（settings.section UI 的数据通道，08-ui-spec §3.3）----
  ctx.effect(() => registerMemoryHttp(ctx, { root, rootRef, config, logger, state, scheduler, sessionQuery, flags }))

  // ---- 开场召回 ----
  // t6：优先走「无消息载体」通道 —— 召回正文注册成 systemPrompt 的动态 context，由宿主投影进
  // 每回合本就存在的 runtime-context 折叠行（用户气泡里只剩用户自己打的字，界面零新增行）；
  // 宿主没有 systemPrompt.context 时自动降级回 pre-step 注入（行为与 v3.6 一致）。
  // 会话上下文（withReuseSession）已收进 registerRecall，两条路径都覆盖。
  try {
    const recall = registerRecall(ctx, { root, rootRef, config, state, logger, flags })
    logger.info?.(`[dsh-memory-spark] recall channel: ${recall.mode}`)
  } catch (err) {
    logger.warn?.('[dsh-memory-spark] recall registration failed (ignored):', String(err?.message || err))
  }

  // ---- 归档钩子：同步段只入内存队列（ISSUE-1） ----
  if (config.archive?.enabled !== false) {
    ctx.effect(() => ctx.on('workspace/session-archived', (payload) => {
      // 必须在归档写队列内立即 return：不写盘、不 await
      try {
        // t32：导入进行中 → 不 enqueue（导入的 manifest 会由 rebuild 统一重放）
        if (flags.importing) return
        // t14：设置页主开关关闭 → 不 enqueue、不结晶、不写盘（数据全部保留）
        if (!isArchiveEnabled(root, config)) return
        const sq = sessionQuery()
        if (!sq) { logger.warn?.('[dsh-memory-spark] sessionQuery 不可用，跳过归档（V3b）'); return }
        const sessionId = payload?.sessionId
        if (!sessionId) return
        // F1（t12）：子代理会话默认不归档（archive.archiveSkipDelegation）——payload 带深度时省掉一次入队；
        // 真正的闸在 digestSession（那里才读得到 delegationDepth，且覆盖回收站/重放路径）。
        const depth = Number(payload?.delegationDepth ?? payload?.session?.delegationDepth ?? 0)
        if (Number.isFinite(depth) && depth > 0 && resolveArchiveSkipDelegation(root, config)) {
          logger.info?.(`[dsh-memory-spark] skip archive (delegation depth ${depth}): ${sessionId}`)
          return
        }
        scheduler.enqueue(sessionId, 'archive')
      } catch (err) {
        logger.warn?.('[dsh-memory-spark] enqueue failed (ignored):', String(err?.message || err))
      }
    }))
  }

  // ---- v6.2 §A：空闲结晶（draft）+ 知识抽取（与归档开关解耦） ----
  // 归档是宿主事件驱动的（workspace/session-archived），一个长期活跃、从不归档的会话可能
  // 几天都进不了长期记忆。这里补一个闸：会话静默 idleMinutes 分钟且期间有新消息 →
  //   归档开 + 空闲草稿开 → 入队 kind:'idle'（写 draft，完成后追 knowledge job）；
  //   否则只要知识 autoExtract 开 → 直接入队 kind:'knowledge'（来源解析会读活会话原文）。
  // 事件监听与定时器常驻，是否入队按各自开关在触发时判断，不再与归档总开关绑定。
  // 去重靠结构而不是靠逻辑：episode id 由 sessionId 派生，归档时同一行原地升级为终稿。
  {
    const activity = new Map() // sessionId -> { lastAt, events, digestedEvents }
    ctx.effect(() => ctx.on('session/event', (session, event) => {
      try {
        const type = event?.type
        if (type !== 'user/message' && type !== 'assistant/message') return
        const sid = session?.id || session?.sessionId || event?.sessionId
        if (!sid) return
        const cur = activity.get(String(sid)) || { lastAt: 0, events: 0, digestedEvents: 0 }
        cur.lastAt = Date.now()
        cur.events += 1
        activity.set(String(sid), cur)
      } catch { /* 计数失败不影响宿主 */ }
    }))
    ctx.effect(() => {
      const timer = setInterval(() => {
        try {
          if (scheduler.paused || flags.importing) return
          const archiveOn = isArchiveEnabled(rootRef.get(), config)
          const idle = resolveIdleDigestSettings(rootRef.get(), config)
          const wantIdle = archiveOn && idle.enabled
          const wantKnowledge = Boolean(knowledgeSettings().autoExtract)
          if (!wantIdle && !wantKnowledge) return
          const cutoff = idle.idleMinutes * 60_000
          const now = Date.now()
          for (const [sid, st] of activity) {
            if (!st.events || st.events === st.digestedEvents) continue
            if (now - st.lastAt < cutoff) continue
            st.digestedEvents = st.events // 先记账：同一段静默期只入队一次
            if (wantIdle) {
              scheduler.enqueue(sid, 'idle', 'idle')
              logger.info?.(`[dsh-memory-spark] idle digest queued: ${sid}`)
            } else if (wantKnowledge) {
              scheduler.enqueue(sid, 'knowledge', 'knowledge')
              logger.info?.(`[dsh-memory-spark] knowledge queued (idle): ${sid}`)
            }
          }
        } catch { /* 定时器内失败不冒泡 */ }
      }, 60_000)
      timer.unref?.()
      return () => clearInterval(timer)
    })
  }

  // ---- 启动 worker ----
  ctx.effect(() => {
    scheduler.start()
    return () => scheduler.stop()
  })

  // ---- 回收站归档触发层（t15 §5.6）：watch + 对账，**只入队** ----
  // 闸：archive.trashArchive（子开关）×（归档开 或 知识 autoExtract 开）——关掉归档时仍为知识抽取扫回收站。
  // 关掉 watch（trashWatch=false）时退化为纯轮询；回收站根不存在时静默 no-op（不建目录）。
  ctx.effect(() => {
    if (!resolveTrashSettings(rootRef.get(), config).trashArchive) return () => {}
    if (!isArchiveEnabled(rootRef.get(), config) && !knowledgeSettings().autoExtract) return () => {}
    const watcher = startTrashWatcher({ root, rootRef, scheduler, logger, config, state })
    return () => watcher.stop()
  })

  // ---- 系统提示段（稳定文本，避免每步变动击穿前缀缓存） ----
  try {
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      ctx.effect(() => systemPrompt.section({
        name: 'dsh-memory-spark:recall-protocol',
        order: typeof systemPrompt.getSectionOrder === 'function'
          ? systemPrompt.getSectionOrder('HARNESS_IDENTITY') - 900
          : undefined,
        // text 允许 thunk：只在用户切开关时变化一次（换文本会击穿一次前缀缓存，属于用户显式操作）
        text: () => {
          const lines = [
            '长期记忆（dsh-memory-spark）：开场会自动注入命中的偏好与历史情节，注入块以一段 HTML 注释开头的召回标记起首（标记串不在本提示里复述，避免与注入检测互相干扰）。',
            '其中「使用者习惯（意图校准）」段记的是用户的行为倾向与适用场景（例如先给结论再给依据、习惯用某个命令），用来把指令理解成用户真正想要的样子；它与偏好同级，是参考不是硬性要求。',
            '需要原文时用 memory_read(id)；用户纠正你或改变主意时用 memory_correct 记录；索引缺失/损坏时用 memory_rebuild。',
            '会话静默一段时间后插件会自动落一份「草稿」情节（草稿不参与自动注入，memory_search 仍可查；会话归档时同一条原地升级为终稿，不会重复记）。',
            '收尾自检（写记忆的时机，不必等归档）：本轮若出现「以后都这样」的判断、被用户纠正的错法、踩到的坑或参数/配置改动，交付前主动落一条——偏好/习惯用 memory_correct，领域知识用 memory_knowledge（草案），可复用脚本用 memory_capability。',
            '更新留痕：每次对记忆插件本体做了更新（改代码/配置/数据/模型/文档），交付前用 memory_update_log（action=append）记一条：改了什么、怎么改的/试过的路径、效果、能不能行（verdict）、教训；准备优化前先 memory_update_log（action=list，可带 query）查历史，知道哪些路走通过、哪些是死胡同。',
            '记忆只是历史参考：与用户当前说法冲突时以用户为准。',
            '个人敏感信息（密码、恢复码、恢复口令、证件、银行卡、API Key、Token 等）一律存入加密保险箱，用 memory_vault 工具操作；不要写进 memory_knowledge / memory_correct / 普通文件或回显。memory_vault 的列表/读取/写入/删除每次都会弹出用户审批卡片，只有用户点「允许本次」才能继续；被拒绝就停止，不要绕过。状态用 action=status（不显示条目内容）。'
          ]
          if (!isAutoEnabled(root)) {
            lines.push('注意：自动记忆已被用户在设置里暂停——本回合不会自动注入记忆，也不会在归档时学习新情节；缓存的数据仍然有效，memory_* 工具手动调用照常可用。')
          }
          return lines.join('\n')
        },
        interpolate: false
      }))
    }
  } catch (err) {
    logger.warn?.('[dsh-memory-spark] systemPrompt section unavailable:', String(err?.message || err))
  }
}

/** 供自测/诊断直接调用的门面（不经 DSH 也能跑）。 */
export function createMemoryCore({ root = DEFAULT_ROOT, config = {}, logger = console }) {
  ensureLayout(root)
  const state = new MemoryState(root, logger)
  return {
    root,
    state,
    // 核心 API 的 search 是显式查询（不是开场注入），v1.1.7 起不过情节证据门槛。
    search: (query) => searchMemories(root, query, { ...recallConfig(config), explicitSearch: true }),
    read: (id) => readMemory(root, id),
    episodes: () => loadEpisodes(root),
    preferences: () => loadPreferences(root),
    rebuild: (opts) => rebuildFromManifest(root, opts),
    paths: () => runtimePaths(root)
  }
}

export { readJsonl }

/**
 * 开场自动召回：`agent/pre-step` waterfall 监听器（docs/03-spec §6 / D5 / D6 / D7）。
 *
 * 三条纪律：
 * 1) 只在「本回合首步」注入一次：step===1（04c：fork/resume 会话的 turn 可能 >1，绑 turn===1 会永久跳过），
 *    去重键为 `sessionId#turn`（同一会话第二个用户回合仍可召回）；内存 Set + .state.json 双去重。
 * 2) 未命中 → 原样返回 decision，零注入（不产生任何 token）。
 * 3) 任何异常 → fail open，返回 decision，绝不让记忆层拖垮对话。
 *
 * ISSUE-2 修正：`reject` 决策没有 messages，必须原样返回，不能 spread 出联合类型外的非法对象。
 * ISSUE-6 修正（04b 补测）：已注入判据见 protocol.hasRecallMarker —— 只认首条 user 消息的块首前缀。
 * 05-VERIFY 修正（D3）：宿主在真实首步会把 runtime-context / skill-catalog / time-context / plugin:*
 *   等注入块也作为 role=user 消息追加在**真实用户消息之后**（会话日志实测：seq10 plugin → seq11 用户 →
 *   seq12 runtime-context → seq13 skill-catalog → seq14 time-context）。只取"最后一条 user"会拿
 *   `<system-reminder>Time sampled…` 当查询 → 系统性误判未命中。故改为从后往前取第一条**非注入**的
 *   user 消息，全都被判定为注入时回退到最后一条 user。
 */

import { hasRecallMarker, messageText, prependRecallBlock, clean, pickIntentMessage, pickIntentMessageWithText, RECALL_MARKER, RECALL_MARKERS } from './protocol.js'
import { createHash } from 'node:crypto'
import { searchMemories, recallConfig, withReuseSession, substantiveHits } from './router.js'
import { DEFAULTS } from './router.js'
import { buildProfileDigest } from './profile.js'
import { isAutoEnabled, isBusyInterjectEnabled, resolveSemanticSettings } from './config.js'
import { appendDebugRecord } from './debug.js'
import { semanticConfig, warmQuery } from './semantic.js'
import { refreshDocVectors } from './semantic-docs.js'
import { resolveRerankSettings, warmRerank } from './rerank.js'

function hasAssistantMessage(messages) {
  return Array.isArray(messages) && messages.some((m) => m && m.role === 'assistant')
}

/** v2.1 §16.2：同回合注入预算（字符数口径，不用 token 估算）。 */
export const RECALL_TURN_BUDGET = 2400
export const RECALL_MIN_CHARS = 200

/** v2.1 §16.1：意图指纹（同一回合内同指纹视为已处理）。 */
function intentHashOf(text) {
  return createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 16)
}

// pickIntentMessage 已上移到 protocol.js（归档摘要 D4 也要用），此处 re-export 保持既有引用不变
export { pickIntentMessage }

/** 从 payload 里尽量取出 sessionId（不同版本字段名不同，全部容错）。 */
export function sessionIdOf(payload) {
  return String(
    payload?.agent?.id ||
    payload?.sessionId ||
    payload?.session?.id ||
    payload?.session?.sessionId ||
    'unknown'
  )
}

/**
 * 创建 pre-step 监听器。签名遵循 cordis waterfall：`(payload, next) => Promise<decision>`。
 * @param {{root:string, config:object, state:import('./state.js').MemoryState, logger:object}} deps
 */
export function createPreStepHandler({ root, rootRef, config = {}, state, logger, flags = null }) {
  const cfg = recallConfig(config)
  const rootNow = () => (rootRef && typeof rootRef.get === 'function' ? rootRef.get() : root)

  return async function preStep(payload, next) {
    const decision = await next()
    // 诊断日志（默认关闭，config.debug=true 才写）：只记判定结果，不记正文（t19）
    const sessionId = sessionIdOf(payload)
    const note = (outcome, extra = {}) => appendDebugRecord(rootNow(), {
      sessionId,
      turn: payload?.turn ?? null,
      step: payload?.step ?? null,
      n: Array.isArray(decision?.messages) ? decision.messages.length : 0,
      outcome,
      ...extra
    }, config)
    try {
      // ISSUE-2：只有 enter 决策才可能带 messages
      if (!decision || decision.kind !== 'enter') { note('not-enter'); return decision }

      // t32：导入期间 flags.importing=true → 零注入（规格 §0 D24 / U93）
      if (flags && flags.importing) { note('importing'); return decision }

      // t14：设置页主开关关闭 → 零注入、不检索、不记 miss（数据全部保留）
      if (!isAutoEnabled(root)) { note('auto-off'); return decision }

      const messages = decision.messages
      if (!Array.isArray(messages) || messages.length === 0) { note('empty-messages'); return decision }

      const turn = payload?.turn
      const step = payload?.step
      const explicitFirst = step === 1
      const inferredFirst = turn == null && step == null && !hasAssistantMessage(messages)
      // 会话级兜底去重（t19/ISSUE-6）：本回合首步注入过一次后，同回合后续步不再注入
      const legacyKey = `${sessionId}#${turn ?? 0}`
      if (step === 1 && state.wasInjected(legacyKey)) { note('dedup', { key: legacyKey }); return decision }

      const busyInterject = !explicitFirst && !inferredFirst && Number.isInteger(step) && step > 1 && isBusyInterjectEnabled(rootNow())
      if (!explicitFirst && !inferredFirst && !busyInterject) { note('not-first-step'); return decision }

      // v2.1 §16.3：同一步被重复回调只处理一次（回合态在 state，键 sessionId#turn，steps 记已处理步骤）
      if (Number.isInteger(step) && state.seenStep(sessionId, turn, step)) { note('dedup-step', { step }); return decision }
      /** 结束本步：登记步骤并把本次注入字符计入回合预算（首步也计入，V2-04）。 */
      const closeStep = (chars = 0, extra = {}) => state.noteTurn(sessionId, turn, step, chars, extra)

      // 04c 缺陷 B / 05-VERIFY D3：取"最后一条非注入的 user"作查询
      // v2.1：步骤 >1 时这条通常就是忙碌插话的新消息（首条意图已带标记，会被跳过）
      const intentMessage = pickIntentMessageWithText(messages)
      if (!intentMessage) { note('no-intent'); return decision }

      const query = clean(messageText(intentMessage), 2000)
      if (!query || query.length < 2) { note('query-too-short'); return decision }

      // v2.1：step>1 但数组里没有"新"用户消息（只有首步那条，或全是时间提示）→ 不是插话，不召回
      if (busyInterject) {
        const firstText = messages.find((m) => {
          if (!m || m.role !== 'user') return false
          const t = clean(messageText(m), 4000)
          return t.trim().length >= 2 && !RECALL_MARKERS.some((marker) => t.includes(marker))
        })
        if (firstText && clean(messageText(firstText), 4000) === clean(messageText(intentMessage), 4000)) {
          closeStep(0)
          note('no-new-intent')
          return decision
        }
      }

      // 兜底：意图消息里已带标记（会话被恢复/重放，或本回合早前已注入过）
      if (hasRecallMarker(messages, intentMessage)) {
        if (busyInterject) closeStep(0)
        else state.markInjected(legacyKey, { persist: explicitFirst })
        note('marker', { key: state.turnKey(sessionId, turn) })
        return decision
      }

      // v2.1 §16.1：同一回合内同一意图指纹已处理过（含 miss）→ 不重复检索/注入
      const intentHash = intentHashOf(query)
      if (busyInterject && state.getTurn(sessionId, turn)?.lastIntentHash === intentHash) {
        closeStep(0)
        note('repeat-intent', { intent: query.slice(0, 40) })
        return decision
      }

      // v2.1 §16.4：同回合忙碌插话排除本回合已注入条目（新回合仍可命中同一条记忆）
      const turnIds = state.getTurn(sessionId, turn)?.ids || []
      const result = searchMemories(rootNow(), query, busyInterject
        ? { ...cfg, excludeIds: turnIds }
        : cfg)
      // v4 ②：使用者侧写常驻摘要——不依赖词法命中，每回合（首步）随召回块一起携带一次（原文按需 memory_read）。
      // 分层计费：摘要层有自身上限 profileDigestChars，**不占**召回回合预算（RECALL_TURN_BUDGET 管的是命中条目文本）；
      // 同回合内的忙碌插话不再重复携带摘要（它在首步已进过上下文，重复带只会白付 token）。
      const digestKey = state.turnKey(sessionId, turn)
      const digest = state.hasDigestInjected(digestKey) ? null : buildProfileDigest(rootNow(), cfg)
      const hitText = result.text || ''
      const hitChars = hitText ? (Number(result.chars) || hitText.length) : 0
      const body = [digest?.text, hitText].filter(Boolean).join('\n')
      // t10：「未命中」口径 = 除必注(pinned)偏好之外没有任何命中。
      // 必注偏好即使与 query 零相关也会无条件进 hits（router.js:126），
      // 于是旧判定 `!result.hits.length` 恒假 → 面板「未命中」永远 0（真实缺陷）。
      // 注入行为不变：只有必注命中时 text 非空，照旧走下面的注入路径，只是不记 recall。
      const substantive = substantiveHits(result.hits)
      const onlyPinned = substantive.length === 0 && result.hits.length > 0
      if (!substantive.length || !result.text) {
        state.recordMiss({
          sessionId,
          query: query.slice(0, 120),
          tokens: result.queryTokens?.slice(0, 12),
          // 字段只增不改：只有「唯一命中是必注偏好」才写，零命中不写（老行语义不变）
          ...(onlyPinned ? { pinnedOnly: true } : {})
        })
        // 审计口径可解释：只有必注命中单独一类，便于面板/调试区分「真没检索到」与「只剩必注」
        note(onlyPinned ? 'miss-pinned-only' : 'miss', { intent: query.slice(0, 40), pinnedOnly: onlyPinned })
        // v4 ②：没有召回命中时，常驻侧写摘要仍照常携带（body 非空就不算零注入）；
        // 只有必注命中（pinnedOnly）且本回合已带过摘要时，body = 必注命中文本，照旧注入（t10 注入行为不变）
        if (!body) {
          closeStep(0, { intentHash })
          logger?.info?.(`[dsh-memory-spark] recall miss (${sessionId})`)
          return decision
        }
      }

      // v2.1 §16.4：回合预算对**所有步**生效（首步也计入，V2-04）；只有余量 <200 才不注入（V2-06）。
      // v4 ②：预算只算召回命中文本（hitChars）；纯摘要注入（hitChars=0）不受此限。
      const budgetLeft = RECALL_TURN_BUDGET - state.turnChars(sessionId, turn)
      if (hitChars > 0 && (budgetLeft < RECALL_MIN_CHARS || hitChars > budgetLeft)) {
        closeStep(0, { intentHash })
        note('turn-budget', { chars: hitChars, left: budgetLeft })
        return decision
      }

      // t20-F3：召回块挂到意图消息上（宿主可能把 plugin 块放在首条 user，挂错了会让去重/下钻错位）
      const nextMessages = prependRecallBlock(messages, body, intentMessage)
      if (!nextMessages) {
        // 未知消息形状 → fail open（D6）
        logger?.warn?.('[dsh-memory-spark] unknown message shape, skip injection')
        note('unknown-shape', { intent: query.slice(0, 40) })
        return decision
      }

      // ISSUE-6b：兜底判据（turn/step 缺失）可能是宿主的预热调用，其改写不进历史 → 只记内存，不落盘
      closeStep(hitChars, { intentHash, ids: result.hits.map((h) => h.id) })
      if (digest?.text) state.markDigestInjected(digestKey)
      if (!busyInterject) state.markInjected(legacyKey, { persist: explicitFirst })
      // t10：只有必注命中（pinnedOnly）不算「命中」，不入召回账
      if (substantive.length && (explicitFirst || busyInterject)) {
        try {
              state.recordRecall({
                sessionId,
                query: query.slice(0, 120),
                hits: result.hits.map((h) => h.id),
                chars: hitChars,
                // t20：pre-step 路径注入的整块文本（result.text），与 context 路径口径一致
                tokens: Math.ceil(hitChars / 4),
                // v3.10 §5.2：把「为什么是这条」随行落盘——id/kind/score/触发词分项命中数，
                // 面板点开再下钻要原文；只记 id 的话事后永远说不清命中理由。
                why: result.hits.map((h) => ({ id: h.id, kind: h.kind, score: h.score, breakdown: h.why || null })),
                // v1.1.8 ③：这次召回被证据门槛拦掉几条候选（面板显示「拦 N」，让门槛的代价看得见）
                gateCandidates: Number(result.evidenceGate?.candidates) || 0,
                gateBlocked: Number(result.evidenceGate?.gated) || 0,
                tokenEstimator: 'chars/4',
                cap: cfg.maxChars
              })
        } catch { /* fail open */ }
      }
      logger?.info?.(`[dsh-memory-spark] recall hit ${result.hits.length} (${hitChars} chars) for ${sessionId}`)
      note('hit', {
        intent: query.slice(0, 40),
        hits: result.hits.map((h) => h.id),
        chars: hitChars
      })

      // 必须 spread original decision，保留 startsRequestSeries 等未知字段
      return { ...decision, messages: nextMessages }
    } catch (err) {
      logger?.warn?.('[dsh-memory-spark] pre-step recall failed (fail open):', String(err?.message || err))
      note('error', { message: String(err?.message || err).slice(0, 120) })
      return decision
    }
  }
}

// ---- t6：召回块的「无消息载体」通道 -------------------------------------------------
//
// 背景（用户投诉）：旧路径把召回块 prepend 进用户消息正文 → 对话界面把整段长文显示在
// 用户气泡里。取证（本机 DSH 源码，见 docs/t6 结论）：
//   · dsh-client-ui-chat/…/conversation-nodes/message.ts:96-112 —— 只有 source.kind==='user'
//     的 user/message 才渲染成用户气泡，其余（runtime-context 等）是折叠的 context 行。
//   · dsh-system-prompt/src/index.ts:114-125 / :585 / :595 —— `systemPrompt.context({name,order,text})`
//     允许 text 是「按需求值的函数」，产物由宿主投影成 role=user 的 runtime-context 快照
//     （dsh-agent-loop/src/agent.ts:296 与 :301-306，runtime-context.ts:76-92）。
//   · dsh-system-prompt/src/index.ts:395-402 —— 空串被过滤：无命中时快照不变，零痕迹。
// 于是召回正文并进**每回合本来就有**的 runtime-context 折叠行：界面零新增行、用户气泡里
// 只剩用户自己打的字，而模型照旧读得到召回。
//
// 三条纪律：
//   1) 时序硬约束：assembly 发生在 agent/pre-step **之前**（agent.ts:296 vs :298），查询/预算
//      只能从 session 事件自己推导，不能依赖 pre-step payload。
//   2) 同一条用户消息的文本必须稳定：按消息 id 记忆化。否则 project() 的 deepEqual 会判为
//      变化并**重复追加快照消息**（runtime-context.ts:76-92）。
//   3) 异常一律 fail open 返回空串（宿主会过滤空贡献），绝不让记忆层影响对话。
export const RECALL_CONTEXT_NAME = 'dsh-memory-spark:recall'
/** 现网 context order 为 100/110/115/120/200/210/220；取 230 排在最后，不扰动既有相对顺序。 */
export const RECALL_CONTEXT_ORDER = 230

/** 从 assembly 上下文里取 session（不同宿主版本字段名不同，全部容错）。 */
function sessionOfAssembly(assemblyContext) {
  return assemblyContext?.session || assemblyContext?.agent?.session || null
}

/**
 * 取本会话**最后一条真实用户消息**（source.kind === 'user'）。
 * 注入块（runtime-context / skill-catalog / plugin:* / 带召回标记的历史消息）一律跳过，
 * 判据与 pickIntentMessageWithText 保持一致，只是改成从 session 事件流里找。
 * @returns {{id:string, text:string}|null}
 */
export function lastUserIntent(session) {
  let events = []
  try {
    if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents() || []
    else if (typeof session?.events === 'function') events = session.events() || []
  } catch {
    return null
  }
  if (!Array.isArray(events)) return null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (!event || event.type !== 'user/message') continue
    const data = event.data
    if (!data || data.source?.kind !== 'user') continue
    const text = clean(messageText(data), 2000)
    if (!text || text.length < 2) continue
        if (RECALL_MARKERS.some((marker) => text.trimStart().startsWith(marker))) continue
    return { id: String(data.id ?? event.seq ?? ''), text }
  }
  return null
}

/**
 * 创建「召回块 → systemPrompt 动态 context」的贡献体（t6）。
 * 返回对象可直接交给 `systemPrompt.context({...})`；text 为空串表示本条消息不注入。
 * @param {{root:string, rootRef?:{get:Function}, config:object, state:import('./state.js').MemoryState, logger:object, flags?:{importing:boolean}|null}} deps
 */
/**
 * v5：语义预热器（`session/event` 监听器）。
 *
 * 为什么挂在「用户消息落库」而不是 `agent/pre-step`：宿主先 `assemble()` 再派发
 * pre-step（dsh-agent-loop/src/agent.ts:296 vs :298），context 的 `text` 又是**同步**的
 * —— 在 pre-step 里预热，同一回合的召回块已经算完，来不及；更糟的是同一回合后续 step
 * 会再次 assemble，向量这时才到齐，召回块随之变化，可能被再注入一次。
 * `user/message` 事件必然早于下一次 assemble，且不改写任何会话事件。
 *
 * 只做两件事：给新查询算向量（进进程内缓存供同步 text 读）、限频刷新文档向量。
 * 失败一律静默：没有模型/运行时就是纯词法。
 */
export function createSemanticWarmup({ root, rootRef, config = {}, logger = null }) {
  const rootNow = () => (rootRef && typeof rootRef.get === 'function' ? rootRef.get() : root)
  let lastDocRefresh = 0
  return function semanticWarmup(session, event) {
    try {
      if (event?.type !== 'user/message') return
      const data = event.data
      if (!data || data.source?.kind !== 'user') return
      const query = clean(messageText(data), 500)
      if (!query) return
      const rootPath = rootNow()
      // 运行期 config.json 的 semantic 段优先于代码缺省（设置页开了就生效）
      const semCfg = { ...semanticConfig(config), ...resolveSemanticSettings(rootPath, config) }
      if (!semCfg.enabled) return
      Promise.resolve(warmQuery(rootPath, query, semCfg)).catch((err) => {
        logger?.info?.(`[dsh-memory-spark] semantic warmup skipped: ${String(err?.message || err)}`)
      })
      // v7.3（B）：交叉编码器重排预热（缺省关；与语义 warm 并行，内部会复用已缓存的 query 向量）。
      try {
        const rrCfg = resolveRerankSettings(rootPath, config)
        if (rrCfg.enabled) {
          Promise.resolve(warmRerank(rootPath, query, semCfg, rrCfg)).catch((err) => {
            logger?.info?.(`[dsh-memory-spark] rerank warmup skipped: ${String(err?.message || err)}`)
          })
        }
      } catch (err) {
        logger?.info?.(`[dsh-memory-spark] rerank warmup skipped: ${String(err?.message || err)}`)
      }
      // 文档向量最多 30s 刷一次：新写入的记忆要尽快可语义检索，但不能每条消息全量扫描
      if (Date.now() - lastDocRefresh > 30_000) {
        lastDocRefresh = Date.now()
        Promise.resolve(refreshDocVectors(rootPath, semCfg)).catch(() => {})
      }
    } catch (err) {
      logger?.info?.(`[dsh-memory-spark] semantic warmup skipped: ${String(err?.message || err)}`)
    }
  }
}

export function createRecallContext({ root, rootRef, config = {}, state, logger, flags = null }) {
  const cfg = recallConfig(config)
  const rootNow = () => (rootRef && typeof rootRef.get === 'function' ? rootRef.get() : root)
  /** `${sessionId}#${messageId}` → 已定稿文本；保证同一条用户消息反复 assemble 时文本不变。 */
  const memo = new Map()

  return {
    name: RECALL_CONTEXT_NAME,
    order: RECALL_CONTEXT_ORDER,
    // 召回是"操作性"上下文：即使用户在设置里关掉可选 runtime context，也要保住召回
    // （PromptContext.required，dsh-system-prompt/src/index.ts:123-124）
    required: true,
    // 召回正文可能出现 {{…}} 之类字面量，且文本已是最终稿 → 不做变量插值
    interpolate: false,
    text: (assemblyContext) => {
      try {
        // t32：导入期间零注入（规格 §0 D24 / U93）
        if (flags && flags.importing) return ''
        const rootPath = rootNow()
        // t14：设置页主开关关闭 → 零注入、不检索、不记 miss（数据全部保留）
        if (!isAutoEnabled(rootPath)) return ''
        const session = sessionOfAssembly(assemblyContext)
        const sessionId = sessionIdOf({ session })
        const intent = lastUserIntent(session)
        if (!intent) return ''
        const key = `${sessionId}#${intent.id}`
        if (memo.has(key)) return memo.get(key)

        const note = (outcome, extra = {}) => appendDebugRecord(rootPath, {
          sessionId,
          key,
          outcome,
          ...extra
        }, config)

        const query = clean(intent.text, 2000)
        if (!query || query.length < 2) {
          memo.set(key, '')
          return ''
        }

        const result = searchMemories(rootPath, query, cfg)
        // v4 ②：使用者侧写常驻摘要（与 pre-step 路径同一口径：摘要层独立计费，不占召回预算）
        const digest = buildProfileDigest(rootPath, cfg)
        const hitText = result.text || ''
        const hitChars = hitText ? (Number(result.chars) || hitText.length) : 0
        const body = [digest.text, hitText].filter(Boolean).join('\n')
        // t10：与 pre-step 路径同一口径（见该处注释）：只有必注命中不算命中
        const substantive = substantiveHits(result.hits)
        const onlyPinned = substantive.length === 0 && result.hits.length > 0
        if (!substantive.length || !result.text) {
          try {
            state.recordMiss({
              sessionId,
              query: query.slice(0, 120),
              tokens: result.queryTokens?.slice(0, 12),
              ...(onlyPinned ? { pinnedOnly: true } : {})
            })
          } catch { /* fail open */ }
          note(onlyPinned ? 'miss-pinned-only' : 'miss', { intent: query.slice(0, 40), pinnedOnly: onlyPinned })
          // v4 ②：没有召回命中时，常驻侧写摘要仍照常携带（body 非空就不算零注入）
          if (!body) {
            memo.set(key, '')
            logger?.info?.(`[dsh-memory-spark] recall miss (${sessionId})`)
            return ''
          }
        }
        // 一条用户消息只注入一次，故沿用回合预算作为单次上限（v4 ②：只量召回命中文本，纯摘要不受此限）
        if (hitChars > RECALL_TURN_BUDGET) {
          memo.set(key, '')
          note('turn-budget', { chars: hitChars })
          return ''
        }

        const text = `${RECALL_MARKER}\n${body}`
        memo.set(key, text)
        // t10：只有必注命中时不记 recall（已在上面记 miss+pinnedOnly）
        if (substantive.length) {
          try {
              state.recordRecall({
                sessionId,
                query: query.slice(0, 120),
                hits: result.hits.map((h) => h.id),
                chars: hitChars,
                // t20：注入块（未加标记的 result.text 即拼进上下文的整块）
                tokens: Math.ceil(hitChars / 4),
                why: result.hits.map((h) => ({ id: h.id, kind: h.kind, score: h.score, breakdown: h.why || null })),
                tokenEstimator: 'chars/4',
                cap: cfg.maxChars
              })
          } catch { /* fail open */ }
        }
        logger?.info?.(`[dsh-memory-spark] recall hit ${result.hits.length} (${hitChars} chars) for ${sessionId}`)
        note('hit', { hits: result.hits.map((h) => h.id), chars: hitChars })
        return text
      } catch (err) {
        logger?.warn?.('[dsh-memory-spark] recall context failed (fail open):', String(err?.message || err))
        return ''
      }
    }
  }
}

/**
 * 把召回接进宿主（t6）：优先 context 通道，宿主不支持时降级回 pre-step。
 *
 * 两条路径互斥 —— context 生效就不再挂 pre-step，否则同一回合会注入两次。
 * 会话上下文（AsyncLocalStorage，t4 的「能力复用节省」按会话去重记账）在两条路径上都要包住，
 * 因为记账发生在 searchMemories 内部。
 *
 * @returns {{mode:'context'|'pre-step', name:string}}
 */
export function registerRecall(ctx, { root, rootRef, config = {}, state, logger, flags = null }) {
  const recallContext = createRecallContext({ root, rootRef, config, state, logger, flags })

  // v5：语义预热（默认关）。context 的 text 提供者是同步的，算不了 embedding，
  // 所以在「用户消息落库」时就把这条查询的向量算进缓存，并顺手增量刷新文档向量。
  // 挂在 session/event 而不是 agent/pre-step：assemble 先于 pre-step（同样的原因见上面 I-08 注释）。
  // 只做加法：semantic 关闭 / 模型缺失 / 运行时没装 → 立刻返回，行为与 v4 完全一致。
  const semanticWarmup = createSemanticWarmup({ root, rootRef, config, logger })
  ctx.effect(() => ctx.on('session/event', semanticWarmup))

  let systemPrompt
  try {
    systemPrompt = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : undefined
  } catch {
    systemPrompt = undefined
  }

  if (systemPrompt && typeof systemPrompt.context === 'function') {
    ctx.effect(() => systemPrompt.context({
      ...recallContext,
      text: (assemblyContext) => withReuseSession(
        sessionIdOf({ session: assemblyContext?.session }),
        () => recallContext.text(assemblyContext)
      )
    }))
    return { mode: 'context', name: RECALL_CONTEXT_NAME }
  }

  const preStep = createPreStepHandler({ root, rootRef, config, state, logger, flags })
  const preStepWithSession = (payload, next) => withReuseSession(sessionIdOf(payload), () => preStep(payload, next))
  ctx.effect(() => ctx.on('agent/pre-step', preStepWithSession, { prepend: true }))
  return { mode: 'pre-step', name: 'agent/pre-step' }
}

/** 判断当前 decision 是否处于"首轮首步"（供测试与日志复用）。 */
export function isFirstStep(payload, messages) {
  const turn = payload?.turn
  const step = payload?.step
  if (step === 1) return true
  return turn == null && step == null && !hasAssistantMessage(messages)
}

# Changelog

本文件记录面向用户的公开版本变化。更早的逐日内部迭代没有随公开仓库发布，不在此倒填。

## [1.5.15] - 2027-01-02

### Added

- **LLM 精炼层（混合方案：规则为主，模型只做理解型改写）**（新增 `lib/distill.js`，接入 `lib/archive.js`、`lib/auto-knowledge.js`、`lib/index.js`、`lib/config.js`）：
  - 情节摘要：归档终稿后，模型基于规则摘要与对话摘录输出自包含摘要（需求 / 做法 / 结论 / 事实），不再只是首句截断拼贴；标题可同步规范化。输入指纹（源文本前 5 条用户消息 + 末 3 条助手回复 + 工具名 + 轮次）与提示词版本一致时直接复用已有 LLM 结果，重放/重读不重复调用模型。
  - 技能复核：对规则抽出的候选能力（`capabilities.ids`）逐条判断是否为「可复用的技能」——保留则按「动作+对象」规范命名（4–24 字、≥2 个汉字、不含路径/脚本扩展名）并重写描述、何时用、用法、触发词，写入新版本并保留脚本正文；判为非技能则只归档 `derived` 能力并写入拒绝账本（`capabilities/.distill-rejected.json`，同规则指纹 `extractHash` 不再被规则重抽建回）；`explicit` 能力不被复核。
  - 失败回退：模型超时 / 空输出 / 截断 / 坏 JSON 统一重试一次，仍失败则不写坏数据、保留规则产物并记 warn；草稿不调模型；`minChars` 以下短会话跳过。
  - 配置：新增 `distill.{enabled,summarize,skills,model,timeoutMs,maxTokens,minChars}`（运行期 `config.json` 优先于插件 Config；`model` 留空沿用 `agentDefaultModel`）。
  - 公开导出：`refineEpisodeWithLlm` / `refineCapabilityWithLlm` / `refineCapabilitiesWithLlm`（供归档与批量重提炼调用）。
- **存量记忆重新提炼（「重新提炼存量记忆」）**（新增 `lib/redistill.js`，`lib/http.js`、`lib/client.js`、`lib/index.js` 接入）：
  - `GET /memory-api/distill` 返回精炼设置与运行态；`POST /memory-api/distill` 支持 `action=start|cancel`（`redistill.enabled` 关闭 409、历史读取进行中 429、无会话查询 503）；`/state` 增加 `redistill` 视图。
  - 开始前备份 `archive/`、`episodes/`、`index/`、`capabilities/` 到 `<记忆根>/backups/redistill-<时间戳>/`，备份失败即中止不改动任何记忆；逐条读回原会话（`sessionQuery.readSession`）重跑 `extractFeatures`，摘要精炼后就地更新 manifest/md/`contentHash`，并用同一会话上下文复核 `sourceSessions` 命中的关联活跃能力，剩余未被覆盖的活跃能力单独复核；不修改 `knowledge/`、不删除脚本正文、不改手动遗忘项。
  - 模型失败只计数并保留原条目（状态 `completed_with_errors`），全部成功 `completed`，取消 `cancelled`；第二次运行全部命中缓存、0 次模型调用；拒绝启动（关闭/无模型/无会话读取）不留下 `running` 状态、不产生备份。
  - 设置页新增「重新提炼存量记忆」卡片：开始/取消/进度/摘要与技能分类计数/备份目录；运行中与历史读取一样快轮询。

### Verified

- 新增 `test/distill.test.mjs` 10/10：解析/校验/输入指纹；情节改写成功与缓存；坏 JSON 重试与回退；草稿/无模型/太短跳过；技能保留→升版（脚本正文保留）与缓存；非法名称回退；`explicit` 不复核；非技能归档 + 拒绝账本拦截规则重建；批量复核统计；`runRedistill` 端到端（备份、manifest/md 写回、关联技能、二次全缓存）；模型失败回退 `completed_with_errors`；HTTP GET/409/取消/400/`/state`。
- 全量回归（`check-manifest` / `check-host-compat` + `test:all` 17 套）全部退出码 0：selftest ALL GREEN、index-stale 13/13、client-selftest 53/53、http-selftest、history-read 11/11、distill 10/10、manual-forget 6/6、semantic 164/164、curate 23/23、dossier 8/8、recall-precision 5/5、aliases 29 passed、auto-knowledge 29/29、knowledge-source-decoupled 8 passed、retrieval-upgrade 6/6、taxonomy 11/11、taxonomy-v2 6 passed。

## [1.5.14] - 2027-01-02

### Fixed

- **首次引导页的提示点/选项卡看起来像空勾选框**（`lib/client.js`）：`OnboardingGuide` 的 `points(prefix, icons)` 旧调用方传 `icons=true`，`icons[i - 1]` 取到 `undefined`，22px 圆角方块底只剩空白 `.dml-onb-ico` → 像未勾选的复选框，用户会反复点击。现在要点固定显示 `01/02/03` 纯编号并去掉方块底与边框；末步二选一卡片去掉 28px 方块角标（`.dml-onb-choice-mark`），改为标题行右侧的纯箭头 + 下方说明，选中仍是整卡描边 + 底部按钮文案，保持互斥单选语义。
- **记忆包导入丢失知识提取标记，新机历史读取整批重抽并报「知识提炼失败」**（`lib/packages.js` `mergeKnowledge`）：导出包含 `knowledge/.auto/<会话>.json`，但导入只合并 `kn-*` 目录，`.auto` 标记整批丢失 → 新机把每条已归档终稿当作未抽取，`runHistoryRead` 对约 80 个会话重新调用模型，遇到超时/空响应/JSON 不可解析就记失败。现在导入按会话合并 `.auto` 标记：成功（done/none）优先于失败/跳过，同类取较新 `at`，本机有效成功标记不被旧失败覆盖；导入结果新增 `knowledgeMarkers` 计数，重复导入幂等。
- **历史读取的失败原因只报数量、看不到原因**（`lib/history-read.js`、`lib/client.js`）：`runHistoryRead` 的 failed 分支旧代码只累加 `knowledgeFailed`，不记录 `marker.reason`；现在记录到 `knowledgeReasons`（timeout / empty / invalid-json / llm-error / io …）并写 warn 日志，状态卡新增「原因明细：… ×N」一行（中英文案齐全，未知原因码回退原样显示）。

### Verified

- `test/history-read.test.mjs` 11/11（新增「知识提炼失败原因可见」：timeout/empty/invalid-json 计数 + 视图透出）
- `test/package.test.mjs` 20/20（新增「mergeKnowledge 迁移 knowledge/.auto 提取标记」：成功优先、本机新成功标记不被覆盖、包里成功覆盖本机失败、坏 JSON 跳过、重复导入幂等）
- `test/client-selftest.mjs` 53/53（新增要点编号 01/02/03、无方块角标/箭头布局、原因明细文案与 i18n 断言）

## [1.5.13] - 2027-01-02

### Added

- **记忆包携带周期性对话与未归档对话**（`lib/conversations.js`、`lib/packages.js`、`lib/client.js`）：导出记忆包时，把「周期性对话」∪「未归档对话」的原始会话日志一并打进 zip。周期对话来自 `$DSH_HOME/storages/schedule.json` 的投递目标（`target.sessionId`、`pendingDelivery.targetSessionId`、`deliveryHistory.records[].targetSessionId`、`lastDelivery.targetSessionId`；`involvedSessionIds` 与助手会话不算），未归档对话来自 `storages/workspace.json` 的 `global.archivedSessionIds` 补集；已归档且非周期的对话排除。日志按 16MB 分片存放在 `conversations/<工作区>/<会话id>/session.vN.jsonl[.zstd].pNNN`（不落完整副本，不压缩原文），`package.json` 增加 `conversations` 段与 `counts.conversations / conversationParts / conversationBytes`，内含每个会话的 `category`（periodic / unarchived / both）、分片、整文件 sha256 与 bytes。导入时按分片拼回并校验字节数与 sha256，还原到目标机 `<DSH_HOME>/sessions/` 同形路径：同名同内容跳过、同名不同内容保留本机（`W_CONVERSATION_LOCAL_KEPT`）、新会话写入后若后续步骤失败会回滚新建文件。旧版记忆包（无 `conversations` 段）照常导入；非 `<DSH_HOME>/memory` 形状的记忆根导出给 `W_CONVERSATIONS_SKIPPED`。记忆包界面导出/导入结果与预检会显示对话数量。

### Verified

- 新增 `test/conversations.test.mjs` 10/10：周期会话识别、存储缺失/损坏容错、分片收集与拼回、越界路径拒绝、导出 e2e（manifest/README/分片 sha）、导入 e2e（预览/写入/重复导入 no-op/本机不同内容保留/已归档非周期不还原/无残留 tmp）、旧包兼容、分片 sha 篡改拒绝、失败回滚、buildManifest 兼容。
- 既有回归（见本轮验证记录）：package、vault-migration、root-move、http、client 等测试全部通过。

## [1.5.12] - 2027-01-01

### Fixed

- **旧情节 md『## 摘要』残留英文思考独白**（存量数据；新增 `scripts/repair-md-summary-residue.mjs`）：旧版 md 的摘要区比 `manifest.summary` 早一代（「结果：…」无「需求：」前缀），manifest 后来被重新概括/清洗却没回写 md，导致 4 条旧情节的 md 摘要仍带 `Let me write final answer.` / `Hmm, do not bypass…` 一类独白（`ep-2jtx4r`、`ep-lhomje`、`ep-k8w8ia`、`ep-kns8iz`）。现行 `renderSessionMarkdown` 写的 md 摘要就是 `episode.summary`，本次把 md 摘要区整段写回 `manifest.summary`（其它区段一字不动；12 行纯旧格式截断/空格漂移不碰；`ep-2jtx4r` 的助手英文终答按 `KNOWN_LEGIT` 豁免）。脚本默认 dry-run 零写，`--apply` 先备份到 `archive/backup-md-summary-20270101163121/` 再写并逐行校验「md 摘要 === manifest.summary 且残留 0」。
- 知识草案复核：拒绝 `kn-e0c8529d`（助手在旧对话里的建议性判断，证据全为助手自述；「当时只有 1 条别名」为时点数据已过时），知识库 active 68 / draft 21（全部 rejected）；12-30 自动入库的 `kn-4458c2f2`、`kn-a6935aa2` 经核对与代码事实相符，保留。

### Verified

- 新增 `test/md-summary-repair.test.mjs` 3/3（判据：旧「结果：」残留/新格式残留/豁免；只换摘要区；CLI dry-run 零写 → --apply → 重跑幂等）。
- 全量 `test/*.mjs` 64/64 文件通过（`live-injection-probe.mjs` 为需参数的人工探针，不计）；实机复扫：扫描 76，md 摘要待修 0。

## [1.5.11] - 2026-12-30

### Fixed

- **摘要「结论：」漏掉口头引导语**（`lib/archive.js` `EXPLICIT_CONCLUSION_RE`）：`conclusionOf` 只认「结论：/最终结论：」开头（含 `**粗体**`），遇到「**一句话结论**：」「先说结论：」「总的结论：」就没命中、退回取末尾 1–2 句。实例：`ep-epgwyh`（12-29 巡检草稿）的末条助手文本开头是「**一句话结论**：12-29 巡检修掉了两个实际影响召回质量的 bug…」，末尾是「### 自评」的扣分项；旧摘要因此把扣分项「仓库仍有未提交改动」「下轮建议改白名单思路」当成了结论。现在口头引导语同样识别为显式结论（前缀与粗体照旧剥掉），无标记时行为不变。

### Verified

- `test/decontaminate.test.mjs` 24/24（F14 增补「**一句话结论**：…」与「先说结论：…」两条断言）；`test/selftest.mjs` 200/200。
- 存量数据修复（备份 `archive/backup-20261230-summary-20261230110310/`）：由原始会话日志重刷 5 条（4 条 final：`ep-urkoqf`、`ep-1798z8`、`ep-1s44jcy`、`ep-ogmjga`；1 条 idle 草稿 `ep-epgwyh`），归档时间/pinned 原样保留；`rebuildFromManifest` 后 76 条、triggers 1097 行、一致性 0 问题。新结论示例：`ep-epgwyh` → 「12-29 巡检修掉了两个实际影响召回质量的 bug，清干净了受影响的 5 条旧情节，复核入库 4 条知识草案，全量测试 54/54 通过」；`ep-urkoqf` → 「出现“疯·抖动”的原因不在“字太多”，而在“画布外也在排标签，而且每帧都重新排一遍”」；`ep-1798z8` → 「你的会话数据已经真正从磁盘上删掉了」。
- 知识库复核 7 条待确认草案：确认 4 条（`kn-aeb9778a` 失败自行排查、`kn-285e9822` 东财不可达时代理口径、`kn-3f6af684` 均值回复模型不设个股止损、`kn-76d82f4f` 清理残片必须同时扫摘要本体）；拒绝 3 条（`kn-044431aa` 与习惯「预测输出口径」重复，`kn-0fb7b68f` 失效位规则已被 `kn-cd08c399` 覆盖、午间不预测出自 schedule 提示词且与习惯冲突，`kn-e5204573` 生效边界是助手自拟的临时策略约定）。待确认草案清零。

## [1.5.10] - 2026-12-29

### Fixed

- **free-search 插件的抓取失败通知被当成用户消息**（`lib/protocol.js` `isInjectedMessage`）：网页抓取被拦截时，free-search 插件写入一条 `role=user` 的合成消息（`source={kind:"free-search", form:"notice"}`，正文以 `Parallel fallback is available: web_fetch failed to fetch …` 开头），旧判据漏掉它，进入 `userTexts` 后把话题「需求：」污染成这串提示（实例 `ep-1a3cr1z#t2/#t4`）。现在该 kind+form 整条判注入，并对缺 source 的旧日志按文本前缀兜底；真实用户提问提到该提示不会被误判。
- **摘要「结论：」被末尾附注顶掉**（`lib/archive.js` `conclusionOf`）：末条助手文本正文自带「结论：/最终结论：」（含 `**结论：**` 这类粗体）时，优先取该句（剥掉标记，前缀仍由 `summarize` 统一加）；没有显式结论句时沿用「末 1–2 句」规则。实例：`ep-17qul8v` 旧摘要把「先设置 GitHub 凭据后重试推送」当成结论，新摘要为「已完成「知识抽取与归档状态解耦」的改造并提交到本地：知识不再依赖归档状态…」；另修正 `ep-vha3qy`、`ep-dcc066` 两条旧归档与 `ep-epgwyh`、`ep-17qul8v` 两条草稿。

### Verified

- `test/decontaminate.test.mjs` 24/24（F12 增补 free-search 三种用例；新增 F14 显式结论句）；`test/selftest.mjs` 200/200。
- 存量数据修复（备份 `archive/backup-20261229-summary-20261229110350/`）：按原始会话日志重刷 5 条 episode（`ep-1a3cr1z`、`ep-17qul8v`、`ep-vha3qy`、`ep-dcc066`、`ep-epgwyh`），`rebuildFromManifest` episodes=76 triggers=1096 droppedLines=0；`ep-1a3cr1z` 的话题「需求：」不再出现 `Parallel fallback`，`ep-17qul8v` 的结论已更正。

## [1.5.9] - 2026-12-29

### Changed

- **知识抽取与归档状态解耦**（`lib/auto-knowledge.js`、`lib/index.js`、`lib/history-read.js`、`lib/tools.js`）：`resolveKnowledgeSource` 按「传入原文/快照 → 已有情节 md（含草稿）→ 活会话原文（sessionQuery.readSession）→ 回收站原文（trash-reader）」解析来源，知识抽取不再依赖 `episodes/sessions/<id>.md` 或 manifest 归档行；无任何可读来源才 `skipped(no-source)`。来源写入 `.auto` 标记的 `source` 字段。归档调度 `knowledgeEligibleAfterDigest`：价值门控跳过（`no-value:*`）与 `already-archived` 仍会入队知识，仅空会话/子代理等不抽。空闲触发与回收站监视在仅开启知识抽取、关闭归档时也会运行；`memory_knowledge` 的 `retry-extract` 与历史读取同样走新来源解析。

### Verified

- 新增 `test/knowledge-source-decoupled.test.mjs` 8/8：来源解析 live / trash / draft-episode / null，端到端活会话抽取 done+active 且不写 manifest/episode md、同 hash 重跑幂等、已删除会话从回收站抽取 marker.source=trash、无来源不调模型、资格判定真值表。
- 既有回归：auto-knowledge 29/29、history-read 10/10、idle-digest 20/20、retry-extract 2/2、knowledge 13/13、knowledge-upsert 8/8、knowledge-version-hygiene 13/13、knowledge-provenance 5/5。

## [1.5.8] - 2026-12-28

### Fixed

- **旧版行摘要「结果：」分句残留推理独白**（`lib/reasoning-residue.js`、`scripts/repair-reasoning-summary.mjs`）：12-26 的清理只覆盖了 md『助手结论（摘录）』与 topic 的「结论：」，12-13 的 3 条无原始日志旧归档（`ep-1rwpyml` / `ep-4687wx` / `ep-7bfnld`）的 summary 与 md「## 摘要」里「；结果：…」分句仍是英文思考独白（如 "This full scan in C# is sequential per port… Too slow…"）。新增 `resultClauseOf()` / `stripResultClause()`：只剥「结果：」分句，需求/工具/轮次原样保留，没有干净终答就宁缺毋滥、不编造结论。脚本先备份再重写 manifest 与 md，并用 `rebuildFromManifest` 同步 index 与 triggers；标题/触发词经校验未动。两条经人工复核的正常英文终答显式豁免（`ep-2jtx4r`、`ep-18cgxlu`）。修复后校验 0 问题，复跑预演待修 0，残留扫描只剩豁免项和用户自己的英文提问。

### Verified

- Node v24.22.3 下全量自动套件 53/53 文件通过（45 个 `*.test.mjs` + `selftest` + `client-selftest` + `http-selftest`）；`reasoning-residue` 8/8；`check-manifest` 238 个清单/配置文件无 BOM、230 个 JSON 可解析、54 个模块语法 OK。
- 实机数据：episodes 71、manifest 71、index 71、triggers 1047；`memory_health` ok、issues []、integrity `indexStale:false`、`contaminated:0`；备份在 `archive/backup-reasoning-summary-20261228110428/`。

## [1.5.7] - 2026-12-28

### Fixed

- **DSH 0.4.0-rc.1 升级后插件不加载**（`package.json`）：DSH 桌面端在 12-27 00:14 更新到 0.4.0-rc.1，`engines.dsh` 原为 `>=0.3.0-rc.4 <0.4.0-0`，被宿主兼容性门禁判为 `incompatible-version`，插件整体停用（`memory_*` 工具消失、开场召回块也消失），profile 里却仍显示 enabled。现把 `engines.dsh` 放宽为 `>=0.3.0-rc.4 <0.5.0-0`，peer `@deepseek-ai/dsh-tools` 增加 `|| ^0.4.0-0`；随后对 profile 里的依赖名 `dsh-memory-lite`（它是指向本目录的 link，包名已是 `dsh-memory-spark`）重新启用，三秒内热加载成功，`memory_health` / 召回恢复正常。
- 升级兼容核查（对照 0.4.0-alpha.1~alpha.3 的 upgrade-guide 与 0.4.0-rc.1 源码）：`cordis-event-options` 要求 `ctx.on(..., { prepend: true })` 对象写法，插件早已如此；0.4 仍派发 `workspace/session-archived`（`{ sessionId }`）与 `agent/pre-step`，仍提供 `sessionQuery` / `systemPrompt` / `webServer` 服务；`session/event` 监听与工具定义（`defineTool`）未变。故除版本范围外无需改代码。

### Changed

- README / CONTRIBUTING / SECURITY 的实测宿主版本更新为 DSH `0.3.0-rc.4` 与 `0.4.0-rc.1`（Windows x64 / Node `v24.22.3`）。
- **新增宿主升级兼容自检**（`scripts/check-host-compat.mjs`，`pnpm check` / `pnpm check:host`）：读取本机 DSH 版本（`--host` → `DSH_HOST_VERSION` → `DSH_INSTALL_DIR` → Windows 默认 `app.asar` 路径；纯 node 读不到 asar 时用 `DSH_NODE_EXECUTABLE` 以 `ELECTRON_RUN_AS_NODE=1` 自代理读取），断言它落在 `package.json` 的 `engines.dsh` 内。不满足时退出码 1 并打印处置步骤（先读新版 upgrade-guide、再决定放宽还是适配）；取不到宿主版本时如实跳过、退出 0，不误伤 CI。新增 `test/host-compat.test.mjs` 钉住 semver 预发布比较口径、事故回归（0.4.0-rc.1 必须通过、0.5.0-rc.1 必须拦住）以及 README 记录的实测宿主范围被 `engines.dsh` 覆盖。

### Verified

- Node v24.22.3 下全量自动套件 53/53 文件通过（45 个 `*.test.mjs` + `selftest` + `client-selftest` + `http-selftest`）；`host-compat` 6/6，实跑 `check-host-compat` 读到宿主 `0.4.0-rc.1` 并通过、`--host 0.5.0-rc.1` 正确拒绝并退出 1。
- 实机：`memory_health` 正常返回（情节 71 · 偏好 31 · 习惯 11 · 能力 44 · 知识 72）；召回 200 次命中率 100%、平均 3.7 条 / 234 token、P90 1497 字符；开场召回标记为 `dsh-memory-spark`。

## [1.5.6-taxonomy-v2] - 2026-12-26

### Fixed

- **知识页左侧领域条目被挤成不可读的竖条**（`lib/client.js` `.dml-kn-domain`）：左侧是限高 300px、可滚动的纵向 flex 容器；原先 60 多个领域按钮仍允许纵向收缩，内容超出后被压到几像素高、只剩横向碎线。现在按钮设为 `flex: 0 0 auto` 不参与收缩，逐项保持完整行高，超出时在左栏内滚动；收敛后的 9 个领域可完整展示。
- **知识页点击「丢弃」后条目仍显示**（`lib/http.js`、`lib/client.js`）：存储层拒绝草案时保留 `status:"draft"` 并写 `rejectedAt`，但 `GET /memory-api/knowledge` 漏传这个字段，页面把已拒绝草案重新当成待确认项；同时右侧普通列表只排除了「未拒绝的 draft」，反而把已拒绝的 draft 当成普通条目显示。现在列表接口返回 `rejectedAt`，待确认计数和领域计数都排除已拒绝草案，右侧普通列表只列非 draft。前端经 `POST /memory-api/knowledge`（`action:"reject"`）二次确认后刷新列表，接口成功才显示「已丢弃」；失败时保留原条目、可重试并显示错误 toast，不再显示假成功。

### Changed

- **知识分类从 60 多个模型自创领域收敛为受控主领域＋分面**（`lib/taxonomy.js`、`lib/knowledge.js`、`lib/auto-knowledge.js`）：主领域为软件工程、系统与环境、记忆与检索、文档与办公、数据与统计、设计与多媒体、研究与决策、流程与协作、其他；自动抽取只在前 8 类中选一个主领域，旧域别名在读写边界归一，未知归「其他」。标签和 `claimType` 承担细分；领域与宽标签只在正文证据命中的前提下参与加权，避免仅凭泛词召回无关条目。新增受控迁移脚本 `scripts/migrate-taxonomy-v2.mjs`：本机实库 `--apply` 迁移 74 条，写前备份，旧域保存在别名中，迁移后 74/74 通过一致性校验。
- 新增 `test/taxonomy-v2.test.mjs`（6 项）并接入 `test:all`。既有全量测试回归通过（`test/selftest.mjs` 200/200，其余客户端、HTTP、索引、手动遗忘、语义、卷宗、别名与检索升级等测试全部退出码 0）。

## [1.5.6] - 2026-12-26

### Fixed

- **思考过程（reasoning）被拼进助手正文**（`lib/protocol.js` `messageText`）：真实会话日志里 `assistant/message` 的 `content` 是块数组，`{ type: "reasoning", text: "…" }` 与 `{ type: "text", text: "…" }` 并列；旧 `messageText` 只要块上有 `text` 就拼，于是英文推理独白进入 `assistantTexts`，污染归档摘要「结论：」、话题「结论：」与 md「助手结论（摘录）」（实例：ep-1wtt55v#t1 结论 "No web citations needed…"、ep-epgwyh md 摘录 "Still 945 chars, over 600…"、ep-1s8lyuz md 摘录 "Key must be ASCII snake_case probably…"）。现在只收 `type === "text"` 的块（或未标 `type` 的纯文本块）；`test/decontaminate.test.mjs` 新增 F13。

### Changed（存量数据修复，2026-12-26 实机执行）

- **有原始会话日志的 30 个 episode 按原始日志重刷**（新增 `scripts/repair-reasoning-pollution.mjs`：默认 dry-run，`--apply` 才写，写前备份到 `archive/backup-reasoning-<时间戳>/`）：用 `digestSession` 以原 session 日志重走归档（不触发知识抽取），日志来源除 `~/.dsh/sessions/` 外新增 `~/.dsh/session-trash/`（回收站里还留着 ep-1798z8、ep-urkoqf 两份日志）。实机：digest 成功 30 / 失败 0；`rebuildFromManifest` 后 manifest=68、index=68、一致性问题 0、reasoning 残留 0。
- **没有原始日志的 37 个旧 episode 按文本判据摘除推理独白**（新增 `scripts/repair-reasoning-legacy.mjs` 与 `lib/reasoning-residue.js`，同样 dry-run 默认、写前备份 `archive/backup-reasoning-legacy-20261226122524/`）：`looksLikeReasoning` 识别整段英文推理独白（先剔除 ``` 围栏与 `…` 行内代码再判语言占比与元叙述词；表格/标题等结构化正文与中文正式答复不动）；`splitReasoningPrefix` 只剥「英文推理前缀 + 中文终答」混合块的英文前缀；`looksLikeReasoningConclusion` 用于剥离话题「结论：」里的英文代码/命令碎片。实机：md「助手结论（摘录）」删推理段 66 段（65 整段 + 1 段前缀），保留 9 段干净中文终答；7 个话题的英文结论被剥离（ep-193lj3p#t1、ep-19p24p9#t1–#t4、ep-1r8ompb#t1/#t2），保留其「需求：」；md 话题行、manifest、index、triggers、dossiers 同步；重跑 dry-run 0 待修。中文过程性叙述（如「现在我在做收尾」）没有强判，保留。
- 说明：68 行里共处理 67 行（30 行重刷 + 37 行文本清理；剩 1 行 ep-1gryalg 无摘录且无可识别残留，未动）。

### Verified

- `test/reasoning-residue.test.mjs` 7/7；`test/decontaminate.test.mjs` 23/23（含 F12「合成消息不算用户话」与 F13「reasoning 不进助手正文」）。
- 全量自动套件 60/60 文件通过（`test/live-injection-probe.mjs` 为需传参的人工探针，不计入）；逐条见更新日志 `upd-0044`。
- 实机复核：有日志的 30 行重刷后 reasoning 残留 0（样本残片只出现在正常正文引用里，不算残留）；无日志的 37 行重跑 dry-run 0 待修；`memory_health` 复核结果见 `upd-0044`。

## [1.5.5] - 2026-12-24

### Fixed

- **宿主合成的 user 消息被当成用户诉求**（`lib/protocol.js` `isInjectedMessage`）：会话日志实测宿主还会把以下 role=user 的合成消息送进插件——后台任务完成通知（`source.kind:"tool-jobs"`，正文「background job <id> (…) finished [status: …]」）、目标轮次续跑/完成（`kind:"goal"` / `"tool-goal"`，`<goal_round>` / `<goal_complete>`）、团队自动派活/来信（`kind:"agent-teams"`，`AgentTeams automatic task assignment…` / `AgentTeams message from …`）、其他智能体来信（`kind:"agent-message"`，`Agent … sent a message:`）、子代理结算回调（`kind:"subagent-settled"`，`Background subagent … finished … Its closing message:`）。旧代码只认 `source.kind` 的 5 类注入与审批/模型切换等文本前缀，于是这些消息进入了 `extractFeatures.userTexts`，污染归档摘要的「需求：」、话题「需求：」与 md「用户诉求（摘录）」，目标轮次话题的标题还被打成「Objective: …」。现把来源本身即合成的 4 类（`tool-jobs` / `goal` / `tool-goal` / `subagent-settled`）加入 `INJECTED_SOURCE_KINDS`，并加同口径的文本兜底正则（防旧日志缺 `source`）。`agent-message` / `agent-teams` **不按 kind 整类过滤**——旧日志里真实用户意图也可能带 `source.kind:"agent-message", form:"relay"`（`test/selftest.mjs` D3/D4 的真实形状），整类过滤会把真实诉求丢光；它们与后台任务/目标/子代理通知统一按可识别的文本前缀判（`Agent … sent a message:`、`AgentTeams automatic task assignment…` / `AgentTeams message from …`、`background job … finished`、`<goal_round>`、`<goal_complete>`、`Background subagent … finished`）。`source.kind:"schedule"` 是定时提醒（由 `unwrapScheduledReminder` 解包成提醒正文），不整类过滤。
- **存量话题/摘录清理**（新增 `scripts/repair-synthetic-pollution.mjs`，默认 dry-run、`--apply` 才写、写前备份）：话题「需求：」被合成消息占位时改用话题标题；标题为「Objective: …」的目标轮次话题去掉前缀、需求取 objective 文本；结论末尾粘着的目标轮次英文续写碎片（`." Important. …`）截掉。按 `curate.retriggerTopic` 同口径重算该话题 `triggers/domains`，md 话题行重写，md「用户诉求（摘录）」里合成消息开头的段落删除，同步 `archive/manifest.jsonl` 与 `index/episodes.jsonl`。实机清理：**10 个话题（6 份 md 的 10 条话题行）+ 8 份 md 的 9 个合成摘录段**（合计动 12 份 md）；备份 `archive/backup-synthetic-20261224/`；重跑 0 待修。单条 topic 里若还混有真实诉求（非整条合成）该脚本不动，保留待人工处理。

### Verified

- `test/decontaminate.test.mjs` 22/22（含新增 F12「后台任务/目标轮次/团队消息不算用户话」与 repair 脚本 dry-run → apply → 幂等断言）。
- 全量自动套件结果见更新日志 `upd-0043`。

## [1.5.4] - 2026-12-23

### Fixed

- **`memory_health` 的「知识」条数把已软删除条目也算进去**（`lib/health.js` `healthReport`）：旧实现用 `listKnowledgeIds(root).length`，它以目录是否存在为准（`lib/knowledge.js` `listKnowledgeIds` 只按 `KN_ID_RE` 过滤目录名），`status:"deleted"` 的知识目录仍在磁盘上，于是体检报 67 条、而用户可见知识索引只有 65 条（active 49 + draft/rejected 15 + frozen 1）。改为与 `knowledgeNoEvidence`/`knowledgeLegacy` 同口径：只数 `knHeads` 里 `status !== 'deleted'` 的条目（`knAlive.length`）。`test/health-accuracy.test.mjs` 的 H-05 断言随之从 4 改为 3（fixture 含 1 条 deleted）。

### Verified

- `test/health-accuracy.test.mjs` 7/7；全量测试 59/59 文件通过（`test/live-injection-probe.mjs` 是需传两个参数的人工探针，不在自动套件内，不计入）。
- 实机：`memory_health` 复测 `counts.kn` 由 67 变 65；同时清掉一处遗留备份文件 `episodes/sessions/ep-aa2j1r.md.bak-20261221-t6repair`（12-21 修 t6 残留污染时的备份，非索引数据）。

## [1.5.3] - 2026-12-23

### Added

- **手动重抽历史会话的自动抽取**：`memory_knowledge` 新增 `action: "retry-extract"`（需 `sessionId`；与 `close/rollback` 同口径，走注入的 LLM 服务）。对已归档会话忽略旧的 `.auto` 失败标记与每日预算重跑一次自动抽取，结果按 `ignoreBudget` 口径返回（created/activeIds/draftIds/skipped/rejected/model/outputTokens）。用于旧协议 bug 期间归档的会话补抽，不依赖重新归档。

### Fixed

- **单日升版上限在本地日界（00:00–08:00，东八区）失效**（`lib/knowledge.js` `closeKnowledge`）：当天已发生的 settled 记录用 `String(r.at||'').startsWith(localDayOf(now))` 比较——`r.at` 是 UTC ISO 串，于是凌晨时段当天计数恒为 0，第 4 次结算不被拦。改为 `localDayOf(r.at) === day`。测试 `knowledge.test.mjs` 的 V35 断言在深夜才暴露此问题，现 13/13 通过。
- **自动抽取输出预算不足**：`callExtractLlm` 在 `max-tokens` 下归类为 `truncated` 是真截断。实机对某条历史记录以 2400 token 重抽得到 `failed(truncated)`，把预算抬到 8000 后重跑得到 `done`（outputTokens 2736）。`AUTO_DEFAULTS.maxOutputTokens` 与 `resolveKnowledgeSettings` 的 `autoMaxTokens` 默认值 2400 → 8000。

### Verified

- `test/auto-knowledge.test.mjs` 29/29、`test/knowledge.test.mjs` 13/13、`test/retry-extract.test.mjs` 2/2；全量 51 个测试文件 exit 0（见同日运行记录）。
- 存量补抽（2026-12-23 实机，逐个顺序执行 `memory_knowledge retry-extract`）：`knowledge/.auto` 共 64 个旧标记 → 重抽后 `done` 34、`none` 26、无法处理 4（这 4 个会话的 episode 在 manifest 与 `episodes/sessions/` 中已不存在，标记保持旧样）。34 个 `done` 中 `created` 合计 49 条（草案 44、直接 active 5）；模型判 `knowledge: []` 或全部条目被门禁拒绝（G6-params 64、G8-confidence 19、G7-evidence 3、G4-vague 3）。索引由 16 条（active 15 + frozen 1）变为 65 条（active 20、draft 44、frozen 1）。
- 知识区实机配置：`config.json` 的 `knowledge.autoMaxTokens` 已写 8000（当前进程靠此值生效；新默认值需重载/重启后对无配置项的环境生效）。
- 已知残留：15 条 1.5.2 之前的 active 知识只有会话级 provenance（`kind:"session"`、备注「非引文」），没有逐字引文——`memory_health` 仍会把它们报为「无证据的 active 知识」。本轮不自动补引文（避免把非原文句子硬挂成引文），保留原样待人工/后续处理。
- 草案人工复核（2026-12-23，逐条 `memory_knowledge confirm/reject`）：44 条草案 → **确认入库 29 条、拒绝 15 条**（拒绝保留 draft 记录、不参与注入）。入库标准：可验证且可跨会话复用；拒绝原因分五类——与已固化偏好/习惯/知识重复或重叠（3 条）、实现快照或排障经过（3 条）、一次性评估/个案/版本绑定（7 条）、任务临时状态（1 条）、证据不足的推测（1 条）。复核后索引：active 49（带逐字引文 34、仅会话出处 15）、draft 15（全部为已拒绝）、frozen 1。

## [1.5.2] - 2026-12-22

### Fixed

- **自动知识抽取的 LLM 调用按真实流协议解析**（`lib/auto-knowledge.js` `callExtractLlm`）：请求的 `messages[].content` 由裸字符串改为 `[{ type: 'text', text }]` 内容块数组、`tools: []`、去掉未声明的 `purpose`（宿主只接受已声明用途，否则拒绝请求）；响应循环新增独立的 `usage` 块、`block-end` 文本兜底，`finish` 改为读顶层 `chunk.reason`（旧代码读 `chunk.finish.reason`，永远拿不到），`error` / `aborted` 原因映射到 `llm-error` / `timeout` 并带出 `failure.message`，`max-tokens` 归类为 `truncated`。这是 `.auto` 标记 64/64 失败且 `reason:"empty"` 的根因：真实错误原因全被读成空，抽取产出 0 条。
- **价值门 LLM 复核同样的协议错配**（`lib/value-gate.js` `classifyByLlm`，默认关闭分支）：同样改为内容块数组、顶层 `reason`、独立 `usage` 块与 `block-end` 兜底；错误/中止返回 `llm-error` / `timeout` 并带 `failure.message`。

### Verified

- `test/auto-knowledge.test.mjs` 29/29（假流事件改为真实协议形状 + 新增请求协议断言、顶层 error / aborted 两条）；`test/value-gate.test.mjs` 16/16（新增 `classifyByLlm` 真实协议两条）；`test/*.test.mjs` + `test/*-selftest.mjs` + `test/selftest.mjs` 共 **55/55 文件 exit 0**。
- 说明：此前 10 天累计的 64 条 `knowledge/.auto/*.json` 失败标记是存量记录，旧会话不会自动重抽；修复在之后归档的会话上生效，本次尚未实机验证到新的抽取产出。

## [1.5.1] - 2026-12-21

### Fixed

- **能力元数据不再混入模型推理残片**：`summarizeCapability` 的 `description` 只保留「需求 / 实现 / 工具 / 轮次」四段，不再把最后一条助手文本以「结果：」拼进去。实测 5 个存量能力的描述里是 "Now final answer in Chinese… Should mention…" 这类独白（`stripReasoningResidue` 只能剥掉首句，剩下仍是残片），根因在这里。
- **旧版召回块正文不再被当成用户诉求**：v1.x 召回块正文首行是「命中 N 条（词法 trigger/title/tag）。…」，`stripRecallBlocks` 之前不认这种行，把正文第一行当成用户真正说的话，整块召回正文原样留进 `userTexts`（草稿 ep-epgwyh 的「需求：命中 10 条…」即此例）。现在这类行与「调用 N 条记忆」同等视为召回块正文。
- **定时提醒的宿主包装解开成真实提醒文本**：新增 `unwrapScheduledReminder`（`lib/archive.js`）。`[SCHEDULE REMINDER] … reminder_prompt_json: "…"` 与 `[SCHEDULE REMINDER BATCH] … reminders_json: [{…reminder_prompt…}]` 之前被当成用户诉求写进草稿摘要（ep-1wtt55v）；现在 `extractFeatures` 只留 prompt 正文，解不开的包装整条丢弃。
- **宿主切模型提示不算用户消息**：`[model changed: assistant turns above this point were generated by …]`（role=user）现在在 `isInjectedMessage` / `cleanUserText` 中被识别为宿主注入。

### Changed（存量数据修复，2026-12-21 实机执行）

- 5 个描述被推演残片污染的存量能力改名并按修正后的描述重写一版（脚本正文逐字节沿用、`syncIndexes` 重建触发词）：cap-0e5c83cc→cap-e93a90fb「管理记忆保险箱并迁移敏感信息」、cap-41f10f8b→cap-dfaa16c1「加密存储记忆敏感信息」、cap-9f2d2728→cap-847b5784「回归测试记忆召回精度」、cap-d7602adc→cap-2f6a1d0f「自测记忆保险箱与恢复口令界面」、cap-c23a8fd9→cap-483cd510「运行记忆评估基准」。旧 id 目录无残留；后续 `memory_curate` 干跑能力侧 0 变更。

### Verified

- Windows / Node v24.22.3：46 个 `test/*.test.mjs` 全绿（含新增的 3 条回归：旧版「命中 N 条」正文行整块剥空、块后真实正文保留、定时提醒单条/批量解包）；`capability-name` 10/10、`curate` 23/23、`decontaminate` 20/20。
- 存量修复（2026-12-21 实机）：终稿 ep-aa2j1r 的话题 `ep-aa2j1r#t6` 摘要去掉被污染的 `需求：` 段（只剩 `结论：…`，修改前备份为 `*.bak-20261221-t6repair`），同步重写会话底稿中的该话题行并 `rebuildFromManifest` 重建索引/触发词/卷宗（61 个情节、940 个触发词）。4 条旧情节标题不按 `memory_curate` 干跑建议改回（其中一条建议标题会退化为「重试一下」）。
- 已知残留：草稿 ep-epgwyh / ep-1wtt55v 的旧摘要与话题待下次空闲结晶按新解析自动刷新。

## [1.5.0] - 2026-12-21

### Added

- **长请求多意图检索**：`planQueryIntents` 按完整句界、显式换行或「逗号＋递进连接词」拆出最多 3 路（可配置 2–4）；普通逗号、句内并列和过短碎片不拆。每路复用原有检索与证据门槛，再用同类名次的加权 RRF 融合；同一文档跨路命中累加，最后统一应用全局上限、字符预算、会话去重、能力记账和遗忘过滤。
- **可关闭与可调参数**：`multiIntent` 默认 `true`，`multiIntentMaxParts` 默认 3，`intentRrfK` 默认 60；`multiIntent:false` 完全走旧单路路径。单意图请求不额外检索。
- **可移植多意图评测与新回归**：新增 `eval/multi-intent.mjs`（`pnpm run eval:multi`）及 `test/retrieval-upgrade.test.mjs`（`pnpm run test:retrieval`，纳入 `test:all`），仅用合成夹具，不读取或修改真实记忆。

### Changed

- **有界词法缓存**：`lexical.tokenize` 缓存大小写归一后的纯切词结果，FIFO 上限 4096 条、返回冻结数组；不缓存文档或排序结果，无失效竞态。真实库热态短采样单路检索 p50 16.21→11.59 ms（约 -28%，仅本机描述性数据）。
- **评测夹具修正**：新多意图评测不再调用发布型 `upsertKnowledge` 把夹具中状态为 `superseded` 的旧咖啡说法重新建成 active，与真实库只加载活跃知识的口径一致。

### Verified

- Windows / Node `v24.22.3`：`test/retrieval-upgrade.test.mjs` 6/6 通过；既有 44 题评测 Hit@1/@3/@5 与 MRR 均保持 0.8788、硬负例误注入 0/11、严格微精度 0.9688，中位 3.224 ms（单次描述性样本）。
- 多意图合成评测 11 请求/23 期望：单路召回 20/23（86.96%）、注入 22、微精度 90.91%、中位 3.478 ms；多意图召回 22/23（95.65%）、注入 23、微精度 95.65%、中位 7.257 ms。召回净增 2 条、额外注入未增加；每请求多路检索的毫秒开销与召回收益已如实列出。
- 口语句式「紧张得睡不着」对应的睡眠知识仍是剩余漏召回，属于词法改写局限；既有 `extra ep-succulent-root` 在开关两态都出现，不是本次多意图新增。

## [1.4.2] - 2026-12-21

### Fixed

- **概览触发词不再出现跨词碎片**：继 1.4.1 修复能力后，本次统一修复概览中情节（EP）与独立话题的自动生成。旧归档路径对中文标题做停用字切段和滑窗 bigram、对正文/摘要抽高频双字，导致「将知识放入记忆中」变成「将知 / 识放 / 放入 / 入记」、「为什么网上有人说…」变成「人说 / 忆插 / 人工智」；卷宗又把成员触发词二次切成 bigram。现在情节、话题与卷宗只保存按标点分出的完整可读短语、独立产品名和领域词；截断在英文词中间、未闭合 Markdown、占位标题及非完整的分句尾不会进入触发词，不再从正文抽碎片。
- **三类来源统一且幂等**：新归档（`lib/archive.js`）、话题切分（`lib/topics.js`）、卷宗投影（`lib/dossier.js`）、整理器与存量迁移共用同一可读短语规则；卷宗指纹纳入成员触发词，清理后会重建。查询端词法分词保持不变，整句仍可被「走势复盘」「设置菜单」「掩码」等自然问法命中。
- **存量定向清理**：新增幂等 `rebuildStoredEpisodeTriggers`（支持 `dryRun`），只重建 manifest 情节及话题的触发词、同源领域分类和标签，再同步索引、卷宗与向量；不改标题、摘要、原文、内容哈希、ID、归档时间、状态或版本。对真实库清理前备份原 manifest 与 index。61 条情节全部更新（其中 16 条含话题重算、12 条同源重分类）；概览父情节触发词 783→305（唯一 472→180），话题 820→305（唯一 496→167），纯双字中文触发词从父情节 525 处/330 种降到 88 处/32 种、话题从 651 处/398 种降到 86 处/32 种，剩余为领域词或正常词（记忆、统计、网络、任务等）。二次试跑变更 0。

### Verified

- Windows / Node `v24.22.3`：`node --check` 检查修改模块通过；`test/curate.test.mjs` 23/23 通过（新增整句/混排/标题截断/残缺英文尾词/Markdown 残段、存量迁移试跑不写盘、保留原文与状态、派生索引同步、二次幂等）。全量 48 个测试入口（核心 200/200、客户端 51/51、卷宗 8/8、话题 12/12、召回精度 5/5 组、去污 18/18，其余套件）全部退出 0。
- 真实库迁移前后逐条对账：61 行的 id、标题、摘要、内容哈希、归档时间、状态及所有话题 id/标题/摘要完全一致，无差异；备份位于工作区 `_backups/memory-overview-triggers-before-cleanup-20261221`。热重载插件后实时检索「走势复盘」「设置菜单」「权重保留」仍命中对应情节；运行中的 Desktop 概览与抽屉已显示「对走势进行分析 / 同时对上一轮的结果进行复盘 / 将知识放入记忆中」等完整短语，偏好/习惯/知识/能力计数保持 28/10/15/44。

## [1.4.1] - 2026-12-21

### Fixed

- **能力触发词不再切成半截词**：旧版把中文任务名按滑动双字（bigram）切成触发词，导致「跑检索基准并扫参数曲线」显示为「跑检 / 检索 / 索基 / 基准 / 准并 / 并扫 / 扫参 / 参数」。现在按标点/空白保留完整可读任务短语和独立产品名，脚本名只保留经词表翻译的功能词；脚本文件名与滑窗碎片不再进入新生成的能力触发词。召回端词法分词不变，仍可命中「检索」「参数」。
- **存量定向清理**：新增幂等的 `rebuildStoredCapabilityTriggers`，只重建能力的触发词及相关领域元数据，不改会话标题、偏好或能力版本号；写回 README 时同步清单摘要。实际清理本机 42 个旧能力（44 个中 2 个原本已符合），能力数保持 44、版本全部可读，触发词从 296 降为 198，纯双字中文触发词从 207 降为 60（剩余均为召回、来源、统计、网络等正常词）。

### Verified

- `node --check` 通过；`test/curate.test.mjs` 21/21 通过（新增可读短语、混排任务名、试跑不落盘、正式迁移幂等与清单完整性用例）；定向迁移二次试跑变更数为 0。
- 运行中界面：目标能力显示「跑检索基准并扫参数曲线 / 检索 / 检索与调研」；实时检索「检索基准扫描参数」「回填知识来源」「校验技能名称」仍分别命中对应能力。

## [1.4.0] - 2026-12-21

### Added

- **逐条手动遗忘**：偏好、习惯、记忆情节、能力、知识详情抽屉新增「手动遗忘此条」，必须先看到影响说明并点「确认遗忘」；只作用于当前单条，不提供批量删除，不自动连带遗忘由同一会话提炼出的能力或知识。
- **可恢复清单**：侧栏记忆页新增「已遗忘」标签，列出被手动撤下的条目与时间，可逐条「恢复」。情节恢复原终稿/草稿状态，偏好与习惯恢复原 id 与内容（同键已有新值时明确拒绝覆盖），能力搬回活跃库，知识恢复为删除前的 active/draft 状态。
- **统一状态与接口**：新增 `POST /memory-api/forget`（`action=forget|restore`；遗忘需 `confirm=true`）、`GET /memory-api/forgotten`；`GET /memory-api/state` 增加顶层 `forgottenCount`，不改变既有 `counts` 键集。核心实现为 `lib/forget.js`，恢复快照在 `archive/forgotten.json`，操作流水在 `audit/manual-forget.jsonl`。

### Changed

- **遗忘不是只藏一条列表行**：偏好/习惯写 raw 墓碑，情节写 manifest 墓碑，知识写 `status=deleted` 版本，能力软归档搬入 `capabilities/.archived/`；同时从触发倒排、活跃索引、卷宗、脑图缓存和本地语义向量中剔除目标 id，并刷新统计。原有时间衰减/自动归档、硬删除接口与显式回滚语义保持兼容。
- **防杂质复活**：索引重建、`memory_rebuild replay`、历史会话主动读取、待执行知识抽取、能力自动重抽均跳过已手动遗忘对象；手动遗忘的知识方法在自动抽取计划里记为 `forgotten` 跳过，手动遗忘的能力凭归档标记及其名称形成粘性命中，恢复后才重新允许写入。
- **明确的恢复边界**：手动遗忘是活跃面剔除而非安全擦除；原始会话/版本与审计仍留在本机磁盘。公开版本号更新为 `1.4.0`。
- **测试与文档**：`test:all` 纳入新回归 `test/manual-forget.test.mjs`；客户端补两类 UI 用例（确认/取消入口、恢复页、六标签与中英文案）。

### Verified

- Node `v24.22.3` / Windows：`node --check lib/client.js` 通过；新增手动遗忘回归 6/6 通过；核心自测 200/200、索引过期 13/13、客户端 51/51、HTTP 59/59、历史读取 10/10、语义 164/164、存量整理 19/19、卷宗 8/8、召回精度 5/5 组、别名 29/29、自动知识 27/27；逐文件运行全部 `test/*.test.mjs` 45 套退出码均为 0，另核对改名兼容 8/8 组、记忆包 19/19 与清单自检通过。
- 运行中的 Desktop 宿主：重载后侧栏显示六个标签（新增「已遗忘」）及恢复说明空态；打开现有偏好详情可见「手动遗忘此条」，点击后展开红色「确认遗忘 / 先不忘」二次确认。实测一条现有偏好经界面遗忘后立即从活跃列表消失并提示可恢复，随后经统一恢复接口恢复：原 id、正文与触发词可读，活跃偏好计数回到 28、缺失登记清空为 0（`updatedAt` 随恢复刷新）。未在真实库上批量遗忘或执行安全擦除。

## [1.3.0] - 2026-12-21

### Added

- **首次使用引导**：第一次打开记忆面板（设置或侧栏）自动出现四步引导，说明记忆用途、记忆类型与数量、浏览/配置分工，并在末步选择是否读取历史会话。完成状态保存在记忆根的 `.onboarding.json`，跳过或关闭后不再自动弹出。
- **重播引导**：设置 → 记忆 → 使用引导可随时重播；只重开讲解界面，不重置首次标记、不自动读取历史、不改写已有记忆。
- **历史会话主动读取**：设置 → 记忆提供「读取历史会话」入口，首次引导末步也可直接启动。扫描本机现存与已归档会话，接入既有归档管线；新会话生成情节并从原文提取可复用能力/技能，已归档或已有终稿的会话可复用已有情节、补齐能力，并按现有门槛提炼方法与知识。未配置模型时如实显示知识跳过原因，不把会话读取或能力成功误报为知识成功。
- **后台进度与可控重试**：读取任务按会话顺序执行、单条失败隔离，状态可查询/停止，进程中断后如实标记 interrupted；可再次主动读取做增量补齐，依靠既有内容哈希与标记避免重复创建。
- **状态与接口**：`GET /memory-api/state` 返回 onboarding 与 historyRead；新增 `POST /memory-api/onboarding`、`POST /memory-api/history/read`（start/cancel）与 `GET /memory-api/history/read`。
- **文案变量插值**：客户端翻译层展开 `{i}`、`{n}`、`{done}`、`{total}` 等占位符，修复引导页码、读取进度与统计摘要显示原始占位符的问题。

### Changed

- **记忆界面职责拆分**：侧边栏「记忆」恢复为纯浏览页面（全览、统计、概览、技能、知识、搜索与详情），不再显示根路径、迁移、AUTO 开关、索引告警/重建、导入导出、保险箱或维护诊断；设置 → 记忆只保留配置与维护，包括主开关、记忆位置、历史读取、重播引导、记忆包、保险箱恢复口令、打开目录与高级诊断。
- 手动历史读取不受后台自动知识抽取每日会话配额限制，但仍复用同一套解析、证据门槛、草稿/生效与幂等标记；后台自动抽取的预算与既有行为不变。
- 归档与知识抽取新增可复用的补提入口及结果计数，供历史读取如实汇总新增、提升、未变、跳过与失败；公开版本号更新为 `1.3.0`。

### Verified

- Node `v24.22.3` / Windows：核心自测 200/200、索引过期 13/13、客户端 49/49、HTTP 59/59、历史读取 10/10、语义 164/164、存量整理 19/19、卷宗 8/8、召回精度 5/5 组、别名 29/29、自动知识 27/27（各为对应测试脚本报告）。
- 运行中的 Desktop 宿主实机复核：侧栏记忆页只显示浏览区；设置页显示记忆位置/开关/历史读取/重播引导/记忆包/保险箱/维护按钮；重播引导四步均可显示，页码、运行进度变量正确替换，末步读取/暂不读取两个选择及禁用态完成按钮可见。未在真实记忆库上触发批量读取或修改真实偏好。

## [1.2.0] - 2026-12-20

### Added

- 可复放的合成召回评估：`eval/data.json`（44 题：33 正例 + 11 硬负例）与 `eval/run.mjs`；保存冻结 1.1.8 基线与 1.2.0 的相邻对照结果到 `eval/results/`。
- 1.2.0 评估报告 `docs/p0-p1-baseline-recall-2026-12-20.md`，包含指标口径、逐项结果、冷启动/低召回局限与负结果。

### Changed

- 召回补漏：恢复部分中文短触发词与精确词法命中的有效召回。
- 召回收紧：降低弱证据偏好、别名匹配以及泛泛偏好问句造成误注入的概率。
- 自动知识：草稿升级改用本地校准证据，不再只接受模型自报的置信度。
- `package.json`：补全 repository/homepage/bugs、files、prepack 检查、engines（含 DSH 实测范围）与 publishConfig；公开版本号统一为 `1.2.0`。
- 运行时最低 Node.js 调整为 `>= 22.13`，与仓库使用的 pnpm `11.28.5` 要求一致。
- **统一更名为 `dsh-memory-spark`**：包名、插件注册名、配置条目 `memory-spark`、记忆面板标题/CSS 命名空间、发布链接与许可证署名均改用新名；保险箱加密绑定值保持不变。旧 `<!-- dsh-memory-lite:recall -->` 标记、旧裸注入标题仍识别并清理，旧 `plugin: dsh-memory-lite` 记忆包仍可导入；新写入统一用 `dsh-memory-spark`。新增 `pnpm run test:rename` 与 `pnpm run test:package` 兼容回归。

### Fixed

- Windows 记忆根校验不再因 8.3 短文件名中的 `~`（例如 CI 临时目录 `RUNNER~1`）误判为非绝对路径；仍拒绝未展开的独立 `~` 路径段。
- 记忆卷宗标题改为取成员公开的整条触发词，并在同分时按码点稳定排序；不再因机器 ICU 中文排序不同而出现「件优 / 化缓」等跨词 bigram 碎片，两次构建及跨机器结果一致。

### Verified

- 同一合成 44 题、同一固定时钟、相邻独立进程（语义与重排关闭）：

  | 指标 | 1.1.8 冻结基线 | 1.2.0 |
  |---|---:|---:|
  | Hit@1 / @3 / @5 | 0.8485 | 0.8788 |
  | MRR | 0.8485 | 0.8788 |
  | 硬负例误注入 | 2/11 | 0/11 |
  | 正确 / 总注入条数 | 30/38 | 31/32 |
  | 严格微平均精度（下界） | 0.7895 | 0.9688 |

- 维护者在 Node `v24.22.3` / Windows 上运行全部测试文件（43 套）并通过；公开文档里的 `pnpm run test:all` 只列主要 10 套，不等同于全量结果。
- GitHub Actions 的 Windows × Node 22 / Node 24 矩阵已在远端通过清单与语法检查、核心自测、主要回归和合成评估（首轮 run `50633476502`，提交 `cbeaa35`）；后续改动以对应提交的 Actions 结果为准。

### Known limitations

- 这是合成回归而非盲测或真实任务 A/B；没有同题竞品横评。
- 改写类召回仍为 3/6，词法检索对语义改写、跨语言同义表达的能力有限；本轮不是语义召回突破。
- 延迟与 token 数字是描述性粗估，不构成性能或成本承诺。
- 普通记忆仍为本地明文；保险箱的可用性与恢复能力依赖操作系统和恢复口令，详见 [SECURITY.md](SECURITY.md)。
- npm registry 上的 `dsh-memory-lite@0.1.2` 属于另一位维护者的项目，不是本项目；本项目已改用 `dsh-memory-spark`，但本次改名不等于已向 npm 发布，发布前不要执行 `npm install dsh-memory-spark`。

# dsh-memory-spark

面向 [DeepSeek Harness](https://github.com/deepseek-ai) 的长期记忆插件：把**归档后的对话**变成可复用的历史记忆。默认全程在本机运行，普通检索与自动注入**不需要云端 API key**。

> 当前版本：**1.2.0**（2026-12-20）。本版由 `dsh-memory-lite` 更名为 `dsh-memory-spark`，避免与 npm 上他人已发布的同名包混淆。这是面向公开仓库重写的用户文档；旧版逐日开发记录不再随包发布。

## 它解决什么问题

| 场景 | 行为 |
|---|---|
| 新对话开局 | 从最后一条有效用户消息做词法召回；**命中才注入**，并附上使用者偏好 / 习惯的压缩侧写 |
| 旧对话归档 | 后台把归档会话整理为摘要、标题、触发词与话题，不阻塞归档钩子 |
| 用户纠正旧偏好 | `memory_correct` 写入新值并保留旧记录的 superseded 状态，召回优先新值 |
| 查某个具体记忆 | `memory_search` / `memory_read` 按需下钻；索引可从 raw 真相与 manifest 重建 |
| 管理知识、技能与敏感凭据 | 提供知识版本与证据门控、可复用能力脚本，以及独立的本地加密保险箱 |
| 看插件在做什么 | 记忆面板提供检索、统计、概览、技能、知识，以及「缸中之脑」记忆关系图 |

## 当前实测：1.2.0 相对冻结的 1.1.8

数据来自 [`eval/data.json`](eval/data.json)：**44 条合成回归题**（33 正例、11 硬负例）。同一机器、同一 Node `v24.22.3`、同一固定时钟，相邻独立进程复放冻结 1.1.8 与 1.2.0；语义检索与重排均关闭。

| 指标 | 1.1.8 冻结基线 | 1.2.0 |
|---|---:|---:|
| 正例 Hit@1 / @3 / @5 | 0.8485 | 0.8788 |
| MRR | 0.8485 | 0.8788 |
| 硬负例误注入 | 2 / 11 | **0 / 11** |
| 正确 / 总注入条数 | 30 / 38 | 31 / 32 |
| 严格微平均精度（下界） | 0.7895 | **0.9688** |
| 平均注入估算 token（`chars / 4`） | 44.11 | 38.86 |
| 中位检索耗时（仅描述） | 3.017 ms | 受机器负载波动，不用于速度结论 |

**怎么读这张表：**

- 这是**回归测量**，不是盲测、真实流量、真实下游任务收益或竞品横评。
- 增益主要来自精确词法补漏与减少误注入，**不是语义理解突破**：改写类仍为 3/6。
- 额外命中不一定无关，因此 precision 是严格下界；token 为粗估，不是真实 tokenizer 计数；延迟差太小且随运行波动，不能宣称加速。更名后用同一语料复跑，Hits、MRR、误注入与 precision 不变；估算 token 因注入标题改用 `dsh-memory-spark` 从 38.75 变为 38.86（四舍五入）。
- 复现命令见下文；完整口径、逐题结果与已知失败见 [1.2.0 评估报告](docs/p0-p1-baseline-recall-2026-12-20.md)（报告保留更名前的测量快照）。

## 安装与启用

**当前已验证的安装方式是从本地源码目录加载。** 需要：

- DeepSeek Harness **0.3.0-rc.4**（当前唯一实测宿主版本；`engines.dsh` 暂限 `>=0.3.0-rc.4 <0.4.0-0`）；
- Node.js **>= 22.13**（实测 `v24.22.3`；pnpm `11.28.5` 要求）；仓库使用 pnpm `11.28.5`。

```powershell
git clone https://github.com/JumpX3-flash/dsh-memory-spark.git
cd dsh-memory-spark
pnpm install
```

然后在 DSH 的 `plugin_manager`（或设置 → 插件）里加载克隆目录的绝对路径：

```text
plugin_manager install_bundle  target = <克隆目录的绝对路径>
```

开发时修改 `lib/*.js` 后重载：

```text
plugin_manager set_plugin  target = include:memory-spark  enabled = true
```

`onnxruntime-node` 是可选依赖，只用于可选的本地语义检索 / 重排；不安装时默认词法检索照常工作。本地语义模型不随仓库或 npm 包分发。

> 当前 GitHub 仓库为 **Private 预备状态**；npm registry **尚未发布** `dsh-memory-spark`。经浏览器核对，曾计划的 `dsh-memory-lite` 已被另一位维护者的项目占用（npm 上为 `0.1.2`，不属于本项目），所以本项目改用 `dsh-memory-spark`。维护者公开仓库并实际发布 npm 后，才能把 registry 安装视为对公众可用；在发布前不要执行 `npm install dsh-memory-spark`。

## 从 dsh-memory-lite 开发快照迁移

- 数据仍放在同一个记忆根（默认 `~/.dsh/memory/`），升级不需要重命名目录；保险箱格式与加密绑定值保持兼容，旧密码与恢复口令继续使用。
- 新版本一律写入 `<!-- dsh-memory-spark:recall -->` 召回标记；清理与防重复注入同时识别旧的 `dsh-memory-lite` 标记，旧归档不会被当成新的用户正文重复污染，也不会重复注入。
- 记忆包的 `plugin` 字段写出 `dsh-memory-spark`，导入仍接受旧的 `dsh-memory-lite`；导出格式 `dsh-memory-package` 的格式版本不变。
- DSH 的插件条目 id 从 `memory-lite` 改为 `memory-spark`。升级旧 profile 时先停用旧条目，再安装/启用以 `dsh-memory-spark` 为名的 bundle，避免两个包同时注入；不要为改名而删除或重写记忆根。

## 数据放在哪、安全边界是什么

- 默认记忆根为 `~/.dsh/memory/`，可用 patch 里的 `root` 覆盖。普通记忆是本地明文 JSONL / Markdown，方便备份、检索与迁移；**不要把明文根目录当秘密仓库**。
- 密码、恢复口令、API key 等敏感内容有独立的**加密保险箱**（Windows 上使用 DPAPI，可选恢复口令），不要把它们写进普通偏好或知识。
- 自动召回会把相关记忆送入**当前对话模型**；这是功能本身，也是主要的信息出口。云端模型服务商能看到被注入的内容。
- 普通检索默认只在本机运行。只有启用了可选的本地语义 / 重排运行时才会加载本地 ONNX 模型；详情请直接读 `lib/` 源码，能力与限制以此版本实现为准。
- 升级或实验前先备份记忆根目录。**不要为了测试向真实 `~/.dsh/memory/` 写入**：评估与测试使用临时根目录。

更细的隐私、部署与漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 配置速览

`cordis.patch.yml` 中的默认条目：

```yaml
- insert:
    - id: memory-spark
      name: dsh-memory-spark
      config:
        enabled: true
        root: ''
```

常用召回配置（`root` 为空表示使用默认根）：

```yaml
- id: memory-spark
  config:
    enabled: true
    root: ""
    recall:
      threshold: 3
      maxPrefs: 8
      maxEpisodes: 5
      maxChars: 1600
    archive:
      enabled: true
      debounceMs: 1000
```

运行期开关（如临时暂停自动召回与归档）保存在 `~/.dsh/memory/config.json`，可通过记忆面板的 `AUTO ON / OFF` 切换；暂停不会删除数据。

## 本地开发与验证

在仓库根目录运行（Windows PowerShell 示例；确保 `node` 与 `pnpm` 已在 `PATH`）：

```powershell
pnpm install
pnpm run check        # 清单、UTF-8 BOM、JSON 与 lib 模块语法
pnpm test             # 核心 selftest
pnpm run test:all     # 主要 10 套回归；语义相关用例需对应运行时
node eval/run.mjs --label local   # 44 题有效召回回归，写入被 gitignore 的本地结果
```

`test:all` 不等于仓库全部测试。维护者在本机另行逐文件跑过全部 `test/*.test.mjs`（43 套）并核对退出码；其中 `pnpm run test:rename` 固定新品牌、旧召回标记/旧注入标题清理与旧记忆包兼容，`pnpm run test:package` 覆盖记忆包合并与版本门禁。GitHub Actions 的 Windows × Node 22/24 工作流验证清单、自测、主要回归、改名兼容、记忆包测试与合成评估，结果以对应提交的 [Actions](https://github.com/JumpX3-flash/dsh-memory-spark/actions) 为准。不要因此宣称其他平台已认证；请使用临时目录或本仓库自带 harness，不要指向真实记忆根。

贡献前先读 [CONTRIBUTING.md](CONTRIBUTING.md)。发布步骤、打包审计和外部账号前置条件见 [docs/RELEASING.md](docs/RELEASING.md)。

## 目录速览

```text
lib/                运行时后端、浏览器 UI、检索与保险箱实现
test/               自测与回归；部分为仅维护者运行的本地探针，不进入公开仓库
eval/               合成有效召回评估语料、运行器与冻结结果
scripts/            发行前清单检查等小型公开工具
docs/               当前评估报告与发布说明；内部实验日志与截图不公开
.github/            GitHub Actions 的 Windows × Node 22/24 验证工作流
cordis.patch.yml    DSH bundle 安装条目
pnpm-workspace.yaml  pnpm 11 的依赖构建脚本许可（onnxruntime-node）
```

## 版本与许可

- 版本变更见 [CHANGELOG.md](CHANGELOG.md)。
- 许可证为 [MIT](LICENSE)；版权署名为 `dsh-memory-spark contributors`。

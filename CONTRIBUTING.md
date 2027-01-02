# 参与 dsh-memory-spark 开发

感谢愿意改进这个插件。提交变更前请先开 issue 描述问题与复现方式；涉及安全漏洞时不要开公开 issue，改用 [SECURITY.md](SECURITY.md) 的私下渠道。

## 环境

- Node.js >= 22.13（pnpm `11.28.5` 要求；维护者在 `v24.22.3` 上实测）；
- pnpm（与 `package.json` 的 `packageManager` 对齐，当前 `11.28.5`）；
- DSH `0.3.0-rc.4` ~ `0.4.0-rc.1`（实测宿主版本；0.4.0-rc.1 自 1.5.7 起验证）。

```powershell
pnpm install
pnpm run check
pnpm test
pnpm run test:all
node eval/run.mjs --label local
```

`pnpm run test:all` 是精选的 10 套主要回归，不是仓库所有测试的自动发现器。提交前至少跑与你改动相关的测试；维护者会用临时根逐个运行全部公开测试文件并检查退出码。

## 测试与真实记忆隔离

- 默认根 `~/.dsh/memory/` 是用户真实记忆，**只读**用于诊断；任何测试都必须用临时根，例如 `fs.mkdtempSync(path.join(os.tmpdir(), 'dml-...'))` 后调用 `ensureLayout(root)`。
- 不要将真实记忆原文、导出记忆包、真实会话截图、访问令牌、个人用户名路径提交进仓库或附在 issue 中。分享诊断信息前先脱敏；安全报告走私下渠道。
- 测试中的 `sk-...`、`ghp_...`、邮箱、证件号样例行是**合成夹具**，不是可用凭据。
- 评估只读取仓库内的合成语料并写到结果目录；`--label local` 的运行产物默认被忽略，不应提交。

## 源码与数据约定

- 源码使用 **UTF-8 无 BOM + LF**，改动后运行 `pnpm run check`（同时检查 lib 模块语法与清单）；不要用 PowerShell 的 `Set-Content` / 重定向写含中文源码，它们可能引入 BOM 或 GBK 重编码。
- 真相只追加（`appendJsonl`），派生文件可以整份原子重写（`writeAtomic`）。派生索引（`episodes/`、`index/`、`preferences.jsonl`、`archive/manifest.jsonl`）应能由 `preferences.raw.jsonl` 与 `archive/manifest.jsonl` 经 `memory_rebuild` 重建。
- 写派生失败必须可见：带 `throwOnError:true` 的关键路径要抛出，其余至少让 `fsHealth()` 记录。动过派生索引就刷新索引指纹（`lib/fs.js` 的 `refreshIndexFingerprint`），避免 `indexStale` 漏报。
- 新写入只使用 `dsh-memory-spark` 品牌；`dsh-memory-lite` 只保留为旧归档/旧召回标记/旧记忆包的只读兼容名，不要再扩散到新功能或文档标题。保险箱 `AAD` 是冻结加密域常量，不得跟着改名。改动涉及这些边界时运行 `pnpm run test:rename` 与 `pnpm run test:package`。

## 提交补丁

- 小步、聚焦一个行为变化；不要提交 `.release-local/`、`bench/`、内部设计日志、临时脚本或备份。
- 修 bug 时补一个会在旧行为上失败的回归测试，并确认修改后通过。涉及默认召回、注入条件或数据迁移时，同时运行相关评测并说明前后差异；不要把单轮合成回归分数写成泛化结论。
- 提交信息用祈使句说明改动，例如 `fix: avoid injecting weak-evidence preferences`。
- 首次向本仓库提交即表示同意以 [MIT License](LICENSE) 贡献，除非你在补丁中明确声明不同条款。

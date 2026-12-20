# 1.2.0 发布手册（dsh-memory-spark）

本仓库的公开面是**保守白名单**：只提交运行时源码、测试、合成评估、公开文档和少量脚本。不会把维护者的真实记忆、内部评测日志、截图或备份带上 GitHub。

> 当前状态（2026-12-20，更名后）：插件名、DSH 插件条目与文档统一为 `dsh-memory-spark`；运行时仍兼容旧 `dsh-memory-lite` 的召回标记、归档清理与记忆包，保险箱加密绑定值不变。GitHub **Private** 仓库 `JumpX3-flash/dsh-memory-spark` 保存 `main`。更名提交的门禁与远端 CI 结果见下方「本次更名验证记录」；**npm 尚未发布**。`dsh-memory-lite` 是另一位维护者的 npm 包（`0.1.2`，`wenshui330/dsh-memory-lite`），与本项目无关，禁止把本项目的 tarball 用旧名发布。`dsh-memory-spark` 的 npm 可用性须在发布前由维护者再次确认，不能把“本地已改名”写成“已上架 npm”。

## 1. 发布前本地门禁

在仓库根目录，确保 Node（>= 22.13）和 pnpm 11.28.5 已在 `PATH` 中：

```powershell
node --version                 # 期望 >= 22.13（本地已验证 v24.22.3）
pnpm --version                 # 期望 11.28.5
pnpm install --frozen-lockfile
pnpm run check                 # 清单、UTF-8 BOM、JSON/YAML、lib 语法
pnpm test
pnpm run test:all
pnpm run test:rename           # 新品牌、旧召回标记清理、旧记忆包兼容
pnpm run test:package          # 记忆包合并、回滚与版本门禁
node eval/run.mjs --label local
```

- 任何失败先停下修，不要 `--no-verify` 或带病发布。
- 评估不是 CI 的绝对数值门禁：它测的是小型合成回归，不是真实流量 SLA；与冻结基线的差距要人读报告确认。CI 会重跑并上传结果供比较。
- 确认 `git status --short` 与 `git ls-files` 只含公开白名单。特别确认没有 `bench/`、内部 `docs/`、`.release-local/`、真实导出、截图、日志或 `.env`。
- `pnpm run test:all` 仅主要 10 套。维护者发布前还需用临时根逐个执行 **全部公开 `test/*.test.mjs` 与自测脚本**并检查退出码；本机 1.2.0 在 Node `v24.22.3` 上全量公开测试通过 43 套 `test/*.test.mjs`（另有独立自测脚本）。远端 CI 会在 Windows 的 Node 22 与 Node 24 上重跑清单、核心自测、主要回归、改名兼容、记忆包测试与合成评估；其它平台和 Node 版本仍需单独验证。

## 2. 构建并审计 npm tarball

```powershell
pnpm pack --pack-destination .release-local
tar -tzf .release-local/dsh-memory-spark-1.2.0.tgz
tar -xOf .release-local/dsh-memory-spark-1.2.0.tgz package/package.json
```

`prepack` 会自动运行 `scripts/check-manifest.mjs`。检查 tarball：

- `package/` 下应仅含 `lib/`、`README.md`、`CHANGELOG.md`、`SECURITY.md`、`LICENSE`、`cordis.patch.yml`、`package.json`；没有 `test/`、`eval/`、`bench/`、`docs/`、`.release-local/`、`.git/` 或 `node_modules/`。
- 包内 `package.json` 必须是 `"name": "dsh-memory-spark"`，`cordis.patch.yml` 的条目必须是 `id: memory-spark` / `name: dsh-memory-spark`；`lib/vault.js` 的 `AAD_PAYLOAD` / `AAD_PASSPHRASE` 仍是冻结的 `dsh-memory-lite` 历史值，这是兼容要求，不是漏改。
- tarball 与解包后的 `lib/`、`README.md` 等均不得出现真实用户名目录、凭据、记忆原文或旧 `dsh-memory-lite` 的安装命令（兼容层注释与冻结 AAD 除外）。不得夹带旧名 tarball；`.release-local/` 是本地忽略目录，旧构建不得用于发布。
- 随机抽查 `lib/` 中无真实用户名、绝对用户目录、凭据或记忆原文。`onnxruntime-node` 只是 `optionalDependencies`，不应把原生二进制打进 tarball。
- 记录 tarball 的 SHA-256 与大小到发布记录（不是必须进仓库）。
- `package.json`、`CHANGELOG.md` 与 git tag 三处版本必须一致，当前均为 `1.2.0`；改名后以 `v1.2.0` 指向的新提交（见下）为唯一预备发布提交。

可用 `npm publish --dry-run` 作为第二重检查，但它不是已执行发布的证据；实际安装以 `npm publish <已验证的tgz>` 为准。

## 3. GitHub 仓库与远端验证

本项目曾用预备名 `dsh-memory-lite` 创建 Private 仓库并验证 CI。确认 npm 同名属于他人后，2026-12-20 将 GitHub 仓库与本地包统一改名为 `dsh-memory-spark`；旧 URL 由 GitHub 重定向，本地与文档改用规范地址：

```powershell
git remote set-url origin https://github.com/JumpX3-flash/dsh-memory-spark.git
git ls-remote --heads origin
```

- 首次推送由 Git Credential Manager 经浏览器授权，令牌只保存在本机凭据管理器，绝不写进仓库或聊天。Actions 使用仓库自带的 `.github/workflows/ci.yml`，Windows × Node 22/24；本次更名还运行 `test:rename` 与 `test:package`。
- 保留 `.github/workflows/ci.yml` 的只读权限与验证/评估职责，不自动发布 npm。当前只有 Windows 的 Node 22 / 24 证据，不能写成其他平台已认证。
- Dependabot alerts 与 automated security fixes 已在旧名仓库启用；改名后按新 URL 复查。**Private vulnerability reporting 需在仓库 Settings → Security 核实是否可用**（此前私有库 API 返回 404，设置页未见入口）；公开前再检查。
- `v1.2.0` 在旧名时期曾指向未发布的预备提交。既然 1.2.0 尚未发布到 npm 且未对公众发布，改名完成后应把该 annotated tag 重指向包含品牌兼容的最终提交并重推 tag，避免 tag 安装仍加载旧名插件。只处理本项目自己的未发布 tag；不要动他人仓库或 npm 上他人的 `dsh-memory-lite@0.1.2`。
- 最终提交的远端 CI 全绿后才宣称可发布，并在发布记录写明提交 SHA、tag 指向与 Actions run。公开仓库、创建 GitHub Release 或执行 `npm publish` 都需要维护者另行明确确认；改名、私有推送与验证本身不等于公开发布。

### 本次更名验证记录

- 更名后提交：`main` 与 annotated tag `v1.2.0` 指向同一提交，以 `git ls-remote origin refs/heads/main refs/tags/v1.2.0 "refs/tags/v1.2.0^{}"` 为准（避免在提交内容里自引用哈希）。
- 本地（Node `v24.22.3` / Windows）：`pnpm run check` 通过（51 个模块语法 OK）；核心自测 200/200；43/43 个 `test/*.test.mjs` 按文件逐个退出码 0，其中改名兼容 8/8 组、记忆包 19/19 组；合成评估 44 题复跑成功，主指标不变。tarball 审计为 57 个文件，仅含 `lib/` 与六个顶层公开文件，清单与运行记录留在本地忽略目录。
- GitHub Actions：以改名后仓库该提交的 `Node 22 / Windows` 与 `Node 24 / Windows` 两个作业为准；工作流已新增 `pnpm run test:rename && pnpm run test:package` 步骤，结果与评估 artifact 见 [Actions](https://github.com/JumpX3-flash/dsh-memory-spark/actions)。

## 4. 发布 npm（新名可用性确认且维护者显式确认后）

> **发布前检查**：在 npm 确认 `dsh-memory-spark` 的归属与可用性；`dsh-memory-lite` 已属于其他项目，不能使用。下面的命令是待维护者确认后才可执行的预备步骤，本轮未执行，也不代表已通过远端安装验证。

不要代用户输入口令、令牌、OTP，也不要把它们回显到终端或记忆。先由维护者在浏览器确认 `dsh-memory-spark` 可用，并在自己的 npm 账号启用 2FA / 准备 automation 或 granular token。

```powershell
npm whoami
npm publish .release-local\dsh-memory-spark-1.2.0.tgz --access public
npm view dsh-memory-spark@1.2.0 version dist.tarball dist.integrity
```

- 若 `dsh-memory-spark` 已被占用，停止并重新确认名称，不要擅自使用相似名字混淆，也不要回退去用他人的 `dsh-memory-lite`。
- 本仓库 CI 当前只做验证与评估，不自动发布；本版采用人工本地发布，npm provenance 尚未配置。后续可改 npm Trusted Publishing (OIDC) 并撤销长期 token。
- 已验证的安装方式仍是本地源码路径加载；发布 registry 后建议在干净 DSH 环境做一次从 registry tarball 安装冒烟测试，再把 registry 安装命令写进 README。不要提前承诺未验证的远程安装流程。
- 事故处置优先 `npm deprecate dsh-memory-spark@1.2.0 "<原因>"` 并发布修复版本；避免依赖不可逆的 unpublish。若发现问题出在旧名预备包，它从未发布，只需撤回本地旧 tarball/旧 tag，不可对 npm 上他人的 `dsh-memory-lite` 执行任何写操作。

## 5. 版本号升级清单（下一版）

1. 更新 `package.json.version`、`CHANGELOG.md` 新条目、公开评估报告链接/名称与必要的 README 数字。
2. 重跑门禁与全部测试、评估和 tarball 审计。
3. 初始提交并推送；CI 通过后打 `vX.Y.Z` tag，再由维护者显式发布 npm。
4. 发布后验证 registry 上的版本、integrity 与干净环境安装；记录已知限制，不把合成回归当真实任务成绩。

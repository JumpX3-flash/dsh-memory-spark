# 1.2.0 发布手册

本仓库的公开面是**保守白名单**：只提交运行时源码、测试、合成评估、公开文档和少量脚本。不会把维护者的真实记忆、内部评测日志、截图或备份带上 GitHub。

> 当前状态（2026-12-20）：已创建 GitHub **Private** 仓库并推送 `main`；[Actions](https://github.com/JumpX3-flash/dsh-memory-lite/actions) 的 Windows × Node 22 / Node 24 验证已在 `cbeaa35`、`d193682` 上通过。Dependabot alerts 与 automated security fixes 已启用；**Private vulnerability reporting 尚未启用**（当时私有库 API 返回 404，设置页未见入口），在仓库公开或发布前需再检查该项。**npm 发布尚未执行：`dsh-memory-lite` 已被另一位维护者的包占用（npm 页面显示版本 `0.1.2`，仓库为 `wenshui330/dsh-memory-lite`），当前名称不可发布。** 需先由维护者确认新包名并同步元数据、运行时注册名与文档，再重跑门禁；不得用同名包或故意相似名称混淆。

## 1. 发布前本地门禁

在仓库根目录，确保 Node（>= 22.13）和 pnpm 11.28.5 已在 `PATH` 中：

```powershell
node --version                 # 期望 >= 22.13（本地已验证 v24.22.3）
pnpm --version                 # 期望 11.28.5
pnpm install --frozen-lockfile
pnpm run check                 # 清单、UTF-8 BOM、JSON/YAML、lib 语法
pnpm test
pnpm run test:all
node eval/run.mjs --label local
```

- 任何失败先停下修，不要 `--no-verify` 或带病发布。
- 评估不是 CI 的绝对数值门禁：它测的是小型合成回归，不是真实流量 SLA；与冻结基线的差距要人读报告确认。CI 会重跑并上传结果供比较。
- 确认 `git status --short` 与 `git ls-files` 只含公开白名单。特别确认没有 `bench/`、内部 `docs/`、`.release-local/`、真实导出、截图、日志或 `.env`。
- `pnpm run test:all` 仅主要 10 套。维护者发布前还需用临时根逐个执行 **全部公开 `test/*.test.mjs` 与自测脚本**并检查退出码；本机 1.2.0 已在 Node `v24.22.3` 上通过 42 套。远端 CI 会在 Windows 的 Node 22 与 Node 24 上重跑清单、核心自测、主要回归与合成评估；其它平台和 Node 版本仍需单独验证。

## 2. 构建并审计 npm tarball

```powershell
pnpm pack --pack-destination .release-local
tar -tzf .release-local/dsh-memory-lite-1.2.0.tgz
tar -xOf .release-local/dsh-memory-lite-1.2.0.tgz package/package.json
```

`prepack` 会自动运行 `scripts/check-manifest.mjs`。检查 tarball：

- `package/` 下应仅含 `lib/`、`README.md`、`CHANGELOG.md`、`SECURITY.md`、`LICENSE`、`cordis.patch.yml`、`package.json`；没有 `test/`、`eval/`、`bench/`、`docs/`、`.release-local/`、`.git/` 或 `node_modules/`。
- 随机抽查 `lib/` 中无真实用户名、绝对用户目录、凭据或记忆原文。`onnxruntime-node` 只是 `optionalDependencies`，不应把原生二进制打进 tarball。
- 记录 tarball 的 SHA-256 与大小到发布记录（不是必须进仓库）。
- `package.json` 的版本、`CHANGELOG.md` 与 git tag 三处必须一致，当前均为 `1.2.0`。

可用 `pnpm publish --dry-run` 作为第二重检查，但它不是已执行发布的证据；实际安装以 `npm publish <已验证的tgz>` 为准。

## 3. 创建 GitHub 远端并首次推送（需要用户账号操作）

1. 在 GitHub 账号 `JumpX3-flash` 下创建空仓库 `dsh-memory-lite`；建议先 Private。**不要**勾选自动生成 README、.gitignore 或 LICENSE，避免首次推送冲突。
2. 本地已初始化 Git 并创建初始提交。确认 `git log -1 --stat` 与 `git status --short` 无误后，添加远端并推送：

   ```powershell
   git remote add origin https://github.com/JumpX3-flash/dsh-memory-lite.git
   git branch -M main
   git push -u origin main
   ```

   首次 HTTPS 推送可能弹出 Git Credential Manager 的浏览器登录/授权；令牌只保存在本机凭据管理器，绝不写进仓库或聊天。
3. 在仓库 Settings → Actions 确认允许 Actions；Settings → Security 启用 **Private vulnerability reporting**（`SECURITY.md` 依赖它）。公开前审阅 Actions 结果与仓库可见文件列表，确认后将可见性切为 Public。
4. 等待 `.github/workflows/ci.yml` 在 Windows 上通过，再创建并推送版本标签：

   ```powershell
   git tag -a v1.2.0 -m "dsh-memory-lite 1.2.0"
   git push origin v1.2.0
   ```

   可在 GitHub Releases 用该 tag 发布说明；请如实写明是首个公开源码预备版、平台范围与词法召回局限。

## 4. 发布 npm（名称确定且维护者显式确认后）

> **当前阻塞（2026-12-20）**：`https://www.npmjs.com/package/dsh-memory-lite` 已存在且属于其他项目，不是本仓库尚未发布的版本。下面的旧名命令仅记录流程，在改名并重新打包、审计之前**不可执行**。

不要代用户输入口令、令牌、OTP，也不要把它们回显到终端或记忆。先由维护者在浏览器确认拟用新包名可用，并在 npm 账号启用 2FA / 准备 automation 或 granular token。

```powershell
npm whoami
npm publish .release-local\dsh-memory-lite-1.2.0.tgz --access public
npm view dsh-memory-lite@1.2.0 version dist.tarball dist.integrity
```

- 若名称已被占用，停止并改名（影响 `package.json`、README、`cordis.patch.yml` 的 `name`/文档链接等），不要擅自使用相似名字混淆。
- 本仓库 CI 当前只做验证与评估，不自动发布；本版采用人工本地发布，npm provenance 尚未配置。后续可改 npm Trusted Publishing (OIDC) 并撤销长期 token。
- 已验证的公开安装方式仍是本地源码路径加载；发布 registry 后建议在干净 DSH 环境做一次从 registry tarball 安装冒烟测试，再把 registry 安装命令写进 README。不要提前承诺未验证的远程安装流程。
- 事故处置优先 `npm deprecate dsh-memory-lite@1.2.0 "<原因>"` 并发布修复版本；避免依赖不可逆的 unpublish。

## 5. 版本号升级清单（下一版）

1. 更新 `package.json.version`、`CHANGELOG.md` 新条目、公开评估报告链接/名称与必要的 README 数字。
2. 重跑门禁与全部测试、评估和 tarball 审计。
3. 初始提交并推送；CI 通过后打 `vX.Y.Z` tag，再由维护者显式发布 npm。
4. 发布后验证 registry 上的版本、integrity 与干净环境安装；记录已知限制，不把合成回归当真实任务成绩。

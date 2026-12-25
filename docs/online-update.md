# 网页、桌面端与服务器更新

## 1. 当前运行的版本

在「设置 → 版本与更新」查看版本。网页从 `GET /api/version` 读取版本、提交和构建号。页面检测到新的网页构建后会提示刷新。正在输入或执行操作时，等操作结束再刷新。

## 2. PC

Windows 安装版和 macOS 客户端读取各自的更新清单。Windows 免安装包与开发模式没有 NSIS 安装记录。需要确认更新源时，检查[客户端配置](../pc/src/build-config.js)和[签名设置](pc-update-signing.md)。

### 2.1 `shell-fingerprint.json` 与 `chisabotShell` / `chisabotClient` 分流机制

[pc/scripts/shell-fingerprint.js](../pc/scripts/shell-fingerprint.js) 驱动桌面端两级更新分流：

- **构建期产物**：`pc/src/shell-fingerprint.json` 已在 `pc/.gitignore` 中忽略、不提交进 Git。每次打包前由 `prepare-release-build.js --configure` 运行 `--write` 现场生成并打入 `app.asar`，打包后再由 `--finalize-manifest` 运行 `--stamp` 将同源指纹写入 `latest.yml` / `latest-mac.yml`（若两者不一致则直接失败中止）。
- **两级指纹与客户端决策（[pc/src/updater.js](../pc/src/updater.js)）**：

| 清单字段 | 计算范围 | 运行时更新行为 |
| --- | --- | --- |
| `chisabotShell` | 图标（`build/icon.ico`、`build/icons/*.ico`、`assets/icon.png`、`assets/tray-*.png`）、`build/installer.nsh`、`pc/package.json` 外壳键白名单（`appId`/`asar`/`win`/`nsis`/`electronLanguages`）、`electron` / `electron-builder` 及原生依赖版本 | 与本机不同（或显式传入 `--full` 写入 `fullInstall: true`）时，Windows 端走**完整重新安装**（不带 `--updated`，以 `/S --force-run` 重建快捷方式并刷新图标缓存） |
| `chisabotClient` | `chisabotShell` + `pc/package.json#dependencies` + `pc/src/` 与随包内置 `app/`、`shared/` 源码（排除生成文件与单测） | 远端版本更高但 `chisabotShell` 与 `chisabotClient` 均未变化时，说明本次发版仅改了服务端或在线网页，桌面端**跳过安装包下载**，由网页提示平滑刷新 |
| 仅 `chisabotClient` 变化 | 外壳未变、客户端逻辑变化 | 走常规静默安装或替换更新（Windows `--updated /S` 保留快捷方式；macOS 由 Squirrel.Mac 替换 `.app`） |

### 2.2 macOS 原地自动更新

macOS 客户端在**已使用开发者证书签名**且更新源提供 `SHA256SUMS` 时，使用原地更新流程（`pc/src/mac-update.js` + `pc/src/updater.js` 的 `macInPlace` 分支），不再依赖 Squirrel.Mac：

1. 读取更新源 `latest-mac.yml`（沿用现有更新源、Ed25519 清单验签与 `chisabotClient` 指纹分流语义），解析 zip 安装包地址；
2. 下载同目录的 `SHA256SUMS`（兼容 `SHA256SUMS.txt`），按文件名取 64 位十六进制 SHA-256；
3. 下载 zip 到 `.app` 同卷暂存目录，流式计算 SHA-256 并与 `SHA256SUMS` 比对，不一致立即删除并拒绝安装（`ERR_SHA256`）；
4. 使用 `ditto -x -k --noqtn` 解压，校验压缩包内恰好一个 `.app`；
5. 校验 `Contents/Info.plist`：`CFBundleIdentifier` 与当前应用一致、`CFBundleShortVersionString` 与清单版本一致、`CFBundleExecutable` 存在且可执行；
6. 校验代码签名：`codesign --verify --deep --strict` 通过，且签名身份（Team ID / 证书 Authority）与当前 `.app` 一致，拒绝 ad-hoc/未签名包（`ERR_CODESIGN`）；
7. 安装时原子交换 `.app`（macOS 使用 `NSFileManager replaceItemAtURL`，其他环境/测试使用同卷 rename 序列），失败自动把备份换回原位置（`ERR_SWAP` / `ERR_ROLLBACK`）；启动时若发现目标缺失而备份存在，会自动恢复备份；
8. 交换成功后重新打开新版本并退出旧进程；退出时安装（`installOnQuit`）只交换不重启。

**安全禁用与提示**：

- 未签名（ad-hoc 或没有证书）或不在可写 `.app` 目录（如 App Translocation）时，`supported = false`，状态带 `disabledReason` / `disabledMessage`，更新页与通知提示「自动更新已安全禁用，请手动下载安装」，不会下载或替换应用；
- 已签名但更新源未提供 `SHA256SUMS`（或未列出对应 zip）时，同样不执行原地更新，降级为手动下载提示（`macUpdateDisabled: "sha256sums-missing"`）；
- 未配置更新源时 `disabledReason = "unconfigured"`，不发起任何更新请求。

`SHA256SUMS` 示例（每行 `<sha256>  <文件名>`，文件名只接受 basename）：

```text
3f1c...  ChisaBot-0.1.225-arm64-mac.zip
9a2e...  ChisaBot-0.1.225-x64-mac.zip
```

## 3. 服务器

管理后台将请求放入队列。宿主机更新器负责拉取 main、比较构建依赖、备份和切换镜像，应用容器无需挂载 Docker 套接字。发起请求后查看任务的最终结果，再核对当前提交。具体操作见[部署手册](deploy.md)，客户端打包见[发版流程](release.md)。

发布后可选启用健康门（`deploy/updater/release-gate.sh`）：在观察窗口内采样容器健康、`/health`、`/api/version` 与聚合健康，给出 `GO` / `HOLD` / `WAIT`。默认关闭且不阻塞更新流程；在 `config.env` 设置 `CHISABOT_RELEASE_GATE=1` 启用，设置 `CHISABOT_RELEASE_GATE_ENFORCE=1` 时 `HOLD` 会自动回滚。详见[部署手册 5.4](deploy.md#54-发布后健康门deployupdaterrelease-gatesh)。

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

安装器默认按「仅为我安装」（HKCU `/currentuser`）落盘，静默运行（`--updated /S` 与 `fullInstall` 的 `/S --force-run`）钉死已有安装形态、不跨模式：只要 HKCU 有安装记录，静默更新/完整重装都不会因残留的 HKLM 键触发 UAC，也不会把 per-user 安装翻成 per-machine。仅当用户在交互向导里主动从「为所有用户安装」切回「仅为我安装」时，才会先弹中文确认并提权运行旧的全用户卸载器，再落 HKCU。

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

### 2.3 桌面端安全回退

macOS 原地更新成功后保留上一版本作为**回退载荷**（`pc/src/update-rollback.js` + `pc/src/updater.js` + `pc/src/mac-update.js`）：

1. **备份旧版**：交换新 `.app` 之前，先把当前已安装的旧 `.app` 用 `ditto -c -k --sequesterRsrc --keepParent` 归档到 `<userData>/update-rollback/releases/<id>/payload.zip`，清单记录 `scheme`、版本、Bundle ID、SHA-256、大小和旧版本声明的数据格式读取能力；只有新版本原子交换成功后才原子写入 `pending.json`。交换失败会清理暂存目录，不会覆盖上一份仍有效的回退记录。
2. **显式确认门**：更新窗口只有在存在待回退版本时才显示「重启回退」；点击后主进程弹出原生确认框，写清**目标版本、当前版本、数据兼容性**以及只替换应用二进制。用户必须点「重启回退」才会调用 `rollback({ confirmed: true })`；点取消、关闭更新窗口、普通退出（`before-quit` / `installOnQuit`）都不会安装或交换回退载荷。普通退出只处理已下载并通过校验的**新版本**更新。
3. **回退校验（fail-closed）**：
   - 归档 SHA-256 用 `crypto.timingSafeEqual` 常量时间比较，不一致立即拒绝（`ERR_ROLLBACK_HASH`）；
   - 解压后校验唯一 `.app`、`Contents/Info.plist` 的 Bundle ID / 版本 / 可执行文件；
   - `codesign --verify --deep --strict` 通过，且 Team ID / 证书 Authority 与当前应用一致；失败拒绝（`ERR_CODESIGN`）；
   - 若回退清单带 Ed25519 签名，则用内置 `update-keys.json` 公钥验签，签名不符/缺公钥一律拒绝（`ERR_ROLLBACK_SIGNATURE`）；
   - 任一失败都保持当前应用完整，不替换、不执行未通过校验的旧包。
4. **数据安全**：回退只替换应用二进制，绝不删除、降级、覆盖或迁移 `userData`、聊天记录、配置与数据库。回退前读取 `<userData>/local-server/pgdata/data-format.json` 与旧版本 bundle 内 `DATA_FORMAT.reads`；如果当前格式高于旧版本可读上限，或无法确认旧版本读取能力，阻止回退并提示先备份数据目录、升级回当前版本或从升级前备份恢复（`ERR_DATA_FORMAT` / `ERR_DATA_FORMAT_UNKNOWN`）。即便如此，旧版本启动时仍会再次执行自身的 `data-format` fail-closed 检查。
5. **原子替换与恢复**：回退与更新共用同一套原子交换（macOS `NSFileManager replaceItemAtURL`，其他/测试环境使用可恢复的备份 rename 序列）；交换失败自动恢复备份，启动时若目标缺失会把 `.backup-*` 备份换回，避免留下半截二进制。回退成功后清理已消费的 `pending.json`。
6. **平台与发布签名链边界**：当前只有 macOS 开发者证书签名的原地更新启用回退。Windows NSIS 安装包当前不代码签名，因此不会执行「信任磁盘上任意旧 exe」的回退路径。新版本和回退目标都依赖发布链：macOS Developer ID 证书与 `codesign`、`latest.yml` / `latest-mac.yml` 的 Ed25519 签名、`update-keys.json` 公钥表、`SHA256SUMS` 缺一不可；本地 Linux 测试只能行为验证归档/哈希/清单/确认门/交换恢复逻辑（通过注入 archive、codesign、atomicReplace 等依赖），真实 `ditto`、`codesign`、`NSFileManager replaceItemAtURL` 与 Developer ID 签名必须在 macOS 签名构建/发布环境验证，不能由本机测试伪造。

## 3. 服务器

管理后台将请求放入队列。宿主机更新器负责拉取 main、比较构建依赖、备份和切换镜像，应用容器无需挂载 Docker 套接字。发起请求后查看任务的最终结果，再核对当前提交。具体操作见[部署手册](deploy.md)，客户端打包见[发版流程](release.md)。

服务器发布门禁继续由 [deploy/updater/verify-release.sh](../deploy/updater/verify-release.sh) + [verify-release.mjs](../deploy/updater/verify-release.mjs) 校验签名发布清单（与桌面端共用 `update-keys.json` 公钥格式），回滚仍由管理后台显式入队 `request.sh rollback` → `rollback.sh` 执行，并与部署锁、DSH 兼容检查、健康检查和失败恢复兼容；桌面端安全回退不改变服务器更新队列。

发布后可选启用健康门（`deploy/updater/release-gate.sh`）：在观察窗口内采样容器健康、`/health`、`/api/version` 与聚合健康，给出 `GO` / `HOLD` / `WAIT`。默认关闭且不阻塞更新流程；在 `config.env` 设置 `CHISABOT_RELEASE_GATE=1` 启用，设置 `CHISABOT_RELEASE_GATE_ENFORCE=1` 时 `HOLD` 会自动回滚。详见[部署手册 5.4](deploy.md#54-发布后健康门deployupdaterrelease-gatesh)。

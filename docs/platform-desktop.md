# 桌面端平台要求与打包说明（Windows / macOS）

本文档补充 [docs/release.md](release.md) 与 [docs/release-checklist.md](release-checklist.md)，覆盖最低系统要求、Electron 版本、macOS TCC 权限、安装包体积预算与签名/公证入口。

## 1. 最低系统要求

| 平台 | 最低版本 | 架构 | 内存 | 磁盘 | 网络 |
| --- | --- | --- | --- | --- | --- |
| Windows | Windows 10 1809（build 17763）及以上 / Windows 11 | x64 | 4 GB（本地模式建议 8 GB） | 2 GB 可用空间 | 可访问 ChisaBot 服务器；在线更新需访问 GitHub Releases |
| macOS | macOS 12 Monterey 及以上 | Apple Silicon（arm64）与 Intel（x64） | 4 GB（本地模式建议 8 GB） | 2 GB 可用空间 | 同上 |

- `pc/package.json` 的 `build.mac.minimumSystemVersion` 固定为 `12.0`，与上表一致。
- Electron 45 内置 Node 24.x；本地内置服务端启动时会校验 `process.versions.node >= 24.9.0`，不满足时给出明确错误（`pc/src/local-server/manager.js`）。
- Linux 桌面端当前不在官方构建矩阵内；Linux 用户请使用自托管 Web 端（见 [docs/platform-selfhosted.md](platform-selfhosted.md)）。

## 2. Electron 版本与安全补丁

- 当前固定 `electron@45.8.2`（Chromium 156 安全补丁 / Node 24.24）。升级时同步更新 `pc/package.json` 与 `pc/package-lock.json`，并运行 `bun run test:pc` 与打包冒烟。
- Electron 45 的官方支持窗口约到 2027-04；到期前需规划升级到下一个受支持大版本。
- 建议在仓库启用 Dependabot/Renovate 跟踪 `electron`、`electron-builder`、`electron-updater` 与 `runtime/dsh` 依赖。

## 3. macOS TCC 用途说明与权限处理器

`pc/package.json` 的 `build.mac.extendInfo` 已声明：

- `NSMicrophoneUsageDescription`：语音听写与语音通话；
- `NSAppleEventsUsageDescription`：桌面智能体通过 `System Events` 执行用户授权的键盘/窗口自动化；
- `NSScreenCaptureUsageDescription`：窗口截图与桌面状态展示；
- `NSCameraUsageDescription`：网页视频/摄像头请求（默认拒绝）。

主进程 `pc/src/main/app-context.js` 为每个会话分区安装 `setPermissionRequestHandler` / `setPermissionCheckHandler`（策略在 `pc/src/main/permission-policy.js`）：

- 仅信任当前激活的 ChisaBot 服务器 origin；
- `media` 只允许音频（`mediaTypes` 必须全部为 `audio`），macOS 上会先调用 `systemPreferences.askForMediaAccess("microphone")`；
- 允许服务器页面的 `notifications`、`fullscreen`、`clipboard-read`；
- 拒绝 `display-capture`、`geolocation`、`usb`、`serial`、`hid`、`midi` 等其余权限。

回归测试：`node --test pc/test/platform-permissions.test.js`。

## 4. 安装包体积预算与打包布局（PLAT-07）

- 打包脚本按目标架构分别暂存 `runtime/dsh` 原生依赖：macOS arm64 与 x64 各自只携带对应 `@deepseek-ai/libreoffice-kit-darwin-*`，不再把两份 LibreOffice 打进每个 `.app`；目标原生包存在时裁剪约 145MB 的 `libreoffice-kit-wasm` 回退包；`node-pty` 只保留目标平台/架构的预编译产物，`.pdb` 调试符号一律不进包。
- 打包布局（单一主路径）：`local-server`（`server.mjs`、drizzle 迁移、默认租户包、PGlite/css-tree 依赖、DSH 全部 JS 与 JS 依赖）打进 `resources/app.asar`；仅原生二进制按 `asarUnpack`（`*.node`/`*.dll`/`*.exe`/`ripgrep` 的 `rg`/`spawn-helper`）落在 `resources/app.asar.unpacked`（预算 ≤40 个文件）；原生 LibreOffice 引擎在真实磁盘目录 `resources/node_modules/@deepseek-ai/libreoffice-kit-<os>-<arch>`（macOS 为 `Contents/Resources/node_modules/...`）。Windows 全新安装后安装目录松散文件数预期约 780（门槛 ≤900）。
- `pc/scripts/check-package-budget.js` 在打包后检查安装包体积（默认：`setup.exe` 320MB、`portable.zip` 320MB、`dmg` 400MB、`mac.zip` 380MB），并检查解包目录是否残留非目标架构原生包、旧 `resources/local-server` 平铺目录是否消失、`app.asar.unpacked` 是否 ≤40 个文件、安装目录文件总数是否在预算内（Windows ≤880、macOS ≤1250）；超限即失败。可用 `CHISABOT_PC_SIZE_BUDGET_MB` 临时覆盖体积预算。
- 打包后校验统一入口：`node pc/scripts/stage-local-server.js --verify-packaged <resources 目录> --target-platform <os> --target-arch <arch>`（校验 `app.asar` 关键文件、`app.asar.unpacked` 与 `resources/node_modules` 原生引擎）。
- 回归测试：`node --test pc/test/packaging.test.js`。

## 5. 签名与公证

Windows Authenticode 与 macOS Developer ID / 公证的证书准备、CI Secrets、验证命令见 [docs/platform-signing.md](platform-signing.md)。未配置证书时构建仍可产出未签名包，但发布前必须完成签名与公证。

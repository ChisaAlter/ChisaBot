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

## 3. 服务器

管理后台将请求放入队列。宿主机更新器负责拉取 main、比较构建依赖、备份和切换镜像，应用容器无需挂载 Docker 套接字。发起请求后查看任务的最终结果，再核对当前提交。具体操作见[部署手册](deploy.md)，客户端打包见[发版流程](release.md)。

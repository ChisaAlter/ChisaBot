# ChisaBot 发版与在线更新 SOP

本文档以真实发布流水线与打包脚本为单一事实来源，规范 Windows / macOS 桌面端、Android 客户端以及服务端在线更新的完整发版流程。

---

## 1. 发版前置与版本一致性检查

每次正式客户端发版前必须核对以下版本号严格一致：

| 文件                                                            | 字段                          | 规则                                                                 |
| --------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------- |
| [package.json](../package.json)                                 | `version`                     | 仓库与服务端版本                                                     |
| [pc/package.json](../pc/package.json)                           | `version`                     | PC 双平台版本，必须与 Android `versionName` 完全一致                 |
| [android/app/build.gradle.kts](../android/app/build.gradle.kts) | `versionName` / `versionCode` | `versionName == pc/package.json#version`；`versionCode` 必须严格递增 |

### 触发规则与 Flavor 划分（[.github/workflows/release.yml](../.github/workflows/release.yml)）

- **自动发布**：推送 `v<version>` Git 标签即触发完整构建、签名与 GitHub Release 上传。
- **手动触发（`workflow_dispatch`）**：
  - `tag` 留空：仅执行构建与产物检查，不签名、不发布。
  - `tag` 填写 `v<version>`：**必须**在 Actions 的 `Use workflow from` 中选择同一标签（`pc-release` Environment 仅允许 `v*` 标签运行），`config` job 会校验 `tag == v$version` 及 `pc == android` 版本一致。
- **两种 Flavor**：
  - `generic`（通用版）：不内置服务器地址，更新源指向本仓库 GitHub Releases，发布至公开 Release。
  - `custom`（自建版）：当仓库变量或手动输入配置了 `CHISABOT_SERVER_URL` / `CHISABOT_UPDATE_FEED` / `CHISABOT_ANDROID_UPDATE_FEED` 时自动增打，仅作为工作流 Artifacts 输出，严禁混入公开 Release。

> 为满足 zizmor `cache-poisoning` 审计红线，发布工作流所有构建 job 均显式关闭依赖缓存。

---

## 2. PC 双平台打包流水线（Windows & macOS）

### 2.1 共享预构建（Linux 一次构建、双端复用）

1. **`web-bundle` job**：运行 `bun install --frozen-lockfile --omit=peer --linker hoisted` → `bun run generate:app-config` → 注入 `VITE_CHISABOT_BUILD_ID="pc-$VERSION"` 构建 `app/dist`，上传 `web-bundle-dist`。
2. **`local-server-bundle` job**：安装 `runtime/dsh` 生产依赖后执行 [pc/scripts/stage-local-server.js](../pc/scripts/stage-local-server.js) `--version "$VERSION"` 与 `--verify-dir`，生成零重叠平铺三目录（`core/`、`server-deps/`、`dsh-deps/`），上传 `local-server-bundle-dist`。

### 2.2 Windows 与 macOS 目标平台装配

两个平台共用单信源准备脚本 [pc/scripts/prepare-release-build.js](../pc/scripts/prepare-release-build.js)：

- **Windows（`pc` job，`windows-latest`）**：
  1. 拉取 `web-bundle-dist` 与 `local-server-bundle-dist`，运行 `pc/scripts/stage-web-bundle.js` 暂存内置网页。
  2. 执行 `npm --prefix ../runtime/dsh ci --omit=dev --os=win32 --cpu=x64` 与 `stage-local-server.js --stage-dsh-only --target-platform win32 --target-arch x64`，刷新 Windows 原生依赖。
  3. 运行 `node scripts/prepare-release-build.js --configure`（写入 `src/build-config.json`、同步 `package.json#build.publish`、校验/生成 `src/update-keys.json`、现场生成 `src/shell-fingerprint.json`）。
  4. 执行 `npx electron-builder --win nsis zip --x64 --publish never`，校验 `app.asar` 与 `dist/win-unpacked/resources/local-server`。
  5. 执行 `node scripts/prepare-release-build.js --finalize-manifest --manifest dist/latest.yml --dist-dir dist`（指纹盖章、安装包 `sha512` 复核、写出 `flavor.txt` 与 `update-keys.json`）。
- **macOS（`pc-mac` 主池 `macos-15-intel` + `pc-mac-fallback` 跨架构容灾备池 `macos-15`，共用 [.github/actions/build-pc-mac/action.yml](../.github/actions/build-pc-mac/action.yml)）**：
  1. 支持通过 `workflow_dispatch` 的 `mac_runner` 参数在 `macos-15-intel` / `macos-15` / `macos-26-intel` / `macos-26` 白名单间切换主池并自动配对跨架构备池；主池成功时备池自动跳过，主池排队或失败时备池自动接管（产物名独立为 `pc-mac-primary-*` / `pc-mac-fallback-*` 避免 409 冲突）。
  2. 先以 `darwin/arm64` 执行 `--stage-dsh-only`，再以 `darwin/x64` 执行 `--merge-dsh-native` 叠加双架构原生可选包。
  3. 执行 `prepare-release-build.js --configure` → `electron-builder --mac dmg zip --arm64 --x64 --publish never` → 双架构校验 `app.asar` 与 `resources/local-server` → `prepare-release-build.js --finalize-manifest --manifest dist/latest-mac.yml`。

---

## 3. `shell-fingerprint.json` 与 `chisabotShell` / `chisabotClient` 分流机制

[pc/scripts/shell-fingerprint.js](../pc/scripts/shell-fingerprint.js) 驱动桌面端两级更新分流：

- **构建期产物**：`pc/src/shell-fingerprint.json` 已在 `pc/.gitignore` 中忽略、不提交进 Git。每次打包前由 `prepare-release-build.js --configure` 运行 `--write` 现场生成并打入 `app.asar`，打包后再由 `--finalize-manifest` 运行 `--stamp` 将同源指纹写入 `latest.yml` / `latest-mac.yml`（若两者不一致则直接失败中止）。
- **两级指纹与客户端决策（[pc/src/updater.js](../pc/src/updater.js)）**：

| 清单字段                 | 计算范围                                                                                                                                                                                                                                        | 运行时更新行为                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chisabotShell`          | 图标（`build/icon.ico`、`build/icons/*.ico`、`assets/icon.png`、`assets/tray-*.png`）、`build/installer.nsh`、`pc/package.json` 外壳键白名单（`appId`/`asar`/`win`/`nsis`/`electronLanguages`）、`electron` / `electron-builder` 及原生依赖版本 | 与本机不同（或显式传入 `--full` 写入 `fullInstall: true`）时，Windows 端走**完整重新安装**（不带 `--updated`，以 `/S --force-run` 重建快捷方式并刷新图标缓存） |
| `chisabotClient`         | `chisabotShell` + `pc/package.json#dependencies` + `pc/src/` 与随包内置 `app/`、`shared/` 源码（排除生成文件与单测）                                                                                                                            | 远端版本更高但 `chisabotShell` 与 `chisabotClient` 均未变化时，说明本次发版仅改了服务端或在线网页，桌面端**跳过安装包下载**，由网页提示平滑刷新                |
| 仅 `chisabotClient` 变化 | 外壳未变、客户端逻辑变化                                                                                                                                                                                                                        | 走常规静默增量/替换更新（Windows `--updated /S` 保留快捷方式；macOS 由 Squirrel.Mac 替换 `.app`）                                                              |

---

## 4. PC 更新清单 Ed25519 签名（`pc-sign` job）

- **密钥隔离**：签名私钥 `PC_UPDATE_SIGNING_KEY`（Ed25519 PKCS8 PEM）仅存在于 `pc-release` Environment，绝不注入运行 `electron-builder` 的构建机。
- **公钥策略**：
  - `generic` 正式发布强制要求 [pc/src/update-keys.json](../pc/src/update-keys.json) 非空，且签名私钥对应的 `keyId` 必须在公钥表中。
  - `custom` 自建版由仓库变量 `CHISABOT_UPDATE_PUBKEYS` 在 `--configure` 阶段生成公钥表；留空时跳过签名且该自建包客户端不验签。
- **签名与篡改自检**（[pc/scripts/sign-update.js](../pc/scripts/sign-update.js)）：
  - 签名永远在 `--stamp` 之后执行，为 `latest.yml` 与 `latest-mac.yml` 写入 `chisabotSig`（多架构清单同时为 `files[]` 每项写入 `chisabotSigs`）。
  - 签完立即执行 `node scripts/sign-update.js --verify <manifest> --keys <keys> --tamper-check`，依次篡改 `version`、`path`、`sha512`、`size`、`chisabotShell`、`fullInstall` 及安装包首字节，任一项未被拒绝即中止发布。

---

## 5. Android 构建、拆包与签名门禁

`android` job（`ubuntu-latest`、Temurin JDK 17、Gradle 8.9）按以下规则产出安装包：

1. **签名密钥**：读取 Secrets（`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`），按魔数自动识别 `JKS` / `PKCS12`，执行 `gradle --no-daemon assembleRelease`。
2. **ABI 拆包与校验**：默认启用 NSH 原生聊天层（`minSdk=26`），Release 自动拆分为 `arm64-v8a`、`armeabi-v7a`、`x86_64` 三个独立 APK（避免将三套 `libnsh.so` 打进单个 fat APK）；构建脚本逐包运行 `apksigner verify --print-certs` 与 `aapt2 dump badging`，强制校验证书信息、`minSdk` 一致性以及无跨架构混包。
3. **更新清单**：生成 `chisabot-android.json`（自建版为 `latest.json`），包含 `version`、`versionCode`、`minSdk`、默认 `arm64-v8a` 的 `url` / `sha256`、`abis` 映射表与发布说明（优先读取 `.github/release-notes/v<version>.android.txt`）。
4. **未签名拦截**：若未配置签名 Secrets，必须通过 `workflow_dispatch` 提供 `signed_apk_url`（仅允许 `https://`）+ `signed_apk_sha256` 完成离线签名替换；否则 `release` job 检测到任何 `*-unsigned.apk` 直接中止发布。

---

## 6. Release 终检与上传（`release` job）

在调用 `gh release upload` 前，最后一道发布闸门运行 [scripts/check-release-assets.mjs](../scripts/check-release-assets.mjs)：

```sh
node scripts/check-release-assets.mjs release-assets --expect-signed --version "$VERSION"
```

强制断言以下 6 项，任一不通过即阻断上传：
1. `flavor.txt` 内容严格为 `generic`（防止自建版泄露至公开 Release）。
2. 目录无子目录、无白名单外越界文件（剔除过程文件 `flavor.txt`、`update-keys.json`）。
3. 恰好存在 1 个 `*-setup.exe`，`latest.yml` 的 `path` / `sha512` / `files[]`（含 `size`）与真实文件逐字节一致。
4. 存在 `latest-mac.yml` 时必须同时包含 `*-mac.zip` 且所有 `files[]` 校验通过。
5. `latest.yml` 与 `latest-mac.yml` 必须携带 `chisabotSig`。
6. `chisabot-android.json` 的 `version`、`versionCode`、`minSdk`、顶层与 `abis{}` 下全部 APK 在场、已签名、SHA-256 一致且无未登记孤儿 APK。

终检通过后，流水线读取可选 `.github/release-notes/$TAG.md`（缺省生成 `ChisaBot $VERSION`），执行 `gh release create/edit` 与 `gh release upload --clobber`，并清理该标签下可能残留的旧 `*-unsigned.apk`。

---

## 7. 服务端在线更新 SOP

生产服务器部署通过宿主机 `chisabot-updater`（[deploy/updater/update.sh](../deploy/updater/update.sh)）完成在线升级，日常通过管理后台「系统更新」或 [scripts/ops/deploy-serial.sh](../scripts/ops/deploy-serial.sh) 经队列触发：

- **模式自动判别**：比对 [deploy/updater/deps-fingerprint.sh](../deploy/updater/deps-fingerprint.sh) 指纹——
  - 依赖与底座未变 → **快速代码更新**（`prepare → deps → backup → frontend → image → swap → health → done`），基于当前底座覆盖代码与前端产物层。
  - `bun.lock` / `package.json` / `Dockerfile` / `docker/` 有变（或指定 `--full`）→ **完整构建**（`prepare → deps → backup → build → load → swap → health → done`），使用内存受限 `docker buildx` 构建器按根 [Dockerfile](../Dockerfile) 全量构建，上线成功后晋升为新底座（写入 `base.env`）。
- **版本感知与回滚**：新容器通过 `/app/build-info.json` 暴露 `GET /api/version`，打开中的 Web 与桌面端自动比对 `VITE_CHISABOT_BUILD_ID` 提示平滑刷新；每次切换前保留历史镜像（至少保留 `KEEP_IMAGES >= 3`）与 `compose.yaml.before-<tag>`，异常时自动或经 [scripts/ops/cutback.sh](../scripts/ops/cutback.sh) 秒级切回上一版。

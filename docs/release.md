# ChisaBot 发版与在线更新 SOP

本文档以真实发布流水线与打包脚本为单一事实来源，规范 Windows / macOS 桌面端、Android 客户端以及服务端在线更新的完整发版流程。

---

## 1. 发版前置与版本一致性检查

自动门禁通过后，正式发版前还须按 [docs/release-checklist.md](release-checklist.md) 在真实设备上完成手工检查（Windows/macOS/Android/扩展/服务端/安全专项），并把结果贴到 Release PR。

每次正式客户端发版前必须核对以下五份发版清单的版本号严格一致（CI 与发版工作流统一通过 [scripts/check-version-parity.mjs](../scripts/check-version-parity.mjs) / `bun run check:versions` 自动门禁）：

| 文件 | 字段 | 规则 |
| --- | --- | --- |
| [package.json](../package.json) | `version` | 仓库与服务端版本（严格 `X.Y.Z`） |
| [pc/package.json](../pc/package.json) | `version` | PC 双平台版本，必须与其余四份清单完全一致 |
| [pc/package-lock.json](../pc/package-lock.json) | `version` / `packages[""].version` | PC 锁文件顶层与根包版本，必须与 `pc/package.json` 完全一致 |
| [browser-extension/manifest.json](../browser-extension/manifest.json) | `version` | 浏览器扩展清单版本，必须与其余四份清单完全一致 |
| [android/app/build.gradle.kts](../android/app/build.gradle.kts) | `versionName` / `versionCode` | `versionName` 与其余四份清单完全一致；`versionCode` 必须为严格递增的正整数 |

三个私有子包 `app`、`server`、`agent-computer` 的包版本独立于发布版本。服务端从构建元数据或根包读取产品版本。常规校验接受正整数版本码。正式发布时，`config` 还会比较当前提交历史中除自身外版本最高的 `vX.Y.Z` 标签，要求 Android 版本码严格递增。

### 触发规则与 Flavor 划分（[.github/workflows/release.yml](../.github/workflows/release.yml)）

- **自动发布**：推送 `v<version>` Git 标签即触发完整构建、签名与 GitHub Release 上传。
- **手动触发（`workflow_dispatch`）**：
  - `tag` 留空时，即使选择 Git 标签也仅构建并校验产物，跳过 PC 清单签名与 Android 密钥注入，不发布（`config` job 仍校验五份发版清单版本一致）。
  - `tag` 填写 `v<version>`：**必须**在 Actions 的 `Use workflow from` 中选择同一标签（`pc-release` Environment 仅允许 `v*` 标签运行），`config` job 会运行 `node scripts/check-version-parity.mjs --tag "$tag"` 校验五份清单版本一致以及 `tag == v$version`。
- **两种 Flavor**：
  - `generic`（通用版）：不内置服务器地址，更新源指向本仓库 GitHub Releases，发布至公开 Release。
  - `custom`（自建版）：当仓库变量或手动输入配置了 `CHISABOT_SERVER_URL` / `CHISABOT_UPDATE_FEED` / `CHISABOT_ANDROID_UPDATE_FEED` 时自动增打，仅作为工作流 Artifacts 输出，严禁混入公开 Release。

> 为满足 zizmor `cache-poisoning` 审计红线，发布工作流所有构建 job 均显式关闭依赖缓存。

---

## 2. PC 双平台打包流水线（Windows & macOS）

### 2.1 共享预构建（Linux 一次构建、双端复用）

1. **`web-bundle` job**：运行 `bun install --frozen-lockfile --omit=peer --linker hoisted` → `bun run generate:app-config` → 注入 `VITE_CHISABOT_BUILD_ID="pc-$VERSION"` 构建 `app/dist`，上传 `web-bundle-dist`。
2. **`local-server-bundle` job**：安装 `runtime/dsh` 生产依赖后执行 `bun run build:extension`，再执行 [pc/scripts/stage-local-server.js](../pc/scripts/stage-local-server.js) `--version "$VERSION" --extension-dir browser-extension/dist` 与 `--verify-dir`。`core/extension/` 随内置服务携带同版扩展清单和 ZIP。三个互不重叠的平铺目录（`core/`、`server-deps/`、`dsh-deps/`）上传为 `local-server-bundle-dist`。开发环境省略 `--extension-dir` 时允许不打包扩展。

### 2.2 Windows 与 macOS 目标平台装配

两个平台共用单信源准备脚本 [pc/scripts/prepare-release-build.js](../pc/scripts/prepare-release-build.js)：

- **Windows（`pc` job，`windows-latest`）**：
  1. 拉取 `web-bundle-dist` 与 `local-server-bundle-dist`，运行 `pc/scripts/stage-web-bundle.js` 暂存内置网页。
  2. 执行 `npm --prefix ../runtime/dsh ci --omit=dev --os=win32 --cpu=x64` 与 `stage-local-server.js --stage-dsh-only --target-platform win32 --target-arch x64`，刷新 Windows 原生依赖。
  3. 运行 `node scripts/prepare-release-build.js --configure`（写入 `src/build-config.json`、同步 `package.json#build.publish`、校验/生成 `src/update-keys.json`、现场生成 `src/shell-fingerprint.json`）。
  4. 执行 `npx electron-builder --win nsis zip --x64 --publish never`，校验 `app.asar` 与 `dist/win-unpacked/resources/local-server`。
  5. 执行 `node scripts/prepare-release-build.js --finalize-manifest --manifest dist/latest.yml --dist-dir dist`（指纹盖章、安装包 `sha512` 复核、写出 `flavor.txt` 与 `update-keys.json`）。
- **macOS（`pc-mac` 主池 `macos-15-intel` + `pc-mac-fallback` 跨架构容灾备池 `macos-15`，共用 [.github/actions/build-pc-mac/action.yml](../.github/actions/build-pc-mac/action.yml)）**：
  1. 支持通过 `workflow_dispatch` 的 `mac_runner` 参数在 `macos-15-intel` / `macos-15` / `macos-26-intel` / `macos-26` 白名单间切换主池并自动配对跨架构备池；主池成功时备池自动跳过，主池结束且未成功时备池接管，主池仍在排队时备池等待（产物名独立为 `pc-mac-primary-*` / `pc-mac-fallback-*` 避免 409 冲突）。
  2. 先以 `darwin/arm64` 执行 `--stage-dsh-only`，再以 `darwin/x64` 执行 `--merge-dsh-native` 叠加双架构原生可选包。
  3. 执行 `prepare-release-build.js --configure` → `electron-builder --mac dmg zip --arm64 --x64 --publish never` → 双架构校验 `app.asar` 与 `resources/local-server` → `prepare-release-build.js --finalize-manifest --manifest dist/latest-mac.yml`。

---

## 3. 安装分流与签名

先由 [shell-fingerprint.js](../pc/scripts/shell-fingerprint.js) 写入和核对外壳、客户端指纹，再由独立的 `pc-sign` 任务签署清单。打包机不接触签名私钥。安装分流规则见[桌面端更新](online-update.md)，公钥配置与篡改检查见[更新签名](pc-update-signing.md)。

## 4. Android 构建、拆包与签名门禁

`android` job（`ubuntu-latest`、Temurin JDK 17、Gradle 8.9）按以下规则产出安装包：

1. **构建与签名**。仅发布时读取 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`，按魔数自动识别 `JKS` / `PKCS12`。所有构建都执行 `gradle --no-daemon testReleaseUnitTest assembleRelease`。
2. **ABI 拆包与校验**。默认启用 NSH 原生聊天层（`minSdk=26`），Release 自动拆分为 `arm64-v8a`、`armeabi-v7a`、`x86_64` 三个独立 APK。每包运行 `aapt2 dump badging` 核对 `minSdk` 和目标架构。已签名的包额外运行 `apksigner verify --print-certs`。
3. **更新清单**：生成 `chisabot-android.json`（自建版为 `latest.json`），包含 `version`、`versionCode`、`minSdk`、默认 `arm64-v8a` 的 `url` / `sha256`、`abis` 映射表与发布说明（优先读取 `.github/release-notes/v<version>.android.txt`）。
4. **未签名拦截**：若未配置签名 Secrets，必须通过 `workflow_dispatch` 提供 `signed_apk_url`（仅允许 `https://`）+ `signed_apk_sha256` 完成离线签名替换；否则 `release` job 检测到任何 `*-unsigned.apk` 直接中止发布。

---

## 5. Release 终检、校验和清单、上传与构建溯源（`release` job）

在 `Externally signed APK`（如有）与 `Signed APK required` 检查完成后，流水线会先在 `release-assets/` 中生成确定性的 `SHA256SUMS.txt`：按 POSIX 区域设置顺序（`LC_ALL=C sort`）排序所有最终发布文件，使用标准 `sha256sum` 格式（`<hex_digest>  <filename>`）写入，并排除 `flavor.txt`、`update-keys.json` 以及 `SHA256SUMS.txt` 本身。

在调用 `gh release upload` 前，最后一道发布闸门运行 [scripts/check-release-assets.mjs](../scripts/check-release-assets.mjs)：

```sh
node scripts/check-release-assets.mjs release-assets --expect-signed --version "$VERSION"
```

强制断言以下 7 项，任一不通过即阻断上传：
1. `flavor.txt` 内容严格为 `generic`（防止自建版泄露至公开 Release）。
2. 目录无子目录、无白名单外越界文件（白名单包含 `SHA256SUMS.txt`，并剔除过程文件 `flavor.txt`、`update-keys.json`）。
3. 恰好存在 1 个 `*-setup.exe`，`latest.yml` 的 `path` / `sha512` / `files[]`（含 `size`）与真实文件逐字节一致。
4. 存在 `latest-mac.yml` 时必须同时包含 `*-mac.zip` 且所有 `files[]` 校验通过。
5. `latest.yml` 与 `latest-mac.yml` 必须携带 `chisabotSig`。
6. `chisabot-android.json` 的 `version`、`versionCode`、`minSdk`、顶层与 `abis{}` 下全部 APK 在场、已签名、SHA-256 一致且无未登记孤儿 APK。
7. `SHA256SUMS.txt` 必须在场、格式合法，且与目录中所有允许发布的资产（包括 `*-portable.zip`，不含 `SHA256SUMS.txt` 自身）严格一一对应、SHA-256 摘要逐一匹配。

终检通过后，流水线读取可选 `.github/release-notes/$TAG.md`（缺省生成 `ChisaBot $VERSION`），执行 `gh release create/edit` 与 `gh release upload --clobber`，并清理该标签下可能残留的旧 `*-unsigned.apk`。

随后，`release` job（最小权限范围：仅该 job 声明 `contents: write`、`id-token: write` 与 `attestations: write`，工作流顶层保持 `contents: read`）调用固定完整 commit SHA 的 `actions/attest-build-provenance`，对 `release-assets/*` 下的全部已发布安装包、压缩包、APK、更新清单与 `SHA256SUMS.txt` 生成 GitHub SLSA 构建溯源证明（Build Provenance Attestation）。

### 终端用户校验命令

下载对应版本的资产与 `SHA256SUMS.txt` 后，可使用以下标准命令分别校验文件完整性与官方工作流构建溯源：

```sh
# 1. 校验下载文件的 SHA-256 完整性（仅下载单个文件时可加 --ignore-missing）
sha256sum -c SHA256SUMS.txt
sha256sum -c --ignore-missing SHA256SUMS.txt

# 2. 校验 GitHub SLSA 构建溯源证明（将 <artifact-file> 替换为下载的任意发布文件或 SHA256SUMS.txt）
gh attestation verify <artifact-file> --repo ChisaAlter/ChisaBot
```

---

## 6. 服务端在线更新 SOP

生产服务器部署通过宿主机 `chisabot-updater`（[deploy/updater/update.sh](../deploy/updater/update.sh)）完成在线升级，日常通过管理后台「系统更新」或 [scripts/ops/deploy-serial.sh](../scripts/ops/deploy-serial.sh) 经队列触发：

- **模式自动判别**：比对 [deploy/updater/deps-fingerprint.sh](../deploy/updater/deps-fingerprint.sh) 指纹——
  - 依赖与底座未变 → **快速代码更新**（`prepare → deps → backup → frontend → image → swap → health → done`），基于当前底座覆盖代码与前端产物层。
  - 底座指纹变化或指定 `--full` 时执行**完整构建**（`prepare → deps → backup → build → load → swap → health → done`）。仅修改根包的版本号不会改变底座指纹。构建器用根 [Dockerfile](../Dockerfile) 构建镜像，上线成功后将新底座写入 `base.env`。
- **版本记录**　容器从 `/app/build-info.json` 读取 `GET /api/version` 所需信息。每次切换前保留历史镜像和旧配置。环境变量模式记录 `.image.before-<tag>`，固定镜像模式保留 `compose.yaml.before-<tag>`。回滚目标和结果检查见[部署手册](deploy.md)。

---

## 7. 数据格式与回滚安全

服务端与桌面本地模式都会在数据目录写入数据格式标记（[server/src/data-format.ts](../server/src/data-format.ts)）：

- **PGlite（桌面本地）**：`<pgdata>/data-format.json`，在打开数据库之前读取；格式高于当前版本 `reads` 时拒绝启动，不触碰数据。
- **PostgreSQL（服务器）**：`chisabot_data_format` 表（`id = 1`），在 `server/scripts/migrate.ts` 执行迁移之前读取，并在服务端启动时再次校验；格式高于当前版本 `reads` 时拒绝迁移/启动。

规则：

1. **一个版本绝不写上一版读不了的数据。** 提升 `DATA_FORMAT.writes` 必须分两个版本：先发布把 `reads` 提到新格式的版本（能读新数据但仍写旧格式），下一版再提升 `writes`。
2. 每次发版前运行 `bun run record:data-format` 更新 [server/data-format-released.json](../server/data-format-released.json)（记录 `{ version, writes, reads, previous }`，保留上一版记录）；脚本会拒绝一步提升 `writes`（上一版 `reads` 必须 ≥ 新 `writes`），也拒绝未提升 `package.json` 版本就改写记录。`bun run check:data-format` 已接入 `bun run check` / `check:full`，校验记录与当前 `DATA_FORMAT`、版本一致且满足两版本规则。
3. 回滚到旧镜像时，旧版本若 `reads` 低于数据目录/数据库中的标记，会在启动阶段 fail-closed 并给出明确原因；此时应升级回能读取该格式的版本，或从升级前备份恢复，不要强行用旧版本写入。
4. `server/tests/data-format.test.ts` 校验标记读写、损坏/过新 fail-closed、PGlite 启动前拒绝、发布记录与两版本规则，并直接运行 `record-data-format.mjs` 验证一步提升 `writes` 被拒、先提 `reads` 再提 `writes` 被接受。

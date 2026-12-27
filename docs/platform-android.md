# Android 平台说明（targetSdk 36 / AAB / Play 政策）

## 1. 工具链与目标版本

- `compileSdk = 36`、`targetSdk = 36`（Android 16），满足 Google Play 2026-08-31 起对 target API 36 的要求。
- AGP `8.9.1`、Kotlin `2.0.21`（含 `org.jetbrains.kotlin.plugin.compose`）、Gradle `8.11.1`、JDK 17。
- 发布产物：
  - **AAB**：`bundlePlayRelease` → `app/build/outputs/bundle/playRelease/app-play-release.aab`，用于 Google Play（Play App Signing）。
  - **APK**：`assembleSideloadRelease` → `app/build/outputs/apk/sideload/release/`，按 `arm64-v8a` / `armeabi-v7a` / `x86_64` 拆包，用于 GitHub Releases 与自托管更新源。

## 2. 分发 Flavor

`android/app/build.gradle.kts` 定义 `distribution` flavor 维度：

| Flavor | 用途 | 权限/网络差异 | 更新方式 |
| --- | --- | --- | --- |
| `sideload` | GitHub Releases、自托管 APK | 保留 `REQUEST_INSTALL_PACKAGES`；`network_security_config` 允许明文以连接局域网自建服务器（公网明文仍由 `GatewayAuth` 拒绝） | 应用内更新（HTTPS + SHA-256 + 签名一致性校验） |
| `play` | Google Play | `src/play/AndroidManifest.xml` 移除 `REQUEST_INSTALL_PACKAGES`；`usesCleartextTraffic=false`，`src/play/res/xml/network_security_config.xml` 默认强制 HTTPS，仅 localhost / 127.0.0.1 / 10.0.2.2 / `.local` 允许明文 | Google Play 更新；`Updater.check()` 在 Play 构建中提示「请通过 Google Play 更新」 |

## 3. 权限与 Play 政策

- `REQUEST_INSTALL_PACKAGES` 仅存在于 `sideload` flavor；Play 构建不申请该权限，避免 Play 政策拦截。
- `POST_NOTIFICATIONS` 已声明（Android 13+ 运行时权限），用于 UnifiedPush 离线通知；首次启用时再请求。UnifiedPush 默认关闭，服务端设置 `CHISABOT_PUSH_UNIFIEDPUSH_ENABLED=1` 后允许注册与投递（无内容推送默认开启，`CHISABOT_PUSH_CONTENT_FREE=0` 可关闭）。
- 明文流量：`sideload` 保留局域网 HTTP 能力；`play` 默认关闭明文，仅为本机回环与 `.local` 主机保留。
- 摄像头权限仅用于扫码绑定，声明 `android.hardware.camera` 非必需；麦克风权限仅用于网页语音输入，声明非必需。

## 4. 构建与验证

```sh
# 单元测试 + lint + debug 构建（需要 JDK 17 与 Android SDK 36）
gradle --no-daemon -p android :app:nshCheck :app:nshTest :app:testSideloadReleaseUnitTest :app:testPlayReleaseUnitTest :app:lintDebug :app:assembleDebug

# 发布产物
gradle --no-daemon -p android :app:assembleSideloadRelease :app:bundlePlayRelease
```

- 发布流水线 `.github/workflows/release.yml` 的 `android` job 产出拆包 APK、`chisabot-android.json` 与 Play AAB；`android-emulator` job 在 API 34 x86_64 模拟器上安装并启动 `MainActivity` 做冒烟。
- 本地模拟器冒烟脚本：`bash android/scripts/emulator-smoke.sh <x86_64-apk>`。
- Play 上传：`publish-play` job 使用 `PLAY_SERVICE_ACCOUNT_JSON`（服务账号，需在 Play Console 授予「发布管理」权限）调用 `android/scripts/publish-play.mjs`；未配置时跳过并保留手动上传 AAB 兜底。

## 5. 资源与本地化

- `values/strings.xml` 为中文默认资源，`values-en/strings.xml` 提供英文系统文案；`resourceConfigurations` 保留 `zh`、`en`。
- 平板/折叠屏布局与移动端功能矩阵仍待后续版本验证（当前以手机竖屏为主）。

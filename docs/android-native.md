# Android 客户端

Android（`android/`）采用 **Kotlin + NSH 原生聊天层 + 全屏同源 WebView** 混合宿主架构（默认 `minSdk = 26`，`BuildConfig.NSH_ENABLED = true`）：

- **1:1 对话主入口**：由受控 Kotlin 信任边界承载的 `NshChatScreen` 驱动，在本地 QuickJS 运行时（`nsh.aar` + 构建期 `nsh/bundle.nshc`）直接呈现消息流与输入交互；通过 `NshBridgePolicy` 强制锁定单主机网络权限与仅面向私网 HTTP 源放开的 `openUrl.schemes`，仅在切换服务器、退出登录、过期或深链跳转时递增 `nshSessionEpoch` 清理保活状态。
- **回落与系统页面**：机器人设置、群聊、多模态富预览/导出与网页工具页面统一在壳内平滑切换至同源 `WebScreen`（隐藏 NSH 层时以 `INVISIBLE` + 禁焦点与无障碍遍历保活），使用与桌面一致的 React 响应式手机布局，没有额外的原生聊天顶栏或套壳入口。
- **Web-only 兼容性回退**：显式传入 `-Pchisabot.enableNsh=false` 可回退至纯 WebView 模式（`minSdk = 24`、`BuildConfig.NSH_ENABLED = false`、`src/webOnly/java` 占位与零 `nsh*.aar`）。

## 主入口与系统能力

- `MainActivity.kt`：启动已有服务器会话；托管 `NshChatScreen`（`key(vm.origin(), vm.nshSessionEpoch)` 保活）与 `WebScreen` 双层切换；保留扫码绑定、系统相机收到的 `chisabot://pair` 链接、桌面快捷方式和 APK 更新。
- `AppViewModel.kt`：沿用 SharedPreferences `chisabot` 与 CookieManager 的登录状态；按服务器恢复上次路由，并在换服/登出/深链切换时执行 `clearNshState()`。首启/切换服务器使用原有登录页。
- `NshBridgePolicy.kt` + `ui/NshChatScreen.kt`（NSH 源集 `src/nsh/java`）：零 `com.longbridge.nsh.*` 耦合的纯策略层，统一收紧 `grantedCapabilities`、同源 Cookie 注入校验、仅限单斜杠相对路径的 WebView 回落跳转及 `openUrl` 外链分流。
- `ui/WebScreen.kt`：承载完整 React 应用。同源页面在壳内导航，站外 HTTP(S)、邮件和电话链接交给系统。Android 返回键先调用网页已有 `window.__chisabotBack()` 关闭抽屉，再退网页历史，最后将 App 移到后台。
- 文件选择沿用网页 `<input type=file>` 的类型和多选要求；拍照入口使用系统相机和 FileProvider。录音仅向同源页面授予麦克风权限。
- 文件下载由 Android DownloadManager 执行，同源下载携带 Cookie，完成通知和下载目录由系统管理。
- 代码块和任务的 `blob:` 导出由 `ui/WebExports.kt` 捕获这次用户点击产生的同源内容，交给系统“保存文件”。保留文件名与字节；通用文本 MIME 的保存提示按已知扩展名补充类型，避免 `.js` 被系统改成 `.js.txt`。取消后页面照常使用；单次导出上限 20 MB。
- 网页使用真实可用 viewport；系统栏与软键盘 Insets 由壳处理，网页继续使用自身手机断点。网页主题存储是主界面的外观来源，导航不会覆盖用户选择。

WebView UA 带 `ChisaBotAndroid/<version>`，**不带 `native` 后缀**。网页由此识别 App 壳并关闭 PWA 安装提示；服务器只有旧 `ChisaBotAndroid/<version> native` 客户端归类为受限原生协议 surface，主界面与回落网页均使用完整 web 合同。

## 登录、恢复和更新

登录、扫码绑定和设备令牌续期复用 `GatewayAuth.kt`、`Pairing.kt` 与 CookieManager。同源页面登录过期时先尝试已绑定设备续期，失败再回服务器登录页；NSH 层 401 通过 `chisabot.auth.refresh` 去重续期，失败触发 `chisabot.auth.expired`。切换服务器和退出登录仍可由桌面图标长按快捷方式进入；后台自动检查 APK 更新。`Updater.kt` 支持校验更新清单里的 `minSdk` 与多架构 `abis`（按设备 `Build.SUPPORTED_ABIS` 优先级选择对应单架构 APK，缺少匹配系统版本或架构时阻止下载并提示）。服务器前端更新继续使用网页自己的刷新提示。

debug 包才开放 WebView 调试。应用不暴露任意 JavaScript 调用原生权限的通用桥；返回处理仅消费既有网页布尔回执。

## 兼容代码

`chat/Model.kt`、`chat/Turns.kt`、`ui/BotsScreen.kt`、`ui/ChatScreen.kt`、`ui/PanelsScreen.kt` 与原生历史轮询仍保留，供旧协议回归和迁移兼容使用；它们不再构成 Android 的主产品界面。

## 构建、ABI 分包与验证

使用 JDK 17、Gradle 8.9、Android SDK 34（本地已安装工具链时可通过 `NSH_BIN`、`NSH_ANDROID_AAR_DEBUG`、`NSH_ANDROID_AAR_RELEASE` 环境变量直接复用，否则由 `android/nsh-tasks.gradle.kts` 按 `android/nsh/toolchain.json` 自动校验 SHA-256 拉取至 `$GRADLE_USER_HOME/caches/chisabot-nsh/`）：

- `cd android && gradle --no-daemon nshCheck nshTest buildNshBundle -PnshRelease=true`：运行 NSH TypeScript 检查、单测与 Release 资产包构建（剥离 `.map`）。
- `cd android && gradle --no-daemon assembleDebug`：构建默认 NSH Debug 单包（**不拆 ABI**，便于同时调试真机 `arm64-v8a` 与模拟器 `x86_64`）。
- `cd android && gradle --no-daemon assembleRelease`：启用 R8 混淆压缩，并默认按 `arm64-v8a`、`armeabi-v7a`、`x86_64` 拆出三个单架构 APK（`isUniversalApk = false`，保留一致 `versionCode`，传 `-Pchisabot.abiSplits=false` 可关闭拆包；签名仅从现有环境变量加载）。
- `cd android && gradle --no-daemon testDebugUnitTest`（以及 `-Pchisabot.enableNsh=false testDebugUnitTest compileDebugKotlin`）：分别验证默认 NSH（`minSdk = 26`）与 Web-only 回退（`minSdk = 24`）两种模式。

升级调试可用 `adb install -r app/build/outputs/apk/debug/app-debug.apk` 保留账号、Cookie、网页存储和历史。真机回归需实际安装并检查 1:1 NSH 聊天、设置/群聊网页回落、键盘/输入框、发送/停止、确认卡、文件选择/下载与前后台切换状态保持。

# 安装包签名与公证配置（Windows Authenticode / macOS Developer ID）

本文档对应 PLAT-01 / HOME-423-03。仓库已准备好 env 驱动的签名/公证配置与 CI 步骤；**实际签名需要用户提供证书与 Apple 开发者账号**，无证书环境只能产出未签名包。

## 1. 需要用户提供的材料

### Windows（Authenticode）

二选一：

1. **OV/EV 代码签名证书**（`.pfx` / `.p12`，含私钥）：
   - 转为 Base64 存入 GitHub Secret `WINDOWS_CSC_LINK`；
   - 证书密码存入 `WINDOWS_CSC_KEY_PASSWORD`。
2. **Azure Trusted Signing**（推荐，免硬件令牌）：在 `pc/package.json` 的 `build.win` 增加 `azureSignOptions`（`publisherName`、`endpoint`、`certificateProfileName`、`codeSigningAccountName`），并在 CI 配置 Azure 凭据环境变量（`AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET`）。

### macOS（Developer ID + 公证）

- Apple Developer Program 会员（$99/年）；
- **Developer ID Application** 证书（`.p12`，含私钥）：Base64 存入 `MAC_CSC_LINK`，密码存入 `MAC_CSC_KEY_PASSWORD`；
- 公证凭据二选一：
  - Apple ID：`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`；
  - App Store Connect API Key：`APPLE_API_KEY`（Base64 `.p8`）、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`。

## 2. 仓库配置

`pc/package.json`：

- `build.win`：已移除 `signExecutable: false` / `verifyUpdateCodeSignature: false`；启用 `verifyUpdateCodeSignature: true`，`signtoolOptions.signingHashAlgorithms: ["sha256"]`、RFC3161 时间戳 `http://timestamp.digicert.com`。
- `build.mac`：已移除 `identity: null` 与 `dmg.sign: false`；启用 `hardenedRuntime: true`、`gatekeeperAssess: false`、`entitlements: build/entitlements.mac.plist`、`entitlementsInherit: build/entitlements.mac.inherit.plist`、`notarize: true`、`minimumSystemVersion: "12.0"`。
- `build.mac.extendInfo`：麦克风/Apple Events/屏幕录制/摄像头用途说明（见 [docs/platform-desktop.md](platform-desktop.md)）。
- `build/entitlements.mac.plist`：Electron JIT/unsigned executable memory、禁用库校验、音频输入、Apple Events 自动化；摄像头显式关闭。

`.github/workflows/release.yml`：

- `pc` job 把 `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` 传给 electron-builder；配置证书时运行 `Get-AuthenticodeSignature` 校验 `setup.exe` 与 `ChisaBot.exe` 为 `Valid`。
- `pc-mac` / `pc-mac-fallback` 通过 composite action 传入 `MAC_CSC_LINK`、`MAC_CSC_KEY_PASSWORD`、`APPLE_*`；配置证书时运行 `codesign --verify --deep --strict`、`spctl -a -vv --type execute`、`xcrun stapler validate`。
- 未配置证书时 `CSC_IDENTITY_AUTO_DISCOVERY=false`，electron-builder 跳过签名/公证（`notarize: true` 在无凭据时仅告警跳过），仍可产出未签名包用于内部测试。

## 3. 本地签名/公证验证

```powershell
# Windows
Get-AuthenticodeSignature .\ChisaBot-0.1.225-x64-setup.exe | Format-List Status, SignerCertificate
signtool verify /pa /v .\ChisaBot-0.1.225-x64-setup.exe
```

```sh
# macOS
codesign --verify --deep --strict --verbose=2 ChisaBot.app
spctl -a -vv --type execute ChisaBot.app
xcrun stapler validate ChisaBot.app
```

## 4. 发版检查清单补充

在 [docs/release-checklist.md](release-checklist.md) 基础上增加：

- Windows：`setup.exe` 与 `ChisaBot.exe` 的 Authenticode 状态为 `Valid`；SmartScreen 首次运行无「未知发布者」拦截。
- macOS：`codesign`/`spctl`/`stapler` 全部通过；Gatekeeper 首次打开无「无法验证开发者」；自动更新可用（`hasStableMacSignature` 返回 true）。
- 更新后 TCC 授权：麦克风、屏幕录制、辅助功能/Apple Events 是否需要重新授权，提示是否清楚。
- 密钥轮换：证书到期前更新 Secrets；旧版本更新清单签名密钥轮换遵循 `docs/pc-update-signing.md`。

## 5. 当前限制

- 本仓库/CI 未包含任何证书或 Apple 凭据；在用户提供上述材料前，发布产物仍为未签名包，macOS 自动更新保持禁用（客户端会引导到 Release 页手动下载）。
- Azure Trusted Signing 需要在用户 Azure 订阅中创建 Trusted Signing 账号与证书配置文件后，再补充 `azureSignOptions` 与 CI 凭据。

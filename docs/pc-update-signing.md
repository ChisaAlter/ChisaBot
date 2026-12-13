# 桌面更新清单签名

## 首次配置或轮换公钥

已有签名密钥的版本沿用原有信任关系。仅在首次建立签名或计划轮换时，在可信环境中运行 [gen-update-key.js](../pc/scripts/gen-update-key.js)，用 `--out` 指定仓库以外尚不存在的私钥路径。脚本向终端输出公钥信息。将输出的公钥条目写入通用版公钥表或自建版配置。

轮换时先用旧密钥发布同时信任新旧公钥的过渡版本。确认目标客户端已收到新公钥后再切换签名私钥。只信任旧公钥的客户端无法验证仅由新密钥签署的清单。

## Ed25519 签名（`pc-sign` job）

- **密钥隔离**：签名私钥 `PC_UPDATE_SIGNING_KEY`（Ed25519 PKCS8 PEM）仅存在于 `pc-release` Environment，绝不注入运行 `electron-builder` 的构建机。
- **公钥策略**：
  - `generic` 正式发布强制要求 [pc/src/update-keys.json](../pc/src/update-keys.json) 非空，且签名私钥对应的 `keyId` 必须在公钥表中。
  - `custom` 自建版由仓库变量 `CHISABOT_UPDATE_PUBKEYS` 在 `--configure` 阶段生成公钥表；留空时跳过签名且该自建包客户端不验签。
- **签名与篡改自检**（[pc/scripts/sign-update.js](../pc/scripts/sign-update.js)）：
  - 签名永远在 `--stamp` 之后执行，为 `latest.yml` 与 `latest-mac.yml` 写入 `chisabotSig`（多架构清单同时为 `files[]` 每项写入 `chisabotSigs`）。
  - 签完立即执行 `node scripts/sign-update.js --verify <manifest> --keys <keys> --tamper-check`，依次篡改 `version`、`path`、`sha512`、`size`、`chisabotShell`、`fullInstall` 及安装包首字节，任一项未被拒绝即中止发布。

[发版流程](release.md) · [客户端如何决定是否安装](online-update.md)

# 浏览器扩展商店就绪与分发说明

## 1. 商店审核材料

- 隐私政策草案：[browser-extension/store/privacy-policy.md](../browser-extension/store/privacy-policy.md)
- 权限用途说明：[browser-extension/store/permissions.md](../browser-extension/store/permissions.md)
- 商店文案与素材清单：[browser-extension/store/listing.md](../browser-extension/store/listing.md)
- 截图/宣传图目录：[browser-extension/store/assets/README.md](../browser-extension/store/assets/README.md)

提交 Chrome Web Store / Edge Add-ons 前需补齐：公开 HTTPS 隐私政策链接、至少 3 张 1280×800 截图、440×280 小图、128×128 图标（`bun run build:extension` 生成）。

## 2. 权限说明

`browser-extension/manifest.json` 当前声明：

- `sidePanel`、`tabs`、`tabGroups`、`debugger`、`scripting`、`storage`、`activeTab`、`webNavigation`、`contextMenus`、`alarms`；
- `host_permissions: ["http://*/*", "https://*/*"]`；
- 全站 content script 注入划词工具栏。

`debugger` 仅用于用户显式触发页面操作时的 CDP 自动化，操作结束即 detach；全站 host 权限用于自托管场景下用户任意站点/任意服务器地址，逐项理由见 `store/permissions.md`。扩展不加载远程脚本，CSP 仅允许 `'self'`。

## 3. 固定扩展 ID（manifest key）

- `manifest.json` 的 `key` 为 RSA-2048 公钥（SPKI DER Base64），用于固定扩展 ID：自托管「加载已解压的扩展程序」时移动/重装目录不会改变 ID，`chrome.storage.local` 中的设备令牌与配对得以保留。
- 对应私钥不进入仓库，由发布者离线保管；仅在需要重新生成 key 时使用。Chrome Web Store 版本由商店分配 ID，`key` 不影响商店上架。
- 回归测试：`bun test browser-extension/tests/store-readiness.test.ts`。

## 4. 更新与分发机制

1. **Chrome Web Store / Edge Add-ons（推荐）**：商店自动更新；`publish-extension` job 在配置 `CHROME_WEBSTORE_CLIENT_ID` / `CHROME_WEBSTORE_CLIENT_SECRET` / `CHROME_WEBSTORE_REFRESH_TOKEN` / `CHROME_WEBSTORE_EXTENSION_ID` 后调用 `browser-extension/scripts/publish-store.mjs` 上传并发布 ZIP；未配置时跳过，可手动上传 `browser-extension/dist/chisabot-chrome-extension.zip`。
2. **自托管 ZIP**：服务端设备页提供 `GET /api/devices/extension/download`；用户解压到固定目录后通过「加载已解压的扩展程序」安装。服务端升级后重新下载 ZIP 并在 `chrome://extensions` 点击「重新加载」。
3. **版本漂移**：服务端 `/api/devices/extension/meta` 返回内置扩展版本；设备页展示版本号。当前扩展未内置自动更新器（MV3 自托管扩展无法静默更新），因此以商店自动更新为主、自托管 ZIP 为离线/内网兜底。
4. **离线/内网**：直接分发 `browser-extension/dist/chisabot-chrome-extension.zip`，无需访问商店。

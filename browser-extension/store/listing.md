# 商店上架素材与文案

## 基本信息

- 名称：ChisaBot 浏览器伴侣
- 简短描述（132 字符内）：在浏览器侧边栏与你的 ChisaBot 助手实时对话，按需读取并协作操控当前网页。
- 分类：Productivity / 生产力
- 语言：中文（简体）、English
- 隐私政策：`browser-extension/store/privacy-policy.md`（上架时发布为公开 HTTPS 页面）
- 支持渠道：ChisaBot 仓库 Issues / 部署方支持渠道

## 权限审核说明（提交时粘贴）

- `debugger`：仅用于用户明确授权的页面自动化（点击/输入/滚动/截图），操作结束立即 detach；不使用 CDP 执行远程代码或绕过同源策略。
- 全站 `host_permissions`：ChisaBot 为自托管产品，用户可连接任意自建服务器并操作任意站点，无法预置域名白名单；扩展仅在用户触发操作时读取当前页，且受服务端权限档位与站点黑名单限制。
- 无远程代码：所有脚本随扩展打包，`content_security_policy` 仅允许 `'self'`。

## 截图与宣传素材清单（提交前补齐）

- [ ] 图标 128×128（构建产物 `browser-extension/dist/icons/icon-128.png`）
- [ ] 商店小图 440×280
- [ ] 截图 1280×800（至少 3 张：侧栏对话、划词工具栏、页面操作光框）
- [ ] 宣传图 1400×560（可选）
- [ ] 隐私政策公开链接
- [ ] 权限用途说明（本文件 + permissions.md）

## 分发与更新机制

1. **Chrome Web Store / Edge Add-ons（推荐）**：商店自动更新；`manifest.json` 的 `key` 固定扩展 ID，升级后保留 `chrome.storage.local` 中的设备令牌与配对。
2. **自托管 ZIP**：服务端设备页提供 `GET /api/devices/extension/download` 下载同版 ZIP；用户解压到固定目录后通过「加载已解压的扩展程序」安装。`key` 固定扩展 ID，移动/重装目录不会丢失配对；服务端升级后需重新下载并点击「重新加载」。
3. **版本漂移提示**：服务端 `/api/devices/extension/meta` 返回当前内置扩展版本；设备页展示版本号，升级服务端后请按提示重新加载扩展。
4. **离线/内网**：可直接分发 `browser-extension/dist/chisabot-chrome-extension.zip`，无需访问商店。

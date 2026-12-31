# 第三方开源组件与代码来源说明

ChisaBot 部分早期基础框架源自 [CopilotKit/OpenBot](https://github.com/CopilotKit/OpenBot)（MIT License），原始版权声明与自有模块版权声明一并保留于仓库根 [LICENSE](../LICENSE)。

## 核心执行与协议依赖

- **DSH 执行内核**（`runtime/dsh/package.json`）：使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 `@deepseek-ai/dsh*` 系列包与 `@deepseek-ai/cordis`，各包许可遵循其发布包内声明。
- **[AG-UI](https://github.com/ag-ui-protocol/ag-ui)**：代理与会话事件交互协议类型。
- **[Magpie](https://github.com/yetone/magpie)**：可独立部署的模型网关，通过 HTTP API 集成；其源码、镜像和依赖遵循该项目自身的许可。

## 仓库内置第三方源码与字体

以下直接纳入仓库源码或静态资源的文件保留各自独立的版权与许可证声明：

- `app/src/vendor/shadcn-react-message-scroller/LICENSE.md`：MIT License，Copyright (c) 2023 shadcn。
- `app/src/components/ui/live-waveform.tsx`：MIT License，Copyright (c) 2025 Eleven Labs Inc.（改编自 [elevenlabs/ui](https://github.com/elevenlabs/ui)）。
- `app/src/lib/qr/qrcodegen.ts`：MIT License，Copyright (c) Project Nayuki（源自 [nayuki/QR-Code-generator](https://github.com/nayuki/QR-Code-generator)）。
- `app/src/assets/fonts/LICENSE-Sora.txt`：SIL Open Font License 1.1，Copyright 2019 The Sora Project Authors。

## 技能、IM 协议与架构设计参考

工程纪律技能与工作流（`examples/zh-CN/skills.yaml` 中 `# >>> pstack-port` 区块、`server/src/workflows/presets/pstack-adversarial-review.md`，原参考 `pstack-port.md`）移植自：

- [cursor/plugins 的 pstack 插件](https://github.com/cursor/plugins/tree/main/pstack)（MIT，Copyright (c) Cursor，作者 Lauren Tan / poteto）：24 条工程原则、`unslop`/`technical-writing`/`tdd`/`benchmark-checklist` 等技能正文按其 `SKILL.md` 原文移植，`pstack-adversarial-review` 按其 `interrogate` 技能流程改写为 ChisaBot 工作流格式。

IM 接入（`server/src/im/`，原参考 `im.md`）参考了以下项目的设计和公开协议格式，未直接复制其业务代码：

- [LangBot](https://github.com/langbot-app/LangBot)（Apache-2.0）：平台配置项与飞书、QQ 官方机器人、企业微信智能机器人、个人微信 ClawBot（iLink）的消息格式和流程。
- [larksuite/node-sdk](https://github.com/larksuite/node-sdk)（MIT，Copyright (c) Lark Technologies）：飞书长连接握手与 pbbp2 帧字段号（`server/src/im/feishu-proto.ts` 按其 `ws-client/proto-buf/pbbp2.js` 重写）。
- [OneBot 11](https://github.com/botuniverse/onebot-11) 标准：QQ 个人号协议端的正向 / 反向 WebSocket。
- [AstrBot](https://github.com/AstrBotDevs/AstrBot)（AGPL-3.0）、[cc-connect](https://github.com/chenhg5/cc-connect)：仅参考产品形态，未使用代码。

任务触发、交付状态与聊天连续性设计参考了以下开源项目（仅借鉴公开架构与交互思路，未引入其受限资产或捆绑组件）：

- [aibot-fans/dsh-bot](https://github.com/aibot-fans/dsh-bot)（代码 Apache-2.0）：附件草稿持久性、会话连接所有权、触发水位与记忆来源溯源思路。
- [BotHarness/DeepSeekBot](https://github.com/BotHarness/DeepSeekBot)（MIT）：外部发件箱（Outbox）未知结果边界与备份校验思路。
- [milind-soni/OpenMausBot](https://github.com/milind-soni/OpenMausBot)（Apache-2.0）：阅读视口锚点与错误恢复入口设计对照。

本说明记录主要代码来源与致谢，不替代 `node_modules` 各第三方依赖、外部服务或模型权重附带的完整许可证声明。

## 源码署名与改编来源（补充）

以下来源在源码注释中明确引用或改编，分发时保留署名与许可证：

- **steel-browser**（Apache-2.0）：`agent-computer/src/screencast.ts`、`app/src/components/computer/live-screen.tsx` 的屏幕流/浏览器控制思路与实现参考。许可证文本：https://www.apache.org/licenses/LICENSE-2.0
- **Chrome DevTools**（BSD-3-Clause）：`agent-computer/src/screencast.ts`、`app/src/components/computer/live-screen.tsx` 的 CDP 帧处理参考。许可证文本：https://chromium.googlesource.com/chromium/src/+/main/LICENSE
- **DS-Bot / Hermes**：`app/src/components/channels/chat-messages.ts` 的 `visibleReasoning` 展示与 `runtime/dsh/src/action-promise.mjs` 的 Hermes adapter 思路参考；未复制受限代码。
- **DS-Bot**（Apache-2.0，https://github.com/Fei-Craft/DS-Bot）：`android/app/src/main/java/cn/ayase/chisabot/UnifiedPushReceiver.kt`、`UnifiedPushClient.kt`、`PushNotifications.kt` 的 UnifiedPush 接收器/通知通道/后台策略，以及 `pc/src/mac-update.js` 的 macOS 原地更新（SHA256SUMS、ditto、Info.plist/codesign 校验、原子交换与回滚）参考并改编自 DS-Bot 的 Android 原生通知模块与 `app/src/mac-updater.mjs`。许可证文本：https://www.apache.org/licenses/LICENSE-2.0
- **DS-Bot**（Apache-2.0）：`server/src/plugins/mcp-lazy.ts`、`server/src/plugins/tool-schema-compact.ts`、`server/src/plugins/tool-result-normalize.ts` 的 MCP 工具 schema 按需加载（`mcp_search`/`mcp_call`）、无损 schema 压缩与工具结果归一化思路参考 DS-Bot #4493/#4521/#4522；未复制代码。许可证文本：https://www.apache.org/licenses/LICENSE-2.0
- **DS-Bot**（Apache-2.0，Copyright 2026 Fei2411 and the DS Bot contributors）：改编自 https://github.com/Fei-Craft/DS-Bot/tree/c6720a193d72dcb337ec4756d743bedc050b4081 —— 上游 `ds-bot/src/host/workspace-panel.js`（`CODE_LANGUAGES`、`resolveCodeLanguage`、`MARKDOWN_EXTS`、`HTML_EXTS` 与 `classifyExtractedBuffer` 类型分流流程）及 `ds-bot/src/host/preview-archive.js`（`controlByteRatio` 二进制字节比判定）移植适配至 `app/src/lib/rich-previews/preview-kind.ts`；上游 `app/ui/src/file-preview.js`（`CodeLines` 行表格与 `data-wrap` 换行开关、`FilePreview` 阅读分支）与 `mobile/src/screens/Chat.tsx`（独立阅读 Modal 布局）及 `app/ui/src/app.css`（`.dsb-pv-md` 78ch 阅读列宽与 `.dsb-pv-code*` 滚动/换行规则）移植适配至 `app/src/components/rich-previews/text-reader-dialog.tsx`、`app/src/components/rich-previews/code-preview-body.tsx` 与 `app/src/styles.css`（`.text-reader-*` 规则）。适配点：外壳与控件替换为 ChisaBot `ui/Dialog`/`Button`/`CopyButton`/`Empty`/`ErrorCard` 原语，Markdown 渲染复用仓库现有 `SmoothStreamdown`，语法分词复用仓库现有 `text-highlight.ts`，颜色/字号/间距映射到 `tokens.css` 令牌，去除虚拟列表行锚点状态机（有界 384 KiB 文本直接渲染）。各改编文件头部保留 Apache-2.0 版权与来源注释。许可证文本：https://www.apache.org/licenses/LICENSE-2.0
- **T3 Code**：`pc/src/agent-runtime/shadow-home.js` 的 shadow home 思路参考。
- **LoopForge**：`server/src/workflows/tools.ts` 的工作流工具设计参考。
- **DoroBot**：`server/src/plugins/mcp-shape.ts` 仅借鉴 MCP 形态思路，未复制 MITNC 代码。
- **LibreOffice**（MPL-2.0）：随 `@deepseek-ai/libreoffice-kit` 原生包分发；源码获取：https://www.libreoffice.org/about-us/source-code/ 与 https://github.com/deepseek-ai/dsh-libreoffice-kit 。
- **chengshx/xhai-ima-kb-mcp**（MIT，Copyright (c) 2026 程少 (xhai)，commit `998eb137b82902f21b1c2afca446f23e49bdf414`，https://github.com/chengshx/xhai-ima-kb-mcp/tree/998eb137b82902f21b1c2afca446f23e49bdf414）：移植并适配 ima 知识库上传/入库流程与腾讯云 COS 临时凭证 HMAC-SHA1 PUT 签名——上游 `src/cos.mjs` 改编至 `server/src/services/ima/cos.ts`，上游 `src/tools.mjs` 的 `checkRepeated`/`createMediaAndUpload`/`ima_upload_file`/`ima_list_addable_knowledge_bases` 改编至 `server/src/services/ima/tools.ts` 与 `server/src/services/ima/ima-client.ts`。适配点：改为不启动 MCP 进程、不读写本地配置文件、不跑 shell 的服务端纯函数与窄工具模块，Client ID / API Key 仅在服务器内存经 `vault.internal.reveal` 注入 ima 请求头，模型与用户均不可见密钥值；COS 仅允许 `*.myqcloud.com` 或隔离测试 loopback 地址、禁止自动重定向并脱敏临时密钥。各移植文件头部保留完整 MIT 许可证全文与版权行。许可证文本：https://opensource.org/licenses/MIT
- **DeepSeek Harness**（MIT License，Copyright (c) 2026 DeepSeek，commit `c66d0951286d8351e85186dc50d660ae2703ba4c`，https://github.com/deepseek-ai/deepseek-harness/tree/c66d0951286d8351e85186dc50d660ae2703ba4c/apps/desktop）：`pc/scripts/nsis-build-hook.cjs` 的 `computeFinalScript` 幂等补丁与 `extractUsing7za` 模板覆盖思路移植自 `apps/desktop/scripts/windows-directory-installer.mjs`（本仓未搬入其 `window-frame.dll` 皮肤与目录提升机制）；`pc/build/installer.nsh` 中直接解压到安装目录、解压后校验关键产物再报错退出的做法改编自 `apps/desktop/scripts/installer-directories.nsh`。许可证文本：https://opensource.org/licenses/MIT
- **DS-Bot**（Apache-2.0，Copyright 2026 Fei2411 and the DS Bot contributors，commit `e818174f1d48b06150989ee21239c2ed5bf05e66`，https://github.com/Fei-Craft/DS-Bot）：`pc/build/installer.nsh` 的 `customHeader` 按 `LANG_SIMPCHINESE`/`LANG_ENGLISH` 条件定义 `LangString`（避免 makensis warning 6040 phantom language table）、`SHChangeNotify` 非阻塞刷新（`SHCNF_FLUSHNOWAIT`，上游 #3581 思路）以及无内容 `Page custom` 在 create 回调里 `Abort` 跳过页面/`SendMessage $HWNDPARENT 0x408 -1 0` 回退的写法改编自其 `app/build/installer.nsh`。许可证文本：https://www.apache.org/licenses/LICENSE-2.0
- **electron-builder**（MIT，https://github.com/electron-userland/electron-builder）：安装进度条问题定位与 `Nsis7z` 进度写控件 1004 的行为参考 issue #10469 与 PR #10501（未复制其代码）；`pc/scripts/nsis-build-hook.cjs` 直接使用其 pinned `app-builder-lib` 模板做唯一锚点文本替换。许可证文本：https://opensource.org/licenses/MIT

## 平台分发依赖（PC 安装包 / 服务端镜像）

| 组件 | 版本 | 许可证 | 分发位置 | 说明 |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/libreoffice-kit` | 0.1.5 | MPL-2.0 | PC 安装包 `app.asar` 内 `local-server/runtime/dsh/node_modules/@deepseek-ai/libreoffice-kit` | 纯 JS 适配层；源码：https://github.com/deepseek-ai/dsh-libreoffice-kit |
| `@deepseek-ai/libreoffice-kit-win32-x64` | 0.1.5 | MPL-2.0 | Windows PC 安装包 `resources/node_modules/@deepseek-ai/libreoffice-kit-win32-x64`（真实磁盘目录，不进 asar） | 内含 LibreOffice 引擎与第三方声明（见包内 `NOTICE`/`LICENSE`/`licenses`/`sources`） |
| `@deepseek-ai/libreoffice-kit-darwin-arm64` | 0.1.5 | MPL-2.0 | macOS arm64 安装包 `Contents/Resources/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64` | 同上 |
| `@deepseek-ai/libreoffice-kit-darwin-x64` | 0.1.5 | MPL-2.0 | macOS x64 安装包 `Contents/Resources/node_modules/@deepseek-ai/libreoffice-kit-darwin-x64` | 同上 |
| `@deepseek-ai/libreoffice-kit-win32-arm64` | 0.1.5 | MPL-2.0 | 可选（当前未构建） | 同上 |
| `@deepseek-ai/libreoffice-kit-wasm` | 0.1.5 | MPL-2.0 | 可选回退包（目标原生包存在时已裁剪） | 同上 |
| LibreOffice（引擎） | 随 libreoffice-kit 打包 | MPL-2.0 | 随上述原生包分发 | 保留包内 `LICENSE`/`NOTICE`，并提供源码获取方式 |
| `@deepseek-ai/dsh` 及 `@deepseek-ai/dsh-*` | 0.2.2-rc.1 | 以发布包内声明为准（需逐包核对） | 服务端镜像与 PC 本地服务端（PC 内进 `app.asar`，仅原生二进制在 `app.asar.unpacked`） | 当前为预发布（RC）版本；发布说明记录风险并跟踪稳定版升级 |

MPL-2.0 合规要点：保留受覆盖文件的许可证与版权声明；若修改 MPL 覆盖文件，需公开修改后的源码；在第三方声明中提供源码获取方式。完整清单与依据见 [docs/platform-licensing.md](platform-licensing.md)。

## 桌面端打包的 Apache-2.0 依赖

PC 安装包打包了以下 Apache-2.0 依赖，分发时保留其许可证文本与 NOTICE（如包内提供）：

- `@json-render/core`、`@json-render/react`（Apache-2.0）
- `streamdown`（Apache-2.0）
- `drizzle-orm`（Apache-2.0）
- `@electric-sql/pglite`（Apache-2.0）
- `playwright-core`（Apache-2.0）
- `sharp`（Apache-2.0）

## 运行时与浏览器许可文本

- **DSH**：`@deepseek-ai/dsh*` 与 `@deepseek-ai/cordis` 的许可证以各发布包内 `LICENSE`/`NOTICE` 为准；仓库 `runtime/dsh/package.json` 锁定版本。
- **Electron**（MIT）：https://github.com/electron/electron/blob/main/LICENSE
- **Chromium**（BSD-3-Clause）：https://chromium.googlesource.com/chromium/src/+/main/LICENSE
- **Playwright**（Apache-2.0）：https://github.com/microsoft/playwright/blob/main/LICENSE
- **LibreOffice**（MPL-2.0）：https://www.libreoffice.org/about-us/source-code/

## 品牌资产

ChisaBot 名称、Logo（`docs/images/logo.png`、`assets/brand/`）与视觉资产不随 MIT License 授权；未经许可不得用于暗示背书、仿冒或误导性分发。第三方商标归其各自所有者。

## 生成 SBOM 与许可报告

```sh
bun run license:report   # 生成 docs/licenses/sbom.json 与 docs/licenses/summary.md
bun run check:licenses   # 检查依赖许可证与关键声明是否齐全
```

发布前请运行上述命令，并将生成的 SBOM 随 Release 资产提供；详见 [release-checklist.md](release-checklist.md)。

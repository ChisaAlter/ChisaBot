# 大文件拆分记录与剩余清单

Wave 3 架构打磨（HOME-422-08）对 8 个 >1500 行的最大源文件做了低风险拆分：只移动/提取纯函数、类型、常量或数据，不改变行为，原模块通过 import/re-export 保持对外导出不变。

## 已拆分

| 原文件 | 原行数 | 拆分后 |
| --- | --- | --- |
| `server/src/schedules/service.ts` | 3433 | `service.ts` 2943 + `when.ts` 295 + `dedup-ledger.ts` 174 + `format.ts` 39 + `errors.ts` 1 |
| `server/src/plugins/app-package.ts` | 3089 | `app-package.ts` 1397 + `app-package-validation.ts` 1181 + `app-package-format.ts` 382 + `app-package-memory-storage.ts` 132 + `app-package-storage-types.ts` 109 |
| `server/src/plugins/directory.ts` | 2744 | `directory.ts` 75 + `directory-types.ts` 60 + `directory-data-a1.ts` 670 + `directory-data-a2.ts` 983 + `directory-data-b.ts` 979 |
| `server/src/im/service.ts` | 2962 | `service.ts` 2679 + `protocol.ts` 335 |
| `app/src/components/chat/bot-bubbles.tsx` | 2865 | `bot-bubbles.tsx` 2339 + `bot-bubble-parsers.ts` 557 |
| `server/src/conversation-runtime.ts` | 2845 | `conversation-runtime.ts` 2641 + `model-capabilities.ts` 229 |
| `server/src/chat-files/service.ts` | 2694 | `service.ts` 1818 + `document-text.ts` 895 |
| `app/src/lib/conversations/thread-inbox.ts` | 2611 | `thread-inbox.ts` 2354 + `inbox-triage.ts` 279 |

## 剩余 >1500 行文件（按行数降序）

拆分后仍有以下文件超过 1500 行，留待后续按职责继续拆（优先 `scripts/check-arch.ts`、`server/src/plugins/routes.ts`、`server/src/schedules/service.ts`、`server/src/im/service.ts`、`browser-extension/src/background/index.ts`）：

| 行数 | 文件 |
| --- | --- |
| 7169 | `scripts/check-arch.ts` |
| 3292 | `server/src/plugins/routes.ts` |
| 2943 | `server/src/schedules/service.ts` |
| 2679 | `server/src/im/service.ts` |
| 2676 | `browser-extension/src/background/index.ts` |
| 2641 | `server/src/conversation-runtime.ts` |
| 2533 | `server/src/chat-files/media-pool-service.ts` |
| 2448 | `server/src/conversations/mid-turn-triage.ts` |
| 2443 | `server/src/local-agents/core-dispatch.ts` |
| 2427 | `app/src/lib/chat/session-client.ts` |
| 2417 | `server/src/workflows/engine.ts` |
| 2409 | `agent-computer/src/index.ts` |
| 2403 | `server/src/personal-sources/service.ts` |
| 2354 | `app/src/lib/conversations/thread-inbox.ts` |
| 2339 | `app/src/components/chat/bot-bubbles.tsx` |
| 2321 | `server/src/devices/browser-companion.ts` |
| 2301 | `app/src/lib/i18n/messages/en.ts` |
| 2249 | `server/src/config.ts` |
| 2227 | `pc/src/main/window-manager.js` |
| 2214 | `server/src/confirmations/service.ts` |
| 2194 | `server/src/local-conversations/inbox-routes.ts` |
| 2191 | `server/src/local-conversations/run-execution.ts` |
| 2186 | `pc/src/updater.js` |
| 2179 | `pc/src/accessibility-bridge.js` |
| 2171 | `app/src/lib/settings/registry.ts` |
| 2168 | `pc/src/agent/code-ops.js` |
| 2160 | `app/src/lib/i18n/messages/zh-CN.ts` |
| 2155 | `server/src/task-center/service.ts` |
| 2125 | `server/src/devices/routes.ts` |
| 2101 | `app/src/components/rich-previews/rich-previews.tsx` |
| 2098 | `server/src/agents/dsh-runtime.ts` |
| 2070 | `app/src/components/layout/working-crew-strip.tsx` |
| 2048 | `server/src/channels/attachments.ts` |
| 1981 | `server/src/channels/group.ts` |
| 1966 | `server/src/memory-notes/service.ts` |
| 1961 | `server/src/channels/routes.ts` |
| 1955 | `server/src/agents/turn-tool-assembly.ts` |
| 1921 | `pc/src/agent-runtime/antigravity-managed.js` |
| 1905 | `app/src/components/devices/devices.tsx` |
| 1890 | `app/src/components/channels/chat-transcript.tsx` |
| 1885 | `server/src/thread-inbox.ts` |
| 1878 | `server/src/devices/tools.ts` |
| 1866 | `app/src/routes/_authed/admin/plugins/$key.tsx` |
| 1845 | `shared/net/guarded-fetch.ts` |
| 1825 | `pc/src/main/profile-orchestrator.js` |
| 1818 | `server/src/chat-files/service.ts` |
| 1796 | `server/src/plugins/mcp-enhancements.ts` |
| 1792 | `server/src/audio/speech-service.ts` |
| 1750 | `server/src/live-panels/service.ts` |
| 1743 | `server/src/local-conversations/agent-runner.ts` |
| 1738 | `pc/src/agent/win-ps-helper.js` |
| 1731 | `app/src/components/app-sidebar/app-sidebar.tsx` |
| 1713 | `server/src/computer/gateway.ts` |
| 1702 | `server/src/devices/hub.ts` |
| 1693 | `app/src/lib/appearance.ts` |
| 1648 | `app/src/components/channels/group-chat-view.tsx` |
| 1638 | `server/src/local-agents/task-store.ts` |
| 1598 | `shared/browser-companion.ts` |
| 1588 | `server/src/agents/core-engine-service.ts` |
| 1576 | `app/src/components/settings/app-packages-panel.tsx` |
| 1576 | `agent-computer/src/egress.ts` |
| 1570 | `app/src/components/settings/appearance-preferences.tsx` |
| 1556 | `app/src/components/panels/task-rail-detail-dialog.tsx` |
| 1549 | `pc/src/agent-runtime/index.js` |
| 1536 | `shared/json-render/catalog.ts` |
| 1517 | `server/src/workers/service.ts` |
| 1515 | `app/src/routeTree.gen.ts` |
| 1506 | `app/src/components/channels/channel-chat.tsx` |

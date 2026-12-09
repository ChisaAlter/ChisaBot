# ChisaBot 系统架构

本文档记录清理收口后的 ChisaBot 项目级分层架构与核心边界，作为各端开发与演进的单一事实来源。

---

## 1. 总体拓扑与分层

ChisaBot 采用**同源优先、单向依赖、Fail-Closed 路由**的多端协同架构：

```mermaid
flowchart LR
  subgraph Clients["客户端层"]
    Web["Web 前端 (app/)"]
    PC["桌面壳 (pc/ Electron)"]
    Android["Android (android/ NSH + WebScreen)"]
    Ext["浏览器扩展 (browser-extension/)"]
  end

  subgraph Core["服务端与运行内核"]
    API["Hono API & Wiring Root (server/)"]
    DSH["DSH 运行时插件 (runtime/dsh/)"]
    Computer["云端浏览器与工作区 (agent-computer/)"]
  end

  subgraph Data["存储与共享契约"]
    DB["PostgreSQL + pgvector / 内嵌 PGlite"]
    Shared["跨端共享契约 (shared/)"]
  end

  Web --> API
  PC --> API
  Android --> API
  Ext --> API
  API --> DSH
  API --> Computer
  API --> DB
  Clients -.-> Shared
  Core -.-> Shared
```

- **同源交付**：生产容器由 `server/` 直接托管 `app/dist`，避免跨域凭据暴露；桌面端在远端离线或本地模式时加载内置 `web-bundle` 与本地内嵌服务端。
- **跨端共享契约**：`shared/` 不属于独立工作区，但被 `app/` 与 `server/` 直接导入（因此安装依赖固定使用 `--linker hoisted`）。

---

## 2. Web 前端（`app/`）

- **技术栈**：React 19、TanStack Router、TanStack Query、Tailwind CSS v4、Vite 7。构建/开发前置脚本 [scripts/generate-app-config.ts](../scripts/generate-app-config.ts) 从 `examples/zh-CN/` 租户包生成运行时应用配置。
- **单向数据层与零循环依赖**：
  - 依赖方向严格保持 `routes/` → `components/` → `lib/` & `hooks/` → `shared/`，禁止下层反引上层视图组件。
  - 按领域拆分 `queries.ts` / `mutations.ts`（如 `lib/agents/`、`lib/agent-core/`、`lib/channels/`、`lib/computers/`、`lib/settings/`），避免组件内散落手工请求与缓存失步。
- **对话数据层与渲染层解耦**：
  - [app/src/lib/chat/transcript-data-layer.ts](../app/src/lib/chat/transcript-data-layer.ts) 定义 `TranscriptDataLayer` 统一接口（`items`、`prependHistory`、`scrollToBottom`、`scrollToMessage`），将消息获取与尾窗/虚拟化滚动渲染解耦。

---

## 3. 服务端核心（`server/`）

### 3.1 精简 Wiring Root 与路由挂载

- **装配根**：[server/src/index.ts](../server/src/index.ts)（严格 ≤ 800 行，禁止内联 SQL/DDL 与业务逻辑），按依赖拓扑顺序装配 10 个运行时子模块（位于 `server/src/runtime/`）：
  1. `boot-foundation.ts`（数据库、配置、租户包、认证身份、审计与事件总线）
  2. `model-stack.ts`（模型目录、凭据解析与 Magpie 集成）
  3. `bot-services.ts`（审批确认门禁栈、Bot 领域服务与受控回合执行器）
  4. `core-infrastructure.ts`（插件存储、设备计算机网关与组件沙箱）
  5. `media-and-tools-services.ts`（设备 Hub、语音、书签、桌面浏览器桥接）
  6. `agent-core-wiring.ts`（DSH 基础设施、`AgentCoreEngineService` 与 `LocalAgentService`）
  7. `automation-services.ts`（IM 通道、定时任务、工作流引擎、面板服务）
  8. `background-sweeps.ts`（审批队列、职责引擎、群聊协调、留存清理）
  9. `social-and-voice-services.ts`（回复通知、分享服务与实时语音会话）
  10. `server-assembly.ts`（HTTP/WS 服务挂载、静默排空 `quiesce.ts` 与优雅关闭）
- **HTTP 入口**：[server/src/app.ts](../server/src/app.ts) 统一注册中间件（请求耗时监控、SSE 非缓冲头、会话增量、单用户/认证守卫）与各领域路由，并在配置 `APP_DIST_DIR` 时托管静态前端。

### 3.2 `plugins/store/` 物理三层分离

[server/src/plugins/store.ts](../server/src/plugins/store.ts) 是插件存储组合根，所有工具调用 `callTool()` 强制按以下三层顺序串行执行，严禁跨层合并或绕过：

| 层级                 | 模块文件                                                       | 职责边界                                                                                    |
| -------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Layer 1 · Grant**  | [grant-store.ts](../server/src/plugins/store/grant-store.ts)   | Bot / Skill / MCP 工具授权 CRUD、`decide()` 权限判定与可达 Bot 图计算；不触碰策略与网络传输 |
| **Layer 2 · Policy** | [policy-store.ts](../server/src/plugins/store/policy-store.ts) | 动作风险策略、内容治理、私密共享检查与一次性审批门禁（`evaluateToolCall`）                  |
| **Layer 3 · Audit**  | [audit-store.ts](../server/src/plugins/store/audit-store.ts)   | 仅追加审计记录（拒绝与执行结果），作为叶模块被上层单向依赖                                  |

外围支撑模块独立隔离，避免污染三层主链：
- [mcp-server-store.ts](../server/src/plugins/store/mcp-server-store.ts)：MCP 服务目录与工具缓存。
- [oauth-client-store.ts](../server/src/plugins/store/oauth-client-store.ts)：OAuth 客户端注册与用户令牌刷新。
- [brokered-store.ts](../server/src/plugins/store/brokered-store.ts)：精简后的 Composio 代理连接探测与生命周期管理。

### 3.3 `local-agents/` 单向无环图（DAG）

[server/src/local-agents/service.ts](../server/src/local-agents/service.ts) 将本地代理管理与设备执行拆解为清晰的单向 DAG，通过在构造期先行构建 `runtime-registry` 并单向注入 `coreContext`，彻底消除与 `core-engine-service` 的晚绑定循环：

```mermaid
flowchart TD
  Registry["runtime-registry.ts<br/>设备权限档位 / 实例存储 / 服务端宿主"]
  Auth["workspace-auth.ts<br/>工作区白名单与一键授权"]
  TaskStore["task-store.ts<br/>任务账本 / 进度流 / 恢复"]
  Dispatch["core-dispatch.ts<br/>核心尝试派发 / 子代理运行"]
  NodeProto["node-protocol.ts<br/>设备节点消息协议与 Hub 扩展"]
  Tools["tools.ts<br/>模型可见工具集"]
  Routes["routes.ts<br/>HTTP 管理与交互路由"]

  Registry --> Auth
  Registry --> TaskStore
  Registry --> Dispatch
  TaskStore --> Dispatch
  Registry --> NodeProto
  Auth --> NodeProto
  TaskStore --> NodeProto
  Dispatch --> NodeProto
  TaskStore --> Tools
  Dispatch --> Tools
  Auth --> Routes
  TaskStore --> Routes
  Dispatch --> Routes
```

### 3.4 单一 `agent-core` 内核与动态路由

- **唯一核心路由器**：[server/src/agents/core-routed-agent.ts](../server/src/agents/core-routed-agent.ts) 在回合入队事务内经 `prepareAdmissionPin` → `commitAdmissionPin` 将目标核心原子固定到 `chisabot_run_core_bindings`，运行期按固定记录路由至 `DshRuntimeAgent`、`ProviderCoreRuntimeAgent` 或内置执行循环。
- **Fail-Closed 原则**：已固定的 DSH 或外部实例核心若不可用，直接返回明确错误码（如 `core_dsh_unavailable`），永不静默降级至 `builtin`。
- **跨核心一致性**：通过 `core-session-ledger.ts` 与 `chisabot_run_commit_witnesses` 校验会话前缀哈希与截断计数；跨核心 Handoff、Pinning 与提交后钩子统一收口，DSH 子会话销毁失败时落盘 `chisabot_dsh_pending_disposals` 持久化重试。

### 3.5 统一运行时表 DDL

[server/src/db/ensure-runtime-tables.ts](../server/src/db/ensure-runtime-tables.ts) 是所有尚未冻结为编号 Drizzle SQL 迁移的运行时表（语音回合、DSH 待清理队列、Agent Core 设置/绑定/账本、本地代理实例/权限/任务表）的**唯一 DDL 信源**，由以下三处共同执行：

1. [server/scripts/migrate.ts](../server/scripts/migrate.ts)（PostgreSQL 生产/开发迁移）
2. [server/src/db/pglite-client.ts](../server/src/db/pglite-client.ts)（桌面本地模式与测试内嵌 PGlite 启动）
3. 各存储层幂等 `ensure()` 入口（仅委托调用，禁止在业务代码中散落内联 `CREATE TABLE`）

---

## 4. 跨端共享契约（`shared/`）

- **协议与领域契约**：`agent-core.ts`、`conversations.ts`、`local-agents.ts`、`system-update.ts`、`interaction-protocol.ts`、`confirmations.ts` 等统一约束前后端数据形态与状态枚举。
- **安全边界基元**：`trust-boundary.ts`、`untrusted-envelope.ts`（`markUntrusted` 不可信内容信封）、`content-safety-scanner.ts`、`net/ssrf.ts`、`net/guarded-fetch.ts`、`net/guarded-socket.ts`。
- **形式化验证基础设施**：[shared/verification/model-checker.ts](../shared/verification/model-checker.ts) 提供确定性 BFS 状态空间探索器，配合 `fast-check` 验证并发锁、CAS 审批、三层权限与断线重连账本不变量。

---

## 5. 桌面客户端（`pc/`）

### 5.1 模块化主进程架构

[pc/src/main.js](../pc/src/main.js)（Electron 45 主进程装配入口）负责旧目录迁移、单实例锁抢占、启动前硬件加速/时区/语音开关读取，并将运行时逻辑拆分为 6 个位于 `pc/src/main/` 的内聚控制器：

| 模块                                  | 职责                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| `pc/src/main/app-context.js`          | 共享运行上下文、配置与会话隔离分区（`PARTITION`）                            |
| `pc/src/main/window-manager.js`       | 主窗口、预热窗口、紧凑模式、深链与离线启动页生命周期                         |
| `pc/src/main/tray.js`                 | 系统托盘图标与常驻菜单                                                       |
| `pc/src/main/profile-orchestrator.js` | 三种运行配置切换：本地内嵌模式（`local`）、SSH 隧道（`cloud-ssh`）与远端直连 |
| `pc/src/main/update-controller.js`    | 自动更新调度、`chisabotShell`/`chisabotClient` 分流与退出安装协调            |
| `pc/src/main/ipc-router.js`           | 渲染进程 IPC 路由与桌面能力桥接                                              |
| `pc/src/main/shell-shortcuts.js`      | 快捷方式刷新与系统图标缓存维护                                               |

### 5.2 本地内嵌服务端与平铺三目录打包

桌面本地模式打包 [server/src/desktop-entry.ts](../server/src/desktop-entry.ts) + PGlite WASM（含 `pgvector`）+ Drizzle SQL 迁移 + 默认中文租户包 + DSH 运行时。

[pc/scripts/stage-local-server.js](../pc/scripts/stage-local-server.js) 将构建产物暂存为**物理零重叠的平铺三目录**，并通过 [pc/package.json](../pc/package.json) `extraResources` 分别映射进安装包：

| 暂存源目录（`pc/build-stage/local-server/`） | 打包目标路径（`resources/`）             | 内容                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `core/`                                      | `local-server/`                          | `server.mjs`、元数据、`drizzle/`、`examples/zh-CN/`、`deploy/vps-bootstrap.sh`、`runtime/dsh/src/`（**严禁嵌套任何 `node_modules`**） |
| `server-deps/`                               | `local-server/node_modules/`             | `@electric-sql/pglite`、`@electric-sql/pglite-pgvector`、`css-tree`（含 `mdn-data`）                                                  |
| `dsh-deps/`                                  | `local-server/runtime/dsh/node_modules/` | DSH 运行时纯生产依赖及目标平台原生可选包                                                                                              |

该结构从根源消除了 `electron-builder` 根级 `node_modules` 过滤干扰以及 Windows 并发复制 `EBUSY` 冲突。

---

## 6. DSH 运行时插件（`runtime/dsh/`）

- 运行在独立 Node.js（`>= 24.9`）进程中，基于 `@deepseek-ai/cordis` 与 `@deepseek-ai/dsh` 组装。
- [runtime/dsh/src/plugin.mjs](../runtime/dsh/src/plugin.mjs) 注册 `chisabot-runtime` 插件，按职责模块化拆分为：
  - `model-router.mjs`（`ChisaModelRouter`，将 LLM 调用桥接至 ChisaBot 模型栈）
  - `credential-overlay.mjs`（临时凭据覆盖层，进程退出即清空）
  - `subagent-runner.mjs`（会话绑定、重连、事件回执、空闲会话淘汰与子代理网关调用）
  - `steer-cut.mjs`（运行中插话 `steer` 与队列更新 `update-queue`）
  - `disposable-sessions.mjs`（一次性子会话清理）
  - `tool-loop-guard.mjs` / `compaction.mjs` / `preamble-prune.mjs` / `leaked-tool-call.mjs` / `host-lease.mjs`（循环熔断、上下文压缩、泄露过滤与宿主租约）
- 插件启动后向 `config.home/connection.json`（`0600` 权限）原子写入本地鉴权端点与 `generation`，暴露 `/api/chisabot/{bind,checkpoint,reattach,receipt,stop,steer,update-queue,release,dispose,health}` 供服务端安全调用。

---

## 7. 云端浏览器与 Android 端

- **`agent-computer/`**：基于 Playwright Chromium 的可控浏览器与工作区服务，支持实时画面流、人工接管与 Egress 策略推送；容器内运行于独立非特权用户 `pwuser`（UID 1001），仅监听 `127.0.0.1:4100`，所有操作须经 `server/` 策略审批与审计。
- **`android/`（NSH + WebScreen 混合架构）**：
  - [MainActivity.kt](../android/app/src/main/java/cn/ayase/chisabot/MainActivity.kt) 采用 Jetpack Compose 导航壳，主线默认启用 NSH 原生聊天层（`BuildConfig.NSH_ENABLED=true`，`minSdk=26`，源码位于 `android/nsh/` 与 `android/app/src/nsh/`），通过 `shouldKeepNshLayerAlive` 保活聊天层，同时将设置页与扩展页面路由至复用桌面同源前端的 `WebScreen`（共享 `CookieManager` 登录态）。
  - 传入 Gradle 属性 `-Pchisabot.enableNsh=false` 可切换为纯 WebScreen 模式（`minSdk=24`，不打入 `nsh*.aar`）。
  - 原生层集中承接扫码配对（`chisabot://pair`）、深链跳转（`chisabot://agent|channel/<id>`）、系统分享接收（`ACTION_SEND`）、语音通话音频桥接（`VoiceAudioBridge`）及应用内自更新（`Updater`）。

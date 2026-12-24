# 配置参考

本文汇总 ChisaBot 服务端与相关组件的环境变量、默认值、作用域与安全注意事项。`.env.example` 提供最小可用示例；部署细节见 [deploy.md](deploy.md)，数据保留见 [data-retention.md](data-retention.md)。

> 变量名与默认值以 `server/src/config.ts` 为准；新增用户可调变量时请同步更新本文与 `.env.example`（由对应维护者更新）。

## 1. 核心与数据库

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `DATABASE_URL` | 必填（或 PGlite） | 服务端 | PostgreSQL 连接串（需 pgvector）或 `pglite:///绝对路径` / `pglite://memory` |
| `DATABASE_POOL_MAX` | `20` | 服务端 | PostgreSQL 连接池上限，范围 1–200 |
| `PORT` / `SERVER_PORT` | `3001` | 服务端 | API 监听端口 |
| `CHISABOT_BIND_HOST` | `127.0.0.1` | 服务端 | 监听地址；容器内需 `0.0.0.0`，本地默认仅回环 |
| `CHISABOT_PUBLIC_URL` / `CHISABOT_APP_URL` | 空 | 服务端 | 对外访问地址，用于回调、分享与 Cookie |
| `CHISABOT_MIGRATIONS_DIR` | 内置 `server/drizzle` | 服务端 | 自定义 Drizzle 迁移目录 |
| `CHISABOT_RUNTIME_MODE` | 自动 | 服务端 | 运行模式（server / desktop-local 等） |
| `CHISABOT_SINGLE_USER` | 关 | 服务端 | 单用户模式；默认只接受回环 Host |
| `CHISABOT_SINGLE_USER_ALLOW_REMOTE` | 关 | 服务端 | 单用户模式允许远程访问（需配合 TLS/代理） |
| `CHISABOT_DESKTOP_LOCAL` / `CHISABOT_DESKTOP_LOCAL_TOKEN` | 桌面壳注入 | 桌面本地 | 桌面本地模式标记与一次性令牌 |
| `CHISABOT_DESKTOP_HOST_TOKEN` | 空 | 桌面 | 桌面宿主令牌 |
| `CHISABOT_APP_DIST_DIR` | 内置 | 服务端 | Web 静态资源目录 |
| `CHISABOT_SINGLE_INSTANCE_GUARD` | `warn` | 服务端 | 多副本检测：`warn` 记录警告继续运行，`reject` 拒绝启动，`off` 跳过；单实例是唯一支持拓扑 |
| `CHISABOT_ACCESS_LOG` | 开 | 服务端 | 设为 `off` 关闭 `http-access` 结构化访问日志 |
| `CHISABOT_SLOW_REQUEST_MS` | `1000` | 服务端 | `/api/*` 慢请求日志阈值（毫秒） |
| `CHISABOT_SLOW_QUERY_MS` | `200` | 服务端 | 慢数据库操作日志阈值（毫秒） |
| `CHISABOT_OPS_METRICS_PATH` | `/workspace/.chisabot-ops/budgets.json` | 服务端 | 运维预算指标文件路径；告警投递状态默认写同目录 `alert-state.json` |

## 2. 认证、会话与安全

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | 必填（OAuth 模式） | 服务端 | Better Auth 会话签名密钥 |
| `BETTER_AUTH_URL` | `CHISABOT_PUBLIC_URL` | 服务端 | Better Auth 回调基址 |
| `KEY_ENCRYPTION_KEY` | 必填 | 服务端 | 部署级 AES-GCM 密钥，加密凭据/vault/推送/联邦身份 |
| `TRUSTED_ORIGINS` | 同源 | 服务端 | 允许的跨域来源（逗号分隔） |
| `CHISABOT_TRUST_PROXY` | 关 | 服务端 | 信任反代写入的 `X-Forwarded-For` / `X-Real-IP`；仅在可信反代后开启 |
| `CHISABOT_TRUSTED_PROXY_CIDRS` | 空 | 服务端 | 可信代理网段 |
| `CHISABOT_SECURE_COOKIES` | 自动（HTTPS） | 服务端 | 强制 Secure Cookie |
| `CHISABOT_ALLOW_FAKE_IP` | 关 | 服务端 | 允许 Fake-IP/Tailscale 地址解析（配合网络守卫） |
| `CHISABOT_ACCOUNTS_UI` | 自动 | 服务端 | 是否显示账号管理 UI |
| `CHISABOT_EXTRAS` | 空 | 服务端 | 启用的可选功能模块（逗号分隔） |
| `CHISABOT_EXTERNAL_API` | 关 | 服务端 | 开启 `/api/v1/*` REST/SSE 与 `/api/mcp` MCP server（详见 [external-api.md](external-api.md)） |
| `CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE` | `120` | 服务端 | 每枚外部 API 令牌每分钟请求上限；`0` 关闭令牌级限流 |
| `CHISABOT_ACCESSIBILITY_DISABLED` | 关 | 服务端 | 关闭无障碍相关分析/辅助行为 |
| `CHISABOT_ORGANIZATION_AUTH_URL` | 空 | 服务端 | 组织认证服务地址 |
| `CHISABOT_GATEWAY_SECRET` / `CHISABOT_GATEWAY_SECRET_FILE` | 空 | 网关 | 认证网关共享密钥 |
| `INITIAL_ADMIN_EMAILS` | 空 | 服务端 | 初始管理员邮箱（逗号分隔） |
| `SIGNIN_ALLOWED_EMAIL_DOMAINS` | 空 | 服务端 | 允许登录的邮箱域 |
| `GOOGLE` / `MICROSOFT` / `OKTA` 相关变量 | 空 | 服务端 | OAuth 提供者配置；`MICROSOFT_OAUTH_TENANT_ID`、`OKTA_OAUTH_ISSUER` 等 |

## 3. 模型与推理

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_MAX_OUTPUT_TOKENS` | `32000` | 服务端 | 单次输出 token 上限 |
| `CHISABOT_MODEL_OAUTH_FILE` | 空 | 服务端 | 模型 OAuth 代理凭据文件 |
| `CHISABOT_MODEL_AUTH_REQUIRED` | 自动 | 服务端 | 是否要求模型鉴权 |
| `CHISABOT_MODEL_FALLBACKS` | 空 | 服务端 | 模型回退配置 |
| `CHISABOT_MODEL_FIRST_OUTPUT_MS` | 内置 | 服务端 | 首包超时（毫秒） |
| `CHISABOT_MODEL_COOLDOWN_MS` | 内置 | 服务端 | 模型失败冷却（毫秒） |
| `CHISABOT_MODEL_MAX_COOLDOWN_MS` | 内置 | 服务端 | 最大冷却时间（毫秒） |
| `CHISABOT_MODEL_STREAM_IDLE_MS` | 内置 | 服务端 | 流空闲超时（毫秒） |
| `CHISABOT_AGENT_CONNECT_TIMEOUT_MS` | 内置 | 服务端 | 智能体连接超时 |
| `CHISABOT_AGENT_KERNEL` | 自动 | 服务端 | 执行内核选择 |
| `CHISABOT_REPLY_SOURCES` | 关 | 服务端 | 结构化回复来源（网页聊天不写「来源：」行） |
| `CHISABOT_WEB_SEARCH_BUILTIN` | 关 | 服务端 | 显式启用内置 DuckDuckGo/Bing HTML 搜索抓取 |
| `CHISABOT_GITHUB_API_BASE` | `https://api.github.com` | 服务端 | GitHub API 基址（企业/代理） |
| `CHISABOT_ACP_REGISTRY_URL` | 空 | 服务端 | ACP 注册表地址 |

## 4. 运行时、并发与任务

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_DSH_ROOT` | 内置 `runtime/dsh` | 服务端 | DSH 运行时根目录 |
| `CHISABOT_DSH_HOME` | 数据目录 | 服务端 | DSH 主目录 |
| `CHISABOT_DSH_NODE` | 自动 | 服务端 | DSH Node 可执行文件 |
| `CHISABOT_DSH_RUNTIME_ENTRY` | 内置 | 服务端 | DSH 入口脚本 |
| `CHISABOT_DSH_TARGETS_FILE` | 空 | 服务端 | DSH 目标配置 |
| `CHISABOT_DSH_TOOL_GATEWAY_URL` | 空 | 服务端 | DSH 工具网关地址 |
| `CHISABOT_NODE_BUNDLE` | 空 | 服务端 | 内置 Node 包路径 |
| `CHISABOT_NODE_DIR` | 空 | 服务端 | Node 目录 |
| `CHISABOT_WORKERS_GLOBAL` | `10` | 服务端 | 全局 Worker 并发上限 |
| `CHISABOT_WORKERS_PER_USER` | `5` | 服务端 | 每用户 Worker 并发上限 |
| `CHISABOT_LOCAL_AGENT_TIMEOUT_MS` | `2700000`（45 分钟） | 服务端 | 本地智能体任务超时 |
| `CHISABOT_LOCAL_AGENT_LLM_CALLS` | 内置 | 服务端 | 本地智能体 LLM 调用上限 |
| `CHISABOT_BOT_FACTORY_MAX_DEPTH` / `CHISABOT_BOT_FACTORY_MAX_PER_USER` | 内置 | 服务端 | Bot 工厂深度与每用户上限 |
| `CHISABOT_BOT_HANDOFF_MAX_DEPTH` / `CHISABOT_BOT_HANDOFF_MAX_PER_RUN` | 内置 | 服务端 | 交接深度与每次运行上限 |
| `CHISABOT_TASK_CENTER` | 开（`0` 关闭） | 服务端 | 任务中心开关 |
| `CHISABOT_TASK_CENTER_ROOTS` | 空 | 服务端 | 任务中心允许的根目录（逗号分隔） |
| `CHISABOT_SERVER_AGENT_ROOTS` | 空 | 服务端 | 服务端智能体允许的工作根目录 |
| `CHISABOT_DEVICE_ASK_DEFAULTS` | 开（`0` 关闭） | 服务端 | 设备询问默认值 |
| `CHISABOT_IM` | 空 | 服务端 | IM 适配器开关/配置 |
| `CHISABOT_IM_ALLOW_QUERY_TOKEN` | 关 | 服务端 | 允许 IM 查询参数令牌 |
| `CHISABOT_INBOUND_EMAIL_DOMAIN` / `CHISABOT_INBOUND_EMAIL_SNS_TOPIC_ARNS` | 空 | 服务端 | 入站邮件域与 SNS 主题 |
| `CHISABOT_PANEL_COMMANDS` | 内置 | 服务端 | 面板命令开关 |
| `CHISABOT_GENERATIVE_UI` | 自动 | 服务端 | 生成式 UI 开关 |
| `CHISABOT_HERMETIC_REPLAY` | 关 | 测试/服务端 | 密封回放模式 |
| `CHISABOT_RELEASE_LOCKS_ON_START` | 自动 | 服务端 | 启动时释放遗留锁 |
| `CHISABOT_ORPHAN_SWEEP` / `CHISABOT_BOT_THREAD_ORPHAN_SWEEP` / `CHISABOT_PANEL_ORPHAN_SWEEP` / `CHISABOT_WORKER_ORPHAN_SWEEP` / `CHISABOT_SCHEDULES_SWEEP` / `CHISABOT_LIVE_PANEL_SWEEP` | 自动 | 服务端 | 各类孤儿/清理任务开关 |

## 5. 数据保留与审计

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `AUDIT_RETENTION_DAYS` | 未设置（默认 365 天） | 服务端 | 审计日志保留天数（≥1）；未设置使用默认 365 天，管理员可在管理后台覆盖 |
| `LOCAL_EVENT_RETENTION_DAYS` | `14` | 服务端 | 本地运行事件保留天数；`0`/`off`/`false` 关闭清理 |
| `LOCAL_EVENT_RETENTION_KEEP_RUNS` | `2` | 服务端 | 每个会话至少保留最近 N 次运行的完整事件 |

## 6. 更新与分发

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_PC_UPDATE_FEED_URL` | 空 | 服务端 | PC 更新源（`latest.yml`）；`off` 禁用自动监听 |
| `CHISABOT_PC_UPDATE_WATCH_INTERVAL_MS` | 内置 | 服务端 | 更新源轮询间隔 |
| `CHISABOT_UPDATER_DIR` | 内置 | 服务端 | 在线更新器目录 |
| `CHISABOT_APP_ID` / `CHISABOT_APP_FORMAT` / `CHISABOT_APP_DIGEST` / `CHISABOT_BUILD_ID` / `CHISABOT_BUILD_INFO_FILE` | 构建注入 | 服务端/客户端 | 构建与版本标识 |
| `CHISABOT_DOMAIN` / `CHISABOT_HTTPS_PORT` | 空 | 部署 | 域名与 HTTPS 端口 |
| `CHISABOT_APP_NETWORK_ORIGINS` / `CHISABOT_APP_AUTH_HEADERS` | 空 | 部署 | 应用网络来源与认证头 |
| `CHISABOT_ALERT_WEBHOOK_URL` | 空 | 服务端 | 宿主机故障通用 JSON Webhook |
| `CHISABOT_ALERT_SLACK_WEBHOOK_URL` | 空 | 服务端 | 宿主机故障 Slack Incoming Webhook |
| `CHISABOT_ALERT_EMAIL_TO` / `CHISABOT_ALERT_EMAIL_FROM` | 空 | 服务端 | 宿主机故障邮件收件人（逗号分隔）与发件人 |
| `CHISABOT_ALERT_SMTP_HOST` / `CHISABOT_ALERT_SMTP_PORT` / `CHISABOT_ALERT_SMTP_USER` / `CHISABOT_ALERT_SMTP_PASS` | 空 / `587` | 服务端 | 告警邮件 SMTP 配置（465 使用 TLS） |
| `CHISABOT_ALERT_REPEAT_MINUTES` | `60` | 服务端 | 故障未恢复重复提醒间隔（分钟，`0` 关闭） |
| `CHISABOT_OBSERVER_TIMER` | `on` | 宿主机 | `install-updater.sh` 默认安装并启用 `chisabot-observer.timer`；`off` 退出 |
| `CHISABOT_OBSERVER_DIR` | `/var/lib/chisabot-observer` | 宿主机 | 监控观察数据目录 |
| `CHISABOT_APP_CONTAINER` / `CHISABOT_GATEWAY_CONTAINER` | `chisabot-zh` / `chisabot-public-gateway` | 宿主机 | 监控与恢复脚本使用的容器名 |

## 7. 电脑操控与沙箱

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `AGENT_COMPUTER_URL` | 空 | 服务端 | agent-computer 服务地址 |
| `AGENT_COMPUTER_POLICY` | 内置 | 服务端 | 电脑操控策略文件/配置 |
| `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS` | 关 | 服务端 | 允许访问私网主机（谨慎） |
| `AGENT_TOOL_TOKEN` / `COMPUTER_TOKEN` | 空 | 服务端/电脑服务 | 工具与电脑服务令牌 |
| `COMPUTER_SANDBOX_NAMESPACE` | 空 | 服务端 | 沙箱命名空间 |
| `COMPUTER_SANDBOX_IDLE_AFTER` | `30m` | 服务端 | 沙箱空闲回收时间 |
| `COMPUTER_SANDBOX_TEMPLATE_FILE` | 内置 | 服务端 | 沙箱模板文件 |
| `PICKED_HARNESS_URL` / `PICKED_HARNESS_IMAGE` | 空 | 服务端 | 执行节点/镜像配置 |
| `AGENT_ENDPOINT_ALLOWED_HOSTS` | 空 | 服务端 | 智能体端点允许的主机 |
| `MANAGED_AGENT_AG_UI_URL` / `MANAGED_AGENT_TOKEN` | 空 | 服务端 | 托管智能体端点与令牌 |
| `COMPOSIO_API_KEY` | 空 | 服务端 | Composio 集成密钥 |

## 8. 可观测性与运维

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_OPS_METRICS_PATH` | 空 | 服务端 | 运维预算指标文件路径 |
| `CHISABOT_INTERNAL_TOKEN` / `CHISABOT_QUIESCE_TOKEN` | 空 | 服务端 | 内部健康/静默排空令牌；仅内部使用 |
| `NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE` / `SSL_CERT_DIR` | 系统 | 服务端 | 自定义 CA 证书 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` / `ALL_PROXY` | 空 | 服务端 | 出站代理（模型/连接器） |
| `NODE_TLS_REJECT_UNAUTHORIZED` | 默认校验 | 服务端 | 不要在生产设为 `0` |
| `CHISABOT_DSH_TELEMETRY` / `CHISABOT_DSH_SESSION_LOG` | 关 | 服务端 | 显式开启 DSH 上游遥测/会话日志（默认关闭） |
| `CHISABOT_DSH_HOME` / `CHISABOT_DSH_ROOT` | 内置 | 服务端 | DSH 目录 |

## 9. 内部与测试专用

以下变量主要供开发、测试或内部运维使用，生产环境通常无需设置：

- `CHISABOT_DEV_NO_AUTH`、`CHISABOT_HERMETIC_REPLAY`、`CHISABOT_CARD_HEADING_RE`、`CHISABOT_TOKEN_RE`、`CHISABOT_QUOTE_EVENT`、`CHISABOT_SPOTLIGHT_EVENT`、`CHISABOT_WAITING_METADATA`、`CHISABOT_HEADLESS_TOOL_ERROR`、`CHISABOT_CODE_*`、`CHISABOT_DSH_*` 内部调试变量。
- `CHISABOT_CREDENTIAL_LOCK`、`CHISABOT_DSH_TARGETS_FILE`、`CHISABOT_DSH_TOOL_GATEWAY_URL` 等测试/高级覆盖项。
- `CHISABOT_WS_PORT__` 等历史兼容项。

## 10. 安全建议

- 本地开发保持 `CHISABOT_BIND_HOST=127.0.0.1`；容器内显式设为 `0.0.0.0` 并由反代终止 TLS。
- 仅在可信反代后设置 `CHISABOT_TRUST_PROXY=1` 与 `CHISABOT_TRUSTED_PROXY_CIDRS`。
- 不要将 `KEY_ENCRYPTION_KEY`、`BETTER_AUTH_SECRET`、数据库密码提交到仓库或日志。
- 生产环境不要设置 `NODE_TLS_REJECT_UNAUTHORIZED=0` 或 `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS=1`，除非明确评估风险。
- 定期轮换密钥与备份，设置 `AUDIT_RETENTION_DAYS` 与本地事件保留策略。

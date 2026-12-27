# 配置参考

本文汇总 ChisaBot 服务端与相关组件的环境变量、默认值、作用域与安全注意事项。`.env.example` 提供最小可用示例；部署细节见 [deploy.md](deploy.md)，数据保留见 [data-retention.md](data-retention.md)。

> 变量名与默认值以 `server/src/config.ts` 及各功能模块实际读取为准；`bun scripts/check-docs-config.ts` 会对本文声明的变量与代码读取的变量做双向核对，新增或改名环境变量时请同步更新本文与 `.env.example`。

## 1. 核心与数据库

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `DATABASE_URL` | 必填（或 PGlite） | 服务端 | PostgreSQL 连接串（需 pgvector）或 `pglite:///绝对路径` / `pglite://memory` |
| `DATABASE_POOL_MAX` | `20` | 服务端 | PostgreSQL 连接池上限，范围 1–200 |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `25000` | 服务端 | 单条查询语句超时（毫秒） |
| `DATABASE_LOCK_TIMEOUT_MS` | `5000` | 服务端 | 单条查询锁等待超时（毫秒） |
| `PORT` / `SERVER_PORT` | `3001` | 服务端 | API 监听端口；两者同时设置时须一致 |
| `CHISABOT_BIND_HOST` | `127.0.0.1` | 服务端 | 监听地址；容器内需 `0.0.0.0`，本地默认仅回环 |
| `CHISABOT_PUBLIC_URL` / `CHISABOT_APP_URL` | 空 | 服务端 | 对外访问地址，用于回调、分享与 Cookie |
| `CHISABOT_MIGRATIONS_DIR` | 内置 `server/drizzle` | 服务端 | 自定义 Drizzle 迁移目录 |
| `CHISABOT_RUNTIME_MODE` | 自动 | 服务端 | 运行模式（server / desktop-local 等） |
| `CHISABOT_SINGLE_USER` | 关 | 服务端 | 单用户模式；默认只接受回环 Host |
| `CHISABOT_SINGLE_USER_ALLOW_REMOTE` | 关 | 服务端 | 单用户模式允许远程访问（需配合 TLS/代理） |
| `CHISABOT_DESKTOP_LOCAL` / `CHISABOT_DESKTOP_LOCAL_TOKEN` | 桌面壳注入 | 桌面本地 | 桌面本地模式标记与一次性令牌 |
| `CHISABOT_DESKTOP_HOST_TOKEN` | 空 | 桌面 | 桌面宿主令牌 |
| `APP_DIST_DIR` | 内置 `app/dist` | 服务端 | Web 静态资源目录（变量名无 CHISABOT_ 前缀） |
| `TENANT_PACKAGE_DIR` | `../examples/zh-CN` | 服务端 | 租户包目录（品牌、默认模型、初始机器人、频道与技能） |
| `DEPLOYMENT_ID` | 取租户包 id | 服务端 | 部署实例标识；多实例共用同一租户包时可显式区分 |
| `EMBEDDED_COMPUTER` | `on` | 服务端 | 一体化容器内嵌浏览器/本机地址开关，设 `off` 停用 |
| `CHISABOT_SINGLE_INSTANCE_GUARD` | `warn` | 服务端 | 多副本检测：`warn` 记录警告继续运行，`reject` 拒绝启动，`off` 跳过；单实例是唯一支持拓扑 |
| `CHISABOT_ACCESS_LOG` | 开 | 服务端 | 设为 `off` 关闭 `http-access` 结构化访问日志 |
| `CHISABOT_SLOW_REQUEST_MS` | `1000` | 服务端 | `/api/*` 慢请求日志阈值（毫秒） |
| `CHISABOT_SLOW_QUERY_MS` | `200` | 服务端 | 慢数据库操作日志阈值（毫秒） |
| `CHISABOT_LOG_LEVEL` | `info` | 服务端 | 日志级别：`debug` / `info` / `warn` / `error` |
| `CHISABOT_STARTUP_TIMEOUT_MS` | `300000`（5 分钟） | 服务端 | 启动就绪等待超时（毫秒） |
| `CHISABOT_MAINTENANCE_STALE_SECONDS` | `600`（10 分钟） | 服务端 | 会话维护租约过期判定（秒） |
| `CHISABOT_OPS_METRICS_PATH` | `/workspace/.chisabot-ops/budgets.json` | 服务端 | 运维预算指标文件路径；告警投递状态默认写同目录 `alert-state.json` |
| `CHISABOT_SOURCE_DIR` | 空 | 服务端 | 宿主机仓库检出路径，仅用于在升级页面拼接命令 |
| `SL_ENABLED` / `DO_NOT_TRACK` | 部署配置 | 部署 | 遥测关闭开关（由部署脚本与 `deploy/dsh/accounts.mjs` 读取） |

## 2. 认证、会话与安全

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | 必填（OAuth / 本地账号模式） | 服务端 | Better Auth 会话签名密钥 |
| `BETTER_AUTH_URL` | `CHISABOT_PUBLIC_URL` | 服务端 | Better Auth 回调基址 |
| `KEY_ENCRYPTION_KEY` | 必填 | 服务端 | 部署级 AES-GCM 密钥，加密凭据/vault/推送/联邦身份 |
| `TRUSTED_ORIGINS` | 同源 | 服务端 | 允许的跨域来源（逗号分隔） |
| `CHISABOT_TRUST_PROXY` | 关 | 服务端 | 信任反代写入的 `X-Forwarded-For` / `X-Real-IP`；仅在可信反代后开启 |
| `CHISABOT_TRUSTED_PROXY_CIDRS` | 回环与私网段 | 服务端 | 可信代理网段（逗号分隔 CIDR/IP）；为空时默认信任回环与私有网段 |
| `CHISABOT_SECURE_COOKIES` | 自动（HTTPS） | 服务端 | 强制 Secure Cookie |
| `CHISABOT_ALLOW_FAKE_IP` | 关 | 服务端 | 允许 Fake-IP/Tailscale 地址解析（配合网络守卫） |
| `CHISABOT_ACCOUNTS_UI` | 自动 | 服务端 | 是否显示账号管理 UI |
| `CHISABOT_EXTRAS` | 空 | 服务端 | 启用的可选功能模块（逗号分隔） |
| `CHISABOT_EXTERNAL_API` | 关 | 服务端 | 开启 `/api/v1/*` REST/SSE 与 `/api/mcp` MCP server（详见 [external-api.md](external-api.md)） |
| `CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE` | `120` | 服务端 | 每枚外部 API 令牌每分钟请求上限；`0` 关闭令牌级限流 |
| `CHISABOT_ACCESSIBILITY_DISABLED` | 关 | 服务端 | 关闭无障碍相关分析/辅助行为 |
| `CHISABOT_GATEWAY_SECRET` / `CHISABOT_GATEWAY_SECRET_FILE` | 空 | 网关 | 认证网关共享密钥（与 `config.json` 的 `identitySecret` 一致） |
| `CHISABOT_TRUST_UNSIGNED_LOCAL` | 关 | 服务端 | 紧急逃生开关（`1` 信任未签名的本机请求）；**不安全，仅限排障** |
| `INITIAL_ADMIN_EMAILS` | 空 | 服务端 | 初始管理员邮箱（逗号分隔） |
| `SIGNIN_ALLOWED_EMAIL_DOMAINS` | 空 | 服务端 | 允许登录的邮箱域 |
| `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` | 空 | 服务端 | Google OAuth 登录 |
| `MICROSOFT_OAUTH_CLIENT_ID` / `MICROSOFT_OAUTH_CLIENT_SECRET` | 空 | 服务端 | Microsoft OAuth 登录（须成对设置） |
| `MICROSOFT_OAUTH_TENANT_ID` | `common` | 服务端 | Microsoft 租户 id；`common` 同时允许个人账号，企业部署应填目录 GUID |
| `OKTA_OAUTH_CLIENT_ID` / `OKTA_OAUTH_CLIENT_SECRET` / `OKTA_OAUTH_ISSUER` | 空 | 服务端 | Okta OAuth 登录 |

### 2.1 本地邮箱密码账号、2FA 与 SMTP

主服务本地账号（Better Auth `emailAndPassword` + `twoFactor`）默认关闭，设置 `CHISABOT_LOCAL_AUTH=1` 并配置 `BETTER_AUTH_SECRET`、`BETTER_AUTH_URL`、`INITIAL_ADMIN_EMAILS` 后启用。支持注册/登录、TOTP 两步验证 + 一次性备份码、密码重置与邮箱验证。

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_LOCAL_AUTH` | 关 | 服务端 | `1` 启用主服务本地邮箱密码账号（可与 OIDC 同时启用） |
| `CHISABOT_LOCAL_SIGNUP` | `true` | 服务端 | 是否允许自助注册；设为 `0` 只允许管理员/已有账号登录 |
| `CHISABOT_LOCAL_REQUIRE_EMAIL_VERIFICATION` | `false` | 服务端 | 新账号是否必须先验证邮箱（需 SMTP 或管理员生成验证链接） |
| `CHISABOT_LOCAL_RESET_TTL_SECONDS` | `3600` | 服务端 | 密码重置链接有效期（秒） |
| `CHISABOT_LOCAL_VERIFY_TTL_SECONDS` | `3600` | 服务端 | 邮箱验证链接有效期（秒） |
| `CHISABOT_SMTP_HOST` | 空 | 服务端 | SMTP 主机；设置任意 `CHISABOT_SMTP_*` 时必填 |
| `CHISABOT_SMTP_PORT` | `587` | 服务端 | SMTP 端口（1–65535） |
| `CHISABOT_SMTP_SECURE` | 端口为 465 时开 | 服务端 | 是否使用 TLS |
| `CHISABOT_SMTP_USER` / `CHISABOT_SMTP_PASS` | 空 | 服务端 | SMTP 认证；两者必须同时设置 |
| `CHISABOT_SMTP_FROM` | 必填（有 `CHISABOT_SMTP_HOST` 时） | 服务端 | 发件人，如 `ChisaBot <no-reply@example.com>` |

未配置 SMTP 时，管理员可通过 `POST /api/admin/auth/password-reset-link` 或 `POST /api/admin/auth/verification-link` 生成一次性链接。独立登录网关另有自己的 `smtp` 配置与 `passwordResetEnabled`，见 [deploy.md](deploy.md)。

## 3. 模型与推理

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_MAX_OUTPUT_TOKENS` | `32000` | 服务端 | 单次输出 token 上限 |
| `CHISABOT_MODEL_OAUTH_FILE` | 空 | 服务端 | 模型 OAuth 代理凭据文件 |
| `CHISABOT_MODEL_FALLBACKS` | 空 | 服务端 | 模型回退配置 |
| `CHISABOT_MODEL_FIRST_OUTPUT_MS` | 内置 | 服务端 | 首包超时（毫秒） |
| `CHISABOT_MODEL_COOLDOWN_MS` | 内置 | 服务端 | 模型失败冷却（毫秒） |
| `CHISABOT_MODEL_MAX_COOLDOWN_MS` | 内置 | 服务端 | 最大冷却时间（毫秒） |
| `CHISABOT_MODEL_STREAM_IDLE_MS` | 内置 | 服务端 | 流空闲超时（毫秒） |
| `CHISABOT_AGENT_CONNECT_TIMEOUT_MS` | 内置 | 服务端 | 智能体连接超时 |
| `CHISABOT_AGENT_KERNEL` | `dsh` | 服务端 | 执行内核：`dsh` 或 `builtin` |
| `CHISABOT_REPLY_SOURCES` | 关 | 服务端 | 结构化回复来源（网页聊天不写「来源：」行） |
| `CHISABOT_WEB_SEARCH_BUILTIN` | 关 | 服务端 | 显式启用内置 DuckDuckGo/Bing HTML 搜索抓取 |
| `CHISABOT_GITHUB_API_BASE` | `https://api.github.com` | 服务端 | GitHub API 基址（企业/代理） |
| `CHISABOT_ACP_REGISTRY_URL` | 空 | 服务端 | ACP 注册表地址 |
| `BOT_PROVIDER` / `BOT_MODEL` | 内置 | 服务端 | 默认模型提供商与模型 |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` | 空 | 服务端 | OpenAI 兼容接口密钥/地址（可指向自建 Magpie `/v1`） |
| `ANTHROPIC_BASE_URL` | 空 | 服务端 | Anthropic 兼容接口地址 |
| `ANTHROPIC_API_KEY` / `GOOGLE_API_KEY` | 空 | 服务端 | 其他原生模型提供商密钥 |
| `CLAUDE_CODE_OAUTH_TOKEN` / `CHATGPT_AUTH_FILE` | 空 | 服务端 | 模型 OAuth 令牌/凭据文件 |
| `MODEL_CATALOG_REFRESH_MINUTES` | `10` | 服务端 | 模型目录刷新间隔（分钟，上限 1440） |
| `IMAGE_API_KEY` / `MINIMAX_API_KEY` | 空 | 服务端 | 图像生成模型密钥 |
| `MAGPIE_ADMIN_URL` / `MAGPIE_WEB_KEY_FILE` / `MAGPIE_WEB_KEY` | 空 | 服务端 | 内嵌 Magpie 模型网关管理面地址与密钥 |
| `VITE_MAGPIE_MANAGEMENT_URL` | 空 | 前端构建 | Magpie 管理面前端地址（Vite 构建期注入） |
| `TRANSCRIPTION_PROVIDER` / `TRANSCRIPTION_BASE_URL` / `TRANSCRIPTION_MODEL` / `TRANSCRIPTION_API_KEY` | 空 | 服务端 | 输入框语音听写（兼容 `/audio/transcriptions`，`TRANSCRIPTION_PROVIDER` 仅支持 `openai-compatible`） |
| `SPEECH_ASR_API_KEY` / `SPEECH_ASR_BASE_URL` / `SPEECH_ASR_MODEL` | 空 | 服务端 | 语音识别 |
| `SPEECH_TTS_PROVIDER` / `SPEECH_TTS_API_KEY` / `SPEECH_TTS_BASE_URL` / `SPEECH_TTS_MODEL` / `SPEECH_TTS_VOICE` | 空 | 服务端 | 语音合成 |

## 4. 运行时、并发与任务

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_DSH_ROOT` | 内置 `runtime/dsh` | 服务端 | DSH 运行时根目录 |
| `CHISABOT_DSH_HOME` | 数据目录 | 服务端 | DSH 主目录（由 `runtime/dsh` 读取） |
| `CHISABOT_DSH_NODE` | 自动 | 服务端 | DSH Node 可执行文件 |
| `CHISABOT_DSH_RUNTIME_ENTRY` | 内置 | 服务端 | DSH 入口脚本 |
| `CHISABOT_DSH_TARGETS_FILE` | 空 | 服务端 | DSH 目标配置 |
| `CHISABOT_DSH_TOOL_GATEWAY_URL` | 空 | 服务端 | DSH 工具网关地址 |
| `CHISABOT_NODE_BUNDLE` | 空 | 服务端 | 内置 Node 包路径 |
| `CHISABOT_NODE_DIR` | `/opt/chisabot-node`（root）或 `~/.chisabot-node` | 服务端 | 设备节点安装目录 |
| `CHISABOT_WORKERS_GLOBAL` | `10` | 服务端 | 全局 Worker 并发上限 |
| `CHISABOT_WORKERS_PER_USER` | `5` | 服务端 | 每用户 Worker 并发上限 |
| `CHISABOT_LOCAL_AGENT_TIMEOUT_MS` | `2700000`（45 分钟） | 服务端 | 本地智能体任务超时 |
| `CHISABOT_LOCAL_AGENT_LLM_CALLS` | `80` | 服务端 | 本地智能体 LLM 调用上限 |
| `BOT_HANDOFF_MAX_DEPTH` / `BOT_HANDOFF_MAX_PER_RUN` / `BOT_HANDOFF_MAX_CHAIN` | `6` / `3` / `6` | 服务端 | 跨机器人交接的最大深度、每次运行上限与最大链长（变量名无 CHISABOT_ 前缀） |
| `BOT_FACTORY_MAX_DEPTH` / `BOT_FACTORY_MAX_PER_USER` | `1` / `20` | 服务端 | Bot 工厂深度与每用户上限（变量名无 CHISABOT_ 前缀） |
| `CHISABOT_TASK_CENTER` | 开（`0` 关闭） | 服务端 | 任务中心开关 |
| `CHISABOT_TASK_CENTER_ROOTS` | 空 | 服务端 | 任务中心允许的根目录（逗号分隔） |
| `CHISABOT_SERVER_AGENT_ROOTS` | 空 | 服务端 | 服务端智能体允许的工作根目录 |
| `CHISABOT_DEVICE_ASK_DEFAULTS` | 开（`0` 关闭） | 服务端 | 设备询问默认值 |
| `CHISABOT_IM` | 空 | 服务端 | IM 适配器开关/配置 |
| `CHISABOT_IM_ALLOW_QUERY_TOKEN` | 关 | 服务端 | 允许 IM 查询参数令牌 |
| `CHISABOT_INBOUND_EMAIL_DOMAIN` / `CHISABOT_INBOUND_EMAIL_SNS_TOPIC_ARNS` | 空 | 服务端 | 入站邮件域与 SNS 主题 |
| `CHISABOT_PANEL_COMMANDS` | 内置 | 服务端 | 面板命令开关 |
| `CHISABOT_GENERATIVE_UI` | 开 | 服务端 | 生成式界面开关（`false`/`0` 关闭） |
| `CHISABOT_HERMETIC_REPLAY` | 关 | 测试/服务端 | 密封回放模式 |
| `CHISABOT_RELEASE_LOCKS_ON_START` | 自动 | 服务端 | 启动时释放遗留锁 |
| `AGENT_STALL_TIMEOUT_MS` | `60000` | 服务端 | 单轮流式响应静默超时（毫秒，`0` 关闭） |
| `CHISABOT_ORPHAN_SWEEP` / `CHISABOT_BOT_THREAD_ORPHAN_SWEEP` / `CHISABOT_PANEL_ORPHAN_SWEEP` / `CHISABOT_WORKER_ORPHAN_SWEEP` / `CHISABOT_SCHEDULES_SWEEP` / `CHISABOT_LIVE_PANEL_SWEEP` | 自动 | 服务端 | 各类孤儿/清理任务开关 |

## 5. 限流、推送与链接预览

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_API_RATE_LIMIT_PER_MINUTE` | `600` | 服务端 | 全局 API 限流（按客户端 IP/主体；`0` 关闭），超限返回 429 + `Retry-After` |
| `CHISABOT_MAX_CONCURRENT_TURNS_PER_USER` | `4` | 服务端 | 每用户并发回合上限（`0` 关闭），超限返回 429 `turn_concurrency_limit` |
| `CHISABOT_MAX_SSE_PER_PRINCIPAL` | `16` | 服务端 | 单个主体 SSE/WS 连接上限 |
| `CHISABOT_MAX_SSE_TOTAL` | `512` | 服务端 | 全局 SSE/WS 连接上限 |
| `CHISABOT_PUSH_UNIFIEDPUSH_ENABLED` | 关 | 服务端 | 移动端 UnifiedPush 推送开关；`1` 开启（默认关闭时不允许注册/投递） |
| `CHISABOT_PUSH_CONTENT_FREE` | 开 | 服务端 | 无内容推送（只发类型与路由，不含回复正文）；`0` 关闭 |
| `CHISABOT_LINK_PREVIEW_SHOTS` | 关 | 服务端 | 链接预览截图开关（`1` 开启） |

## 6. 数据保留与审计

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `AUDIT_RETENTION_DAYS` | 未设置（默认 365 天） | 服务端 | 审计日志保留天数（≥1）；管理员可在管理后台覆盖 |
| `LOCAL_EVENT_RETENTION_DAYS` | `14` | 服务端 | 本地运行事件保留天数；`0`/`off`/`false` 关闭清理 |
| `LOCAL_EVENT_RETENTION_KEEP_RUNS` | `2` | 服务端 | 每个会话至少保留最近 N 次运行的完整事件 |
| `USAGE_EVENT_RETENTION_DAYS` | `90` | 服务端 | 原始用量事件保留天数（`0`/`off` 关闭） |
| `CONVERSATION_ARTIFACT_RETENTION_DAYS` | `30` | 服务端 | 已终态会话执行产物保留天数（`0`/`off` 关闭） |
| `CHAT_FILE_RETENTION_DAYS` | `90` | 服务端 | 聊天文件与已发送附件保留天数（`0`/`off` 关闭） |
| `DSH_SESSION_RETENTION_DAYS` | `30` | 服务端 | DSH 会话目录保留天数（`0`/`off` 关闭） |
| `CHAT_FILES_USER_QUOTA_BYTES` | 512 MB | 服务端 | 每用户聊天文件总字节配额（`0` 关闭） |
| `ATTACHMENTS_USER_QUOTA_BYTES` | 512 MB | 服务端 | 每用户频道附件总字节配额（`0` 关闭） |

## 7. 更新与分发

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_PC_UPDATE_FEED_URL` | 空 | 服务端 | PC 更新源（`latest.yml`）；`off` 禁用自动监听 |
| `CHISABOT_PC_UPDATE_WATCH_INTERVAL_MS` | `120000` | 服务端 | 更新源轮询间隔（0 关闭，范围 30s–1h） |
| `CHISABOT_UPDATER_DIR` | 内置 | 服务端 | 在线更新器目录 |
| `CHISABOT_BUILD_INFO_FILE` | 空 | 服务端 | 自定义构建信息文件（版本、提交、镜像标签） |
| `CHISABOT_APP_ID` / `CHISABOT_APP_DIGEST` | 应用包注入 | 服务端 | 插件/应用沙箱传给子进程的应用标识与摘要（内部） |
| `CHISABOT_DOMAIN` / `CHISABOT_HTTPS_PORT` | 空 | 部署 | 域名与 HTTPS 端口（部署/反代脚本读取） |
| `CHISABOT_APP_NETWORK_ORIGINS` / `CHISABOT_APP_AUTH_HEADERS` | 空 | 部署 | 应用网络来源与认证头 |
| `CHISABOT_ALERT_WEBHOOK_URL` | 空 | 服务端 | 宿主机故障通用 JSON Webhook |
| `CHISABOT_ALERT_SLACK_WEBHOOK_URL` | 空 | 服务端 | 宿主机故障 Slack Incoming Webhook |
| `CHISABOT_ALERT_EMAIL_TO` / `CHISABOT_ALERT_EMAIL_FROM` | 空 | 服务端 | 宿主机故障邮件收件人（逗号分隔）与发件人 |
| `CHISABOT_ALERT_SMTP_HOST` / `CHISABOT_ALERT_SMTP_PORT` / `CHISABOT_ALERT_SMTP_USER` / `CHISABOT_ALERT_SMTP_PASS` | 空 / `587` | 服务端 | 告警邮件 SMTP 配置（465 使用 TLS） |
| `CHISABOT_ALERT_REPEAT_MINUTES` | `60` | 服务端 | 故障未恢复重复提醒间隔（分钟，`0` 关闭） |
| `CHISABOT_OBSERVER_TIMER` | `on` | 宿主机 | `install-updater.sh` 默认安装并启用 `chisabot-observer.timer`；`off` 退出 |
| `CHISABOT_OBSERVER_DIR` | `/var/lib/chisabot-observer` | 宿主机 | 监控观察数据目录 |
| `CHISABOT_APP_CONTAINER` / `CHISABOT_GATEWAY_CONTAINER` | `chisabot-zh` / `chisabot-public-gateway` | 宿主机 | 监控与恢复脚本使用的容器名 |

## 8. 电脑操控与沙箱

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `AGENT_COMPUTER_URL` | 空 | 服务端 | agent-computer 服务地址 |
| `AGENT_COMPUTER_POLICY` | 内置 | 服务端 | 电脑操控策略文件/配置 |
| `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS` | 关 | 服务端 | 允许访问私网主机（谨慎） |
| `AGENT_TOOL_TOKEN` / `COMPUTER_TOKEN` | 空 | 服务端/电脑服务 | 工具与电脑服务令牌 |
| `COMPUTER_SANDBOX_NAMESPACE` | 空 | 服务端 | 沙箱命名空间 |
| `COMPUTER_SANDBOX_IDLE_AFTER` | `30m` | 服务端 | 沙箱空闲回收时间 |
| `COMPUTER_SANDBOX_TEMPLATE_FILE` | 内置 | 服务端 | 沙箱模板文件 |
| `PROFILES_DIR` | `/profiles` | 服务端 | 浏览器配置文件目录 |
| `PICKED_HARNESS_URL` / `PICKED_HARNESS_IMAGE` / `PICKED_HARNESS_SOURCE` | 空 | 服务端 | 执行节点/镜像/来源配置 |
| `AGENT_ENDPOINT_ALLOWED_HOSTS` | 空 | 服务端 | 智能体端点允许的主机 |
| `MANAGED_AGENT_AG_UI_URL` / `MANAGED_AGENT_TOKEN` | 空 | 服务端 | 托管智能体端点与令牌 |
| `COMPOSIO_API_KEY` | 空 | 服务端 | Composio 集成密钥 |
| `ACTION_TIMEOUT_MS` | `10000` | agent-computer | 单个电脑动作超时（毫秒） |
| `COMPUTER_SHELL_ENV` | 空 | agent-computer | 允许 Shell 透传的环境变量名（逗号分隔） |
| `COMPUTER_BROWSER_BACKEND` | `managed` | agent-computer | 浏览器后端：`managed` 或 `local-chrome` |
| `COMPUTER_BROWSER_MODE` | `headed` | agent-computer | 浏览器显示模式（`headless` 可改回无头） |
| `COMPUTER_BOT_ID` | `shared` | agent-computer | 共享浏览器所归属的 Bot 标识 |
| `CHISABOT_LOCAL_COMPUTER_DIR` | 空 | 本机脚本 | 本机 Chrome 电脑服务的绝对路径（`scripts/start-local-chrome-computer.ts`） |

## 9. 可观测性与运维

| 变量 | 默认 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `CHISABOT_ERROR_WEBHOOK_URL` | 空 | 服务端 | 每个 5xx 异步 POST 一条脱敏 JSON（3 秒超时，不阻塞请求） |
| `CHISABOT_INTERNAL_TOKEN` / `CHISABOT_QUIESCE_TOKEN` | 空 | 服务端 | 内部健康/静默排空令牌；仅内部使用 |
| `CHISABOT_DSH_TELEMETRY` / `CHISABOT_DSH_SESSION_LOG` | 关 | 服务端 | 显式开启 DSH 上游遥测/会话日志（由 `runtime/dsh` 读取，默认关闭） |
| `NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE` / `SSL_CERT_DIR` | 系统 | 服务端 | 自定义 CA 证书 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` / `ALL_PROXY` | 空 | 服务端 | 出站代理（模型/连接器） |
| `NODE_TLS_REJECT_UNAUTHORIZED` | 默认校验 | 服务端 | 不要在生产设为 `0` |

## 10. 已移除或已失效

以下变量不再生效；保留在此以免误用：

- `CHISABOT_ORGANIZATION_AUTH_URL`：组织登录已移除。设置后服务端会**拒绝启动**（「organization sign-in was removed; unset it」），请从环境中删除。
- 旧文档曾误列的 `CHISABOT_APP_DIST_DIR`、`CHISABOT_BOT_FACTORY_MAX_DEPTH`、`CHISABOT_BOT_FACTORY_MAX_PER_USER`、`CHISABOT_BOT_HANDOFF_MAX_DEPTH`、`CHISABOT_BOT_HANDOFF_MAX_PER_RUN` 从未存在；实际变量为 `APP_DIST_DIR` 与无前缀的 `BOT_*`（见第 1、4 节）。
- `CHISABOT_WEB_SEARCH_BUILTIN`、`CHISABOT_MODEL_FALLBACKS` 等仍生效，见上文各表。

## 11. 内部与测试专用

以下变量主要供开发、测试或内部运维使用，生产环境通常无需设置：

- `CHISABOT_DEV_NO_AUTH`、`CHISABOT_HERMETIC_REPLAY` 等内部调试开关。
- `CHISABOT_DSH_TARGETS_FILE`、`CHISABOT_DSH_TOOL_GATEWAY_URL` 等测试/高级覆盖项。

## 12. 安全建议

- 本地开发保持 `CHISABOT_BIND_HOST=127.0.0.1`；容器内显式设为 `0.0.0.0` 并由反代终止 TLS。
- 仅在可信反代后设置 `CHISABOT_TRUST_PROXY=1` 与 `CHISABOT_TRUSTED_PROXY_CIDRS`。
- 不要将 `KEY_ENCRYPTION_KEY`、`BETTER_AUTH_SECRET`、数据库密码提交到仓库或日志。
- 生产环境不要设置 `NODE_TLS_REJECT_UNAUTHORIZED=0`、`AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS=1` 或 `CHISABOT_TRUST_UNSIGNED_LOCAL=1`，除非明确评估风险。
- 定期轮换密钥与备份，设置 `AUDIT_RETENTION_DAYS` 与本地事件保留策略。

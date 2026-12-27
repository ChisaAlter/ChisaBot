# ChisaBot 安全白皮书（Security Whitepaper）

English: [English](en/SECURITY_WHITEPAPER.md)

> **模板声明**：本文是面向客户安全评审与采购问卷的安全白皮书模板，描述当前代码实际强制的控制；正式发布前请由运营主体补全部署形态、认证状态与联系信息。发现文档与代码不一致时，以代码与测试为准，并请通过 [SECURITY.md](../../SECURITY.md) 报告。

## 1. 产品与部署形态

ChisaBot 是 server-centric 的自托管 AI 伙伴工作台：

1. **服务器部署**：Hono API + PostgreSQL/pgvector（或内嵌 PGlite）+ DSH 运行时 + 浏览器/电脑操控服务；Web 前端由同一服务托管，PC/Android/浏览器扩展作为客户端接入。
2. **桌面本地模式**：Electron PC 壳启动内置本地服务端（PGlite + DSH），只监听回环地址，使用一次性本地令牌与来源校验。
3. **多端接入**：Web、PC、Android、浏览器扩展、IM 适配器、设备节点、联邦节点、外部 MCP 服务与插件。

## 2. 身份认证与授权

- **OIDC 单点登录**：Better Auth 启用 Google / Microsoft / Okta OIDC（可选邮箱域限制）；SSO 部署继承 IdP 的 MFA 策略。
- **本地登录网关**：独立登录服务（`deploy/public/auth/server.ts`）提供 argon2id 密码校验、`__Host-` 会话 Cookie（Secure / HttpOnly / SameSite=Lax）、登录限速与一次性邀请/重置链接；多账号模式下通过 HMAC 签名身份头向应用传递身份与角色版本。
- **角色与最小权限**：`admin` / `user` 角色；管理接口统一 `requireAdmin`；Bot 工具授权采用 Grant → Policy → Audit 三层存储；联邦硬禁止远端代批。
- **单用户模式**：桌面本地模式校验回环来源与本地令牌；单用户服务端模式默认只接受回环 Host 且拒绝带转发头的请求，需显式 `CHISABOT_SINGLE_USER_ALLOW_REMOTE=1` 才放行远程。

## 3. 数据保护

- **传输加密**：公网部署通过反向代理提供 HTTPS/TLS；应用层在 HTTPS 下下发 HSTS、`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy` 与强制 CSP。
- **静态加密**：部署级 `KEY_ENCRYPTION_KEY` 使用 AES-256-GCM（随机 12 字节 IV）加密模型/连接器/IM/MCP/推送凭据与联邦身份私钥；凭据文件权限 0600，原子写与防符号链接由 `file-hygiene.ts` 约束。
- **脱敏**：公开错误文本统一清理密钥、URL userinfo、内网地址与 SQL；活动记录入库前打码；浏览器输入/快照遮罩密钥；审计载荷对敏感键（token、password、secret、content 等）递归替换为 `[REDACTED]`。
- **数据导出与删除**：用户可导出个人数据 JSON（密钥、令牌、密码与二进制内容不导出）并永久删除账号；删除在事务中清理个人数据，审计日志按保留策略保留并记录 `account.deleted`。

## 4. 审计与可观测性

- **只追加审计**：`audit_events` 表由数据库触发器保护，拒绝 UPDATE 与普通 DELETE；仅允许在声明保留窗口的事务内按保留期清理过期行。
- **覆盖范围**：电脑/浏览器操作（允许、拒绝、失败、停止）、审批与规则变更、凭据创建/轮换/吊销、Bot 生命周期与交接、MCP 调用与发现、组件授权、工作流、账号导出/删除、登录与拒绝、配额修改、审计导出与保留策略修改，以及登录网关的账号/邀请/重置密码操作（网关写入本地 `gateway_audit` 并推送到应用审计表，失败自动重试）。
- **查询与导出**：管理员可按日期范围、操作者、目标类型/ID、事件类型与发起者类型筛选，游标分页；支持流式导出 CSV / JSON / JSONL，导出行为本身写入 `audit.exported`。
- **保留策略**：默认 365 天；管理员可在管理后台修改（1–3650 天）或显式永久保留；`AUDIT_RETENTION_DAYS` 可覆盖默认值。保留期清扫由单实例咨询锁协调，避免多实例重复删除。
- **健康与预算**：`GET /api/admin/health` 聚合应用、数据库、Magpie、电脑节点、DSH 运行时、助手信号与预算计数；管理后台「版本与更新」页提供只读健康面板。

## 5. 不可信内容与出站安全

- **提示注入防护**：网页、IM 消息、连接器返回、记忆导入与工具结果统一包裹为 `untrusted_data` 信封并标记回合污点；高风险动作必须经过审批门禁。
- **Markdown 渲染**：默认使用 `rehype-harden` 拦截远程图片与 `data:` 图片，只允许同源路径，防止通过图片 URL 外泄对话内容。
- **SSRF 与出站**：`guardedFetch` 校验协议、DNS 解析与私网地址；vault 只向绑定域名发送且不跟随重定向，响应回抹密钥；agent-computer 提供站点拦截、下载与 egress 策略。
- **搜索与遥测**：内置 DuckDuckGo/Bing HTML 抓取默认关闭；DSH 上游遥测与会话日志默认关闭，仅显式 opt-in 才发送。

## 6. 供应链与发布安全

- **依赖与镜像**：基础镜像 digest 固定、`npm ci --ignore-scripts`、容器非 root 运行；`bun audit` 与仓库泄漏扫描纳入本地门禁。
- **更新验签**：PC 端更新清单使用 Ed25519 验签；服务端自动更新在构建前校验目标提交签名或签名发布清单；Android 更新校验 SHA-256 与签名。
- **发布校验和**：Release 资产提供 `SHA256SUMS.txt` 与构建溯源信息。

## 7. 事件响应与合规

- 事件分级、遏制、调查、通知、恢复与复盘流程见[事件响应与泄露通知](INCIDENT_RESPONSE.md)。
- 子处理者与跨境传输见[子处理者清单](SUBPROCESSORS.md)与 [DPA](DPA.md)。
- 数据保留与删除见[数据保留与账号删除](../data-retention.md)。
- 合规路线图（SOC 2 / ISO 27001 / 等保 / ICP）见[信任页](TRUST.md)。

## 8. 安全验证方式

仓库提供本地可复跑的安全门禁与测试（不依赖托管 CI）：

```sh
bun run check                 # 7 步并行：typecheck、Biome lint、AST 架构门禁、i18n、版本一致性、泄漏扫描、数据格式
bun run audit                 # 依赖漏洞门禁
bun run check:leak            # 仓库泄漏/卫生扫描
bun run check:containers      # Dockerfile/信任边界静态校验
bun run test:formal           # 高危状态机 BFS 模型检验
bun run test:server           # 服务端测试（含审计、鉴权、SSRF、数据格式等）
bun run test:app              # 前端测试
```

## 9. 联系与报告

安全漏洞请优先通过 [GitHub Security Advisories](https://github.com/ChisaAlter/ChisaBot/security/advisories/new) 私密报告，或发送邮件至 `security@chisabot.dev`（PGP 说明见 [SECURITY.md](../../SECURITY.md)）。

# ChisaBot 安全模型与威胁模型

本文是 ChisaBot 安全边界、已知限制与验证方式的单一事实来源。它描述**当前代码实际强制**的控制，不把计划中的能力写成现状；发现文档与代码不一致时，以代码与测试为准，并请通过 GitHub Issues 或 PR 修正本文（仓库启用 Issues 后可用；未启用时请联系支持邮箱）。

## 1. 报告安全问题

请不要在公开 Issue 中粘贴密钥、个人路径、完整会话内容或可利用细节。请优先通过仓库的私密安全报告渠道（[GitHub Security Advisories](https://github.com/ChisaAlter/ChisaBot/security/advisories/new)）联系维护者；如无法使用该渠道，请发送邮件至 **security@chisabot.dev**，只描述影响面与复现所需的最小信息，等待维护者提供私密渠道。报告时请说明：

- 受影响的版本/提交与部署形态（Docker 自托管、桌面本地模式、Android、浏览器扩展）；
- 攻击者起点（未登录、普通用户、管理员、Bot 工具输出、外部网页/IM 消息、恶意插件/MCP 服务）；
- 影响资产与是否已经外发；
- 最小复现步骤与期望行为。

### 安全联系邮箱与 PGP

- **安全联系邮箱**：`security@chisabot.dev`（仅用于安全漏洞、事件与合规安全联系；正式运营前由运营主体确保邮箱可投递）。
- **PGP 加密**：如需加密发送报告，请使用运营主体发布的 PGP 公钥（计划发布于仓库 `docs/legal/security-pgp.asc`，公钥指纹在发布时写入本节与[信任页](docs/legal/TRUST.md)）。在公钥发布前，请优先使用 GitHub Security Advisories 私密报告；如必须使用邮件，请先发送不含敏感细节的邮件索取公钥与指纹，再加密发送复现细节。
- **不要**在未加密邮件或公开 Issue 中发送密钥、令牌、用户数据或完整利用代码。

### 响应预期

- 我们会在 **2 个工作日内**确认收到报告，并在 **7 个工作日内**给出初步评估（严重度、影响范围与修复计划）。
- 确认修复后，我们会协调披露时间，并在 Release Notes 或安全公告中致谢（如你愿意）。
- 请勿在修复发布前公开披露细节。
- 付费客户的安全事件通知按合同与[事件响应与泄露通知流程](docs/legal/INCIDENT_RESPONSE.md)（运维手册见 [docs/support/incident-response.md](docs/support/incident-response.md)）执行。

## 2. 系统运行形态

ChisaBot 是 server-centric 自托管工作台，主要运行形态：

1. **服务器部署**：Hono API + PostgreSQL/pgvector（或内嵌 PGlite）+ DSH 运行时 + 浏览器/电脑操控服务；Web 前端由同一服务托管，PC/Android/浏览器扩展作为客户端接入。
2. **桌面本地模式**：Electron PC 壳启动内置本地服务端（PGlite + DSH），只监听回环地址，使用一次性本地令牌与来源校验。
3. **多端接入**：Web、PC、Android（NSH/WebView）、浏览器扩展、IM 适配器、设备节点、联邦节点、外部 MCP 服务与插件。

## 3. 信任边界

| # | 边界 | 说明 | 主要控制 |
| --- | --- | --- | --- |
| 1 | 外部内容 → 模型 → 工具 | 网页、连接器返回、IM 消息、记忆导入、工具结果都可能携带 Prompt Injection | `server/src/untrusted-content.ts` 的 `markUntrusted` / `withUntrustedNotice`；回合污点标记；审批门禁；`agent-computer` 站点拦截与交接 |
| 2 | 普通用户/Bot → 管理权限 | 普通用户、Bot 工具调用、远程 peer 不得越权管理、审批或读取他人数据 | Better Auth 会话 + 角色（`server/src/auth/roles.ts`）；`requireAdmin`；Bot 工具授权三层存储（`server/src/plugins/store.ts`）；联邦硬禁止远端代批（`server/src/federation/routes.ts`） |
| 3 | 模型/工具输出 → 出站请求 | 工具输出可能诱导外发密钥、访问内网或跟随重定向 | `shared/net/guarded-fetch.ts`、`shared/net/ssrf.ts`、`server/src/computer/execution-node-net.ts`；`server/src/computer/activity-redact.ts` 与 `server/src/public-error.ts` 脱敏；vault 域名绑定与响应回抹 |
| 4 | 浏览器/扩展/设备 → 服务端 | 客户端身份、配对码、设备令牌与本地令牌可能被伪造或重放 | 一次性 `cbp_` 配对码（5 分钟、只存 SHA-256、`server/src/devices/pairing.ts`）；设备令牌；`server/src/auth/desktop-local-guard.ts` 回环来源 + 本地令牌；`server/src/security/http-hardening.ts` 限流/代理头剥离/活流吊销 |
| 5 | 插件/技能/MCP → 宿主 | 插件、技能包、MCP 服务与工具可能读取宿主文件、继承环境或绕过授权 | `server/src/plugins/provenance.ts` 内容 SHA-256 + 声明 binding + `grantDigest`；三层 store 强制 `callTool` 链路；MCP 凭据加密与 OAuth 刷新；`server/src/security/file-hygiene.ts` 0600/防符号链接 |
| 6 | 设备/远程/联邦 → 服务端 | 远程节点、手机、联邦 peer 可能越权访问或重放消息 | 设备能力分级与审计；联邦 Ed25519 信封（±5 分钟 + nonce 防重放）、一次性邀请、per-peer 配额与能力白名单；`deploy/public/nginx.conf` 清除 `X-ChisaBot-Local-Caller`、固定 Cloudflare real IP 网段 |
| 7 | DSH 运行时 → 上游 | DSH 会话日志/遥测可能把会话事件与本地路径上传到上游 | 默认关闭 `dsh-session-log-deepseek`（`runtime/dsh/src/profile.mjs`）；`runtime/dsh/src/plugin.mjs` 注册排除谓词；`runtime/dsh/src/start.mjs` 导出 `DSH_TELEMETRY_DISABLED=1`；仅显式 `CHISABOT_DSH_SESSION_LOG=1` / `CHISABOT_DSH_TELEMETRY=1` 才 opt-in |
| 8 | 数据目录/数据库 → 旧版本 | 升级后回滚到旧版本可能读到新格式数据并写坏 | `server/src/data-format.ts` 标记；PGlite 打开前检查 `data-format.json`；PostgreSQL 在迁移前与启动时检查 `chisabot_data_format`；过新/损坏 fail-closed |

## 4. 资产（按影响排序）

1. **模型与连接器凭据**：`KEY_ENCRYPTION_KEY`、vault 密钥、provider OAuth token、MCP/IM/推送凭据。静态加密使用部署级 AES-GCM；文件权限与原子写由 `file-hygiene.ts` 约束。
2. **用户文件与工作区**：Bot 工作目录、附件、导出、任务产物。工作目录是组织边界，不是同机同用户下的安全沙箱。
3. **聊天、记忆与审计**：会话内容、记忆笔记、审批记录、审计日志、活动记录。活动记录入库前打码；公开错误文本统一脱敏。
4. **设备与远程访问**：设备令牌、配对码、E2EE 公钥、联邦身份私钥、隧道/代理配置。
5. **更新与发布链**：Ed25519 更新签名、shell 指纹、Android 签名、发布资产校验和与构建溯源。

## 5. 攻击者画像

- **主要：Prompt Injection**。攻击者控制网页、邮件、IM 消息、连接器返回、仓库文件或工具输出，诱导模型调用工具外发数据、修改配置或绕过审批。控制目标是让不可信内容无法获得工具授权，并让高风险动作停在人工审批。
- **次要：同部署普通用户/失控 Bot**。试图读取他人 Bot/会话、调用管理员接口、修改审批规则或访问宿主文件。
- **次要：局域网/公网未授权访问者**。试图绕过认证、伪造本地令牌、利用代理头或回环信任。
- **次要：恶意插件/技能/MCP 服务/连接器**。试图在安装或运行时读取凭据、继承宿主环境或绕过三层授权。
- **次要：被攻陷的远程节点/联邦 peer**。试图重放消息、越权代批或拉取未授权数据。

## 6. 现有控制（按边界）

- **认证与授权**：Better Auth 支持 Google/Microsoft/Okta OIDC（可选邮箱域限制），并可通过 `CHISABOT_LOCAL_AUTH=1` 启用本地邮箱密码账号（argon2id 哈希、共享密码强度策略 `shared/password-policy.ts`、可配置注册开关与邮箱验证）；启用后支持 TOTP 两步验证与一次性备份码（Better Auth `twoFactor` 插件，密钥与备份码由 `BETTER_AUTH_SECRET` 加密存储），密码重置与邮箱验证通过 SMTP 发送，未配置 SMTP 时可由管理员 API 生成一次性链接兜底。`admin`/`user` 角色；`requireAdmin`；本地账号=独立登录网关（`deploy/public/auth/server.ts`，argon2id + `__Host-` 会话 Cookie + 限速），网关支持 TOTP 2FA（AES-256-GCM 加密存储密钥、哈希存储备份码、防重放）、管理员开关控制的自助找回密码（SMTP 邮件；未配置 SMTP 时由管理员生成一次性重置链接）、会话列表与远程登出；SSO 部署继承 IdP 的 MFA；单用户桌面模式由 `desktop-local-guard.ts` 校验回环来源与本地令牌；单用户服务端模式默认只接受回环 Host 且拒绝带转发头的请求（`CHISABOT_SINGLE_USER_ALLOW_REMOTE=1` 才放行远程）；网关身份由 `server/src/auth/gateway-identity.ts` 校验。
- **审批与确认**：`server/src/approvals/policy.ts` 的规则匹配、`allow_always`/`allow_session` 会话授权、内置 `SAFETY_REQUIREMENTS`（凭据/安全设置/支付等敏感动作）与 `autoReview`；审批确认门禁栈与一次性 CAS 审批由形式化测试覆盖。
- **不可信内容**：`markUntrusted` / `withUntrustedNotice` 统一包裹外部内容并中和闭合标签；回合污点标记让审批与工具链知道当前上下文来自外部；Markdown 渲染默认用 `rehype-harden` 拦截远程图片与 `data:` 图片（只允许同源路径），防止提示注入通过图片 URL 外泄；HTML 微应用/产物预览改由 `/api/sandbox/render` 独立文档承载，响应自带 `sandbox allow-scripts` CSP。
- **出站与 SSRF**：`guardedFetch` / `guardedFetchResponse` 校验协议、DNS 解析与私网地址；`agent-computer` 站点拦截、下载与 egress 策略；vault 只向绑定域名发送且不跟随重定向，响应回抹密钥。
- **密钥与文件卫生**：`KEY_ENCRYPTION_KEY` AES-GCM 加密 vault/凭据/推送/联邦身份；`file-hygiene.ts` 非 Windows 使用 `O_NOFOLLOW` + 0600 校验，Windows 使用 `lstat` + 句柄 `stat` 绑定 `(dev, ino)`；原子写使用唯一 tmp + `fsync` + `rename`。
- **脱敏**：`server/src/public-error.ts` 统一清理失败文本中的密钥、URL userinfo、内网地址与 SQL；`server/src/computer/activity-redact.ts` 在活动记录入库前打码；`agent-computer/src/secret-masking.ts` 在浏览器输入/快照中遮罩密钥。
- **插件与 MCP**：`provenance.ts` 校验内容 SHA-256 与声明 binding，`grantDigest` 把授权锚定到具体清单；`plugins/store.ts` 强制 Grant → Policy → Audit 三层顺序；MCP 凭据加密存储、OAuth 刷新与 DNS 钉死。
- **设备与远程**：一次性短时效配对码、设备令牌、E2EE 公钥校验；联邦 Ed25519 签名信封、nonce 防重放、一次性邀请、per-peer 配额与能力白名单；nginx 清除 `X-ChisaBot-Local-Caller` 并只信任 Cloudflare 网段。
- **HTTP 与流**：`http-hardening.ts` 按认证主体限流、仅可信代理读 `X-Forwarded-For`、剥离 hop-by-hop 与敏感转发头、吊销即断活流、SSE 帧/流上限；应用层统一补 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy` 与 HTTPS 下的 HSTS；主应用 CSP 已从 Report-Only 切为强制（无 `'unsafe-eval'`）；`scripts/ops/check-trust-boundary.sh` 校验 compose 回环绑定、nginx 头清理与 friend 示例来源。
- **联网搜索与更新链**：内置 `web_search` 默认关闭 DuckDuckGo/Bing HTML 抓取（需配置外部搜索 API，或显式 `CHISABOT_WEB_SEARCH_BUILTIN=1`）；服务端自动更新在 `deploy/updater/update.sh` 中先运行 `verify-release.sh`，校验目标提交的 SSH/GPG 签名或 Ed25519 签名发布清单（`release-manifest.json` + `release-keys.json`），默认拒绝未校验提交。
- **DSH 上游遥测**：默认关闭 `dsh-session-log-deepseek` 并注册排除谓词；`DSH_TELEMETRY_DISABLED=1` 在 Host 启动前导出；compose 与账号容器同步设置，账号容器在宿主设置 `CHISABOT_DSH_SESSION_LOG=1` / `CHISABOT_DSH_TELEMETRY=1` 时转发这两个变量。显式 opt-in 才放行。
- **数据格式**：PGlite 数据目录 `data-format.json` 与 PostgreSQL `chisabot_data_format` 标记；格式高于当前 `reads` 时在打开/迁移/启动前 fail-closed；发布记录保留上一版并由 `scripts/record-data-format.mjs` 强制两版本规则（先提 `reads` 再提 `writes`），`check:data-format` 接入 `bun run check`，`server/tests/data-format.test.ts` 覆盖违规拒绝与两步提升。
- **仓库卫生**：`scripts/scan.mjs` 扫描密钥、个人路径/邮箱、禁止文件、公网 IP（can stay）与根文件/包字段；命中密钥只打印前缀与长度；`.scan-extra` 仅允许本地未跟踪文件。

## 7. 有意行为，不是漏洞

- **Full access / 自动批准是用户选择**：管理员或用户显式授予的 Full access、自动批准规则或会话授权会放行相应动作；这是产品能力，不是绕过。审批规则冲突时 `ask`/`hand_off` 优先。
- **Bot 工作目录不是安全沙箱**：同机同 OS 用户下，Bot 的 shell/文件工具可读取该用户可读的其他路径；工作目录只用于组织与默认 cwd。
- **Docker 内进程权限是部署选择**：容器内以 `apiuser` 运行，但挂载卷与网络策略由部署者决定；不要把不可信 Bot 与宿主敏感目录挂进同一容器。
- **静态加密不防运行中进程**：`KEY_ENCRYPTION_KEY` 在服务进程内存中，能读进程内存或同用户文件的管理员/攻击者可以解密；静态加密防的是磁盘/备份泄露。
- **单用户桌面模式信任本机回环**：本地模式用一次性令牌与来源校验阻止其他网页跨站调用，但不防同一 OS 用户下的恶意进程读取本地文件或注入。
- **管理员是受信角色**：管理员可管理用户、Bot、审批规则与系统更新；管理员滥用不在本威胁模型防护范围内。
- **公开 IP 出现在测试/文档**：`scripts/scan.mjs` 将公网 IP 标为 `can stay`，不阻断合并。

## 8. 明确不防 / Out of scope

- 运行中进程内存读取、同 OS 用户/管理员权限下的恶意软件、物理访问与键盘记录。
- 被攻陷的模型提供方或用户主动把密钥粘贴给模型/外部服务。
- 用户显式授予 Full access 后 Bot 执行的破坏性操作（审批与安全底线仍会拦截内置敏感类别，但不能替代备份）。
- 第三方 MCP 服务、连接器、IM 平台、推送服务自身的漏洞与数据实践；请同时审查其权限与数据流向。
- 浏览器自动化面对恶意页面时的零日漏洞；`agent-computer` 提供站点拦截、交接与遮罩，但不是浏览器沙箱。
- 供应链上游（DSH、npm 依赖、基础镜像）的零日；仓库通过版本锁定、容器静态校验与发布校验和降低风险，但不保证零风险。
- 用户自行关闭安全配置（如显式开启 DSH 遥测 opt-in、放宽 `TRUSTED_ORIGINS`、把服务暴露到公网且不配置 TLS/代理）。

## 9. 已知限制与未决问题

- **Prompt Injection 没有完全消除**：不可信内容信封、污点标记与审批降低风险，但模型仍可能被诱导提出危险动作；高风险动作必须依赖审批与最小权限。
- **MCP 子进程环境**：AI 自研微应用的 `node-stdio` 沙箱（`server/src/plugins/app-sandbox-runner.ts`）清空继承环境，仅传白名单 `PATH`/`TMPDIR`/`NODE_OPTIONS` 与应用声明的非密配置，宿主密钥（`KEY_ENCRYPTION_KEY`、`DATABASE_URL`、`BETTER_AUTH_SECRET`、模型/连接器密钥等）不会进入子进程；外部 MCP 服务由部署者自行配置，其环境与凭据范围需单独审查。
- **IM 发送者信任**：IM 适配器依赖平台身份与 `allow_users`/`allow_devices` 配置；未配对账号只应收到一次连接请求。
- **联邦/远程节点**：联邦 peer 的信任基于配对与签名信封；被攻陷的 peer 仍可在其能力范围内发送消息，需要 per-peer 配额与人工审查。
- **数据格式回滚**：标记只保护包含该检查的版本；早于本机制的旧版本不会读取标记。回滚前请确认目标版本支持当前数据格式。
- **DSH 上游遥测**：默认关闭与排除谓词覆盖 ChisaBot 的 profile；若部署者自行修改 profile 或显式 opt-in，需自行承担数据外发风险。
- **扫描器误报/漏报**：`scripts/scan.mjs` 是卫生门禁，不替代专业密钥扫描；测试文件中的假密钥按测试目录豁免，真实密钥仍可能被漏掉。
- **本地账号 2FA 与找回密码**：主服务本地账号与独立登录网关均支持 TOTP 2FA + 一次性备份码，但尚未实现 WebAuthn/Passkey；主服务与网关的邮件发送都需要部署者配置 SMTP，未配置 SMTP 时密码重置/邮箱验证只能由管理员生成一次性链接；网关自助找回密码默认关闭，需管理员开启（`/auth/admin/security` 或 `config.json` 的 `passwordResetEnabled`）。企业部署若已有 IdP，优先使用 OIDC 继承 IdP 的 MFA 与账号生命周期管理。

## 10. 严重度分级

- **Critical**：未认证即可读取/修改任意用户数据、执行任意代码、获取部署级密钥或更新签名私钥；可远程绕过审批执行高危动作。
- **High**：已认证普通用户越权访问他人数据/管理接口；Prompt Injection 可稳定外发密钥或执行未审批的高危动作；配对/联邦/设备令牌可被伪造或重放。
- **Medium**：需要特定配置或用户交互的越权/信息泄露；SSRF 可访问内网但受限于响应回显；本地模式跨站调用但需额外条件。
- **Low**：低影响信息泄露、拒绝服务、文档/配置硬化建议、仅影响单用户的边界问题。

## 11. 如何演练与验证

在仓库根目录运行（不依赖 GitHub Actions）：

```sh
bun run check                 # 7 步并行：typecheck、Biome lint、AST 架构门禁、i18n、版本一致性、泄漏扫描、数据格式
bun run audit                 # 依赖漏洞门禁（bun audit --audit-level=high）
bun run check:leak            # 仓库泄漏/卫生扫描（scripts/scan.mjs）
bun run check:containers      # Dockerfile/信任边界静态校验（含 check-trust-boundary.sh）
bun run test:arch             # 架构门禁单测
bun run test:formal           # 高危状态机 BFS 模型检验 + fast-check
bun run test:server           # 服务端测试（含 security-boundaries、data-format 等）
bun run test:app              # 前端测试
bun run test:pc               # 桌面端测试
bun run test:agent-computer   # 浏览器/电脑操控测试
bun run test:extension        # 浏览器扩展测试
bun run test:dsh              # DSH 运行时护栏测试（含遥测防护）
```

针对具体边界的定向测试：

- 信任边界与代理/回环：`server/tests/security-boundaries.test.ts`、`server/tests/desktop-local-config-isolation.test.ts`、`scripts/ops/check-trust-boundary.sh`。
- 审批与确认：`server/tests/formal-*.test.ts`、`server/tests/approvals-*.test.ts`、`server/tests/confirmations-*.test.ts`。
- 出站/SSRF：`server/tests/computer-policy-and-net.test.ts`、`server/tests/media-models-guarded-fetch.test.ts`、`agent-computer/tests/egress.test.ts`。
- 插件/密钥/文件卫生：`server/tests/plugins-*.test.ts`、`server/tests/security-boundaries.test.ts`、`server/tests/personal-sources-security.test.ts`。
- 设备/联邦：`server/tests/device-e2ee.test.ts`、`server/tests/formal-reconnect-ledger.test.ts`、`server/tests/handoff-*.test.ts`。
- DSH 遥测：`runtime/dsh/tests/telemetry-guard.test.mjs`。
- 数据格式：`server/tests/data-format.test.ts`、`bun run check:data-format`。
- 仓库卫生：`scripts/scan.test.ts`、`bun run check:leak`。

## 12. 维护约定

- 新增入口、信任边界、密钥存储或外部内容来源时，同步更新本文与对应测试。
- 不在本文写“计划中”的控制；未实现的能力放到 Open questions 或设计文档。
- 安全相关 PR 请附上验证命令与结果；涉及审批、并发锁、鉴权状态机的改动按 `AGENTS.md` 领域红线补形式化测试。

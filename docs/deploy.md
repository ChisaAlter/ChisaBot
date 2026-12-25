# ChisaBot 部署与运维手册

本文档基于真实容器构建配置、s6 进程编排与运维脚本编写，覆盖容器化部署、PostgreSQL / PGlite 迁移、DSH 运行时、公网信任边界、备份与回滚。

---

## 1. 容器架构与 s6 进程编排

### 1.1 多阶段镜像（[Dockerfile](../Dockerfile)）

默认构建目标为 `chisabot`（`docker build .`），核心阶段如下：

- **工具链与依赖层**：Node 使用 `node:24.18.1-bookworm-slim`，Bun 使用带摘要的 `oven/bun:1.3.14`。从 `agent-computer/package.json` 读取 Playwright 版本，安装匹配的 Chromium。根工作区使用 `--linker hoisted` 安装依赖。
- **前端与扩展构建（`app-build`）**：构建 `browser-extension/dist`、`scripts/generate-app-config.ts` 与 `app/dist`（注入 `VITE_CHISABOT_BUILD_ID`），由 API 同源托管（`APP_DIST_DIR=/app/app/dist`）。
- **运行时层（`runtime` → `chisabot`）**：集成 `s6-overlay`（v3.2.1.0，自动适配 `amd64`/`arm64`）、内嵌 PostgreSQL 16 + `pgvector`（默认关闭，`EMBEDDED_POSTGRES=off`）、PostgreSQL 17/18 服务端与客户端（用于外部高版本数据库的备份、恢复与恢复演练）、Python 3 + Office 套件（`openpyxl`、`python-docx`）及白名单受限包装器 `/usr/local/bin/chisabot-apt`。镜像尾部写入 `/app/build-info.json` 供 `GET /api/version` 上报。

> 兼容性叠加镜像 [deploy/Dockerfile.zh](../deploy/Dockerfile.zh) 仅在已有底座镜像上覆盖代码与 DSH 运行时时使用；全新独立部署统一使用根目录 [Dockerfile](../Dockerfile)。

### 1.2 非特权用户隔离与 s6 启动顺序

`s6-overlay` 仅在 PID 1 负责降权拉起各服务，核心进程绝不以 root 运行：

| s6 服务（`docker/s6/s6-rc.d/`） | 运行用户 / UID | 依赖与职责 |
| --- | --- | --- |
| `postgres-init`（oneshot） | root → `postgres` | 仅在 `EMBEDDED_POSTGRES=on` 时初始化集群、生成 `scram-sha-256` 随机密码并写入 s6 环境 |
| `postgres` | `postgres` | 仅监听 `127.0.0.1:5432`，提供内嵌 PG + `pgvector` |
| `migrate`（oneshot） | `apiuser`（1002） | 经 [deploy/migrate-wait.sh](../deploy/migrate-wait.sh) 等待 PG 就绪后调用 [docker/s6/scripts/migrate.sh](../docker/s6/scripts/migrate.sh) |
| `computer-token`（oneshot） | root | 生成并分发 API 与云端浏览器间内部鉴权令牌 |
| `computer` | `pwuser`（1001） | 启动 `agent-computer`（Playwright Chromium + Bot Shell），仅监听 `127.0.0.1:4100` |
| `api` | `apiuser`（1002） | 依赖 `postgres`、`migrate`、`computer`，初始化 `/workspace/.chisabot-ops` 与 `CHISABOT_DSH_ROOT`，启动 `bun src/index.ts`（监听 `3001`） |

容器仅对外暴露 `3001` 端口，健康检查探针为 `GET http://127.0.0.1:3001/health`。

---

## 2. 单机部署与公网入口

### 2.1 标准单机启动（[deploy/compose.yaml](../deploy/compose.yaml)）

```sh
[ -f deploy/.env ] || cp deploy/.env.example deploy/.env
# 编辑 deploy/.env：填入 KEY_ENCRYPTION_KEY、模型厂商密钥（OPENAI_API_KEY / ANTHROPIC_API_KEY）与 BOT_MODEL 等
sh deploy/start.sh
```

标准 Compose 默认使用内嵌 PostgreSQL。使用外部数据库时，先按第 3.1 节完成配置和迁移，再启动应用。两种部署方式都使用 `deploy/.env` 配置部署参数。

`KEY_ENCRYPTION_KEY` 是 32 字节的 Base64 密钥，首次配置可用 `openssl rand -base64 32` 生成。已有实例沿用原密钥并随恢复资料保管。`BOT_PROVIDER`、`BOT_MODEL` 和对应的 API 地址应指向同一模型服务。接入 Magpie 时，`MAGPIE_ADMIN_URL` 使用容器可达的管理地址，`MAGPIE_WEB_KEY_FILE` 使用容器内只读挂载的密钥文件路径。语音和模型可选项见[环境变量示例](../.env.example)。

[deploy/start.sh](../deploy/start.sh) 执行的强制保障：
1. **资源锁定**：调用 [deploy/pin-resources.sh](../deploy/pin-resources.sh) 固定已有数据卷与网络名称，防止重建漂移。
2. **环回绑定红线**：拒绝 `compose.yaml` 与 `magpie.compose.yaml` 出现 `0.0.0.0:` 或裸端口发布，强制保持 `127.0.0.1:3001:3001`。
3. **镜像与来源保护**：若当前使用在线更新管理的 `*:auto-*` 镜像则默认跳过重建（需强制本地重建时传 `CHISABOT_FORCE_BUILD=1 sh deploy/start.sh`）；构建时自动将干净工作树的 `CHISABOT_COMMIT` 与 `CHISABOT_BUILD` 注入镜像标签。
4. **更新器与侧车隔离**：Linux root + systemd 环境下默认调用 [deploy/install-updater.sh](../deploy/install-updater.sh) 维护宿主机更新服务（禁用传 `CHISABOT_UPDATER=off`），并运行 [scripts/ops/isolate-sidecar-app.sh](../scripts/ops/isolate-sidecar-app.sh) `--apply` 在 `DOCKER-USER` 链阻断 Magpie/侧车主动访问 `app:3001`。

> 好友轻量单机部署可使用一键入口 [deploy/friend-up.sh](../deploy/friend-up.sh)（配置模板见 [deploy/friend.env.example](../deploy/friend.env.example)）。

### 2.2 公网 HTTPS 入口与信任边界（`deploy/public/`）

公网访问不得直接暴露 `3001`，统一经 [deploy/public/compose.yaml](../deploy/public/compose.yaml) 接入两层只读加固容器：
- **`chisabot-web-auth`**（`user: 1002:1002`、`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true`）：复用主镜像 Bun 运行 [deploy/public/auth/server.ts](../deploy/public/auth/server.ts)，负责 Web 登录态与会话库（`auth-data/sessions.sqlite`），监听 `127.0.0.1:3002`。
- **`chisabot-public-gateway`**（`nginx:alpine`、`read_only: true`）：挂载 `/etc/letsencrypt` 证书目录，配合 `chisabot-public-cert-reload.timer` 自动热重载证书。

首次部署需先准备 `deploy/public/auth/config.json`，包含管理员 `username`、Argon2id 格式的 `passwordHash` 和含实际端口的 HTTPS `publicOrigin`。多账号模式将至少 32 字符的 `identitySecret` 与服务端 `CHISABOT_GATEWAY_SECRET` 配成同一密钥，需要邀请时再启用 `invites`。确保 UID 1002 可读配置、可写 `deploy/public/auth-data/`。使用 [VPS 初始化脚本](../deploy/vps-bootstrap.sh) 时由脚本准备这些文件和网关的 `magpie-private.conf`。

#### 本地账号、2FA 与找回密码

- **本地账号 = 登录网关**：公网部署的本地账号（管理员与朋友账号）由 `chisabot-web-auth` 网关管理，密码使用 Argon2id，会话 Cookie 为 `__Host-` + Secure/HttpOnly/SameSite=Lax，并带登录限速。主服务 Better Auth 的 OIDC（Google/Microsoft/Okta）与网关本地账号是两套入口；SSO 部署继承 IdP 的 MFA。
- **主服务本地邮箱密码账号（可选）**：设置 `CHISABOT_LOCAL_AUTH=1` 并配置 `BETTER_AUTH_SECRET`、`BETTER_AUTH_URL`、`INITIAL_ADMIN_EMAILS` 后，主服务启用 Better Auth `emailAndPassword` 与 `twoFactor` 插件（可与 OIDC 同时启用）。支持注册/登录、密码强度校验、TOTP 2FA + 一次性备份码、密码重置与邮箱验证。SMTP 通过 `CHISABOT_SMTP_HOST`、`CHISABOT_SMTP_PORT`、`CHISABOT_SMTP_SECURE`、`CHISABOT_SMTP_USER`、`CHISABOT_SMTP_PASS`、`CHISABOT_SMTP_FROM` 配置；未配置 SMTP 时，管理员可调用 `POST /api/admin/auth/password-reset-link` 或 `POST /api/admin/auth/verification-link`（body `{ "email": "..." }`）生成一次性链接并交给用户。注册开关 `CHISABOT_LOCAL_SIGNUP`、邮箱验证开关 `CHISABOT_LOCAL_REQUIRE_EMAIL_VERIFICATION` 见 `.env.example`。
- **网关 TOTP 2FA**：登录后在网关接口 `POST /auth/2fa/setup`（需当前密码）获取密钥与 `otpauth://` 链接，`POST /auth/2fa/enable` 提交 6 位验证码后启用并返回一次性备份码；`POST /auth/2fa/disable` 与 `POST /auth/2fa/backup-codes` 需当前密码 + 验证码/备份码。TOTP 密钥使用 AES-256-GCM 加密存储（密钥材料来自 `config.json` 的 `totpEncryptionKey`，未设置时由 `identitySecret` 或 `passwordHash` 派生），备份码只存哈希并防重放。启用后登录会先返回 `requiresTotp`，再通过 `POST /auth/login/totp` 完成验证；通过重置链接改密后同样需要完成 TOTP 验证才会建立会话。
- **网关自助找回密码**：默认关闭。管理员可在应用「设置 → 管理 → 账号」打开「允许自助找回密码」（`PUT /auth/admin/security`），或在 `config.json` 设置 `passwordResetEnabled: true`。开启且配置 `smtp`（`host`、`port`、`secure`、`user`、`pass`、`from`）与账号 `email`（内置管理员用 `config.json` 的 `email`，朋友账号在创建/编辑时填写）后，登录页「忘记密码？」会发送一次性重置链接。未配置 SMTP 时，管理员仍可通过 `POST /auth/admin/accounts/<id>/reset`（内置管理员 id 为 `adminUserId`，默认 `dev-local-user`）或 `POST /auth/admin/security/reset-link` 生成 24 小时有效的一次性链接。
- **会话与远程登出**：`GET /auth/sessions` 列出当前账号的会话（含创建/过期/最近活跃时间、User-Agent、客户端 IP、设备 id），`POST /auth/sessions/<id>` 或 `DELETE /auth/sessions/<id>` 远程登出指定会话，`POST /auth/sessions/revoke-others` 登出除当前外的全部会话。

在 `deploy/.env` 填入 `CHISABOT_DOMAIN`、`CHISABOT_HTTPS_PORT` 和 `CHISABOT_CERT_DIRECTORY`。证书目录名与域名不同时填写 `CHISABOT_CERT_NAME`。新模板已设置 `CHISABOT_NGINX_CONF=./nginx.generated.conf`。已有部署也要确认此项，缺省时 Compose 会挂载 `nginx.conf`。渲染后使用同一份 `deploy/.env` 启动网关。

```sh
sh deploy/public/render-nginx.sh
sh scripts/ops/sync-nginx.sh --check-repo
docker compose --env-file deploy/.env -p chisabot-public -f deploy/public/compose.yaml config --quiet
docker compose --env-file deploy/.env -p chisabot-public -f deploy/public/compose.yaml run --rm --no-deps gateway nginx -t
docker compose --env-file deploy/.env -p chisabot-public -f deploy/public/compose.yaml up -d --wait
docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/nginx/nginx.conf"}}{{.Source}}{{end}}{{end}}' chisabot-public-gateway
sh scripts/ops/check-trust-boundary.sh
```

`--check-repo` 使用独立测试域名验证模板。`docker inspect` 输出应指向刚生成的 `deploy/public/nginx.generated.conf`。宿主机同步脚本 `sync-nginx.sh --apply` 只更新选中的 `nginx.generated.conf` 或旧部署的 `nginx.conf`。若公网目录不在 `/opt/chisabot-zh/public`，将 `CHISABOT_PUBLIC_DIR` 设为实际目录。

---

## 3. 数据库迁移（PostgreSQL 与 PGlite）

### 3.1 外部托管 PostgreSQL（生产推荐）

在 `deploy/.env` 中显式设置 `EMBEDDED_POSTGRES=off`，填写 `postgres://` 或 `postgresql://` 开头的 `DATABASE_URL`。外部库需要支持 `pgvector`。在安装了仓库依赖、能访问同一数据库的环境中执行一次迁移，完成后再启动应用。容器不会为外部库自动执行迁移。若从仓库根目录执行，确保当前 shell 和根 `.env` 没有覆盖部署连接。

```sh
bun --env-file=deploy/.env server/scripts/migrate.ts
```

[server/scripts/migrate.ts](../server/scripts/migrate.ts) 直接调用运行时依赖 `drizzle-orm/postgres-js/migrator`（`max: 1` 单连接，不依赖生产镜像中已裁掉的开发期 `drizzle-kit`），按序执行 `server/drizzle/` 编号 SQL 后再调用 `ensureAllRuntimeTables()`（[server/src/db/ensure-runtime-tables.ts](../server/src/db/ensure-runtime-tables.ts)）。

**支持的 PostgreSQL 版本**：内嵌数据库固定为 PostgreSQL 16；外部托管 PostgreSQL 支持 16、17、18（镜像内置 16/17/18 的 `pg_dump`/`pg_restore` 与临时恢复服务端，备份脚本按服务器主版本选择匹配客户端）。服务器主版本高于 18 时，更新备份、全量备份和恢复演练会在开始前明确报错并停止，不会在停服后才失败。更早的服务器版本（12–15）由较新的客户端兼容。

### 3.1.1 单实例边界（唯一支持的拓扑）

**单实例是 ChisaBot 唯一支持的部署拓扑。** 以下状态保存在单个进程或本机卷内，多副本之间不会共享或同步：

- SSE 重放注册表、活流吊销（`liveConnections`）、网关身份防重放缓存、API/SSE/回合限流器；
- 运维预算指标文件 `/workspace/.chisabot-ops/budgets.json`（多进程会互相覆盖）；
- 更新器只管理单个 `CONTAINER`（默认 `chisabot-zh`），`deploy/compose.yaml` 固定 `container_name`；
- DSH 会话使用本地持久卷，认证网关使用单进程 SQLite 会话库。

因此不要对同一数据库启动多个应用副本，也不要通过 `docker compose up --scale` 扩容。需要横向扩容时，必须先把上述状态迁移到共享存储（PostgreSQL/Redis）并改造更新器与认证会话存储，这不在当前支持范围内。

启动时服务端会在共享 PostgreSQL 上尝试获取会话级 advisory lock 来检测多副本：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CHISABOT_SINGLE_INSTANCE_GUARD` | `warn` | `warn`：检测到另一实例时记录 `single-instance-conflict` 结构化警告并继续运行；`reject`：拒绝启动并退出；`off`：跳过检测。 |

检测只覆盖共享同一 PostgreSQL 数据库的实例；同一宿主机上的固定 `container_name` 冲突由 Docker Compose 直接拒绝。

### 3.2 容器内嵌 PostgreSQL

标准 `deploy/compose.yaml` 默认 `EMBEDDED_POSTGRES=on`，`DATABASE_URL` 留空。镜像独立运行时则默认 `off`。同时指定内嵌模式和非空数据库地址会被拒绝。切换模式不会自动复制旧库数据。
- **挂载点要求**：数据卷必须挂载到 `/var/lib/postgresql`（**禁止**直接挂到 `/var/lib/postgresql/data`，否则 ext4 的 `lost+found` 会导致 `initdb` 拒绝初始化）。
- **认证加固**：[docker/s6/scripts/postgres-init.sh](../docker/s6/scripts/postgres-init.sh) 首次初始化时从 `/dev/urandom` 生成 32 字节密码写入 `/var/lib/postgresql/pgpassword`（权限 `0600`，属主 `postgres`），启用 `scram-sha-256`，防止同容器内 `pwuser` 下的 Bot Shell 越权直连数据库。
- 每次容器冷启动由 `migrate` oneshot 自动执行 `server/scripts/migrate.ts`。

### 3.3 桌面端内嵌 PGlite

桌面本地模式使用 `DATABASE_URL=pglite:///abs/path/to/pgdata`（测试可使用 `pglite://memory`）。[server/src/db/pglite-client.ts](../server/src/db/pglite-client.ts) 启动时自动加载 `@electric-sql/pglite-pgvector`，依次重放 `server/drizzle/` SQL 迁移并应用 `RUNTIME_TABLES_SCHEMA_SQL`，与 PostgreSQL 共享同一套表结构单信源。

---

## 4. DSH 运行时运维

- **持久化目录**：容器内默认 `CHISABOT_DSH_ROOT=/var/lib/chisabot-dsh`，由独立卷 `dsh` 持久化（属主 `apiuser`，权限 `0700`）。
- **兼容性快照**：镜像构建期执行 `node deploy/dsh/compatibility.mjs --print > deploy/dsh/runtime-compat.json`，用于升级与回滚前的历史格式兼容性校验。
- **运维诊断入口**（[deploy/dsh/ops.ts](../deploy/dsh/ops.ts)，须在 API 相同环境与 `apiuser` 权限下运行）：

```sh
# 检查在途 DSH 回合与线程锁数量（排空判定）
docker exec chisabot-zh sh -c 'cd /app && s6-setuidgid apiuser /usr/local/bin/bun deploy/dsh/ops.ts busy'

# 检查 DSH 运行时健康、绑定数、异常信号与兼容声明
docker exec chisabot-zh sh -c 'cd /app && s6-setuidgid apiuser /usr/local/bin/bun deploy/dsh/ops.ts health'
docker exec chisabot-zh sh -c 'cd /app && s6-setuidgid apiuser /usr/local/bin/bun deploy/dsh/ops.ts signals'
docker exec chisabot-zh sh -c 'cd /app && s6-setuidgid apiuser /usr/local/bin/bun deploy/dsh/ops.ts compatibility'
```

多账号独立运行时可通过 [deploy/dsh/accounts.mjs](../deploy/dsh/accounts.mjs) 与 systemd 定时器 `deploy/dsh/accounts.timer` 定期同步。

---

## 5. 备份、串行发布与回滚

### 5.1 全量一致性备份（[deploy/updater/complete-backup.sh](../deploy/updater/complete-backup.sh)）

该脚本复用更新器独占锁（`update.lock` + `.deploy.lock`）与 DSH 维护窗（`.maintenance`），保证备份时刻数据一致性：
1. 暂停新任务接纳（`dsh_hold_admission`）并等待在途执行排空（`dsh_wait_idle`）。
2. 短暂停止 `api`、`computer` 与 `chisabot-web-auth` 容器，确保浏览器 Profile 与 SQLite 会话库无脏写。
3. 导出 DSH 快照（`cutover/`）、`workspace`、`profiles`、`auth-data`、容器元信息、部署配置、`build-info.json` 与 `runtime-compat.json`（权限 `umask 077`）；配置 `CHISABOT_BACKUP_RESTIC_ENV` 时自动同步至 `restic` 异地仓库。
4. 自动恢复服务、核验健康检查与 DSH 就绪后释放维护窗。

```sh
# 执行一次全量一致性备份（建议配置为 systemd daily timer）
sudo bash /opt/chisabot-updater/complete-backup.sh

# 检查最近备份新鲜度与异地同步状态
sudo bash /opt/chisabot-updater/complete-backup.sh --status --require-offsite
```

#### 独立 Windows 恢复机拉取

没有服务端 Restic 远端仓库时，可用 [pull-backup.ps1](../scripts/ops/pull-backup.ps1) 在另一台 Windows 电脑拉取。为每台源主机创建单独的本地私有目录，限制 ACL 仅允许运行任务的 Windows 用户访问。放入已验证的 `restic.exe`（0.20.0）与脚本。系统需有 OpenSSH、`tar.exe`，同一 Windows 用户已能通过 SSH 公钥和已核对的主机密钥访问备份主机。源端使用标准的 `/opt/chisabot-backups/full` 和 `/opt/chisabot-updater` 路径。

```powershell
# 在恢复机私有目录运行，$source 为已配置的 SSH 目标，$vault 是此目录的绝对路径。
.\pull-backup.ps1 -Source $source -Vault $vault
.\pull-backup.ps1 -Source $source -Vault $vault -Action Check
.\pull-backup.ps1 -Source $source -Vault $vault -Action List
```

脚本只传输最新的完整批次。SSH 将二进制流直接送入 Restic。读回快照、检查 tar 及批次清单后写入源端回执。重复执行不重复上传，保留最近 3 份，空间不足时在拉取前失败。计划任务使用同一用户的交互登录身份，设为登录时运行、每 3 小时重复、错过时补跑、重叠时忽略新实例。电脑关机或该用户注销期间不会复制。服务端本地备份完成和恢复机确认新批次之间，`--require-offsite` 会报告新批次缺少回执。

**恢复依赖**：`repo` 与 `key.dpapi` 一起保留。解密依赖首次初始化时的 Windows 用户 DPAPI 配置，不会把解密材料传到源主机。不要把仅有的副本迁移到另一个 Windows 账户。若要求能够同时丢失源服务器和当前 Windows 配置，需要另行保管独立的恢复密钥及仓库副本。

```powershell
# 仅在恢复时执行。$newDir 必须为尚不存在的私有路径，输出明文 instance.tar。
.\pull-backup.ps1 -Source $source -Vault $vault -Action Restore -Snapshot $id -RestoreTo $newDir
```

#### 断网恢复演练与持续检查

在有完整批次和现有 ChisaBot 镜像的 Docker 宿主机运行 `sudo bash scripts/ops/rehearse-restore.sh "$batch"`。脚本只读挂载该批次，隔离网络，不挂载线上卷。它检查清单、恢复工作区和账号归档的常规文件、流式读取配置归档、检查认证 SQLite 完整性，并按备份 dump 的 PostgreSQL 主版本选择匹配的临时 PostgreSQL 16/17/18 服务端与 `pg_restore` 恢复数据库后检查索引、迁移和消息。归档链接不跟随。容器在退出时删除，不会启动第二套对外服务。异地仓库的 `Check` 与这次数据库恢复是两项不同验证。

私有实例的 [monitor-instance.mjs](../scripts/ops/monitor-instance.mjs) 复用宿主 `host-monitor.sh`，另查维护标记、上次已确认的异地副本和分类错误数。`deploy/install-updater.sh`（`deploy/start.sh` 会自动调用）默认把 `monitor-instance.mjs` 与 `chisabot-observer.service`/`.timer` 安装到 `/opt/chisabot-updater/` 和 `/etc/systemd/system/` 并启用定时器；不需要时在 `config.env` 设置 `CHISABOT_OBSERVER_TIMER=off`（或安装时传同名环境变量）退出。容器名、更新器目录、观察数据目录通过 `CHISABOT_APP_CONTAINER`、`CHISABOT_GATEWAY_CONTAINER`、`CHISABOT_UPDATER_HOME`、`CHISABOT_OBSERVER_DIR` 配置，不再硬编码。证书检查在未配置 `CHISABOT_MONITOR_CERT_FILE` 时返回 `ok:null`（中性，不触发故障）；DSH 未启用或尚无绑定会话时 `assistant` 同样返回 `ok:null`。在 `config.env` 或 `chisabot-observer.service.d/certificate.conf` 中配置 `CHISABOT_MONITOR_CERT_FILE=/实际证书路径/fullchain.pem` 后启用证书检查。每 5 分钟执行，首次最多读取 36 小时，之后按上次结束时间增量读取。`/var/lib/chisabot-observer/health.json` 保留 14 天，不留原始请求或消息。`latestCopied=false` 表示最新批次尚未确认。上个已验证批次超过 30 小时会报告异地故障。回执代表当时验证成功，不替代定期在恢复机上执行 `Check`。容器在两次采样间被删除时，尚未采集的输出可能丢失。

#### 告警渠道与重复提醒

宿主监控把当前故障写入 `host-monitor.json`，由 API 的 `host-notifications` 扫描投递。除管理员个人 Webhook 外，可在 `deploy/.env` 配置以下渠道（任一即可，全部可选）：

| 变量 | 说明 |
| --- | --- |
| `CHISABOT_ALERT_WEBHOOK_URL` | 通用 JSON Webhook，POST `{source,type,id,status,title,message,incidentId,checks,startedAt,changedAt,recoveredAt}` |
| `CHISABOT_ALERT_SLACK_WEBHOOK_URL` | Slack Incoming Webhook，POST `{text}` |
| `CHISABOT_ALERT_EMAIL_TO` / `CHISABOT_ALERT_EMAIL_FROM` | 邮件收件人（逗号分隔）与发件人 |
| `CHISABOT_ALERT_SMTP_HOST` / `CHISABOT_ALERT_SMTP_PORT` / `CHISABOT_ALERT_SMTP_USER` / `CHISABOT_ALERT_SMTP_PASS` | SMTP 服务器配置（端口默认 587；465 使用 TLS） |
| `CHISABOT_ALERT_REPEAT_MINUTES` | 故障未恢复时的重复提醒间隔（分钟，默认 60；0 关闭） |

故障首次出现、异常项变化、持续未恢复（按间隔重复）和恢复时各发送一次；同一事件 ID 在持久化状态中只投递一次，重启后不会重复轰炸。`CHISABOT_MONITOR_NOTIFY_OWNER` 仍可指定接收个人 Webhook 的管理员；未配置任何渠道时监控仍记录健康状态。

### 为已有部署安装更新器

在使用标准 Compose 的 Linux 宿主机上，从部署的仓库根目录执行 `sudo sh deploy/install-updater.sh`。它会安装宿主机脚本和 systemd 服务，并核对队列挂载。升级已有更新器时也使用此入口，确保更新器支持 `update-exact`。用 `sudo sh /opt/chisabot-updater/request.sh status` 查看状态，在管理后台检查版本和更新记录。

### 5.2 串行在线发布（[scripts/ops/deploy-serial.sh](../scripts/ops/deploy-serial.sh)）

宿主机在线更新统一经 `chisabot-updater` 队列执行，**禁止绕过队列直接调用 `update.sh`**：

```sh
# commit 为本次确认发布的 main 提交或其唯一十六进制前缀
sudo sh scripts/ops/deploy-serial.sh "$commit" "$USER"
```

脚本获取 `/run/cb-deploy.lock`，等待队列空闲并请求刷新镜像仓库。只有目标提交与镜像仓库的 `main` 头一致时，才通过 [request.sh](../deploy/updater/request.sh) 提交带完整提交号的 `update-exact`。更新器再次核对提交号，切换前排空回合。脚本等待同一任务的终态，核对运行容器健康状态和完整提交标签，按该提交同步运维脚本。已健康运行目标版本时无需重新构建。

快速更新从目标提交构建网页和浏览器伴侣，并在镜像中整体替换两个 `dist`。若扩展 ZIP 或 `manifest.json` 未生成，构建会在暂停新对话前失败。更新器把 `Dockerfile.update` 计入底座指纹，模板变化后的首次自动更新走完整构建。

更新和队列回滚以 `docker compose up` 为切换边界。准备回滚脚本、获取部署锁、校验配置或写入读取器要求失败时，旧服务继续接单；更新器恢复已暂存的镜像配置，只释放本任务持有的 `.maintenance`。一旦启动切换，只有新版本或回滚版本通过健康检查后才释放维护窗。

可在开发机运行 `bash deploy/updater/tests/update-cutover.sh browser-extension/dist`，使用已构建的扩展做故障注入。省略目录时用合成文件。测试运行实际脚本，在临时目录模拟 Git、容器及主机命令，不访问部署环境。

### 5.3 紧急回滚

两条路径都校验 DSH 历史兼容性。回滚切换镜像，保留当前数据库。

1. **宿主机快捷回滚助手（[scripts/ops/cutback.sh](../scripts/ops/cutback.sh)，默认 dry-run 安全模式）**：

```sh
# 列出当前运行镜像、保留的 auto-* 历史镜像与 rollback-to-*.sh 脚本
sudo sh scripts/ops/cutback.sh --list

# 预检上一版镜像与回滚脚本语法（不切换流量）
sudo sh scripts/ops/cutback.sh

# 确认无误后正式切回上一版（或通过 --tag 指定历史标签）
sudo CUTBACK_EXECUTE=1 sh scripts/ops/cutback.sh
```

`cutback.sh` 默认从当前镜像对应的 `.image.before-<标签>` 或 `compose.yaml.before-<标签>` 读取上一版。使用其他 Compose 文件名时设置 `CHISABOT_COMPOSE_FILE`。指定 `--tag` 时直接使用该标签。缺少上一版记录或匹配目标的回滚脚本时返回 4。切换后会核对镜像、健康状态并运行冒烟检查。

2. **经更新器队列回滚（[deploy/updater/rollback.sh](../deploy/updater/rollback.sh)）**，目标固定为当前镜像上线前记录的上一版。命令返回表示已排队，最终结果见对应的任务记录。

```sh
sudo ACTOR=ops sh /opt/chisabot-updater/request.sh rollback
```

回滚过程中会自动验证目标镜像兼容现有 DSH 历史（`dsh_require_compatible_image`）、恢复上线前的 `compose.yaml` / 镜像标签、验证健康检查并重新应用 `isolate-sidecar-app.sh --apply` 侧车隔离规则。

### 5.4 发布后健康门（[deploy/updater/release-gate.sh](../deploy/updater/release-gate.sh)）

发布后观察窗口内按间隔采样健康指标，给出 `GO` / `HOLD` / `WAIT` 结论：

- **GO**：观察窗口结束、采样数达到下限，且所有样本健康。
- **HOLD**：任一样本失败（容器不健康/未运行/重启次数非 0、`/health` 非 200 或缺少 `status=ok`、`/api/version` 缺少版本或构建号不匹配、`/api/admin/health` 聚合不健康或带 Local-Caller 仍被拒绝）。
- **WAIT**：尚未发现失败，但观察未完成（`--once` 单次采样、窗口未结束或样本数不足）。

默认参数：窗口 300 秒（5 分钟，可配到 15 分钟或更长）、间隔 30 秒、至少 2 个样本；退出码 `0=GO`、`1=HOLD`、`2=WAIT`、`64=参数错误`。每次运行把最近一次结论写入 `spool/state/release-gate.json`，并输出 `::gate:: <结论>`。

**默认不阻塞现有更新流程**：`update.sh` 只在 `CHISABOT_RELEASE_GATE=1` 时调用健康门；即使结论为 `HOLD`，也只有 `CHISABOT_RELEASE_GATE_ENFORCE=1` 才会自动回滚，否则只记录日志并继续完成更新。独立运行可用于发布后观察：

```sh
# 单次快速检查（健康时返回 WAIT，表示还需继续观察）
sudo bash /opt/chisabot-updater/release-gate.sh --build auto-202612250000-abcdef0 --once

# 完整观察窗口（默认 300 秒）
sudo bash /opt/chisabot-updater/release-gate.sh --build auto-202612250000-abcdef0

# 在 config.env 中启用更新器内嵌健康门（HOLD 时自动回滚）
# CHISABOT_RELEASE_GATE=1
# CHISABOT_RELEASE_GATE_ENFORCE=1
# CHISABOT_RELEASE_GATE_WINDOW=300
# CHISABOT_RELEASE_GATE_INTERVAL=30
# CHISABOT_RELEASE_GATE_MIN_SAMPLES=2
```

测试脚本 [deploy/updater/tests/release-gate.sh](../deploy/updater/tests/release-gate.sh) 覆盖 GO/HOLD/WAIT 与更新器回滚集成，已包含在 `bun run test:updater` 中。

---

## 6. 可观测性与指标

`GET /metrics` 仅管理员可访问（与 `/api/admin/health` 相同的管理员鉴权），返回 Prometheus 文本格式，`Cache-Control: no-store`。包含：

- HTTP 请求计数（按方法/状态码）、按路由的延迟直方图（5 ms–30 s 分桶）与 p50/p90/p95/p99 分位；动态路径段归一化为 `:id`，避免高基数；
- 进程 RSS、堆内存、外部内存、CPU 时间、事件循环最大延迟与运行时长；
- 运维预算事件计数（`chisabot_ops_events_total`）、SSE 活跃连接数；
- 数据库大小、用户表大小与估算行数（前 20 张表）、当前库连接数（按状态）；
- 队列深度：活跃 DSH 运行、活跃线程锁、待处理工具操作；
- 最近 24 小时 LLM 请求数、输入/输出/缓存读取 token、缓存命中率与按内置单价估算的成本（未收录模型不输出成本）。

`GET /api/admin/health` 同时返回 `runtime` 字段（数据库大小、队列深度、24 小时用量与估算成本），以及既有的 `budgets`、DSH/computer/Magpie/assistant 检查。`assistant` 在未配置或尚无绑定会话时返回 `ok:null`，不使聚合健康失败。

结构化日志（JSON 行，写入容器标准输出，由 Docker `json-file` 轮转）：

| `type` | 说明 |
| --- | --- |
| `http-access` | 每个请求的 `requestId`、方法、路径、路由、状态码、耗时（`CHISABOT_ACCESS_LOG=off` 可关闭） |
| `slow-request` | 超过 `CHISABOT_SLOW_REQUEST_MS`（默认 1000 ms）的 `/api/*` 请求，带 `requestId` 与路由 |
| `slow-query` | 超过 `CHISABOT_SLOW_QUERY_MS`（默认 200 ms）的数据库操作，带 `requestId` 与路由；不记录 SQL 文本 |
| `run-timing` | 每轮执行的排队、组装、首 token、工具调用与总耗时 |
| `single-instance-conflict` | 检测到共享同一数据库的另一实例（见 3.1.1） |
| `alert-channel` | 告警渠道投递失败或状态写入失败 |

相关环境变量：`CHISABOT_ACCESS_LOG`、`CHISABOT_SLOW_REQUEST_MS`、`CHISABOT_SLOW_QUERY_MS`、`CHISABOT_SINGLE_INSTANCE_GUARD`、`CHISABOT_ALERT_*`（见 5.1 告警渠道）。

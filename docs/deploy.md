# ChisaBot 部署与运维手册

本文档基于真实容器构建配置、s6 进程编排与运维脚本编写，覆盖容器化部署、PostgreSQL / PGlite 迁移、DSH 运行时、公网信任边界、备份与回滚。

---

## 1. 容器架构与 s6 进程编排

### 1.1 多阶段镜像（[Dockerfile](../Dockerfile)）

默认构建目标为 `chisabot`（`docker build .`），核心阶段如下：

- **工具链与依赖层**：固定 `node:24.18.1-bookworm-slim`、`oven/bun:1.3.14`（按 digest 锁定）；从 `agent-computer/package.json` 动态读取 Playwright 版本下载匹配的 Chromium，避免版本漂移；以 `--linker hoisted` 构建完整依赖树并剥离开发依赖生成 `/prod` 运行时依赖树。
- **前端与扩展构建（`app-build`）**：构建 `browser-extension/dist`、`scripts/generate-app-config.ts` 与 `app/dist`（注入 `VITE_CHISABOT_BUILD_ID`），由 API 同源托管（`APP_DIST_DIR=/app/app/dist`）。
- **运行时层（`runtime` → `chisabot`）**：集成 `s6-overlay`（v3.2.1.0，自动适配 `amd64`/`arm64`）、内嵌 PostgreSQL 16 + `pgvector`（默认关闭，`EMBEDDED_POSTGRES=off`）、Python 3 + Office 套件（`openpyxl`、`python-docx`）及白名单受限包装器 `/usr/local/bin/chisabot-apt`。镜像尾部写入 `/app/build-info.json` 供 `GET /api/version` 上报。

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
cp deploy/.env.example deploy/.env
# 编辑 deploy/.env：填入 KEY_ENCRYPTION_KEY、模型厂商密钥（OPENAI_API_KEY / ANTHROPIC_API_KEY）与 BOT_MODEL 等
sh deploy/start.sh
```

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

配置与校验流程：

```sh
# 1. 在 deploy/.env 填写 CHISABOT_DOMAIN、CHISABOT_HTTPS_PORT、CHISABOT_CERT_DIRECTORY 后渲染 Nginx 配置
sh deploy/public/render-nginx.sh

# 2. 校验模板与信任边界（compose 环回绑定、清除 X-ChisaBot-Local-Caller / 伪造 CF-Connecting-IP、钉死 X-Real-IP、侧车隔离）
sh scripts/ops/sync-nginx.sh --check-repo
sh scripts/ops/check-trust-boundary.sh
```

---

## 3. 数据库迁移（PostgreSQL 与 PGlite）

### 3.1 外部托管 PostgreSQL（生产推荐）

保持 `EMBEDDED_POSTGRES=off`，配置带 `pgvector` 扩展的外部 `DATABASE_URL`，在启动新版本副本前显式执行单连接迁移：

```sh
DATABASE_URL="postgres://user:pass@host:5432/chisabot" bun server/scripts/migrate.ts
```

[server/scripts/migrate.ts](../server/scripts/migrate.ts) 直接调用运行时依赖 `drizzle-orm/postgres-js/migrator`（`max: 1` 单连接，不依赖生产镜像中已裁掉的开发期 `drizzle-kit`），按序执行 `server/drizzle/` 编号 SQL 后再调用 `ensureAllRuntimeTables()`（[server/src/db/ensure-runtime-tables.ts](../server/src/db/ensure-runtime-tables.ts)）。

### 3.2 容器内嵌 PostgreSQL

在 `deploy/compose.yaml` 中设置 `EMBEDDED_POSTGRES=on`：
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

在有完整批次和现有 ChisaBot 镜像的 Docker 宿主机运行 `sudo bash scripts/ops/rehearse-restore.sh "$batch"`。脚本只读挂载该批次，隔离网络，不挂载线上卷。它检查清单、恢复工作区和账号归档的常规文件、流式读取配置归档、检查认证 SQLite 完整性，并向全新 PostgreSQL 16 恢复数据库后检查索引、迁移和消息。归档链接不跟随。容器在退出时删除，不会启动第二套对外服务。异地仓库的 `Check` 与这次数据库恢复是两项不同验证。

私有实例的 [monitor-instance.mjs](../scripts/ops/monitor-instance.mjs) 复用宿主 `host-monitor.sh`，另查维护标记、上次已确认的异地副本和分类错误数。将脚本装到 `/opt/chisabot-ops/`，把同目录 `chisabot-observer.service` 和 `.timer` 装到 `/etc/systemd/system/`。在主机的 `chisabot-observer.service.d/certificate.conf` 中配置 `[Service]` 下的 `Environment=CHISABOT_MONITOR_CERT_FILE=/实际证书路径/fullchain.pem`，核对容器名后启用定时器。每 5 分钟执行，首次最多读取 36 小时，之后按上次结束时间增量读取。`/var/lib/chisabot-observer/health.json` 保留 14 天，不留原始请求或消息。`latestCopied=false` 表示最新批次尚未确认。上个已验证批次超过 30 小时会报告异地故障。回执代表当时验证成功，不替代定期在恢复机上执行 `Check`。容器在两次采样间被删除时，尚未采集的输出可能丢失。

### 5.2 串行在线发布（[scripts/ops/deploy-serial.sh](../scripts/ops/deploy-serial.sh)）

宿主机在线更新统一经 `chisabot-updater` 队列执行，**禁止绕过队列直接调用 `update.sh`**：

```sh
# 以 root 在部署宿主机排队并串行发布到指定 main 提交前缀
sudo sh scripts/ops/deploy-serial.sh <commit-prefix> [operator-name]
```

流程会获取 `/run/cb-deploy.lock`，等待队列空闲，通过 [deploy/updater/request.sh](../deploy/updater/request.sh) 触发 `check` 与 `update`；升级切换前自动在容器内执行静默排空（`POST /api/internal/quiesce`）与 `.maintenance` 门控，并在切换后执行 [deploy/updater/health.sh](../deploy/updater/health.sh) 与 [deploy/updater/post-deploy-smoke.sh](../deploy/updater/post-deploy-smoke.sh)。

快速更新从目标提交构建网页和浏览器伴侣，并在镜像中整体替换两个 `dist`。若扩展 ZIP 或 `manifest.json` 未生成，构建会在暂停新对话前失败。更新器把 `Dockerfile.update` 计入底座指纹，模板变化后的首次自动更新走完整构建。

更新和队列回滚以 `docker compose up` 为切换边界。准备回滚脚本、获取部署锁、校验配置或写入读取器要求失败时，旧服务继续接单；更新器恢复已暂存的镜像配置，只释放本任务持有的 `.maintenance`。一旦启动切换，只有新版本或回滚版本通过健康检查后才释放维护窗。

可在开发机运行 `bash deploy/updater/tests/update-cutover.sh browser-extension/dist`，使用已构建的扩展做故障注入。省略目录时用合成文件。测试运行实际脚本，在临时目录模拟 Git、容器及主机命令，不访问部署环境。

### 5.3 紧急回滚

支持两种等价且均校验 DSH 历史兼容性的回滚路径：

1. **宿主机快捷回滚助手（[scripts/ops/cutback.sh](../scripts/ops/cutback.sh)，默认 dry-run 安全模式）**：

```sh
# 列出当前运行镜像、保留的 auto-* 历史镜像与 rollback-to-*.sh 脚本
sudo sh scripts/ops/cutback.sh --list

# 预检上一版镜像与回滚脚本语法（不切换流量）
sudo sh scripts/ops/cutback.sh

# 确认无误后正式切回上一版（或通过 --tag 指定历史标签）
sudo CUTBACK_EXECUTE=1 sh scripts/ops/cutback.sh
```

2. **经更新器队列回滚（[deploy/updater/rollback.sh](../deploy/updater/rollback.sh)）**：

```sh
sudo ACTOR=ops sh /opt/chisabot-updater/request.sh rollback
```

回滚过程中会自动验证目标镜像兼容现有 DSH 历史（`dsh_require_compatible_image`）、恢复上线前的 `compose.yaml` / 镜像标签、验证健康检查并重新应用 `isolate-sidecar-app.sh --apply` 侧车隔离规则。

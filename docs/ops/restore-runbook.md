# 生产恢复手册（备份 / 灾难恢复）

本文档定义 ChisaBot 自托管部署的备份策略、RPO/RTO 目标与生产恢复步骤。适用于标准单用户 Compose 部署（`deploy/compose.yaml`）以及带公网网关（`deploy/public/compose.yaml`）的部署。

## 1. 备份策略与 RPO/RTO

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 全量备份频率 | 每日 03:30（本地时间） | `chisabot-backup.timer`，`Persistent=true`，错过会补跑；`RandomizedDelaySec=15m` |
| 备份内容 | 数据库、`workspace`、`profiles`、DSH 卷/账号卷、`auth-data`（存在时）、部署配置、容器元信息、`build-info.json`、`runtime-compat.json`、Magpie 目录（存在时） | 由 `deploy/updater/complete-backup.sh` 生成 |
| 本地保留 | 每日 7 份 + 每周 4 份 | `CHISABOT_BACKUP_KEEP_DAILY` / `CHISABOT_BACKUP_KEEP_WEEKLY` |
| 失败/中断清理 | 失败批次标记 `failed` 并清理；超过 24h 的 `pending` 批次自动清理 | `CHISABOT_BACKUP_PENDING_MAX_AGE_HOURS` |
| 异地副本 | 可选（Restic 远端仓库或 `scripts/ops/pull-backup.ps1`） | 未配置时只有本机副本 |
| **RPO（恢复点目标）** | **≤ 24 小时**（默认每日备份）；配置异地拉取后仍为 ≤ 24h，异地确认延迟 ≤ 3h | 需要更低 RPO 时缩短 timer 间隔或启用 Restic |
| **RTO（恢复时间目标）** | **≤ 2 小时**（标准单机、备份在本机或同机房可读） | 含停服、恢复数据库/卷/配置、启动与健康检查；数据量越大越久 |

> 本地备份目录 `/opt/chisabot-backups/full` 权限为 `0700`，备份文件 `umask 077`，但**默认未加密**，其中包含数据库 dump、容器环境（含密钥）与部署配置。请限制主机访问权限；对备份介质泄露有要求时，启用 `CHISABOT_BACKUP_RESTIC_ENV` 将备份加密同步到远端，并妥善保管 Restic 密码与恢复密钥。仅靠本机备份无法抵御主机磁盘/整机丢失，生产部署应至少配置一种异地副本。

## 2. 默认安装与检查

`deploy/install-updater.sh`（`deploy/start.sh` 会自动调用）会安装并启用 `chisabot-backup.timer`。关闭定时备份：在 `/opt/chisabot-updater/config.env` 设置 `CHISABOT_BACKUP_TIMER=off` 后重新运行 `sudo sh deploy/install-updater.sh`。

```sh
# 查看定时器
systemctl list-timers chisabot-backup.timer
systemctl status chisabot-backup.timer

# 手动执行一次全量备份
sudo bash /opt/chisabot-updater/complete-backup.sh

# 检查最近备份新鲜度（配置了 Restic 时加 --require-offsite）
sudo bash /opt/chisabot-updater/complete-backup.sh --status
```

`complete-backup.sh` 会自动探测部署形态：
- 没有 `chisabot-web-auth` 容器（标准单用户部署）：跳过 auth 容器停止与 `auth-data` 归档，其余照常备份。
- DSH 未启用：跳过 DSH 维护窗与 DSH 快照，仍会导出数据库、`workspace`、`profiles` 与配置。
- 存在 `chisabot-public-gateway` 的证书等 bind mount 时，首次备份会提示需要加入 `CHISABOT_BACKUP_EXTRA_PATHS` 的 JSON 数组；按提示填入 `config.env` 后重试。

## 3. 生产恢复步骤

恢复会**覆盖**线上数据库、卷与部署配置。操作前确认已停止写入、已通知用户，并保留当前故障现场（可先复制一份当前 `/opt/chisabot-backups/full` 或当前卷目录）。

### 3.1 选择备份批次并校验

```sh
# 批次目录形如 /opt/chisabot-backups/full/full-backup-20261224T033000Z-1234
BATCH=/opt/chisabot-backups/full/full-backup-20261224T033000Z-1234

# 只校验 manifest 与所有 artifact 大小，不触碰 Docker 或数据
sudo bash scripts/ops/restore-backup.sh --batch "$BATCH" --check
```

`--check` 会验证 `backup-manifest.json` 为 `owner=chisabot-updater`、`kind=full`、`state=complete`，且每个 artifact 存在、非符号链接、大小与清单一致。

### 3.2 执行恢复

```sh
# 交互确认（输入 RESTORE）
sudo bash scripts/ops/restore-backup.sh --batch "$BATCH"

# 非交互（自动化演练/已确认）
sudo bash scripts/ops/restore-backup.sh --batch "$BATCH" --yes
```

脚本执行顺序：
1. 获取更新锁与部署锁，暂停 DSH 新回合接纳（`.maintenance`）。
2. 停止应用容器、认证容器（存在时）与 Magpie 容器（存在时）。
3. 恢复 `workspace`、`profiles` 卷；DSH 部署恢复 DSH 卷或各账号卷；存在 `auth-data.tgz` 时恢复认证 SQLite。
4. 按 `config/paths.json` 恢复部署配置（`.env`、认证配置、nginx 配置、证书等）；存在 `magpie.tgz` 时恢复 Magpie 目录。
5. 启动应用容器，停止 API/computer 服务，等待 PostgreSQL 就绪，用 `pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error` 恢复数据库。
6. 启动 API/computer、认证容器与 Magpie，等待 `/health`（含数据库检查）返回 200；DSH 部署执行 `dsh_readiness`。
7. 释放维护标记并输出完成信息。

可选参数：
- `--skip-auth`：保留现有认证数据（例如备份来自无 auth 的单用户部署，但目标已启用网关）。
- `--no-start`：恢复数据与配置后不启动服务，便于人工检查；之后手动启动容器并清理维护标记。

### 3.3 恢复后验证

```sh
# 应用健康（readiness，含数据库）
curl -fsS http://127.0.0.1:3001/health
curl -fsS http://127.0.0.1:3001/api/version

# 管理员聚合健康（网关模式带 Local-Caller）
sudo bash /opt/chisabot-updater/post-deploy-smoke.sh

# 备份状态与维护标记
sudo bash /opt/chisabot-updater/complete-backup.sh --status
sudo bash scripts/ops/maintenance.sh status
```

登录 Web/桌面端，确认 Bot 列表、会话历史、模型密钥、定时任务与文件可用。若恢复后需要回退到恢复前的数据，只能使用恢复前另行保留的备份批次再次执行恢复。

### 3.4 恢复失败处理

- 脚本失败时会保留维护标记并停止服务，避免半恢复状态对外提供服务。
- 根据错误修复原因（磁盘空间、权限、数据库连接、归档损坏）后重新执行恢复；或使用 `sudo bash scripts/ops/maintenance.sh clear --yes` 清除维护标记后再排查。
- 若数据库恢复失败，不要直接启动 API；先确认 `pg_restore` 错误与目标库状态。

## 4. 单用户部署与网关部署差异

| 场景 | 备份 | 恢复 |
| --- | --- | --- |
| 标准单用户（无 `chisabot-web-auth`） | 跳过 auth 容器与 `auth-data.tgz`；其余完整 | 跳过 auth 恢复；`auth-data.tgz` 不存在时保留现有认证数据 |
| 带公网网关 | 停止 auth 后归档 `auth-data`，并归档网关/认证配置 | 恢复 `auth-data` 与配置；启动 auth 并等待健康 |
| DSH 单账号 | 暂停接纳、排空、归档 DSH 卷与数据库 | 恢复 DSH 卷与数据库，校验 `dsh_readiness` |
| DSH 多账号 | 归档各账号卷与 `accounts.json` | 按 `accounts.json` 恢复各账号卷 |
| Magpie | 归档 `$MAGPIE_DIR`（compose、配置、数据） | 停止/恢复 Magpie 容器并还原目录 |

## 5. 恢复演练与发布清单

- 每季度至少执行一次隔离演练：`sudo bash scripts/ops/rehearse-restore.sh "$BATCH"`（只读挂载批次、隔离网络、不挂载线上卷，验证归档与数据库恢复）。
- 每次发布前确认最近一次全量备份 `--status` 为 `ready`；涉及 DSH 读取器提升的版本，发布前必须完成一次全量备份并阅读 `docs/ops/slo-status-page.md` 中的回滚说明。
- 演练结果（日期、批次、耗时、结果、发现的问题）记录在运维日志中；连续两次演练失败应视为发布阻塞项。

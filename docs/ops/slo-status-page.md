# SLO、状态页与事故沟通模板

## 1. 服务目标（自托管单机参考值）

| 指标 | 目标 | 测量方式 |
| --- | --- | --- |
| 可用性（月度） | 99.5%（计划维护除外） | `/health` readiness 探测 + 网关 5xx 比例 |
| 回合首响应延迟 P95 | < 5 秒（取决于模型供应商） | 应用日志/模型观测；供应商延迟单独统计 |
| 错误率 | 5xx < 1% | `chisabot_http_errors_total` / `chisabot_http_requests_total` |
| 备份 RPO | ≤ 24 小时 | `complete-backup.sh --status` 的 `ageHours` |
| 恢复 RTO | ≤ 2 小时 | 季度恢复演练记录 |
| 维护窗口 | 提前 24 小时公告；单次 ≤ 30 分钟 | 更新/回滚记录 |

> 模型供应商故障、客户网络与自托管主机资源不足不计入产品可用性，但应在状态页说明。

## 2. 告警分级

- **P1（立即处理）**：`/health` 503 持续 > 5 分钟；数据库不可用；备份连续 2 天失败或超过 48 小时未成功；磁盘使用率 ≥ 90%；维护标记超过 30 分钟未释放且无更新任务。
- **P2（工作时间处理）**：单次备份失败；证书剩余 < 14 天；5xx 比例 > 1% 持续 15 分钟；DSH 运行时不可用。
- **P3（计划处理）**：磁盘 ≥ 80%；更新器日志/备份保留接近上限；依赖安全公告。

## 3. 状态页模板

```markdown
## [进行中] ChisaBot 服务可用性下降
- 开始时间：2026-12-24 10:00 (UTC+8)
- 影响范围：Web/桌面端新回合、文件上传
- 当前状态：正在调查 / 已定位 / 修复中 / 监控中
- 说明：<一句话描述用户可见影响，不含内部地址与密钥>
- 下次更新：30 分钟内
```

恢复后：

```markdown
## [已恢复] ChisaBot 服务可用性下降
- 持续时间：10:00–10:25 (UTC+8)
- 根因：<简要根因>
- 修复措施：<已执行操作>
- 数据影响：<是否有数据丢失/延迟；备份与恢复点>
- 后续动作：<预防措施与负责人>
```

## 4. 维护公告模板

```markdown
【计划维护】ChisaBot 将于 2026-12-25 03:00–03:20 (UTC+8) 进行版本更新。
期间新回合会短暂暂停（503/维护提示），已开始的回合会等待排空；数据不会丢失。
如遇异常将自动回滚或从最近全量备份恢复（RPO ≤ 24h）。
```

## 5. 事故处理清单

1. 确认影响：`curl -fsS http://127.0.0.1:3001/health`、`/api/admin/health`、`systemctl status chisabot-updater chisabot-backup.timer`。
2. 收集支持包：`sudo bash scripts/ops/diagnose.sh /tmp`。
3. 检查维护标记：`sudo bash scripts/ops/maintenance.sh status`；确认无更新/备份在运行后可 `clear --yes`。
4. 检查磁盘与备份：`df -h`、`complete-backup.sh --status`。
5. 需要回滚：优先 `sudo sh scripts/ops/cutback.sh` 或更新器队列回滚；若会话读取器已提升导致旧镜像不兼容，按 `docs/ops/restore-runbook.md` 从全量备份恢复。
6. 恢复后验证登录、Bot、会话、密钥与定时任务，并在状态页发布恢复公告。

## 6. 季度恢复演练

每季度执行一次：

```sh
sudo bash scripts/ops/rehearse-restore.sh /opt/chisabot-backups/full/<最新批次>
```

记录：批次时间、演练耗时、结果、发现的问题与改进项。演练失败或超过 RTO 时，在下次发布前完成整改。

# 运维文档索引

- [生产恢复手册（备份 / 灾难恢复 / RPO-RTO）](restore-runbook.md)
- [可观测性、日志、指标与支持包](observability.md)
- [SLO、状态页与事故沟通模板](slo-status-page.md)

相关脚本：
- `deploy/updater/complete-backup.sh`：全量一致性备份（默认由 `chisabot-backup.timer` 每日执行）
- `scripts/ops/restore-backup.sh`：生产恢复
- `scripts/ops/maintenance.sh`：查看/清除 `.maintenance` 维护标记
- `scripts/ops/diagnose.sh`：生成脱敏支持包
- `scripts/ops/rehearse-restore.sh`：隔离恢复演练

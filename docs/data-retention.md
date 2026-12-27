# 数据保留与账号删除

本文说明 ChisaBot 的数据保留默认策略、可配置项，以及用户自助导出/删除账号的行为。法律文本见[隐私政策](legal/PRIVACY.md)与[数据处理协议](legal/DPA.md)。

## 1. 默认保留策略

| 数据 | 默认保留 | 配置项 |
| --- | --- | --- |
| 账号、机器人、会话、记忆、技能、定时任务、连接、设备 | 账号存续期间；删除账号时删除 | 无 |
| 审计日志（`audit_events`） | 默认 365 天（不随账号删除） | 管理后台「活动记录 → 审计保留策略」（1–3650 天或永久保留）；`AUDIT_RETENTION_DAYS`（≥1 的整数天数）覆盖默认值 |
| 本地运行事件（`chisabot_local_events`） | 14 天或每个会话最近 2 次运行 | `LOCAL_EVENT_RETENTION_DAYS`、`LOCAL_EVENT_RETENTION_KEEP_RUNS` |
| 聊天截图（`chisabot_chat_shots`） | 30 天或每用户最近 200 张 | 代码内策略 |
| 原始用量事件（`chisabot_usage_events`） | 90 天 | `USAGE_EVENT_RETENTION_DAYS`（`0`/`off` 关闭） |
| 已终态会话执行产物（commands / dsh_runs / tool_operations / interactions） | 30 天 | `CONVERSATION_ARTIFACT_RETENTION_DAYS`（`0`/`off` 关闭） |
| 聊天文件与已发送附件 | 90 天 | `CHAT_FILE_RETENTION_DAYS`（`0`/`off` 关闭） |
| DSH 会话目录 | 30 天 | `DSH_SESSION_RETENTION_DAYS`（`0`/`off` 关闭） |
| 备份 | 按部署备份轮换周期 | 部署配置 |
| 服务日志 | 按运维策略 | 部署配置 |

审计日志用于安全审计、合规与事故调查，因此账号删除不会删除审计行；审计行中的 `actor_user_id` 保留为不可逆标识，不包含密码或密钥。审计保留期优先级：管理后台设置 > 环境变量 `AUDIT_RETENTION_DAYS` > 默认 365 天；管理员可在管理后台显式改为永久保留。

## 2. 用户自助导出

入口：**设置 → 账号与数据 → 导出我的数据**，或 `GET /api/me/export`。

- 输出 JSON，包含个人资料、机器人、会话、记忆、技能、定时任务、用量、连接元数据与相关子表。
- 密钥、令牌、密码与加密字段以 `[redacted]` 标记，不包含明文。
- 二进制文件内容（附件、截图、页面资源等）不包含在 JSON 中，仅保留元数据。
- 导出操作写入审计事件 `account.data_exported`。

## 3. 用户自助删除

入口：**设置 → 账号与数据 → 删除账号**，或 `POST /api/me/delete`，请求体：

```json
{ "confirm": "DELETE", "email": "当前账号邮箱" }
```

删除行为：

1. 校验 `confirm` 为 `DELETE` 且邮箱与当前账号一致；
2. 删除用户拥有的机器人、会话、记忆、技能、定时任务、连接、凭据、设备、附件、页面、工作流、配额与偏好等个人数据；
3. 删除账号行与会话，用户无法再登录；
4. 保留审计日志，并写入 `account.deleted` 事件（包含删除计数与保留的审计行数）；
5. 共享资源（如其他用户仍在使用的频道、共享凭据）可能保留，避免影响其他用户。

删除在数据库事务中执行；对可能不存在的运行时表使用保存点跳过。删除后建议用户确认无法登录，并在需要时联系管理员检查共享资源。

## 4. 管理员与部署者操作

- 管理员可在账号管理中撤销访问（deny list + 删除会话）；撤销不会删除数据，需配合用户自助删除或运维清理。
- 管理员可在账号菜单中导出成员数据（只读，写入审计事件 `account.data_exported`）；为避免误删，管理后台不提供直接删除他人数据的按钮。
- 管理员可在「活动记录」页查看并修改审计保留策略；部署者也可通过 `AUDIT_RETENTION_DAYS` 设置默认保留天数，并定期轮换备份。
- 自托管部署的备份、日志与对象存储由部署者负责清理。

## 5. 相关文档

- [隐私政策](legal/PRIVACY.md)
- [数据处理协议](legal/DPA.md)
- [配置参考](configuration.md)
- [信任页](legal/TRUST.md)
- [子处理者清单](legal/SUBPROCESSORS.md)
- [事件响应与泄露通知](legal/INCIDENT_RESPONSE.md)
- [升级与迁移](upgrade.md)

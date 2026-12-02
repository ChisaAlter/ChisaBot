# 维护、备份与排错

[文档首页](README.md) · [部署说明](../deploy/README.zh-CN.md) · [模型配置](models.md) · [Magpie](magpie.md)

## 发布前与升级后

按部署说明备份数据库、DSH Session 持久目录、凭据加密密钥及必要配置，记录当前镜像版本。构建并验证自己的 ChisaBot 镜像，使用版本标签或镜像摘要固定发布。

至少验证以下实际流程：

1. 未登录访问受保护页面跳转登录；登录和退出都生效。
2. 管理页面可读取连接配置，但不返回原始 API Key。
3. 模型目录可以加载并刷新，BOT 设置与聊天选择器同步。
4. 两个 BOT 使用不同模型，互不覆盖。
5. 发送实际消息成功，回复持久保存。
6. 重启后覆盖值和会话仍可读取，恢复默认不会改动其他 BOT。

不需要为验收把所有用户 BOT 改成同一个模型。需要修改测试 BOT 时，记录原覆盖值，验证后恢复，保留已有对话与账户配置。

## 需要保存的数据

| 数据                       | 为什么要备份                                       |
| -------------------------- | -------------------------------------------------- |
| PostgreSQL                 | 对话、BOT 覆盖值、全局模型配置、加密凭据和审计     |
| `KEY_ENCRYPTION_KEY`       | 读取原加密凭据需要原密钥，替换后不能自动解密旧数据 |
| 网页登录服务数据与私有配置 | 用户登录和会话由相应认证组件管理                   |
| BOT 工作区与浏览器资料     | 文件与网页登录状态，不包含在数据库备份中           |
| Magpie 持久配置            | 供应商、账户、调用密钥和开放范围                   |
| 镜像版本与反向代理配置     | 可重复恢复或回滚至已验证版本                       |

这些内容存于自己的私有部署环境。Git 仓库保存代码、脱敏模板和说明，不保存密码、密钥、数据库导出、Cookie、浏览器配置文件或完整私人日志。

## 本地对话事件保留策略

`chisabot_local_events` 保存每轮对话的流式增量与工具事件；为避免事件表无限增长同时确保历史对话零退化，服务端默认启用「**时间窗口 + 最近运行双保护**」后台定时裁剪（`server/src/audit-retention.ts`，独立连接 + Session 级咨询锁 `pg_try_advisory_lock(4192005)` 防多实例重复清扫）：

- **双保护边界**：
  - 按时间：`LOCAL_EVENT_RETENTION_DAYS`（默认 `14` 天，整数 `>= 1`；设为 `0`、`off` 或 `false` 可显式关闭自动裁剪）。
  - 按对话最近运行：`LOCAL_EVENT_RETENTION_KEEP_RUNS`（默认 `2` 次，整数 `>= 1`），每个会话线程始终完整保留最近 `N` 次运行的全部中间事件，兜底重连回放（`connect()`）与后台耐久结果认领（`durable-outcome`）。
  - 永久保留生命周期行：所有 `RUN_STARTED`、`RUN_FINISHED`、`RUN_ERROR` 永不删除，保证「已停止」标记、`fallbackTurns`、`lastSentAt`、上下文用量读数、`truncateThread` 重发截断以及 `max(sequence)` 同步游标单调性不受影响。
- **零阻塞与 6 重空闲守卫**：借助非破坏性部分索引 `chisabot_local_events_prunable_created_idx` 分批定位候选会话，逐线程开启短事务并通过 `SELECT ... FOR UPDATE SKIP LOCKED` 避免阻塞前台聊天；若线程存在 `snapshot_sequence IS NULL`、活跃租约（`run_id IS NOT NULL`）、进行中的 `chisabot_local_runs` / `chisabot_dsh_runs` / `chisabot_conversation_commands` 或 `sequence > snapshot_sequence` 未快照崩溃 tail，均立即跳过。
- **CB-160 时间戳先具化不变量（对历史对话显示零影响）**：删除任何过期 `TEXT_MESSAGE_START` 等中间事件前，同一行锁事务会先检查 `chisabot_local_threads.messages` 中缺失 `metadata.createdAt` 的老消息，用与 `server/src/message-timestamps.ts` 同源的精确查询写回消息快照（查不到严格留空，绝不伪造），且**显式不修改 `chisabot_local_threads.updated_at`**，确保侧栏会话排序不变、历史聊天正文与消息时间 100% 保留。
- **超期任务中心轨迹边界**：任务中心后台执行轨迹（`task-center:%` 线程，`server/src/task-center/trace.ts`）直接聚合中间 `TOOL_CALL_*` 与 `TEXT_MESSAGE_CONTENT` 事件；超过 `LOCAL_EVENT_RETENTION_DAYS` 且不在该线程最近 `LOCAL_EVENT_RETENTION_KEEP_RUNS` 次运行内的旧任务轨迹将不再保留逐条流式中间事件（任务本身结果与生命周期行仍保留）。如需保留更长轨迹排查窗口，请调大 `LOCAL_EVENT_RETENTION_DAYS` 或设为 `0` 关闭裁剪。
- **关停与迁移回滚**：迁移 `0072_local_events_prunable_created_idx.sql` 仅创建单条非破坏性部分索引、不改任何表结构，可 100% 无损回滚：
  1. 在环境变量设置 `LOCAL_EVENT_RETENTION_DAYS=0`（或 `off` / `false`）并重启服务，立即停用事件裁剪；
  2. 如需一并回收索引，在 PostgreSQL 执行：

     ```sql
     DROP INDEX IF EXISTS "chisabot_local_events_prunable_created_idx";
     ```

## 模型问题排查

先区分失败发生在哪一层：

| 失败位置                | 优先检查                                                    |
| ----------------------- | ----------------------------------------------------------- |
| 打不开登录或应用        | 认证网关、应用健康、前端静态资源、浏览器错误                |
| 管理员无法读取/保存配置 | 登录角色、同源请求、数据库与凭据加密密钥                    |
| 模型列表无法加载        | 保存的协议/地址/密钥、服务端到网关网络、`/models` 权限      |
| 新模型无法保存          | BOT 所有者/管理员权限、BOT 是否本地执行、模型是否在当前目录 |
| 保存正常但对话失败      | 实际模型 ID、上游授权、额度、工具/协议支持与服务状态        |

模型测试连接发起真实的短推理请求，可能消耗上游额度。其结果与目录加载、配置保存分别独立。不要通过保存按钮成功来判断上游模型已经可用。

目录请求被限制为 15 秒。目录接口出错时，旧缓存不会被替换为空目录，但失败的刷新仍报告错误；已有 BOT 覆盖值不会被自动删除。恢复默认不需要目录成功。

应用显示的错误使用安全分类。排查上游详细原因时，在自己的受保护管理界面检查对应请求的时间、模型 ID、HTTP 状态和用量，分享日志前删去密钥、认证头、Cookie、私人地址和对话内容。

## 迁移模型连接

更换协议或 API 地址时，应填写新连接的密钥或关闭密钥鉴权，不会自动将旧服务密钥发送到新地址。保存后，刷新目录并逐个检查有覆盖值的 BOT。

已有覆盖值不会因连接变更被清除。在新网关中找不到原 ID 时，可选择当前目录中的对应完整 ID，或恢复部署默认。正在进行的、已经解析连接的运行继续使用本轮快照。

## 遥测与外部能力

自托管并不自动关闭所有外部访问。按环境设置 `SL_ENABLED=false`、`DO_NOT_TRACK=1`，按需关闭联网插件及生成界面能力。`CHISABOT_GENERATIVE_UI=false` 可关闭生成式卡片界面能力。

当模型本身来自第三方 API，其推理请求会离开服务器；如需本地推理，接入自己运行的兼容模型服务。参见 [能力边界](chisabot.md)。

## 验证代码

自动 [ChisaBot CI](../.github/workflows/chisabot.yml) 检查中文化规范、Web 构建、前后端与 DSH 类型/单测、数据库迁移集成测试、信任边界红线以及网页登录网关；客户端安装包构建与签名发布由 [Release 工作流](../.github/workflows/release.yml) 执行。

模型相关验证入口：

- [目录服务测试](../server/tests/model-catalog.test.ts)
- [模型 API 测试](../server/tests/model-selection-routes.test.ts)
- [BOT 模型数据库集成测试](../server/tests/agent-model-selection.integration.test.ts)
- [模型连接测试](../server/tests/model-settings.test.ts)
- [运行连接快照测试](../server/tests/model-connection-context.test.ts)
- [BOT 选择前端实现](../app/src/lib/model-selection/)

数据库集成测试需要按项目测试约定提供独立测试数据库，避免对生产数据库执行测试。测试与构建通过只能覆盖对应检查，仍需要部署后的登录、真实推理和重启验收。

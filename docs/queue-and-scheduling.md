# 队列与调度的职责边界

四套会「自己跑起来」的持久化机制各管一件事，共享同一套底层原语，互相不重复造队列。

## 唯一通用队列原语：`work_items`

[server/src/work/queue.ts](../server/src/work/queue.ts) 是**唯一**的通用持久任务队列：`insert on conflict do nothing` 按 `(kind, key)` 幂等，`select … for update skip locked` 领取，租约用数据库时钟（`now() + lease`）续期/过期，`finish` 保留行做去重碰撞，`purge` 有保留窗口。

委托它的调用方：机器人交接 `bot.handoff`、延时唤醒 `bot.wakeup`、机器人提问、群聊回合、频道摘要、责任引擎、部分审批动作。新增一种「以后某刻要做、只能做一次」的工作就加一个 `kind`，不再写新表或新租约。

## 四套机制的分工

| 机制 | 表 | 定位 | 为什么不是 `work_items` |
| --- | --- | --- | --- |
| `work_items` | `work_items` | 通用一次性持久任务 + 租约 | 就是底座本身 |
| 定时任务 `schedules/` | `chisabot_schedules` + `chisabot_schedule_runs` | 用户可见的 cron/一次性提醒，用「下一次到点时间」做幂等 | 每个任务是一个长期定义、可编辑/暂停/跳过一次；触发语义是 `next_run_at` 比较交换（CAS），不是一次性 job |
| 任务中心 `task-center/` | `chisabot_task_center_*` | 用户可见的任务状态机（inbox → planning → running → 审批 → done），有依赖、计划、父子、版本 | 租约领取的是任务状态转换（`queued → planning/running`），恢复要先回滚到 `queued` 再重跑；把状态机拆到 `work_items` 会丢依赖/计划/审批语义 |
| 工作流 `workflows/` | `workflows` + `workflow_runs` | 用户定义的多步编排，跑的是长时步骤与审批关卡 | `claimRun` 是 `queued → running` 的运行编排占位，心跳刷新 `updated_at`；它的本质是流程引擎而不是队列 |

### 不变的边界

- **定时任务**的扫描循环用 [server/src/work/loop.ts](../server/src/work/loop.ts) 的 `repeatWithBackoff`（单飞 + 退避 + 唤醒合并），不自己 `setInterval`；幂等仍由 `next_run_at` 比较交换 + 运行记录保证。
- **任务中心**的领取/恢复同样用 `repeatWithBackoff`；其租约列（`lease_owner` / `lease_expires_at`）和状态机耦合，保持自管，但租约时间一律取数据库时钟。
- **工作流**的 `claimRun` 与心跳是运行级占位，恢复只处理心跳过期的运行。
- **跨机制读取只走对方服务的公开接口**：任务中心的 `tasks` 信息源不直读 `chisabot_schedules`，而是调用 [server/src/schedules/service.ts](../server/src/schedules/service.ts) 的只读查询 `listScheduleAnomalies`（仍只返回 `active`/`paused` 且 `last_status` 为 `failed`/`waiting` 的任务，按 `updated_at DESC` 排序，默认上限 100）。表结构、状态过滤与排序由 `schedules/` 单点维护，任务中心只消费返回字段。
- 所有「数据库时间」都以 SQL 里的 `now()` 为准，不在应用进程用 `Date.now()` 算租约。

## 主动行为额度：一本账

[shared/task-center-proactive.ts](../shared/task-center-proactive.ts) 的 `TaskProactiveBudgetPolicy` 是**唯一**的主动行为额度定义：任务中心的 `triage`（研判调用次数 / token）与 `surface`（每日推入收件箱数），以及机器人延时唤醒的 `maxWakeUpsPerDay` / `maxWakeUpsPending`。

- 账本实现：[server/src/task-center/proactive-budget.ts](../server/src/task-center/proactive-budget.ts)（`createProactiveBudgetLedger`）。
- 任务中心的 `getBudgetStatus` 是统一视图：同时给出 surface/triage 的今日用量与唤醒的 `pending`/`today`、剩余额度。
- 唤醒的用量**不另开表**：账本就是 `work_items` 里 `kind = 'bot.wakeup'` 的行，`pending` 未结束、`today` 今日创建（Asia/Shanghai 日界，与 surface/triage 同一个「今天」）。排一行与判定在同一事务里持 `(owner, agent)` advisory 锁完成，并发不会双双超上限。
- 默认值保持升级前行为：每日 20、待触发 5；既有 `work_items` 行形状不变，无需迁移或回填。

/**
 * 主动行为额度的单一账本。
 *
 * 两类会「自己找上用户」的行为共用这一本：任务中心的 surface / triage（表
 * chisabot_task_center_budget_usage + policy），与机器人延时唤醒（账本就是 work_items 行）。
 * 以前两边各写各的上限、互不可见：任务中心的每日配额用完了，机器人照样还能排 20 个唤醒；
 * 反过来也一样。现在 policy 一份（含 maxWakeUpsPerDay / maxWakeUpsPending）、一个视图
 * （getBudgetStatus）同时回答「今天还能主动几次」。
 *
 * 唤醒的用量不另开表：work_items 行本身就是在跑/待触发的记录，实时 count 出来永远与队列
 * 一致，没有两张表对不上的窗口。
 */
import {
  buildBudgetStatus,
  DEFAULT_PROACTIVE_BUDGET_POLICY,
  evaluateProactiveBudget,
  evaluateWakeUpBudget,
  type ProactiveBudgetBlockReason,
  proactiveBudgetPolicyPatchSchema,
  proactiveBudgetPolicySchema,
  proactiveDayKey,
  type TaskProactiveBudgetPolicy,
  type TaskProactiveBudgetPolicyPatch,
  type TaskProactiveBudgetStatus,
  type TaskProactiveBudgetUsage,
  type TaskWakeUpBudgetUsage,
} from "../../../shared/task-center-proactive";
import type { Database } from "../db/client";

type Sql = Pick<Database["$client"], "unsafe">;

export type BudgetPolicyRow = {
  owner_user_id: string;
  policy: TaskProactiveBudgetPolicy | string;
  updated_at: Date | string;
};

export type BudgetUsageRow = {
  owner_user_id: string;
  day_key: string;
  triage_calls: number;
  tokens_used: number;
  surfaced_count: number;
  silent_drops: number;
  suppressed_hits: number;
};

const json = <T>(value: T | string): T =>
  typeof value === "string" ? JSON.parse(value) : value;

function usageView(
  dayKey: string,
  row: BudgetUsageRow | undefined,
): TaskProactiveBudgetUsage {
  return {
    dayKey,
    triageCalls: Number(row?.triage_calls ?? 0),
    tokensUsed: Number(row?.tokens_used ?? 0),
    surfacedCount: Number(row?.surfaced_count ?? 0),
    silentDrops: Number(row?.silent_drops ?? 0),
    suppressedHits: Number(row?.suppressed_hits ?? 0),
  };
}

export function createProactiveBudgetLedger(
  database: Database,
  options: { now?: () => Date } = {},
) {
  const sql = database.$client;
  const now = options.now ?? (() => new Date());

  async function getBudgetPolicy(
    owner: string,
    tx: Sql = sql,
  ): Promise<TaskProactiveBudgetPolicy> {
    try {
      const [row] = await tx.unsafe<BudgetPolicyRow[]>(
        "SELECT * FROM chisabot_task_center_budget_policies WHERE owner_user_id=$1",
        [owner],
      );
      if (!row) return { ...DEFAULT_PROACTIVE_BUDGET_POLICY };
      const parsed = proactiveBudgetPolicySchema.safeParse(json(row.policy));
      return parsed.success
        ? parsed.data
        : { ...DEFAULT_PROACTIVE_BUDGET_POLICY };
    } catch (error) {
      /*
       * 机器人唤醒的调度可能早于任务中心建表（本来就是错序的启动路径，或一个只开唤醒的部署）。
       * 表不在时用默认额度，而不是让一条 follow-up 因为「看不到一张空表」被拒掉。
       */
      const message = error instanceof Error ? error.message : String(error);
      if (/relation .*chisabot_task_center_budget_policies.*does not exist/i.test(message)) {
        return { ...DEFAULT_PROACTIVE_BUDGET_POLICY };
      }
      throw error;
    }
  }

  async function getTodayUsage(
    owner: string,
    tx: Sql = sql,
  ): Promise<TaskProactiveBudgetUsage> {
    const dayKey = proactiveDayKey(now());
    const [row] = await tx.unsafe<BudgetUsageRow[]>(
      "SELECT * FROM chisabot_task_center_budget_usage WHERE owner_user_id=$1 AND day_key=$2",
      [owner, dayKey],
    );
    return usageView(dayKey, row);
  }

  async function countWakeUps(
    owner: string,
    agentId: string,
    tx: Sql = sql,
  ): Promise<TaskWakeUpBudgetUsage> {
    const dayKey = proactiveDayKey(now());
    const [row] = await tx.unsafe<{ pending: number; today: number }[]>(
      `SELECT
         count(*) FILTER (WHERE finished_at IS NULL)::int AS pending,
         count(*) FILTER (
           WHERE to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = $3
         )::int AS today
       FROM work_items
       WHERE kind = 'bot.wakeup'
         AND payload->>'ownerUserId' = $1
         AND payload->>'agentId' = $2`,
      [owner, agentId, dayKey],
    );
    return {
      pending: Number(row?.pending ?? 0),
      today: Number(row?.today ?? 0),
    };
  }

  async function getBudgetStatus(
    owner: string,
  ): Promise<TaskProactiveBudgetStatus> {
    const [policy, usage] = await Promise.all([
      getBudgetPolicy(owner),
      getTodayUsage(owner),
    ]);
    /*
     * 唤醒用量按 (owner, agent) 计，预算视图是人的总览：这里聚合这个人所有机器人的唤醒，
     * 让 surface/triage/wake-up 三类的今天在同一屏可见。逐机器人的精确额度判定在
     * reserveWakeUpBudget 里按 (owner, agent) 做。
     */
    const dayKey = proactiveDayKey(now());
    const [totals] = await sql.unsafe<{ pending: number; today: number }[]>(
      `SELECT
         count(*) FILTER (WHERE finished_at IS NULL)::int AS pending,
         count(*) FILTER (
           WHERE to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') = $2
         )::int AS today
       FROM work_items
       WHERE kind = 'bot.wakeup' AND payload->>'ownerUserId' = $1`,
      [owner, dayKey],
    );
    return buildBudgetStatus(policy, usage, {
      pending: Number(totals?.pending ?? 0),
      today: Number(totals?.today ?? 0),
    });
  }

  async function setBudgetPolicy(
    owner: string,
    rawPatch: TaskProactiveBudgetPolicyPatch,
  ): Promise<TaskProactiveBudgetStatus> {
    const patch = proactiveBudgetPolicyPatchSchema.parse(rawPatch);
    await sql.begin(async (tx) => {
      await tx.unsafe(
        "INSERT INTO chisabot_task_center_budget_policies(owner_user_id,policy,updated_at) VALUES($1,$2::text::jsonb,now()) ON CONFLICT (owner_user_id) DO NOTHING",
        [owner, JSON.stringify(DEFAULT_PROACTIVE_BUDGET_POLICY)],
      );
      const [row] = await tx.unsafe<BudgetPolicyRow[]>(
        "SELECT * FROM chisabot_task_center_budget_policies WHERE owner_user_id=$1 FOR UPDATE",
        [owner],
      );
      const parsed = row
        ? proactiveBudgetPolicySchema.safeParse(json(row.policy))
        : null;
      const current = parsed?.success
        ? parsed.data
        : { ...DEFAULT_PROACTIVE_BUDGET_POLICY };
      const next = proactiveBudgetPolicySchema.parse({ ...current, ...patch });
      await tx.unsafe(
        `INSERT INTO chisabot_task_center_budget_policies(owner_user_id,policy,updated_at)
         VALUES($1,$2::text::jsonb,now())
         ON CONFLICT (owner_user_id) DO UPDATE SET
           policy=EXCLUDED.policy,
           updated_at=now()
         RETURNING *`,
        [owner, JSON.stringify(next)],
      );
      return next;
    });
    return getBudgetStatus(owner);
  }

  /**
   * 排一个延时唤醒前的额度判定与占位：在同一事务里持 (owner, agent) 的 advisory 锁、
   * 数出 pending/today、判定、写行。调用方把 INSERT work_items 放进传入的 callback，
   * 额度与入队成为同一个原子步骤——并发 schedule 不会出现各自拿着锁前计数双双超上限。
   */
  async function reserveWakeUpBudget<T>(
    owner: string,
    agentId: string,
    insertWithinTx: (tx: Sql) => Promise<T>,
  ): Promise<
    | { allowed: true; record: T }
    | { allowed: false; reason: ProactiveBudgetBlockReason }
  > {
    return sql.begin(async (tx) => {
      await tx.unsafe("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `bot.wakeup:${owner}:${agentId}`,
      ]);
      const policy = await getBudgetPolicy(owner, tx);
      const usage = await countWakeUps(owner, agentId, tx);
      const check = evaluateWakeUpBudget(policy, usage);
      if (!check.allowed) return { allowed: false, reason: check.reason };
      const record = await insertWithinTx(tx);
      return { allowed: true, record };
    });
  }

  return {
    getBudgetPolicy,
    getTodayUsage,
    countWakeUps,
    getBudgetStatus,
    setBudgetPolicy,
    reserveWakeUpBudget,
    evaluateProactiveBudget,
  };
}

export type ProactiveBudgetLedger = ReturnType<
  typeof createProactiveBudgetLedger
>;

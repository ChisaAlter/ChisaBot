import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import {
  DEFAULT_LANE_PRIORITY,
  TASK_HORIZON_LABELS,
} from "../../../shared/task-board-core";
import {
  deriveTaskSuppressionTarget,
  normalizeTopicKey,
  type ProactiveBudgetBlockReason,
  type TaskDismissInput,
  type TaskSuppression,
  type TaskTriageOutcome,
  type TaskWatchItem,
  type TaskWatchItemResolveInput,
  taskDismissInputSchema,
  taskWatchItemResolveSchema,
} from "../../../shared/task-center-proactive";
import {
  contextInputSchema,
  type DecisionListPage,
  needsTaskApproval,
  sourceInputSchema,
  TASK_CATEGORIES,
  TASK_LIST_STATUSES,
  TASK_STATUSES,
  type TaskCapability,
  type TaskCenterDecision,
  type TaskCenterEvent,
  type TaskCenterSnapshot,
  type TaskCenterSource,
  type TaskCenterTask,
  type TaskContext,
  type TaskDiscovery,
  type TaskExecutionContext,
  type TaskExecutionResult,
  type TaskHorizonLane,
  type TaskInput,
  type TaskLevel,
  type TaskListFilter,
  type TaskListPage,
  type TaskPlan,
  type TaskRisk,
  type TaskSourceInput,
  type TaskStatus,
  taskInputSchema,
  validateTaskPlan,
} from "../../../shared/task-center";
import type { AppVariables } from "../auth/guards";
import {
  CAPACITY_WAIT_MESSAGE,
  executionDeadline,
  withCapacityFeedback,
} from "../conversations/capacity";
import { conversationAdmissionClosedAsync } from "../conversations/maintenance";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { BackgroundTurnNeedsReview } from "../turns/durable-outcome";
import { assertTaskEvidence, TaskResultNeedsReview } from "./outcome";
import type { TaskCenterProactiveGate } from "./proactive-gate";
import { createTaskCenterRoutes } from "./routes";

export class TaskCenterError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "TaskCenterError";
  }
}
class SurfaceBudgetAbort extends Error {
  constructor(readonly reason: ProactiveBudgetBlockReason) {
    super(reason);
  }
}
export type TaskCenterOptions = {
  collect: (
    ownerUserId: string,
    source: TaskCenterSource,
  ) => Promise<TaskDiscovery[]>;
  execute: (
    task: TaskCenterTask,
    context: TaskExecutionContext,
  ) => Promise<TaskExecutionResult>;
  plan?: (
    task: TaskCenterTask,
    context: TaskContext,
    signal: AbortSignal,
  ) => Promise<TaskPlan>;
  notify?: (ownerUserId: string, decision: TaskCenterDecision) => Promise<void>;
  /** 任务到达终态后写入既有可纠正的记忆；记账失败不影响任务结果。 */
  learn?: (
    ownerUserId: string,
    task: TaskCenterTask,
    outcome: { status: "succeeded" | "failed"; detail: string },
  ) => Promise<void>;
  /** 任务到达终态后的外部协同回调（如本地 Markdown 看板自动完成回写）；异常不影响任务结果。 */
  onSettled?: (
    ownerUserId: string,
    task: TaskCenterTask,
    outcome: { status: "succeeded" | "failed"; detail: string },
  ) => Promise<void>;
  capabilities?: (ownerUserId: string) => Promise<TaskCapability[]>;
  botAvailable?: (ownerUserId: string, agentId: string) => Promise<boolean>;
  concurrency?: number;
  globalConcurrency?: number;
  /** True resumes the same persisted execution attempt instead of creating another one. */
  hasDurableExecution?: (task: TaskCenterTask) => Promise<boolean>;
  /** 可选自定义退避阶梯（毫秒），默认 [5000, 15000, 30000]。 */
  sweepDelaysMs?: readonly number[];
  /** 可选自定义 recover 最小间隔（毫秒），默认 30000。 */
  recoverIntervalMs?: number;
  /** 沉默权、反馈屏蔽与每日主动预算门。 */
  proactiveGate?: TaskCenterProactiveGate;
  /** 只读机会研判：返回 surface / watch / silent_drop 及本次消耗 token。 */
  triage?: (
    ownerUserId: string,
    source: TaskCenterSource,
    discovery: TaskDiscovery,
    context: TaskContext,
  ) => Promise<{ verdict: TaskTriageOutcome; tokensUsed?: number }>;
};
type Sql = Pick<Database["$client"], "unsafe">;
type TaskPayload = Pick<
  TaskCenterTask,
  | "title"
  | "description"
  | "agentId"
  | "category"
  | "level"
  | "assessment"
  | "risk"
  | "executor"
  | "workspace"
  | "maxAttempts"
  | "timeoutSeconds"
  | "lane"
  | "completion"
>;
type SourcePayload = Pick<
  TaskCenterSource,
  | "kind"
  | "label"
  | "intervalMinutes"
  | "autoStart"
  | "agentId"
  | "executor"
  | "workspace"
>;
type TaskRow = {
  id: string;
  owner_user_id: string;
  payload: TaskPayload | string;
  status: TaskStatus;
  parent_id: string | null;
  source_id: string | null;
  source_ref: string | null;
  source_url: string | null;
  dependencies: string[];
  priority: number;
  attempts: number;
  plan_prepared: boolean;
  summary: string | null;
  artifacts: TaskCenterTask["artifacts"] | string;
  usage: TaskCenterTask["usage"] | string;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  next_attempt_at: Date | string;
  lease_expires_at: Date | string | null;
  version: number;
};
type SourceRow = {
  id: string;
  owner_user_id: string;
  payload: SourcePayload | string;
  config: TaskCenterSource["config"] | string;
  enabled: boolean;
  next_run_at: Date | string;
  last_run_at: Date | string | null;
  last_status: TaskCenterSource["lastStatus"];
  last_error: string | null;
  failures: number;
  created_at: Date | string;
  updated_at: Date | string;
};
type DecisionRow = {
  id: string;
  task_id: string;
  owner_user_id: string;
  task_version: number;
  summary: string;
  proposed_action: TaskCenterDecision["proposedAction"] | string;
  status: TaskCenterDecision["status"];
  created_at: Date | string;
  decided_at: Date | string | null;
  notification_error: string | null;
};
type EventRow = {
  id: string;
  task_id: string;
  type: string;
  message: string;
  data: Record<string, unknown> | string;
  created_at: Date | string;
};
type ContextRow = {
  content: Record<string, unknown> | string;
  updated_at: Date | string;
  learned: string;
  learned_at: Date | string | null;
};
const iso = (value: Date | string | null) =>
  value ? new Date(value).toISOString() : null;
const isoReq = (value: Date | string) => new Date(value).toISOString();
const json = <T>(value: T | string): T =>
  typeof value === "string" ? JSON.parse(value) : value;
const budgetBlockedMessage = (reason: ProactiveBudgetBlockReason): string => {
  if (reason === "triage_calls_exhausted") {
    return "今日机会研判次数已达上限，已跳过后台研判。";
  }
  if (reason === "tokens_exhausted") {
    return "今日主动研判 Token 预算已耗尽，已跳过后台研判。";
  }
  return "今日主动入箱条数已达上限，剩余候选项已暂缓入箱。";
};
const terminal = new Set<TaskStatus>(["succeeded", "failed", "cancelled"]);
const leaseSeconds = 90;
const eventLimit = 12000;

function taskView(row: TaskRow): TaskCenterTask {
  const payload = json(row.payload);
  return {
    ...payload,
    agentId: payload.agentId ?? null,
    workspace: payload.workspace ?? null,
    id: row.id,
    ownerUserId: row.owner_user_id,
    status: row.status,
    parentId: row.parent_id,
    sourceId: row.source_id,
    sourceRef: row.source_ref,
    sourceUrl: row.source_url,
    dependencies: row.dependencies,
    priority: row.priority,
    attempts: row.attempts,
    planPrepared: row.plan_prepared,
    summary: row.summary,
    artifacts: json(row.artifacts),
    usage: json(row.usage),
    error: row.error,
    createdAt: isoReq(row.created_at),
    updatedAt: isoReq(row.updated_at),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
    nextAttemptAt: isoReq(row.next_attempt_at),
    leaseExpiresAt: iso(row.lease_expires_at),
    version: row.version,
  };
}
function sourceView(row: SourceRow): TaskCenterSource {
  const payload = json(row.payload);
  return {
    ...payload,
    agentId: payload.agentId ?? null,
    workspace: payload.workspace ?? null,
    id: row.id,
    ownerUserId: row.owner_user_id,
    enabled: row.enabled,
    config: json(row.config),
    nextRunAt: isoReq(row.next_run_at),
    lastRunAt: iso(row.last_run_at),
    lastStatus: row.last_status,
    lastError: row.last_error,
    failures: row.failures,
    createdAt: isoReq(row.created_at),
    updatedAt: isoReq(row.updated_at),
  };
}
function decisionView(row: DecisionRow): TaskCenterDecision {
  return {
    id: row.id,
    taskId: row.task_id,
    ownerUserId: row.owner_user_id,
    taskVersion: row.task_version,
    summary: row.summary,
    proposedAction: json(row.proposed_action),
    status: row.status,
    createdAt: isoReq(row.created_at),
    decidedAt: iso(row.decided_at),
    notificationError: row.notification_error,
  };
}

/** One durable queue for discovery, execution and decisions, using the application's PostgreSQL. */
export function createTaskCenter(
  database: Database,
  options: TaskCenterOptions,
) {
  const sql = database.$client;
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 2));
  const globalConcurrency = Math.max(
    concurrency,
    Math.min(16, options.globalConcurrency ?? 4),
  );
  const instance = randomUUID();
  const controllers = new Map<string, AbortController>();
  const jobs = new Set<Promise<void>>();
  const sweepDelays =
    options.sweepDelaysMs && options.sweepDelaysMs.length > 0
      ? options.sweepDelaysMs
      : ([5_000, 15_000, 30_000] as const);
  const recoverIntervalMs = options.recoverIntervalMs ?? 30_000;
  let loop: { wake: () => void; stop: () => void } | undefined;
  let sweeping = false;
  let stopping = false;
  let lastRecoverAt = 0;
  let recoverNeeded = true;
  const wake = () => loop?.wake();

  async function ensure() {
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_tasks (
      id text PRIMARY KEY, owner_user_id text NOT NULL, payload jsonb NOT NULL,
      status text NOT NULL CHECK (status IN ('inbox','queued','planning','running','waiting_dependencies','waiting_approval','paused','succeeded','failed','cancelled')),
      parent_id text, source_id text, source_ref text, source_url text, dependencies text[] NOT NULL DEFAULT '{}',
      priority integer NOT NULL DEFAULT 50, attempts integer NOT NULL DEFAULT 0, plan_prepared boolean NOT NULL DEFAULT false,
      summary text, artifacts jsonb NOT NULL DEFAULT '[]', usage jsonb NOT NULL DEFAULT '{}', error text,
      version integer NOT NULL DEFAULT 1, lease_owner text, lease_expires_at timestamptz,
      next_attempt_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz
    )`);
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_due ON chisabot_task_center_tasks(status,next_attempt_at,priority)",
    );
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_owner ON chisabot_task_center_tasks(owner_user_id,created_at)",
    );
    await sql.unsafe(
      "CREATE UNIQUE INDEX IF NOT EXISTS chisabot_task_center_discovery ON chisabot_task_center_tasks(owner_user_id,source_id,source_ref) WHERE source_id IS NOT NULL AND source_ref IS NOT NULL",
    );
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_events (
      id text PRIMARY KEY, owner_user_id text NOT NULL, task_id text NOT NULL REFERENCES chisabot_task_center_tasks(id),
      type text NOT NULL, message text NOT NULL, data jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_event_task ON chisabot_task_center_events(owner_user_id,task_id,created_at)",
    );
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_decisions (
      id text PRIMARY KEY, owner_user_id text NOT NULL, task_id text NOT NULL REFERENCES chisabot_task_center_tasks(id),
      task_version integer NOT NULL, summary text NOT NULL, proposed_action jsonb NOT NULL,
      status text NOT NULL CHECK (status IN ('pending','approved','rejected','superseded')), notification_error text,
      created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz,
      UNIQUE(task_id,task_version)
    )`);
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_sources (
      id text PRIMARY KEY, owner_user_id text NOT NULL, payload jsonb NOT NULL, config jsonb NOT NULL DEFAULT '{}',
      enabled boolean NOT NULL DEFAULT true, next_run_at timestamptz NOT NULL DEFAULT now(), last_run_at timestamptz,
      last_status text NOT NULL DEFAULT 'idle', last_error text, failures integer NOT NULL DEFAULT 0,
      lease_owner text, lease_expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_sources_due ON chisabot_task_center_sources(next_run_at) WHERE enabled",
    );
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_sources_running ON chisabot_task_center_sources(lease_expires_at) WHERE last_status = 'running'",
    );
    await sql.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_task_center_tasks_lease ON chisabot_task_center_tasks(lease_expires_at) WHERE status IN ('planning','running')",
    );
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_task_center_context (
      owner_user_id text PRIMARY KEY, content jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(
      "ALTER TABLE chisabot_task_center_context ADD COLUMN IF NOT EXISTS learned text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS learned_at timestamptz",
    );
  }

  async function event(
    owner: string,
    taskId: string,
    type: string,
    message: string,
    data: Record<string, unknown> = {},
    tx: Sql = sql,
  ) {
    const encoded = JSON.stringify(data);
    await tx.unsafe(
      "INSERT INTO chisabot_task_center_events(id,owner_user_id,task_id,type,message,data) VALUES($1,$2,$3,$4,$5,$6::text::jsonb)",
      [
        randomUUID(),
        owner,
        taskId,
        type.slice(0, 100),
        message.slice(0, eventLimit),
        encoded.length <= eventLimit
          ? encoded
          : JSON.stringify({ truncated: true }),
      ],
    );
  }
  async function getTask(
    owner: string,
    id: string,
  ): Promise<TaskCenterTask | null> {
    const [row] = await sql.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2",
      [owner, id],
    );
    return row ? taskView(row) : null;
  }
  async function mustTask(owner: string, id: string) {
    const task = await getTask(owner, id);
    if (!task) throw new TaskCenterError("找不到这个任务。", 404);
    return task;
  }
  async function listTasks(
    owner: string,
    options: {
      statuses?: readonly TaskStatus[];
      limit?: number;
      parentId?: string;
    } = {},
  ): Promise<TaskCenterTask[]> {
    return (
      await sql.unsafe<TaskRow[]>(
        `SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1
         AND ($2::text IS NULL OR status=ANY(string_to_array($2, ',')))
         AND ($3::text IS NULL OR parent_id=$3)
         ORDER BY created_at DESC,id DESC LIMIT $4`,
        [
          owner,
          options.statuses?.join(",") ?? null,
          options.parentId ?? null,
          options.limit ?? 500,
        ],
      )
    ).map(taskView);
  }
  async function taskPage(
    owner: string,
    filter: TaskListFilter = {},
  ): Promise<TaskListPage> {
    const offset = filter.offset ?? 0;
    const limit = filter.limit ?? 50;
    const values = [
      owner,
      filter.view ? TASK_LIST_STATUSES[filter.view].join(",") : null,
      filter.category ?? null,
      filter.search?.trim() ?? "",
    ];
    const where = `owner_user_id=$1
      AND ($2::text IS NULL OR status=ANY(string_to_array($2, ',')))
      AND ($3::text IS NULL OR payload->>'category'=$3)
      AND ($4='' OR strpos(lower(concat_ws(E'\\n',payload->>'title',payload->>'description',summary)),lower($4))>0)`;
    const [rows, [count]] = await Promise.all([
      sql.unsafe<TaskRow[]>(
        `SELECT * FROM chisabot_task_center_tasks WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT $5 OFFSET $6`,
        [...values, limit, offset],
      ),
      sql.unsafe<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM chisabot_task_center_tasks WHERE ${where}`,
        values,
      ),
    ]);
    const total = count?.count ?? 0;
    return {
      tasks: rows.map(taskView),
      total,
      nextOffset: offset + rows.length < total ? offset + rows.length : null,
    };
  }
  async function taskEvents(
    owner: string,
    id: string,
  ): Promise<TaskCenterEvent[]> {
    await mustTask(owner, id);
    return (
      await sql.unsafe<EventRow[]>(
        "SELECT * FROM (SELECT * FROM chisabot_task_center_events WHERE owner_user_id=$1 AND task_id=$2 ORDER BY created_at DESC LIMIT 500) e ORDER BY created_at",
        [owner, id],
      )
    ).map((r) => ({
      id: r.id,
      taskId: r.task_id,
      type: r.type,
      message: r.message,
      data: json(r.data),
      createdAt: isoReq(r.created_at),
    }));
  }
  async function checkBot(owner: string, agentId?: string | null) {
    if (
      agentId &&
      options.botAvailable &&
      !(await options.botAvailable(owner, agentId))
    )
      throw new TaskCenterError("机器人不可用或不属于当前账号。", 403);
  }
  async function insertTask(
    tx: Sql,
    owner: string,
    input: TaskInput,
    extra: {
      id?: string;
      parentId?: string;
      sourceId?: string;
      sourceRef?: string;
      sourceUrl?: string;
      status?: TaskStatus;
    } = {},
  ) {
    const parsed = taskInputSchema.parse(input);
    const dependencies = [...new Set(parsed.dependencies)];
    if (dependencies.length) {
      const found = await tx.unsafe<{ id: string }[]>(
        "SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=ANY(string_to_array($2, chr(31)))",
        [owner, dependencies.join("\x1f")],
      );
      if (found.length !== dependencies.length)
        throw new TaskCenterError("依赖任务不存在或不属于当前账号。");
    }
    const { dependencies: _deps, priority, ...payload } = parsed;
    const id = extra.id ?? randomUUID();
    const rows = await tx.unsafe<TaskRow[]>(
      `INSERT INTO chisabot_task_center_tasks
      (id,owner_user_id,payload,status,parent_id,source_id,source_ref,source_url,dependencies,priority)
      VALUES($1,$2,$3::text::jsonb,$4,$5,$6,$7,$8,string_to_array($9, chr(31))::text[],$10)
      ON CONFLICT (owner_user_id,source_id,source_ref) WHERE source_id IS NOT NULL AND source_ref IS NOT NULL DO NOTHING RETURNING *`,
      [
        id,
        owner,
        JSON.stringify({
          ...payload,
          agentId: payload.agentId ?? null,
          workspace: payload.workspace ?? null,
        }),
        extra.status ?? "inbox",
        extra.parentId ?? null,
        extra.sourceId ?? null,
        extra.sourceRef ?? null,
        extra.sourceUrl ?? null,
        dependencies.join("\x1f"),
        priority,
      ],
    );
    if (!rows[0]) return null;
    await event(
      owner,
      id,
      "created",
      extra.sourceId ? "巡检发现任务，已进入 Inbox。" : "任务已进入 Inbox。",
      {},
      tx,
    );
    return taskView(rows[0]);
  }
  async function createTask(
    owner: string,
    input: TaskInput,
    extra: { sourceRef?: string; sourceUrl?: string } = {},
  ): Promise<TaskCenterTask> {
    await checkBot(owner, input.agentId);
    const task = await sql.begin((tx) => insertTask(tx, owner, input, extra));
    if (!task) throw new TaskCenterError("任务没有创建成功，请重试。");
    if (task.status === "queued") wake();
    return task;
  }
  async function listDecisions(
    owner: string,
    options: { pending?: boolean; limit?: number } = {},
  ): Promise<TaskCenterDecision[]> {
    return (
      await sql.unsafe<DecisionRow[]>(
        `SELECT * FROM chisabot_task_center_decisions WHERE owner_user_id=$1
         AND ($2::boolean IS NULL OR (status='pending')=$2)
         ORDER BY created_at DESC,id DESC LIMIT $3`,
        [owner, options.pending ?? null, options.limit ?? 300],
      )
    ).map(decisionView);
  }
  async function decisionPage(
    owner: string,
    filter: { pending?: boolean; offset?: number; limit?: number } = {},
  ): Promise<DecisionListPage> {
    const offset = filter.offset ?? 0;
    const limit = filter.limit ?? 50;
    const values = [owner, filter.pending ?? null];
    const where =
      "owner_user_id=$1 AND ($2::boolean IS NULL OR (status='pending')=$2)";
    const [rows, [count]] = await Promise.all([
      sql.unsafe<DecisionRow[]>(
        `SELECT * FROM chisabot_task_center_decisions WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4`,
        [...values, limit, offset],
      ),
      sql.unsafe<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM chisabot_task_center_decisions WHERE ${where}`,
        values,
      ),
    ]);
    const total = count?.count ?? 0;
    return {
      outbox: rows.map(decisionView),
      total,
      nextOffset: offset + rows.length < total ? offset + rows.length : null,
    };
  }
  async function approvedDecision(
    task: TaskCenterTask,
  ): Promise<TaskCenterDecision | null> {
    const [row] = await sql.unsafe<DecisionRow[]>(
      "SELECT * FROM chisabot_task_center_decisions WHERE owner_user_id=$1 AND task_id=$2 AND task_version=$3 AND status='approved'",
      [task.ownerUserId, task.id, task.version],
    );
    return row ? decisionView(row) : null;
  }
  async function requestApproval(
    tx: Sql,
    task: TaskCenterTask,
  ): Promise<TaskCenterDecision | null> {
    await tx.unsafe(
      "UPDATE chisabot_task_center_tasks SET status='waiting_approval',lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE owner_user_id=$1 AND id=$2",
      [task.ownerUserId, task.id],
    );
    const [row] = await tx.unsafe<DecisionRow[]>(
      `INSERT INTO chisabot_task_center_decisions(id,owner_user_id,task_id,task_version,summary,proposed_action,status)
      VALUES($1,$2,$3,$4,$5,$6::text::jsonb,'pending') ON CONFLICT(task_id,task_version) DO NOTHING RETURNING *`,
      [
        randomUUID(),
        task.ownerUserId,
        task.id,
        task.version,
        `${task.title}：此操作需要你确认。`,
        JSON.stringify({
          title: task.title,
          description: task.description,
          executor: task.executor,
          risk: task.risk,
        }),
      ],
    );
    if (row)
      await event(
        task.ownerUserId,
        task.id,
        "approval_requested",
        "已进入 Outbox，等待确认具体操作。",
        { decisionId: row.id },
        tx,
      );
    return row ? decisionView(row) : null;
  }
  async function notify(decision: TaskCenterDecision | null) {
    if (!decision || !options.notify) return;
    try {
      await options.notify(decision.ownerUserId, decision);
    } catch (error) {
      await sql.unsafe(
        "UPDATE chisabot_task_center_decisions SET notification_error=$2 WHERE id=$1 AND owner_user_id=$3",
        [
          decision.id,
          reasonWithoutStatement(error).slice(0, 1500),
          decision.ownerUserId,
        ],
      );
    }
  }
  async function controlTask(
    owner: string,
    id: string,
    action: "start" | "pause" | "resume" | "retry" | "cancel",
  ): Promise<TaskCenterTask> {
    const requested: TaskCenterDecision[] = [];
    await sql.begin(async (tx) => {
      const [row] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
        [owner, id],
      );
      if (!row) throw new TaskCenterError("找不到这个任务。", 404);
      let task = taskView(row);
      if (action === "cancel" || action === "pause") {
        if (terminal.has(task.status))
          throw new TaskCenterError("任务已经结束。", 409);
        await tx.unsafe(
          `WITH RECURSIVE descendants AS (
          SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2
          UNION ALL SELECT t.id FROM chisabot_task_center_tasks t JOIN descendants d ON t.parent_id=d.id WHERE t.owner_user_id=$1
        ) UPDATE chisabot_task_center_tasks SET status=$3, lease_owner=NULL,lease_expires_at=NULL,updated_at=now(),
          finished_at=CASE WHEN $3='cancelled' THEN now() ELSE finished_at END
          WHERE owner_user_id=$1 AND id IN (SELECT id FROM descendants) AND status NOT IN ('succeeded','failed','cancelled')`,
          [owner, id, action === "cancel" ? "cancelled" : "paused"],
        );
        if (action === "cancel")
          await tx.unsafe(
            "UPDATE chisabot_task_center_decisions SET status='superseded',decided_at=now() WHERE owner_user_id=$1 AND status='pending' AND task_id IN (SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND status='cancelled')",
            [owner],
          );
      } else {
        const allowed =
          action === "start"
            ? ["inbox"]
            : action === "retry"
              ? ["failed"]
              : ["paused"];
        if (!allowed.includes(task.status))
          throw new TaskCenterError("当前状态不能执行这个操作。", 409);
        if (action === "retry") {
          const [failure] = await tx.unsafe<
            {
              data: {
                verifyOnly?: boolean;
                attempt?: number;
                version?: number;
              };
            }[]
          >(
            "SELECT data FROM chisabot_task_center_events WHERE owner_user_id=$1 AND task_id=$2 AND type='failed' ORDER BY created_at DESC LIMIT 1",
            [owner, id],
          );
          const failedResult = failure ? json(failure.data) : null;
          const verifyOnly =
            failedResult?.verifyOnly === true &&
            failedResult.attempt === task.attempts &&
            failedResult.version === task.version;
          await tx.unsafe(
            "UPDATE chisabot_task_center_tasks SET version=version+$3,attempts=$4,error=NULL,finished_at=NULL WHERE owner_user_id=$1 AND id=$2",
            [
              owner,
              id,
              verifyOnly ? 0 : 1,
              verifyOnly ? Math.max(0, task.attempts - 1) : 0,
            ],
          );
          task = {
            ...task,
            version: task.version + (verifyOnly ? 0 : 1),
            attempts: verifyOnly ? Math.max(0, task.attempts - 1) : 0,
          };
        }
        // Resuming a parent resumes the children its pause stopped, or the parent would wait on them forever.
        const resumed =
          action === "resume"
            ? (
                await tx.unsafe<TaskRow[]>(
                  `WITH RECURSIVE descendants AS (
              SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2
              UNION ALL SELECT t.id FROM chisabot_task_center_tasks t JOIN descendants d ON t.parent_id=d.id WHERE t.owner_user_id=$1
            ) SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id IN (SELECT id FROM descendants) AND status='paused' FOR UPDATE`,
                  [owner, id],
                )
              ).map(taskView)
            : [task];
        for (const item of resumed) {
          const [approved] = await tx.unsafe(
            "SELECT id FROM chisabot_task_center_decisions WHERE owner_user_id=$1 AND task_id=$2 AND task_version=$3 AND status='approved'",
            [owner, item.id, item.version],
          );
          if (needsTaskApproval(item.risk) && !approved) {
            const decision = await requestApproval(tx, item);
            if (decision) requested.push(decision);
          } else
            await tx.unsafe(
              "UPDATE chisabot_task_center_tasks SET status=$3,next_attempt_at=now(),error=NULL,updated_at=now() WHERE owner_user_id=$1 AND id=$2",
              [
                owner,
                item.id,
                item.planPrepared && item.dependencies.length
                  ? "waiting_dependencies"
                  : "queued",
              ],
            );
        }
      }
      await event(
        owner,
        id,
        action,
        {
          start: "开始推进任务。",
          pause: "已暂停任务及未完成的子任务。",
          resume: "继续推进任务。",
          retry: "重新尝试任务。",
          cancel: "已取消任务及未完成的子任务。",
        }[action],
        {},
        tx,
      );
    });
    if (action === "pause" || action === "cancel") {
      for (const [taskId, controller] of controllers) {
        const current = await getTask(owner, taskId);
        if (
          current &&
          (current.status === "paused" || current.status === "cancelled")
        )
          controller.abort();
      }
    }
    await Promise.all(requested.map(notify));
    if (action === "start" || action === "resume" || action === "retry") {
      recoverNeeded = true;
      wake();
    }
    return mustTask(owner, id);
  }
  async function dismissTask(
    owner: string,
    id: string,
    rawInput: TaskDismissInput,
  ): Promise<{ task: TaskCenterTask; suppression: TaskSuppression | null }> {
    const input = taskDismissInputSchema.parse(rawInput);
    const result = await sql.begin(async (tx) => {
      const [row] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
        [owner, id],
      );
      if (!row) throw new TaskCenterError("找不到这个任务。", 404);
      const current = taskView(row);
      if (current.status === "succeeded" || current.status === "cancelled") {
        throw new TaskCenterError("任务已经结束。", 409);
      }
      await tx.unsafe(
        `WITH RECURSIVE descendants AS (
          SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2
          UNION ALL SELECT t.id FROM chisabot_task_center_tasks t JOIN descendants d ON t.parent_id=d.id WHERE t.owner_user_id=$1
        ) UPDATE chisabot_task_center_tasks SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL, updated_at=now(), finished_at=now()
        WHERE owner_user_id=$1 AND id IN (SELECT id FROM descendants) AND status NOT IN ('succeeded','cancelled')`,
        [owner, id],
      );
      await tx.unsafe(
        "UPDATE chisabot_task_center_decisions SET status='superseded',decided_at=now() WHERE owner_user_id=$1 AND status='pending' AND task_id IN (SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND status='cancelled')",
        [owner],
      );
      const [updatedRow] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2",
        [owner, id],
      );
      const target = deriveTaskSuppressionTarget(
        current,
        input,
        options.proactiveGate?.now(),
      );
      const suppression = options.proactiveGate
        ? await options.proactiveGate.upsertSuppression(owner, target, tx)
        : null;
      const message =
        input.action === "resolved"
          ? "已标记为已解决，后续不再重复提醒该事项。"
          : input.action === "snoozed"
            ? `已延后 ${input.snoozeDays ?? 7} 天并静音同类话题。`
            : "已屏蔽此类话题，后续巡检将自动跳过。";
      await event(
        owner,
        id,
        "dismissed",
        message,
        {
          action: input.action,
          scopeKind: target.scopeKind,
          scopeKey: target.scopeKey,
          ...(suppression ? { suppressionId: suppression.id } : {}),
        },
        tx,
      );
      return {
        task: updatedRow
          ? taskView(updatedRow)
          : { ...current, status: "cancelled" as const },
        suppression,
      };
    });
    for (const [taskId, controller] of controllers) {
      const current = await getTask(owner, taskId);
      if (current && current.status === "cancelled") {
        controller.abort();
      }
    }
    return result;
  }
  async function promoteWatchItem(
    owner: string,
    id: string,
  ): Promise<{ watchItem: TaskWatchItem; task: TaskCenterTask }> {
    const gate = options.proactiveGate;
    if (!gate) {
      throw new TaskCenterError("主动研判与静音规则尚未在此部署启用。", 404);
    }
    return sql.begin(async (tx) => {
      const current = await gate.lockWatchingItem(owner, id, tx);
      const colonIdx = current.topicKey.indexOf(":");
      const prefix = colonIdx > 0 ? current.topicKey.slice(0, colonIdx) : "";
      const category = (TASK_CATEGORIES as readonly string[]).includes(prefix)
        ? (prefix as TaskCenterTask["category"])
        : "other";
      const taskInput: TaskInput = {
        title: current.title,
        description: current.reason,
        category,
      };
      let task =
        current.sourceId && current.sourceRef
          ? await insertTask(tx, owner, taskInput, {
              sourceId: current.sourceId,
              sourceRef: current.sourceRef,
            })
          : null;
      if (!task) {
        task = await insertTask(tx, owner, taskInput);
      }
      if (!task) {
        throw new TaskCenterError("从关注项转入任务失败，请重试。", 409);
      }
      await event(
        owner,
        task.id,
        "watch_promoted",
        "已从暂缓观察关注项手动转入 Inbox。",
        {
          watchItemId: current.id,
          topicKey: current.topicKey,
        },
        tx,
      );
      const watchItem = await gate.markWatchItemPromoted(
        owner,
        current.id,
        task.id,
        tx,
      );
      return { watchItem, task };
    });
  }
  async function resolveWatchItem(
    owner: string,
    id: string,
    rawInput: TaskWatchItemResolveInput,
  ): Promise<{
    watchItem: TaskWatchItem;
    suppression: TaskSuppression | null;
  }> {
    const gate = options.proactiveGate;
    if (!gate) {
      throw new TaskCenterError("主动研判与静音规则尚未在此部署启用。", 404);
    }
    const input = taskWatchItemResolveSchema.parse(rawInput);
    return sql.begin((tx) => gate.resolveWatchItem(owner, id, input, tx));
  }
  async function setTaskPriority(
    owner: string,
    id: string,
    priority: number,
  ): Promise<TaskCenterTask> {
    const clamped = Math.max(0, Math.min(100, Math.round(priority)));
    const [row] = await sql.unsafe<TaskRow[]>(
      "UPDATE chisabot_task_center_tasks SET priority=$3 WHERE owner_user_id=$1 AND id=$2 RETURNING *",
      [owner, id, clamped],
    );
    if (!row) throw new TaskCenterError("找不到这个任务。", 404);
    return taskView(row);
  }
  async function scheduleTask(
    owner: string,
    id: string,
    patch: {
      lane?: TaskHorizonLane;
      priority?: number;
      start?: boolean;
      executor?: string;
      agentId?: string | null;
      workspace?: string | null;
      level?: TaskLevel;
      risk?: TaskRisk;
    },
  ): Promise<TaskCenterTask> {
    const updated = await sql.begin(async (tx) => {
      const [row] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
        [owner, id],
      );
      if (!row) throw new TaskCenterError("找不到这个任务。", 404);
      const currentPayload = json(row.payload);
      const nextLane = patch.lane ?? currentPayload.lane;
      const canPatchDispatch = row.status === "inbox";
      const nextPayload: TaskPayload = {
        ...currentPayload,
        ...(nextLane ? { lane: nextLane } : {}),
        ...(canPatchDispatch && patch.executor !== undefined
          ? { executor: patch.executor }
          : {}),
        ...(canPatchDispatch && patch.agentId !== undefined
          ? { agentId: patch.agentId }
          : {}),
        ...(canPatchDispatch && patch.workspace !== undefined
          ? { workspace: patch.workspace }
          : {}),
        ...(canPatchDispatch && patch.level !== undefined
          ? { level: patch.level }
          : {}),
        ...(canPatchDispatch && patch.risk !== undefined
          ? { risk: patch.risk }
          : {}),
      };
      const rawPriority =
        patch.priority ??
        (patch.lane !== undefined
          ? DEFAULT_LANE_PRIORITY[patch.lane]
          : row.priority);
      const nextPriority = Math.max(0, Math.min(100, Math.round(rawPriority)));
      const [nextRow] = await tx.unsafe<TaskRow[]>(
        "UPDATE chisabot_task_center_tasks SET payload=$3::text::jsonb,priority=$4,updated_at=now() WHERE owner_user_id=$1 AND id=$2 RETURNING *",
        [owner, id, JSON.stringify(nextPayload), nextPriority],
      );
      await event(
        owner,
        id,
        "scheduled",
        patch.lane
          ? `已调整到「${TASK_HORIZON_LABELS[patch.lane]}」泳道（优先级 ${nextPriority}）。`
          : `已更新任务优先级为 ${nextPriority}。`,
        {
          ...(patch.lane ? { lane: patch.lane } : {}),
          priority: nextPriority,
        },
        tx,
      );
      return nextRow ? taskView(nextRow) : taskView(row);
    });
    if (patch.start && updated.status === "inbox") {
      return controlTask(owner, id, "start");
    }
    return updated;
  }
  async function recordTaskEvent(
    owner: string,
    id: string,
    type: string,
    message: string,
    data: Record<string, unknown> = {},
  ): Promise<void> {
    const encoded = JSON.stringify(data);
    await sql.unsafe(
      "INSERT INTO chisabot_task_center_events(id,owner_user_id,task_id,type,message,data) SELECT $1,$2,id,$3,$4,$5::text::jsonb FROM chisabot_task_center_tasks WHERE owner_user_id=$2 AND id=$6",
      [
        randomUUID(),
        owner,
        type.slice(0, 100),
        message.slice(0, eventLimit),
        encoded.length <= eventLimit
          ? encoded
          : JSON.stringify({ truncated: true }),
        id,
      ],
    );
  }
  async function decide(
    owner: string,
    id: string,
    approved: boolean,
    optionsArg?: { suppress?: TaskDismissInput },
  ): Promise<TaskCenterDecision> {
    const explicitSuppress = optionsArg?.suppress
      ? taskDismissInputSchema.parse(optionsArg.suppress)
      : null;
    const decided = await sql.begin(async (tx) => {
      const [decision] = await tx.unsafe<DecisionRow[]>(
        "SELECT * FROM chisabot_task_center_decisions WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
        [owner, id],
      );
      if (!decision) throw new TaskCenterError("找不到这条确认请求。", 404);
      if (decision.status !== "pending")
        throw new TaskCenterError("这条确认请求已经处理。", 409);
      const [task] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
        [owner, decision.task_id],
      );
      if (
        !task ||
        task.version !== decision.task_version ||
        task.status !== "waiting_approval"
      )
        throw new TaskCenterError("任务状态已经改变，请重新查看。", 409);
      const [result] = await tx.unsafe<DecisionRow[]>(
        "UPDATE chisabot_task_center_decisions SET status=$3,decided_at=now() WHERE owner_user_id=$1 AND id=$2 RETURNING *",
        [owner, id, approved ? "approved" : "rejected"],
      );
      await tx.unsafe(
        "UPDATE chisabot_task_center_tasks SET status=$3,next_attempt_at=now(),finished_at=CASE WHEN $3='cancelled' THEN now() ELSE NULL END,updated_at=now() WHERE owner_user_id=$1 AND id=$2",
        [owner, task.id, approved ? "queued" : "cancelled"],
      );
      await event(
        owner,
        task.id,
        approved ? "approved" : "rejected",
        approved
          ? "你已确认此操作，任务可以继续。"
          : "你已拒绝此操作，任务已取消。",
        { decisionId: id },
        tx,
      );
      if (!approved && options.proactiveGate) {
        const taskModel = taskView(task);
        if (explicitSuppress) {
          await options.proactiveGate.upsertSuppression(
            owner,
            deriveTaskSuppressionTarget(
              taskModel,
              explicitSuppress,
              options.proactiveGate.now(),
            ),
            tx,
          );
        } else if (task.source_id) {
          await options.proactiveGate.tryUpsertSuppression(
            owner,
            deriveTaskSuppressionTarget(
              taskModel,
              {
                action: "snoozed",
                scopeKind: "topic",
                snoozeDays: 7,
                reason: "用户在发件箱拒绝了同类建议",
              },
              options.proactiveGate.now(),
            ),
            tx,
          );
        }
      }
      if (!result) throw new TaskCenterError("这条确认请求已经处理。", 409);
      return decisionView(result);
    });
    if (approved) wake();
    return decided;
  }
  async function getContext(owner: string): Promise<TaskContext> {
    const [row] = await sql.unsafe<ContextRow[]>(
      "SELECT * FROM chisabot_task_center_context WHERE owner_user_id=$1",
      [owner],
    );
    const content = row ? json<Record<string, unknown>>(row.content) : {};
    return {
      ...contextInputSchema.parse(content),
      updatedAt:
        row && Object.keys(content).length ? iso(row.updated_at) : null,
      learned: row?.learned ?? "",
      learnedAt: row ? iso(row.learned_at) : null,
    };
  }
  async function setContext(
    owner: string,
    input: unknown,
  ): Promise<TaskContext> {
    const content = contextInputSchema.parse(input);
    await sql.unsafe(
      "INSERT INTO chisabot_task_center_context(owner_user_id,content) VALUES($1,$2::text::jsonb) ON CONFLICT(owner_user_id) DO UPDATE SET content=excluded.content,updated_at=now()",
      [owner, JSON.stringify(content)],
    );
    return getContext(owner);
  }
  async function listSources(owner: string): Promise<TaskCenterSource[]> {
    return (
      await sql.unsafe<SourceRow[]>(
        "SELECT * FROM chisabot_task_center_sources WHERE owner_user_id=$1 ORDER BY created_at DESC",
        [owner],
      )
    ).map(sourceView);
  }
  function safeSourceConfig(config: Record<string, unknown>) {
    if (JSON.stringify(config).length > 24000)
      throw new TaskCenterError("信息源配置过大。");
    for (const key of Object.keys(config))
      if (
        /(password|secret|token|api.?key|credential)/i.test(key) &&
        !/(ref|id)$/i.test(key)
      )
        throw new TaskCenterError(
          "请在已有连接设置或保险箱保存凭据，这里只填写连接引用。",
        );
  }
  async function createSource(
    owner: string,
    input: TaskSourceInput,
  ): Promise<TaskCenterSource> {
    const parsed = sourceInputSchema.parse(input);
    safeSourceConfig(parsed.config);
    await checkBot(owner, parsed.agentId);
    const { config, enabled, ...payload } = parsed;
    const [row] = await sql.unsafe<SourceRow[]>(
      "INSERT INTO chisabot_task_center_sources(id,owner_user_id,payload,config,enabled) VALUES($1,$2,$3::text::jsonb,$4::text::jsonb,$5) RETURNING *",
      [
        randomUUID(),
        owner,
        JSON.stringify({
          ...payload,
          agentId: payload.agentId ?? null,
          workspace: payload.workspace ?? null,
        }),
        JSON.stringify(config),
        enabled,
      ],
    );
    if (!row) throw new TaskCenterError("信息源没有创建成功，请重试。");
    const created = sourceView(row);
    if (created.enabled) wake();
    return created;
  }
  async function updateSource(
    owner: string,
    id: string,
    input: Partial<TaskSourceInput>,
  ): Promise<TaskCenterSource> {
    const patch = sourceInputSchema.partial().strict().parse(input);
    if (patch.config) safeSourceConfig(patch.config);
    await checkBot(owner, patch.agentId);
    const updatedSource = await sql.begin(async (tx) => {
      const [row] = await tx.unsafe<SourceRow[]>(
        "SELECT * FROM chisabot_task_center_sources WHERE owner_user_id=$1 AND id=$2 FOR UPDATE",
        [owner, id],
      );
      if (!row) throw new TaskCenterError("找不到这个信息源。", 404);
      if (row.last_status === "running")
        throw new TaskCenterError("巡检正在执行，请结束后再修改配置。", 409);
      const current = sourceView(row);
      const next = sourceInputSchema.parse({
        kind: current.kind,
        label: current.label,
        enabled: current.enabled,
        intervalMinutes: current.intervalMinutes,
        autoStart: current.autoStart,
        agentId: current.agentId,
        executor: current.executor,
        workspace: current.workspace,
        config: current.config,
        ...patch,
      });
      const { config, enabled, ...payload } = next;
      const [updated] = await tx.unsafe<SourceRow[]>(
        "UPDATE chisabot_task_center_sources SET payload=$3::text::jsonb,config=$4::text::jsonb,enabled=$5,next_run_at=CASE WHEN $5 AND NOT enabled THEN now() ELSE next_run_at END,updated_at=now() WHERE owner_user_id=$1 AND id=$2 RETURNING *",
        [owner, id, JSON.stringify(payload), JSON.stringify(config), enabled],
      );
      if (!updated)
        throw new TaskCenterError("信息源状态已经变化，请重试。", 409);
      return sourceView(updated);
    });
    if (updatedSource.enabled) wake();
    return updatedSource;
  }
  async function scanSource(
    owner: string,
    id: string,
  ): Promise<TaskCenterSource> {
    const [row] = await sql.unsafe<SourceRow[]>(
      "UPDATE chisabot_task_center_sources SET next_run_at=now(),updated_at=now() WHERE owner_user_id=$1 AND id=$2 AND last_status<>'running' RETURNING *",
      [owner, id],
    );
    if (!row) throw new TaskCenterError("信息源不存在或正在巡检。", 409);
    // Manual scans also work while the recurring schedule is paused.
    await collectSource(owner, id, true);
    const source = (await listSources(owner)).find((s) => s.id === id);
    if (!source) throw new TaskCenterError("信息源状态已经变化，请重试。", 409);
    return source;
  }
  async function collectSource(owner: string, id: string, manual = false) {
    const [row] = await sql.unsafe<SourceRow[]>(
      `UPDATE chisabot_task_center_sources SET last_status='running',last_run_at=now(),lease_owner=$3,lease_expires_at=now()+interval '5 minutes',updated_at=now()
      WHERE owner_user_id=$1 AND id=$2 AND (enabled OR $4) AND next_run_at<=now() AND (lease_expires_at IS NULL OR lease_expires_at<now()) RETURNING *`,
      [owner, id, instance, manual],
    );
    if (!row) return;
    const source = sourceView(row);
    try {
      const discoveries = await options.collect(owner, source);
      if (!Array.isArray(discoveries) || discoveries.length > 100)
        throw new TaskCenterError("单次巡检最多接收 100 条事项。");
      const taskContext =
        discoveries.length > 0 && options.proactiveGate && options.triage
          ? await getContext(owner)
          : null;
      for (const discovery of discoveries) {
        const { sourceRef, sourceUrl, ...input } = discovery;
        if (
          typeof sourceRef !== "string" ||
          !sourceRef.trim() ||
          sourceRef.length > 1000
        )
          throw new TaskCenterError("巡检结果缺少稳定的来源标识。");
        if (
          sourceUrl &&
          (!/^https?:\/\//i.test(sourceUrl) || !URL.canParse(sourceUrl))
        )
          throw new TaskCenterError("来源链接必须是 HTTP 或 HTTPS 地址。");
        const [knownTask] = await sql.unsafe<{ id: string }[]>(
          "SELECT id FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND source_id=$2 AND source_ref=$3 LIMIT 1",
          [owner, id, sourceRef],
        );
        if (knownTask) continue;

        const targetAgent = input.agentId ?? source.agentId;
        const targetWorkspace = input.workspace ?? source.workspace;
        const validatedInput = taskInputSchema.parse({
          ...input,
          agentId: targetAgent,
          executor: input.executor ?? source.executor,
          workspace: targetWorkspace,
        });
        await checkBot(owner, targetAgent);
        const targetCategory = validatedInput.category;
        const fallbackTopicKey = normalizeTopicKey(
          validatedInput.title,
          targetCategory,
        );

        let triageVerdict: TaskTriageOutcome | null = null;
        let triageTokens = 0;
        let task: TaskCenterTask | null = null;

        if (options.proactiveGate) {
          const gate = options.proactiveGate;
          const hit = await gate.matchAndRecordSuppression(owner, {
            sourceId: id,
            sourceRef,
            title: validatedInput.title,
            category: targetCategory,
            workspace: targetWorkspace,
          });
          if (hit) {
            await gate.recordTriageLog(owner, {
              sourceId: id,
              sourceRef,
              title: validatedInput.title,
              topicKey: fallbackTopicKey,
              decision: "suppressed",
              reason: hit.reason || `命中屏蔽规则（${hit.label}）`,
              suppressionId: hit.id,
            });
            continue;
          }
          if (await gate.isRecentlyTriagedAway(owner, id, sourceRef)) {
            continue;
          }
          const budgetStatus = await gate.getBudgetStatus(owner);
          if (budgetStatus.remainingSurfaced <= 0) {
            await gate.recordTriageLog(owner, {
              sourceId: id,
              sourceRef,
              title: validatedInput.title,
              topicKey: fallbackTopicKey,
              decision: "budget_blocked",
              reason: budgetBlockedMessage("surfaced_exhausted"),
            });
            continue;
          }
          if (
            options.triage &&
            taskContext &&
            budgetStatus.policy.triageEnabled
          ) {
            const triageBudget = await gate.reserveTriageBudget(owner);
            if (!triageBudget.allowed) {
              await gate.recordTriageLog(owner, {
                sourceId: id,
                sourceRef,
                title: validatedInput.title,
                topicKey: fallbackTopicKey,
                decision: "budget_blocked",
                reason: budgetBlockedMessage(triageBudget.reason),
              });
              continue;
            }
            const triaged = await options.triage(
              owner,
              source,
              discovery,
              taskContext,
            );
            triageVerdict = triaged.verdict;
            const rawTokens = triaged.tokensUsed ?? 0;
            triageTokens = Number.isFinite(rawTokens)
              ? Math.max(0, Math.round(rawTokens))
              : 0;
            if (triageTokens > 0) {
              await gate.recordTriageTokens(owner, triageTokens);
            }
            if (triageVerdict.decision === "silent_drop") {
              await gate.recordSilentDrop(owner);
              await gate.recordTriageLog(owner, {
                sourceId: id,
                sourceRef,
                title: validatedInput.title,
                topicKey: triageVerdict.topicKey || fallbackTopicKey,
                decision: "silent_drop",
                reason: triageVerdict.reason,
                confidence: triageVerdict.confidence,
                tokensUsed: triageTokens,
                untilAt: null,
              });
              await gate.markWatchItemDismissedBySource(
                owner,
                id,
                sourceRef,
                triageVerdict.reason,
              );
              continue;
            }
            if (triageVerdict.decision === "watch") {
              const nowMs = gate.now().getTime();
              const untilAt = new Date(
                nowMs + (triageVerdict.cooldownMinutes ?? 360) * 60_000,
              );
              const watchTopicKey = triageVerdict.topicKey || fallbackTopicKey;
              await gate.recordTriageLog(owner, {
                sourceId: id,
                sourceRef,
                title: validatedInput.title,
                topicKey: watchTopicKey,
                decision: "watch",
                reason: triageVerdict.reason,
                confidence: triageVerdict.confidence,
                tokensUsed: triageTokens,
                untilAt,
              });
              try {
                await gate.upsertWatchItemFromTriage(owner, {
                  sourceId: id,
                  sourceRef,
                  title: validatedInput.title,
                  topicKey: watchTopicKey,
                  reason: triageVerdict.reason,
                  nextCheckAt: untilAt,
                });
              } catch (error) {
                if (
                  !(error instanceof TaskCenterError && error.status === 400)
                ) {
                  throw error;
                }
              }
              continue;
            }
          }

          let blockedAfterTriage: ProactiveBudgetBlockReason | null = null;
          try {
            task = await sql.begin(async (tx) => {
              const created = await insertTask(tx, owner, validatedInput, {
                sourceId: id,
                sourceRef,
                sourceUrl,
              });
              if (!created) return null;
              const surfaceBudget = await gate.reserveSurfaceBudget(owner, tx);
              if (!surfaceBudget.allowed) {
                throw new SurfaceBudgetAbort(surfaceBudget.reason);
              }
              await gate.markWatchItemPromotedBySource(
                owner,
                id,
                sourceRef,
                created.id,
                tx,
              );
              return created;
            });
          } catch (error) {
            if (error instanceof SurfaceBudgetAbort) {
              blockedAfterTriage = error.reason;
            } else {
              throw error;
            }
          }
          if (blockedAfterTriage) {
            await gate.recordTriageLog(owner, {
              sourceId: id,
              sourceRef,
              title: validatedInput.title,
              topicKey: triageVerdict?.topicKey || fallbackTopicKey,
              decision: "budget_blocked",
              reason: budgetBlockedMessage(blockedAfterTriage),
              ...(triageVerdict
                ? { confidence: triageVerdict.confidence }
                : {}),
              tokensUsed: triageTokens,
            });
            continue;
          }
          if (task && triageVerdict) {
            await gate.recordTriageLog(owner, {
              sourceId: id,
              sourceRef,
              title: validatedInput.title,
              topicKey: triageVerdict.topicKey || fallbackTopicKey,
              decision: "surface",
              reason: triageVerdict.reason,
              confidence: triageVerdict.confidence,
              tokensUsed: triageTokens,
            });
          }
        } else {
          task = await sql.begin((tx) =>
            insertTask(tx, owner, validatedInput, {
              sourceId: id,
              sourceRef,
              sourceUrl,
            }),
          );
        }
        if (task && source.autoStart)
          await controlTask(owner, task.id, "start");
      }
      await sql.unsafe(
        "UPDATE chisabot_task_center_sources SET last_status='succeeded',last_error=NULL,failures=0,lease_owner=NULL,lease_expires_at=NULL,next_run_at=now()+($4*interval '1 minute'),updated_at=now() WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3",
        [owner, id, instance, source.intervalMinutes],
      );
    } catch (error) {
      await sql.unsafe(
        "UPDATE chisabot_task_center_sources SET last_status='failed',last_error=$4,failures=failures+1,enabled=CASE WHEN failures>=2 THEN false ELSE enabled END,lease_owner=NULL,lease_expires_at=NULL,next_run_at=now()+($5*interval '1 minute'),updated_at=now() WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3",
        [
          owner,
          id,
          instance,
          reasonWithoutStatement(error).slice(0, 2000),
          source.intervalMinutes,
        ],
      );
    }
  }

  async function recover() {
    await sql.begin(async (tx) => {
      const expired = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_task_center_tasks WHERE status IN ('planning','running') AND lease_expires_at<now() FOR UPDATE SKIP LOCKED",
      );
      for (const row of expired) {
        const task = taskView(row);
        if (await options.hasDurableExecution?.(task)) {
          await tx.unsafe(
            "UPDATE chisabot_task_center_tasks SET status='queued',attempts=greatest(attempts-1,0),lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=now(),updated_at=now() WHERE owner_user_id=$1 AND id=$2",
            [task.ownerUserId, task.id],
          );
          await event(
            task.ownerUserId,
            task.id,
            "recovered",
            "正在接回原执行并核对结果。",
            {},
            tx,
          );
          continue;
        }
        const retry =
          !needsTaskApproval(task.risk) && task.attempts < task.maxAttempts;
        await tx.unsafe(
          "UPDATE chisabot_task_center_tasks SET status=$3,error=$4,lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=now()+interval '30 seconds',finished_at=CASE WHEN $3='failed' THEN now() ELSE NULL END,updated_at=now() WHERE owner_user_id=$1 AND id=$2",
          [
            task.ownerUserId,
            task.id,
            retry ? "queued" : "failed",
            "执行租约已过期；此前操作结果可能未知。",
          ],
        );
        await event(
          task.ownerUserId,
          task.id,
          "recovered",
          retry
            ? "执行中断，等待重新执行。"
            : "执行中断，需要检查已有成果后手动重试。",
          {},
          tx,
        );
      }
      await tx.unsafe(
        "UPDATE chisabot_task_center_sources SET last_status='failed',last_error='巡检进程中断，将在下次计划时间重试。',lease_owner=NULL,lease_expires_at=NULL,next_run_at=now()+interval '15 minutes' WHERE last_status='running' AND lease_expires_at<now()",
      );
      await tx.unsafe(`UPDATE chisabot_task_center_tasks t SET status='queued',error=NULL,updated_at=now()
        WHERE status='waiting_dependencies' AND NOT EXISTS(SELECT 1 FROM unnest(t.dependencies) dep LEFT JOIN chisabot_task_center_tasks d ON d.id=dep AND d.owner_user_id=t.owner_user_id WHERE d.status IS DISTINCT FROM 'succeeded')`);
      await tx.unsafe(`UPDATE chisabot_task_center_tasks t SET error='依赖任务失败或已取消，请处理依赖后继续。',updated_at=now()
        WHERE status IN ('queued','waiting_dependencies') AND error IS DISTINCT FROM '依赖任务失败或已取消，请处理依赖后继续。' AND EXISTS(SELECT 1 FROM chisabot_task_center_tasks d WHERE d.id=ANY(t.dependencies) AND d.owner_user_id=t.owner_user_id AND d.status IN ('failed','cancelled'))`);
    });
  }
  /** `skipped` means the next due task went to the Outbox instead; the sweep keeps claiming. */
  async function claim(): Promise<TaskCenterTask | "skipped" | null> {
    let requested: TaskCenterDecision | null = null;
    const claimed = await sql.begin(
      async (tx): Promise<TaskCenterTask | "skipped" | null> => {
        await tx.unsafe(
          "SELECT pg_advisory_xact_lock(hashtext('chisabot-task-center-claim'))",
        );
        const [{ count }] = await tx.unsafe<{ count: number }[]>(
          "SELECT count(*)::int AS count FROM chisabot_task_center_tasks WHERE status IN ('planning','running') AND lease_expires_at>now()",
        );
        if (count >= globalConcurrency) return null;
        const [row] = await tx.unsafe<TaskRow[]>(
          `SELECT t.* FROM chisabot_task_center_tasks t WHERE t.status='queued' AND t.next_attempt_at<=now()
        AND NOT EXISTS(SELECT 1 FROM unnest(t.dependencies) dep LEFT JOIN chisabot_task_center_tasks d ON d.id=dep AND d.owner_user_id=t.owner_user_id WHERE d.status IS DISTINCT FROM 'succeeded')
        AND (SELECT count(*) FROM chisabot_task_center_tasks r WHERE r.owner_user_id=t.owner_user_id AND r.status IN ('planning','running') AND r.lease_expires_at>now()) < $1
        ORDER BY t.priority DESC,t.created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [concurrency],
        );
        if (!row) return null;
        const task = taskView(row);
        const [approved] = await tx.unsafe(
          "SELECT id FROM chisabot_task_center_decisions WHERE owner_user_id=$1 AND task_id=$2 AND task_version=$3 AND status='approved'",
          [task.ownerUserId, task.id, task.version],
        );
        if (needsTaskApproval(task.risk) && !approved) {
          requested = await requestApproval(tx, task);
          return "skipped";
        }
        const status =
          options.plan && !task.planPrepared && !task.parentId
            ? "planning"
            : "running";
        const [claimed] = await tx.unsafe<TaskRow[]>(
          "UPDATE chisabot_task_center_tasks SET status=$3,attempts=attempts+1,lease_owner=$4,lease_expires_at=now()+($5*interval '1 second'),started_at=COALESCE(started_at,now()),updated_at=now(),error=NULL WHERE owner_user_id=$1 AND id=$2 RETURNING *",
          [task.ownerUserId, task.id, status, instance, leaseSeconds],
        );
        await event(
          task.ownerUserId,
          task.id,
          status,
          status === "planning" ? "正在规划任务。" : "Agent 已开始执行。",
          { attempt: task.attempts + 1, executor: task.executor },
          tx,
        );
        if (!claimed) throw new TaskCenterError("任务在启动时已不存在。", 409);
        return taskView(claimed);
      },
    );
    // Only after commit: the notification links to a decision the person must be able to open.
    await notify(requested);
    return claimed;
  }
  async function applyPlan(
    task: TaskCenterTask,
    plan: TaskPlan,
  ): Promise<boolean> {
    validateTaskPlan(plan);
    if (!plan.steps.length) {
      const rows = await sql.unsafe(
        "UPDATE chisabot_task_center_tasks SET plan_prepared=true,status='running',payload=(CASE WHEN jsonb_typeof(payload)='string' THEN (payload #>> '{}')::jsonb ELSE payload END) || $4::text::jsonb,updated_at=now() WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3 AND status='planning' RETURNING id",
        [
          task.ownerUserId,
          task.id,
          instance,
          JSON.stringify(
            plan.completion && !task.completion
              ? { completion: plan.completion }
              : {},
          ),
        ],
      );
      if (!rows.length) throw new TaskCenterError("任务状态已改变。", 409);
      if (!task.completion && plan.completion)
        task.completion = plan.completion;
      if (task.completion)
        await event(
          task.ownerUserId,
          task.id,
          "completion_criteria",
          `完成条件：${task.completion.criteria}`,
          { completion: task.completion },
        );
      return false;
    }
    for (const step of plan.steps)
      await checkBot(task.ownerUserId, step.agentId ?? task.agentId);
    const decisions: TaskCenterDecision[] = [];
    await sql.begin(async (tx) => {
      const [current] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3 AND status='planning' FOR UPDATE",
        [task.ownerUserId, task.id, instance],
      );
      if (!current) throw new TaskCenterError("任务状态已改变。", 409);
      const ids = new Map(plan.steps.map((s) => [s.key, randomUUID()]));
      const inserted = new Set<string>();
      while (inserted.size < plan.steps.length) {
        for (const step of plan.steps.filter(
          (s) =>
            !inserted.has(s.key) &&
            (s.dependsOn ?? []).every((key) => inserted.has(key)),
        )) {
          const { key, dependsOn, ...input } = step;
          const child = await insertTask(
            tx,
            task.ownerUserId,
            {
              ...input,
              agentId: input.agentId ?? task.agentId,
              executor: input.executor ?? task.executor,
              workspace: input.workspace ?? task.workspace,
              dependencies: [
                ...(input.dependencies ?? []),
                ...(dependsOn ?? []).map((key) => {
                  const depId = ids.get(key);
                  if (!depId)
                    throw new TaskCenterError(
                      `计划引用了不存在的步骤「${key}」。`,
                      409,
                    );
                  return depId;
                }),
              ],
            },
            {
              id: (() => {
                const childId = ids.get(key);
                if (!childId)
                  throw new TaskCenterError("计划步骤缺少稳定标识。", 409);
                return childId;
              })(),
              parentId: task.id,
              status: "queued",
            },
          );
          if (child && needsTaskApproval(child.risk)) {
            const decision = await requestApproval(tx, child);
            if (decision) decisions.push(decision);
          }
          inserted.add(key);
        }
      }
      await tx.unsafe(
        "UPDATE chisabot_task_center_tasks SET plan_prepared=true,status='waiting_dependencies',dependencies=string_to_array($3, chr(31))::text[],summary=$4,payload=(CASE WHEN jsonb_typeof(payload)='string' THEN (payload #>> '{}')::jsonb ELSE payload END) || $5::text::jsonb,lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE owner_user_id=$1 AND id=$2",
        [
          task.ownerUserId,
          task.id,
          [...task.dependencies, ...ids.values()].join("\x1f"),
          plan.summary.slice(0, eventLimit),
          JSON.stringify(
            plan.completion && !task.completion
              ? { completion: plan.completion }
              : {},
          ),
        ],
      );
      await event(
        task.ownerUserId,
        task.id,
        "planned",
        plan.summary,
        {
          childIds: [...ids.values()],
          ...(plan.completion ? { completion: plan.completion } : {}),
        },
        tx,
      );
    });
    await Promise.all(decisions.map(notify));
    return true;
  }
  async function run(task: TaskCenterTask) {
    const controller = new AbortController();
    controllers.set(task.id, controller);
    const timeout = executionDeadline(task.timeoutSeconds * 1000, () =>
      controller.abort(new Error("任务达到执行时限。")),
    );
    let capacityWaiting = false;
    const capacityState = (state: "waiting" | "admitted") => {
      timeout.state(state);
      if ((state === "waiting") === capacityWaiting) return;
      capacityWaiting = state === "waiting";
      const waiting = capacityWaiting;
      void sql
        .unsafe(
          "UPDATE chisabot_task_center_tasks SET error=$4 WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3",
          [
            task.ownerUserId,
            task.id,
            instance,
            capacityWaiting ? CAPACITY_WAIT_MESSAGE : null,
          ],
        )
        .then(() =>
          event(
            task.ownerUserId,
            task.id,
            "progress",
            waiting ? CAPACITY_WAIT_MESSAGE : "已取得后台执行位，继续原任务。",
          ),
        )
        .catch((error) =>
          console.warn(
            "task capacity feedback failed",
            reasonWithoutStatement(error),
          ),
        );
    };
    const heartbeat = setInterval(() => {
      void sql
        .unsafe(
          "UPDATE chisabot_task_center_tasks SET lease_expires_at=now()+($4*interval '1 second') WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3 AND status IN ('planning','running') RETURNING id",
          [task.ownerUserId, task.id, instance, leaseSeconds],
        )
        .then((rows) => {
          if (!rows.length) controller.abort();
        })
        .catch(() => controller.abort());
    }, 20_000);
    try {
      await checkBot(task.ownerUserId, task.agentId);
      const context = await getContext(task.ownerUserId);
      const planTask = options.plan;
      if (task.status === "planning" && planTask) {
        const plan = await withCapacityFeedback(capacityState, () =>
          planTask(task, context, controller.signal),
        );
        controller.signal.throwIfAborted();
        if (await applyPlan(task, plan)) return;
      }
      controller.signal.throwIfAborted();
      const dependencies = task.dependencies.length
        ? (
            await sql.unsafe<TaskRow[]>(
              "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=ANY(string_to_array($2, chr(31)))",
              [task.ownerUserId, task.dependencies.join("\x1f")],
            )
          ).map(taskView)
        : [];
      const result = await withCapacityFeedback(capacityState, async () =>
        options.execute(task, {
          signal: controller.signal,
          context,
          dependencies,
          approval: await approvedDecision(task),
          onEvent: async (entry) => {
            controller.signal.throwIfAborted();
            await event(
              task.ownerUserId,
              task.id,
              entry.type,
              entry.message,
              entry.data,
            );
          },
        }),
      );
      controller.signal.throwIfAborted();
      if (
        !result ||
        typeof result.summary !== "string" ||
        !result.summary.trim()
      )
        throw new TaskCenterError("执行器没有交付结果摘要。");
      assertTaskEvidence(task, result);
      if (
        (result.artifacts?.length ?? 0) > 50 ||
        JSON.stringify(result).length > 2_000_000
      )
        throw new TaskCenterError(
          "交付内容过大，请将文件保存在成果目录并返回引用。",
        );
      const settledTask = await sql.begin(async (tx) => {
        const rows = await tx.unsafe<TaskRow[]>(
          "UPDATE chisabot_task_center_tasks SET status='succeeded',summary=$4,artifacts=$5::text::jsonb,usage=$6::text::jsonb,error=NULL,lease_owner=NULL,lease_expires_at=NULL,finished_at=now(),updated_at=now() WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3 AND status='running' RETURNING *",
          [
            task.ownerUserId,
            task.id,
            instance,
            result.summary.slice(0, 64000),
            JSON.stringify(result.artifacts ?? []),
            JSON.stringify(result.usage ?? {}),
          ],
        );
        if (rows[0])
          await event(
            task.ownerUserId,
            task.id,
            "delivered",
            result.evidence?.length
              ? `成果已核对：${result.evidence
                  .map((item) => item.detail)
                  .join("；")
                  .slice(0, 1000)}`
              : "结果已交付。",
            {
              artifacts:
                result.artifacts?.map((a) => ({ name: a.name, uri: a.uri })) ??
                [],
              usage: result.usage ?? {},
              evidence: result.evidence ?? [],
              ...(task.completion ? { completion: task.completion } : {}),
            },
            tx,
          );
        return rows[0] ? taskView(rows[0]) : null;
      });
      if (settledTask) {
        const outcome = {
          status: "succeeded" as const,
          detail: result.summary,
        };
        await reportLearn(settledTask, outcome);
        await reportSettled(settledTask, outcome);
      }
    } catch (error) {
      let failedTask: TaskCenterTask | null = null;
      let terminalFailure: string | null = null;
      await sql.begin(async (tx) => {
        const [row] = await tx.unsafe<TaskRow[]>(
          "SELECT * FROM chisabot_task_center_tasks WHERE owner_user_id=$1 AND id=$2 AND lease_owner=$3 AND status IN ('planning','running') FOR UPDATE",
          [task.ownerUserId, task.id, instance],
        );
        if (!row) return;
        // A shutdown is not the task's fault: give the attempt back. An approved outward action may have
        // partly happened, so it waits for a person instead of running again by itself.
        const interrupted = stopping && controller.signal.aborted;
        const retry =
          error instanceof BackgroundTurnNeedsReview
            ? false
            : interrupted
              ? !needsTaskApproval(task.risk)
              : !needsTaskApproval(task.risk) &&
                row.attempts < task.maxAttempts &&
                !controller.signal.aborted;
        const message = interrupted
          ? retry
            ? "服务重启中断了执行，稍后自动继续。"
            : "服务重启中断了已确认的操作，请检查已有结果后手动重试。"
          : reasonWithoutStatement(
              controller.signal.reason instanceof Error
                ? controller.signal.reason
                : controller.signal.aborted
                  ? (controller.signal.reason ?? new Error("任务被中止。"))
                  : error,
            ).slice(0, 3000);
        const [updatedRow] = await tx.unsafe<TaskRow[]>(
          "UPDATE chisabot_task_center_tasks SET status=$3,error=$4,attempts=attempts-$6,lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=now()+($5*interval '1 second'),finished_at=CASE WHEN $3='failed' THEN now() ELSE NULL END,updated_at=now() WHERE owner_user_id=$1 AND id=$2 RETURNING *",
          [
            task.ownerUserId,
            task.id,
            retry ? "queued" : "failed",
            message,
            interrupted ? 5 : Math.min(300, 15 * 2 ** row.attempts),
            interrupted && retry ? 1 : 0,
          ],
        );
        const terminal = interrupted ? false : !retry;
        if (terminal) {
          terminalFailure = message;
          failedTask = updatedRow ? taskView(updatedRow) : taskView(row);
        }
        await event(
          task.ownerUserId,
          task.id,
          interrupted ? "recovered" : retry ? "retry_scheduled" : "failed",
          message,
          {
            attempt: row.attempts,
            version: task.version,
            ...(error instanceof TaskResultNeedsReview
              ? { verifyOnly: true }
              : {}),
          },
          tx,
        );
      });
      if (terminalFailure && failedTask) {
        const outcome = { status: "failed" as const, detail: terminalFailure };
        await reportLearn(failedTask, outcome);
        await reportSettled(failedTask, outcome);
      }
    } finally {
      timeout.cancel();
      clearInterval(heartbeat);
      controllers.delete(task.id);
      if (!stopping) {
        recoverNeeded = true;
        wake();
      }
    }
  }
  async function reportLearn(
    task: TaskCenterTask,
    outcome: { status: "succeeded" | "failed"; detail: string },
  ) {
    if (!options.learn) return;
    try {
      await options.learn(task.ownerUserId, task, outcome);
    } catch (error) {
      console.warn(
        JSON.stringify({
          type: "task-center-learn-failed",
          task: task.id,
          reason: reasonWithoutStatement(error).slice(0, 300),
        }),
      );
    }
  }
  async function reportSettled(
    task: TaskCenterTask,
    outcome: { status: "succeeded" | "failed"; detail: string },
  ) {
    if (!options.onSettled) return;
    try {
      await options.onSettled(task.ownerUserId, task, outcome);
    } catch (error) {
      console.warn(
        JSON.stringify({
          type: "task-center-settled-hook-failed",
          task: task.id,
          reason: reasonWithoutStatement(error).slice(0, 300),
        }),
      );
    }
  }
  async function sweepPass(forceRecover: boolean): Promise<boolean> {
    if (sweeping || (await conversationAdmissionClosedAsync())) return false;
    sweeping = true;
    let hadWork = false;
    try {
      const nowMs = Date.now();
      if (
        forceRecover ||
        recoverNeeded ||
        lastRecoverAt === 0 ||
        nowMs - lastRecoverAt >= recoverIntervalMs
      ) {
        recoverNeeded = false;
        await recover();
        lastRecoverAt = Date.now();
      }
      const sources = await sql.unsafe<
        Pick<SourceRow, "owner_user_id" | "id">[]
      >(
        "SELECT owner_user_id,id FROM chisabot_task_center_sources WHERE enabled AND next_run_at<=now() AND (lease_expires_at IS NULL OR lease_expires_at<now()) ORDER BY next_run_at LIMIT 4",
      );
      if (sources.length > 0) hadWork = true;
      await Promise.all(
        sources.map((s) => collectSource(s.owner_user_id, s.id)),
      );
      for (let i = 0; i < globalConcurrency; i++) {
        const task = await claim();
        if (!task) break;
        hadWork = true;
        if (task === "skipped") continue;
        const job = run(task).catch((error) => {
          console.error("[task-center]", reasonWithoutStatement(error));
        });
        jobs.add(job);
        void job.finally(() => jobs.delete(job));
      }
      return hadWork || jobs.size > 0;
    } finally {
      sweeping = false;
    }
  }
  async function sweep() {
    await sweepPass(true);
  }
  function start() {
    if (loop) return;
    stopping = false;
    let stopped = false;
    let runningPass = false;
    let pendingWake = false;
    let backoffIndex = 0;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (delayMs: number) => {
      if (stopped) return;
      if (nextTimer) clearTimeout(nextTimer);
      nextTimer = setTimeout(() => {
        nextTimer = null;
        void step();
      }, delayMs);
      nextTimer.unref?.();
    };
    const step = async () => {
      if (stopped || runningPass) return;
      runningPass = true;
      pendingWake = false;
      let busy = false;
      try {
        busy = await sweepPass(false);
      } catch (error) {
        console.error("[task-center]", reasonWithoutStatement(error));
      } finally {
        runningPass = false;
      }
      if (stopped) return;
      if (pendingWake) {
        backoffIndex = 0;
        schedule(0);
        return;
      }
      backoffIndex = busy
        ? 0
        : Math.min(backoffIndex + 1, sweepDelays.length - 1);
      schedule(sweepDelays[backoffIndex] ?? 5_000);
    };
    loop = {
      wake: () => {
        if (stopped) return;
        backoffIndex = 0;
        if (runningPass) {
          pendingWake = true;
        } else {
          schedule(0);
        }
      },
      stop: () => {
        stopped = true;
        if (nextTimer) clearTimeout(nextTimer);
        nextTimer = null;
      },
    };
    schedule(0);
  }
  async function stop() {
    stopping = true;
    loop?.stop();
    loop = undefined;
    for (const controller of controllers.values())
      controller.abort(new Error("任务中心正在停止。"));
    await Promise.allSettled([...jobs]);
  }
  async function capabilities(owner: string): Promise<TaskCapability[]> {
    return options.capabilities ? options.capabilities(owner) : [];
  }
  async function snapshot(owner: string): Promise<TaskCenterSnapshot> {
    const [
      active,
      inbox,
      history,
      pending,
      resolved,
      sources,
      rows,
      decisions,
    ] = await Promise.all([
      listTasks(owner, { statuses: TASK_LIST_STATUSES.active, limit: 50 }),
      listTasks(owner, { statuses: TASK_LIST_STATUSES.inbox, limit: 50 }),
      listTasks(owner, { statuses: TASK_LIST_STATUSES.history, limit: 10 }),
      listDecisions(owner, { pending: true, limit: 50 }),
      listDecisions(owner, { pending: false, limit: 10 }),
      listSources(owner),
      sql.unsafe<{ status: TaskStatus; count: number }[]>(
        "SELECT status,count(*)::int AS count FROM chisabot_task_center_tasks WHERE owner_user_id=$1 GROUP BY status",
        [owner],
      ),
      sql.unsafe<{ status: TaskCenterDecision["status"]; count: number }[]>(
        "SELECT status,count(*)::int AS count FROM chisabot_task_center_decisions WHERE owner_user_id=$1 GROUP BY status",
        [owner],
      ),
    ]);
    const counts = Object.fromEntries(
      TASK_STATUSES.map((s) => [s, 0]),
    ) as Record<TaskStatus, number>;
    for (const row of rows) counts[row.status] = row.count;
    const decisionCounts = {
      pending: 0,
      approved: 0,
      rejected: 0,
      superseded: 0,
    };
    for (const row of decisions) decisionCounts[row.status] = row.count;
    return {
      tasks: [...active, ...inbox, ...history].sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      ),
      outbox: [...pending, ...resolved],
      sources,
      counts,
      decisionCounts,
      running: Boolean(loop),
      concurrency,
    };
  }
  const service = {
    ensure,
    start,
    stop,
    wake,
    sweep,
    snapshot,
    listTasks,
    taskPage,
    getTask,
    createTask,
    controlTask,
    dismissTask,
    promoteWatchItem,
    resolveWatchItem,
    setTaskPriority,
    scheduleTask,
    recordTaskEvent,
    listDecisions,
    decisionPage,
    decide,
    listSources,
    createSource,
    updateSource,
    scanSource,
    getContext,
    setContext,
    taskEvents,
    capabilities,
    routes: (requireUser: MiddlewareHandler<{ Variables: AppVariables }>) =>
      createTaskCenterRoutes(service, requireUser),
  };
  return service;
}
export type TaskCenterService = ReturnType<typeof createTaskCenter>;

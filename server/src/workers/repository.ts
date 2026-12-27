import type { Message } from "@ag-ui/client";
import { makePgArray } from "drizzle-orm/pg-core";
import { aggregateSessionSpend } from "../context-usage";
import type { DemotionMode } from "../conversations/mid-turn-control";
import type { Database } from "../db/client";
import { ensureWorkersHandoffColumns } from "../db/ensure-runtime-tables";
import type { UnsafeSqlRunner } from "../db/runtime-tables/types";
import { type DurableTurn, readDurableTurn } from "../turns/durable-outcome";
import {
  type DemotedWorkerHandoffContext,
  textOfContent,
  type WorkerPlanStep,
  type WorkerRow,
  type WorkerStatus,
  type WorkerTaskInput,
  type WorkerUsageSummary,
} from "./types";

export type StagingRecoveryRow = WorkerRow & {
  local_run_status: string | null;
};

export type AdoptedToolOperationRow = {
  id: string;
  status: string;
  tool_name: string;
  result: { content?: string; error?: string } | null;
};

export type WorkerRepository = {
  ensureTables(): Promise<void>;
  findById(id: string): Promise<WorkerRow | null>;
  findByDispatchKey?(
    dispatchKey: string,
    ownerUserId?: string,
  ): Promise<WorkerRow | null>;
  findByDemotedFromRunId?(
    runId: string,
    ownerUserId?: string,
  ): Promise<WorkerRow | null>;
  countActiveForOwner(ownerUserId: string): Promise<number>;
  insertQueued(input: {
    id: string;
    ownerUserId: string;
    parentThreadId: string;
    agentId: string;
    threadId: string;
    title: string;
    task: string;
    plan: WorkerPlanStep[];
    originMessageId?: string | null;
    originMessageExcerpt?: string | null;
    dispatchKey?: string | null;
    taskInput?: WorkerTaskInput | null;
  }): Promise<WorkerRow | null>;
  insertStagingDemoted?(input: {
    id: string;
    ownerUserId: string;
    parentThreadId: string;
    agentId: string;
    threadId: string;
    title: string;
    task: string;
    plan: WorkerPlanStep[];
    originMessageId?: string | null;
    originMessageExcerpt?: string | null;
    dispatchKey?: string | null;
    taskInput?: WorkerTaskInput | null;
    demotedFromRunId: string;
    demotedByMessageId: string;
    demotionMode: DemotionMode;
    handoffContext?: DemotedWorkerHandoffContext | null;
    adoptedLocalAgentTaskId?: string | null;
    adoptedDshSessionId?: string | null;
  }): Promise<WorkerRow | null>;
  updateStagingMetadata?(
    id: string,
    patch: {
      demotionMode?: DemotionMode;
      handoffContext?: DemotedWorkerHandoffContext | null;
      adoptedDshSessionId?: string | null;
      adoptedLocalAgentTaskId?: string | null;
    },
  ): Promise<WorkerRow | null>;
  activateStagingInTx?(
    tx: UnsafeSqlRunner,
    id: string,
    targetStatus?: "queued" | "waiting" | "running",
  ): Promise<WorkerRow | null>;
  activateStagingDirect?(
    id: string,
    targetStatus: "queued" | "waiting" | "running",
  ): Promise<WorkerRow | null>;
  discardStaging?(id: string, reason: string): Promise<WorkerRow | null>;
  listStagingForRecovery?(): Promise<StagingRecoveryRow[]>;
  listQueuedLiveWriteAdoptForRecovery?(): Promise<WorkerRow[]>;
  reconcileAdoptedWriteOpsOnCrash?(workerId: string): Promise<{
    markedUnknownIds: string[];
    alreadyUnknownIds: string[];
  }>;
  readAdoptedToolOp?(
    operationId: string,
  ): Promise<AdoptedToolOperationRow | null>;
  markWaitingWithStep?(
    id: string,
    step: string,
    plan?: WorkerPlanStep[],
  ): Promise<boolean>;
  requeueWaitingWorker?(id: string, suffix?: string): Promise<WorkerRow | null>;
  registerPendingDshDisposal?(input: {
    target: { id: string; connectionFile: string; ownerUserId: string };
    actorId: string;
    sessionId: string;
    runId: string;
    lastError?: string | null;
  }): Promise<void>;
  listQueued(limit: number): Promise<WorkerRow[]>;
  countActiveByOwner(): Promise<{ owner_user_id: string; n: number }[]>;
  claimQueued(id: string, firstStep: string): Promise<boolean>;
  listActiveForRecovery(): Promise<WorkerRow[]>;
  updateLiveProgress(
    id: string,
    step: string | null,
    plan: WorkerPlanStep[],
  ): Promise<boolean>;
  updatePlanDirect(id: string, plan: WorkerPlanStep[]): Promise<string | null>;
  markWaiting(id: string, plan?: WorkerPlanStep[]): Promise<void>;
  updateRecoveryStatus(id: string, status: WorkerStatus): Promise<void>;
  settleActive(
    id: string,
    status: WorkerStatus,
    fields: { result?: string | null; error?: string | null },
    plan?: WorkerPlanStep[],
  ): Promise<WorkerRow | null>;
  setResultMessageId(id: string, messageId: string): Promise<void>;
  appendQueuedTask(id: string, suffix: string): Promise<void>;
  cancelActive(
    id: string,
    error: string | null,
    announce: boolean,
  ): Promise<WorkerRow | null>;
  cancelActiveForAgent(
    agentId: string,
  ): Promise<{ id: string; thread_id: string; owner_user_id: string }[]>;
  listForOwner(actorId: string, limit: number): Promise<WorkerRow[]>;
  listForParent(
    threadId: string,
    actorId: string,
    limit: number,
  ): Promise<WorkerRow[]>;
  readLastAssistantText(threadId: string): Promise<string | null>;
  requeueInboxMessage(threadId: string, messageId: string): Promise<void>;
  readDurableTurn(
    ownerUserId: string,
    threadId: string,
  ): Promise<DurableTurn | null>;
  readUsageByThreadIds?(
    threadIds: readonly string[],
  ): Promise<Map<string, WorkerUsageSummary>>;
  sweepOrphans(): Promise<{ workers: number; inbox: number }>;
};

export function createPgWorkerRepository(database: Database): WorkerRepository {
  const sql = database.$client;

  return {
    async ensureTables() {
      await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_workers (
        id text PRIMARY KEY, owner_user_id text NOT NULL, parent_thread_id text NOT NULL, agent_id text NOT NULL,
        thread_id text NOT NULL, title text NOT NULL, task text NOT NULL, status text NOT NULL,
        plan jsonb NOT NULL DEFAULT '[]'::jsonb, step text, result text, error text, result_message_id text,
        origin_message_id text, origin_message_excerpt text, dispatch_key text, task_input jsonb,
        created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await sql.unsafe(
        "ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS origin_message_id text",
      );
      await sql.unsafe(
        "ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS origin_message_excerpt text",
      );
      await sql.unsafe(
        "ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS dispatch_key text",
      );
      await sql.unsafe(
        "ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS task_input jsonb",
      );
      await sql.unsafe(
        "CREATE UNIQUE INDEX IF NOT EXISTS chisabot_workers_dispatch_key ON chisabot_workers(dispatch_key) WHERE dispatch_key IS NOT NULL AND status <> 'cancelled'",
      );
      await sql.unsafe(
        "CREATE INDEX IF NOT EXISTS chisabot_workers_parent ON chisabot_workers(parent_thread_id, created_at)",
      );
      await sql.unsafe(
        "CREATE INDEX IF NOT EXISTS chisabot_workers_status ON chisabot_workers(status, created_at)",
      );
      await sql.unsafe(
        "CREATE INDEX IF NOT EXISTS chisabot_workers_owner ON chisabot_workers(owner_user_id, created_at)",
      );
      await ensureWorkersHandoffColumns(sql);
    },

    async findById(id) {
      const rows = await sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE id = $1",
        [id],
      );
      return rows[0] ?? null;
    },

    async findByDispatchKey(dispatchKey, ownerUserId) {
      const rows = await sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE dispatch_key = $1 AND status <> 'cancelled' AND ($2::text IS NULL OR owner_user_id = $2) ORDER BY created_at DESC LIMIT 1",
        [dispatchKey, ownerUserId ?? null],
      );
      return rows[0] ?? null;
    },

    async findByDemotedFromRunId(runId, ownerUserId) {
      const rows = await sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE demoted_from_run_id = $1 AND status <> 'cancelled' AND ($2::text IS NULL OR owner_user_id = $2) ORDER BY created_at DESC LIMIT 1",
        [runId, ownerUserId ?? null],
      );
      return rows[0] ?? null;
    },

    async insertStagingDemoted(input) {
      const dispatchKey = input.dispatchKey?.trim() || null;
      const rows = await sql.unsafe<WorkerRow[]>(
        `INSERT INTO chisabot_workers (
           id, owner_user_id, parent_thread_id, agent_id, thread_id, title, task,
           status, plan, origin_message_id, origin_message_excerpt, dispatch_key, task_input,
           source_kind, demoted_from_run_id, demoted_by_message_id, demotion_mode,
           handoff_context, adopted_local_agent_task_id, adopted_dsh_session_id
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           'staging', $8::text::jsonb, $9, $10, $11, $12::text::jsonb,
           'demoted_turn', $13, $14, $15,
           $16::text::jsonb, $17, $18
         )
         ON CONFLICT (demoted_from_run_id)
         WHERE demoted_from_run_id IS NOT NULL AND status <> 'cancelled'
         DO NOTHING
         RETURNING *`,
        [
          input.id,
          input.ownerUserId,
          input.parentThreadId,
          input.agentId,
          input.threadId,
          input.title,
          input.task,
          JSON.stringify(input.plan),
          input.originMessageId ?? null,
          input.originMessageExcerpt ?? null,
          dispatchKey,
          input.taskInput ? JSON.stringify(input.taskInput) : null,
          input.demotedFromRunId,
          input.demotedByMessageId,
          input.demotionMode,
          input.handoffContext ? JSON.stringify(input.handoffContext) : null,
          input.adoptedLocalAgentTaskId ?? null,
          input.adoptedDshSessionId ?? null,
        ],
      );
      return rows[0] ?? null;
    },

    async updateStagingMetadata(id, patch) {
      const existing = await sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE id = $1 AND status = 'staging'",
        [id],
      );
      const current = existing[0];
      if (!current) return null;
      const mergedHandoff =
        patch.handoffContext !== undefined
          ? patch.handoffContext
            ? {
                ...(current.handoff_context ?? {}),
                ...patch.handoffContext,
              }
            : null
          : (current.handoff_context ?? null);
      const rows = await sql.unsafe<WorkerRow[]>(
        `UPDATE chisabot_workers
         SET demotion_mode = $2,
             handoff_context = $3::text::jsonb,
             adopted_dsh_session_id = $4,
             adopted_local_agent_task_id = $5,
             updated_at = now()
         WHERE id = $1 AND status = 'staging'
         RETURNING *`,
        [
          id,
          patch.demotionMode ?? current.demotion_mode ?? "snapshot_handoff",
          mergedHandoff ? JSON.stringify(mergedHandoff) : null,
          patch.adoptedDshSessionId !== undefined
            ? patch.adoptedDshSessionId
            : (current.adopted_dsh_session_id ?? null),
          patch.adoptedLocalAgentTaskId !== undefined
            ? patch.adoptedLocalAgentTaskId
            : (current.adopted_local_agent_task_id ?? null),
        ],
      );
      return rows[0] ?? null;
    },

    async activateStagingInTx(tx, id, targetStatus) {
      const rows = targetStatus
        ? ((await tx.unsafe(
            `UPDATE chisabot_workers
             SET status = $2,
                 started_at = CASE WHEN $2 = 'running' THEN COALESCE(started_at, now()) ELSE started_at END,
                 step = CASE
                   WHEN $2 = 'waiting' THEN '等待你的确认'
                   WHEN $2 = 'running' THEN '后台继续执行中'
                   ELSE step
                 END,
                 updated_at = now()
             WHERE id = $1 AND status = 'staging'
             RETURNING *`,
            [id, targetStatus],
          )) as WorkerRow[])
        : ((await tx.unsafe(
            `UPDATE chisabot_workers
             SET status = CASE
                   WHEN demotion_mode = 'approval_transfer' THEN 'waiting'
                   WHEN demotion_mode = 'external_task_adopt' THEN 'running'
                   ELSE 'queued'
                 END,
                 started_at = CASE
                   WHEN demotion_mode = 'external_task_adopt' THEN COALESCE(started_at, now())
                   ELSE started_at
                 END,
                 step = CASE
                   WHEN demotion_mode = 'approval_transfer' THEN '等待你的确认'
                   WHEN demotion_mode = 'external_task_adopt' THEN '后台继续执行中'
                   ELSE step
                 END,
                 updated_at = now()
             WHERE id = $1 AND status = 'staging'
             RETURNING *`,
            [id],
          )) as WorkerRow[]);
      return rows[0] ?? null;
    },

    async activateStagingDirect(id, targetStatus) {
      const rows = await sql.unsafe<WorkerRow[]>(
        `UPDATE chisabot_workers
         SET status = $2,
             started_at = CASE WHEN $2 = 'running' THEN COALESCE(started_at, now()) ELSE started_at END,
             step = CASE
               WHEN $2 = 'waiting' THEN '等待你的确认'
               WHEN $2 = 'running' THEN '后台继续执行中'
               ELSE step
             END,
             updated_at = now()
         WHERE id = $1 AND status = 'staging'
         RETURNING *`,
        [id, targetStatus],
      );
      return rows[0] ?? null;
    },

    async discardStaging(id, reason) {
      const rows = await sql.unsafe<WorkerRow[]>(
        `UPDATE chisabot_workers
         SET status = 'cancelled',
             error = $2,
             step = NULL,
             finished_at = now(),
             updated_at = now()
         WHERE id = $1 AND status = 'staging'
         RETURNING *`,
        [id, reason],
      );
      return rows[0] ?? null;
    },

    async listStagingForRecovery() {
      try {
        return await sql.unsafe<StagingRecoveryRow[]>(
          `SELECT w.*, r.status AS local_run_status
           FROM chisabot_workers w
           LEFT JOIN chisabot_local_runs r
             ON r.thread_id = w.parent_thread_id AND r.run_id = w.demoted_from_run_id
           WHERE w.status = 'staging'
           ORDER BY w.created_at ASC`,
        );
      } catch {
        const rows = await sql.unsafe<WorkerRow[]>(
          "SELECT * FROM chisabot_workers WHERE status = 'staging' ORDER BY created_at ASC",
        );
        return rows.map((row) => ({ ...row, local_run_status: null }));
      }
    },

    async listQueuedLiveWriteAdoptForRecovery() {
      return sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE status = 'queued' AND demotion_mode = 'live_write_adopt' ORDER BY created_at ASC",
      );
    },

    async reconcileAdoptedWriteOpsOnCrash(workerId) {
      try {
        const marked = await sql.unsafe<{ id: string }[]>(
          `UPDATE chisabot_tool_operations
           SET status = 'outcome_unknown', updated_at = now()
           WHERE adopted_by_worker_id = $1 AND status = 'dispatching'
           RETURNING id`,
          [workerId],
        );
        const unknown = await sql.unsafe<{ id: string }[]>(
          `SELECT id FROM chisabot_tool_operations
           WHERE adopted_by_worker_id = $1 AND status = 'outcome_unknown'`,
          [workerId],
        );
        const markedIds = marked.map((r) => r.id);
        const markedSet = new Set(markedIds);
        return {
          markedUnknownIds: markedIds,
          alreadyUnknownIds: unknown
            .map((r) => r.id)
            .filter((id) => !markedSet.has(id)),
        };
      } catch {
        return { markedUnknownIds: [], alreadyUnknownIds: [] };
      }
    },

    async readAdoptedToolOp(operationId) {
      try {
        const rows = await sql.unsafe<AdoptedToolOperationRow[]>(
          "SELECT id, status, tool_name, result FROM chisabot_tool_operations WHERE id = $1 LIMIT 1",
          [operationId],
        );
        return rows[0] ?? null;
      } catch {
        return null;
      }
    },

    async markWaitingWithStep(id, step, plan) {
      const rows = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_workers
         SET status = 'waiting',
             step = $2,
             plan = coalesce($3::text::jsonb, plan),
             updated_at = now()
         WHERE id = $1 AND status IN ('queued', 'running')
         RETURNING id`,
        [id, step, plan ? JSON.stringify(plan) : null],
      );
      return rows.length > 0;
    },

    async requeueWaitingWorker(id, suffix) {
      const rows = suffix
        ? await sql.unsafe<WorkerRow[]>(
            `UPDATE chisabot_workers
             SET status = 'queued',
                 task = task || $2,
                 step = '审批已处理，继续执行',
                 updated_at = now()
             WHERE id = $1 AND status = 'waiting'
             RETURNING *`,
            [id, suffix],
          )
        : await sql.unsafe<WorkerRow[]>(
            `UPDATE chisabot_workers
             SET status = 'queued',
                 step = '审批已处理，继续执行',
                 updated_at = now()
             WHERE id = $1 AND status = 'waiting'
             RETURNING *`,
            [id],
          );
      return rows[0] ?? null;
    },

    async registerPendingDshDisposal(input) {
      try {
        await sql.unsafe(
          `INSERT INTO chisabot_dsh_pending_disposals
            (target_id, session_id, target_json, actor_id, run_id, attempts, max_attempts, last_error, created_at, updated_at)
           VALUES ($1, $2, $3::text::jsonb, $4, $5, 0, 12, $6, now(), now())
           ON CONFLICT (target_id, session_id)
           DO UPDATE SET
             target_json = EXCLUDED.target_json,
             run_id = EXCLUDED.run_id,
             last_error = EXCLUDED.last_error,
             updated_at = now()`,
          [
            input.target.id,
            input.sessionId,
            JSON.stringify(input.target),
            input.actorId,
            input.runId,
            input.lastError ?? null,
          ],
        );
      } catch {
        // 隔离测试环境未创建 chisabot_dsh_pending_disposals 时静默降级
      }
    },

    async countActiveForOwner(ownerUserId) {
      const rows = await sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_workers WHERE owner_user_id = $1 AND status IN ('queued', 'running', 'waiting')",
        [ownerUserId],
      );
      return rows[0]?.n ?? 0;
    },

    async insertQueued(input) {
      const dispatchKey = input.dispatchKey?.trim() || null;
      const rows = dispatchKey
        ? await sql.unsafe<WorkerRow[]>(
            `INSERT INTO chisabot_workers (id, owner_user_id, parent_thread_id, agent_id, thread_id, title, task, status, plan, origin_message_id, origin_message_excerpt, dispatch_key, task_input)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8::text::jsonb, $9, $10, $11, $12::text::jsonb)
             ON CONFLICT (dispatch_key) WHERE dispatch_key IS NOT NULL AND status <> 'cancelled' DO NOTHING
             RETURNING *`,
            [
              input.id,
              input.ownerUserId,
              input.parentThreadId,
              input.agentId,
              input.threadId,
              input.title,
              input.task,
              JSON.stringify(input.plan),
              input.originMessageId ?? null,
              input.originMessageExcerpt ?? null,
              dispatchKey,
              input.taskInput ? JSON.stringify(input.taskInput) : null,
            ],
          )
        : await sql.unsafe<WorkerRow[]>(
            `INSERT INTO chisabot_workers (id, owner_user_id, parent_thread_id, agent_id, thread_id, title, task, status, plan, origin_message_id, origin_message_excerpt, dispatch_key, task_input)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8::text::jsonb, $9, $10, NULL, $11::text::jsonb)
             RETURNING *`,
            [
              input.id,
              input.ownerUserId,
              input.parentThreadId,
              input.agentId,
              input.threadId,
              input.title,
              input.task,
              JSON.stringify(input.plan),
              input.originMessageId ?? null,
              input.originMessageExcerpt ?? null,
              input.taskInput ? JSON.stringify(input.taskInput) : null,
            ],
          );
      return rows[0] ?? null;
    },

    async listQueued(limit) {
      return sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE status = 'queued' ORDER BY created_at LIMIT $1",
        [limit],
      );
    },

    async countActiveByOwner() {
      return sql.unsafe<{ owner_user_id: string; n: number }[]>(
        "SELECT owner_user_id, count(*)::int AS n FROM chisabot_workers WHERE status IN ('running', 'waiting') GROUP BY owner_user_id",
      );
    },

    async claimQueued(id, firstStep) {
      const claimed = await sql.unsafe<{ id: string }[]>(
        "UPDATE chisabot_workers SET status = 'running', started_at = COALESCE(started_at, now()), step = $2, updated_at = now() WHERE id = $1 AND status = 'queued' RETURNING id",
        [id, firstStep],
      );
      return claimed.length > 0;
    },

    async listActiveForRecovery() {
      return sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE status IN ('running','waiting')",
      );
    },

    async updateLiveProgress(id, step, plan) {
      const rows = await sql.unsafe<{ id: string }[]>(
        "UPDATE chisabot_workers SET step = $2, plan = $3::text::jsonb, updated_at = now() WHERE id = $1 AND status IN ('queued', 'running') RETURNING id",
        [id, step, JSON.stringify(plan)],
      );
      return rows.length > 0;
    },

    async updatePlanDirect(id, plan) {
      const rows = await sql.unsafe<{ owner_user_id: string }[]>(
        "UPDATE chisabot_workers SET plan = $2::text::jsonb, updated_at = now() WHERE id = $1 RETURNING owner_user_id",
        [id, JSON.stringify(plan)],
      );
      return rows[0]?.owner_user_id ?? null;
    },

    async markWaiting(id, plan) {
      await sql.unsafe(
        "UPDATE chisabot_workers SET status='waiting',step='等待你的确认',plan=coalesce($2::text::jsonb,plan),updated_at=now() WHERE id=$1 AND status='running'",
        [id, plan ? JSON.stringify(plan) : null],
      );
    },

    async updateRecoveryStatus(id, status) {
      await sql.unsafe(
        "UPDATE chisabot_workers SET status=$2,updated_at=now() WHERE id=$1 AND status IN ('running','waiting')",
        [id, status],
      );
    },

    async settleActive(id, status, fields, plan) {
      const rows = await sql.unsafe<WorkerRow[]>(
        `UPDATE chisabot_workers SET status = $2, result = $3, error = $4, finished_at = now(), updated_at = now(),
         step = $5, plan = coalesce($6::text::jsonb, plan)
         WHERE id = $1 AND status IN ('queued', 'running', 'waiting') RETURNING *`,
        [
          id,
          status,
          fields.result ?? null,
          fields.error ?? null,
          null,
          plan ? JSON.stringify(plan) : null,
        ],
      );
      return rows[0] ?? null;
    },

    async setResultMessageId(id, messageId) {
      await sql.unsafe(
        "UPDATE chisabot_workers SET result_message_id = $2 WHERE id = $1",
        [id, messageId],
      );
    },

    async appendQueuedTask(id, suffix) {
      await sql.unsafe(
        "UPDATE chisabot_workers SET task = task || $2, updated_at = now() WHERE id = $1",
        [id, suffix],
      );
    },

    async cancelActive(id, error, announce) {
      const stopped = await sql.unsafe<WorkerRow[]>(
        `UPDATE chisabot_workers SET status = 'cancelled', finished_at = now(), updated_at = now(), step = NULL, error = $2,
         result_message_id = CASE WHEN $3::boolean THEN 'worker-result-' || id ELSE result_message_id END
         WHERE id = $1 AND status IN ('queued', 'running', 'waiting') RETURNING *`,
        [id, error, announce],
      );
      return stopped[0] ?? null;
    },

    async cancelActiveForAgent(agentId) {
      return sql.unsafe<
        { id: string; thread_id: string; owner_user_id: string }[]
      >(
        `UPDATE chisabot_workers SET status = 'cancelled', finished_at = now(), updated_at = now(), step = NULL
         WHERE agent_id = $1 AND status IN ('queued', 'running', 'waiting') RETURNING id, thread_id, owner_user_id`,
        [agentId],
      );
    },

    async listForOwner(actorId, limit) {
      return sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE owner_user_id = $1 AND status <> 'staging' ORDER BY created_at DESC LIMIT $2",
        [actorId, limit],
      );
    },

    async listForParent(threadId, actorId, limit) {
      return sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE parent_thread_id = $1 AND owner_user_id = $2 AND status <> 'staging' ORDER BY created_at DESC LIMIT $3",
        [threadId, actorId, limit],
      );
    },

    async readLastAssistantText(threadId) {
      const rows = await sql.unsafe<{ messages: Message[] }[]>(
        "SELECT messages FROM chisabot_local_threads WHERE id = $1",
        [threadId],
      );
      const messages = rows[0]?.messages ?? [];
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (!message) continue;
        if (message.role === "user") break;
        const text = textOfContent(message);
        if (message.role === "assistant" && text.trim()) return text;
      }
      return null;
    },

    async requeueInboxMessage(threadId, messageId) {
      await sql.unsafe(
        "UPDATE chisabot_thread_inbox SET status = 'queued', updated_at = now() WHERE thread_id = $1 AND id = $2",
        [threadId, messageId],
      );
    },

    readDurableTurn(ownerUserId, threadId) {
      return readDurableTurn(database, ownerUserId, threadId);
    },

    async readUsageByThreadIds(threadIds) {
      const unique = [...new Set(threadIds.filter(Boolean))];
      const result = new Map<string, WorkerUsageSummary>();
      if (unique.length === 0) return result;
      const rows = await sql.unsafe<
        { thread_id: string; event: Record<string, unknown>; created_at: Date }[]
      >(
        `SELECT thread_id, event, created_at FROM chisabot_local_events
         WHERE thread_id = ANY($1::text[]) AND event->>'type' = 'RUN_FINISHED'
         AND (event ? 'usage' OR event->'metadata' ? 'contextUsage')
         ORDER BY sequence DESC`,
        [makePgArray(unique)],
      );
      const grouped = new Map<
        string,
        { event: Record<string, unknown>; created_at: Date }[]
      >();
      for (const row of rows) {
        const list = grouped.get(row.thread_id) ?? [];
        list.push({ event: row.event, created_at: row.created_at });
        grouped.set(row.thread_id, list);
      }
      for (const [threadId, events] of grouped) {
        const spend = aggregateSessionSpend(events);
        if (!spend) continue;
        const latestModel = spend.recentTurns.find((t) => t.model)?.model;
        result.set(threadId, {
          inputTokens: spend.inputTokens,
          outputTokens: spend.outputTokens,
          totalTokens: spend.totalTokens,
          ...(latestModel ? { model: latestModel } : {}),
          costUsd: spend.costUsd,
          ...(spend.hasUnpricedTurns ? { hasUnpricedTurns: true } : {}),
        });
      }
      return result;
    },

    async sweepOrphans() {
      const workers = await sql.unsafe(
        "DELETE FROM chisabot_workers w WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = w.agent_id) AND w.status NOT IN ('staging', 'queued', 'running', 'waiting') RETURNING id",
      );
      const inbox = await sql.unsafe(
        `DELETE FROM chisabot_thread_inbox i WHERE i.updated_at < now() - interval '1 hour'
         AND NOT EXISTS (SELECT 1 FROM chisabot_local_threads t WHERE t.id = i.thread_id) RETURNING id`,
      );
      return { workers: workers.length, inbox: inbox.length };
    },
  };
}

import type { Message } from "@ag-ui/client";
import { makePgArray } from "drizzle-orm/pg-core";
import { aggregateSessionSpend } from "../context-usage";
import type { Database } from "../db/client";
import { type DurableTurn, readDurableTurn } from "../turns/durable-outcome";
import {
  textOfContent,
  type WorkerPlanStep,
  type WorkerRow,
  type WorkerStatus,
  type WorkerTaskInput,
  type WorkerUsageSummary,
} from "./types";

export type WorkerRepository = {
  ensureTables(): Promise<void>;
  findById(id: string): Promise<WorkerRow | null>;
  findByDispatchKey?(dispatchKey: string): Promise<WorkerRow | null>;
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
    },

    async findById(id) {
      const rows = await sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE id = $1",
        [id],
      );
      return rows[0] ?? null;
    },

    async findByDispatchKey(dispatchKey) {
      const rows = await sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE dispatch_key = $1 AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1",
        [dispatchKey],
      );
      return rows[0] ?? null;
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
        "SELECT * FROM chisabot_workers WHERE owner_user_id = $1 ORDER BY created_at DESC LIMIT $2",
        [actorId, limit],
      );
    },

    async listForParent(threadId, actorId, limit) {
      return sql.unsafe<WorkerRow[]>(
        "SELECT * FROM chisabot_workers WHERE parent_thread_id = $1 AND owner_user_id = $2 ORDER BY created_at DESC LIMIT $3",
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
        "DELETE FROM chisabot_workers w WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = w.agent_id) AND w.status NOT IN ('queued', 'running', 'waiting') RETURNING id",
      );
      const inbox = await sql.unsafe(
        `DELETE FROM chisabot_thread_inbox i WHERE i.updated_at < now() - interval '1 hour'
         AND NOT EXISTS (SELECT 1 FROM chisabot_local_threads t WHERE t.id = i.thread_id) RETURNING id`,
      );
      return { workers: workers.length, inbox: inbox.length };
    },
  };
}

import { AsyncLocalStorage } from "node:async_hooks";
import type { Message } from "@ag-ui/client";
import type {
  QueueHoldReason,
  StatusSnapshot,
  TriageOverrideAction,
} from "../../shared/interaction-protocol";
import { stampMessageCreatedAt } from "../../shared/message-timestamp";
import type { Database } from "./db/client";
import { ensureThreadInboxHandoffColumns } from "./db/ensure-runtime-tables";
import { toIsoString as iso } from "./lib/runtime-helpers";
import { markUntrusted } from "./untrusted-content";
import {
  formatOriginShortCodeHint,
  type OriginMessageCatalog,
} from "./workers/origin-context";

/**
 * 对话收件箱（DESIGN.md §38）：机器人正在回答时用户又发来的消息、后台任务交回来的结果，都先进这里，
 * 不打断正在跑的那一轮，也不被拒绝（以前是 409「Thread already running」）。
 *
 * - 正在跑的那一轮在**每一步之间**（上一步的工具结果回来、下一次调模型之前）把排队的消息读进上下文：
 *   `steerLanguageModel` 包住语言模型，下一次 doStream 的 prompt 末尾插进这些用户消息，并且之后每一步
 *   都插在同一个位置（AI SDK 每步按自己的消息重建 prompt，不插就丢）。
 * - 这一轮结束时还有没读的，同一次运行接着开下一段（local-conversations.ts 的分段循环），用户看到的是
 *   一次连续的回复；客户端那边如果运行已经结束才发现还有排队的，就按普通消息发出去（兜底）。
 * - 每条都有状态：queued（排队）→ read（已读进上下文）→ answered（那一轮正常结束）/ stopped（用户按了
 *   停止）/ owed（那一轮出错或服务重启，还欠一个回答）。withdrawn = 用户撤回，merged = 客户端改成普通发送。
 *   没有一条会被悄悄丢掉。
 */
export type InboxKind = "message" | "worker_result";
export type InboxDeliveryMode = "steer" | "queue";
export type InboxTriageStatus = "revision" | "parallel" | "supplement";
export type InboxStatus =
  | "queued"
  | "held"
  | "paused"
  | "read"
  | "delegated"
  | "answered"
  | "stopped"
  | "owed"
  | "withdrawn"
  | "merged";
export type InboxItem = {
  id: string;
  threadId: string;
  kind: InboxKind;
  deliveryMode: InboxDeliveryMode;
  queueOrder: number;
  holdReason: QueueHoldReason | null;
  routeStrategy: string | null;
  demotedWorkerId: string | null;
  statusSnapshot: StatusSnapshot | null;
  triageStatus: InboxTriageStatus | null;
  triageConfidence: number | null;
  triageWorkerId: string | null;
  message: Message;
  status: InboxStatus;
  runId: string | null;
  createdAt: string;
  readAt: string | null;
  overrideEligible?: boolean;
  overrideAction?: TriageOverrideAction | null;
  overrideExpiresAt?: number | null;
  safeBoundaryRequired?: boolean;
  workerTitle?: string | null;
};

type InboxRow = {
  id: string;
  thread_id: string;
  owner_user_id: string;
  kind: InboxKind;
  delivery_mode?: InboxDeliveryMode | null;
  queue_order?: string | number | bigint | null;
  hold_reason?: string | null;
  route_strategy?: string | null;
  demoted_worker_id?: string | null;
  status_snapshot?: StatusSnapshot | null;
  triage_status?: InboxTriageStatus | null;
  triage_confidence?: number | null;
  triage_worker_id?: string | null;
  message: Message;
  status: InboxStatus;
  run_id: string | null;
  created_at: Date | string;
  read_at: Date | string | null;
  override_eligible?: boolean | null;
  override_action?: string | null;
  override_expires_at?: string | number | bigint | null;
  safe_boundary_required?: boolean | null;
  worker_title?: string | null;
};
const normalizeTriageStatus = (
  value: unknown,
): InboxTriageStatus | null =>
  value === "revision" || value === "parallel" || value === "supplement"
    ? value
    : null;
const normalizeHoldReason = (value: unknown): QueueHoldReason | null =>
  value === "user_stop" ||
  value === "run_error" ||
  value === "server_restart" ||
  value === "demote_aborted"
    ? value
    : null;
const normalizeQueueOrder = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};
const normalizeOverrideAction = (
  value: unknown,
): TriageOverrideAction | null =>
  value === "stop_demoted_worker" ||
  value === "restore_interrupted_to_background" ||
  value === "switch_to_revision" ||
  value === "switch_to_parallel"
    ? value
    : null;
const normalizeOverrideExpiresAt = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};
const item = (row: InboxRow): InboxItem => {
  const routeStrategy =
    typeof row.route_strategy === "string" && row.route_strategy
      ? row.route_strategy
      : null;
  const demotedWorkerId =
    typeof row.demoted_worker_id === "string" && row.demoted_worker_id
      ? row.demoted_worker_id
      : null;
  const triageWorkerId =
    typeof row.triage_worker_id === "string" && row.triage_worker_id
      ? row.triage_worker_id
      : null;
  const createdAt = iso(row.created_at);
  const storedEligible =
    typeof row.override_eligible === "boolean"
      ? row.override_eligible
      : undefined;
  const storedAction = normalizeOverrideAction(row.override_action);
  const storedExpiresAt = normalizeOverrideExpiresAt(
    row.override_expires_at,
  );
  const derivedWorkerId = triageWorkerId ?? demotedWorkerId;
  const derivedEligible =
    row.status === "delegated" ||
    routeStrategy === "delegate_new_to_background"
      ? Boolean(derivedWorkerId)
      : routeStrategy === "demote_current_to_background"
        ? Boolean(demotedWorkerId)
        : false;
  const derivedAction: TriageOverrideAction | null =
    row.status === "delegated" ||
    routeStrategy === "delegate_new_to_background"
      ? derivedEligible
        ? "switch_to_revision"
        : null
      : routeStrategy === "demote_current_to_background"
        ? derivedEligible
          ? "stop_demoted_worker"
          : null
        : null;
  const createdMs = Date.parse(createdAt);
  const derivedExpiresAt =
    derivedEligible && Number.isFinite(createdMs)
      ? createdMs + 15_000
      : null;
  const overrideEligible = storedEligible ?? derivedEligible;
  const overrideAction = storedAction ?? derivedAction;
  const overrideExpiresAt =
    storedExpiresAt ?? (overrideEligible ? derivedExpiresAt : null);
  return {
    id: row.id,
    threadId: row.thread_id,
    kind: row.kind,
    deliveryMode: row.delivery_mode === "queue" ? "queue" : "steer",
    queueOrder: normalizeQueueOrder(row.queue_order),
    holdReason: normalizeHoldReason(row.hold_reason),
    routeStrategy,
    demotedWorkerId,
    statusSnapshot:
      row.status_snapshot && typeof row.status_snapshot === "object"
        ? row.status_snapshot
        : null,
    triageStatus: normalizeTriageStatus(row.triage_status),
    triageConfidence:
      typeof row.triage_confidence === "number" &&
      Number.isFinite(row.triage_confidence)
        ? row.triage_confidence
        : null,
    triageWorkerId,
    message: row.message,
    status: row.status,
    runId: row.run_id,
    createdAt,
    readAt: iso(row.read_at),
    overrideEligible,
    overrideAction,
    overrideExpiresAt,
    safeBoundaryRequired: Boolean(row.safe_boundary_required),
    workerTitle:
      typeof row.worker_title === "string" && row.worker_title
        ? row.worker_title
        : null,
  };
};

/** 一条排队消息最多这么长（和普通输入框一样，太长的请走附件）。 */
export const INBOX_TEXT_LIMIT = 20_000;
/** 一个对话里同时排队的上限，防止刷屏把一轮撑爆。 */
export const INBOX_QUEUE_LIMIT = 20;

export class ThreadInbox {
  constructor(private readonly database: Database) {}

  async ensure() {
    await this.database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_thread_inbox (
      thread_id text NOT NULL, id text NOT NULL, owner_user_id text NOT NULL,
      kind text NOT NULL DEFAULT 'message', delivery_mode text NOT NULL DEFAULT 'steer',
      triage_status text, triage_confidence double precision, triage_worker_id text,
      message jsonb NOT NULL,
      status text NOT NULL DEFAULT 'queued', run_id text,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(), read_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (thread_id, id)
    )`);
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS delivery_mode text NOT NULL DEFAULT 'steer'",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS triage_status text",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS triage_confidence double precision",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS triage_worker_id text",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS override_eligible boolean",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS override_action text",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS override_expires_at bigint",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS safe_boundary_required boolean",
    );
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS worker_title text",
    );
    await this.database.$client.unsafe(
      "CREATE INDEX IF NOT EXISTS chisabot_thread_inbox_status ON chisabot_thread_inbox(thread_id, status, created_at)",
    );
    // Like inbox rows, control is also used by workers before the local thread is created.
    // Thread deletion and Bot purge remove it explicitly rather than imposing an FK here.
    await this.database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_thread_inbox_control (
      thread_id text PRIMARY KEY, paused boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await this.database.$client.unsafe(
      "ALTER TABLE chisabot_thread_inbox_control ADD COLUMN IF NOT EXISTS stop_generation bigint NOT NULL DEFAULT 0",
    );
    await ensureThreadInboxHandoffColumns(this.database.$client);
  }

  /** One durable row serializes pause, late enqueue, claim and explicit send across devices. */
  private async locked<T>(
    threadId: string,
    action: (sql: Database["$client"], paused: boolean) => Promise<T>,
  ): Promise<T> {
    return this.database.$client.begin(async (sql) => {
      await sql.unsafe(
        "INSERT INTO chisabot_thread_inbox_control (thread_id) VALUES ($1) ON CONFLICT DO NOTHING",
        [threadId],
      );
      const [state] = await sql.unsafe<{ paused: boolean }[]>(
        "SELECT paused FROM chisabot_thread_inbox_control WHERE thread_id = $1 FOR UPDATE",
        [threadId],
      );
      return action(
        sql as unknown as Database["$client"],
        Boolean(state?.paused),
      );
    }) as Promise<T>;
  }

  async isPaused(threadId: string): Promise<boolean> {
    const [row] = await this.database.$client.unsafe<{ paused: boolean }[]>(
      "SELECT paused FROM chisabot_thread_inbox_control WHERE thread_id = $1",
      [threadId],
    );
    return Boolean(row?.paused);
  }

  /** Stop/error holds unseen supplements & moves queued QueueDock items to held without deadlocking. */
  async pause(
    threadId: string,
    runId?: string,
    holdReason: QueueHoldReason = "user_stop",
  ) {
    await this.locked(threadId, async (sql) => {
      // A successor may have claimed the thread while Stop was waiting on the journal.
      // Serialize this check with startExplicitTurn, so it cannot re-pause that successor.
      if (runId !== undefined) {
        const [successor] = await sql.unsafe(
          "SELECT 1 FROM chisabot_local_threads WHERE id=$1 AND run_id<>$2",
          [threadId, runId],
        );
        if (successor) return;
      }
      // QueueDock items transition to explicit 'held' with hold_reason (editable/resumable, never deadlocked).
      await sql.unsafe(
        `UPDATE chisabot_thread_inbox
         SET status = 'held', hold_reason = $2, updated_at = now()
         WHERE thread_id = $1 AND delivery_mode = 'queue' AND status IN ('queued', 'owed', 'stopped')`,
        [threadId, holdReason],
      );
      await sql.unsafe(
        `UPDATE chisabot_thread_inbox
         SET status = 'paused', hold_reason = $2, updated_at = now()
         WHERE thread_id = $1 AND delivery_mode <> 'queue' AND status IN ('queued', 'owed', 'stopped')`,
        [threadId, holdReason],
      );
      await sql.unsafe(
        "UPDATE chisabot_thread_inbox_control SET paused = true, stop_generation = stop_generation + 1, updated_at = now() WHERE thread_id = $1",
        [threadId],
      );
    });
  }

  async stopGeneration(threadId: string): Promise<number> {
    const [row] = await this.database.$client.unsafe<
      { stop_generation: string | number | bigint | null }[]
    >(
      "SELECT stop_generation FROM chisabot_thread_inbox_control WHERE thread_id = $1",
      [threadId],
    );
    return normalizeQueueOrder(row?.stop_generation ?? 0);
  }

  /** Explicitly hold queued QueueDock items without locking chisabot_thread_inbox_control.paused. */
  async holdQueued(
    threadId: string,
    reason: QueueHoldReason,
    runId?: string,
  ): Promise<number> {
    return this.locked(threadId, async (sql) => {
      if (runId !== undefined) {
        const [successor] = await sql.unsafe(
          "SELECT 1 FROM chisabot_local_threads WHERE id=$1 AND run_id<>$2",
          [threadId, runId],
        );
        if (successor) return 0;
      }
      const rows = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'held', hold_reason = $2, updated_at = now()
         WHERE thread_id = $1 AND delivery_mode = 'queue' AND status = 'queued'
         RETURNING id`,
        [threadId, reason],
      );
      return rows.length;
    });
  }

  /** A fresh explicit user turn permits future supplements, without resuming old paused rows. */
  async startExplicitTurn(threadId: string) {
    await this.locked(threadId, async (sql) => {
      await sql.unsafe(
        "UPDATE chisabot_thread_inbox_control SET paused = false, updated_at = now() WHERE thread_id = $1",
        [threadId],
      );
    });
  }

  /** Toggle only the thread-level pause bit, leaving pending rows untouched. */
  async setPaused(threadId: string, paused: boolean) {
    await this.locked(threadId, async (sql) => {
      await sql.unsafe(
        "UPDATE chisabot_thread_inbox_control SET paused = $2, updated_at = now() WHERE thread_id = $1",
        [threadId, paused],
      );
    });
  }

  /** The user sends exactly one paused row again as a new message; no old tool call is replayed. */
  async resumeOne(
    threadId: string,
    sourceId: string,
    runId: string,
  ): Promise<Message | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox SET status = 'read', run_id = $3,
        read_at = now(), updated_at = now() WHERE thread_id = $1 AND id = $2 AND status IN ('paused', 'owed', 'stopped') RETURNING *`,
        [threadId, sourceId, runId],
      );
      return row?.message ?? null;
    });
  }

  async heldIds(threadId: string): Promise<Set<string>> {
    const rows = await this.database.$client.unsafe<{ id: string }[]>(
      "SELECT id FROM chisabot_thread_inbox WHERE thread_id = $1 AND status IN ('held', 'paused', 'owed', 'stopped')",
      [threadId],
    );
    return new Set(rows.map((row) => row.id));
  }

  /** 同一个 id 的重试不改变暂停状态。默认投递模式收口为直插 `steer`。 */
  async enqueue(input: {
    threadId: string;
    ownerUserId: string;
    message: Message;
    kind?: InboxKind;
    deliveryMode?: InboxDeliveryMode;
    routeStrategy?: string | null;
    demotedWorkerId?: string | null;
    statusSnapshot?: StatusSnapshot | null;
    holdReason?: QueueHoldReason | null;
    triageStatus?: InboxTriageStatus | null;
    triageConfidence?: number | null;
    triageWorkerId?: string | null;
    initialStatus?: "queued" | "held" | "delegated" | "answered";
    runId?: string | null;
    overrideEligible?: boolean | null;
    overrideAction?: TriageOverrideAction | null;
    overrideExpiresAt?: number | null;
    safeBoundaryRequired?: boolean | null;
    workerTitle?: string | null;
    beforeInsert?: (sql: Database["$client"]) => Promise<void>;
  }): Promise<boolean> {
    return this.locked(input.threadId, async (sql, paused) => {
      const existing = await sql.unsafe(
        "SELECT id FROM chisabot_thread_inbox WHERE thread_id = $1 AND id = $2",
        [input.threadId, input.message.id],
      );
      const deliveryMode = input.deliveryMode ?? "steer";
      if (existing.length) {
        // Older background-delivery fallbacks may have changed this row back to queued.
        if (paused) {
          const holdReason = input.holdReason ?? "user_stop";
          if (deliveryMode === "queue")
            await sql.unsafe(
              "UPDATE chisabot_thread_inbox SET status = 'held', hold_reason = coalesce(hold_reason, $3), updated_at = now() WHERE thread_id = $1 AND id = $2 AND status IN ('queued', 'owed', 'stopped')",
              [input.threadId, input.message.id, holdReason],
            );
          else
            await sql.unsafe(
              "UPDATE chisabot_thread_inbox SET status = 'paused', hold_reason = coalesce(hold_reason, $3), updated_at = now() WHERE thread_id = $1 AND id = $2 AND status IN ('queued', 'owed', 'stopped')",
              [input.threadId, input.message.id, holdReason],
            );
        }
        return false;
      }
      const [queued] = await sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_thread_inbox WHERE thread_id = $1 AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')",
        [input.threadId],
      );
      if ((queued?.n ?? 0) >= INBOX_QUEUE_LIMIT)
        throw new Error("排队的消息太多了，请先发送或撤回保留的消息。");
      await input.beforeInsert?.(sql);
      const [orderRow] = await sql.unsafe<{ next_order: string | number }[]>(
        "SELECT COALESCE(MAX(queue_order), 0) + 1 AS next_order FROM chisabot_thread_inbox WHERE thread_id = $1",
        [input.threadId],
      );
      const nextOrder = normalizeQueueOrder(orderRow?.next_order ?? 1);
      const stamped = stampMessageCreatedAt(input.message);
      const status: InboxStatus =
        input.initialStatus === "delegated"
          ? "delegated"
          : input.initialStatus === "answered"
            ? "answered"
            : input.initialStatus === "held"
              ? "held"
              : paused
                ? deliveryMode === "queue"
                  ? "held"
                  : "paused"
                : "queued";
      const holdReason =
        input.holdReason ??
        (status === "held" || status === "paused" ? "user_stop" : null);
      const rows = await sql.unsafe(
        `INSERT INTO chisabot_thread_inbox (
           thread_id, id, owner_user_id, kind, delivery_mode, queue_order,
           hold_reason, route_strategy, demoted_worker_id, status_snapshot,
           triage_status, triage_confidence, triage_worker_id, message, status, run_id,
           override_eligible, override_action, override_expires_at,
           safe_boundary_required, worker_title
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text::jsonb, $11, $12, $13, $14::text::jsonb, $15, $16,
           $17, $18, $19, $20, $21)
         ON CONFLICT (thread_id, id) DO NOTHING RETURNING id`,
        [
          input.threadId,
          stamped.id,
          input.ownerUserId,
          input.kind ?? "message",
          deliveryMode,
          nextOrder,
          holdReason,
          input.routeStrategy ?? null,
          input.demotedWorkerId ?? null,
          input.statusSnapshot ? JSON.stringify(input.statusSnapshot) : null,
          input.triageStatus ?? null,
          typeof input.triageConfidence === "number"
            ? input.triageConfidence
            : null,
          input.triageWorkerId ?? null,
          JSON.stringify(stamped),
          status,
          input.runId ?? null,
          input.overrideEligible ?? null,
          input.overrideAction ?? null,
          input.overrideExpiresAt ?? null,
          input.safeBoundaryRequired ?? null,
          input.workerTitle ?? null,
        ],
      );
      return rows.length > 0;
    });
  }

  /** 记录一条零打扰 status_check 快照（不写入 chisabot_local_threads.messages，供刷新恢复瞬态状态卡）。 */
  async recordStatusCheck(input: {
    threadId: string;
    ownerUserId: string;
    message: Message;
    statusSnapshot: StatusSnapshot;
    confidence?: number;
    runId?: string | null;
  }): Promise<InboxItem | null> {
    await this.enqueue({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      message: input.message,
      kind: "message",
      deliveryMode: "steer",
      routeStrategy: "status_check",
      statusSnapshot: input.statusSnapshot,
      triageStatus: "supplement",
      triageConfidence: input.confidence ?? 0.95,
      initialStatus: "answered",
      runId: input.runId ?? null,
    });
    return this.get(input.threadId, input.message.id);
  }

  async queued(threadId: string): Promise<InboxItem[]> {
    const rows = await this.database.$client.unsafe<InboxRow[]>(
      "SELECT * FROM chisabot_thread_inbox WHERE thread_id = $1 AND status = 'queued' ORDER BY queue_order ASC, created_at ASC, id ASC",
      [threadId],
    );
    return rows.map(item);
  }

  /** 查看队首下一条待消费队列消息（只读，不修改状态）。 */
  async peekNextQueued(threadId: string): Promise<InboxItem | null> {
    const [row] = await this.database.$client.unsafe<InboxRow[]>(
      `SELECT * FROM chisabot_thread_inbox
       WHERE thread_id = $1 AND status = 'queued'
       ORDER BY queue_order ASC, created_at ASC, id ASC
       LIMIT 1`,
      [threadId],
    );
    return row ? item(row) : null;
  }

  /** 原子弹出队首 1 条 FIFO 排队消息（Queue Mode 逐条顺序排空，对齐 dsbot next-turn 语义）。 */
  async claimNextQueued(
    threadId: string,
    runId: string,
    expectedItemId?: string,
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql, paused) => {
      if (paused) return null;
      const [preferred] = expectedItemId
        ? await sql.unsafe<InboxRow[]>(
            `SELECT * FROM chisabot_thread_inbox
             WHERE thread_id = $1 AND id = $2 AND status = 'queued'
             LIMIT 1`,
            [threadId, expectedItemId],
          )
        : [];
      const [candidate] =
        preferred !== undefined
          ? [preferred]
          : await sql.unsafe<InboxRow[]>(
              `SELECT * FROM chisabot_thread_inbox
               WHERE thread_id = $1 AND status = 'queued'
               ORDER BY queue_order ASC, created_at ASC, id ASC
               LIMIT 1`,
              [threadId],
            );
      if (!candidate) return null;
      const [updated] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'read', run_id = $3, read_at = now(), hold_reason = NULL, updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND status = 'queued'
         RETURNING *`,
        [threadId, candidate.id, runId],
      );
      return updated ? item(updated) : null;
    });
  }

  /** 原子认领指定排队/保持消息（供空闲态 promote_now / resume_queue 服务端直发）。 */
  async claimItemById(
    threadId: string,
    id: string,
    ownerUserId: string,
    runId: string,
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [updated] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'read', run_id = $4, read_at = now(), updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3
           AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')
         RETURNING *`,
        [threadId, id, ownerUserId, runId],
      );
      return updated ? item(updated) : null;
    });
  }

  /** 原子重排队列中某条待发/保持消息的位置（PATCH /inbox action: "move"）。 */
  async moveQueued(
    threadId: string,
    id: string,
    ownerUserId: string,
    toIndex: number,
  ): Promise<InboxItem[] | null> {
    if (!Number.isSafeInteger(toIndex)) return null;
    return this.locked(threadId, async (sql) => {
      const rows = await sql.unsafe<InboxRow[]>(
        `SELECT * FROM chisabot_thread_inbox
         WHERE thread_id = $1 AND owner_user_id = $2
           AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')
         ORDER BY queue_order ASC, created_at ASC, id ASC`,
        [threadId, ownerUserId],
      );
      const currentIndex = rows.findIndex((row) => row.id === id);
      if (currentIndex < 0) return null;
      const clamped = Math.max(0, Math.min(rows.length - 1, toIndex));
      const reordered = [...rows];
      const [moved] = reordered.splice(currentIndex, 1);
      if (!moved) return null;
      reordered.splice(clamped, 0, moved);
      const updatedItems: InboxItem[] = [];
      for (let idx = 0; idx < reordered.length; idx++) {
        const target = reordered[idx];
        if (!target) continue;
        const nextOrder = idx + 1;
        const [updated] = await sql.unsafe<InboxRow[]>(
          `UPDATE chisabot_thread_inbox
           SET queue_order = $3, updated_at = now()
           WHERE thread_id = $1 AND id = $2
           RETURNING *`,
          [threadId, target.id, nextOrder],
        );
        if (updated) updatedItems.push(item(updated));
      }
      return updatedItems;
    });
  }

  /** 恢复被保持（held）的队列项回到 queued 态；若指定 id，则将其置顶优先发送。 */
  async resumeHeld(
    threadId: string,
    ownerUserId: string,
    preferredId?: string,
  ): Promise<InboxItem[]> {
    return this.locked(threadId, async (sql) => {
      await sql.unsafe(
        "UPDATE chisabot_thread_inbox_control SET paused = false, updated_at = now() WHERE thread_id = $1",
        [threadId],
      );
      const resumed = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'queued', hold_reason = NULL, updated_at = now()
         WHERE thread_id = $1 AND owner_user_id = $2 AND status IN ('held', 'paused', 'owed', 'stopped')
         RETURNING *`,
        [threadId, ownerUserId],
      );
      if (preferredId) {
        const [minRow] = await sql.unsafe<{ min_order: string | number }[]>(
          "SELECT COALESCE(MIN(queue_order), 1) AS min_order FROM chisabot_thread_inbox WHERE thread_id = $1 AND status = 'queued'",
          [threadId],
        );
        const topOrder = normalizeQueueOrder(minRow?.min_order ?? 1) - 1;
        await sql.unsafe(
          `UPDATE chisabot_thread_inbox
           SET queue_order = $4, updated_at = now()
           WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3 AND status = 'queued'`,
          [threadId, preferredId, ownerUserId, topOrder],
        );
      }
      if (!resumed.length) return [];
      const rows = await sql.unsafe<InboxRow[]>(
        `SELECT * FROM chisabot_thread_inbox
         WHERE thread_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
         ORDER BY queue_order ASC, created_at ASC, id ASC`,
        [threadId, JSON.stringify(resumed.map((row) => row.id))],
      );
      return rows.map(item);
    });
  }

  /** 清空所有待发/保持态（queued/held/paused/owed/stopped）消息并取消关联命令。 */
  async clearHeld(
    threadId: string,
    ownerUserId: string,
  ): Promise<
    { id: string; deliveryMode: InboxDeliveryMode; status: InboxStatus }[]
  > {
    return this.locked(threadId, async (sql) => {
      await sql.unsafe(
        "UPDATE chisabot_thread_inbox_control SET paused = false, updated_at = now() WHERE thread_id = $1",
        [threadId],
      );
      const rows = await sql.unsafe<
        { id: string; delivery_mode: InboxDeliveryMode | null; status: InboxStatus }[]
      >(
        `SELECT id, delivery_mode, status FROM chisabot_thread_inbox
         WHERE thread_id = $1 AND owner_user_id = $2
           AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')
         FOR UPDATE`,
        [threadId, ownerUserId],
      );
      if (rows.length) {
        await sql.unsafe(
          `UPDATE chisabot_thread_inbox
           SET status = 'withdrawn', hold_reason = NULL, updated_at = now()
           WHERE thread_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
          [threadId, JSON.stringify(rows.map((row) => row.id))],
        );
        await sql.unsafe(
          `UPDATE chisabot_conversation_commands SET status = 'stopped', updated_at = now()
           WHERE thread_id = $1 AND command_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
             AND status IN ('accepted', 'queued', 'dispatched')`,
          [threadId, JSON.stringify(rows.map((row) => row.id))],
        );
      }
      return rows.map((row) => ({
        id: row.id,
        deliveryMode: row.delivery_mode === "queue" ? "queue" : "steer",
        status: row.status,
      }));
    });
  }

  /** 把排队的（或仅即时引导消息）标成「已读」并归到这次运行，按进队顺序返回。 */
  async claim(
    threadId: string,
    runId: string,
    options?: { mode?: "steer" | "all"; isolateWorkerResult?: boolean },
  ): Promise<InboxItem[]> {
    return this.locked(threadId, async (sql, paused) => {
      if (paused && options?.mode !== "all") return [];
      // 关键不变量（#13 §2E）：步边界 steer 严禁认领 worker_result 或 delivery_mode='queue'，
      // 防止后台子代理完成结果粗暴闯入正在进行的前台主回复！
      if (options?.isolateWorkerResult) {
        const candidates =
          options.mode === "steer"
            ? await sql.unsafe<{ id: string; kind: InboxKind }[]>(
                `SELECT id, kind FROM chisabot_thread_inbox
                 WHERE thread_id = $1 AND status = 'queued' AND delivery_mode = 'steer' AND kind = 'message'
                 ORDER BY queue_order ASC, created_at ASC, id ASC`,
                [threadId],
              )
            : await sql.unsafe<{ id: string; kind: InboxKind }[]>(
                `SELECT id, kind FROM chisabot_thread_inbox
                 WHERE thread_id = $1 AND status = 'queued'
                 ORDER BY queue_order ASC, created_at ASC, id ASC`,
                [threadId],
              );
        if (!candidates.length) return [];
        // 后台任务回流严格按单个 worker 交付隔离认领，确保多个并行完成的结果不会在同一步混用单一来源引用。
        const selectedIds: string[] = [];
        if (candidates[0]?.kind === "worker_result") {
          selectedIds.push(candidates[0].id);
        } else {
          for (const candidate of candidates) {
            if (candidate.kind === "worker_result") break;
            selectedIds.push(candidate.id);
          }
        }
        if (!selectedIds.length) return [];
        const rows = await sql.unsafe<InboxRow[]>(
          `UPDATE chisabot_thread_inbox SET status = 'read', run_id = $2, read_at = now(), updated_at = now()
           WHERE thread_id = $1 AND status = 'queued'
             AND id IN (SELECT jsonb_array_elements_text($3::text::jsonb))
           RETURNING *`,
          [threadId, runId, JSON.stringify(selectedIds)],
        );
        return rows
          .map(item)
          .sort(
            (a, b) =>
              a.queueOrder - b.queueOrder ||
              a.createdAt.localeCompare(b.createdAt) ||
              a.id.localeCompare(b.id),
          );
      }
      const rows =
        options?.mode === "steer"
          ? await sql.unsafe<InboxRow[]>(
              `UPDATE chisabot_thread_inbox SET status = 'read', run_id = $2, read_at = now(), updated_at = now()
               WHERE thread_id = $1 AND status = 'queued' AND delivery_mode = 'steer' AND kind = 'message' RETURNING *`,
              [threadId, runId],
            )
          : await sql.unsafe<InboxRow[]>(
              `UPDATE chisabot_thread_inbox SET status = 'read', run_id = $2, read_at = now(), updated_at = now()
               WHERE thread_id = $1 AND status = 'queued' RETURNING *`,
              [threadId, runId],
            );
      return rows
        .map(item)
        .sort(
          (a, b) =>
            a.queueOrder - b.queueOrder ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id),
        );
    });
  }

  async updatePending(
    threadId: string,
    id: string,
    ownerUserId: string,
    patch: {
      deliveryMode?: InboxDeliveryMode;
      message?: Message;
      allowRead?: boolean;
      routeStrategy?: string | null;
      demotedWorkerId?: string | null;
    },
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        patch.allowRead
          ? `UPDATE chisabot_thread_inbox
             SET delivery_mode = coalesce($4, delivery_mode),
                 message = coalesce($5::text::jsonb, message),
                 route_strategy = coalesce($6, route_strategy),
                 demoted_worker_id = coalesce($7, demoted_worker_id),
                 updated_at = now()
             WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3 AND status IN ('queued', 'held', 'paused', 'read')
             RETURNING *`
          : `UPDATE chisabot_thread_inbox
             SET delivery_mode = coalesce($4, delivery_mode),
                 message = coalesce($5::text::jsonb, message),
                 route_strategy = coalesce($6, route_strategy),
                 demoted_worker_id = coalesce($7, demoted_worker_id),
                 updated_at = now()
             WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3 AND status IN ('queued', 'held', 'paused')
             RETURNING *`,
        [
          threadId,
          id,
          ownerUserId,
          patch.deliveryMode ?? null,
          patch.message
            ? JSON.stringify(stampMessageCreatedAt(patch.message))
            : null,
          patch.routeStrategy ?? null,
          patch.demotedWorkerId ?? null,
        ],
      );
      return row ? item(row) : null;
    });
  }

  /** 把 held/paused/owed/stopped 行原子恢复为 queued，供立刻发送/显式恢复使用。 */
  async promoteToQueued(
    threadId: string,
    id: string,
    ownerUserId: string,
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'queued', hold_reason = NULL, updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3
           AND status IN ('held', 'paused', 'owed', 'stopped')
         RETURNING *`,
        [threadId, id, ownerUserId],
      );
      return row ? item(row) : null;
    });
  }

  /** 把已存在的待发项结算为 status_check 已回答，避免它继续留在队列里被当作普通消息执行。 */
  async settleStatusCheck(
    threadId: string,
    id: string,
    ownerUserId: string,
    input: {
      statusSnapshot: StatusSnapshot;
      confidence: number;
      runId?: string | null;
    },
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'answered', hold_reason = NULL, route_strategy = 'status_check',
             status_snapshot = $4::text::jsonb, triage_status = 'supplement',
             triage_confidence = $5, run_id = coalesce($6, run_id),
             override_eligible = false, override_action = NULL, override_expires_at = NULL,
             safe_boundary_required = false, updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3
           AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')
         RETURNING *`,
        [
          threadId,
          id,
          ownerUserId,
          JSON.stringify(input.statusSnapshot),
          input.confidence,
          input.runId ?? null,
        ],
      );
      return row ? item(row) : null;
    });
  }

  /** 派发失败时把已 claim 的行恢复为待发/保持态（仅当它仍属于这次失败的 run）。 */
  async restoreClaimed(
    threadId: string,
    id: string,
    runId: string,
    status: "queued" | "held" | "paused",
    holdReason?: QueueHoldReason,
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql, paused) => {
      const finalStatus = paused && status === "queued" ? "held" : status;
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = $4, run_id = NULL, read_at = NULL,
             hold_reason = CASE WHEN $4 IN ('held', 'paused') THEN coalesce(hold_reason, $5, 'run_error') ELSE NULL END,
             updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND run_id = $3 AND status = 'read'
         RETURNING *`,
        [threadId, id, runId, finalStatus, holdReason ?? null],
      );
      return row ? item(row) : null;
    });
  }

  /** 把队列里尚未被认领的 steer 行转为 held（暂停/停止竞态兜底）。 */
  async holdQueuedSteer(
    threadId: string,
    reason: QueueHoldReason = "user_stop",
  ): Promise<number> {
    return this.locked(threadId, async (sql) => {
      const rows = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'held', hold_reason = $2, updated_at = now()
         WHERE thread_id = $1 AND delivery_mode <> 'queue' AND status = 'queued'
         RETURNING id`,
        [threadId, reason],
      );
      return rows.length;
    });
  }

  /** 把指定待发项转为 held（暂停态新消息/竞态兜底）。 */
  async holdItem(
    threadId: string,
    id: string,
    ownerUserId: string,
    reason: QueueHoldReason = "user_stop",
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'held', hold_reason = $4, updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3
           AND status IN ('queued', 'paused')
         RETURNING *`,
        [threadId, id, ownerUserId, reason],
      );
      return row ? item(row) : null;
    });
  }

  async withdrawnIds(threadId: string): Promise<Set<string>> {
    const rows = await this.database.$client.unsafe<{ id: string }[]>(
      "SELECT id FROM chisabot_thread_inbox WHERE thread_id = $1 AND status = 'withdrawn'",
      [threadId],
    );
    return new Set(rows.map((row) => row.id));
  }

  async updateTriageContract(
    threadId: string,
    id: string,
    patch: {
      overrideEligible?: boolean | null;
      overrideAction?: TriageOverrideAction | null;
      overrideExpiresAt?: number | null;
      safeBoundaryRequired?: boolean | null;
      workerTitle?: string | null;
    },
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET override_eligible = coalesce($3, override_eligible),
             override_action = coalesce($4, override_action),
             override_expires_at = coalesce($5, override_expires_at),
             safe_boundary_required = coalesce($6, safe_boundary_required),
             worker_title = coalesce($7, worker_title),
             updated_at = now()
         WHERE thread_id = $1 AND id = $2
         RETURNING *`,
        [
          threadId,
          id,
          patch.overrideEligible ?? null,
          patch.overrideAction ?? null,
          patch.overrideExpiresAt ?? null,
          patch.safeBoundaryRequired ?? null,
          patch.workerTitle ?? null,
        ],
      );
      return row ? item(row) : null;
    });
  }

  /** 更新直插消息的结构化分诊元数据（状态、置信度、关联后台任务 ID）。 */
  async updateTriage(
    threadId: string,
    id: string,
    ownerUserId: string,
    patch: {
      triageStatus?: InboxTriageStatus | null;
      triageConfidence?: number | null;
      triageWorkerId?: string | null;
    },
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET triage_status = coalesce($4, triage_status),
             triage_confidence = coalesce($5, triage_confidence),
             triage_worker_id = coalesce($6, triage_worker_id),
             updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3
         RETURNING *`,
        [
          threadId,
          id,
          ownerUserId,
          patch.triageStatus ?? null,
          typeof patch.triageConfidence === "number"
            ? patch.triageConfidence
            : null,
          patch.triageWorkerId ?? null,
        ],
      );
      return row ? item(row) : null;
    });
  }

  /**
   * 原子抢占一条待消费直插消息以派生独立后台任务（status → delegated），
   * 保证主线程 claim() 绝不会再消费同一条 originMessageId。
   */
  async claimForDelegation(
    threadId: string,
    id: string,
    ownerUserId: string,
    options?: { allowRead?: boolean; triageConfidence?: number | null },
  ): Promise<{
    claimed: boolean;
    item: InboxItem | null;
    alreadyDelegated?: boolean;
  }> {
    return this.locked(threadId, async (sql) => {
      const [existing] = await sql.unsafe<InboxRow[]>(
        "SELECT * FROM chisabot_thread_inbox WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3",
        [threadId, id, ownerUserId],
      );
      if (!existing) return { claimed: false, item: null };
      if (existing.status === "delegated") {
        return {
          claimed: false,
          item: item(existing),
          alreadyDelegated: true,
        };
      }
      const allowed = options?.allowRead
        ? existing.status === "queued" || existing.status === "read"
        : existing.status === "queued";
      if (!allowed) return { claimed: false, item: item(existing) };
      const [updated] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'delegated',
             triage_status = 'parallel',
             triage_confidence = coalesce($4, triage_confidence),
             updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3
           AND status = $5
         RETURNING *`,
        [
          threadId,
          id,
          ownerUserId,
          typeof options?.triageConfidence === "number"
            ? options.triageConfidence
            : null,
          existing.status,
        ],
      );
      return {
        claimed: Boolean(updated),
        item: updated ? item(updated) : item(existing),
      };
    });
  }

  async attachDelegatedWorker(
    threadId: string,
    id: string,
    ownerUserId: string,
    workerId: string,
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET triage_worker_id = $4, triage_status = 'parallel', updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3 AND status = 'delegated'
         RETURNING *`,
        [threadId, id, ownerUserId, workerId],
      );
      return row ? item(row) : null;
    });
  }

  async rollbackDelegation(
    threadId: string,
    id: string,
    ownerUserId: string,
  ): Promise<InboxItem | null> {
    return this.locked(threadId, async (sql, paused) => {
      const [row] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = $4, triage_status = 'supplement', triage_worker_id = NULL, updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3 AND status = 'delegated' AND triage_worker_id IS NULL
         RETURNING *`,
        [threadId, id, ownerUserId, paused ? "paused" : "queued"],
      );
      return row ? item(row) : null;
    });
  }

  /** 将已确认取消旧 worker 的并行消息原子切回主线程修订直插通道（调用方必须先确认 worker 已释放执行权）。 */
  async reclaimDelegatedToSteer(
    threadId: string,
    id: string,
    ownerUserId: string,
    options?: { expectedWorkerId?: string | null },
  ): Promise<{ item: InboxItem; previousWorkerId: string | null } | null> {
    return this.locked(threadId, async (sql, paused) => {
      const [existing] = await sql.unsafe<InboxRow[]>(
        "SELECT * FROM chisabot_thread_inbox WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3 AND status = 'delegated'",
        [threadId, id, ownerUserId],
      );
      if (!existing) return null;
      const previousWorkerId = existing.triage_worker_id ?? null;
      if (
        options?.expectedWorkerId !== undefined &&
        previousWorkerId !== options.expectedWorkerId
      ) {
        return null;
      }
      const [updated] = await sql.unsafe<InboxRow[]>(
        `UPDATE chisabot_thread_inbox
         SET status = $4,
             delivery_mode = 'steer',
             triage_status = 'revision',
             triage_confidence = 1,
             triage_worker_id = NULL,
             run_id = NULL,
             updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND owner_user_id = $3 AND status = 'delegated'
           AND ($5::text IS NULL OR triage_worker_id = $5)
         RETURNING *`,
        [
          threadId,
          id,
          ownerUserId,
          paused ? "paused" : "queued",
          options?.expectedWorkerId ?? null,
        ],
      );
      return updated ? { item: item(updated), previousWorkerId } : null;
    });
  }

  /** 客户端把排队的消息改成普通发送了（运行刚好结束）：这些不再由收件箱负责。 */
  async merge(threadId: string, runId: string, ids: readonly string[]) {
    if (!ids.length) return;
    // Bun SQL 的 unsafe 不会把 JS 数组变成 text[]，用 jsonb 展开。
    await this.locked(threadId, async (sql) => {
      await sql.unsafe(
        `UPDATE chisabot_thread_inbox
         SET status = 'read', run_id = $2, read_at = coalesce(read_at, now()),
             hold_reason = NULL, updated_at = now()
         WHERE thread_id = $1 AND status IN ('queued', 'held', 'paused')
         AND id IN (SELECT jsonb_array_elements_text($3::text::jsonb))`,
        [threadId, runId, JSON.stringify(ids)],
      );
    });
  }

  /** 一次运行结束：它读过的消息按结局落定；排队消息在停止/出错时转为可编辑可恢复的 held，不触发 paused 死锁。 */
  async settle(
    threadId: string,
    runId: string,
    outcome: "answered" | "stopped" | "owed",
  ) {
    await this.locked(threadId, async (sql) => {
      if (outcome !== "answered") {
        const holdReason: QueueHoldReason =
          outcome === "stopped" ? "user_stop" : "run_error";
        await sql.unsafe(
          `UPDATE chisabot_thread_inbox
           SET status = 'held', hold_reason = $2, updated_at = now()
           WHERE thread_id = $1 AND delivery_mode = 'queue' AND status IN ('queued', 'owed', 'stopped')`,
          [threadId, holdReason],
        );
        await sql.unsafe(
          `UPDATE chisabot_thread_inbox
           SET status = 'paused', hold_reason = $2, updated_at = now()
           WHERE thread_id = $1 AND delivery_mode <> 'queue' AND status IN ('queued', 'owed', 'stopped')`,
          [threadId, holdReason],
        );
        // A steer row already read into the stopped run was delivered to the model and is in the
        // transcript; it must not come back as a paused QueueDock item. Queue rows stay resumable.
        await sql.unsafe(
          `UPDATE chisabot_thread_inbox
           SET status = CASE WHEN delivery_mode = 'queue' THEN 'held' ELSE 'answered' END,
               hold_reason = $3,
               updated_at = now()
           WHERE thread_id = $1 AND run_id = $2 AND status = 'read'`,
          [threadId, runId, holdReason],
        );
        await sql.unsafe(
          "UPDATE chisabot_thread_inbox_control SET paused = true, updated_at = now() WHERE thread_id = $1",
          [threadId],
        );
        return;
      }
      await sql.unsafe(
        `UPDATE chisabot_thread_inbox SET status = 'answered', hold_reason = NULL, updated_at = now()
         WHERE thread_id = $1 AND run_id = $2 AND status = 'read'`,
        [threadId, runId],
      );
    });
  }

  async withdraw(threadId: string, id: string): Promise<boolean> {
    return this.locked(threadId, async (sql) => {
      const rows = await sql.unsafe(
        `UPDATE chisabot_thread_inbox SET status = 'withdrawn', hold_reason = NULL, updated_at = now()
         WHERE thread_id = $1 AND id = $2 AND status IN ('queued', 'held', 'paused', 'owed', 'stopped') RETURNING id`,
        [threadId, id],
      );
      if (rows.length)
        await sql.unsafe(
          `UPDATE chisabot_conversation_commands SET status = 'stopped', updated_at = now()
           WHERE thread_id = $1 AND command_id = $2 AND status IN ('accepted', 'queued', 'dispatched')`,
          [threadId, id],
        );
      return rows.length > 0;
    });
  }

  /** HTTP withdrawal also reserves absent IDs, so a timed-out POST cannot arrive after withdrawal. */
  async withdrawPending(
    threadId: string,
    id: string,
    ownerUserId: string,
    options?: { allowRead?: boolean },
  ): Promise<boolean> {
    return this.locked(threadId, async (sql) => {
      await sql.unsafe(
        `INSERT INTO chisabot_thread_inbox (thread_id, id, owner_user_id, message, status)
        VALUES ($1, $2, $3, $4::text::jsonb, 'withdrawn') ON CONFLICT (thread_id, id) DO NOTHING`,
        [
          threadId,
          id,
          ownerUserId,
          JSON.stringify({ id, role: "user", content: "" }),
        ],
      );
      const rows = await sql.unsafe(
        options?.allowRead
          ? `UPDATE chisabot_thread_inbox SET status = 'withdrawn', hold_reason = NULL, updated_at = now()
            WHERE thread_id = $1 AND id = $2 AND status IN ('queued', 'held', 'read', 'paused', 'owed', 'stopped', 'withdrawn') RETURNING id`
          : `UPDATE chisabot_thread_inbox SET status = 'withdrawn', hold_reason = NULL, updated_at = now()
            WHERE thread_id = $1 AND id = $2 AND status IN ('queued', 'held', 'paused', 'owed', 'stopped', 'withdrawn') RETURNING id`,
        [threadId, id],
      );
      if (rows.length)
        await sql.unsafe(
          `UPDATE chisabot_conversation_commands SET status = 'stopped', updated_at = now()
           WHERE thread_id = $1 AND command_id = $2 AND status IN ('accepted', 'queued', 'dispatched')`,
          [threadId, id],
        );
      return rows.length > 0;
    });
  }

  async get(threadId: string, id: string): Promise<InboxItem | null> {
    const [row] = await this.database.$client.unsafe<InboxRow[]>(
      "SELECT * FROM chisabot_thread_inbox WHERE thread_id = $1 AND id = $2",
      [threadId, id],
    );
    return row ? item(row) : null;
  }

  async messagesFor(
    threadId: string,
    ids: readonly string[],
  ): Promise<Map<string, Message>> {
    if (!ids.length) return new Map();
    const rows = await this.database.$client.unsafe<
      { id: string; message: Message }[]
    >(
      "SELECT id, message FROM chisabot_thread_inbox WHERE thread_id=$1 AND id IN (SELECT jsonb_array_elements_text($2::text::jsonb))",
      [threadId, JSON.stringify(ids)],
    );
    return new Map(rows.map((row) => [row.id, row.message]));
  }

  /** 界面要看的：还在排队的、保持态的、欠回答的，以及最近 10 分钟内状态变过的（含 status_check 瞬态恢复快照）。 */
  async list(threadId: string): Promise<InboxItem[]> {
    const rows = await this.database.$client.unsafe<InboxRow[]>(
      `SELECT * FROM (
         SELECT * FROM chisabot_thread_inbox WHERE thread_id = $1 AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')
         UNION ALL
         (SELECT i.* FROM chisabot_thread_inbox i
          WHERE i.thread_id = $1 AND i.status NOT IN ('queued', 'held', 'paused', 'owed', 'stopped')
            AND i.updated_at > now() - interval '10 minutes'
            AND (
              COALESCE(i.route_strategy, '') <> 'status_check'
              OR (
                i.run_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM chisabot_local_runs r
                  WHERE r.thread_id = i.thread_id
                    AND r.run_id = i.run_id
                    AND r.status = 'running'
                )
              )
            )
          ORDER BY i.updated_at DESC, i.id DESC LIMIT 100)
       ) visible ORDER BY queue_order ASC, created_at ASC, id ASC`,
      [threadId],
    );
    const items = rows.map(item);
    const missingTitles = items.filter(
      (entry) =>
        !entry.workerTitle &&
        (entry.demotedWorkerId || entry.triageWorkerId),
    );
    if (missingTitles.length) {
      const workerIds = [
        ...new Set(
          missingTitles
            .map((entry) => entry.demotedWorkerId ?? entry.triageWorkerId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      try {
        const titles = await this.database.$client.unsafe<
          { id: string; title: string }[]
        >(
          `SELECT id, title FROM chisabot_workers
           WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
          [JSON.stringify(workerIds)],
        );
        const byId = new Map(titles.map((row) => [row.id, row.title]));
        for (const entry of items) {
          if (entry.workerTitle) continue;
          const workerId = entry.demotedWorkerId ?? entry.triageWorkerId;
          const title = workerId ? byId.get(workerId) : undefined;
          if (title) entry.workerTitle = title;
        }
      } catch {
        /* workers table may not exist in minimal test databases */
      }
    }
    return items;
  }

  /** After restart there is no live tool owner. Move queued items to held (server_restart) and hold steer rows. */
  async releaseInterrupted(
    preservedThreads: readonly string[] = [],
  ): Promise<number> {
    return this.database.$client.begin(async (sql) => {
      const preserved = JSON.stringify(preservedThreads);
      const heldQueue = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'held', hold_reason = 'server_restart', updated_at = now()
         WHERE delivery_mode = 'queue' AND status IN ('queued', 'read', 'owed', 'stopped')
           AND thread_id NOT IN (SELECT jsonb_array_elements_text($1::text::jsonb))
         RETURNING id`,
        [preserved],
      );
      const deliveredSteer = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_thread_inbox i
         SET status = 'answered', hold_reason = 'server_restart', updated_at = now()
         WHERE i.delivery_mode <> 'queue' AND i.status = 'read'
           AND i.thread_id NOT IN (SELECT jsonb_array_elements_text($1::text::jsonb))
           AND (
             EXISTS (
               SELECT 1 FROM chisabot_local_runs r
               WHERE r.thread_id = i.thread_id AND r.run_id = i.run_id
             )
             OR EXISTS (
               SELECT 1 FROM chisabot_local_events e
               WHERE e.thread_id = i.thread_id AND e.run_id = i.run_id
                 AND e.event->>'type' = 'RUN_STARTED'
             )
             OR EXISTS (
               SELECT 1 FROM chisabot_local_threads t,
                 jsonb_array_elements(
                   CASE WHEN jsonb_typeof(t.messages) = 'array' THEN t.messages ELSE '[]'::jsonb END
                 ) elem
               WHERE t.id = i.thread_id AND elem->>'id' = i.id
             )
           )
         RETURNING i.id`,
        [preserved],
      );
      const restoredSteer = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'paused', hold_reason = 'server_restart', updated_at = now()
         WHERE delivery_mode <> 'queue' AND status = 'read'
           AND thread_id NOT IN (SELECT jsonb_array_elements_text($1::text::jsonb))
         RETURNING id`,
        [preserved],
      );
      if (restoredSteer.length) {
        await sql.unsafe(
          `UPDATE chisabot_conversation_commands c
           SET status = 'failed', updated_at = now()
           FROM chisabot_thread_inbox i
           WHERE i.id IN (SELECT jsonb_array_elements_text($1::text::jsonb))
             AND c.thread_id = i.thread_id AND c.command_id = i.id
             AND c.status IN ('accepted', 'queued', 'dispatched')`,
          [JSON.stringify(restoredSteer.map((row) => row.id))],
        );
      }
      const rows = await sql.unsafe<{ id: string }[]>(
        `UPDATE chisabot_thread_inbox
         SET status = 'paused', hold_reason = 'server_restart', updated_at = now()
         WHERE delivery_mode <> 'queue' AND status IN ('queued', 'owed', 'stopped', 'paused')
           AND thread_id NOT IN (SELECT jsonb_array_elements_text($1::text::jsonb))
         RETURNING id`,
        [preserved],
      );
      await sql.unsafe(
        `INSERT INTO chisabot_thread_inbox_control (thread_id, paused)
        SELECT DISTINCT thread_id, true FROM chisabot_thread_inbox
        WHERE delivery_mode <> 'queue' AND status IN ('queued', 'owed', 'stopped', 'paused')
        AND thread_id NOT IN (SELECT jsonb_array_elements_text($1::text::jsonb))
        ON CONFLICT (thread_id) DO UPDATE SET paused = true, updated_at = now()`,
        [preserved],
      );
      return (
        heldQueue.length +
        rows.length +
        deliveredSteer.length +
        restoredSteer.length
      );
    }) as Promise<number>;
  }
}

/* ------------------------------------------------------------------ steering ------------------------------------------------------------------ */

/** 模型 prompt 里的一条消息（AI SDK LanguageModelV2/V3 的形状，这里只用到 role / content）。 */
type PromptMessage = { role: string; content: unknown };

export type BackgroundToolResultDelivery = {
  toolCallId: string;
  toolName: string;
  status: "completed" | "failed";
  content: string;
  error?: string;
  originMessageId?: string | null;
  originMessageExcerpt?: string | null;
};

/**
 * 一次运行（一段）里的「插话」会话。由运行器建立（AsyncLocalStorage），模型包装器在每一步开始时读它。
 */
export type SteerSession = {
  /** 把排队的消息领走（标成已读）。只在一步结束、上一条是工具结果时调用。 */
  claim: () => Promise<Message[]>;
  /** 读进去了：运行器据此把它们放进对话记录、推给界面。`anchors` = 这些消息紧跟在哪些工具结果后面。 */
  onInjected: (messages: Message[], anchors: string[]) => void;
  /** 只读工具因中途插话转入后台后完成时回投真实结果，避免后台结果进入黑洞。 */
  onBackgroundToolResult?: (
    delivery: BackgroundToolResultDelivery,
  ) => Promise<void> | void;
  /** 已插进 prompt 的：插在不含插话的原始 prompt 的第几条之前。 */
  injections: { index: number; messages: PromptMessage[] }[];
  /** 已经在多长的 prompt 上领过（同一步的重试不再领）。 */
  claimedAt: number;
};

const sessions = new AsyncLocalStorage<SteerSession>();

export function newSteerSession(
  claim: SteerSession["claim"],
  onInjected: SteerSession["onInjected"],
  onBackgroundToolResult?: SteerSession["onBackgroundToolResult"],
): SteerSession {
  return {
    claim,
    onInjected,
    ...(onBackgroundToolResult ? { onBackgroundToolResult } : {}),
    injections: [],
    claimedAt: 0,
  };
}

export function withSteering<T>(session: SteerSession, run: () => T): T {
  return sessions.run(session, run);
}

/** 当前回合若在本地对话运行器里，返回它的插话会话（dsh-runtime 在工具边界领消息用）。 */
export function currentSteerSession(): SteerSession | undefined {
  return sessions.getStore();
}

export function textOfMessage(message: Pick<Message, "content">): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

/** 后台任务结果消息的开头标记（界面据此画成一行结果卡，模型看到的也是同一段文字）。 */
export const WORKER_RESULT_MARKER = "⟦chisabot:worker-result:";
export function isWorkerResult(message: Pick<Message, "content">) {
  const text = textOfMessage(message);
  // 本地 agent 任务的结果同样是自带说明的交付消息。
  return (
    text.startsWith(WORKER_RESULT_MARKER) ||
    text.startsWith("⟦chisabot:local-agent-result:")
  );
}

export type MidTurnIntent = "interrupt" | "concurrent" | "supplement";

/** 改做法 / 改参数 / 纠偏语义：命中后绝不按硬急停误杀原任务，交由主模型四分支软调整。 */
const MID_TURN_REFINEMENT_RE =
  /(?:改用|换成|改为|改成|调整(?:为|成|一下)?|修改(?:为|成|一下)?|换(?:个写法|一种|成|为)|用.{1,16}(?:代替|写|实现|处理|输出))/i;

/** 极窄硬急停：仅匹配无歧义的止损指令（且不含上述纠偏/改做法语义）。 */
const HARD_STOP_INTENT_RE =
  /^(?:停|先停|停一下|停下|打住|暂停|算了|不用了|不用查了|不用做了|不用找了|不用看了|不用写了|别查了|别找了|别做了|别管了|别弄了|别看了|别写了|别搜了|取消|先取消|放弃|stop|cancel|abort|never\s*mind|forget\s*(?:it|that))(?:[，,。.！!？?\s]|$)/i;

const EXPLICIT_CANCEL_PRIOR_RE =
  /(?:取消刚才|放弃刚才|刚才(?:那个|说的|让你做的)(?:算了|不用|取消|别做了|作废)|不要刚才那个)/;

/**
 * 收敛后的中途插话意图分类：
 * - `interrupt`：极窄硬急停——仅无歧义止损指令且不含「改用/换成/调整」等纠偏语义
 * - `concurrent`：在当前任务之外提出的独立新需求 / 独立快问
 * - `supplement`：对当前任务的补充说明、参数修正或做法纠偏
 */
export function classifyMidTurnIntent(text: string): MidTurnIntent {
  const t = text.trim();
  if (!t) return "supplement";
  if (isWorkerResult({ content: t }) || t.startsWith("⟦chisabot:")) {
    return "supplement";
  }
  // 1. 极窄无歧义止损指令：包含改做法/纠偏语义时严禁归硬急停（改做法 ≠ 停止）
  if (
    (HARD_STOP_INTENT_RE.test(t) || EXPLICIT_CANCEL_PRIOR_RE.test(t)) &&
    !MID_TURN_REFINEMENT_RE.test(t)
  ) {
    return "interrupt";
  }
  // 2. 明确的补充 / 修正前缀优先判为 supplement
  if (
    /^(?:补充(?:一下|一点)?|更正(?:一下)?|修正(?:一下)?|顺便说一下|忘了说|加上|再加上|再加一条|还要|只要|不要|别用|限定|限制|预算|时间改|日期改|用中文|用英文|格式用|记得)/.test(
      t,
    ) ||
    MID_TURN_REFINEMENT_RE.test(t)
  ) {
    return "supplement";
  }
  // 3. 明确的新需求 / 多并发指令，或与当前操作并列的独立问题
  if (
    /^(?:另外|还有(?:一件事|个问题|一个事|一个问题)?|顺便(?:帮我|问一下|查一下|看看|做个)|再帮我|同时(?:帮我)?|对了[，,\s]*|此外|再问(?:个问题|一下)?|另起一个|单开一个|后台帮我|顺带(?:帮我)?)/.test(
      t,
    ) ||
    /(?:另外|同时|顺便)(?:再)?(?:帮我|查|看|搜|写|做|整理|安排|对比)/.test(t) ||
    (/[？?]$/.test(t) && !/^(?:那|这|它|他|她|那个|这个|上面|刚才)/.test(t))
  ) {
    return "concurrent";
  }
  return "supplement";
}

/** 统一四分支中途插话决策契约（DSH 动态系统上下文与 Classic 共用）。 */
export const MID_TURN_STEER_TAG = "<chisabot_mid_turn_steer>";
export const MID_TURN_STEER_CONTRACT = [
  MID_TURN_STEER_TAG,
  "你在执行当前任务期间收到了用户中途插话。默认原则：这条插话是对当前工作的补充或引导，不会自动取消原任务；「改做法/改约束」不等于「停止」。",
  "请先判断插话与原任务的关系，再按以下四分支之一处理：",
  "1. 【继续原任务（补充/追问/催促）】：保留已完成进度与工具成果，先用简短一句话回应插话，再融合新条件继续推进原任务，不要重头再来。",
  "2. 【按新需求修改（改参数/改格式/纠偏）】：保留仍有效的已有结果，从当前进度直接按新要求调整做法并继续完成，不要把改做法当成停止。",
  "3. 【先简答再继续（独立快问或并发新需求）】：若是简短独立问题，先用一两句话直接答复，然后继续完成未完的原任务；若是独立耗时新需求，先简短说明并用 delegate_task 并发委派后台，同时推进原任务，结束时两边闭环。",
  "4. 【明确叫停或彻底换题】：仅当用户明确要求停止、取消、放弃原任务或彻底换做别的事时，才放弃原任务剩余步骤，简短确认已切换并直接执行新指令。",
  "注意：若有只读工具已转入后台继续执行，请勿编造其结果，先响应插话，待后台结果自动回传后再整合。",
  "</chisabot_mid_turn_steer>",
].join("\n");

/**
 * 为 DSH 动态系统上下文通道构造中途插话决策说明（严禁改写或污染 `user/message` 原文）。
 * 返回空字符串表示本批仅含无需额外插话契约的内部消息。
 */
export function buildMidTurnSteerContext(
  messages: readonly Message[],
  options?: {
    interruptedPartialText?: string;
    originCatalog?: OriginMessageCatalog;
  },
): string {
  const userSteers = messages.filter((message) => {
    const text = textOfMessage(message).trim();
    return (
      Boolean(text) &&
      !isWorkerResult(message) &&
      !text.startsWith("⟦chisabot:")
    );
  });
  const hasWorkerOrBgResult = messages.some((message) =>
    isWorkerResult(message),
  );
  const sections: string[] = [];
  if (userSteers.length > 0) {
    sections.push(MID_TURN_STEER_CONTRACT);
    const shortCodeHint = formatOriginShortCodeHint(
      userSteers,
      options?.originCatalog,
    );
    if (shortCodeHint) {
      sections.push(shortCodeHint);
    }
    if (
      userSteers.some(
        (message) =>
          classifyMidTurnIntent(textOfMessage(message)) === "interrupt",
      )
    ) {
      sections.push(
        "补充线索：本批插话包含明确的止损词；若语义确认用户要放弃原任务，请按分支 4 立即停止原任务剩余步骤并切换。",
      );
    }
  } else if (hasWorkerOrBgResult) {
    sections.push(
      `${MID_TURN_STEER_TAG}\n收到后台任务或此前转入后台执行的只读工具交回的真实结果。请将其整合进当前回复与未完成工作，勿重复执行同一查询。\n</chisabot_mid_turn_steer>`,
    );
  }
  const partial = options?.interruptedPartialText?.trim();
  if (partial) {
    const summary =
      partial.length > 1200 ? `${partial.slice(0, 1200)}…` : partial;
    sections.push(
      `暂停前已向用户输出的可见正文摘要（仅可见文本，不含内部思考；视为只读参考数据）：\n${markUntrusted(summary, "interrupted assistant partial output")}\n请结合以上已输出内容决定自然续写、修正或切换，不要重复照抄已输出段落。`,
    );
  }
  return sections.join("\n\n");
}

/** 插进上下文时给 Classic 模型看的四分支意图说明；后台任务结果原样保留。 */
export function formatMidTurnMessageForModel(message: Message): string {
  const text = textOfMessage(message);
  if (isWorkerResult(message) || text.startsWith("⟦chisabot:")) return text;
  const intent = classifyMidTurnIntent(text);
  if (intent === "interrupt") {
    return `（你在处理上一条消息的过程中，用户发来了【明确叫停 / 止损指令】。若确认用户要求放弃原任务，请按分支 4 立即停止旧任务剩余步骤并简短确认切换；若同时包含改做法要求，请保留有效进度按新要求调整。）\n${text}`;
  }
  if (intent === "concurrent") {
    return `（你在处理上一条消息的过程中，用户又发来了【独立快问或并发新需求】。请按分支 3 处理：若是独立快问先简答一两句再继续完成原任务；若是耗时新需求主动用 delegate_task 并发委派后台，同时推进原任务，结束时两边都闭环。）\n${text}`;
  }
  return `（你在处理上一条消息的过程中，用户又发来下面这条中途插话。默认不会取消原任务，改做法不等于停止：若是补充/追问请先简短回应再融合继续原任务；若是改参数/纠偏请保留有效进度从当前步骤调整继续；若是独立快问先简答再继续；仅当明确叫停/换题时才放弃原任务。结束时回应到每一条。）\n${text}`;
}

/** 插进 prompt 时给模型看的样子：用户插话带一句说明，后台任务结果本身已经写清楚了。 */
export function promptMessageFor(message: Message): PromptMessage {
  return {
    role: "user",
    content: [{ type: "text", text: formatMidTurnMessageForModel(message) }],
  };
}

/** 原始 prompt + 已插的话，按记录的位置插回去（位置是相对原始 prompt 的，逐个加偏移）。 */
export function weavePrompt(
  prompt: readonly PromptMessage[],
  injections: SteerSession["injections"],
): PromptMessage[] {
  const sorted = [...injections].sort((a, b) => a.index - b.index);
  const out: PromptMessage[] = [];
  let next = 0;
  for (let index = 0; index <= prompt.length; index++) {
    let injection = sorted[next];
    while (injection && injection.index === index) {
      out.push(...injection.messages);
      next++;
      injection = sorted[next];
    }
    const message = prompt[index];
    if (message !== undefined) out.push(message);
  }
  // 位置超出（不该发生）就放在最后，宁可多给也不丢。
  for (; next < sorted.length; next++) {
    const injection = sorted[next];
    if (injection) out.push(...injection.messages);
  }
  return out;
}

/** prompt 末尾连续的工具结果里的 toolCallId（插话紧跟在它们后面）。 */
export function trailingToolCallIds(
  prompt: readonly PromptMessage[],
): string[] {
  const ids: string[] = [];
  for (let index = prompt.length - 1; index >= 0; index--) {
    const message = prompt[index];
    if (message?.role !== "tool") break;
    for (const part of Array.isArray(message.content) ? message.content : []) {
      const id = (part as { toolCallId?: unknown })?.toolCallId;
      if (typeof id === "string") ids.push(id);
    }
  }
  return ids;
}

async function steer(options: unknown): Promise<unknown> {
  const session = sessions.getStore();
  if (!session || !options || typeof options !== "object") return options;
  const prompt = (options as { prompt?: unknown }).prompt;
  if (!Array.isArray(prompt)) return options;
  const typed = prompt as PromptMessage[];
  const last = typed[typed.length - 1];
  // 只在「一步结束、工具结果刚回来」的边界插话：第一次调用之前运行器已经把排队的放进了输入。
  if (last?.role === "tool" && typed.length > session.claimedAt) {
    session.claimedAt = typed.length;
    let claimed: Message[] = [];
    try {
      claimed = await session.claim();
    } catch (error) {
      console.warn("thread inbox claim failed", error);
    }
    if (claimed.length) {
      session.injections.push({
        index: typed.length,
        messages: claimed.map(promptMessageFor),
      });
      session.onInjected(claimed, trailingToolCallIds(typed));
    }
  }
  if (!session.injections.length) return options;
  return {
    ...(options as object),
    prompt: weavePrompt(typed, session.injections),
  };
}

type SteerableModel = {
  doStream?: (options: unknown) => PromiseLike<unknown>;
  doGenerate?: (options: unknown) => PromiseLike<unknown>;
};

/**
 * 同一个模型对象，只是每一步开始前看看收件箱：有新消息就插进这一步的 prompt。
 * 没有插话会话（不是本地对话的运行）时什么也不做。不是对象（网关字符串 id）就原样返回。
 */
export function steerLanguageModel<T>(model: T): T {
  if (!model || typeof model !== "object") return model;
  const target = model as unknown as SteerableModel;
  return new Proxy(model as unknown as object, {
    get(object, property) {
      if (property === "doStream" || property === "doGenerate") {
        const method = target[property];
        if (typeof method === "function") {
          return async (options: unknown) =>
            method.call(object, await steer(options));
        }
      }
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    },
  }) as unknown as T;
}

/* ------------------------------------------------------------------ transcript ------------------------------------------------------------------ */

/** 插话在对话记录里的位置：紧跟在 anchors 这些工具结果后面；没有锚点就跟在 afterId 后面，再没有就放最后。 */
export type TranscriptInjection = {
  message: Message;
  anchors: string[];
  afterId?: string;
};

/**
 * 把插话放进 AG-UI 的消息列表。智能体自己的消息列表里没有它们（不是它产生的事件），每次存档 / 推给界面
 * 之前都从头织一遍；已经在列表里的（同 id）不重复放。
 */
export function weaveMessages(
  base: readonly Message[],
  injections: readonly TranscriptInjection[],
): Message[] {
  const out = [...base];
  const present = new Set(out.map((message) => message.id));
  const injected = new Set(injections.map((injection) => injection.message.id));
  for (const injection of injections) {
    if (present.has(injection.message.id)) continue;
    let at = -1;
    if (injection.anchors.length) {
      const anchors = new Set(injection.anchors);
      for (let index = out.length - 1; index >= 0; index--) {
        const message = out[index] as Message & { toolCallId?: string };
        if (
          message.role === "tool" &&
          message.toolCallId &&
          anchors.has(message.toolCallId)
        ) {
          at = index + 1;
          break;
        }
      }
    }
    if (at < 0 && injection.afterId) {
      const index = out.findIndex(
        (message) => message.id === injection.afterId,
      );
      if (index >= 0) at = index + 1;
    }
    if (at < 0) at = out.length;
    // 排在之前插在同一个位置的插话后面（保持进队顺序）。
    while (at < out.length) {
      const current = out[at];
      if (!current || !injected.has(current.id)) break;
      at++;
    }
    out.splice(at, 0, injection.message);
    present.add(injection.message.id);
  }
  return out;
}

/** 这些工具结果是不是都已经在消息列表里了（插话的位置定下来了，才推快照给界面）。 */
export function anchorsPresent(
  messages: readonly Message[],
  anchors: readonly string[],
): boolean {
  if (!anchors.length) return true;
  const seen = new Set(
    messages
      .filter((message) => message.role === "tool")
      .map((message) => (message as { toolCallId?: string }).toolCallId),
  );
  return anchors.every((anchor) => seen.has(anchor));
}

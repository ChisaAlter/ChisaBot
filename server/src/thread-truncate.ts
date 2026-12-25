import type { Message } from "@ag-ui/client";
import { syncDirectThreadSearchMessages } from "./channels/search-index";
import type { Database } from "./db/client";
import {
  ensureBranchTables,
  pruneWithdrawnBranchSubtree,
  reattachBranchNodes,
  syncBranchNodesFromMessages,
} from "./thread-branches";
import { textOfMessage, WORKER_RESULT_MARKER } from "./thread-inbox";

/**
 * 重新生成 / 编辑后重发（DESIGN.md §67，CB-042）：把一段对话从某条用户消息起截掉。
 *
 * - `chisabot_local_threads.messages` 截到这条用户消息之前（它和它之后的全部去掉）；
 * - `chisabot_local_events` 从这条用户消息那一轮的 RUN_STARTED（第一个在 `input.messages` 里带上它的）起全删，
 *   回放（刷新、别的设备接入）就和截断后的消息列表一致；那几轮的 `chisabot_local_runs` 一起删；
 * - 截掉的消息 id 记进 `chisabot_thread_truncations`（墓碑）：还没收到截断的旧设备再发消息时会把整段旧消息
 *   一起带上来，运行器按墓碑把它们滤掉，不会「复活」；这张表的行数就是对话的「版本」，同步戳带着它，
 *   别的设备看到版本变了就按服务器回放重建（不能只看事件序号：截断后它先变小、再随新一轮变大）。
 * - 收件箱里还没读 / 欠回答的消息撤回，被截掉那几轮还在等的确认卡片作废，那几轮派出去还在跑的后台任务停掉。
 *
 * 只能在对话没在回答时截（回答中途截会和正在写的那一轮打架）；只能从「开启一轮」的用户消息截——
 * 回答中途插进去的消息（收件箱读进来的）没有自己的 RUN_STARTED，从它截会留下半轮回放，拒绝。
 */

export type TruncationStart = {
  sequence: string;
  runId: string;
  ids: readonly string[];
};

export type TruncationPlan =
  | {
      ok: true;
      index: number;
      cutSequence: string | null;
      removed: string[];
      removedToolCalls: string[];
    }
  | { ok: false; status: 400 | 404 | 409; error: string };

/**
 * 纯函数：从哪里截。`starts` 是这条对话所有 RUN_STARTED（按序号升序）和它们输入里的消息 id。
 * 事件表为空（很老的对话、或从没经过运行器）时只截消息。
 */
export function planTruncation(
  messages: readonly Pick<Message, "id" | "role">[],
  starts: readonly TruncationStart[],
  fromMessageId: string,
): TruncationPlan {
  const index = messages.findIndex((message) => message.id === fromMessageId);
  if (index < 0)
    return {
      ok: false,
      status: 404,
      error: "这条消息不在对话里（可能已经被别的设备改过了）",
    };
  const target = messages[index];
  if (!target)
    return {
      ok: false,
      status: 404,
      error: "这条消息不在对话里（可能已经被别的设备改过了）",
    };
  if (target.role !== "user")
    return { ok: false, status: 400, error: "只能从用户消息开始重发" };
  const removedMessages = messages.slice(index);
  const removed = removedMessages.map((message) => message.id);
  const removedToolCalls = removedMessages.flatMap((message) =>
    message.role === "assistant"
      ? ((message as { toolCalls?: { id?: unknown }[] }).toolCalls ?? [])
          .map((call) => String(call.id ?? ""))
          .filter(Boolean)
      : [],
  );
  if (!starts.length)
    return { ok: true, index, cutSequence: null, removed, removedToolCalls };
  const start = starts.find((item) => item.ids.includes(fromMessageId));
  if (!start)
    return {
      ok: false,
      status: 409,
      error: "这条消息是在回答中途插进去的，不能单独重发",
    };
  return {
    ok: true,
    index,
    cutSequence: start.sequence,
    removed,
    removedToolCalls,
  };
}

export async function ensureTruncationTable(database: Database) {
  await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_thread_truncations (
    id bigserial PRIMARY KEY,
    thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
    owner_user_id text NOT NULL, from_message_id text NOT NULL, mode text NOT NULL DEFAULT 'resend',
    removed jsonb NOT NULL DEFAULT '[]'::jsonb, created_at timestamptz NOT NULL DEFAULT now()
  )`);
  await database.$client.unsafe(
    "CREATE INDEX IF NOT EXISTS chisabot_thread_truncations_thread ON chisabot_thread_truncations(thread_id, id)",
  );
  await database.$client.unsafe(
    "ALTER TABLE chisabot_thread_truncations ADD COLUMN IF NOT EXISTS previous_messages jsonb",
  );
  await ensureBranchTables(database);
}

/** 本地会话初始化时已建表；读取失败必须阻止合并，不能把旧客户端的已删除消息重新写回。 */
export async function tombstones(
  database: Database,
  threadId: string,
): Promise<Set<string>> {
  const rows = await database.$client.unsafe<{ id: string }[]>(
    "SELECT jsonb_array_elements_text(removed) AS id FROM chisabot_thread_truncations WHERE thread_id = $1",
    [threadId],
  );
  return new Set(rows.map((row) => row.id));
}

export async function nextThreadTruncationRevision(
  database: Database,
  threadId: string,
): Promise<number> {
  const [row] = await database.$client.unsafe<{ revision: number }[]>(
    "SELECT (count(*)+1)::integer AS revision FROM chisabot_thread_truncations WHERE thread_id=$1",
    [threadId],
  );
  return row?.revision ?? 1;
}

/** 滤掉墓碑里的消息（没有墓碑时原样返回同一个数组）。 */
export function dropTombstoned<T extends { id: string }>(
  messages: readonly T[],
  dead: ReadonlySet<string>,
): T[] {
  if (!dead.size) return messages as T[];
  const kept = messages.filter((message) => !dead.has(message.id));
  return kept.length === messages.length ? (messages as T[]) : kept;
}

export class TruncateError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type ThreadLockRow = {
  owner_user_id: string;
  messages: Message[];
  run_id: string | null;
  lock_expires_at: Date | string | null;
};

type DshTxExecutor = {
  unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
};

/** Commit execution invalidation, supplements and approvals with the same history revision. */
export async function revokeDshExecutionState(
  transaction: DshTxExecutor,
  threadId: string,
  ownerUserId: string,
  removedToolCalls: readonly string[],
): Promise<void> {
  // Standalone stores can omit these tables. A failed write to an existing table must roll back.
  const [tables] = await transaction.unsafe<
    { bindings: boolean; interactions: boolean; inbox: boolean; confirmations: boolean }[]
  >(
    `SELECT to_regclass('public.chisabot_runtime_bindings') IS NOT NULL AS bindings,
            to_regclass('public.chisabot_conversation_interactions') IS NOT NULL AS interactions,
            to_regclass('public.chisabot_thread_inbox') IS NOT NULL AS inbox,
            to_regclass('public.chisabot_confirm_requests') IS NOT NULL AS confirmations`,
  );
  if (tables?.bindings) {
    // The edit / branch switch revokes the old execution branch. Waiting until the next send
    // would let an already-approved operation run against the edited/switched history in the meantime.
    await transaction.unsafe(
      "UPDATE chisabot_runtime_bindings SET active=false WHERE thread_id=$1 AND owner_user_id=$2 AND active",
      [threadId, ownerUserId],
    );
    await transaction.unsafe(
      `UPDATE chisabot_dsh_runs SET stop_requested=true,status='interrupted',updated_at=now()
      WHERE thread_id=$1 AND owner_user_id=$2 AND status IN ('admitting','observing','projecting','waiting')`,
      [threadId, ownerUserId],
    );
    await transaction.unsafe(
      `UPDATE chisabot_conversation_commands SET status='stopped',updated_at=now()
      WHERE thread_id=$1 AND owner_user_id=$2 AND status IN ('accepted','dispatched','queued')`,
      [threadId, ownerUserId],
    );
  }
  if (tables?.interactions) {
    await transaction.unsafe(
      `UPDATE chisabot_conversation_interactions SET status='cancelled'
       WHERE thread_id=$1 AND owner_user_id=$2 AND status='pending'`,
      [threadId, ownerUserId],
    );
  }
  if (tables?.inbox) {
    await transaction.unsafe(
      `UPDATE chisabot_thread_inbox SET status='withdrawn', updated_at=now()
       WHERE thread_id=$1 AND owner_user_id=$2 AND status IN ('queued','owed','paused','stopped')`,
      [threadId, ownerUserId],
    );
  }
  if (tables?.confirmations && removedToolCalls.length) {
    await transaction.unsafe(
      `UPDATE chisabot_confirm_requests SET status='cancelled', decided_at=coalesce(decided_at, now())
       WHERE thread_id=$1 AND owner_user_id=$2 AND status='pending'
         AND tool_call_id IN (SELECT jsonb_array_elements_text($3::text::jsonb))`,
      [threadId, ownerUserId, JSON.stringify(removedToolCalls)],
    );
  }
}

function collectToolCallIds(messages: readonly Message[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? ((message as { toolCalls?: { id?: unknown }[] }).toolCalls ?? [])
          .map((call) => String(call.id ?? ""))
          .filter(Boolean)
      : [],
  );
}

/**
 * 从被截掉的尾部里找出「这一轮中途插进来的用户消息」（收件箱里 delivery_mode 不是 queue 的
 * 普通消息）。遇到下一条非中途插话的用户消息就停：那是下一轮的开头，不属于要重试的这一轮。
 * 后台任务结果这类交付消息跳过，不打断收集。
 */
async function preservedSteeredMessages(
  transaction: DshTxExecutor,
  threadId: string,
  ownerUserId: string,
  displaced: readonly Message[],
): Promise<Message[]> {
  if (!displaced.length) return [];
  const [tables] = await transaction.unsafe<{ inbox: boolean }[]>(
    `SELECT to_regclass('public.chisabot_thread_inbox') IS NOT NULL AS inbox`,
  );
  if (!tables?.inbox) return [];
  const rows = await transaction.unsafe<
    { id: string; kind: string; delivery_mode: string | null; status: string }[]
  >(
    `SELECT id, kind, delivery_mode, status FROM chisabot_thread_inbox
     WHERE thread_id=$1 AND owner_user_id=$2 AND id = ANY($3::text[])`,
    [threadId, ownerUserId, displaced.map((message) => message.id)],
  );
  const steered = new Set(
    rows
      .filter(
        (row) =>
          row.kind === "message" &&
          row.delivery_mode !== "queue" &&
          row.status !== "withdrawn",
      )
      .map((row) => row.id),
  );
  const preserved: Message[] = [];
  for (const message of displaced) {
    if (message.role !== "user") continue;
    if (steered.has(message.id)) {
      preserved.push(message);
      continue;
    }
    const text = textOfMessage(message);
    if (
      text.startsWith(WORKER_RESULT_MARKER) ||
      text.startsWith("⟦chisabot:local-agent-result:")
    )
      continue;
    // 定时任务 / 确认后接着做开启的是下一轮，不属于要重试的这一轮。
    break;
  }
  return preserved;
}

/**
 * 截断或分支（事务里锁住这一行再做）。调用方已确认是本人的对话、且本进程里没在跑。
 * - `edit` / `regenerate`：非破坏性分支——保留所有旧消息、事件与运行记录在分支树中，仅推进活动路径指针与版本。
 * - `withdraw` / `resend`：破坏性截断——删除该轮及后续消息/事件并写入墓碑。
 */
export async function truncateThread(
  database: Database,
  input: {
    threadId: string;
    ownerUserId: string;
    fromMessageId: string;
    mode: "regenerate" | "edit" | "resend" | "withdraw";
  },
) {
  return await database.$client.begin(async (transaction) => {
    // Serialize the revision cut with DSH's first/replacement binding, including an absent row.
    await transaction.unsafe(
      "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
      [input.threadId],
    );
    const rows = await transaction.unsafe<ThreadLockRow[]>(
      "SELECT owner_user_id, messages, run_id, lock_expires_at FROM chisabot_local_threads WHERE id = $1 FOR UPDATE",
      [input.threadId],
    );
    const row = rows[0];
    if (!row || row.owner_user_id !== input.ownerUserId)
      throw new TruncateError("Thread not found", 404);
    if (
      row.run_id &&
      row.lock_expires_at &&
      new Date(row.lock_expires_at).getTime() > Date.now()
    )
      throw new TruncateError(
        "机器人正在回答，等它说完（或先停止）再重发",
        409,
      );

    // Non-destructive branching for edit and regenerate: preserve events, runs, and prior turns.
    if (input.mode === "edit" || input.mode === "regenerate") {
      const targetIndex = row.messages.findIndex(
        (message) => message.id === input.fromMessageId,
      );
      if (targetIndex < 0)
        throw new TruncateError(
          "这条消息不在对话里（可能已经被别的设备改过了）",
          404,
        );
      const target = row.messages[targetIndex];
      if (!target)
        throw new TruncateError(
          "这条消息不在对话里（可能已经被别的设备改过了）",
          404,
        );

      let keepCount: number;
      if (input.mode === "edit") {
        if (target.role !== "user")
          throw new TruncateError("只能编辑用户消息", 400);
        keepCount = targetIndex;
      } else {
        // Regenerate: accept either an assistant message ID (walking back to its preceding
        // user message) or a user message ID. Keep that user message in the active path so
        // the newly generated assistant reply becomes a sibling child under the same user turn.
        if (target.role === "assistant") {
          let userIndex = -1;
          for (let i = targetIndex - 1; i >= 0; i -= 1) {
            if (row.messages[i]?.role === "user") {
              userIndex = i;
              break;
            }
          }
          if (userIndex < 0)
            throw new TruncateError("找不到这条回答对应的用户消息", 400);
          keepCount = userIndex + 1;
        } else if (target.role === "user") {
          keepCount = targetIndex + 1;
        } else {
          throw new TruncateError("只能重新生成助手回答", 400);
        }
      }

      const displaced = row.messages.slice(keepCount);
      const displacedIds = displaced.map((message) => message.id);
      const removedToolCalls = collectToolCallIds(displaced);

      // Regenerate keeps the steered messages that joined this turn: they stay in the active path
      // (after the kept prefix) and go back to the inbox as queued steers for the retried turn.
      const preservedMessages =
        input.mode === "regenerate"
          ? await preservedSteeredMessages(
              transaction,
              input.threadId,
              input.ownerUserId,
              displaced,
            )
          : [];
      const preservedIds = preservedMessages.map((message) => message.id);
      const preservedSet = new Set(preservedIds);

      // Persist the entire current active path into the branch tree before switching to the fork prefix.
      await syncBranchNodesFromMessages(
        transaction,
        input.threadId,
        row.messages,
      );

      const keptMessages = row.messages.slice(0, keepCount);
      const activeMessages = [...keptMessages, ...preservedMessages];
      await transaction.unsafe(
        `UPDATE chisabot_local_threads SET messages = $2::text::jsonb,
         snapshot_sequence = (SELECT coalesce(max(sequence), 0) FROM chisabot_local_events WHERE thread_id = $1),
         updated_at = now() WHERE id = $1`,
        [input.threadId, JSON.stringify(activeMessages)],
      );
      if (preservedIds.length) {
        await reattachBranchNodes(
          transaction,
          input.threadId,
          activeMessages,
          preservedIds,
        );
      }
      await syncDirectThreadSearchMessages(transaction, {
        threadId: input.threadId,
        ownerUserId: input.ownerUserId,
        messages: activeMessages,
        cacheKey: database.$client,
      });

      // Record a revision-bumping entry with empty removed list so preserved sibling branches
      // are never tombstoned and remain switchable across devices.
      await transaction.unsafe(
        `INSERT INTO chisabot_thread_truncations (thread_id, owner_user_id, from_message_id, mode, removed, previous_messages)
         VALUES ($1, $2, $3, $4, '[]'::jsonb, $5::text::jsonb)`,
        [
          input.threadId,
          input.ownerUserId,
          input.fromMessageId,
          input.mode,
          JSON.stringify(row.messages),
        ],
      );

      await revokeDshExecutionState(
        transaction,
        input.threadId,
        input.ownerUserId,
        removedToolCalls,
      );
      if (preservedIds.length) {
        // revokeDshExecutionState withdrew pending inbox rows; put the preserved steered
        // messages back as queued steers so the retried turn reads them again.
        await transaction.unsafe(
          `UPDATE chisabot_thread_inbox
           SET status='queued', delivery_mode='steer', hold_reason=NULL, run_id=NULL, read_at=NULL, updated_at=now()
           WHERE thread_id=$1 AND owner_user_id=$2 AND id = ANY($3::text[]) AND kind='message'`,
          [input.threadId, input.ownerUserId, preservedIds],
        );
      }

      const revision = await transaction.unsafe<{ n: string }[]>(
        "SELECT count(*)::text AS n FROM chisabot_thread_truncations WHERE thread_id = $1",
        [input.threadId],
      );
      return {
        removed: displacedIds.filter((id) => !preservedSet.has(id)),
        preserved: preservedIds,
        removedToolCalls,
        kept: keepCount,
        revision: revision[0]?.n ?? "1",
        cutAt: null as string | null,
        workerIds: [] as string[],
      };
    }

    const starts = await transaction.unsafe<
      { sequence: string; run_id: string; ids: string[] | null }[]
    >(
      `SELECT sequence::text AS sequence, run_id,
         (SELECT coalesce(jsonb_agg(m->>'id'), '[]'::jsonb) FROM jsonb_array_elements(coalesce(event->'input'->'messages', '[]'::jsonb)) m) AS ids
       FROM chisabot_local_events WHERE thread_id = $1 AND event->>'type' = 'RUN_STARTED' ORDER BY chisabot_local_events.sequence ASC`,
      [input.threadId],
    );
    const mappedStarts = starts.map((start) => ({
      sequence: start.sequence,
      runId: start.run_id,
      ids: (start.ids ?? []).map(String),
    }));
    // Early pre-stream failures emit RUN_ERROR without RUN_STARTED; allow cutting a trailing
    // unanswered user turn backed by such a standalone failed run so it can still be withdrawn/edited.
    const lastStarted = mappedStarts.at(-1);
    if (
      lastStarted &&
      !mappedStarts.some((start) => start.ids.includes(input.fromMessageId))
    ) {
      const targetIndex = row.messages.findIndex(
        (message) => message.id === input.fromMessageId,
      );
      const trailingUsersOnly =
        targetIndex >= 0 &&
        row.messages
          .slice(targetIndex)
          .every((message) => message.role === "user");
      if (trailingUsersOnly) {
        const lastStartedSeq = lastStarted.sequence;
        const earlyErrors = await transaction.unsafe<
          { sequence: string; run_id: string }[]
        >(
          `SELECT min(sequence)::text AS sequence, run_id
           FROM chisabot_local_events e
           WHERE e.thread_id = $1
             AND e.sequence > $2::bigint
             AND NOT EXISTS (
               SELECT 1 FROM chisabot_local_events s
               WHERE s.thread_id = e.thread_id AND s.run_id = e.run_id AND s.event->>'type' = 'RUN_STARTED'
             )
           GROUP BY run_id
           ORDER BY min(sequence) ASC
           LIMIT 1`,
          [input.threadId, lastStartedSeq],
        );
        if (earlyErrors[0]) {
          mappedStarts.push({
            sequence: earlyErrors[0].sequence,
            runId: earlyErrors[0].run_id,
            ids: row.messages.slice(targetIndex).map((message) => message.id),
          });
        }
      }
    }
    const plan = planTruncation(
      row.messages,
      mappedStarts,
      input.fromMessageId,
    );
    if (!plan.ok) throw new TruncateError(plan.error, plan.status);
    const pruned = await pruneWithdrawnBranchSubtree(
      transaction,
      input.threadId,
      input.fromMessageId,
      mappedStarts,
    );
    // A stale device may still send an inactive descendant of the withdrawn turn.
    const removed = [...new Set([...plan.removed, ...pruned.deletedMessageIds])];
    let cutAt: string | null = null;
    if (pruned.hasSurvivingOtherBranches) {
      // When other sibling branches exist, only delete events/runs exclusively belonging
      // to the withdrawn subtree so surviving branches remain intact.
      if (pruned.deletedRunIds.length) {
        await transaction.unsafe(
          `DELETE FROM chisabot_local_events
           WHERE thread_id = $1
             AND run_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
          [input.threadId, JSON.stringify(pruned.deletedRunIds)],
        );
        const deleted = await transaction.unsafe<
          { created_at: Date | string }[]
        >(
          `DELETE FROM chisabot_local_runs
           WHERE thread_id = $1
             AND run_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
             AND NOT EXISTS (SELECT 1 FROM chisabot_local_events e WHERE e.thread_id = chisabot_local_runs.thread_id AND e.run_id = chisabot_local_runs.run_id)
           RETURNING created_at`,
          [input.threadId, JSON.stringify(pruned.deletedRunIds)],
        );
        const times = deleted
          .map((item) => new Date(item.created_at).getTime())
          .filter(Number.isFinite);
        if (times.length) cutAt = new Date(Math.min(...times)).toISOString();
      }
    } else if (plan.cutSequence !== null) {
      const runs = await transaction.unsafe<{ run_id: string }[]>(
        "DELETE FROM chisabot_local_events WHERE thread_id = $1 AND sequence >= $2::bigint RETURNING run_id",
        [input.threadId, plan.cutSequence],
      );
      const runIds = [...new Set(runs.map((item) => item.run_id))];
      if (runIds.length) {
        const deleted = await transaction.unsafe<
          { created_at: Date | string }[]
        >(
          `DELETE FROM chisabot_local_runs WHERE thread_id = $1 AND run_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
           AND NOT EXISTS (SELECT 1 FROM chisabot_local_events e WHERE e.thread_id = chisabot_local_runs.thread_id AND e.run_id = chisabot_local_runs.run_id)
           RETURNING created_at`,
          [input.threadId, JSON.stringify(runIds)],
        );
        const times = deleted
          .map((item) => new Date(item.created_at).getTime())
          .filter(Number.isFinite);
        if (times.length) cutAt = new Date(Math.min(...times)).toISOString();
      }
    }
    const keptMessages = row.messages.slice(0, plan.index);
    await transaction.unsafe(
      `UPDATE chisabot_local_threads SET messages = $2::text::jsonb,
       snapshot_sequence=(SELECT coalesce(max(sequence),0) FROM chisabot_local_events WHERE thread_id=$1),
       updated_at = now() WHERE id = $1`,
      [input.threadId, JSON.stringify(keptMessages)],
    );
    await syncDirectThreadSearchMessages(transaction, {
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      messages: keptMessages,
      cacheKey: database.$client,
    });
    await transaction.unsafe(
      `INSERT INTO chisabot_thread_truncations (thread_id, owner_user_id, from_message_id, mode, removed, previous_messages)
       VALUES ($1, $2, $3, $4, $5::text::jsonb, $6::text::jsonb)`,
      [
        input.threadId,
        input.ownerUserId,
        input.fromMessageId,
        input.mode,
        JSON.stringify(removed),
        JSON.stringify(row.messages),
      ],
    );
    await revokeDshExecutionState(
      transaction,
      input.threadId,
      input.ownerUserId,
      plan.removedToolCalls,
    );
    const revision = await transaction.unsafe<{ n: string }[]>(
      "SELECT count(*)::text AS n FROM chisabot_thread_truncations WHERE thread_id = $1",
      [input.threadId],
    );
    // Capture the targets before the thread lock is released. A later turn
    // or a surviving sibling must not lose its workers to this withdrawal.
    const workerIds = await withdrawnWorkers(
      transaction,
      input.threadId,
      input.ownerUserId,
      removed,
      pruned.hasSurvivingOtherBranches ? null : cutAt,
    );
    return {
      removed,
      preserved: [] as string[],
      removedToolCalls: plan.removedToolCalls,
      kept: plan.index,
      revision: revision[0]?.n ?? "1",
      cutAt,
      workerIds,
    };
  });
}

/** Only legacy workers without an origin in a linear thread need the time boundary. */
async function withdrawnWorkers(
  transaction: DshTxExecutor,
  threadId: string,
  ownerUserId: string,
  removed: readonly string[],
  since: string | null,
): Promise<string[]> {
  const [schema] = await transaction.unsafe<{ present: boolean }[]>(
    "SELECT to_regclass('public.chisabot_workers') IS NOT NULL AS present",
  );
  if (!schema?.present) return [];
  const rows = await transaction.unsafe<{ id: string }[]>(
    `SELECT id FROM chisabot_workers WHERE parent_thread_id = $1 AND owner_user_id = $2
     AND status IN ('queued', 'running', 'waiting')
     AND (origin_message_id IN (SELECT jsonb_array_elements_text($3::text::jsonb))
          OR (origin_message_id IS NULL AND created_at >= $4::timestamptz))`,
    [threadId, ownerUserId, JSON.stringify(removed), since],
  );
  return rows.map((row) => row.id);
}

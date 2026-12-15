import {
  AbstractAgent,
  type BaseEvent,
  compactEvents,
  defaultApplyEvents,
  EventType,
} from "@ag-ui/client";
import { EMPTY, from } from "rxjs";
import {
  readMessageCreatedAt,
  stampMessageCreatedAt,
} from "../../../shared/message-timestamp";
import {
  buildStopSummary,
  type StopSummaryOperation,
} from "../agents/stop-summary";
import { syncDirectThreadSearchMessages } from "../channels/search-index";
import { createRunEventFinalizer } from "../conversations/runner";
import type { Database } from "../db/client";
import { hasBranchTree, syncBranchNodesFromMessages } from "../thread-branches";
import type { EventRow, ThreadRow } from "./conversation-store";
import {
  applyAssistantTimestamps,
  eventWithCreatedAt,
} from "./message-preparation";

export const RESTART_INTERRUPTED_MESSAGE =
  "ChisaBot 服务刚才重启了（多半是在更新），这一轮做到一半被打断。再发一次，机器人会接着做。";

/** Apply only saved wire events; this agent has no execution or tool transport. */
class SavedConversationReplay extends AbstractAgent {
  run() {
    return EMPTY;
  }

  async restore(runId: string, events: BaseEvent[]) {
    await new Promise<void>((resolve, reject) =>
      defaultApplyEvents(
        {
          threadId: this.threadId,
          runId,
          messages: this.messages,
          state: this.state,
          tools: [],
          context: [],
          forwardedProps: {},
        },
        from(compactEvents(events)),
        this,
        [],
      ).subscribe({
        next: (change) => {
          if (change.messages) this.messages = change.messages;
          if (change.state !== undefined) this.state = change.state;
        },
        error: reject,
        complete: resolve,
      }),
    );
  }
}

export async function closeInterruptedRun(
  database: Database,
  threadId: string,
  runId: string,
): Promise<boolean> {
  return settleInterruptedRun(database, threadId, runId, "finalize");
}

/** Release and finalize under the same thread lock, before a successor can publish events. */
export async function settleInterruptedRun(
  database: Database,
  threadId: string,
  runId: string,
  mode: "finalize" | "release",
): Promise<boolean> {
  // 在持锁事务外部先只读读取工具操作记录，绝不在行锁内增加额外等待。
  const opRows = await database.$client
    .unsafe<
      {
        call_id: string | null;
        tool_name: string;
        args: unknown;
        status: string;
        result: unknown;
      }[]
    >(
      "SELECT call_id, tool_name, args, status, result FROM chisabot_tool_operations WHERE run_id=$1 ORDER BY created_at ASC",
      [runId],
    )
    .catch(() => []);
  const operations: StopSummaryOperation[] = opRows.map((row) => ({
    callId: row.call_id,
    toolName: row.tool_name,
    args: row.args,
    status: row.status,
    result: row.result,
  }));

  return database.$client.begin(async (tx) => {
    if (mode === "release") {
      // Same lock order as admission: thread first, then only the run whose lease we won.
      const released = await tx.unsafe(
        `UPDATE chisabot_local_threads SET run_id=NULL, lock_expires_at=NULL
         WHERE id=$1 AND run_id=$2
           AND NOT EXISTS (SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=$1
             AND d.run_id=$2 AND d.status IN ('admitting','observing','projecting'))
         RETURNING id`,
        [threadId, runId],
      );
      if (!released.length) return false;
      const interrupted = await tx.unsafe(
        `UPDATE chisabot_local_runs SET status='interrupted', finished_at=now()
         WHERE thread_id=$1 AND run_id=$2 AND status='running' RETURNING run_id`,
        [threadId, runId],
      );
      if (!interrupted.length) return true;
    }
    const [thread] = await tx.unsafe<ThreadRow[]>(
      "SELECT * FROM chisabot_local_threads WHERE id=$1 AND run_id IS NULL FOR UPDATE",
      [threadId],
    );
    if (!thread) return false;
    const rows = await tx.unsafe<
      (EventRow & { created_at?: Date | string | null })[]
    >(
      "SELECT sequence,event,created_at FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 ORDER BY sequence",
      [threadId, runId],
    );
    if (!rows.length) return mode === "release";
    const interruptionMessage = buildStopSummary({
      baseMessage: RESTART_INTERRUPTED_MESSAGE,
      events: rows.map((row) => row.event),
      operations,
    });
    const finalizer = createRunEventFinalizer();
    for (const row of rows) finalizer.observe(row.event);
    const finalizedAt = new Date().toISOString();
    const appended = finalizer.finalize({
      interruptionMessage,
    });
    for (const rawEvent of appended) {
      const event =
        rawEvent.type === EventType.TEXT_MESSAGE_START &&
        !readMessageCreatedAt(rawEvent)
          ? eventWithCreatedAt(rawEvent, finalizedAt)
          : rawEvent;
      const written = await tx.unsafe<
        (EventRow & { created_at?: Date | string | null })[]
      >(
        "INSERT INTO chisabot_local_events(thread_id,run_id,event) VALUES($1,$2,$3::text::jsonb) RETURNING sequence,event,created_at",
        [threadId, runId, JSON.stringify(event)],
      );
      rows.push(...written);
    }
    const eventCreatedAtById = new Map<string, string>();
    for (const row of rows) {
      if (row.event.type !== EventType.TEXT_MESSAGE_START) continue;
      const messageId = (row.event as BaseEvent & { messageId?: unknown })
        .messageId;
      if (typeof messageId !== "string" || !messageId) continue;
      if (eventCreatedAtById.has(messageId)) continue;
      const rowIso =
        readMessageCreatedAt(row.event) ??
        (row.created_at && Number.isFinite(new Date(row.created_at).getTime())
          ? new Date(row.created_at).toISOString()
          : undefined);
      if (rowIso) eventCreatedAtById.set(messageId, rowIso);
    }
    const coverage = BigInt(thread.snapshot_sequence ?? 0);
    const suffix = rows.filter((row) => BigInt(row.sequence) > coverage);
    const last = suffix.at(-1);
    if (last) {
      const priorMessageIds = new Set(thread.messages.map((m) => m.id));
      const replay = new SavedConversationReplay({
        threadId,
        initialMessages: thread.messages,
        initialState: thread.state,
      });
      await replay.restore(
        runId,
        suffix.map((row) => {
          if (row.event.type !== EventType.TEXT_MESSAGE_START) return row.event;
          if (readMessageCreatedAt(row.event)) return row.event;
          const messageId = (row.event as BaseEvent & { messageId?: unknown })
            .messageId;
          const createdAt =
            (typeof messageId === "string"
              ? eventCreatedAtById.get(messageId)
              : undefined) ??
            (row.created_at &&
            Number.isFinite(new Date(row.created_at).getTime())
              ? new Date(row.created_at).toISOString()
              : undefined);
          return createdAt
            ? eventWithCreatedAt(row.event, createdAt)
            : row.event;
        }),
      );
      const persistedMessages = applyAssistantTimestamps(
        replay.messages,
        eventCreatedAtById,
      ).map((message) =>
        !priorMessageIds.has(message.id) && message.role === "assistant"
          ? stampMessageCreatedAt(message, () => finalizedAt)
          : message,
      );
      await tx.unsafe(
        "UPDATE chisabot_local_threads SET messages=$2::text::jsonb,state=$3::text::jsonb,snapshot_sequence=$4::bigint,updated_at=now() WHERE id=$1",
        [
          threadId,
          JSON.stringify(persistedMessages),
          JSON.stringify(replay.state),
          String(last.sequence),
        ],
      );
      await syncDirectThreadSearchMessages(tx, {
        threadId,
        messages: persistedMessages,
        cacheKey: database.$client,
      });
      if (await hasBranchTree(tx, threadId)) {
        await syncBranchNodesFromMessages(tx, threadId, persistedMessages, {
          runId,
          eventSeqStart: suffix[0]?.sequence ?? null,
          eventSeqEnd: last.sequence,
        });
      }
    }
    return mode === "release" || appended.length > 0;
  });
}

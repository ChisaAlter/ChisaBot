import { randomUUID } from "node:crypto";
import type { RunAgentInput } from "@ag-ui/client";
import {
  conversationCommandId,
  regenerationRevision,
} from "../../../shared/conversation-command";
import type { Database } from "../db/client";
import { trimInputMessagesToNew } from "./input-trim";

export type ConversationCommandRecord = {
  thread_id: string;
  command_id: string;
  run_id: string;
  execution_run_id: string | null;
  owner_user_id: string;
  bot_id: string;
  input: RunAgentInput;
  status: string;
};
/** The durable acceptance point shared by HTTP sends and recovery. */
export function createConversationCommands(database: Database) {
  const sql = database.$client;
  return {
    async ensure() {
      await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_conversation_commands(
        thread_id text NOT NULL, command_id text NOT NULL, run_id text NOT NULL,
        owner_user_id text NOT NULL, bot_id text NOT NULL, payload jsonb NOT NULL, input jsonb NOT NULL,
        status text NOT NULL DEFAULT 'accepted', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(thread_id,command_id), UNIQUE(thread_id,run_id)
      )`);
      await sql.unsafe(
        "ALTER TABLE chisabot_conversation_commands ADD COLUMN IF NOT EXISTS execution_run_id text",
      );
    },
    async accept(
      owner: string,
      botId: string,
      input: RunAgentInput,
      options?: {
        runId?: string;
        onAcceptedInTx?: (
          record: ConversationCommandRecord,
          tx: Pick<Database["$client"], "unsafe">,
        ) => Promise<void>;
      },
    ) {
      const latest = input.messages.findLast(
        (message) => message.role === "user",
      );
      if (!latest) throw new Error("A user message is required.");
      const commandId = conversationCommandId(latest.id, input.forwardedProps);
      const revision = regenerationRevision(input.forwardedProps);
      const payload = JSON.stringify({
        message: latest,
        forwardedProps: input.forwardedProps ?? null,
      });
      const runId = options?.runId?.trim() || randomUUID();
      const executeAccept = async (tx: Pick<Database["$client"], "unsafe">) => {
        if (revision) {
          // Serialize with edits and branch selection, not with unrelated threads.
          await tx.unsafe(
            "SELECT id FROM chisabot_local_threads WHERE id=$1 AND owner_user_id=$2 FOR UPDATE",
            [input.threadId, owner],
          );
        }
        // The saved run input is replayable admission data, never a model credential or tool grant.
        // PERF-02: 只保留线程里还没有的新消息，避免每轮把整段历史双写进 commands。
        const saved = {
          ...input,
          runId,
          tools: [],
          messages: await trimInputMessagesToNew(
            tx,
            input.threadId,
            input.messages,
          ),
        };
        const inserted = await tx.unsafe<ConversationCommandRecord[]>(
          `INSERT INTO chisabot_conversation_commands(thread_id,command_id,run_id,owner_user_id,bot_id,payload,input)
          VALUES($1,$2,$3,$4,$5,$6::text::jsonb,$7::text::jsonb) ON CONFLICT(thread_id,command_id) DO NOTHING RETURNING *`,
          [
            input.threadId,
            commandId,
            runId,
            owner,
            botId,
            payload,
            JSON.stringify(saved),
          ],
        );
        if (inserted[0]) {
          if (revision) {
            const [active] = await tx.unsafe<{ id: string }[]>(
              `SELECT t.id FROM chisabot_local_threads t
               WHERE t.id=$1 AND t.owner_user_id=$2 AND t.agent_id=$3
                 AND t.messages->-1->>'role'='user' AND t.messages->-1->>'id'=$4
                 AND (SELECT count(*) FROM chisabot_thread_truncations WHERE thread_id=t.id)=$5::bigint
                 AND (SELECT mode FROM chisabot_thread_truncations WHERE thread_id=t.id ORDER BY id DESC LIMIT 1)='regenerate'`,
              [input.threadId, owner, botId, latest.id, revision],
            );
            if (!active)
              throw Object.assign(new Error("会话版本已变化，请刷新后重试。"), {
                status: 409,
              });
          }
          if (options?.onAcceptedInTx) {
            await options.onAcceptedInTx(inserted[0], tx);
          }
          return { record: inserted[0], alreadyAccepted: false };
        }
        const [existing] = await tx.unsafe<
          (ConversationCommandRecord & { matches: boolean })[]
        >(
          `SELECT *,payload=$4::text::jsonb AS matches FROM chisabot_conversation_commands
          WHERE thread_id=$1 AND command_id=$2 AND owner_user_id=$3 AND bot_id=$5`,
          [input.threadId, commandId, owner, payload, botId],
        );
        if (existing?.status === "failed" || existing?.status === "stopped") {
          const [reaccepted] = await tx.unsafe<ConversationCommandRecord[]>(
            `UPDATE chisabot_conversation_commands
             SET run_id=$3, status='accepted', execution_run_id=NULL,
                 payload=$4::text::jsonb, input=$5::text::jsonb, updated_at=now()
             WHERE thread_id=$1 AND command_id=$2 AND status IN ('failed','stopped')
             RETURNING *`,
            [
              input.threadId,
              commandId,
              runId,
              payload,
              JSON.stringify(saved),
            ],
          );
          if (reaccepted) {
            if (revision) {
              const [active] = await tx.unsafe<{ id: string }[]>(
                `SELECT t.id FROM chisabot_local_threads t
                 WHERE t.id=$1 AND t.owner_user_id=$2 AND t.agent_id=$3
                   AND t.messages->-1->>'role'='user' AND t.messages->-1->>'id'=$4
                   AND (SELECT count(*) FROM chisabot_thread_truncations WHERE thread_id=t.id)=$5::bigint
                   AND (SELECT mode FROM chisabot_thread_truncations WHERE thread_id=t.id ORDER BY id DESC LIMIT 1)='regenerate'`,
                [input.threadId, owner, botId, latest.id, revision],
              );
              if (!active)
                throw Object.assign(new Error("会话版本已变化，请刷新后重试。"), {
                  status: 409,
                });
            }
            if (options?.onAcceptedInTx) {
              await options.onAcceptedInTx(reaccepted, tx);
            }
            return { record: reaccepted, alreadyAccepted: false };
          }
        }
        if (!existing?.matches)
          throw Object.assign(
            new Error(
              "This message id was already accepted with different content.",
            ),
            { status: 409 },
          );
        return { record: existing, alreadyAccepted: true };
      };
      if (revision || (options?.onAcceptedInTx && typeof sql.begin === "function")) {
        return sql.begin((tx) => executeAccept(tx));
      }
      return executeAccept(sql);
    },
    async get(owner: string, threadId: string, commandId: string) {
      const [row] = await sql.unsafe<ConversationCommandRecord[]>(
        "SELECT * FROM chisabot_conversation_commands WHERE owner_user_id=$1 AND thread_id=$2 AND command_id=$3",
        [owner, threadId, commandId],
      );
      return row;
    },
    /** 客户端只知道命令的 run_id 时，找到真正执行这一轮的 execution_run_id。 */
    async resolveExecutionRunId(threadId: string, runId: string) {
      const [row] = await sql.unsafe<
        { run_id: string; execution_run_id: string | null }[]
      >(
        `SELECT run_id,execution_run_id FROM chisabot_conversation_commands
         WHERE thread_id=$1 AND (run_id=$2 OR execution_run_id=$2)
         ORDER BY (execution_run_id=$2) DESC, updated_at DESC LIMIT 1`,
        [threadId, runId],
      );
      return row ? (row.execution_run_id ?? row.run_id) : null;
    },
    async pending() {
      return sql.unsafe<
        ConversationCommandRecord[]
      >(`SELECT c.* FROM chisabot_conversation_commands c
        WHERE (
          c.status='accepted'
          AND NOT EXISTS (
            SELECT 1 FROM chisabot_thread_inbox i
            WHERE i.thread_id=c.thread_id AND i.id=c.command_id
              AND i.status IN ('withdrawn','answered','held','paused','stopped','delegated')
          )
        )
        OR (
          c.status='queued'
          AND EXISTS (
            SELECT 1 FROM chisabot_thread_inbox i
            WHERE i.thread_id=c.thread_id AND i.id=c.command_id AND i.status='queued'
          )
        )
        ORDER BY c.created_at`);
    },
    async reconcile() {
      // A crash can follow the durable terminal event but precede command settlement. Finish
      // that bookkeeping from the stored run; never redispatch an already completed effect.
      await sql.unsafe(`UPDATE chisabot_conversation_commands c SET status=CASE
          WHEN r.status='finished' THEN 'settled' WHEN r.status='stopped' THEN 'stopped' ELSE 'failed' END,
          execution_run_id=coalesce(c.execution_run_id,c.run_id),updated_at=now()
        FROM chisabot_local_runs r WHERE r.thread_id=c.thread_id AND r.run_id=c.run_id
          AND c.status IN ('accepted','dispatched') AND r.status IN ('finished','stopped','error','interrupted')
          AND EXISTS(SELECT 1 FROM chisabot_local_events e WHERE e.thread_id=r.thread_id AND e.run_id=r.run_id
            AND e.event->>'type' IN ('RUN_FINISHED','RUN_ERROR'))
          AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=r.thread_id AND d.run_id=r.run_id
            AND d.status IN ('admitting','observing','projecting'))`);
    },
    async join(threadId: string, runId: string, executionRunId: string) {
      await sql.unsafe(
        "UPDATE chisabot_conversation_commands SET status='queued',execution_run_id=$3,updated_at=now() WHERE thread_id=$1 AND run_id=$2 AND status IN ('accepted','queued')",
        [threadId, runId, executionRunId],
      );
    },
    async status(
      threadId: string,
      runId: string,
      status: "dispatched" | "settled" | "stopped" | "failed",
    ) {
      await sql.unsafe(
        "UPDATE chisabot_conversation_commands SET status=$3,execution_run_id=CASE WHEN $3='dispatched' THEN run_id ELSE coalesce(execution_run_id,run_id) END,updated_at=now() WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId, status],
      );
    },
    async statusByCommandId(
      threadId: string,
      commandId: string,
      status: "settled" | "stopped" | "failed",
    ) {
      await sql.unsafe(
        "UPDATE chisabot_conversation_commands SET status=$3,updated_at=now() WHERE thread_id=$1 AND command_id=$2 AND status IN ('accepted','queued','dispatched')",
        [threadId, commandId, status],
      );
    },
  };
}
export type ConversationCommands = ReturnType<
  typeof createConversationCommands
>;

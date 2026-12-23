import type { RunAgentInput } from "@ag-ui/client";
import type { AuditInitiator } from "../audit";
import type { Database } from "../db/client";
import { CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE } from "./dsh-settlement-kernel";
import { trimRunInputToNewMessages } from "./input-trim";

export { CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE };

type SqlExecutor = Pick<Database["$client"], "unsafe">;

export type DshRunRecord = {
  thread_id: string;
  run_id: string;
  owner_user_id: string;
  bot_id: string;
  session_id: string;
  binding_revision: number;
  generation: string;
  baseline: number;
  input: RunAgentInput;
  status: string;
  stop_requested: boolean;
  initiator: AuditInitiator;
  request_id: string;
};
export function createDshRunJournal(database: Database) {
  const sql = database.$client;
  return {
    async ensure() {
      await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_dsh_runs (
        thread_id text NOT NULL, run_id text NOT NULL, owner_user_id text NOT NULL, bot_id text NOT NULL,
        session_id text NOT NULL, binding_revision integer NOT NULL, generation text NOT NULL, baseline integer NOT NULL,
        input jsonb NOT NULL, status text NOT NULL, stop_requested boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(thread_id,run_id)
      )`);
      await sql.unsafe(
        'ALTER TABLE chisabot_dsh_runs ADD COLUMN IF NOT EXISTS initiator jsonb NOT NULL DEFAULT \'{"kind":"person"}\'::jsonb, ADD COLUMN IF NOT EXISTS request_id text',
      );
      await sql.unsafe(
        "UPDATE chisabot_dsh_runs SET request_id=coalesce(input->'resume'->0->>'interruptId', (SELECT m->>'id' FROM jsonb_array_elements(input->'messages') WITH ORDINALITY AS e(m,n) WHERE m->>'role'='user' ORDER BY n DESC LIMIT 1)) WHERE request_id IS NULL",
      );
    },
    async get(
      threadId: string,
      runId: string,
    ): Promise<DshRunRecord | undefined> {
      const [row] = await sql.unsafe<DshRunRecord[]>(
        "SELECT * FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId],
      );
      return row;
    },
    async accept(record: Omit<DshRunRecord, "status" | "stop_requested">) {
      // PERF-02: 只保存本轮新消息；恢复时投影基线使用当前 run 的完整 input.messages。
      const input = await trimRunInputToNewMessages(sql, record.input);
      const rows = await sql.unsafe(
        `INSERT INTO chisabot_dsh_runs(thread_id,run_id,owner_user_id,bot_id,session_id,binding_revision,generation,baseline,input,initiator,request_id,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::text::jsonb,$10::text::jsonb,$11,'admitting')
        ON CONFLICT(thread_id,run_id) DO UPDATE SET baseline=excluded.baseline,input=excluded.input,request_id=excluded.request_id,status='admitting',updated_at=now()
        WHERE chisabot_dsh_runs.status='projecting' AND NOT chisabot_dsh_runs.stop_requested
          AND chisabot_dsh_runs.generation=excluded.generation AND chisabot_dsh_runs.session_id=excluded.session_id
        RETURNING run_id`,
        [
          record.thread_id,
          record.run_id,
          record.owner_user_id,
          record.bot_id,
          record.session_id,
          record.binding_revision,
          record.generation,
          record.baseline,
          JSON.stringify(input),
          JSON.stringify(record.initiator),
          record.request_id,
        ],
      );
      if (!rows.length)
        throw new Error(
          "This run has an unfinished or stopped segment; it cannot accept another input.",
        );
    },
    async status(
      threadId: string,
      runId: string,
      status:
        | "observing"
        | "projecting"
        | "waiting"
        | "settled"
        | "interrupted",
    ) {
      await sql.unsafe(
        "UPDATE chisabot_dsh_runs SET status=$3,updated_at=now() WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId, status],
      );
    },
    async pending() {
      return sql.unsafe<DshRunRecord[]>(
        "SELECT * FROM chisabot_dsh_runs WHERE status IN ('admitting','observing','projecting') ORDER BY created_at",
      );
    },
    /**
     * 恢复前幂等对账：若 `chisabot_local_runs` 已终态为 `finished` 且事件表已有非 `interrupt` 的
     * `RUN_FINISHED`，说明 canonical 投影已落库完成，直接把滞留的 DSH 日志行结算为 `settled`，
     * 避免被恢复扫盘重新拉起。
     */
    async reconcileSettled(): Promise<{ settled: number }> {
      const [tables] = await sql.unsafe<
        { dsh_runs: boolean; runs: boolean; events: boolean }[]
      >(
        `SELECT
          to_regclass('public.chisabot_dsh_runs') IS NOT NULL AS dsh_runs,
          to_regclass('public.chisabot_local_runs') IS NOT NULL AS runs,
          to_regclass('public.chisabot_local_events') IS NOT NULL AS events`,
      );
      if (!tables?.dsh_runs || !tables?.runs || !tables?.events) {
        return { settled: 0 };
      }
      const rows = await sql.unsafe<{ run_id: string }[]>(
        `UPDATE chisabot_dsh_runs d
         SET status = 'settled', updated_at = now()
         WHERE d.status IN ('admitting','observing','projecting')
           AND EXISTS (
             SELECT 1 FROM chisabot_local_runs r
             WHERE r.thread_id = d.thread_id
               AND r.run_id = d.run_id
               AND r.status = 'finished'
           )
           AND EXISTS (
             SELECT 1 FROM chisabot_local_events e
             WHERE e.thread_id = d.thread_id
               AND e.run_id = d.run_id
               AND e.event->>'type' = 'RUN_FINISHED'
               AND coalesce(e.event->'outcome'->>'type', '') <> 'interrupt'
           )
         RETURNING d.run_id`,
      );
      return { settled: rows.length };
    },
    /**
     * 存量已污染回合幂等自愈：
     * 仅命中同时满足「同一 (thread_id, run_id) 已落库非 interrupt 的 RUN_FINISHED（序号 S1）」
     * 且「存在 sequence > S1 的伪造 DSH_RUNTIME_ERROR：这段对话已被编辑，旧版本的执行不能写入当前对话。」的记录。
     * 真实编辑/截断路径（truncateThread）会删除被截断 run 的事件与运行行且运行中禁止截断，因此零误伤。
     */
    async reconcileCorruptedCompletedRuns(): Promise<{
      repaired: number;
      removedEvents: number;
      restoredBindings: number;
    }> {
      const [tables] = await sql.unsafe<
        {
          dsh_runs: boolean;
          events: boolean;
          runs: boolean;
          threads: boolean;
          commands: boolean;
          core_bindings: boolean;
        }[]
      >(
        `SELECT
          to_regclass('public.chisabot_dsh_runs') IS NOT NULL AS dsh_runs,
          to_regclass('public.chisabot_local_events') IS NOT NULL AS events,
          to_regclass('public.chisabot_local_runs') IS NOT NULL AS runs,
          to_regclass('public.chisabot_local_threads') IS NOT NULL AS threads,
          to_regclass('public.chisabot_conversation_commands') IS NOT NULL AS commands,
          to_regclass('public.chisabot_run_core_bindings') IS NOT NULL AS core_bindings`,
      );
      if (!tables?.events || !tables?.runs) {
        return { repaired: 0, removedEvents: 0, restoredBindings: 0 };
      }
      const runTx = async (tx: SqlExecutor) => {
        const targets = await tx.unsafe<
          { thread_id: string; run_id: string; finished_seq: string }[]
        >(
          `SELECT
             f.thread_id,
             f.run_id,
             min(f.sequence)::text AS finished_seq
           FROM chisabot_local_events f
           WHERE f.event->>'type' = 'RUN_FINISHED'
             AND coalesce(f.event->'outcome'->>'type', '') <> 'interrupt'
             AND EXISTS (
               SELECT 1
               FROM chisabot_local_events e
               WHERE e.thread_id = f.thread_id
                 AND e.run_id = f.run_id
                 AND e.sequence > f.sequence
                 AND e.event->>'type' = 'RUN_ERROR'
                 AND e.event->>'code' = 'DSH_RUNTIME_ERROR'
                 AND e.event->>'message' = $1
             )
           GROUP BY f.thread_id, f.run_id
           ORDER BY f.thread_id, f.run_id`,
          [CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE],
        );
        if (!targets.length) {
          return { repaired: 0, removedEvents: 0, restoredBindings: 0 };
        }
        let repaired = 0;
        let removedEvents = 0;
        let restoredBindings = 0;
        for (const target of targets) {
          if (tables.threads) {
            // 严格遵守全局锁序：先锁 chisabot_local_threads，再动子表，避免与 truncate/ledger 形成 AB-BA 死锁。
            const [lockedThread] = await tx.unsafe<{ run_id: string | null }[]>(
              "SELECT run_id FROM chisabot_local_threads WHERE id = $1 FOR UPDATE",
              [target.thread_id],
            );
            if (lockedThread?.run_id === target.run_id) {
              continue;
            }
          }
          const deleted = await tx.unsafe<{ sequence: string }[]>(
            `DELETE FROM chisabot_local_events
             WHERE thread_id = $1
               AND run_id = $2
               AND sequence > $3::bigint
               AND event->>'type' = 'RUN_ERROR'
               AND event->>'code' = 'DSH_RUNTIME_ERROR'
               AND event->>'message' = $4
             RETURNING sequence::text AS sequence`,
            [
              target.thread_id,
              target.run_id,
              target.finished_seq,
              CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
            ],
          );
          if (!deleted.length) {
            continue;
          }
          repaired += 1;
          removedEvents += deleted.length;
          await tx.unsafe(
            `UPDATE chisabot_local_runs
             SET status = 'finished'
             WHERE thread_id = $1 AND run_id = $2 AND status = 'error'`,
            [target.thread_id, target.run_id],
          );
          if (tables.dsh_runs) {
            await tx.unsafe(
              `UPDATE chisabot_dsh_runs
               SET status = 'settled', updated_at = now()
               WHERE thread_id = $1
                 AND run_id = $2
                 AND status IN ('interrupted', 'projecting', 'admitting', 'observing')`,
              [target.thread_id, target.run_id],
            );
          }
          if (tables.commands) {
            await tx.unsafe(
              `UPDATE chisabot_conversation_commands
               SET status = 'settled', updated_at = now()
               WHERE thread_id = $1 AND run_id = $2 AND status = 'failed'`,
              [target.thread_id, target.run_id],
            );
          }
          if (tables.core_bindings) {
            const restored = await tx.unsafe<{ run_id: string }[]>(
              `UPDATE chisabot_run_core_bindings
               SET state = 'completed', failure_code = NULL, updated_at = now()
               WHERE thread_id = $1
                 AND run_id = $2
                 AND canonical_target = 'native:dsh'
                 AND state = 'failed'
                 AND failure_code = 'core_dsh_unavailable'
               RETURNING run_id`,
              [target.thread_id, target.run_id],
            );
            restoredBindings += restored.length;
          }
          if (tables.threads) {
            await tx.unsafe(
              `UPDATE chisabot_local_threads
               SET snapshot_sequence = (
                 SELECT coalesce(max(sequence), 0)
                 FROM chisabot_local_events
                 WHERE thread_id = $1
               )
               WHERE id = $1
                 AND snapshot_sequence > (
                   SELECT coalesce(max(sequence), 0)
                   FROM chisabot_local_events
                   WHERE thread_id = $1
                 )`,
              [target.thread_id],
            );
          }
        }
        return {
          repaired,
          removedEvents,
          restoredBindings,
        };
      };
      if (typeof sql.begin === "function") {
        return sql.begin((tx) => runTx(tx));
      }
      return runTx(sql);
    },
    async stop(threadId: string, runId?: string) {
      const rows = await sql.unsafe(
        "UPDATE chisabot_dsh_runs SET stop_requested=true,status=CASE WHEN status='waiting' THEN 'settled' ELSE status END,updated_at=now() WHERE thread_id=$1 AND ($2::text IS NULL OR run_id=$2) AND status IN ('admitting','observing','projecting','waiting') RETURNING run_id",
        [threadId, runId ?? null],
      );
      return rows.length > 0;
    },
    async continuationRefusal(threadId: string, runId: string) {
      const [run] = await sql.unsafe<{ stopped: boolean; current: boolean }[]>(
        `SELECT d.stop_requested AS stopped,
        EXISTS(SELECT 1 FROM chisabot_runtime_bindings b WHERE b.thread_id=d.thread_id AND b.active AND b.revision=d.binding_revision AND b.session_id=d.session_id) AS current
        FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.run_id=$2`,
        [threadId, runId],
      );
      return run?.stopped
        ? "这一轮已被停止，未执行之后到达的批准。"
        : run && !run.current
          ? "这段对话已被编辑，旧版本的批准不能继续执行。"
          : null;
    },
  };
}
export type DshRunJournal = ReturnType<typeof createDshRunJournal>;

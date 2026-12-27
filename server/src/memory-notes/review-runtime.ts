import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
import type { ModelCompleter } from "../routing/model";
import type { MemoryNotesService } from "../runtime/service-types";
import { repeatAfterEach } from "../work/loop";
import {
  createMemoryReviewSweep,
  type MemoryReviewSweep,
} from "./review-sweep";
import type { TidySql } from "./tidy";

export type ReviewBudgetResolver = () => Promise<{
  keeperTokens: number;
  auxiliaryContextWindowTokens?: number | null;
  inputCeilingTokens?: number;
} | null>;

export function createRuntimeMemoryReviewSweep(options: {
  database: Database;
  memoryNotes: Pick<MemoryNotesService, "applyReview">;
  memoryReviewModel: ModelCompleter;
  resolveInputBudget?: ReviewBudgetResolver;
}): MemoryReviewSweep {
  const sql = options.database.$client as unknown as TidySql;
  return createMemoryReviewSweep({
    sql,
    listIdleThreads: async (ownerUserId, idleMinutes) => {
      const rows = await options.database.$client.unsafe<
        Array<{
          id: string;
          agent_id: string;
          messages: unknown;
          updated_at: Date | string;
        }>
      >(
        `SELECT id, agent_id, messages, updated_at
         FROM chisabot_local_threads
         WHERE owner_user_id = $1
           AND archived = false
           AND thread_kind = 'primary'
           AND run_id IS NULL
           AND agent_id IS NOT NULL
           AND updated_at <= now() - ($2 * interval '1 minute')
         ORDER BY updated_at DESC
         LIMIT 20`,
        [ownerUserId, idleMinutes],
      );
      return rows.map((row) => ({
        id: row.id,
        agentId: row.agent_id,
        messages: row.messages,
        updatedAt: row.updated_at,
      }));
    },
    complete: (prompt, { ownerUserId, signal }) =>
      options.memoryReviewModel(prompt, signal, {
        userId: ownerUserId,
        kind: "summary",
      }),
    applyReview: (owner, input) =>
      options.memoryNotes.applyReview(owner, input),
    ...(options.resolveInputBudget
      ? { resolveInputBudget: options.resolveInputBudget }
      : {}),
    log: (line) => logger.info(line),
  });
}

export function startRuntimeMemoryReviewSweep(options: {
  database: Database;
  memoryNotes: Pick<MemoryNotesService, "applyReview">;
  memoryReviewModel: ModelCompleter;
  resolveInputBudget?: ReviewBudgetResolver;
}): { stop: () => void } {
  const sweep = createRuntimeMemoryReviewSweep(options);
  return repeatAfterEach(async () => {
    try {
      const report = await sweep.runOnce();
      if (report.reviewed.length || report.failed.length) {
        logger.info(JSON.stringify({ type: "memory-review", ...report }));
      }
    } catch (error) {
      logger.warn(
        "[memory-review] a sweep could not run:",
        reasonWithoutStatement(error),
      );
    }
  }, 60_000);
}

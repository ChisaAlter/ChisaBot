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

/**
 * 共享模型 provider 是否处于 idle：没有活跃的本地回合或 DSH 回合时，provider 已释放。
 * 查询失败按「不 idle」处理，保持原有复盘行为。
 */
async function providerIsIdle(database: Database): Promise<boolean> {
  try {
    const rows = await database.$client.unsafe<{ active: number }[]>(
      `SELECT (
         (SELECT count(*) FROM chisabot_local_threads WHERE run_id IS NOT NULL) +
         (SELECT count(*) FROM chisabot_dsh_runs WHERE status IN ('admitting','observing','projecting'))
       )::int AS active`,
    );
    return (rows[0]?.active ?? 0) === 0;
  } catch {
    return false;
  }
}

export function createRuntimeMemoryReviewSweep(options: {
  database: Database;
  memoryNotes: Pick<MemoryNotesService, "applyReview">;
  memoryReviewModel: ModelCompleter;
  resolveInputBudget?: ReviewBudgetResolver;
  providerIdle?: () => Promise<boolean> | boolean;
  shortLivedComplete?: (
    prompt: string,
    context: { ownerUserId: string; signal: AbortSignal },
  ) => Promise<string>;
}): MemoryReviewSweep {
  const sql = options.database.$client as unknown as TidySql;
  const shortLivedComplete =
    options.shortLivedComplete ??
    (async (
      prompt: string,
      { ownerUserId, signal }: { ownerUserId: string; signal: AbortSignal },
    ) => {
      const controller = new AbortController();
      const abort = () => controller.abort(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      try {
        return await options.memoryReviewModel(prompt, controller.signal, {
          userId: ownerUserId,
          kind: "summary",
        });
      } finally {
        signal.removeEventListener("abort", abort);
      }
    });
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
    providerIdle:
      options.providerIdle ?? (() => providerIsIdle(options.database)),
    shortLivedComplete,
    log: (line) => logger.info(line),
  });
}

export function startRuntimeMemoryReviewSweep(options: {
  database: Database;
  memoryNotes: Pick<MemoryNotesService, "applyReview">;
  memoryReviewModel: ModelCompleter;
  resolveInputBudget?: ReviewBudgetResolver;
  providerIdle?: () => Promise<boolean> | boolean;
  shortLivedComplete?: (
    prompt: string,
    context: { ownerUserId: string; signal: AbortSignal },
  ) => Promise<string>;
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

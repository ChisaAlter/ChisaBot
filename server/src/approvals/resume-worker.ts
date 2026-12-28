import { dispatchContinuationWork } from "../conversations/continuation-work";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
import { type Repeating, repeatAfterEach } from "../work/loop";
import {
  DEFAULT_MAX_ATTEMPTS,
  type WorkItem,
  type WorkQueue,
} from "../work/queue";

/**
 * One worker for every durable resume path (approval resume, confirmation resume, interaction resume).
 *
 * Each kind keeps its own claim/lease and handler, but claim → run → finish/release/abandon and the
 * continuation handoff live here once. That is what keeps the two paths from drifting: a fix to
 * retry, lease loss, or exhausted-attempt handling applies to all of them.
 */
export type ResumeWorkerHandler = {
  kind: string;
  owner: string;
  leaseMs: number;
  /** Delay before a failed item is offered again. */
  retryDelayMs: number;
  maxAttempts?: number;
  /**
   * Continuation work is owned by the runner once admitted: finish the work item as soon as the
   * handler calls `onAdmitted`, and let `dispatchContinuationWork` handle deferred/cancelled retries.
   */
  continuation?: boolean;
  run(item: WorkItem, onAdmitted: () => void): Promise<void>;
  /** Called when the item has used its last attempt; the handler settles it instead of retrying. */
  onExhausted?(item: WorkItem, reason: string): Promise<void>;
  /** Log type for the outer claim/processing failure. */
  logType?: string;
  /** Log type for a failure while settling an exhausted item. */
  exhaustedLogType?: string;
};

export type ResumeWorkerDeps = {
  database: Database;
  queue: WorkQueue;
  handler: ResumeWorkerHandler;
  admissionClosed?: () => Promise<boolean>;
};

/**
 * Claim and process at most one due item. Returns true when an item was claimed.
 *
 * Exported separately so recovery tests can drive one tick deterministically without timers.
 */
export async function runResumeWorkerOnce(
  deps: ResumeWorkerDeps,
): Promise<boolean> {
  const { database, queue, handler } = deps;
  if (deps.admissionClosed && (await deps.admissionClosed())) return false;
  const [item] = await queue.claim({
    kind: handler.kind,
    owner: handler.owner,
    leaseMs: handler.leaseMs,
    limit: 1,
    maxAttempts: handler.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  });
  if (!item) return false;

  if (handler.continuation) {
    await dispatchContinuationWork(
      database,
      queue,
      item,
      handler.owner,
      (onAdmitted) => handler.run(item, onAdmitted),
    );
    return true;
  }

  try {
    await handler.run(item, () => {});
    if (
      !(await queue.finish({
        kind: item.kind,
        key: item.key,
        owner: handler.owner,
      }))
    )
      throw new Error("The resume work lease was lost before completion.");
    return true;
  } catch (error) {
    const reason = reasonWithoutStatement(error);
    if (
      handler.onExhausted &&
      item.attempts >= (handler.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
    ) {
      try {
        await handler.onExhausted(item, reason);
        await queue.finish({
          kind: item.kind,
          key: item.key,
          owner: handler.owner,
        });
        return true;
      } catch (failure) {
        logger.error(
          JSON.stringify({
            type: handler.exhaustedLogType ?? "resume-abandon-error",
            kind: item.kind,
            key: item.key,
            error:
              failure instanceof Error ? failure.message : String(failure),
            timestamp: new Date().toISOString(),
          }),
        );
      }
    }
    await queue.release({
      kind: item.kind,
      key: item.key,
      owner: handler.owner,
      delayMs: handler.retryDelayMs,
      reason,
    });
    throw error;
  }
}

export function createResumeWorker(
  deps: ResumeWorkerDeps & { everyMs: number },
): Repeating {
  const { everyMs, ...workerDeps } = deps;
  return repeatAfterEach(async () => {
    try {
      await runResumeWorkerOnce(workerDeps);
    } catch (error) {
      logger.error(
        JSON.stringify({
          type: workerDeps.handler.logType ?? "resume-worker-error",
          kind: workerDeps.handler.kind,
          error: reasonWithoutStatement(error),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }, everyMs);
}

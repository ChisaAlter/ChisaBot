import type {
  MemoryReviewAction,
  MemoryReviewBatchView,
} from "../../../shared/memory-notes";
import {
  applyMemoryReview,
  buildMemoryReviewPrompt,
  buildReviewTranscript,
  getMemoryReviewThreadState,
  listEnabledMemoryReviewOwners,
  loadReviewNotes,
  parseMemoryReviewActions,
  type ReviewMessage,
  recordMemoryReviewFailure,
  recordMemoryReviewSuccess,
} from "./review";
import type { TidySql } from "./tidy";

export const MEMORY_REVIEW_RETRY_MS = 30 * 60_000;
export const MEMORY_REVIEW_TIMEOUT_MS = 30_000;
export const MEMORY_REVIEW_MAX_THREADS_PER_SWEEP = 2;

export type MemoryReviewIdleThread = {
  id: string;
  agentId: string;
  messages: unknown;
  updatedAt: string | Date;
};

export type MemoryReviewSweepOptions = {
  sql: TidySql;
  listIdleThreads: (
    ownerUserId: string,
    idleMinutes: number,
  ) => Promise<MemoryReviewIdleThread[]>;
  complete: (
    prompt: string,
    context: { ownerUserId: string; signal: AbortSignal },
  ) => Promise<string>;
  applyReview?: (
    owner: string,
    input: {
      agentId: string | null;
      threadId: string | null;
      actions: readonly MemoryReviewAction[];
    },
  ) => Promise<MemoryReviewBatchView | null>;
  now?: () => number;
  maxThreadsPerSweep?: number;
  timeoutMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
};

export type MemoryReviewSweepReport = {
  owners: number;
  reviewed: string[];
  applied: string[];
  failed: string[];
};

export function createMemoryReviewSweep(options: MemoryReviewSweepOptions) {
  const now = options.now ?? Date.now;
  const maxThreads =
    options.maxThreadsPerSweep ?? MEMORY_REVIEW_MAX_THREADS_PER_SWEEP;
  const timeoutMs = options.timeoutMs ?? MEMORY_REVIEW_TIMEOUT_MS;
  const retryMs = options.retryMs ?? MEMORY_REVIEW_RETRY_MS;
  const applyReview =
    options.applyReview ??
    ((
      owner: string,
      input: Parameters<
        NonNullable<MemoryReviewSweepOptions["applyReview"]>
      >[1],
    ) => applyMemoryReview(options.sql, owner, input));

  async function runOnce(): Promise<MemoryReviewSweepReport> {
    const owners = await listEnabledMemoryReviewOwners(options.sql);
    const report: MemoryReviewSweepReport = {
      owners: owners.length,
      reviewed: [],
      applied: [],
      failed: [],
    };
    let processed = 0;
    for (const owner of owners) {
      if (processed >= maxThreads) break;
      const threads = await options.listIdleThreads(
        owner.ownerUserId,
        owner.idleMinutes,
      );
      for (const thread of threads) {
        if (processed >= maxThreads) break;
        const messages = Array.isArray(thread.messages)
          ? (thread.messages as ReviewMessage[])
          : [];
        if (messages.length === 0) continue;
        const state = await getMemoryReviewThreadState(
          options.sql,
          owner.ownerUserId,
          thread.id,
        );
        const fromIndex =
          state && state.reviewedMessageCount <= messages.length
            ? state.reviewedMessageCount
            : 0;
        if (messages.length <= fromIndex) continue;
        const nowMs = now();
        if (state?.lastError && state.lastAttemptAt) {
          const lastAttempt = Date.parse(state.lastAttemptAt);
          if (!Number.isNaN(lastAttempt) && nowMs - lastAttempt < retryMs) {
            continue;
          }
        }
        const { transcript, nextIndex } = buildReviewTranscript(
          messages,
          fromIndex,
        );
        if (!transcript) {
          await recordMemoryReviewSuccess(options.sql, {
            ownerUserId: owner.ownerUserId,
            threadId: thread.id,
            agentId: thread.agentId,
            reviewedMessageCount: nextIndex,
            at: new Date(nowMs),
          });
          continue;
        }
        processed += 1;
        const notes = await loadReviewNotes(
          options.sql,
          owner.ownerUserId,
          thread.agentId,
        );
        const prompt = buildMemoryReviewPrompt({ notes, transcript });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const raw = await options.complete(prompt, {
            ownerUserId: owner.ownerUserId,
            signal: controller.signal,
          });
          const { actions, skipped } = parseMemoryReviewActions(raw, notes);
          if (
            actions.length === 0 &&
            skipped.length > 0 &&
            skipped[0]?.includes("JSON")
          ) {
            throw new Error(skipped[0]);
          }
          let batch: MemoryReviewBatchView | null = null;
          if (actions.length > 0) {
            batch = await applyReview(owner.ownerUserId, {
              agentId: thread.agentId,
              threadId: thread.id,
              actions,
            });
          }
          await recordMemoryReviewSuccess(options.sql, {
            ownerUserId: owner.ownerUserId,
            threadId: thread.id,
            agentId: thread.agentId,
            reviewedMessageCount: nextIndex,
            at: new Date(now()),
          });
          report.reviewed.push(thread.id);
          if (batch) report.applied.push(batch.batchId);
          if (skipped.length > 0) {
            options.log?.(
              JSON.stringify({
                type: "memory-review-skipped",
                threadId: thread.id,
                skipped: skipped.slice(0, 5),
              }),
            );
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          await recordMemoryReviewFailure(options.sql, {
            ownerUserId: owner.ownerUserId,
            threadId: thread.id,
            agentId: thread.agentId,
            error: message,
            at: new Date(now()),
          });
          report.failed.push(thread.id);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return report;
  }

  return { runOnce };
}

export type MemoryReviewSweep = ReturnType<typeof createMemoryReviewSweep>;

import type { Database } from "../db/client";
import { ensureContinuationGuardTable } from "../db/runtime-tables/continuation-guard";

/** Two continuations in a row with no successful tool call means the loop is stuck. */
export const NO_PROGRESS_STRIKES = 2;
/** Three continuations in a row failing with the same error means retrying will not help. */
export const SAME_ERROR_STRIKES = 3;

export type ContinuationGuardState = {
  noProgressStrikes: number;
  lastError: string | null;
  sameErrorStrikes: number;
};

export type ContinuationOutcome = {
  successfulToolCalls: number;
  /** A normal text reply is progress even when the turn called no tools. */
  replyText?: string | null;
  error?: string | null;
};

export type ContinuationGuardDecision = {
  state: ContinuationGuardState;
  stalled: boolean;
  reason?: "no_progress" | "same_error";
  message?: string;
};

function normalizeError(error: string | null | undefined): string | null {
  const text = error?.replace(/\s+/g, " ").trim().slice(0, 500);
  return text ? text : null;
}

/** Pure transition: one continuation outcome in, the next guard state and verdict out. */
export function nextContinuationGuard(
  previous: ContinuationGuardState,
  outcome: ContinuationOutcome,
): ContinuationGuardDecision {
  const error = normalizeError(outcome.error);
  const progressed =
    outcome.successfulToolCalls > 0 ||
    (outcome.replyText?.trim().length ?? 0) > 0;
  const noProgressStrikes = progressed ? 0 : previous.noProgressStrikes + 1;
  const sameErrorStrikes = error
    ? previous.lastError === error
      ? previous.sameErrorStrikes + 1
      : 1
    : 0;
  const state: ContinuationGuardState = {
    noProgressStrikes,
    lastError: error,
    sameErrorStrikes,
  };
  if (sameErrorStrikes >= SAME_ERROR_STRIKES)
    return {
      state,
      stalled: true,
      reason: "same_error",
      message: `stalled: 续执行连续 ${SAME_ERROR_STRIKES} 次遇到相同错误（${error}），已停止重试。`,
    };
  if (noProgressStrikes >= NO_PROGRESS_STRIKES)
    return {
      state,
      stalled: true,
      reason: "no_progress",
      message: `stalled: 续执行连续 ${NO_PROGRESS_STRIKES} 次没有成功的工具调用，已停止重试。`,
    };
  return { state, stalled: false };
}

export async function recordContinuationOutcome(
  database: Database,
  input: { threadId: string; outcome: ContinuationOutcome },
): Promise<ContinuationGuardDecision> {
  await ensureContinuationGuardTable(database.$client);
  const sql = database.$client;
  return sql.begin(async (tx) => {
    await tx.unsafe(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [`continuation-guard:${input.threadId}`],
    );
    const [row] = await tx.unsafe<
      {
        no_progress_strikes: number;
        last_error: string | null;
        same_error_strikes: number;
      }[]
    >(
      "SELECT no_progress_strikes,last_error,same_error_strikes FROM chisabot_continuation_guard WHERE thread_id=$1",
      [input.threadId],
    );
    const decision = nextContinuationGuard(
      {
        noProgressStrikes: row?.no_progress_strikes ?? 0,
        lastError: row?.last_error ?? null,
        sameErrorStrikes: row?.same_error_strikes ?? 0,
      },
      input.outcome,
    );
    await tx.unsafe(
      `INSERT INTO chisabot_continuation_guard(thread_id,no_progress_strikes,last_error,same_error_strikes,updated_at)
       VALUES($1,$2,$3,$4,now())
       ON CONFLICT(thread_id) DO UPDATE SET no_progress_strikes=excluded.no_progress_strikes,
         last_error=excluded.last_error,same_error_strikes=excluded.same_error_strikes,updated_at=now()`,
      [
        input.threadId,
        decision.state.noProgressStrikes,
        decision.state.lastError,
        decision.state.sameErrorStrikes,
      ],
    );
    return decision;
  });
}

export async function resetContinuationGuard(
  database: Database,
  threadId: string,
): Promise<void> {
  await ensureContinuationGuardTable(database.$client);
  await database.$client.unsafe(
    "DELETE FROM chisabot_continuation_guard WHERE thread_id=$1",
    [threadId],
  );
}

let configuredDatabase: Database | undefined;

/** Register the deployment database so turn entry points can reset the guard without a handle. */
export function configureContinuationGuard(database: Database): void {
  configuredDatabase = database;
}

/** Reset a thread's guard from a path that has no database handle (new user turn, successful continuation). */
export async function resetContinuationGuardForThread(
  threadId: string,
): Promise<void> {
  if (!configuredDatabase) return;
  await resetContinuationGuard(configuredDatabase, threadId);
}

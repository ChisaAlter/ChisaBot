import type { AbstractAgent } from "@ag-ui/client";
import { CHISABOT_WAITING_METADATA } from "../approvals/native-context";
import type { AuditInitiator } from "../audit";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import type { createConfirmations } from "../confirmations/service";
import type { Database } from "../db/client";
import { stripWaitingContinuationMessages } from "../lib/wire-events";
import type { LocalConversationBackend } from "../local-conversations";
import type { TurnRunner } from "../turns/types";
import {
  executionClass,
  executionDeadline,
  withCapacityFeedback,
} from "./capacity";
import {
  configureContinuationGuard,
  recordContinuationOutcome,
  resetContinuationGuard,
} from "./continuation-guard";
import {
  assertContinuationAvailable,
  ContinuationCancelled,
  ContinuationDeferred,
  existingContinuation,
  isContinuationDeferred,
} from "./continuation-work";
import { assertConversationAdmissionOpenAsync } from "./maintenance";
import { runAssertionValue } from "./protocol";
import { createDshRunJournal } from "./run-journal";

/** Resume the saved effect once, then continue the conversation from its real receipt. */
export function createConfirmationResumer(options: {
  database: Database;
  backend: LocalConversationBackend;
  confirmations: ReturnType<typeof createConfirmations>;
  buildAgentFor(input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
  }): Promise<AbstractAgent>;
  runTurn: TurnRunner;
  /** Renew only a server-stored, durably approved delegation; live callbacks keep their expiry. */
  refreshRunAssertion?(
    signed: unknown,
    ownerUserId: string,
    agentId: string,
  ): string | null;
  /** Called when a transferred approval (`demoted_worker_id` set) settles and resumes on its background worker thread. */
  onDemotedWorkerWake?(input: {
    workerId: string;
    ownerUserId: string;
    requestId: string;
    approved: boolean;
    result: { content: string; error?: string };
  }): Promise<void> | void;
}) {
  const { database, backend } = options;
  configureContinuationGuard(database);
  const journal = createDshRunJournal(database);
  return async (
    ownerUserId: string,
    requestId: string,
    onAdmitted?: () => void,
  ) => {
    await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
    const decision = await options.confirmations.durableDecision(
      ownerUserId,
      requestId,
    );
    if (!decision) return;
    const { snapshot } = decision;
    const demotedWorkerId = decision.demotedWorkerId ?? null;
    const targetThreadId = demotedWorkerId
      ? `worker-${demotedWorkerId}`
      : snapshot.threadId;
    const runId = `confirmation:${requestId}`;
    const existing = await existingContinuation(
      database,
      targetThreadId,
      runId,
    );
    if (existing !== "new") {
      if (existing === "accepted") onAdmitted?.();
      return;
    }
    const refusal = await journal.continuationRefusal(
      snapshot.threadId,
      snapshot.runId,
    );
    if (refusal) {
      if (onAdmitted) throw new ContinuationCancelled(refusal);
      return;
    }
    if (backend.control.isActive(targetThreadId))
      throw new ContinuationDeferred(
        "The conversation is still settling its previous execution.",
      );
    await assertContinuationAvailable(database, targetThreadId);
    const forwarded =
      snapshot.forwardedProps &&
      typeof snapshot.forwardedProps === "object" &&
      !Array.isArray(snapshot.forwardedProps)
        ? (snapshot.forwardedProps as Record<string, unknown>)
        : {};
    const refreshed = options.refreshRunAssertion?.(
      runAssertionValue(forwarded),
      ownerUserId,
      decision.agentId,
    );
    if (refreshed)
      snapshot.forwardedProps = { ...forwarded, chisabotRun: refreshed };
    const agent = await options.buildAgentFor({
      ownerUserId,
      agentId: decision.agentId,
      initiator: snapshot.initiator ?? { kind: "person" },
    });
    const { DshRuntimeAgent } = await import("../agents/dsh-runtime");
    if (!(agent instanceof DshRuntimeAgent))
      throw new Error(
        "The saved confirmation requires its DSH execution owner.",
      );
    const abort = new AbortController();
    const signal = abort.signal;
    const deadline = executionDeadline(5 * 60_000, () =>
      abort.abort(new Error("确认续执行达到执行时限。")),
    );
    try {
      await withCapacityFeedback(
        (state) => {
          deadline.state(state);
          if (state === "waiting" && onAdmitted)
            throw new ContinuationDeferred("等待后台执行位，已保留你的决定。");
        },
        () =>
          backend.leases.acquire({
            threadId: targetThreadId,
            runId: snapshot.runId,
            userId: ownerUserId,
            agentId: decision.agentId,
            ttlSeconds: 120,
            background:
              Boolean(demotedWorkerId) ||
              executionClass(
                snapshot.initiator ?? { kind: "person" },
                Boolean(forwarded.chisabotWorkerDelivery),
              ).kind === "background",
            signal,
          }),
      );
    } catch (error) {
      deadline.cancel();
      throw error;
    }
    let checking = false;
    let renewAt = Date.now() + 30_000;
    const heartbeat = setInterval(() => {
      if (checking) return;
      checking = true;
      void (async () => {
        const refusal = await journal.continuationRefusal(
          snapshot.threadId,
          snapshot.runId,
        );
        if (refusal) abort.abort(new Error(refusal));
        if (Date.now() >= renewAt) {
          await backend.leases.renew({
            threadId: targetThreadId,
            runId: snapshot.runId,
            ttlSeconds: 120,
          });
          renewAt = Date.now() + 30_000;
        }
      })()
        .catch((error) => abort.abort(error))
        .finally(() => {
          checking = false;
        });
    }, 1000);
    let result: Awaited<ReturnType<typeof agent.resumeConfirmation>>;
    try {
      await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
      const refusal = await journal.continuationRefusal(
        snapshot.threadId,
        snapshot.runId,
      );
      if (refusal) {
        if (onAdmitted) throw new ContinuationCancelled(refusal);
        return;
      }
      result = await agent.resumeConfirmation({ ...decision, signal });
    } catch (error) {
      // A new approval belongs to its own durable decision, not a retry of this one.
      if (error instanceof HeadlessToolSuspension) {
        if (error.waiting.kind === "operation_unknown") {
          await database.$client.begin(async (tx) => {
            await tx.unsafe(
              "UPDATE chisabot_dsh_runs SET status='waiting',updated_at=now() WHERE thread_id=$1 AND run_id=$2 AND NOT stop_requested",
              [snapshot.threadId, snapshot.runId],
            );
            const event = stripWaitingContinuationMessages({
              type: "RUN_FINISHED",
              threadId: snapshot.threadId,
              runId: snapshot.runId,
              outcome: {
                type: "interrupt",
                interrupts: [
                  {
                    id: snapshot.toolCallId,
                    reason: "human_input",
                    message: error.message,
                    metadata: { [CHISABOT_WAITING_METADATA]: error.waiting },
                  },
                ],
              },
            } as import("@ag-ui/client").BaseEvent);
            await tx.unsafe(
              `INSERT INTO chisabot_local_events(thread_id,run_id,event) SELECT $1,$2,$3::text::jsonb
              WHERE EXISTS(SELECT 1 FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2 AND NOT stop_requested)`,
              [snapshot.threadId, snapshot.runId, JSON.stringify(event)],
            );
          });
        }
        return;
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
      deadline.cancel();
      await backend.leases.release({
        threadId: targetThreadId,
        runId: snapshot.runId,
      });
    }
    const afterEffectRefusal = await journal.continuationRefusal(
      snapshot.threadId,
      snapshot.runId,
    );
    if (afterEffectRefusal) {
      if (onAdmitted) throw new ContinuationCancelled(afterEffectRefusal);
      return;
    }
    const runGuardedTurn = async (
      turn: Parameters<TurnRunner>[0],
    ): Promise<void> => {
      try {
        const turnResult = await options.runTurn(turn);
        if (!turnResult?.toolStats) return;
        const guard = await recordContinuationOutcome(database, {
          threadId: targetThreadId,
          outcome: {
            successfulToolCalls: turnResult.toolStats.succeeded,
            replyText: turnResult.replyText,
          },
        });
        if (guard.stalled) {
          await resetContinuationGuard(database, targetThreadId);
          throw new ContinuationCancelled(guard.message ?? "stalled");
        }
        if (
          guard.state.noProgressStrikes === 0 &&
          guard.state.sameErrorStrikes === 0
        )
          await resetContinuationGuard(database, targetThreadId);
      } catch (error) {
        if (
          error instanceof ContinuationCancelled ||
          error instanceof HeadlessToolSuspension ||
          isContinuationDeferred(error)
        )
          throw error;
        if (error instanceof Error) {
          const guard = await recordContinuationOutcome(database, {
            threadId: targetThreadId,
            outcome: { successfulToolCalls: 0, error: error.message },
          });
          if (guard.stalled) {
            await resetContinuationGuard(database, targetThreadId);
            throw new ContinuationCancelled(guard.message ?? "stalled");
          }
        }
        throw error;
      }
    };
    if (demotedWorkerId) {
      const workerSnapshot = {
        ...snapshot,
        threadId: targetThreadId,
      };
      await runGuardedTurn({
        ownerUserId,
        agentId: decision.agentId,
        threadId: targetThreadId,
        routineId: `worker:${demotedWorkerId}`,
        runId,
        initiator: { kind: "routine", id: `worker:${demotedWorkerId}` },
        instruction: "",
        continuation: {
          snapshot: workerSnapshot,
          messageId: `${runId}:result`,
          result,
        },
        ...(onAdmitted ? { onAdmitted } : {}),
      });
      await options.onDemotedWorkerWake?.({
        workerId: demotedWorkerId,
        ownerUserId,
        requestId,
        approved: decision.approved,
        result,
      });
      return;
    }
    await runGuardedTurn({
      ownerUserId,
      agentId: decision.agentId,
      threadId: snapshot.threadId,
      routineId: runId,
      runId,
      initiator: snapshot.initiator ?? { kind: "person" },
      instruction: "",
      continuation: { snapshot, messageId: `${runId}:result`, result },
      ...(onAdmitted ? { onAdmitted } : {}),
    });
  };
}

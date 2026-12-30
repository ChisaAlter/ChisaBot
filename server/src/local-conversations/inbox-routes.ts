import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { MessageSchema } from "@ag-ui/core/schemas";
import type {
  TriageAction,
  TriageCommittedAction,
  TriageOverrideAction,
  TriageSubIntent,
} from "../../../shared/interaction-protocol";
import { withMessageCreatedAt } from "../../../shared/message-timestamp";
import {
  type BusySendMode,
  DEFAULT_BUSY_SEND_MODE,
} from "../../../shared/user-preferences";
import {
  resolveInboxMessage,
  retainInboxAttachments,
} from "../conversations/inbox-message";
import type {
  ActiveTurnTriageContext,
  DemotionMode,
} from "../conversations/mid-turn-control";
import {
  deriveWorkerTitleFromMessage,
  evaluateTurnLiveness,
  executeTriageOverride,
  type MidTurnTriageClassifier,
  resolveCommittedTriageContract,
  resolveCommittedTriageContractV2,
  resolvePhaseGatedExecution,
  TRIAGE_LLM_BUDGET_MS,
  type TriageMidTurnDecision,
  TriageOverrideError,
  triageMidTurnMessage,
} from "../conversations/mid-turn-triage";
import {
  INBOX_TEXT_LIMIT,
  type InboxItem,
  textOfMessage,
} from "../thread-inbox";
import { extractOriginExcerptFromMessage } from "../workers/origin-context";
import { extractWorkerTaskInput } from "../workers/types";
import { LocalConversationError } from "./message-preparation";
import type {
  StartedThreadRouteWorkers,
  ThreadRouteInput,
  ThreadRoutesContext,
  ThreadRouteWorkers,
} from "./route-context";

function parseExplicitBusyMode(raw: unknown): BusySendMode | undefined {
  if (raw === "queue") return "queue";
  if (raw === "smart" || raw === "steer") return "smart";
  return undefined;
}

function parseForceStrategy(
  raw: unknown,
):
  | "interrupt_steer"
  | "demote_current_to_background"
  | "delegate_new_to_background"
  | undefined {
  if (
    raw === "interrupt_steer" ||
    raw === "demote_current_to_background" ||
    raw === "delegate_new_to_background"
  ) {
    return raw;
  }
  return undefined;
}

function parseTriageOverrideAction(
  action: unknown,
  override: unknown,
): TriageOverrideAction | null {
  const candidate = action === "triage_override" ? override : action;
  if (
    candidate === "switch_to_parallel" ||
    candidate === "switch_to_revision" ||
    candidate === "stop_demoted_worker" ||
    candidate === "restore_interrupted_to_background"
  ) {
    return candidate;
  }
  return null;
}

function buildForcedTriageDecision(
  strategy:
    | "interrupt_steer"
    | "demote_current_to_background"
    | "delegate_new_to_background",
): TriageMidTurnDecision {
  const subIntent: TriageSubIntent =
    strategy === "demote_current_to_background"
      ? "explicit_demote_a"
      : strategy === "delegate_new_to_background"
        ? "explicit_bg_new"
        : "revision";
  const legacyStatus =
    strategy === "delegate_new_to_background"
      ? "parallel"
      : strategy === "demote_current_to_background"
        ? "parallel"
        : "revision";
  return {
    action: strategy,
    subIntent,
    confidence: 1,
    lowConfidence: false,
    reason: `explicit_force_strategy:${strategy}`,
    rationaleZh:
      strategy === "demote_current_to_background"
        ? "已按指令将原任务转入后台继续"
        : strategy === "delegate_new_to_background"
          ? "已按指令在后台新建任务"
          : "已按指令直接处理新消息",
    tier: 1,
    fallbackUsed: false,
    legacyStatus,
  };
}

function buildDemotedWorkerTitle(
  decision: TriageMidTurnDecision,
  activeCtx: ActiveTurnTriageContext,
): string {
  const suggested = decision.suggestedWorkerTitle?.trim();
  if (suggested) return suggested.slice(0, 60);
  const goal = activeCtx.currentTaskGoal.trim();
  if (goal) {
    const firstLine = goal.split(/\r?\n/)[0]?.trim() ?? goal;
    return firstLine.length > 40 ? `${firstLine.slice(0, 39)}…` : firstLine;
  }
  return "后台继续原任务";
}

function buildRestoredWorkerTask(prompt: string, partialText: string): string {
  const trimmedPrompt = prompt.trim() || "继续完成被中断的原任务";
  const trimmedPartial = partialText.trim();
  if (!trimmedPartial) return trimmedPrompt;
  return `${trimmedPrompt}\n\n[先前已生成进度参考]\n${trimmedPartial.slice(-600)}`;
}

async function countActiveWorkers(
  workers: ThreadRouteWorkers | undefined,
  threadId: string,
  actorId: string,
): Promise<number> {
  if (!workers?.list) return 0;
  try {
    const rows = await workers.list(threadId, actorId);
    let active = 0;
    for (const row of rows) {
      const status =
        row && typeof row === "object"
          ? (row as { status?: unknown }).status
          : undefined;
      if (status === "queued" || status === "running" || status === "waiting") {
        active += 1;
      }
    }
    return active;
  } catch {
    return 0;
  }
}

async function broadcastInboxUpdated(
  context: ThreadRoutesContext,
  threadId: string,
  actorId: string,
): Promise<readonly InboxItem[]> {
  const items = await context.inbox.list(threadId);
  const heldReason =
    items.find(
      (item) =>
        (item.status === "held" || item.status === "paused") && item.holdReason,
    )?.holdReason ?? null;
  context.runner.emitInboxUpdated(threadId, items, heldReason);
  context.publishInboxChanged?.(actorId);
  return items;
}

async function runHasStarted(
  context: ThreadRoutesContext,
  threadId: string,
  runId: string,
): Promise<boolean> {
  const rows = await context.database.$client.unsafe(
    `SELECT 1 FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2
     UNION ALL
     SELECT 1 FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND event->>'type'='RUN_STARTED'
     LIMIT 1`,
    [threadId, runId],
  );
  return rows.length > 0;
}

async function rollbackServerDispatch(
  context: ThreadRoutesContext,
  input: {
    threadId: string;
    actorId: string;
    itemId: string;
    runId: string;
    restoreStatus: "queued" | "held" | "paused";
    restorePaused?: boolean;
  },
): Promise<void> {
  if (await runHasStarted(context, input.threadId, input.runId)) return;
  await context.inbox
    .restoreClaimed(input.threadId, input.itemId, input.runId, input.restoreStatus)
    .catch(() => null);
  if (input.restorePaused !== undefined) {
    await context.inbox
      .setPaused(input.threadId, input.restorePaused)
      .catch(() => {});
  }
  await context.commands
    .status(input.threadId, input.runId, "failed")
    .catch(() => {});
  context.runner.resolvePendingHandoff(input.threadId, input.runId);
  await broadcastInboxUpdated(context, input.threadId, input.actorId).catch(
    () => [],
  );
}

async function admitServerCommand(
  context: ThreadRoutesContext,
  input: {
    actorId: string;
    agentId: string;
    threadId: string;
    commandId: string;
    runId: string;
    message: Message;
  },
): Promise<void> {
  try {
    await context.commands.accept(
      input.actorId,
      input.agentId,
      {
        threadId: input.threadId,
        runId: input.runId,
        messages: [input.message],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
      },
      { runId: input.runId },
    );
  } catch (error) {
    const status =
      error &&
      typeof error === "object" &&
      "status" in error &&
      typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 409;
    throw new LocalConversationError(
      error instanceof Error && error.message
        ? error.message
        : "Message admission failed",
      status,
    );
  }
}

async function dispatchIdleInboxItem(
  context: ThreadRoutesContext,
  input: {
    threadId: string;
    actorId: string;
    agentId: string;
    itemId: string;
    restoreStatus: "queued" | "held" | "paused";
    wasPaused: boolean;
  },
): Promise<{
  nextRunId: string;
  commandId: string;
  claimed: InboxItem;
} | null> {
  if (!context.dispatchServerTurn) return null;
  const nextRunId = randomUUID();
  const claimed = await context.inbox.claimItemById(
    input.threadId,
    input.itemId,
    input.actorId,
    nextRunId,
  );
  if (!claimed) return null;
  await context.inbox.setPaused(input.threadId, false);
  try {
    await admitServerCommand(context, {
      actorId: input.actorId,
      agentId: input.agentId,
      threadId: input.threadId,
      commandId: claimed.id,
      runId: nextRunId,
      message: claimed.message,
    });
  } catch (error) {
    await context.inbox
      .restoreClaimed(
        input.threadId,
        claimed.id,
        nextRunId,
        input.restoreStatus,
      )
      .catch(() => null);
    await context.inbox
      .setPaused(input.threadId, input.wasPaused)
      .catch(() => {});
    context.runner.resolvePendingHandoff(input.threadId, nextRunId);
    throw error;
  }
  context.runner.registerPendingHandoff(input.threadId, nextRunId);
  void context
    .dispatchServerTurn({
      threadId: input.threadId,
      actorId: input.actorId,
      agentId: input.agentId,
      runId: nextRunId,
      commandId: claimed.id,
      message: claimed.message,
      forwardedProps: { chisabotQueueDrain: { itemId: claimed.id } },
    })
    .catch(() =>
      rollbackServerDispatch(context, {
        threadId: input.threadId,
        actorId: input.actorId,
        itemId: claimed.id,
        runId: nextRunId,
        restoreStatus: input.restoreStatus,
        restorePaused: input.wasPaused,
      }),
    );
  return { nextRunId, commandId: claimed.id, claimed };
}

async function executeSmartDispatch(params: {
  context: ThreadRoutesContext;
  actorId: string;
  agentId: string;
  threadId: string;
  id: string;
  text: string;
  message: Message;
  fullMessage: boolean;
  forceStrategy?:
    | "interrupt_steer"
    | "demote_current_to_background"
    | "delegate_new_to_background";
  existingItem?: InboxItem;
}): Promise<Response> {
  const {
    context,
    actorId,
    agentId,
    threadId,
    id,
    text,
    message,
    fullMessage,
    forceStrategy,
  } = params;
  let existingItem = params.existingItem;
  const { store, runner, inbox } = context;
  const workers = context.getWorkers();

  return runner.withHandoffLock(threadId, async () => {
    if (existingItem) {
      const fresh = await inbox.get(threadId, id);
      if (
        !fresh ||
        !["queued", "held", "paused", "owed", "stopped"].includes(fresh.status)
      ) {
        return Response.json(
          { error: "Queue item is no longer pending" },
          { status: 409 },
        );
      }
      existingItem = fresh;
    }
    if (!runner.isActive(threadId)) {
      return Response.json({ queued: false, activeFinished: true });
    }
    if (runner.isStopping(threadId)) {
      return Response.json({ queued: false, stopping: true });
    }

    const activeWorkersCount = await countActiveWorkers(
      workers,
      threadId,
      actorId,
    );
    const rawActiveCtx = runner.inspectActiveContext(threadId, {
      activeWorkersCount,
    });
    if (!rawActiveCtx) {
      return Response.json({ queued: false, activeFinished: true });
    }
    const canStartWorker = typeof workers?.start === "function";
    const canStageDemote = typeof workers?.createStagingDemotedWorker === "function";
    const activeCtx: ActiveTurnTriageContext = {
      ...rawActiveCtx,
      canDemoteCurrent: rawActiveCtx.canDemoteCurrent && canStageDemote,
      canDelegateNew: rawActiveCtx.canDelegateNew && canStartWorker,
    };

    const liveness = evaluateTurnLiveness(activeCtx);
    const decision: TriageMidTurnDecision = forceStrategy
      ? buildForcedTriageDecision(forceStrategy)
      : await triageMidTurnMessage({
          text,
          context: activeCtx,
          liveness,
          ownerUserId: actorId,
          ...(context.getTriageClassifier()
            ? {
                classifier:
                  context.getTriageClassifier() as MidTurnTriageClassifier,
                budgetMs: TRIAGE_LLM_BUDGET_MS,
              }
            : {}),
        });

    const hasWriteLockConflict = Boolean(
      activeCtx.workspaceLockKey &&
        context.resourceLocks.checkConflicts(
          [activeCtx.workspaceLockKey],
          activeCtx.runId,
        ).length > 0,
    );
    const plan = resolvePhaseGatedExecution({
      decision,
      context: activeCtx,
      liveness,
      hasWriteLockConflict,
      supportsLiveWriteAdopt: activeCtx.kernel === "dsh",
      supportsApprovalTransfer: canStageDemote,
      supportsExternalTaskAdopt:
        activeCtx.kernel === "provider_core" && canStageDemote,
    });

    // 1. status_check: zero interruption, zero transcript pollution!
    if (plan.effectiveAction === "status_check") {
      if (!existingItem) {
        try {
          await inbox.recordStatusCheck({
            threadId,
            ownerUserId: actorId,
            message,
            statusSnapshot: liveness.statusSnapshot,
            confidence: decision.confidence,
            runId: activeCtx.runId,
          });
        } catch (error) {
          throw new LocalConversationError(
            error instanceof Error ? error.message : "Queue is full",
            429,
          );
        }
      } else {
        await inbox.settleStatusCheck(threadId, id, actorId, {
          statusSnapshot: liveness.statusSnapshot,
          confidence: decision.confidence,
          runId: activeCtx.runId,
        });
        if (existingItem.deliveryMode !== "queue") {
          runner.removePersistedUserMessage(threadId, id);
          await store.removePersistedUserMessage(threadId, id).catch(() => {});
        }
        await context.commands
          .statusByCommandId(threadId, id, "stopped")
          .catch(() => {});
        await broadcastInboxUpdated(context, threadId, actorId);
      }
      runner.emitStatusReply(threadId, {
        ...liveness.statusSnapshot,
        threadId,
        messageId: id,
        text,
        statusSnapshot: liveness.statusSnapshot,
        phaseLabel: liveness.phaseLabel,
        summary: liveness.summary,
        deepThinkingNotice: liveness.deepThinkingNotice,
        approvalNudge: liveness.approvalNudge,
        recommendedActions: liveness.recommendedActions,
      });
      context.publishInboxChanged?.(actorId);
      return Response.json({
        queued: true,
        mode: "smart",
        status: "answered",
        messageId: id,
        committedAction: "status_replied" as TriageCommittedAction,
        overrideEligible: false,
        statusSnapshot: liveness.statusSnapshot,
        liveness: {
          phaseLabel: liveness.phaseLabel,
          summary: liveness.summary,
          deepThinkingNotice: liveness.deepThinkingNotice,
          approvalNudge: liveness.approvalNudge,
          suspectedStall: liveness.suspectedStall,
          recommendedActions: liveness.recommendedActions,
        },
        triage: {
          status: decision.legacyStatus,
          action: "status_check" as TriageAction,
          subIntent: decision.subIntent,
          confidence: decision.confidence,
          lowConfidence: decision.lowConfidence,
          rationaleZh: plan.rationaleZh,
          suggestedOverride: null,
          phase: activeCtx.phase,
          safeBoundaryRequired: false,
          committedAction: "status_replied" as TriageCommittedAction,
          overrideEligible: false,
          workerId: null,
          messageId: id,
        },
        ...(fullMessage ? { message } : {}),
      });
    }

    // 2. demote_current_to_background: stage Worker A -> demote Run A -> atomic commit -> launch Run B
    if (
      plan.effectiveAction === "demote_current_to_background" &&
      workers?.createStagingDemotedWorker
    ) {
      const workerTitle = buildDemotedWorkerTitle(decision, activeCtx);
      const workerTask =
        activeCtx.currentTaskGoal.trim() || "继续完成原对话中的任务";
      const targetDemotionMode: DemotionMode =
        plan.demotionMode && plan.demotionMode !== "safe_boundary_defer"
          ? plan.demotionMode
          : "snapshot_handoff";
      const staged = await workers.createStagingDemotedWorker({
        ownerUserId: actorId,
        agentId,
        parentThreadId: threadId,
        title: workerTitle,
        task: workerTask,
        originMessageId: activeCtx.originMessageId,
        originMessageExcerpt: activeCtx.originMessageExcerpt,
        demotedFromRunId: activeCtx.runId,
        demotedByMessageId: id,
        demotionMode: targetDemotionMode,
        dispatchKey: `demote:${threadId}:${activeCtx.runId}`,
        handoffContext: {
          originalPrompt: activeCtx.currentTaskGoal,
          visiblePartialText: activeCtx.partialOutputExcerpt,
          completedToolSummaries: activeCtx.recentTools
            .filter((tool) => tool.status === "done")
            .map((tool) => ({ name: tool.name, summary: tool.status })),
          adoptedConfirmId: activeCtx.waitingApprovalRequestId ?? null,
          workspaceLockKey: activeCtx.workspaceLockKey ?? null,
        },
      });
      const nextRunId = randomUUID();
      let commandAdmitted = false;
      try {
        await admitServerCommand(context, {
          actorId,
          agentId,
          threadId,
          commandId: id,
          runId: nextRunId,
          message,
        });
        commandAdmitted = true;
        runner.registerPendingHandoff(threadId, nextRunId);

        // Persist B in inbox WITHOUT appending to chisabot_local_threads.messages yet
        // so we never split an open assistant(toolCalls) -> tool(result) pair while Run A settles.
        if (!existingItem) {
          await inbox.enqueue({
            threadId,
            ownerUserId: actorId,
            message,
            deliveryMode: "steer",
            triageStatus: decision.legacyStatus,
            triageConfidence: decision.confidence,
            routeStrategy: "demote_current_to_background",
            demotedWorkerId: staged.id,
            beforeInsert: async (sql) => {
              await retainInboxAttachments(sql, { actorId, threadId }, message);
            },
          });
        } else {
          const updated = await context.database.$client.unsafe<{ id: string }[]>(
            `UPDATE chisabot_thread_inbox
               SET delivery_mode = 'steer',
                   route_strategy = 'demote_current_to_background',
                   demoted_worker_id = $3,
                   triage_status = $4,
                   triage_confidence = $5
             WHERE thread_id = $1 AND id = $2
               AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')
             RETURNING id`,
            [
              threadId,
              id,
              staged.id,
              decision.legacyStatus,
              decision.confidence,
            ],
          );
          if (!updated.length)
            throw new LocalConversationError(
              "Queue item is no longer pending",
              409,
            );
        }
      } catch (error) {
        if (commandAdmitted) {
          await context.commands
            .status(threadId, nextRunId, "failed")
            .catch(() => {});
        }
        await workers
          .discardStagingWorker?.(staged.id, "inbox_enqueue_failed")
          .catch(() => {});
        runner.resolvePendingHandoff(threadId, nextRunId);
        throw new LocalConversationError(
          error instanceof Error ? error.message : "Queue is full",
          error instanceof LocalConversationError ? error.status : 429,
        );
      }

      const demoteRes = await runner.initiateDemoteActive(threadId, {
        workerId: staged.id,
        replacedByMessageId: id,
        mode: targetDemotionMode,
        nextRunId,
        commandId: id,
        title: workerTitle,
        rationaleZh: plan.rationaleZh,
      });

      if (demoteRes.accepted) {
        const finalMode = demoteRes.mode ?? targetDemotionMode;
        await workers
          .updateStagingDemotedWorker?.(staged.id, {
            demotionMode: finalMode,
            ...(demoteRes.adoptedDshSessionId !== undefined
              ? { adoptedDshSessionId: demoteRes.adoptedDshSessionId }
              : {}),
            ...(demoteRes.adoptedLocalAgentTaskId !== undefined
              ? { adoptedLocalAgentTaskId: demoteRes.adoptedLocalAgentTaskId }
              : {}),
            ...(demoteRes.adoptedToolOperationId !== undefined
              ? { adoptedToolOpId: demoteRes.adoptedToolOperationId }
              : {}),
            handoffContext: {
              originalPrompt: activeCtx.currentTaskGoal,
              visiblePartialText:
                demoteRes.visiblePartialText ?? activeCtx.partialOutputExcerpt,
              completedToolSummaries: activeCtx.recentTools
                .filter((tool) => tool.status === "done")
                .map((tool) => ({ name: tool.name, summary: tool.status })),
              adoptedDshSessionId: demoteRes.adoptedDshSessionId ?? null,
              adoptedLocalAgentTaskId:
                demoteRes.adoptedLocalAgentTaskId ?? null,
              adoptedToolOperationId: demoteRes.adoptedToolOperationId ?? null,
              adoptedConfirmId: activeCtx.waitingApprovalRequestId ?? null,
              workspaceLockKey: activeCtx.workspaceLockKey ?? null,
            },
          })
          .catch(() => {});

        const committedAction: TriageCommittedAction =
          demoteRes.deferredToSafeBoundary
            ? "demote_pending_safe_boundary"
            : "demoted_current_to_background";
        const contract = resolveCommittedTriageContractV2({
          messageId: id,
          committedAction,
          confidence: decision.confidence,
          fallbackUsed: decision.fallbackUsed,
          workerId: staged.id,
        });
        await inbox
          .updateTriageContract(threadId, id, {
            overrideEligible: contract.overrideEligible,
            overrideAction: contract.overrideAction ?? null,
            overrideExpiresAt: contract.overrideExpiresAt ?? null,
            safeBoundaryRequired: Boolean(demoteRes.deferredToSafeBoundary),
            workerTitle,
          })
          .catch(() => null);
        if (demoteRes.deferredToSafeBoundary) {
          runner.emitTurnHandoff(threadId, {
            kind: "demote_pending_safe_boundary",
            threadId,
            messageId: id,
            fromRunId: activeCtx.runId,
            fromMessageId: activeCtx.originMessageId,
            toWorkerId: staged.id,
            workerId: staged.id,
            workerTitle,
            demotionMode: finalMode,
            nextRunId,
            commandId: id,
            rationaleZh: plan.rationaleZh,
            canRestoreToBackground: false,
            overrideEligible: contract.overrideEligible,
            ...(contract.overrideAction
              ? { overrideAction: contract.overrideAction }
              : {}),
            ...(contract.overrideExpiresAt !== undefined
              ? { overrideExpiresAt: contract.overrideExpiresAt }
              : {}),
          });
        }
        await broadcastInboxUpdated(context, threadId, actorId);
        const publicWorkerStatus =
          finalMode === "approval_transfer"
            ? "waiting"
            : finalMode === "external_task_adopt"
              ? "running"
              : "queued";
        return Response.json({
          queued: true,
          mode: "smart",
          status: "queued",
          messageId: id,
          fromRunId: activeCtx.runId,
          fromMessageId: activeCtx.originMessageId,
          nextRunId,
          commandId: id,
          committedAction: contract.committedAction,
          overrideEligible: contract.overrideEligible,
          ...(contract.overrideAction
            ? { overrideAction: contract.overrideAction }
            : {}),
          ...(contract.overrideExpiresAt !== undefined
            ? { overrideExpiresAt: contract.overrideExpiresAt }
            : {}),
          workerId: staged.id,
          workerTitle,
          demotedWorkerId: staged.id,
          demotedTaskTitle: workerTitle,
          demotedWorker: {
            id: staged.id,
            title: workerTitle,
            status: publicWorkerStatus,
            mode: finalMode,
          },
          triage: {
            status: decision.legacyStatus,
            action: "demote_current_to_background" as TriageAction,
            subIntent: decision.subIntent,
            confidence: decision.confidence,
            lowConfidence: decision.lowConfidence,
            rationaleZh: plan.rationaleZh,
            suggestedOverride: contract.overrideAction ?? null,
            phase: activeCtx.phase,
            safeBoundaryRequired: Boolean(demoteRes.deferredToSafeBoundary),
            committedAction: contract.committedAction,
            overrideEligible: contract.overrideEligible,
            ...(contract.overrideAction
              ? { overrideAction: contract.overrideAction }
              : {}),
            ...(contract.overrideExpiresAt !== undefined
              ? { overrideExpiresAt: contract.overrideExpiresAt }
              : {}),
            fromRunId: activeCtx.runId,
            fromMessageId: activeCtx.originMessageId,
            workerId: staged.id,
            workerTitle,
            demotedWorkerId: staged.id,
            demotedTaskTitle: workerTitle,
            messageId: id,
          },
          ...(fullMessage ? { message } : {}),
        });
      }

      // Demote rejected (e.g., race with run exit/stop): discard staged worker and fall back to steer!
      await workers
        .discardStagingWorker?.(staged.id, demoteRes.reason ?? "demote_rejected")
        .catch(() => {});
      await context.commands
        .status(threadId, nextRunId, "failed")
        .catch(() => {});
      runner.resolvePendingHandoff(threadId, nextRunId);
      await context.database.$client
        .unsafe(
          "UPDATE chisabot_thread_inbox SET demoted_worker_id = NULL, route_strategy = 'interrupt_steer' WHERE thread_id = $1 AND id = $2 AND status IN ('queued', 'held', 'paused', 'owed', 'stopped')",
          [threadId, id],
        )
        .catch(() => {});
      // Ensure the message is also in transcript before steering
      await store
        .appendUserMessageInTx(context.database.$client, threadId, message)
        .catch(() => {});
      runner.recordPersistedUserMessage(threadId, message);
      // Fall through to interrupt_steer below with existingItem already present!
    }

    // 3. delegate_new_to_background: spawn Worker B while Run A continues untouched
    if (
      plan.effectiveAction === "delegate_new_to_background" &&
      workers?.start
    ) {
      let inserted = false;
      if (!existingItem) {
        try {
          inserted = await inbox.enqueue({
            threadId,
            ownerUserId: actorId,
            message,
            deliveryMode: "steer",
            triageStatus: "parallel",
            triageConfidence: decision.confidence,
            routeStrategy: "delegate_new_to_background",
            initialStatus: "delegated",
            beforeInsert: async (sql) => {
              await retainInboxAttachments(sql, { actorId, threadId }, message);
              await store.appendUserMessageInTx(sql, threadId, message);
              runner.recordPersistedUserMessage(threadId, message);
            },
          });
        } catch (error) {
          runner.removePersistedUserMessage(threadId, id);
          throw new LocalConversationError(
            error instanceof Error ? error.message : "Queue is full",
            429,
          );
        }
      } else {
        const claimed = await inbox.claimForDelegation(threadId, id, actorId);
        inserted = claimed.claimed;
        if (
          existingItem.deliveryMode === "queue" &&
          (claimed.claimed || claimed.alreadyDelegated)
        ) {
          await store
            .appendUserMessageInTx(context.database.$client, threadId, message)
            .catch(() => {});
          runner.recordPersistedUserMessage(threadId, message);
        }
      }

      let saved = await inbox.get(threadId, id);
      let status = saved?.status ?? "delegated";
      let triageWorkerId = saved?.triageWorkerId ?? null;
      let workerTitle = saved?.workerTitle ?? null;
      const effectiveMessage = saved?.message ?? message;
      if (status === "delegated") {
        if (!triageWorkerId || inserted) {
          try {
            const taskInput = extractWorkerTaskInput(effectiveMessage);
            const started = await (workers as StartedThreadRouteWorkers).start({
              ownerUserId: actorId,
              agentId,
              parentThreadId: threadId,
              title:
                decision.suggestedWorkerTitle?.trim() ||
                deriveWorkerTitleFromMessage(effectiveMessage),
              task:
                text.trim() ||
                (taskInput?.attachments?.length
                  ? "处理用户发来的附件任务"
                  : "处理用户发来的任务"),
              originMessageId: effectiveMessage.id,
              originMessageExcerpt:
                extractOriginExcerptFromMessage(effectiveMessage),
              dispatchKey: `inbox:${threadId}:${id}`,
              taskInput,
            });
            triageWorkerId = started.id;
            workerTitle = started.title;
            saved =
              (await inbox.attachDelegatedWorker(
                threadId,
                id,
                actorId,
                started.id,
              )) ?? saved;
          } catch {
            if (inserted) {
              saved =
                (await inbox.rollbackDelegation(threadId, id, actorId)) ?? saved;
              status = saved?.status ?? "queued";
            } else {
              saved = (await inbox.get(threadId, id)) ?? saved;
              status = saved?.status ?? status;
              triageWorkerId = saved?.triageWorkerId ?? triageWorkerId;
            }
          }
        }
      }

      if (status === "delegated" && triageWorkerId) {
        const contract = resolveCommittedTriageContractV2({
          messageId: id,
          committedAction: "delegated_new_to_background",
          confidence: decision.confidence,
          fallbackUsed: decision.fallbackUsed,
          workerId: triageWorkerId,
        });
        await inbox
          .updateTriageContract(threadId, id, {
            overrideEligible: contract.overrideEligible,
            overrideAction: contract.overrideAction ?? null,
            overrideExpiresAt: contract.overrideExpiresAt ?? null,
            safeBoundaryRequired: false,
            workerTitle,
          })
          .catch(() => null);
        await broadcastInboxUpdated(context, threadId, actorId);
        return Response.json({
          queued: true,
          mode: "smart",
          status: "delegated",
          messageId: id,
          committedAction: contract.committedAction,
          overrideEligible: contract.overrideEligible,
          ...(contract.overrideAction
            ? { overrideAction: contract.overrideAction }
            : {}),
          ...(contract.overrideExpiresAt !== undefined
            ? { overrideExpiresAt: contract.overrideExpiresAt }
            : {}),
          workerId: triageWorkerId,
          ...(workerTitle ? { workerTitle } : {}),
          steerAction: "delegated",
          triage: {
            status: "parallel",
            action: "delegate_new_to_background" as TriageAction,
            subIntent: decision.subIntent,
            confidence: decision.confidence,
            lowConfidence: decision.lowConfidence,
            rationaleZh: plan.rationaleZh,
            suggestedOverride: contract.overrideAction ?? null,
            phase: activeCtx.phase,
            safeBoundaryRequired: false,
            committedAction: contract.committedAction,
            overrideEligible: contract.overrideEligible,
            ...(contract.overrideAction
              ? { overrideAction: contract.overrideAction }
              : {}),
            ...(contract.overrideExpiresAt !== undefined
              ? { overrideExpiresAt: contract.overrideExpiresAt }
              : {}),
            workerId: triageWorkerId,
            messageId: id,
          },
          ...(fullMessage ? { message: effectiveMessage } : {}),
        });
      }
      // Delegation failed -> fall through to interrupt_steer with row already in inbox!
    }

    // 4. interrupt_steer (immediate steer-cut or safe-boundary steer; ZERO holdRemovableForOverride downgrade!)
    const alreadySaved = await inbox.get(threadId, id);
    const holdNewWhilePaused =
      !existingItem && (await inbox.isPaused(threadId));
    if (!alreadySaved) {
      try {
        await inbox.enqueue({
          threadId,
          ownerUserId: actorId,
          message,
          deliveryMode: "steer",
          triageStatus: decision.legacyStatus,
          triageConfidence: decision.confidence,
          routeStrategy: "interrupt_steer",
          beforeInsert: async (sql) => {
            await retainInboxAttachments(sql, { actorId, threadId }, message);
            await store.appendUserMessageInTx(sql, threadId, message);
            runner.recordPersistedUserMessage(threadId, message);
          },
        });
        if (holdNewWhilePaused) {
          await inbox.holdItem(threadId, id, actorId, "user_stop");
        }
      } catch (error) {
        runner.removePersistedUserMessage(threadId, id);
        throw new LocalConversationError(
          error instanceof Error ? error.message : "Queue is full",
          429,
        );
      }
    } else {
      if (
        ["held", "paused", "owed", "stopped"].includes(alreadySaved.status)
      ) {
        await inbox.promoteToQueued(threadId, id, actorId);
        await inbox.startExplicitTurn(threadId);
      }
      if (alreadySaved.deliveryMode === "queue") {
        await inbox.updatePending(threadId, id, actorId, {
          deliveryMode: "steer",
        });
        await store
          .appendUserMessageInTx(context.database.$client, threadId, message)
          .catch(() => {});
        runner.recordPersistedUserMessage(threadId, message);
      }
    }
    const preSteer = await inbox.get(threadId, id);
    if (
      !holdNewWhilePaused &&
      preSteer &&
      ["held", "paused", "owed", "stopped"].includes(preSteer.status)
    ) {
      await inbox.promoteToQueued(threadId, id, actorId);
      await inbox.startExplicitTurn(threadId);
    }

    const saved = await inbox.get(threadId, id);
    if (
      !saved ||
      saved.status === "withdrawn" ||
      saved.status === "answered" ||
      saved.status === "delegated"
    ) {
      return Response.json(
        { error: "Queue item is no longer pending" },
        { status: 409 },
      );
    }
    const effectiveMessage = saved.message;
    const steered = await runner.steerActive(threadId, effectiveMessage, {
      forceCut: plan.canSteerCut,
    });
    const isCut =
      steered.action === "cut" || steered.action === "segment-cut";
    const committedAction: TriageCommittedAction = isCut
      ? "steer_cut"
      : "safe_boundary_steer";
    let snapshotSaved = false;
    if (isCut) {
      // Save 15s DemoteSnapshot so user can click "把原任务放回后台继续" after STEER_CUT.
      snapshotSaved =
        activeCtx.currentTaskGoal.trim().length > 0 ||
        activeCtx.partialOutputExcerpt.trim().length > 0;
      if (snapshotSaved) {
        context.demoteSnapshots.put({
          threadId,
          messageId: id,
          runId: activeCtx.runId,
          userMessageId: activeCtx.originMessageId,
          prompt: activeCtx.currentTaskGoal,
          partialText: activeCtx.partialOutputExcerpt,
          workspaceLockKey: activeCtx.workspaceLockKey ?? null,
          recentTools: activeCtx.recentTools,
        });
      }
    }
    const contract =
      committedAction === "safe_boundary_steer"
        ? {
            committedAction,
            overrideEligible: false,
            messageId: id,
          }
        : resolveCommittedTriageContractV2({
            messageId: id,
            committedAction,
            confidence: decision.confidence,
            fallbackUsed: decision.fallbackUsed,
            canDemoteCurrent: canStartWorker,
            hasDemoteSnapshot: snapshotSaved,
          });
    await inbox
      .updateTriageContract(threadId, id, {
        overrideEligible: contract.overrideEligible,
        overrideAction: contract.overrideAction ?? null,
        overrideExpiresAt: contract.overrideExpiresAt ?? null,
        safeBoundaryRequired: plan.safeBoundaryRequired,
        workerTitle: null,
      })
      .catch(() => null);
    if (isCut) {
      runner.emitTurnHandoff(threadId, {
        kind: "interrupted",
        threadId,
        messageId: id,
        fromRunId: activeCtx.runId,
        fromMessageId: activeCtx.originMessageId,
        rationaleZh: plan.rationaleZh,
        canRestoreToBackground:
          contract.overrideEligible === true &&
          contract.overrideAction === "restore_interrupted_to_background",
        overrideEligible: contract.overrideEligible,
        ...(contract.overrideAction
          ? { overrideAction: contract.overrideAction }
          : {}),
        ...(contract.overrideExpiresAt !== undefined
          ? { overrideExpiresAt: contract.overrideExpiresAt }
          : {}),
        workerId: null,
      });
    }
    await broadcastInboxUpdated(context, threadId, actorId);

    let finalItem = await inbox.get(threadId, id);
    let dispatchedRun: { nextRunId: string; commandId: string } | null = null;
    if (
      finalItem &&
      (finalItem.status === "queued" || finalItem.status === "paused")
    ) {
      if (await inbox.isPaused(threadId)) {
        finalItem =
          (await inbox.holdItem(threadId, id, actorId, "user_stop")) ??
          finalItem;
        await broadcastInboxUpdated(context, threadId, actorId);
      } else if (
        finalItem.status === "queued" &&
        !runner.isActive(threadId)
      ) {
        const dispatched = await dispatchIdleInboxItem(context, {
          threadId,
          actorId,
          agentId,
          itemId: id,
          restoreStatus: "queued",
          wasPaused: false,
        }).catch(() => null);
        if (dispatched) {
          dispatchedRun = {
            nextRunId: dispatched.nextRunId,
            commandId: dispatched.commandId,
          };
          finalItem = (await inbox.get(threadId, id)) ?? finalItem;
        }
        await broadcastInboxUpdated(context, threadId, actorId);
      }
    }
    if (!finalItem || finalItem.status === "withdrawn") {
      return Response.json(
        { error: "Queue item is no longer pending" },
        { status: 409 },
      );
    }

    return Response.json({
      queued: true,
      mode: "smart",
      status: finalItem.status,
      messageId: id,
      fromRunId: activeCtx.runId,
      fromMessageId: activeCtx.originMessageId,
      committedAction: contract.committedAction,
      overrideEligible: contract.overrideEligible,
      ...(contract.overrideAction
        ? { overrideAction: contract.overrideAction }
        : {}),
      ...(contract.overrideExpiresAt !== undefined
        ? { overrideExpiresAt: contract.overrideExpiresAt }
        : {}),
      ...(finalItem.status === "held"
        ? { held: true, holdReason: finalItem.holdReason ?? "user_stop" }
        : {}),
      ...(dispatchedRun
        ? {
            dispatched: true,
            nextRunId: dispatchedRun.nextRunId,
            commandId: dispatchedRun.commandId,
          }
        : {}),
      steerAction: steered.action,
      triage: {
        status: decision.legacyStatus,
        action: "interrupt_steer" as TriageAction,
        subIntent: decision.subIntent,
        confidence: decision.confidence,
        lowConfidence: decision.lowConfidence,
        rationaleZh: plan.rationaleZh,
        suggestedOverride: contract.overrideAction ?? null,
        phase: activeCtx.phase,
        safeBoundaryRequired: plan.safeBoundaryRequired,
        committedAction: contract.committedAction,
        overrideEligible: contract.overrideEligible,
        ...(contract.overrideAction
          ? { overrideAction: contract.overrideAction }
          : {}),
        ...(contract.overrideExpiresAt !== undefined
          ? { overrideExpiresAt: contract.overrideExpiresAt }
          : {}),
        fromRunId: activeCtx.runId,
        fromMessageId: activeCtx.originMessageId,
        workerId: null,
        messageId: id,
      },
      ...(fullMessage ? { message: effectiveMessage } : {}),
    });
  });
}

export async function handleInboxPostRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation, row } = input;
  const { database, runner, inbox } = context;

  if (operation === "inbox" && request.method === "POST") {
    const body = (await request.json()) as {
      id?: unknown;
      text?: unknown;
      message?: unknown;
      skillIds?: unknown;
      mode?: unknown;
      forceStrategy?: unknown;
    };
    const fullMessage =
      body.message !== undefined || body.skillIds !== undefined;
    const explicitMode = parseExplicitBusyMode(body.mode);
    const forceStrategy = parseForceStrategy(body.forceStrategy);
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || id.length > 128)
      throw new LocalConversationError("Message id is required", 400);
    const parsed = MessageSchema.safeParse(
      body.message ?? {
        id,
        role: "user",
        content: typeof body.text === "string" ? body.text.trim() : "",
      },
    );
    if (!parsed.success || parsed.data.role !== "user" || parsed.data.id !== id)
      throw new LocalConversationError(
        "A user message with the matching id is required",
        400,
      );
    const content = parsed.data.content;
    const text = textOfMessage(parsed.data);
    if (typeof content === "string" ? !content.trim() : !content.length)
      throw new LocalConversationError("Message content is required", 400);
    if (text.length > INBOX_TEXT_LIMIT)
      throw new LocalConversationError("Message is too long", 413);
    if (
      body.skillIds !== undefined &&
      (!Array.isArray(body.skillIds) ||
        body.skillIds.length > 50 ||
        body.skillIds.some(
          (skillId) =>
            typeof skillId !== "string" || !skillId || skillId.length > 128,
        ))
    )
      throw new LocalConversationError("Invalid selected skills", 400);

    // Idempotent replay
    const existing = await inbox.get(threadId, id);
    if (existing) {
      if (existing.status === "answered" && existing.statusSnapshot) {
        return Response.json({
          queued: true,
          mode: "smart",
          status: existing.status,
          messageId: id,
          committedAction: "status_replied",
          overrideEligible: false,
          statusSnapshot: existing.statusSnapshot,
          ...(fullMessage ? { message: existing.message } : {}),
        });
      }
      if (
        existing.deliveryMode === "queue" &&
        !existing.routeStrategy &&
        !existing.demotedWorkerId &&
        !existing.triageStatus
      ) {
        return Response.json({
          queued: true,
          mode: "queue",
          status: existing.status,
          messageId: id,
          committedAction: "queued",
          overrideEligible: false,
          queueOrder: existing.queueOrder,
          item: existing,
          ...(fullMessage ? { message: existing.message } : {}),
        });
      }
      if (
        existing.demotedWorkerId ||
        existing.routeStrategy === "demote_current_to_background"
      ) {
        const contract = resolveCommittedTriageContractV2({
          messageId: id,
          committedAction: "demoted_current_to_background",
          confidence: existing.triageConfidence ?? 0.9,
          workerId: existing.demotedWorkerId,
        });
        return Response.json({
          queued: true,
          mode: "smart",
          status: existing.status,
          messageId: id,
          committedAction: contract.committedAction,
          overrideEligible: contract.overrideEligible,
          ...(contract.overrideAction
            ? { overrideAction: contract.overrideAction }
            : {}),
          ...(contract.overrideExpiresAt !== undefined
            ? { overrideExpiresAt: contract.overrideExpiresAt }
            : {}),
          ...(existing.demotedWorkerId
            ? {
                workerId: existing.demotedWorkerId,
                demotedWorkerId: existing.demotedWorkerId,
                demotedWorker: { id: existing.demotedWorkerId },
              }
            : {}),
          ...(fullMessage ? { message: existing.message } : {}),
        });
      }
      const hasTriageMeta =
        existing.triageStatus !== null ||
        existing.triageWorkerId !== null ||
        existing.status === "delegated";
      if (!hasTriageMeta) {
        return Response.json({
          queued: true,
          status: existing.status,
          ...(explicitMode !== undefined
            ? { mode: existing.deliveryMode }
            : {}),
          ...(fullMessage ? { message: existing.message } : {}),
        });
      }
      const replayTriageStatus = existing.triageStatus ?? "supplement";
      const replayConfidence = existing.triageConfidence ?? 0.56;
      const replayContract = resolveCommittedTriageContract({
        messageId: id,
        inboxStatus: existing.status,
        triage: {
          status: replayTriageStatus,
          lowConfidence: replayConfidence < 0.78,
          safeBoundaryRequired: false,
          suggestedOverride:
            existing.status === "delegated"
              ? "switch_to_revision"
              : replayConfidence < 0.78
                ? "switch_to_parallel"
                : null,
        },
        ...(existing.status === "delegated"
          ? { steerAction: "delegated" as const }
          : {}),
        workerId: existing.triageWorkerId,
        canDelegateParallel: Boolean(context.getWorkers()?.start),
      });
      return Response.json({
        queued: true,
        status: existing.status,
        messageId: id,
        committedAction: replayContract.committedAction,
        overrideEligible: replayContract.overrideEligible,
        ...(replayContract.overrideAction
          ? { overrideAction: replayContract.overrideAction }
          : {}),
        ...(replayContract.overrideExpiresAt !== undefined
          ? { overrideExpiresAt: replayContract.overrideExpiresAt }
          : {}),
        ...(replayContract.workerId
          ? { workerId: replayContract.workerId }
          : {}),
        ...(explicitMode !== undefined ? { mode: existing.deliveryMode } : {}),
        triage: {
          status: replayTriageStatus,
          confidence: replayConfidence,
          lowConfidence: replayConfidence < 0.78,
          suggestedOverride: replayContract.overrideAction ?? null,
          committedAction: replayContract.committedAction,
          overrideEligible: replayContract.overrideEligible,
          ...(replayContract.overrideAction
            ? { overrideAction: replayContract.overrideAction }
            : {}),
          ...(replayContract.overrideExpiresAt !== undefined
            ? { overrideExpiresAt: replayContract.overrideExpiresAt }
            : {}),
          workerId: existing.triageWorkerId,
          messageId: id,
        },
        ...(fullMessage ? { message: existing.message } : {}),
      });
    }

    const effectiveMode: BusySendMode =
      explicitMode ??
      (context.getBusySendMode
        ? await context.getBusySendMode(actorId)
        : DEFAULT_BUSY_SEND_MODE);

    const resolvedInbox = await resolveInboxMessage(
      database,
      actorId,
      row.agent_id,
      parsed.data,
      [...new Set((body.skillIds as string[]) ?? [])],
    );
    const message = withMessageCreatedAt(
      resolvedInbox,
      new Date().toISOString(),
    );

    // Stop wind-down (CB-104 single semantics): queue-mode sends are durable QueueDock `held`
    // items resumed explicitly via `resume_queue`; non-queue (smart/steer) sends are never parked
    // as `paused(user_stop)` — they return `stopping:true` so the caller's single CB-104 poll loop
    // re-posts the same id until wind-down ends, then gets `queued:false` and runs one fresh turn.
    if (runner.isStopping(threadId)) {
      if (effectiveMode !== "queue") {
        return Response.json({
          queued: false,
          stopping: true,
          mode: "smart" as const,
          messageId: id,
          ...(fullMessage ? { message } : {}),
        });
      }
      try {
        await inbox.enqueue({
          threadId,
          ownerUserId: actorId,
          message,
          deliveryMode: "queue",
          initialStatus: "held",
          holdReason: "user_stop",
          beforeInsert: async (sql) => {
            await retainInboxAttachments(sql, { actorId, threadId }, message);
          },
        });
      } catch (error) {
        throw new LocalConversationError(
          error instanceof Error ? error.message : "Queue is full",
          429,
        );
      }
      const saved = await inbox.get(threadId, id);
      await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({
        queued: true,
        stopping: true,
        status: saved?.status ?? "held",
        held: true,
        mode: "queue" as const,
        messageId: id,
        inboxItemId: id,
        holdReason: saved?.holdReason ?? "user_stop",
        committedAction: "queued" as TriageCommittedAction,
        overrideEligible: false,
        queueOrder: saved?.queueOrder ?? 0,
        ...(saved ? { item: saved } : {}),
        ...(fullMessage ? { message: saved?.message ?? message } : {}),
      });
    }

    // Paused thread: queue-mode messages stay held; smart sends while idle fall through to a
    // fresh user turn so the client can send them directly instead of parking them in the queue.
    if (await inbox.isPaused(threadId)) {
      if (effectiveMode !== "queue" && !runner.isActive(threadId)) {
        return Response.json({ queued: false });
      }
      try {
        await inbox.enqueue({
          threadId,
          ownerUserId: actorId,
          message,
          deliveryMode: effectiveMode === "queue" ? "queue" : "steer",
          initialStatus: "held",
          holdReason: "user_stop",
          beforeInsert: async (sql) => {
            await retainInboxAttachments(sql, { actorId, threadId }, message);
          },
        });
      } catch (error) {
        throw new LocalConversationError(
          error instanceof Error ? error.message : "Queue is full",
          429,
        );
      }
      const saved = await inbox.get(threadId, id);
      await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({
        queued: true,
        held: true,
        status: saved?.status ?? "held",
        mode: effectiveMode === "queue" ? "queue" : "smart",
        messageId: id,
        inboxItemId: id,
        holdReason: saved?.holdReason ?? "user_stop",
        committedAction: "queued" as TriageCommittedAction,
        overrideEligible: false,
        queueOrder: saved?.queueOrder ?? 0,
        ...(saved ? { item: saved } : {}),
        ...(fullMessage ? { message: saved?.message ?? message } : {}),
      });
    }

    if (!runner.isActive(threadId)) return Response.json({ queued: false });

    const [alreadyInTranscript] = await database.$client.unsafe<
      { found: boolean }[]
    >(
      `SELECT EXISTS (
         SELECT 1
         FROM chisabot_local_threads,
              jsonb_array_elements(
                CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
              ) AS elem
         WHERE id = $1 AND elem->>'id' = $2
       ) AS found`,
      [threadId, id],
    );
    if (alreadyInTranscript?.found)
      return Response.json({ queued: true, status: "read", messageId: id });

    // Queue Mode: strict transcript purity (NEVER append to chisabot_local_threads.messages!)
    if (effectiveMode === "queue") {
      try {
        await inbox.enqueue({
          threadId,
          ownerUserId: actorId,
          message,
          deliveryMode: "queue",
          beforeInsert: async (sql) => {
            await retainInboxAttachments(sql, { actorId, threadId }, message);
          },
        });
      } catch (error) {
        throw new LocalConversationError(
          error instanceof Error ? error.message : "Queue is full",
          429,
        );
      }
      const saved = await inbox.get(threadId, id);
      await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({
        queued: true,
        mode: "queue",
        status: saved?.status ?? "queued",
        messageId: id,
        committedAction: "queued" as TriageCommittedAction,
        overrideEligible: false,
        queueOrder: saved?.queueOrder ?? 0,
        ...(saved ? { item: saved } : {}),
        ...(fullMessage ? { message: saved?.message ?? message } : {}),
      });
    }

    // Smart Mode: mutex-serialized 4-action triage & phase-gated execution
    return executeSmartDispatch({
      context,
      actorId,
      agentId: row.agent_id,
      threadId,
      id,
      text,
      message,
      fullMessage,
      ...(forceStrategy ? { forceStrategy } : {}),
    });
  }
  return undefined;
}

export async function handleInboxPatchRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation, row } = input;
  const { store, runner, inbox } = context;

  if (operation === "inbox" && request.method === "PATCH") {
    const body = (await request.json()) as {
      id?: unknown;
      action?: unknown;
      override?: unknown;
      text?: unknown;
      toIndex?: unknown;
      forceStrategy?: unknown;
    };

    // Thread-level queue actions that do NOT require `id`
    if (body.action === "clear_held") {
      const cleared = await inbox.clearHeld(threadId, actorId);
      for (const item of cleared) {
        runner.removePersistedUserMessage(threadId, item.id);
        await store
          .removePersistedUserMessage(threadId, item.id)
          .catch(() => {});
      }
      await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({
        ok: true,
        cleared: cleared.length,
        clearedItems: cleared.map((item) => ({
          id: item.id,
          deliveryMode: item.deliveryMode,
        })),
      });
    }

    if (body.action === "unpause") {
      await inbox.startExplicitTurn(threadId);
      const items = await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({ ok: true, items });
    }

    if (body.action === "resume_queue") {
      const targetId =
        typeof body.id === "string" && body.id.trim().length > 0
          ? body.id.trim()
          : undefined;
      const wasPaused = await inbox.isPaused(threadId);
      const resumed = await inbox.resumeHeld(threadId, actorId, targetId);
      const restoreStatus: "queued" | "held" = wasPaused ? "held" : "queued";
      let dispatched = false;
      let nextRunId: string | undefined;
      let commandId: string | undefined;
      if (
        !runner.isActive(threadId) &&
        context.dispatchServerTurn &&
        (resumed.length > 0 || (await inbox.peekNextQueued(threadId)))
      ) {
        const allocatedRunId = randomUUID();
        const claimed = await inbox.claimNextQueued(
          threadId,
          allocatedRunId,
          targetId,
        );
        if (claimed) {
          nextRunId = allocatedRunId;
          commandId = claimed.id;
          try {
            await admitServerCommand(context, {
              actorId,
              agentId: row.agent_id,
              threadId,
              commandId: claimed.id,
              runId: allocatedRunId,
              message: claimed.message,
            });
          } catch (error) {
            await inbox
              .restoreClaimed(
                threadId,
                claimed.id,
                allocatedRunId,
                restoreStatus,
              )
              .catch(() => null);
            await inbox.setPaused(threadId, wasPaused).catch(() => {});
            runner.resolvePendingHandoff(threadId, allocatedRunId);
            throw error;
          }
          runner.registerPendingHandoff(threadId, allocatedRunId);
          void context
            .dispatchServerTurn({
              threadId,
              actorId,
              agentId: row.agent_id,
              runId: allocatedRunId,
              commandId: claimed.id,
              message: claimed.message,
              forwardedProps: { chisabotQueueDrain: { itemId: claimed.id } },
            })
            .catch(() =>
              rollbackServerDispatch(context, {
                threadId,
                actorId,
                itemId: claimed.id,
                runId: allocatedRunId,
                restoreStatus,
                restorePaused: wasPaused,
              }),
            );
          dispatched = true;
        }
      }
      const items = await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({
        ok: true,
        resumedCount: resumed.length,
        dispatched,
        ...(nextRunId ? { nextRunId } : {}),
        ...(commandId ? { commandId } : {}),
        items,
      });
    }

    // All remaining actions require a valid item id
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || id.length > 128)
      throw new LocalConversationError("Message id is required", 400);

    const triageOverride = parseTriageOverrideAction(
      body.action,
      body.override,
    );
    if (triageOverride === "stop_demoted_worker") {
      const item = await inbox.get(threadId, id);
      if (!item)
        throw new LocalConversationError("Queue item not found", 404);
      const workerId = item.demotedWorkerId ?? item.triageWorkerId;
      if (!workerId)
        throw new LocalConversationError(
          "No demoted worker associated with this message",
          409,
        );
      const workers = context.getWorkers();
      if (!workers)
        throw new LocalConversationError("Workers service unavailable", 503);
      const cancelled = await workers.cancel(threadId, workerId, actorId, {
        quiet: true,
      });
      await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({
        ok: true,
        override: "stop_demoted_worker",
        committedAction: "cancelled" as TriageCommittedAction,
        overrideEligible: false,
        messageId: id,
        workerId,
        cancelled: cancelled?.cancelled ?? true,
        item,
      });
    }

    if (triageOverride === "restore_interrupted_to_background") {
      // 单一交接锁串行化并发点击/双击；已转入后台的行直接幂等 200 返回同一 workerId。
      return runner.withHandoffLock(threadId, async () => {
        const item = await inbox.get(threadId, id);
        if (item?.demotedWorkerId) {
          return Response.json({
            ok: true,
            override: "restore_interrupted_to_background",
            committedAction:
              "demoted_current_to_background" as TriageCommittedAction,
            overrideEligible: false,
            messageId: id,
            workerId: item.demotedWorkerId,
            ...(item.workerTitle ? { workerTitle: item.workerTitle } : {}),
            alreadyApplied: true,
          });
        }
        const snapshot = context.demoteSnapshots.peek(threadId, id);
        if (!snapshot) {
          return Response.json(
            {
              error: "恢复窗口已过期，原任务无法恢复到后台",
              code: "restore_window_expired",
            },
            { status: 409 },
          );
        }
        // steer_cut 在同一 canonical runId 内继续（activeRunId === snapshot.runId），此时原任务
        // 正是当前活跃 run 的方向前缀；restore 的语义是用快照起一个后台 worker 继续原任务，
        // 不把「同 run 仍在跑」当成 409 错误，也不把同一 run 自己的 workspaceLockKey 当外部冲突。
        // 只有当另一个不同 run 持有同一工作区写锁时才返回 workspace_conflict（保留 #13 §B5 硬冲突守卫）。
        const activeCtx = runner.inspectActiveContext(threadId);
        const activeRunId = activeCtx?.runId ?? runner.activeRunId(threadId);
        const sameRunStillActive = activeRunId === snapshot.runId;
        const lockConflicts = snapshot.workspaceLockKey
          ? context.resourceLocks.checkConflicts(
              [snapshot.workspaceLockKey],
              sameRunStillActive
                ? snapshot.runId
                : `restore:${snapshot.runId}`,
            )
          : [];
        const sameActiveWorkspace = Boolean(
          !sameRunStillActive &&
            snapshot.workspaceLockKey &&
            activeCtx?.workspaceLockKey &&
            snapshot.workspaceLockKey === activeCtx.workspaceLockKey,
        );
        if (lockConflicts.length > 0 || sameActiveWorkspace) {
          return Response.json(
            {
              error:
                "当前对话正在操作同一工作区/浏览器，暂不能同时恢复原任务到后台",
              code: "workspace_conflict",
            },
            { status: 409 },
          );
        }
        const workers = context.getWorkers();
        if (!workers?.start) {
          throw new LocalConversationError(
            "后台任务服务暂不可用，请稍后再试",
            503,
          );
        }
        const consumed = context.demoteSnapshots.take(threadId, id);
        if (!consumed) {
          return Response.json(
            {
              error: "恢复窗口已过期，原任务无法恢复到后台",
              code: "restore_window_expired",
            },
            { status: 409 },
          );
        }
        const titleBase =
          consumed.prompt.trim().split(/\r?\n/)[0]?.trim() ?? "";
        const workerTitle =
          titleBase.length > 40
            ? `${titleBase.slice(0, 39)}…`
            : titleBase || "恢复后台原任务";
        const started = await (workers as StartedThreadRouteWorkers).start({
          ownerUserId: actorId,
          agentId: row.agent_id,
          parentThreadId: threadId,
          title: workerTitle,
          task: buildRestoredWorkerTask(
            consumed.prompt,
            consumed.partialText,
          ),
          originMessageId: consumed.userMessageId,
          originMessageExcerpt: consumed.prompt.slice(0, 120) || null,
          dispatchKey: `demote:${threadId}:${consumed.runId}`,
        });
        await context.database.$client
          .unsafe(
            "UPDATE chisabot_thread_inbox SET demoted_worker_id = $3, override_eligible = false, override_action = NULL, override_expires_at = NULL WHERE thread_id = $1 AND id = $2",
            [threadId, id, started.id],
          )
          .catch(() => {});
        runner.emitTurnHandoff(threadId, {
          kind: "demoted_to_background",
          threadId,
          messageId: id,
          fromRunId: consumed.runId,
          fromMessageId: consumed.userMessageId,
          toWorkerId: started.id,
          workerId: started.id,
          workerTitle: started.title,
          demotionMode: "snapshot_handoff",
          canRestoreToBackground: false,
          overrideEligible: false,
        });
        await broadcastInboxUpdated(context, threadId, actorId);
        return Response.json({
          ok: true,
          override: "restore_interrupted_to_background",
          committedAction:
            "demoted_current_to_background" as TriageCommittedAction,
          overrideEligible: false,
          messageId: id,
          workerId: started.id,
          workerTitle: started.title,
        });
      });
    }

    if (
      triageOverride === "switch_to_parallel" ||
      triageOverride === "switch_to_revision"
    ) {
      try {
        const outcome = await executeTriageOverride(
          {
            inbox,
            runner,
            ...(context.getWorkers()?.start
              ? {
                  workers: {
                    start: (
                      context.getWorkers() as StartedThreadRouteWorkers
                    ).start.bind(context.getWorkers() as ThreadRouteWorkers),
                    cancel: (
                      context.getWorkers() as ThreadRouteWorkers
                    ).cancel.bind(context.getWorkers() as ThreadRouteWorkers),
                  },
                }
              : {}),
          },
          {
            threadId,
            actorId,
            agentId: row.agent_id,
            messageId: id,
            override: triageOverride,
          },
        );
        context.publishInboxChanged?.(actorId);
        return Response.json({
          ok: true,
          override: outcome.override,
          committedAction: outcome.committedAction,
          overrideEligible: false,
          messageId: id,
          item: outcome.item,
          triage: {
            status: outcome.triageStatus,
            confidence: outcome.triageConfidence,
            lowConfidence: false,
            suggestedOverride: null,
            committedAction: outcome.committedAction,
            overrideEligible: false,
            workerId: outcome.workerId ?? null,
            messageId: id,
          },
          ...(outcome.workerId !== undefined
            ? { workerId: outcome.workerId }
            : {}),
          ...(outcome.workerTitle ? { workerTitle: outcome.workerTitle } : {}),
          ...(outcome.steerAction ? { steerAction: outcome.steerAction } : {}),
          ...(outcome.alreadyApplied ? { alreadyApplied: true } : {}),
        });
      } catch (error) {
        if (error instanceof TriageOverrideError) {
          throw new LocalConversationError(error.message, error.status);
        }
        throw error;
      }
    }

    if (body.action === "move") {
      if (
        typeof body.toIndex !== "number" ||
        !Number.isInteger(body.toIndex) ||
        body.toIndex < 0
      ) {
        throw new LocalConversationError(
          "toIndex must be a non-negative integer",
          400,
        );
      }
      const items = await inbox.moveQueued(threadId, id, actorId, body.toIndex);
      if (!items) {
        throw new LocalConversationError(
          "Queue item is no longer pending",
          409,
        );
      }
      const heldReason =
        items.find(
          (item) =>
            (item.status === "held" || item.status === "paused") &&
            item.holdReason,
        )?.holdReason ?? null;
      runner.emitInboxUpdated(threadId, items, heldReason);
      context.publishInboxChanged?.(actorId);
      return Response.json({ ok: true, items });
    }

    if (body.action === "remove") {
      return runner.withHandoffLock(threadId, async () => {
        const removedFromActive = await runner.updateActiveQueueItem(threadId, {
          itemId: id,
          action: { kind: "remove" },
        });
        const withdrawn = await inbox.withdrawPending(threadId, id, actorId, {
          allowRead: removedFromActive.updated,
        });
        if (withdrawn) {
          runner.removePersistedUserMessage(threadId, id);
          await store.removePersistedUserMessage(threadId, id).catch(() => {});
          await broadcastInboxUpdated(context, threadId, actorId);
        }
        return Response.json({ ok: withdrawn, withdrawn });
      });
    }

    if (body.action === "edit") {
      const nextText = typeof body.text === "string" ? body.text.trim() : "";
      if (!nextText)
        throw new LocalConversationError("Message content is required", 400);
      if (nextText.length > INBOX_TEXT_LIMIT)
        throw new LocalConversationError("Message is too long", 413);
      const current = await inbox.get(threadId, id);
      if (!current)
        throw new LocalConversationError("Queue item not found", 404);
      if (
        current.status !== "queued" &&
        current.status !== "held" &&
        current.status !== "paused" &&
        current.status !== "read"
      )
        throw new LocalConversationError(
          "Queue item is no longer pending",
          409,
        );
      const nextContent = Array.isArray(current.message.content)
        ? [
            { type: "text" as const, text: nextText },
            ...current.message.content.filter(
              (part) =>
                Boolean(part) &&
                typeof part === "object" &&
                (part as { type?: unknown }).type !== "text",
            ),
          ]
        : nextText;
      const nextMessage = {
        ...current.message,
        content: nextContent,
      } as Message;
      const shouldSyncTranscript = current.deliveryMode !== "queue";
      if (current.status === "read") {
        const editedInActive = await runner.updateActiveQueueItem(threadId, {
          itemId: id,
          action: { kind: "edit", text: nextText },
        });
        if (!editedInActive.updated)
          throw new LocalConversationError(
            "Queue item is no longer pending",
            409,
          );
        const updated = await inbox.updatePending(threadId, id, actorId, {
          message: nextMessage,
          allowRead: true,
        });
        if (!updated)
          throw new LocalConversationError(
            "Queue item is no longer pending",
            409,
          );
        if (shouldSyncTranscript) {
          runner.recordPersistedUserMessage(threadId, updated.message);
          await store
            .updatePersistedUserMessage(threadId, updated.message)
            .catch(() => {});
        }
        await broadcastInboxUpdated(context, threadId, actorId);
        return Response.json({ ok: true, item: updated });
      }
      const updated = await inbox.updatePending(threadId, id, actorId, {
        message: nextMessage,
      });
      if (!updated)
        throw new LocalConversationError(
          "Queue item is no longer pending",
          409,
        );
      if (shouldSyncTranscript) {
        runner.recordPersistedUserMessage(threadId, updated.message);
        await store
          .updatePersistedUserMessage(threadId, updated.message)
          .catch(() => {});
      }
      await runner.updateActiveQueueItem(threadId, {
        itemId: id,
        action: { kind: "edit", text: nextText },
      });
      await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({ ok: true, item: updated });
    }

    if (body.action === "promote_now" || body.action === "steer") {
      const current = await inbox.get(threadId, id);
      if (!current)
        throw new LocalConversationError("Queue item not found", 404);
      if (
        current.status !== "queued" &&
        current.status !== "held" &&
        current.status !== "paused"
      )
        throw new LocalConversationError(
          "Queue item is no longer pending",
          409,
        );

      // Idle thread: atomically claim and immediately dispatch as a fresh server turn!
      if (!runner.isActive(threadId)) {
        const wasPaused = await inbox.isPaused(threadId);
        const restoreStatus: "queued" | "held" | "paused" =
          current.status === "queued"
            ? "queued"
            : current.status === "paused"
              ? "paused"
              : "held";
        const nextRunId = randomUUID();
        const claimed = await inbox.claimItemById(
          threadId,
          id,
          actorId,
          nextRunId,
        );
        if (!claimed)
          throw new LocalConversationError(
            "Queue item is no longer pending",
            409,
          );
        if (!context.dispatchServerTurn) {
          await inbox
            .restoreClaimed(threadId, claimed.id, nextRunId, restoreStatus)
            .catch(() => null);
          await inbox.setPaused(threadId, wasPaused).catch(() => {});
          runner.resolvePendingHandoff(threadId, nextRunId);
          throw new LocalConversationError(
            "Server turn dispatcher is not configured",
            503,
          );
        }
        await inbox.setPaused(threadId, false);
        try {
          await admitServerCommand(context, {
            actorId,
            agentId: row.agent_id,
            threadId,
            commandId: claimed.id,
            runId: nextRunId,
            message: claimed.message,
          });
        } catch (error) {
          await inbox
            .restoreClaimed(threadId, claimed.id, nextRunId, restoreStatus)
            .catch(() => null);
          await inbox.setPaused(threadId, wasPaused).catch(() => {});
          runner.resolvePendingHandoff(threadId, nextRunId);
          throw error;
        }
        runner.registerPendingHandoff(threadId, nextRunId);
        void context
          .dispatchServerTurn({
            threadId,
            actorId,
            agentId: row.agent_id,
            runId: nextRunId,
            commandId: claimed.id,
            message: claimed.message,
            forwardedProps: { chisabotQueueDrain: { itemId: claimed.id } },
          })
          .catch(() =>
            rollbackServerDispatch(context, {
              threadId,
              actorId,
              itemId: claimed.id,
              runId: nextRunId,
              restoreStatus,
              restorePaused: wasPaused,
            }),
          );
        await broadcastInboxUpdated(context, threadId, actorId);
        return Response.json({
          ok: true,
          dispatched: true,
          nextRunId,
          commandId: claimed.id,
          item: claimed,
          steerAction: "queued",
        });
      }

      // Active thread: promote_now runs full smart dispatch; legacy "steer" steers directly!
      if (body.action === "promote_now") {
        const forceStrategy = parseForceStrategy(body.forceStrategy);
        const promoted = await executeSmartDispatch({
          context,
          actorId,
          agentId: row.agent_id,
          threadId,
          id,
          text: textOfMessage(current.message),
          message: current.message,
          fullMessage: false,
          existingItem: current,
          ...(forceStrategy ? { forceStrategy } : {}),
        });
        const payload = (await promoted.json()) as Record<string, unknown>;
        return Response.json(
          { ok: true, ...payload },
          { status: promoted.status },
        );
      }

      if (current.status === "held" || current.status === "paused") {
        await inbox.promoteToQueued(threadId, id, actorId);
        await inbox.startExplicitTurn(threadId);
      }
      const updated = await inbox.updatePending(threadId, id, actorId, {
        deliveryMode: "steer",
      });
      if (!updated)
        throw new LocalConversationError(
          "Queue item is no longer pending",
          409,
        );
      if (current.deliveryMode === "queue") {
        await store
          .appendUserMessageInTx(
            context.database.$client,
            threadId,
            updated.message,
          )
          .catch(() => {});
        runner.recordPersistedUserMessage(threadId, updated.message);
      }
      const steered = await runner.steerActive(threadId, updated.message);
      await broadcastInboxUpdated(context, threadId, actorId);
      return Response.json({
        ok: true,
        item: updated,
        steerAction: steered.action,
      });
    }

    throw new LocalConversationError("Unsupported inbox action", 400);
  }
  return undefined;
}

export async function handleInboxDeleteRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, url, threadId, operation } = input;
  const { store, runner, inbox } = context;

  if (operation === "inbox" && request.method === "DELETE") {
    const id = (url.searchParams.get("id") ?? "").trim();
    if (!id || id.length > 128)
      throw new LocalConversationError("Message id is required", 400);
    return runner.withHandoffLock(threadId, async () => {
      const removedFromActive = await runner.updateActiveQueueItem(threadId, {
        itemId: id,
        action: { kind: "remove" },
      });
      const withdrawn = await inbox.withdrawPending(threadId, id, actorId, {
        allowRead: removedFromActive.updated,
      });
      if (withdrawn) {
        runner.removePersistedUserMessage(threadId, id);
        await store.removePersistedUserMessage(threadId, id).catch(() => {});
        await broadcastInboxUpdated(context, threadId, actorId);
      }
      return Response.json({ withdrawn });
    });
  }
  return undefined;
}

import type { Message } from "@ag-ui/client";
import { MessageSchema } from "@ag-ui/core/schemas";
import { withMessageCreatedAt } from "../../../shared/message-timestamp";
import {
  resolveInboxMessage,
  retainInboxAttachments,
} from "../conversations/inbox-message";
import {
  deriveWorkerTitleFromMessage,
  evaluateMidTurnTriage,
  executeTriageOverride,
  resolveCommittedTriageContract,
  TRIAGE_CLASSIFIER_BUDGET_MS,
  type MidTurnTriageClassifier,
  type TriageOverrideAction,
  TriageOverrideError,
} from "../conversations/mid-turn-triage";
import { INBOX_TEXT_LIMIT, textOfMessage } from "../thread-inbox";
import { extractOriginExcerptFromMessage } from "../workers/origin-context";
import { extractWorkerTaskInput } from "../workers/types";
import { LocalConversationError } from "./message-preparation";
import type {
  StartedThreadRouteWorkers,
  ThreadRouteInput,
  ThreadRoutesContext,
  ThreadRouteWorkers,
} from "./route-context";

export async function handleInboxPostRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation, row } = input;
  const { database, store, runner, inbox } = context;

  if (operation === "inbox" && request.method === "POST") {
    // 正在回答时又发来的一条：按 mode 决定即时引导（steer）还是排队（queue）。
    const body = (await request.json()) as {
      id?: unknown;
      text?: unknown;
      message?: unknown;
      skillIds?: unknown;
      mode?: unknown;
    };
    const fullMessage =
      body.message !== undefined || body.skillIds !== undefined;
    const explicitMode =
      body.mode === "steer" || body.mode === "queue" ? body.mode : undefined;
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
          (id) => typeof id !== "string" || !id || id.length > 128,
        ))
    )
      throw new LocalConversationError("Invalid selected skills", 400);
    const existing = await inbox.get(threadId, id);
    if (existing) {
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
    // CB-104: a message typed after Stop is explicit intent. Idle (even with held items) → send
    // it as a fresh turn; still winding down from Stop → tell the client to wait, never park it.
    if (!runner.isActive(threadId)) return Response.json({ queued: false });
    if (runner.isStopping(threadId))
      return Response.json({ queued: false, stopping: true });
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
    const deliveryMode = explicitMode ?? "steer";
    const activePhase = runner.inspectActivePhase(threadId);
    const triage = await evaluateMidTurnTriage({
      text,
      phase: activePhase,
      ...(context.getTriageClassifier()
        ? {
            classifier:
              context.getTriageClassifier() as MidTurnTriageClassifier,
            budgetMs: TRIAGE_CLASSIFIER_BUDGET_MS,
          }
        : {}),
    });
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
    const canAutoDelegate =
      deliveryMode !== "queue" &&
      triage.autoDelegateParallel &&
      typeof context.getWorkers()?.start === "function";
    let inserted = false;
    try {
      inserted = await inbox.enqueue({
        threadId,
        ownerUserId: actorId,
        message,
        deliveryMode,
        triageStatus: triage.status,
        triageConfidence: triage.confidence,
        ...(canAutoDelegate ? { initialStatus: "delegated" as const } : {}),
        beforeInsert: async (sql) => {
          await retainInboxAttachments(sql, { actorId, threadId }, message);
          // 先将直插消息以正式线程对话消息持久化落库，再用独立收件箱/任务状态记录执行归属。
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
    let saved = await inbox.get(threadId, id);
    let status = saved?.status ?? (canAutoDelegate ? "delegated" : "queued");
    let steerAction:
      | "cut"
      | "next-step"
      | "segment-cut"
      | "queued"
      | "delegated"
      | undefined;
    let triageWorkerId: string | null = saved?.triageWorkerId ?? null;
    const effectiveMessage = saved?.message ?? message;
    if (
      canAutoDelegate &&
      status === "delegated" &&
      context.getWorkers()?.start
    ) {
      if (triageWorkerId && !inserted) {
        steerAction = "delegated";
      } else {
        try {
          const taskInput = extractWorkerTaskInput(effectiveMessage);
          const started = await (
            context.getWorkers() as StartedThreadRouteWorkers
          ).start({
            ownerUserId: actorId,
            agentId: row.agent_id,
            parentThreadId: threadId,
            title: deriveWorkerTitleFromMessage(effectiveMessage),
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
          saved =
            (await inbox.attachDelegatedWorker(
              threadId,
              id,
              actorId,
              started.id,
            )) ?? saved;
          steerAction = "delegated";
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
    const shouldSteerNow =
      inserted && status === "queued" && deliveryMode !== "queue";
    if (shouldSteerNow) {
      // 低置信模型流式直插保留在可安全移除的队列窗口，避免立即不可逆 STEER_CUT 后纠偏按钮必返 409。
      const holdRemovableForOverride =
        triage.phase === "model_streaming" &&
        triage.lowConfidence &&
        typeof context.getWorkers()?.start === "function";
      const steered = await runner.steerActive(
        threadId,
        effectiveMessage,
        holdRemovableForOverride ? { mode: "queue" } : undefined,
      );
      steerAction = steered.action;
    }
    const contract = resolveCommittedTriageContract({
      messageId: id,
      inboxStatus: status,
      triage,
      steerAction,
      workerId: triageWorkerId,
      canDelegateParallel: typeof context.getWorkers()?.start === "function",
      removableInActiveQueue:
        steerAction === "queued" || steerAction === "next-step",
    });
    return Response.json({
      queued: true,
      status,
      messageId: id,
      committedAction: contract.committedAction,
      overrideEligible: contract.overrideEligible,
      ...(contract.overrideAction
        ? { overrideAction: contract.overrideAction }
        : {}),
      ...(contract.overrideExpiresAt !== undefined
        ? { overrideExpiresAt: contract.overrideExpiresAt }
        : {}),
      ...(contract.workerId ? { workerId: contract.workerId } : {}),
      ...(explicitMode !== undefined || steerAction !== undefined
        ? { mode: deliveryMode }
        : {}),
      ...(steerAction ? { steerAction } : {}),
      triage: {
        status: triage.status,
        confidence: triage.confidence,
        lowConfidence: triage.lowConfidence,
        suggestedOverride: contract.overrideAction ?? null,
        phase: triage.phase,
        safeBoundaryRequired: triage.safeBoundaryRequired,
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
    };
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || id.length > 128)
      throw new LocalConversationError("Message id is required", 400);
    const triageOverride: TriageOverrideAction | null =
      body.action === "switch_to_parallel" ||
      body.action === "switch_to_revision"
        ? body.action
        : body.action === "triage_override" &&
            (body.override === "switch_to_parallel" ||
              body.override === "switch_to_revision")
          ? body.override
          : null;
    if (triageOverride) {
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
    if (body.action === "remove") {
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
      }
      return Response.json({ ok: withdrawn, withdrawn });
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
      if (current.status !== "queued" && current.status !== "read")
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
        runner.recordPersistedUserMessage(threadId, updated.message);
        await store
          .updatePersistedUserMessage(threadId, updated.message)
          .catch(() => {});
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
      runner.recordPersistedUserMessage(threadId, updated.message);
      await store
        .updatePersistedUserMessage(threadId, updated.message)
        .catch(() => {});
      await runner.updateActiveQueueItem(threadId, {
        itemId: id,
        action: { kind: "edit", text: nextText },
      });
      return Response.json({ ok: true, item: updated });
    }
    if (body.action === "steer") {
      const updated = await inbox.updatePending(threadId, id, actorId, {
        deliveryMode: "steer",
      });
      if (!updated)
        throw new LocalConversationError(
          "Queue item is no longer pending",
          409,
        );
      const steered = runner.isActive(threadId)
        ? await runner.steerActive(threadId, updated.message)
        : { action: "queued" as const };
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
    }
    return Response.json({ withdrawn });
  }
  return undefined;
}

import { compactEvents, type Message } from "@ag-ui/client";
import { MessageSchema } from "@ag-ui/core/schemas";
import { inboxStateSchema } from "../../../shared/inbox";
import { queueWaitCause } from "../../../shared/interaction-protocol";
import { forgetHistorySummaries } from "../agents/history-budget";
import { deleteDirectThreadSearchMessages } from "../channels/search-index";
import { resolveStopTarget } from "../conversations/stop-target";
import {
  collectThreadSessionRefs,
  deleteThreadCoreSessionCopies,
} from "../conversations/thread-session-refs";
import { imageDimsFor } from "../image-dims";
import { logger } from "../lib/logger";
import { messageTimestampsFor } from "../message-timestamps";
import {
  hasOrganizationMembersTable,
  organizationScopeSql,
} from "../organizations/sql";
import { cancelSchedulesForDeletedThreads } from "../schedules/service";
import {
  annotateMessagesWithBranches,
  BranchError,
  selectThreadBranch,
} from "../thread-branches";
import { INBOX_TEXT_LIMIT } from "../thread-inbox";
import {
  DEFAULT_HISTORY_PAGE_MESSAGES,
  parseTailLimit,
  readCachedThreadMessages,
  THREAD_MESSAGES_DELTA_HANDLED_HEADER,
} from "../thread-messages-delta";
import {
  revokeDshExecutionState,
  TruncateError,
  truncateThread,
} from "../thread-truncate";
import {
  record,
  THREAD_META_COLUMNS,
  type ThreadMetaRow,
} from "./conversation-store";
import { LocalConversationError } from "./message-preparation";
import type {
  ThreadRouteInput,
  ThreadRoutesContext,
  ThreadRouteWorkers,
} from "./route-context";
export async function handleThreadGetRoutes(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, url, threadId, operation, row } = input;
  const {
    database,
    store,
    runner,
    inbox,
    messagesCache,
    contextReading,
    loadMessageRefs,
    stoppedTurns,
    fallbackTurns,
    lastSentAt,
  } = context;

  if (request.method === "GET") {
    // 图片带上宽高，网页先按比例留框（DESIGN.md §83.2）。只改回给浏览器的这份，不改存储。
    // 本地路由原生支持 tail / since / cursor 并加跳过头，避免 threadMessagesDelta 中间件二次解析与截尾。
    if (operation === "messages") {
      const hasSince = url.searchParams.has("since");
      const hasCursor = url.searchParams.has("cursor");
      const hasTail = url.searchParams.has("tail");
      const hasBefore = url.searchParams.has("before");
      const hasAroundMessageId = url.searchParams.has("aroundMessageId");
      const hasFrom = url.searchParams.has("from");
      const since = url.searchParams.get("since");
      const cursor = url.searchParams.get("cursor");
      const before = url.searchParams.get("before");
      const aroundMessageId = url.searchParams.get("aroundMessageId");
      const from = url.searchParams.get("from");
      const tail =
        !since && !cursor && before === null && aroundMessageId === null
          ? parseTailLimit(url.searchParams.get("tail"))
          : null;
      const limit =
        parseTailLimit(url.searchParams.get("limit")) ??
        DEFAULT_HISTORY_PAGE_MESSAGES;
      const dims = imageDimsFor(database);
      const timestamps = messageTimestampsFor(database);
      const result = await readCachedThreadMessages({
        cache: messagesCache,
        params: {
          threadId,
          hasSince,
          hasCursor,
          hasTail,
          hasBefore,
          hasAroundMessageId,
          hasFrom,
          since,
          cursor,
          tail,
          before,
          aroundMessageId,
          from,
          limit,
        },
        loadDigest: () => store.threadMessagesDigest(threadId),
        loadMessages: () => store.threadMessages(threadId),
        annotate: async (list) => {
          const withImageDims = await dims.annotateMessagesWithStatus(list);
          const withTimestamps = await timestamps.annotateMessagesWithStatus(
            threadId,
            withImageDims.messages,
          );
          const withBranches = await annotateMessagesWithBranches(
            database,
            threadId,
            withTimestamps.messages,
          );
          return {
            messages: withBranches,
            complete: withImageDims.complete && withTimestamps.complete,
          };
        },
      });
      if (result.kind === "raw") {
        return Response.json(result.body);
      }
      if (result.kind === "stale" || result.kind === "not_found") {
        return Response.json(result.body, {
          status: result.status,
          headers: {
            "cache-control": "no-store",
            [THREAD_MESSAGES_DELTA_HANDLED_HEADER]: "1",
          },
        });
      }
      return Response.json(result.body, {
        headers: {
          "cache-control": "no-store",
          [THREAD_MESSAGES_DELTA_HANDLED_HEADER]: "1",
        },
      });
    }
    if (operation === "state")
      return Response.json({ state: await store.threadState(threadId) });
    if (operation === "context")
      return Response.json({
        context: await contextReading(threadId, () =>
          store.threadMessages(threadId),
        ),
      });
    if (operation === "stopped")
      return Response.json({
        userMessageIds: await stoppedTurns(threadId, () =>
          loadMessageRefs(threadId),
        ),
      });
    if (operation === "fallbacks")
      return Response.json({
        turns: await fallbackTurns(threadId, () => loadMessageRefs(threadId)),
      });
    if (operation === "sent-at")
      return Response.json(await lastSentAt(threadId));
    if (operation === "events")
      return Response.json({
        events: compactEvents(
          (await store.events(threadId)).map((event) => event.event),
        ),
      });
    if (operation === "inbox") {
      const [running, paused, items] = await Promise.all([
        runner.isRunning({ threadId }),
        inbox.isPaused(threadId),
        inbox.list(threadId),
      ]);
      const activeRunId = runner.activeRunId(threadId) ?? null;
      const activePhase = running
        ? runner.inspectActivePhase(threadId)
        : "boundary";
      const heldReason =
        items.find(
          (entry) =>
            (entry.status === "held" || entry.status === "paused") &&
            entry.holdReason,
        )?.holdReason ?? null;
      const itemsWithTriage = items.map((entry) => {
        const hasTriageSignal =
          Boolean(entry.triageStatus) ||
          Boolean(entry.triageWorkerId) ||
          Boolean(entry.demotedWorkerId) ||
          entry.status === "delegated" ||
          entry.routeStrategy === "status_check" ||
          entry.overrideEligible === true ||
          Boolean(entry.safeBoundaryRequired) ||
          Boolean(entry.workerTitle) ||
          Boolean(entry.statusSnapshot);
        if (!hasTriageSignal) return entry;
        return {
          ...entry,
          triage: {
            ...(entry.triageStatus ? { status: entry.triageStatus } : {}),
            ...(typeof entry.triageConfidence === "number"
              ? { confidence: entry.triageConfidence }
              : {}),
            ...(entry.overrideEligible !== undefined
              ? { overrideEligible: entry.overrideEligible }
              : {}),
            ...(entry.overrideAction
              ? { overrideAction: entry.overrideAction }
              : {}),
            ...(entry.overrideExpiresAt !== undefined &&
            entry.overrideExpiresAt !== null
              ? { overrideExpiresAt: entry.overrideExpiresAt }
              : {}),
            ...(entry.safeBoundaryRequired !== undefined
              ? { safeBoundaryRequired: entry.safeBoundaryRequired }
              : {}),
            ...(entry.workerTitle ? { workerTitle: entry.workerTitle } : {}),
            ...((entry.triageWorkerId ?? entry.demotedWorkerId)
              ? { workerId: entry.triageWorkerId ?? entry.demotedWorkerId }
              : {}),
            ...(entry.demotedWorkerId
              ? { demotedWorkerId: entry.demotedWorkerId }
              : {}),
            ...(entry.statusSnapshot
              ? { statusSnapshot: entry.statusSnapshot }
              : {}),
            messageId: entry.id,
          },
        };
      });
      const waitCause = queueWaitCause(
        items.find(
          (entry) =>
            entry.status === "held" ||
            entry.status === "paused" ||
            entry.status === "queued",
        ) ?? { status: "none" },
      );
      return Response.json(
        inboxStateSchema.parse({
          running,
          activeRunId,
          activePhase,
          paused,
          heldReason,
          waitCause,
          items: itemsWithTriage,
        }),
      );
    }
    if (operation === "workers")
      return Response.json({
        workers: context.getWorkers()
          ? await (context.getWorkers() as ThreadRouteWorkers).list(
              threadId,
              actorId,
            )
          : [],
      });
    if (!operation) return Response.json({ thread: record(row) });
  }
  return undefined;
}

export async function handleThreadTruncateRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation } = input;
  const { database, runner, messagesCache } = context;

  if (operation === "truncate" && request.method === "POST") {
    // 重新生成 / 编辑后重发（DESIGN.md §67，CB-042）：从这条用户消息起截掉，客户端随后照常发新的一轮。
    const body = (await request.json()) as {
      fromMessageId?: unknown;
      mode?: unknown;
    } | null;
    if (
      typeof body?.fromMessageId !== "string" ||
      !body.fromMessageId ||
      body.fromMessageId.length > 200
    )
      throw new LocalConversationError("Message id is required", 400);
    const { fromMessageId, mode = "resend" } = body;
    if (
      mode !== "regenerate" &&
      mode !== "edit" &&
      mode !== "withdraw" &&
      mode !== "resend"
    )
      throw new LocalConversationError("Invalid truncate mode", 400);
    if (runner.isActive(threadId))
      throw new LocalConversationError(
        "机器人正在回答，等它说完（或先停止）再重发",
        409,
      );
    let result: Awaited<ReturnType<typeof truncateThread>>;
    try {
      result = await truncateThread(database, {
        threadId,
        ownerUserId: actorId,
        fromMessageId,
        mode,
      });
    } catch (error) {
      if (error instanceof TruncateError)
        throw new LocalConversationError(error.message, error.status);
      const driver = error as { errno?: unknown; code?: unknown } | null;
      const code = driver?.errno ?? driver?.code;
      logger.error(
        JSON.stringify({
          type: "thread-truncate-failed",
          mode,
          code:
            typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
              ? code
              : "unknown",
        }),
      );
      throw error;
    }
    messagesCache.delete(threadId);
    // 压缩前文的摘要缓存里覆盖了被截掉消息的那些作废（agents/history-budget.ts）。
    await forgetHistorySummaries(database, threadId, result.removed);
    if (context.getWorkers()) {
      for (const workerId of result.workerIds)
        await (context.getWorkers() as ThreadRouteWorkers)
          .cancel(threadId, workerId, actorId, { quiet: true })
          .catch(() => {
            logger.warn(
              JSON.stringify({ type: "thread-worker-cancel-failed", mode }),
            );
          });
    }
    logger.info(
      JSON.stringify({
        type: "thread-truncated",
        threadId,
        mode,
        removed: result.removed.length,
        revision: result.revision,
      }),
    );
    return Response.json({
      ok: true,
      removed: result.removed,
      preserved: result.preserved,
      kept: result.kept,
      revision: result.revision,
    });
  }
  return undefined;
}

export async function handleThreadBranchSelectRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation, subOperation } = input;
  const { database, runner, messagesCache } = context;

  if (
    operation === "branches" &&
    subOperation === "select" &&
    request.method === "POST"
  ) {
    const body = (await request.json()) as { messageId?: unknown } | null;
    const messageId = typeof body?.messageId === "string" ? body.messageId : "";
    if (!messageId || messageId.length > 200)
      throw new LocalConversationError("Message id is required", 400);
    if (runner.isActive(threadId))
      throw new LocalConversationError(
        "机器人正在回答，等它说完（或先停止）再切换分支",
        409,
      );
    let result: Awaited<ReturnType<typeof selectThreadBranch>>;
    try {
      result = await selectThreadBranch(
        database,
        { threadId, ownerUserId: actorId, messageId },
        revokeDshExecutionState,
      );
    } catch (error) {
      if (error instanceof BranchError)
        throw new LocalConversationError(error.message, error.status);
      throw error;
    }
    messagesCache.delete(threadId);
    if (result.inactiveMessageIds.length > 0) {
      await forgetHistorySummaries(
        database,
        threadId,
        result.inactiveMessageIds,
      );
    }
    const dims = imageDimsFor(database);
    const timestamps = messageTimestampsFor(database);
    const annotated = await timestamps.annotateMessages(
      threadId,
      await dims.annotateMessages(result.messages),
    );
    logger.info(
      JSON.stringify({
        type: "thread-branch-selected",
        threadId,
        messageId,
        messages: annotated.length,
        revision: result.revision,
      }),
    );
    return Response.json({
      ok: true,
      revision: result.revision,
      messages: annotated,
    });
  }
  return undefined;
}

export async function handleThreadFrontendFinishedRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, threadId, operation } = input;
  const { runner } = context;

  if (operation === "frontend-finished" && request.method === "POST") {
    const body = (await request.json()) as { results?: unknown };
    if (!Array.isArray(body.results) || body.results.length > 100)
      throw new LocalConversationError(
        "Frontend tool results are required",
        400,
      );
    const results: Message[] = [];
    for (const value of body.results) {
      const parsed = MessageSchema.safeParse(value);
      if (!parsed.success || parsed.data.role !== "tool")
        throw new LocalConversationError("Invalid frontend tool result", 400);
      results.push(parsed.data);
    }
    return Response.json({
      finished: await runner.finishFrontend(threadId, results),
    });
  }
  return undefined;
}

export async function handleThreadWorkersPostRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation } = input;

  if (operation === "workers" && request.method === "POST") {
    if (!context.getWorkers())
      throw new LocalConversationError(
        "Background workers are not available",
        404,
      );
    const body = (await request.json()) as {
      workerId?: unknown;
      action?: unknown;
      text?: unknown;
    };
    const workerId = typeof body.workerId === "string" ? body.workerId : "";
    if (!workerId) throw new LocalConversationError("Worker is required", 400);
    if (body.action === "cancel")
      await (context.getWorkers() as ThreadRouteWorkers).cancel(
        threadId,
        workerId,
        actorId,
      );
    else if (body.action === "steer") {
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text)
        throw new LocalConversationError("Message text is required", 400);
      await (context.getWorkers() as ThreadRouteWorkers).steer(
        threadId,
        workerId,
        actorId,
        text.slice(0, INBOX_TEXT_LIMIT),
      );
    } else throw new LocalConversationError("Unknown worker action", 400);
    return Response.json({ ok: true });
  }
  return undefined;
}

export async function handleThreadDeleteRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation } = input;
  const { database } = context;

  if (!operation && request.method === "DELETE") {
    const deleteIfPresent = async (
      tx: {
        unsafe: <T = unknown>(sql: string, params?: unknown[]) => Promise<T>;
      },
      table: string,
      statement: string,
      params: unknown[],
    ) => {
      const [row] = await tx.unsafe<{ present: boolean }[]>(
        "SELECT to_regclass($1) IS NOT NULL AS present",
        [`public.${table}`],
      );
      if (row?.present) await tx.unsafe(statement, params);
    };
    const scope = organizationScopeSql({
      hasTable: await hasOrganizationMembersTable(database),
      userParam: "$2",
    });
    // OpenBot #42007 借鉴：穿透删除执行内核副本前，先收集本线程用过的全部 DSH session 引用
    // ——引用必须在删行之前收集，事务一提交 chisabot_runtime_bindings / chisabot_dsh_runs 就没了。
    const cascadeRefs = context.cascadeDeleteThreadSessions
      ? await collectThreadSessionRefs(database.$client, threadId).catch(
          () => [],
        )
      : [];
    const removed = await database.$client.begin(async (tx) => {
      const rows = await tx.unsafe<{ id: string }[]>(
        `SELECT id FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2
         ${scope}
         AND (run_id IS NULL OR lock_expires_at <= now()) FOR UPDATE`,
        [threadId, actorId],
      );
      if (!rows.length) return [];
      // PERF-03: 删线程时把没有 FK 的执行产物一起删干净，避免完整 input/args 永久留在库里。
      await deleteIfPresent(
        tx,
        "chisabot_tool_operations",
        `DELETE FROM chisabot_tool_operations WHERE run_id IN (
           SELECT run_id FROM chisabot_dsh_runs WHERE thread_id = $1
           UNION
           SELECT run_id FROM chisabot_local_runs WHERE thread_id = $1
         )`,
        [threadId],
      );
      await deleteIfPresent(
        tx,
        "chisabot_conversation_commands",
        "DELETE FROM chisabot_conversation_commands WHERE thread_id = $1",
        [threadId],
      );
      await deleteIfPresent(
        tx,
        "chisabot_dsh_runs",
        "DELETE FROM chisabot_dsh_runs WHERE thread_id = $1",
        [threadId],
      );
      await deleteIfPresent(
        tx,
        "chisabot_conversation_interactions",
        "DELETE FROM chisabot_conversation_interactions WHERE thread_id = $1",
        [threadId],
      );
      await deleteIfPresent(
        tx,
        "chisabot_confirm_requests",
        "DELETE FROM chisabot_confirm_requests WHERE thread_id = $1",
        [threadId],
      );
      await deleteIfPresent(
        tx,
        "chisabot_runtime_bindings",
        "DELETE FROM chisabot_runtime_bindings WHERE thread_id = $1",
        [threadId],
      );
      await deleteIfPresent(
        tx,
        "chisabot_thread_truncations",
        "DELETE FROM chisabot_thread_truncations WHERE thread_id = $1",
        [threadId],
      );
      // OpenBot #42176 借鉴：provider session 的数据库副本按 thread_id 全量清理，
      // 覆盖所有 canonical_target（native:dsh / native:builtin / instance:* 各 provider）。
      await deleteThreadCoreSessionCopies(tx, [threadId]);
      await tx.unsafe("DELETE FROM chisabot_local_threads WHERE id = $1", [
        threadId,
      ]);
      return rows;
    });
    if (!removed.length)
      throw new LocalConversationError(
        "Stop the running thread before deleting it",
        409,
      );
    await database.$client.unsafe(
      "DELETE FROM chisabot_thread_inbox_control WHERE thread_id = $1",
      [threadId],
    );
    await database.$client.unsafe(
      "DELETE FROM chisabot_thread_inbox WHERE thread_id = $1",
      [threadId],
    );
    await deleteDirectThreadSearchMessages(database.$client, threadId);
    // 模块 13 M2：挂在这段对话上的例程一起取消，不再到点发到别的对话。
    await cancelSchedulesForDeletedThreads(database.$client, actorId, [
      threadId,
    ]);
    // OpenBot #42007 借鉴：删除必须穿透到执行内核侧副本（DSH Host 的 sessions/<id> 转录）。
    // 库行已删完才做穿透：穿透失败只记日志，遗留目录由 pruneDshSessions 保留期清理兜底，
    // 绝不让下游副本的清理故障反过来阻断用户删除自己的数据。
    if (context.cascadeDeleteThreadSessions && cascadeRefs.length) {
      await context
        .cascadeDeleteThreadSessions({
          threadId,
          ownerUserId: actorId,
          refs: cascadeRefs,
        })
        .catch(() => {});
    }
    return new Response(null, { status: 204 });
  }
  return undefined;
}

export async function handleThreadPatchRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation, row } = input;
  const { database } = context;

  if (
    (!operation && request.method === "PATCH") ||
    (operation === "archive" && request.method === "POST")
  ) {
    const body = (await request.json()) as {
      name?: unknown;
      archived?: unknown;
      agentId?: unknown;
    };
    if (body.agentId !== undefined && body.agentId !== row.agent_id)
      throw new LocalConversationError("Thread not found", 404);
    if (
      body.name !== undefined &&
      typeof body.name !== "string" &&
      body.name !== null
    )
      throw new LocalConversationError("Thread name must be text", 400);
    if (body.archived !== undefined && typeof body.archived !== "boolean")
      throw new LocalConversationError("Archived must be boolean", 400);
    const scope = organizationScopeSql({
      hasTable: await hasOrganizationMembersTable(database),
      userParam: "$2",
    });
    const changed = await database.$client.unsafe<ThreadMetaRow[]>(
      `UPDATE chisabot_local_threads SET name = $3, archived = $4, updated_at = now()
       WHERE id = $1 AND owner_user_id = $2 ${scope}
       RETURNING ${THREAD_META_COLUMNS}`,
      [
        threadId,
        actorId,
        body.name === undefined ? row.name : body.name,
        operation === "archive"
          ? true
          : body.archived === undefined
            ? row.archived
            : body.archived,
      ],
    );
    if (!changed[0]) throw new LocalConversationError("Thread not found", 404);
    return Response.json({ thread: record(changed[0]) });
  }
  return undefined;
}

export async function handleThreadUnlockRoute(
  input: ThreadRouteInput,
  context: ThreadRoutesContext,
): Promise<Response | undefined> {
  const { request, actorId, threadId, operation } = input;
  const { runner, commands } = context;

  /*
   * Track B：客户端看门狗 / 停止在「run 无内存条目但库里仍锁着」时调用。
   * 会 stop 进行中的本进程回合，并释放孤儿锁，避免频道永久 busy。
   */
  if (operation === "unlock" && request.method === "POST") {
    const target = await resolveStopTarget(
      request,
      commands,
      actorId,
      threadId,
    );
    if (!target.ok)
      throw new LocalConversationError(target.error, target.status);
    // runner.stop already handles orphaned leases. A second unlock could release the next run.
    const stopped = await runner.stop({ threadId, runId: target.runId });
    const released = stopped;
    logger.info(
      JSON.stringify({
        type: "conversation-force-unlock",
        thread: threadId,
        stopped: Boolean(stopped),
        released: Boolean(released),
      }),
    );
    return Response.json({
      ok: true,
      stopped: Boolean(stopped),
      released: Boolean(released),
    });
  }
  return undefined;
}

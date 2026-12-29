import { randomUUID } from "node:crypto";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { Hono } from "hono";
import { Observable } from "rxjs";
import {
  connectSnapshotAnchors,
  DEFAULT_CONNECT_MAX_MESSAGES,
} from "../../../shared/connect-snapshot";
import { conversationCommandId } from "../../../shared/conversation-command";
import { ToolOutcomeResolutionSchema } from "../../../shared/conversations";
import { isPlainRecord } from "../../../shared/record-guards";
import type { ActorAgentResolver } from "../agents/agent-resolver";
import { AgentCoreError } from "../agents/core-engine-service";
import { hasPermission } from "../auth/permissions";
import {
  type HeadlessTool,
  HeadlessToolsMiddleware,
} from "../computer/headless-tools";
import type { IdentifyActor } from "../conversation-runtime";
import { localizeMessageForRequest } from "../i18n";
import { logger } from "../lib/logger";
import {
  commandReplayKey,
  createReplaySseResponse,
  parseLastEventId,
  SseReplayHub,
  SseReplayRegistry,
  sseResyncResponse,
} from "../lib/sse";
import type { LocalConversationBackend } from "../local-conversations";
import { publicErrorMessage } from "../public-error";
import {
  createTurnConcurrencyLimiter,
  TurnConcurrencyLimitError,
} from "../rate-limit";
import { getRuntimeQuiesceController } from "../runtime/quiesce";
import { admitCommandWithCorePin } from "./admit-with-core-pin";
import type { ConversationCommandRecord } from "./commands";
import { assertConversationAdmissionOpenAsync } from "./maintenance";
import { getVerifiedConversationContext } from "./request-context";
import { resolveStopTarget } from "./stop-target";
import {
  parseThreadTurnOverride,
  ThreadTurnOverrideError,
  withThreadTurnOverride,
} from "./thread-turn-override";
import type { ToolOperationStore } from "./tool-operations";
/**
 * What a failed conversation may tell the browser or the log: never a raw `error.message`.
 * Delegates to the one shared redaction (public-error.ts).
 */
export function publicConversationError(error: unknown): string {
  return publicErrorMessage(error);
}

/**
 * The only forwarded props a client may set. Everything else (approval level, signed run, bot id,
 * deployment tools, authority, worker/inbox/schedule markers) is server-owned and stripped at
 * admission so a request body cannot raise its own privileges.
 */
const CLIENT_FORWARDED_PROP_KEYS = new Set([
  "panelAuthoring",
  "chisabotRegenerateRevision",
  "chisabotInboxResume",
]);

/** Keep only client-owned forwarded props; server-reserved keys are dropped. */
export function sanitizeClientForwardedProps(
  raw: unknown,
  threadOverride: { reasoningEffort: string } | null,
): Record<string, unknown> | undefined {
  const rawForwarded = isPlainRecord(raw) ? raw : undefined;
  const sanitized: Record<string, unknown> = {};
  for (const key of CLIENT_FORWARDED_PROP_KEYS) {
    if (rawForwarded && Object.hasOwn(rawForwarded, key))
      sanitized[key] = rawForwarded[key];
  }
  if (threadOverride)
    sanitized.chisabotThreadOverride = {
      reasoningEffort: threadOverride.reasoningEffort,
    };
  if (Object.keys(sanitized).length > 0) return sanitized;
  return rawForwarded === undefined ? undefined : {};
}

export type EventStreamReplayOptions = {
  registry: SseReplayRegistry;
  key: string;
  ownerId: string;
  threadId: string;
  lastEventId?: string | null;
};

export type EventStreamOptions = {
  replay?: EventStreamReplayOptions;
};

function requestLastEventId(
  request: Request,
  body?: Record<string, unknown>,
): string | null {
  const header = request.headers.get("last-event-id");
  if (header?.trim()) return header;
  try {
    const url = new URL(request.url, "http://localhost");
    const query = url.searchParams.get("lastEventId");
    if (query?.trim()) return query;
  } catch {
    /* malformed URL: fall through to body */
  }
  const bodyValue = body?.lastEventId;
  if (typeof bodyValue === "string" && bodyValue.trim()) return bodyValue;
  if (
    typeof bodyValue === "number" &&
    Number.isSafeInteger(bodyValue) &&
    bodyValue >= 0
  ) {
    return String(bodyValue);
  }
  return null;
}

/** Subscription lifetime controls delivery only. The runner owns execution and persistence. */
export function eventStream(
  source: Observable<BaseEvent>,
  extraHeaders?: Record<string, string>,
  options?: EventStreamOptions,
): Response {
  let hub: SseReplayHub;
  let lastEventId: number | null = null;
  if (options?.replay) {
    const {
      registry,
      key,
      ownerId,
      threadId,
      lastEventId: rawLastEventId,
    } = options.replay;
    const parsed = parseLastEventId(rawLastEventId);
    if (parsed === "invalid") {
      return sseResyncResponse("invalid_cursor", extraHeaders);
    }
    lastEventId = parsed;
    if (lastEventId === null) {
      hub = registry.getOrCreate({ key, ownerId, threadId, source });
    } else {
      const found = registry.lookup(key, ownerId, threadId);
      if (!found.ok) return sseResyncResponse(found.reason, extraHeaders);
      hub = found.hub;
    }
  } else {
    hub = new SseReplayHub({
      key: `local:${randomUUID()}`,
      ownerId: "",
      threadId: "",
      source,
      retainAfterLastSubscriber: false,
    });
  }
  return createReplaySseResponse({
    hub,
    lastEventId,
    ...(extraHeaders ? { headers: extraHeaders } : {}),
  });
}

/** AG-UI is retained at the wire boundary for Android and registered external agents. */
export function createConversationRoutes(options: {
  backend: LocalConversationBackend;
  resolver: ActorAgentResolver;
  identifyActor: IdentifyActor;
  toolOperations?: ToolOperationStore;
  prepareAgent?: (
    actorId: string,
    agent: import("@ag-ui/client").AbstractAgent,
    input?: import("@ag-ui/client").RunAgentInput,
  ) => Promise<void>;
  prepareAdmissionPin?: (input: {
    actorId: string;
    agentId: string;
    agent: import("@ag-ui/client").AbstractAgent;
    threadId: string;
    runId: string;
  }) => Promise<unknown>;
  commitAdmissionPin?: (
    prepared: unknown,
    tx: {
      unsafe: <T = unknown[]>(sql: string, params?: unknown[]) => Promise<T>;
    },
  ) => Promise<void>;
  overrideAgent?: (
    actorId: string,
    botId: string,
    input: import("@ag-ui/client").RunAgentInput,
  ) => Promise<import("@ag-ui/client").AbstractAgent | null>;
  toolsFor?: (
    actorId: string,
    botId: string,
    input: import("@ag-ui/client").RunAgentInput,
  ) => Promise<readonly HeadlessTool[]>;
  checkQuota?: (actor: { id: string; isAdmin: boolean }) => Promise<void>;
  replayRegistry?: SseReplayRegistry;
}) {
  const routes = new Hono();
  const turnLimiter = createTurnConcurrencyLimiter();
  const { backend, resolver, identifyActor } = options;
  const replayRegistry = options.replayRegistry ?? new SseReplayRegistry();
  const resolveActor = (request: Request) => {
    const verified = getVerifiedConversationContext(request);
    return verified ? Promise.resolve(verified.actor) : identifyActor(request);
  };
  const readJsonBody = async (context: {
    req: { raw: Request; json: () => Promise<unknown> };
  }) => {
    const verified = getVerifiedConversationContext(context.req.raw);
    return verified?.hasParsedBody ? verified.parsedBody : context.req.json();
  };
  /**
   * 把在途命令写回与崩溃恢复相同的持久入口：命令回到 `accepted` 并分配新 runId，
   * 重启后由 `recoverConversations` 的 `commands.pending()` 自动开始一次。
   * 幂等：重复调用只会命中同一条命令，不会产生第二条待执行记录。
   */
  async function requeueInFlightCommand(
    record: ConversationCommandRecord,
  ): Promise<boolean> {
    const current = await backend.commands.get(
      record.owner_user_id,
      record.thread_id,
      record.command_id,
    );
    if (
      !current ||
      !["accepted", "queued", "dispatched"].includes(current.status)
    ) {
      return false;
    }
    await backend.commands.status(record.thread_id, record.run_id, "failed");
    const nextRunId = randomUUID();
    const accepted = await backend.commands.accept(
      record.owner_user_id,
      record.bot_id,
      { ...record.input, runId: nextRunId },
      { runId: nextRunId },
    );
    return accepted.record.status === "accepted";
  }
  async function dispatch(
    record: ConversationCommandRecord,
    agent: AbstractAgent,
    skipHeadlessTools = false,
    onSettled?: () => void,
  ) {
    let settled = false;
    const unregisterRequeue = getRuntimeQuiesceController().registerTurnRequeue(
      record.run_id,
      async () => {
        if (settled) return;
        await requeueInFlightCommand(record);
      },
    );
    const settle = () => {
      if (settled) return;
      settled = true;
      unregisterRequeue();
      onSettled?.();
    };
    const logDispatchError = (error: unknown) => {
      logger.warn(
        JSON.stringify({
          type: "conversation-dispatch-error",
          runId: record.run_id,
          message: publicConversationError(error),
        }),
      );
    };
    const markCommandFailed = async (error: unknown) => {
      logDispatchError(error);
      await backend.commands
        .status(record.thread_id, record.run_id, "failed")
        .catch(() => {});
    };
    try {
      if (options.toolsFor && !skipHeadlessTools)
        agent.use(
          new HeadlessToolsMiddleware(
            [
              ...(await options.toolsFor(
                record.owner_user_id,
                record.bot_id,
                record.input,
              )),
            ],
            { kind: "person" },
          ),
        );
      backend.runner
        .run({ threadId: record.thread_id, agent, input: record.input })
        .subscribe({
          error: (error) => {
            void markCommandFailed(error);
            settle();
          },
          complete: () => settle(),
        });
    } catch (error) {
      await markCommandFailed(error);
      settle();
      throw error;
    }
  }
  async function admit(
    request: Request,
    agentId: string,
    rawInput: import("@ag-ui/client").RunAgentInput,
  ) {
    await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
    const actor = await resolveActor(request);
    const threadOverride = parseThreadTurnOverride(rawInput.forwardedProps);
    await options.checkQuota?.({
      id: actor.id,
      isAdmin: hasPermission(actor, "admin.access"),
    });
    const sanitizedForwardedProps = sanitizeClientForwardedProps(
      rawInput.forwardedProps,
      threadOverride,
    );
    const input: import("@ag-ui/client").RunAgentInput =
      sanitizedForwardedProps !== rawInput.forwardedProps
        ? {
            ...rawInput,
            forwardedProps: sanitizedForwardedProps,
          }
        : rawInput;
    const baseAgent = await withThreadTurnOverride(threadOverride, () =>
      resolver.resolveAgentForActor(actor, agentId, {
        initiator: { kind: "person" },
      }),
    );
    const customAgent = options.overrideAgent
      ? await withThreadTurnOverride(threadOverride, () =>
          options.overrideAgent?.(actor.id, agentId, input),
        )
      : null;
    const agent = customAgent ?? baseAgent;
    const messageId = input.messages.findLast(
      (message) => message.role === "user",
    )?.id;
    const accepted =
      !customAgent &&
      messageId &&
      (options.prepareAgent || options.prepareAdmissionPin)
        ? await backend.commands.get(
            actor.id,
            input.threadId,
            conversationCommandId(messageId, input.forwardedProps),
          )
        : undefined;
    if (options.prepareAgent && !customAgent) {
      // A retry of an accepted command keeps its receipt even if provisioning later changes.
      if (!accepted) await options.prepareAgent(actor.id, agent, input);
    }
    const ensured = getVerifiedConversationContext(request)?.ensuredThread;
    if (
      ensured?.threadId !== input.threadId ||
      ensured.userId !== actor.id ||
      ensured.agentId !== agentId
    ) {
      await backend.client.getOrCreateThread({
        threadId: input.threadId,
        userId: actor.id,
        agentId,
      });
    }
    const releaseTurn = turnLimiter.tryAcquire(actor.id);
    if (!releaseTurn) throw new TurnConcurrencyLimitError();
    let releaseForDispatch: (() => void) | null = releaseTurn;
    try {
      const admission = await admitCommandWithCorePin({
        commands: backend.commands,
        actorId: actor.id,
        agentId,
        agent,
        runInput: input,
        skipCorePin: Boolean(customAgent),
        existingCommand: accepted,
        preparePin: options.prepareAdmissionPin,
        commitPin: options.commitAdmissionPin,
      });
      const { record } = admission;
      if (!admission.alreadyAccepted) {
        // Subscribe independently of the response. Losing the admission HTTP reply cannot cancel it.
        await dispatch(record, agent, Boolean(customAgent), releaseForDispatch);
        releaseForDispatch = null;
      }
      return {
        accepted: true,
        alreadyAccepted: admission.alreadyAccepted,
        commandId: record.command_id,
        runId: record.run_id,
        threadId: record.thread_id,
        status: record.status,
      };
    } finally {
      releaseForDispatch?.();
    }
  }
  routes.post("/api/conversations/:threadId/commands", async (context) => {
    const body = await context.req.json();
    const input = RunAgentInputSchema.parse({
      ...body.input,
      threadId: context.req.param("threadId"),
    });
    if (typeof body.agentId !== "string" || !body.agentId)
      return context.json({ error: "Bot is required." }, 400);
    let receipt: Awaited<ReturnType<typeof admit>>;
    try {
      receipt = await admit(context.req.raw, body.agentId, input);
    } catch (error) {
      if (
        error instanceof AgentCoreError ||
        error instanceof ThreadTurnOverrideError ||
        error instanceof TurnConcurrencyLimitError
      ) {
        if (error instanceof TurnConcurrencyLimitError) {
          context.header("Retry-After", "5");
        }
        return context.json(
          {
            error: localizeMessageForRequest(
              context.req.raw,
              publicConversationError(error),
            ),
            ...(error.code ? { code: error.code } : {}),
          },
          error.status,
        );
      }
      throw error;
    }
    const wantsStream = (context.req.header("accept") ?? "").includes(
      "text/event-stream",
    );
    if (!wantsStream) {
      return context.json(receipt, receipt.alreadyAccepted ? 200 : 202);
    }
    const liveSource = backend.runner.connect({
      threadId: receipt.threadId,
      agentId: body.agentId,
      commandId: receipt.commandId,
    });
    const withAdmission = new Observable<BaseEvent>((subscriber) => {
      let admissionSent = false;
      const emitAdmission = () => {
        if (admissionSent) return;
        admissionSent = true;
        subscriber.next({
          type: "CUSTOM",
          name: "chisabot.admission",
          value: { commandId: receipt.commandId, runId: receipt.runId },
        } as BaseEvent);
      };
      const sub = liveSource.subscribe({
        next: (event) => {
          subscriber.next(event);
          if (event.type === "RUN_STARTED") emitAdmission();
        },
        error: (error) => subscriber.error(error),
        complete: () => {
          emitAdmission();
          subscriber.complete();
        },
      });
      return () => sub.unsubscribe();
    });
    const actor = await resolveActor(context.req.raw);
    return eventStream(
      withAdmission,
      {
        "x-chisabot-command-id": receipt.commandId,
        "x-chisabot-run-id": receipt.runId,
      },
      {
        replay: {
          registry: replayRegistry,
          key: commandReplayKey(actor.id, receipt.threadId, receipt.commandId),
          ownerId: actor.id,
          threadId: receipt.threadId,
          lastEventId: requestLastEventId(
            context.req.raw,
            isPlainRecord(body) ? body : undefined,
          ),
        },
      },
    );
  });
  routes.get("/api/conversations/:threadId/operations", async (context) => {
    const actor = await resolveActor(context.req.raw);
    const threadId = context.req.param("threadId");
    return context.json({
      operations: options.toolOperations
        ? await options.toolOperations.listUnknown(actor.id, threadId)
        : [],
    });
  });
  routes.post(
    "/api/conversations/:threadId/operations/:operationId/resolve",
    async (context) => {
      const actor = await resolveActor(context.req.raw);
      const threadId = context.req.param("threadId");
      const thread = await backend.client.getThread({
        threadId,
        userId: actor.id,
      });
      if (!options.toolOperations)
        return context.json({ error: "当前执行内核没有待核对操作。" }, 409);
      const parsed = ToolOutcomeResolutionSchema.safeParse(
        await context.req.json(),
      );
      if (!parsed.success)
        return context.json(
          { error: parsed.error.issues[0]?.message ?? "核对结果不完整。" },
          400,
        );
      const agent = parsed.data.continue
        ? await resolver.resolveAgentForActor(actor, thread.agentId, {
            initiator: { kind: "person" },
          })
        : undefined;
      let continuationRunId: string | undefined;
      let preparedContinuationPin: unknown;
      if (agent) {
        await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
        await options.checkQuota?.({
          id: actor.id,
          isAdmin: hasPermission(actor, "admin.access"),
        });
        await options.prepareAgent?.(actor.id, agent);
        if (options.prepareAdmissionPin && options.commitAdmissionPin) {
          continuationRunId = randomUUID();
          try {
            preparedContinuationPin = await options.prepareAdmissionPin({
              actorId: actor.id,
              agentId: thread.agentId,
              agent,
              threadId,
              runId: continuationRunId,
            });
          } catch (error) {
            if (error instanceof AgentCoreError) {
              return context.json(
                {
                  error: localizeMessageForRequest(
                    context.req.raw,
                    error.message,
                  ),
                  ...(error.code ? { code: error.code } : {}),
                },
                error.status,
              );
            }
            throw error;
          }
        }
      }
      let releaseTurn: (() => void) | null = null;
      if (agent) {
        releaseTurn = turnLimiter.tryAcquire(actor.id);
        if (!releaseTurn) {
          context.header("Retry-After", "5");
          return context.json(
            {
              error: "并发回合数已达上限，请等待当前回答完成。",
              code: "turn_concurrency_limit",
            },
            429,
          );
        }
      }
      try {
        const commitPin = options.commitAdmissionPin;
        const { record, alreadyAccepted } =
          await options.toolOperations.resolveOutcome(
            actor.id,
            threadId,
            context.req.param("operationId"),
            parsed.data,
            continuationRunId
              ? {
                  runId: continuationRunId,
                  ...(preparedContinuationPin && commitPin
                    ? {
                        onAcceptedInTx: async (_rec, tx) => {
                          await commitPin(preparedContinuationPin, tx);
                        },
                      }
                    : {}),
                }
              : undefined,
          );
        if (record && agent && !alreadyAccepted) {
          await dispatch(record, agent, false, releaseTurn ?? undefined).catch(
            () => {},
          );
          releaseTurn = null;
        }
        return context.json({
          resolved: true,
          continued: Boolean(record),
          ...(record
            ? { commandId: record.command_id, runId: record.run_id }
            : {}),
        });
      } finally {
        releaseTurn?.();
      }
    },
  );
  routes.get(
    "/api/conversations/:threadId/commands/:commandId",
    async (context) => {
      const actor = await resolveActor(context.req.raw);
      const record = await backend.commands.get(
        actor.id,
        context.req.param("threadId"),
        context.req.param("commandId"),
      );
      return record
        ? context.json({
            accepted: true,
            commandId: record.command_id,
            runId: record.run_id,
            status: record.status,
          })
        : context.json({ error: "Command not found." }, 404);
    },
  );
  routes.post("/api/conversations/:threadId/events", async (context) => {
    const actor = await resolveActor(context.req.raw);
    const body = await context.req.json();
    const threadId = context.req.param("threadId");
    const record = await backend.commands.get(
      actor.id,
      threadId,
      String(body.commandId ?? ""),
    );
    if (!record) return context.json({ error: "Command not found." }, 404);
    return eventStream(
      backend.runner.connect({
        threadId,
        agentId: record.bot_id,
        commandId: record.command_id,
      }),
      undefined,
      {
        replay: {
          registry: replayRegistry,
          key: commandReplayKey(actor.id, threadId, record.command_id),
          ownerId: actor.id,
          threadId,
          lastEventId: requestLastEventId(
            context.req.raw,
            isPlainRecord(body) ? body : undefined,
          ),
        },
      },
    );
  });
  routes.onError((error, context) => {
    const status =
      "status" in error && typeof error.status === "number"
        ? error.status
        : 500;
    const code =
      "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    return context.json(
      {
        error: localizeMessageForRequest(
          context.req.raw,
          publicConversationError(error),
        ),
        ...(code ? { code } : {}),
      },
      status as 400,
    );
  });
  routes.get("/api/conversations/info", async (context) => {
    const actor = await resolveActor(context.req.raw);
    const agents = await resolver.resolveAgentsForActor(actor);
    return context.json({
      version: "chisabot-1",
      mode: "sse",
      telemetryDisabled: true,
      agents: Object.fromEntries(
        Object.entries(agents).map(([id, agent]) => [
          id,
          { name: id, description: agent.description },
        ]),
      ),
    });
  });
  routes.post("/api/conversations/agent/:agentId/run", async (context) => {
    const rawBody = await readJsonBody(context);
    const input = RunAgentInputSchema.parse(rawBody);
    const agentId = context.req.param("agentId");
    let receipt: Awaited<ReturnType<typeof admit>>;
    try {
      receipt = await admit(context.req.raw, agentId, input);
    } catch (error) {
      if (
        error instanceof AgentCoreError ||
        error instanceof ThreadTurnOverrideError
      ) {
        return context.json(
          {
            error: localizeMessageForRequest(
              context.req.raw,
              publicConversationError(error),
            ),
            ...(error.code ? { code: error.code } : {}),
          },
          error.status,
        );
      }
      throw error;
    }
    const actor = await resolveActor(context.req.raw);
    return eventStream(
      new Observable<BaseEvent>((observer) => {
        const subscription = backend.runner
          .connect({
            threadId: input.threadId,
            agentId,
            commandId: receipt.commandId,
          })
          .subscribe({
            next: (event) => {
              observer.next(event);
              if (event.type === "RUN_STARTED")
                observer.next({
                  type: "CUSTOM",
                  name: "chisabot.admission",
                  value: receipt,
                } as BaseEvent);
            },
            error: (error) => observer.error(error),
            complete: () => observer.complete(),
          });
        return () => subscription.unsubscribe();
      }),
      undefined,
      {
        replay: {
          registry: replayRegistry,
          key: commandReplayKey(actor.id, input.threadId, receipt.commandId),
          ownerId: actor.id,
          threadId: input.threadId,
          lastEventId: requestLastEventId(
            context.req.raw,
            isPlainRecord(rawBody) ? rawBody : undefined,
          ),
        },
      },
    );
  });
  routes.post("/api/conversations/agent/:agentId/connect", async (context) => {
    const actor = await resolveActor(context.req.raw);
    const rawBody = await readJsonBody(context);
    const { threadId, snapshotAfter, snapshotLimit } = (rawBody ?? {}) as {
      threadId?: unknown;
      snapshotAfter?: unknown;
      snapshotLimit?: unknown;
    };
    if (typeof threadId !== "string" || !threadId || threadId.length > 512)
      return context.json({ error: "Thread is required." }, 400);
    const lastEventId = requestLastEventId(
      context.req.raw,
      isPlainRecord(rawBody) ? rawBody : undefined,
    );
    if (lastEventId !== null) {
      const parsed = parseLastEventId(lastEventId);
      return sseResyncResponse(
        parsed === "invalid" ? "invalid_cursor" : "not_found",
      );
    }
    const agentId = context.req.param("agentId");
    const ensured = getVerifiedConversationContext(
      context.req.raw,
    )?.ensuredThread;
    if (
      ensured?.threadId !== threadId ||
      ensured.userId !== actor.id ||
      ensured.agentId !== agentId
    ) {
      await backend.client.getOrCreateThread({
        threadId,
        userId: actor.id,
        agentId,
      });
    }
    const anchors = connectSnapshotAnchors(snapshotAfter);
    const limit =
      typeof snapshotLimit === "number" &&
      Number.isSafeInteger(snapshotLimit) &&
      snapshotLimit > 0
        ? Math.min(snapshotLimit, DEFAULT_CONNECT_MAX_MESSAGES)
        : undefined;
    return eventStream(
      backend.runner.connect({
        threadId,
        agentId,
        ...(anchors ? { snapshotAfter: anchors } : {}),
        ...(limit ? { snapshotLimit: limit } : {}),
      }),
    );
  });
  routes.post(
    "/api/conversations/agent/:agentId/stop/:threadId",
    async (context) => {
      const actor = await resolveActor(context.req.raw);
      const threadId = context.req.param("threadId");
      const agentId = context.req.param("agentId");
      const verifiedStop = getVerifiedConversationContext(
        context.req.raw,
      )?.verifiedStopThread;
      if (
        verifiedStop?.threadId !== threadId ||
        verifiedStop.userId !== actor.id ||
        verifiedStop.agentId !== agentId
      ) {
        const thread = await backend.client.getThread({
          threadId,
          userId: actor.id,
        });
        if (thread.agentId !== agentId)
          return context.json({ error: "Thread not found." }, 404);
      }
      const target = await resolveStopTarget(
        context.req.raw,
        backend.commands,
        actor.id,
        threadId,
      );
      if (!target.ok)
        return context.json({ error: target.error }, target.status);
      return context.json({
        stopped: await backend.runner.stop({
          threadId,
          runId: target.runId,
        }),
      });
    },
  );
  return routes;
}

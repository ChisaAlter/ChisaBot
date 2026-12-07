import { randomUUID } from "node:crypto";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { Hono } from "hono";
import { Observable, type Subscription } from "rxjs";
import {
  connectSnapshotAnchors,
  DEFAULT_CONNECT_MAX_MESSAGES,
} from "../../../shared/connect-snapshot";
import { ToolOutcomeResolutionSchema } from "../../../shared/conversations";
import type { ActorAgentResolver } from "../agents/agent-resolver";
import { AgentCoreError } from "../agents/core-engine-service";
import {
  type HeadlessTool,
  HeadlessToolsMiddleware,
} from "../computer/headless-tools";
import type { IdentifyActor } from "../conversation-runtime";
import type { LocalConversationBackend } from "../local-conversations";
import { publicErrorMessage } from "../public-error";
import type { ConversationCommandRecord } from "./commands";
import { assertConversationAdmissionOpenAsync } from "./maintenance";
import { getVerifiedConversationContext } from "./request-context";
import type { ToolOperationStore } from "./tool-operations";
import { sanitizeWireEvent } from "./wire-events";

/**
 * What a failed conversation may tell the browser or the log: never a raw `error.message`.
 * Delegates to the one shared redaction (public-error.ts).
 */
export function publicConversationError(error: unknown): string {
  return publicErrorMessage(error);
}

/** Subscription lifetime controls delivery only. The runner owns execution and persistence. */
function sseDeltaKey(event: BaseEvent): string | null {
  const fields = event as BaseEvent & {
    messageId?: string;
    toolCallId?: string;
    delta?: string;
  };
  if (typeof fields.delta !== "string") return null;
  if (event.type === "TEXT_MESSAGE_CONTENT") {
    return `text:${fields.messageId ?? ""}`;
  }
  if (event.type === "REASONING_MESSAGE_CONTENT") {
    return `reasoning:${fields.messageId ?? ""}`;
  }
  if (event.type === "TOOL_CALL_ARGS") {
    return `tool:${fields.toolCallId ?? ""}`;
  }
  return null;
}

export function eventStream(
  source: Observable<BaseEvent>,
  extraHeaders?: Record<string, string>,
) {
  const encoder = new TextEncoder();
  let subscription: Subscription | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  const coalescedDeltas = new Map<string, BaseEvent & { delta: string }>();

  const flushCoalesced = (ignoreBackpressure = false) => {
    if (closed || !streamController || coalescedDeltas.size === 0) return;
    for (const [key, event] of coalescedDeltas) {
      if (
        !ignoreBackpressure &&
        streamController.desiredSize !== null &&
        streamController.desiredSize <= 0
      ) {
        break;
      }
      coalescedDeltas.delete(key);
      streamController.enqueue(
        encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
      );
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      const close = () => {
        if (closed) return;
        flushCoalesced(true);
        closed = true;
        clearInterval(heartbeat);
        controller.close();
      };
      heartbeat = setInterval(() => {
        if (closed) return;
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          return;
        }
        controller.enqueue(encoder.encode(": keepalive\n\n"));
      }, 15_000);
      subscription = source.subscribe({
        next: (event) => {
          if (closed) return;
          const pressured =
            controller.desiredSize !== null && controller.desiredSize <= 0;
          const deltaKey = sseDeltaKey(event);
          if (pressured && deltaKey !== null) {
            const deltaText = (event as BaseEvent & { delta: string }).delta;
            const existing = coalescedDeltas.get(deltaKey);
            if (existing) {
              existing.delta += deltaText;
            } else {
              coalescedDeltas.set(deltaKey, {
                ...(event as BaseEvent & { delta: string }),
              });
            }
            return;
          }
          flushCoalesced(true);
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify(sanitizeWireEvent(event))}\n\n`,
            ),
          );
        },
        error: (error) => {
          if (!closed) {
            flushCoalesced(true);
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: "RUN_ERROR", code: "CONVERSATION_FAILED", message: publicConversationError(error) })}\n\n`,
              ),
            );
          }
          close();
        },
        complete: close,
      });
    },
    pull() {
      flushCoalesced(false);
    },
    cancel() {
      closed = true;
      coalescedDeltas.clear();
      clearInterval(heartbeat);
      subscription?.unsubscribe();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      ...extraHeaders,
    },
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
    tx: { unsafe: <T = unknown[]>(sql: string, params?: unknown[]) => Promise<T> },
  ) => Promise<void>;
  pinOnAdmission?: (input: {
    actorId: string;
    agentId: string;
    agent: import("@ag-ui/client").AbstractAgent;
    runInput: import("@ag-ui/client").RunAgentInput;
  }) => Promise<void>;
  cancelUnacceptedPin?: (runId: string) => Promise<void>;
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
}) {
  const routes = new Hono();
  const { backend, resolver, identifyActor } = options;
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
  async function dispatch(
    record: ConversationCommandRecord,
    agent: AbstractAgent,
    skipHeadlessTools = false,
  ) {
    const logDispatchError = (error: unknown) => {
      console.warn(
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
          },
        });
    } catch (error) {
      logDispatchError(error);
    }
  }
  async function admit(
    request: Request,
    agentId: string,
    input: import("@ag-ui/client").RunAgentInput,
  ) {
    await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
    const actor = await resolveActor(request);
    await options.checkQuota?.({
      id: actor.id,
      isAdmin: actor.role === "admin",
    });
    const baseAgent = await resolver.resolveAgentForActor(actor, agentId, {
      initiator: { kind: "person" },
    });
    const customAgent = options.overrideAgent
      ? await options.overrideAgent(actor.id, agentId, input)
      : null;
    const agent = customAgent ?? baseAgent;
    const messageId = input.messages.findLast(
      (message) => message.role === "user",
    )?.id;
    const accepted =
      !customAgent &&
      messageId &&
      (options.prepareAgent ||
        options.prepareAdmissionPin ||
        options.pinOnAdmission)
        ? await backend.commands.get(actor.id, input.threadId, messageId)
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
    // 入队即固定执行核心：先在事务外以服务端唯一 runId 预解析核心目标与快照，
    // 再于 commands.accept() 同一数据库事务内与命令记录原子落库，杜绝 runId 错位或无绑定命令。
    let admission: Awaited<ReturnType<typeof backend.commands.accept>>;
    if (
      !customAgent &&
      !accepted &&
      options.prepareAdmissionPin &&
      options.commitAdmissionPin
    ) {
      const serverRunId = randomUUID();
      const preparedPin = await options.prepareAdmissionPin({
        actorId: actor.id,
        agentId,
        agent,
        threadId: input.threadId,
        runId: serverRunId,
      });
      const commitPin = options.commitAdmissionPin;
      admission = await backend.commands.accept(
        actor.id,
        agentId,
        input,
        preparedPin
          ? {
              runId: serverRunId,
              onAcceptedInTx: async (_record, tx) => {
                await commitPin(preparedPin, tx);
              },
            }
          : { runId: serverRunId },
      );
    } else if (!customAgent && !accepted && options.pinOnAdmission) {
      const serverRunId = randomUUID();
      const pinnedInput = { ...input, runId: serverRunId };
      await options.pinOnAdmission({
        actorId: actor.id,
        agentId,
        agent,
        runInput: pinnedInput,
      });
      admission = await backend.commands.accept(actor.id, agentId, input, {
        runId: serverRunId,
      });
      if (admission.alreadyAccepted && admission.record.run_id !== serverRunId) {
        await options.cancelUnacceptedPin?.(serverRunId).catch(() => {});
      }
    } else {
      admission = await backend.commands.accept(actor.id, agentId, input);
    }
    const { record } = admission;
    if (!admission.alreadyAccepted) {
      // Subscribe independently of the response. Losing the admission HTTP reply cannot cancel it.
      await dispatch(record, agent, Boolean(customAgent));
    }
    return {
      accepted: true,
      alreadyAccepted: admission.alreadyAccepted,
      commandId: record.command_id,
      runId: record.run_id,
      threadId: record.thread_id,
      status: record.status,
    };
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
      if (error instanceof AgentCoreError) {
        return context.json(
          {
            error: error.message,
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
    return eventStream(withAdmission, {
      "x-chisabot-command-id": receipt.commandId,
      "x-chisabot-run-id": receipt.runId,
    });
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
          isAdmin: actor.role === "admin",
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
                  error: error.message,
                  ...(error.code ? { code: error.code } : {}),
                },
                error.status,
              );
            }
            throw error;
          }
        }
      }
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
        await dispatch(record, agent);
      }
      return context.json({
        resolved: true,
        continued: Boolean(record),
        ...(record
          ? { commandId: record.command_id, runId: record.run_id }
          : {}),
      });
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
        error: publicConversationError(error),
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
    const input = RunAgentInputSchema.parse(await readJsonBody(context));
    const agentId = context.req.param("agentId");
    let receipt: Awaited<ReturnType<typeof admit>>;
    try {
      receipt = await admit(context.req.raw, agentId, input);
    } catch (error) {
      if (error instanceof AgentCoreError) {
        return context.json(
          {
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
          },
          error.status,
        );
      }
      throw error;
    }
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
    );
  });
  routes.post("/api/conversations/agent/:agentId/connect", async (context) => {
    const actor = await resolveActor(context.req.raw);
    const { threadId, snapshotAfter, snapshotLimit } = (await readJsonBody(
      context,
    )) as {
      threadId?: unknown;
      snapshotAfter?: unknown;
      snapshotLimit?: unknown;
    };
    if (typeof threadId !== "string" || !threadId || threadId.length > 512)
      return context.json({ error: "Thread is required." }, 400);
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
      const body = await context.req.json().catch(() => ({}));
      return context.json({
        stopped: await backend.runner.stop({
          threadId,
          ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
        }),
      });
    },
  );
  return routes;
}

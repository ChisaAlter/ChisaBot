import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Message, RunAgentInput } from "@ag-ui/client";
import { Hono } from "hono";
import { z } from "zod";
import type { DshHostClient } from "../../../runtime/dsh/src/client.mjs";
import type { RuntimeToolIdentity } from "../../../shared/conversations";
import type { ActiveToolSummary } from "../../../shared/interaction-protocol";
import {
  authorityForInitiator,
  authorityFromForwardedProps,
} from "../../../shared/provenance";
import { withToolFailureRecovery } from "../agents/tool-failure-recovery";
import {
  approvalLevelFromForwardedProps,
  approvalLevelSourceFromForwardedProps,
} from "../approvals/level";
import {
  type ApprovalContinuation,
  ApprovalRefusedError,
  withApprovalContext,
} from "../approvals/types";
import type { AuditInitiator } from "../audit";
import {
  ElementNotFoundError,
  NavigationRefusedError,
  StaleSnapshotError,
  WorkspaceNotFoundError,
  WorkspaceRefusedError,
  WorkspaceRequestError,
  WorkspaceTooLargeError,
} from "../computer/client";
import { clearRunBudget } from "../computer/command-budget";
import { ActionRefusedError } from "../computer/gateway";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import {
  withConfirmActor,
  withConfirmToolCall,
  withConfirmTurn,
  withDurableConfirmation,
  withToolAbort,
} from "../confirmations/context";
import type { Database } from "../db/client";
import { PluginRefusedError } from "../plugins/store";
import type { GrantedTool } from "../plugins/tools";
import { publicErrorMessage } from "../public-error";
import type {
  BackgroundToolResultDelivery,
  SteerSession,
} from "../thread-inbox";
import {
  createTurnOriginContext,
  findOriginMessageForToolCall,
  type TurnOriginContext,
  withTurnOriginContext,
} from "../workers/origin-context";
import {
  assertConversationAdmissionOpenAsync,
  ConversationMaintenanceError,
} from "./maintenance";
import type { TriageExecutionPhase } from "./mid-turn-triage";
import type { DshRunJournal } from "./run-journal";
import type { RuntimeResourceLockRegistry } from "./runtime-resource-locks";
import { type ToolImagePart, withToolImageCollector } from "./tool-images";
import type {
  ToolOperationResult,
  ToolOperationStore,
} from "./tool-operations";

const Call = z.object({
  binding: z.object({
    sessionId: z.string(),
    runId: z.string(),
    threadId: z.string(),
    botId: z.string(),
    actorId: z.string(),
    revision: z.number().int(),
    generation: z.string(),
  }),
  callId: z.string().min(1),
  name: z.string().min(1),
  args: z.unknown(),
  turn: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  throughSeq: z.number().int().nonnegative(),
});

function extractOriginMetadata(
  forwardedProps: unknown,
): Record<string, unknown> {
  if (
    !forwardedProps ||
    typeof forwardedProps !== "object" ||
    Array.isArray(forwardedProps)
  ) {
    return {};
  }
  const props = forwardedProps as Record<string, unknown>;
  const worker =
    props.chisabotWorker &&
    typeof props.chisabotWorker === "object" &&
    !Array.isArray(props.chisabotWorker)
      ? (props.chisabotWorker as Record<string, unknown>)
      : undefined;
  const originTaskId =
    typeof props.originTaskId === "string"
      ? props.originTaskId
      : typeof worker?.workerId === "string"
        ? worker.workerId
        : typeof worker?.id === "string"
          ? worker.id
          : undefined;
  const originTaskTitle =
    typeof props.originTaskTitle === "string"
      ? props.originTaskTitle
      : typeof worker?.title === "string"
        ? worker.title
        : undefined;
  const originMessageId =
    typeof props.replyToMessageId === "string"
      ? props.replyToMessageId
      : typeof props.originMessageId === "string"
        ? props.originMessageId
        : typeof worker?.originMessageId === "string"
          ? worker.originMessageId
          : undefined;
  const originMessageExcerpt =
    typeof props.replyToExcerpt === "string"
      ? props.replyToExcerpt
      : typeof props.originMessageExcerpt === "string"
        ? props.originMessageExcerpt
        : typeof worker?.originMessageExcerpt === "string"
          ? worker.originMessageExcerpt
          : undefined;
  return {
    ...(originTaskId ? { originTaskId } : {}),
    ...(originTaskTitle ? { originTaskTitle } : {}),
    ...(originMessageId
      ? { originMessageId, replyToMessageId: originMessageId }
      : {}),
    ...(originMessageExcerpt
      ? { originMessageExcerpt, replyToExcerpt: originMessageExcerpt }
      : {}),
  };
}

function unknownEffect(
  operationId: string,
  continuation: ApprovalContinuation,
): HeadlessToolSuspension {
  const message =
    "这一步可能已经执行，但结果尚待核对。执行已暂停，请先核对实际结果，再决定下一步。";
  return new HeadlessToolSuspension(message, {
    kind: "operation_unknown",
    requestId: operationId,
    message,
    continuation,
    ...extractOriginMetadata(continuation.forwardedProps),
  });
}

export const STEER_TOOL_GRACE_MS = 2_500;
const BACKGROUND_PROMOTED_NOTICE =
  "该只读查询仍在后台继续执行（未中止），请先响应用户刚刚插入的新指令；后台完成后真实结果会自动回传到收件箱并注入对话，请勿编造其结果。";
const SKIPPED_FOR_NEW_MESSAGE_CODE = "skipped_for_new_message";
const YIELDED_TO_STEER_NOTICE =
  "检测到用户新插话，等待已立即让步中断（skipped_for_new_message），请优先响应新消息。";
const YIELD_TO_STEER_TOOL_NAMES = new Set([
  "wait",
  "sleep",
  "wait_seconds",
  "computer_wait",
  "device_wait",
]);

export type DshToolExecuteResult = ToolOperationResult & {
  images?: ToolImagePart[];
  backgroundPromoted?: boolean;
  skippedForNewMessage?: boolean;
  adoptedByWorkerId?: string;
  adoptedOperationId?: string;
  status?: string;
};

export type AdoptedWriteOutcome =
  | {
      readonly status: "completed";
      readonly content: string;
      readonly images?: ToolImagePart[];
    }
  | {
      readonly status: "failed";
      readonly content: string;
      readonly error: string;
    }
  | {
      readonly status: "outcome_unknown";
      readonly content: string;
      readonly error?: string;
    };

export type InFlightWriteOpRegistration = {
  readonly operationId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly resourceKey?: string | null;
  readonly promise: Promise<AdoptedWriteOutcome>;
  readonly onAdopt?: (input: {
    workerId: string;
    workerThreadId: string;
    workerSignal?: AbortSignal;
  }) => void;
};

export type AdoptInFlightWriteOpResult = {
  readonly adopted: boolean;
  readonly operationId: string;
  readonly toolName?: string;
  readonly resourceKey?: string | null;
};

export type AdoptRunInFlightOpsResult = {
  readonly mode: "live_write_adopt" | "snapshot_handoff";
  readonly adoptedToolOperationId: string | null;
  readonly adoptedToolOperationIds: string[];
};

const MAX_SETTLED_ADOPTED_CACHE = 200;

export function isPromotableReadTool(
  tool: Pick<GrantedTool, "effect" | "prepareConfirm">,
): boolean {
  return tool.effect === "read" && !tool.prepareConfirm;
}

export function isYieldToSteerTool(
  tool: Pick<GrantedTool, "name" | "prepareConfirm"> & {
    yieldsToSteer?: boolean;
  },
): boolean {
  if (tool.prepareConfirm) return false;
  if (tool.yieldsToSteer === true) return true;
  return YIELD_TO_STEER_TOOL_NAMES.has(tool.name.trim().toLowerCase());
}

/**
 * Typed validation / refusal / target-not-found errors thrown before any external mutation occurs.
 * Settling these as `"failed"` lets the model self-correct instead of triggering a false
 * `outcome_unknown` reconciliation interrupt.
 */
export function isPreEffectFailure(error: unknown): boolean {
  return (
    error instanceof ApprovalRefusedError ||
    error instanceof PluginRefusedError ||
    error instanceof ActionRefusedError ||
    error instanceof StaleSnapshotError ||
    error instanceof ElementNotFoundError ||
    error instanceof NavigationRefusedError ||
    error instanceof WorkspaceRefusedError ||
    error instanceof WorkspaceRequestError ||
    error instanceof WorkspaceNotFoundError ||
    error instanceof WorkspaceTooLargeError ||
    error instanceof z.ZodError
  );
}

export type DshToolRegistration = {
  bindingId: string;
  identity: RuntimeToolIdentity;
  input: RunAgentInput;
  tools: readonly GrantedTool[];
  signal: AbortSignal;
  initiator?: AuditInitiator;
  supportsImages?: boolean;
  describeImage?: (part: ToolImagePart) => Promise<string | null>;
  steering?: SteerSession;
  /** 绑定到 gateway 注册会话的源消息目录，穿透 HTTP /steer 与 /execute 边界共享同一份短号映射。 */
  originContext?: TurnOriginContext;
  onBackgroundCompleted?: (
    delivery: BackgroundToolResultDelivery,
  ) => Promise<void> | void;
  prepareSteering?: (messages: Message[]) => Promise<{
    messages: {
      id: string;
      content: Parameters<DshHostClient["prompt"]>[0]["content"];
    }[];
    instructions: string[];
  }>;
  continuationMessages: (throughSeq: number) => Promise<Message[]>;
  modelProxy?: (body: unknown, signal: AbortSignal) => Promise<Response>;
};

/** Only the authenticated runtime owning this run can spend its captured executor set. */
export function createDshToolGateway(
  operations: ToolOperationStore,
  journal?: DshRunJournal,
  options: {
    steerGraceMs?: number;
    database?: Database;
    resourceLocks?: RuntimeResourceLockRegistry;
    persistAdoptedWorker?: (
      operationId: string,
      workerId: string,
    ) => Promise<void>;
  } = {},
) {
  const steerGraceMs = Math.max(0, options.steerGraceMs ?? STEER_TOOL_GRACE_MS);
  const runs = new Map<string, DshToolRegistration>();
  const live = new Map<
    string,
    {
      call: string;
      toolName: string;
      startedAtMs: number;
      runId: string;
      threadId: string;
      effect: "read" | "write" | "yield";
      promoted?: boolean;
      adoptedByWorkerId?: string;
      waitingApproval?: boolean;
      result: Promise<DshToolExecuteResult>;
    }
  >();
  type InternalInFlightWriteOp = InFlightWriteOpRegistration & {
    adoptedByWorkerId?: string;
    settled?: AdoptedWriteOutcome;
  };
  const inFlightWriteOps = new Map<string, InternalInFlightWriteOp>();
  const settledAdoptedWriteOps = new Map<string, AdoptedWriteOutcome>();
  const cacheSettledAdoptedOutcome = (
    operationId: string,
    outcome: AdoptedWriteOutcome,
  ) => {
    settledAdoptedWriteOps.delete(operationId);
    settledAdoptedWriteOps.set(operationId, outcome);
    while (settledAdoptedWriteOps.size > MAX_SETTLED_ADOPTED_CACHE) {
      const oldest = settledAdoptedWriteOps.keys().next().value;
      if (!oldest) break;
      settledAdoptedWriteOps.delete(oldest);
    }
  };
  const persistAdoptedByWorker = async (
    operationId: string,
    workerId: string,
  ): Promise<void> => {
    if (options.persistAdoptedWorker) {
      await options.persistAdoptedWorker(operationId, workerId);
      return;
    }
    if (!options.database) return;
    await options.database.$client.unsafe(
      "UPDATE chisabot_tool_operations SET adopted_by_worker_id = $2, updated_at = now() WHERE id = $1 AND status = 'dispatching'",
      [operationId, workerId],
    );
  };
  const registerInFlightWriteOp = (
    registration: InFlightWriteOpRegistration,
  ): (() => void) => {
    const entry: InternalInFlightWriteOp = { ...registration };
    inFlightWriteOps.set(registration.operationId, entry);
    void registration.promise
      .then((outcome) => {
        entry.settled = outcome;
        if (entry.adoptedByWorkerId) {
          cacheSettledAdoptedOutcome(registration.operationId, outcome);
        }
      })
      .catch((error) => {
        const message = publicErrorMessage(error, "工具执行结果尚待核对。");
        const unknown: AdoptedWriteOutcome = {
          status: "outcome_unknown",
          content: "The tool outcome must be checked before retrying.",
          error: message,
        };
        entry.settled = unknown;
        if (entry.adoptedByWorkerId) {
          cacheSettledAdoptedOutcome(registration.operationId, unknown);
        }
      })
      .finally(() => {
        if (inFlightWriteOps.get(registration.operationId) === entry) {
          inFlightWriteOps.delete(registration.operationId);
        }
      });
    return () => {
      if (inFlightWriteOps.get(registration.operationId) === entry) {
        inFlightWriteOps.delete(registration.operationId);
      }
    };
  };
  const adoptInFlightWriteOp = async (
    operationId: string,
    workerId: string,
    adoptOptions?: {
      workerSignal?: AbortSignal;
      workerThreadId?: string;
      resourceKey?: string | null;
    },
  ): Promise<AdoptInFlightWriteOpResult> => {
    const entry = inFlightWriteOps.get(operationId);
    if (!entry) {
      const cached = settledAdoptedWriteOps.get(operationId);
      if (cached) {
        return { adopted: true, operationId };
      }
      return { adopted: false, operationId };
    }
    if (entry.adoptedByWorkerId && entry.adoptedByWorkerId !== workerId) {
      return {
        adopted: false,
        operationId,
        toolName: entry.toolName,
        resourceKey: entry.resourceKey ?? null,
      };
    }
    const workerThreadId =
      adoptOptions?.workerThreadId?.trim() || `worker-${workerId}`;
    const resourceKey = adoptOptions?.resourceKey ?? entry.resourceKey ?? null;
    await persistAdoptedByWorker(operationId, workerId);
    entry.adoptedByWorkerId = workerId;
    if (options.resourceLocks && resourceKey) {
      options.resourceLocks.transferOwner(resourceKey, entry.runId, {
        ownerKind: "worker",
        ownerId: workerId,
        threadId: workerThreadId,
      });
    }
    if (entry.settled) {
      cacheSettledAdoptedOutcome(operationId, entry.settled);
    }
    entry.onAdopt?.({
      workerId,
      workerThreadId,
      ...(adoptOptions?.workerSignal
        ? { workerSignal: adoptOptions.workerSignal }
        : {}),
    });
    return {
      adopted: true,
      operationId,
      toolName: entry.toolName,
      resourceKey,
    };
  };
  const awaitAdoptedWriteOp = async (
    operationId: string,
    waitOptions?: { signal?: AbortSignal },
  ): Promise<AdoptedWriteOutcome | null> => {
    const cached = settledAdoptedWriteOps.get(operationId);
    if (cached) {
      return cached;
    }
    const entry = inFlightWriteOps.get(operationId);
    if (!entry) return null;
    if (entry.settled) return entry.settled;
    const signal = waitOptions?.signal;
    if (!signal) {
      return entry.promise;
    }
    if (signal.aborted) {
      throw signal.reason ?? new Error("Aborted while awaiting adopted write.");
    }
    return new Promise<AdoptedWriteOutcome>((resolve, reject) => {
      const onAbort = () => {
        reject(
          signal.reason ?? new Error("Aborted while awaiting adopted write."),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void entry.promise.then(
        (outcome) => {
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };
  const adoptRunInFlightOps = async (
    runId: string,
    workerId: string,
    adoptOptions?: {
      workerSignal?: AbortSignal;
      workerThreadId?: string;
    },
  ): Promise<AdoptRunInFlightOpsResult> => {
    const adoptedOperationIds: string[] = [];
    const matchingOps = [...inFlightWriteOps.values()].filter(
      (op) => op.runId === runId,
    );
    for (const op of matchingOps) {
      const res = await adoptInFlightWriteOp(
        op.operationId,
        workerId,
        adoptOptions,
      );
      if (res.adopted) {
        adoptedOperationIds.push(op.operationId);
      }
    }
    // 同时向在途只读/让步工具发出 steer-signal，使 yield 立即让步、read 尽快脱钩
    let hasNonWriteInFlight = false;
    for (const call of live.values()) {
      if (call.runId !== runId) continue;
      if (call.effect === "yield" || call.effect === "read") {
        hasNonWriteInFlight = true;
      }
    }
    if (hasNonWriteInFlight) {
      notifySteerSignal(runId);
    }
    return {
      mode:
        adoptedOperationIds.length > 0
          ? "live_write_adopt"
          : "snapshot_handoff",
      adoptedToolOperationId: adoptedOperationIds[0] ?? null,
      adoptedToolOperationIds: adoptedOperationIds,
    };
  };
  const activeRunsByRunId = new Set<string>();
  const originContextsByRunId = new Map<string, TurnOriginContext>();
  const waitingApprovalRuns = new Set<string>();
  const steering = new Map<string, Promise<unknown>>();
  const steerSignals = new Map<
    string,
    { signaledAt?: number; listeners: Set<() => void> }
  >();
  const notifySteerSignal = (runId: string) => {
    let entry = steerSignals.get(runId);
    if (!entry) {
      entry = { listeners: new Set() };
      steerSignals.set(runId, entry);
    }
    entry.signaledAt = Date.now();
    for (const listener of entry.listeners) listener();
  };
  const suspendConfirmation =
    (operationId: string, continuation: ApprovalContinuation) =>
    async (requestId: string): Promise<never> => {
      await operations.waitingForConfirmation(operationId, requestId);
      waitingApprovalRuns.add(continuation.runId);
      throw new HeadlessToolSuspension("等待你确认这一步。", {
        kind: "confirmation",
        requestId,
        continuation,
        ...extractOriginMetadata(continuation.forwardedProps),
      });
    };

  function register(registration: DshToolRegistration) {
    const capability = randomBytes(32).toString("base64url");
    const originContext =
      registration.originContext ??
      createTurnOriginContext(registration.input.messages);
    const owned = {
      ...registration,
      originContext,
      identity: Object.freeze({ ...registration.identity }),
      tools: [...registration.tools],
    };
    const close = () => {
      runs.delete(capability);
      activeRunsByRunId.delete(registration.identity.runId);
      originContextsByRunId.delete(registration.identity.runId);
      waitingApprovalRuns.delete(registration.identity.runId);
      steerSignals.delete(registration.identity.runId);
      clearRunBudget(registration.identity.runId);
      for (const key of steering.keys())
        if (key.startsWith(`${capability}:`)) steering.delete(key);
      registration.signal.removeEventListener("abort", close);
    };
    runs.set(capability, owned);
    activeRunsByRunId.add(registration.identity.runId);
    originContextsByRunId.set(registration.identity.runId, originContext);
    registration.signal.addEventListener("abort", close, { once: true });
    if (registration.signal.aborted) close();
    return { capability, close };
  }

  async function invoke(
    run: DshToolRegistration,
    input: z.infer<typeof Call>,
  ): Promise<DshToolExecuteResult> {
    run.signal.throwIfAborted();
    const refusal = await journal?.continuationRefusal(
      run.identity.threadId,
      run.identity.runId,
    );
    if (refusal) throw new Error(refusal);
    const tool = run.tools.find((tool) => tool.name === input.name);
    if (!tool) throw new Error("This tool was not granted to the run.");
    const parsed = await tool.parameters.safeParseAsync(input.args);
    if (!parsed.success)
      throw new Error("Tool arguments do not match the granted schema.");
    const initiator = tool.initiator ?? run.initiator;
    const turn = {
      threadId: run.identity.threadId,
      runId: run.identity.runId,
      stopped: () => run.signal.aborted,
    };
    const toolCallId = `${run.identity.sessionId}:${input.turn}:${input.step}:${input.callId}`;
    const messages = await run.continuationMessages(input.throughSeq);
    if (
      !messages.some(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some((call) => {
            if (call.id !== toolCallId || call.function.name !== input.name)
              return false;
            try {
              return isDeepStrictEqual(
                JSON.parse(call.function.arguments),
                input.args,
              );
            } catch {
              return false;
            }
          }),
      )
    ) {
      throw new Error(
        "The committed conversation does not contain this tool call.",
      );
    }
    run.signal.throwIfAborted();
    const continuation = {
      ...run.input,
      state: run.input.state ?? {},
      context: run.input.context ?? [],
      forwardedProps: run.input.forwardedProps ?? {},
      messages,
      toolCallId,
      toolName: input.name,
      args: input.args,
      ...(initiator ? { initiator } : {}),
      authority:
        authorityFromForwardedProps(run.input.forwardedProps) ??
        authorityForInitiator(initiator),
      ...(approvalLevelFromForwardedProps(run.input.forwardedProps)
        ? {
            approvalLevel: approvalLevelFromForwardedProps(
              run.input.forwardedProps,
            ),
          }
        : {}),
      ...(approvalLevelSourceFromForwardedProps(run.input.forwardedProps)
        ? {
            approvalLevelSource: approvalLevelSourceFromForwardedProps(
              run.input.forwardedProps,
            ),
          }
        : {}),
    };
    const claim = await operations.claim({
      ownerUserId: run.identity.actorId,
      bindingId: run.bindingId,
      sessionId: run.identity.sessionId,
      runId: run.identity.runId,
      callId: input.callId,
      turn: input.turn,
      step: input.step,
      name: input.name,
      args: input.args,
    });
    if (claim.kind === "completed") return claim.result;
    if (claim.kind === "conflict")
      throw new Error(
        "A different operation already owns this tool-call identity.",
      );
    if (claim.kind === "pending") {
      // The decision can commit before its 202 response reaches the Host. A transport retry
      // observes that same pending card; it must not become a tool failure or open a new one.
      if (claim.state === "waiting_approval" && claim.confirmationId) {
        waitingApprovalRuns.add(run.identity.runId);
        throw new HeadlessToolSuspension("等待你确认这一步。", {
          kind: "confirmation",
          requestId: claim.confirmationId,
          continuation,
          ...extractOriginMetadata(continuation.forwardedProps),
        });
      }
      if (claim.state === "dispatching")
        await operations.markOutcomeUnknown(claim.id);
      if (claim.state === "dispatching" || claim.state === "outcome_unknown")
        throw unknownEffect(claim.id, continuation);
      throw new Error(
        `Tool outcome requires reconciliation (${claim.state === "dispatching" ? "outcome_unknown" : claim.state}); it was not executed again.`,
      );
    }
    let invoked = false;
    const callStartedAt = Date.now();
    const callAbort = new AbortController();
    const forwardRunAbort = () => callAbort.abort(run.signal.reason);
    if (run.signal.aborted) {
      callAbort.abort(run.signal.reason);
    } else {
      run.signal.addEventListener("abort", forwardRunAbort, { once: true });
    }
    const cleanupCallAbort = () => {
      run.signal.removeEventListener("abort", forwardRunAbort);
    };
    const originContext =
      run.originContext ?? createTurnOriginContext(run.input.messages);
    originContext.record(messages);
    const executionPromise = Promise.resolve().then(async () => {
      callAbort.signal.throwIfAborted();
      const collected = await withToolImageCollector(
        {
          supportsImages: run.supportsImages ?? false,
          ...(run.describeImage ? { describeImage: run.describeImage } : {}),
        },
        () =>
          withTurnOriginContext(originContext, () =>
            withConfirmTurn(turn, () =>
              withConfirmToolCall(toolCallId, input.name, () =>
                withConfirmActor(initiator, () =>
                  withToolAbort(callAbort.signal, () =>
                    withApprovalContext(continuation, () =>
                      withDurableConfirmation(
                        { suspend: suspendConfirmation(claim.id, continuation) },
                        () => {
                          invoked = true;
                          return tool.execute(parsed.data, {
                            signal: callAbort.signal,
                          });
                        },
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
      );
      const content = withToolFailureRecovery(input.name, collected.content);
      return content === collected.content
        ? collected
        : { ...collected, content };
    });
    const settleFailure = async (error: unknown) => {
      const message = publicErrorMessage(error, "工具执行失败。");
      if (error instanceof HeadlessToolSuspension) {
        error.waiting.continuation ??= continuation;
        Object.assign(
          error.waiting,
          extractOriginMetadata(continuation.forwardedProps),
        );
        waitingApprovalRuns.add(run.identity.runId);
        await operations.settle(claim.id, "waiting_approval", {
          content: "Waiting for a decision.",
          error: message,
        });
        throw error;
      }
      if (!invoked || tool.effect === "read" || isPreEffectFailure(error)) {
        const result = {
          content: withToolFailureRecovery(
            input.name,
            `工具未完成：${message}`,
          ),
          error: message,
        };
        await operations.settle(claim.id, "failed", result);
        return result;
      }
      // A thrown executor may already have changed an external system. Preserve that uncertainty.
      await operations.settle(claim.id, "outcome_unknown", {
        content: "The tool outcome must be checked before retrying.",
        error: message,
      });
      throw unknownEffect(claim.id, continuation);
    };

    const yieldToSteer = isYieldToSteerTool(tool);
    const promotableRead = !yieldToSteer && isPromotableReadTool(tool);
    if (!yieldToSteer && !promotableRead) {
      let adoptedByWorkerId: string | null = null;
      let workerSignalCleanup: (() => void) | undefined;
      let resolveAdoptedRace:
        | ((value: { kind: "adopted"; workerId: string }) => void)
        | undefined;
      const adoptedRacePromise = new Promise<{
        kind: "adopted";
        workerId: string;
      }>((resolve) => {
        resolveAdoptedRace = resolve;
      });
      const settledOutcomePromise: Promise<AdoptedWriteOutcome> =
        executionPromise.then(
          async (collected): Promise<AdoptedWriteOutcome> => {
            // 账本仅落盘纯文本结果，避免将大体积 base64 写入 PostgreSQL JSONB。
            await operations.settle(claim.id, "completed", {
              content: collected.content,
            });
            return collected.images?.length
              ? {
                  status: "completed",
                  content: collected.content,
                  images: collected.images,
                }
              : {
                  status: "completed",
                  content: collected.content,
                };
          },
          async (error): Promise<AdoptedWriteOutcome> => {
            if (!adoptedByWorkerId) {
              throw error;
            }
            // 已移交给后台 worker 的写工具失败时，落库并把真实结果交给 awaitAdoptedWriteOp
            const message = publicErrorMessage(error, "工具执行失败。");
            if (
              !invoked ||
              tool.effect === "read" ||
              isPreEffectFailure(error)
            ) {
              const failedContent = withToolFailureRecovery(
                input.name,
                `工具未完成：${message}`,
              );
              await operations
                .settle(claim.id, "failed", {
                  content: failedContent,
                  error: message,
                })
                .catch(() => {});
              return {
                status: "failed",
                content: failedContent,
                error: message,
              };
            }
            await operations
              .settle(claim.id, "outcome_unknown", {
                content: "The tool outcome must be checked before retrying.",
                error: message,
              })
              .catch(() => {});
            return {
              status: "outcome_unknown",
              content: "The tool outcome must be checked before retrying.",
              error: message,
            };
          },
        );
      // 防止已被采用且后台执行失败时产生未捕获拒绝
      void settledOutcomePromise.catch(() => {});
      const unregisterWriteOp = registerInFlightWriteOp({
        operationId: claim.id,
        runId: run.identity.runId,
        threadId: run.identity.threadId,
        toolCallId,
        toolName: input.name,
        promise: settledOutcomePromise,
        onAdopt: ({ workerId, workerSignal }) => {
          if (adoptedByWorkerId) return;
          adoptedByWorkerId = workerId;
          // 从 Run A 的 abort 信号脱钩并改挂到 Worker A（绝不误杀在途写工具）
          cleanupCallAbort();
          if (workerSignal) {
            const forwardWorkerAbort = () =>
              callAbort.abort(workerSignal.reason);
            if (workerSignal.aborted) {
              callAbort.abort(workerSignal.reason);
            } else {
              workerSignal.addEventListener("abort", forwardWorkerAbort, {
                once: true,
              });
              workerSignalCleanup = () =>
                workerSignal.removeEventListener("abort", forwardWorkerAbort);
            }
          }
          resolveAdoptedRace?.({ kind: "adopted", workerId });
        },
      });
      void settledOutcomePromise.finally(() => {
        workerSignalCleanup?.();
        workerSignalCleanup = undefined;
      });
      try {
        const outcome = await Promise.race([
          settledOutcomePromise.then(
            (res) => ({ kind: "settled" as const, res }),
            (error) => ({ kind: "error" as const, error }),
          ),
          adoptedRacePromise,
        ]);
        if (outcome.kind === "adopted") {
          return {
            content: `该写入操作（${input.name}）已随原任务转交后台子代理 worker-${outcome.workerId} 继续等待完成，主对话无需重复执行。`,
            adoptedByWorkerId: outcome.workerId,
            adoptedOperationId: claim.id,
          };
        }
        unregisterWriteOp();
        if (outcome.kind === "error") {
          return settleFailure(outcome.error);
        }
        if (outcome.res.status === "completed") {
          return outcome.res.images?.length
            ? { content: outcome.res.content, images: outcome.res.images }
            : { content: outcome.res.content };
        }
        return {
          content: outcome.res.content,
          ...(outcome.res.error ? { error: outcome.res.error } : {}),
        };
      } finally {
        if (!adoptedByWorkerId) {
          cleanupCallAbort();
        }
      }
    }

    const originForBackground = findOriginMessageForToolCall(
      messages,
      toolCallId,
    );
    let promoted = false;
    let yielded = false;
    let finished = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let signalEntry = steerSignals.get(run.identity.runId);
    let signalListener: (() => void) | undefined;
    const cleanupWatch = () => {
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = undefined;
      if (signalListener && signalEntry) {
        signalEntry.listeners.delete(signalListener);
        if (
          signalEntry.listeners.size === 0 &&
          signalEntry.signaledAt === undefined
        )
          steerSignals.delete(run.identity.runId);
      }
    };

    const raceOutcome = await new Promise<
      | { kind: "completed"; collected: Awaited<typeof executionPromise> }
      | { kind: "failed"; error: unknown }
      | { kind: "promoted" }
      | { kind: "yielded" }
    >((resolve) => {
      const onSteerSignal = () => {
        if (finished || promoted || yielded) return;
        if (yieldToSteer) {
          yielded = true;
          cleanupWatch();
          cleanupCallAbort();
          callAbort.abort(new Error(SKIPPED_FOR_NEW_MESSAGE_CODE));
          resolve({ kind: "yielded" });
          return;
        }
        if (graceTimer) return;
        graceTimer = setTimeout(() => {
          if (finished || run.signal.aborted) return;
          promoted = true;
          cleanupWatch();
          resolve({ kind: "promoted" });
        }, steerGraceMs);
        graceTimer.unref?.();
      };
      if (!signalEntry) {
        signalEntry = { listeners: new Set() };
        steerSignals.set(run.identity.runId, signalEntry);
      }
      signalListener = onSteerSignal;
      signalEntry.listeners.add(onSteerSignal);
      if (
        signalEntry.signaledAt !== undefined &&
        signalEntry.signaledAt >= callStartedAt - 500
      )
        onSteerSignal();

      void executionPromise.then(
        async (collected) => {
          finished = true;
          cleanupWatch();
          cleanupCallAbort();
          if (yielded) return;
          if (promoted) {
            await operations
              .settle(claim.id, "completed", { content: collected.content })
              .catch(() => {});
            const deliver =
              run.onBackgroundCompleted ?? run.steering?.onBackgroundToolResult;
            if (deliver) {
              await Promise.resolve(
                deliver({
                  toolCallId,
                  toolName: input.name,
                  status: "completed",
                  content: collected.content,
                  ...(originForBackground
                    ? {
                        originMessageId: originForBackground.id,
                        ...(originForBackground.excerpt
                          ? { originMessageExcerpt: originForBackground.excerpt }
                          : {}),
                      }
                    : {}),
                }),
              ).catch(() => {});
            }
            return;
          }
          resolve({ kind: "completed", collected });
        },
        async (error) => {
          finished = true;
          cleanupWatch();
          cleanupCallAbort();
          if (yielded) return;
          if (promoted) {
            const failedResult = await settleFailure(error).catch(() => null);
            const deliver =
              run.onBackgroundCompleted ?? run.steering?.onBackgroundToolResult;
            if (deliver) {
              const message =
                failedResult?.error ??
                publicErrorMessage(error, "后台只读工具执行失败。");
              await Promise.resolve(
                deliver({
                  toolCallId,
                  toolName: input.name,
                  status: "failed",
                  content: failedResult?.content ?? `工具未完成：${message}`,
                  error: message,
                  ...(originForBackground
                    ? {
                        originMessageId: originForBackground.id,
                        ...(originForBackground.excerpt
                          ? { originMessageExcerpt: originForBackground.excerpt }
                          : {}),
                      }
                    : {}),
                }),
              ).catch(() => {});
            }
            return;
          }
          resolve({ kind: "failed", error });
        },
      );
    });

    if (raceOutcome.kind === "yielded") {
      const content = JSON.stringify({
        status: SKIPPED_FOR_NEW_MESSAGE_CODE,
        message: YIELDED_TO_STEER_NOTICE,
      });
      await operations.settle(claim.id, "completed", { content });
      return {
        status: SKIPPED_FOR_NEW_MESSAGE_CODE,
        content,
        skippedForNewMessage: true,
      };
    }
    if (raceOutcome.kind === "promoted") {
      return {
        content: BACKGROUND_PROMOTED_NOTICE,
        backgroundPromoted: true,
      };
    }
    if (raceOutcome.kind === "failed") {
      return settleFailure(raceOutcome.error);
    }
    await operations.settle(claim.id, "completed", {
      content: raceOutcome.collected.content,
    });
    return raceOutcome.collected.images?.length
      ? {
          content: raceOutcome.collected.content,
          images: raceOutcome.collected.images,
        }
      : { content: raceOutcome.collected.content };
  }

  const routes = new Hono();
  routes.on(
    "POST",
    ["/model/v1/chat/completions", "/model/v1/messages"],
    async (context) => {
      const token =
        /^Bearer\s+(\S+)$/i.exec(
          context.req.header("authorization") ?? "",
        )?.[1] ?? context.req.header("x-api-key");
      const run = token ? runs.get(token) : undefined;
      if (!run?.modelProxy)
        return context.json(
          { error: "The model capability is no longer active." },
          401,
        );
      const refusal = await journal?.continuationRefusal(
        run.identity.threadId,
        run.identity.runId,
      );
      if (refusal) return context.json({ error: refusal }, 409);
      return run.modelProxy(await context.req.json(), context.req.raw.signal);
    },
  );
  routes.post("/steer", async (context) => {
    const token = /^Bearer\s+(\S+)$/i.exec(
      context.req.header("authorization") ?? "",
    )?.[1];
    const run = token ? runs.get(token) : undefined;
    if (!run)
      return context.json(
        { error: "The runtime capability is no longer active." },
        401,
      );
    const input = await context.req.json();
    if (
      !input.binding ||
      Object.entries(run.identity).some(
        ([key, value]) => input.binding[key] !== value,
      )
    )
      return context.json({ error: "Run identity mismatch." }, 403);
    if (!Number.isSafeInteger(input.turn) || !Number.isSafeInteger(input.step))
      return context.json({ error: "Step identity required." }, 400);
    if (
      (await journal?.get(run.identity.threadId, run.identity.runId))
        ?.stop_requested
    )
      return context.json({ stopped: true, messages: [] });
    const key = `${token}:${input.turn}:${input.step}`;
    let pending = steering.get(key);
    if (!pending) {
      pending = (async () => {
        run.signal.throwIfAborted();
        const messages = (await run.steering?.claim()) ?? [];
        const anchors = Array.isArray(input.anchors)
          ? input.anchors.filter((value: unknown) => typeof value === "string")
          : [];
        const originContext =
          run.originContext ?? createTurnOriginContext(run.input.messages);
        if (messages.length) originContext.record(messages);
        const prepareSteering = run.prepareSteering;
        const prepared =
          messages.length && prepareSteering
            ? await withTurnOriginContext(originContext, () =>
                prepareSteering(messages),
              )
            : { messages, instructions: [] };
        if (messages.length) run.steering?.onInjected(messages, anchors);
        return prepared;
      })();
      steering.set(key, pending);
    }
    return context.json(await pending);
  });
  routes.post("/steer-signal", async (context) => {
    const token = /^Bearer\s+(\S+)$/i.exec(
      context.req.header("authorization") ?? "",
    )?.[1];
    const run = token ? runs.get(token) : undefined;
    if (!run)
      return context.json(
        { error: "The runtime capability is no longer active." },
        401,
      );
    const body = (await context.req.json().catch(() => null)) as {
      binding?: Record<string, unknown>;
    } | null;
    if (
      !body?.binding ||
      Object.entries(run.identity).some(
        ([key, value]) => body.binding?.[key] !== value,
      )
    )
      return context.json({ error: "Run identity mismatch." }, 403);
    notifySteerSignal(run.identity.runId);
    return context.json({ ok: true });
  });
  routes.post("/demote-signal", async (context) => {
    const token = /^Bearer\s+(\S+)$/i.exec(
      context.req.header("authorization") ?? "",
    )?.[1];
    const run = token ? runs.get(token) : undefined;
    if (!run)
      return context.json(
        { error: "The runtime capability is no longer active." },
        401,
      );
    const body = (await context.req.json().catch(() => null)) as {
      binding?: Record<string, unknown>;
      workerId?: string;
      workerThreadId?: string;
    } | null;
    if (
      !body?.binding ||
      Object.entries(run.identity).some(
        ([key, value]) => body.binding?.[key] !== value,
      )
    )
      return context.json({ error: "Run identity mismatch." }, 403);
    const workerId =
      typeof body.workerId === "string" && body.workerId.trim()
        ? body.workerId.trim()
        : null;
    if (!workerId)
      return context.json({ error: "workerId is required." }, 400);
    const adopted = await adoptRunInFlightOps(run.identity.runId, workerId, {
      ...(typeof body.workerThreadId === "string"
        ? { workerThreadId: body.workerThreadId }
        : {}),
    });
    return context.json({ ok: true, ...adopted });
  });
  routes.post("/execute", async (context) => {
    context.header("Cache-Control", "no-store");
    const token = /^Bearer\s+(\S+)$/i.exec(
      context.req.header("authorization") ?? "",
    )?.[1];
    const run = token ? runs.get(token) : undefined;
    if (!run)
      return context.json(
        { error: "The runtime capability is no longer active." },
        401,
      );
    const decoded = Call.safeParse(await context.req.json().catch(() => null));
    if (!decoded.success)
      return context.json({ error: "Invalid tool invocation." }, 400);
    const input = decoded.data;
    if (
      Object.entries(run.identity).some(
        ([key, value]) =>
          input.binding[key as keyof RuntimeToolIdentity] !== value,
      )
    ) {
      return context.json(
        { error: "Tool invocation belongs to another runtime or run." },
        403,
      );
    }
    const identity = JSON.stringify([
      run.bindingId,
      input.binding.sessionId,
      input.turn,
      input.step,
      input.callId,
    ]);
    // JSON is parsed from the trusted runtime's immutable execution snapshot; the SQL ledger also
    // compares jsonb structurally, including after a server restart.
    const call = JSON.stringify([input.name, input.args]);
    const existing = live.get(identity);
    if (
      existing &&
      (existing.call !== call || existing.runId !== run.identity.runId)
    )
      return context.json({ error: "Tool call identity conflict." }, 409);
    const matchedTool = run.tools.find((tool) => tool.name === input.name);
    const toolEffect: "read" | "write" | "yield" = matchedTool
      ? isYieldToSteerTool(matchedTool)
        ? "yield"
        : isPromotableReadTool(matchedTool)
          ? "read"
          : "write"
      : "write";
    const promise = existing?.result ?? invoke(run, input);
    if (!existing) {
      live.set(identity, {
        call,
        toolName: input.name,
        startedAtMs: Date.now(),
        runId: run.identity.runId,
        threadId: run.identity.threadId,
        effect: toolEffect,
        result: promise,
      });
      void promise
        .then((res) => {
          const entry = live.get(identity);
          if (entry && res.backgroundPromoted) entry.promoted = true;
          if (entry && res.adoptedByWorkerId)
            entry.adoptedByWorkerId = res.adoptedByWorkerId;
        })
        .catch(() => {})
        .finally(() => live.delete(identity));
    }
    try {
      return context.json(await promise);
    } catch (error) {
      if (error instanceof HeadlessToolSuspension)
        return context.json({ waiting: error.waiting }, 202);
      return context.json(
        {
          error:
            error instanceof Error ? error.message : "Tool execution failed.",
        },
        409,
      );
    }
  });
  return {
    operations,
    register,
    routes,
    async resumeConfirmation(input: {
      ownerUserId: string;
      requestId: string;
      approved: boolean;
      snapshot: ApprovalContinuation;
      tools: readonly GrantedTool[];
      signal: AbortSignal;
    }) {
      const { snapshot, signal } = input;
      const refusal = await journal?.continuationRefusal(
        snapshot.threadId,
        snapshot.runId,
      );
      if (refusal) return { content: refusal };
      const tool = input.tools.find((item) => item.name === snapshot.toolName);
      if (!tool)
        return { content: "这项工具的权限已被撤销，未执行已批准的操作。" };
      const args = await tool.parameters.parseAsync(snapshot.args);
      signal.throwIfAborted();
      await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
      const claim = await operations.resumeConfirmation({
        ownerUserId: input.ownerUserId,
        requestId: input.requestId,
        runId: snapshot.runId,
        toolCallId: snapshot.toolCallId,
        name: snapshot.toolName,
        args: snapshot.args,
      });
      if (claim.kind === "completed") return claim.result;
      if (claim.kind !== "claimed") {
        if (claim.kind === "pending" && claim.state === "dispatching")
          await operations.markOutcomeUnknown(claim.id);
        if (
          claim.kind === "pending" &&
          ["dispatching", "outcome_unknown"].includes(claim.state)
        )
          throw unknownEffect(claim.id, snapshot);
        throw new Error("这项操作的结果尚待核对，未再次执行。");
      }
      let invoked = false;
      try {
        const content = !input.approved
          ? "用户取消了这一步，操作没有执行。"
          : await withConfirmTurn(
              {
                threadId: snapshot.threadId,
                runId: snapshot.runId,
                stopped: () => signal.aborted,
              },
              () =>
                withConfirmToolCall(
                  snapshot.toolCallId,
                  snapshot.toolName,
                  () =>
                    withConfirmActor(snapshot.initiator, () =>
                      withToolAbort(signal, () =>
                        withApprovalContext(snapshot, () =>
                          withDurableConfirmation(
                            {
                              approvedRequestId: input.requestId,
                              suspend: suspendConfirmation(claim.id, snapshot),
                            },
                            async () => {
                              const stopped =
                                await journal?.continuationRefusal(
                                  snapshot.threadId,
                                  snapshot.runId,
                                );
                              if (stopped) return stopped;
                              signal.throwIfAborted();
                              await assertConversationAdmissionOpenAsync({
                                ttlMs: 0,
                              });
                              invoked = true;
                              return tool.execute(args, { signal });
                            },
                          ),
                        ),
                      ),
                    ),
                ),
            );
        const result = { content };
        await operations.settle(claim.id, "completed", result);
        return result;
      } catch (error) {
        const deferred =
          error instanceof HeadlessToolSuspension ||
          error instanceof ConversationMaintenanceError;
        const message = publicErrorMessage(error, "工具执行失败。");
        if (
          !deferred &&
          (!invoked || tool.effect === "read" || isPreEffectFailure(error))
        ) {
          const result = { content: `工具未完成：${message}`, error: message };
          await operations.settle(claim.id, "failed", result);
          return result;
        }
        await operations.settle(
          claim.id,
          deferred ? "waiting_approval" : "outcome_unknown",
          {
            content: deferred
              ? "Waiting for a decision."
              : "操作结果尚待核对。",
            error: message,
          },
        );
        if (!deferred) throw unknownEffect(claim.id, snapshot);
        throw error;
      }
    },
    async whenIdle(threadId: string, runId: string) {
      await Promise.allSettled(
        [...live.values()]
          .filter((call) => call.threadId === threadId && call.runId === runId)
          .map((call) => call.result),
      );
    },
    /**
     * 执行者已经消失（内核重启/会话空闲被收尾）时，该 run 还停在 dispatching 的
     * 操作永远等不到回执：它们的外部结果不可知，一次性落 outcome_unknown。
     * waiting_approval 不受影响——它们由自己的持久决议恢复。
     */
    inspectExecutionPhase(runId: string): TriageExecutionPhase {
      if (waitingApprovalRuns.has(runId)) return "waiting_approval";
      let hasWrite = false;
      let hasRead = false;
      for (const call of live.values()) {
        if (call.runId !== runId || call.promoted || call.adoptedByWorkerId)
          continue;
        if (call.waitingApproval) return "waiting_approval";
        if (call.effect === "write") hasWrite = true;
        else if (call.effect === "read") hasRead = true;
      }
      if (hasWrite) return "write_tool";
      if (hasRead) return "read_tool";
      if (activeRunsByRunId.has(runId)) return "model_streaming";
      return "boundary";
    },
    listActiveToolsForRun(runId: string): ActiveToolSummary[] {
      const now = Date.now();
      const tools: ActiveToolSummary[] = [];
      for (const call of live.values()) {
        if (call.runId !== runId || call.promoted || call.adoptedByWorkerId)
          continue;
        tools.push({
          name: call.toolName,
          effect: call.effect,
          status: call.waitingApproval ? "waiting_approval" : "running",
          elapsedMs: Math.max(0, now - call.startedAtMs),
        });
      }
      return tools;
    },
    registerInFlightWriteOp,
    adoptInFlightWriteOp,
    adoptRunInFlightOps,
    awaitAdoptedWriteOp,
    listInFlightWriteOpsForRun(runId: string): InFlightWriteOpRegistration[] {
      return [...inFlightWriteOps.values()].filter((op) => op.runId === runId);
    },
    originContextFor(runId: string): TurnOriginContext | undefined {
      return originContextsByRunId.get(runId);
    },
    recordOriginMessages(runId: string, messages: readonly Message[]): void {
      originContextsByRunId.get(runId)?.record(messages);
    },
    async abandonRun(runId: string) {
      activeRunsByRunId.delete(runId);
      originContextsByRunId.delete(runId);
      waitingApprovalRuns.delete(runId);
      await operations.markRunOutcomeUnknown(runId);
    },
  };
}

/** Background turns use the same conversation runner and durable history as browser turns. */

import type {
  AbstractAgent,
  BaseEvent,
  Message,
  RunAgentInput,
} from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { NOT_SHOWN } from "../../../shared/component-markers";
import { stripProvenanceNote } from "../../../shared/provenance";
import { frameFiring } from "../../../shared/routine-firing";
import { parseScheduleMessage } from "../../../shared/schedules";
import {
  type GroupTriggerMode,
  isGroupTurnContext,
  resolveTurnContext,
  type TurnContext,
} from "../../../shared/turn-context";
import { sanitizeSeededHistory } from "../agents/history-sanitize";
import { guardBotTurn } from "../agents/lifecycle";
import {
  chainFallbackListener,
  type FallbackUse,
  fallbackNotice,
} from "../agents/model-fallback";
import {
  canFlushStreamingPrefix,
  defaultTurnRetryClaimLedger,
  evaluateReplyGate,
} from "../agents/reply-gate";
import { CHISABOT_WAITING_METADATA } from "../approvals/native-context";
import {
  type AuditInitiator,
  type AuditStore,
  recordAuditEvent,
} from "../audit";
import {
  createHeadlessComponentTools,
  HEADLESS_COMPONENTS,
} from "../components/headless";
import type { ComponentStore } from "../components/store";
import {
  type HeadlessTool,
  HeadlessToolSuspension,
  HeadlessToolsMiddleware,
  type HeadlessWaiting,
  isToolFailureContent,
} from "../computer/headless-tools";
import { historyOrEmpty } from "../conversation-runtime";
import {
  type ExecutionClass,
  executionClass,
  executionDeadline,
} from "../conversations/capacity";
import { resetContinuationGuardForThread } from "../conversations/continuation-guard";
import { agentAcknowledgesStop } from "../conversations/dsh-settlement-kernel";
import { assertConversationAdmissionOpenAsync } from "../conversations/maintenance";
import { isGroupChatProps } from "../memory/tools";
import { withModelConnectionScope } from "../model-connection-context";
import { readContinueUnfinishedWork } from "../user-preferences";
import { filterHeadlessForWorkflow } from "../workflows/policy";
import type { DrawnComponent, TurnRunner } from "./types";

/**
 * The gap between stopping a turn and giving up on it.
 *
 * `abortRun` on `RunSelectedAgent` reaches the agent the run turned into, and that agent does not
 * exist until `build()` resolves (`conversation-runtime.ts:649, 664-673`): during that window the wrapper has no
 * `inner`, so abort is a no-op and the deadline cannot actually stop anything. This is the backstop
 * that settles the promise anyway, so a firing cannot hang for ever on a build that never finishes.
 *
 * Injectable only so the test can exercise the backstop without waiting five real seconds for it.
 */
const DEFAULT_ABORT_GRACE_MS = 5_000;

/** How long one headless turn may take before it is stopped. */
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60_000;

/**
 * The lock TTL and how often it is renewed.
 *
 * The same relationship the runtime's own handler uses: renew comfortably inside the TTL so one slow
 * request does not drop a lock we still hold. The TTL matters to a person: while it is held, their
 * browser's next message is refused with 409 "Thread lock denied" (`run.mjs:91`), so a lock leaked by
 * a failed routine locks them out of their own conversation for exactly this long.
 */
const DEFAULT_LOCK_TTL_SECONDS = 20;
const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * One row of Intelligence history, as `ThreadMessagesResponse` declares it
 * (`client.d.mts:280-302`). Restated because it is not exported.
 */
type ThreadHistoryMessage = {
  id: string;
  role: string;
  content?: unknown;
  activityType?: string;
  toolCalls?: { id: string; name: string; args: string }[];
  toolCallId?: string;
};

/** The history interface used by background consumers of the conversation runner. */
export type ConversationHistory = {
  getOrCreateThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
    learningContainerId?: string;
  }): Promise<unknown>;
  getThreadMessages(params: {
    threadId: string;
    userId: string;
  }): Promise<{ messages: ThreadHistoryMessage[] }>;
};

/** A lease adapter is required only by runners that do not own their thread lease. */
export type ConversationLeases = {
  acquire(params: {
    threadId: string;
    runId: string;
    userId: string;
    agentId: string;
    ttlSeconds?: number;
    learningContainerId?: string;
  }): Promise<unknown>;
  /** NOTE: no `userId` and no `agentId` — renew is identified by the thread and the run alone. */
  renew(params: {
    threadId: string;
    runId: string;
    ttlSeconds: number;
  }): Promise<unknown>;
  release(params: { threadId: string; runId: string }): Promise<void>;
};

/**
 * What we subscribe to. Declared rather than imported as `Observable<BaseEvent>` so a fake is a plain
 * object; the real observable satisfies it.
 */
type EventStream = {
  subscribe(observer: {
    next: (event: BaseEvent) => void;
    error: (error: unknown) => void;
    complete: () => void;
  }): unknown;
};

/** The conversation runner, named by the two methods this file calls. */
export type RunnerLike = {
  readonly ownsThreadLease?: boolean;
  run(request: {
    threadId: string;
    agent: AbstractAgent;
    input: RunAgentInput;
    persistedInputMessages?: Message[];
    continuationRunId?: string;
    join?: boolean;
    execution?: ExecutionClass;
  }): EventStream;
  stop(request: {
    threadId: string;
    runId?: string;
  }): Promise<boolean | undefined>;
};

/**
 * Convert one canonical Intelligence row into an AG-UI message.
 *
 * The shape at `channel-manager.mjs:337-353`, minus the managed-asset hydration that only a Slack or
 * Teams attachment needs. `content ?? ""` because the platform omits content on a tool-call-only
 * assistant row and AG-UI requires the field; `toolCalls` are re-nested into AG-UI's
 * `{ id, type: "function", function: { name, arguments } }`; `toolCallId` is carried so a tool result
 * in history still points at the call it answers.
 *
 * Rows with `role: "activity"` are seeded as they are. `prepareRunAgentInput` filters them out of the
 * input it hands the agent (`@ag-ui/client` 0.0.57), so there is no filter to write here.
 *
 * Cast at the end because the platform types `role` as `string` and `content` as `unknown`, while
 * `Message` is a union discriminated on `role`. There is nothing to narrow against at this boundary:
 * the platform is the authority on its own history.
 */
function toAgentMessage(message: ThreadHistoryMessage): Message {
  return {
    id: message.id,
    role: message.role,
    content: message.content ?? "",
    ...(message.activityType ? { activityType: message.activityType } : {}),
    ...(message.toolCalls
      ? {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.args },
          })),
        }
      : {}),
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
  } as Message;
}

/**
 * Re-exported from `agents/history-sanitize.ts`, where it now lives, because a chat turn needs
 * it too and this module cannot be imported from `conversation-runtime.ts`, since the import already runs the
 * other way. Kept as a name on this module because this is where the reasoning was found and where the
 * tests that cover the seeding path still reach for it.
 */
export { sanitizeSeededHistory };

type RoutineReportContext = {
  scheduleId: string;
  runId: string;
  instruction: string;
};

/**
 * 后台任务投递回合的例程上下文：从线程历史里最近一条例程触发消息取回原指令。
 * 报告回到例程线程时，模型和工具都需要知道它属于哪条例程、原指令是什么。
 */
function findRoutineReportContext(
  messages: Message[],
): RoutineReportContext | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user" || typeof message.content !== "string") continue;
    const parsed = parseScheduleMessage(stripProvenanceNote(message.content));
    if (parsed) return parsed;
  }
  return null;
}

function withRoutineReportInstruction(
  content: Message["content"],
  report: RoutineReportContext,
): Message["content"] {
  if (typeof content !== "string") return content;
  return `${content}\n\n[例程指令] 这个后台任务由定时任务启动，原例程指令如下：\n${report.instruction}`;
}

/** What a message said out loud, or nothing if it did not say anything. */
function assistantText(message: Message): string | undefined {
  if (message.role !== "assistant") return undefined;
  const { content } = message;
  return typeof content === "string" && content.length > 0
    ? content
    : undefined;
}

const COMPONENT_NAMES = new Set(HEADLESS_COMPONENTS.map(({ name }) => name));

/**
 * The display components this turn drew, in order: a component call whose result is not a refusal.
 * A chat surface that cannot open the conversation (Teams, Slack) draws them from this.
 */
export function drawnComponents(messages: Message[]): DrawnComponent[] {
  const results = new Map<string, string>();
  for (const message of messages)
    if (message.role === "tool" && typeof message.content === "string")
      results.set(message.toolCallId, message.content);
  const drawn: DrawnComponent[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls ?? []) {
      if (!COMPONENT_NAMES.has(call.function.name)) continue;
      const result = results.get(call.id);
      if (result === undefined || result.startsWith(NOT_SHOWN)) continue;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        if (args && typeof args === "object" && !Array.isArray(args))
          drawn.push({ name: call.function.name, args });
      } catch {
        // A call whose arguments are not JSON was refused by the schema check, so nothing was drawn.
      }
    }
  }
  return drawn;
}

export function createTurnRunner(options: {
  conversations: ConversationHistory;
  leases?: ConversationLeases;
  runner: RunnerLike;
  /** The owner's coworkers, resolved as the owner. Built per turn, keyed by registry id. */
  buildAgentFor: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    depth?: number;
    /** 群聊回合：装配工具时私密记忆按群聊隔离。 */
    isGroupChat?: boolean;
    /** 统一回合上下文。 */
    turnContext?: TurnContext;
    /** 单次无头回合的模型覆盖（CB-088 面板级模型）；null/undefined 表示跟随默认。 */
    model?: string | null;
  }) => Promise<AbstractAgent>;
  toolsForTurn?: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    threadId: string;
    runId: string;
  }) => Promise<HeadlessTool[]>;
  /**
   * The governed gallery, so a turn with no browser can still answer with a chart. Offered and
   * decided exactly as the browser would for this Bot; see `components/headless.ts`.
   */
  components?: { store: ComponentStore; auditStore?: AuditStore };
  /** 审计存储：用于记录无头回合最终解析使用的模型（`turn.model_resolved`，严禁记录密钥）。 */
  auditStore?: AuditStore;
  /** 解析本回合实际使用的模型 ID（仅返回模型名，绝不返回密钥），供审计记录。 */
  resolveModelForAudit?: (input: {
    ownerUserId: string;
    agentId: string;
    model?: string | null;
  }) => Promise<string | null>;
  /** How long one headless turn may take before it is stopped. */
  turnTimeoutMs?: number;
  lockTtlSeconds?: number;
  heartbeatMs?: number;
  /** See {@link DEFAULT_ABORT_GRACE_MS}. */
  abortGraceMs?: number;
  checkQuota?: (ownerUserId: string) => Promise<void>;
}): TurnRunner {
  const {
    conversations,
    runner,
    buildAgentFor,
    toolsForTurn,
    components,
    auditStore,
    resolveModelForAudit,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    lockTtlSeconds = DEFAULT_LOCK_TTL_SECONDS,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    abortGraceMs = DEFAULT_ABORT_GRACE_MS,
    checkQuota,
  } = options;

  const run = async (
    {
      ownerUserId,
      routineId,
      agentId,
      threadId,
      instruction,
      initiator: suppliedInitiator,
      authority,
      continuation,
      signal,
      userMessage,
      runId: suppliedRunId,
      depth,
      onText,
      onAdmitted,
      forwardedProps: suppliedForwardedProps,
      model,
      modelFallback,
    }: Parameters<TurnRunner>[0],
    usedFallbacks: FallbackUse[] = [],
  ): ReturnType<TurnRunner> => {
    if (signal?.aborted) throw new Error("The headless turn was cancelled.");
    // Paused Bots do not start; a pause while running aborts this signal. See agents/lifecycle.ts.
    signal = await guardBotTurn({ ownerUserId, agentId, signal });
    if (continuation && continuation.snapshot.threadId !== threadId)
      throw new Error(
        "The interrupted conversation does not match this thread.",
      );
    const initiator = suppliedInitiator ?? {
      kind: "routine" as const,
      id: routineId,
    };
    /*
     * One id for this turn, minted once.
     *
     * The same value goes to the lock acquire, to every renew, to `runner.stop`, and to the cleanup.
     * `ɵacquireThreadLock` does echo back a canonical `threadId` and `runId` — and the Channels path
     * adopts them, because a Slack thread id is not a platform one — but ours already IS the canonical
     * pair: the thread was just created through `getOrCreateThread` below, and the run id is minted
     * here and nowhere else. Re-minting or re-reading it is how a renew keeps a different lock alive
     * than the one the cleanup releases.
     */
    const runId = suppliedRunId ?? crypto.randomUUID();
    if (!runId.trim())
      throw new Error("The headless turn needs a non-empty run id.");
    if (!continuation)
      await resetContinuationGuardForThread(threadId).catch(() => {});

    /*
     * THE ONE ADDITION over `runCanonicalChannelAgent`.
     *
     * A routine may be the very first thing to touch this (person, channel) thread. In the browser
     * path the thread is created by the first message anybody sends; here there is no browser, and
     * every call below — history, the lock, the run — is about a thread the platform has never heard
     * of. `getOrCreateThread` is public API, idempotent, and already handles the 409 create-race
     * (`client.d.mts:603-621`), so it is safe on the thousandth firing as well as the first.
     */
    await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
    await checkQuota?.(ownerUserId);
    await conversations.getOrCreateThread({
      threadId,
      userId: ownerUserId,
      agentId,
    });

    /*
     * History, seeded by us because nobody else will.
     *
     * The browser path takes history from the request body (`handle-run.mjs:44`) and the Channels path
     * loads its own; a headless turn has neither, so a routine that did not do this would ask its Bot
     * the same question every night with no memory of the last answer. `historyOrEmpty` is the
     * 404-on-a-fresh-thread case: `getOrCreateThread` above makes that rare, not impossible, since a
     * concurrent delete is still a thing that can happen between the two calls.
     *
     * And sanitized on the way in — see {@link sanitizeSeededHistory}, which is the difference
     * between a routine that survives one interrupted chat turn and one that never fires again.
     */
    const history = await historyOrEmpty(
      () => conversations.getThreadMessages({ threadId, userId: ownerUserId }),
      { messages: [] as ThreadHistoryMessage[] },
    );

    const seeded = sanitizeSeededHistory(history.messages.map(toAgentMessage));
    const baseForwardedProps =
      continuation?.snapshot.forwardedProps ?? suppliedForwardedProps;
    const baseForwardedRecord =
      baseForwardedProps &&
      typeof baseForwardedProps === "object" &&
      !Array.isArray(baseForwardedProps)
        ? (baseForwardedProps as Record<string, unknown>)
        : undefined;
    const isBackgroundDelivery = Boolean(
      baseForwardedRecord?.chisabotWorkerDelivery ||
        baseForwardedRecord?.chisabotLocalAgentDelivery,
    );
    const routineReport = isBackgroundDelivery
      ? findRoutineReportContext(seeded)
      : null;
    /*
     * This turn's own message — and the ONLY message that is framed. See {@link frameFiring} for the
     * firing it did nothing on. The seeded history above is untouched, which is what keeps a previous
     * firing's framed message (it persisted, so it is back here as history) from being framed twice.
     */
    const turn: Message = userMessage
      ? routineReport
        ? ({
            ...userMessage,
            content: withRoutineReportInstruction(
              userMessage.content,
              routineReport,
            ),
          } as Message)
        : userMessage
      : ({
          id: crypto.randomUUID(),
          role: "user",
          content: frameFiring(instruction),
        } as Message);
    const messages: Message[] = continuation
      ? sanitizeSeededHistory([
          ...continuation.snapshot.messages,
          {
            id: continuation.messageId,
            role: "tool",
            toolCallId: continuation.snapshot.toolCallId,
            ...continuation.result,
          },
        ])
      : [...seeded, turn];

    /*
     * WHAT THIS RUN IS ALLOWED TO PERSIST, and it is mandatory.
     *
     * `run.mjs:117-127`: the set subtraction on ids, not on positions. The runner defaults it to the
     * WHOLE input (`intelligence.mjs:283`), so omitting it re-persists every message in the thread on
     * every firing — a transcript that doubles in size every night until the person's channel is
     * unreadable.
     */
    const historicIds = new Set(history.messages.map((message) => message.id));
    const persistedInputMessages = messages.filter(
      (message) => !historicIds.has(message.id),
    );

    /*
     * The Bot, resolved as its owner, and pointed at this thread.
     *
     * `threadId` and the messages are assigned ON THE AGENT because that is where the runner reads
     * them from: it calls `agent.runAgent(input, …)` (`intelligence.mjs:309`) and `runAgent` rebuilds
     * its own `RunAgentInput` from `this.threadId`, `this.messages` and `this.state` through
     * `prepareRunAgentInput`, taking only `runId`, `tools`, `context` and `forwardedProps` from what
     * is passed. So an input object alone would run the right id against an empty conversation.
     *
     * `agent.run` is never called from here. The runner owns the run: it is what stamps canonical
     * ownership on every event and pushes them to the gateway, which is the whole reason this file
     * exists rather than a bare `runAgent`.
     */
    const effectiveForwardedProps = (() => {
      const base =
        baseForwardedProps &&
        typeof baseForwardedProps === "object" &&
        !Array.isArray(baseForwardedProps)
          ? (baseForwardedProps as Record<string, unknown>)
          : undefined;
      const withAuthority = authority
        ? { ...(base ?? {}), chisabotAuthority: authority }
        : base;
      if (!routineReport) return withAuthority;
      const existingSchedule =
        withAuthority?.chisabotSchedule &&
        typeof withAuthority.chisabotSchedule === "object" &&
        !Array.isArray(withAuthority.chisabotSchedule)
          ? (withAuthority.chisabotSchedule as Record<string, unknown>)
          : {};
      return {
        ...(withAuthority ?? {}),
        chisabotSchedule: {
          ...existingSchedule,
          id: routineReport.scheduleId,
          runId: routineReport.runId,
          report: true,
        },
        chisabotRoutineReport: {
          scheduleId: routineReport.scheduleId,
          runId: routineReport.runId,
          instruction: routineReport.instruction,
        },
      };
    })();
    const groupProp = effectiveForwardedProps?.chisabotGroup as
      | { triggerMode?: unknown }
      | undefined;
    const groupTriggerMode: GroupTriggerMode | undefined =
      groupProp?.triggerMode === "summoned" ||
      groupProp?.triggerMode === "policy_allowed" ||
      groupProp?.triggerMode === "skip"
        ? groupProp.triggerMode
        : undefined;
    const scheduleProp = effectiveForwardedProps?.chisabotSchedule as
      | { manual?: unknown }
      | undefined;
    const turnContext = resolveTurnContext({
      conversationId: threadId,
      threadId,
      ...(isGroupChatProps(effectiveForwardedProps) ? { isGroupChat: true } : {}),
      ...(groupTriggerMode ? { groupTriggerMode } : {}),
      ...(initiator.kind === "routine" && initiator.id.startsWith("im:")
        ? { surface: "im" as const }
        : {}),
      ...(initiator.kind === "routine" &&
      initiator.id.startsWith("schedule:")
        ? { isSchedule: true }
        : {}),
      ...(initiator.kind === "routine" &&
      initiator.id.startsWith("follow-up:")
        ? { isWakeUp: true }
        : {}),
      forwardedProps: effectiveForwardedProps,
    });
    const continueUnfinishedWork =
      await readContinueUnfinishedWork(ownerUserId);
    if (
      turnContext.kind === "conversation" &&
      turnContext.trigger === "wake_up" &&
      !continueUnfinishedWork
    ) {
      return {
        replyText: "",
        silent: true,
        silentReason: "continue_unfinished_work_disabled",
      };
    }
    const normalizedModel = model?.trim() || null;
    const agent = await buildAgentFor({
      ownerUserId,
      agentId,
      initiator,
      ...(depth ? { depth } : {}),
      ...(isGroupTurnContext(turnContext) ? { isGroupChat: true } : {}),
      turnContext,
      ...(model !== undefined ? { model: normalizedModel } : {}),
    });
    if (auditStore) {
      const requestedModel =
        modelFallback?.requestedModel?.trim() || normalizedModel;
      const effectiveModel =
        (await resolveModelForAudit?.({
          ownerUserId,
          agentId,
          model: normalizedModel,
        }).catch(() => null)) ?? normalizedModel;
      await recordAuditEvent(auditStore, {
        eventType: "turn.model_resolved",
        actorUserId: ownerUserId,
        initiator,
        targetType: "agent",
        targetId: agentId,
        payload: {
          routineId,
          agentId,
          threadId,
          runId,
          requestedModel,
          effectiveModel,
          fallback: Boolean(modelFallback),
          ...(modelFallback?.reason
            ? { fallbackReason: modelFallback.reason }
            : {}),
        },
      }).catch(() => undefined);
    }
    agent.threadId = threadId;
    agent.setMessages(messages);
    if (continuation) agent.setState(continuation.snapshot.state);
    const headlessTools = [
      ...((await toolsForTurn?.({
        ownerUserId,
        agentId,
        initiator,
        threadId,
        runId,
      })) ?? []),
      ...(components
        ? await createHeadlessComponentTools({
            store: components.store,
            botId: agentId,
            ownerUserId,
            initiator,
            ...(components.auditStore
              ? { auditStore: components.auditStore }
              : {}),
          })
        : []),
    ];
    // 工作流步骤的工具约束（workflows/policy.ts）：被禁止的无头工具不给模型。
    const allowedHeadless = filterHeadlessForWorkflow(initiator, headlessTools);
    headlessTools.splice(0, headlessTools.length, ...allowedHeadless);
    if (!continueUnfinishedWork) {
      const withoutFollowUps = headlessTools.filter(
        (tool) => tool.definition.name !== "schedule_follow_up",
      );
      headlessTools.splice(0, headlessTools.length, ...withoutFollowUps);
    }
    if (headlessTools.length > 0)
      agent.use(new HeadlessToolsMiddleware(headlessTools, initiator));
    if (signal?.aborted) throw new Error("The headless turn was cancelled.");

    const input: RunAgentInput = {
      threadId,
      runId,
      messages,
      state: agent.state,
      tools: headlessTools
        .filter((tool) => !tool.hidden)
        .map((tool) => tool.definition),
      context: continuation?.snapshot.context ?? [],
      forwardedProps: effectiveForwardedProps,
      ...(continuation
        ? {
            resume: [
              {
                interruptId: continuation.snapshot.toolCallId,
                status: "resolved" as const,
                payload: continuation.result.content,
              },
            ],
          }
        : {}),
    };

    /*
     * The reply is recovered by diffing the agent, because the runner throws away what `runAgent`
     * returns (`intelligence.mjs:309` awaits it and discards the `RunAgentResult`), so `newMessages`
     * is unreachable from out here. This is the before-picture.
     */
    const before = new Set(agent.messages.map((message) => message.id));
    const chunks: string[] = [];
    let executedToolCount = 0;
    let hasToolErrors = false;
    let successfulToolCalls = 0;
    const toolErrors: string[] = [];
    const silentOutcome: { value: { kind: "silent"; reason?: string } | null } =
      { value: null };
    // 流式前缀每 token 只做 O(1) 拼接与有界门控（OpenBot #42046 同族）：已完成消息拼好的前缀缓存起来，
    // 门控一旦放行就锁存，不再对累计全文反复 trim/regex。
    let streamedChunksPrefix = "";
    let streamGatePassed = false;
    const spoken = agent.subscribe({
      onTextMessageEndEvent: ({ textMessageBuffer }) => {
        if (textMessageBuffer.length > 0) {
          chunks.push(textMessageBuffer);
          streamedChunksPrefix = streamedChunksPrefix
            ? `${streamedChunksPrefix}\n\n${textMessageBuffer}`
            : textMessageBuffer;
        }
      },
      // The buffer is the message before this delta, so the delta is appended to report it.
      ...(onText
        ? {
            onTextMessageContentEvent: ({
              event,
              textMessageBuffer,
            }: {
              event: { delta: string };
              textMessageBuffer: string;
            }) => {
              const current = `${textMessageBuffer}${event.delta}`;
              const candidate = streamedChunksPrefix
                ? `${streamedChunksPrefix}\n\n${current}`
                : current;
              if (
                !streamGatePassed &&
                canFlushStreamingPrefix(
                  candidate,
                  turnContext,
                  executedToolCount === 0,
                )
              ) {
                streamGatePassed = true;
              }
              if (streamGatePassed) onText(candidate);
            },
          }
        : {}),
    });

    // The lease this turn holds itself; a runner that owns the thread lease needs none.
    const leases = runner.ownsThreadLease ? undefined : options.leases;
    try {
      if (!runner.ownsThreadLease) {
        if (!leases)
          throw new Error("This conversation runner requires a lease adapter.");
        await leases.acquire({
          threadId,
          runId,
          userId: ownerUserId,
          agentId,
          ttlSeconds: lockTtlSeconds,
        });
      }
    } catch (error) {
      spoken.unsubscribe();
      throw error;
    }

    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof executionDeadline> | undefined;
    let capacityState: "waiting" | "admitted" = "admitted";
    let quotaWaiting = false;
    let backstop: ReturnType<typeof setTimeout> | undefined;
    let heartbeatError: unknown;
    let waiting: HeadlessToolSuspension | undefined;
    /** Whether the deadline stopped this turn. See the throw below the `finally`. */
    let stopped = false;
    /**
     * `stopCanonicalRun`'s shape (`channel-manager.mjs:222-229`): one promise for the whole turn,
     * not one per caller. Both the heartbeat-reject path and the deadline path call `stopTurn`, and
     * without the `??=` each would issue its own `runner.stop`, which is two stops racing each other
     * for one run id. The seam note above about the acquire echo applies here too: if this file ever
     * adopts the acquired `threadId`/`runId` instead of minting its own, it must guard the echo the
     * way `run.mjs:94` does — `lock.threadId || threadId` — before trusting it, not use it bare.
     */
    let stopPromise: Promise<boolean | undefined> | undefined;
    let cancelTurn: (() => void) | undefined;
    const awaitsExecutionStop = () => agentAcknowledgesStop(agent);

    const clearHeartbeat = () => {
      if (heartbeat === undefined) return;
      clearInterval(heartbeat);
      heartbeat = undefined;
    };

    /** Stop this exact run, both ends: the agent's own abort and the runner's stop flag. */
    const stopTurn = () => {
      try {
        agent.abortRun();
      } catch {
        // An agent that cannot be aborted must not stop us telling the runner to give up. The
        // reason it refused is not actionable here and `runner.stop` is the half that matters:
        // it sets `stopRequested`, which is what makes `finalizeRunEvents` close the run as
        // stopped rather than leaving it open for ever on the platform.
      }
      stopPromise ??= runner.stop({ threadId, runId }).catch(() => undefined);
    };

    if (leases)
      heartbeat = setInterval(() => {
        void leases
          .renew({ threadId, runId, ttlSeconds: lockTtlSeconds })
          .catch((error: unknown) => {
            if (heartbeat === undefined) return;
            /*
             * A lock we no longer hold means somebody else is in this thread — the person, most
             * likely, having just typed something. Continuing would write this turn's events into
             * their run, so the turn is stopped and the failure is raised rather than recovered.
             */
            clearHeartbeat();
            heartbeatError = error;
            stopTurn();
          });
      }, heartbeatMs);
    // So a heartbeat that is still pending cannot hold a one-shot process open.
    heartbeat?.unref?.();

    try {
      // Cancellation may arrive while acquiring the lock. Stopping a runner that has not
      // started is a no-op; reject here so no new work starts after cancellation.
      if (signal?.aborted) throw new Error("The headless turn was cancelled.");
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelTurn = () => {
          stopTurn();
          if (!awaitsExecutionStop())
            reject(new Error("The headless turn was cancelled."));
        };
        signal?.addEventListener("abort", cancelTurn, { once: true });
        if (signal?.aborted) cancelTurn();
      });
      const completed = new Promise<void>((resolve, reject) => {
        let terminal: Error | undefined;
        runner
          .run({
            threadId,
            agent,
            input,
            persistedInputMessages,
            ...(onAdmitted ? { onAdmitted } : {}),
            join: false,
            execution: executionClass(
              initiator,
              Boolean(suppliedForwardedProps?.chisabotWorkerDelivery),
            ),
            ...(continuation
              ? { continuationRunId: continuation.snapshot.runId }
              : {}),
          })
          .subscribe({
            /*
             * RUN_ERROR THROUGH `next` IS TERMINAL. The Intelligence runner reports a failed run by
             * emitting RUN_ERROR and then COMPLETING the observable (`intelligence.mjs:317-340`) —
             * `error` is only for a socket or durability failure. A RUN_ERROR not caught here would
             * therefore arrive as a successful completion, and the turn would look like a Bot that
             * answered with nothing.
             */
            next: (event) => {
              if (
                event.type === EventType.CUSTOM &&
                "name" in event &&
                event.name === "chisabot.capacity"
              ) {
                const status = (
                  event as BaseEvent & { value?: { status?: string } }
                ).value?.status;
                capacityState = status === "queued" ? "waiting" : "admitted";
                deadline?.state(
                  quotaWaiting || capacityState === "waiting"
                    ? "waiting"
                    : "admitted",
                );
              }
              if (
                event.type === EventType.CUSTOM &&
                "name" in event &&
                event.name === "chisabot.quota-wait"
              ) {
                /*
                 * 限额 / 冷却等待（R4-4.1）：等配额不是卡住——暂停倒计时（与 capacity_wait 同一
                 * 语义），链式兜底落定（end）后恢复。否则一个 10 分钟的配额冷却会被 deadline
                 * 半途杀掉，模型却本来能自己恢复。
                 */
                const wait = (
                  event as BaseEvent & { value?: { phase?: string } }
                ).value;
                quotaWaiting = wait?.phase !== "end";
                deadline?.state(
                  quotaWaiting || capacityState === "waiting"
                    ? "waiting"
                    : "admitted",
                );
              }
              if (
                event.type === EventType.CUSTOM &&
                event.name === "chisabot.headless.waiting"
              ) {
                const value = event.value as HeadlessWaiting & {
                  message?: string;
                };
                waiting = new HeadlessToolSuspension(
                  value.message ?? "The turn is waiting for human input.",
                  value,
                );
              }
              if (event.type === EventType.TOOL_CALL_START) {
                executedToolCount += 1;
              }
              if (event.type === EventType.TOOL_CALL_RESULT) {
                const content = (event as BaseEvent & { content?: unknown })
                  .content;
                if (isToolFailureContent(content)) {
                  hasToolErrors = true;
                  toolErrors.push(
                    typeof content === "string"
                      ? content.slice(0, 500)
                      : JSON.stringify(content).slice(0, 500),
                  );
                } else {
                  successfulToolCalls += 1;
                }
              }
              if (event.type === EventType.RUN_FINISHED) {
                const meta = (
                  event as BaseEvent & {
                    metadata?: {
                      replyGate?: { kind?: unknown; reason?: unknown };
                    };
                  }
                ).metadata?.replyGate;
                if (meta?.kind === "silent") {
                  silentOutcome.value = {
                    kind: "silent",
                    reason:
                      typeof meta.reason === "string" ? meta.reason : undefined,
                  };
                }
              }
              if (event.type !== EventType.RUN_ERROR || terminal) return;
              const message =
                "message" in event && typeof event.message === "string"
                  ? event.message
                  : "The routine's turn failed.";
              terminal = new Error(message);
              terminal.name = "RoutineTurnRunError";
            },
            error: reject,
            complete: () => {
              if (terminal) reject(terminal);
              else resolve();
            },
          });
      });

      const timeout = new Promise<never>((_resolve, reject) => {
        deadline = executionDeadline(turnTimeoutMs, () => {
          stopped = true;
          stopTurn();
          if (!awaitsExecutionStop())
            backstop = setTimeout(() => {
              reject(
                new Error(
                  `The routine's turn did not finish within ${Math.round(turnTimeoutMs / 1000)}s and could not be stopped.`,
                ),
              );
            }, abortGraceMs);
          backstop?.unref?.();
        });
        deadline.state(capacityState);
      });

      await Promise.race([completed, timeout, cancelled]);
    } finally {
      /*
       * THE SINGLE MOST IMPORTANT LINES IN THIS FILE, on every exit path — success, a thrown run, the
       * deadline, a failed heartbeat.
       *
       * While this lock is held, the person's next browser message is refused with 409 "Thread lock
       * denied" (`run.mjs:85-92`) for the whole TTL. A routine that fails quietly and leaks its lock
       * does not just fail: it locks somebody out of their own conversation, at three in the morning,
       * for a reason no screen explains. `.catch` because a cleanup that cannot be reached must not
       * replace the real failure with a second one — the TTL is the backstop for that case.
       */
      clearHeartbeat();
      if (cancelTurn) signal?.removeEventListener("abort", cancelTurn);
      if (signal?.aborted) await stopPromise;
      deadline?.cancel();
      if (backstop !== undefined) clearTimeout(backstop);
      spoken.unsubscribe();
      if (leases)
        await leases.release({ threadId, runId }).catch(() => undefined);
    }
    if (signal?.aborted) throw new Error("The headless turn was cancelled.");

    // Raised after the lock is released, and ahead of any reply: a turn that lost its lock partway
    // through is not a turn that answered, however much text it produced first. `stopPromise` is
    // awaited first — the reference's own order (`channel-manager.mjs:311-313`) — so a stop this
    // path itself requested has actually settled before we report on it, not just been requested.
    if (heartbeatError !== undefined) {
      await stopPromise;
      throw heartbeatError;
    }

    /*
     * And the same for a turn the deadline stopped, even when the abort worked and the run then
     * completed inside the grace window. A stopped run is a truncated one: whatever text it had
     * reached is half a sentence, and returning it here would post it into the channel as the answer
     * and close the firing as a success.
     */
    if (stopped) {
      await stopPromise;
      throw new Error(
        `The routine's turn was stopped after ${Math.round(turnTimeoutMs / 1000)}s.`,
      );
    }
    if (waiting) throw waiting;

    const added = agent.messages.filter((message) => !before.has(message.id));
    const said = added
      .map(assistantText)
      .filter((text): text is string => text !== undefined);
    // The diff first, the streamed chunks as the fallback: the diff is what was persisted, which is
    // what the person will read in the channel, and the chunks are only what went past.
    const replyText = (said.length > 0 ? said : chunks).join("\n\n");

    /*
     * An interrupt is an unfinished turn with nobody to ask, and it is checked BEFORE the empty-reply
     * case below. A turn that interrupted before saying anything has both conditions true at once,
     * and only one sentence can go on the run row and into the channel: "finished without saying
     * anything" would be a lie about a turn that in fact stopped to ask a question. The Bot stopped
     * to put a question to a person who is not there, so whatever it said first is half of an
     * exchange. Posting it as the answer would be the worst of the options: the routine would read as
     * successful and the channel would carry a reply that is waiting on something.
     */
    // The waiting details, when the CUSTOM event did not survive the trip, ride on the interrupt.
    const carried = agent.pendingInterrupts
      .map((interrupt) => interrupt.metadata?.[CHISABOT_WAITING_METADATA])
      .find(
        (value): value is HeadlessWaiting & { message?: string } =>
          !!value &&
          typeof value === "object" &&
          typeof value.kind === "string",
      );
    if (carried)
      throw new HeadlessToolSuspension(
        carried.message ?? "The turn is waiting for human input.",
        carried,
      );
    if (agent.pendingInterrupts.length > 0) {
      throw new Error(
        "The turn stopped to ask a question, and a routine has nobody to ask.",
      );
    }
    const drawn = drawnComponents(added);
    const toolStats = {
      attempted: executedToolCount,
      succeeded: successfulToolCalls,
      failed: toolErrors.length,
      incomplete: Math.max(0, executedToolCount - successfulToolCalls - toolErrors.length),
      errors: toolErrors,
    };
    if (silentOutcome.value) {
      return {
        replyText: "",
        ...(drawn.length > 0 ? { components: drawn } : {}),
        silent: true,
        ...(silentOutcome.value.reason
          ? { silentReason: silentOutcome.value.reason }
          : {}),
        toolStats,
      };
    }
    if (replyText.length === 0) {
      /*
       * 「被吵醒但没新事」允许沉默（竞品借鉴 N1.3，OpenBot #41133/#41122 同形态）：
       * 例程 / 唤醒回合里模型查看后认为无事可报、一字未说，是正常降噪而不是故障——
       * 记 silent 收尾（wakeup/schedule_no_update），不写失败、不打扰人。触发上下文之外的
       * 空回答照旧算失败（人对人说话不应吞掉）。
       */
      if (
        turnContext.kind === "conversation" &&
        (turnContext.trigger === "wake_up" ||
          (turnContext.trigger === "schedule" &&
            scheduleProp?.manual !== true)) &&
        !hasToolErrors
      ) {
        return {
          replyText: "",
          ...(drawn.length > 0 ? { components: drawn } : {}),
          silent: true,
          silentReason:
            turnContext.trigger === "wake_up"
              ? "wakeup_no_update"
              : "schedule_no_update",
          toolStats,
        };
      }
      throw new Error("The turn finished without saying anything.");
    }

    const gateDecision = evaluateReplyGate(
      {
        turnId: runId,
        context: turnContext,
        candidateText: replyText,
        userText: instruction,
        executedToolCount,
        hasToolsAvailable: false,
        hasToolErrors,
        manual: scheduleProp?.manual === true,
      },
      defaultTurnRetryClaimLedger,
    );
    if (gateDecision.kind === "failed") {
      throw new Error(gateDecision.reason);
    }
    if (gateDecision.kind === "silent") {
      return {
        replyText: "",
        ...(drawn.length > 0 ? { components: drawn } : {}),
        silent: true,
        silentReason: gateDecision.reason,
        toolStats,
      };
    }

    const publishedText =
      gateDecision.kind === "publish" ? gateDecision.text : replyText;
    /*
     * failover 可见性（竞品借鉴 R3-2.1）：IM / 例程这些没有对话转录淡色小字的 surface，
     * 换了备用模型要在回答末尾明说一行——否则用户以为还在原模型上跑。web surface 已由
     * RUN_FINISHED 的 metadata.modelFallback 覆盖，这里不重复。
     */
    const fallbackUse = usedFallbacks[0];
    const noticeNeeded =
      fallbackUse !== undefined &&
      turnContext.kind === "conversation" &&
      turnContext.surface === "im";
    const finalText = noticeNeeded
      ? `${publishedText}\n\n（${fallbackNotice({ to: fallbackUse.to, reason: fallbackUse.reason })}）`
      : publishedText;
    return drawn.length > 0
      ? { replyText: finalText, components: drawn, toolStats }
      : { replyText: finalText, toolStats };
  };
  const runWithFallbackCapture = (
    input: Parameters<TurnRunner>[0],
    usedFallbacks: FallbackUse[],
  ) => run(input, usedFallbacks);
  return (input) =>
    withModelConnectionScope(() => {
      const usedFallbacks: FallbackUse[] = [];
      return chainFallbackListener(
        (use) => {
          if (usedFallbacks.length < 4) usedFallbacks.push(use);
        },
        () => runWithFallbackCapture(input, usedFallbacks),
      );
    });
}

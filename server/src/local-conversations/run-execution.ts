import {
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type Message,
} from "@ag-ui/client";
import {
  conversationCommandId,
  regenerationRevision,
} from "../../../shared/conversation-command";
import type {
  ActiveToolSummary,
  TurnHandoffEventPayload,
} from "../../../shared/interaction-protocol";
import {
  readMessageCreatedAt,
  stampMessageCreatedAt,
  withMessageCreatedAt,
} from "../../../shared/message-timestamp";
import {
  isStoppedEmptyReplyId,
  STOPPED_EMPTY_REPLY_TEXT,
  stoppedEmptyReplyMessageId,
} from "../../../shared/stopped-reply";
import type { RunTimer } from "../agents/run-timing";
import { buildStopSummaryFromDb } from "../agents/stop-summary";
import { withConfirmTurn, withToolAbort } from "../confirmations/context";
import { createExecutionCapacity } from "../conversations/capacity";
import { createConversationCommands } from "../conversations/commands";
import {
  agentAcknowledgesStop,
  assertNever,
  assertSettlementInvariant,
  decideFinalSettlement,
  decideInboxPauseGate,
  decideRecoveryAdmission,
  type FinalSettlementPlan,
  normalizeDshJournalStatus,
  normalizeLocalRunStatus,
  type ProjectionCommitState,
  readExecutionSettlement,
  type StopIntent,
} from "../conversations/dsh-settlement-kernel";
import { stripInboxContext } from "../conversations/inbox-message";
import type { DemotionMode } from "../conversations/mid-turn-control";
import { createDshRunJournal } from "../conversations/run-journal";
import {
  type AgentRunnerRunRequest,
  createEventLifecycles,
  createRunEventFinalizer,
} from "../conversations/runner";
import { logger } from "../lib/logger";
import {
  capMessagesSnapshotEvent,
  stripWaitingContinuationMessages,
} from "../lib/wire-events";
import {
  GENERIC_FAILURE,
  publicError,
  publicErrorMessage,
  redactPublicText,
} from "../public-error";
import {
  anchorsPresent,
  isWorkerResult,
  newSteerSession,
  type ThreadInbox,
  type TranscriptInjection,
  WORKER_RESULT_MARKER,
  weaveMessages,
  withSteering,
} from "../thread-inbox";
import { dropTombstoned, nextThreadTruncationRevision, tombstones } from "../thread-truncate";
import {
  createTurnOriginContext,
  withTurnOriginContext,
} from "../workers/origin-context";
import type { LocalConversationClient } from "./conversation-client";
import type { ConversationStore } from "./conversation-store";
import {
  applyAssistantOriginMetadata,
  createDeliveryOriginLedger,
} from "./delivery-origins";
import {
  applyAssistantTimestamps,
  eventWithCreatedAt,
  eventWithMetadata,
  LocalConversationError,
  mergeConversationMessages,
  prepareConversationMessages,
  stampTurnInputMessages,
} from "./message-preparation";
import {
  type ActiveRun,
  afterStopGrace,
  type CapturedEventHint,
  createIncrementalMessageCapture,
  DELTA_FLUSH_MS,
  type DemoteTarget,
  deltaCoalesceKey,
  type FrontendRelay,
  MAX_RUN_WALL_MS,
  MAX_SEGMENTS,
  type PendingQueuedDrain,
  quietAgUiFailure,
  SNAPSHOT_CHECKPOINT_MS,
  STOP_GRACE_MS,
  stoppedTurnHasAnswer,
} from "./run-support";
export type RunExecutionHost = {
  readonly active: Map<string, ActiveRun>;
  readonly frontend: Map<string, FrontendRelay>;
  readonly observers: Map<string, Set<(event: BaseEvent) => void>>;
  readonly store: ConversationStore;
  readonly client: LocalConversationClient;
  readonly inbox: ThreadInbox;
  readonly onRunCommitted?:
    | ((event: {
        threadId: string;
        runId: string;
        pendingQueuedDrain?: PendingQueuedDrain;
      }) => void)
    | undefined;
  readonly onPostDemoteHandoff?:
    | ((event: {
        threadId: string;
        runId: string;
        demoteTarget: DemoteTarget;
      }) => void)
    | undefined;
  readonly activateStagingWorkerInTx?:
    | ((
        tx: {
          unsafe: <T = unknown>(sql: string, params?: unknown[]) => Promise<T>;
        },
        workerId: string,
        mode: DemotionMode,
      ) => Promise<void>)
    | undefined;
  readonly discardStagingWorker?:
    | ((workerId: string, reason: string) => Promise<void>)
    | undefined;
  readonly prepareQueuedDrain?:
    | ((
        threadId: string,
        ownerUserId: string,
      ) => Promise<PendingQueuedDrain | null>)
    | undefined;
  readonly hasQueueDrainer?: (() => boolean) | undefined;
  clearFrontend(threadId: string): FrontendRelay | undefined;
  closeFrontend(
    threadId: string,
    relay: FrontendRelay,
    outcome: "owed" | "stopped",
    recordStop?: boolean,
  ): Promise<void>;
  pendingFrontend(
    entry: ActiveRun,
    tools: readonly { name: string }[],
  ): string[];
  steerActive(
    threadId: string,
    message: Message,
    options?: { mode?: "steer" | "queue" },
  ): Promise<{ action: "cut" | "next-step" | "segment-cut" | "queued" }>;
};

export async function executeRun(
  host: RunExecutionHost,
  request: AgentRunnerRunRequest,
  entry: ActiveRun,
  timer: RunTimer,
): Promise<void> {
  const { threadId, agent, input } = request;
  let started = false;
  let stopIntent: StopIntent = "none";
  const readStopIntent = (): StopIntent => stopIntent;
  let projection: ProjectionCommitState = {
    kind: "uncommitted",
    reason: "not_prepared",
  };
  let finalSettlementPlan: FinalSettlementPlan | undefined;
  let streamError: unknown;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let persistenceError: unknown;
  let terminal = false;
  let runStarted = false;
  let failed = false;
  let durableWrites = Promise.resolve();
  let lastSequence = 0n;
  let deltaCooldownTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingDelta:
    | {
        key: string;
        maxLiveOrder: number;
        event: BaseEvent & { delta: string };
      }
    | undefined;
  let checkpointTimer: ReturnType<typeof setTimeout> | undefined;
  let checkpointing = true;
  type CaptureWatermark = {
    order: number;
    messages: Message[];
    state: unknown;
    injections: TranscriptInjection[];
    persistedTranscriptMessages: Message[];
  };
  const pendingCaptures: CaptureWatermark[] = [];
  let latestCommitted:
    | {
        messages: Message[];
        state: unknown;
        sequence: bigint;
        injections: TranscriptInjection[];
        persistedTranscriptMessages: Message[];
      }
    | undefined;
  let maxCommittedOrder = 0;
  let lastSnapshotSignature: string | undefined;
  const snapshotSignature = (
    messages: readonly Message[],
    state: unknown,
  ): string => `${JSON.stringify(messages)}\n${JSON.stringify(state)}`;
  const finalizer = createRunEventFinalizer();
  const newMessages: Message[] = [];
  const assistantCreatedAt = new Map<string, string>();
  const deliveryOrigins = createDeliveryOriginLedger(
    input.forwardedProps,
    input.messages,
  );
  entry.onDeliveryInjected = (message) => {
    deliveryOrigins.recordBatch(undefined, [message]);
  };
  const turnOriginContext = createTurnOriginContext(input.messages);
  const enrichAssistantMessages = (messages: readonly Message[]) =>
    applyAssistantOriginMetadata(
      applyAssistantTimestamps(messages, assistantCreatedAt),
      deliveryOrigins.boundMap(),
    );
  let prepared = prepareConversationMessages([], [], []);
  let inputPrepared = false;
  /** 段与段之间扣下的 RUN_FINISHED：还要接着跑就丢掉，最后一段的才发出去。 */
  let heldFinish: BaseEvent | undefined;
  let segmenting = false;
  let segFinalizer = createRunEventFinalizer();
  /** 智能体最近一次报告的消息列表（不含插话）。 */
  let latest: Message[] = [];
  let latestState: unknown = structuredClone(agent.state);
  let lastRawStateRef: unknown = agent.state;
  const messageCapture = createIncrementalMessageCapture();
  let lastEventHint: CapturedEventHint | undefined;
  /** CB-104: output the runtime produces after Stop is dropped, never written or forwarded. */
  let lateDropped = 0;
  const dropLate = (kind: string): boolean => {
    if (!entry.stopped) return false;
    lateDropped += 1;
    if (lateDropped === 1)
      logger.warn(
        JSON.stringify({
          type: "local-run-late-output-dropped",
          threadId,
          runId: entry.runId,
          kind,
        }),
      );
    return true;
  };
  /** 已读进来、但它紧跟的工具结果还没到消息列表里的插话：等到了再推快照。 */
  let pendingNotices: string[][] = [];
  /** 被用户新指令打断的分段留下的半截助手消息：同一 run 只保留最后一段输出。 */
  const suppressedAssistantIds = new Set<string>();
  const suppressInterruptedAssistant = (
    messages: readonly Message[],
  ): Message[] => {
    if (suppressedAssistantIds.size === 0) return [...messages];
    let changed = false;
    const next: Message[] = [];
    for (const message of messages) {
      if (
        message.role === "assistant" &&
        suppressedAssistantIds.has(message.id)
      ) {
        const hasToolCalls =
          "toolCalls" in message &&
          Array.isArray(message.toolCalls) &&
          message.toolCalls.length > 0;
        if (hasToolCalls) {
          if (typeof message.content === "string" && message.content.length) {
            next.push({ ...message, content: "" });
            changed = true;
          } else {
            next.push(message);
          }
        } else {
          changed = true;
        }
        continue;
      }
      next.push(message);
    }
    return changed ? next : [...messages];
  };
  const woven = (messages: readonly Message[]) =>
    weaveMessages(messages, entry.injections);
  const persistVisible = (
    messages: readonly Message[],
    injections: readonly TranscriptInjection[] = entry.injections,
    persistedExtra: readonly Message[] = entry.persistedTranscriptMessages,
  ) => {
    const merged = weaveMessages(messages, injections);
    const withExtra = persistedExtra.length
      ? mergeConversationMessages(merged, persistedExtra)
      : merged;
    return suppressInterruptedAssistant(withExtra);
  };
  const notify = (event: BaseEvent) => {
    for (const listener of host.observers.get(threadId) ?? []) {
      try {
        listener(event);
      } catch {
        /* 旁听者出错不影响这一轮。 */
      }
    }
  };
  const canCommit = () => {
    const current = host.active.get(threadId);
    return current === entry && current.epoch === entry.epoch;
  };
  // AG-UI catches subscriber exceptions. Remember failed writes and stop the producer ourselves.
  const guarded = (action: () => Promise<unknown>): Promise<void> => {
    durableWrites = durableWrites.then(async () => {
      if (persistenceError) return;
      try {
        await action();
      } catch (error) {
        persistenceError = error;
        projection = {
          kind: "uncommitted",
          reason: "persistence_error",
          error,
        };
        try {
          agent.abortRun();
        } catch {
          /* Finalization reports the original write failure. */
        }
        if (!agentAcknowledgesStop(agent)) void agent.detachActiveRun();
      }
    });
    return durableWrites;
  };
  const armCheckpointTimer = () => {
    if (checkpointing && !checkpointTimer && latestCommitted) {
      checkpointTimer = setTimeout(() => {
        void flushCheckpoint();
      }, SNAPSHOT_CHECKPOINT_MS);
      checkpointTimer.unref?.();
    }
  };
  const recordDbWrite = (seq: bigint, liveOrder: number | undefined): void => {
    lastSequence = seq;
    if (liveOrder !== undefined) {
      entry.dbSeqToLiveOrder.set(seq, liveOrder);
      if (liveOrder > entry.flushedLiveOrderHighWater) {
        entry.flushedLiveOrderHighWater = liveOrder;
      }
      if (liveOrder > maxCommittedOrder) {
        maxCommittedOrder = liveOrder;
      }
      let promoted: CaptureWatermark | undefined;
      while (
        pendingCaptures.length > 0 &&
        (pendingCaptures[0]?.order ?? 0) <= maxCommittedOrder
      ) {
        promoted = pendingCaptures.shift();
      }
      if (promoted) {
        latestCommitted = {
          messages: promoted.messages,
          state: promoted.state,
          sequence: seq,
          injections: promoted.injections,
          persistedTranscriptMessages: promoted.persistedTranscriptMessages,
        };
        armCheckpointTimer();
      }
    }
  };
  const clearDeltaFlush = () => {
    if (deltaCooldownTimer) {
      clearTimeout(deltaCooldownTimer);
      deltaCooldownTimer = undefined;
    }
  };
  const flushPendingDelta = (): Promise<void> => {
    clearDeltaFlush();
    const batch = pendingDelta;
    pendingDelta = undefined;
    if (!batch || !canCommit()) return durableWrites;
    return guarded(async () => {
      if (!canCommit()) return;
      const seq = await host.store.append(threadId, entry.runId, batch.event);
      recordDbWrite(seq, batch.maxLiveOrder);
    });
  };
  entry.flushDurable = async () => {
    await flushPendingDelta();
    await durableWrites;
  };
  entry.freezeStopped = () => {
    messageCapture.reset();
    latest = structuredClone(latest) as Message[];
    latestState = structuredClone(latestState);
  };
  const emit = async (source: BaseEvent) => {
    let event = source;
    if (event.type === EventType.RUN_STARTED) {
      segFinalizer.observe({
        ...event,
        threadId,
        runId: entry.runId,
      } as BaseEvent);
      // 第二段起的 RUN_STARTED 不发：对用户来说这还是同一次回复。
      if (runStarted) return;
      event = {
        ...event,
        threadId,
        runId: entry.runId,
        input: { ...input, messages: newMessages, context: [], tools: [] },
      } as BaseEvent;
    } else if (event.type === EventType.RUN_FINISHED) {
      event = { ...event, threadId, runId: entry.runId } as BaseEvent;
      if (segmenting) {
        heldFinish = event;
        return;
      }
    } else if (
      event.type === EventType.RUN_ERROR &&
      segmenting &&
      entry.segmentInterrupted &&
      !entry.stopped
    ) {
      // 用户中途发来打断新指令主动中止了当前分段：吞掉取消产生的 RUN_ERROR，无缝进入下一段执行新指令。
      heldFinish = {
        type: EventType.RUN_FINISHED,
        threadId,
        runId: entry.runId,
      } as BaseEvent;
      return;
    }
    // Every RUN_ERROR — runtime, provider, interruption — is redacted before it is stored or sent.
    let deferredStopSummaryBase: string | undefined;
    if (event.type === EventType.TEXT_MESSAGE_START) {
      const start = event as BaseEvent & {
        messageId?: unknown;
        metadata?: { deliveryId?: unknown };
      };
      if (typeof start.messageId === "string" && start.messageId.length > 0) {
        const createdAt =
          assistantCreatedAt.get(start.messageId) ??
          readMessageCreatedAt(start) ??
          new Date().toISOString();
        assistantCreatedAt.set(start.messageId, createdAt);
        event = eventWithCreatedAt(event, createdAt);
        const explicitDeliveryId =
          typeof start.metadata?.deliveryId === "string"
            ? start.metadata.deliveryId
            : undefined;
        const boundOrigin = deliveryOrigins.bindAssistantMessage(
          start.messageId,
          explicitDeliveryId,
        );
        if (boundOrigin) {
          event = eventWithMetadata(event, boundOrigin);
        }
      }
    } else if (
      event.type === EventType.MESSAGES_SNAPSHOT &&
      (assistantCreatedAt.size > 0 || deliveryOrigins.boundMap().size > 0)
    ) {
      const snapshotEvent = event as BaseEvent & { messages?: unknown };
      if (Array.isArray(snapshotEvent.messages)) {
        const stamped = enrichAssistantMessages(
          snapshotEvent.messages as Message[],
        );
        if (stamped !== snapshotEvent.messages) {
          event = { ...snapshotEvent, messages: stamped } as BaseEvent;
        }
      }
    }
    if (event.type === EventType.RUN_ERROR) {
      const failure = event as BaseEvent & {
        code?: unknown;
        message?: unknown;
      };
      if (typeof failure.message === "string") {
        if (
          (entry.stopped || readStopIntent() === "recover_stop") &&
          failure.code === "DSH_RUN_CANCELLED"
        ) {
          deferredStopSummaryBase = failure.message;
        }
        event = {
          ...event,
          message: redactPublicText(failure.message) || GENERIC_FAILURE,
        } as BaseEvent;
      }
    }
    const preparedEvent = prepared.event(event);
    if (!preparedEvent || !canCommit()) return;
    const published = capMessagesSnapshotEvent(preparedEvent);
    const wireEvent = stripWaitingContinuationMessages(published);
    const isTerminal =
      published.type === EventType.RUN_FINISHED ||
      published.type === EventType.RUN_ERROR;
    if (isTerminal) {
      finalizer.observe(published);
      terminal = true;
      failed ||= published.type === EventType.RUN_ERROR;
      void flushPendingDelta();
      return guarded(async () => {
        if (!canCommit() || persistenceError) return;
        let finalPublished = published;
        let finalWireEvent = wireEvent;
        if (deferredStopSummaryBase !== undefined) {
          const summarized = await buildStopSummaryFromDb(host.store.database, {
            threadId,
            runId: entry.runId,
            baseMessage: deferredStopSummaryBase,
          });
          const message = redactPublicText(summarized) || GENERIC_FAILURE;
          finalPublished = { ...published, message } as BaseEvent;
          finalWireEvent = { ...wireEvent, message } as BaseEvent;
        }
        const sequence = await host.store.append(
          threadId,
          entry.runId,
          finalWireEvent,
        );
        recordDbWrite(sequence, undefined);
        entry.stream.next(finalPublished);
        entry.live.next({ sequence, event: finalWireEvent });
        notify(finalPublished);
      });
    }
    if (published.type !== EventType.RUN_STARTED) {
      segFinalizer.observe(published);
    }
    finalizer.observe(published);
    timer.observe(published);
    entry.lastEventAtMs = Date.now();
    if (
      published.type === EventType.TEXT_MESSAGE_CONTENT ||
      published.type === EventType.REASONING_MESSAGE_CONTENT
    ) {
      entry.hasEmittedFirstChunkInAttempt = true;
      if (published.type === EventType.TEXT_MESSAGE_CONTENT) {
        const delta = (published as unknown as { delta?: unknown }).delta;
        if (typeof delta === "string") {
          entry.visiblePartialText = (entry.visiblePartialText + delta).slice(
            -600,
          );
        }
      }
    } else if (published.type === EventType.TOOL_CALL_START) {
      const rawToolName = (published as unknown as { toolCallName?: unknown })
        .toolCallName;
      const toolName = typeof rawToolName === "string" ? rawToolName : "tool";
      const summary: ActiveToolSummary = {
        name: toolName,
        effect: "write",
        status: "running",
      };
      entry.recentTools = [summary, ...entry.recentTools].slice(0, 5);
    } else if (published.type === EventType.TOOL_CALL_RESULT) {
      const runningIdx = entry.recentTools.findIndex(
        (t) => t.status === "running",
      );
      if (runningIdx >= 0) {
        const currentTool = entry.recentTools[runningIdx];
        if (currentTool) {
          entry.recentTools[runningIdx] = { ...currentTool, status: "done" };
        }
      }
    }
    runStarted ||= published.type === EventType.RUN_STARTED;
    const liveOrder = ++entry.liveOrder;
    entry.stream.next(published);
    entry.live.next({ sequence: null, liveOrder, event: wireEvent });
    notify(published);
    if (published.type === EventType.RUN_STARTED) {
      void flushPendingDelta();
      void guarded(async () => {
        if (!canCommit()) return;
        const sequence = await host.store.append(
          threadId,
          entry.runId,
          published,
        );
        recordDbWrite(sequence, liveOrder);
        await createConversationCommands(host.store.database).status(
          threadId,
          entry.runId,
          "dispatched",
        );
        if (
          request.onAdmitted &&
          (await createDshRunJournal(host.store.database).get(
            threadId,
            entry.runId,
          ))
        )
          request.onAdmitted();
      });
      return;
    }
    const deltaKey = deltaCoalesceKey(published);
    if (deltaKey !== null) {
      const deltaText =
        "delta" in published && typeof published.delta === "string"
          ? published.delta
          : "";
      if (!deltaCooldownTimer && !pendingDelta) {
        void guarded(async () => {
          if (!canCommit()) return;
          const sequence = await host.store.append(
            threadId,
            entry.runId,
            published,
          );
          recordDbWrite(sequence, liveOrder);
        });
        deltaCooldownTimer = setTimeout(() => {
          deltaCooldownTimer = undefined;
          void flushPendingDelta();
        }, DELTA_FLUSH_MS);
        deltaCooldownTimer.unref?.();
        return;
      }
      if (pendingDelta && pendingDelta.key === deltaKey) {
        pendingDelta.event.delta += deltaText;
        pendingDelta.maxLiveOrder = liveOrder;
      } else {
        void flushPendingDelta();
        pendingDelta = {
          key: deltaKey,
          maxLiveOrder: liveOrder,
          event: {
            ...published,
            delta: deltaText,
          } as BaseEvent & { delta: string },
        };
      }
      if (!deltaCooldownTimer) {
        deltaCooldownTimer = setTimeout(() => {
          deltaCooldownTimer = undefined;
          void flushPendingDelta();
        }, DELTA_FLUSH_MS);
        deltaCooldownTimer.unref?.();
      }
      return;
    }
    void flushPendingDelta();
    void guarded(async () => {
      if (!canCommit()) return;
      const sequence = await host.store.append(
        threadId,
        entry.runId,
        wireEvent,
      );
      recordDbWrite(sequence, liveOrder);
    });
  };
  const clearCheckpoint = () => {
    clearTimeout(checkpointTimer);
    checkpointTimer = undefined;
    latestCommitted = undefined;
    pendingCaptures.length = 0;
  };
  const flushCheckpoint = () => {
    const checkpoint = latestCommitted;
    clearTimeout(checkpointTimer);
    checkpointTimer = undefined;
    latestCommitted = undefined;
    if (!checkpoint || !canCommit()) return durableWrites;
    const messages = prepared.project(
      enrichAssistantMessages(
        persistVisible(
          checkpoint.messages,
          checkpoint.injections,
          checkpoint.persistedTranscriptMessages,
        ),
      ),
    );
    const state = prepared.sanitize(checkpoint.state);
    const signature = snapshotSignature(messages, state);
    return guarded(() =>
      canCommit()
        ? signature === lastSnapshotSignature
          ? host.store.touchSnapshot(threadId, entry.runId, checkpoint.sequence)
          : host.store
              .snapshot(
                threadId,
                entry.runId,
                messages,
                state,
                checkpoint.sequence,
                { syncSearchIndex: false },
              )
              .then(() => {
                lastSnapshotSignature = signature;
              })
        : Promise.resolve(),
    );
  };
  /** 推一张带插话的完整快照给界面（幂等：同 id 的消息替换，不会重复）。 */
  const pushSnapshot = (messages: readonly Message[]) => {
    const snapshot = structuredClone(
      enrichAssistantMessages(persistVisible(messages)),
    ) as Message[];
    return emit({
      type: EventType.MESSAGES_SNAPSHOT,
      messages: snapshot,
    } as BaseEvent);
  };
  // Keep a frozen Stop boundary, but coalesce the expensive projection and database update.
  // Coverage belongs to the captured messages, never to a later SELECT max(sequence).
  const capture = (
    messages: readonly Readonly<Message>[],
    state: unknown,
    changed: { messagesChanged: boolean; stateChanged: boolean },
  ) => {
    if (dropLate("messages")) return Promise.resolve();
    const prev = messageCapture.current();
    const snapshotMessages =
      !changed.messagesChanged &&
      prev &&
      prev.length === messages.length &&
      (prev.length === 0 ||
        prev[prev.length - 1]?.id === messages[messages.length - 1]?.id)
        ? prev
        : messageCapture.capture(messages, lastEventHint);
    latest = snapshotMessages;
    if (changed.stateChanged || state !== lastRawStateRef) {
      lastRawStateRef = state;
      latestState = structuredClone(state);
    }
    if (checkpointing) {
      const order = entry.liveOrder;
      const watermark: CaptureWatermark = {
        order,
        messages: snapshotMessages,
        state: latestState,
        injections: [...entry.injections],
        persistedTranscriptMessages: [...entry.persistedTranscriptMessages],
      };
      if (order <= maxCommittedOrder) {
        pendingCaptures.length = 0;
        latestCommitted = {
          messages: watermark.messages,
          state: watermark.state,
          sequence: lastSequence,
          injections: watermark.injections,
          persistedTranscriptMessages: watermark.persistedTranscriptMessages,
        };
        armCheckpointTimer();
      } else {
        const lastPending = pendingCaptures[pendingCaptures.length - 1];
        if (lastPending && lastPending.order === order) {
          pendingCaptures[pendingCaptures.length - 1] = watermark;
        } else {
          pendingCaptures.push(watermark);
        }
      }
    }
    if (
      pendingNotices.length &&
      pendingNotices.every((anchors) => anchorsPresent(latest, anchors))
    ) {
      pendingNotices = [];
      void pushSnapshot(latest);
    }
    return durableWrites;
  };
  let ownerUserId = "";
  const steering = () =>
    newSteerSession(
      async () => {
        if (entry.stopped || !canCommit()) return [];
        return (
          await host.inbox.claim(threadId, entry.runId, {
            mode: "steer",
            isolateWorkerResult: true,
          })
        ).map((claimed) => claimed.message);
      },
      (messages, anchors) => {
        turnOriginContext.record(messages);
        deliveryOrigins.recordBatch(undefined, messages);
        for (const message of messages)
          entry.injections.push({ message, anchors });
        if (anchorsPresent(latest, anchors)) void pushSnapshot(latest);
        else pendingNotices.push(anchors);
      },
      async (delivery) => {
        if (!ownerUserId) return;
        const maxBody = 12_000;
        const trimmed =
          delivery.content.length > maxBody
            ? `${delivery.content.slice(0, maxBody)}\n…[后台工具结果已截断]`
            : delivery.content;
        const text =
          delivery.status === "completed"
            ? `${WORKER_RESULT_MARKER}bgtool:${delivery.toolCallId}:done⟧\n后台只读工具「${delivery.toolName}」已完成，真实结果如下：\n${trimmed}`
            : `${WORKER_RESULT_MARKER}bgtool:${delivery.toolCallId}:failed⟧\n后台只读工具「${delivery.toolName}」执行失败：${delivery.error ?? trimmed}`;
        const originTaskId = `bgtool:${delivery.toolCallId}`;
        const originTaskTitle = `后台工具「${delivery.toolName}」`;
        const message = stampMessageCreatedAt({
          id: originTaskId,
          role: "user",
          content: text,
          metadata: {
            ...(delivery.originMessageId
              ? { replyToMessageId: delivery.originMessageId }
              : {}),
            ...(delivery.originMessageExcerpt
              ? { replyToExcerpt: delivery.originMessageExcerpt }
              : {}),
            originTaskId,
            originTaskTitle,
            chisabotBackgroundToolResult: {
              toolCallId: delivery.toolCallId,
              toolName: delivery.toolName,
              status: delivery.status,
              originMessageId: delivery.originMessageId ?? null,
              originMessageExcerpt: delivery.originMessageExcerpt ?? null,
            },
          },
        } as Message);
        const inserted = await host.inbox
          .enqueue({
            threadId,
            ownerUserId,
            message,
            kind: "worker_result",
            deliveryMode: "steer",
          })
          .catch(() => false);
        if (inserted && host.active.get(threadId) === entry && !entry.stopped) {
          await host.steerActive(threadId, message).catch(() => {});
        }
      },
    );
  const finalize = async (interruptionMessage?: string) => {
    checkpointing = false;
    clearCheckpoint();
    // A stopped run closes on what was accepted before Stop, not on whatever the runtime added later.
    let closed = entry.stopped
      ? (structuredClone(latest) as Message[])
      : undefined;
    if (closed) agent.setMessages(closed);
    if (heldFinish && !terminal) {
      const finish = heldFinish;
      heldFinish = undefined;
      if (entry.demoteTarget && !entry.stopped) {
        const handoffPayload: TurnHandoffEventPayload = {
          threadId,
          kind: "demoted_to_background",
          messageId: entry.demoteTarget.replacedByMessageId,
          fromRunId: entry.runId,
          fromMessageId: entry.originMessageId,
          toWorkerId: entry.demoteTarget.workerId,
          workerId: entry.demoteTarget.workerId,
          workerTitle: entry.demoteTarget.title ?? null,
          demotionMode: entry.demoteTarget.mode,
          nextRunId: entry.demoteTarget.nextRunId ?? null,
          commandId: entry.demoteTarget.commandId ?? null,
          rationaleZh: entry.demoteTarget.rationaleZh ?? null,
          canRestoreToBackground: false,
          overrideEligible: Boolean(entry.demoteTarget.workerId),
          ...(entry.demoteTarget.workerId
            ? {
                overrideAction: "stop_demoted_worker" as const,
                overrideExpiresAt: Date.now() + 15_000,
              }
            : {}),
        };
        await emit({
          type: EventType.CUSTOM,
          name: "chisabot.turn.handoff",
          value: handoffPayload,
        } as BaseEvent);
      } else if (
        !entry.stopped &&
        !failed &&
        !persistenceError &&
        !host.pendingFrontend(entry, input.tools).length &&
        host.prepareQueuedDrain
      ) {
        const planned = await host
          .prepareQueuedDrain(threadId, ownerUserId)
          .catch(() => null);
        if (planned) {
          entry.pendingQueuedDrain = planned;
          await emit({
            type: EventType.CUSTOM,
            name: "chisabot.queue.draining",
            value: {
              threadId,
              itemId: planned.itemId,
              nextRunId: planned.nextRunId,
              commandId: planned.commandId,
              message: planned.message,
            },
          } as BaseEvent);
        }
      }
      await emit(finish);
    }
    if (!runStarted && !terminal)
      await emit({
        type: EventType.RUN_STARTED,
        threadId,
        runId: entry.runId,
      } as BaseEvent);
    const isDemotedExit = Boolean(entry.demoteTarget) && !entry.stopped;
    const stopRequested =
      !isDemotedExit && (entry.stopped || readStopIntent() === "recover_stop");
    if (isDemotedExit && !terminal) {
      // Close any open streaming blocks/tools cleanly with calm demotion settlement (never RUN_ERROR).
      for (const closing of finalizer.finalize({
        stopRequested: false,
        protocolVersion: input.protocolVersion,
      })) {
        if (
          closing.type === EventType.RUN_FINISHED ||
          closing.type === EventType.RUN_ERROR
        ) {
          continue;
        }
        if (closing.type === EventType.TOOL_CALL_RESULT) {
          const result = closing as BaseEvent & {
            messageId: string;
            toolCallId: string;
            content: string;
          };
          const demoteContent = "已转入后台子代理继续执行。";
          const merged = mergeConversationMessages(closed ?? agent.messages, [
            {
              id: result.messageId,
              role: "tool",
              content: demoteContent,
              toolCallId: result.toolCallId,
            },
          ]);
          if (closed) closed = merged;
          agent.setMessages(merged);
          await emit({ ...closing, content: demoteContent } as BaseEvent);
          continue;
        }
        await emit(closing);
      }
      const handoffPayload: TurnHandoffEventPayload = {
        threadId,
        kind: "demoted_to_background",
        messageId: entry.demoteTarget?.replacedByMessageId ?? "",
        fromRunId: entry.runId,
        fromMessageId: entry.originMessageId,
        toWorkerId: entry.demoteTarget?.workerId ?? null,
        workerId: entry.demoteTarget?.workerId ?? null,
        workerTitle: entry.demoteTarget?.title ?? null,
        demotionMode: entry.demoteTarget?.mode ?? null,
        nextRunId: entry.demoteTarget?.nextRunId ?? null,
        commandId: entry.demoteTarget?.commandId ?? null,
        rationaleZh: entry.demoteTarget?.rationaleZh ?? null,
        canRestoreToBackground: false,
        overrideEligible: Boolean(entry.demoteTarget?.workerId),
        ...(entry.demoteTarget?.workerId
          ? {
              overrideAction: "stop_demoted_worker" as const,
              overrideExpiresAt: Date.now() + 15_000,
            }
          : {}),
      };
      await emit({
        type: EventType.CUSTOM,
        name: "chisabot.turn.handoff",
        value: handoffPayload,
      } as BaseEvent);
      await emit({
        type: EventType.RUN_FINISHED,
        threadId,
        runId: entry.runId,
        metadata: {
          demotedToWorkerId: entry.demoteTarget?.workerId ?? null,
          reason: "demoted_to_background",
        },
      } as BaseEvent);
    }
    if (stopRequested && !terminal) {
      /*
       * CB-150 backstop for runtimes that honour Stop by simply ending the stream (no terminal
       * event for the in-band guard to see). This runs before the finalizer synthesizes the
       * cancelled terminal below, so live replay, persistence and reload all keep the explanation
       * in the right order. Runtimes that already emitted a stopped terminal are handled upstream
       * by guaranteeFinalAnswer; if that sentence is present here, this is a no-op.
       */
      const noticeId = stoppedEmptyReplyMessageId(entry.runId);
      const base = closed ?? agent.messages;
      if (
        !base.some((message) => isStoppedEmptyReplyId(message.id)) &&
        !stoppedTurnHasAnswer(base, noticeId)
      ) {
        const noticeCreatedAt = new Date().toISOString();
        assistantCreatedAt.set(noticeId, noticeCreatedAt);
        const notice = withMessageCreatedAt(
          {
            id: noticeId,
            role: "assistant",
            content: STOPPED_EMPTY_REPLY_TEXT,
          } as Message,
          noticeCreatedAt,
        );
        const merged = mergeConversationMessages(base, [notice]);
        if (closed) closed = merged;
        else agent.setMessages(merged);
        await emit({
          type: EventType.TEXT_MESSAGE_START,
          messageId: noticeId,
          role: "assistant",
          metadata: { createdAt: noticeCreatedAt },
        } as BaseEvent);
        await emit({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: noticeId,
          delta: STOPPED_EMPTY_REPLY_TEXT,
        } as BaseEvent);
        await emit({
          type: EventType.TEXT_MESSAGE_END,
          messageId: noticeId,
        } as BaseEvent);
      }
    }
    let resolvedInterruption = interruptionMessage;
    if (stopRequested && !terminal && !resolvedInterruption) {
      resolvedInterruption = await buildStopSummaryFromDb(host.store.database, {
        threadId,
        runId: entry.runId,
        baseMessage: "用户已停止这一轮。",
      });
    }
    for (const event of finalizer.finalize({
      stopRequested,
      protocolVersion: input.protocolVersion,
      ...(resolvedInterruption
        ? { interruptionMessage: resolvedInterruption }
        : {}),
    })) {
      // Synthetic results answer interrupted tools in both the transcript and replay stream.
      if (event.type === EventType.TOOL_CALL_RESULT) {
        const result = event as BaseEvent & {
          messageId: string;
          toolCallId: string;
          content: string;
        };
        const merged = mergeConversationMessages(closed ?? agent.messages, [
          {
            id: result.messageId,
            role: "tool",
            content: result.content,
            toolCallId: result.toolCallId,
          },
        ]);
        if (closed) closed = merged;
        agent.setMessages(merged);
      }
      await emit(event);
    }
    // Stopped/edited state snapshot may already exist. Flush coalesced deltas before finalizing.
    await flushPendingDelta();
    await durableWrites;
    // An admission refusal has no new execution snapshot. In particular, a stale paused
    // resend must not replace the saved transcript with an uninitialized agent's messages.
    if (!inputPrepared) {
      projection = { kind: "uncommitted", reason: "not_prepared" };
    } else if (!canCommit()) {
      projection = { kind: "uncommitted", reason: "cannot_commit" };
    } else if (persistenceError) {
      projection = {
        kind: "uncommitted",
        reason: "persistence_error",
        error: persistenceError,
      };
    } else {
      await host.store.snapshot(
        threadId,
        entry.runId,
        prepared.project(
          enrichAssistantMessages(persistVisible(closed ?? agent.messages)),
        ),
        prepared.sanitize(
          entry.stopped ? structuredClone(latestState) : agent.state,
        ),
        lastSequence,
      );
      projection = {
        kind: "committed",
        snapshotSequence: lastSequence,
      };
    }
    if (lateDropped)
      logger.warn(
        JSON.stringify({
          type: "local-run-late-output-dropped",
          threadId,
          runId: entry.runId,
          count: lateDropped,
        }),
      );
  };
  try {
    const identity = await host.store.threadMeta(threadId);
    ownerUserId = identity.owner_user_id;
    lastSequence = BigInt(identity.snapshot_sequence ?? 0);
    if (agent.agentId && agent.agentId !== identity.agent_id)
      throw new LocalConversationError(
        "Thread belongs to a different agent",
        409,
      );
    const forwardedProps = input.forwardedProps as
      | Record<string, unknown>
      | undefined;
    const explicitResume = Boolean(forwardedProps?.chisabotInboxResume);
    const serverDispatchedTurn = Boolean(
      forwardedProps?.chisabotQueueDrain ||
        forwardedProps?.chisabotDemoteHandoff ||
        forwardedProps?.chisabotWorkerDelivery ||
        request.persistedInputMessages !== undefined ||
        request.continuationRunId,
    );
    if (
      !request.recover &&
      !explicitResume &&
      !serverDispatchedTurn &&
      (await host.inbox.isPaused(threadId))
    ) {
      const [admittedCommand] = await host.store.database.$client.unsafe(
        "SELECT 1 FROM chisabot_conversation_commands WHERE thread_id=$1 AND run_id=$2 LIMIT 1",
        [threadId, entry.runId],
      );
      if (admittedCommand) {
        const pausedRow = await host.store.thread(threadId);
        const pausedStoredIds = new Set(
          pausedRow.messages.map((message) => message.id),
        );
        const pausedDead = await tombstones(host.store.database, threadId);
        const freshWhilePaused = dropTombstoned(
          input.messages,
          pausedDead,
        ).filter(
          (message) =>
            message.role === "user" &&
            !pausedStoredIds.has(message.id) &&
            !isWorkerResult(message),
        );
        if (freshWhilePaused.length) {
          for (const message of freshWhilePaused) {
            await host.inbox.enqueue({
              threadId,
              ownerUserId: pausedRow.owner_user_id,
              message,
              deliveryMode: "steer",
              initialStatus: "held",
              holdReason: "user_stop",
            });
          }
          throw new LocalConversationError(
            "队列已暂停，消息已加入待继续队列。",
            409,
          );
        }
      }
    }
    // Claim and run-record creation are atomic. A duplicate ID never releases the existing lease.
    let alreadyTerminal = false;
    await host.store.database.$client.begin(async (transaction) => {
      const claimed = await transaction.unsafe(
        `UPDATE chisabot_local_threads SET run_id = $2,
           lock_expires_at = now() + interval '120 seconds', updated_at = now()
           WHERE id = $1 AND (run_id IS NULL OR lock_expires_at <= now() OR run_id = $2)
           AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.run_id<>$2 AND d.status IN ('admitting','observing','projecting')) RETURNING id`,
        [threadId, entry.runId],
      );
      if (claimed.length === 0)
        throw new LocalConversationError("Thread already running", 409);
      const inserted = await transaction.unsafe(
        `INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, 'running')
           ON CONFLICT (thread_id, run_id) DO NOTHING RETURNING run_id`,
        [threadId, entry.runId],
      );
      if (
        inserted.length === 0 &&
        !request.recover &&
        !request.capacityReserved
      )
        throw new LocalConversationError("Run ID was already used", 409);
      if (inserted.length === 0 && request.recover) {
        // 严格单调锁序：chisabot_local_threads -> chisabot_local_runs -> chisabot_dsh_runs。
        const [existingRun] = await transaction.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2 FOR UPDATE",
          [threadId, entry.runId],
        );
        const [dshRow] = await transaction.unsafe<
          { status: string; stop_requested: boolean }[]
        >(
          "SELECT status, stop_requested FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2 FOR UPDATE",
          [threadId, entry.runId],
        );
        const normalizedLocal =
          normalizeLocalRunStatus(existingRun?.status) ?? "error";
        const normalizedDsh = normalizeDshJournalStatus(dshRow?.status);
        const admission = decideRecoveryAdmission({
          existingLocalStatus: normalizedLocal,
          dshRow: normalizedDsh
            ? {
                status: normalizedDsh,
                stopRequested: Boolean(dshRow?.stop_requested),
              }
            : null,
        });
        switch (admission.kind) {
          case "reconcile_terminal": {
            alreadyTerminal = true;
            if (admission.settleDshStatuses.length > 0) {
              await transaction.unsafe(
                `UPDATE chisabot_dsh_runs SET status='settled',updated_at=now()
                   WHERE thread_id=$1 AND run_id=$2
                     AND status IN (SELECT jsonb_array_elements_text($3::text::jsonb))`,
                [
                  threadId,
                  entry.runId,
                  JSON.stringify(admission.settleDshStatuses),
                ],
              );
            }
            await transaction.unsafe(
              "UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL WHERE id = $1 AND run_id = $2",
              [threadId, entry.runId],
            );
            return;
          }
          case "reopen": {
            stopIntent = admission.stopIntent;
            if (admission.ensureDshStopRequested) {
              await transaction.unsafe(
                "UPDATE chisabot_dsh_runs SET stop_requested=true,updated_at=now() WHERE thread_id=$1 AND run_id=$2 AND NOT stop_requested",
                [threadId, entry.runId],
              );
            }
            await transaction.unsafe(
              "UPDATE chisabot_local_runs SET status='running',finished_at=NULL WHERE thread_id=$1 AND run_id=$2",
              [threadId, entry.runId],
            );
            break;
          }
          default:
            assertNever(admission, "execute.recoverAdmission");
        }
      } else if (inserted.length === 0 && request.capacityReserved) {
        await transaction.unsafe(
          "UPDATE chisabot_local_runs SET status='running',finished_at=NULL WHERE thread_id=$1 AND run_id=$2",
          [threadId, entry.runId],
        );
      }
      if (request.execution)
        await transaction.unsafe(
          "UPDATE chisabot_local_runs SET execution=coalesce(execution,$3::text::jsonb) WHERE thread_id=$1 AND run_id=$2",
          [threadId, entry.runId, JSON.stringify(request.execution)],
        );
    });
    if (alreadyTerminal) {
      return;
    }
    started = true;
    if (request.recover) {
      // The old API process may have persisted an opening but died before its closing event.
      // End those wire streams before rebuilding the same messages from DSH's durable state.
      const lifecycles = createEventLifecycles();
      const previous = await host.store.database.$client.unsafe<
        { event: BaseEvent; created_at?: Date | string | null }[]
      >(
        "SELECT event, created_at FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND event->>'type' IN (SELECT jsonb_array_elements_text($3::text::jsonb)) ORDER BY sequence",
        [threadId, entry.runId, JSON.stringify(lifecycles.eventTypes)],
      );
      for (const { event, created_at } of previous) {
        if (event.type === EventType.TEXT_MESSAGE_START) {
          const messageId = (event as BaseEvent & { messageId?: unknown })
            .messageId;
          if (
            typeof messageId === "string" &&
            messageId &&
            !assistantCreatedAt.has(messageId)
          ) {
            const iso =
              readMessageCreatedAt(event) ??
              (created_at && Number.isFinite(new Date(created_at).getTime())
                ? new Date(created_at).toISOString()
                : undefined);
            if (iso) assistantCreatedAt.set(messageId, iso);
          }
        }
        lifecycles.accept(event);
      }
      for (const event of lifecycles.closeStreams()) await emit(event);
    }
    // Read after claiming so a prior run finishing during acquisition cannot leave stale history.
    const row = await host.store.thread(threadId);
    const snapshotSequence = BigInt(row.snapshot_sequence ?? 0);
    if (snapshotSequence > lastSequence) lastSequence = snapshotSequence;
    // 重新生成 / 编辑后重发截掉的消息（DESIGN.md §67）：还没收到截断的旧设备会把它们一起发上来，滤掉，不让它们复活。
    const [dead, held, withdrawn] = await Promise.all([
      tombstones(host.store.database, threadId),
      host.inbox.heldIds(threadId),
      host.inbox.withdrawnIds(threadId),
    ]);
    // A stale tab may still append a paused row as ordinary input. Only a new explicit
    // user message or the per-row action below can authorize new work after Stop.
    let incoming = dropTombstoned(input.messages, dead).filter(
      (message) => !held.has(message.id) && !withdrawn.has(message.id),
    );
    const canonicalInbox = await host.inbox.messagesFor(
      threadId,
      incoming
        .filter((message) => message.role === "user")
        .map((message) => message.id),
    );
    const serverOwnedWorkerTurn =
      request.persistedInputMessages !== undefined &&
      Boolean(
        (input.forwardedProps as { chisabotWorker?: unknown } | undefined)
          ?.chisabotWorker,
      );
    incoming = incoming.map((message) => {
      const canonical = canonicalInbox.get(message.id);
      if (canonical) return canonical;
      // 服务端内部派发的后台任务保留已鉴权技能上下文（chisabotInbox），公开视图 visible 仍剥离。
      if (serverOwnedWorkerTurn && message.id.startsWith("worker-task-")) {
        return message;
      }
      return stripInboxContext(message);
    });
    let visible = request.persistedInputMessages
      ? dropTombstoned(request.persistedInputMessages, dead)
          .filter(
            (message) => !held.has(message.id) && !withdrawn.has(message.id),
          )
          .map(stripInboxContext)
      : incoming;
    const storedIds = new Set(
      row.messages
        .filter((message) => !withdrawn.has(message.id))
        .map((message) => message.id),
    );
    const backgroundDelivery =
      Boolean(input.forwardedProps?.chisabotWorkerDelivery) ||
      request.persistedInputMessages !== undefined;
    // Only the internal turn runner supplies this source-run identity and projection.
    // A recovered receipt can continue without unpausing supplements, but a stopped or
    // edited source run (including a late sign-in result) cannot authorize another turn.
    const continuationRunId = request.continuationRunId;
    const [continuationSource] = continuationRunId
      ? await host.store.database.$client.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
          [threadId, continuationRunId],
        )
      : [];
    const serverContinuation =
      continuationRunId &&
      continuationSource &&
      continuationSource.status !== "stopped" &&
      request.persistedInputMessages !== undefined &&
      input.resume?.some((item) => item.status === "resolved") &&
      !(await createDshRunJournal(host.store.database).continuationRefusal(
        threadId,
        continuationRunId,
      ));
    const freshUser =
      !backgroundDelivery &&
      incoming.some(
        (message) =>
          message.role === "user" &&
          !isWorkerResult(message) &&
          !storedIds.has(message.id),
      );
    const resume = input.forwardedProps?.chisabotInboxResume as
      | { sourceId?: unknown; messageId?: unknown }
      | undefined;
    const recoveringRun = request.recover
      ? await createDshRunJournal(host.store.database).get(
          threadId,
          entry.runId,
        )
      : undefined;
    let stored = row.messages.filter(
      (message) => !withdrawn.has(message.id),
    );
    if (resume) {
      if (
        typeof resume.sourceId !== "string" ||
        typeof resume.messageId !== "string" ||
        !incoming.some(
          (message) =>
            message.id === resume.messageId &&
            message.role === "user" &&
            !storedIds.has(message.id),
        )
      )
        throw new LocalConversationError(
          "A new message is required to send a paused supplement",
          400,
        );
      const source = await host.inbox.resumeOne(
        threadId,
        resume.sourceId,
        entry.runId,
      );
      if (!source)
        throw new LocalConversationError(
          "这条保留消息已被发送或撤回，请刷新后查看。",
          409,
        );
      // An explicit "send this one" resumes the thread for new supplements without
      // reviving other paused rows.
      await host.inbox.startExplicitTurn(threadId);
      const shown = { ...source, id: resume.messageId } as Message;
      // CB-104: the resent copy replaces the held original, so the transcript shows it once.
      stored = row.messages.filter(
        (message) => message.id !== resume.sourceId || message.role !== "user",
      );
      visible = visible.map((message) =>
        message.id === resume.messageId ? shown : message,
      );
      const resumeNote =
        "用户刚刚主动点击“发送这条”，现在要求处理下面这一条此前暂停的补充。这次点击已经满足原文“等我主动发送”“收到确认后”等等待条件；不要再次等待发送或仅回复收到。若这条补充明确要求新的工具操作，现在只执行所选补充的操作一次。上一轮已经执行、停止或失败的其他工具操作不得自动重试；本次只授权所选补充，没有授权重跑上一轮任务。\n\n所选补充原文：\n";
      incoming = incoming.map((message) =>
        message.id === resume.messageId
          ? ({
              ...shown,
              content:
                typeof source.content === "string"
                  ? resumeNote + source.content
                  : [
                      { type: "text", text: resumeNote },
                      ...(Array.isArray(source.content) ? source.content : []),
                    ],
            } as Message)
          : message,
      );
    } else {
      const inboxPaused = await host.inbox.isPaused(threadId);
      // Regenerate keeps the original user message. Only the command admitted
      // for this run and parent has passed the server-side revision check.
      // A restart before `startExplicitTurn` replays the still-accepted command
      // with `request.recover = true` and no DSH journal row yet.
      const parent = row.messages.at(-1);
      const revision = regenerationRevision(input.forwardedProps);
      let admittedRetry = false;
      if (
        inboxPaused &&
        !backgroundDelivery &&
        (!request.recover || !recoveringRun) &&
        revision &&
        parent?.role === "user" &&
        !isWorkerResult(parent) &&
        incoming.findLast((message) => message.role === "user")?.id === parent.id
      ) {
        const db = host.store.database;
        const command = await createConversationCommands(db).get(
          row.owner_user_id,
          threadId,
          conversationCommandId(parent.id, input.forwardedProps),
        );
        admittedRetry =
          command?.run_id === entry.runId &&
          (!request.recover || command.status === "accepted") &&
          regenerationRevision(command.input.forwardedProps) === revision &&
          String((await nextThreadTruncationRevision(db, threadId)) - 1) === revision;
      }
      const serverDispatched = Boolean(
        forwardedProps?.chisabotQueueDrain ||
          forwardedProps?.chisabotDemoteHandoff ||
          forwardedProps?.chisabotWorkerDelivery ||
          request.persistedInputMessages !== undefined,
      );
      const pauseGate = decideInboxPauseGate({
        inboxPaused,
        hasExplicitResume: false,
        hasFreshUserMessage: (freshUser && !serverDispatched) || admittedRetry,
        isServerContinuation: Boolean(serverContinuation),
        stopIntent,
        recoveringDshStatus: normalizeDshJournalStatus(recoveringRun?.status),
      });
      if (pauseGate.kind === "reject_paused") {
        // A background completion is useful data, not authority to resume a stopped turn.
        for (const message of incoming) {
          if (message.role !== "user") continue;
          if (serverDispatched) {
            await host.inbox
              .restoreClaimed(
                threadId,
                message.id,
                entry.runId,
                "held",
                "user_stop",
              )
              .catch(() => null);
            continue;
          }
          if (storedIds.has(message.id)) continue;
          await host.inbox.enqueue({
            threadId,
            ownerUserId: row.owner_user_id,
            message,
            kind: isWorkerResult(message) ? "worker_result" : "message",
          });
        }
        throw new LocalConversationError(
          "保留的消息已暂停，请主动发送新消息或点击“发送这条”。",
          409,
        );
      }
      if (pauseGate.unpauseInbox) {
        await host.inbox.startExplicitTurn(threadId);
      }
    }
    const priorIds = new Set(
      recoveringRun?.input.messages.map((message) => message.id),
    );
    const recoveringOutputIds = new Set(
      recoveringRun
        ? stored
            .filter(
              (message) => message.role !== "user" && !priorIds.has(message.id),
            )
            .map((message) => message.id)
        : [],
    );
    const stampedTurn = stampTurnInputMessages(stored, incoming, visible, {
      canonicalInbox,
    });
    incoming = stampedTurn.incoming;
    visible = stampedTurn.visible;
    prepared = prepareConversationMessages(
      stored,
      incoming,
      visible,
      held,
      recoveringOutputIds,
    );
    inputPrepared = true;
    entry.inputMessageIds = new Set(
      prepared.execution.map((message) => message.id),
    );
    const oldIds = new Set(row.messages.map((message) => message.id));
    newMessages.push(
      ...prepared.visible.filter((message) => !oldIds.has(message.id)),
    );
    // 排队过、后来被客户端当普通消息发出来的：由这一轮负责回答。
    await host.inbox.merge(
      threadId,
      entry.runId,
      newMessages
        .filter((message) => message.role === "user")
        .map((message) => message.id),
    );
    // Paused supplements stay held; only newly queued messages can enter this turn.
    const early =
      readStopIntent() === "recover_stop"
        ? []
        : await host.inbox.claim(threadId, entry.runId, {
            ...(host.hasQueueDrainer?.() ? { mode: "steer" as const } : {}),
            isolateWorkerResult: true,
          });
    const execution = [...prepared.execution];
    for (const claimed of early) {
      const existingIdx = execution.findIndex(
        (message) => message.id === claimed.message.id,
      );
      if (existingIdx >= 0) {
        // 消息已在 POST /inbox 预落库到正式历史：原地补回服务端授权的 chisabotInbox 技能上下文，避免重复气泡。
        execution[existingIdx] = claimed.message;
        continue;
      }
      execution.push(claimed.message);
      newMessages.push(claimed.message);
      entry.injections.push({
        message: claimed.message,
        anchors: [],
        afterId: execution[execution.length - 2]?.id,
      });
    }
    agent.threadId = threadId;
    agent.setMessages(execution);
    messageCapture.reset();
    latest = execution;
    agent.setState(
      Object.keys(row.state ?? {}).length > 0 ? row.state : (input.state ?? {}),
    );
    lastRawStateRef = agent.state;
    latestState = structuredClone(agent.state);
    turnOriginContext.record(prepared.visible);
    const latestOrigin = turnOriginContext.catalog().latest;
    entry.originMessageId = latestOrigin?.id ?? null;
    entry.originMessageExcerpt = latestOrigin?.excerpt ?? null;
    entry.currentTaskGoal = latestOrigin?.excerpt ?? "";
    deliveryOrigins.recordBatch(input.forwardedProps, execution);
    const initialSnapshotMessages = prepared.project(
      persistVisible(prepared.visible),
    );
    const initialSnapshotState = prepared.sanitize(agent.state);
    await host.store.snapshot(
      threadId,
      entry.runId,
      initialSnapshotMessages,
      initialSnapshotState,
      snapshotSequence,
    );
    lastSnapshotSignature = snapshotSignature(
      initialSnapshotMessages,
      initialSnapshotState,
    );
    entry.markInputReady();
    let renewing = false;
    const runStartedAt = Date.now();
    heartbeat = setInterval(() => {
      // Track B：墙钟到期 → 强制 stop，避免挂死 agent 靠续锁永久占频道。
      if (!entry.stopped && Date.now() - runStartedAt >= MAX_RUN_WALL_MS) {
        logger.warn(
          JSON.stringify({
            type: "conversation-run-wall-clock",
            thread: threadId,
            run: entry.runId,
            wallMs: MAX_RUN_WALL_MS,
          }),
        );
        entry.stopped = true;
        entry.freezeStopped?.();
        try {
          entry.abort.abort();
        } catch {
          /* ignore */
        }
        try {
          entry.agent.abortRun();
        } catch {
          /* ignore */
        }
        void createDshRunJournal(host.store.database)
          .stop(threadId, entry.runId)
          .catch(() => undefined);
        if (!agentAcknowledgesStop(agent))
          void entry.agent.detachActiveRun().catch(() => undefined);
        return;
      }
      if (renewing) return;
      renewing = true;
      void guarded(() =>
        host.client.renewThreadLease({
          threadId,
          runId: entry.runId,
          ttlSeconds: 120,
        }),
      ).finally(() => {
        renewing = false;
      });
    }, 30_000);
    for (let segment = 0; segment < MAX_SEGMENTS && !entry.stopped; segment++) {
      segmenting = true;
      const segmentStartMessageIds = new Set(
        agent.messages.map((message) => message.id),
      );
      segFinalizer = createRunEventFinalizer();
      const segAbort = new AbortController();
      entry.segmentAbort = segAbort;
      const onRunAbort = () => segAbort.abort(entry.abort.signal.reason);
      entry.abort.signal.addEventListener("abort", onRunAbort, {
        once: true,
      });
      if (entry.abort.signal.aborted) onRunAbort();
      let finalized!: () => void;
      const finalization = new Promise<void>((resolve) => {
        finalized = resolve;
      });
      const segmentInput = {
        ...input,
        ...(segment > 0 ? { resume: undefined } : {}),
        runId: entry.runId,
        messages: agent.messages,
      };
      try {
        let agentFailure: Error | undefined;
        const segmentWork = (async () => {
          await withConfirmTurn(
            {
              threadId,
              runId: entry.runId,
              stopped: () => entry.stopped || Boolean(entry.segmentInterrupted),
            },
            () =>
              withTurnOriginContext(turnOriginContext, () =>
                withToolAbort(segAbort.signal, () =>
                  withSteering(steering(), () =>
                    agent
                      .runAgent(segmentInput, {
                        onEvent: ({ event }) => {
                          if (dropLate(event.type)) return;
                          const fields = event as BaseEvent & {
                            messageId?: string;
                            parentMessageId?: string;
                            toolCallId?: string;
                          };
                          lastEventHint = {
                            type: event.type,
                            ...(typeof fields.messageId === "string"
                              ? { messageId: fields.messageId }
                              : typeof fields.parentMessageId === "string"
                                ? { messageId: fields.parentMessageId }
                                : {}),
                            ...(typeof fields.toolCallId === "string"
                              ? { toolCallId: fields.toolCallId }
                              : {}),
                          };
                          void emit(event);
                        },
                        onMessagesChanged: ({ messages, state }) =>
                          capture(messages, state, {
                            messagesChanged: true,
                            stateChanged: false,
                          }),
                        onStateChanged: ({ messages, state }) =>
                          capture(messages, state, {
                            messagesChanged: false,
                            stateChanged: true,
                          }),
                        onRunFinalized: () => {
                          finalized();
                        },
                        // @ag-ui/client would console.error the raw failure ("Agent execution
                        // failed: …") before rethrowing it. Keep it, rethrow it below, log nothing raw.
                        // Its runtime honours stopPropagation here although the type omits it.
                        onRunFailed: (({ error }: { error: Error }) => {
                          if (quietAgUiFailure(error)) return;
                          agentFailure = error;
                          return { stopPropagation: true };
                        }) as unknown as AgentSubscriber["onRunFailed"],
                      })
                      .then((result) => {
                        if (agentFailure) throw agentFailure;
                        return result;
                      }),
                  ),
                ),
              ),
          );
          await finalization;
        })();
        // CB-104: Stop must end the turn in ~2 s even when the runtime (the agent loop, a tool) is slow to
        // honour the abort. After a short grace the run is detached and closed as stopped.
        // CoreRoutedAgent 异步解析内层内核；宽限期到期与定时回调中均动态检查协议能力，避免误 detach 持久化内核。
        const forced = agentAcknowledgesStop(agent)
          ? await segmentWork.then(() => false)
          : await (async () => {
              const hitGrace = await Promise.race([
                segmentWork.then(() => false),
                afterStopGrace(entry.abort.signal, STOP_GRACE_MS, () =>
                  agentAcknowledgesStop(agent),
                ),
              ]);
              if (!hitGrace) return false;
              if (agentAcknowledgesStop(agent)) {
                await segmentWork;
                return false;
              }
              return true;
            })();
        if (forced) {
          segmentWork.catch(() => {});
          void Promise.resolve(agent.detachActiveRun()).catch(() => {});
        }
      } catch (segError) {
        if (entry.demoteTarget && !entry.stopped) {
          heldFinish = {
            type: EventType.RUN_FINISHED,
            threadId,
            runId: entry.runId,
            metadata: {
              demotedToWorkerId: entry.demoteTarget.workerId,
              reason: "demoted_to_background",
            },
          } as BaseEvent;
        } else if (!entry.segmentInterrupted || entry.stopped) {
          throw segError;
        } else {
          heldFinish = {
            type: EventType.RUN_FINISHED,
            threadId,
            runId: entry.runId,
          } as BaseEvent;
        }
      } finally {
        entry.abort.signal.removeEventListener("abort", onRunAbort);
        if (entry.segmentAbort === segAbort) entry.segmentAbort = undefined;
      }
      const wasInterrupted =
        Boolean(entry.segmentInterrupted) && !entry.stopped;
      await flushPendingDelta();
      await durableWrites;
      await flushCheckpoint();
      entry.segmentInterrupted = false;
      if (wasInterrupted) {
        // 补齐被打断分段里未闭合的消息或工具调用结果，保持 AG-UI 事件流与消息历史成对合法。
        for (const closing of segFinalizer.finalize({
          stopRequested: true,
          protocolVersion: input.protocolVersion,
          interruptionMessage:
            "【用户中途打断了当前任务并下达新指令】已中止该旧工具操作，请直接执行用户接下来的新指令。",
        })) {
          if (
            closing.type === EventType.RUN_FINISHED ||
            closing.type === EventType.RUN_ERROR
          ) {
            continue;
          }
          if (closing.type === EventType.TOOL_CALL_RESULT) {
            const result = closing as BaseEvent & {
              messageId: string;
              toolCallId: string;
              content: string;
            };
            agent.setMessages(
              mergeConversationMessages(agent.messages, [
                {
                  id: result.messageId,
                  role: "tool",
                  content: result.content,
                  toolCallId: result.toolCallId,
                },
              ]),
            );
          }
          await emit(closing);
        }
        await durableWrites;
      }
      if (
        readStopIntent() === "recover_stop" ||
        persistenceError ||
        failed ||
        entry.stopped ||
        entry.demoteTarget ||
        (!heldFinish && !wasInterrupted)
      )
        break;
      // RUN_FINISHED ends only the wire segment when frontend tools have no results yet.
      // Claiming here would put a user row ahead of those results; the seeded-history
      // sanitizer then correctly removes the dangling call and the model issues it again.
      if (!wasInterrupted && host.pendingFrontend(entry, input.tools).length)
        break;
      // 这一段正常结束（或被用户新指令打断）了，收件箱里还有没读的：
      // 当安装了 post-commit 队列排空调度器时，delivery_mode='queue' 留给下一独立 runId（1:1 固定核心契约）；
      // 本段只继续认领 steer 即时插话（或无排空器时沿用全量兜底）。
      const more =
        segment + 1 < MAX_SEGMENTS
          ? await host.inbox.claim(threadId, entry.runId, {
              ...(host.hasQueueDrainer?.() ? { mode: "steer" as const } : {}),
              isolateWorkerResult: true,
            })
          : [];
      if (!more.length) {
        if (wasInterrupted) await pushSnapshot(agent.messages);
        break;
      }
      if (wasInterrupted) {
        for (const message of agent.messages) {
          if (
            message.role === "assistant" &&
            !segmentStartMessageIds.has(message.id)
          ) {
            suppressedAssistantIds.add(message.id);
          }
        }
      }
      const base = suppressInterruptedAssistant(
        enrichAssistantMessages(woven(agent.messages)),
      );
      const claimedMessages = more.map((claimed) => claimed.message);
      turnOriginContext.record(claimedMessages);
      deliveryOrigins.recordBatch(undefined, claimedMessages);
      for (const claimed of more) {
        entry.injections.push({
          message: claimed.message,
          anchors: [],
          afterId: base[base.length - 1]?.id,
        });
        base.push(claimed.message);
      }
      agent.setMessages(base);
      messageCapture.reset();
      lastEventHint = undefined;
      latest = base;
      heldFinish = undefined;
      await pushSnapshot(base);
      await guarded(() =>
        host.store.snapshot(
          threadId,
          entry.runId,
          prepared.project(persistVisible(base)),
          prepared.sanitize(agent.state),
          lastSequence,
        ),
      );
    }
    segmenting = false;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    await flushPendingDelta();
    await durableWrites;
    if (persistenceError) throw persistenceError;
    try {
      await finalize();
    } catch (writeError) {
      persistenceError = writeError;
      projection = {
        kind: "uncommitted",
        reason: "persistence_error",
        error: writeError,
      };
      throw writeError;
    }
  } catch (error) {
    failed = true;
    segmenting = false;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    await flushPendingDelta();
    await durableWrites;
    const settlement = readExecutionSettlement(agent);
    const transientRecoveryFailure =
      Boolean(request.recover) &&
      !runStarted &&
      !terminal &&
      settlement.kind === "persistent_kernel" &&
      settlement.kernel === "dsh" &&
      !settlement.settled;
    if (transientRecoveryFailure) {
      projection = { kind: "uncommitted", reason: "not_prepared" };
      streamError = publicError(error);
    } else if (started && !persistenceError) {
      try {
        await finalize(publicErrorMessage(error, "Local agent run failed"));
      } catch (writeError) {
        persistenceError = writeError;
        projection = {
          kind: "uncommitted",
          reason: "persistence_error",
          error: writeError,
        };
      }
    } else if (persistenceError) {
      projection = {
        kind: "uncommitted",
        reason: "persistence_error",
        error: persistenceError,
      };
    }
    if (!started || persistenceError) {
      streamError = publicError(persistenceError ?? error);
    }
  } finally {
    entry.markInputReady();
    checkpointing = false;
    clearDeltaFlush();
    clearCheckpoint();
    if (heartbeat) clearInterval(heartbeat);
    if (started) {
      try {
        const effectiveStopIntent: StopIntent = entry.stopped
          ? "user_stop"
          : entry.demoteTarget
            ? "handoff_demote"
            : readStopIntent();
        const effectiveProjection: ProjectionCommitState = persistenceError
          ? {
              kind: "uncommitted",
              reason: "persistence_error",
              error: persistenceError,
            }
          : projection;
        const settlementInput = {
          stopIntent: effectiveStopIntent,
          projection: effectiveProjection,
          executionFailed: failed,
          settlement: readExecutionSettlement(agent),
        } as const;
        const plan = assertSettlementInvariant(
          settlementInput,
          decideFinalSettlement(settlementInput),
          { threadId, runId: entry.runId },
          {
            mode:
              process.env.NODE_ENV === "production" ? "fail_closed" : "throw",
            onViolation: (payload) => {
              logger.error(JSON.stringify(payload));
            },
          },
        );
        finalSettlementPlan = plan;
        const demotedCommitted =
          Boolean(entry.demoteTarget) && plan.firePostDemoteHandoff;
        // 单事务原子收敛 chisabot_local_runs -> chisabot_dsh_runs -> chisabot_workers(staging->queued)（严格单调锁序）：
        // 投影未提交时强制落 local_runs='error' 且绝不结算 DSH（若已请求 Stop 则持久化 stop_requested=true）。
        await host.store.database.$client.begin(async (tx) => {
          if (demotedCommitted && entry.demoteTarget) {
            await tx.unsafe(
              "UPDATE chisabot_local_runs SET status = $3, demoted_to_worker_id = $4, finished_at = now() WHERE thread_id = $1 AND run_id = $2",
              [
                threadId,
                entry.runId,
                plan.localRunStatus,
                entry.demoteTarget.workerId,
              ],
            );
            await host.activateStagingWorkerInTx?.(
              tx as unknown as {
                unsafe: <T = unknown>(
                  sql: string,
                  params?: unknown[],
                ) => Promise<T>;
              },
              entry.demoteTarget.workerId,
              entry.demoteTarget.mode,
            );
          } else {
            await tx.unsafe(
              "UPDATE chisabot_local_runs SET status = $3, finished_at = now() WHERE thread_id = $1 AND run_id = $2",
              [threadId, entry.runId, plan.localRunStatus],
            );
          }
          if (plan.settleDshJournal) {
            await tx.unsafe(
              "UPDATE chisabot_dsh_runs SET status='settled',updated_at=now() WHERE thread_id=$1 AND run_id=$2 AND status IN ('admitting','observing','projecting')",
              [threadId, entry.runId],
            );
          } else if (plan.markDshStopRequested) {
            await tx.unsafe(
              "UPDATE chisabot_dsh_runs SET stop_requested=true,updated_at=now() WHERE thread_id=$1 AND run_id=$2 AND status IN ('admitting','observing','projecting') AND NOT stop_requested",
              [threadId, entry.runId],
            );
          }
        });
        if (entry.demoteTarget && !demotedCommitted) {
          await host.discardStagingWorker
            ?.(entry.demoteTarget.workerId, "demote_aborted")
            .catch(() => {});
        }
        const callIds = plan.allowFrontendRelay
          ? host.pendingFrontend(entry, input.tools)
          : [];
        if (callIds.length) {
          const relay: FrontendRelay = {
            runId: entry.runId,
            inboxRunIds: entry.inboxRunIds,
            callIds,
            startedAtMs: Date.now(),
            originMessageId: entry.originMessageId,
            originMessageExcerpt: entry.originMessageExcerpt,
            currentTaskGoal: entry.currentTaskGoal,
            timer: setTimeout(() => {
              if (host.frontend.get(threadId) !== relay) return;
              void host.closeFrontend(threadId, relay, "owed").catch(() => {});
            }, MAX_RUN_WALL_MS),
          };
          relay.timer.unref?.();
          host.frontend.set(threadId, relay);
        } else {
          for (const runId of entry.inboxRunIds)
            await host.inbox.settle(threadId, runId, plan.inboxOutcome);
        }
        await host.client.releaseThreadLease({
          threadId,
          runId: entry.runId,
        });
        await createConversationCommands(host.store.database).status(
          threadId,
          entry.runId,
          plan.commandStatus,
        );
        await host.store.database.$client.unsafe(
          `UPDATE chisabot_conversation_commands c SET status=CASE WHEN i.status='answered' THEN 'settled' ELSE 'stopped' END,updated_at=now()
            FROM chisabot_thread_inbox i WHERE c.thread_id=$1 AND c.command_id=i.id AND i.thread_id=c.thread_id AND i.run_id=$2 AND i.status IN ('answered','paused')`,
          [threadId, entry.runId],
        );
        // Stop can arrive while lease cleanup awaits the database, after the relay was
        // installed. It still targets the active entry then, so reconcile that late stop
        // before deleting active and exposing a stray relay as a 25-minute busy turn.
        if (entry.stopped) {
          if (host.frontend.get(threadId)?.runId === entry.runId)
            host.clearFrontend(threadId);
          for (const runId of entry.inboxRunIds)
            await host.inbox.settle(threadId, runId, "stopped");
          if (plan.allowLateStopLocalOverride) {
            await host.store.database.$client.unsafe(
              "UPDATE chisabot_local_runs SET status = 'stopped', finished_at = now() WHERE thread_id = $1 AND run_id = $2",
              [threadId, entry.runId],
            );
          } else {
            await host.store.database.$client.unsafe(
              "UPDATE chisabot_dsh_runs SET stop_requested=true,updated_at=now() WHERE thread_id=$1 AND run_id=$2 AND status IN ('admitting','observing','projecting') AND NOT stop_requested",
              [threadId, entry.runId],
            );
          }
        }
      } catch (error) {
        streamError ??= error;
      }
    } else if (request.capacityReserved) {
      await createExecutionCapacity(host.store.database)
        .releaseReservation(threadId, entry.runId)
        .catch(() => {});
    }
    if (host.active.get(threadId) === entry) host.active.delete(threadId);
    if (
      started &&
      !entry.stopped &&
      finalSettlementPlan?.firePostDemoteHandoff === true &&
      entry.demoteTarget
    ) {
      try {
        host.onPostDemoteHandoff?.({
          threadId,
          runId: entry.runId,
          demoteTarget: entry.demoteTarget,
        });
      } catch {
        /* post-demote handoff listener must never disrupt run completion */
      }
    } else if (
      started &&
      !entry.stopped &&
      finalSettlementPlan?.fireOnRunCommitted === true
    ) {
      try {
        host.onRunCommitted?.({
          threadId,
          runId: entry.runId,
          ...(entry.pendingQueuedDrain
            ? { pendingQueuedDrain: entry.pendingQueuedDrain }
            : {}),
        });
      } catch {
        /* post-commit listener must never disrupt run completion */
      }
    }
    if (started) {
      const timing = timer.finish(
        entry.stopped || readStopIntent() === "recover_stop"
          ? "cancelled"
          : finalSettlementPlan?.localRunStatus === "demoted" &&
              !persistenceError
            ? "finished"
            : failed || persistenceError || streamError !== undefined
              ? "error"
              : terminal
                ? "finished"
                : "closed",
      );
      if (timing) logger.info(JSON.stringify(timing));
    }
    if (streamError !== undefined) {
      entry.stream.error(streamError);
      entry.live.error(streamError);
    } else {
      entry.stream.complete();
      entry.live.complete();
    }
  }
}

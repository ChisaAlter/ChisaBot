import {
  type AgentStateMutation,
  type AgentSubscriber,
  type BaseEvent,
  HttpAgent,
  type Message,
  type RunAgentInput,
  type RunAgentParameters,
} from "@ag-ui/client";
import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
} from "react";
import { EMPTY, Observable } from "rxjs";
import { useExternalConnection } from "@/hooks";
import {
  isBotDeleted,
  registerAgentSessionAborter,
} from "@/lib/agents/deleted-guard";
import { objectConnectionKey } from "@/lib/connection-key";
import { registerEnvironmentResetHook } from "@/lib/deployment/reset-environment-state";
import { queryClient } from "@/query-client";
import { conversationCommandId } from "../../../../shared/conversation-command";
import type { TurnHandoffEventKind } from "../../../../shared/interaction-protocol";
import {
  isConnectionDrop,
  readSendRejection,
  SendDeliveryUnknownError,
} from "../conversations/connection-drop";
import {
  clearStatusOverlays,
  isStatusSnapshot,
  noteServerDispatch,
  recordStatusOverlay,
  recordTurnHandoff,
  restoredInboxTriageFor,
  restoreQueue,
  type TurnHandoffRecord,
} from "../conversations/thread-inbox";
import { TurnIdentity } from "../conversations/turn-stop";
import {
  isResyncRequiredEvent,
  readSseStream,
  SSE_RECONNECT_DELAYS_MS,
  SseEventDeduper,
  type SseFrame,
  SseReplayUnavailableError,
  sleepWithAbort,
} from "./sse-stream";
import {
  cancelThreadFlushCallback,
  clearThreadFlushState,
  flushThreadNow,
  scheduleThreadFlush,
} from "./stream-flush";
import {
  adoptNewTopicReasoningOverride,
  getThreadReasoningOverride,
  toForwardedReasoningOverride,
} from "./thread-reasoning-overrides";
import { draftFilesAccepted, draftFilesSubmitting } from "./ui-memory";

export type PendingHandoffRun = {
  nextRunId: string;
  commandId?: string;
  threadId: string;
  at: number;
};

const workerStatusListeners = new Set<(threadId: string) => void>();

export function subscribeWorkerStatusSignal(
  listener: (threadId: string) => void,
): () => void {
  workerStatusListeners.add(listener);
  return () => {
    workerStatusListeners.delete(listener);
  };
}

function notifyWorkerStatusSignal(threadId: string): void {
  for (const listener of [...workerStatusListeners]) {
    listener(threadId);
  }
}

function parseTurnHandoffKind(value: unknown): TurnHandoffEventKind | null {
  if (
    value === "interrupted" ||
    value === "demoted_to_background" ||
    value === "demote_pending_safe_boundary" ||
    value === "delegated_new_to_background"
  ) {
    return value;
  }
  return null;
}

export function turnHandoffRecordFromEvent(
  val: Record<string, unknown>,
): TurnHandoffRecord | null {
  const kind = parseTurnHandoffKind(val.kind);
  const triggerMessageId =
    typeof val.messageId === "string" ? val.messageId.trim() : "";
  if (!kind || !triggerMessageId) return null;
  const triage =
    val.triage && typeof val.triage === "object" && !Array.isArray(val.triage)
      ? (val.triage as Record<string, unknown>)
      : undefined;
  const committedAction = val.committedAction ?? triage?.committedAction;
  if (
    committedAction === "safe_boundary_steer" ||
    committedAction === "safe_boundary_revision"
  )
    return null;
  const overrideActionRaw =
    val.overrideAction ??
    triage?.overrideAction ??
    val.suggestedOverride ??
    triage?.suggestedOverride;
  const overrideAction =
    typeof overrideActionRaw === "string" ? overrideActionRaw : undefined;
  const overrideEligible =
    val.overrideEligible === true || triage?.overrideEligible === true;
  const hasRestoreSignal =
    "canRestoreToBackground" in val ||
    "overrideEligible" in val ||
    "overrideAction" in val ||
    "overrideExpiresAt" in val ||
    (triage !== undefined &&
      ("overrideEligible" in triage ||
        "overrideAction" in triage ||
        "overrideExpiresAt" in triage ||
        "suggestedOverride" in triage));
  const canRestoreToBackground =
    val.canRestoreToBackground === true ||
    (overrideEligible &&
      overrideAction === "restore_interrupted_to_background");
  const rawExpiresAt = val.overrideExpiresAt ?? triage?.overrideExpiresAt;
  const overrideExpiresAt =
    typeof rawExpiresAt === "number" && Number.isFinite(rawExpiresAt)
      ? rawExpiresAt
      : typeof rawExpiresAt === "string" && rawExpiresAt.trim()
        ? Date.parse(rawExpiresAt)
        : undefined;
  const workerIdRaw =
    val.toWorkerId ??
    val.workerId ??
    triage?.workerId ??
    triage?.demotedWorkerId;
  const workerTitleRaw =
    val.workerTitle ?? triage?.workerTitle ?? triage?.demotedTaskTitle;
  return {
    fromMessageId:
      typeof val.fromMessageId === "string" ? val.fromMessageId : null,
    fromRunId: typeof val.fromRunId === "string" ? val.fromRunId : null,
    triggerMessageId,
    kind,
    workerId: typeof workerIdRaw === "string" ? workerIdRaw : null,
    workerTitle: typeof workerTitleRaw === "string" ? workerTitleRaw : null,
    demotionMode:
      typeof val.demotionMode === "string" ? val.demotionMode : null,
    rationaleZh:
      typeof val.rationaleZh === "string"
        ? val.rationaleZh
        : typeof triage?.rationaleZh === "string"
          ? triage.rationaleZh
          : null,
    ...(hasRestoreSignal ? { canRestoreToBackground } : {}),
    ...(overrideExpiresAt !== undefined && Number.isFinite(overrideExpiresAt)
      ? { overrideExpiresAt }
      : {}),
    updatedAt: Date.now(),
  };
}

export function extractStatusReplySnapshot(
  value: Record<string, unknown>,
) {
  if (isStatusSnapshot(value.statusSnapshot)) return value.statusSnapshot;
  if (isStatusSnapshot(value.snapshot)) return value.snapshot;
  if (isStatusSnapshot(value)) return value;
  return null;
}

export function injectThreadOverrideForwardedProps(
  input: RunAgentInput,
  runtimeAgentId?: string,
  fallbackThreadId?: string,
): RunAgentInput {
  const targetThreadId = input.threadId || fallbackThreadId;
  if (!targetThreadId) return input;
  const isInitialTurn = !input.messages.some(
    (message) => message.role === "assistant" || message.role === "tool",
  );
  if (isInitialTurn && runtimeAgentId) {
    adoptNewTopicReasoningOverride(runtimeAgentId, targetThreadId);
  }
  const payload = toForwardedReasoningOverride(
    getThreadReasoningOverride(targetThreadId),
  );
  if (!payload) return input;
  const existingProps =
    input.forwardedProps &&
    typeof input.forwardedProps === "object" &&
    !Array.isArray(input.forwardedProps)
      ? (input.forwardedProps as Record<string, unknown>)
      : {};
  return {
    ...input,
    forwardedProps: {
      ...existingProps,
      chisabotThreadOverride: payload,
    },
  };
}

const ConversationTransport = createContext<"commands">("commands");
export type ConversationConnection = "online" | "reconnecting";

type LiveMessageEntry = {
  readonly text: string;
  readonly streaming: boolean;
};

export type LiveReasoningSegment = {
  readonly id: string;
  readonly text: string;
};

type LiveThreadStore = {
  entries: Map<string, LiveMessageEntry>;
  listeners: Map<string, Set<() => void>>;
  dirty: Set<string>;
  flush: () => void;
};

type LiveKeyedChannel = {
  threads: Map<string, LiveThreadStore>;
  getThread: (threadId: string) => LiveThreadStore;
  setEntry: (threadId: string, key: string, text: string) => void;
  finishEntry: (threadId: string, key?: string, finalText?: string) => void;
  syncEntries: (
    threadId: string,
    byKey: ReadonlyMap<string, string>,
    preserveActive?: ReadonlySet<string>,
  ) => void;
  pruneEntries: (
    threadId: string,
    committedByKey: ReadonlyMap<string, string | undefined>,
  ) => void;
  clearEntries: (threadId: string, key?: string) => void;
  subscribeEntry: (
    threadId: string | undefined,
    key: string | undefined,
    listener: () => void,
  ) => () => void;
  getEntrySnapshot: (
    threadId: string | undefined,
    key: string | undefined,
  ) => LiveMessageEntry | undefined;
};

function createLiveKeyedChannel(): LiveKeyedChannel {
  const threads = new Map<string, LiveThreadStore>();

  const notifyListeners = (store: LiveThreadStore, ids: Iterable<string>) => {
    for (const id of ids) {
      const set = store.listeners.get(id);
      if (!set) continue;
      for (const listener of [...set]) listener();
    }
  };

  const getThread = (threadId: string): LiveThreadStore => {
    let store = threads.get(threadId);
    if (!store) {
      const flush = () => {
        const current = threads.get(threadId);
        if (!current || current.dirty.size === 0) return;
        const ids = [...current.dirty];
        current.dirty.clear();
        notifyListeners(current, ids);
      };
      store = {
        entries: new Map(),
        listeners: new Map(),
        dirty: new Set(),
        flush,
      };
      threads.set(threadId, store);
    }
    return store;
  };

  const scheduleFlush = (threadId: string, key: string) => {
    const store = getThread(threadId);
    store.dirty.add(key);
    scheduleThreadFlush(threadId, store.flush);
  };

  const setEntry = (threadId: string, key: string, text: string) => {
    const store = getThread(threadId);
    const existing = store.entries.get(key);
    if (existing?.text === text && existing.streaming) return;
    store.entries.set(key, { text, streaming: true });
    scheduleFlush(threadId, key);
  };

  const finishEntry = (threadId: string, key?: string, finalText?: string) => {
    const store = threads.get(threadId);
    if (!store) return;
    if (key !== undefined) {
      const existing = store.entries.get(key);
      const text = finalText ?? existing?.text;
      store.dirty.delete(key);
      if (store.dirty.size === 0) {
        cancelThreadFlushCallback(threadId, store.flush);
      }
      if (
        text !== undefined &&
        (existing?.text !== text || existing.streaming !== false)
      ) {
        store.entries.set(key, { text, streaming: false });
        notifyListeners(store, [key]);
      }
      return;
    }
    cancelThreadFlushCallback(threadId, store.flush);
    store.dirty.clear();
    const changed: string[] = [];
    for (const [id, entry] of store.entries) {
      if (!entry.streaming) continue;
      store.entries.set(id, { text: entry.text, streaming: false });
      changed.push(id);
    }
    if (changed.length > 0) notifyListeners(store, changed);
  };

  const syncEntries = (
    threadId: string,
    byKey: ReadonlyMap<string, string>,
    preserveActive?: ReadonlySet<string>,
  ) => {
    const store = threads.get(threadId);
    if (!store) return;
    let preservedAny = false;
    const changed: string[] = [];
    for (const [id, entry] of [...store.entries]) {
      if (entry.streaming && preserveActive?.has(id)) {
        preservedAny = true;
        continue;
      }
      store.dirty.delete(id);
      const snapshotText = byKey.get(id);
      if (snapshotText !== undefined) {
        if (entry.text !== snapshotText || entry.streaming) {
          store.entries.set(id, { text: snapshotText, streaming: false });
          changed.push(id);
        }
      } else {
        store.entries.delete(id);
        changed.push(id);
      }
    }
    if (!preservedAny || store.dirty.size === 0) {
      cancelThreadFlushCallback(threadId, store.flush);
      if (!preservedAny) store.dirty.clear();
    }
    if (changed.length > 0) notifyListeners(store, changed);
    if (store.entries.size === 0 && store.listeners.size === 0) {
      threads.delete(threadId);
    }
  };

  const pruneEntries = (
    threadId: string,
    committedByKey: ReadonlyMap<string, string | undefined>,
  ) => {
    const store = threads.get(threadId);
    if (!store || store.entries.size === 0) return;
    for (const [id, entry] of [...store.entries]) {
      if (entry.streaming) continue;
      const committed = committedByKey.get(id);
      if (committed === undefined || committed === entry.text) {
        store.entries.delete(id);
      }
    }
    if (store.entries.size === 0 && store.listeners.size === 0) {
      threads.delete(threadId);
    }
  };

  const clearEntries = (threadId: string, key?: string) => {
    const store = threads.get(threadId);
    if (!store) return;
    if (key !== undefined) {
      const existed = store.entries.delete(key);
      store.dirty.delete(key);
      if (store.dirty.size === 0) {
        cancelThreadFlushCallback(threadId, store.flush);
      }
      if (existed) notifyListeners(store, [key]);
      if (store.entries.size === 0 && store.listeners.size === 0) {
        cancelThreadFlushCallback(threadId, store.flush);
        threads.delete(threadId);
      }
      return;
    }
    const ids = [...new Set([...store.entries.keys(), ...store.dirty])];
    store.entries.clear();
    store.dirty.clear();
    cancelThreadFlushCallback(threadId, store.flush);
    if (ids.length > 0) notifyListeners(store, ids);
    if (store.listeners.size === 0) threads.delete(threadId);
  };

  const subscribeEntry = (
    threadId: string | undefined,
    key: string | undefined,
    listener: () => void,
  ): (() => void) => {
    if (!threadId || !key) return () => {};
    const store = getThread(threadId);
    let set = store.listeners.get(key);
    if (!set) {
      set = new Set();
      store.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = threads.get(threadId);
      const bucket = current?.listeners.get(key);
      bucket?.delete(listener);
      if (bucket && bucket.size === 0) current?.listeners.delete(key);
      if (
        current &&
        current.entries.size === 0 &&
        current.listeners.size === 0
      ) {
        threads.delete(threadId);
      }
    };
  };

  const getEntrySnapshot = (
    threadId: string | undefined,
    key: string | undefined,
  ): LiveMessageEntry | undefined => {
    if (!threadId || !key) return undefined;
    return threads.get(threadId)?.entries.get(key);
  };

  return {
    threads,
    getThread,
    setEntry,
    finishEntry,
    syncEntries,
    pruneEntries,
    clearEntries,
    subscribeEntry,
    getEntrySnapshot,
  };
}

const liveTextChannel = createLiveKeyedChannel();
const liveReasoningChannel = createLiveKeyedChannel();
const liveToolCallArgsChannel = createLiveKeyedChannel();

const EMPTY_STRING_MAP: ReadonlyMap<string, string> = new Map();

export type LiveStreamActivity = {
  readonly streaming: boolean;
  readonly lastActivityAt: number;
};

const IDLE_STREAM_ACTIVITY: LiveStreamActivity = Object.freeze({
  streaming: false,
  lastActivityAt: 0,
});

type LiveStreamActivityStore = {
  snapshot: LiveStreamActivity;
  listeners: Set<() => void>;
  rafId: number | null;
  microtaskScheduled: boolean;
  dirty: boolean;
};

const liveStreamActivities = new Map<string, LiveStreamActivityStore>();

function getLiveStreamActivityStore(threadId: string): LiveStreamActivityStore {
  let store = liveStreamActivities.get(threadId);
  if (!store) {
    store = {
      snapshot: IDLE_STREAM_ACTIVITY,
      listeners: new Set(),
      rafId: null,
      microtaskScheduled: false,
      dirty: false,
    };
    liveStreamActivities.set(threadId, store);
  }
  return store;
}

function notifyLiveActivityListeners(store: LiveStreamActivityStore) {
  for (const listener of [...store.listeners]) listener();
}

function flushLiveStreamActivity(threadId: string) {
  const store = liveStreamActivities.get(threadId);
  if (!store) return;
  store.rafId = null;
  store.microtaskScheduled = false;
  if (!store.dirty) return;
  store.dirty = false;
  notifyLiveActivityListeners(store);
}

function cancelLiveActivityFlush(store: LiveStreamActivityStore) {
  if (store.rafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(store.rafId);
  }
  store.rafId = null;
  store.microtaskScheduled = false;
  store.dirty = false;
}

function scheduleLiveActivityFlush(
  threadId: string,
  store: LiveStreamActivityStore,
) {
  if (store.listeners.size === 0) return;
  store.dirty = true;
  if (store.rafId !== null || store.microtaskScheduled) return;
  if (typeof requestAnimationFrame === "function") {
    store.rafId = requestAnimationFrame(() =>
      flushLiveStreamActivity(threadId),
    );
    return;
  }
  store.microtaskScheduled = true;
  queueMicrotask(() => flushLiveStreamActivity(threadId));
}

export function touchLiveStreamActivity(
  threadId: string,
  streaming = true,
  now = Date.now(),
): void {
  if (!threadId) return;
  const store = liveStreamActivities.get(threadId);
  if (!store || store.listeners.size === 0) return;
  const streamingChanged = store.snapshot.streaming !== streaming;
  if (!streamingChanged && store.snapshot.lastActivityAt === now) return;
  store.snapshot = { streaming, lastActivityAt: now };
  if (streamingChanged) {
    cancelLiveActivityFlush(store);
    notifyLiveActivityListeners(store);
    return;
  }
  scheduleLiveActivityFlush(threadId, store);
}

export function stopLiveStreamActivity(threadId: string): void {
  if (!threadId) return;
  const store = liveStreamActivities.get(threadId);
  if (!store) return;
  cancelLiveActivityFlush(store);
  if (store.snapshot.streaming) {
    store.snapshot = {
      streaming: false,
      lastActivityAt: store.snapshot.lastActivityAt,
    };
    notifyLiveActivityListeners(store);
  }
  if (store.listeners.size === 0 && store.snapshot.lastActivityAt === 0) {
    liveStreamActivities.delete(threadId);
  }
}

function clearLiveStreamActivity(threadId: string): void {
  const store = liveStreamActivities.get(threadId);
  if (!store) return;
  cancelLiveActivityFlush(store);
  if (store.snapshot.streaming || store.snapshot.lastActivityAt !== 0) {
    store.snapshot = IDLE_STREAM_ACTIVITY;
    notifyLiveActivityListeners(store);
  }
  if (store.listeners.size === 0) {
    liveStreamActivities.delete(threadId);
  }
}

function subscribeLiveStreamActivity(
  threadId: string | undefined,
  listener: () => void,
): () => void {
  if (!threadId) return () => {};
  const store = getLiveStreamActivityStore(threadId);
  store.listeners.add(listener);
  return () => {
    const current = liveStreamActivities.get(threadId);
    current?.listeners.delete(listener);
    if (
      current &&
      current.listeners.size === 0 &&
      !current.snapshot.streaming &&
      current.snapshot.lastActivityAt === 0
    ) {
      liveStreamActivities.delete(threadId);
    }
  };
}

function getLiveStreamActivitySnapshot(
  threadId: string | undefined,
): LiveStreamActivity {
  if (!threadId) return IDLE_STREAM_ACTIVITY;
  return liveStreamActivities.get(threadId)?.snapshot ?? IDLE_STREAM_ACTIVITY;
}

/**
 * 仅订阅指定 thread 的流式活动状态（text/reasoning/tool delta 与心跳），
 * 不触发整棵 transcript 重渲；run 结束或 detach 时置 `streaming: false`。
 */
export function useLiveStreamActivity(threadId: string | undefined): {
  streaming: boolean;
  lastActivityAt: number;
} {
  const subscribe = useCallback(
    (listener: () => void) => subscribeLiveStreamActivity(threadId, listener),
    [threadId],
  );
  return useSyncExternalStore(
    subscribe,
    () => getLiveStreamActivitySnapshot(threadId),
    () => IDLE_STREAM_ACTIVITY,
  );
}

export function setLiveMessageText(
  threadId: string,
  messageId: string,
  text: string,
) {
  touchLiveStreamActivity(threadId, true);
  liveTextChannel.setEntry(threadId, messageId, text);
}

/**
 * Transitions live streaming entry(ies) to settled (`streaming: false`) WITHOUT deleting their
 * text before `useConversationSession` commits the updated `agent.messages` prop to children.
 * Deleting immediately on `TEXT_MESSAGE_END` caused `LiveBotBubbles` to flash back to the stale
 * first-token `fallbackText` prop for one frame, collapsing message height by thousands of pixels.
 */
function finishLiveMessageText(
  threadId: string,
  messageId?: string,
  finalText?: string,
) {
  liveTextChannel.finishEntry(threadId, messageId, finalText);
}

export function syncLiveMessagesFromSnapshot(
  threadId: string,
  messages: readonly Message[],
  preserve?: {
    textIds?: ReadonlySet<string>;
    reasoningIds?: ReadonlySet<string>;
    toolCallIds?: ReadonlySet<string>;
  },
) {
  const byId = new Map<string, string>();
  const reasoningById = new Map<string, string>();
  const toolArgsById = new Map<string, string>();
  for (const message of messages) {
    if (typeof message.content === "string") {
      byId.set(message.id, message.content);
      if (message.role === "reasoning") {
        reasoningById.set(message.id, message.content);
      }
    }
    if (
      message.role === "assistant" &&
      "toolCalls" in message &&
      Array.isArray(message.toolCalls)
    ) {
      for (const call of message.toolCalls) {
        if (call?.id && typeof call.function?.arguments === "string") {
          toolArgsById.set(call.id, call.function.arguments);
        }
      }
    }
  }
  liveTextChannel.syncEntries(threadId, byId, preserve?.textIds);
  liveReasoningChannel.syncEntries(
    threadId,
    reasoningById,
    preserve?.reasoningIds,
  );
  liveToolCallArgsChannel.syncEntries(
    threadId,
    toolArgsById,
    preserve?.toolCallIds,
  );
}

function pruneSettledLiveMessages(
  threadId: string,
  messages: readonly Message[],
) {
  const hasText = (liveTextChannel.threads.get(threadId)?.entries.size ?? 0) > 0;
  const hasReasoning =
    (liveReasoningChannel.threads.get(threadId)?.entries.size ?? 0) > 0;
  const hasToolArgs =
    (liveToolCallArgsChannel.threads.get(threadId)?.entries.size ?? 0) > 0;
  if (!hasText && !hasReasoning && !hasToolArgs) return;

  const textById = hasText ? new Map<string, string | undefined>() : null;
  const reasoningById = hasReasoning
    ? new Map<string, string | undefined>()
    : null;
  const toolArgsById = hasToolArgs
    ? new Map<string, string | undefined>()
    : null;

  for (const message of messages) {
    if (textById) {
      textById.set(
        message.id,
        typeof message.content === "string" ? message.content : undefined,
      );
    }
    if (reasoningById && message.role === "reasoning") {
      reasoningById.set(
        message.id,
        typeof message.content === "string" ? message.content : undefined,
      );
    }
    if (
      toolArgsById &&
      message.role === "assistant" &&
      "toolCalls" in message &&
      Array.isArray(message.toolCalls)
    ) {
      for (const call of message.toolCalls) {
        if (call?.id) {
          toolArgsById.set(
            call.id,
            typeof call.function?.arguments === "string"
              ? call.function.arguments
              : undefined,
          );
        }
      }
    }
  }

  if (textById) liveTextChannel.pruneEntries(threadId, textById);
  if (reasoningById) liveReasoningChannel.pruneEntries(threadId, reasoningById);
  if (toolArgsById) {
    liveToolCallArgsChannel.pruneEntries(threadId, toolArgsById);
  }
}

export function clearLiveMessageText(threadId: string, messageId?: string) {
  liveTextChannel.clearEntries(threadId, messageId);
}

export function setLiveReasoningText(
  threadId: string,
  messageId: string,
  text: string,
) {
  touchLiveStreamActivity(threadId, true);
  liveReasoningChannel.setEntry(threadId, messageId, text);
}

export function finishLiveReasoningText(
  threadId: string,
  messageId?: string,
  finalText?: string,
) {
  liveReasoningChannel.finishEntry(threadId, messageId, finalText);
}

export function clearLiveReasoningText(threadId: string, messageId?: string) {
  liveReasoningChannel.clearEntries(threadId, messageId);
}

export function setLiveToolCallArgs(
  threadId: string,
  toolCallId: string,
  args: string,
) {
  touchLiveStreamActivity(threadId, true);
  liveToolCallArgsChannel.setEntry(threadId, toolCallId, args);
}

export function finishLiveToolCallArgs(
  threadId: string,
  toolCallId?: string,
  finalArgs?: string,
) {
  liveToolCallArgsChannel.finishEntry(threadId, toolCallId, finalArgs);
}

export function clearLiveToolCallArgs(threadId: string, toolCallId?: string) {
  liveToolCallArgsChannel.clearEntries(threadId, toolCallId);
}

/** Subscribes only a single message leaf to rAF-coalesced token deltas. */
export function useLiveMessageText(
  threadId: string | undefined,
  messageId: string | undefined,
  fallbackText: string,
): { text: string; streaming: boolean } {
  const subscribe = useCallback(
    (listener: () => void) =>
      liveTextChannel.subscribeEntry(threadId, messageId, listener),
    [threadId, messageId],
  );
  const liveEntry = useSyncExternalStore(
    subscribe,
    () => liveTextChannel.getEntrySnapshot(threadId, messageId),
    () => undefined,
  );
  return liveEntry !== undefined
    ? liveEntry
    : { text: fallbackText, streaming: false };
}

/** Subscribes a single reasoning message leaf to rAF-coalesced reasoning deltas. */
export function useLiveReasoningText(
  threadId: string | undefined,
  messageId: string | undefined,
  fallbackText: string,
): { text: string; streaming: boolean } {
  const subscribe = useCallback(
    (listener: () => void) =>
      liveReasoningChannel.subscribeEntry(threadId, messageId, listener),
    [threadId, messageId],
  );
  const liveEntry = useSyncExternalStore(
    subscribe,
    () => liveReasoningChannel.getEntrySnapshot(threadId, messageId),
    () => undefined,
  );
  return liveEntry !== undefined
    ? liveEntry
    : { text: fallbackText, streaming: false };
}

/**
 * Subscribes a WorkRow leaf to all reasoning message segments in a turn,
 * returning the joined live reasoning string at rAF cadence without re-rendering ChatTranscript.
 */
export function useLiveReasoningGroup(
  threadId: string | undefined,
  segments: readonly LiveReasoningSegment[] | undefined,
  fallbackText: string | undefined,
): string {
  const idsKey =
    threadId && segments && segments.length > 0
      ? segments.map((segment) => segment.id).join("\0")
      : "";
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!threadId || !idsKey) return () => {};
      const unsubs = idsKey
        .split("\0")
        .map((id) => liveReasoningChannel.subscribeEntry(threadId, id, listener));
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [threadId, idsKey],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!threadId || !segments || segments.length === 0) {
        return fallbackText ?? "";
      }
      const parts: string[] = [];
      let hasLiveOverride = false;
      for (const segment of segments) {
        const live = liveReasoningChannel.getEntrySnapshot(
          threadId,
          segment.id,
        );
        if (live !== undefined) hasLiveOverride = true;
        const raw = live !== undefined ? live.text : segment.text;
        const trimmed = raw.trim();
        if (trimmed) parts.push(trimmed);
      }
      if (!hasLiveOverride) return fallbackText ?? "";
      return parts.join("\n\n");
    },
    () => fallbackText ?? "",
  );
}

/** Subscribes a single tool-call leaf to rAF-coalesced argument deltas. */
export function useLiveToolCallArgs(
  threadId: string | undefined,
  toolCallId: string | undefined,
  fallbackArgs: string,
): { text: string; streaming: boolean } {
  const subscribe = useCallback(
    (listener: () => void) =>
      liveToolCallArgsChannel.subscribeEntry(threadId, toolCallId, listener),
    [threadId, toolCallId],
  );
  const liveEntry = useSyncExternalStore(
    subscribe,
    () => liveToolCallArgsChannel.getEntrySnapshot(threadId, toolCallId),
    () => undefined,
  );
  return liveEntry !== undefined
    ? liveEntry
    : { text: fallbackArgs, streaming: false };
}

/**
 * Subscribes a leaf component (e.g. WorkRow or BrowserActivity) to live arguments
 * for a set of active tool-call IDs without breaking React's useSyncExternalStore cache contract.
 */
export function useLiveToolCallArgsMap(
  threadId: string | undefined,
  toolCallIds: readonly string[] | undefined,
): ReadonlyMap<string, string> {
  const idsKey =
    threadId && toolCallIds && toolCallIds.length > 0
      ? toolCallIds.join("\0")
      : "";
  const cacheRef = useMemo(
    () => ({ current: EMPTY_STRING_MAP }),
    [],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!threadId || !idsKey) return () => {};
      const unsubs = idsKey
        .split("\0")
        .map((id) =>
          liveToolCallArgsChannel.subscribeEntry(threadId, id, listener),
        );
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [threadId, idsKey],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!threadId || !idsKey) return EMPTY_STRING_MAP;
      const ids = idsKey.split("\0");
      const prev = cacheRef.current;
      let count = 0;
      let changed = false;
      for (const id of ids) {
        const live = liveToolCallArgsChannel.getEntrySnapshot(threadId, id);
        if (live !== undefined) {
          count += 1;
          if (prev.get(id) !== live.text) changed = true;
        } else if (prev.has(id)) {
          changed = true;
        }
      }
      if (!changed && prev.size === count) {
        return prev;
      }
      if (count === 0) {
        cacheRef.current = EMPTY_STRING_MAP;
        return EMPTY_STRING_MAP;
      }
      const next = new Map<string, string>();
      for (const id of ids) {
        const live = liveToolCallArgsChannel.getEntrySnapshot(threadId, id);
        if (live !== undefined) next.set(id, live.text);
      }
      cacheRef.current = next;
      return next;
    },
    () => EMPTY_STRING_MAP,
  );
}

async function readAdmissionReceipt(response: Response, commandId: string) {
  const body: unknown = await response.json().catch(() => null);
  return body !== null &&
    typeof body === "object" &&
    "commandId" in body &&
    body.commandId === commandId &&
    "runId" in body &&
    typeof body.runId === "string" &&
    body.runId.length > 0
    ? { commandId, runId: body.runId }
    : undefined;
}

/** Transport bookkeeping is not model/tool progress. SSE keepalives are comments, not events. */
export function isConversationProgressEvent(event: {
  type: string;
  name?: string;
}): boolean {
  return (
    event.type !== "RAW" &&
    !(event.type === "CUSTOM" && event.name === "chisabot.connection")
  );
}

const AGUI_CLIENT_META_KEY = "@ag-ui/client";

function authoritativeActivityTypes(
  event: unknown,
): string[] | null | undefined {
  if (!event || typeof event !== "object" || !("metadata" in event))
    return undefined;
  const meta = (event as { metadata?: Record<string, unknown> }).metadata;
  if (
    !meta ||
    typeof meta !== "object" ||
    !Object.hasOwn(meta, AGUI_CLIENT_META_KEY)
  ) {
    return undefined;
  }
  const clientMeta = meta[AGUI_CLIENT_META_KEY];
  if (
    !clientMeta ||
    typeof clientMeta !== "object" ||
    Array.isArray(clientMeta)
  ) {
    return [];
  }
  if (!Object.hasOwn(clientMeta, "authoritativeActivityTypes")) {
    return undefined;
  }
  const types = (clientMeta as { authoritativeActivityTypes?: unknown })
    .authoritativeActivityTypes;
  if (types === null) return null;
  if (Array.isArray(types) && types.every((item) => typeof item === "string")) {
    return types;
  }
  return [];
}

/**
 * Replaces `@ag-ui/client`'s default `MESSAGES_SNAPSHOT` merge, which kept existing IDs in place
 * and `.push()`ed missing older IDs to the end (`[2069..2272, 0..2068]`).
 *
 * Keeps `incoming` in canonical chronological order; when `incoming` is a capped tail overlapping
 * `current` past index 0, preserves the disjoint older prefix `current.slice(0, earliestOverlap)`
 * in front, and preserves local-only `activity`/`reasoning` messages at their relative positions.
 */
export function applyMessagesSnapshot(
  current: readonly Message[],
  incoming: readonly Message[],
  event?: { metadata?: Record<string, unknown> },
): Message[] {
  const normalized = incoming.map((message) => {
    const raw = message as Message & { subagentRunId?: string | null };
    if (raw.subagentRunId !== null) return message;
    const copy = { ...raw };
    delete copy.subagentRunId;
    return copy as Message;
  });

  const authActivity = authoritativeActivityTypes(event);
  const incomingHasActivity = normalized.some((m) => m.role === "activity");
  const incomingHasReasoning = normalized.some((m) => m.role === "reasoning");
  const keepLocalSynthetic = (message: Message): boolean => {
    if (message.role === "activity") {
      const activityType = (message as { activityType?: string }).activityType;
      return authActivity
        ? !(activityType !== undefined && authActivity.includes(activityType))
        : authActivity !== null && !incomingHasActivity;
    }
    return message.role === "reasoning" && !incomingHasReasoning;
  };

  if (normalized.length === 0) {
    return current.filter(keepLocalSynthetic);
  }

  const incomingIds = new Set(normalized.map((m) => m.id));
  const currentIndex = new Map(current.map((m, i) => [m.id, i]));

  let earliestOverlap = Number.POSITIVE_INFINITY;
  for (const m of normalized) {
    const idx = currentIndex.get(m.id);
    if (idx !== undefined && idx < earliestOverlap) {
      earliestOverlap = idx;
      if (earliestOverlap === 0) break;
    }
  }

  const hasOlderPrefix =
    earliestOverlap > 0 && Number.isFinite(earliestOverlap);
  const olderPrefix = hasOlderPrefix ? current.slice(0, earliestOverlap) : [];
  const tailSlice = hasOlderPrefix ? current.slice(earliestOverlap) : current;

  const result: Message[] = [...olderPrefix, ...normalized];
  const syntheticToKeep: { afterId: string | null; message: Message }[] = [];
  let lastSurvivingId: string | null = olderPrefix.at(-1)?.id ?? null;
  for (const message of tailSlice) {
    if (incomingIds.has(message.id)) {
      lastSurvivingId = message.id;
    } else if (keepLocalSynthetic(message)) {
      syntheticToKeep.push({ afterId: lastSurvivingId, message });
      lastSurvivingId = message.id;
    }
  }
  for (const { afterId, message } of syntheticToKeep) {
    if (afterId === null) {
      result.unshift(message);
    } else {
      const idx = result.findIndex((m) => m.id === afterId);
      if (idx >= 0) result.splice(idx + 1, 0, message);
      else result.push(message);
    }
  }

  return result;
}

export const SYNTHETIC_CONNECT_RUN_PREFIX = "connect:";

export function isSyntheticConnectRunId(runId: string | undefined): boolean {
  return (
    typeof runId === "string" && runId.startsWith(SYNTHETIC_CONNECT_RUN_PREFIX)
  );
}

const activeStreamingSessions = new Set<ConversationSession>();

function notifyPcStreamingActive(active: boolean): void {
  if (typeof window === "undefined") return;
  const bridge = window.chisabotPC as
    | { setStreamingActive?: (streaming: boolean) => unknown }
    | undefined;
  if (typeof bridge?.setStreamingActive !== "function") return;
  try {
    void Promise.resolve(bridge.setStreamingActive(active)).catch(() => {});
  } catch {
    // Best-effort desktop throttling hint.
  }
}

function acquireSessionStreamingActive(session: ConversationSession): void {
  if (activeStreamingSessions.has(session)) return;
  const wasIdle = activeStreamingSessions.size === 0;
  activeStreamingSessions.add(session);
  if (wasIdle) notifyPcStreamingActive(true);
}

function releaseSessionStreamingActive(session: ConversationSession): void {
  if (!activeStreamingSessions.delete(session)) return;
  if (activeStreamingSessions.size === 0) notifyPcStreamingActive(false);
}

/** 仅供测试重置模块级流式活跃会话集合。 */
export function resetStreamingActiveForTest(): void {
  activeStreamingSessions.clear();
}

/**
 * PERF-02: 只上传本轮需要的尾部消息。
 *
 * 服务端以存储历史为准合并（mergeConversationMessages），上翻历史后把整段已加载消息再传一遍
 * 对线程状态没有贡献，只会放大上传与 commands/dsh_runs 的写入。保留：
 * - 最后一条 assistant 之后的消息（普通新消息 / 工具结果）；
 * - 最后一条 user 起的整轮（重新生成 / 编辑重发时 user 在 assistant 之前）。
 */
export function trimMessagesForUpload(messages: readonly Message[]): Message[] {
  if (messages.length <= 1) return [...messages];
  let lastUser = -1;
  let lastAssistant = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const role = messages[index]?.role;
    if (lastUser < 0 && role === "user") lastUser = index;
    if (lastAssistant < 0 && role === "assistant") lastAssistant = index;
    if (lastUser >= 0 && lastAssistant >= 0) break;
  }
  const start = Math.min(
    Math.max(lastUser, 0),
    lastAssistant >= 0 ? lastAssistant + 1 : 0,
  );
  return messages.slice(start);
}

/** An observer has no model or tool loop. The server owns every execution. */
export class ConversationSession extends HttpAgent {
  private turn = new TurnIdentity();
  private syntheticConnectActive = false;
  private activeMode: "idle" | "run" | "connect" = "idle";
  private liveTurnObserved = false;
  private lastEventAt = 0;
  private readonly acceptedCommands = new Set<string>();
  private readonly activeLiveMessageIds = new Set<string>();
  private readonly activeLiveReasoningIds = new Set<string>();
  private readonly activeLiveToolCallIds = new Set<string>();
  private structureVersion = 0;
  private lastDeltaKind: "none" | "text" | "non-text" = "none";
  private activityDeltaPending = false;
  private readonly activityFlushListeners = new Set<() => void>();
  private readonly flushCoalescedActivity = () => {
    if (!this.activityDeltaPending) return;
    this.activityDeltaPending = false;
    this.structureVersion++;
    for (const listener of [...this.activityFlushListeners]) listener();
  };
  private connection: ConversationConnection = "online";
  private readonly connectionListeners = new Set<() => void>();
  readonly connectionSnapshot = () => this.connection;
  readonly subscribeConnection = (listener: () => void) => {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  };
  private setConnection(connection: ConversationConnection) {
    if (this.connection === connection) return;
    this.connection = connection;
    for (const listener of this.connectionListeners) listener();
  }
  /** 区分真实业务运行与纯历史回放 connect，防止 join 超时后误判为业务忙态。 */
  get isLiveTurnRunning(): boolean {
    if (!this.isRunning) return false;
    if (this.activeMode === "connect") {
      return !this.syntheticConnectActive && this.liveTurnObserved;
    }
    return true;
  }
  /** 最近一次收到进站 SSE 事件或心跳的时间戳（毫秒），0 表示尚未收到。 */
  lastActivityTimestamp(): number {
    return this.lastEventAt;
  }
  private noteInboundActivity(markStreaming = false) {
    const now = Date.now();
    this.lastEventAt = now;
    if (markStreaming) {
      touchLiveStreamActivity(this.threadId, true, now);
    }
  }
  hasActiveLiveMessage() {
    return this.activeLiveMessageIds.size > 0;
  }
  hasActiveLiveNonText() {
    return (
      this.activeLiveReasoningIds.size > 0 ||
      this.activeLiveToolCallIds.size > 0
    );
  }
  structuralVersion(): number {
    return this.structureVersion;
  }
  isNonTextDeltaPending(): boolean {
    return this.lastDeltaKind === "non-text";
  }
  isActivityDeltaPending(): boolean {
    return this.activityDeltaPending;
  }
  clearPendingActivityDelta(): void {
    this.activityDeltaPending = false;
    cancelThreadFlushCallback(this.threadId, this.flushCoalescedActivity);
  }
  subscribeActivityFlush(listener: () => void): () => void {
    this.activityFlushListeners.add(listener);
    return () => {
      this.activityFlushListeners.delete(listener);
    };
  }
  override addMessage(message: Message): void {
    this.lastDeltaKind = "none";
    this.structureVersion++;
    super.addMessage(message);
  }
  override setMessages(messages: Message[]): void {
    this.lastDeltaKind = "none";
    this.activityDeltaPending = false;
    cancelThreadFlushCallback(this.threadId, this.flushCoalescedActivity);
    this.structureVersion++;
    super.setMessages(messages);
    syncLiveMessagesFromSnapshot(this.threadId, messages, {
      textIds: this.activeLiveMessageIds,
      reasoningIds: this.activeLiveReasoningIds,
      toolCallIds: this.activeLiveToolCallIds,
    });
  }
  structuralSignature(): string {
    return this.messages
      .map((message) => {
        const toolCount =
          message.role === "assistant" &&
          "toolCalls" in message &&
          Array.isArray(message.toolCalls)
            ? message.toolCalls.length
            : 0;
        const hasText =
          typeof message.content === "string"
            ? message.content.length > 0
            : Array.isArray(message.content) && message.content.length > 0;
        return `${message.id}:${message.role}:${toolCount}:${hasText ? 1 : 0}`;
      })
      .join("|");
  }
  constructor(
    readonly runtimeAgentId: string,
    threadId: string,
    agentId: string,
    readonly transport: "commands" = "commands",
  ) {
    super({
      agentId,
      threadId,
      url: `/api/conversations/agent/${encodeURIComponent(runtimeAgentId)}/run`,
      fetch: (url, init) => fetch(url, { ...init, credentials: "include" }),
    });
    this.subscribe({
      onEvent: ({ event }) => {
        if (isConversationProgressEvent(event)) {
          this.noteInboundActivity(
            event.type === "TEXT_MESSAGE_START" ||
              event.type === "TEXT_MESSAGE_CONTENT" ||
              event.type === "REASONING_MESSAGE_START" ||
              event.type === "REASONING_MESSAGE_CONTENT" ||
              event.type === "TOOL_CALL_START" ||
              event.type === "TOOL_CALL_ARGS" ||
              event.type === "TOOL_CALL_END" ||
              event.type === "TOOL_CALL_RESULT" ||
              event.type === "ACTIVITY_SNAPSHOT" ||
              event.type === "ACTIVITY_DELTA",
          );
        }
        if (
          event.type === "TEXT_MESSAGE_CONTENT" ||
          event.type === "TOOL_CALL_ARGS" ||
          event.type === "REASONING_MESSAGE_CONTENT"
        ) {
          return;
        }
        this.lastDeltaKind = "none";
        if (
          event.type === "ACTIVITY_SNAPSHOT" ||
          event.type === "ACTIVITY_DELTA"
        ) {
          this.activityDeltaPending = true;
          this.lastDeltaKind = "non-text";
          scheduleThreadFlush(this.threadId, this.flushCoalescedActivity);
        }
      },
      onRunStartedEvent: ({ event }) => {
        this.lastDeltaKind = "none";
        this.noteInboundActivity(false);
        if (isSyntheticConnectRunId(event.runId)) {
          this.syntheticConnectActive = true;
        } else {
          this.syntheticConnectActive = false;
          this.liveTurnObserved = true;
          this.turn.observe(event.runId);
          acquireSessionStreamingActive(this);
        }
        this.setConnection("online");
      },
      onTextMessageStartEvent: ({ event }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveMessageIds.add(event.messageId);
        if (!this.syntheticConnectActive) acquireSessionStreamingActive(this);
        setLiveMessageText(this.threadId, event.messageId, "");
      },
      onTextMessageContentEvent: ({ event, textMessageBuffer }) => {
        this.lastDeltaKind = "text";
        if (textMessageBuffer.length === 0 && (event.delta?.length ?? 0) > 0) {
          this.structureVersion++;
        }
        this.activeLiveMessageIds.add(event.messageId);
        setLiveMessageText(
          this.threadId,
          event.messageId,
          `${textMessageBuffer}${event.delta ?? ""}`,
        );
      },
      onTextMessageEndEvent: ({ event, textMessageBuffer }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveMessageIds.delete(event.messageId);
        finishLiveMessageText(
          this.threadId,
          event.messageId,
          textMessageBuffer,
        );
        flushThreadNow(this.threadId);
      },
      onToolCallStartEvent: ({ event }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveToolCallIds.add(event.toolCallId);
        if (!this.syntheticConnectActive) acquireSessionStreamingActive(this);
        setLiveToolCallArgs(this.threadId, event.toolCallId, "");
        flushThreadNow(this.threadId);
        this.noteInboundActivity(true);
      },
      onToolCallArgsEvent: ({ event, toolCallBuffer }) => {
        this.lastDeltaKind = "non-text";
        this.activeLiveToolCallIds.add(event.toolCallId);
        setLiveToolCallArgs(
          this.threadId,
          event.toolCallId,
          `${toolCallBuffer}${event.delta ?? ""}`,
        );
        this.noteInboundActivity(true);
      },
      onToolCallEndEvent: ({ event, messages }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveToolCallIds.delete(event.toolCallId);
        let committedArgs: string | undefined;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const msg = messages[i];
          if (
            msg?.role === "assistant" &&
            "toolCalls" in msg &&
            Array.isArray(msg.toolCalls)
          ) {
            const call = msg.toolCalls.find((c) => c.id === event.toolCallId);
            if (call && typeof call.function?.arguments === "string") {
              committedArgs = call.function.arguments;
              break;
            }
          }
        }
        finishLiveToolCallArgs(this.threadId, event.toolCallId, committedArgs);
        flushThreadNow(this.threadId);
        this.noteInboundActivity(true);
      },
      onToolCallResultEvent: ({ event }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveToolCallIds.delete(event.toolCallId);
        finishLiveToolCallArgs(this.threadId, event.toolCallId);
        flushThreadNow(this.threadId);
        this.noteInboundActivity(true);
      },
      onReasoningMessageStartEvent: ({ event }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveReasoningIds.add(event.messageId);
        if (!this.syntheticConnectActive) acquireSessionStreamingActive(this);
        setLiveReasoningText(this.threadId, event.messageId, "");
        this.noteInboundActivity(true);
      },
      onReasoningMessageContentEvent: ({ event, reasoningMessageBuffer }) => {
        this.lastDeltaKind = "non-text";
        this.noteInboundActivity(true);
        if (
          reasoningMessageBuffer.trim().length === 0 &&
          (event.delta ?? "").trim().length > 0
        ) {
          this.structureVersion++;
        }
        this.activeLiveReasoningIds.add(event.messageId);
        setLiveReasoningText(
          this.threadId,
          event.messageId,
          `${reasoningMessageBuffer}${event.delta ?? ""}`,
        );
      },
      onReasoningMessageEndEvent: ({ event, reasoningMessageBuffer }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveReasoningIds.delete(event.messageId);
        finishLiveReasoningText(
          this.threadId,
          event.messageId,
          reasoningMessageBuffer,
        );
        flushThreadNow(this.threadId);
      },
      onReasoningEndEvent: () => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveReasoningIds.clear();
        finishLiveReasoningText(this.threadId);
        flushThreadNow(this.threadId);
      },
      onRunFinishedEvent: () => {
        this.lastDeltaKind = "none";
        this.liveTurnObserved = false;
        this.activeLiveMessageIds.clear();
        this.activeLiveReasoningIds.clear();
        this.activeLiveToolCallIds.clear();
        finishLiveMessageText(this.threadId);
        finishLiveReasoningText(this.threadId);
        finishLiveToolCallArgs(this.threadId);
        flushThreadNow(this.threadId);
        stopLiveStreamActivity(this.threadId);
        releaseSessionStreamingActive(this);
        this.setConnection("online");
      },
      onRunErrorEvent: () => {
        this.lastDeltaKind = "none";
        this.liveTurnObserved = false;
        this.activeLiveMessageIds.clear();
        this.activeLiveReasoningIds.clear();
        this.activeLiveToolCallIds.clear();
        finishLiveMessageText(this.threadId);
        finishLiveReasoningText(this.threadId);
        finishLiveToolCallArgs(this.threadId);
        flushThreadNow(this.threadId);
        stopLiveStreamActivity(this.threadId);
        releaseSessionStreamingActive(this);
        this.setConnection("online");
      },
      onRunFinalized: () => {
        this.lastDeltaKind = "none";
        this.liveTurnObserved = false;
        this.activeLiveMessageIds.clear();
        this.activeLiveReasoningIds.clear();
        this.activeLiveToolCallIds.clear();
        finishLiveMessageText(this.threadId);
        finishLiveReasoningText(this.threadId);
        finishLiveToolCallArgs(this.threadId);
        flushThreadNow(this.threadId);
        stopLiveStreamActivity(this.threadId);
        releaseSessionStreamingActive(this);
        this.syntheticConnectActive = false;
        this.setConnection("online");
      },
      onMessagesSnapshotEvent: ({ event }) => {
        this.lastDeltaKind = "none";
        this.structureVersion++;
        this.activeLiveMessageIds.clear();
        this.activeLiveReasoningIds.clear();
        this.activeLiveToolCallIds.clear();
        if (event.messages.length === 0 && this.threadId) {
          adoptNewTopicReasoningOverride(this.runtimeAgentId, this.threadId);
        }
        syncLiveMessagesFromSnapshot(this.threadId, event.messages);
        flushThreadNow(this.threadId);
        for (const message of event.messages)
          if (message.role === "user") this.acceptedCommands.add(message.id);
      },
      onCustomEvent: ({ event }) => {
        if (event.name === "chisabot.headless.waiting") {
          // 审批挂起事件已到达即刷新审批缓存，让审批卡立即出现，不必等 10s 轮询窗口。
          void queryClient.invalidateQueries({ queryKey: ["approvals"] });
        }
        if (
          event.name === "chisabot.connection" &&
          (event.value?.status === "reconnecting" ||
            event.value?.status === "online")
        )
          this.setConnection(event.value.status);
        if (
          event.name === "chisabot.execution" &&
          typeof event.value?.runId === "string" &&
          !isSyntheticConnectRunId(event.value.runId)
        ) {
          this.syntheticConnectActive = false;
          this.liveTurnObserved = true;
          this.turn.observe(event.value.runId);
          acquireSessionStreamingActive(this);
        }
        if (event.name === "chisabot.queue.draining" && event.value) {
          const val = event.value as Record<string, unknown>;
          const nextRunId =
            typeof val.nextRunId === "string" ? val.nextRunId.trim() : "";
          const commandId =
            typeof val.commandId === "string" && val.commandId.trim()
              ? val.commandId.trim()
              : undefined;
          if (nextRunId) {
            this.setPendingHandoffRun(nextRunId, commandId);
            noteServerDispatch(this.threadId, nextRunId);
          }
          if (this.threadId) void restoreQueue(this.threadId);
        }
        if (event.name === "chisabot.turn.handoff" && event.value) {
          const val = event.value as Record<string, unknown>;
          const record = turnHandoffRecordFromEvent(val);
          if (this.threadId && record) {
            recordTurnHandoff(this.threadId, record);
            if (!("canRestoreToBackground" in record)) {
              const threadId = this.threadId;
              void restoreQueue(threadId).then(() => {
                const triage = restoredInboxTriageFor(threadId).get(
                  record.triggerMessageId,
                );
                if (
                  triage?.canOverride &&
                  triage.overrideAction === "restore_interrupted_to_background"
                ) {
                  recordTurnHandoff(threadId, {
                    ...record,
                    canRestoreToBackground: true,
                    ...(triage.overrideExpiresAt !== undefined
                      ? { overrideExpiresAt: triage.overrideExpiresAt }
                      : {}),
                    updatedAt: Date.now(),
                  });
                }
              });
            }
          }
          const nextRunId =
            typeof val.nextRunId === "string" ? val.nextRunId.trim() : "";
          const commandId =
            typeof val.commandId === "string" && val.commandId.trim()
              ? val.commandId.trim()
              : undefined;
          if (nextRunId) {
            this.setPendingHandoffRun(nextRunId, commandId);
            noteServerDispatch(this.threadId, nextRunId);
          }
          if (this.threadId) notifyWorkerStatusSignal(this.threadId);
        }
        if (event.name === "chisabot.turn.status_reply" && event.value) {
          const val = event.value as Record<string, unknown>;
          const snap = extractStatusReplySnapshot(val);
          if (this.threadId && snap) {
            const id =
              typeof val.messageId === "string" && val.messageId.trim()
                ? val.messageId.trim()
                : `status-${Date.now()}`;
            const text =
              typeof val.text === "string" && val.text.trim()
                ? val.text.trim()
                : "查看当前运行状态";
            recordStatusOverlay(this.threadId, {
              id,
              text,
              snapshot: snap,
              canDemote:
                typeof val.canDemote === "boolean"
                  ? val.canDemote
                  : !snap.suspectedStall,
              createdAt: Date.now(),
            });
          }
        }
        if (event.name === "chisabot.inbox.updated" && this.threadId) {
          void restoreQueue(this.threadId);
        }
        if (event.name === "chisabot.worker.status" && this.threadId) {
          notifyWorkerStatusSignal(this.threadId);
        }
        if (event.name === "chisabot.run_history" && event.value) {
          /*
           * 中途接入补看的在途回合历史步骤（OpenBot #41325 借鉴）：已完成的步骤若在本地还
           * 挂着「执行中」的实时行，立即按完成收尾，不再空转；仍在跑的步骤保持实时订阅。
           */
          const val = event.value as {
            steps?: { toolCallId?: unknown; status?: unknown }[];
          };
          if (this.threadId && Array.isArray(val.steps)) {
            for (const step of val.steps) {
              if (
                typeof step.toolCallId === "string" &&
                step.status === "done" &&
                this.activeLiveToolCallIds.has(step.toolCallId)
              ) {
                this.activeLiveToolCallIds.delete(step.toolCallId);
                finishLiveToolCallArgs(this.threadId, step.toolCallId);
              }
            }
            if (val.steps.length > 0) {
              this.noteInboundActivity(true);
              flushThreadNow(this.threadId);
            }
          }
        }
      },
    });
  }
  isCommandAccepted(commandId: string) {
    return this.acceptedCommands.has(commandId);
  }
  async confirmCommand(commandId: string): Promise<true | null> {
    try {
      const response = await fetch(
        `/api/conversations/${encodeURIComponent(this.threadId)}/commands/${encodeURIComponent(commandId)}`,
        { credentials: "include", signal: AbortSignal.timeout(8_000) },
      );
      if (response.ok && (await readAdmissionReceipt(response, commandId))) {
        this.acceptedCommands.add(commandId);
        return true;
      }
    } catch {
      // A failed lookup, including a racing 404, cannot prove non-delivery.
    }
    return null;
  }
  protected override apply(
    input: RunAgentInput,
    events$: Observable<BaseEvent>,
    subscribers: AgentSubscriber[],
  ): Observable<AgentStateMutation> {
    return super.apply(input, events$, [
      ...subscribers,
      {
        onMessagesSnapshotEvent: ({ event, messages }) => ({
          messages: applyMessagesSnapshot(
            messages,
            event.messages,
            event as unknown as { metadata?: Record<string, unknown> },
          ),
          stopPropagation: true,
        }),
      },
    ]);
  }
  protected override prepareRunAgentInput(
    parameters?: RunAgentParameters,
  ): RunAgentInput {
    const input = super.prepareRunAgentInput(parameters);
    return { ...input, messages: trimMessagesForUpload(input.messages) };
  }

  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ) {
    const parent = this.messages.findLast((m) => m.role === "user");
    const turn = new TurnIdentity(
      parent && conversationCommandId(parent.id, parameters?.forwardedProps),
    );
    this.turn = turn;
    this.activeMode = "run";
    this.liveTurnObserved = true;
    this.lastEventAt = Date.now();
    acquireSessionStreamingActive(this);
    try {
      return await super.runAgent(parameters, subscriber);
    } finally {
      this.finishTurn(turn);
    }
  }
  override async connectAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ) {
    const turn = new TurnIdentity();
    this.turn = turn;
    this.activeMode = "connect";
    this.liveTurnObserved = false;
    this.lastEventAt = Date.now();
    try {
      return await super.connectAgent(parameters, subscriber);
    } finally {
      this.finishTurn(turn);
    }
  }
  private finishTurn(turn: TurnIdentity) {
    turn.finish();
    if (this.turn !== turn) return;
    this.activeMode = "idle";
    this.liveTurnObserved = false;
    stopLiveStreamActivity(this.threadId);
    releaseSessionStreamingActive(this);
  }
  override async detachActiveRun(): Promise<void> {
    const turn = this.turn;
    this.abortController?.abort();
    this.activeLiveMessageIds.clear();
    this.activeLiveReasoningIds.clear();
    this.activeLiveToolCallIds.clear();
    finishLiveMessageText(this.threadId);
    finishLiveReasoningText(this.threadId);
    finishLiveToolCallArgs(this.threadId);
    flushThreadNow(this.threadId);
    stopLiveStreamActivity(this.threadId);
    releaseSessionStreamingActive(this);
    try {
      await super.detachActiveRun();
    } finally {
      this.finishTurn(turn);
      if (this.turn === turn) this.setConnection("online");
    }
  }
  override run(rawInput: RunAgentInput): Observable<BaseEvent> {
    const input = injectThreadOverrideForwardedProps(
      rawInput,
      this.runtimeAgentId,
      this.threadId,
    );
    return new Observable((observer) => {
      const abort = new AbortController();
      const parentSignal = this.abortController?.signal;
      const onParentAbort = () => abort.abort(parentSignal?.reason);
      if (parentSignal?.aborted) {
        abort.abort(parentSignal.reason);
      } else {
        parentSignal?.addEventListener("abort", onParentAbort, { once: true });
      }
      const endpoint = `/api/conversations/${encodeURIComponent(this.threadId)}`;
      const turn = this.turn;
      acquireSessionStreamingActive(this);
      const parent = input.messages.findLast(
        (message) => message.role === "user",
      );
      const commandId =
        parent && conversationCommandId(parent.id, input.forwardedProps);
      void (async () => {
        if (!commandId) throw new Error("这条消息没有可接纳的内容。");
        const commandContent = parent?.content;
        await draftFilesSubmitting(commandContent, this.threadId, commandId);
        let response: Response | undefined;
        let receipt: { runId: string; commandId: string } | undefined;
        let admittedInStream = false;
        let sawTerminalEvent = false;
        let admissionEventEmitted = false;
        const deduper = new SseEventDeduper();
        const applyAdmission = (runId: string) => {
          admittedInStream = true;
          this.acceptedCommands.add(commandId);
          draftFilesAccepted(commandContent);
          this.syntheticConnectActive = false;
          this.liveTurnObserved = true;
          if (!turn.runId) turn.observe(runId);
        };
        const handleFrame = (
          frame: SseFrame,
          options?: { emitAdmissionOnRunStarted?: boolean },
        ) => {
          if (frame.comment) {
            this.noteInboundActivity(admittedInStream);
            return;
          }
          if (frame.id !== undefined) {
            const accepted = deduper.accept(frame.id);
            if (!accepted) return;
          }
          const payload = frame.data.trim();
          if (!payload || payload === "[DONE]") return;
          const event = JSON.parse(payload) as BaseEvent & {
            name?: string;
            value?: {
              commandId?: string;
              runId?: string;
              reason?: string;
            };
          };
          this.noteInboundActivity(false);
          if (isResyncRequiredEvent(event)) {
            throw new SseReplayUnavailableError(event.value?.reason);
          }
          if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
            sawTerminalEvent = true;
            if (this.threadId) clearStatusOverlays(this.threadId);
          }
          const isAdmissionEvent =
            event.type === "CUSTOM" &&
            event.name === "chisabot.admission" &&
            event.value?.commandId === commandId &&
            typeof event.value?.runId === "string" &&
            event.value.runId.length > 0;
          if (isAdmissionEvent && event.value?.runId) {
            applyAdmission(event.value.runId);
          }
          try {
            if (!(isAdmissionEvent && admissionEventEmitted)) {
              observer.next(event);
              if (isAdmissionEvent) admissionEventEmitted = true;
            }
            if (
              options?.emitAdmissionOnRunStarted &&
              event.type === "RUN_STARTED" &&
              receipt &&
              !admissionEventEmitted
            ) {
              admissionEventEmitted = true;
              observer.next({
                type: "CUSTOM",
                name: "chisabot.admission",
                value: receipt,
              } as BaseEvent);
            }
          } finally {
            if (
              (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") &&
              this.turn === turn
            ) {
              releaseSessionStreamingActive(this);
            }
          }
        };
        const consumeResponse = async (
          streamResponse: Response,
          options?: { emitAdmissionOnRunStarted?: boolean },
        ) => {
          await readSseStream(streamResponse, {
            signal: abort.signal,
            onFrame: (frame) => handleFrame(frame, options),
          });
        };
        const reconnectCommandStream = async (): Promise<
          "completed" | "not-admitted"
        > => {
          let lastError: unknown;
          for (
            let attempt = 0;
            attempt < SSE_RECONNECT_DELAYS_MS.length;
            attempt += 1
          ) {
            const delay = SSE_RECONNECT_DELAYS_MS[attempt] ?? 0;
            if (delay > 0) {
              try {
                await sleepWithAbort(delay, abort.signal);
              } catch (error) {
                abort.signal.throwIfAborted();
                throw error;
              }
            }
            abort.signal.throwIfAborted();
            const cursor = deduper.lastEventId ?? "0";
            let reconnectResponse: Response;
            try {
              reconnectResponse = await fetch(
                `${endpoint}/events?lastEventId=${encodeURIComponent(cursor)}`,
                {
                  method: "POST",
                  credentials: "include",
                  signal: abort.signal,
                  headers: {
                    "content-type": "application/json",
                    accept: "text/event-stream",
                    "Last-Event-ID": cursor,
                  },
                  body: JSON.stringify({ commandId }),
                },
              );
            } catch (error) {
              abort.signal.throwIfAborted();
              lastError = error;
              continue;
            }
            const contentType =
              reconnectResponse.headers.get("content-type") ?? "";
            if (
              reconnectResponse.ok &&
              contentType.includes("text/event-stream")
            ) {
              try {
                await consumeResponse(reconnectResponse);
              } catch (error) {
                abort.signal.throwIfAborted();
                if (sawTerminalEvent) return "completed";
                if (error instanceof SseReplayUnavailableError) {
                  if (admittedInStream) throw error;
                  return "not-admitted";
                }
                if (!isConnectionDrop(error)) throw error;
                lastError = error;
                continue;
              }
              if (sawTerminalEvent) return "completed";
              lastError = new Error(
                "premature close: SSE stream ended without terminal event",
              );
              continue;
            }
            if (reconnectResponse.status >= 500) {
              lastError = new Error(`HTTP ${reconnectResponse.status}`);
              continue;
            }
            lastError = new Error(
              `premature close: SSE replay endpoint returned HTTP ${reconnectResponse.status}`,
            );
            break;
          }
          if (!admittedInStream) return "not-admitted";
          throw (
            lastError ??
            new Error(
              "premature close: SSE stream ended without terminal event",
            )
          );
        };
        try {
          response = await fetch(`${endpoint}/commands`, {
            method: "POST",
            credentials: "include",
            signal: abort.signal,
            headers: {
              "content-type": "application/json",
              accept: "text/event-stream, application/json",
            },
            body: JSON.stringify({
              agentId: this.runtimeAgentId,
              input: { ...input, tools: [] },
            }),
          });
        } catch {
          abort.signal.throwIfAborted();
        }
        const responseContentType = response?.headers.get("content-type") ?? "";
        if (response?.ok && responseContentType.includes("text/event-stream")) {
          const headerCommandId = response.headers.get("x-chisabot-command-id");
          const headerRunId = response.headers.get("x-chisabot-run-id");
          if (
            headerCommandId === commandId &&
            typeof headerRunId === "string" &&
            headerRunId.length > 0
          ) {
            applyAdmission(headerRunId);
            this.noteInboundActivity(false);
          }
          try {
            await consumeResponse(response);
          } catch (error) {
            abort.signal.throwIfAborted();
            if (sawTerminalEvent) {
              observer.complete();
              return;
            }
            if (error instanceof SseReplayUnavailableError) throw error;
            if (!isConnectionDrop(error)) throw error;
          }
          if (abort.signal.aborted) return;
          if (sawTerminalEvent) {
            observer.complete();
            return;
          }
          const outcome = await reconnectCommandStream();
          if (outcome === "completed") {
            if (!abort.signal.aborted) observer.complete();
            return;
          }
          // Not admitted in the stream: fall through to receipt lookup / /events.
        }
        if (
          response?.ok &&
          !responseContentType.includes("text/event-stream")
        ) {
          receipt = await readAdmissionReceipt(response, commandId);
        } else if (response && !response.ok) {
          /*
           * The server answers a refused admission with a structured JSON error — including
           * the 503 of maintenance/quiesce and the 429 of the turn-concurrency limit. That is a
           * definitive "not accepted": nothing was admitted, so looking the command up would 404
           * and misreport this as unknown delivery. Only a non-JSON refusal (an edge-served error
           * page, a truncated body) leaves delivery genuinely unknown and falls through to the
           * receipt lookup below.
           */
          const rejection = await readSendRejection(response);
          if (rejection) throw rejection;
          if (response.status < 500) {
            throw new Error("消息未被接纳，请重试。");
          }
        }
        if (!receipt) {
          // An interrupted response or 5xx can follow durable admission. Only read the same ID;
          // failing to read it is unknown delivery, not permission to submit the message again.
          abort.signal.throwIfAborted();
          let lookup: Response;
          try {
            lookup = await fetch(
              `${endpoint}/commands/${encodeURIComponent(commandId)}`,
              { credentials: "include", signal: abort.signal },
            );
          } catch (error) {
            abort.signal.throwIfAborted();
            throw new SendDeliveryUnknownError(undefined, { cause: error });
          }
          // A 404 can race the original POST still preparing its agent before commands.accept.
          if (!lookup.ok) throw new SendDeliveryUnknownError();
          receipt = await readAdmissionReceipt(lookup, commandId);
          if (!receipt) throw new SendDeliveryUnknownError();
        }
        const admitted = receipt;
        // Admission is durable even if the event subscription fails before its first frame.
        applyAdmission(admitted.runId);
        abort.signal.throwIfAborted();
        let eventsResponse: Response;
        try {
          eventsResponse = await fetch(`${endpoint}/events`, {
            method: "POST",
            credentials: "include",
            signal: abort.signal,
            headers: {
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify({ commandId }),
          });
        } catch (error) {
          abort.signal.throwIfAborted();
          throw error;
        }
        if (!eventsResponse.ok) {
          if (eventsResponse.status < 500) {
            const error = await eventsResponse.json().catch(() => ({}));
            throw new Error(error?.error ?? "消息未被接纳，请重试。");
          }
          throw new Error(`HTTP ${eventsResponse.status}`);
        }
        const eventsContentType =
          eventsResponse.headers.get("content-type") ?? "";
        if (!eventsContentType.includes("text/event-stream")) {
          throw new Error("premature close: event stream unavailable");
        }
        try {
          await consumeResponse(eventsResponse, {
            emitAdmissionOnRunStarted: true,
          });
        } catch (error) {
          abort.signal.throwIfAborted();
          if (sawTerminalEvent) {
            observer.complete();
            return;
          }
          if (error instanceof SseReplayUnavailableError) throw error;
          if (!isConnectionDrop(error)) throw error;
        }
        if (abort.signal.aborted) return;
        if (sawTerminalEvent) {
          observer.complete();
          return;
        }
        const outcome = await reconnectCommandStream();
        if (outcome === "completed") {
          if (!abort.signal.aborted) observer.complete();
          return;
        }
        throw new Error(
          "premature close: event stream ended without terminal event",
        );
      })().catch((error) => {
        if (!abort.signal.aborted) observer.error(error);
      });
      return () => {
        parentSignal?.removeEventListener("abort", onParentAbort);
        abort.abort();
        if (this.turn === turn) {
          releaseSessionStreamingActive(this);
        }
      };
    });
  }
  private nextSnapshotAfter?: string[];
  private pendingHandoffRun: PendingHandoffRun | null = null;
  private nextConnectTarget?: { runId?: string; commandId?: string };

  setPendingHandoffRun(nextRunId: string, commandId?: string) {
    const trimmed = nextRunId.trim();
    if (!trimmed) return;
    this.pendingHandoffRun = {
      nextRunId: trimmed,
      ...(commandId ? { commandId } : {}),
      threadId: this.threadId,
      at: Date.now(),
    };
  }

  peekPendingHandoffRun(maxAgeMs = 5_000): PendingHandoffRun | null {
    const current = this.pendingHandoffRun;
    if (!current) return null;
    if (Date.now() - current.at > maxAgeMs) {
      this.pendingHandoffRun = null;
      return null;
    }
    return current;
  }

  consumePendingHandoffRun(maxAgeMs = 5_000): PendingHandoffRun | null {
    const current = this.peekPendingHandoffRun(maxAgeMs);
    this.pendingHandoffRun = null;
    return current;
  }

  setNextConnectRun(target?: { runId?: string; commandId?: string }) {
    this.nextConnectTarget = target;
  }
  private snapshotLimit?: number;
  /**
   * 下一次 connect 只要「这几条之后」的快照（sync 合并式接入用，见 snapshotAnchors）；用一次就清掉。
   * 服务器一条都对不上时照旧回封顶快照。
   */
  setConnectSnapshotAfter(ids: readonly string[] | undefined) {
    this.nextSnapshotAfter = ids?.length ? ids.slice(-16) : undefined;
  }
  /** Cold connects on this session use this smaller tail; the server still caps it at its own maximum. */
  setConnectSnapshotLimit(limit: number | undefined) {
    this.snapshotLimit =
      typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
        ? limit
        : undefined;
  }
  protected override connect(input: RunAgentInput) {
    if (isBotDeleted(this.runtimeAgentId) || isBotDeleted(this.agentId)) {
      return EMPTY;
    }
    const snapshotAfter = this.nextSnapshotAfter;
    this.nextSnapshotAfter = undefined;
    const connectTarget = this.nextConnectTarget;
    this.nextConnectTarget = undefined;
    const observer = new HttpAgent({
      url: `/api/conversations/agent/${encodeURIComponent(this.runtimeAgentId)}/connect`,
      // 服务器的 connect 只读 threadId：不再把这台手里的整段消息（长对话几百 KB）每次都上传一遍。
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          credentials: "include",
          body: JSON.stringify({
            threadId: input.threadId,
            runId: connectTarget?.runId ?? input.runId,
            ...(connectTarget?.commandId
              ? { commandId: connectTarget.commandId }
              : {}),
            ...(snapshotAfter ? { snapshotAfter } : {}),
            ...(this.snapshotLimit
              ? { snapshotLimit: this.snapshotLimit }
              : {}),
          }),
        }),
    });
    return observer.run(input);
  }
  captureStop() {
    if (this.activeMode === "idle" || this.syntheticConnectActive) return null;
    const turn = this.turn;
    return turn.capture(
      this.threadId,
      () => this.turn === turn && this.activeMode !== "idle",
      () => void this.detachActiveRun().catch(() => {}),
      () => this.turn === turn,
    );
  }
  /** Capture at submission, not when a delayed watchdog or reconciliation callback fires. */
  watchdogStop() {
    const turn = this.turn;
    return () => {
      if (this.turn !== turn) return;
      const handle = this.captureStop();
      if (!handle) return;
      void handle.send().catch(() => {});
      handle.detach();
    };
  }
  async stop() {
    const handle = this.captureStop();
    if (!handle) return { stopped: false };
    const result = await handle.send();
    handle.detach();
    return result;
  }
}

type SessionEntry = { agent: ConversationSession; consumers: number };
const sessions = new Map<string, SessionEntry>();

/** 立即断开并回收指定已删 Bot 的全部会话长连接，避免删除瞬间仍重连 /connect。 */
export function abortSessionsForAgent(agentId: string): void {
  for (const [key, entry] of sessions) {
    if (
      entry.agent.agentId === agentId ||
      entry.agent.runtimeAgentId === agentId
    ) {
      sessions.delete(key);
      clearLiveMessageText(entry.agent.threadId);
      clearLiveReasoningText(entry.agent.threadId);
      clearLiveToolCallArgs(entry.agent.threadId);
      clearLiveStreamActivity(entry.agent.threadId);
      entry.agent.clearPendingActivityDelta();
      clearThreadFlushState(entry.agent.threadId);
      void entry.agent.detachActiveRun();
    }
  }
}

/** 切换运行环境时断开并回收全部会话长连接与流式缓存。 */
export function abortAllSessions(): void {
  for (const [key, entry] of sessions) {
    sessions.delete(key);
    clearLiveMessageText(entry.agent.threadId);
    clearLiveReasoningText(entry.agent.threadId);
    clearLiveToolCallArgs(entry.agent.threadId);
    clearLiveStreamActivity(entry.agent.threadId);
    entry.agent.clearPendingActivityDelta();
    clearThreadFlushState(entry.agent.threadId);
    void entry.agent.detachActiveRun();
  }
}

registerAgentSessionAborter(abortSessionsForAgent);
registerEnvironmentResetHook(abortAllSessions);

function retainSession(key: string, entry: SessionEntry) {
  entry.consumers++;
  sessions.set(key, entry);
  return () => {
    entry.consumers--;
    // StrictMode and same-commit remounts release then reacquire the same session.
    // KeepAlive's actual eviction is the resource boundary, not merely hiding a tab.
    queueMicrotask(() => {
      if (entry.consumers !== 0 || sessions.get(key) !== entry) return;
      sessions.delete(key);
      clearLiveMessageText(entry.agent.threadId);
      clearLiveReasoningText(entry.agent.threadId);
      clearLiveToolCallArgs(entry.agent.threadId);
      clearLiveStreamActivity(entry.agent.threadId);
      entry.agent.clearPendingActivityDelta();
      clearThreadFlushState(entry.agent.threadId);
      // This only closes the browser's observer. A server-owned run keeps executing.
      void entry.agent.detachActiveRun();
    });
  };
}
export function ConversationSessionProvider({
  children,
  transport = "commands",
}: {
  children: ReactNode;
  transport?: "commands";
}) {
  return createElement(
    ConversationTransport,
    { value: transport },
    children,
  );
}
export function useConversationSession({
  agentId,
  runtimeAgentId,
  threadId,
}: {
  agentId: string;
  runtimeAgentId: string;
  threadId: string;
}) {
  const transport = useContext(ConversationTransport);
  const key = JSON.stringify([threadId, runtimeAgentId, transport]);
  const entry = useMemo(() => {
    let entry = sessions.get(key);
    if (!entry) {
      entry = {
        agent: new ConversationSession(
          runtimeAgentId,
          threadId,
          agentId,
          transport,
        ),
        consumers: 0,
      };
      sessions.set(key, entry);
    }
    return entry;
  }, [key, threadId, runtimeAgentId, agentId, transport]);
  const agent = entry.agent;
  useLayoutEffect(() => retainSession(key, entry), [key, entry]);
  const connectionStatus = useSyncExternalStore(
    agent.subscribeConnection,
    agent.connectionSnapshot,
    agent.connectionSnapshot,
  );
  const [revision, refresh] = useReducer((value) => value + 1, 0);
  useLayoutEffect(() => {
    if (revision >= 0) pruneSettledLiveMessages(threadId, agent.messages);
  }, [threadId, agent, revision]);
  useExternalConnection(objectConnectionKey(agent), () => {
    let lastVersion = agent.structuralVersion();
    let lastLength = agent.messages.length;
    let lastTailId = agent.messages.at(-1)?.id;
    let lastLiveTurn = agent.isLiveTurnRunning;

    const forceRefresh = () => {
      lastVersion = agent.structuralVersion();
      lastLength = agent.messages.length;
      lastTailId = agent.messages.at(-1)?.id;
      lastLiveTurn = agent.isLiveTurnRunning;
      refresh();
    };

    const syncLiveTurn = (): boolean => {
      const next = agent.isLiveTurnRunning;
      if (next !== lastLiveTurn) {
        forceRefresh();
        return true;
      }
      return false;
    };

    const unsubscribeActivity = agent.subscribeActivityFlush(forceRefresh);
    const subscription = agent.subscribe({
      onMessagesChanged: () => {
        const nextVersion = agent.structuralVersion();
        const nextLength = agent.messages.length;
        const nextTailId = agent.messages.at(-1)?.id;
        if (
          nextVersion !== lastVersion ||
          nextLength !== lastLength ||
          nextTailId !== lastTailId
        ) {
          forceRefresh();
          return;
        }
        if (agent.isNonTextDeltaPending() || agent.isActivityDeltaPending()) {
          return;
        }
        if (!agent.hasActiveLiveMessage() && !agent.hasActiveLiveNonText()) {
          forceRefresh();
        }
      },
      onStateChanged: forceRefresh,
      onRunInitialized: forceRefresh,
      onRunStartedEvent: () => {
        syncLiveTurn();
      },
      onCustomEvent: ({ event }) => {
        if (event.name === "chisabot.execution") {
          syncLiveTurn();
        }
      },
      onRunFinalized: forceRefresh,
      onRunFinishedEvent: () => {
        if (!syncLiveTurn()) forceRefresh();
      },
      onRunErrorEvent: () => {
        if (!syncLiveTurn()) forceRefresh();
      },
      onRunFailed: () => {
        if (!syncLiveTurn()) forceRefresh();
      },
      onTextMessageEndEvent: forceRefresh,
      onToolCallEndEvent: forceRefresh,
      onToolCallResultEvent: forceRefresh,
      onReasoningMessageEndEvent: forceRefresh,
      onReasoningEndEvent: forceRefresh,
      onMessagesSnapshotEvent: forceRefresh,
    });
    return () => {
      unsubscribeActivity();
      subscription.unsubscribe();
    };
  });
  return { agent, isReady: true, connectionStatus };
}

export const conversationClient = {
  getAgent(agentId: string) {
    return [...sessions.values()].find(
      (entry) => entry.agent.agentId === agentId,
    )?.agent;
  },
  runAgent({
    agent,
    ...parameters
  }: RunAgentParameters & { agent: ConversationSession }) {
    return agent.runAgent({ ...parameters, tools: [] });
  },
  connectAgent({ agent }: { agent: ConversationSession }) {
    return agent.connectAgent();
  },
  stopAgent({ agent }: { agent: ConversationSession }) {
    return agent.stop();
  },
};

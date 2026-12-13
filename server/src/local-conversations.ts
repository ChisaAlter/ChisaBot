import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  compactEvents,
  defaultApplyEvents,
  EventType,
  type Message,
} from "@ag-ui/client";
import { MessageSchema } from "@ag-ui/core/schemas";
import { EMPTY, from, Observable, ReplaySubject, Subject } from "rxjs";
import { concatMap, filter, take } from "rxjs/operators";
import {
  capConnectMessages,
  snapshotSince,
} from "../../shared/connect-snapshot";
import {
  readMessageCreatedAt,
  stampMessageCreatedAt,
  withMessageCreatedAt,
} from "../../shared/message-timestamp";
import {
  isStoppedEmptyReplyId,
  STOPPED_EMPTY_REPLY_TEXT,
  stoppedEmptyReplyMessageId,
} from "../../shared/stopped-reply";
import { forgetHistorySummaries } from "./agents/history-budget";
import { fallbackNotice } from "./agents/model-fallback";
import { RunTimer } from "./agents/run-timing";
import {
  buildStopSummary,
  buildStopSummaryFromDb,
  type StopSummaryOperation,
} from "./agents/stop-summary";
import {
  deleteDirectSearchMessage,
  deleteDirectThreadSearchMessages,
  deleteDirectUserSearchMessages,
  syncDirectThreadSearchMessages,
  upsertDirectSearchMessage,
} from "./channels/search-index";
import { readReleaseLocksOnStart } from "./config";
import { withConfirmTurn, withToolAbort } from "./confirmations/context";
import {
  aggregateSessionSpend,
  estimateTokens,
  readingFromRunFinished,
  type ThreadContextReading,
} from "./context-usage";
import {
  BACKGROUND_CAPACITY,
  backgroundCount,
  CAPACITY_WAIT_MESSAGE,
  createExecutionCapacity,
  lockBackgroundAccount,
  reportCapacityState,
} from "./conversations/capacity";
import {
  type ConversationCommands,
  createConversationCommands,
} from "./conversations/commands";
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
} from "./conversations/dsh-settlement-kernel";
import {
  resolveInboxMessage,
  retainInboxAttachments,
  stripInboxContext,
} from "./conversations/inbox-message";
import { createConversationInteractions } from "./conversations/interactions";
import { assertConversationAdmissionOpen } from "./conversations/maintenance";
import {
  deriveWorkerTitleFromMessage,
  evaluateMidTurnTriage,
  executeTriageOverride,
  type MidTurnTriageClassifier,
  resolveCommittedTriageContract,
  TRIAGE_CLASSIFIER_BUDGET_MS,
  type TriageExecutionPhase,
  type TriageOverrideAction,
  TriageOverrideError,
} from "./conversations/mid-turn-triage";
import { createDshRunJournal } from "./conversations/run-journal";
import {
  type AgentRunnerConnectRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
  type ConversationRunner,
  createEventLifecycles,
  createRunEventFinalizer,
} from "./conversations/runner";
import { resolveStopTarget } from "./conversations/stop-target";
import {
  capMessagesSnapshotEvent,
  sanitizeWireEvent,
  stripWaitingContinuationMessages,
} from "./conversations/wire-events";
import type { Database } from "./db/client";
import { ensureLocalAgentTasksCapacityActiveColumn } from "./db/runtime-tables/local-agents";
import { imageDimsFor } from "./image-dims";
import { messageTimestampsFor } from "./message-timestamps";
import {
  GENERIC_FAILURE,
  publicError,
  publicErrorMessage,
  redactPublicText,
} from "./public-error";
import { beginTurn } from "./runtime/quiesce";
import { cancelSchedulesForDeletedThreads } from "./schedules/service";
import {
  annotateMessagesWithBranches,
  BranchError,
  hasBranchTree,
  selectThreadBranch,
  syncBranchNodesFromMessages,
} from "./thread-branches";
import {
  anchorsPresent,
  classifyMidTurnIntent,
  INBOX_TEXT_LIMIT,
  isWorkerResult,
  newSteerSession,
  ThreadInbox,
  type TranscriptInjection,
  textOfMessage,
  WORKER_RESULT_MARKER,
  weaveMessages,
  withSteering,
} from "./thread-inbox";
import {
  createThreadMessagesCache,
  DEFAULT_HISTORY_PAGE_MESSAGES,
  parseTailLimit,
  readCachedThreadMessages,
  THREAD_MESSAGES_DELTA_HANDLED_HEADER,
} from "./thread-messages-delta";
import {
  dropTombstoned,
  ensureTruncationTable,
  revokeDshExecutionState,
  TruncateError,
  tombstones,
  truncateThread,
} from "./thread-truncate";
import {
  createTurnOriginContext,
  extractOriginExcerptFromMessage,
  withTurnOriginContext,
} from "./workers/origin-context";
import {
  extractWorkerTaskInput,
  type WorkerCancelOutcome,
  type WorkerTaskInput,
} from "./workers/types";

/**
 * 接入回放瘦身（DESIGN.md §83）。存下的每一轮 RUN_STARTED 都带着那一刻完整的 input：系统上下文（context）、
 * 工具定义（tools）和到那一刻为止的全部消息（messages）。n 轮就是 n 份，越聊越大——实测一段 35 轮的对话
 * 回放 3.4 MB（context 2.2 MB + tools 1 MB），打开 / 切换到它时浏览器要先下完这些。
 *
 * 客户端回放时只用 RUN_STARTED.input.messages 里「它还没有的那几条」（AG-UI `defaultApplyEvents`：按 id 找，
 * 有就跳过），context / tools 根本不看。所以：前面几轮 input 里已经出现过的消息不再重复发，context / tools 发空数组。
 * 客户端得到的消息列表和以前完全一样，只是少传了重复的部分。只改接入回放，不改存储，不改正在跑的那一轮的实时事件。
 */
export function slimReplay(events: readonly BaseEvent[]): BaseEvent[] {
  const seen = new Set<string>();
  return events.map((event) => {
    if (event.type !== EventType.RUN_STARTED) return event;
    const started = event as BaseEvent & {
      input?: {
        messages?: { id?: unknown }[];
        context?: unknown;
        tools?: unknown;
      };
    };
    const input = started.input;
    if (!input || typeof input !== "object") return event;
    const messages = Array.isArray(input.messages) ? input.messages : [];
    const fresh = messages.filter(
      (message) => typeof message?.id !== "string" || !seen.has(message.id),
    );
    for (const message of messages)
      if (typeof message?.id === "string") seen.add(message.id);
    return {
      ...started,
      input: { ...input, messages: fresh, context: [], tools: [] },
    } as BaseEvent;
  });
}

/**
 * Which user message opened a stopped run (DOG-friction 2026-10-19).
 *
 * RUN_STARTED.input.messages is the *new* messages for that run — often the latest user
 * turn, sometimes several (inbox claim + send). Walk from the *latest* id in that input
 * back to the nearest user row (same rule as fallbackTurns). Using Math.min here used to
 * pin 「已停止」 to an earlier turn's reply when the input carried more than one user message.
 */
export function userMessageIdForStoppedRun(
  inputMessageIds: readonly string[],
  messages: readonly { id: string; role: string }[],
): string | null {
  const position = new Map(
    messages.map((message, index) => [message.id, index]),
  );
  const indexes = inputMessageIds
    .map((id) => position.get(id))
    .filter((index): index is number => index !== undefined);
  if (!indexes.length) return null;
  for (let at = Math.max(...indexes); at >= 0; at -= 1) {
    const message = messages[at];
    if (message?.role === "user") return message.id;
  }
  return null;
}

/** Errors also satisfy the existing history reader's platform-error contract. */
export class LocalConversationError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PlatformRequestError";
  }
}

export type LocalHistoryMessage = {
  id: string;
  role: string;
  content?: unknown;
  activityType?: string;
  toolCalls?: { id: string; name: string; args: string }[];
  toolCallId?: string;
};

/** Headless turns use flat tools; HTTP keeps the canonical AG-UI message format. */
export function toLocalHistoryMessage(message: Message): LocalHistoryMessage {
  if (message.role !== "assistant") return { ...message };
  const { toolCalls, ...rest } = message;
  return {
    ...rest,
    ...(toolCalls
      ? {
          toolCalls: toolCalls.map((call) => ({
            id: call.id,
            name: call.function.name,
            args: call.function.arguments,
          })),
        }
      : {}),
  };
}

/** Saved history is authoritative: clients can append IDs but cannot rewrite old messages. */
export function mergeConversationMessages(
  stored: readonly Message[],
  incoming: readonly Message[],
): Message[] {
  const messages = [...stored];
  const known = new Set(stored.map((message) => message.id));
  for (const message of incoming) {
    if (known.has(message.id)) continue;
    known.add(message.id);
    // 保持 assistant(toolCalls) 与其 tool(toolCallId) 严格紧邻，避免运行中直插落库的用户消息插在工具调用与结果之间导致上游 API 400 或重发调用。
    if (message.role === "tool" && "toolCallId" in message && message.toolCallId) {
      const toolCallId = message.toolCallId;
      const callIndex = messages.findIndex(
        (candidate) =>
          candidate.role === "assistant" &&
          candidate.toolCalls?.some((call) => call.id === toolCallId),
      );
      if (callIndex >= 0) {
        let insertAt = callIndex + 1;
        while (messages[insertAt]?.role === "tool") insertAt++;
        messages.splice(insertAt, 0, message);
        continue;
      }
    }
    messages.push(message);
  }
  return messages;
}

/**
 * 为本轮新入库消息同源盖服务端权威 UTC ISO 时间戳（CB-160）：
 * - 已落库的 `stored` 消息绝不改写；
 * - 同一 `messageId` 在 `incoming` 与 `visible` 上获得完全相同的字符串，避免 `prepareConversationMessages`
 *   的 `JSON.stringify` 比对把正常用户消息误判进 `privateIds`。
 */
export function stampTurnInputMessages(
  stored: readonly Message[],
  incoming: readonly Message[],
  visible: readonly Message[],
  options: {
    canonicalInbox?: ReadonlyMap<string, Message>;
    now?: () => string;
  } = {},
): { incoming: Message[]; visible: Message[] } {
  const storedIds = new Set(stored.map((message) => message.id));
  const stampedAtById = new Map<string, string>();
  const now = options.now ?? (() => new Date().toISOString());
  let turnTimestamp: string | undefined;
  const resolveTimestamp = (id: string): string => {
    const existing = stampedAtById.get(id);
    if (existing) return existing;
    const inboxTimestamp = readMessageCreatedAt(
      options.canonicalInbox?.get(id),
    );
    let resolved = inboxTimestamp;
    if (!resolved) {
      if (!turnTimestamp) turnTimestamp = now();
      resolved = turnTimestamp;
    }
    stampedAtById.set(id, resolved);
    return resolved;
  };
  const stampList = (list: readonly Message[]): Message[] =>
    list.map((message) => {
      if (storedIds.has(message.id)) return message;
      if (message.role !== "user" && message.role !== "assistant") {
        return message;
      }
      return withMessageCreatedAt(message, resolveTimestamp(message.id));
    });
  const stampedIncoming = stampList(incoming);
  const stampedVisible =
    visible === incoming ? stampedIncoming : stampList(visible);
  return { incoming: stampedIncoming, visible: stampedVisible };
}

/** 将本轮 `TEXT_MESSAGE_START` 权威时间贴回待落库的 `assistant` 消息，确保流式与存储完全一致。 */
export function applyAssistantTimestamps(
  messages: readonly Message[],
  createdAtById: ReadonlyMap<string, string>,
): Message[] {
  if (createdAtById.size === 0) return messages as Message[];
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== "assistant") return message;
    const createdAt = createdAtById.get(message.id);
    if (!createdAt) return message;
    const stamped = withMessageCreatedAt(message, createdAt);
    if (stamped !== message) changed = true;
    return stamped;
  });
  return changed ? next : (messages as Message[]);
}

export type AssistantDeliveryOriginItem = {
  deliveryId: string;
  workerId: string;
  title: string;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  replyToMessageId: string | null;
  replyToExcerpt: string | null;
};

export type AssistantOriginMetadata = {
  deliveryId?: string;
  replyToMessageId?: string;
  replyToExcerpt?: string;
  originTaskId?: string;
  originTaskTitle?: string;
  originDeliveries?: AssistantDeliveryOriginItem[];
};

function parseDeliveryOriginRecord(
  record: Record<string, unknown> | undefined,
  fallbackDeliveryId?: string,
): AssistantDeliveryOriginItem | null {
  if (!record) return null;
  const nested =
    record.chisabotWorkerResult &&
    typeof record.chisabotWorkerResult === "object" &&
    !Array.isArray(record.chisabotWorkerResult)
      ? (record.chisabotWorkerResult as Record<string, unknown>)
      : record.chisabotBackgroundToolResult &&
          typeof record.chisabotBackgroundToolResult === "object" &&
          !Array.isArray(record.chisabotBackgroundToolResult)
        ? (record.chisabotBackgroundToolResult as Record<string, unknown>)
        : undefined;
  const pickStr = (
    ...candidates: (unknown | undefined)[]
  ): string | undefined => {
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
    return undefined;
  };
  const replyToMessageId = pickStr(
    record.replyToMessageId,
    record.originMessageId,
    nested?.replyToMessageId,
    nested?.originMessageId,
  );
  const replyToExcerpt = pickStr(
    record.replyToExcerpt,
    record.originMessageExcerpt,
    nested?.replyToExcerpt,
    nested?.originMessageExcerpt,
  );
  const workerId = pickStr(
    record.originTaskId,
    record.workerId,
    nested?.workerId,
    record.id,
    fallbackDeliveryId,
  );
  const title = pickStr(
    record.originTaskTitle,
    record.title,
    nested?.title,
    nested?.toolName ? `后台工具「${String(nested.toolName)}」` : undefined,
  );
  const deliveryId = pickStr(
    record.deliveryId,
    nested?.deliveryId,
    fallbackDeliveryId,
    workerId ? `worker-result-${workerId}` : undefined,
  );
  if (!replyToMessageId && !replyToExcerpt && !workerId && !title) {
    return null;
  }
  return {
    deliveryId: deliveryId ?? workerId ?? "delivery",
    workerId: workerId ?? deliveryId ?? "worker",
    title: title ?? "后台任务",
    originMessageId: replyToMessageId ?? null,
    originMessageExcerpt: replyToExcerpt ?? null,
    replyToMessageId: replyToMessageId ?? null,
    replyToExcerpt: replyToExcerpt ?? null,
  };
}

function toAssistantOriginMetadata(
  item: AssistantDeliveryOriginItem,
  extras?: readonly AssistantDeliveryOriginItem[],
): AssistantOriginMetadata {
  return {
    deliveryId: item.deliveryId,
    ...(item.replyToMessageId
      ? { replyToMessageId: item.replyToMessageId }
      : {}),
    ...(item.replyToExcerpt ? { replyToExcerpt: item.replyToExcerpt } : {}),
    originTaskId: item.workerId,
    originTaskTitle: item.title,
    ...(extras && extras.length > 1
      ? { originDeliveries: extras.map((entry) => ({ ...entry })) }
      : {}),
  };
}

/**
 * 提取本批全部后台任务 / 后台只读工具回流的独立交付来源列表（按交付顺序），
 * 严禁把批量回流的多个 worker 合并覆盖成最后一条用户消息。
 */
export function extractDeliveryOrigins(
  forwardedProps: unknown,
  messages?: readonly Message[],
): AssistantDeliveryOriginItem[] {
  const out: AssistantDeliveryOriginItem[] = [];
  const seen = new Set<string>();
  const push = (item: AssistantDeliveryOriginItem | null) => {
    if (!item || seen.has(item.deliveryId)) return;
    seen.add(item.deliveryId);
    out.push(item);
  };

  if (
    forwardedProps &&
    typeof forwardedProps === "object" &&
    !Array.isArray(forwardedProps)
  ) {
    const props = forwardedProps as Record<string, unknown>;
    const delivery =
      props.chisabotWorkerDelivery &&
      typeof props.chisabotWorkerDelivery === "object" &&
      !Array.isArray(props.chisabotWorkerDelivery)
        ? (props.chisabotWorkerDelivery as Record<string, unknown>)
        : undefined;
    push(parseDeliveryOriginRecord(delivery));
  }

  if (messages?.length) {
    // 收集末尾连续的后台交付消息（遇到普通用户消息即停），按原始入队顺序输出。
    const trailingDeliveries: Message[] = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role !== "user") continue;
      if (!isWorkerResult(message)) break;
      trailingDeliveries.push(message);
    }
    trailingDeliveries.reverse();
    for (const message of trailingDeliveries) {
      const meta = (message as Message & { metadata?: unknown }).metadata;
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        push(
          parseDeliveryOriginRecord(
            meta as Record<string, unknown>,
            message.id,
          ),
        );
      }
    }
  }
  return out;
}

export function extractDeliveryOriginMetadata(
  forwardedProps: unknown,
  messages?: readonly Message[],
): AssistantOriginMetadata | null {
  const origins = extractDeliveryOrigins(forwardedProps, messages);
  const primary = origins[0];
  if (!primary) return null;
  return toAssistantOriginMetadata(primary, origins);
}

/**
 * 按独立交付 ID 管理单次运行中的后台回流归属账本，彻底替代共享单一 `activeDeliveryOrigin`：
 * - 单条回流时精准 1:1 绑定该交付的 `deliveryId` / `originTaskId` / `replyToMessageId`；
 * - 批量多条回流时按交付队列依次精准挂载，或为汇总消息完整保留 `originDeliveries` 绝不串台覆盖；
 * - 收到新的普通用户消息时立即清空旧回流上下文，避免污染后续普通回复。
 */
export function createDeliveryOriginLedger(
  initialForwardedProps?: unknown,
  initialMessages?: readonly Message[],
) {
  const byDeliveryId = new Map<string, AssistantDeliveryOriginItem>();
  const pendingQueue: AssistantDeliveryOriginItem[] = [];
  const boundByAssistantId = new Map<string, AssistantOriginMetadata>();

  const ingest = (
    forwardedProps: unknown,
    messages?: readonly Message[],
  ): void => {
    if (
      messages?.some(
        (message) => message.role === "user" && !isWorkerResult(message),
      ) &&
      !messages.some(
        (message) => message.role === "user" && isWorkerResult(message),
      )
    ) {
      pendingQueue.length = 0;
      return;
    }
    const items = extractDeliveryOrigins(forwardedProps, messages);
    for (const entry of items) {
      if (!byDeliveryId.has(entry.deliveryId)) {
        byDeliveryId.set(entry.deliveryId, entry);
        pendingQueue.push(entry);
      }
    }
  };

  ingest(initialForwardedProps, initialMessages);

  return {
    recordBatch(forwardedProps: unknown, messages?: readonly Message[]) {
      ingest(forwardedProps, messages);
    },
    clearForUserTurn() {
      pendingQueue.length = 0;
    },
    bindAssistantMessage(
      messageId: string,
      explicitDeliveryId?: string,
    ): AssistantOriginMetadata | null {
      const existing = boundByAssistantId.get(messageId);
      if (existing) return existing;
      if (explicitDeliveryId) {
        const matched = byDeliveryId.get(explicitDeliveryId);
        if (matched) {
          const idx = pendingQueue.findIndex(
            (entry) => entry.deliveryId === explicitDeliveryId,
          );
          if (idx >= 0) pendingQueue.splice(idx, 1);
          const meta = toAssistantOriginMetadata(matched);
          boundByAssistantId.set(messageId, meta);
          return meta;
        }
      }
      const next = pendingQueue.shift();
      if (!next) return null;
      const meta = toAssistantOriginMetadata(next);
      boundByAssistantId.set(messageId, meta);
      return meta;
    },
    pendingCount() {
      return pendingQueue.length;
    },
    boundMap(): ReadonlyMap<string, AssistantOriginMetadata> {
      return boundByAssistantId;
    },
  };
}

export function applyAssistantOriginMetadata(
  messages: readonly Message[],
  originById: ReadonlyMap<string, AssistantOriginMetadata>,
): Message[] {
  if (originById.size === 0) return messages as Message[];
  let changed = false;
  const next = messages.map((message) => {
    if (message.role !== "assistant") return message;
    const origin = originById.get(message.id);
    if (!origin) return message;
    const record = message as Message & { metadata?: unknown };
    const existing =
      record.metadata &&
      typeof record.metadata === "object" &&
      !Array.isArray(record.metadata)
        ? (record.metadata as Record<string, unknown>)
        : undefined;
    const merged: Record<string, unknown> = {
      ...existing,
      ...(origin.deliveryId ? { deliveryId: origin.deliveryId } : {}),
      ...(origin.replyToMessageId
        ? { replyToMessageId: origin.replyToMessageId }
        : {}),
      ...(origin.replyToExcerpt
        ? { replyToExcerpt: origin.replyToExcerpt }
        : {}),
      ...(origin.originTaskId ? { originTaskId: origin.originTaskId } : {}),
      ...(origin.originTaskTitle
        ? { originTaskTitle: origin.originTaskTitle }
        : {}),
      ...(origin.originDeliveries?.length
        ? { originDeliveries: origin.originDeliveries }
        : {}),
    };
    if (
      existing &&
      existing.deliveryId === merged.deliveryId &&
      existing.replyToMessageId === merged.replyToMessageId &&
      existing.replyToExcerpt === merged.replyToExcerpt &&
      existing.originTaskId === merged.originTaskId &&
      existing.originTaskTitle === merged.originTaskTitle
    ) {
      return message;
    }
    changed = true;
    return { ...message, metadata: merged } as Message;
  });
  return changed ? next : (messages as Message[]);
}

function eventWithMetadata(
  event: BaseEvent,
  extra: Record<string, unknown>,
): BaseEvent {
  const keys = Object.keys(extra);
  if (keys.length === 0) return event;
  const record = event as BaseEvent & { metadata?: unknown };
  const existingMeta =
    record.metadata &&
    typeof record.metadata === "object" &&
    !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  return {
    ...event,
    metadata: { ...existingMeta, ...extra },
  } as BaseEvent;
}

function eventWithCreatedAt(event: BaseEvent, createdAt: string): BaseEvent {
  if (readMessageCreatedAt(event) === createdAt) return event;
  const record = event as BaseEvent & { metadata?: unknown };
  const existingMeta =
    record.metadata &&
    typeof record.metadata === "object" &&
    !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  return {
    ...event,
    metadata: { ...existingMeta, createdAt },
  } as BaseEvent;
}

function isOmittedJsonValue(v: unknown): boolean {
  return v === undefined || typeof v === "function" || typeof v === "symbol";
}

function hasCustomJson(v: unknown): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { toJSON?: unknown }).toJSON === "function"
  );
}

function areMessagesJsonEquivalent(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null) return (a ?? null) === (b ?? null);
  if (depth > 32 || hasCustomJson(a) || hasCustomJson(b)) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  if (typeof a !== typeof b || typeof a !== "object") {
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const av = isOmittedJsonValue(a[i]) ? null : a[i];
      const bv = isOmittedJsonValue(b[i]) ? null : b[i];
      if (!areMessagesJsonEquivalent(av, bv, depth + 1)) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    const k = keysB[i];
    if (k !== undefined && !isOmittedJsonValue(recB[k])) countB++;
  }
  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (k === undefined) continue;
    const va = recA[k];
    if (isOmittedJsonValue(va)) continue;
    const vb = recB[k];
    if (isOmittedJsonValue(vb) || !areMessagesJsonEquivalent(va, vb, depth + 1)) return false;
    countA++;
  }
  return countA === countB;
}

/** A handoff's full task goes to the model, while only its optional summary joins the transcript. */
export function prepareConversationMessages(
  stored: readonly Message[],
  input: readonly Message[],
  persistedInput?: readonly Message[],
  pausedUserIds: ReadonlySet<string> = new Set(),
  recoveringOutputIds: ReadonlySet<string> = new Set(),
) {
  // Already-read supplements stay visible as history, but a later turn must not execute them.
  // Assistant calls and their tool results remain paired in the execution history.
  const execution = mergeConversationMessages(stored, input).filter(
    (message) => message.role !== "user" || !pausedUserIds.has(message.id),
  );
  const visible = mergeConversationMessages(stored, persistedInput ?? input);
  const visibleById = new Map(visible.map((message) => [message.id, message]));
  const inputIds = new Set(execution.map((message) => message.id));
  const privateIds = new Set(
    execution
      .filter((message) => {
        const visibleMessage = visibleById.get(message.id);
        if (message === visibleMessage) return false;
        return !areMessagesJsonEquivalent(message, visibleMessage);
      })
      .map((message) => message.id),
  );
  const privateTools = new Set(
    privateIds.size === 0
      ? []
      : execution.flatMap((message) =>
          privateIds.has(message.id) && message.role === "assistant"
            ? (message.toolCalls ?? []).map((call) => call.id)
            : [],
        ),
  );
  const project = (messages: readonly Message[]) => {
    const recovered = new Map(
      messages
        .filter((message) => recoveringOutputIds.has(message.id))
        .map((message) => [message.id, message]),
    );
    return mergeConversationMessages(
      visible.map((message) => recovered.get(message.id) ?? message),
      messages.filter(
        (message) => !inputIds.has(message.id) && message.role !== "system",
      ),
    );
  };
  // Snapshots also appear inside custom event/state payloads. Replace only known input message
  // objects; fresh outputs, tool results, and arbitrary domain state retain their original values.
  const sanitize = (value: unknown): unknown => {
    if (privateIds.size === 0) return value;
    if (Array.isArray(value))
      return value.map(sanitize).filter((item) => item !== undefined);
    if (!value || typeof value !== "object") return value;
    const object = value as Record<string, unknown>;
    if (
      typeof object.id === "string" &&
      typeof object.role === "string" &&
      privateIds.has(object.id)
    ) {
      return visibleById.get(object.id);
    }
    return Object.fromEntries(
      Object.entries(object).map(([key, item]) => [key, sanitize(item)]),
    );
  };
  const event = (source: BaseEvent): BaseEvent | undefined => {
    if (privateIds.size > 0 || privateTools.size > 0) {
      const fields = source as BaseEvent & {
        messageId?: string;
        toolCallId?: string;
      };
      if (
        (fields.messageId && privateIds.has(fields.messageId)) ||
        (fields.toolCallId && privateTools.has(fields.toolCallId))
      )
        return undefined;
    }
    if (source.type === EventType.MESSAGES_SNAPSHOT) {
      const fields = source as BaseEvent & { messages?: Message[] };
      return {
        ...source,
        messages: project(fields.messages ?? []),
      } as BaseEvent;
    }
    if (privateIds.size === 0) return source;
    return sanitize(source) as BaseEvent;
  };
  return { execution, visible, project, sanitize, event };
}

const THREAD_META_COLUMNS =
  "id, owner_user_id, agent_id, name, archived, run_id, lock_expires_at, created_at, updated_at, snapshot_sequence";

type ThreadMetaRow = {
  id: string;
  owner_user_id: string;
  agent_id: string;
  name: string | null;
  archived: boolean;
  run_id: string | null;
  lock_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
  snapshot_sequence?: string | number | bigint | null;
};

type ThreadRow = ThreadMetaRow & {
  messages: Message[];
  state: Record<string, unknown>;
};
type EventRow = { sequence: string | number | bigint; event: BaseEvent };
type ThreadIdentity = { threadId: string; userId: string };
type ThreadCreation = ThreadIdentity & {
  agentId: string;
  learningContainerId?: string;
};
type ThreadLock = ThreadCreation & {
  runId: string;
  ttlSeconds?: number;
  background?: boolean;
  signal?: AbortSignal;
};
type LeaseIdentity = { threadId: string; runId: string };

function record(row: ThreadMetaRow) {
  return {
    id: row.id,
    name: row.name,
    agentId: row.agent_id,
    createdById: row.owner_user_id,
    organizationId: "",
    archived: row.archived,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function ttl(seconds = 120) {
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new LocalConversationError("A positive lock TTL is required", 400);
  return Math.min(300, Math.max(1, seconds));
}

export class ConversationStore {
  constructor(readonly database: Database) {}

  async thread(threadId: string): Promise<ThreadRow> {
    const rows = await this.database.$client.unsafe<ThreadRow[]>(
      "SELECT * FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0];
  }

  async threadMeta(threadId: string): Promise<ThreadMetaRow> {
    const rows = await this.database.$client.unsafe<ThreadMetaRow[]>(
      `SELECT ${THREAD_META_COLUMNS} FROM chisabot_local_threads WHERE id = $1`,
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0];
  }

  async owned({ threadId, userId }: ThreadIdentity): Promise<ThreadRow> {
    const row = await this.thread(threadId);
    if (row.owner_user_id !== userId)
      throw new LocalConversationError("Thread not found", 404);
    return row;
  }

  async ownedMeta({
    threadId,
    userId,
  }: ThreadIdentity): Promise<ThreadMetaRow> {
    const row = await this.threadMeta(threadId);
    if (row.owner_user_id !== userId)
      throw new LocalConversationError("Thread not found", 404);
    return row;
  }

  async threadMessages(threadId: string): Promise<Message[]> {
    const rows = await this.database.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0].messages;
  }

  async threadMessagesDigest(
    threadId: string,
  ): Promise<{ digest: string; count: number }> {
    const rows = await this.database.$client.unsafe<
      { digest: string; count: number }[]
    >(
      "SELECT md5(messages::text) AS digest, jsonb_array_length(messages) AS count FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return {
      digest: rows[0].digest,
      count: Number(rows[0].count),
    };
  }

  /** 只投影每条消息的 `(id, role)`，供 stopped/fallbacks 元数据查询在未命中 messagesCache 时避免拉取正文与附件。 */
  async threadMessageRefs(
    threadId: string,
  ): Promise<{ id: string; role: string }[]> {
    const rows = await this.database.$client.unsafe<
      { refs: { id?: unknown; role?: unknown }[] | null }[]
    >(
      `SELECT COALESCE(
         (
           SELECT jsonb_agg(
             jsonb_build_object('id', elem->>'id', 'role', elem->>'role')
             ORDER BY ord
           )
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
           ) WITH ORDINALITY AS t(elem, ord)
           WHERE elem->>'id' IS NOT NULL AND elem->>'role' IS NOT NULL
         ),
         '[]'::jsonb
       ) AS refs
       FROM chisabot_local_threads
       WHERE id = $1`,
      [threadId],
    );
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    const raw = Array.isArray(rows[0].refs) ? rows[0].refs : [];
    const out: { id: string; role: string }[] = [];
    for (const item of raw) {
      if (typeof item?.id === "string" && typeof item?.role === "string") {
        out.push({ id: item.id, role: item.role });
      }
    }
    return out;
  }

  async ownedMessages({
    threadId,
    userId,
  }: ThreadIdentity): Promise<Message[]> {
    const rows = await this.database.$client.unsafe<
      { owner_user_id: string; messages: Message[] }[]
    >(
      "SELECT owner_user_id, messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!rows[0] || rows[0].owner_user_id !== userId)
      throw new LocalConversationError("Thread not found", 404);
    return rows[0].messages;
  }

  async threadState(threadId: string): Promise<Record<string, unknown>> {
    const rows = await this.database.$client.unsafe<
      { state: Record<string, unknown> }[]
    >("SELECT state FROM chisabot_local_threads WHERE id = $1", [threadId]);
    if (!rows[0]) throw new LocalConversationError("Thread not found", 404);
    return rows[0].state;
  }

  async events(threadId: string): Promise<EventRow[]> {
    const rows = await this.database.$client.unsafe<EventRow[]>(
      "SELECT sequence, event FROM chisabot_local_events WHERE thread_id = $1 ORDER BY sequence",
      [threadId],
    );
    return rows;
  }

  /** 只要最大序号，接入时不必把整段事件日志读进内存（长对话可达数千条 / 上 MB）。 */
  async lastEventSequence(threadId: string): Promise<bigint> {
    const rows = await this.database.$client.unsafe<
      { sequence: string | number | bigint | null }[]
    >(
      "SELECT max(sequence) AS sequence FROM chisabot_local_events WHERE thread_id = $1",
      [threadId],
    );
    const value = rows[0]?.sequence;
    return value == null ? 0n : BigInt(value);
  }

  async snapshot(
    threadId: string,
    runId: string,
    messages: readonly Message[],
    state: unknown,
    sequence: bigint,
    options?: { syncSearchIndex?: boolean },
  ) {
    const runInTx = async (tx: {
      unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
    }) => {
      const rows = (await tx.unsafe(
        `UPDATE chisabot_local_threads SET messages = $3::text::jsonb, state = $4::text::jsonb,
         snapshot_sequence=$5::bigint, updated_at = now()
         WHERE id = $1 AND run_id = $2 AND lock_expires_at > now()
         RETURNING id, owner_user_id, agent_id, updated_at`,
        [
          threadId,
          runId,
          JSON.stringify(messages),
          JSON.stringify(state ?? {}),
          String(sequence),
        ],
      )) as {
        id: string;
        owner_user_id: string;
        agent_id: string | null;
        updated_at: Date | string;
      }[];
      const updated = rows[0];
      if (!updated)
        throw new LocalConversationError(
          "Thread run no longer owns its lock",
          409,
        );
      if (options?.syncSearchIndex !== false) {
        await syncDirectThreadSearchMessages(tx, {
          threadId,
          ownerUserId: updated.owner_user_id,
          agentId: updated.agent_id,
          messages,
          fallbackTimestamp: updated.updated_at,
          cacheKey: this.database.$client,
        });
      }
      if (await hasBranchTree(tx, threadId)) {
        await syncBranchNodesFromMessages(tx, threadId, messages, {
          runId,
          eventSeqEnd: sequence,
        });
      }
    };
    const client = this.database.$client;
    if (typeof client.begin === "function") {
      await client.begin((tx) => runInTx(tx));
    } else {
      await runInTx(client);
    }
  }

  /** 将直插用户消息以正式对话消息持久化到线程历史（按 id 幂等去重，严禁携带服务端私有 chisabotInbox 上下文）。 */
  async appendUserMessageInTx(
    sql: Database["$client"],
    threadId: string,
    message: Message,
  ): Promise<void> {
    const clean = stripInboxContext(message);
    const rows = await sql.unsafe<{ ord: number | null }[]>(
      `UPDATE chisabot_local_threads
       SET messages = CASE
         WHEN EXISTS (
           SELECT 1
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
           ) AS elem
           WHERE elem->>'id' = $2
         ) THEN messages
         ELSE (CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END) || jsonb_build_array($3::text::jsonb)
       END,
       updated_at = now()
       WHERE id = $1
       RETURNING (
         SELECT (e.idx - 1)::int
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
         ) WITH ORDINALITY AS e(elem, idx)
         WHERE e.elem->>'id' = $2
         ORDER BY e.idx ASC
         LIMIT 1
       ) AS ord`,
      [threadId, clean.id, JSON.stringify(clean)],
    );
    if (rows[0]) {
      const ord = rows[0].ord;
      await upsertDirectSearchMessage(sql, {
        threadId,
        message: clean,
        ...(typeof ord === "number" && Number.isFinite(ord)
          ? { messageOrd: ord }
          : {}),
        cacheKey: this.database.$client,
      });
    }
  }

  /** 更新尚未被主回合消费的已持久化用户消息内容（PATCH edit 同步正式历史）。 */
  async updatePersistedUserMessage(
    threadId: string,
    message: Message,
  ): Promise<void> {
    const clean = stripInboxContext(message);
    const runInTx = async (tx: {
      unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
    }) => {
      await tx.unsafe(
        `UPDATE chisabot_local_threads
         SET messages = COALESCE(
           (SELECT jsonb_agg(
             CASE WHEN elem->>'id' = $2 THEN $3::text::jsonb ELSE elem END
           )
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
           ) AS elem),
           '[]'::jsonb
         ),
         updated_at = now()
         WHERE id = $1`,
        [threadId, clean.id, JSON.stringify(clean)],
      );
      await upsertDirectSearchMessage(tx, {
        threadId,
        message: clean,
        cacheKey: this.database.$client,
      });
    };
    const client = this.database.$client;
    if (typeof client.begin === "function") {
      await client.begin((tx) => runInTx(tx));
    } else {
      await runInTx(client);
    }
  }

  /** 撤回尚未被消费的已持久化直插消息（remove/DELETE 同步正式历史）。 */
  async removePersistedUserMessage(
    threadId: string,
    messageId: string,
  ): Promise<void> {
    const runInTx = async (tx: {
      unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
    }) => {
      await tx.unsafe(
        `UPDATE chisabot_local_threads
         SET messages = COALESCE(
           (SELECT jsonb_agg(elem)
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
            ) AS elem
            WHERE elem->>'id' IS DISTINCT FROM $2),
           '[]'::jsonb
         ),
         updated_at = now()
         WHERE id = $1`,
        [threadId, messageId],
      );
      await deleteDirectSearchMessage(
        tx,
        threadId,
        messageId,
        this.database.$client,
      );
    };
    const client = this.database.$client;
    if (typeof client.begin === "function") {
      await client.begin((tx) => runInTx(tx));
    } else {
      await runInTx(client);
    }
  }

  async append(
    threadId: string,
    runId: string,
    event: BaseEvent,
  ): Promise<bigint> {
    const rows = await this.database.$client.unsafe<
      { sequence: string | number | bigint }[]
    >(
      `INSERT INTO chisabot_local_events (thread_id, run_id, event)
       SELECT id, $2, $3::text::jsonb FROM chisabot_local_threads
       WHERE id = $1 AND run_id = $2 AND lock_expires_at > now() RETURNING sequence`,
      [threadId, runId, JSON.stringify(event)],
    );
    if (!rows[0])
      throw new LocalConversationError(
        "Thread run no longer owns its lock",
        409,
      );
    return BigInt(rows[0].sequence);
  }
}

/**
 * 服务重启（多半是更新部署）时还在跑的那一轮（DESIGN.md §89，2026-10-16「模型老断」）。
 *
 * 以前只把它标成 interrupted、放掉锁：存下的事件停在半截（最后一条常常是 TOOL_CALL_END，没有结果、没有
 * RUN_ERROR），重新打开对话时那张「正在操作你的设备」卡永远在转，报错条要么没有，要么说成「连不上模型服务」。
 * 现在按正常收尾的同一套规则（finalizeRunEvents）把它补完：没结果的工具调用补一条
 * 「被打断」的结果，最后补一条说清原因的 RUN_ERROR；对话记录里也给这些调用补上同样的结果。
 * 只追加，不改不删已有的事件和消息。
 */
export const RESTART_INTERRUPTED_MESSAGE =
  "ChisaBot 服务刚才重启了（多半是在更新），这一轮做到一半被打断。再发一次，机器人会接着做。";

/** Apply only saved wire events; this agent has no execution or tool transport. */
class SavedConversationReplay extends AbstractAgent {
  run() {
    return EMPTY;
  }

  async restore(runId: string, events: BaseEvent[]) {
    await new Promise<void>((resolve, reject) =>
      defaultApplyEvents(
        {
          threadId: this.threadId,
          runId,
          messages: this.messages,
          state: this.state,
          tools: [],
          context: [],
          forwardedProps: {},
        },
        from(compactEvents(events)),
        this,
        [],
      ).subscribe({
        next: (change) => {
          if (change.messages) this.messages = change.messages;
          if (change.state !== undefined) this.state = change.state;
        },
        error: reject,
        complete: resolve,
      }),
    );
  }
}

export async function closeInterruptedRun(
  database: Database,
  threadId: string,
  runId: string,
): Promise<boolean> {
  return settleInterruptedRun(database, threadId, runId, "finalize");
}

/** Release and finalize under the same thread lock, before a successor can publish events. */
async function settleInterruptedRun(
  database: Database,
  threadId: string,
  runId: string,
  mode: "finalize" | "release",
): Promise<boolean> {
  // 在持锁事务外部先只读读取工具操作记录，绝不在行锁内增加额外等待。
  const opRows = await database.$client
    .unsafe<
      {
        call_id: string | null;
        tool_name: string;
        args: unknown;
        status: string;
        result: unknown;
      }[]
    >(
      "SELECT call_id, tool_name, args, status, result FROM chisabot_tool_operations WHERE run_id=$1 ORDER BY created_at ASC",
      [runId],
    )
    .catch(() => []);
  const operations: StopSummaryOperation[] = opRows.map((row) => ({
    callId: row.call_id,
    toolName: row.tool_name,
    args: row.args,
    status: row.status,
    result: row.result,
  }));

  return database.$client.begin(async (tx) => {
    if (mode === "release") {
      // Same lock order as admission: thread first, then only the run whose lease we won.
      const released = await tx.unsafe(
        `UPDATE chisabot_local_threads SET run_id=NULL, lock_expires_at=NULL
         WHERE id=$1 AND run_id=$2
           AND NOT EXISTS (SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=$1
             AND d.run_id=$2 AND d.status IN ('admitting','observing','projecting'))
         RETURNING id`,
        [threadId, runId],
      );
      if (!released.length) return false;
      const interrupted = await tx.unsafe(
        `UPDATE chisabot_local_runs SET status='interrupted', finished_at=now()
         WHERE thread_id=$1 AND run_id=$2 AND status='running' RETURNING run_id`,
        [threadId, runId],
      );
      if (!interrupted.length) return true;
    }
    const [thread] = await tx.unsafe<ThreadRow[]>(
      "SELECT * FROM chisabot_local_threads WHERE id=$1 AND run_id IS NULL FOR UPDATE",
      [threadId],
    );
    if (!thread) return false;
    const rows = await tx.unsafe<
      (EventRow & { created_at?: Date | string | null })[]
    >(
      "SELECT sequence,event,created_at FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 ORDER BY sequence",
      [threadId, runId],
    );
    if (!rows.length) return mode === "release";
    const interruptionMessage = buildStopSummary({
      baseMessage: RESTART_INTERRUPTED_MESSAGE,
      events: rows.map((row) => row.event),
      operations,
    });
    const finalizer = createRunEventFinalizer();
    for (const row of rows) finalizer.observe(row.event);
    const finalizedAt = new Date().toISOString();
    const appended = finalizer.finalize({
      interruptionMessage,
    });
    for (const rawEvent of appended) {
      const event =
        rawEvent.type === EventType.TEXT_MESSAGE_START &&
        !readMessageCreatedAt(rawEvent)
          ? eventWithCreatedAt(rawEvent, finalizedAt)
          : rawEvent;
      const written = await tx.unsafe<
        (EventRow & { created_at?: Date | string | null })[]
      >(
        "INSERT INTO chisabot_local_events(thread_id,run_id,event) VALUES($1,$2,$3::text::jsonb) RETURNING sequence,event,created_at",
        [threadId, runId, JSON.stringify(event)],
      );
      rows.push(...written);
    }
    const eventCreatedAtById = new Map<string, string>();
    for (const row of rows) {
      if (row.event.type !== EventType.TEXT_MESSAGE_START) continue;
      const messageId = (row.event as BaseEvent & { messageId?: unknown })
        .messageId;
      if (typeof messageId !== "string" || !messageId) continue;
      if (eventCreatedAtById.has(messageId)) continue;
      const rowIso =
        readMessageCreatedAt(row.event) ??
        (row.created_at && Number.isFinite(new Date(row.created_at).getTime())
          ? new Date(row.created_at).toISOString()
          : undefined);
      if (rowIso) eventCreatedAtById.set(messageId, rowIso);
    }
    const coverage = BigInt(thread.snapshot_sequence ?? 0);
    const suffix = rows.filter((row) => BigInt(row.sequence) > coverage);
    const last = suffix.at(-1);
    if (last) {
      const priorMessageIds = new Set(thread.messages.map((m) => m.id));
      const replay = new SavedConversationReplay({
        threadId,
        initialMessages: thread.messages,
        initialState: thread.state,
      });
      await replay.restore(
        runId,
        suffix.map((row) => {
          if (row.event.type !== EventType.TEXT_MESSAGE_START) return row.event;
          if (readMessageCreatedAt(row.event)) return row.event;
          const messageId = (row.event as BaseEvent & { messageId?: unknown })
            .messageId;
          const createdAt =
            (typeof messageId === "string"
              ? eventCreatedAtById.get(messageId)
              : undefined) ??
            (row.created_at &&
            Number.isFinite(new Date(row.created_at).getTime())
              ? new Date(row.created_at).toISOString()
              : undefined);
          return createdAt
            ? eventWithCreatedAt(row.event, createdAt)
            : row.event;
        }),
      );
      const persistedMessages = applyAssistantTimestamps(
        replay.messages,
        eventCreatedAtById,
      ).map((message) =>
        !priorMessageIds.has(message.id) && message.role === "assistant"
          ? stampMessageCreatedAt(message, () => finalizedAt)
          : message,
      );
      await tx.unsafe(
        "UPDATE chisabot_local_threads SET messages=$2::text::jsonb,state=$3::text::jsonb,snapshot_sequence=$4::bigint,updated_at=now() WHERE id=$1",
        [
          threadId,
          JSON.stringify(persistedMessages),
          JSON.stringify(replay.state),
          String(last.sequence),
        ],
      );
      await syncDirectThreadSearchMessages(tx, {
        threadId,
        messages: persistedMessages,
        cacheKey: database.$client,
      });
      if (await hasBranchTree(tx, threadId)) {
        await syncBranchNodesFromMessages(tx, threadId, persistedMessages, {
          runId,
          eventSeqStart: suffix[0]?.sequence ?? null,
          eventSeqEnd: last.sequence,
        });
      }
    }
    return mode === "release" || appended.length > 0;
  });
}

export class LocalConversationClient {
  constructor(private readonly store: ConversationStore) {}

  async getThread(identity: ThreadIdentity) {
    return record(await this.store.ownedMeta(identity));
  }

  async getOrCreateThread(identity: ThreadCreation) {
    if (!identity.threadId || !identity.userId || !identity.agentId)
      throw new LocalConversationError(
        "Thread, user, and agent are required",
        400,
      );
    await this.store.database.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [identity.threadId, identity.userId, identity.agentId],
    );
    const row = await this.store.ownedMeta(identity);
    if (row.agent_id !== identity.agentId)
      throw new LocalConversationError(
        "Thread belongs to a different agent",
        409,
      );
    return record(row);
  }

  async getThreadMessages(
    identity: ThreadIdentity,
  ): Promise<{ messages: LocalHistoryMessage[] }> {
    return {
      messages: (await this.store.ownedMessages(identity)).map(
        toLocalHistoryMessage,
      ),
    };
  }

  async acquireThreadLease(identity: ThreadLock) {
    await this.getOrCreateThread(identity);
    for (;;) {
      identity.signal?.throwIfAborted();
      if (identity.background) {
        const refusal = await createDshRunJournal(
          this.store.database,
        ).continuationRefusal(identity.threadId, identity.runId);
        if (refusal) throw new LocalConversationError(refusal, 409);
      }
      const rows = await this.store.database.$client.begin(async (tx) => {
        if (identity.background) {
          await lockBackgroundAccount(tx, identity.userId);
          if (
            (await backgroundCount(tx, identity.userId)) >= BACKGROUND_CAPACITY
          )
            return null;
        }
        const claimed = await tx.unsafe(
          `UPDATE chisabot_local_threads SET run_id = $2,
       lock_expires_at = now() + $5 * interval '1 second', updated_at = now()
       WHERE id = $1 AND owner_user_id = $3 AND agent_id = $4
       AND (run_id IS NULL OR lock_expires_at <= now() OR run_id = $2)
       AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.run_id<>$2 AND d.status IN ('admitting','observing','projecting')) RETURNING id`,
          [
            identity.threadId,
            identity.runId,
            identity.userId,
            identity.agentId,
            ttl(identity.ttlSeconds),
          ],
        );
        if (claimed.length && identity.background)
          await tx.unsafe(
            'UPDATE chisabot_local_runs SET execution=coalesce(execution,\'{"kind":"background"}\'::jsonb) WHERE thread_id=$1 AND run_id=$2',
            [identity.threadId, identity.runId],
          );
        return claimed;
      });
      if (!rows) {
        reportCapacityState("waiting");
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (rows.length === 0)
        throw new LocalConversationError("Thread already running", 409);
      if (identity.background) reportCapacityState("admitted");
      return { threadId: identity.threadId, runId: identity.runId };
    }
  }

  async renewThreadLease(identity: LeaseIdentity & { ttlSeconds: number }) {
    const rows = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET lock_expires_at = now() + $3 * interval '1 second'
       WHERE id = $1 AND run_id = $2 AND lock_expires_at > now() RETURNING id`,
      [identity.threadId, identity.runId, ttl(identity.ttlSeconds)],
    );
    if (rows.length === 0)
      throw new LocalConversationError("Thread lock expired or changed", 409);
    return { threadId: identity.threadId, runId: identity.runId };
  }

  /**
   * 进程启动时调用：本进程还没跑任何一轮，库里残留的线程锁都来自已经退出的进程（容器重启、更新换镜像、崩溃）。
   * 不清掉的话，被打断的那个对话要等锁的 120 秒到期才能再发消息，期间每次发送都是 409「Thread already running」，
   * 用户看到的就是「发消息没反应」。一个数据库只跑一个 ChisaBot 进程（compose 先停旧容器再起新的）；
   * 多副本部署设 CHISABOT_RELEASE_LOCKS_ON_START=0 关掉。
   */
  async releaseOrphanedLocks(): Promise<{
    threads: number;
    runs: number;
    closed: number;
  }> {
    await this.store.database.$client.unsafe(
      "UPDATE chisabot_local_runs SET status='capacity_wait' WHERE status='reserved'",
    );
    const runs = await this.store.database.$client.unsafe<
      { thread_id: string; run_id: string }[]
    >(
      `UPDATE chisabot_local_runs SET status = 'interrupted', finished_at = now()
       WHERE status = 'running' AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=chisabot_local_runs.thread_id AND d.run_id=chisabot_local_runs.run_id AND d.status IN ('admitting','observing','projecting')) RETURNING thread_id, run_id`,
    );
    const threads = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL
       WHERE run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=chisabot_local_threads.id AND d.run_id=chisabot_local_threads.run_id AND d.status IN ('admitting','observing','projecting')) RETURNING id`,
    );
    let closed = 0;
    for (const run of runs) {
      try {
        if (
          await closeInterruptedRun(
            this.store.database,
            run.thread_id,
            run.run_id,
          )
        )
          closed++;
      } catch (error) {
        console.warn(
          "closing interrupted run failed",
          run.run_id,
          publicErrorMessage(error),
        );
      }
    }
    return { threads: threads.length, runs: runs.length, closed };
  }

  /** 为单条被中断的运行补齐收尾事件与确定性规则摘要。 */
  async closeInterruptedRun(threadId: string, runId: string): Promise<boolean> {
    return closeInterruptedRun(this.store.database, threadId, runId);
  }

  /** 这个进程里没有对应的运行（上一个进程留下的锁）：按停止时直接释放，用户不用干等锁到期。 */
  async releaseOrphanedLock(
    threadId: string,
    runId?: string,
  ): Promise<boolean> {
    const owner = runId ?? (await this.store.threadMeta(threadId)).run_id;
    if (!owner) return false;
    return settleInterruptedRun(this.store.database, threadId, owner, "release");
  }

  async releaseThreadLease(identity: LeaseIdentity): Promise<void> {
    await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL
       WHERE id = $1 AND run_id = $2`,
      [identity.threadId, identity.runId],
    );
  }

  /**
   * Track B：进程存活期间周期性清「已过期仍占着 run_id」的锁，以及把对应 running 标成 interrupted。
   * 启动时的 releaseOrphanedLocks 管重启；这里管运行中 renewal 停了却没走到 finally 的边角。
   */
  async sweepExpiredLocks(): Promise<{ threads: number; runs: number }> {
    const runs = await this.store.database.$client.unsafe<
      { thread_id: string; run_id: string }[]
    >(
      `UPDATE chisabot_local_runs r SET status = 'interrupted', finished_at = now()
       FROM chisabot_local_threads t
       WHERE r.thread_id = t.id AND r.run_id = t.run_id AND r.status = 'running'
         AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=r.thread_id AND d.run_id=r.run_id AND d.status IN ('admitting','observing','projecting'))
         AND (t.lock_expires_at IS NULL OR t.lock_expires_at <= now())
       RETURNING r.thread_id, r.run_id`,
    );
    const threads = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL
       WHERE run_id IS NOT NULL AND (lock_expires_at IS NULL OR lock_expires_at <= now())
       AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=chisabot_local_threads.id AND d.run_id=chisabot_local_threads.run_id AND d.status IN ('admitting','observing','projecting'))
       RETURNING id`,
    );
    return { threads: threads.length, runs: runs.length };
  }
}

/** A wire run can end while its frontend tools are still executing in the browser. */
function pendingFrontendCalls(
  messages: readonly Message[],
  tools: readonly { name: string }[],
): string[] {
  const frontend = new Set(tools.map((tool) => tool.name));
  const answered = new Set(
    messages.flatMap((message) =>
      message.role === "tool" ? [message.toolCallId] : [],
    ),
  );
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? (message.toolCalls ?? [])
          .filter(
            (call) =>
              frontend.has(call.function.name) && !answered.has(call.id),
          )
          .map((call) => call.id)
      : [],
  );
}

type FrontendRelay = {
  runId: string;
  inboxRunIds: string[];
  callIds: string[];
  timer: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
};
type LiveEvent = {
  sequence: bigint | null;
  liveOrder?: number;
  event: BaseEvent;
};
type ActiveRun = {
  runId: string;
  epoch: number;
  agent: AbstractAgent;
  stream: ReplaySubject<BaseEvent>;
  live: Subject<LiveEvent>;
  stopped: boolean;
  settled: boolean;
  liveOrder: number;
  flushedLiveOrderHighWater: number;
  dbSeqToLiveOrder: Map<bigint, number>;
  flushDurable: () => Promise<void>;
  freezeStopped?: () => void;
  done: Promise<void>;
  inputReady: Promise<void>;
  markInputReady: () => void;
  /** 用户按停止时 abort：工具（web_search 等）通过 currentToolAbort 收到（FIX-04）。 */
  abort: AbortController;
  /** 当前分段（segment）的取消控制器：用户中途发来「打断/换方向」指令时只中断当前段，接着开下一段处理新指令。 */
  segmentAbort?: AbortController;
  segmentInterrupted?: boolean;
  /** 这一轮里读进来的插话（排队消息 / 后台任务结果），存档和推给界面前织进消息列表。 */
  injections: TranscriptInjection[];
  /** 已通过 POST /inbox 正式落库的直插用户消息（含自动派生并行任务），snapshot 必须保留但不强塞进主模型输入。 */
  persistedTranscriptMessages: Message[];
  /** 直接经 steerActive 推入 DSH 的后台交付消息回流通知，确保交付归属账本及时登记。 */
  onDeliveryInjected?: (message: Message) => void;
  /** Inbox claims belong to the logical turn, including earlier frontend handoffs. */
  inboxRunIds: string[];
  inputMessageIds: Set<string>;
};

const DELTA_FLUSH_MS = 50;

function deltaCoalesceKey(event: BaseEvent): string | null {
  if (event.type === EventType.TEXT_MESSAGE_CONTENT) {
    return `text:${(event as BaseEvent & { messageId?: string }).messageId ?? ""}`;
  }
  if (event.type === EventType.REASONING_MESSAGE_CONTENT) {
    return `reasoning:${(event as BaseEvent & { messageId?: string }).messageId ?? ""}`;
  }
  if (event.type === EventType.TOOL_CALL_ARGS) {
    return `tool:${(event as BaseEvent & { toolCallId?: string }).toolCallId ?? ""}`;
  }
  return null;
}

/** 一次运行最多接着跑几段（每段 = 一次完整的模型循环；段与段之间读进新排队的消息）。 */

/** The failures @ag-ui/client itself swallows without logging (cancellation shapes). */
function quietAgUiFailure(error: Error): boolean {
  return (
    error.name === "AbortError" ||
    error.message === "Fetch is aborted" ||
    error.message === "signal is aborted without reason" ||
    error.message === "component unmounted" ||
    String(error) === "component unmounted"
  );
}
const MAX_SEGMENTS = 12;

/** Events remain durable individually (50ms delta flush); the full transcript is checkpointed every 1s to cut PG WAL write amplification. */
export const SNAPSHOT_CHECKPOINT_MS = 1_000;

function cloneCapturedMessage(message: Readonly<Message>): Message {
  return "toolCalls" in message && Array.isArray(message.toolCalls)
    ? ({
        ...message,
        toolCalls: message.toolCalls.map((call) => ({
          ...call,
          function: { ...call.function },
        })),
      } as Message)
    : ({ ...message } as Message);
}

export type CapturedEventHint = {
  type: string;
  messageId?: string;
  toolCallId?: string;
};

/**
 * 流式消息增量快照器：
 * - 严禁将拷贝推迟到 flushCheckpoint（会破坏 Stop 冻结边界与 watermark 覆盖不变量）；
 * - 末尾活跃消息流式增长时复用前 M-1 条已定型历史消息引用（O(M)→O(1)），同时即时克隆变更的末尾消息并生成新数组外壳；
 * - 遇 MESSAGES_SNAPSHOT、非末尾消息改动或消息缩短自动回退全量克隆。
 */
export function createIncrementalMessageCapture() {
  let prevSnapshot: Message[] | undefined;

  return {
    reset() {
      prevSnapshot = undefined;
    },
    current(): Message[] | undefined {
      return prevSnapshot;
    },
    capture(
      messages: readonly Readonly<Message>[],
      hint?: CapturedEventHint,
    ): Message[] {
      const count = messages.length;
      if (count === 0) {
        prevSnapshot = [];
        return prevSnapshot;
      }
      if (prevSnapshot && hint) {
        const prevCount = prevSnapshot.length;
        const tail = messages[count - 1];
        if (tail) {
          const sameLengthTailUpdate =
            count === prevCount &&
            (hint.type === EventType.TEXT_MESSAGE_CONTENT ||
              hint.type === EventType.TEXT_MESSAGE_END ||
              hint.type === EventType.REASONING_MESSAGE_CONTENT ||
              hint.type === EventType.REASONING_MESSAGE_END) &&
            typeof hint.messageId === "string" &&
            tail.id === hint.messageId &&
            prevSnapshot[prevCount - 1]?.id === hint.messageId;

          const sameLengthToolUpdate =
            count === prevCount &&
            (hint.type === EventType.TOOL_CALL_ARGS ||
              hint.type === EventType.TOOL_CALL_START ||
              hint.type === EventType.TOOL_CALL_END) &&
            prevSnapshot[prevCount - 1]?.id === tail.id &&
            ((typeof hint.messageId === "string" &&
              tail.id === hint.messageId) ||
              (typeof hint.toolCallId === "string" &&
                "toolCalls" in tail &&
                Array.isArray(tail.toolCalls) &&
                tail.toolCalls.some((call) => call.id === hint.toolCallId)));

          if (sameLengthTailUpdate || sameLengthToolUpdate) {
            const next = prevSnapshot.slice();
            next[count - 1] = cloneCapturedMessage(tail);
            prevSnapshot = next;
            return next;
          }

          const appendedOne =
            count === prevCount + 1 &&
            (hint.type === EventType.TEXT_MESSAGE_START ||
              hint.type === EventType.REASONING_MESSAGE_START ||
              hint.type === EventType.TOOL_CALL_START ||
              hint.type === EventType.TOOL_CALL_RESULT) &&
            (prevCount === 0 ||
              messages[prevCount - 1]?.id === prevSnapshot[prevCount - 1]?.id);

          if (appendedOne) {
            const next = prevSnapshot.slice();
            if (prevCount > 0) {
              const prevTail = messages[prevCount - 1];
              if (prevTail) {
                next[prevCount - 1] = cloneCapturedMessage(prevTail);
              }
            }
            next.push(cloneCapturedMessage(tail));
            prevSnapshot = next;
            return next;
          }
        }
      }
      const full = messages.map(cloneCapturedMessage);
      prevSnapshot = full;
      return full;
    },
  };
}

/**
 * Track B：交互回合墙钟上限。锁心跳每 30s 续 120s，挂死的 agent 会一直占着锁 → 永久 busy。
 * 到期强制 stop（与 headless turnTimeout 同思路，略宽于常见长工具回合）。
 */
const MAX_RUN_WALL_MS = 25 * 60_000;

/** 到期锁 / 无内存条目的残留 run_id 多久扫一次。 */
const STALE_LOCK_SWEEP_MS = 60_000;

/** 对话还不存在时这些只读接口回的空结果（和存在但什么都没有时一样）。 */
const EMPTY_THREAD_READS: Record<string, unknown> = {
  context: { context: null },
  stopped: { userMessageIds: [] },
  fallbacks: { turns: [] },
  inbox: { running: false, paused: false, items: [] },
  workers: { workers: [] },
  "sent-at": { userMessageId: null, at: null, now: null },
};

/**
 * 等上一轮收尾（内存回合 done / 前端接力 closing）的最长时间：超时如实 RUN_ERROR，
 * 不能静默无限等——以前死等的请求在流上一片死寂，浏览器 12 秒发送看门狗把它当「没发出去」毙掉。
 */
const RESUME_WAIT_MS = 60_000;

/** 前端接力收尾（settle/停轮落账）重试的最长时间：到点让位，不能让一个卡住的 settle 永久堵死这条对话。 */
const FRONTEND_CLOSE_GIVE_UP_MS = 60_000;

/** How long a stopped segment may keep running before the runner stops waiting for it (CB-104). */
export const STOP_GRACE_MS = 1_500;

/** Resolves `true` once `signal` has been aborted for `ms`; never resolves otherwise. */
export const afterStopGrace = (
  signal: AbortSignal,
  ms: number,
  shouldSuppress?: () => boolean,
): Promise<true> =>
  new Promise((resolve) => {
    const arm = () => {
      const timer = setTimeout(() => {
        if (!shouldSuppress?.()) resolve(true);
      }, ms);
      timer.unref?.();
    };
    if (signal.aborted) arm();
    else signal.addEventListener("abort", arm, { once: true });
  });

/**
 * 「受理回执」。AG-UI 校验器要求流上第一个事件是 RUN_STARTED，浏览器的 12 秒发送看门狗
 * 要的是「流上有动静」。服务端从受理到真正开跑之间有一段静默前置（等上一轮收尾、前端接力
 * settle、抢锁、读收件箱、落快照），以前这段超过 12 秒就被误判成「没发出去」并停掉在途回合。
 * 订阅一建立就先发一条 RUN_STARTED——请求此刻确实已经到服务端手里；后面真正的那条
 * RUN_STARTED（写日记的那条）在这里被去重，订阅者从头到尾只看到一条。
 * `runId` 取订阅者本会看到的那个：新回合是请求的 runId，接入在跑回合是那个回合的 runId。
 * 回执只发给这个订阅者，不进事件日志、不推快照，旁听者也不可见。
 */
export function withRunStartedAck(
  request: { threadId: string },
  runId: string,
  source: Observable<BaseEvent>,
): Observable<BaseEvent> {
  return new Observable<BaseEvent>((subscriber) => {
    subscriber.next({
      type: EventType.RUN_STARTED,
      threadId: request.threadId,
      runId,
    } as BaseEvent);
    const subscription = source
      .pipe(filter((event) => event.type !== EventType.RUN_STARTED))
      .subscribe(subscriber);
    return () => subscription.unsubscribe();
  });
}

/** Public OSS runner with our own PostgreSQL transcript and per-thread lease. */
const STOPPED_MEANINGFUL_TEXT_RE = /[^\s\-*_=~.·•…。—–─━]/u;

function stoppedTurnHasAnswer(
  messages: readonly Message[],
  noticeId: string,
): boolean {
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      message.id !== noticeId &&
      STOPPED_MEANINGFUL_TEXT_RE.test(textOfMessage(message)),
  );
}

class PostgresAgentRunner implements ConversationRunner {
  readonly ownsThreadLease = true;
  private readonly active = new Map<string, ActiveRun>();
  /** 全局单调递增栅栏代次，彻底替代无限增长的 threadEpochs Map。 */
  private nextEpoch = 0;
  /** Kept between wire runs, until all dispatched frontend results arrive or the turn is stopped. */
  private readonly frontend = new Map<string, FrontendRelay>();
  /** Observers of persisted capacity waits, not execution slots or thread owners. */
  private readonly capacityWaits = new Map<string, ReplaySubject<BaseEvent>>();
  private clearFrontend(threadId: string): FrontendRelay | undefined {
    const relay = this.frontend.get(threadId);
    if (relay) clearTimeout(relay.timer);
    this.frontend.delete(threadId);
    return relay;
  }
  /** Keep the old relay busy until its durable pause is committed, before any fresh turn starts. */
  private closeFrontend(
    threadId: string,
    relay: FrontendRelay,
    outcome: "owed" | "stopped",
    recordStop = false,
  ): Promise<void> {
    if (relay.closing) return relay.closing;
    clearTimeout(relay.timer);
    relay.closing = (async () => {
      const giveUpAt = Date.now() + FRONTEND_CLOSE_GIVE_UP_MS;
      while (this.frontend.get(threadId) === relay) {
        try {
          // These state transitions are idempotent, including an unknown COMMIT result.
          for (const runId of relay.inboxRunIds)
            await this.inbox.settle(threadId, runId, outcome);
          if (recordStop)
            await this.store.database.$client.unsafe(
              "UPDATE chisabot_local_runs SET status = 'stopped', finished_at = now() WHERE thread_id = $1 AND run_id = $2",
              [threadId, relay.runId],
            );
          if (this.frontend.get(threadId) === relay)
            this.clearFrontend(threadId);
          return;
        } catch (error) {
          if (Date.now() >= giveUpAt) {
            /*
             * 收尾写可以重试但不是没有上限：以前每秒重试、永不落地，等它的 /run 全部静默吊死，
             * 这条对话看起来永远忙碌。到点让位：腾出槽位让新回合进得来；
             * 没收尾的收件箱行维持原状（queued 的由下一轮 claim 读走，read 的留痕可查）。
             */
            console.warn(
              JSON.stringify({
                type: "frontend-close-gave-up",
                threadId,
                runId: relay.runId,
                outcome,
                error: publicErrorMessage(error, "unknown").slice(0, 200),
              }),
            );
            if (this.frontend.get(threadId) === relay)
              this.clearFrontend(threadId);
            return;
          }
          // The database bounds each attempt. Keep one closing owner while it recovers;
          // retry only inbox/Stop bookkeeping, never a model request or tool execution.
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
        }
      }
    })();
    return relay.closing;
  }
  private pendingFrontend(
    entry: ActiveRun,
    tools: readonly { name: string }[],
  ): string[] {
    const fresh = entry.agent.messages.filter(
      (message) => !entry.inputMessageIds.has(message.id),
    );
    return pendingFrontendCalls(fresh, tools);
  }
  private readonly observers = new Map<
    string,
    Set<(event: BaseEvent) => void>
  >();
  private onRunCommitted?: (event: { threadId: string; runId: string }) => void;
  setRunCommittedListener(
    listener: ((event: { threadId: string; runId: string }) => void) | undefined,
  ): void {
    this.onRunCommitted = listener;
  }
  constructor(
    private readonly store: ConversationStore,
    private readonly client: LocalConversationClient,
    readonly inbox: ThreadInbox,
  ) {}

  /** Includes browser tools running between two server requests in the same logical turn. */
  isActive(threadId: string): boolean {
    return this.active.has(threadId) || this.frontend.has(threadId);
  }

  activeRunId(threadId: string) {
    return this.active.get(threadId)?.runId ?? this.frontend.get(threadId)?.runId;
  }

  /** Stop was accepted for the running turn; it is only winding down (CB-104). */
  isStopping(threadId: string): boolean {
    return Boolean(this.active.get(threadId)?.stopped);
  }

  /**
   * 用户在运行中途发来「打断之前需求的新指令」（classifyMidTurnIntent === "interrupt"）：
   * 立即中止当前正在执行的分段（停掉旧方向的模型生成和工具调用），不把整轮标成 stopped，
   * 让分段循环立刻进入下一段读取收件箱里的新指令并执行。
   */
  interruptSegment(threadId: string): boolean {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return false;
    entry.segmentInterrupted = true;
    try {
      entry.segmentAbort?.abort(new Error("segment_interrupted_by_user"));
    } catch {
      /* ignore */
    }
    try {
      entry.agent.abortRun();
    } catch {
      /* ignore */
    }
    return true;
  }

  /** 在活跃回合内存态登记一条已正式落库的直插用户消息，防止运行中 checkpoint/finalize 将其覆盖丢失。 */
  recordPersistedUserMessage(threadId: string, message: Message): void {
    const entry = this.active.get(threadId);
    if (!entry) return;
    const clean = stripInboxContext(message);
    const idx = entry.persistedTranscriptMessages.findIndex(
      (item) => item.id === clean.id,
    );
    if (idx >= 0) {
      entry.persistedTranscriptMessages[idx] = clean;
    } else {
      entry.persistedTranscriptMessages.push(clean);
    }
  }

  removePersistedUserMessage(threadId: string, messageId: string): void {
    const entry = this.active.get(threadId);
    if (!entry) return;
    const idx = entry.persistedTranscriptMessages.findIndex(
      (item) => item.id === messageId,
    );
    if (idx >= 0) {
      entry.persistedTranscriptMessages.splice(idx, 1);
    }
  }

  /** 将一条补充指令即时引导进正在运行的回合（DSH 走阶段感知抢占且绝不裸切分段；Classic 仅极窄硬急停才切分段）。 */
  async steerActive(
    threadId: string,
    message: Message,
    options?: { mode?: "steer" | "queue" },
  ): Promise<{ action: "cut" | "next-step" | "segment-cut" | "queued" }> {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return { action: "queued" };
    const mode = options?.mode ?? "steer";
    if (isWorkerResult(message)) {
      entry.onDeliveryInjected?.(message);
    }
    const pushMidTurn = (
      entry.agent as AbstractAgent & {
        pushMidTurn?: (input: {
          id: string;
          message: Message;
          mode: "steer" | "queue";
        }) => Promise<{
          delivered: boolean;
          action?: "cut" | "next-step" | "queued";
        }>;
      }
    ).pushMidTurn;
    if (typeof pushMidTurn === "function") {
      const result = await pushMidTurn.call(entry.agent, {
        id: message.id,
        message,
        mode,
      });
      if (result.delivered) {
        await this.inbox
          .merge(threadId, entry.runId, [message.id])
          .catch(() => {});
        return { action: result.action ?? "queued" };
      }
      // DSH 下绝不裸调 interruptSegment()（否则会 abortRun 破坏 chisabot_dsh_runs 状态），
      // 保留在收件箱由 pre-step /steer 或后续分段安全消费。
      return { action: "queued" };
    }
    if (mode === "queue") {
      return { action: "queued" };
    }
    // Classic 内核仅对极窄无歧义硬急停切分分段；其余插话留给 steerLanguageModel 软注入。
    if (classifyMidTurnIntent(textOfMessage(message)) !== "interrupt") {
      return { action: "queued" };
    }
    return this.interruptSegment(threadId)
      ? { action: "segment-cut" }
      : { action: "queued" };
  }

  /** 同步更新运行中会话待处理队列里的某条消息。 */
  async updateActiveQueueItem(
    threadId: string,
    input: {
      itemId: string;
      action:
        | { kind: "steer" }
        | { kind: "remove" }
        | { kind: "edit"; text: string };
    },
  ): Promise<{
    updated: boolean;
    action?: "cut" | "next-step" | "queued";
  }> {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return { updated: false };
    const updateMidTurnQueue = (
      entry.agent as AbstractAgent & {
        updateMidTurnQueue?: (input: {
          itemId: string;
          action:
            | { kind: "steer" }
            | { kind: "remove" }
            | { kind: "edit"; text: string };
        }) => Promise<{
          updated: boolean;
          action?: "cut" | "next-step" | "queued";
        }>;
      }
    ).updateMidTurnQueue;
    if (typeof updateMidTurnQueue === "function") {
      return updateMidTurnQueue.call(entry.agent, input);
    }
    return { updated: false };
  }

  /** 查询当前活跃回合的执行阶段，供阶段自适应分诊使用（绝不触碰租约）。 */
  inspectActivePhase(threadId: string): TriageExecutionPhase {
    const entry = this.active.get(threadId);
    if (!entry || entry.stopped) return "boundary";
    const inspect = (
      entry.agent as AbstractAgent & {
        inspectExecutionPhase?: () => TriageExecutionPhase;
      }
    ).inspectExecutionPhase;
    if (typeof inspect === "function") {
      try {
        return inspect.call(entry.agent);
      } catch {
        return "boundary";
      }
    }
    return "boundary";
  }

  /** 向父对话广播后台任务等待审批的来源归属通知（纯事件，零锁、零 DB 写）。 */
  notifyWorkerWaiting(
    parentThreadId: string,
    info: WorkerWaitingNotice,
  ): void {
    const event = {
      type: EventType.CUSTOM,
      name: "chisabot.worker.waiting",
      value: info,
    } as BaseEvent;
    const listeners = this.observers.get(parentThreadId);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          /* ignore */
        }
      }
    }
    const active = this.active.get(parentThreadId);
    if (active && !active.stopped) {
      active.live.next({
        sequence: null,
        liveOrder: ++active.liveOrder,
        event,
      });
    }
  }

  /** 在进程内旁听一个对话的事件（后台任务卡片读它的步骤）。返回取消函数。 */
  observe(threadId: string, listener: (event: BaseEvent) => void): () => void {
    let set = this.observers.get(threadId);
    if (!set) {
      set = new Set();
      this.observers.set(threadId, set);
    }
    const listeners = set;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.observers.get(threadId) === listeners)
        this.observers.delete(threadId);
    };
  }

  /**
   * 等一个收尾中的承诺落地后重进 run()（内存回合 done / 前端接力 closing）。等待必须有界：
   * 以前死等，closing 卡住时这条请求在流上一片死寂；超时如实报错——此刻消息确实没被受理，
   * 让浏览器去重发，而不是陪着一个可能死掉的前置承诺挂下去。
   */
  private resumeAfter(
    request: AgentRunnerRunRequest,
    pending: Promise<unknown>,
  ): Observable<BaseEvent> {
    return withRunStartedAck(
      request,
      request.input.runId,
      new Observable<BaseEvent>((subscriber) => {
        let subscription: { unsubscribe(): void } | undefined;
        let closed = false;
        const timer = setTimeout(() => {
          if (!closed)
            subscriber.error(
              new LocalConversationError("上一轮收尾超时，请再发一次", 409),
            );
        }, RESUME_WAIT_MS);
        timer.unref?.();
        void pending
          .then(() => {
            if (!closed) subscription = this.run(request).subscribe(subscriber);
          })
          .catch((error) => subscriber.error(error));
        return () => {
          closed = true;
          clearTimeout(timer);
          subscription?.unsubscribe();
        };
      }),
    );
  }

  run(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    if (!request.recover) assertConversationAdmissionOpen();
    if (request.input.threadId !== request.threadId || !request.input.runId)
      throw new LocalConversationError(
        "Run thread and runId are required",
        400,
      );
    if (
      request.execution?.kind === "background" &&
      !request.capacityReserved &&
      !request.recover
    )
      return this.waitForCapacity(request, request.execution);
    const running = this.active.get(request.threadId);
    if (
      request.join === false &&
      (running || this.frontend.has(request.threadId))
    )
      throw new LocalConversationError("Thread already running", 409);
    // 正在回答时又发来消息：不拒绝、不打断。新的用户消息进收件箱（下一步读进去），这个请求接上正在跑的那一轮。
    if (running) {
      // RUN_FINISHED can reach the browser a few awaits before execute's cleanup finishes.
      // A frontend result in that window must resume after cleanup, rather than join and lose it.
      const pending = this.pendingFrontend(running, request.input.tools);
      const answered = new Set(
        request.input.messages.flatMap((message) =>
          message.role === "tool" ? [message.toolCallId] : [],
        ),
      );
      if (pending.length && pending.every((id) => answered.has(id)))
        return this.resumeAfter(request, running.done);
      return withRunStartedAck(
        request,
        running.runId,
        this.join(request, running),
      );
    }
    const relay = this.frontend.get(request.threadId);
    if (relay) {
      if (relay.closing) return this.resumeAfter(request, relay.closing);
      const answered = new Set(
        request.input.messages.flatMap((message) =>
          message.role === "tool" ? [message.toolCallId] : [],
        ),
      );
      // A concurrent user send is not a tool continuation. Park it without replaying the old
      // tool events (which would dispatch those tools again on the joining browser).
      if (!relay.callIds.every((id) => answered.has(id))) {
        return withRunStartedAck(
          request,
          request.input.runId,
          new Observable<BaseEvent>((subscriber) => {
            void (async () => {
              const row = await this.store.thread(request.threadId);
              const known = new Set(row.messages.map((message) => message.id));
              const dead = await tombstones(
                this.store.database,
                request.threadId,
              );
              for (const message of dropTombstoned(
                request.input.messages,
                dead,
              )) {
                if (message.role !== "user" || known.has(message.id)) continue;
                await this.inbox.enqueue({
                  threadId: request.threadId,
                  ownerUserId: row.owner_user_id,
                  message,
                });
              }
              subscriber.next({
                type: EventType.RUN_STARTED,
                threadId: request.threadId,
                runId: request.input.runId,
              } as BaseEvent);
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: request.threadId,
                runId: request.input.runId,
              } as BaseEvent);
              subscriber.complete();
            })().catch((error) => subscriber.error(error));
          }),
        );
      }
    }
    // 先通过排空准入登记（recover 恢复回合亦计入 runningTurns 以便排空等待完成），再清理前端中继状态。
    const releaseQuiesceTurn = beginTurn(request.input.runId, {
      allowDuringQuiesce: Boolean(request.recover),
    });
    let entry: ActiveRun;
    try {
      if (relay) {
        this.clearFrontend(request.threadId);
      }
      const epoch = ++this.nextEpoch;
      let markInputReady = () => {};
      const inputReady = new Promise<void>((resolve) => {
        markInputReady = resolve;
      });
      entry = {
        runId: request.input.runId,
        epoch,
        agent: request.agent,
        stream: new ReplaySubject<BaseEvent>(),
        live: new Subject<LiveEvent>(),
        stopped: false,
        settled: false,
        liveOrder: 0,
        flushedLiveOrderHighWater: 0,
        dbSeqToLiveOrder: new Map(),
        flushDurable: () => Promise.resolve(),
        abort: new AbortController(),
        done: Promise.resolve(),
        inputReady,
        markInputReady,
        injections: [],
        persistedTranscriptMessages: [],
        inboxRunIds: [...(relay?.inboxRunIds ?? []), request.input.runId],
        inputMessageIds: new Set(),
      };
      this.active.set(request.threadId, entry);
      const timer = new RunTimer(entry.runId);
      entry.done = timer.run(() => this.execute(request, entry, timer))
        .finally(() => {
          entry.settled = true;
          entry.markInputReady();
        })
        .finally(releaseQuiesceTurn);
    } catch (error) {
      releaseQuiesceTurn();
      throw error;
    }
    // Do not let a fast frontend continuation overtake the old lease cleanup.
    return withRunStartedAck(
      request,
      request.input.runId,
      entry.stream.pipe(
        concatMap(async (event) => {
          if (
            event.type === EventType.RUN_FINISHED ||
            event.type === EventType.RUN_ERROR
          )
            await entry.done;
          return event;
        }),
      ),
    );
  }

  private waitForCapacity(
    request: AgentRunnerRunRequest,
    execution: NonNullable<AgentRunnerRunRequest["execution"]>,
  ): Observable<BaseEvent> {
    const key = `${request.threadId}:${request.input.runId}`;
    let stream = this.capacityWaits.get(key);
    if (stream) {
      // The shared wait is created before its INSERT. Its first real frame follows durable
      // enqueue; the synthetic subscriber acknowledgement must not complete the handoff.
      if (request.onAdmitted)
        stream.pipe(take(1)).subscribe({
          next: request.onAdmitted,
          error: () => {},
        });
      return withRunStartedAck(request, request.input.runId, stream);
    }
    stream = new ReplaySubject<BaseEvent>();
    this.capacityWaits.set(key, stream);
    const pending = stream;
    void (async () => {
      const identity = await this.store.threadMeta(request.threadId);
      if (request.agent.agentId && request.agent.agentId !== identity.agent_id)
        throw new LocalConversationError(
          "Thread belongs to a different agent",
          409,
        );
      const capacity = createExecutionCapacity(this.store.database);
      await capacity.enqueue(request.threadId, request.input.runId, {
        ...execution,
        input: request.input,
        ...(request.persistedInputMessages
          ? { persistedInputMessages: request.persistedInputMessages }
          : {}),
        ...(request.continuationRunId
          ? { continuationRunId: request.continuationRunId }
          : {}),
      });
      request.onAdmitted?.();
      let announced = false;
      for (;;) {
        if (
          request.continuationRunId &&
          (await createDshRunJournal(this.store.database).continuationRefusal(
            request.threadId,
            request.continuationRunId,
          ))
        )
          await capacity.stop(request.threadId, request.input.runId);
        const result = await capacity.claim(
          identity.owner_user_id,
          request.threadId,
          request.input.runId,
          this.isActive(request.threadId),
        );
        if (result === "stopped") {
          pending.next({
            type: EventType.RUN_FINISHED,
            threadId: request.threadId,
            runId: request.input.runId,
            outcome: { type: "cancelled" },
          } as BaseEvent);
          pending.complete();
          return;
        }
        if (result === "claimed") {
          reportCapacityState("admitted");
          pending.next({
            type: EventType.CUSTOM,
            name: "chisabot.capacity",
            value: { status: "admitted" },
          } as BaseEvent);
          this.capacityWaits.delete(key);
          try {
            this.run({
              ...request,
              capacityReserved: true,
              onAdmitted: undefined,
            }).subscribe(pending);
          } catch (error) {
            await capacity.releaseReservation(
              request.threadId,
              request.input.runId,
            );
            throw error;
          }
          return;
        }
        if (!announced) {
          reportCapacityState("waiting");
          const event = {
            type: EventType.CUSTOM,
            name: "chisabot.capacity",
            value: { status: "queued", message: CAPACITY_WAIT_MESSAGE },
          } as BaseEvent;
          await this.store.database.$client.unsafe(
            `INSERT INTO chisabot_local_events(thread_id,run_id,event)
            SELECT $1,$2,$3::text::jsonb WHERE EXISTS(SELECT 1 FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2 AND status='capacity_wait')`,
            [request.threadId, request.input.runId, JSON.stringify(event)],
          );
          pending.next(event);
          for (const listener of this.observers.get(request.threadId) ?? [])
            listener(event);
          announced = true;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    })()
      .catch((error) => pending.error(error))
      .finally(() => {
        if (this.capacityWaits.get(key) === pending)
          this.capacityWaits.delete(key);
      });
    return withRunStartedAck(request, request.input.runId, pending);
  }

  private join(
    request: AgentRunnerRunRequest,
    running: ActiveRun,
  ): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let subscription: { unsubscribe(): void } | undefined;
      let closed = false;
      void (async () => {
        const row = await this.store.thread(request.threadId);
        const known = new Set([
          ...row.messages.map((message) => message.id),
          ...running.injections.map((item) => item.message.id),
        ]);
        // 截断过的消息（旧设备还拿着）不进收件箱（DESIGN.md §67）。
        const dead = await tombstones(this.store.database, request.threadId);
        for (const message of dropTombstoned(request.input.messages, dead)) {
          if (known.has(message.id) || message.role !== "user") continue;
          const inserted = await this.inbox.enqueue({
            threadId: request.threadId,
            ownerUserId: row.owner_user_id,
            message,
            deliveryMode: "steer",
          });
          if (inserted) {
            await this.steerActive(request.threadId, message).catch(() => {});
          }
        }
        await createConversationCommands(this.store.database).join(
          request.threadId,
          request.input.runId,
          running.runId,
        );
        if (closed) return;
        subscription = running.stream
          .pipe(
            concatMap(async (event) => {
              if (
                event.type === EventType.RUN_FINISHED ||
                event.type === EventType.RUN_ERROR
              )
                await running.done;
              return event;
            }),
          )
          .subscribe(subscriber);
      })().catch((error) => subscriber.error(error));
      return () => {
        closed = true;
        subscription?.unsubscribe();
      };
    });
  }

  private async execute(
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
        console.warn(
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
    const woven = (messages: readonly Message[]) =>
      weaveMessages(messages, entry.injections);
    const persistVisible = (
      messages: readonly Message[],
      injections: readonly TranscriptInjection[] = entry.injections,
      persistedExtra: readonly Message[] = entry.persistedTranscriptMessages,
    ) => {
      const merged = weaveMessages(messages, injections);
      return persistedExtra.length
        ? mergeConversationMessages(merged, persistedExtra)
        : merged;
    };
    const notify = (event: BaseEvent) => {
      for (const listener of this.observers.get(threadId) ?? []) {
        try {
          listener(event);
        } catch {
          /* 旁听者出错不影响这一轮。 */
        }
      }
    };
    const canCommit = () => {
      const current = this.active.get(threadId);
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
    const recordDbWrite = (
      seq: bigint,
      liveOrder: number | undefined,
    ): void => {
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
        const seq = await this.store.append(threadId, entry.runId, batch.event);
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
            const summarized = await buildStopSummaryFromDb(
              this.store.database,
              {
                threadId,
                runId: entry.runId,
                baseMessage: deferredStopSummaryBase,
              },
            );
            const message = redactPublicText(summarized) || GENERIC_FAILURE;
            finalPublished = { ...published, message } as BaseEvent;
            finalWireEvent = { ...wireEvent, message } as BaseEvent;
          }
          const sequence = await this.store.append(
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
      runStarted ||= published.type === EventType.RUN_STARTED;
      const liveOrder = ++entry.liveOrder;
      entry.stream.next(published);
      entry.live.next({ sequence: null, liveOrder, event: wireEvent });
      notify(published);
      if (published.type === EventType.RUN_STARTED) {
        void flushPendingDelta();
        void guarded(async () => {
          if (!canCommit()) return;
          const sequence = await this.store.append(
            threadId,
            entry.runId,
            published,
          );
          recordDbWrite(sequence, liveOrder);
          await createConversationCommands(this.store.database).status(
            threadId,
            entry.runId,
            "dispatched",
          );
          if (
            request.onAdmitted &&
            (await createDshRunJournal(this.store.database).get(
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
            const sequence = await this.store.append(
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
        const sequence = await this.store.append(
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
      return guarded(() =>
        canCommit()
          ? this.store.snapshot(
              threadId,
              entry.runId,
              prepared.project(
                enrichAssistantMessages(
                  persistVisible(
                    checkpoint.messages,
                    checkpoint.injections,
                    checkpoint.persistedTranscriptMessages,
                  ),
                ),
              ),
              prepared.sanitize(checkpoint.state),
              checkpoint.sequence,
              { syncSearchIndex: false },
            )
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
            await this.inbox.claim(threadId, entry.runId, {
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
          const inserted = await this.inbox
            .enqueue({
              threadId,
              ownerUserId,
              message,
              kind: "worker_result",
              deliveryMode: "steer",
            })
            .catch(() => false);
          if (
            inserted &&
            this.active.get(threadId) === entry &&
            !entry.stopped
          ) {
            await this.steerActive(threadId, message).catch(() => {});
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
        await emit(finish);
      }
      if (!runStarted && !terminal)
        await emit({
          type: EventType.RUN_STARTED,
          threadId,
          runId: entry.runId,
        } as BaseEvent);
      const stopRequested = entry.stopped || readStopIntent() === "recover_stop";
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
        resolvedInterruption = await buildStopSummaryFromDb(
          this.store.database,
          {
            threadId,
            runId: entry.runId,
            baseMessage: "用户已停止这一轮。",
          },
        );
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
        await this.store.snapshot(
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
        console.warn(
          JSON.stringify({
            type: "local-run-late-output-dropped",
            threadId,
            runId: entry.runId,
            count: lateDropped,
          }),
        );
    };
    try {
      const identity = await this.store.threadMeta(threadId);
      ownerUserId = identity.owner_user_id;
      lastSequence = BigInt(identity.snapshot_sequence ?? 0);
      if (agent.agentId && agent.agentId !== identity.agent_id)
        throw new LocalConversationError(
          "Thread belongs to a different agent",
          409,
        );
      // Claim and run-record creation are atomic. A duplicate ID never releases the existing lease.
      let alreadyTerminal = false;
      await this.store.database.$client.begin(async (transaction) => {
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
        const previous = await this.store.database.$client.unsafe<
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
      const row = await this.store.thread(threadId);
      const snapshotSequence = BigInt(row.snapshot_sequence ?? 0);
      if (snapshotSequence > lastSequence) lastSequence = snapshotSequence;
      // 重新生成 / 编辑后重发截掉的消息（DESIGN.md §67）：还没收到截断的旧设备会把它们一起发上来，滤掉，不让它们复活。
      const [dead, held] = await Promise.all([
        tombstones(this.store.database, threadId),
        this.inbox.heldIds(threadId),
      ]);
      // A stale tab may still append a paused row as ordinary input. Only a new explicit
      // user message or the per-row action below can authorize new work after Stop.
      let incoming = dropTombstoned(input.messages, dead).filter(
        (message) => !held.has(message.id),
      );
      const canonicalInbox = await this.inbox.messagesFor(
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
            .filter((message) => !held.has(message.id))
            .map(stripInboxContext)
        : incoming;
      const storedIds = new Set(row.messages.map((message) => message.id));
      const backgroundDelivery =
        Boolean(input.forwardedProps?.chisabotWorkerDelivery) ||
        request.persistedInputMessages !== undefined;
      // Only the internal turn runner supplies this source-run identity and projection.
      // A recovered receipt can continue without unpausing supplements, but a stopped or
      // edited source run (including a late sign-in result) cannot authorize another turn.
      const continuationRunId = request.continuationRunId;
      const [continuationSource] = continuationRunId
        ? await this.store.database.$client.unsafe<{ status: string }[]>(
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
        !(await createDshRunJournal(this.store.database).continuationRefusal(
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
        ? await createDshRunJournal(this.store.database).get(
            threadId,
            entry.runId,
          )
        : undefined;
      let stored = row.messages;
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
        const source = await this.inbox.resumeOne(
          threadId,
          resume.sourceId,
          entry.runId,
        );
        if (!source)
          throw new LocalConversationError(
            "这条保留消息已被发送或撤回，请刷新后查看。",
            409,
          );
        const shown = { ...source, id: resume.messageId } as Message;
        // CB-104: the resent copy replaces the held original, so the transcript shows it once.
        stored = row.messages.filter(
          (message) =>
            message.id !== resume.sourceId || message.role !== "user",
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
                        ...(Array.isArray(source.content)
                          ? source.content
                          : []),
                      ],
              } as Message)
            : message,
        );
      } else {
        const pauseGate = decideInboxPauseGate({
          inboxPaused: await this.inbox.isPaused(threadId),
          hasExplicitResume: false,
          hasFreshUserMessage: freshUser,
          isServerContinuation: Boolean(serverContinuation),
          stopIntent,
          recoveringDshStatus: normalizeDshJournalStatus(recoveringRun?.status),
        });
        if (pauseGate.kind === "reject_paused") {
          // A background completion is useful data, not authority to resume a stopped turn.
          for (const message of incoming) {
            if (message.role !== "user" || storedIds.has(message.id)) continue;
            await this.inbox.enqueue({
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
          await this.inbox.startExplicitTurn(threadId);
        }
      }
      const priorIds = new Set(
        recoveringRun?.input.messages.map((message) => message.id),
      );
      const recoveringOutputIds = new Set(
        recoveringRun
          ? stored
              .filter(
                (message) =>
                  message.role !== "user" && !priorIds.has(message.id),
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
      await this.inbox.merge(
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
          : await this.inbox.claim(threadId, entry.runId, {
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
        Object.keys(row.state ?? {}).length > 0
          ? row.state
          : (input.state ?? {}),
      );
      lastRawStateRef = agent.state;
      latestState = structuredClone(agent.state);
      turnOriginContext.record(prepared.visible);
      deliveryOrigins.recordBatch(input.forwardedProps, execution);
      await this.store.snapshot(
        threadId,
        entry.runId,
        prepared.project(persistVisible(prepared.visible)),
        prepared.sanitize(agent.state),
        snapshotSequence,
      );
      entry.markInputReady();
      let renewing = false;
      const runStartedAt = Date.now();
      heartbeat = setInterval(() => {
        // Track B：墙钟到期 → 强制 stop，避免挂死 agent 靠续锁永久占频道。
        if (!entry.stopped && Date.now() - runStartedAt >= MAX_RUN_WALL_MS) {
          console.warn(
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
          void createDshRunJournal(this.store.database)
            .stop(threadId, entry.runId)
            .catch(() => undefined);
          if (!agentAcknowledgesStop(agent))
            void entry.agent.detachActiveRun().catch(() => undefined);
          return;
        }
        if (renewing) return;
        renewing = true;
        void guarded(() =>
          this.client.renewThreadLease({
            threadId,
            runId: entry.runId,
            ttlSeconds: 120,
          }),
        ).finally(() => {
          renewing = false;
        });
      }, 30_000);
      for (
        let segment = 0;
        segment < MAX_SEGMENTS && !entry.stopped;
        segment++
      ) {
        segmenting = true;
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
                stopped: () =>
                  entry.stopped || Boolean(entry.segmentInterrupted),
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
          if (!entry.segmentInterrupted || entry.stopped) throw segError;
          heldFinish = {
            type: EventType.RUN_FINISHED,
            threadId,
            runId: entry.runId,
          } as BaseEvent;
        } finally {
          entry.abort.signal.removeEventListener("abort", onRunAbort);
          if (entry.segmentAbort === segAbort) entry.segmentAbort = undefined;
        }
        await flushPendingDelta();
        await durableWrites;
        await flushCheckpoint();
        const wasInterrupted =
          Boolean(entry.segmentInterrupted) && !entry.stopped;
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
          (!heldFinish && !wasInterrupted)
        )
          break;
        // RUN_FINISHED ends only the wire segment when frontend tools have no results yet.
        // Claiming here would put a user row ahead of those results; the seeded-history
        // sanitizer then correctly removes the dangling call and the model issues it again.
        if (!wasInterrupted && this.pendingFrontend(entry, input.tools).length)
          break;
        // 这一段正常结束（或被用户新指令打断）了，收件箱里还有没读的：同一次运行接着开下一段，把它们读进去。
        const more =
          segment + 1 < MAX_SEGMENTS
            ? await this.inbox.claim(threadId, entry.runId, {
                isolateWorkerResult: true,
              })
            : [];
        if (!more.length) break;
        const base = enrichAssistantMessages(woven(agent.messages));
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
          this.store.snapshot(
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
                console.error(JSON.stringify(payload));
              },
            },
          );
          finalSettlementPlan = plan;
          // 单事务原子收敛 chisabot_local_runs -> chisabot_dsh_runs（严格单调锁序）：
          // 投影未提交时强制落 local_runs='error' 且绝不结算 DSH（若已请求 Stop 则持久化 stop_requested=true）。
          await this.store.database.$client.begin(async (tx) => {
            await tx.unsafe(
              "UPDATE chisabot_local_runs SET status = $3, finished_at = now() WHERE thread_id = $1 AND run_id = $2",
              [threadId, entry.runId, plan.localRunStatus],
            );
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
          const callIds = plan.allowFrontendRelay
            ? this.pendingFrontend(entry, input.tools)
            : [];
          if (callIds.length) {
            const relay: FrontendRelay = {
              runId: entry.runId,
              inboxRunIds: entry.inboxRunIds,
              callIds,
              timer: setTimeout(() => {
                if (this.frontend.get(threadId) !== relay) return;
                void this.closeFrontend(threadId, relay, "owed").catch(
                  () => {},
                );
              }, MAX_RUN_WALL_MS),
            };
            relay.timer.unref?.();
            this.frontend.set(threadId, relay);
          } else {
            for (const runId of entry.inboxRunIds)
              await this.inbox.settle(threadId, runId, plan.inboxOutcome);
          }
          await this.client.releaseThreadLease({
            threadId,
            runId: entry.runId,
          });
          await createConversationCommands(this.store.database).status(
            threadId,
            entry.runId,
            plan.commandStatus,
          );
          await this.store.database.$client.unsafe(
            `UPDATE chisabot_conversation_commands c SET status=CASE WHEN i.status='answered' THEN 'settled' ELSE 'stopped' END,updated_at=now()
            FROM chisabot_thread_inbox i WHERE c.thread_id=$1 AND c.command_id=i.id AND i.thread_id=c.thread_id AND i.run_id=$2 AND i.status IN ('answered','paused')`,
            [threadId, entry.runId],
          );
          // Stop can arrive while lease cleanup awaits the database, after the relay was
          // installed. It still targets the active entry then, so reconcile that late stop
          // before deleting active and exposing a stray relay as a 25-minute busy turn.
          if (entry.stopped) {
            if (this.frontend.get(threadId)?.runId === entry.runId)
              this.clearFrontend(threadId);
            for (const runId of entry.inboxRunIds)
              await this.inbox.settle(threadId, runId, "stopped");
            if (plan.allowLateStopLocalOverride) {
              await this.store.database.$client.unsafe(
                "UPDATE chisabot_local_runs SET status = 'stopped', finished_at = now() WHERE thread_id = $1 AND run_id = $2",
                [threadId, entry.runId],
              );
            } else {
              await this.store.database.$client.unsafe(
                "UPDATE chisabot_dsh_runs SET stop_requested=true,updated_at=now() WHERE thread_id=$1 AND run_id=$2 AND status IN ('admitting','observing','projecting') AND NOT stop_requested",
                [threadId, entry.runId],
              );
            }
          }
        } catch (error) {
          streamError ??= error;
        }
      }
      if (this.active.get(threadId) === entry) this.active.delete(threadId);
      if (
        started &&
        !entry.stopped &&
        finalSettlementPlan?.fireOnRunCommitted === true
      ) {
        try {
          this.onRunCommitted?.({ threadId, runId: entry.runId });
        } catch {
          /* post-commit listener must never disrupt run completion */
        }
      }
      if (started) {
        const timing = timer.finish(
          entry.stopped || readStopIntent() === "recover_stop"
            ? "cancelled"
            : failed || persistenceError || streamError !== undefined
              ? "error"
              : terminal ? "finished" : "closed",
        );
        if (timing) console.info(JSON.stringify(timing));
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

  connect(request: AgentRunnerConnectRequest): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      const entry = this.active.get(request.threadId);
      const pending: LiveEvent[] = [];
      let ready = false;
      let lastSequence = 0n;
      let maxSeenLiveOrder = 0;
      let coveredLiveOrder = 0;
      let doneHooked = false;
      let observedRunId: string | undefined;
      let streamRunId: string | undefined;
      let syntheticStreamRunId: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let checking = false;
      let recheckNeeded = false;
      const lifecycles = createEventLifecycles();
      const publish = (item: LiveEvent) => {
        if (item.sequence === null) {
          if (item.liveOrder !== undefined) {
            if (item.liveOrder <= Math.max(coveredLiveOrder, maxSeenLiveOrder))
              return;
            maxSeenLiveOrder = Math.max(maxSeenLiveOrder, item.liveOrder);
          }
        } else {
          if (item.sequence <= lastSequence) return;
          lastSequence = item.sequence;
          const mappedOrder = entry?.dbSeqToLiveOrder.get(item.sequence);
          if (mappedOrder !== undefined) {
            if (mappedOrder <= maxSeenLiveOrder) return;
            maxSeenLiveOrder = Math.max(maxSeenLiveOrder, mappedOrder);
          }
        }
        // The durable run row, rather than the HTTP/live subscription, decides completion.
        if (
          (
            [
              EventType.RUN_STARTED,
              EventType.RUN_FINISHED,
              EventType.RUN_ERROR,
            ] as readonly string[]
          ).includes(item.event.type)
        )
          return;
        const event = sanitizeWireEvent(item.event);
        if (lifecycles.accept(event)) subscriber.next(event);
      };
      const selectRun = (runId: string | undefined) => {
        if (!runId || runId === observedRunId) return;
        observedRunId = runId;
        if (!streamRunId) {
          streamRunId = runId;
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: request.threadId,
            runId,
          } as BaseEvent);
        }
        subscriber.next({
          type: EventType.CUSTOM,
          name: "chisabot.execution",
          value: { threadId: request.threadId, runId },
        } as BaseEvent);
      };
      // Subscribe before reading; sequence IDs remove overlap without losing a live event.
      const live = entry?.live.subscribe({
        next: (item) => {
          if (!ready) pending.push(item);
          else publish(item);
        },
        error: () => {
          /* Read persisted state; another observer can recover the execution. */
        },
      });
      const check = async () => {
        if (subscriber.closed) return;
        if (checking) {
          recheckNeeded = true;
          return;
        }
        checking = true;
        recheckNeeded = false;
        try {
          const [command] = request.commandId
            ? await this.store.database.$client.unsafe<
                {
                  status: string;
                  run_id: string;
                  execution_run_id: string | null;
                }[]
              >(
                "SELECT status,run_id,execution_run_id FROM chisabot_conversation_commands WHERE thread_id=$1 AND command_id=$2",
                [request.threadId, request.commandId],
              )
            : [];
          const [run] = await this.store.database.$client.unsafe<
            { run_id: string; status: string; pending: boolean }[]
          >(
            `SELECT r.run_id,r.status,EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=r.thread_id AND d.run_id=r.run_id AND d.status IN ('admitting','observing','projecting')) AS pending
             FROM chisabot_local_runs r WHERE r.thread_id=$1 AND ($2::text IS NULL OR r.run_id=$2) ORDER BY r.created_at DESC LIMIT 1`,
            [
              request.threadId,
              command?.execution_run_id ??
                command?.run_id ??
                request.runId ??
                observedRunId ??
                null,
            ],
          );
          selectRun(run?.run_id);
          const uncovered = await this.store.database.$client.unsafe<
            EventRow[]
          >(
            "SELECT sequence,event FROM chisabot_local_events WHERE thread_id=$1 AND sequence>$2::bigint ORDER BY sequence",
            [request.threadId, String(lastSequence)],
          );
          for (const item of uncovered)
            publish({
              sequence: BigInt(item.sequence),
              event: item.event,
            });
          const commandPending =
            command &&
            ["accepted", "queued", "dispatched"].includes(command.status);
          if (commandPending || run?.pending || run?.status === "running")
            return;
          for (const closing of lifecycles.closeStreams()) {
            if (lifecycles.accept(closing)) subscriber.next(closing);
          }
          if (run) {
            const [terminal] = await this.store.database.$client.unsafe<
              { event: BaseEvent }[]
            >(
              "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND event->>'type' IN ('RUN_FINISHED','RUN_ERROR') ORDER BY sequence DESC LIMIT 1",
              [request.threadId, run.run_id],
            );
            if (terminal) {
              const event = sanitizeWireEvent(terminal.event);
              subscriber.next(
                event.type === EventType.RUN_FINISHED
                  ? ({
                      ...event,
                      runId: streamRunId,
                      threadId: request.threadId,
                    } as BaseEvent)
                  : event,
              );
            } else
              subscriber.next({
                type: EventType.RUN_ERROR,
                code: "RUN_INTERRUPTED",
                message: "这一轮缺少完成记录，请查看已保存的输出后再继续。",
              } as BaseEvent);
          } else if (command)
            subscriber.next({
              type: EventType.RUN_ERROR,
              code: "ADMISSION_FAILED",
              message: "消息已保存，但执行未能开始。",
            } as BaseEvent);
          else if (syntheticStreamRunId) {
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: request.threadId,
              runId: syntheticStreamRunId,
            } as BaseEvent);
          }
          subscriber.complete();
        } catch (error) {
          subscriber.error(error);
        } finally {
          checking = false;
          if (!subscriber.closed) {
            if (recheckNeeded) {
              recheckNeeded = false;
              void check();
            } else if (entry && !entry.settled) {
              if (!doneHooked) {
                doneHooked = true;
                void entry.done.finally(() => {
                  if (!subscriber.closed) void check();
                });
              }
            } else {
              timer = setTimeout(() => void check(), 500);
            }
          }
        }
      };
      void (async () => {
        if (entry && !entry.settled) {
          await entry.inputReady;
        }
        if (subscriber.closed) return;
        if (entry && entry.liveOrder > 0) {
          await entry.flushDurable();
        }
        /*
         * DOG-01 follow-up（2026-10-18）：长对话的事件日志可达数千条 / ~1MB。旧逻辑把 slimReplay 后的
         * 全量事件回放给浏览器——实测 星灵 一条对话 connect 仍 ~825KB、3882 条事件。浏览器主线程解析 /
         * apply 这些事件时，发消息的 `/run` 被拖住（busy/activity 已发出、/run 迟迟不到 nginx），乐观气泡
         * 干等几十秒；sync 仍 200，v0.1.18 的「连不上」路径也不会触发。
         *
         * 存档消息列才是权威快照（和 GET .../messages 同源）。接入时发一条 MESSAGES_SNAPSHOT + STATE，
         * 再接上正在跑的那一轮的 live 事件即可；历史事件日志不再整段下发。仍保留 events() 给调试接口。
         */
        const row = await this.store.thread(request.threadId);
        if (request.agentId && row.agent_id !== request.agentId)
          throw new LocalConversationError("Thread not found", 404);
        const [command] = request.commandId
          ? await this.store.database.$client.unsafe<
              { run_id: string; execution_run_id: string | null }[]
            >(
              "SELECT run_id,execution_run_id FROM chisabot_conversation_commands WHERE thread_id=$1 AND command_id=$2",
              [request.threadId, request.commandId],
            )
          : [];
        const [previous] =
          !entry && !request.runId && !row.run_id && !command
            ? await this.store.database.$client.unsafe<{ run_id: string }[]>(
                "SELECT run_id FROM chisabot_local_runs WHERE thread_id=$1 ORDER BY created_at DESC LIMIT 1",
                [request.threadId],
              )
            : [];
        selectRun(
          command?.execution_run_id ??
            entry?.runId ??
            request.runId ??
            row.run_id ??
            command?.run_id ??
            previous?.run_id,
        );
        lastSequence = BigInt(row.snapshot_sequence ?? 0);
        if (entry) {
          for (const [seq, order] of entry.dbSeqToLiveOrder) {
            if (seq <= lastSequence && order > coveredLiveOrder) {
              coveredLiveOrder = order;
            }
          }
        }
        const dims = imageDimsFor(this.store.database);
        const timestamps = messageTimestampsFor(this.store.database);
        /*
         * Track B：长对话压力——全量 annotate 上千条再一次塞进浏览器仍会拖住 `/run`。
         * 先按条数/体积封顶，只给最近一段标宽高；完整历史仍走 GET .../messages。
         */
        const since = snapshotSince(row.messages ?? [], request.snapshotAfter);
        const capped = capConnectMessages(since ?? row.messages ?? [], {
          ...(request.snapshotLimit
            ? { maxMessages: request.snapshotLimit }
            : {}),
        });
        if (since)
          console.info(
            JSON.stringify({
              type: "connect-snapshot-delta",
              thread: request.threadId,
              sent: capped.messages.length,
              total: row.messages?.length ?? 0,
            }),
          );
        else if (capped.truncated) {
          console.info(
            JSON.stringify({
              type: "connect-snapshot-capped",
              thread: request.threadId,
              kept: capped.messages.length,
              dropped: capped.dropped,
            }),
          );
        }
        const messages = await annotateMessagesWithBranches(
          this.store.database,
          request.threadId,
          await timestamps.annotateMessages(
            request.threadId,
            await dims.annotateMessages(capped.messages),
          ),
        );
        if (!streamRunId) {
          syntheticStreamRunId = `connect:${request.threadId}:${crypto.randomUUID()}`;
          streamRunId = syntheticStreamRunId;
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: request.threadId,
            runId: streamRunId,
          } as BaseEvent);
        }
        subscriber.next({
          type: EventType.MESSAGES_SNAPSHOT,
          messages,
        } as BaseEvent);
        subscriber.next({
          type: EventType.STATE_SNAPSHOT,
          snapshot: row.state ?? {},
        } as BaseEvent);
        if (observedRunId) {
          const before = await this.store.database.$client.unsafe<
            { event: BaseEvent }[]
          >(
            "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 AND sequence<=$3::bigint AND event->>'type' IN (SELECT jsonb_array_elements_text($4::text::jsonb)) ORDER BY sequence",
            [
              request.threadId,
              observedRunId,
              String(lastSequence),
              JSON.stringify(lifecycles.eventTypes),
            ],
          );
          for (const item of before) lifecycles.accept(item.event);
          for (const opening of lifecycles.openings()) subscriber.next(opening);
        }
        // Fill the snapshot suffix before releasing buffered live frames.
        await check();
        ready = true;
        for (const item of pending) publish(item);
      })().catch((error) => subscriber.error(error));
      return () => {
        clearTimeout(timer);
        live?.unsubscribe();
      };
    });
  }

  async isRunning({ threadId }: { threadId: string }): Promise<boolean> {
    if (this.isActive(threadId)) return true;
    const rows = await this.store.database.$client.unsafe(
      "SELECT id FROM chisabot_local_threads WHERE id = $1 AND ((run_id IS NOT NULL AND lock_expires_at > now()) OR EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.status IN ('admitting','observing','projecting')))",
      [threadId],
    );
    return rows.length > 0;
  }

  /** A failed frontend handler has a real result, but conversation runtime does not open a follow-up run. */
  async finishFrontend(
    threadId: string,
    results: readonly Message[],
  ): Promise<boolean> {
    const relay = this.frontend.get(threadId);
    if (!relay) return false;
    const allowed = new Set(relay.callIds);
    const accepted = results.filter(
      (message): message is Message & { role: "tool"; toolCallId: string } =>
        message.role === "tool" && allowed.has(message.toolCallId),
    );
    const answered = new Set(accepted.map((message) => message.toolCallId));
    if (!relay.callIds.every((id) => answered.has(id))) return false;
    const row = await this.store.thread(threadId);
    if (this.frontend.get(threadId) !== relay) return false;
    // Preserve call/result adjacency without inventing a second model run just to persist an error.
    const messages = [...row.messages];
    for (const result of accepted) {
      if (
        messages.some(
          (message) =>
            message.id === result.id ||
            (message.role === "tool" &&
              message.toolCallId === result.toolCallId),
        )
      )
        continue;
      const at = messages.findIndex(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some((call) => call.id === result.toolCallId),
      );
      if (at < 0) continue;
      let insertAt = at + 1;
      while (messages[insertAt]?.role === "tool") insertAt++;
      messages.splice(insertAt, 0, result);
    }
    const changed = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads t SET messages = $2::text::jsonb, updated_at = now()
       WHERE t.id = $1 AND t.run_id IS NULL AND t.messages = $3::text::jsonb
       AND EXISTS (SELECT 1 FROM chisabot_local_runs r WHERE r.thread_id = t.id
         AND r.run_id = $4 AND r.status = 'finished')
       AND (SELECT r.run_id FROM chisabot_local_runs r WHERE r.thread_id = t.id
         ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1) = $4
       RETURNING t.id`,
      [
        threadId,
        JSON.stringify(messages),
        JSON.stringify(row.messages),
        relay.runId,
      ],
    );
    if (!changed.length || this.frontend.get(threadId) !== relay) return false;
    await this.closeFrontend(threadId, relay, "owed");
    return true;
  }

  async stop({ threadId, runId }: AgentRunnerStopRequest): Promise<boolean> {
    // CB-104: winding down starts the moment Stop is accepted, before the durable bookkeeping
    // below; a message sent in that window is told to wait instead of being queued and held.
    const current = this.active.get(threadId);
    const claimed =
      current !== undefined &&
      !current.stopped &&
      (runId === undefined || current.runId === runId);
    if (claimed) {
      current.stopped = true;
      current.freezeStopped?.();
    }
    const queued = await createExecutionCapacity(this.store.database).stop(
      threadId,
      runId,
    );
    const persistent = await createDshRunJournal(this.store.database).stop(
      threadId,
      runId,
    );
    await createConversationInteractions(this.store.database).cancel(
      threadId,
      runId,
    );
    const entry = this.active.get(threadId);
    if (!entry) {
      if (persistent) {
        await this.inbox.pause(threadId, runId);
        // 在开事务锁前预计算规则停止摘要，避免持锁期间执行额外聚合查询。
        const candidateRuns = await this.store.database.$client
          .unsafe<{ run_id: string }[]>(
            `SELECT r.run_id
             FROM chisabot_local_runs r
             JOIN chisabot_dsh_runs d ON d.thread_id=r.thread_id AND d.run_id=r.run_id
             WHERE d.thread_id=$1 AND ($2::text IS NULL OR d.run_id=$2)
               AND d.stop_requested AND d.status='settled' AND r.status<>'stopped'`,
            [threadId, runId ?? null],
          )
          .catch(() => []);
        const summaryByRunId = new Map<string, string>();
        for (const candidate of candidateRuns) {
          summaryByRunId.set(
            candidate.run_id,
            await buildStopSummaryFromDb(this.store.database, {
              threadId,
              runId: candidate.run_id,
              baseMessage: "用户已停止这一轮。",
            }),
          );
        }
        await this.store.database.$client.begin(async (tx) => {
          const stopped = await tx.unsafe<{ run_id: string }[]>(
            `UPDATE chisabot_local_runs r SET status='stopped',finished_at=now()
            FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.thread_id=r.thread_id AND d.run_id=r.run_id
              AND ($2::text IS NULL OR d.run_id=$2)
              AND d.stop_requested AND d.status='settled' AND r.status<>'stopped' RETURNING r.run_id`,
            [threadId, runId ?? null],
          );
          for (const run of stopped) {
            await tx.unsafe(
              "INSERT INTO chisabot_local_events(thread_id,run_id,event) VALUES($1,$2,$3::text::jsonb)",
              [
                threadId,
                run.run_id,
                JSON.stringify({
                  type: EventType.RUN_ERROR,
                  code: "DSH_RUN_CANCELLED",
                  message:
                    summaryByRunId.get(run.run_id) ?? "用户已停止这一轮。",
                }),
              ],
            );
            await tx.unsafe(
              "UPDATE chisabot_conversation_commands SET status='stopped',updated_at=now() WHERE thread_id=$1 AND run_id=$2",
              [threadId, run.run_id],
            );
          }
        });
        return true;
      }
      const relay = this.frontend.get(threadId);
      if (relay && runId !== undefined && relay.runId !== runId) return false;
      if (relay) {
        await this.closeFrontend(threadId, relay, "stopped", true);
        return true;
      }
      // Stop in a browser tool/idle gap still durably holds unseen supplements.
      if (runId === undefined) await this.inbox.pause(threadId);
      return (await this.client.releaseOrphanedLock(threadId, runId)) || queued;
    }
    if (!claimed || entry !== current) return queued;
    entry.abort.abort();
    entry.agent.abortRun();
    await this.inbox.pause(threadId, entry.runId);
    // Persistent kernels confirm their own termination. Keep the observer/lease until that fact.
    if (agentAcknowledgesStop(entry.agent)) return true;
    // A runtime that ignores the abort must not hold the Stop request open (CB-104).
    const detached = Promise.resolve(entry.agent.detachActiveRun()).catch(
      () => {},
    );
    await Promise.race([
      detached,
      new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS).unref?.()),
    ]);
    return true;
  }
}

export type WorkerWaitingNotice = {
  workerId: string;
  title: string;
  originTaskId: string;
  originTaskTitle: string;
  originMessageId: string | null;
  originMessageExcerpt: string | null;
  replyToMessageId: string | null;
  replyToExcerpt: string | null;
  requestId?: string;
  kind?: string;
  message?: string;
};

/** 后台任务（workers/service.ts）挂到对话接口上的那部分：列出、启动、补充说明、停止。 */
export type ThreadWorkerRoutes = {
  list(threadId: string, actorId: string): Promise<unknown[]>;
  start?(input: {
    ownerUserId: string;
    agentId: string;
    parentThreadId: string;
    title: string;
    task: string;
    plan?: string[];
    originMessageId?: string | null;
    originMessageExcerpt?: string | null;
    dispatchKey?: string | null;
    taskInput?: WorkerTaskInput | null;
  }): Promise<{ id: string; title: string; status: string }>;
  steer(
    threadId: string,
    workerId: string,
    actorId: string,
    text: string,
  ): Promise<void>;
  /** `quiet`：机器人自己用工具停的（它这一轮里自己会说）；不给 = 用户在卡片上点的，停完往对话里补一条「已停止」。 */
  cancel(
    threadId: string,
    workerId: string,
    actorId: string,
    options?: { quiet?: boolean; strict?: boolean },
  ): Promise<WorkerCancelOutcome | undefined>;
};

/** 进程内能直接问运行器的事（后台任务用）。 */
export type LocalRunControl = {
  isActive(threadId: string): boolean;
  activeRunId?(threadId: string): string | undefined;
  observe(threadId: string, listener: (event: BaseEvent) => void): () => void;
  stop(request: AgentRunnerStopRequest): Promise<boolean>;
  steerActive?(
    threadId: string,
    message: Message,
  ): Promise<{ action: "cut" | "next-step" | "segment-cut" | "queued" }>;
  notifyWorkerWaiting?(
    parentThreadId: string,
    info: WorkerWaitingNotice,
  ): void;
};

export type LocalConversationBackend = {
  commands: ConversationCommands;
  capacity: ReturnType<typeof createExecutionCapacity>;
  client: LocalConversationClient;
  runner: ConversationRunner;
  control: LocalRunControl;
  inbox: ThreadInbox;
  leases: {
    acquire(identity: ThreadLock): Promise<{ threadId: string; runId: string }>;
    renew(
      identity: LeaseIdentity & { ttlSeconds: number },
    ): Promise<{ threadId: string; runId: string }>;
    release(identity: LeaseIdentity): Promise<void>;
  };
  /** 后台任务服务建好以后挂上来（index.ts）。 */
  setWorkers(routes: ThreadWorkerRoutes): void;
  /** 写工具/审批阻塞期的预算旁路轻分类器（≤300ms 超时降级）。 */
  setTriageClassifier(classifier: MidTurnTriageClassifier | undefined): void;
  /** 注册 canonical run 提交完成（finished + 租约释放）后的非阻塞通知钩子。 */
  setRunCommittedListener(
    listener:
      | ((event: { threadId: string; runId: string }) => void)
      | undefined,
  ): void;
  handle(request: Request, actorId: string): Promise<Response | undefined>;
};

export async function createLocalConversations(
  database: Database,
  options?: { triageClassifier?: MidTurnTriageClassifier },
): Promise<LocalConversationBackend> {
  const commands = createConversationCommands(database);
  await commands.ensure();
  await createDshRunJournal(database).ensure();
  await createConversationInteractions(database).ensure();
  // Independent tables avoid any dependency on a hosted migration service.
  await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_threads (
    id text PRIMARY KEY, owner_user_id text NOT NULL, agent_id text NOT NULL,
    name text, archived boolean NOT NULL DEFAULT false,
    messages jsonb NOT NULL DEFAULT '[]'::jsonb, state jsonb NOT NULL DEFAULT '{}'::jsonb,
    run_id text, lock_expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_runs (
    thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
    run_id text NOT NULL, status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
    PRIMARY KEY (thread_id, run_id)
  )`);
  await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_events (
    sequence bigserial PRIMARY KEY,
    thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
    run_id text NOT NULL, event jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
  )`);
  await database.$client.unsafe(
    "CREATE INDEX IF NOT EXISTS chisabot_local_events_thread_sequence ON chisabot_local_events(thread_id, sequence)",
  );
  await database.$client.unsafe(
    "ALTER TABLE chisabot_local_threads ADD COLUMN IF NOT EXISTS snapshot_sequence bigint",
  );
  await database.$client.unsafe(
    "ALTER TABLE chisabot_local_runs ADD COLUMN IF NOT EXISTS execution jsonb",
  );
  await ensureLocalAgentTasksCapacityActiveColumn(database.$client);
  await database.$client.unsafe(
    "UPDATE chisabot_local_threads t SET snapshot_sequence=(SELECT coalesce(max(sequence),0) FROM chisabot_local_events e WHERE e.thread_id=t.id) WHERE snapshot_sequence IS NULL",
  );
  await database.$client.unsafe(
    "CREATE INDEX IF NOT EXISTS chisabot_local_threads_owner_updated ON chisabot_local_threads(owner_user_id, updated_at DESC)",
  );
  await ensureTruncationTable(database);
  const store = new ConversationStore(database);
  const client = new LocalConversationClient(store);
  const inbox = new ThreadInbox(database);
  await inbox.ensure();
  try {
    const journal = createDshRunJournal(database);
    const healed = await journal.reconcileCorruptedCompletedRuns();
    if (healed.repaired > 0) {
      console.log(
        JSON.stringify({
          type: "dsh-corrupted-completed-runs-repaired",
          ...healed,
        }),
      );
    }
    const reconciled = await journal.reconcileSettled();
    if (reconciled.settled > 0) {
      console.log(
        JSON.stringify({
          type: "dsh-settled-runs-reconciled",
          ...reconciled,
        }),
      );
    }
  } catch (error) {
    console.warn(
      "reconciling settled/corrupted DSH runs on start failed",
      publicErrorMessage(error),
    );
  }
  if (readReleaseLocksOnStart()) {
    try {
      const dshJournal = createDshRunJournal(database);
      const retained = await dshJournal.pending();
      const owed = await inbox.releaseInterrupted(
        retained.map((run) => run.thread_id),
      );
      if (owed)
        console.log(
          JSON.stringify({
            type: "thread-inbox-owed-after-restart",
            count: owed,
          }),
        );
    } catch (error) {
      console.warn(
        "releasing interrupted inbox items failed",
        publicErrorMessage(error),
      );
    }
    try {
      const released = await client.releaseOrphanedLocks();
      if (released.threads || released.runs)
        console.log(
          JSON.stringify({ type: "conversation-locks-released", ...released }),
        );
    } catch (error) {
      console.warn(
        "releasing orphaned conversation locks failed",
        publicErrorMessage(error),
      );
    }
  }
  // Track B：存活期间也扫过期锁（启动清锁管重启；这里管 renewal 停了却没 finally 的边角）。
  if (readReleaseLocksOnStart()) {
    const sweep = () => {
      void client
        .sweepExpiredLocks()
        .then((report) => {
          if (report.threads || report.runs)
            console.info(
              JSON.stringify({ type: "conversation-locks-swept", ...report }),
            );
        })
        .catch((error) =>
          console.warn(
            "sweeping expired conversation locks failed",
            publicErrorMessage(error),
          ),
        );
    };
    const sweepTimer = setInterval(sweep, STALE_LOCK_SWEEP_MS);
    sweepTimer.unref?.();
  }
  /*
   * 输入框「上下文」读数（DESIGN.md §25）：最近一次带用量的 RUN_FINISHED；一条都没有就按消息文字粗估。
   * 只读一行（按 thread_id + sequence 索引倒序），不扫整张事件表；99% 场景无需拉取 messages JSONB。
   */
  const contextReading = async (
    threadId: string,
    loadMessages: () => Promise<readonly unknown[]>,
  ): Promise<ThreadContextReading | null> => {
    const rows = await database.$client.unsafe<
      { event: Record<string, unknown>; created_at: Date }[]
    >(
      `SELECT event, created_at FROM chisabot_local_events
       WHERE thread_id = $1 AND event->>'type' = 'RUN_FINISHED'
       AND (event ? 'usage' OR event->'metadata' ? 'contextUsage')
       ORDER BY sequence DESC LIMIT 200`,
      [threadId],
    );
    const session = aggregateSessionSpend(rows);
    for (const row of rows) {
      const measured = readingFromRunFinished(row);
      if (measured) {
        return session ? { ...measured, session } : measured;
      }
    }
    const messages = await loadMessages();
    if (!messages.length) return null;
    return {
      tokens: estimateTokens(messages),
      source: "estimate",
      ...(session ? { session } : {}),
    };
  };

  const runner = new PostgresAgentRunner(store, client, inbox);
  const messagesCache = createThreadMessagesCache();
  let workers: ThreadWorkerRoutes | undefined;
  let triageClassifier: MidTurnTriageClassifier | undefined =
    options?.triageClassifier;

  /** 若 messagesCache 命中且 `${digest}:${count}` 内容键一致，直接复用内存消息列表，免去数据库读取与 JSONB 展开。 */
  const loadCachedRawMessages = async (
    threadId: string,
  ): Promise<readonly { id?: unknown; role?: unknown }[] | null> => {
    const cached = messagesCache.get(threadId);
    if (!cached) return null;
    const { digest, count } = await store.threadMessagesDigest(threadId);
    if (cached.digest !== `${digest}:${count}`) {
      return null;
    }
    return cached.rawMessages as readonly { id?: unknown; role?: unknown }[];
  };

  /** 优先复用新鲜 messagesCache 提取 `(id, role)`，未命中时走 SQL 轻量投影，绝不拉取完整 messages JSONB。 */
  const loadMessageRefs = async (
    threadId: string,
  ): Promise<readonly { id: string; role: string }[]> => {
    const cached = await loadCachedRawMessages(threadId);
    if (cached) {
      const refs: { id: string; role: string }[] = [];
      for (const message of cached) {
        if (
          typeof message?.id === "string" &&
          typeof message?.role === "string"
        ) {
          refs.push({ id: message.id, role: message.role });
        }
      }
      return refs;
    }
    return store.threadMessageRefs(threadId);
  };

  /**
   * 「已停止」标记（2026-10-13 第四轮）：用户按停止的那些轮次，用开启那一轮的用户消息 id 表示。
   * 一轮里用到浏览器时会拆成好几次运行（前端工具要回到浏览器执行），被停的那次运行输入里可能只有工具
   * 结果，所以往回找它前面最近的一条用户消息。只读，不改历史；标记本身不进对话（不会发给模型）。
   * 在 SQL 内仅投影 input.messages 的 id 列表；无 stopped run 时直接返回空数组，不拉取 messages JSONB。
   */
  const stoppedTurns = async (
    threadId: string,
    loadRefs: () => Promise<readonly { id: string; role: string }[]>,
  ): Promise<string[]> => {
    const started = await database.$client.unsafe<
      { input_ids: unknown[] | null }[]
    >(
      `SELECT COALESCE(
         (
           SELECT jsonb_agg(m->>'id' ORDER BY ord)
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(e.event->'input'->'messages') = 'array'
                  THEN e.event->'input'->'messages'
                  ELSE '[]'::jsonb END
           ) WITH ORDINALITY AS t(m, ord)
           WHERE m->>'id' IS NOT NULL AND m->>'id' <> ''
         ),
         '[]'::jsonb
       ) AS input_ids
       FROM chisabot_local_events e
       JOIN chisabot_local_runs r ON r.thread_id = e.thread_id AND r.run_id = e.run_id
       WHERE e.thread_id = $1 AND r.status = 'stopped' AND e.event->>'type' = 'RUN_STARTED'
       ORDER BY e.sequence DESC LIMIT 50`,
      [threadId],
    );
    if (!started.length) return [];
    const messages = await loadRefs();
    const ids = new Set<string>();
    for (const row of started) {
      const inputIds = Array.isArray(row.input_ids)
        ? row.input_ids.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          )
        : [];
      const userId = userMessageIdForStoppedRun(inputIds, messages);
      if (userId) ids.add(userId);
    }
    return [...ids];
  };
  /**
   * 「主模型额度用完，已改用 X」（DESIGN.md §61）：换过备用模型的那些轮次（RUN_FINISHED 的
   * metadata.modelFallback），同「已停止」一样用开启那一轮的用户消息 id 表示。只读，不进对话。
   * 在 SQL 内仅投影 modelFallback 与 RUN_STARTED 的输入消息 id 列表；无记录时直接返回空数组。
   */
  const fallbackTurns = async (
    threadId: string,
    loadRefs: () => Promise<readonly { id: string; role: string }[]>,
  ) => {
    const rows = await database.$client.unsafe<
      {
        fallback: { from?: unknown; to?: unknown; reason?: unknown };
        input_ids: unknown[] | null;
      }[]
    >(
      `SELECT f.event->'metadata'->'modelFallback' AS fallback,
              (
                SELECT COALESCE(
                  (
                    SELECT jsonb_agg(m->>'id' ORDER BY ord)
                    FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(s.event->'input'->'messages') = 'array'
                           THEN s.event->'input'->'messages'
                           ELSE '[]'::jsonb END
                    ) WITH ORDINALITY AS t(m, ord)
                    WHERE m->>'id' IS NOT NULL AND m->>'id' <> ''
                  ),
                  '[]'::jsonb
                )
                FROM chisabot_local_events s
                WHERE s.thread_id = f.thread_id AND s.run_id = f.run_id AND s.event->>'type' = 'RUN_STARTED'
                ORDER BY s.sequence ASC LIMIT 1
              ) AS input_ids
       FROM chisabot_local_events f
       WHERE f.thread_id = $1 AND f.event->>'type' = 'RUN_FINISHED' AND f.event->'metadata' ? 'modelFallback'
       ORDER BY f.sequence DESC LIMIT 50`,
      [threadId],
    );
    if (!rows.length) return [];
    const messages = await loadRefs();
    const position = new Map(
      messages.map((message, index) => [message.id, index]),
    );
    const turns = new Map<
      string,
      {
        userMessageId: string;
        from: string;
        to: string;
        reason: string;
        notice: string;
      }
    >();
    for (const { fallback, input_ids } of rows) {
      if (typeof fallback?.to !== "string" || typeof fallback.from !== "string")
        continue;
      const inputIds = Array.isArray(input_ids) ? input_ids : [];
      const indexes = inputIds
        .map((id) => position.get(String(id)))
        .filter((index): index is number => index !== undefined);
      if (!indexes.length) continue;
      // 输入里最后一条用户消息开启的这一轮（一轮拆成几次运行时，同一条用户消息只记一次）。
      for (let at = Math.max(...indexes); at >= 0; at--) {
        const message = messages[at];
        if (message?.role !== "user") continue;
        const reason =
          fallback.reason === "unavailable"
            ? "unavailable"
            : fallback.reason === "rejected"
              ? "rejected"
              : "quota";
        if (!turns.has(message.id))
          turns.set(message.id, {
            userMessageId: message.id,
            from: fallback.from,
            to: fallback.to,
            reason,
            notice: fallbackNotice({ to: fallback.to, reason }),
          });
        break;
      }
    }
    return [...turns.values()];
  };
  /**
   * 最新一条用户消息什么时候发的（DESIGN.md §94：5 分钟内连续发消息不翻页）：它第一次出现在某次运行的
   * RUN_STARTED 输入里的那一刻。优先复用新鲜 messagesCache 查找最新用户消息 id，并将 id 匹配下推到
   * PostgreSQL（只看最近 40 次运行，仅返回 created_at，不跨库传输 event JSONB）。只读。
   */
  const lastSentAt = async (threadId: string) => {
    const now = new Date().toISOString();
    let newestId: string | null | undefined;
    const cached = await loadCachedRawMessages(threadId);
    if (cached) {
      newestId = null;
      for (let i = cached.length - 1; i >= 0; i -= 1) {
        const message = cached[i];
        if (message?.role === "user" && typeof message.id === "string") {
          newestId = message.id;
          break;
        }
      }
    } else {
      const newestRows = await database.$client.unsafe<{ id: string | null }[]>(
        `SELECT elem->>'id' AS id
         FROM chisabot_local_threads,
              jsonb_array_elements(
                CASE WHEN jsonb_typeof(messages) = 'array' THEN messages ELSE '[]'::jsonb END
              ) WITH ORDINALITY AS t(elem, ord)
         WHERE id = $1 AND elem->>'role' = 'user'
         ORDER BY ord DESC LIMIT 1`,
        [threadId],
      );
      newestId = newestRows[0]?.id;
    }
    if (newestId === undefined || newestId === null)
      return { userMessageId: null, at: null, now };
    const rows = await database.$client.unsafe<{ created_at: Date }[]>(
      `SELECT recent.created_at
       FROM (
         SELECT sequence, created_at, event->'input'->'messages' AS input_messages
         FROM chisabot_local_events
         WHERE thread_id = $1 AND event->>'type' = 'RUN_STARTED'
         ORDER BY sequence DESC LIMIT 40
       ) AS recent
       WHERE EXISTS (
         SELECT 1
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(recent.input_messages) = 'array'
                THEN recent.input_messages
                ELSE '[]'::jsonb END
         ) AS t(m)
         WHERE m->>'id' = $2
       )
       ORDER BY recent.sequence ASC
       LIMIT 1`,
      [threadId, newestId],
    );
    const at = rows[0]?.created_at ?? null;
    return {
      userMessageId: newestId,
      at: at ? new Date(at).toISOString() : null,
      now,
    };
  };

  /**
   * Inbox reads and writes carry queued and paused message bodies: never cached by the browser or a
   * proxy (QA508 P3), whichever branch — empty, error or full — answers.
   */
  const handle = async (
    request: Request,
    actorId: string,
  ): Promise<Response | undefined> => {
    const response = await handleThreads(request, actorId);
    if (
      response &&
      /\/inbox(?:\/[^/]*)?\/?$/.test(new URL(request.url).pathname)
    )
      response.headers.set("cache-control", "no-store");
    return response;
  };
  const handleThreads = async (
    request: Request,
    actorId: string,
  ): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const matched = /^\/api\/conversations\/threads(?:\/(.*))?\/?$/.exec(
      url.pathname,
    );
    if (!matched) return undefined;
    try {
      if (!actorId)
        throw new LocalConversationError("A verified user is required", 401);
      const suffix = matched[1] ?? "";
      if (!suffix && request.method === "GET") {
        const rows = await database.$client.unsafe<ThreadMetaRow[]>(
          `SELECT ${THREAD_META_COLUMNS} FROM chisabot_local_threads WHERE owner_user_id = $1
           AND ($2::text IS NULL OR agent_id = $2) AND ($3::boolean OR NOT archived)
           ORDER BY updated_at DESC LIMIT 100`,
          [
            actorId,
            url.searchParams.get("agentId"),
            url.searchParams.get("includeArchived") === "true",
          ],
        );
        return Response.json({ threads: rows.map(record), nextCursor: null });
      }
      if (suffix === "clear" && request.method === "POST") {
        await database.$client.begin(async (transaction) => {
          const rows = await transaction.unsafe<
            {
              id: string;
              run_id: string | null;
              lock_expires_at: Date | null;
            }[]
          >(
            "SELECT id, run_id, lock_expires_at FROM chisabot_local_threads WHERE owner_user_id = $1 FOR UPDATE",
            [actorId],
          );
          if (
            rows.some(
              (row) =>
                row.run_id &&
                row.lock_expires_at &&
                new Date(row.lock_expires_at).getTime() > Date.now(),
            )
          )
            throw new LocalConversationError(
              "Stop running threads before clearing history",
              409,
            );
          await transaction.unsafe(
            "DELETE FROM chisabot_thread_inbox_control WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await transaction.unsafe(
            "DELETE FROM chisabot_thread_inbox WHERE thread_id IN (SELECT id FROM chisabot_local_threads WHERE owner_user_id = $1)",
            [actorId],
          );
          await transaction.unsafe(
            "DELETE FROM chisabot_local_threads WHERE owner_user_id = $1",
            [actorId],
          );
          await deleteDirectUserSearchMessages(
            transaction,
            actorId,
            database.$client,
          );
        });
        await cancelSchedulesForDeletedThreads(database.$client, actorId, null);
        return Response.json({ success: true });
      }
      const [encodedId, operation, subOperation] = suffix.split("/");
      if (!encodedId)
        throw new LocalConversationError("Thread is required", 400);
      const threadId = decodeURIComponent(encodedId);
      // 单次轻量元数据查询完成鉴权与空读分流，避免重复查主键以及拉取多 MB 的 messages/state JSONB。
      // 新对话第一次打开时还没有这一行（第一条消息才建）：输入框读数、停止标记、收件箱、任务卡片这几个
      // 只读接口回空结果（200），不报 404；别人的对话也走这里，回同样空结果，看不出它存不存在。
      const isEmptyThreadRead =
        request.method === "GET" &&
        Boolean(operation) &&
        Object.hasOwn(EMPTY_THREAD_READS, operation);
      const metaRows = await database.$client.unsafe<ThreadMetaRow[]>(
        `SELECT ${THREAD_META_COLUMNS} FROM chisabot_local_threads WHERE id = $1`,
        [threadId],
      );
      const row = metaRows[0];
      if (!row || row.owner_user_id !== actorId) {
        if (isEmptyThreadRead && operation) {
          return Response.json(EMPTY_THREAD_READS[operation]);
        }
        throw new LocalConversationError("Thread not found", 404);
      }
      const requestedAgent = url.searchParams.get("agentId");
      if (requestedAgent && requestedAgent !== row.agent_id)
        throw new LocalConversationError("Thread not found", 404);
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
              const withTimestamps =
                await timestamps.annotateMessagesWithStatus(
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
            turns: await fallbackTurns(threadId, () =>
              loadMessageRefs(threadId),
            ),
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
          return Response.json({ running, paused, items });
        }
        if (operation === "workers")
          return Response.json({
            workers: workers ? await workers.list(threadId, actorId) : [],
          });
        if (!operation) return Response.json({ thread: record(row) });
      }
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
          console.error(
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
        if (workers) {
          for (const workerId of result.workerIds)
            await workers
              .cancel(threadId, workerId, actorId, { quiet: true })
              .catch(() => {
                console.warn(
                  JSON.stringify({ type: "thread-worker-cancel-failed", mode }),
                );
              });
        }
        console.log(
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
          kept: result.kept,
          revision: result.revision,
        });
      }
      if (
        operation === "branches" &&
        subOperation === "select" &&
        request.method === "POST"
      ) {
        const body = (await request.json()) as { messageId?: unknown } | null;
        const messageId =
          typeof body?.messageId === "string" ? body.messageId : "";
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
        console.log(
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
            throw new LocalConversationError(
              "Invalid frontend tool result",
              400,
            );
          results.push(parsed.data);
        }
        return Response.json({
          finished: await runner.finishFrontend(threadId, results),
        });
      }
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
          body.mode === "steer" || body.mode === "queue"
            ? body.mode
            : undefined;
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
        if (
          !parsed.success ||
          parsed.data.role !== "user" ||
          parsed.data.id !== id
        )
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
            canDelegateParallel: Boolean(workers?.start),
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
            ...(explicitMode !== undefined
              ? { mode: existing.deliveryMode }
              : {}),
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
          ...(triageClassifier
            ? {
                classifier: triageClassifier,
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
          typeof workers?.start === "function";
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
        if (canAutoDelegate && status === "delegated" && workers?.start) {
          if (triageWorkerId && !inserted) {
            steerAction = "delegated";
          } else {
            try {
              const taskInput = extractWorkerTaskInput(effectiveMessage);
              const started = await workers.start({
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
                  (await inbox.rollbackDelegation(threadId, id, actorId)) ??
                  saved;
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
            typeof workers?.start === "function";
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
          canDelegateParallel: typeof workers?.start === "function",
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
                ...(workers?.start
                  ? {
                      workers: {
                        start: workers.start.bind(workers),
                        cancel: workers.cancel.bind(workers),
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
              ...(outcome.workerTitle
                ? { workerTitle: outcome.workerTitle }
                : {}),
              ...(outcome.steerAction
                ? { steerAction: outcome.steerAction }
                : {}),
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
          const removedFromActive = await runner.updateActiveQueueItem(
            threadId,
            {
              itemId: id,
              action: { kind: "remove" },
            },
          );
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
          const nextText =
            typeof body.text === "string" ? body.text.trim() : "";
          if (!nextText)
            throw new LocalConversationError(
              "Message content is required",
              400,
            );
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
            const editedInActive = await runner.updateActiveQueueItem(
              threadId,
              {
                itemId: id,
                action: { kind: "edit", text: nextText },
              },
            );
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
      if (operation === "workers" && request.method === "POST") {
        if (!workers)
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
        if (!workerId)
          throw new LocalConversationError("Worker is required", 400);
        if (body.action === "cancel")
          await workers.cancel(threadId, workerId, actorId);
        else if (body.action === "steer") {
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text)
            throw new LocalConversationError("Message text is required", 400);
          await workers.steer(
            threadId,
            workerId,
            actorId,
            text.slice(0, INBOX_TEXT_LIMIT),
          );
        } else throw new LocalConversationError("Unknown worker action", 400);
        return Response.json({ ok: true });
      }
      if (!operation && request.method === "DELETE") {
        const removed = await database.$client.unsafe(
          `DELETE FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2
           AND (run_id IS NULL OR lock_expires_at <= now()) RETURNING id`,
          [threadId, actorId],
        );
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
        return new Response(null, { status: 204 });
      }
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
        const changed = await database.$client.unsafe<ThreadMetaRow[]>(
          `UPDATE chisabot_local_threads SET name = $3, archived = $4, updated_at = now()
           WHERE id = $1 AND owner_user_id = $2 RETURNING ${THREAD_META_COLUMNS}`,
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
        if (!changed[0])
          throw new LocalConversationError("Thread not found", 404);
        return Response.json({ thread: record(changed[0]) });
      }
      /*
       * Track B：客户端看门狗 / 停止在「run 无内存条目但库里仍锁着」时调用。
       * 会 stop 进行中的本进程回合，并释放孤儿锁，避免频道永久 busy。
       */
      if (operation === "unlock" && request.method === "POST") {
        const target = await resolveStopTarget(request, commands, actorId, threadId);
        if (!target.ok)
          throw new LocalConversationError(target.error, target.status);
        // runner.stop already handles orphaned leases. A second unlock could release the next run.
        const stopped = await runner.stop({ threadId, runId: target.runId });
        const released = stopped;
        console.info(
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
      throw new LocalConversationError(
        "Local thread operation is unsupported",
        405,
      );
    } catch (error) {
      if (error instanceof LocalConversationError)
        return Response.json(
          { error: error.message },
          { status: error.status },
        );
      if (error instanceof SyntaxError || error instanceof URIError)
        return Response.json(
          { error: "Invalid thread request" },
          { status: 400 },
        );
      throw error;
    }
  };
  const control: LocalRunControl = {
    isActive: (threadId) => runner.isActive(threadId),
    activeRunId: (threadId) => runner.activeRunId(threadId),
    observe: (threadId, listener) => runner.observe(threadId, listener),
    stop: (request) => runner.stop(request),
    steerActive: (threadId, message) => runner.steerActive(threadId, message),
    notifyWorkerWaiting: (parentThreadId, info) =>
      runner.notifyWorkerWaiting(parentThreadId, info),
  };
  return {
    commands,
    capacity: createExecutionCapacity(database),
    client,
    runner,
    control,
    inbox,
    leases: {
      acquire: (identity) => client.acquireThreadLease(identity),
      renew: (identity) => client.renewThreadLease(identity),
      release: (identity) => client.releaseThreadLease(identity),
    },
    setWorkers: (routes) => {
      workers = routes;
    },
    setTriageClassifier: (classifier) => {
      triageClassifier = classifier;
    },
    setRunCommittedListener: (
      listener: ((event: { threadId: string; runId: string }) => void) | undefined,
    ) => {
      runner.setRunCommittedListener(listener);
    },
    handle,
  };
}

/** Pure read-only lookup of the owning agent for a local conversation thread. */
export async function getLocalThreadAgentId(
  database: Database,
  threadId: string,
): Promise<string | null> {
  const rows = await database.$client.unsafe<{ agent_id: string }[]>(
    "SELECT agent_id FROM chisabot_local_threads WHERE id = $1",
    [threadId],
  );
  return rows[0]?.agent_id ?? null;
}

import type { Message } from "@ag-ui/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BotCorePill } from "@/components/agents/bot-core-pill";
import { ContextMeter } from "@/components/agents/context-meter";
import { ModelPicker } from "@/components/agents/model-picker";
import { PendingQuestion } from "@/components/approvals/pending-question";
import {
  toMessageContent,
  uploadedAttachment,
} from "@/components/channels/attachment-parts";
import { ChannelAvatar } from "@/components/channels/avatar";
import type { DirectDeliveryState } from "@/components/channels/chat-transcript";
import {
  type CommandOption,
  type ComposerDraft,
  toAgentOptions,
} from "@/components/channels/composer";
import { requestComposerExpand } from "@/components/channels/composer/composer";
import { ConversationView } from "@/components/channels/conversation-view";
import { ToolOutcomeNotice } from "@/components/channels/tool-outcome-notice";
import {
  seedMessage,
  takeFirstMessage,
  transcriptMessages,
} from "@/components/channels/transcript-messages";
import { PermissionChip } from "@/components/chat/permission-chip";
import { HandoffResumeNotice } from "@/components/computer/handoff-resume-notice";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { lazyDialog } from "@/components/ui/lazy-dialog";
import { toast } from "@/components/ui/toast";
import { VoiceCallTriggerButton } from "@/components/voice/voice-call-trigger";
import { useExternalConnection, useTimeout, useWindowEvent } from "@/hooks";
import { useReportBusy } from "@/lib/activity";
import {
  type BotCoreAdmissionHandle,
  beginBotCoreAdmission,
  takeSeedBotCoreAdmission,
  useBotCoreSaving,
  waitForBotCoreSave,
} from "@/lib/agent-core/core-admission";
import {
  activityOf,
  deriveBotLiveTelemetry,
  publishBotActivity,
  publishBotTelemetry,
  recordCompletedBotTelemetry,
  registerBotRetryHandler,
  registerBotStopHandler,
} from "@/lib/agents/bot-activity";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { type ApprovalInboxData, dismissPersonQuestion } from "@/lib/approvals";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import {
  isDraftChannel,
  settleDraftChannel,
} from "@/lib/channels/draft-channel";
import {
  recordChannelActivityMutationOptions,
  setChannelBusy,
} from "@/lib/channels/mutations";
import {
  type AgentChannel,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import type { Attachment } from "@/lib/chat/attachment-state";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import {
  composerTargetPath,
  currentChatTargetPath,
  dispatchComposerPrefill,
} from "@/lib/chat/quote-event";
import { noteSendWhileBusy } from "@/lib/chat/send-scroll";
import {
  conversationClient,
  isConversationProgressEvent,
  useConversationSession,
} from "@/lib/chat/session-client";
import { sendLanded } from "@/lib/chat/ui-memory";
import { objectConnectionKey } from "@/lib/connection-key";
import { bindAgentBot, useActiveBot } from "@/lib/conversations/active-bot";
import { DURATION_MS, usePresenceMount } from "@/lib/motion";
import { splitChatOrigin } from "../../../../shared/chat-origin";

function interruptWaitingKind(
  metadata: Record<string, unknown> | undefined,
): unknown {
  const waiting = metadata?.chisabotWaiting;
  return waiting && typeof waiting === "object"
    ? (waiting as { kind?: unknown }).kind
    : undefined;
}

import { REVEAL_MESSAGE_EVENT } from "@/lib/chat/virtual-transcript";
import { tryClient } from "@/lib/client";
import { usePromptTemplateCommands } from "@/lib/composer/prompt-template-commands";
import type { ThreadActivity } from "@/lib/conversations/bot-thread";
import { readSync } from "@/lib/conversations/bot-thread";
import { reportChatRunning } from "@/lib/conversations/computer-activity";
import { syncComputerMessages } from "@/lib/conversations/computer-tools";
import {
  CONNECTION_LOST_REASON,
  decideSendWatchdogAction,
  forceUnlockThread,
  isConnectionDrop,
  raceSendWatchdog,
  reportBudgetEvent,
  SEND_REPLY_WATCHDOG_MS,
  SEND_UNREACHABLE_REASON,
  SEND_WATCHDOG_MS,
  SendDeliveryUnknownError,
  sendReachedServer,
  settleDroppedTurn,
  storedTurnAnswered,
} from "@/lib/conversations/connection-drop";
import {
  ConversationProvider,
  replyAfterToolCall,
} from "@/lib/conversations/conversation";
import { reportFrontendResultsFinished } from "@/lib/conversations/frontend-tool-activity";
import {
  hideHeldSupplements,
  useStopRequest,
} from "@/lib/conversations/held-supplements";
import { afterMs, joinWithin } from "@/lib/conversations/join-thread";
import {
  contentText,
  isEditableUserText,
  lastUserIndex,
  MessageActionsContext,
  selectBranch as selectThreadBranch,
  type TruncateMode,
  truncateConversation,
  withEditedText,
} from "@/lib/conversations/regenerate";
import { repairUnansweredToolCalls } from "@/lib/conversations/repair-history";
import {
  isAbortFailure,
  pausedForApproval,
  stoppedReason,
  unfinishedTurnReason,
} from "@/lib/conversations/stopped-turn";
import {
  useThreadActivity,
  withStoredTail,
} from "@/lib/conversations/thread-activity";
import {
  consumePrefetchedInboxState,
  type QueuedMessage as InboxQueuedMessage,
  type InboxTriagePayload,
  inboxLive,
  inboxState,
  normalizeInboxTriage,
  type QueueMessageResponse,
  queuedFor,
  queueMessage,
  type RestoredInboxTriage,
  restoreQueue,
  sendPausedMessage,
  useQueuedMessages,
  useRestoredInboxTriage,
  withdrawMessageDetailed,
} from "@/lib/conversations/thread-inbox";
import {
  consumePrefetchedThreadMessages,
  HISTORY_PAGE_MESSAGES,
  HISTORY_RETRY_DELAYS_MS,
  INITIAL_TAIL_MESSAGES,
  readAroundThreadMessages,
  readEarlierThreadMessages,
  readThreadMessages,
  type StoredThread,
  THREAD_MESSAGES_RETRY_DEADLINE_MS,
} from "@/lib/conversations/thread-messages";
import {
  cachedTranscript,
  rememberTranscript,
} from "@/lib/conversations/transcript-cache";
import {
  useFallbackTurns,
  useLastSentAt,
  useStoppedTurnIds,
} from "@/lib/conversations/turn-compaction";
import {
  messagesStructurallyEqual,
  useConversationSync,
} from "@/lib/conversations/use-conversation-sync";
import { useThreadInbox } from "@/lib/conversations/use-thread-inbox";
import {
  ACTIVE_WORKER,
  useThreadWorkers,
  useWorkerAction,
  type WorkerView,
  workerKeys,
} from "@/lib/conversations/workers";
import { useKeptVisibility } from "@/lib/kept-visible";
import { useModelSelectionSaving } from "@/lib/model-selection/hooks";
import { assertModelSelectionNotSaving } from "@/lib/model-selection/mutations";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
} from "@/lib/model-selection/queries";
import { newId } from "@/lib/new-id";
import { panelAuthoringForwardedProps, panelKeys } from "@/lib/panels/api";
import { useSkillCommands } from "@/lib/plugins/skill-commands";
import { queryClient } from "@/query-client";
import type {
  MidTurnTriageInfo,
  ParallelTaskSummary,
  TriageOverrideAction,
} from "../../../../shared/interaction-protocol";
import {
  type MessageBranchInfo,
  readMessageBranch,
  sameMessageBranch,
  withMessageBranch,
  withoutMessageBranch,
} from "../../../../shared/message-branch";
import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../../../shared/message-timestamp";
import { modelMissingFromCatalog } from "../../../../shared/model-selection";

const VoiceCallSheet = lazyDialog(() =>
  import("@/components/voice/voice-call-sheet").then((m) => m.VoiceCallSheet),
);

/**
 * How long a stalled thread join is worth waiting for before it is ended.
 *
 * Ended, not outrun. See `lib/conversations/join-thread.ts` for what a connect left in flight does to the
 * next message sent.
 */
const JOIN_DEADLINE_MS = 1500;

/**
 * Backstop for a message typed before the runtime agent exists; it must not be discarded.
 */
const SEND_WITHOUT_RUNTIME_AFTER_MS = 1500;

type ChannelActivitySignature = {
  agentId: string;
  at: string;
  text: string;
};

function sameActivity(
  left: ChannelActivitySignature | null,
  right: ChannelActivitySignature | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.agentId === right.agentId &&
    left.at === right.at &&
    left.text === right.text
  );
}

/** Failed frontend handlers do not request a continuation. */
async function persistFailedFrontendResults(
  threadId: string,
  messages: readonly Message[],
) {
  // Only the last wire segment can still own a relay. Older errors are ordinary history.
  let callAt = -1;
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at];
    if (message?.role === "assistant") {
      if (!message.toolCalls?.length) return;
      callAt = at;
      break;
    }
    if (message?.role === "user") return;
  }
  if (callAt < 0) return false;
  const results = messages
    .slice(callAt + 1)
    .filter((message) => message.role === "tool");
  if (
    !results.some(
      (message) =>
        typeof message.content === "string" &&
        message.content.startsWith("Error:"),
    )
  )
    return;
  await reportFrontendResultsFinished(threadId, results);
  return true;
}

/** 恢复中、手里还什么都没有时画的（骨架）。模块级，免得每次渲染一个新数组。 */
const EMPTY_MESSAGES: readonly Message[] = [];

export const HISTORY_UNAVAILABLE_NOTICE = "较早的消息暂时无法加载。";

export function channelHistoryNotice({
  restoring,
  messageCount,
  lastMessageAt,
  historyAvailability,
  historyReadFailed = false,
  unreadable,
}: {
  restoring: boolean;
  messageCount: number;
  lastMessageAt: string | null;
  historyAvailability: "ready" | "unavailable";
  historyReadFailed?: boolean;
  unreadable: number;
}): string | null {
  if (restoring) return null;

  /*
   * 只在「什么都没恢复出来」时才说。读取失败但会话里已经有消息（网关快照、刚发出的消息、后台重试
   * 成功的部分）时，多一句「无法加载」只会让人以为丢了东西；后台还会继续重试。
   */
  if (
    historyAvailability === "unavailable" &&
    messageCount === 0 &&
    (historyReadFailed || lastMessageAt !== null)
  ) {
    return HISTORY_UNAVAILABLE_NOTICE;
  }

  if (unreadable > 0) {
    return unreadable === 1
      ? "有一条较早的消息无法读取，未显示。会话其余部分完整。"
      : `${unreadable} 条较早的消息无法读取，未显示。会话其余部分完整。`;
  }

  return null;
}

/** 一条消息里的文字（多段内容只取文字段）。 */
function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .flatMap((part) =>
      part &&
      typeof part === "object" &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

/** 左栏「最后一句」（可能被截短、空白被压过）是不是已经在这段对话里了：比较最后几条机器人消息的开头。 */
function saysActivity(messages: readonly Message[], text: string): boolean {
  const squash = (value: string) => value.replace(/\s+/g, " ").trim();
  const head = squash(text)
    .replace(/[….]+$/, "")
    .slice(0, 24);
  if (!head) return false;
  let seen = 0;
  for (let index = messages.length - 1; index >= 0 && seen < 3; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    seen += 1;
    if (squash(messageText(message)).startsWith(head)) return true;
  }
  return false;
}

/**
 * Insert missing durable messages before their next shared ID, keeping local content and order.
 * A shorter read can still contain missing turns after unreadable rows are filtered out. Without a
 * following shared anchor, append the missing tail: the store cannot place it among local-only rows.
 * Return the original array when nothing was added so refreshes can wait for the store to catch up.
 */
export function mergeStoredMessages(
  local: Message[],
  stored: Message[],
): Message[] {
  const localById = new Map(local.map((message) => [message.id, message]));
  const seenStored = new Set<string>();
  const before = new Map<string, Message[]>();
  const syncedCreatedAt = new Map<string, string>();
  const syncedBranches = new Map<string, MessageBranchInfo | undefined>();
  let pending: Message[] = [];
  for (const message of stored) {
    if (seenStored.has(message.id)) continue;
    seenStored.add(message.id);
    const existing = localById.get(message.id);
    if (existing) {
      const storedCreatedAt = readMessageCreatedAt(message);
      if (
        storedCreatedAt &&
        storedCreatedAt !== readMessageCreatedAt(existing)
      ) {
        syncedCreatedAt.set(message.id, storedCreatedAt);
      }
      const storedBranch = readMessageBranch(message);
      if (!sameMessageBranch(readMessageBranch(existing), storedBranch)) {
        syncedBranches.set(message.id, storedBranch);
      }
      if (pending.length > 0) before.set(message.id, pending);
      pending = [];
    } else {
      pending.push(message);
    }
  }
  if (
    before.size === 0 &&
    pending.length === 0 &&
    syncedCreatedAt.size === 0 &&
    syncedBranches.size === 0
  ) {
    return local;
  }
  return [
    ...local.flatMap((message) => {
      const stamped = syncedCreatedAt.get(message.id);
      let current = stamped
        ? withMessageCreatedAt(message, stamped)
        : message;
      if (syncedBranches.has(message.id)) {
        const branch = syncedBranches.get(message.id);
        current = branch
          ? withMessageBranch(current, branch)
          : withoutMessageBranch(current);
      }
      const prefix = before.get(message.id);
      return prefix ? [...prefix, current] : [current];
    }),
    ...pending,
  ];
}

/**
 * Prepend one contiguous older page. The server cursor already places it before the loaded
 * window, so unlike `mergeStoredMessages` an absence of overlap is the normal case rather than a
 * reason to append. Rows already present (a cached transcript or an overlapping retry) are filtered.
 */
function prependStoredMessages(local: Message[], older: Message[]): Message[] {
  if (older.length === 0) return local;
  const localIds = new Set(local.map((message) => message.id));
  const prepend = older.filter((message) => !localIds.has(message.id));
  return prepend.length === 0 ? local : [...prepend, ...local];
}

/**
 * Merge an anchor-window slice fetched via `?aroundMessageId=` into the loaded transcript while
 * preserving exact chronological order across multiple non-contiguous jumps and keeping the live tail.
 */
export function mergeWindowedMessages(
  local: Message[],
  windowMessages: Message[],
  windowStart: number | undefined,
  orderMap: Map<string, number>,
): Message[] {
  if (windowMessages.length === 0) return local;
  if (typeof windowStart === "number" && windowStart >= 0) {
    for (let i = 0; i < windowMessages.length; i += 1) {
      const msg = windowMessages[i];
      if (msg) orderMap.set(msg.id, windowStart + i);
    }
  }
  const byId = new Map<string, Message>();
  const insertionRank = new Map<string, number>();
  let rank = 0;
  // Place newly fetched older window first when server indices are unknown.
  for (const msg of windowMessages) {
    if (!byId.has(msg.id)) {
      byId.set(msg.id, msg);
      insertionRank.set(msg.id, rank++);
    }
  }
  let added = false;
  for (const msg of local) {
    if (!byId.has(msg.id)) {
      byId.set(msg.id, msg);
      insertionRank.set(msg.id, rank++);
    } else {
      // Preserve live local instance if already present (e.g. streaming or annotated state).
      byId.set(msg.id, msg);
    }
  }
  const localIdSet = new Set(local.map((m) => m.id));
  for (const msg of windowMessages) {
    if (!localIdSet.has(msg.id)) {
      added = true;
      break;
    }
  }
  if (!added) return local;
  return Array.from(byId.values()).sort((a, b) => {
    const orderA = orderMap.get(a.id);
    const orderB = orderMap.get(b.id);
    if (orderA !== undefined && orderB !== undefined && orderA !== orderB) {
      return orderA - orderB;
    }
    if (orderA !== undefined && orderB === undefined) return -1;
    if (orderA === undefined && orderB !== undefined) return 1;
    return (insertionRank.get(a.id) ?? 0) - (insertionRank.get(b.id) ?? 0);
  });
}

export { toMessageContent };

/** What the roster's "last thing said" reads when a message carried no caption. */
function describeAttachments(attachments: readonly Attachment[]): string {
  if (attachments.length === 1) {
    const { filename } = uploadedAttachment(attachments[0]);
    return filename ? `已发送 ${filename}` : "发送了附件";
  }
  return `已发送 ${attachments.length} 个附件`;
}

/**
 * One channel's conversation with one coworker.
 *
 * The local agent id is channel-scoped so two channels with the same coworker keep separate
 * durable threads.
 */
export function nextIdleInboxCheck(
  wasRunning: boolean | undefined,
  running: boolean,
): { nextRunning: boolean; shouldFetchInbox: boolean } {
  if (running) return { nextRunning: true, shouldFetchInbox: false };
  if (wasRunning === false) {
    return { nextRunning: false, shouldFetchInbox: false };
  }
  return { nextRunning: false, shouldFetchInbox: true };
}

/** 静默 45s 后触发服务端运行活检（借鉴 CopilotKit/OpenBot watchQuietRun）。 */
export const QUIET_RUN_PROBE_MS = 45_000;
/** 连续不可达达到该次数后终结本地挂起流并提示断连。 */
export const QUIET_RUN_UNANSWERED_LIMIT = 3;
/** 单次活检请求超时，防止 fetch 自身无限挂起。 */
const QUIET_RUN_PROBE_TIMEOUT_MS = 15_000;

export type QuietRunProbeAction =
  | { kind: "continue"; nextUnanswered: 0 }
  | { kind: "finished"; nextUnanswered: 0 }
  | { kind: "retry"; nextUnanswered: number }
  | { kind: "unreachable"; nextUnanswered: number };

/** 静默 45s 服务端活检响应决策（纯函数，便于回归单测）。 */
export function decideQuietRunProbeAction(
  probeResult: boolean | null | "unsupported",
  unansweredCount: number,
  limit = QUIET_RUN_UNANSWERED_LIMIT,
): QuietRunProbeAction {
  if (probeResult === true) {
    return { kind: "continue", nextUnanswered: 0 };
  }
  if (probeResult === false) {
    return { kind: "finished", nextUnanswered: 0 };
  }
  const nextUnanswered = unansweredCount + 1;
  if (nextUnanswered >= limit) {
    return { kind: "unreachable", nextUnanswered };
  }
  return { kind: "retry", nextUnanswered };
}

export type IdleInboxEpochState = {
  wasRunning: boolean | undefined;
  epoch: number;
};

/**
 * 仅按 running -> idle 边沿与首次挂载对齐收件箱，并用单调 `epoch` 防止乱序返回的旧请求
 * 把 `threadLive` 永久锁死在 `true`；在 `running === false` 稳态下始终收敛为 `false`。
 */
export function applyIdleInboxTick(
  state: IdleInboxEpochState,
  running: boolean,
  onLive: (live: boolean) => void,
  fetchInbox: (epoch: number) => void,
): IdleInboxEpochState {
  const step = nextIdleInboxCheck(state.wasRunning, running);
  const nextEpoch = state.epoch + 1;
  if (running) {
    onLive(true);
    return { wasRunning: step.nextRunning, epoch: nextEpoch };
  }
  if (step.shouldFetchInbox) {
    fetchInbox(nextEpoch);
  } else {
    // 稳态 running: false 直接收敛 threadLive，防止乱序响应遗留卡死。
    onLive(false);
  }
  return { wasRunning: step.nextRunning, epoch: nextEpoch };
}

export function ChannelChat({
  channel,
  runtimeAgentId,
  onOpenSideChat,
  onBusyChange,
}: {
  channel: AgentChannel;
  runtimeAgentId: string;
  onOpenSideChat?: (initialQuestion?: string) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const onOpenSideChatRef = useRef(onOpenSideChat);
  onOpenSideChatRef.current = onOpenSideChat;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const keptVisibility = useKeptVisibility();
  const modelQueryClient = useQueryClient();
  const modelSaving = useModelSelectionSaving(runtimeAgentId);
  const coreSaving = useBotCoreSaving(runtimeAgentId);
  const sendLocked = modelSaving || coreSaving;
  /*
   * 选中的模型还在不在模型列表里（P1，2026-10-20）。space-bunny-free 被下线那天，药丸只是变个颜色，
   * 发出去必然 410、失败卡还说不出原因。现在发送前直接挡下来并说清楚，别浪费一轮。
   * catalog 读不到时不挡（宁可发一次，也不要在网关抽风时把整个输入框锁死）。
   */
  const modelState = useQuery(agentModelQueryOptions(runtimeAgentId));
  const modelCatalog = useQuery(modelCatalogQueryOptions());
  const modelMissing = modelMissingFromCatalog(
    modelState.data,
    modelCatalog.data,
  );
  const modelMissingRef = useRef(modelMissing);
  modelMissingRef.current = modelMissing;
  // Mentions are scoped to the channel's permitted agents.
  const { data: agentProfiles } = useQuery(agentListQueryOptions());
  const draftProfile = agentProfiles?.find(
    (profile) => profile.id === channel.agentIds[0],
  );
  const channelAgentId = `channel:${channel.id}`;
  const { agent, isReady, connectionStatus } = useConversationSession({
    agentId: channelAgentId,
    runtimeAgentId,
    threadId: channel.threadId,
  });

  // 这段对话的工具调用操作这个机器人的计算机，不管用户此刻在看哪段对话（§101）。
  bindAgentBot(agent, runtimeAgentId);

  /**
   * First-message seed from the compose screen. It is taken once per mount and retained until the
   * agent has its own messages because joining a fresh thread can temporarily empty the agent.
   */
  const [seed] = useState<Message | null>(() => {
    const pending = takeFirstMessage(channel.id);
    return pending ? seedMessage(pending, newId()) : null;
  });

  /*
   * 打开时先画什么（DESIGN.md §83）：恢复（接入 + 读存储）完成之前，不把接入回放一段段长出来的样子画出来
   * （那会让滚动容器把每一段当成「刚发的一轮」对齐到顶上，停在半截历史）。先画这台设备上次看到的样子
   * （`transcript-cache`），没有就等存储读到——存储读和接入同时开始，谁也不等谁——再没有就是骨架。
   */
  /**
   * 新话题页上加附件时刚建的草稿对话（A1，`draft-channel.ts`）：它是空的，不用等历史——和带着第一条消息
   * 过来的一样，第一帧就是能写的空对话（不画骨架，跳过来时不闪）。
   */
  const [freshDraft] = useState(() => isDraftChannel(channel.id));
  const [cached] = useState(() =>
    seed === null && !freshDraft ? cachedTranscript(channel.threadId) : null,
  );
  const [early, setEarly] = useState<readonly Message[] | null>(null);
  /**
   * 服务端说这一段还在跑（inbox running，QA #519 P2-2；用户停止 / 停滞后的 paused 不算，见 inboxLive）。和读历史同时发起，好让 transcript
   * 在接入结束、`busy` 变 true 之前就能按进行中画，而不是先挂「没有回答」。
   */
  const [threadLive, setThreadLive] = useState(false);
  /** 单调版本号：防止挂载期 earlyInbox 与后续 /sync 边沿请求乱序覆盖最新状态。 */
  const threadLiveEpochRef = useRef(0);
  const earlyRead = useRef<Promise<StoredThread> | null | undefined>(undefined);
  if (earlyRead.current === undefined) {
    earlyRead.current =
      seed === null && !freshDraft
        ? (consumePrefetchedThreadMessages(channel.threadId, runtimeAgentId, {
            tail: INITIAL_TAIL_MESSAGES,
          }) ??
          readThreadMessages(channel.threadId, runtimeAgentId, {
            tail: INITIAL_TAIL_MESSAGES,
          }))
        : null;
  }
  const earlyInbox = useRef<
    Promise<{ running: boolean; paused?: boolean } | null> | null | undefined
  >(undefined);
  if (earlyInbox.current === undefined) {
    earlyInbox.current =
      seed === null && !freshDraft
        ? (
            consumePrefetchedInboxState(channel.threadId) ??
            inboxState(channel.threadId)
          ).catch(() => null)
        : null;
  }
  /** 打开时那次读存储读到了：接入之后不用为「最后一句是机器人说的」再读一遍。 */
  const mountReadOk = useRef(false);
  useExternalConnection(true, (_key, signal) => {
    const read = earlyRead.current;
    if (!read) return;
    void read.then((stored) => {
      if (
        !signal.aborted &&
        stored.availability === "ready" &&
        stored.messages.length > 0 &&
        !(
          cached !== null &&
          cached.length === stored.messages.length &&
          cached.at(-1)?.id === stored.messages.at(-1)?.id &&
          cached.at(-1)?.content === stored.messages.at(-1)?.content
        )
      )
        setEarly(stored.messages);
    });
  });

  // 打开时就问收件箱这一段还在不在跑 / 等审批（和读历史同时发起，上面 earlyInbox）。
  useExternalConnection(channel.threadId || "__thread__", (_key, signal) => {
    const epoch = ++threadLiveEpochRef.current;
    setThreadLive(false);
    const pending = earlyInbox.current;
    const apply = (state: { running: boolean; paused?: boolean } | null) => {
      if (!signal.aborted && epoch === threadLiveEpochRef.current) {
        if (pending && earlyInbox.current === pending) {
          earlyInbox.current = null;
        }
        setThreadLive(inboxLive(state));
      }
    };
    if (pending) void pending.then(apply);
    else
      void inboxState(channel.threadId)
        .then(apply)
        .catch(() => apply(null));
  });

  /** Cleared by the send-on-mount effect without restarting it. */
  const seedRef = useRef(seed);
  seedRef.current = seed;
  /**
   * 第一句话还在路上：从第一帧起就算「在回答」，「思考中」跟着发送立刻出来。不然第一帧不忙，
   * 记录里把带着这句话的列表当成「已经答完」的样子，要等 `say` 把消息放进 agent、列表变了才画（§68.4）。
   */
  const [seedSending, setSeedSending] = useState(seed !== null);

  /** Promise gate for ordering the first message after the thread join when possible. */
  const joinGateSettledRef = useRef(false);
  const openJoinGate = useRef<() => void>(() => {});
  const joinGate = useRef<Promise<void> | null>(null);
  if (joinGate.current === null) {
    joinGate.current = new Promise<void>((resolve) => {
      openJoinGate.current = () => {
        joinGateSettledRef.current = true;
        resolve();
      };
    });
  }
  const joinGatePromise = joinGate.current;

  /**
   * 本机点了发送、整轮还没从 `say` 出来。比 `agent.isRunning` 早：joinGate / panelAuthoring 空档里
   * sync 不得再开 connect（否则会和即将发出的 `/run` 抢 agent，超大回放时主线程卡住）。
   */
  const sendInFlightRef = useRef(false);

  /** Promise gate so messages typed before runtime readiness wait instead of being discarded. */
  const openReadyGate = useRef<() => void>(() => {});
  const readyGate = useRef<Promise<void> | null>(null);
  if (readyGate.current === null) {
    readyGate.current = new Promise<void>((resolve) => {
      openReadyGate.current = resolve;
    });
  }
  const readyGatePromise = readyGate.current;
  const isReadyRef = useRef(isReady);
  isReadyRef.current = isReady;

  /*
   * THE AGENT IS READ WHEN IT IS USED, NEVER CAPTURED BEFORE A WAIT. `useAgent` hands back a
   * provisional agent until the proxied one is registered, and a different object afterwards. The
   * stale one still runs and still reaches the thread, so the answer is stored and shows up on the
   * next reload while the rendered agent sits empty. `say` waits, so it spans that swap.
   */
  const agentRef = useRef(agent);
  agentRef.current = agent;

  /**
   * History has been asked for and has not arrived. True for a channel opened from the roster, where
   * an empty transcript is also a real answer; false for one started from the compose screen, which
   * already has the message that started it.
   */
  const [restoring, setRestoring] = useState(seed === null && !freshDraft);
  /**
   * How many stored turns this app could not read.
   *
   * Held rather than derived, because the transcript is the running agent's once history is handed
   * over: `agent.messages` is what was restored, and what was dropped on the way in is not
   * recoverable from it.
   */
  const [unreadable, setUnreadable] = useState(0);
  const [historyAvailability, setHistoryAvailability] = useState<
    "ready" | "unavailable"
  >("ready");
  const [historyReadFailed, setHistoryReadFailed] = useState(false);
  // Mount reads and Bot refreshes share one ordering: only the newest read owns the notice.
  const historyReadVersion = useRef(0);
  /** 首次读取失败后正在后台重试：这期间不提示，空会话继续显示骨架。 */
  const [retryingHistory, setRetryingHistory] = useState(false);
  /** 已加载窗口之前是否还有服务器历史，以及继续向上翻页用的服务端游标。 */
  const [hasEarlierHistory, setHasEarlierHistory] = useState(false);
  const [earlierHistoryLoading, setEarlierHistoryLoading] = useState(false);
  const [earlierHistoryFailed, setEarlierHistoryFailed] = useState(false);
  const olderHistoryCursorRef = useRef<string | null>(null);
  const earlierHistoryInFlightRef = useRef(false);
  const historyPaginationGeneration = useRef(0);
  /** 记录已加载消息的服务器下标，保证跨锚点多次跳转合并后仍严格保持时间序。 */
  const messageOrderRef = useRef<Map<string, number>>(new Map());
  const windowLoadInFlightRef = useRef<Map<string, Promise<boolean>>>(new Map());
  useExternalConnection(channel.threadId || "__thread__", () => {
    const generation = ++historyPaginationGeneration.current;
    messageOrderRef.current.clear();
    windowLoadInFlightRef.current.clear();
    return () => {
      if (historyPaginationGeneration.current === generation)
        historyPaginationGeneration.current += 1;
    };
  });
  const noteHistoryWindow = useCallback((stored: StoredThread) => {
    const cursor = stored.partial ? stored.olderCursor : undefined;
    olderHistoryCursorRef.current = cursor ?? null;
    setHasEarlierHistory(Boolean(stored.partial && cursor));
    setEarlierHistoryFailed(false);
    if (typeof stored.total === "number" && stored.messages.length > 0) {
      const start = Math.max(0, stored.total - stored.messages.length);
      for (let i = 0; i < stored.messages.length; i += 1) {
        const msg = stored.messages[i];
        if (msg) messageOrderRef.current.set(msg.id, start + i);
      }
    }
  }, []);
  const loadMessageWindow = useCallback(
    async (messageId: string): Promise<boolean> => {
      const trimmedId = messageId.trim();
      if (!trimmedId) return false;
      const current = agentRef.current;
      if (current.messages.some((msg) => msg.id === trimmedId)) {
        return true;
      }
      const existing = windowLoadInFlightRef.current.get(trimmedId);
      if (existing) return existing;
      const generation = historyPaginationGeneration.current;
      const promise = readAroundThreadMessages(
        channel.threadId,
        runtimeAgentId,
        trimmedId,
        {
          limit: HISTORY_PAGE_MESSAGES,
          deadlineMs: THREAD_MESSAGES_RETRY_DEADLINE_MS,
        },
      )
        .then((page) => {
          if (historyPaginationGeneration.current !== generation) return false;
          if (page.availability === "unavailable" || page.messages.length === 0) {
            return false;
          }
          const latest = agentRef.current;
          const merged = mergeWindowedMessages(
            latest.messages,
            page.messages,
            page.start,
            messageOrderRef.current,
          );
          if (merged !== latest.messages) latest.setMessages(merged);
          if (page.unreadable > 0) {
            setUnreadable((count) => count + page.unreadable);
          }
          return merged.some((msg) => msg.id === trimmedId);
        })
        .catch(() => false)
        .finally(() => {
          if (windowLoadInFlightRef.current.get(trimmedId) === promise) {
            windowLoadInFlightRef.current.delete(trimmedId);
          }
        });
      windowLoadInFlightRef.current.set(trimmedId, promise);
      return promise;
    },
    [channel.threadId, runtimeAgentId],
  );
  useWindowEvent(REVEAL_MESSAGE_EVENT, (event) => {
    const detail = (
      event as CustomEvent<{ messageId?: string; channelId?: string }>
    ).detail;
    const messageId = detail?.messageId;
    if (!messageId) return;
    if (detail?.channelId && detail.channelId !== channel.id) return;
    if (agentRef.current.messages.some((msg) => msg.id === messageId)) return;
    void loadMessageWindow(messageId);
  });
  const loadEarlierHistory = useCallback(() => {
    const cursor = olderHistoryCursorRef.current;
    if (!cursor || earlierHistoryInFlightRef.current) return;
    earlierHistoryInFlightRef.current = true;
    const generation = historyPaginationGeneration.current;
    setEarlierHistoryLoading(true);
    setEarlierHistoryFailed(false);
    void readEarlierThreadMessages(channel.threadId, runtimeAgentId, cursor, {
      limit: HISTORY_PAGE_MESSAGES,
      deadlineMs: THREAD_MESSAGES_RETRY_DEADLINE_MS,
    })
      .then((page) => {
        if (historyPaginationGeneration.current !== generation) return;
        if (page.availability === "unavailable") {
          setEarlierHistoryFailed(true);
          return;
        }
        const current = agentRef.current;
        const merged = prependStoredMessages(current.messages, page.messages);
        if (merged !== current.messages) current.setMessages(merged);
        if (page.unreadable > 0)
          setUnreadable((count) => count + page.unreadable);
        olderHistoryCursorRef.current = page.olderCursor ?? null;
        setHasEarlierHistory(Boolean(page.hasMore && page.olderCursor));
      })
      .catch(() => {
        if (historyPaginationGeneration.current === generation)
          setEarlierHistoryFailed(true);
      })
      .finally(() => {
        earlierHistoryInFlightRef.current = false;
        if (historyPaginationGeneration.current === generation)
          setEarlierHistoryLoading(false);
      });
  }, [channel.threadId, runtimeAgentId]);
  /**
   * 再读一次历史，读到就并进当前对话。后台重试和「重试」按钮共用。返回是否读到。
   * 与刷新共用 historyReadVersion：更新的一次读取开始后，旧的结果直接作废。
   */
  const retryHistoryRead = useCallback(async (): Promise<boolean> => {
    const version = ++historyReadVersion.current;
    const stored = await readThreadMessages(channel.threadId, runtimeAgentId, {
      tail: INITIAL_TAIL_MESSAGES,
      deadlineMs: THREAD_MESSAGES_RETRY_DEADLINE_MS,
    });
    if (version !== historyReadVersion.current) return false;
    if (stored.availability === "unavailable") return false;
    const current = agentRef.current;
    const messages = mergeStoredMessages(current.messages, stored.messages);
    if (messages !== current.messages) current.setMessages(messages);
    setUnreadable(stored.unreadable);
    setHistoryAvailability("ready");
    setHistoryReadFailed(false);
    noteHistoryWindow(stored);
    return true;
  }, [channel.threadId, runtimeAgentId, noteHistoryWindow]);
  useExternalConnection(isReady, () => {
    openReadyGate.current();
  });

  /**
   * 从新建页带着第一句话进来的对话（`seed`）：线程刚由 POST /api/channels 建好，服务器上什么都没有，
   * 接入回放和读历史都只会拿回空的，却要排在第一条消息前面（实测约 0.8 秒）。这一次挂载就跳过，直接放行。
   * 只管挂载后的第一次；之后 agent 换了等原因重跑这段，照常接入、读存储。
   */
  const freshThread = useRef(seed !== null);

  // Join the gateway socket, restore durable history, then release the first-message gate.
  useExternalConnection(
    isReady
      ? `${objectConnectionKey(conversationClient)}\0${objectConnectionKey(agent)}\0${channel.threadId}\0${runtimeAgentId}\0${objectConnectionKey(retryHistoryRead)}`
      : false,
    () => {
      let current = true;
      const version = ++historyReadVersion.current;
      if (freshThread.current) {
        freshThread.current = false;
        setRestoring(false);
        setJoined(true);
        openJoinGate.current();
        return () => {
          current = false;
        };
      }

      void (async () => {
        try {
          // Bounded, and finished when it returns; `join-thread.ts` has why that matters.
          agent.setConnectSnapshotLimit?.(INITIAL_TAIL_MESSAGES);
          await joinWithin({
            connect: conversationClient.connectAgent({ agent }),
            deadline: afterMs(JOIN_DEADLINE_MS),
            detach: () => agent.detachActiveRun(),
          });
        } catch {
          /*
           * A join that throws is a join that is over. It must not take the gate with it: everything
           * typed afterwards waits on that gate, so a throw here would silence the conversation
           * rather than degrade it. History is restored below either way.
           */
        }

        try {
          // 打开时已经开始读了（和接入同时）；只用一次，待当前生效挂载真正读取完毕后再清空，兼容 StrictMode 双挂载不丢预取。
          const pendingRead = earlyRead.current;
          const stored = await (pendingRead ??
            readThreadMessages(channel.threadId, runtimeAgentId, {
              tail: INITIAL_TAIL_MESSAGES,
            }));
          if (pendingRead && current && earlyRead.current === pendingRead) {
            earlyRead.current = null;
          }
          const isCurrent = current && version === historyReadVersion.current;
          if (isCurrent) mountReadOk.current = stored.availability === "ready";
          if (isCurrent) {
            // The gateway snapshot can lag the store. Keep its valid local rows even when the
            // corresponding stored row is unreadable, while restoring other readable additions.
            const messages = mergeStoredMessages(
              agent.messages,
              stored.messages,
            );
            if (messages !== agent.messages) agent.setMessages(messages);
          }
          /*
           * Said on screen rather than only counted. A turn the history store holds and this app cannot
           * parse is left out of the transcript, and a record people read back must not have a hole in
           * it that nothing accounts for. Set even when nothing was restored: a thread whose every turn
           * is unreadable is exactly the case where silence would read as "this conversation is empty".
           */
          if (isCurrent) {
            setUnreadable(stored.unreadable);
            setHistoryAvailability(stored.availability);
            // A gateway snapshot may be partial; neither it nor a later send proves this read succeeded.
            setHistoryReadFailed(stored.availability === "unavailable");
            if (stored.availability === "ready") {
              noteHistoryWindow(stored);
            } else if (stored.availability === "unavailable") {
              /*
               * 不挡输入：下面的 finally 照常放行第一条消息，重试在后台进行。全部失败后才轮到
               * channelHistoryNotice 判断要不要提示（只在什么都没恢复出来时）。
               */
              setRetryingHistory(true);
              void (async () => {
                try {
                  for (const delayMs of HISTORY_RETRY_DELAYS_MS) {
                    await new Promise((resolve) =>
                      setTimeout(resolve, delayMs),
                    );
                    if (!current) return;
                    if (await retryHistoryRead()) return;
                  }
                } finally {
                  if (current) setRetryingHistory(false);
                }
              })();
            }
          }
        } finally {
          // Cleared on failure too: placeholders over an empty transcript promise messages that are
          // never coming.
          if (current) setRestoring(false);
          // 接入结束（不管成败）：从这里起 `agent.isRunning` 说的是「服务器真在写」，不再是 connect（见 `joining`）。
          if (current) setJoined(true);
          // Release even on join/restore failure; the gate orders messages, not withholds them.
          openJoinGate.current();
        }
      })();

      return () => {
        current = false;
      };
    },
  );

  /*
   * 刷新 / 切后台 / 换设备后接着看正在写的回答，别的设备发的消息几秒内出现（DESIGN.md §64，CB-041 / CB-043）。
   *
   * 和 `/bot` 同一套（§42 `useConversationSync`），变化戳由 `useThreadActivity` 每 2 秒问服务器。打开时的接入
   * 只等 JOIN_DEADLINE_MS 就截断（不能挡住第一条消息），截断时服务器可能还在写：接入结束后马上问一次，
   * 服务器说在回答就重新接上、接着实时往下写（`liveTail`：手里那半截回答按回放重建，不当作已有）。
   * 接入结束前收到的戳不处理，免得两个接入同时进行。回答在服务器上写完时再读一次存下的对话，
   * 补上这台没收到的、把截断的半截换成完整的。
   */
  const activity = useThreadActivity(runtimeAgentId, channel.threadId);
  // 变化戳带 running：还在跑就立刻标 live；停了再读一次收件箱。只认 running（inboxLive）：paused 是用户停止 /
  // 出错 / 停滞后留住补充消息，不是进行中；等审批由 transcript 看审批收件箱。
  useExternalConnection(
    `${objectConnectionKey(activity)}\0${channel.threadId}`,
    (_key, signal) => {
      let tickState: IdleInboxEpochState = {
        wasRunning: undefined,
        epoch: threadLiveEpochRef.current,
      };
      const off = activity.onActivity((value) => {
        if (signal.aborted) return;
        tickState = applyIdleInboxTick(
          {
            wasRunning: tickState.wasRunning,
            epoch: threadLiveEpochRef.current,
          },
          value.running,
          setThreadLive,
          (epoch) => {
            void inboxState(channel.threadId)
              .then((state) => {
                if (!signal.aborted && epoch === threadLiveEpochRef.current) {
                  setThreadLive(inboxLive(state));
                }
              })
              .catch(() => {
                if (!signal.aborted && epoch === threadLiveEpochRef.current) {
                  setThreadLive(false);
                }
              });
          },
        );
        threadLiveEpochRef.current = tickState.epoch;
      });
      return () => off();
    },
  );
  const joinedRef = useRef(false);
  useExternalConnection(
    `${objectConnectionKey(joinGatePromise)}\0${objectConnectionKey(activity.kick)}`,
    (_key, signal) => {
      joinedRef.current = false;
      void joinGatePromise.then(() => {
        if (signal.aborted) return;
        joinedRef.current = true;
        activity.kick();
      });
    },
  );
  const onJoinedActivity = useCallback(
    (listener: (value: ThreadActivity) => void) =>
      activity.onActivity((value) => {
        if (joinedRef.current) listener(value);
      }),
    [activity.onActivity],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversationClient 是模块级网关对象，列上只是声明「这个回调靠它」，不变
  const connectChat = useCallback(
    (options: { agent: typeof agent; snapshotAfter?: string[] }) => {
      // 合并式重接只要这台还没有的那一段（服务器从这几条之后开始发），不再每次都拉 400 条。
      options.agent.setConnectSnapshotLimit?.(INITIAL_TAIL_MESSAGES);
      options.agent.setConnectSnapshotAfter?.(options.snapshotAfter);
      return conversationClient.connectAgent({ agent: options.agent });
    },
    [conversationClient],
  );
  /** 「重试 / 重新生成」从截断到 say 接手之间：这段空档里 sync 也不许重接（会和马上要发的那一轮抢 agent）。 */
  const resendingRef = useRef(false);
  const suppressConnectDuringSend = useCallback(
    () => sendInFlightRef.current || resendingRef.current,
    [],
  );
  // 打开时的接入（上面的 joinWithin）结束前不核对顺序：那边已经读过一次历史，不再整份拉第二遍。
  const skipReconcileWhileJoining = useCallback(
    () => !joinGateSettledRef.current,
    [],
  );
  /** 从持久存储拉取尾部并对账当前会话消息（用于僵尸流 detach、静默活检与看门狗收尾）。 */
  const reconcileStoredTail = useCallback(async () => {
    const stored = await readThreadMessages(
      channel.threadId,
      runtimeAgentId,
    ).catch(() => null);
    if (!stored || stored.availability === "unavailable") return;
    const latest = agentRef.current;
    const merged = withStoredTail(
      mergeStoredMessages(latest.messages, stored.messages),
      stored.messages,
    );
    if (
      merged !== latest.messages &&
      !messagesStructurallyEqual(merged, latest.messages)
    ) {
      latest.setMessages(merged);
    }
  }, [channel.threadId, runtimeAgentId]);
  const handleStaleDetach = useCallback(() => {
    void reconcileStoredTail();
  }, [reconcileStoredTail]);
  const syncControl = useConversationSync(
    channel.threadId,
    agent,
    connectChat as never,
    onJoinedActivity,
    {
      liveTail: true,
      snapshotContinuations: agent.transport === "commands",
      suppressConnect: suppressConnectDuringSend,
      skipReconcile: skipReconcileWhileJoining,
      onStaleDetach: handleStaleDetach,
    },
  );
  useExternalConnection(
    `${objectConnectionKey(onJoinedActivity)}\0${channel.threadId}\0${runtimeAgentId}`,
    (_key, signal) => {
      let wasRunning = false;
      return onJoinedActivity((value) => {
        const finished = wasRunning && !value.running;
        wasRunning = value.running;
        if (!finished) return;
        void (async () => {
          // 给回放 / 实时流一点时间收尾；这台自己在跑（刚又发了一句）时不动。
          await new Promise((resolve) => setTimeout(resolve, 600));
          if (signal.aborted) return;
          const current = agentRef.current;
          if (
            current.isRunning ||
            turnsRef.current > 0 ||
            sendInFlightRef.current
          )
            return;
          const stored = await readThreadMessages(
            channel.threadId,
            runtimeAgentId,
            { tail: INITIAL_TAIL_MESSAGES },
          );
          if (signal.aborted || stored.availability === "unavailable") return;
          const latest = agentRef.current;
          if (
            latest.isRunning ||
            turnsRef.current > 0 ||
            sendInFlightRef.current
          )
            return;
          const merged = withStoredTail(
            mergeStoredMessages(latest.messages, stored.messages),
            stored.messages,
          );
          if (
            merged !== latest.messages &&
            !messagesStructurallyEqual(merged, latest.messages)
          ) {
            latest.setMessages(merged);
          }
        })();
      });
    },
  );

  /*
   * A turn nobody here streamed, surfaced while the channel is open.
   *
   * A relayed handoff answer runs on the server and lands in this thread with no browser attached.
   * The roster hears about it — the activity socket patches the channel-list cache — but this
   * transcript restores history once, on mount, and would show the new turn only after leaving and
   * coming back. So it watches that same cache: when this channel's `lastMessageAt` advances to a
   * moment a Bot authored, the durable history is read again. Riding the roster's own cache rather
   * than a second subscription means "the sidebar updated" and "the transcript refreshes" are the
   * one signal, and cannot drift apart.
   *
   * The same merge as mount places a recovered durable prefix before its shared local anchors,
   * preserving current content and local-only messages in both the transcript and the next run.
   *
   * Retried briefly, because the roster is patched when the turn is on record with the runner and
   * the platform's read of the thread can be a beat behind it.
   */
  useExternalConnection(
    `${channel.id}\0${channel.threadId}\0${objectConnectionKey(joinGatePromise)}\0${runtimeAgentId}`,
    () => {
      const rosterRow = (): ChannelSummary | undefined =>
        queryClient
          .getQueryData<{
            pages: { channels: ChannelSummary[] }[];
          }>(channelKeys.list())
          ?.pages.flatMap((page) => page.channels)
          .find((row) => row.id === channel.id);
      const authoredActivity = (): ChannelActivitySignature | null => {
        const summary = rosterRow();
        // Only a Bot's turn is news here; a person's own line arrives through the run that sent it.
        if (
          !summary ||
          summary.lastMessageAgentId === null ||
          summary.lastMessageAt === null ||
          summary.lastMessage === null
        ) {
          return null;
        }
        return {
          agentId: summary.lastMessageAgentId,
          at: summary.lastMessageAt,
          text: summary.lastMessage,
        };
      };

      const initialActivity = authoredActivity();
      let lastSeen = initialActivity;
      // 挂上时左栏列表里有没有这条对话（哪怕最后一句还是空的）；没有就是冷打开、列表还没到。
      let rosterKnown = rosterRow() !== undefined;
      let cancelled = false;

      const pull = () => {
        const version = ++historyReadVersion.current;
        const isCurrent = () =>
          !cancelled && version === historyReadVersion.current;
        void (async () => {
          for (const delayMs of [0, 750, 1500]) {
            if (delayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            if (!isCurrent()) return;
            const stored = await readThreadMessages(
              channel.threadId,
              runtimeAgentId,
              { tail: INITIAL_TAIL_MESSAGES },
            );
            if (!isCurrent()) return;
            if (stored.availability === "unavailable") {
              /*
               * 刷新失败不提示：这只是「别处新到的一条回复」没拉下来，屏幕上的会话完好，下一次
               * 活动还会再拉。以前这里会把「较早的消息暂时无法加载」挂到输入框上方。
               */
              continue;
            }
            // A ready read owns the notice even when every readable id is already on screen.
            setUnreadable(stored.unreadable);
            setHistoryAvailability("ready");
            setHistoryReadFailed(false);
            const current = agentRef.current;
            const messages = mergeStoredMessages(
              current.messages,
              stored.messages,
            );
            if (
              messages === current.messages ||
              messagesStructurallyEqual(messages, current.messages)
            ) {
              continue;
            }
            current.setMessages(messages);
            return;
          }
        })();
      };

      /*
       * 打开时左栏说的那一句：等打开时那次读存储（和接入）结束再看。读到了这一句就不再读（DESIGN.md §83，
       * 不再连读三遍）；存储落后（还没有这一句）时照旧重试，等它写进来。
       */
      const settleInitial = (initial: ChannelActivitySignature) => {
        void (async () => {
          await joinGatePromise;
          if (
            !cancelled &&
            !sameActivity(selfReportedBotActivity.current, initial) &&
            !(
              mountReadOk.current &&
              saysActivity(agentRef.current.messages, initial.text)
            )
          ) {
            pull();
          }
        })();
      };
      const listKey = channelKeys.list();
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" && event.type !== "added") return;
        const queryKey = event.query.queryKey;
        if (
          queryKey.length < listKey.length ||
          !listKey.every((part, index) => queryKey[index] === part)
        ) {
          return;
        }
        const arrived = !rosterKnown && rosterRow() !== undefined;
        if (arrived) rosterKnown = true;
        const activity = authoredActivity();
        if (activity && !sameActivity(activity, lastSeen)) {
          lastSeen = activity;
          if (sameActivity(selfReportedBotActivity.current, activity)) return;
          /*
           * 冷打开（刷新 / 直接打开链接）时左栏列表常常比对话详情晚到：聊天已经挂上，列表才第一次出现。
           * 这不是「别处新说了一句」，是打开时本该看到的那一句——按上面打开时的规则处理，不马上 pull()。
           * 以前这里会和打开时那次读存储同时发出，since 都为空，整份历史读两遍（0.1.110 验收）。
           */
          if (arrived) settleInitial(activity);
          else pull();
        }
      });
      if (initialActivity) settleInitial(initialActivity);
      return () => {
        cancelled = true;
        unsubscribe();
      };
    },
  );

  // Tool calls from this conversation act on this coworker's own computer.
  useActiveBot(runtimeAgentId);

  const skillCommands = useSkillCommands(runtimeAgentId);
  const promptTemplateCommands = usePromptTemplateCommands();
  const composerCommands = useMemo<CommandOption[]>(() => {
    const base = [...promptTemplateCommands, ...skillCommands];
    if (!onOpenSideChat) return base;
    return [
      {
        id: "side",
        name: "side",
        description: "开启侧边临时提问（不污染主对话）",
        kind: "action",
        run: () => onOpenSideChatRef.current?.(),
      },
      ...base,
    ];
  }, [promptTemplateCommands, skillCommands, onOpenSideChat]);
  /*
   * 记下这段对话的样子，下次切回来先画它（DESIGN.md §83）：恢复完成时记一次，离开（切机器人 / 换对话）时
   * 再记一次最新的。agent 会原地改它的数组，所以 `rememberTranscript` 存的是一份拷贝。
   */
  const restoredRef = useRef(false);
  useExternalConnection(
    !restoring ? channel.threadId || "__thread__" : false,
    () => {
      restoredRef.current = true;
      rememberTranscript(channel.threadId, agentRef.current.messages);
    },
  );
  useExternalConnection(channel.threadId || "__thread__", () => {
    const threadId = channel.threadId;
    // 恢复没完成就离开：手里只有回放的一部分，不记（下次会先画出半截）。
    return () => {
      if (restoredRef.current)
        rememberTranscript(threadId, agentRef.current.messages);
    };
  });

  const historyNotice = channelHistoryNotice({
    restoring: restoring || retryingHistory,
    messageCount: agent.messages.length,
    lastMessageAt: channel.lastMessageAt,
    historyAvailability,
    historyReadFailed,
    unreadable,
  });

  // The server replays the latest terminal event when this conversation is reopened.
  const [runError, setRunError] = useState<string | null>(null);
  const awaitingReply = useRef(false);
  /** Last observed progress, including a running tool. The watchdog measures silence rather
   * than total elapsed time so a long tool does not look like a disconnected model. */
  const runProgressAt = useRef(0);
  const runEventSeenRef = useRef(false);
  const noteRunProgress = useRef(() => {
    runProgressAt.current = Date.now();
  });
  /** The stream subscriber records a turn failure before the send promise settles. Stop clears
   * awaitingReply first, so a deliberate cancellation does not restore an abandoned draft. */
  const turnFailure = useRef<string | null>(null);
  /** 这一轮的流在浏览器这头断了（不是模型出错，DESIGN.md §89）：先不报，run 结束后问服务器这一轮怎样了。 */
  const connectionDropped = useRef(false);
  const assistantMessagesBeforeRun = useRef<Set<string>>(new Set());
  const lastReportedReply = useRef<string | null>(null);

  /*
   * TWO DIFFERENT FACTS ABOUT ONE TURN, AND NEITHER OF THEM IS `agent.isRunning`.
   *
   * `turnsInFlight` counts what a person would call the Bot having the turn: from the moment `say`
   * is entered until the whole thing has come back, browser actions in the middle included. It is
   * what decides whether the next thing typed is sent or parked, and what tells the queue its wait
   * is over.
   *
   * `runsInFlight` counts what Stop can actually reach: the run `conversationClient.runAgent` opens, and
   * nothing before it. A turn can be in flight for a second and a half before that, while `say`
   * waits for the runtime agent, and a Stop drawn in that window aborts a controller nobody has
   * made yet.
   *
   * `agent.isRunning` looks like both and is neither. It reports the run on the wire, and a turn
   * that touches the browser is several runs in a row: the Bot asks for a click, the run ENDS so
   * the browser can answer it, and another run starts carrying the answer. The agent reports itself
   * idle in every one of those gaps — the truth about the wire and a lie about the turn. ChisaBot
   * registers every computer tool as a frontend tool, so the gaps open on ordinary work rather than
   * on some edge case, and anything keyed on the turn ending fires in the middle of one instead.
   *
   * Counters rather than booleans because nothing stops a second turn being started from a
   * component button while the first is still going, and two overlapping turns must not have the
   * first one to finish declare the conversation idle.
   */
  const [turnsInFlight, setTurnsInFlight] = useState(0);
  /* Authoritative once this screen unmounts, where `setTurnsInFlight` becomes a no-op. */
  const turnsRef = useRef(0);
  const [runsInFlight, setRunsInFlight] = useState(0);

  /**
   * Tell the roster what was just said. Failures here must not block the conversation.
   */
  const recordActivity = useMutation(recordChannelActivityMutationOptions());
  const selfReportedBotActivity = useRef<ChannelActivitySignature | null>(null);

  const report = (text: string, agentId: string | null) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const at = new Date().toISOString();
    if (agentId !== null) {
      selfReportedBotActivity.current = { agentId, at, text: trimmed };
    }
    recordActivity.mutate({
      agentId,
      at,
      channelId: channel.id,
      text: trimmed,
    });
  };
  const reportRef = useRef(report);
  reportRef.current = report;

  /**
   * 判过失败的发送，事后对账（「明明 AI 都输出了」的收尾）。看门狗说「没发出去 / 可能没发出去」
   * 的那一刻，请求可能只是还在路上（订阅前静默）——它随后落地、服务端照常开跑，回答经同步
   * （useConversationSync，独立的一条通道）落回屏幕；那张卡没有它会一直挂着，气泡里一份、
   * 输入框里又一份，再发就是重复。所以失败判定后开一段有界对账：这条 id 进了存储、或它后面
   * 跟上了机器人的东西，就是「其实到了」——撤卡、撤草稿。
   */
  const reconcileLandedSend = (
    userMessageId: string,
    reason: string,
    trimmed: string,
    /**
     * 「回答迟迟没回来」（answeredOnly）要被「真答完了」推翻；「没发出去」只要这句落库、
     * 或它后面跟上机器人的东西就已被推翻。两种卡说谎的门槛不一样。
     */
    answeredOnly: boolean,
    /**
     * 延后清理（unverified 专用）：判「可能没发出去」时没有立即停代理——请求可能还在路上、或服务端
     * 正在跑而证词读不到，一刀下去正好杀掉一个活着的回合（2026-10-20 那类事故）。于是清理挪到这里：
     * 证实落地但本地这条流从没出过一个字节（`runEventSeenRef` 仍是 false），说明本地 run 是死的、
     * 它的 `isRunning` 卡着 sync 的 join 闸和下一次发送——停掉放行；对账到期仍证不出，那时零证据
     * 已撑满 ~102 秒，按真没到收尾，同样清掉挂着的请求。`hang` / `reply_hang` 在判定处就已停过，不传。
     */
    onGiveUp?: () => void,
  ): void => {
    void (async () => {
      const deadline = Date.now() + 90_000;
      let landed = false;
      while (!landed && Date.now() < deadline) {
        const list = agentRef.current?.messages ?? [];
        const at = list.findIndex((message) => message.id === userMessageId);
        if (at >= 0) {
          landed = answeredOnly
            ? storedTurnAnswered(list, userMessageId)
            : list
                .slice(at + 1)
                .some(
                  (message) =>
                    message.role === "assistant" || message.role === "tool",
                );
        }
        if (!landed) {
          const stored = await readThreadMessages(
            channel.threadId,
            runtimeAgentId,
            { from: userMessageId },
          ).catch(() => null);
          if (stored?.availability === "ready") {
            landed = answeredOnly
              ? storedTurnAnswered(stored.messages, userMessageId)
              : stored.messages.some((message) => message.id === userMessageId);
          }
        }
        if (!landed) await afterMs(2_000);
      }
      /*
       * 挂着的还是这次失败才动：用户已点重试 / 新一轮失败盖住了（`deliver` 开头把 turnFailure 清零、
       * 失败时再写成它自己的），就不动屏幕、也不清理——新发送自己的回合不能替旧的挨刀。
       */
      if (turnFailure.current !== reason) return;
      if (!landed) {
        // 到期还证不出：那时才当死了清理——挂着的本地请求放掉，闸打开让人重发。
        onGiveUp?.();
        return;
      }
      turnFailure.current = null;
      setRunError(null);
      /*
       * 落地被证实，塞回输入框的那份草稿就多余了：对「没发出去」是重复发送的引信（气泡里一份、
       * 输入框一份）；对「回答迟迟没回来」也一样——`!turnAnswered` 时它走的是 throw、照样塞了回来，
       * 而 landed 成立（答完了）恰好证明那句已经处理完。两种卡都收；收不干净的（人改过）会原样留下。
       */
      sendLanded(channel.id, trimmed);
      // 证实落地但本地流从没醒过：答案在服务器上、本地 run 是死的，停掉它 sync 才能把回答接进来。
      if (!runEventSeenRef.current) onGiveUp?.();
    })();
  };

  /**
   * Everything `say` does once it has something worth sending, split out so the counter it is
   * wrapped in covers every way out of here, a throw included.
   */
  const deliver = async (
    trimmed: string,
    skillInstructions: string[],
    attachments: Attachment[],
    /** 重新生成 / 编辑后重发（§67）：原样发这份内容（带着原来的附件段），不再从文字和附件拼。 */
    contentOverride?: Message["content"],
    inboxSourceId?: string,
    admission?: BotCoreAdmissionHandle,
    /** 非破坏性重新生成时复用已保留的父用户消息 ID，不重复插入第二条用户消息。 */
    reuseUserMessageId?: string,
  ) => {
    const admissionSeq = admission?.seq;
    // 模型已经不在列表里：这一轮必失败，先挡下来并弹出 toast + 展开工具栏露出模型选择器，别让消息静默回填（P1，2026-10-20）。
    if (modelMissingRef.current) {
      const message =
        "当前模型已失效（不在可用模型列表中），这一条没有发出去，请在下方更换模型后再发送。";
      toast.error(message);
      requestComposerExpand();
      throw new Error(message);
    }
    // An open custom-panel authoring session for this Bot rides along, so the server hands the Bot
    // its draft tools for that session (see server/src/index.ts handoffForActor). Asked for now, in
    // parallel with the waits below, instead of after them: it is one more round trip that used to
    // sit in front of every `/run`.
    const panelAuthoringRead = panelAuthoringForwardedProps(
      runtimeAgentId,
      trimmed,
      () =>
        void modelQueryClient.invalidateQueries({
          queryKey: panelKeys.session(runtimeAgentId),
        }),
    );
    // Awaited below; a rejection before that point must not surface as unhandled.
    panelAuthoringRead.catch(() => undefined);
    if (!isReadyRef.current) {
      await Promise.race([
        readyGatePromise,
        afterMs(SEND_WITHOUT_RUNTIME_AFTER_MS),
      ]);
    }

    /*
     * EVERY TURN WAITS FOR THE JOIN, not just the first of a new channel: a message added while the
     * connect is in flight is erased by it either way. Unbounded only in appearance — the join
     * effect bounds itself and opens this gate from a `finally`. If that effect never ran there is
     * no runtime agent, and no connect in flight to wait on.
     */
    if (isReadyRef.current && !joinGateSettledRef.current) {
      await joinGatePromise;
    }

    // Every wait is behind us, so this is the agent the screen is actually rendering. Read once and
    // used throughout, so the message, the repair and the run cannot land on two different agents.
    // A model or core engine write may have started while readiness or history was being awaited.
    assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
    await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
      sinceSeq: admissionSeq,
    });
    if (stopRequestedRef.current) return "";
    const target = agentRef.current;
    const existingMessageIds = new Set(
      target.messages.map((message) => message.id),
    );

    setRunError(null);
    turnFailure.current = null;
    connectionDropped.current = false;
    assistantMessagesBeforeRun.current = new Set(
      target.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.id),
    );
    awaitingReply.current = true;

    /*
     * THE SKILL GOES IN FRONT OF THE MESSAGE, AS A SYSTEM TURN. A `/` chip is one token in the
     * composer; what it stands for is the instruction added here, ahead of what the person typed, so
     * the Bot reads the job before the request.
     *
     * A system message rather than text prepended to theirs, because the two are not the same kind
     * of thing: the transcript should show what a person said, and pasting the skill into their
     * words puts sentences in their mouth and makes the reply quote instructions back at them.
     *
     * `transcriptMessages` draws user and assistant turns, so this never appears on screen — the
     * chip is what says a skill was used, and it stays visible in the message they sent.
     */
    for (const instruction of skillInstructions) {
      target.addMessage({
        content: instruction,
        id: newId(),
        role: "system",
      });
    }

    const userMessageId = reuseUserMessageId ?? newId();
    if (!reuseUserMessageId) {
      target.addMessage({
        content: contentOverride ?? toMessageContent(trimmed, attachments),
        id: userMessageId,
        metadata: { createdAt: new Date().toISOString() },
        role: "user",
      } as Message);
    }

    let panelAuthoring: Awaited<typeof panelAuthoringRead>;
    try {
      panelAuthoring = await panelAuthoringRead;
    } catch (error) {
      awaitingReply.current = false;
      target.setMessages(
        target.messages.filter((message) => existingMessageIds.has(message.id)),
      );
      throw error;
    }
    // 人在这段等待里按了停止：撤回刚加入列表的消息、也不要开 run，把字交回输入框（composer 收到失败会还原）。
    if (stopRequestedRef.current) {
      stopRequestedRef.current = false;
      awaitingReply.current = false;
      target.setMessages(
        target.messages.filter((message) => existingMessageIds.has(message.id)),
      );
      throw new Error("已停止发送。");
    }
    // 面板会话读取期间若触发了核心或模型切换，必须在真正调用 runAgent 发包前再次等待落盘并通过 fail-closed 校验。
    try {
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: admissionSeq,
      });
      if (stopRequestedRef.current) {
        stopRequestedRef.current = false;
        throw new Error("已停止发送。");
      }
    } catch (error) {
      awaitingReply.current = false;
      target.setMessages(
        target.messages.filter((message) => existingMessageIds.has(message.id)),
      );
      throw error;
    }
    // 草稿对话（A1）说了第一句：从这里起它是一段普通对话，离开时不删；服务端记下这条后它进列表。
    settleDraftChannel(channel.id);
    report(trimmed || describeAttachments(attachments), null);

    // Providers reject later turns if prior tool calls have no result; repair before sending.
    const repaired = repairUnansweredToolCalls(target.messages);
    if (repaired !== target.messages) {
      target.setMessages(repaired as typeof target.messages);
    }

    setRunsInFlight((count) => count + 1);
    try {
      /*
       * DOG-01 实机 FAIL（v0.1.18）：sync 仍通时 connection-drop 的 10s unreachable 不会触发；
       * `/run` 被同线程超大 connect 回放拖住（或 runAgent 挂起）→ 乐观气泡静默几十秒、刷新消失。
       * 这里给 run 加硬超时：超时后停掉、查落库；没落库就可见失败并让外层把草稿放回输入框。
       */
      noteRunProgress.current();
      runEventSeenRef.current = false;
      const runPromise = conversationClient.runAgent({
        agent: target,
        ...(panelAuthoring || inboxSourceId
          ? {
              forwardedProps: {
                ...panelAuthoring,
                ...(inboxSourceId
                  ? {
                      chisabotInboxResume: {
                        sourceId: inboxSourceId,
                        messageId: userMessageId,
                      },
                    }
                  : {}),
              },
            }
          : {}),
      });
      // 本轮已正式发包，立即释放接纳租约与重发截断标记，避免占用至长流式结束。
      serverTruncatedIdRef.current = null;
      admission?.release();
      /**
       * 看门狗问的「最近一次有进展」的三类证词：这一轮的 run 事件（模型在写、工具结果在回来…）；
       * 浏览器里正在跑的前端工具（`computer_run_command` 那种，执行期间没有任何事件，15 分钟额度）；
       * 服务端在飞的工具调用（同样 15 分钟额度——它在飞期间流里没有任何事件，调用 START
       * 就是最后一次事件，额度自然从它的起点算）。判定见 openToolCallPending。
       */
      const lastProgressAt = () =>
        Math.max(
          runProgressAt.current,
          openToolCallPending(agentRef.current?.messages ?? target.messages)
            ? runProgressAt.current + OPEN_TOOL_CALL_CREDIT_MS
            : 0,
        );
      const race = await raceSendWatchdog(runPromise, {
        afterMs,
        timeoutMs: SEND_WATCHDOG_MS,
        lastProgressAt,
      });
      if (race === "timeout") {
        let persisted: boolean | null =
          target.isCommandAccepted(userMessageId) || runEventSeenRef.current;
        if (!persisted) {
          /*
           * 落库检查要两个证人都问：messages 表（普通回合）和服务端收件箱（正在回答时
           * 发来的消息走 join/排队路径，只进收件箱不进 messages）。单看 messages 会把
           * 一条安全躺在收件箱里、等着被当前回合读走的消息误判成「没发出去」。
           */
          const [stored, inbox] = await Promise.all([
            readThreadMessages(channel.threadId, runtimeAgentId, {
              from: userMessageId,
            }).catch(() => null),
            inboxState(channel.threadId).catch(() => null),
          ]);
          persisted = sendReachedServer({
            stored:
              stored != null && stored.availability === "ready"
                ? stored.messages.some(
                    (message) => message.id === userMessageId,
                  )
                : null,
            queued:
              inbox != null
                ? inbox.items.some((item) => item.id === userMessageId)
                : null,
          });
        }
        // A commands POST may still be preparing its agent before it writes either witness.
        // Negative history/inbox reads cannot authorize a new command while admission is pending.
        if (persisted === false && target.transport === "commands")
          persisted = null;
        // First-bound decision without reply race yet.
        // Only abort the agent if the message never reached the server (`hang`). Calling
        // `stopAgent` unconditionally after 12s killed active backend tool runs (e.g. a 14s
        // `panel_refresh` or `web_fetch`) with `HERMES_RUN_CANCELLED: This run was stopped.`.
        const first = decideSendWatchdogAction({
          firstRace: "timeout",
          persisted,
        });
        if (first.kind === "hang" || first.kind === "unverified") {
          /*
           * hang（两个证人都读到、都说没有）才立即停：请求真的没到，停掉挂着的请求、放锁，免得它迟到
           * 落地变成没人知道的幽灵回合。unverified（证人瞎了，不能说没到）不停——可能正在落地或正在
           * 跑，一刀下去正好杀掉活回合；清理交给对账，证不出再动手（reconcileLandedSend 的 onGiveUp）。
           */
          if (first.kind === "hang") {
            try {
              void conversationClient
                .stopAgent({ agent: target })
                .catch(() => {});
            } catch {
              /* stop best-effort */
            }
            void target.detachActiveRun().catch(() => {});
            forceUnlockThread(channel.threadId);
          }
          reportBudgetEvent(first.budget);
          failRef.current(first.reason);
          reconcileLandedSend(
            userMessageId,
            first.reason,
            trimmed,
            false,
            first.kind === "unverified"
              ? () => {
                  try {
                    void conversationClient
                      .stopAgent({ agent: target })
                      .catch(() => {});
                  } catch {
                    /* stop best-effort */
                  }
                  void target.detachActiveRun().catch(() => {});
                  forceUnlockThread(channel.threadId);
                }
              : undefined,
          );
          // Let runPromise settle so the session counters clear.
          void runPromise.catch(() => undefined);
          throw first.kind === "unverified"
            ? new SendDeliveryUnknownError(first.reason)
            : new Error(first.reason);
        }
        // Message reached the server; wait longer for a slow model, but still bound
        // (CR-P1-03): unbounded await here wedged runsInFlight / composer forever.
        const raceReply = await raceSendWatchdog(runPromise, {
          afterMs,
          timeoutMs: SEND_REPLY_WATCHDOG_MS,
          lastProgressAt,
        });
        const second = decideSendWatchdogAction({
          firstRace: "timeout",
          persisted: true,
          replyRace: raceReply,
        });
        if (second.kind === "reply_hang") {
          try {
            void conversationClient
              .stopAgent({ agent: target })
              .catch(() => {});
          } catch {
            /* stop best-effort */
          }
          void target.detachActiveRun().catch(() => {});
          reportBudgetEvent(second.budget);
          forceUnlockThread(channel.threadId);
          failRef.current(second.reason);
          reconcileLandedSend(userMessageId, second.reason, trimmed, true);
          void runPromise.catch(() => undefined);
          /*
           * 不在这里 throw、也不 await runPromise（刚被停掉，多半以 HERMES_RUN_CANCELLED
           * 拒绝，抛出去殊途同归）。交给下面统一的 turnFailure 出口按 turnAnswered 判定：
           * 消息已落库、这一轮做出过东西（工具步骤/半截回答在屏上）就只挂原因不回填草稿——
           * 直接 throw 会让 composer 把已发出的原句塞回输入框，重试时和 transcript 里那条重复发。
           * 什么都没做成才走 throw，照旧恢复草稿让人重发。
           */
        } else {
          await runPromise;
        }
      } else {
        await runPromise;
      }
    } catch (error) {
      if (!target.isCommandAccepted(userMessageId)) throw error;
      // The message is already in the server's command log. Keep a failed execution in the
      // transcript; restoring its draft would offer to send the accepted command a second time.
      if (!stopRequestedRef.current && !connectionDropped.current)
        failRef.current(stoppedReason(error));
    } finally {
      setRunsInFlight((count) => Math.max(0, count - 1));
    }
    if (!stopRequestedRef.current)
      await persistFailedFrontendResults(channel.threadId, target.messages);

    /*
     * 流断了而不是模型出错（DESIGN.md §89）：问服务器这一轮怎样了。只读——不重发消息，设备命令不会再跑一遍。
     * 还在跑 → 不报错，接入同步（§64）几秒内接上、接着往下写；已经答完 → 读回存下的回答；
     * 都不是（服务重启 / 一直连不上）→ 说「和 ChisaBot 的连接断了」，并把没有结果的步骤收起来，卡片不再一直转。
     */
    if (connectionDropped.current && awaitingReply.current) {
      connectionDropped.current = false;
      const outcome = await settleDroppedTurn({
        running: async () => {
          const reply = await readSync(runtimeAgentId, channel.threadId);
          if (reply === "unsupported") return "unsupported";
          return reply?.thread && reply.thread.threadId === channel.threadId
            ? reply.thread.running
            : null;
        },
        answered: async () => {
          const stored = await readThreadMessages(
            channel.threadId,
            runtimeAgentId,
            { from: userMessageId },
          );
          if (stored.availability === "unavailable") return null;
          if (!storedTurnAnswered(stored.messages as never, userMessageId))
            return false;
          const latest = agentRef.current;
          const merged = withStoredTail(
            mergeStoredMessages(latest.messages, stored.messages),
            stored.messages,
          );
          if (
            merged !== latest.messages &&
            !messagesStructurallyEqual(merged, latest.messages)
          ) {
            latest.setMessages(merged);
          }
          return true;
        },
      });
      if (outcome === "lost" || outcome === "unreachable") {
        const current = agentRef.current;
        const closed = repairUnansweredToolCalls(current.messages);
        if (closed !== current.messages)
          current.setMessages(closed as typeof current.messages);
        if (outcome === "unreachable") reportBudgetEvent("SEND_UNREACHABLE");
        failRef.current(
          outcome === "unreachable"
            ? SEND_UNREACHABLE_REASON
            : CONNECTION_LOST_REASON,
        );
      } else {
        awaitingReply.current = false;
        activity.kick();
      }
    }

    /*
     * 整轮跑完了，既没报错、也不是断流（§100）：看看是不是「做了几步就没下文」。最后一条是工具结果
     * （工具出错 / 续轮到上限，会话客户端 不再发起下一轮），或者一条空回复——都要在聊天里说清楚并给「重试」，
     * 不能静默结束。等审批卡、用户自己按停止的不算（awaitingReply 已被放下 / 最后一条是没有结果的工具调用）。
     */
    if (
      awaitingReply.current &&
      turnFailure.current === null &&
      !pausedForApproval()
    ) {
      const unfinished = unfinishedTurnReason(
        agentRef.current.messages as never,
        existingMessageIds,
      );
      if (unfinished) failRef.current(unfinished);
      else awaitingReply.current = false;
    } else if (pausedForApproval()) {
      awaitingReply.current = false;
    }

    /*
     * A TURN THAT DID NOT HAPPEN FAILS THE SEND, which is the only way anything upstream can tell.
     * See `turnFailure` for why the resolved promise above says nothing about that.
     *
     * AFTER the `finally`, not inside the `try`: the run is over either way, so the counter that
     * draws the Stop button must come down before this throws. Throwing from inside would leave
     * `runsInFlight` high for a run that has already ended.
     *
     * WHAT THE THROW REACHES, so it is clear this is a message and not a crash. The composer's
     * `catch` puts the words and the chips back; `conversation-view.tsx` puts a drained queue back
     * as retryable entries carrying their files. Nothing here reports the failure — `runError` was
     * already set from the same `fail` that set this, and the transcript already draws it — so this
     * adds a retry, not a second sentence.
     *
     * THE MESSAGE STAYS ON SCREEN. `deliver` added it above and nothing takes it away: it is what
     * the failed turn WAS, it is what the notice under it is about, and removing it would delete a
     * partial answer that a mid-stream failure had already produced. The restored draft beside it
     * is the retry, the same way a failed composer send has always put its words back while the
     * transcript kept the turn.
     */
    if (turnFailure.current !== null) {
      /*
       * 这一轮已经有了回答 / 工具调用（中途断的，用户反馈截图：「你好?」之后机器人干了几步、然后
       * 「暂时连不上模型服务」）：这条消息已经是对话的一部分，机器人也接着它做了事。再把字放回输入框，
       * 屏幕上就是「气泡里一份、输入框里又一份」，点重试还会把同一句话再发一遍。所以这时算发出去了：
       * 输入框清空、记下的草稿也清掉（DESIGN.md §88.4）；「重试」从这条消息起重新生成（`retryTurn`）。
       * 什么都没回来就失败的，照旧把字放回去（重试 = 再发一次，先拿掉失败的那份）。
       */
      if (
        !target.isCommandAccepted(userMessageId) &&
        !turnAnswered(target.messages)
      )
        throw new Error(turnFailure.current);
    }
    return target.messages
      .filter(
        (message) =>
          message.role === "assistant" && !existingMessageIds.has(message.id),
      )
      .map(messageText)
      .filter(Boolean)
      .join("\n\n");
  };

  /**
   * Send a user turn through the channel, including activity reporting and history repair.
   *
   * Every user turn in this channel goes through here — what the composer sends, the seed from the
   * compose screen, and a button inside a rendered component. That is what makes the counter worth
   * keeping here rather than in the view: the view sees only the turns it started itself, and a
   * queue that drains on the wrong one of those posts a correction into the middle of an answer.
   */
  /**
   * 停止发生在发送链路中途（消息还没进 agent）时的取消标记。`deliver` 在下一个 await 之后看到它
   * 就放弃这一轮；否则停止只 abort 一个还不存在的 run，消息照发、回答照流（实机复现见 CHAT-01）。
   */
  const stopRequestedRef = useRef(false);

  const say = async (
    text: string,
    skillInstructions: string[] = [],
    attachments: Attachment[] = [],
    contentOverride?: Message["content"],
    inboxSourceId?: string,
    inheritedAdmission?: BotCoreAdmissionHandle,
    reuseUserMessageId?: string,
  ) => {
    const trimmed = text.trim();
    // A pasted screenshot with no caption is still a message to send: `canSendDraft` already
    // unlocks the button for exactly this case, so refusing it here would leave the button
    // enabled and inert.
    if (!trimmed && attachments.length === 0 && contentOverride === undefined)
      return "";

    stopRequestedRef.current = false;
    const ownedAdmission = inheritedAdmission === undefined;
    const activeAdmission =
      inheritedAdmission ??
      beginBotCoreAdmission(modelQueryClient, runtimeAgentId);
    try {
      // Seeds and component actions share the same gate as the composer.
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: activeAdmission.seq,
      });
      if (stopRequestedRef.current) return "";

      /*
       * sync 自己开的闲置接入（补消息 / 核对顺序，不是在跟一轮回答）不算「在处理另一个请求」：先断开它、
       * 等它收尾再发。以前这里直接抛错，重试按钮的 catch 又把错吞了——长对话里 sync 重接一刻不停时，
       * 点「重试」截断成功、消息却永远发不出去（2026-11-09）。
       */
      if (
        turnsRef.current === 0 &&
        joinGateSettledRef.current &&
        agentRef.current.isRunning &&
        syncControl.current.idleJoinInFlight()
      )
        await syncControl.current.yieldForSend();
      // Every request shares this turn boundary, including gaps between frontend tools.
      if (
        turnsRef.current > 0 ||
        (joinGateSettledRef.current && agentRef.current.isRunning)
      ) {
        throw new Error("代理仍在处理另一个请求。请等待或先停止该任务。");
      }

      turnsRef.current += 1;
      setTurnsInFlight(turnsRef.current);
      sendInFlightRef.current = true;
      if (turnsRef.current === 1) {
        void setChannelBusy({ channelId: channel.id, busy: true });
      }
      try {
        return await deliver(
          trimmed,
          skillInstructions,
          attachments,
          contentOverride,
          inboxSourceId,
          activeAdmission,
          reuseUserMessageId,
        );
      } finally {
        // 停止会把计数直接清零，这里无条件减会变成负数，导致 sendInFlight 永远卡住（CHAT-02）。
        turnsRef.current = Math.max(0, turnsRef.current - 1);
        setTurnsInFlight(turnsRef.current);
        if (turnsRef.current === 0) {
          sendInFlightRef.current = false;
          void setChannelBusy({ channelId: channel.id, busy: false });
          // 回合结束后立即从存储对账分支元数据与服务端时间戳，确保 `< 2 / 2 >` 无需整页刷新即时出现。
          void reconcileStoredTail();
        }
      }
    } finally {
      if (ownedAdmission) activeAdmission.release();
    }
  };

  const failRef = useRef<(message: string) => void>(() => {});
  // AG-UI captures subscribers synchronously when connectAgent begins. Register before the
  // passive mount effect starts that connection, including its replayed terminal event.
  useLayoutEffect(() => {
    const fail = (message: string) => {
      if (!awaitingReply.current) return;
      awaitingReply.current = false;
      // Both halves of one fact: the sentence the transcript shows, and the reason `deliver` throws
      // so the draft behind the turn is restored rather than counted as sent. See `turnFailure`.
      turnFailure.current = message;
      setRunError(message);
    };
    failRef.current = fail;
    const subscription = agent.subscribe?.({
      /*
       * 文本、工具和执行状态变化代表进展；传输重连通知不续期，避免重连循环掩盖静默。
       * 浏览器里的工具执行没有事件，由 frontend-tool-activity 代言。
       */
      onEvent: ({ event }) => {
        if (!isConversationProgressEvent(event)) return;
        runEventSeenRef.current = true;
        noteRunProgress.current();
      },
      onRunStartedEvent: () => {
        runEventSeenRef.current = true;
        noteRunProgress.current();
        if (!awaitingReply.current) setRunError(null);
      },
      // Both surfaces fall back to the same sentence, from the same place, so a person who uses
      // both is not told two different things about the same silence.
      onRunErrorEvent: ({ event }) => {
        noteRunProgress.current();
        if (
          stopRequestedRef.current ||
          String((event as { code?: unknown } | undefined)?.code) ===
            "DSH_RUN_CANCELLED" ||
          event?.message === "This run was stopped."
        ) {
          awaitingReply.current = false;
          return;
        }
        const reason = stoppedReason(event?.message);
        if (awaitingReply.current) fail(reason);
        else setRunError(reason);
      },
      onRunFailed: ({ error }) => {
        noteRunProgress.current();
        // 等审批卡时的那次中止是正常暂停，不是出错（§100）。
        if (pausedForApproval() && isAbortFailure(error)) return;
        // 浏览器这头的连接断了：先别报（更别说成「连不上模型服务」），deliver 里问过服务器再定（§89）。
        if (awaitingReply.current && isConnectionDrop(error)) {
          connectionDropped.current = true;
          return;
        }
        fail(stoppedReason(error));
      },
      onRunFinishedEvent: ({ event }) => {
        noteRunProgress.current();
        if (event.outcome?.type === "interrupt") {
          awaitingReply.current = false;
          const uncertain = event.outcome.interrupts.find(
            (interrupt) =>
              interruptWaitingKind(interrupt.metadata) === "operation_unknown",
          );
          if (uncertain) {
            const message =
              uncertain.message ?? "这一步可能已经执行，但结果尚待核对。";
            turnFailure.current = message;
            setRunError(message);
          }
          return;
        }
        /*
         * 不在这里把 awaitingReply 放下（DESIGN.md §100）。一轮里用浏览器做事是好几个 run 接力：第一个 run
         * 以工具调用结束，浏览器做完再发起下一个。以前第一个 run 一结束就放下，后面接力的 run 出错、断流，
         * `fail` 一看 awaitingReply 是 false 就不报了——这一轮静默结束。现在等 `deliver` 里整轮跑完才放下。
         */
        if (!awaitingReply.current) return;

        const reply = [...agent.messages]
          .reverse()
          .find(
            (message) =>
              message.role === "assistant" &&
              !assistantMessagesBeforeRun.current.has(message.id),
          );
        const content = typeof reply?.content === "string" ? reply.content : "";
        // 一轮里每个接力的 run 结束都会来这里；同一条回答只报一次。
        if (
          content &&
          reply &&
          lastReportedReply.current !== `${reply.id}:${content.length}`
        ) {
          lastReportedReply.current = `${reply.id}:${content.length}`;
          reportRef.current(content, runtimeAgentId);
        }
      },
    });
    return () => subscription?.unsubscribe();
  }, [agent, runtimeAgentId]);

  /** Stable reference for effects and component callbacks. */
  const sayRef = useRef(say);
  sayRef.current = say;
  useWindowEvent("chisabot-send-paused", (event) => {
    const detail = (
      event as CustomEvent<{
        threadId: string;
        id: string;
        accept: (run: () => Promise<unknown>) => void;
      }>
    ).detail;
    if (
      !detail ||
      detail.threadId !== channel.threadId ||
      typeof detail.accept !== "function"
    )
      return;
    detail.accept(async () => {
      const item = queuedFor(channel.threadId).find(
        (item) => item.id === detail.id && item.status === "paused",
      );
      if (!item) throw new Error("这条消息已不再暂停，请刷新后查看。");
      // CB-104: the resent copy replaces a held original the stopped turn had read (server does the same).
      const target = agentRef.current;
      if (
        target.messages.some(
          (message) => message.id === item.id && message.role === "user",
        )
      )
        target.setMessages(
          target.messages.filter(
            (message) => message.id !== item.id,
          ) as typeof target.messages,
        );
      try {
        return await sayRef.current(
          item.text,
          [],
          [],
          item.message?.content,
          item.id,
        );
      } finally {
        await restoreQueue(channel.threadId);
      }
    });
  });

  // 「已停止」（2026-10-13 第四轮）：本机刚按停止的那一轮 + 服务器记下的（刷新、换设备也在）。
  const [localStops, setLocalStops] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const serverStops = useStoppedTurnIds(channel.threadId);
  // 上一条用户消息的服务器发送时刻（§94：30 分钟内连续发消息不翻页；§94.7 补了「回答中补话」）。
  const lastSentAt = useLastSentAt(channel.threadId);
  const stoppedTurns = useMemo(
    () => new Set([...serverStops, ...localStops]),
    [serverStops, localStops],
  );
  // CB-104: follow-ups held by Stop are shown once, as held items, not also as transcript bubbles.
  const inboxQueue = useQueuedMessages(channel.threadId);
  const heldIds = useMemo(
    () =>
      new Set(
        inboxQueue
          .filter((item) => item.status === "paused")
          .map((item) => item.id),
      ),
    [inboxQueue],
  );
  // CB-104: 「停止中…」 from the click until the stopped turn has really ended.
  const [stopping, setStopping] = useState(false);
  // CB-104: a failed stop request says so at once (「停止失败，重试」) instead of reverting quietly.
  // CB-104: while 「停止失败，重试」 shows, ask the server whether the turn is still running; once it
  // is not (finished, stopped or errored on its own), the prompt goes away and Send comes back.
  const [stopFailedServerRunning, setStopFailedServerRunning] = useState<
    boolean | undefined
  >(undefined);
  const stopRequest = useStopRequest(channel.threadId, undefined, {
    running: stopFailedServerRunning,
  });
  useExternalConnection(
    `${stopRequest.failed ? 1 : 0}\0${channel.threadId}`,
    (_key, signal) => {
      if (!stopRequest.failed) {
        setStopFailedServerRunning(undefined);
        return;
      }
      const poll = () =>
        void restoreQueue(channel.threadId).then((state) => {
          if (!signal.aborted && state)
            setStopFailedServerRunning(state.running);
        });
      poll();
      const timer = setInterval(poll, 1_500);
      return () => {
        clearInterval(timer);
      };
    },
  );
  const sendStop = () => {
    void stopRequest.send().then((ok) => {
      if (!ok) setStopping(false);
    });
  };
  const retryStop = () => {
    stopRequest.clear();
    setStopping(true);
    sendStop();
  };
  const stopRestoreTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(
    new Set(),
  );
  useExternalConnection(channel.threadId, () => () => {
    for (const timerId of stopRestoreTimersRef.current) clearTimeout(timerId);
    stopRestoreTimersRef.current.clear();
  });
  const stopTask = () => {
    setStopping(true);
    // The server pauses what the stopped turn read or had queued; pick that up promptly.
    const threadId = channel.threadId;
    for (const timerId of stopRestoreTimersRef.current) clearTimeout(timerId);
    stopRestoreTimersRef.current.clear();
    for (const delay of [800, 2_000, 4_500]) {
      const timerId = setTimeout(() => {
        stopRestoreTimersRef.current.delete(timerId);
        void restoreQueue(threadId);
      }, delay);
      stopRestoreTimersRef.current.add(timerId);
    }
    // Also blocks inbox fallback after Stop during a frontend tool handoff.
    stopRequestedRef.current = true;
    awaitingReply.current = false;
    sendStop();
  };

  /**
   * 若服务端已完成截断但随后的核心写入校验阻断了重发，记录已截断消息 ID：
   * 本地界面完整保留原始回合与重试入口，用户再次点击「重新生成」时跳过重复截断避免 404。
   */
  const serverTruncatedIdRef = useRef<string | null>(null);

  /*
   * 重新生成 / 编辑后重发（DESIGN.md §67，CB-042）：服务器先从那条用户消息起截掉（只认本人的对话、没在回答），
   * 本机截到同一处，再照常发一轮——重新生成原样发原来的内容（新 id），编辑发改过的文字（附件留着）。
   * 回答进行中按钮不出现；万一撞上（别的设备刚发了一句）服务器回 409，按钮 ✕ + 原因。
   */
  const resendFrom = async (
    fromMessageId: string,
    mode: TruncateMode,
    content: Message["content"],
    keepUserMessageId?: string,
  ) => {
    const admission = beginBotCoreAdmission(modelQueryClient, runtimeAgentId);
    try {
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: admission.seq,
      });
      if (turnsRef.current > 0) throw new Error("机器人正在回答，等它说完再试。");
      // 从这里到 say 接手：sync 不许再开接入；正在跑的闲置接入先让路（见 say）。
      resendingRef.current = true;
      try {
        await syncControl.current.yieldForSend();
        if (turnsRef.current > 0 || agentRef.current.isRunning)
          throw new Error("机器人正在回答，等它说完再试。");
        assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
        await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
          sinceSeq: admission.seq,
        });
        await resendAfterYield(
          fromMessageId,
          mode,
          content,
          admission,
          keepUserMessageId,
        );
      } finally {
        resendingRef.current = false;
      }
    } finally {
      admission.release();
    }
  };
  const resendAfterYield = async (
    fromMessageId: string,
    mode: TruncateMode,
    content: Message["content"],
    admission: BotCoreAdmissionHandle,
    keepUserMessageId?: string,
  ) => {
    if (serverTruncatedIdRef.current !== fromMessageId) {
      await truncateConversation(channel.threadId, fromMessageId, mode);
      serverTruncatedIdRef.current = fromMessageId;
    }
    // 重发接纳与本地历史替换共享同一提交边界：截断期间若核心切换在途或已失败，
    // 先等待并校验通过再替换本地回合，失败时完整保留原用户消息与重试入口并明确提示原因。
    try {
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: admission.seq,
      });
    } catch (error) {
      setRunError(
        error instanceof Error && error.message
          ? error.message
          : "核心引擎切换未完成，未重新发送，请重试。",
      );
      throw error;
    }
    const target = agentRef.current;
    const previousMessages = target.messages;
    let sliceEnd = -1;
    if (mode === "regenerate" && keepUserMessageId) {
      const userAt = previousMessages.findIndex(
        (message) => message.id === keepUserMessageId,
      );
      if (userAt >= 0) sliceEnd = userAt + 1;
    } else {
      sliceEnd = previousMessages.findIndex(
        (message) => message.id === fromMessageId,
      );
    }
    if (sliceEnd >= 0)
      target.setMessages(
        previousMessages.slice(0, sliceEnd) as typeof target.messages,
      );
    setRunError(null);
    setLocalStops((previous) => {
      const stopId = keepUserMessageId ?? fromMessageId;
      if (!previous.has(stopId)) return previous;
      const next = new Set(previous);
      next.delete(stopId);
      return next;
    });
    // 发送失败时若尚未进入 run（例如面板读取期再次核心切换失败），还原原始回合保留重试入口。
    try {
      await sayRef.current(
        contentText(content),
        [],
        [],
        content,
        undefined,
        admission,
        mode === "regenerate" ? keepUserMessageId : undefined,
      );
    } catch (error) {
      if (!turnFailure.current && sliceEnd >= 0) {
        target.setMessages(previousMessages as typeof target.messages);
        setRunError(
          error instanceof Error && error.message
            ? error.message
            : "重试没有发出去，请再点一次。",
        );
      }
      throw error;
    }
  };
  const resendRef = useRef(resendFrom);
  resendRef.current = resendFrom;
  /**
   * 「重试」点了却没发出去（还没轮到 say 就被拒了）要说出来：以前 `.catch(() => undefined)` 把它吞了，
   * 按钮没反应、也没有任何提示。say 自己失败时已经写好了 runError（turnFailure），不重复。
   */
  const reportRetryRefusal = useCallback((error: unknown) => {
    if (turnFailure.current) return;
    setRunError(
      error instanceof Error && error.message
        ? error.message
        : "重试没有发出去，请再点一次。",
    );
  }, []);
  const regenerate = useCallback(async (assistantMessageId?: string) => {
    const list = agentRef.current.messages;
    if (assistantMessageId) {
      const targetAt = list.findIndex(
        (message) => message.id === assistantMessageId,
      );
      if (targetAt < 0)
        throw new Error("这条回答已经不在了，刷新看看。");
      let userAt = -1;
      for (let i = targetAt - 1; i >= 0; i -= 1) {
        if (list[i]?.role === "user") {
          userAt = i;
          break;
        }
      }
      const user = userAt >= 0 ? list[userAt] : undefined;
      if (!user) throw new Error("没有可以重新生成的回答。");
      await resendRef.current(
        assistantMessageId,
        "regenerate",
        user.content as Message["content"],
        user.id,
      );
      return;
    }
    const at = lastUserIndex(list);
    const user = at >= 0 ? list[at] : undefined;
    if (!user) throw new Error("没有可以重新生成的回答。");
    await resendRef.current(
      user.id,
      "regenerate",
      user.content as Message["content"],
      user.id,
    );
  }, []);
  /**
   * 重发「发出去但没有回答」的那一条（刷新后才认出来的那种，P1 2026-10-20）：从它那里重发一轮，
   * 走和「重新生成」同一条路（服务器分支截断 → 复用用户消息再发）。
   */
  const retryUnanswered = useCallback(() => {
    const list = agentRef.current.messages;
    const at = lastUserIndex(list);
    const user = at >= 0 ? list[at] : undefined;
    if (!user) return;
    void resendRef
      .current(
        user.id,
        "regenerate",
        user.content as Message["content"],
        user.id,
      )
      .catch(reportRetryRefusal);
  }, [reportRetryRefusal]);
  const editAndResend = useCallback(
    async (
      messageId: string,
      text: string,
      removedPartIndices?: ReadonlySet<number>,
    ) => {
      const user = agentRef.current.messages.find(
        (message) => message.id === messageId,
      );
      if (user?.role !== "user")
        throw new Error("这条消息已经不在了，刷新看看。");
      const content = withEditedText(user.content, text, removedPartIndices);
      if (content === null) throw new Error("消息不能是空的。");
      await resendRef.current(messageId, "edit", content as Message["content"]);
    },
    [],
  );
  const withdrawFrom = async (fromMessageId: string) => {
    if (turnsRef.current > 0) throw new Error("机器人正在回答，等它说完再试。");
    resendingRef.current = true;
    try {
      await syncControl.current.yieldForSend();
      if (turnsRef.current > 0 || agentRef.current.isRunning)
        throw new Error("机器人正在回答，等它说完再试。");
      const target = agentRef.current;
      const at = target.messages.findIndex(
        (message) => message.id === fromMessageId,
      );
      const user = at >= 0 ? target.messages[at] : undefined;
      const rawText =
        user && user.role === "user" ? contentText(user.content) : "";
      const restoredText = isEditableUserText(rawText)
        ? (splitChatOrigin(rawText)?.text ?? rawText).trim()
        : "";
      try {
        await truncateConversation(channel.threadId, fromMessageId, "withdraw");
      } catch (error) {
        const missingOnServer =
          error instanceof Error && /不在对话里|已经不在了/.test(error.message);
        if (!missingOnServer || at < 0) throw error;
      }
      const latestTarget = agentRef.current;
      const latestAt = latestTarget.messages.findIndex(
        (message) => message.id === fromMessageId,
      );
      if (latestAt >= 0)
        latestTarget.setMessages(
          latestTarget.messages.slice(
            0,
            latestAt,
          ) as typeof latestTarget.messages,
        );
      turnFailure.current = null;
      setRunError(null);
      setLocalStops((previous) => {
        if (!previous.has(fromMessageId)) return previous;
        const next = new Set(previous);
        next.delete(fromMessageId);
        return next;
      });
      if (restoredText) dispatchComposerPrefill(restoredText);
    } finally {
      resendingRef.current = false;
    }
  };
  const withdrawRef = useRef(withdrawFrom);
  withdrawRef.current = withdrawFrom;
  const withdraw = useCallback(async (messageId: string) => {
    await withdrawRef.current(messageId);
  }, []);
  const selectBranchFrom = async (messageId: string) => {
    if (turnsRef.current > 0) throw new Error("机器人正在回答，等它说完再试。");
    resendingRef.current = true;
    try {
      await syncControl.current.yieldForSend();
      if (turnsRef.current > 0 || agentRef.current.isRunning)
        throw new Error("机器人正在回答，等它说完再试。");
      const result = await selectThreadBranch(channel.threadId, messageId);
      const target = agentRef.current;
      target.setMessages(result.messages as typeof target.messages);
      turnFailure.current = null;
      setRunError(null);
    } finally {
      resendingRef.current = false;
    }
  };
  const selectBranchRef = useRef(selectBranchFrom);
  selectBranchRef.current = selectBranchFrom;
  const selectBranchAction = useCallback(async (messageId: string) => {
    await selectBranchRef.current(messageId);
  }, []);
  const withdrawUnanswered = useCallback(async () => {
    const list = agentRef.current.messages;
    const at = lastUserIndex(list);
    const target = at >= 0 ? list[at] : undefined;
    if (!target) return;
    await withdrawRef.current(target.id).catch(reportRetryRefusal);
  }, [reportRetryRefusal]);

  // 主模型额度用完、这一轮换了备用模型：那一轮末尾一行淡色小字（DESIGN.md §61）。
  const fallbackTurns = useFallbackTurns(channel.threadId);

  // 并行后台任务摘要（供输入框上方轻量 ParallelTaskStrip 展示）与直插分诊状态。
  const threadWorkers = useThreadWorkers(channel.threadId);
  const workerAction = useWorkerAction(channel.threadId);
  const parallelTasks = useMemo<ParallelTaskSummary[]>(() => {
    const workers = threadWorkers.data ?? [];
    return workers
      .filter((worker) => ACTIVE_WORKER.includes(worker.status))
      .map((worker) => {
        const ext = worker as WorkerView & {
          originMessageId?: string | null;
          originMessageExcerpt?: string | null;
        };
        return {
          id: worker.id,
          title: worker.title,
          status: worker.status,
          step: worker.step,
          originMessageId: ext.originMessageId ?? null,
          originMessageExcerpt: ext.originMessageExcerpt ?? null,
          resultMessageId: worker.resultMessageId,
          startedAt: worker.startedAt,
          finishedAt: worker.finishedAt,
          canStop: true,
        };
      });
  }, [threadWorkers.data]);
  const handleStopParallelTask = useCallback(
    async (taskId: string) => {
      try {
        await workerAction(taskId, "cancel");
      } catch (error) {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : "停止后台任务失败，请稍后重试。",
        );
      }
    },
    [workerAction],
  );
  const restoredInboxTriage = useRestoredInboxTriage(channel.threadId);
  const [rawTriageByMessageId, setRawTriageByMessageId] = useState<
    ReadonlyMap<string, RestoredInboxTriage>
  >(() => new Map());
  /** 刚刚直插并被后端立即持久化为正式消息（如 delegated_parallel）的瞬态占位，待历史同步拉回同 id 正式消息后自动让位，绝不造成刷新双影。 */
  const [pendingPersistedMessages, setPendingPersistedMessages] = useState<
    ReadonlyMap<string, Message>
  >(() => new Map());
  const [triageClock, setTriageClock] = useState(() => Date.now());

  const recordInboxTriage = useCallback(
    (
      messageId: string,
      body: QueueMessageResponse,
      submittedMessage?: Message,
    ) => {
      const mergedPayload: InboxTriagePayload = {
        ...body.triage,
        ...(body.committedAction !== undefined
          ? { committedAction: body.committedAction }
          : {}),
        ...(body.overrideEligible !== undefined
          ? { overrideEligible: body.overrideEligible }
          : {}),
        ...(body.overrideAction !== undefined
          ? { overrideAction: body.overrideAction }
          : {}),
        ...(body.overrideExpiresAt !== undefined
          ? { overrideExpiresAt: body.overrideExpiresAt }
          : {}),
        ...(body.workerId !== undefined ? { workerId: body.workerId } : {}),
        ...(body.workerTitle !== undefined
          ? { workerTitle: body.workerTitle }
          : {}),
        ...(body.messageId !== undefined ? { messageId: body.messageId } : {}),
      };
      const normalized = normalizeInboxTriage(messageId, mergedPayload, {
        status: body.status,
        steerAction: body.steerAction,
        workerId: body.workerId,
        workerTitle: body.workerTitle,
      });
      const resolvedMessageId = normalized?.messageId ?? messageId;
      if (normalized) {
        setRawTriageByMessageId((prev) => {
          const next = new Map(prev);
          if (resolvedMessageId !== messageId) next.delete(messageId);
          next.set(resolvedMessageId, normalized);
          return next;
        });
      }
      const isDelegated =
        normalized?.committedAction === "delegated_parallel" ||
        normalized?.status === "parallel" ||
        body.status === "delegated" ||
        body.steerAction === "delegated";
      if (isDelegated && submittedMessage) {
        setPendingPersistedMessages((prev) => {
          const next = new Map(prev);
          next.set(resolvedMessageId, {
            ...submittedMessage,
            id: resolvedMessageId,
          });
          return next;
        });
      }
      if (normalized?.taskId || isDelegated) {
        void modelQueryClient.invalidateQueries({
          queryKey: workerKeys.thread(channel.threadId),
        });
        void reconcileStoredTail();
      }
    },
    [channel.threadId, modelQueryClient, reconcileStoredTail],
  );

  /*
   * 运行中直插发消息（无排队槽）：经由 `queueMessage` 走统一收件箱状态与附件生命周期，
   * 消息通过 `inboxQueue` 单一数据源直接落入主对话流，气泡下显示极轻分诊过渡或失败重试操作。
   */
  const queueToServer = useCallback(
    async (draft: ComposerDraft): Promise<"queued" | "send" | "failed"> => {
      if (
        draft.commandIds.includes("side") ||
        /^\/side(?:\s+|$)/i.test(draft.text)
      ) {
        const initialQuestion = draft.text
          .replace(/^\/side(?:\s+|$)/i, "")
          .trim();
        onOpenSideChatRef.current?.(initialQuestion || undefined);
        return "queued";
      }
      const messageId = newId();
      const message = {
        id: messageId,
        role: "user",
        content: toMessageContent(draft.text.trim(), draft.attachments),
        metadata: { createdAt: new Date().toISOString() },
      } as Message;
      setRawTriageByMessageId((prev) => {
        const next = new Map(prev);
        next.set(messageId, {
          messageId,
          status: "detecting",
          canOverride: false,
        });
        return next;
      });
      const outcome = await queueMessage(
        channel.threadId,
        { message, skillIds: draft.commandIds },
        messageId,
        {
          mode: "steer",
          onResponse: (body) => recordInboxTriage(messageId, body, message),
        },
      );
      if (outcome !== "queued") {
        setRawTriageByMessageId((prev) => {
          if (!prev.has(messageId)) return prev;
          const next = new Map(prev);
          next.delete(messageId);
          return next;
        });
      }
      return outcome;
    },
    [channel.threadId, recordInboxTriage],
  );

  const retryInboxItem = useCallback(
    (item: InboxQueuedMessage) => {
      void queueMessage(
        channel.threadId,
        item.message
          ? { message: item.message, skillIds: item.skillIds }
          : item.text,
        item.id,
        {
          mode: "steer",
          onResponse: (body) => recordInboxTriage(item.id, body, item.message),
        },
      ).then((outcome) => {
        if (outcome === "send") {
          const text = item.text.trim();
          if (text) void sayRef.current(text).catch(() => undefined);
        }
      });
    },
    [channel.threadId, recordInboxTriage],
  );

  const sendPausedInboxItem = useCallback(
    (id: string) => {
      void sendPausedMessage(channel.threadId, id).catch((error) => {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : "发送失败，请稍后重试。",
        );
      });
    },
    [channel.threadId],
  );

  const withdrawInboxItem = useCallback(
    (id: string) => {
      void withdrawMessageDetailed(channel.threadId, id).then((res) => {
        if (!res.withdrawn) {
          toast.error(
            res.alreadyRead
              ? "消息已被 AI 读取。"
              : "还未确认撤回，请稍后重试。",
          );
        }
      });
    },
    [channel.threadId],
  );

  const handleTriageOverride = useCallback(
    async (messageId: string, override: TriageOverrideAction) => {
      const response = await tryClient(
        `/api/conversations/threads/${encodeURIComponent(channel.threadId)}/inbox`,
        {
          method: "PATCH",
          body: { id: messageId, action: "triage_override", override },
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: unknown;
          message?: unknown;
          committedAction?: unknown;
          workerId?: unknown;
          workerTitle?: unknown;
          triage?: InboxTriagePayload;
        } | null;
        const serverMessage =
          typeof body?.error === "string" && body.error.trim()
            ? body.error.trim()
            : typeof body?.message === "string" && body.message.trim()
              ? body.message.trim()
              : "";
        if (response.status === 409) {
          // 临界点已被消费或任务已达不可逆阶段：立即优雅收起纠偏胶囊并同步最新状态。
          const updated = normalizeInboxTriage(
            messageId,
            body?.triage || body?.committedAction
              ? {
                  ...body?.triage,
                  ...(body?.committedAction !== undefined
                    ? { committedAction: body.committedAction }
                    : {}),
                  overrideEligible: false,
                }
              : undefined,
            {
              workerId:
                typeof body?.workerId === "string" ? body.workerId : undefined,
              workerTitle:
                typeof body?.workerTitle === "string"
                  ? body.workerTitle
                  : undefined,
            },
          );
          setRawTriageByMessageId((prev) => {
            const next = new Map(prev);
            const existing = prev.get(messageId);
            if (updated) {
              next.set(messageId, { ...updated, canOverride: false });
            } else if (existing) {
              const {
                recommendedOverride: _dropOverride,
                overrideExpiresAt: _dropExp,
                ...rest
              } = existing;
              next.set(messageId, {
                ...rest,
                canOverride: false,
                updatedAt: new Date().toISOString(),
              });
            }
            return next;
          });
          toast.info(
            serverMessage || "该消息已进入执行阶段，已同步最新路由状态。",
          );
          await Promise.all([
            modelQueryClient.invalidateQueries({
              queryKey: workerKeys.thread(channel.threadId),
            }),
            restoreQueue(channel.threadId),
          ]);
          return;
        }
        throw new Error(serverMessage || "切换路由失败，请稍后重试。");
      }
      const body = (await response.json()) as {
        committedAction?: unknown;
        overrideEligible?: unknown;
        overrideAction?: unknown;
        overrideExpiresAt?: unknown;
        triage?: InboxTriagePayload;
        workerId?: unknown;
        workerTitle?: unknown;
      } | null;
      const normalized = normalizeInboxTriage(
        messageId,
        {
          ...body?.triage,
          ...(body?.committedAction !== undefined
            ? { committedAction: body.committedAction }
            : {}),
          overrideEligible: body?.overrideEligible === true,
          ...(body?.overrideAction !== undefined
            ? { overrideAction: body.overrideAction }
            : {}),
          ...(body?.overrideExpiresAt !== undefined
            ? { overrideExpiresAt: body.overrideExpiresAt }
            : {}),
        },
        {
          status: override === "switch_to_parallel" ? "delegated" : "queued",
          steerAction:
            override === "switch_to_parallel" ? "delegated" : "next-step",
          workerId:
            typeof body?.workerId === "string" ? body.workerId : undefined,
          workerTitle:
            typeof body?.workerTitle === "string"
              ? body.workerTitle
              : undefined,
        },
      );
      if (normalized) {
        setRawTriageByMessageId((prev) => {
          const next = new Map(prev);
          next.set(messageId, normalized);
          return next;
        });
      }
      await Promise.all([
        modelQueryClient.invalidateQueries({
          queryKey: workerKeys.thread(channel.threadId),
        }),
        restoreQueue(channel.threadId),
      ]);
    },
    [channel.threadId, modelQueryClient],
  );
  /** 为收件箱补发与移交恢复等非 say 路径统一补齐看门狗，流挂起时及时 detach 避免永久锁死。 */
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversationClient 是模块级网关对象，列上只是声明「这个回调靠它」，不变
  const runBoundedAgentTurn = useCallback(
    async (options: { agent: typeof agent }) => {
      noteRunProgress.current();
      const target = options.agent;
      const runPromise = conversationClient.runAgent(options);
      const lastProgressAt = () =>
        Math.max(
          runProgressAt.current,
          target.lastActivityTimestamp(),
          openToolCallPending(agentRef.current?.messages ?? target.messages)
            ? runProgressAt.current + OPEN_TOOL_CALL_CREDIT_MS
            : 0,
        );
      const race = await raceSendWatchdog(runPromise, {
        afterMs,
        timeoutMs: SEND_REPLY_WATCHDOG_MS,
        lastProgressAt,
      });
      if (race === "timeout") {
        try {
          void conversationClient.stopAgent({ agent: target }).catch(() => {});
        } catch {
          /* stop best-effort */
        }
        void target.detachActiveRun().catch(() => {});
        forceUnlockThread(channel.threadId);
        reportBudgetEvent("SEND_REPLY_HANG");
        void reconcileStoredTail();
        void runPromise.catch(() => undefined);
        throw new Error("回答迟迟没回来，已释放当前等待。请重试或刷新查看。");
      }
      return await runPromise;
    },
    [conversationClient, channel.threadId, reconcileStoredTail],
  );
  const runInboxTurn = useCallback(
    async (options: { agent: typeof agent }) => {
      turnsRef.current += 1;
      setTurnsInFlight(turnsRef.current);
      sendInFlightRef.current = true;
      stopRequestedRef.current = false;
      setRunsInFlight((count) => count + 1);
      try {
        const result = await runBoundedAgentTurn(options);
        if (
          !stopRequestedRef.current &&
          (await persistFailedFrontendResults(
            channel.threadId,
            options.agent.messages,
          ))
        ) {
          turnFailure.current =
            unfinishedTurnReason(options.agent.messages as never, new Set()) ??
            "工具执行失败。";
        }
        return result;
      } finally {
        setRunsInFlight((count) => Math.max(0, count - 1));
        turnsRef.current = Math.max(0, turnsRef.current - 1);
        setTurnsInFlight(turnsRef.current);
        if (turnsRef.current === 0) sendInFlightRef.current = false;
      }
    },
    [runBoundedAgentTurn, channel.threadId],
  );
  useThreadInbox(channel.threadId, agent, runInboxTurn as never, {
    pullServerTurns: false,
    turnRunning: turnsInFlight > 0,
    canFlush: () =>
      turnsRef.current === 0 &&
      !stopRequestedRef.current &&
      turnFailure.current === null,
  });

  /**
   * Component buttons speak as user turns without forcing every transcript card to re-render.
   *
   * The rejection is swallowed HERE rather than left to the void, and that is not a style choice:
   * `say` throws on a failed turn now (see `turnFailure`), and a voided promise with nothing on the
   * end of it is an unhandled rejection — in this repository's test runner, a failure attributed to
   * whichever test happened to be running when it surfaced. There is nothing to restore for this
   * caller either way: the words came from a button inside a rendered card, not from a box somebody
   * is still holding, and the failed turn is already reported by `runError` under the transcript.
   */
  const askFromComponent = useCallback(
    (text: string) => {
      const said = text.trim();
      if (!said) return;
      // 正在回答时：进收件箱走默认插话（§38.1），不再报「代理仍在处理另一个请求」。
      if (turnsRef.current > 0 || agentRef.current.isLiveTurnRunning) {
        void queueMessage(channel.threadId, said, undefined, {
          mode: "steer",
        }).then((outcome) => {
          if (outcome === "send")
            void sayRef.current(said).catch(() => undefined);
        });
        return;
      }
      void sayRef.current(said).catch(() => undefined);
    },
    [channel.threadId],
  );
  // 右栏面板（不在这棵组件树里）里的「问一句」发 chisabot-ask 事件（DESIGN.md §29）：发到当前对话。
  useWindowEvent("chisabot-ask", (event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!detail || typeof detail !== "object") return;
    const { text, targetPath } = detail as {
      text?: unknown;
      targetPath?: unknown;
    };
    if (
      typeof text === "string" &&
      targetPath === composerTargetPath(channel.id) &&
      targetPath === currentChatTargetPath() &&
      keptVisibility.get()
    )
      askFromComponent(text);
  });

  /**
   * Send the create-channel seed once. No waiting of its own: `say` owns that for every turn, and a
   * second copy of the ordering here was the one that could disagree with it.
   */
  useExternalConnection(true, () => {
    const pending = seedRef.current;
    if (!pending) return;
    seedRef.current = null;
    const pendingText =
      typeof pending.content === "string" ? pending.content : "";
    const inheritedAdmission = takeSeedBotCoreAdmission(
      modelQueryClient,
      runtimeAgentId,
      pendingText,
    );

    // 继承 /channel/new 建会话前建立的接纳租约：建会话期间若核心 PUT 先失败，此处严格拦截并展示明确原因。
    void sayRef
      .current(
        pendingText,
        [],
        [],
        undefined,
        undefined,
        inheritedAdmission ?? undefined,
      )
      .catch((error) => {
        if (!turnFailure.current) {
          setRunError(
            error instanceof Error && error.message
              ? error.message
              : "消息未能发送，请重试。",
          );
        }
      })
      .finally(() => {
        inheritedAdmission?.release();
        setSeedSending(false);
      });

    // Keep `seed` in state; transcriptMessages gives it up once the agent holds a user turn.
  });

  /*
   * 挂载时的「接入」不是一轮回答（2026-10-22）。
   *
   * `@conversationClient/core` 的 connect 从开始到回放结束都把 `agent.isRunning` 设成 true（`connectWithoutEventVerification`，
   * 只在那一轮的 finalize 里清掉）。于是每次打开 / 切换机器人 / 从设置回来（留着的那个超过 10 分钟被放掉了），
   * 输入框的发送键先画成「停止机器人」、对话末尾挂一行「思考中」，回放完再收回去——用户看到的就是
   * 「切个机器人像发了一次消息」。更糟的是那个「停止」按下去撤掉的是这一次接入 / 回放本身。
   *
   * 所以把它拆开：接入期间（`joining`）不把 `agent.isRunning` 当成「一轮在回答」；本机真在跑（turnsInFlight /
   * runsInFlight）照旧算忙。接入结束（下面那段 join 的 finally）之后 `agent.isRunning` 若是 true，那就是服务器
   * 真在写（这一段对话在别处被问着），照旧画停止、画思考。兜底 6 秒：接入因为任何原因没有走到 finally
   * （运行时不就绪），也不能让发送键永远不变成停止。
   */
  const [joined, setJoined] = useState(false);
  useTimeout(() => setJoined(true), joined ? null : 6_000);
  /** 这一段对话还在接入（回放 / 读历史）：`agent.isRunning` 这时说的是 connect，不是一轮回答。 */
  const joining = !joined;

  /*
   * 两个事实，分开用（2026-10-22）：
   * - `agentLive`：这条对话**真的**在跑一轮（本机发起的 / 服务器在写 / 有 run 在路上）。决定「发出去还是排队」，
   *   以及能不能重新生成。打开时的 connect 只恢复记录，发送由 joinGate 等它完成。
   * - `chatBusy`：**画给人看的**「机器人在回答」。接入（回放）不算，否则每次切换机器人，发送键都先变成
   *   「停止机器人」、末尾挂一行「思考中」，回放完再收回去；那个「停止」按下去撤掉的是回放本身。
   */
  const liveAgentRunning = agent.isLiveTurnRunning;
  const agentLive =
    (liveAgentRunning && !joining) || turnsInFlight > 0 || runsInFlight > 0;
  // CB-104: a new turn never carries the previous turn's 「停止失败，重试」.
  const agentLiveBefore = useRef(agentLive);
  useExternalConnection(
    `${agentLive ? 1 : 0}\0${objectConnectionKey(stopRequest.clear)}`,
    () => {
      if (agentLive && !agentLiveBefore.current) stopRequest.clear();
      agentLiveBefore.current = agentLive;
    },
  );
  useExternalConnection(
    stopping ? `${objectConnectionKey(agent)}\0${channel.threadId}` : false,
    (_key, signal) => {
      let inFlight = false;
      const check = async () => {
        if (inFlight || signal.aborted) return;
        if (typeof document !== "undefined" && document.hidden) return;
        inFlight = true;
        try {
          const state = await restoreQueue(channel.threadId);
          if (!signal.aborted && state?.running === false) {
            setStopping(false);
            void agent.detachActiveRun();
          }
        } finally {
          inFlight = false;
        }
      };
      const onVisibilityChange = () => {
        if (typeof document !== "undefined" && !document.hidden) {
          void check();
        }
      };
      void check();
      const timer = setInterval(() => void check(), 1500);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
      }
      return () => {
        clearInterval(timer);
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibilityChange);
        }
      };
    },
  );
  const chatBusy =
    seedSending ||
    turnsInFlight > 0 ||
    runsInFlight > 0 ||
    (liveAgentRunning && !joining);
  // 静默 45s 服务端活检兜底（借鉴 CopilotKit/OpenBot watchQuietRun）：
  // 流长期静默时主动向服务端核验 run 存活；服务端已结束立刻 detach 并回读存档，连续 3 次不可达显式收尾。
  useExternalConnection(
    chatBusy && !joining
      ? `quiet-run:${channel.threadId}:${runtimeAgentId}:${objectConnectionKey(agent)}:${objectConnectionKey(reconcileStoredTail)}`
      : false,
    (_key, signal) => {
      let unanswered = 0;
      let probing = false;
      let lastProbeAt = 0;
      const startedAt = Date.now();
      const probeOnce = async () => {
        if (signal.aborted || probing) return;
        const now = Date.now();
        const latestActivity = Math.max(
          startedAt,
          runProgressAt.current,
          agentRef.current.lastActivityTimestamp(),
        );
        if (now - latestActivity < QUIET_RUN_PROBE_MS) {
          unanswered = 0;
          return;
        }
        if (lastProbeAt > 0 && now - lastProbeAt < QUIET_RUN_PROBE_MS) {
          return;
        }
        probing = true;
        lastProbeAt = now;
        try {
          const reply = await Promise.race([
            readSync(runtimeAgentId, channel.threadId).catch(() => null),
            afterMs(QUIET_RUN_PROBE_TIMEOUT_MS).then(() => null),
          ]);
          if (signal.aborted) return;
          const running =
            reply === "unsupported"
              ? "unsupported"
              : reply?.thread && reply.thread.threadId === channel.threadId
                ? reply.thread.running
                : null;
          const decision = decideQuietRunProbeAction(running, unanswered);
          unanswered = decision.nextUnanswered;
          if (decision.kind === "finished") {
            void agentRef.current.detachActiveRun().catch(() => {});
            void reconcileStoredTail();
            void restoreQueue(channel.threadId);
            return;
          }
          if (decision.kind === "unreachable") {
            void agentRef.current.detachActiveRun().catch(() => {});
            reportBudgetEvent("SEND_UNREACHABLE");
            if (awaitingReply.current) {
              failRef.current(CONNECTION_LOST_REASON);
            } else {
              setRunError(CONNECTION_LOST_REASON);
            }
          }
        } finally {
          probing = false;
        }
      };
      const timer = setInterval(() => void probeOnce(), 5_000);
      return () => {
        clearInterval(timer);
      };
    },
  );
  // 机器人还在回复时，「有新版本」的刷新先确认（lib/activity.ts）。
  useReportBusy(`chat:${channel.id}`, chatBusy);
  useExternalConnection(chatBusy ? "busy" : "idle", () => {
    reportChatRunning(chatBusy);
    onBusyChangeRef.current?.(chatBusy);
    return () => {
      reportChatRunning(false);
      onBusyChangeRef.current?.(false);
    };
  });
  const activeMessages = restoring
    ? (early ?? cached ?? EMPTY_MESSAGES)
    : agent.messages;
  const activeMessagesLength = activeMessages.length;
  const activeMessagesTailId = activeMessages.at(-1)?.id;
  const activeStructuralVersion = restoring ? 0 : agent.structuralVersion();
  const heldView = useMemo(
    () => {
      void activeMessagesLength;
      void activeMessagesTailId;
      void activeStructuralVersion;
      return hideHeldSupplements(
        transcriptMessages(activeMessages, seed),
        heldIds,
        stoppedTurns,
      );
    },
    [
      activeMessages,
      activeMessagesLength,
      activeMessagesTailId,
      activeStructuralVersion,
      seed,
      heldIds,
      stoppedTurns,
    ],
  );
  // 运行中直插消息直接以正式用户气泡落流（正式历史消息优先，按 messageId 严格去重，彻底消除刷新双影）。
  const displayMessages = useMemo(() => {
    const base = heldView.messages;
    if (inboxQueue.length === 0 && pendingPersistedMessages.size === 0) {
      return base;
    }
    const seen = new Set(base.map((message) => message.id));
    const extras: Message[] = [];
    for (const item of inboxQueue) {
      if (item.kind === "worker_result" || seen.has(item.id)) continue;
      seen.add(item.id);
      extras.push(
        item.message ??
          ({ id: item.id, role: "user", content: item.text } as Message),
      );
    }
    for (const [id, message] of pendingPersistedMessages) {
      if (seen.has(id)) continue;
      seen.add(id);
      extras.push(message);
    }
    return extras.length > 0 ? [...base, ...extras] : base;
  }, [heldView.messages, inboxQueue, pendingPersistedMessages]);
  const directDeliveryByMessageId = useMemo(() => {
    if (inboxQueue.length === 0) return undefined;
    const map = new Map<string, DirectDeliveryState>();
    for (const item of inboxQueue) {
      if (item.kind === "worker_result") continue;
      if (item.status === "failed") {
        map.set(item.id, {
          status: "failed",
          ...(item.error ? { error: item.error } : {}),
          retryLabel: "重试",
          withdrawLabel: "撤回",
          onRetry: () => retryInboxItem(item),
          onWithdraw: () => withdrawInboxItem(item.id),
        });
      } else if (item.status === "paused") {
        map.set(item.id, {
          status: "paused",
          retryLabel: "发送这条",
          withdrawLabel: "撤回",
          onRetry: () => sendPausedInboxItem(item.id),
          onWithdraw: () => withdrawInboxItem(item.id),
        });
      } else {
        map.set(item.id, {
          status: "pending",
          withdrawLabel: "撤回",
          onWithdraw: () => withdrawInboxItem(item.id),
        });
      }
    }
    return map.size > 0 ? map : undefined;
  }, [inboxQueue, retryInboxItem, sendPausedInboxItem, withdrawInboxItem]);
  // 合并收件箱恢复出的非终态分诊元数据与当前会话实时分诊结果，并在纠偏窗口到期时自动收敛按钮。
  const mergedTriageByMessageId = useMemo(() => {
    if (restoredInboxTriage.size === 0 && rawTriageByMessageId.size === 0) {
      return null;
    }
    const merged = new Map<string, RestoredInboxTriage>();
    for (const [id, info] of restoredInboxTriage) {
      merged.set(id, info);
    }
    for (const [id, info] of rawTriageByMessageId) {
      merged.set(id, info);
    }
    return merged;
  }, [restoredInboxTriage, rawTriageByMessageId]);
  const nextTriageExpiryDelayMs = useMemo(() => {
    if (!mergedTriageByMessageId) return null;
    let soonest = Number.POSITIVE_INFINITY;
    for (const info of mergedTriageByMessageId.values()) {
      if (
        info.canOverride &&
        typeof info.overrideExpiresAt === "number" &&
        info.overrideExpiresAt > triageClock
      ) {
        soonest = Math.min(soonest, info.overrideExpiresAt - triageClock);
      }
    }
    return Number.isFinite(soonest) ? Math.max(50, soonest + 20) : null;
  }, [mergedTriageByMessageId, triageClock]);
  useTimeout(() => setTriageClock(Date.now()), nextTriageExpiryDelayMs);

  // 低置信分诊提示在对应并行任务终态或主线程完成回复后自动收敛退出，避免历史流堆积过期操作钮。
  const effectiveTriageByMessageId = useMemo(() => {
    if (!mergedTriageByMessageId || mergedTriageByMessageId.size === 0) {
      return undefined;
    }
    const workerById = new Map(
      (threadWorkers.data ?? []).map((worker) => [worker.id, worker]),
    );
    const indexById = new Map<string, number>();
    for (let idx = 0; idx < displayMessages.length; idx += 1) {
      indexById.set(displayMessages[idx].id, idx);
    }
    const next = new Map<string, MidTurnTriageInfo>();
    for (const [messageId, info] of mergedTriageByMessageId) {
      if (info.status === "parallel" && info.taskId) {
        const worker = workerById.get(info.taskId);
        if (worker && !ACTIVE_WORKER.includes(worker.status)) {
          continue;
        }
      } else if (info.status !== "detecting" && !chatBusy) {
        const at = indexById.get(messageId);
        if (
          at !== undefined &&
          displayMessages
            .slice(at + 1)
            .some(
              (message) =>
                message.role === "assistant" &&
                typeof message.content === "string" &&
                message.content.trim().length > 0,
            )
        ) {
          continue;
        }
      }
      const expired =
        typeof info.overrideExpiresAt === "number" &&
        info.overrideExpiresAt <= triageClock;
      if (expired && info.canOverride) {
        const {
          recommendedOverride: _dropOverride,
          overrideExpiresAt: _dropExp,
          committedAction: _dropAction,
          ...rest
        } = info;
        next.set(messageId, { ...rest, canOverride: false });
      } else {
        const {
          overrideExpiresAt: _dropExp,
          committedAction: _dropAction,
          ...publicInfo
        } = info;
        next.set(messageId, publicInfo);
      }
    }
    return next.size > 0 ? next : undefined;
  }, [
    mergedTriageByMessageId,
    threadWorkers.data,
    displayMessages,
    chatBusy,
    triageClock,
  ]);
  /*
   * 对话里的选项卡片（CB-090）要知道「这张界面之后用户说了什么」：读一份随渲染更新的引用，函数本身不变，
   * 不会因为新消息让整列卡片的 context 变一次。
   */
  const activeMessagesRef = useRef(activeMessages);
  activeMessagesRef.current = activeMessages;
  const replyAfter = useCallback(
    (toolCallId: string) =>
      replyAfterToolCall(activeMessagesRef.current, toolCallId),
    [],
  );
  useExternalConnection(
    `${runtimeAgentId}\0${objectConnectionKey(activeMessages)}\0${chatBusy ? 1 : 0}`,
    () => {
      syncComputerMessages(runtimeAgentId, activeMessages, chatBusy);
    },
  );
  // 头像变形（DESIGN.md §81）：在跑工具 = working，在跑但没有工具 = thinking；左栏那一行和资料页读这个。
  const liveActivity = activityOf(
    activeMessages,
    chatBusy,
    // 手动停止或出错结束的一轮不跳「做完了」（DESIGN.md §81）。
    stopping || runError !== null,
  );
  const shouldPublishTelemetry = chatBusy || stopping || runError !== null;
  const liveTelemetry = useMemo(
    () =>
      shouldPublishTelemetry
        ? deriveBotLiveTelemetry({
            messages: activeMessages,
            busy: chatBusy,
            stopping,
            runError,
          })
        : null,
    [shouldPublishTelemetry, activeMessages, chatBusy, stopping, runError],
  );
  const stopTaskRef = useRef(stopTask);
  stopTaskRef.current = stopTask;
  useExternalConnection(`${runtimeAgentId}\0${liveActivity ?? ""}`, () =>
    publishBotActivity(runtimeAgentId, liveActivity),
  );
  useExternalConnection(runtimeAgentId, () => () => {
    publishBotTelemetry(runtimeAgentId, null);
  });
  const wasChatBusyRef = useRef(false);
  const telemetrySig = liveTelemetry
    ? `${liveTelemetry.phase}\0${liveTelemetry.toolCategory ?? ""}\0${liveTelemetry.turnPromptExcerpt ?? ""}\0${liveTelemetry.hadTools ? 1 : 0}\0${liveTelemetry.doneLabel ?? ""}\0${liveTelemetry.interruptedKind ?? ""}\0${liveTelemetry.errorTitle ?? ""}\0${liveTelemetry.recentSteps.join("\u001f")}`
    : "";
  useExternalConnection(`${runtimeAgentId}\0${telemetrySig}`, () => {
    if (liveTelemetry) {
      wasChatBusyRef.current =
        chatBusy && liveTelemetry.interruptedKind === null;
      publishBotTelemetry(runtimeAgentId, liveTelemetry);
      return;
    }
    if (wasChatBusyRef.current) {
      wasChatBusyRef.current = false;
      recordCompletedBotTelemetry(
        runtimeAgentId,
        deriveBotLiveTelemetry({
          messages: activeMessagesRef.current,
          busy: false,
        }),
      );
    }
    publishBotTelemetry(runtimeAgentId, null);
  });
  useExternalConnection(
    chatBusy ? `stop:${runtimeAgentId}` : false,
    () => registerBotStopHandler(runtimeAgentId, () => stopTaskRef.current()),
  );
  const canResend = !agentLive && channel.active && !restoring && !sendLocked;
  const retryTaskRef = useRef<() => void>(() => {});
  retryTaskRef.current = () => {
    setRunError(null);
    void regenerate().catch(reportRetryRefusal);
  };
  const clearErrorRef = useRef<() => void>(() => {});
  clearErrorRef.current = () => {
    setRunError(null);
  };
  useExternalConnection(
    canResend && lastUserIndex(activeMessages) >= 0
      ? `retry:${runtimeAgentId}`
      : false,
    () =>
      registerBotRetryHandler(
        runtimeAgentId,
        () => retryTaskRef.current(),
        () => clearErrorRef.current(),
      ),
  );
  const canWithdrawLast =
    canResend &&
    !turnAnswered(heldView.messages) &&
    lastUserIndex(heldView.messages) >= 0;
  const messageActions = useMemo(
    () => ({
      canAct: canResend,
      regenerate,
      edit: editAndResend,
      withdraw,
      selectBranch: selectBranchAction,
    }),
    [canResend, regenerate, editAndResend, withdraw, selectBranchAction],
  );
  /*
   * 流式时这个组件每个 token 都重渲（它订阅 agent.messages）。输入框那一排控件只认这几个原始值，
   * 元素和数组在这里按值缓存，配合 Composer / ContextMeter 等的 memo，token 不再穿过输入框
   * （jank FIX-PLAN §5 / P2-1）。
   */
  const channelActive = channel.active;
  const channelThreadId = channel.threadId;
  const modelControl = useMemo(
    () => (
      <span className="glass-composer-model-pills inline-flex min-w-0 shrink-0 items-center gap-1.5">
        <BotCorePill agentId={runtimeAgentId} disabled={!channelActive} />
        <ModelPicker agentId={runtimeAgentId} disabled={!channelActive} />
      </span>
    ),
    [runtimeAgentId, channelActive],
  );
  const [voiceCallOpen, setVoiceCallOpen] = useState(false);
  const voiceCallPresence = usePresenceMount(voiceCallOpen, DURATION_MS.exit);
  const leadingControl = useMemo(
    () => (
      <span className="glass-composer-leading-pills inline-flex items-center gap-1">
        <PermissionChip agentId={runtimeAgentId} disabled={!channelActive} />
        <VoiceCallTriggerButton
          disabled={!channelActive}
          onOpen={() => setVoiceCallOpen(true)}
        />
      </span>
    ),
    [runtimeAgentId, channelActive],
  );
  const contextControl = useMemo(
    () => (
      <ContextMeter
        agentId={runtimeAgentId}
        running={chatBusy}
        threadId={channelThreadId}
      />
    ),
    [runtimeAgentId, chatBusy, channelThreadId],
  );
  const agentOptions = useMemo(
    () => toAgentOptions(agentProfiles, channel.agentIds),
    [agentProfiles, channel.agentIds],
  );
  const noticeCallbacksRef = useRef({
    retryHistoryRead,
    say,
    activity,
    runBoundedAgentTurn,
  });
  useLayoutEffect(() => {
    noticeCallbacksRef.current = {
      retryHistoryRead,
      say,
      activity,
      runBoundedAgentTurn,
    };
  });
  const handleRetryHistoryRead = useCallback(
    () => noticeCallbacksRef.current.retryHistoryRead(),
    [],
  );
  const handlePendingQuestionAnswer = useCallback(
    (response: string) => noticeCallbacksRef.current.say(response, [], []),
    [],
  );
  const handleHandoffResumeRun = useCallback(async () => {
    setRunsInFlight((count) => count + 1);
    try {
      await noticeCallbacksRef.current.runBoundedAgentTurn({
        agent: agentRef.current,
      });
    } finally {
      setRunsInFlight((count) => Math.max(0, count - 1));
    }
  }, []);
  const handleToolOutcomeResolved = useCallback((continued: boolean) => {
    if (continued) {
      turnFailure.current = null;
      setRunError(null);
    }
    noticeCallbacksRef.current.activity.kick();
  }, []);
  const transcriptNotice = useMemo(
    () =>
      historyNotice ? (
        <HistoryNotice
          onRetry={
            historyNotice === HISTORY_UNAVAILABLE_NOTICE
              ? handleRetryHistoryRead
              : undefined
          }
          text={historyNotice}
        />
      ) : null,
    [historyNotice, handleRetryHistoryRead],
  );
  const noticeReady = isReady && !restoring;
  const handoffNoticeReady = noticeReady && channelActive;
  const notice = useMemo(
    () => (
      /*
       * Two things can be worth saying at once — a deleted coworker and a history with holes in
       * it — and they are independent, so neither is an `else` for the other.
       */
      <>
        {/* 机器人在这个对话里问的问题：回答框就放在输入框上面（DESIGN.md §110），
            侧栏那个数点进来之后原来没有任何可做的事。 */}
        <PendingQuestion
          channelId={channel.id}
          onAnswer={handlePendingQuestionAnswer}
        />
        <HandoffResumeNotice
          botId={runtimeAgentId}
          agent={agent}
          ready={handoffNoticeReady}
          run={handleHandoffResumeRun}
        />
        <ToolOutcomeNotice
          agent={agent}
          ready={noticeReady}
          onResolved={handleToolOutcomeResolved}
        />
        {channelActive ? null : (
          <p className="pb-2 text-sm text-muted-foreground break-words" role="status">
            {"这个机器人已被删除。对话还能看，但它不会再回复。"}
          </p>
        )}
      </>
    ),
    [
      channel.id,
      runtimeAgentId,
      agent,
      handoffNoticeReady,
      noticeReady,
      channelActive,
      handlePendingQuestionAnswer,
      handleHandoffResumeRun,
      handleToolOutcomeResolved,
    ],
  );

  return (
    // Activity renderers resolve their agent through this SDK context. It must match useAgent's
    // channel instance so an action continues this thread instead of looking for a default agent.
    <ConversationScopeProvider
      agentId={channelAgentId}
      botId={runtimeAgentId}
      threadId={channel.threadId}
    >
      <ConversationProvider ask={askFromComponent} replyAfter={replyAfter}>
        <MessageActionsContext value={messageActions}>
          <div className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
            {freshDraft && displayMessages.length === 0 && draftProfile ? (
              /*
               * 草稿对话还没说话：接着画新话题页那块机器人名片（同一套 `.chat-intro`），底距联动 `--chat-composer-h`。
               */
              <div
                className="chat-intro"
                style={{
                  animation: "none",
                  bottom: "calc(var(--chat-composer-h, 76px) + 16px)",
                }}
              >
                <div
                  className="chat-intro-ava-frame lg-card lg-surface"
                  data-surface="panel"
                >
                  <ChannelAvatar participantIds={[draftProfile.id]} size={48} />
                </div>
                <p className="chat-intro-name">{draftProfile.name}</p>
                {draftProfile.title ? (
                  <p className="chat-intro-sub">{draftProfile.title}</p>
                ) : null}
              </div>
            ) : null}
            <ConversationView
              agentId={runtimeAgentId}
              modelControl={modelControl}
              leadingControl={leadingControl}
              contextControl={contextControl}
              sendBlocked={sendLocked}
              agents={agentOptions}
              channelId={channel.id}
              draftKey={channel.id}
              scrollKey={channel.id}
              /*
               * THE TURN, not the run. `say` waits for the runtime agent and the join before a run starts,
               * and `agent.isRunning` alone leaves that gap unmarked — which is the one moment the
               * "Thinking" line exists for. Same value as `pending`, deliberately.
               */
              busy={chatBusy}
              threadLive={threadLive}
              joining={joining}
              reconnecting={connectionStatus === "reconnecting"}
              // The `/` menu exposes built-in `/side` plus skills granted to this Bot.
              commands={composerCommands}
              // Readiness is handled by `say`; deletion is the only disabled-chat state.
              disabled={!channel.active}
              messages={displayMessages}
              parallelTasks={parallelTasks}
              onStopParallelTask={handleStopParallelTask}
              triageByMessageId={effectiveTriageByMessageId}
              directDeliveryByMessageId={directDeliveryByMessageId}
              onTriageOverride={handleTriageOverride}
              hasEarlierHistory={hasEarlierHistory}
              earlierHistoryLoading={earlierHistoryLoading}
              earlierHistoryFailed={earlierHistoryFailed}
              onLoadEarlierHistory={loadEarlierHistory}
              onLoadMessageWindow={loadMessageWindow}
              transcriptNotice={transcriptNotice}
              notice={notice}
              onSubmit={async (draft) => {
                if (
                  draft.commandIds.includes("side") ||
                  /^\/side(?:\s+|$)/i.test(draft.text)
                ) {
                  const initialQuestion = draft.text
                    .replace(/^\/side(?:\s+|$)/i, "")
                    .trim();
                  onOpenSideChatRef.current?.(initialQuestion || undefined);
                  return;
                }
                const admission = beginBotCoreAdmission(
                  modelQueryClient,
                  runtimeAgentId,
                );
                try {
                  assertModelSelectionNotSaving(
                    modelQueryClient,
                    runtimeAgentId,
                  );
                  await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
                    sinceSeq: admission.seq,
                  });
                  // `draft.agentId` carries the @mentioned coworker, but nothing routes on it yet: this
                  // channel is pinned to one `runtimeAgentId` for the life of its thread, so honouring a
                  // per-message mention is a change to that binding, not to the composer.
                  //
                  // `commandIds` are the `/` chips that survived into the send, in the order they were
                  // typed. Resolved against the same list the menu was built from, so a chip left over from
                  // a skill that has since been revoked resolves to nothing rather than to a stale
                  // instruction — the menu is refetched, and this reads from it.
                  const skillInstructions = draft.commandIds
                    .map(
                      (id) =>
                        skillCommands.find((command) => command.id === id)
                          ?.prompt,
                    )
                    .filter((instruction): instruction is string =>
                      Boolean(instruction),
                    );

                  // §94.7：提交这一刻机器人还在回答 → 这一句是接着聊，不翻页。busy 在按下发送的同时就变 true，
                  // 等这条消息落地、出现在列表里时它已经是 true 了，那时候再判会把每一次发送都当成「回答中」。
                  noteSendWhileBusy(agentLive);
                  const openQuestions = (
                    modelQueryClient.getQueryData<ApprovalInboxData>([
                      "approvals",
                    ])?.questions ?? []
                  ).filter(
                    (q) =>
                      (q.channelId === channel.id ||
                        q.threadId === channel.threadId) &&
                      q.initiatorKind !== "responsibility",
                  );
                  if (openQuestions.length > 0) {
                    void Promise.all(
                      openQuestions.map((q) =>
                        dismissPersonQuestion(q.id).catch(() => null),
                      ),
                    ).then(() => {
                      void modelQueryClient.invalidateQueries({
                        queryKey: ["approvals"],
                      });
                      void modelQueryClient.invalidateQueries({
                        queryKey: botLifecycleKeys.all,
                      });
                    });
                  }
                  await say(
                    draft.text,
                    skillInstructions,
                    draft.attachments,
                    undefined,
                    undefined,
                    admission,
                  );
                } finally {
                  admission.release();
                }
              }}
              /**
               * Stop through the core so the abort signal reaches frontend tools; `say` repairs any
               * unanswered tool call before the next turn.
               */
              onStop={stopTask}
              /*
               * The turn, not the run. A browser action ends one run and starts another, and telling the
               * conversation it is idle in between is what would drain a parked correction into the
               * middle of an answer: a second turn racing the first on one thread, with a fabricated
               * result stitched over a tool call that is still executing.
               */
              pending={agentLive}
              /*
               * A channel outlives its turns, so it is the screen where waiting is worth offering. A
               * correction typed mid-answer is held here, in this tab, and runs as one follow-up turn the
               * moment this one is over — including when it is over because somebody pressed the button
               * above.
               */
              queueWhileBusy
              restoring={restoring || retryingHistory}
              hydrating={restoring}
              /*
               * The turn, not only the run. DOG-01：`/run` 被拖住时 runsInFlight 已加、但主线程可能来不及
               * 重绘；更要紧的是 joinGate / panelAuthoring 空档里还没有 run——这时也必须能按停止取消发送，
               * 不能干等 watchdog。Stop 在无 abortController 时仍清 awaitingReply + stopAgent（best-effort）。
               *
               * `chatBusy` 而不是 `agent.isRunning`：打开 / 切换机器人时 connect 期间也是 true，那时按停止
               * 撤掉的是回放本身（见上面的 `joining`）。
               */
              stoppable={chatBusy}
              /*
               * At the END OF THE TRANSCRIPT rather than above the composer, which is where this used to
               * be. A turn that ends without an answer leaves a gap exactly where the reply was going to
               * appear, and the person is already looking at it; an explanation in the composer area is a
               * different part of the screen from the thing it explains.
               *
               * `runError` carries whatever ended the turn, in that thing's own words. A Bot that stopped
               * streaming says so, because the deployment's stall watchdog writes that sentence into the
               * run before closing it; see server/src/channels/stall-guard.ts.
               */
              stopped={runError ?? undefined}
              stoppedTurns={heldView.stops}
              stopping={stopping}
              stopFailed={stopRequest.failed}
              onRetryStop={retryStop}
              fallbacks={fallbackTurns}
              lastSentAt={lastSentAt}
              queueToServer={queueToServer}
              /*
               * The retry resends the restored draft, which adds the message again. Take the failed
               * turn's copy out first, but only when nothing came back under it: a partial answer is
               * part of the conversation and stays.
               */
              onRetryTurn={() => {
                // An admitted command is retried from its stored turn, including a failure
                // before the first token. Its original draft has already been sent.
                const current = agentRef.current;
                const lastUser = current.messages.findLast(
                  (message) => message.role === "user",
                );
                if (
                  !turnAnswered(current.messages) &&
                  !(lastUser && current.isCommandAccepted(lastUser.id))
                )
                  return false;
                void regenerate().catch(reportRetryRefusal);
                return true;
              }}
              onRetryUnanswered={retryUnanswered}
              onWithdrawTurn={canWithdrawLast ? withdrawUnanswered : undefined}
              onBeforeRetry={() => {
                const target = agentRef.current;
                const list = target.messages;
                let lastUser = -1;
                for (let i = list.length - 1; i >= 0; i -= 1) {
                  if (list[i]?.role === "user") {
                    lastUser = i;
                    break;
                  }
                }
                if (lastUser < 0) return;
                const answered = list
                  .slice(lastUser + 1)
                  .some(
                    (message) =>
                      message.role === "assistant" || message.role === "tool",
                  );
                if (answered) return;
                target.setMessages(list.slice(0, lastUser) as typeof list);
                setRunError(null);
              }}
            />
            {voiceCallPresence.mounted ? (
              <VoiceCallSheet
                botId={runtimeAgentId}
                botName={draftProfile?.name}
                channelId={channel.id}
                onCallEnded={() => {
                  void queryClient.invalidateQueries({
                    queryKey: channelKeys.all,
                  });
                }}
                onOpenChange={setVoiceCallOpen}
                open={voiceCallOpen}
              />
            ) : null}
          </div>
        </MessageActionsContext>
      </ConversationProvider>
    </ConversationScopeProvider>
  );
}

/**
 * 会话顶部（不是输入框上方）的一句历史提示；读不到时带「重试」按钮。按钮走 DESIGN.md 的按钮状态机：
 * 重试中… → 已加载 / 仍无法加载。
 */
function HistoryNotice({
  text,
  onRetry,
}: {
  text: string;
  onRetry?: () => Promise<boolean>;
}) {
  const retry = useAsyncAction(
    async () => {
      if (!onRetry) return;
      if (!(await onRetry())) throw new Error("仍无法加载");
    },
    { errorToast: false },
  );
  return (
    <div
      className="chat-history-notice lg-surface"
      data-surface="bubble"
      role="status"
    >
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">{text}</span>
      {onRetry ? (
        <Button
          feedback={{
            pending: "重试中…",
            success: "已加载",
            error: "仍无法加载",
          }}
          onClick={() => void retry.run()}
          size="sm"
          state={retry.state}
          type="button"
          variant="outline"
        >
          {"重试"}
        </Button>
      ) : null}
    </div>
  );
}

/** 最后一条用户消息之后已经有回答或工具调用（这一轮机器人已经接着它做了事）。 */
export function turnAnswered(list: readonly Message[]): boolean {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (!message) continue;
    if (message.role === "user") return false;
    if (message.role === "assistant" || message.role === "tool") return true;
  }
  return false;
}

/**
 * 一次在飞的工具调用替整轮「作证」多久。前端工具有 frontend-tool-activity 的 15 分钟额度；
 * 服务端工具（device_run_shell 最长 620s、后台持有的 computer 调用、MCP）在飞时 AG-UI 流一个字节
 * 都不出，以前没有任何证言——一条超过看门狗静默上限（180s）的设备命令必被掐死（在 PC 上喂
 * `devin login` 的 code 实测连环失败，命令其实还在跑）。对齐同一口径：在飞就从调用开始再授
 * `MAX_TOOL_CREDIT_MS`；更久才算真卡死，静默重新累计照常兜底，只是晚点报。
 */
export const OPEN_TOOL_CALL_CREDIT_MS = 15 * 60_000;

/**
 * 消息里现在有没有「发起了、结果还没回来」的工具调用。
 *
 * 倒序扫：先收集调用之后到的 tool 结果 id，碰到发出调用的那条 assistant 就判定（它的调用
 * 若都有结果，说明在飞的不是这条——更老的空洞是历史遗留，由修复层管，不算本轮在飞）；
 * 碰到 user 说明调用的结果不可能跨过来（结果先于下一轮），同样没有在飞。
 */
export function openToolCallPending(list: readonly Message[]): boolean {
  const answered = new Set<string>();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (!message) continue;
    if (message.role === "tool") {
      if (typeof message.toolCallId === "string")
        answered.add(message.toolCallId);
      continue;
    }
    if (message.role === "assistant") {
      return (message.toolCalls ?? []).some(
        (call) => call.id != null && !answered.has(call.id),
      );
    }
    if (message.role === "user") return false;
  }
  return false;
}

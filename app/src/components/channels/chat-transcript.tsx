import type { Message } from "@ag-ui/core";
import { useQuery } from "@tanstack/react-query";
import {
  memo,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { VirtualizerHandle } from "virtua";
import { RestoringTranscript } from "@/components/channels/restoring-transcript";
import {
  TranscriptFindControls,
  type VirtualCell,
  VirtualTranscriptRows,
} from "@/components/channels/virtual-transcript";
import { AssistantSelectionBar } from "@/components/chat/assistant-selection-bar";
import {
  confirmResumeId,
  LooseConfirmCards,
  ToolCallConfirmCards,
} from "@/components/chat/confirm-card";
import { jumpToQuotedMessage } from "@/components/chat/reply-quote";
import {
  hasVisibleWorkRow,
  markTurnRunEnded,
  turnStartedAt,
} from "@/components/chat/work-card";
import { ActivityJumpButton } from "@/components/computer/activity-jump-button";
import { ChatActivity } from "@/components/panels/chat-activity";
import { writeClipboard } from "@/components/ui/copy-button";
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { toast } from "@/components/ui/toast";
import {
  useElementEvent,
  useExternalConnection,
  useWindowEvent,
} from "@/hooks";
import { approvalInboxOptions } from "@/lib/approvals";
import { speechStatusQueryOptions } from "@/lib/audio/speech";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import { UNANSWERED_TURN_REASON } from "@/lib/chat/friendly-error";
import type { SentAtReading } from "@/lib/chat/send-scroll";
import {
  MOUNT_ALL_HISTORY_EVENT,
  windowMarks,
} from "@/lib/chat/tail-first-paint";
import { useShowThinking } from "@/lib/chat/thinking-visibility";
import { useToolActivityVisible } from "@/lib/chat/tool-activity";
import {
  assignToolCallRequests,
  buildToolCallBindings,
  type ToolCallBindingRequest,
  ToolCallBindingsProvider,
} from "@/lib/chat/tool-call-binding";
import type { TranscriptDataLayer } from "@/lib/chat/transcript-data-layer";
import { threadUi } from "@/lib/chat/ui-memory";
import { useTailFirstMount } from "@/lib/chat/use-tail-first-mount";
import { splitVirtualTail } from "@/lib/chat/virtual-transcript";
import { useVirtualTranscript } from "@/lib/chat/virtual-transcript-flag";
import { isWorkCall, summarizeWork } from "@/lib/chat/work-steps";
import { JUMP_TO_TOOL_CALL } from "@/lib/computers/activity-jump";
import { useThreadConfirmations } from "@/lib/confirmations";
import { objectConnectionKey } from "@/lib/connection-key";
import { isEditableUserText } from "@/lib/conversations/regenerate";
import { useRenderUiPreload } from "@/lib/conversations/render-ui-preload";
import type {
  StatusOverlayItem,
  TurnHandoffRecord,
} from "@/lib/conversations/thread-inbox";
import {
  ReportBrokenChatImageContext,
  useActivityRenderers,
  useToolRenderers,
} from "@/lib/conversations/tool-renderers";
import type { WorkerView } from "@/lib/conversations/workers";
import { useHotkey } from "@/lib/hotkeys/use-hotkey";
import { t, useT } from "@/lib/i18n";
import { preferredScrollBehavior, smoothScrollIntoView } from "@/lib/motion";
import { canonicalChatFilePath } from "@/lib/rich-previews/files";
import { collapseScheduleRuns } from "@/lib/schedule-fired";
import type {
  MidTurnTriageInfo,
  TriageOverrideAction,
} from "../../../../shared/interaction-protocol";
import {
  BrowserActivity,
  groupBrowserSteps,
  type TranscriptItem,
} from "./browser-activity";
import { toVisibleChatItems } from "./chat-messages";
import { Arriving } from "./transcript/arriving";
import {
  AssistantNoAnswerBubble,
  AssistantTailBubble,
} from "./transcript/assistant-bubbles";
import {
  buildLegacyQuoteIndex,
  findTextOf,
  lookupLegacyQuotedMessageId,
} from "./transcript/legacy-quotes";
import type { SendMode } from "./transcript/settle-at-end";
import {
  createFirstPaintDelays,
  DETACH_PIN_EVENT,
  SettleAtEnd,
} from "./transcript/settle-at-end";
import {
  isCompactionActivityItem,
  TranscriptActivity,
  TranscriptToolCall,
} from "./transcript/transcript-activity";
import { TranscriptAttachments } from "./transcript/transcript-attachments";
import {
  EMPTY_ANCHORS,
  EMPTY_MARKS,
  useFreshAnchor,
  useOpeningWindow,
} from "./transcript/transcript-hooks";
import {
  TranscriptMessage,
  TtsReadyContext,
} from "./transcript/transcript-message";
import type { DirectDeliveryState } from "./transcript/transcript-rows";
import {
  bottomPill,
  StatusCheckOverlayRow,
  TurnInterruptedMarker,
  VisibleApprovalPoll,
} from "./transcript/transcript-rows";
import {
  anchorRowIds,
  assertNever,
  isCoupledAttachmentAt,
  isPersonSentMessage,
  turnIsLive,
  turnOf,
  unansweredTurn,
} from "./transcript/transcript-turns";
import type { DrawsCard } from "./transcript/turn-compaction";
import { compactTurns, toolDrawsCard } from "./transcript/turn-compaction";
import { TurnHandoffChip } from "./transcript/turn-handoff-chip";

export { MessageTimestamp } from "@/components/chat/message-footer";
export { Stopped } from "./transcript/assistant-bubbles";
export type { LegacyQuoteIndex } from "./transcript/legacy-quotes";
export {
  buildLegacyQuoteIndex,
  findTextOf,
  normalizeQuoteWhitespace,
} from "./transcript/legacy-quotes";
export type { MemoryPillItem } from "./transcript/memory-pills";
export { SETTLE_AFTER_HYDRATE_MS } from "./transcript/settle-at-end";
export {
  COMPACTION_ACTIVITY_TYPE,
  isHostAccessRefusal,
  UnfinishedTool,
} from "./transcript/transcript-activity";
export {
  isServableAttachmentUrl,
  sameAttachmentRow,
  TranscriptAttachments,
} from "./transcript/transcript-attachments";
export { FRESH_ANCHOR_MS } from "./transcript/transcript-hooks";
export {
  sameTranscriptMessage,
  TranscriptMessage,
} from "./transcript/transcript-message";
export type { DirectDeliveryState } from "./transcript/transcript-rows";
export { serverRowKind } from "./transcript/transcript-rows";
export {
  anchorRowIds,
  isPersonSentMessage,
  turnIsLive,
  unansweredTurn,
} from "./transcript/transcript-turns";
export type {
  CardItem,
  DrawsCard,
  TurnProcessEntry,
  WorkEntry,
} from "./transcript/turn-compaction";
export { compactTurns, toolDrawsCard } from "./transcript/turn-compaction";

type ChatTranscriptProps = {
  busy?: boolean;
  /**
   * 服务端说这一段对话还在跑（inbox running；用户停止 / 停滞留下的 paused 不算，等审批另看审批收件箱）。
   * 打开一段正在进行的对话时，历史往往先到、`busy` 后变 true：若只靠 busy 和列表形状，
   * 会把这一轮当成已结束，首帧挂「这一轮没有回答 / 重试」，要等下一条事件才出干活卡
   * （QA #519 P2-2）。服务端说还在跑时，首帧就按进行中画，绝不挂「没有回答」。
   */
  threadLive?: boolean;
  /**
   * 这段对话还在接入。接入期间 `busy` 为 false（connect 的 isRunning 不算在回答），
   * 不要把这时的列表记成「已结束」，否则接入结束、服务器其实还在跑时 live 会卡住。
   */
  joining?: boolean;
  reconnecting?: boolean;
  /** 这段对话的机器人：在想 / 在干活那一行用它的形象头像代替三个点（DESIGN.md §81）。 */
  agentId?: string;
  /** 滚动位置记在哪（DESIGN.md §88）：频道 id。 */
  scrollKey?: string;
  /** Comma-separated `/` command names, used to tell a skill chip from a leading slash. */
  commandNames?: string;
  messages: ReadonlyArray<Readonly<Message>>;
  /** 运行中直插用户消息的阶段自适应分诊状态映射（按 messageId 索引）。 */
  triageByMessageId?: ReadonlyMap<string, MidTurnTriageInfo>;
  /** 未落库直插 / 失败 / 暂停用户消息的原位状态与重试/撤回操作映射（彻底替代旧虚线排队槽）。 */
  directDeliveryByMessageId?: ReadonlyMap<string, DirectDeliveryState>;
  /** 低置信分诊 1 键纠偏回调（调用后端 `PATCH .../inbox` `triage_override`）。 */
  onTriageOverride?: (
    messageId: string,
    override: TriageOverrideAction,
  ) => Promise<void> | void;
  /** 点击引用锚点跳转定位后的可选通知回调。 */
  onJumpToMessage?: (messageId: string) => void;
  /** History has been asked for and has not arrived. Drawn only when there is nothing else to draw. */
  restoring?: boolean;
  /**
   * 打开对话后第一次恢复（接入 + 读存储）还没完成（DESIGN.md §83）。这期间以及完成后的一小段时间里，
   * 历史怎么到（回放一段段长出来、存储补进来、「已停止」/「换了备用模型」行晚到、图片撑高）都钉在最新一条，
   * 不当成刚发的新一轮去对齐，也不平滑滚动；人一动滚轮 / 手指 / 按键就不再钉。
   */
  hydrating?: boolean;
  /** 已加载窗口之前还有服务器历史：顶部胶囊可以继续向上翻页。 */
  hasEarlierHistory?: boolean;
  earlierHistoryLoading?: boolean;
  /** 上一次向上翻页失败；顶部胶囊仍可重试。 */
  earlierHistoryFailed?: boolean;
  onLoadEarlierHistory?: () => void;
  /** 当前会话 id（供对话内查找向服务端发起全量历史搜索）。 */
  channelId?: string;
  /** 跳转到未加载的早期消息前，按锚点拉取其前后窗口。 */
  onLoadMessageWindow?: (messageId: string) => Promise<boolean>;
  /** 最新一条用户消息的服务器发送时刻（本机时钟）：决定下一条发出去时翻不翻页（DESIGN.md §94）。 */
  lastSentAt?: SentAtReading | null;
  /**
   * Why the last turn ended without an answer, if it did.
   *
   * A sentence rather than a flag, because the reasons are not interchangeable: a Bot that refused,
   * a Bot whose endpoint is down and a Bot that simply stopped talking are three different things to
   * be told, and only the thing that ended the turn knows which one happened.
   */
  stopped?: string;
  /** 用户按停止的那些轮次（开启那一轮的用户消息 id），末尾挂「已停止」，没有结果气泡。 */
  stoppedTurns?: ReadonlySet<string>;
  /** 收件箱里仍有 queued/held/paused 项：不得把最后一轮误判为「这一轮没有收到回答」。 */
  hasQueuedInbox?: boolean;
  /** Re-run the turn that failed. Without it the error card has no retry button. */
  onRetry?: () => void;
  /**
   * 重发「发出去了但没有回答」的那一条（刷新后才认出来的那种，2026-10-20 P1）。
   * 和 `onRetry` 分开：那条消息已经在历史里，重试是「从它那里重发」，不是把草稿里的字再发一次。
   */
  onRetryUnanswered?: () => void;
  /** 撤回最后一轮没有收到回答的用户消息（尤其是图片被网关隐私策略拦截、重试无效时的一键逃生口）。 */
  onWithdraw?: () => Promise<void> | void;
  /** 会话最上方的一句提示（例如较早的消息读不到），在第一条消息之前。 */
  topNotice?: React.ReactNode;
  /** 换了备用模型的轮次（开启那一轮的用户消息 id → 一句说明），那一轮末尾一行淡色小字（DESIGN.md §61）。 */
  fallbacks?: ReadonlyMap<string, string>;
  /** 原回合被打断或转入后台的交接元数据（按原用户消息 id 或触发消息 id 索引）。 */
  turnHandoffs?: ReadonlyMap<string, TurnHandoffRecord>;
  /** 线程内后台任务视图索引，供 `TurnHandoffChip` 实时展示进度与停止按钮。 */
  workersById?: ReadonlyMap<string, WorkerView>;
  /** 非落库 `status_check`（「你卡住了？」）瞬态状态浮层（严禁并入 committedItems）。 */
  statusOverlays?: readonly StatusOverlayItem[];
  onStopWorker?: (workerId: string) => Promise<void> | void;
  onInspectWorker?: (workerId: string) => void;
  onStopCurrentTurn?: () => void;
  onDemoteCurrentTurn?: () => Promise<void> | void;
  onStopAndRetryStalled?: () => Promise<void> | void;
};

type ToolCallSnapshot = {
  id: string;
  name: string;
  args: string;
};

type MessageEntrySnapshot = {
  ref: Readonly<Message>;
  id: string;
  role: Message["role"];
  content: unknown;
  extra: unknown;
  tools: ToolCallSnapshot[] | null;
};

function readMessageExtra(message: Readonly<Message>): unknown {
  const parts: string[] = [];
  if ("error" in message && message.error !== undefined) {
    parts.push(`err:${String(message.error)}`);
  }
  if ("activityType" in message && message.activityType !== undefined) {
    parts.push(`act:${String(message.activityType)}`);
  }
  const meta = (message as { metadata?: unknown }).metadata;
  if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
    const record = meta as Record<string, unknown>;
    if (typeof record.replyToMessageId === "string") {
      parts.push(`rId:${record.replyToMessageId}`);
    }
    if (typeof record.replyToExcerpt === "string") {
      parts.push(`rEx:${record.replyToExcerpt}`);
    }
    if (typeof record.originTaskTitle === "string") {
      parts.push(`oTitle:${record.originTaskTitle}`);
    }
  }
  return parts.length > 0 ? parts.join("|") : undefined;
}

function captureMessagesSnapshot(
  messages: ReadonlyArray<Readonly<Message>>,
): MessageEntrySnapshot[] {
  const out = new Array<MessageEntrySnapshot>(messages.length);
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) continue;
    let tools: ToolCallSnapshot[] | null = null;
    if (
      "toolCalls" in message &&
      Array.isArray(message.toolCalls) &&
      message.toolCalls.length > 0
    ) {
      tools = message.toolCalls.map((call) => ({
        id: call.id,
        name: call.function.name,
        args: call.function.arguments,
      }));
    }
    out[i] = {
      ref: message,
      id: message.id,
      role: message.role,
      content: "content" in message ? message.content : undefined,
      extra: readMessageExtra(message),
      tools,
    };
  }
  return out;
}

function messagesMatchSnapshot(
  messages: ReadonlyArray<Readonly<Message>>,
  snapshot: readonly MessageEntrySnapshot[] | undefined,
): boolean {
  if (!snapshot || messages.length !== snapshot.length) return false;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const entry = snapshot[i];
    if (!message || !entry) return false;
    if (
      message !== entry.ref ||
      message.id !== entry.id ||
      message.role !== entry.role ||
      ("content" in message ? message.content : undefined) !== entry.content ||
      readMessageExtra(message) !== entry.extra
    ) {
      return false;
    }
    const calls =
      "toolCalls" in message && Array.isArray(message.toolCalls)
        ? message.toolCalls
        : null;
    const toolCount = calls?.length ?? 0;
    const prevCount = entry.tools?.length ?? 0;
    if (toolCount !== prevCount) return false;
    if (calls && entry.tools) {
      for (let j = 0; j < toolCount; j += 1) {
        const call = calls[j];
        const prev = entry.tools[j];
        if (
          !call ||
          !prev ||
          call.id !== prev.id ||
          call.function.name !== prev.name ||
          call.function.arguments !== prev.args
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * 记录每个 `messages` 数组引用上次被 `ChatTranscriptImpl` 渲染时的字段快照：
 * AG-UI 的 `agent.messages` 存在就地 push / 修改 content 的路径，外层 `memo` 若仅比对数组引用会吞掉新消息，
 * 借助该快照既可在无变更时跳过整棵聊天树重渲，又能 100% 捕获就地变更。
 */
const lastRenderedMessages = new WeakMap<
  ReadonlyArray<Readonly<Message>>,
  MessageEntrySnapshot[]
>();

function areChatTranscriptPropsEqual(
  prev: ChatTranscriptProps,
  next: ChatTranscriptProps,
): boolean {
  if (
    prev.agentId !== next.agentId ||
    prev.busy !== next.busy ||
    prev.threadLive !== next.threadLive ||
    prev.joining !== next.joining ||
    prev.reconnecting !== next.reconnecting ||
    prev.scrollKey !== next.scrollKey ||
    prev.commandNames !== next.commandNames ||
    prev.triageByMessageId !== next.triageByMessageId ||
    prev.directDeliveryByMessageId !== next.directDeliveryByMessageId ||
    prev.onTriageOverride !== next.onTriageOverride ||
    prev.onJumpToMessage !== next.onJumpToMessage ||
    prev.restoring !== next.restoring ||
    prev.hydrating !== next.hydrating ||
    prev.stopped !== next.stopped ||
    prev.stoppedTurns !== next.stoppedTurns ||
    prev.onRetry !== next.onRetry ||
    prev.onRetryUnanswered !== next.onRetryUnanswered ||
    prev.onWithdraw !== next.onWithdraw ||
    prev.topNotice !== next.topNotice ||
    prev.hasEarlierHistory !== next.hasEarlierHistory ||
    prev.earlierHistoryLoading !== next.earlierHistoryLoading ||
    prev.earlierHistoryFailed !== next.earlierHistoryFailed ||
    prev.onLoadEarlierHistory !== next.onLoadEarlierHistory ||
    prev.channelId !== next.channelId ||
    prev.onLoadMessageWindow !== next.onLoadMessageWindow ||
    prev.fallbacks !== next.fallbacks ||
    prev.lastSentAt !== next.lastSentAt ||
    prev.turnHandoffs !== next.turnHandoffs ||
    prev.workersById !== next.workersById ||
    prev.statusOverlays !== next.statusOverlays ||
    prev.onStopWorker !== next.onStopWorker ||
    prev.onInspectWorker !== next.onInspectWorker ||
    prev.onStopCurrentTurn !== next.onStopCurrentTurn ||
    prev.onDemoteCurrentTurn !== next.onDemoteCurrentTurn ||
    prev.onStopAndRetryStalled !== next.onStopAndRetryStalled
  ) {
    return false;
  }
  if (prev.messages !== next.messages) return false;
  return messagesMatchSnapshot(
    next.messages,
    lastRenderedMessages.get(next.messages),
  );
}

function ChatTranscriptImpl({
  agentId,
  busy = false,
  threadLive = false,
  joining = false,
  reconnecting = false,
  scrollKey,
  commandNames = "",
  messages,
  triageByMessageId,
  directDeliveryByMessageId,
  onTriageOverride,
  onJumpToMessage,
  restoring = false,
  hydrating = false,
  hasEarlierHistory = false,
  earlierHistoryLoading = false,
  earlierHistoryFailed = false,
  onLoadEarlierHistory,
  channelId,
  onLoadMessageWindow,
  stopped,
  stoppedTurns,
  hasQueuedInbox = false,
  onRetry,
  onRetryUnanswered,
  onWithdraw,
  topNotice,
  fallbacks,
  lastSentAt = null,
  turnHandoffs,
  workersById,
  statusOverlays,
  onStopWorker,
  onInspectWorker,
  onStopCurrentTurn,
  onDemoteCurrentTurn,
  onStopAndRetryStalled,
}: ChatTranscriptProps) {
  useT();
  // 以内容快照而非纯数组引用驱动消息管线缓存：兼顾就地变更安全性与非消息重渲零重算。
  const itemsCacheRef = useRef<{
    snapshot: MessageEntrySnapshot[];
    items: TranscriptItem[];
  } | null>(null);
  let items: TranscriptItem[];
  if (
    itemsCacheRef.current &&
    messagesMatchSnapshot(messages, itemsCacheRef.current.snapshot)
  ) {
    items = itemsCacheRef.current.items;
    lastRenderedMessages.set(messages, itemsCacheRef.current.snapshot);
  } else {
    const snapshot = captureMessagesSnapshot(messages);
    items = groupBrowserSteps(
      toVisibleChatItems(collapseScheduleRuns(messages)),
    );
    itemsCacheRef.current = { snapshot, items };
    lastRenderedMessages.set(messages, snapshot);
  }
  const hasAssistantText = useMemo(
    () =>
      items.some(
        (item) =>
          item.kind === "text" &&
          item.role === "assistant" &&
          item.text.trim().length > 0,
      ),
    [items],
  );
  const speechStatus = useQuery({
    ...speechStatusQueryOptions(),
    enabled: hasAssistantText,
  });
  const ttsReady = Boolean(speechStatus.data?.ttsReady);
  // render_ui 渲染面：历史里已有卡片就立即预载（不等 capabilities）；其余情况 RenderUiTool 空闲时预载。
  useRenderUiPreload(messages);
  /*
   * 「最后一轮还在跑」只从列表真的变了算起（§68.4）。按下发送的那一刻 busy 先变 true，人发的那条要再过
   * 几十毫秒才进列表；这几十毫秒里如果把「最后一轮」（上一轮，早就答完了）当成正在跑，它的结果气泡会变回
   * 开场一句、丢掉下面那行按钮，整页矮一截、往下一跳。所以：空闲时记下列表的样子，busy 之后列表没变就还算答完。
   * 重新生成 / 编辑重发会先截断列表，长度变了，照样算正在跑。
   */
  const settledRef = useRef<{ length: number; last: string | null } | null>(
    null,
  );
  const settledKeyRef = useRef(scrollKey);
  if (settledKeyRef.current !== scrollKey) {
    settledKeyRef.current = scrollKey;
    settledRef.current = null;
  }
  const shape = { length: items.length, last: items.at(-1)?.id ?? null };
  // 服务端还在跑、或还在接入时不要把当前形状记成「已结束」：否则随后 busy 变 true、列表没变，live 会一直是 false。
  if (!busy && !threadLive && !joining) settledRef.current = shape;
  const settled = settledRef.current;
  /*
   * 确认卡 / 审批卡挂在哪些工具调用上：简单回合（下面）和「这一轮有没有回答」都要用。确认列表和确认卡片用同一份
   * 缓存（同一个 queryKey），审批收件箱和行内审批卡也是同一份，不多发请求。
   */
  const chatConfig = useConversationScope();
  const chatThreadId = chatConfig?.threadId ?? null;
  const hasTools = useMemo(
    () => items.some((item) => item.kind === "tool" || item.kind === "browser"),
    [items],
  );
  const confirmations = useThreadConfirmations(chatThreadId, false);
  const approvalsEnabled = hasTools && chatThreadId !== null;
  const approvals = useQuery({
    ...approvalInboxOptions(),
    enabled: approvalsEnabled,
    // 10s 周期刷新交由 VisibleApprovalPoll 按 useKeptVisibility() 门控，隐藏态零后台轮询且切换不翻转 enabled。
    refetchInterval: false,
    refetchIntervalInBackground: false,
    select: (data) => {
      let pending = false;
      const toolCallIds: string[] = [];
      const requests: ToolCallBindingRequest[] = [];
      for (const request of data.requests) {
        if (
          request.status === "pending" &&
          request.action.threadId === chatThreadId
        ) {
          pending = true;
          if (request.action.toolCallId) {
            toolCallIds.push(request.action.toolCallId);
            requests.push({
              id: request.id,
              toolCallId: request.action.toolCallId,
              toolName: request.action.toolRef,
              args: request.action.args,
              status: request.status,
              createdAt: request.createdAt,
            });
          }
        }
      }
      return { pending, toolCallIds, requests };
    },
  });
  const toolCallBindings = useMemo(() => buildToolCallBindings(items), [items]);
  const cardRequests = useMemo(() => {
    const list: ToolCallBindingRequest[] = [];
    for (const request of confirmations.data ?? []) {
      if (!request.toolCallId) continue;
      list.push({
        id: request.id,
        toolCallId: request.toolCallId,
        toolName: request.tool,
        status: request.status,
        createdAt: request.createdAt,
      });
    }
    for (const request of approvals.data?.requests ?? []) list.push(request);
    return list;
  }, [confirmations.data, approvals.data?.requests]);
  const askedCallKeys = useMemo(
    () =>
      new Set(
        assignToolCallRequests(
          toolCallBindings.all,
          cardRequests,
        ).byCallKey.keys(),
      ),
    [toolCallBindings, cardRequests],
  );
  /*
   * 以卡片收尾的一轮也是回答了（回复显示①复审）：生成的图片、分享的文件、问人、确认卡、宿主提示……后面没有字，
   * 也不挂「这一轮没有回答」和重试（点了会重新生成图片、重新建 issue）。和真正画卡片用同一份渲染器表
   * （toolDrawsCard）；确认 / 审批还没读到时先当有卡片，读到再判，免得先闪一下重试。
   */
  const toolRenderers = useToolRenderers();
  const activityRenderers = useActivityRenderers();
  const asking = hasTools && (confirmations.isLoading || approvals.isLoading);
  const awaitingPerson =
    (confirmations.data ?? []).some(
      (request) => request.status === "pending",
    ) || Boolean(approvals.data?.pending);
  const waitingCalls = useMemo(() => {
    const ids = new Set(approvals.data?.toolCallIds);
    for (const request of confirmations.data ?? []) {
      if (request.status === "pending" && request.toolCallId)
        ids.add(request.toolCallId);
    }
    return ids;
  }, [approvals.data, confirmations.data]);
  const { committedItems, hasDirectDeliveryItems, hasPendingDirectDelivery } =
    useMemo(() => {
      if (!directDeliveryByMessageId || directDeliveryByMessageId.size === 0) {
        return {
          committedItems: items,
          hasDirectDeliveryItems: false,
          hasPendingDirectDelivery: false,
        };
      }
      const committed = items.filter(
        (item) => !directDeliveryByMessageId.has(turnOf(item)),
      );
      let hasPending = false;
      for (const delivery of directDeliveryByMessageId.values()) {
        if (delivery.status === "pending") {
          hasPending = true;
          break;
        }
      }
      return {
        committedItems: committed,
        hasDirectDeliveryItems: committed.length < items.length,
        hasPendingDirectDelivery: hasPending,
      };
    }, [items, directDeliveryByMessageId]);
  /*
   * 刷新后照样认得出「发出去但没人回答」的那一轮（P1，2026-10-20）：重开对话时 RUN_ERROR 早没了，
   * 只剩人那条消息。卡片跟着这一条重建，别让它凭空消失、也没有重试的入口。
   * 恢复历史期间先不判（列表还是半截），认的是 `restoring` / `hydrating` 两个标记。
   * 若当前会话存在挂起的人工确认 / 接管审批（或仍在拉取工具确认态），绝不将该轮判为 unanswered。
   */
  const { handoffByAnchorItemId, handedOffTurnIds } = useMemo(() => {
    const byAnchor = new Map<string, TurnHandoffRecord>();
    const turnIds = new Set<string>();
    if (!turnHandoffs || turnHandoffs.size === 0) {
      return { handoffByAnchorItemId: byAnchor, handedOffTurnIds: turnIds };
    }
    // 收集每轮的用户消息 ID 及该轮末条非隐藏行 ID，用于稳定挂载 TurnHandoffChip / TurnInterruptedMarker。
    const turns: { userIds: string[]; lastItemId: string }[] = [];
    for (const item of committedItems) {
      const isUserStart =
        (item.kind === "text" && isPersonSentMessage(item.role, item.text)) ||
        item.kind === "attachments";
      if (isUserStart) {
        const uid = turnOf(item);
        const prev = turns.at(-1);
        if (prev?.userIds.includes(uid)) {
          prev.lastItemId = item.id;
        } else {
          turns.push({ userIds: [uid], lastItemId: item.id });
        }
      } else if (turns.length > 0 && item.kind !== "reasoning") {
        const current = turns[turns.length - 1];
        if (current) current.lastItemId = item.id;
      }
    }
    const seenRecords = new Set<TurnHandoffRecord>();
    for (const record of turnHandoffs.values()) {
      if (seenRecords.has(record)) continue;
      seenRecords.add(record);
      let targetTurn = record.fromMessageId
        ? turns.find((t) => t.userIds.includes(record.fromMessageId as string))
        : undefined;
      if (!targetTurn && record.triggerMessageId) {
        const triggerIdx = turns.findIndex((t) =>
          t.userIds.includes(record.triggerMessageId),
        );
        if (triggerIdx > 0) {
          targetTurn = turns[triggerIdx - 1];
        } else if (triggerIdx < 0 && turns.length > 0) {
          targetTurn = turns[turns.length - 1];
        }
      }
      if (targetTurn) {
        byAnchor.set(targetTurn.lastItemId, record);
        for (const uid of targetTurn.userIds) turnIds.add(uid);
      }
    }
    return { handoffByAnchorItemId: byAnchor, handedOffTurnIds: turnIds };
  }, [committedItems, turnHandoffs]);

  const effectiveStoppedTurns = useMemo(() => {
    if (handedOffTurnIds.size === 0) return stoppedTurns;
    const merged = new Set(stoppedTurns ?? EMPTY_STOPS);
    for (const id of handedOffTurnIds) merged.add(id);
    return merged;
  }, [handedOffTurnIds, stoppedTurns]);

  const lastUserStopped = useMemo(() => {
    if (!stoppedTurns || stoppedTurns.size === 0) return false;
    for (let at = committedItems.length - 1; at >= 0; at -= 1) {
      const item = committedItems[at];
      if (!item) continue;
      if (
        (item.kind === "text" && isPersonSentMessage(item.role, item.text)) ||
        item.kind === "attachments"
      ) {
        return stoppedTurns.has(turnOf(item));
      }
    }
    return false;
  }, [committedItems, stoppedTurns]);

  const unanswered =
    !stopped && !restoring && !hydrating
      ? unansweredTurn(
          committedItems,
          busy,
          effectiveStoppedTurns,
          hasPendingDirectDelivery || hasQueuedInbox ? 1 : 0,
          awaitingPerson || asking,
        )
      : null;
  const tailStop = stopped ?? (unanswered ? UNANSWERED_TURN_REASON : undefined);
  // 等待人工审批独立于 AI 运行态：不把 awaitingPerson 混进 live 转圈，防止卡在旋转「思考中」。
  // 已确认停止的最后一轮即使 threadLive 尚未收敛，也不再显示循环思考气泡。
  const live =
    turnIsLive(busy, shape, settled, threadLive) && !(!busy && lastUserStopped);
  // 这一轮从什么时候开始（状态胶囊的「已用秒数」从这里算；「思考中」换成过程区后接着算，不归零）。
  const liveSinceRef = useRef<number | null>(null);
  if (!live) liveSinceRef.current = null;
  else if (liveSinceRef.current === null) liveSinceRef.current = Date.now();
  const scopeAgentId = chatConfig?.agentId;
  const [brokenChatImagePaths, setBrokenChatImagePaths] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const reportBrokenChatImage = useCallback((rawSrc: string) => {
    const canonical = canonicalChatFilePath(rawSrc);
    if (!canonical) return;
    setBrokenChatImagePaths((prev) => {
      if (prev.has(canonical)) return prev;
      const next = new Set(prev);
      next.add(canonical);
      return next;
    });
  }, []);
  /*
   * 工具调用卡片/审批卡片按「行身份」而不是模型生成的 raw call id 判断：重复 call id 时
   * 第二行（call_0#2）的卡片不能被算到第一行头上（否则一行被误判成有回答、另一行卡片消失）。
   * toolDrawsCard 只收原始 id，这里用一个临时副本把行身份喂进去；渲染器的名字/参数/结果不变。
   */
  const checkToolDrawsCard = useCallback(
    (item: Parameters<typeof toolDrawsCard>[0], turnLive: boolean) =>
      toolDrawsCard(
        item.kind === "tool" && item.id !== item.toolCall.id
          ? {
              ...item,
              toolCall: { ...item.toolCall, id: item.id },
            }
          : item,
        {
          renderers: toolRenderers,
          activities: activityRenderers,
          ...(scopeAgentId ? { agentId: scopeAgentId } : {}),
          asked: askedCallKeys,
          live: turnLive,
        },
      ),
    [toolRenderers, activityRenderers, scopeAgentId, askedCallKeys],
  );
  const compact = useMemo(() => {
    const drawsCard: DrawsCard = (item, turnLive) =>
      (asking && item.kind === "tool") || checkToolDrawsCard(item, turnLive);
    return compactTurns(
      committedItems,
      live,
      stoppedTurns ?? EMPTY_STOPS,
      fallbacks,
      drawsCard,
      awaitingPerson || asking,
      handedOffTurnIds,
    );
  }, [
    committedItems,
    live,
    stoppedTurns,
    fallbacks,
    asking,
    awaitingPerson,
    handedOffTurnIds,
    checkToolDrawsCard,
  ]);
  const suppressedUrlsByTool = useMemo(() => {
    if (brokenChatImagePaths.size === 0 || compact.turnImageUrls.size === 0) {
      return compact.turnImageUrls;
    }
    const next = new Map<string, ReadonlySet<string>>();
    for (const [toolItemId, raw] of compact.turnImageUrls) {
      let changed = false;
      const filtered = new Set<string>();
      for (const url of raw) {
        if (brokenChatImagePaths.has(url)) changed = true;
        else filtered.add(url);
      }
      next.set(toolItemId, changed ? filtered : raw);
    }
    return next;
  }, [compact.turnImageUrls, brokenChatImagePaths]);
  const liveSince = live
    ? compact.liveKey
      ? turnStartedAt(compact.liveKey)
      : (liveSinceRef.current ?? Date.now())
    : 0;
  const runningKey = live ? compact.liveKey : null;
  const runningKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = runningKeyRef.current;
    if (previous !== null && previous !== runningKey)
      markTurnRunEnded(previous);
    runningKeyRef.current = runningKey;
  }, [runningKey]);
  const showToolActivity = useToolActivityVisible();
  const showThinking = useShowThinking();
  const resumedCards = useMemo(() => {
    const ids = new Set<string>();
    for (const item of items) {
      if (item.kind !== "text" || item.role !== "user") continue;
      const id = confirmResumeId(item.text);
      if (id) ids.add(id);
    }
    return ids;
  }, [items]);
  /** 这一行不画（被收编进统一 AI 气泡的 reasoning、空白分隔符、被新版本替代的旧页面卡）。 */
  const rowHidden = (id: string) => compact.hidden.has(id);

  // 正在进行的这一轮（TAIL-ONLY）：每回合最多唯一一个内嵌过程区（含思考与工具步）。
  const liveWork = compact.livePendingWork ?? compact.liveActiveWork;
  // 调试模式下工具行自带 shimmer 时，尾部不重复画第二个等待气泡（toolNarratesWait）。
  const toolNarratesWait =
    live &&
    showToolActivity &&
    compact.liveTools.size > 0 &&
    items.some(
      (item) =>
        compact.liveTools.has(item.id) &&
        ((item.kind === "tool" && item.result === undefined) ||
          (item.kind === "browser" &&
            item.steps.some((step) => step.result === undefined))),
    );

  const lastItem = items.at(-1);
  const lastCommittedItem = committedItems.at(-1);
  const lastUserIndex = committedItems.findLastIndex(
    (item) =>
      (item.kind === "text" && isPersonSentMessage(item.role, item.text)) ||
      item.kind === "attachments",
  );
  const hasVisibleLiveAssistantText =
    live &&
    committedItems.some(
      (item, idx) =>
        idx > lastUserIndex &&
        item.kind === "text" &&
        item.role === "assistant" &&
        !rowHidden(item.id) &&
        item.text.trim().length > 0,
    );
  const waitingOnFirstToken =
    live && !hasVisibleLiveAssistantText && !toolNarratesWait;

  const streamingAfterWork =
    liveWork !== undefined &&
    lastCommittedItem?.kind === "text" &&
    lastCommittedItem.role === "assistant" &&
    !rowHidden(lastCommittedItem.id) &&
    liveWork.calls.every((call) => call.done);
  const connectionLabel = reconnecting
    ? t("transcript.reconnecting")
    : undefined;
  const workStatusLabel =
    connectionLabel ??
    (streamingAfterWork ? t("transcript.organizingReply") : undefined);
  const liveWorkOverview = liveWork ? summarizeWork(liveWork.calls) : null;
  const liveStatus =
    awaitingPerson && !live
      ? t("work.waitingApproval")
      : !live
        ? ""
        : (connectionLabel ??
          (liveWork?.calls.some((call) => isWorkCall(call.name) && !call.done)
            ? (liveWorkOverview?.current ?? t("work.processing"))
            : showThinking && liveWork?.reasoning
              ? t("work.thinking")
              : t("status.generating")));

  const viewportRef = useRef<HTMLDivElement | null>(null);
  useHotkey(
    "copy-last-reply",
    () => {
      const viewport = viewportRef.current;
      if (!viewport?.isConnected || viewport.closest("[inert],[hidden]")) {
        return false;
      }
      let latestText: string | undefined;
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (!item) continue;
        const turnText = compact.turnCopyText.get(item.id);
        if (turnText && turnText.trim().length > 0) {
          latestText = turnText;
          break;
        }
        if (
          item.kind === "text" &&
          item.role === "assistant" &&
          item.text.trim().length > 0
        ) {
          latestText = item.text;
          break;
        }
      }
      if (!latestText) {
        toast.info(t("transcript.noCopyableReply"));
        return;
      }
      void writeClipboard(latestText).then(
        () => {
          toast.success(t("transcript.copiedLatest"));
        },
        () => {
          toast.error(t("transcript.copyFailedManual"));
        },
      );
    },
    {
      enabled: () => {
        const viewport = viewportRef.current;
        return Boolean(
          viewport?.isConnected && !viewport.closest("[inert],[hidden]"),
        );
      },
    },
  );
  const newestUserMessageId = useMemo(
    () =>
      items.findLast(
        (item) =>
          (item.kind === "text" && isPersonSentMessage(item.role, item.text)) ||
          /*
           * Same reasoning as `waitingOnFirstToken` above: an attachment is always the person's own,
           * so a turn that is only a file still counts as them sending something. This id decides
           * nothing but whether the viewport scrolls smoothly for a beat; where it lands is
           * `anchoredTurns` below.
           */
          item.kind === "attachments",
      )?.id ?? null,
    [items],
  );
  /*
   * 打开这段对话的这段窗口（DESIGN.md §83）：`hydrating` 加上恢复完成后的 SETTLE_AFTER_HYDRATE_MS。
   *
   * 为什么要多这 2.5 秒：历史不是一次到的（这台设备上次看到的样子 → 存下的整段 → 晚到的「已停止」/备用说明），
   * 而且 `hydrating` 在**同一次提交里**就和恢复好的消息一起变 false。只看 `hydrating` 的话，恢复那一刻出现的
   * 最新一条用户消息会被当成「人刚发的」：带上对齐标记、平滑滚一下、下面垫 2/3 屏空白——用户看到的就是
   * 「切个机器人 / 从设置回来，整段对话像发了一次消息一样刷新一次」。
   */
  const opening = useOpeningWindow(hydrating);
  const liveWorkSummary = liveWork
    ? `${liveWork.reasoning?.trim() ? 1 : 0}:${liveWork.calls.length}:${liveWork.calls.filter((call) => call.done).length}`
    : "";
  const lastTailSummary = !lastItem
    ? ""
    : lastItem.kind === "text"
      ? `${lastItem.id}:${lastItem.text.length}`
      : lastItem.kind === "tool"
        ? `${lastItem.id}:${lastItem.result === undefined ? 0 : 1}`
        : lastItem.kind === "browser"
          ? `${lastItem.id}:${lastItem.steps.length}:${lastItem.steps.filter((step) => step.result !== undefined).length}`
          : `${lastItem.id}:${lastItem.kind}`;
  const settleKey = `${busy || live ? 1 : 0}:${hydrating ? 1 : 0}:${opening ? 1 : 0}:${items.length}:${waitingOnFirstToken ? 1 : 0}:${liveWorkSummary}:${lastTailSummary}`;
  /*
   * CB-025：长对话首屏只挂尾巴再分批往前补。补行时的贴底 / 不跳由 useTailFirstMount 自己管
   * （原生 overflow-anchor，补完钉一次底；jank P1-2）。keep-bottom 只盯真正的历史 prepend
   * （整段数组的第一条变了）——以前盯「当前挂着的第一行」，每补一批就读一次 scrollHeight。
   */
  /*
   * jank P3-3：flag `virtualTranscript` 打开时整段交给 virtua（见 virtual-transcript.tsx），tail-first 不再补行
   * （传 0 行进去，它什么都不挂、不读布局）。关着时这里和以前一模一样。
   */
  const virtual = useVirtualTranscript();
  // 上次停在中间（有待恢复的锚点）：那一条可能比封顶的窗口还旧，这次打开把历史全挂上。
  const needsHistory = useMemo(() => {
    const memo = scrollKey ? threadUi(scrollKey)?.scroll : null;
    return Boolean(memo && !memo.atBottom && memo.anchor);
  }, [scrollKey]);
  /*
   * 聊天记录消失（2026-11-10）：尾窗按看得见的行计数（windowMarks），不再按条数。过程行默认整格不画，
   * 一轮里调几十次工具时，按条数挂的尾巴全是看不见的行——打开对话一片空白。看不见的行照样挂（卡片异步出现时
   * 由 CSS 露出来），只按 HIDDEN_ROW_WEIGHT 折算名额。判断和真正画的同一套：收起的行、干活卡那一行、
   * 画卡片的工具（toolDrawsCard，确认还没读到时不先当卡片）；判漏了由 useTailFirstMount 在 DOM 上兜底。
   * 预计算 `shownFlags` 供 windowMarks / nextShown / firstVisible / keepRow 四处 O(1) 复用。
   */
  const { coupledAttachmentIds, shownFlags, firstVisibleIndex, tailMarks } =
    useMemo(() => {
      const coupled = new Set<string>();
      const flags = new Array<boolean>(items.length);
      let firstVisible = -1;
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        let visible = false;
        if (item) {
          const isCoupled = isCoupledAttachmentAt(items, index);
          if (isCoupled) {
            coupled.add(item.id);
            visible = false;
          } else {
            const hidden = compact.hidden.has(item.id);
            if (
              compact.stoppedAfter.has(item.id) ||
              compact.fallbackAfter.has(item.id) ||
              compact.noAnswerAfter.has(item.id) ||
              compact.orphanWorkAfter.has(item.id) ||
              handoffByAnchorItemId.has(item.id)
            ) {
              visible = true;
            } else if (hidden) {
              visible = false;
            } else if (
              item.kind === "text" ||
              item.kind === "attachments" ||
              isCompactionActivityItem(item)
            ) {
              visible = true;
            } else if (item.kind === "reasoning") {
              visible = false;
            } else if (showToolActivity) {
              visible = true;
            } else if (item.kind === "browser") {
              visible = compact.browserCards.has(item.id);
            } else {
              visible = checkToolDrawsCard(
                item,
                item.kind !== "tool" || compact.liveTools.has(item.id),
              );
            }
          }
        }
        flags[index] = visible;
        if (visible && firstVisible < 0) firstVisible = index;
      }
      const marks = virtual
        ? EMPTY_MARKS
        : windowMarks(items.length, (index) => flags[index] === true);
      return {
        coupledAttachmentIds: coupled,
        shownFlags: flags,
        firstVisibleIndex: firstVisible,
        tailMarks: marks,
      };
    }, [
      items,
      compact,
      handoffByAnchorItemId,
      showToolActivity,
      checkToolDrawsCard,
      virtual,
    ]);
  const tailErrorAnchorId = useMemo(() => {
    if (!tailStop || !hasDirectDeliveryItems || !directDeliveryByMessageId) {
      return null;
    }
    let lastDirectIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item && directDeliveryByMessageId.has(turnOf(item))) {
        lastDirectIdx = i;
        break;
      }
    }
    if (lastDirectIdx <= 0) return null;
    for (let i = lastDirectIdx - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (
        item &&
        !directDeliveryByMessageId.has(turnOf(item)) &&
        !coupledAttachmentIds.has(item.id) &&
        shownFlags[i] === true
      ) {
        return item.id;
      }
    }
    return null;
  }, [
    tailStop,
    hasDirectDeliveryItems,
    directDeliveryByMessageId,
    items,
    coupledAttachmentIds,
    shownFlags,
  ]);
  // 正在进行的这一轮：开头那条（人发的）一定挂上，确保问题在屏幕上可见。
  const livePin = useMemo(() => {
    if (!live) return Number.POSITIVE_INFINITY;
    let pin = Number.POSITIVE_INFINITY;
    if (compact.liveKey) {
      const idx = items.findIndex((item) => item.id === compact.liveKey);
      if (idx >= 0 && idx < pin) pin = idx;
    }
    return pin;
  }, [live, compact.liveKey, items]);
  const {
    startIndex: tailStart,
    pending: tailPending,
    truncated: tailTruncated,
    mountAll,
    prependHistory,
  } = useTailFirstMount(
    tailMarks.length,
    scrollKey,
    viewportRef,
    items[0]?.id,
    {
      enabled: !virtual,
      uncapped: needsHistory,
      followBottom: !needsHistory,
      marks: tailMarks,
      itemCount: virtual ? 0 : items.length,
      firstVisible: virtual ? 0 : firstVisibleIndex,
      ...(Number.isFinite(livePin) ? { pin: livePin } : {}),
    },
  );
  const requestEarlierHistory = () => {
    if (tailTruncated && !virtual) prependHistory();
    if (hasEarlierHistory && onLoadEarlierHistory) onLoadEarlierHistory();
  };
  useElementEvent(
    viewportRef,
    MOUNT_ALL_HISTORY_EVENT,
    hasEarlierHistory && onLoadEarlierHistory
      ? () => onLoadEarlierHistory()
      : null,
  );
  /*
   * 已结束的超长工具轮（QA #519 P3）：尾窗往往只挂到最后的回答，「这一轮的问题」在窗口上面。
   * 不要为了它把中间几百条看不见的过程行全部挂上（那会拉长首帧任务）；只把这一轮看得见的行
   * （问题、卡片）缝在尾巴前面。进行中的一轮仍靠 pin 保证干活卡所在的行在窗口里。
   */
  const mountedRows = useMemo(() => {
    const out: [TranscriptItem, number][] = [];
    if (virtual) return out;
    const lastTurnStart =
      !live && newestUserMessageId
        ? items.findIndex((item) => item.id === newestUserMessageId)
        : -1;
    const from = Math.max(0, tailStart);
    const keepRow = (index: number) => {
      const item = items[index];
      return !!item && (showToolActivity || shownFlags[index] === true);
    };
    // 这一轮看得见、但还在尾巴上面的行（已结束轮次的问题 / 卡片）。
    if (lastTurnStart >= 0 && lastTurnStart < from) {
      for (let index = lastTurnStart; index < from; index++) {
        const item = items[index];
        if (item && keepRow(index)) out.push([item, index]);
      }
    }
    for (let index = from; index < items.length; index++) {
      // 从没见过的过程行不进 DOM：它们本来就是 display:none，挂上千百条只会拉长首帧。
      // 调试「显示工具调用」时全部挂上；活的干活卡、卡片仍由 rowShows 留着。
      const item = items[index];
      if (item && keepRow(index)) out.push([item, index]);
    }
    return out;
  }, [
    virtual,
    live,
    newestUserMessageId,
    items,
    tailStart,
    showToolActivity,
    shownFlags,
  ]);
  const firstMountedVisible = mountedRows.length > 0;
  const hasTranscriptRows = virtual ? items.length > 0 : firstMountedVisible;

  /* One rule for both kinds of row — see `anchorRowIds`, which is where it is written down. */
  /*
   * 只有「刚发出去的那一条」带 `data-scroll-anchor`（DESIGN.md §88.1）。
   *
   * 滚动容器按位置找新行：行数变多时从旧行数往后找第一个带标记的行，行数不变但有行换了元素时找第一个
   * 「没对齐过」的带标记的行，把它对齐到顶上。历史里每一轮的第一条用户消息以前都带标记——于是回答结束时某一行
   * 换了个元素（行数不变），它就去对齐整段对话里第一条没对齐过的用户消息（最早的那一轮）；历史从中间 / 上面
   * 补进来时，位置往后挪，落在旧行数后面的用户消息也会被当成「刚发的」对齐到顶上。两种都是往回跳。
   * 现在只有恢复完成后新出现的那一条用户消息带标记，而且只带 FRESH_ANCHOR_MS：对齐它是 §35 要的，
   * 别的行一概不会被拉到顶上。
   */
  /*
   * §94：上一条用户消息发出不到 30 分钟（连续聊天）**或者这一轮还在跑**（§94.7）→ 这一条不带对齐标记，
   * SettleAtEnd 让底部跟着长，不翻页。
   * sendMode 在渲染时定（滚动容器在这次提交后的微任务里读标记），SettleAtEnd 的 layout effect 读同一个 ref。
   */
  const sendMode = useRef<SendMode>({ id: null, continuous: false });
  const freshAnchor = useFreshAnchor(
    newestUserMessageId,
    opening,
    lastSentAt,
    sendMode,
  );
  const newestAnchor = useMemo(() => {
    if (freshAnchor === null) return undefined;
    let last: string | undefined;
    for (const id of anchorRowIds(items)) last = id;
    return last;
  }, [freshAnchor, items]);
  const anchorRows = newestAnchor ? new Set([newestAnchor]) : EMPTY_ANCHORS;
  const slackRef = useRef<HTMLDivElement | null>(null);

  /*
   * One decider per mounted transcript, so opening a different channel starts the cascade over and
   * a message never inherits a delay from a conversation it was not in.
   */
  const delaysRef = useRef<ReturnType<typeof createFirstPaintDelays> | null>(
    null,
  );
  if (delaysRef.current === null) {
    delaysRef.current = createFirstPaintDelays();
  }
  const delays = delaysRef.current;
  delays.seedHistory(items, opening);

  /*
   * Settled AFTER the render that first had items, not on mount: history arrives asynchronously, so
   * on mount there is nothing to stagger yet and marking it settled then would mean the history
   * cascade never happens.
   */
  const hasItems = items.length > 0;
  useExternalConnection(
    hasItems && !opening ? objectConnectionKey(delays) : false,
    () => {
      delays.settle();
    },
  );

  /*
   * 翻页对齐落在视口上 1/3，而不是顶到最上（DESIGN.md §94.7）：上面留着上一轮、下面留 2/3 给回答，
   * 不会一发出就剩一整屏空白。滚动容器把「上一句露 48px」加在 scrollMargin 上，所以这里减掉它。
   * 只影响「新的一轮对齐」这一条路：恢复位置（§88.3）自己带着 scrollMargin，不受影响。
   */
  // CB-101：活动记录里点「在对话里看这一步」，滚到发起那次工具调用的消息并闪一下。
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const mountAllRef = useRef(mountAll);
  mountAllRef.current = mountAll;
  const jumpFrameRef = useRef(0);
  useWindowEvent(JUMP_TO_TOOL_CALL, (event) => {
    const toolCallId = (event as CustomEvent<{ toolCallId?: string }>).detail
      ?.toolCallId;
    if (!toolCallId) return;
    const owner = messagesRef.current.find(
      (message) =>
        (message as { toolCallId?: string }).toolCallId === toolCallId ||
        ((message as { toolCalls?: { id?: string }[] }).toolCalls ?? []).some(
          (call) => call.id === toolCallId,
        ),
    );
    if (!owner) return;
    const flash = () => {
      const row = viewportRef.current?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(owner.id)}"]`,
      );
      if (!row) return false;
      viewportRef.current?.dispatchEvent(new Event(DETACH_PIN_EVENT));
      smoothScrollIntoView(row, { block: "center" });
      row.classList.add("is-activity-jump");
      setTimeout(() => row.classList.remove("is-activity-jump"), 1600);
      return true;
    };
    if (flash()) return;
    if (virtualRef.current) {
      // 虚拟化下那一行可能没挂：先经数据层滚过去，挂上后再闪。
      if (dataLayerRef.current?.scrollToMessage(owner.id, { align: "center" }))
        requestAnimationFrame(() => requestAnimationFrame(flash));
      return;
    }
    // 比挂着的窗口还旧：要求把历史全挂上，每帧看一次，最多等 1.5 秒。
    mountAllRef.current();
    const started = performance.now();
    const wait = () => {
      if (flash()) return;
      if (performance.now() - started < 1500)
        jumpFrameRef.current = requestAnimationFrame(wait);
    };
    cancelAnimationFrame(jumpFrameRef.current);
    jumpFrameRef.current = requestAnimationFrame(wait);
  });
  const jumpRequestSeqRef = useRef(0);
  useExternalConnection(true, () => () => {
    jumpRequestSeqRef.current += 1;
    cancelAnimationFrame(jumpFrameRef.current);
  });

  /*
   * jank P3-3 虚拟化：复用 `shownFlags` 过滤静默 activity/tool 行，消除幽灵空白格；
   * 末尾常驻几行（流式回答、刚发的消息），其余交给 virtua。
   */
  const virtualHandle = useRef<VirtualizerHandle | null>(null);
  const dataLayerRef = useRef<TranscriptDataLayer<TranscriptItem> | null>(null);
  const virtualRef = useRef(virtual);
  virtualRef.current = virtual;

  const legacyQuoteIndex = useMemo(() => buildLegacyQuoteIndex(items), [items]);
  const legacyQuoteIndexRef = useRef(legacyQuoteIndex);
  legacyQuoteIndexRef.current = legacyQuoteIndex;

  const findLegacyQuotedMessageId = useCallback(
    (excerpt: string): string | undefined =>
      lookupLegacyQuotedMessageId(legacyQuoteIndexRef.current, excerpt),
    [],
  );

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onLoadMessageWindowRef = useRef(onLoadMessageWindow);
  onLoadMessageWindowRef.current = onLoadMessageWindow;

  const handleJumpToMessage = useCallback(
    (targetId: string, fallbackExcerpt?: string) => {
      const normalizedId =
        targetId.trim() ||
        (fallbackExcerpt?.trim()
          ? (findLegacyQuotedMessageId(fallbackExcerpt) ?? "")
          : "");
      if (!normalizedId) return;
      const jumpSeq = ++jumpRequestSeqRef.current;
      viewportRef.current?.dispatchEvent(new Event(DETACH_PIN_EVENT));
      const tryJump = () =>
        jumpToQuotedMessage(normalizedId, { root: viewportRef.current });
      if (tryJump()) {
        onJumpToMessage?.(normalizedId);
        return;
      }
      const scrollAndRetry = () => {
        if (jumpRequestSeqRef.current !== jumpSeq) return;
        if (tryJump()) {
          onJumpToMessage?.(normalizedId);
          return;
        }
        if (virtualRef.current) {
          dataLayerRef.current?.scrollToMessage(normalizedId, {
            align: "center",
            behavior: preferredScrollBehavior("smooth"),
          });
        } else {
          mountAllRef.current();
        }
        const started = performance.now();
        const retry = () => {
          if (jumpRequestSeqRef.current !== jumpSeq) return;
          if (tryJump()) {
            onJumpToMessage?.(normalizedId);
            return;
          }
          if (performance.now() - started < 1500) {
            jumpFrameRef.current = requestAnimationFrame(retry);
          }
        };
        cancelAnimationFrame(jumpFrameRef.current);
        jumpFrameRef.current = requestAnimationFrame(retry);
      };
      const hasLoadedTarget = itemsRef.current.some(
        (item) => item.id === normalizedId,
      );
      if (!hasLoadedTarget && onLoadMessageWindowRef.current) {
        void onLoadMessageWindowRef.current(normalizedId).then((loaded) => {
          if (!loaded || jumpRequestSeqRef.current !== jumpSeq) return;
          cancelAnimationFrame(jumpFrameRef.current);
          jumpFrameRef.current = requestAnimationFrame(scrollAndRetry);
        });
        return;
      }
      scrollAndRetry();
    },
    [findLegacyQuotedMessageId, onJumpToMessage],
  );

  const virtualCells: VirtualCell[] = [];
  const tailNodes: ReactNode[] = [];
  if (virtual) {
    const all: VirtualCell[] = [];
    items.forEach((item, index) => {
      if (coupledAttachmentIds.has(item.id)) return;
      if (!showToolActivity && shownFlags[index] !== true) return;
      const nodes = rowsFor(item, index).filter((node) => node != null);
      if (nodes.length > 0) all.push({ id: item.id, node: nodes });
    });
    const { head } = splitVirtualTail(all.length);
    for (const cell of all.slice(0, head)) virtualCells.push(cell);
    for (const cell of all.slice(head))
      for (const node of cell.node as ReactNode[]) tailNodes.push(node);
  }

  return (
    <TtsReadyContext value={ttsReady}>
      {channelId && chatConfig?.botId ? (
        <ChatActivity
          awaitingPerson={awaitingPerson}
          botId={chatConfig.botId}
          channelId={channelId}
          live={live}
          onJump={handleJumpToMessage}
          turns={compact.activityTurns}
          waitingCalls={waitingCalls}
        />
      ) : null}
      <ToolCallBindingsProvider value={toolCallBindings}>
        <ReportBrokenChatImageContext value={reportBrokenChatImage}>
          <MessageScrollerProvider
            autoScroll={false}
            scrollMargin={0}
            scrollPreviousItemPeek={48}
          >
            <MessageScroller>
              {/* 纯色画布非滚动顶渐隐护幕（24px，零 mask-image，壁纸画布由 CSS 自动隐藏） */}
              <div aria-hidden="true" className="top-fade-veil" />
              <MessageScrollerViewport
                ref={viewportRef}
                preserveScrollOnPrepend={false}
                // 补历史时靠浏览器原生滚动锚定保位（jank P1-2）；贴底态由 SettleAtEnd 维护 data-cb-pinned="true" 关闭原生锚定。
                className="[overflow-anchor:auto]"
              >
                <MessageScrollerContent
                  aria-busy={busy}
                  data-testid="chat-transcript"
                  data-tail-first-pending={tailPending ? "" : undefined}
                  data-tail-first-truncated={tailTruncated ? "" : undefined}
                  className="mx-auto w-full max-w-[calc(var(--chat-content-w,744px)+2*var(--chat-gutter,16px))] gap-[var(--turn-gap)] px-[var(--chat-gutter,16px)] pt-6 chat-scroll-pad chat-direct-log"
                >
                  {topNotice ? (
                    <div className="chat-top-notice">{topNotice}</div>
                  ) : null}
                  <div
                    className="contents"
                    data-testid="transcript-history-more"
                  >
                    {((tailTruncated && !virtual) || hasEarlierHistory) &&
                    hasTranscriptRows ? (
                      <button
                        aria-busy={earlierHistoryLoading}
                        className="chat-history-more"
                        data-surface="bubble"
                        disabled={earlierHistoryLoading}
                        onClick={requestEarlierHistory}
                        type="button"
                      >
                        {earlierHistoryLoading
                          ? t("transcript.loadingEarlier")
                          : earlierHistoryFailed
                            ? t("transcript.earlierFailed")
                            : t("transcript.showEarlier")}
                      </button>
                    ) : null}
                  </div>
                  {items.length === 0 && restoring ? (
                    <RestoringTranscript />
                  ) : null}
                  {virtual ? (
                    <VirtualTranscriptRows
                      cells={virtualCells}
                      handleRef={virtualHandle}
                      layoutKey={topNotice ? 1 : 0}
                      scrollKey={scrollKey ?? ""}
                      viewportRef={viewportRef}
                    />
                  ) : null}
                  {virtual ? tailNodes : renderMountedRows()}
                  {/* 真实 DOM 尾部统一 AI 气泡与垫高：零外部状态条、零输入框上方思考中，空闲零高度。 */}
                  <div className="chat-tail contents">
                    {live && statusOverlays && statusOverlays.length > 0
                      ? statusOverlays.map((overlay) => (
                          <MessageScrollerItem
                            key={`status-overlay:${overlay.id}`}
                            messageId={`status-overlay:${overlay.id}`}
                          >
                            <StatusCheckOverlayRow
                              onDemoteCurrentTurn={onDemoteCurrentTurn}
                              onStopAndRetryStalled={onStopAndRetryStalled}
                              onStopCurrentTurn={onStopCurrentTurn}
                              overlay={overlay}
                            />
                          </MessageScrollerItem>
                        ))
                      : null}
                    <span
                      className="sr-only"
                      data-testid="transcript-live-status"
                      role="status"
                    >
                      {liveStatus}
                    </span>
                    <AssistantTailBubble
                      agentId={agentId}
                      awaitingPerson={awaitingPerson}
                      connectionLabel={connectionLabel}
                      hasTailAssistantText={compact.hasTailAssistantText}
                      hasVisibleLiveAssistantText={hasVisibleLiveAssistantText}
                      live={live}
                      liveKey={compact.liveKey ?? liveSince}
                      livePendingWork={compact.livePendingWork}
                      liveSince={liveSince}
                      onRetry={onRetry}
                      onRetryUnanswered={onRetryUnanswered}
                      onWithdraw={onWithdraw}
                      showThinking={showThinking}
                      showToolActivity={showToolActivity}
                      stopped={stopped}
                      tailPendingWork={compact.tailPendingWork}
                      tailStop={tailErrorAnchorId ? undefined : tailStop}
                      toolNarratesWait={toolNarratesWait}
                    />
                    <LooseConfirmCards
                      resumed={resumedCards}
                      version={items.length}
                    />
                    {/* 历史补全锚点垫高（仅 TAIL_ANCHOR_SLACK_EVENT 使用；默认 display: none 零高度）。 */}
                    <div
                      aria-hidden
                      className="chat-slack"
                      data-chat-slack=""
                      ref={slackRef}
                      style={{ display: "none" }}
                    />
                  </div>
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <TranscriptFindControls
                channelId={channelId}
                handleRef={virtualHandle}
                items={items}
                layerRef={dataLayerRef}
                onLoadMessageWindow={onLoadMessageWindow}
                onRequestAllHistory={mountAll}
                textOf={findTextOf}
                viewportRef={viewportRef}
                virtual={virtual}
                virtualIds={virtualCells.map((cell) => cell.id)}
              />
              <AssistantSelectionBar
                containerRef={viewportRef}
                syncKey={`${channelId ?? scrollKey ?? ""}:${items.length}:${items[items.length - 1]?.id ?? ""}`}
              />
              {bottomPill()}
              <VisibleApprovalPoll enabled={approvalsEnabled} />
              <SettleAtEnd
                busy={busy || live}
                hydrating={hydrating}
                newestUserMessageId={newestUserMessageId}
                opening={opening}
                settleKey={settleKey}
                viewport={viewportRef}
                slack={slackRef}
                sendMode={sendMode}
                {...(scrollKey ? { scrollKey } : {})}
              />
            </MessageScroller>
          </MessageScrollerProvider>
        </ReportBrokenChatImageContext>
      </ToolCallBindingsProvider>
    </TtsReadyContext>
  );

  function appendRowsFor(
    item: TranscriptItem,
    index: number,
    out: ReactNode[],
  ) {
    const stoppedHere = compact.stoppedAfter.has(item.id);
    const fallback = compact.fallbackAfter.get(item.id);
    const rawOrphanWork = compact.orphanWorkAfter.get(item.id);
    // 最后一轮报错（tailStop）时由尾部 AssistantTailBubble 统一承接该轮过程区与错误卡，避免双气泡重复渲染。
    const orphanWork =
      rawOrphanWork &&
      !(tailStop && rawOrphanWork === compact.tailPendingWork) &&
      hasVisibleWorkRow({
        calls: !showToolActivity ? rawOrphanWork.calls : [],
        live: false,
        reasoning: rawOrphanWork.reasoning,
        showThinking,
      })
        ? rawOrphanWork
        : undefined;
    // 「这一轮没有回答」：最后一轮已经有错误气泡（带重试）时不再挂一遍。
    const noAnswer = compact.noAnswerAfter.get(item.id);
    const noAnswerHere = noAnswer !== undefined && !(noAnswer.last && tailStop);
    const row = rowHidden(item.id) ? null : renderRow(item, index);
    if (row !== null) out.push(row);
    const handoff = handoffByAnchorItemId.get(item.id);
    if (handoff) {
      out.push(
        <MessageScrollerItem
          key={`${item.id}:handoff`}
          messageId={`${item.id}:handoff`}
        >
          {handoff.kind === "interrupted" ? (
            <TurnInterruptedMarker
              canRestore={Boolean(
                handoff.canRestoreToBackground &&
                  (!handoff.overrideExpiresAt ||
                    handoff.overrideExpiresAt > Date.now()),
              )}
              onRestoreToBackground={
                onTriageOverride
                  ? () =>
                      onTriageOverride(
                        handoff.triggerMessageId,
                        "restore_interrupted_to_background",
                      )
                  : undefined
              }
            />
          ) : (
            <TurnHandoffChip
              kind={handoff.kind}
              onInspectWorker={onInspectWorker}
              onOpenResult={handleJumpToMessage}
              onStopWorker={
                onStopWorker ??
                (onTriageOverride
                  ? () =>
                      onTriageOverride(
                        handoff.triggerMessageId,
                        "stop_demoted_worker",
                      )
                  : undefined)
              }
              worker={
                handoff.workerId
                  ? workersById?.get(handoff.workerId)
                  : undefined
              }
              workerId={handoff.workerId}
              workerTitle={handoff.workerTitle}
            />
          )}
        </MessageScrollerItem>,
      );
    }
    if (stoppedHere || fallback || noAnswerHere || orphanWork) {
      // 无正文回合的停止/无回答/备用说明/过程统一收敛在标准 AI 气泡内部，绝不裸悬在背景上。
      out.push(
        <MessageScrollerItem
          key={`${item.id}:turn-tail`}
          messageId={`${item.id}:turn-tail`}
        >
          <AssistantNoAnswerBubble
            agentId={agentId}
            explained={noAnswer?.explained}
            fallbackNote={fallback}
            onRetry={
              noAnswerHere && noAnswer?.last && !live
                ? onRetryUnanswered
                : undefined
            }
            showThinking={showThinking}
            showToolActivity={showToolActivity}
            stopped={noAnswerHere ? noAnswer?.stopped : stoppedHere}
            stoppedOnly={!noAnswerHere}
            work={orphanWork}
          />
        </MessageScrollerItem>,
      );
    }
    if (tailErrorAnchorId === item.id && tailStop) {
      out.push(
        <MessageScrollerItem
          key={`${item.id}:tail-stop`}
          messageId={`${item.id}:tail-stop`}
        >
          <AssistantTailBubble
            agentId={agentId}
            awaitingPerson={false}
            hasTailAssistantText={compact.hasTailAssistantText}
            hasVisibleLiveAssistantText={false}
            live={false}
            liveSince={0}
            onRetry={onRetry}
            onRetryUnanswered={onRetryUnanswered}
            onWithdraw={onWithdraw}
            showThinking={showThinking}
            showToolActivity={showToolActivity}
            stopped={stopped}
            tailPendingWork={compact.tailPendingWork}
            tailStop={tailStop}
            toolNarratesWait={false}
          />
        </MessageScrollerItem>,
      );
    }
  }

  function renderMountedRows(): ReactNode[] {
    const out: ReactNode[] = [];
    for (const [item, index] of mountedRows) {
      appendRowsFor(item, index, out);
    }
    return out;
  }

  /** 一条消息对应的那几行（它自己 + 无正文回合的统一 AI 收尾气泡）。旧路径和虚拟化共用。 */
  function rowsFor(item: TranscriptItem, index: number): ReactNode[] {
    const out: ReactNode[] = [];
    appendRowsFor(item, index, out);
    return out;
  }

  function renderRow(item: TranscriptItem, index: number) {
    return item.kind === "reasoning" ? null : item.kind === "browser" ? (
      compact.browserCards.has(item.id) || showToolActivity ? (
        <MessageScrollerItem
          data-row="activity"
          key={item.id}
          messageId={item.id}
        >
          <Arriving delay={delays.delayFor(item.id, index, items.length)}>
            <BrowserActivity
              active={
                live &&
                (index === items.length - 1 ||
                  item.steps.some((step) => step.result === undefined))
              }
              agentId={agentId}
              group={item}
              recent={index >= items.length - 8}
            />
          </Arriving>
        </MessageScrollerItem>
      ) : null
    ) : item.kind === "tool" ? (
      <MessageScrollerItem
        data-row="activity"
        key={item.id}
        messageId={item.id}
      >
        <TranscriptToolCall
          args={item.toolCall.function.arguments}
          delay={delays.delayFor(item.id, index, items.length)}
          name={item.toolCall.function.name}
          result={item.result}
          suppressedFileUrls={suppressedUrlsByTool.get(item.id)}
          toolCallId={item.id}
          turnEnded={!compact.liveTools.has(item.id)}
        />
        <ActivityJumpButton
          name={item.toolCall.function.name}
          toolCallId={item.id}
        />
        {/* 确认卡片（DESIGN.md §58）：画在这个工具调用下面；设备改文件时带 diff（§62）。仅当前运行中或确认表里确有记录时挂载。 */}
        {compact.liveTools.has(item.id) || askedCallKeys.has(item.id) ? (
          <ToolCallConfirmCards
            answered={item.result !== undefined}
            callKey={item.id}
            recent={index >= items.length - 8}
            toolCallId={item.toolCall.id}
            toolName={item.toolCall.function.name}
          />
        ) : null}
      </MessageScrollerItem>
    ) : item.kind === "activity" ? (
      <MessageScrollerItem key={item.id} messageId={item.id}>
        <TranscriptActivity
          delay={delays.delayFor(item.id, index, items.length)}
          message={item.message}
        />
      </MessageScrollerItem>
    ) : item.kind === "text" ? (
      <MessageScrollerItem
        data-direct-delivery={
          item.role === "user"
            ? directDeliveryByMessageId?.get(item.id)?.status
            : undefined
        }
        key={item.id}
        messageId={item.id}
        scrollAnchor={anchorRows.has(item.id)}
      >
        <TranscriptMessage
          agentId={agentId}
          animate={delays.animateFor(item.id)}
          attachments={
            index > 0 &&
            items[index - 1]?.kind === "attachments" &&
            items[index - 1]?.id === `${item.id}:attachments`
              ? (
                  items[index - 1] as Extract<
                    TranscriptItem,
                    { kind: "attachments" }
                  >
                ).attachments
              : undefined
          }
          branch={item.branch}
          canRegenerate={
            !live &&
            item.role === "assistant" &&
            compact.endsResponse.has(item.id)
          }
          commandNames={commandNames}
          copyText={compact.turnCopyText.get(item.id)}
          createdAt={item.createdAt}
          delay={delays.delayFor(item.id, index, items.length)}
          delivery={
            item.role === "user"
              ? directDeliveryByMessageId?.get(item.id)
              : undefined
          }
          editable={
            isPersonSentMessage(item.role, item.text) &&
            isEditableUserText(item.text)
          }
          fallbackNote={compact.fallbackInBubble.get(item.id)}
          interactionBlocks={item.interactionBlocks}
          memories={compact.memories.get(item.id)}
          messageId={item.id}
          onJumpToMessage={handleJumpToMessage}
          onTriageOverride={onTriageOverride}
          processSince={
            compact.turnProcess.get(item.id)?.live ? liveSince : undefined
          }
          processStatusLabel={
            compact.turnProcess.get(item.id)?.live ? workStatusLabel : undefined
          }
          replyToId={
            compact.replyTo.get(item.id)?.id ??
            legacyQuoteIndex.byMessageId.get(item.id)
          }
          replyToLabel={compact.replyTo.get(item.id)?.label}
          replyToText={compact.replyTo.get(item.id)?.text}
          role={item.role}
          showActions={compact.endsResponse.has(item.id)}
          showTimestamp={compact.footerAnchors.has(item.id)}
          showToolActivity={showToolActivity}
          stoppedMark={compact.stoppedInBubble.has(item.id)}
          text={item.text}
          tone={compact.tone.get(item.id)}
          triage={
            item.role === "user" ? triageByMessageId?.get(item.id) : undefined
          }
          turnProcess={compact.turnProcess.get(item.id)}
        />
      </MessageScrollerItem>
    ) : item.kind === "attachments" ? (
      coupledAttachmentIds.has(item.id) ? null : (
        <MessageScrollerItem
          data-direct-delivery={(() => {
            const parentId = item.id.endsWith(":attachments")
              ? item.id.slice(0, -":attachments".length)
              : undefined;
            return parentId
              ? directDeliveryByMessageId?.get(parentId)?.status
              : undefined;
          })()}
          key={item.id}
          messageId={item.id}
          scrollAnchor={anchorRows.has(item.id)}
        >
          {(() => {
            const parentId = item.id.endsWith(":attachments")
              ? item.id.slice(0, -":attachments".length)
              : undefined;
            const next = items[index + 1];
            const standalone = Boolean(
              parentId && !(next?.kind === "text" && next.id === parentId),
            );
            return (
              <TranscriptAttachments
                attachments={item.attachments}
                createdAt={item.createdAt}
                delay={delays.delayFor(item.id, index, items.length)}
                delivery={
                  parentId
                    ? directDeliveryByMessageId?.get(parentId)
                    : undefined
                }
                messageId={parentId}
                onTriageOverride={onTriageOverride}
                standalone={standalone}
                triage={parentId ? triageByMessageId?.get(parentId) : undefined}
              />
            );
          })()}
        </MessageScrollerItem>
      )
    ) : (
      // Every member of the union is handled above. `assertNever` types `item` as
      // `never` here, so a future addition to `VisibleChatItem` fails to typecheck at
      // this call instead of silently falling into this branch and rendering nothing.
      assertNever(item)
    );
  }
}

export const ChatTranscript = memo(
  ChatTranscriptImpl,
  areChatTranscriptPropsEqual,
);

const EMPTY_STOPS: ReadonlySet<string> = new Set();

import { IconBox } from "@tabler/icons-react";
import {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import {
  BranchSwitcher,
  EditAction,
  MessageEditor,
  RegenerateAction,
  SpeakAction,
  WithdrawAction,
} from "@/components/chat/message-actions";
import {
  CopyAction,
  MessageFooter,
  MessageTimestamp,
} from "@/components/chat/message-footer";
import { ReplyQuote } from "@/components/chat/reply-quote";
import { hasVisibleWorkRow, WorkRow } from "@/components/chat/work-card";
import {
  HiddenMarkdownImage,
  MessageRichPreviews,
} from "@/components/rich-previews/rich-previews";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { MessageContent, Message as MessageRow } from "@/components/ui/message";
import { readFiring } from "@/lib/channels/routine-firing";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  type LiveReasoningSegment,
  useLiveMessageText,
} from "@/lib/chat/session-client";
import { useShowThinking } from "@/lib/chat/thinking-visibility";
import type { WorkCall } from "@/lib/chat/work-steps";
import { t, useLocale, useT } from "@/lib/i18n";
import { markdownComponents } from "@/lib/markdown";
import { formatAbsoluteTime } from "@/lib/relative-time";
import { splitChatOrigin } from "../../../../../shared/chat-origin";
import type {
  MidTurnTriageInfo,
  TriageOverrideAction,
} from "../../../../../shared/interaction-protocol";
import {
  type MessageBranchInfo,
  sameMessageBranch,
} from "../../../../../shared/message-branch";
import type { SentAttachment } from "../chat-messages";
import { Arriving, RoutineFiring } from "./arriving";
import type { MemoryPillItem } from "./memory-pills";
import { MemoryPills, QuoteReplyAction, splitUserQuote } from "./memory-pills";
import {
  AttachmentTiles,
  sameDelivery,
  sameSentAttachments,
  sameTriage,
  toEditableAttachments,
} from "./transcript-attachments";
import type { DirectDeliveryState } from "./transcript-rows";
import {
  DirectDeliveryHint,
  ReadMark,
  ServerRow,
  serverRowKind,
  splitSkillChip,
  UserTriageHint,
} from "./transcript-rows";
import type { TurnProcessEntry } from "./turn-compaction";
export type TranscriptMessageProps = {
  agentId?: string | undefined;
  animate?: boolean | undefined;
  /** 同级分支元数据（`branchCount > 1` 时在页脚渲染 `< 1 / N >` 切换器）。 */
  branch?: MessageBranchInfo | undefined;
  /** 已完成的助手回答：下面带「重新生成」操作项（DESIGN.md §67）。 */
  canRegenerate?: boolean;
  commandNames?: string;
  createdAt?: string | undefined;
  delay: number;
  /** 用户自己发的一条：下面带「编辑」，点了气泡原地变编辑框（DESIGN.md §67）。 */
  editable?: boolean;
  /** 换了备用模型的说明，内嵌在同回合 AI 气泡底部。 */
  fallbackNote?: string | undefined;
  /** 同轮紧耦聚合的用户附件（6px 间距）。 */
  attachments?: readonly SentAttachment[] | undefined;
  memories?: readonly MemoryPillItem[] | undefined;
  messageId?: string;
  /** 确定性回复引用（无彩条 `╭─` 胶囊）：含后台并行任务完成汇报与 `bgtool` 回投。 */
  replyToId?: string | undefined;
  replyToText?: string | undefined;
  replyToLabel?: string | undefined;
  onJumpToMessage?:
    | ((messageId: string, fallbackExcerpt?: string) => void)
    | undefined;
  /** 服务端结构化下发的版本化交互区块信封列表。 */
  interactionBlocks?: readonly unknown[] | undefined;
  /** 直插用户气泡的分诊状态与低置信 1 键纠偏回调。 */
  triage?: MidTurnTriageInfo | undefined;
  /** 未落库直插用户消息的原位送达/失败状态与操作。 */
  delivery?: DirectDeliveryState | undefined;
  onTriageOverride?:
    | ((
        messageId: string,
        override: TriageOverrideAction,
      ) => Promise<void> | void)
    | undefined;
  /** 本回合过程区开始时间戳（进行中用于秒表连续计时）。 */
  processSince?: number | undefined;
  /** 本回合过程区状态覆盖文案（如「正在恢复连接」）。 */
  processStatusLabel?: string | undefined;
  role: "user" | "assistant";
  text: string;
  /** 1A 单回合唯一操作栏：仅回合最后一段助手正文为 true。 */
  showActions?: boolean | undefined;
  /** CB-160：回合末段助手正文流式首帧起即占稳底部 26px 元信息条槽位，实现流式结束 0px 跳动。 */
  showTimestamp?: boolean | undefined;
  showToolActivity?: boolean | undefined;
  /** 用户手动停止标记，内嵌在同回合 AI 气泡底部。 */
  stoppedMark?: boolean | undefined;
  /** 复制按钮使用的整回合正文（多段回复合并复制）。 */
  copyText?: string | undefined;
  /** 同回合思考与工具过程，直接内嵌于同一 AI 气泡顶部（受 `showThinking` 控制）。 */
  turnProcess?: TurnProcessEntry | undefined;
  /** compactTurns：开场一句 / 过程话 / 结果。 */
  tone?: "lead" | "step" | "final" | undefined;
};
export function sameMemories(
  a: readonly MemoryPillItem[] | undefined,
  b: readonly MemoryPillItem[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === (b?.length ?? 0);
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      item.id === other.id &&
      item.noteId === other.noteId &&
      item.summary === other.summary &&
      item.kind === other.kind &&
      item.subject === other.subject &&
      item.action === other.action
    );
  });
}

export function sameWorkCalls(
  a: readonly WorkCall[],
  b: readonly WorkCall[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((call, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      call.id === other.id &&
      call.name === other.name &&
      call.arguments === other.arguments &&
      call.done === other.done &&
      call.failed === other.failed &&
      call.stopped === other.stopped
    );
  });
}

export function sameReasoningSegments(
  a: readonly LiveReasoningSegment[] | undefined,
  b: readonly LiveReasoningSegment[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every(
    (segment, index) =>
      segment.id === b[index]?.id && segment.text === b[index]?.text,
  );
}

export function sameTurnProcess(
  a: TurnProcessEntry | undefined,
  b: TurnProcessEntry | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.key === b.key &&
    a.live === b.live &&
    a.answered === b.answered &&
    a.stopped === b.stopped &&
    a.awaitingApproval === b.awaitingApproval &&
    a.reasoning === b.reasoning &&
    sameReasoningSegments(a.reasoningSegments, b.reasoningSegments) &&
    sameWorkCalls(a.calls, b.calls)
  );
}

export function sameTranscriptMessage(
  prev: TranscriptMessageProps,
  next: TranscriptMessageProps,
): boolean {
  return (
    prev.agentId === next.agentId &&
    prev.animate === next.animate &&
    sameMessageBranch(prev.branch, next.branch) &&
    prev.canRegenerate === next.canRegenerate &&
    prev.commandNames === next.commandNames &&
    prev.copyText === next.copyText &&
    prev.createdAt === next.createdAt &&
    prev.delay === next.delay &&
    prev.editable === next.editable &&
    prev.fallbackNote === next.fallbackNote &&
    prev.messageId === next.messageId &&
    prev.onJumpToMessage === next.onJumpToMessage &&
    prev.onTriageOverride === next.onTriageOverride &&
    prev.processSince === next.processSince &&
    prev.processStatusLabel === next.processStatusLabel &&
    prev.replyToId === next.replyToId &&
    prev.replyToLabel === next.replyToLabel &&
    prev.replyToText === next.replyToText &&
    prev.role === next.role &&
    prev.showActions === next.showActions &&
    prev.showTimestamp === next.showTimestamp &&
    prev.showToolActivity === next.showToolActivity &&
    prev.stoppedMark === next.stoppedMark &&
    prev.text === next.text &&
    prev.tone === next.tone &&
    prev.interactionBlocks === next.interactionBlocks &&
    sameSentAttachments(prev.attachments, next.attachments) &&
    sameMemories(prev.memories, next.memories) &&
    sameTurnProcess(prev.turnProcess, next.turnProcess) &&
    sameTriage(prev.triage, next.triage) &&
    sameDelivery(prev.delivery, next.delivery)
  );
}

/**
 * One drawn message, and it is memoised on PRIMITIVES ON PURPOSE.
 *
 * A streamed answer changes `messages` on every chunk, and `toVisibleChatItems` builds fresh objects
 * from it each time — so a memo comparing item objects would miss on every single one and buy
 * nothing. Passing role and text means an untouched message compares equal and is skipped.
 *
 * MEASURED, BEFORE AND AFTER. One reply into a 25-message thread cost 76 transcript renders and
 * 1,890 message renders, because every message in the history re-parsed its markdown on every
 * chunk. That is the jank: the scroll was following a list that rebuilt itself 76 times.
 *
 * It is also what keeps the entrance honest — no remount means no replay of the fade.
 */
/** 正文里的 Markdown 图片不内联画，统一进气泡下面的图片卡 / 一摞（DESIGN.md §31）。 */
export const richMarkdownComponents = {
  ...markdownComponents,
  img: HiddenMarkdownImage,
};
export const LiveBotBubbles = memo(function LiveBotBubbles({
  animate,
  delay,
  interactionBlocks,
  messageId,
  processHeader,
  replyToId,
  replyToText,
  text,
  tone,
  turnNotice,
}: {
  animate?: boolean | undefined;
  delay?: number | undefined;
  interactionBlocks?: readonly unknown[] | undefined;
  messageId?: string | undefined;
  processHeader?: ReactNode | undefined;
  replyToId?: string | undefined;
  replyToText?: string | undefined;
  text: string;
  tone?: "lead" | "final" | undefined;
  turnNotice?: ReactNode | undefined;
}) {
  const scope = useConversationScope();
  const live = useLiveMessageText(scope?.threadId, messageId, text);
  return (
    <BotBubbles
      animate={animate}
      components={richMarkdownComponents}
      delay={delay}
      interactionBlocks={interactionBlocks}
      processHeader={processHeader}
      replyToId={replyToId}
      replyToText={replyToText}
      streaming={live.streaming}
      text={live.text}
      tone={tone}
      turnNotice={turnNotice}
    />
  );
});
const LIVE_PREVIEW_THROTTLE_MS = 250;

function useThrottledStreamingText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(text);
  const latestRef = useRef(text);
  const shownRef = useRef(shown);
  const lastCommitRef = useRef(Date.now());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  latestRef.current = text;
  shownRef.current = shown;

  useEffect(() => {
    if (!streaming) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      lastCommitRef.current = Date.now();
      if (shownRef.current !== text) setShown(text);
      return;
    }
    if (text === shownRef.current) return;
    const elapsed = Date.now() - lastCommitRef.current;
    if (elapsed >= LIVE_PREVIEW_THROTTLE_MS) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      lastCommitRef.current = Date.now();
      setShown(text);
      return;
    }
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastCommitRef.current = Date.now();
      setShown(latestRef.current);
    }, LIVE_PREVIEW_THROTTLE_MS - elapsed);
  }, [text, streaming]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  return streaming ? shown : text;
}

const LiveMessageRichPreviews = memo(function LiveMessageRichPreviews({
  align,
  messageId,
  text,
}: {
  align: "start" | "end";
  messageId?: string | undefined;
  text: string;
}) {
  const scope = useConversationScope();
  const live = useLiveMessageText(scope?.threadId, messageId, text);
  const previewText = useThrottledStreamingText(live.text, live.streaming);
  return (
    <MessageRichPreviews
      align={align}
      streaming={live.streaming}
      text={previewText}
    />
  );
});
export const TranscriptMessage = memo(function TranscriptMessage({
  agentId,
  animate = false,
  attachments,
  branch,
  canRegenerate = false,
  commandNames = "",
  copyText,
  createdAt,
  delay,
  delivery,
  editable = false,
  fallbackNote,
  interactionBlocks,
  memories,
  messageId,
  onJumpToMessage,
  onTriageOverride,
  processSince,
  processStatusLabel,
  replyToId,
  replyToLabel,
  replyToText,
  role,
  showActions = false,
  showTimestamp = false,
  showToolActivity = false,
  stoppedMark = false,
  text,
  tone,
  triage,
  turnProcess,
}: TranscriptMessageProps) {
  useLocale();
  const [editing, setEditing] = useState(false);
  const [withdrawPending, setWithdrawPending] = useState(false);
  const showThinking = useShowThinking();
  const isUser = role === "user";
  // Visible assistant text always uses the same bubbles, including a live or interrupted
  // intermediate message. compactTurns owns whether narration is folded into the work row.
  /*
   * Checked before anything else a person's message gets. A firing is not a person's message: the
   * chip split, the end alignment and the bubble are all wrong for it, and each one of them would
   * have to learn about firings separately if this branched any later.
   */
  if (isUser && serverRowKind(text) !== null) {
    return (
      <MessageRow align="start">
        <MessageContent className="w-full">
          <Arriving animate={animate} delay={delay}>
            <ServerRow messageId={messageId ?? ""} text={text} />
          </Arriving>
        </MessageContent>
      </MessageRow>
    );
  }
  const firing = isUser ? readFiring(text) : null;
  if (firing !== null) {
    return (
      <MessageRow align="start">
        <MessageContent>
          <Arriving animate={animate} delay={delay}>
            <RoutineFiring instruction={firing} />
          </Arriving>
        </MessageContent>
      </MessageRow>
    );
  }
  const align = isUser ? "end" : "start";
  // Slack/Teams turns carry a model-facing participant line; show a marker instead of the line.
  const origin = isUser ? splitChatOrigin(text) : null;
  const rawSaid = origin ? origin.text : text;
  const userQuoteSplit = isUser ? splitUserQuote(rawSaid) : { body: rawSaid };
  const said = userQuoteSplit.body;
  const invoked = isUser ? splitSkillChip(said, commandNames) : null;

  if (isUser && editing && messageId) {
    return (
      <MessageRow align={align}>
        <MessageContent className="w-full">
          <MessageEditor
            attachments={toEditableAttachments(attachments)}
            initial={rawSaid}
            messageId={messageId}
            onClose={() => setEditing(false)}
          />
        </MessageContent>
      </MessageRow>
    );
  }

  return (
    <MessageRow align={align}>
      <MessageContent>
        <Arriving animate={animate} delay={delay}>
          {/*
            A Bot's message takes the whole column, not the width of its words: block content
            inside it — a fenced code block, a table — should span the transcript rather than
            shrink to its own text. A person's bubble keeps fitting what they said.
          */}
          {/*
            机器人的回复按段画成几个短气泡（DESIGN.md §69 BotBubbles）：短段落贴着文字宽度，表格 / 代码 /
            清单 / 草稿整列宽。下面这个 Bubble 现在只画人的消息。
          */}
          {!isUser ? (
            (() => {
              const processCalls =
                turnProcess && !showToolActivity ? turnProcess.calls : [];
              const showProcessHeader = Boolean(
                turnProcess &&
                  hasVisibleWorkRow({
                    awaitingApproval: turnProcess.awaitingApproval,
                    calls: processCalls,
                    live: turnProcess.live,
                    reasoning: turnProcess.reasoning,
                    showThinking,
                    statusLabel: turnProcess.live
                      ? processStatusLabel
                      : undefined,
                  }),
              );
              const processHeader =
                showProcessHeader && turnProcess ? (
                  <WorkRow
                    agentId={agentId}
                    awaitingApproval={turnProcess.awaitingApproval}
                    calls={processCalls}
                    embedded
                    live={turnProcess.live}
                    notes={turnProcess.notes}
                    reasoning={turnProcess.reasoning}
                    reasoningSegments={turnProcess.reasoningSegments}
                    showThinking={showThinking}
                    since={turnProcess.live ? processSince : undefined}
                    statusLabel={
                      turnProcess.live ? processStatusLabel : undefined
                    }
                    turnKey={turnProcess.key}
                    unanswered={
                      !turnProcess.live &&
                      !turnProcess.stopped &&
                      !turnProcess.answered
                    }
                  />
                ) : undefined;
              const turnNotice =
                stoppedMark || fallbackNote ? (
                  <>
                    {stoppedMark ? (
                      <div
                        className="chat-stopped-mark"
                        data-testid="turn-stopped"
                      >
                        {t("bubbles.stopped")}
                      </div>
                    ) : null}
                    {fallbackNote ? (
                      <div
                        className="chat-fallback-note"
                        data-testid="turn-fallback"
                      >
                        {fallbackNote}
                      </div>
                    ) : null}
                  </>
                ) : undefined;
              return (
                <>
                  {replyToText &&
                  !(
                    /^\s*>\s*\S/.test(text) && /\r?\n\s*\r?\n\s*\S/.test(text)
                  ) ? (
                    <ReplyQuote
                      excerpt={replyToText}
                      label={replyToLabel ?? t("bubbles.reply")}
                      onJump={onJumpToMessage}
                      targetMessageId={replyToId}
                    />
                  ) : null}
                  <LiveBotBubbles
                    animate={animate}
                    delay={delay}
                    interactionBlocks={interactionBlocks}
                    messageId={messageId}
                    processHeader={processHeader}
                    text={text}
                    tone={tone === "lead" ? "lead" : "final"}
                    turnNotice={turnNotice}
                  />
                </>
              );
            })()
          ) : (
            <div
              className="flex w-full flex-col items-end gap-[6px]"
              data-user-coupled={
                attachments && attachments.length > 0 ? "true" : undefined
              }
            >
              {attachments && attachments.length > 0 ? (
                <AttachmentTiles attachments={attachments} />
              ) : null}
              {userQuoteSplit.quote ? (
                <ReplyQuote
                  className="self-end"
                  excerpt={userQuoteSplit.quote}
                  label={t("memory.quote")}
                  onJump={onJumpToMessage}
                  targetMessageId={replyToId}
                />
              ) : null}
              <Bubble align={align} variant="muted">
                <BubbleContent>
                  {/* A person's own message is shown exactly as they typed it. */}
                  <span className="whitespace-pre-wrap [font-feature-settings:'calt'_0]">
                    {origin && (
                      <span className="mr-1.5 inline-flex items-center rounded bg-foreground/10 px-1.5 py-0.5 align-middle text-foreground/70 text-xs">
                        {t("transcript.via")}
                        {origin.via}
                      </span>
                    )}
                    {invoked ? (
                      <>
                        <span className="mr-1 inline-flex items-center gap-1 rounded bg-foreground/10 px-1.5 py-0.5 align-middle font-mono text-foreground/80 text-xs">
                          <IconBox className="size-3 shrink-0" />/{invoked.chip}
                        </span>
                        {invoked.rest}
                      </>
                    ) : (
                      said
                    )}
                  </span>
                </BubbleContent>
              </Bubble>
            </div>
          )}
          {/*
            链接卡 / 图片一摞（DESIGN.md §31）。开场一句也要带：正文里出卡的链接行已经拿掉了（useDisplayText），
            不画卡这行链接就没了；流式时第一段一直是「开场」，以前要等写完才一下子冒出卡片。
          */}
          {isUser ? (
            <MessageRichPreviews align={align} text={said} />
          ) : (
            <LiveMessageRichPreviews
              align={align}
              messageId={messageId}
              text={text}
            />
          )}
          {!isUser && memories && memories.length > 0 ? (
            <MemoryPills items={memories} />
          ) : null}
          {isUser && delivery && (delivery.status !== "pending" || !triage) ? (
            <DirectDeliveryHint delivery={delivery} />
          ) : isUser && triage ? (
            <UserTriageHint onOverride={onTriageOverride} triage={triage} />
          ) : isUser && messageId ? (
            <ReadMark messageId={messageId} />
          ) : null}
          {(() => {
            const hasTimestamp = Boolean(
              createdAt && formatAbsoluteTime(createdAt),
            );
            if (isUser) {
              const showUserActions = Boolean(
                editable && messageId && !delivery,
              );
              const hasBranches = Boolean(branch && branch.branchCount > 1);
              if (!showUserActions && !hasBranches && !hasTimestamp)
                return null;
              return (
                <MessageFooter
                  actions={
                    showUserActions || hasBranches ? (
                      <>
                        {hasBranches ? (
                          <BranchSwitcher branch={branch} />
                        ) : null}
                        {showUserActions && messageId ? (
                          <>
                            {/* biome-ignore lint/a11y/useValidAriaRole: role 是组件自己的 prop（消息作者），不是 ARIA role */}
                            <QuoteReplyAction
                              messageId={messageId}
                              role="user"
                              text={said}
                            />
                            <EditAction onEdit={() => setEditing(true)} />
                            <WithdrawAction
                              messageId={messageId}
                              onPendingChange={setWithdrawPending}
                            />
                          </>
                        ) : null}
                      </>
                    ) : null
                  }
                  align="end"
                  pinned={withdrawPending || hasBranches}
                  timestamp={
                    hasTimestamp ? (
                      <MessageTimestamp createdAt={createdAt} />
                    ) : null
                  }
                />
              );
            }
            const showBotActions = Boolean(showActions && text.trim());
            const showBotTimestamp = Boolean(
              showTimestamp && hasTimestamp && text.trim(),
            );
            const hasBotBranches = Boolean(branch && branch.branchCount > 1);
            if (!showBotActions && !showBotTimestamp && !hasBotBranches)
              return null;
            return (
              <BotMessageFooter
                branch={branch}
                canRegenerate={canRegenerate}
                copyText={copyText ?? text}
                createdAt={createdAt}
                messageId={messageId}
                showBotActions={showBotActions}
                showBotTimestamp={showBotTimestamp}
              />
            );
          })()}
        </Arriving>
      </MessageContent>
    </MessageRow>
  );
}, sameTranscriptMessage);

/** 由 ChatTranscript 顶层单次查询下发 TTS 可用态，避免每条助手消息各自挂独立 QueryObserver。 */
export const TtsReadyContext = createContext(false);

/**
 * 助手消息末段页脚（收口至唯一 `MessageFooter`）：
 * - 时间戳稳贴气泡左缘，操作栏在右侧悬停/键盘聚焦显现（0px 位移抖动）；
 * - 彻底移除底部重复「思考 / 过程」按钮，思考与工具过程仅在气泡内顶部单一入口查看；
 * - 仅复制反馈态、朗读活跃态或重新生成进行中时打标 `pinned` 保持不闪烁。
 */
export function BotMessageFooter({
  branch,
  canRegenerate,
  copyText,
  createdAt,
  messageId,
  showBotActions,
  showBotTimestamp,
}: {
  branch?: MessageBranchInfo | undefined;
  canRegenerate: boolean;
  copyText: string;
  createdAt?: string | undefined;
  messageId?: string | undefined;
  showBotActions: boolean;
  showBotTimestamp: boolean;
}) {
  useT();
  useT();
  const ttsReady = useContext(TtsReadyContext);
  const [copyActive, setCopyActive] = useState(false);
  const [speechActive, setSpeechActive] = useState(false);
  const [regeneratePending, setRegeneratePending] = useState(false);
  const hasBranches = Boolean(branch && branch.branchCount > 1);
  const actionsPinned = Boolean(
    copyActive || speechActive || regeneratePending || hasBranches,
  );
  const pinned = Boolean(speechActive || regeneratePending || hasBranches);
  return (
    <MessageFooter
      actions={
        showBotActions || hasBranches ? (
          <>
            {showBotActions ? (
              <>
                <CopyAction
                  ariaLabel={t("msg.copyAnswerAria")}
                  onActiveChange={setCopyActive}
                  text={copyText}
                />
                {/* biome-ignore lint/a11y/useValidAriaRole: role 是组件自己的 prop（消息作者），不是 ARIA role */}
                <QuoteReplyAction
                  messageId={messageId}
                  role="assistant"
                  text={copyText}
                />
                {ttsReady ? (
                  <SpeakAction
                    messageId={messageId ?? "msg"}
                    onActiveChange={setSpeechActive}
                    text={copyText}
                  />
                ) : null}
                {canRegenerate ? (
                  <RegenerateAction
                    messageId={messageId}
                    onPendingChange={setRegeneratePending}
                  />
                ) : null}
              </>
            ) : null}
            {hasBranches ? <BranchSwitcher branch={branch} /> : null}
          </>
        ) : null
      }
      actionsPinned={actionsPinned}
      align="start"
      pinned={pinned}
      timestamp={
        showBotTimestamp ? <MessageTimestamp createdAt={createdAt} /> : null
      }
    />
  );
}

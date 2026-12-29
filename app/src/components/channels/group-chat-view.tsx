import {
  IconAlertTriangle,
  IconAt,
  IconChevronDown,
  IconDownload,
  IconRefresh,
  IconSend,
  IconTarget,
  IconUsers,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Children,
  type ComponentProps,
  isValidElement,
  type KeyboardEvent,
  memo,
  type ReactNode,
  type SubmitEvent,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { VirtualizerHandle } from "virtua";
import { BotAvatar } from "@/components/agents/bot-avatar";
import { SettleAtEnd } from "@/components/channels/transcript/settle-at-end";
import {
  TranscriptFindControls,
  type VirtualCell,
  VirtualTranscriptRows,
} from "@/components/channels/virtual-transcript";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import { InteractionRuntimeProvider } from "@/components/chat/interaction-registry";
import { LiveStatusBubble } from "@/components/chat/live-status-bubble";
import {
  CopyAction,
  MessageFooter,
  MessageTimestamp,
} from "@/components/chat/message-footer";
import { PageSkeleton } from "@/components/layout/page-shell";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Message,
  MessageContent,
  MessageHeader,
} from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  measureViewportScrollbarGutters,
} from "@/components/ui/message-scroller";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { EmptyState, ErrorCard } from "@/components/ui/skyglass";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { UNSENT_ATTR } from "@/lib/activity";
import {
  applyMentionCompletion,
  detectGoalDeliverableIds,
  detectTrailingMention,
  formatGroupTranscriptMarkdown,
  type GroupBotMember,
  type GroupMessageStatus,
  type GroupTranscriptMessage,
  groupDetailQueryOptions,
  insertBotMention,
  sendGroupMessageMutationOptions,
  splitGroupMentionSegments,
} from "@/lib/channels/group-api";
import type { AgentChannel } from "@/lib/channels/queries";
import { friendlyError } from "@/lib/chat/friendly-error";
import type { TranscriptDataLayer } from "@/lib/chat/transcript-data-layer";
import {
  markDraftSent,
  rememberedDraft,
  setThreadUi,
  wasJustSent,
} from "@/lib/chat/ui-memory";
import { splitVirtualTail } from "@/lib/chat/virtual-transcript";
import { canWriteClipboard, writeClipboard } from "@/lib/clipboard";
import { isComposing } from "@/lib/composing";
import { type MessageKey, useT } from "@/lib/i18n";
import { useKeptVisible } from "@/lib/kept-visible";
import { markdownComponents } from "@/lib/markdown";
import { newId } from "@/lib/new-id";
import { pollingInterval } from "@/lib/polling";
import { formatMessageTime, useRelativeNow } from "@/lib/relative-time";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";
import {
  type InteractionActionEvent,
  type InteractionFollowupEvent,
  NOOP_INTERACTION_OBSERVATION_SINK,
} from "../../../../shared/interaction-protocol";

export type GroupChatChannel = Pick<
  AgentChannel,
  "id" | "name" | "agentIds"
> & {
  active?: boolean;
};

export type GroupChatViewProps = {
  channel: GroupChatChannel;
};

const STATUS_META: Record<
  GroupMessageStatus,
  { labelKey: MessageKey; tone: StatusTone; pulse?: boolean }
> = {
  queued: {
    labelKey: "group.status.queued",
    tone: "neutral",
  },
  running: {
    labelKey: "group.status.running",
    tone: "accent",
    pulse: true,
  },
  waiting: {
    labelKey: "group.status.waiting",
    tone: "warn",
  },
  completed: {
    labelKey: "group.status.completed",
    tone: "ok",
  },
  failed: {
    labelKey: "group.status.failed",
    tone: "danger",
  },
};

const BOT_BADGE_TONES = [
  "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  "border-teal-500/30 bg-teal-500/10 text-teal-700 dark:text-teal-300",
  "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
] as const;

const BOT_MENTION_ON_USER_TONES = [
  "border-sky-300/60 bg-sky-50/90 text-sky-800 dark:border-sky-400/40 dark:bg-sky-950/75 dark:text-sky-200",
  "border-violet-300/60 bg-violet-50/90 text-violet-800 dark:border-violet-400/40 dark:bg-violet-950/75 dark:text-violet-200",
  "border-teal-300/60 bg-teal-50/90 text-teal-800 dark:border-teal-400/40 dark:bg-teal-950/75 dark:text-teal-200",
  "border-amber-300/60 bg-amber-50/90 text-amber-800 dark:border-amber-400/40 dark:bg-amber-950/75 dark:text-amber-200",
] as const;

function downloadMarkdownFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function GroupMessageStatusBadge({ status }: { status: GroupMessageStatus }) {
  const t = useT();
  const meta = STATUS_META[status];
  return (
    <StatusBadge
      className="px-2"
      data-message-status={status}
      dot={meta.pulse}
      dotClassName={meta.pulse ? "size-1.5 animate-pulse" : undefined}
      size="xs"
      tone={meta.tone}
    >
      {t(meta.labelKey)}
    </StatusBadge>
  );
}

function MentionHighlightedText({
  text,
  bots,
  botIndexMap,
  onUserBubble = false,
}: {
  text: string;
  bots: readonly GroupBotMember[];
  botIndexMap: ReadonlyMap<string, number>;
  onUserBubble?: boolean;
}) {
  const segments = useMemo(
    () => splitGroupMentionSegments(text, bots),
    [text, bots],
  );
  const tones = onUserBubble ? BOT_MENTION_ON_USER_TONES : BOT_BADGE_TONES;

  return (
    <p className="whitespace-pre-wrap break-words">
      {segments.map((segment) => {
        if (segment.kind === "text") {
          return <span key={segment.key}>{segment.text}</span>;
        }
        const toneIndex = botIndexMap.get(segment.bot.id) ?? 0;
        const tone = tones[toneIndex % tones.length];
        return (
          <span
            className={cn(
              "mx-0.5 inline-flex items-center rounded-full border px-1.5 py-px text-[0.92em] font-medium align-baseline",
              tone,
            )}
            data-mention-bot={segment.bot.id}
            key={segment.key}
          >
            {segment.text}
          </span>
        );
      })}
    </p>
  );
}

function GroupBottomPill() {
  const t = useT();
  return (
    <MessageScrollerButton className="chat-bottom-pill">
      <IconChevronDown className="size-4" />
      <span className="chat-bottom-pill-t">{t("group.backToBottom")}</span>
    </MessageScrollerButton>
  );
}

type HastNodeLike = {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNodeLike[];
};

function isStandaloneBoldParagraph(
  children: ReactNode,
  node?: HastNodeLike,
): boolean {
  if (Array.isArray(node?.children) && node.children.length > 0) {
    const meaningful = node.children.filter(
      (child) =>
        !(child.type === "text" && (child.value ?? "").trim().length === 0),
    );
    if (meaningful.length === 1) {
      const only = meaningful[0];
      return only?.type === "element" && only.tagName === "strong";
    }
    return false;
  }
  const items = Children.toArray(children).filter(
    (child) => !(typeof child === "string" && child.trim().length === 0),
  );
  if (items.length !== 1) return false;
  const only = items[0];
  if (!isValidElement(only)) return false;
  if (only.type === "strong") return true;
  const props = only.props as Record<string, unknown> | null | undefined;
  return props?.["data-streamdown"] === "strong";
}

function highlightInlineMentionNodes(
  children: ReactNode,
  bots: readonly GroupBotMember[],
  botIndexMap: ReadonlyMap<string, number>,
): ReactNode {
  if (bots.length === 0) return children;
  return Children.map(children, (child) => {
    if (typeof child !== "string" || !/[@＠]/.test(child)) {
      return child;
    }
    const segments = splitGroupMentionSegments(child, bots);
    if (segments.every((segment) => segment.kind === "text")) {
      return child;
    }
    return segments.map((segment) => {
      if (segment.kind === "text") {
        return <span key={segment.key}>{segment.text}</span>;
      }
      const toneIndex = botIndexMap.get(segment.bot.id) ?? 0;
      const tone = BOT_BADGE_TONES[toneIndex % BOT_BADGE_TONES.length];
      return (
        <span
          className={cn(
            "mx-0.5 inline-flex items-center rounded-full border px-1.5 py-px text-[0.92em] font-medium align-baseline",
            tone,
          )}
          data-mention-bot={segment.bot.id}
          key={segment.key}
        >
          {segment.text}
        </span>
      );
    });
  });
}

function createGroupMarkdownComponents(
  bots: readonly GroupBotMember[],
  botIndexMap: ReadonlyMap<string, number>,
) {
  return {
    ...markdownComponents,
    p: ({
      children,
      node,
      ...rest
    }: ComponentProps<"p"> & { node?: HastNodeLike }) => {
      const isLead = isStandaloneBoldParagraph(children, node);
      return (
        <p {...rest} data-prose-lead={isLead ? "true" : undefined}>
          {highlightInlineMentionNodes(children, bots, botIndexMap)}
        </p>
      );
    },
    li: ({ children, ...rest }: ComponentProps<"li">) => (
      <li {...rest}>
        {highlightInlineMentionNodes(children, bots, botIndexMap)}
      </li>
    ),
    strong: ({ children, ...rest }: ComponentProps<"strong">) => (
      <strong {...rest}>
        {highlightInlineMentionNodes(children, bots, botIndexMap)}
      </strong>
    ),
    em: ({ children, ...rest }: ComponentProps<"em">) => (
      <em {...rest}>
        {highlightInlineMentionNodes(children, bots, botIndexMap)}
      </em>
    ),
    td: ({ children, ...rest }: ComponentProps<"td">) => (
      <td {...rest}>
        {highlightInlineMentionNodes(children, bots, botIndexMap)}
      </td>
    ),
    th: ({ children, ...rest }: ComponentProps<"th">) => (
      <th {...rest}>
        {highlightInlineMentionNodes(children, bots, botIndexMap)}
      </th>
    ),
  };
}

function readSavedGroupDraft(channelId: string): string {
  const saved = rememberedDraft(
    channelId,
    (s): s is string => typeof s === "string",
  );
  if (
    !Array.isArray(saved) ||
    saved.length !== 1 ||
    typeof saved[0] !== "string"
  ) {
    return "";
  }
  const text = saved[0];
  if (!text.trim() || wasJustSent(channelId, text)) {
    setThreadUi(channelId, { draft: undefined });
    return "";
  }
  return text;
}

function findPrecedingUserPrompt(
  messages: readonly GroupTranscriptMessage[],
  index: number,
): string | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (candidate && candidate.agentId === null && candidate.text.trim()) {
      return candidate.text;
    }
  }
  return null;
}

function GroupFailedReply({ reason }: { reason: string }) {
  const t = useT();
  const friendly = friendlyError(reason);
  const [open, setOpen] = useState(false);

  return (
    <div
      className="chat-error-card is-embedded"
      data-testid="group-failed-reply"
      role="alert"
    >
      <span aria-hidden="true" className="chat-error-icon">
        <IconAlertTriangle className="size-4" />
      </span>
      <div className="chat-error-body min-w-0 flex-1">
        <div className="chat-error-line">
          <p className="chat-error-copy">
            <span className="chat-error-title">{friendly.title}</span>
            {friendly.hint ? (
              <span className="chat-error-hint">{friendly.hint}</span>
            ) : null}
          </p>
          {friendly.detail ? (
            <div className="chat-error-meta-actions">
              <button
                aria-expanded={open}
                className="chat-error-toggle"
                onClick={() => setOpen((value) => !value)}
                type="button"
              >
                {open ? t("group.collapseDetails") : t("group.viewDetails")}
              </button>
            </div>
          ) : null}
        </div>
        {friendly.detail ? (
          <SmoothCollapse open={open} unmountOnExit>
            <pre className="chat-error-detail">{friendly.detail}</pre>
          </SmoothCollapse>
        ) : null}
      </div>
    </div>
  );
}

function GroupMessageFooter({
  align,
  createdAt,
  text,
  label,
  ariaLabel,
  timestamp,
  extra,
  pinned = false,
}: {
  align: "end" | "start";
  createdAt?: string;
  text?: string;
  label?: string;
  ariaLabel?: string;
  timestamp: string;
  extra?: ReactNode;
  pinned?: boolean;
}) {
  const t = useT();
  const resolvedLabel = label ?? t("common.copy");
  const [copyActive, setCopyActive] = useState(false);
  const hasActions = Boolean(text || extra);
  return (
    <MessageFooter
      actions={
        hasActions ? (
          <>
            {text ? (
              <CopyAction
                ariaLabel={ariaLabel ?? resolvedLabel}
                label={resolvedLabel}
                onActiveChange={setCopyActive}
                text={text}
              />
            ) : null}
            {extra}
          </>
        ) : null
      }
      align={align}
      pinned={copyActive || pinned}
      timestamp={
        timestamp ? (
          <MessageTimestamp createdAt={createdAt} label={timestamp} />
        ) : null
      }
    />
  );
}

export const GroupMessageRow = memo(function GroupMessageRow({
  message,
  bots,
  botIndexMap,
  botNameMap,
  markdownComps,
  now,
  isGoalDeliverable,
  onMentionBot,
  onRetryBot,
  retryPrompt,
  retryDisabled = false,
}: {
  message: GroupTranscriptMessage;
  bots: readonly GroupBotMember[];
  botIndexMap: ReadonlyMap<string, number>;
  botNameMap: ReadonlyMap<string, string>;
  markdownComps: ReturnType<typeof createGroupMarkdownComponents>;
  now: number;
  isGoalDeliverable: boolean;
  onMentionBot?: (botName: string) => void;
  onRetryBot?: (agentId: string, prompt: string) => void;
  retryPrompt?: string | null;
  retryDisabled?: boolean;
}) {
  const t = useT();
  const timestamp = formatMessageTime(message.createdAt, now);

  if (message.agentId === null) {
    return (
      <Message
        align="end"
        data-group-message-id={message.id}
        data-message-id={message.id}
      >
        <MessageContent className="gap-1">
          <MessageHeader className="justify-end gap-2 px-1">
            <span>{t("group.you")}</span>
          </MessageHeader>
          <Bubble align="end" variant="muted">
            <BubbleContent>
              <MentionHighlightedText
                botIndexMap={botIndexMap}
                bots={bots}
                onUserBubble
                text={message.text}
              />
            </BubbleContent>
          </Bubble>
          <GroupMessageFooter
            align="end"
            ariaLabel={t("group.copyMessage")}
            createdAt={message.createdAt}
            text={message.text}
            timestamp={timestamp}
          />
        </MessageContent>
      </Message>
    );
  }

  const botId = message.agentId;
  const botName = botNameMap.get(botId) ?? botId;
  const toneIndex = botIndexMap.get(botId) ?? 0;
  const botTone = BOT_BADGE_TONES[toneIndex % BOT_BADGE_TONES.length];
  const answeredByName = message.answeredBy
    ? (botNameMap.get(message.answeredBy) ?? message.answeredBy)
    : null;
  const isWaiting = message.status === "waiting";
  const isRunning = message.status === "running";
  const isFailed = message.status === "failed";
  const failedFriendly = isFailed ? friendlyError(message.text) : null;
  const showRetry = Boolean(
    isFailed && failedFriendly?.retryable && onRetryBot,
  );

  return (
    <Message
      align="start"
      data-group-message-id={message.id}
      data-message-id={message.id}
    >
      <MessageContent className="gap-0">
        <article
          className={cn(
            "flex w-full min-w-0 flex-col gap-2.5 rounded-[18px] px-4 py-3.5",
            isFailed && "border-destructive/40",
            isGoalDeliverable &&
              "border-emerald-500/45 ring-1 ring-emerald-500/20 dark:border-emerald-400/40 dark:ring-emerald-400/20",
          )}
          data-goal-deliverable-card={isGoalDeliverable ? "true" : undefined}
          data-surface="bubble"
        >
          <header className="flex flex-wrap items-center gap-2">
            <BotAvatar
              agentId={botId}
              decorative
              name={botName}
              size={24}
              working={isRunning}
            />
            <span
              className={cn(
                "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold",
                botTone,
              )}
            >
              {botName}
            </span>
            {answeredByName ? (
              <span
                className="rounded-full px-2 py-0.5 text-[11px] text-[var(--ink-3)]"
                data-surface="inset"
              >
                {t("group.answeredBy", { name: answeredByName })}
              </span>
            ) : null}
            <GroupMessageStatusBadge status={message.status} />
            {isGoalDeliverable ? (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300"
                data-goal-deliverable="true"
              >
                <IconTarget className="size-3" />
                {t("group.goalDeliverable")}
              </span>
            ) : null}
          </header>

          {isRunning && !message.text ? (
            <LiveStatusBubble
              active={true}
              label={t("group.organizingReply")}
              surfaceMode="embedded"
              testId="group-live-status"
            />
          ) : isFailed ? (
            <GroupFailedReply reason={message.text} />
          ) : (
            <div className="min-w-0">
              <BotBubbles
                components={markdownComps}
                streaming={isRunning}
                surfaceMode="embedded"
                text={message.text}
              />
            </div>
          )}

          {isWaiting && message.reason ? (
            <p
              className="break-words [overflow-wrap:anywhere] rounded-xl px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
              data-surface="inset"
            >
              {message.reason}
            </p>
          ) : null}

          <GroupMessageFooter
            align="start"
            ariaLabel={
              isGoalDeliverable
                ? t("group.copyConclusion")
                : t("group.copyAnswer")
            }
            createdAt={message.createdAt}
            extra={
              showRetry || onMentionBot ? (
                <>
                  {showRetry ? (
                    <button
                      aria-label={t("group.retryAria", { name: botName })}
                      className="chat-msg-action"
                      disabled={retryDisabled || !retryPrompt}
                      onClick={() => {
                        if (retryPrompt && onRetryBot) {
                          onRetryBot(botId, retryPrompt);
                        }
                      }}
                      type="button"
                    >
                      <span aria-hidden="true" className="icon-slot-14">
                        <IconRefresh className="size-3.5" />
                      </span>
                      <span>{t("common.retry")}</span>
                    </button>
                  ) : null}
                  {onMentionBot ? (
                    <button
                      aria-label={t("group.mentionAria", { name: botName })}
                      className="chat-msg-action"
                      onClick={() => onMentionBot(botName)}
                      type="button"
                    >
                      <span aria-hidden="true" className="icon-slot-14">
                        <IconAt className="size-3.5" />
                      </span>
                      <span>{t("msg.mention")}</span>
                    </button>
                  ) : null}
                </>
              ) : null
            }
            label={
              isGoalDeliverable ? t("group.copyConclusion") : t("common.copy")
            }
            pinned={showRetry}
            text={message.text || undefined}
            timestamp={timestamp}
          />
        </article>
      </MessageContent>
    </Message>
  );
});

type ReconcileState =
  | { kind: "reconciled" }
  | { kind: "unconfirmed"; message: string };

export function GroupChatView({ channel }: GroupChatViewProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const keptVisible = useKeptVisible();
  const now = useRelativeNow();
  const goalSwitchId = useId();
  const textareaId = useId();
  const mentionListId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const composerWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    window.dispatchEvent(new Event("chisabot-composer-change"));
    return () => {
      window.dispatchEvent(new Event("chisabot-composer-change"));
    };
  }, []);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingMessageRef = useRef<{
    id: string;
    text: string;
    goalMode: boolean;
  } | null>(null);
  const isComposingRef = useRef(false);

  const [draft, setDraft] = useState(() => readSavedGroupDraft(channel.id));
  const [cursorPos, setCursorPos] = useState(() => draft.length);
  const prevChannelIdRef = useRef(channel.id);
  const lastWrittenDraftRef = useRef(draft);

  useEffect(() => {
    if (prevChannelIdRef.current !== channel.id) {
      prevChannelIdRef.current = channel.id;
      const restored = readSavedGroupDraft(channel.id);
      lastWrittenDraftRef.current = restored;
      pendingMessageRef.current = null;
      setDraft(restored);
      setCursorPos(restored.length);
      setDismissedMentionStart(null);
      setActiveMentionIndex(0);
      setReconcileState(null);
      return;
    }
    if (lastWrittenDraftRef.current === draft) return;
    lastWrittenDraftRef.current = draft;
    const keep = Boolean(draft.trim()) && !wasJustSent(channel.id, draft);
    setThreadUi(channel.id, { draft: keep ? [draft] : undefined });
  }, [channel.id, draft]);
  const [goalMode, setGoalMode] = useState(false);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<
    number | null
  >(null);
  const [isReconciling, setIsReconciling] = useState(false);
  const [reconcileState, setReconcileState] = useState<ReconcileState | null>(
    null,
  );
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const wasHiddenRef = useRef(!keptVisible);
  useExternalConnection(keptVisible ? `group-vis:${channel.id}` : false, () => {
    if (wasHiddenRef.current) {
      wasHiddenRef.current = false;
      void queryClient.invalidateQueries({
        queryKey: groupDetailQueryOptions(channel.id).queryKey,
      });
    }
    return () => {
      wasHiddenRef.current = true;
    };
  });

  const groupQuery = useQuery({
    ...groupDetailQueryOptions(channel.id),
    refetchInterval: pollingInterval<{ messages: { status: string }[] }>({
      intervalMs: (query) => {
        if (query.state.status === "error") return false;
        const active = query.state.data?.messages.some(
          (msg) => msg.status === "queued" || msg.status === "running",
        );
        return active ? 1000 : 4000;
      },
      enabled: () => keptVisible,
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: keptVisible,
  });

  const sendMutation = useMutation(
    sendGroupMessageMutationOptions(queryClient),
  );

  const bots: GroupBotMember[] = useMemo(() => {
    if (groupQuery.data?.bots && groupQuery.data.bots.length > 0) {
      return groupQuery.data.bots;
    }
    return channel.agentIds.map((id) => ({ id, name: id }));
  }, [groupQuery.data?.bots, channel.agentIds]);

  const botNameMap = useMemo(
    () => new Map(bots.map((bot) => [bot.id, bot.name])),
    [bots],
  );
  const botIndexMap = useMemo(
    () => new Map(bots.map((bot, index) => [bot.id, index])),
    [bots],
  );
  const groupMarkdownComponents = useMemo(
    () => createGroupMarkdownComponents(bots, botIndexMap),
    [bots, botIndexMap],
  );

  const messages = useMemo(
    () => groupQuery.data?.messages ?? [],
    [groupQuery.data?.messages],
  );

  const goalDeliverableIds = useMemo(
    () => detectGoalDeliverableIds(messages),
    [messages],
  );

  const runningBotIds = useMemo(() => {
    const running = new Set<string>();
    for (const msg of messages) {
      if (
        msg.agentId &&
        (msg.status === "running" || msg.status === "queued")
      ) {
        running.add(msg.agentId);
      }
    }
    return running;
  }, [messages]);

  const trailingMention = useMemo(
    () => detectTrailingMention(draft, cursorPos),
    [draft, cursorPos],
  );

  const mentionCandidates = useMemo(() => {
    if (!trailingMention) return [];
    if (dismissedMentionStart === trailingMention.start) return [];
    const query = trailingMention.query.normalize("NFC").toLowerCase();
    if (!query) return bots;
    const startsWith: GroupBotMember[] = [];
    const includes: GroupBotMember[] = [];
    for (const bot of bots) {
      const normalized = bot.name.normalize("NFC").toLowerCase();
      if (normalized.startsWith(query)) startsWith.push(bot);
      else if (normalized.includes(query)) includes.push(bot);
    }
    return [...startsWith, ...includes];
  }, [bots, dismissedMentionStart, trailingMention]);

  const isMentionMenuOpen =
    mentionCandidates.length > 0 && channel.active !== false;
  const safeMentionIndex =
    mentionCandidates.length > 0
      ? Math.min(activeMentionIndex, mentionCandidates.length - 1)
      : 0;

  const updateDraftAndCursor = useCallback(
    (nextDraft: string, nextCursor: number) => {
      setDraft(nextDraft);
      setCursorPos(nextCursor);
      if (!nextDraft.trim()) {
        pendingMessageRef.current = null;
        setReconcileState(null);
      } else {
        setReconcileState((prev) =>
          prev?.kind === "reconciled" ? null : prev,
        );
      }
      const nextMatch = detectTrailingMention(nextDraft, nextCursor);
      setDismissedMentionStart((prev) =>
        nextMatch && prev === nextMatch.start ? prev : null,
      );
      setActiveMentionIndex(0);
    },
    [],
  );

  const draftRef = useRef(draft);
  draftRef.current = draft;

  const handleInsertMention = useCallback(
    (botName: string) => {
      const nextDraft = insertBotMention(draftRef.current, botName);
      updateDraftAndCursor(nextDraft, nextDraft.length);
      textareaRef.current?.focus();
    },
    [updateDraftAndCursor],
  );

  const handleSelectMentionCandidate = (bot: GroupBotMember) => {
    const completed = applyMentionCompletion(draft, cursorPos, bot.name);
    updateDraftAndCursor(completed.text, completed.cursor);
    queueMicrotask(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(completed.cursor, completed.cursor);
      }
    });
  };

  const handleExportMarkdown = async () => {
    if (messages.length === 0) return;
    const title = channel.name || t("group.title");
    const markdown = formatGroupTranscriptMarkdown(title, messages, botNameMap);
    try {
      if (canWriteClipboard()) {
        await writeClipboard(markdown);
        setExportNotice(t("group.copiedMarkdown"));
        toast.success(t("group.copiedMarkdown"));
        return;
      }
    } catch {
      // Fallback to file download when clipboard permission is unavailable.
    }
    const safeName = title.replace(/[\\/:*?"<>|]/g, "-").trim() || "group-chat";
    downloadMarkdownFile(`${safeName}.md`, markdown);
    setExportNotice(t("group.exportedMarkdown"));
    toast.success(t("group.exportedMarkdown"));
  };

  const canSend =
    channel.active !== false &&
    draft.trim().length > 0 &&
    !sendMutation.isPending &&
    !isReconciling;

  const submitMessage = () => {
    if (!canSend) return;
    if (
      pendingMessageRef.current?.text !== draft ||
      pendingMessageRef.current.goalMode !== goalMode
    ) {
      pendingMessageRef.current = { id: newId(), text: draft, goalMode };
    }
    const submission = pendingMessageRef.current;
    const { id: messageId, text: submittedText } = submission;
    const stillCurrent = () =>
      prevChannelIdRef.current === channel.id &&
      pendingMessageRef.current === submission;
    const accept = () => {
      pendingMessageRef.current = null;
      if (lastWrittenDraftRef.current !== submittedText) return;
      markDraftSent(channel.id, submittedText);
      lastWrittenDraftRef.current = "";
      setDraft("");
      setCursorPos(0);
      setDismissedMentionStart(null);
      setActiveMentionIndex(0);
    };
    setReconcileState(null);

    sendMutation.mutate(
      {
        channelId: channel.id,
        id: messageId,
        text: submittedText,
        goalMode,
      },
      {
        onSuccess: () => {
          if (!stillCurrent()) return;
          accept();
          setReconcileState(null);
        },
        onError: async (error) => {
          if (prevChannelIdRef.current !== channel.id) return;
          setIsReconciling(true);
          try {
            const refetched = await groupQuery.refetch();
            if (!stillCurrent()) return;
            const landed =
              refetched.data?.messages.some((msg) => msg.id === messageId) ??
              false;
            if (landed) {
              accept();
              sendMutation.reset();
              setReconcileState({ kind: "reconciled" });
            } else {
              setReconcileState({
                kind: "unconfirmed",
                message: formatUserError(error, t("group.sendUnconfirmed")),
              });
            }
          } finally {
            setIsReconciling(false);
          }
        },
      },
    );
  };

  const handleRetryBot = useCallback(
    (agentId: string, prompt: string) => {
      if (
        channel.active === false ||
        sendMutation.isPending ||
        isReconciling ||
        !prompt.trim()
      ) {
        return;
      }
      setReconcileState(null);
      sendMutation.mutate({
        channelId: channel.id,
        id: newId(),
        text: prompt,
        agentId,
      });
    },
    [channel.active, channel.id, isReconciling, sendMutation],
  );

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitMessage();
  };

  const handleSelectCursor = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const nextCursor =
      event.currentTarget.selectionStart ?? event.currentTarget.value.length;
    setCursorPos(nextCursor);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing(event) || isComposingRef.current) {
      return;
    }

    if (isMentionMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveMentionIndex((prev) => (prev + 1) % mentionCandidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveMentionIndex(
          (prev) =>
            (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
        );
        return;
      }
      if (
        (event.key === "Enter" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey) ||
        event.key === "Tab"
      ) {
        event.preventDefault();
        const picked = mentionCandidates[safeMentionIndex];
        if (picked) {
          handleSelectMentionCandidate(picked);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (trailingMention) {
          setDismissedMentionStart(trailingMention.start);
        }
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitMessage();
    }
  };

  const peopleCount = groupQuery.data?.people.length ?? 0;
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const slackRef = useRef<HTMLDivElement | null>(null);
  const virtualHandleRef = useRef<VirtualizerHandle | null>(null);
  const findDataLayerRef =
    useRef<TranscriptDataLayer<GroupTranscriptMessage> | null>(null);
  const findTextOf = useCallback(
    (msg: GroupTranscriptMessage) => msg.text || null,
    [],
  );

  const newestUserMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg && msg.agentId === null) return msg.id;
    }
    return null;
  }, [messages]);

  const lastMessage =
    messages.length > 0 ? messages[messages.length - 1] : undefined;
  const settleKey = `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.text.length ?? 0}:${lastMessage?.status ?? ""}`;

  const retryDisabled = sendMutation.isPending || isReconciling;
  const { virtualCells, virtualIds, tailEntries } = useMemo(() => {
    const { head } = splitVirtualTail(messages.length);
    const vCells: VirtualCell[] = [];
    const vIds: string[] = [];
    const tEntries: Array<{
      message: GroupTranscriptMessage;
      retryPrompt: string | null;
    }> = [];
    const mentionHandler =
      channel.active === false ? undefined : handleInsertMention;
    const retryHandler = channel.active === false ? undefined : handleRetryBot;
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i];
      if (!message) continue;
      const retryPrompt =
        message.status === "failed"
          ? findPrecedingUserPrompt(messages, i)
          : null;
      if (i < head) {
        vIds.push(message.id);
        vCells.push({
          id: message.id,
          node: (
            <GroupMessageRow
              botIndexMap={botIndexMap}
              botNameMap={botNameMap}
              bots={bots}
              isGoalDeliverable={goalDeliverableIds.has(message.id)}
              markdownComps={groupMarkdownComponents}
              message={message}
              now={now}
              onMentionBot={mentionHandler}
              onRetryBot={retryHandler}
              retryDisabled={retryDisabled || !retryPrompt}
              retryPrompt={retryPrompt}
            />
          ),
        });
      } else {
        tEntries.push({ message, retryPrompt });
      }
    }
    return { virtualCells: vCells, virtualIds: vIds, tailEntries: tEntries };
  }, [
    messages,
    channel.active,
    handleInsertMention,
    handleRetryBot,
    botIndexMap,
    botNameMap,
    bots,
    goalDeliverableIds,
    groupMarkdownComponents,
    now,
    retryDisabled,
  ]);

  const handleGroupInteractionFollowup = useCallback(
    (event: InteractionFollowupEvent) => {
      const prompt = event.prompt.trim();
      if (!prompt) return;
      setDraft((prev) => (prev.trim() ? `${prev.trim()}\n${prompt}` : prompt));
      textareaRef.current?.focus();
    },
    [],
  );

  const handleGroupInteractionAction = useCallback(
    async (event: InteractionActionEvent) => {
      const copyText =
        typeof event.payload?.copyText === "string"
          ? event.payload.copyText
          : event.actionId === "copy" && typeof event.payload?.text === "string"
            ? event.payload.text
            : undefined;
      if (copyText) {
        await writeClipboard(copyText);
        toast.success(t("group.copied"));
      }
    },
    [t],
  );

  // 群聊输入框位于 MessageScrollerViewport 外部，需动态同步视口双侧滚动条槽位宽度以严格对齐消息列。
  useEffect(() => {
    if (!keptVisible) return;
    const section = sectionRef.current;
    const composerWrap = composerWrapRef.current;
    if (!section || !composerWrap) return;
    const viewport = section.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]',
    );
    const content = section.querySelector<HTMLElement>(
      '[data-slot="message-scroller-content"]',
    );
    const syncGutters = () => {
      const { left, right } = measureViewportScrollbarGutters(viewport);
      composerWrap.style.setProperty("--chat-scrollbar-left-w", `${left}px`);
      composerWrap.style.setProperty("--chat-scrollbar-right-w", `${right}px`);
    };
    syncGutters();
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => syncGutters());
    if (viewport) ro?.observe(viewport);
    if (content) ro?.observe(content);
    ro?.observe(composerWrap);
    window.addEventListener("resize", syncGutters);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncGutters);
    };
  }, [keptVisible]);

  return (
    <InteractionRuntimeProvider
      observationSink={NOOP_INTERACTION_OBSERVATION_SINK}
      onAction={handleGroupInteractionAction}
      onFollowup={handleGroupInteractionFollowup}
    >
      <section
        aria-label={channel.name || t("group.title")}
        className="flex h-full min-h-0 w-full flex-col"
        data-group-chat-channel={channel.id}
        ref={sectionRef}
      >
        <div className="mx-auto w-full max-w-[calc(var(--chat-content-w,744px)+2*var(--chat-gutter,16px))] shrink-0 px-[var(--chat-gutter,16px)] pt-[calc(var(--topbar-h,44px)+var(--safe-t,0px)+8px)] md:pt-3">
          <header
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3"
            data-surface="bubble"
          >
            <div className="flex min-w-0 flex-[1_1_13rem] flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="min-w-0 truncate text-base font-semibold text-[var(--ink-1)]">
                  {channel.name || t("group.title")}
                </h2>
                <span
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs text-[var(--ink-3)]"
                  data-surface="inset"
                >
                  <IconUsers className="size-3.5 shrink-0" />
                  {t("group.membersCount", {
                    bots: bots.length,
                    people: peopleCount,
                  })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {bots.map((bot, index) => {
                  const isBusy = runningBotIds.has(bot.id);
                  const tone = BOT_BADGE_TONES[index % BOT_BADGE_TONES.length];
                  return (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium",
                        tone,
                      )}
                      key={bot.id}
                    >
                      <BotAvatar
                        agentId={bot.id}
                        decorative
                        name={bot.name}
                        size={18}
                        working={isBusy}
                      />
                      <span>{bot.name}</span>
                      {isBusy ? (
                        <span className="inline-flex items-center">
                          <span
                            aria-hidden
                            className="size-1.5 rounded-full bg-current animate-pulse"
                          />
                          <span className="sr-only">
                            {t("group.botWorking", { name: bot.name })}
                          </span>
                        </span>
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {exportNotice ? (
                <span className="text-xs text-[var(--ink-3)]" role="status">
                  {exportNotice}
                </span>
              ) : null}
              <Button
                aria-label={t("group.exportMarkdown")}
                disabled={messages.length === 0}
                onClick={() => void handleExportMarkdown()}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconDownload />
                {t("group.exportMarkdown")}
              </Button>
              <Button
                aria-label={t("group.refreshAria")}
                loading={groupQuery.isFetching}
                onClick={() => void groupQuery.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconRefresh />
                {t("group.refresh")}
              </Button>
            </div>
          </header>
        </div>

        <MessageScrollerProvider autoScroll={false}>
          <MessageScroller className="relative min-h-0 flex-1">
            <MessageScrollerViewport
              className="[overflow-anchor:auto]"
              ref={viewportRef}
            >
              <MessageScrollerContent className="mx-auto w-full max-w-[calc(var(--chat-content-w,744px)+2*var(--chat-gutter,16px))] gap-5 px-[var(--chat-gutter,16px)] py-4">
                {groupQuery.isPending ? (
                  <PageSkeleton rows={4} />
                ) : groupQuery.error ? (
                  <ErrorCard
                    action={
                      <Button
                        className="mt-2"
                        onClick={() => void groupQuery.refetch()}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {t("common.retry")}
                      </Button>
                    }
                    description={formatUserError(
                      groupQuery.error,
                      t("group.loadErrorDesc"),
                    )}
                    title={t("group.loadErrorTitle")}
                  />
                ) : messages.length === 0 ? (
                  <EmptyState
                    description={t("group.emptyDesc")}
                    title={t("group.emptyTitle")}
                  />
                ) : (
                  <>
                    {virtualCells.length > 0 ? (
                      <VirtualTranscriptRows
                        cells={virtualCells}
                        handleRef={virtualHandleRef}
                        scrollKey={`group:${channel.id}`}
                        viewportRef={viewportRef}
                      />
                    ) : null}
                    {tailEntries.map(({ message, retryPrompt }) => (
                      <MessageScrollerItem
                        data-group-message-id={message.id}
                        data-message-id={message.id}
                        key={message.id}
                        messageId={message.id}
                      >
                        <GroupMessageRow
                          botIndexMap={botIndexMap}
                          botNameMap={botNameMap}
                          bots={bots}
                          isGoalDeliverable={goalDeliverableIds.has(message.id)}
                          markdownComps={groupMarkdownComponents}
                          message={message}
                          now={now}
                          onMentionBot={
                            channel.active === false
                              ? undefined
                              : handleInsertMention
                          }
                          onRetryBot={
                            channel.active === false
                              ? undefined
                              : handleRetryBot
                          }
                          retryDisabled={retryDisabled || !retryPrompt}
                          retryPrompt={retryPrompt}
                        />
                      </MessageScrollerItem>
                    ))}
                  </>
                )}
                <div
                  aria-hidden
                  className="chat-slack"
                  data-chat-slack=""
                  ref={slackRef}
                  style={{ display: "none" }}
                />
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <TranscriptFindControls
              channelId={channel.id}
              handleRef={virtualHandleRef}
              items={messages}
              layerRef={findDataLayerRef}
              textOf={findTextOf}
              viewportRef={viewportRef}
              virtual={true}
              virtualIds={virtualIds}
            />
            <GroupBottomPill />
            <SettleAtEnd
              busy={runningBotIds.size > 0}
              hydrating={groupQuery.isPending}
              newestUserMessageId={newestUserMessageId}
              scrollKey={channel.id}
              settleKey={settleKey}
              slack={slackRef}
              viewport={viewportRef}
            />
          </MessageScroller>
        </MessageScrollerProvider>

        <div
          className="group-chat-composer-box w-full shrink-0"
          data-testid="group-composer-box"
          ref={composerWrapRef}
        >
          <form
            className="relative mx-auto flex w-full max-w-[var(--chat-composer-w,744px)] flex-col gap-2.5 rounded-[20px] p-3"
            data-surface="panel"
            onSubmit={handleSubmit}
          >
            {isMentionMenuOpen ? (
              <div
                aria-label={t("group.mentionCompletionAria")}
                className="absolute bottom-full left-0 right-0 z-popover mb-2 flex max-h-52 flex-col gap-1 overflow-y-auto rounded-xl border border-[var(--line-strong)] p-1.5 shadow-[var(--shadow-3)]"
                data-mention-popover="true"
                data-surface="control"
                id={mentionListId}
                role="listbox"
              >
                {mentionCandidates.map((bot, index) => {
                  const selected = index === safeMentionIndex;
                  return (
                    <button
                      aria-selected={selected}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                        selected
                          ? "bg-primary/12 text-foreground"
                          : "text-foreground/85 hover:bg-muted/70",
                      )}
                      data-mention-option={bot.id}
                      id={`${mentionListId}-${bot.id}`}
                      key={bot.id}
                      onClick={() => handleSelectMentionCandidate(bot)}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActiveMentionIndex(index)}
                      role="option"
                      type="button"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <BotAvatar
                          agentId={bot.id}
                          decorative
                          name={bot.name}
                          size={18}
                        />
                        <span className="truncate font-medium">{`@${bot.name}`}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <IconAt className="size-3.5" />
                  {t("group.mentionLabel")}
                </span>
                {bots.map((bot) => (
                  <Button
                    className="h-7 px-2.5 text-xs"
                    key={bot.id}
                    onClick={() => handleInsertMention(bot.name)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    <BotAvatar
                      agentId={bot.id}
                      decorative
                      name={bot.name}
                      size={16}
                    />
                    {`@${bot.name}`}
                  </Button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <Switch
                  checked={goalMode}
                  id={goalSwitchId}
                  onCheckedChange={setGoalMode}
                  size="sm"
                />
                <Label
                  className="cursor-pointer text-xs text-foreground"
                  htmlFor={goalSwitchId}
                >
                  <IconTarget className="size-3.5 text-primary" />
                  {t("group.goalMode")}
                </Label>
              </div>
            </div>

            {goalMode ? (
              <p className="rounded-lg bg-primary/10 px-2.5 py-1.5 text-xs text-primary">
                {t("group.goalModeHint")}
              </p>
            ) : null}

            {channel.active === false ? (
              <p className="text-xs text-muted-foreground" role="status">
                {t("group.inactiveNotice")}
              </p>
            ) : null}

            {isReconciling ? (
              <p className="text-xs text-muted-foreground" role="status">
                {t("group.reconciling")}
              </p>
            ) : reconcileState?.kind === "reconciled" ? (
              <p
                className="rounded-lg bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-700 dark:text-emerald-300"
                role="status"
              >
                {t("group.reconciled")}
              </p>
            ) : reconcileState?.kind === "unconfirmed" ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200"
                role="alert"
              >
                <span className="min-w-0 flex-[1_1_13rem] break-words [overflow-wrap:anywhere]">
                  {reconcileState.message}
                </span>
                <Button
                  className="ml-auto shrink-0"
                  disabled={!canSend}
                  onClick={submitMessage}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {t("group.retryUnconfirmed")}
                </Button>
              </div>
            ) : sendMutation.error ? (
              <p
                className="break-words [overflow-wrap:anywhere] text-xs text-destructive"
                role="alert"
              >
                {formatUserError(sendMutation.error, t("group.sendFailed"))}
              </p>
            ) : null}

            <div className="flex items-end gap-2">
              <label className="sr-only" htmlFor={textareaId}>
                {t("group.composerAria")}
              </label>
              <Textarea
                {...{ [UNSENT_ATTR]: "" }}
                aria-activedescendant={
                  isMentionMenuOpen && mentionCandidates[safeMentionIndex]
                    ? `${mentionListId}-${mentionCandidates[safeMentionIndex].id}`
                    : undefined
                }
                aria-autocomplete={isMentionMenuOpen ? "list" : undefined}
                aria-controls={isMentionMenuOpen ? mentionListId : undefined}
                aria-expanded={isMentionMenuOpen}
                className="min-h-[56px] flex-1 resize-none"
                data-surface="inset"
                dir="auto"
                disabled={
                  channel.active === false ||
                  sendMutation.isPending ||
                  isReconciling
                }
                id={textareaId}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  const rawSelection = event.target.selectionStart;
                  const nextCursor =
                    rawSelection === null ||
                    rawSelection === undefined ||
                    (rawSelection === 0 &&
                      document.activeElement !== event.target &&
                      nextValue.length > 0)
                      ? nextValue.length
                      : rawSelection;
                  updateDraftAndCursor(nextValue, nextCursor);
                }}
                onClick={handleSelectCursor}
                onCompositionEnd={(event) => {
                  isComposingRef.current = false;
                  updateDraftAndCursor(
                    event.currentTarget.value,
                    event.currentTarget.selectionStart ??
                      event.currentTarget.value.length,
                  );
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onKeyDown={handleKeyDown}
                onSelect={handleSelectCursor}
                placeholder={
                  goalMode ? t("group.placeholderGoal") : t("group.placeholder")
                }
                ref={textareaRef}
                rows={2}
                value={draft}
              />
              <Button
                disabled={!canSend}
                loading={sendMutation.isPending || isReconciling}
                type="submit"
              >
                <IconSend />
                {t("group.send")}
              </Button>
            </div>
          </form>
        </div>
      </section>
    </InteractionRuntimeProvider>
  );
}

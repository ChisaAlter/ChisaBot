import {
  IconArrowUp,
  IconBolt,
  IconChevronDown,
  IconLoader2,
  IconMessageReply,
  IconPlayerStopFilled,
  IconPlus,
  IconSparkles,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type SubmitEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import { InteractionRuntimeProvider } from "@/components/chat/interaction-registry";
import { CopyAction, MessageFooter } from "@/components/chat/message-footer";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { writeClipboard } from "@/components/ui/copy-button";
import { InlineRecoveryBanner } from "@/components/ui/inline-recovery-banner";
import {
  Message,
  MessageContent,
  MessageHeader,
} from "@/components/ui/message";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { isComposing } from "@/lib/composing";
import {
  askSideThreadMutationOptions,
  createSideThreadMutationOptions,
  deleteSideThreadMutationOptions,
  type LiveSteerResult,
  sendLiveSteerMutationOptions,
  sideThreadDetailQueryOptions,
  sideThreadListQueryOptions,
} from "@/lib/conversations/side-threads";
import { restoreQueue } from "@/lib/conversations/thread-inbox";
import { markdownComponents } from "@/lib/markdown";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";
import {
  type InteractionActionEvent,
  type InteractionFollowupEvent,
  NOOP_INTERACTION_OBSERVATION_SINK,
} from "../../../../shared/interaction-protocol";

export type PendingSideQuestion = {
  id: number;
  text: string;
};

export type SideChatDrawerProps = {
  parentThreadId: string;
  anchorMessageId?: string | null;
  isMainRunning?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  initialSideThreadId?: string | null;
  pendingInitialQuestion?: PendingSideQuestion | string | null;
  onInitialQuestionConsumed?: () => void;
  onSteerSent?: (result: LiveSteerResult, text: string) => void;
  className?: string;
};

const SIDE_USER_ABORT_REASON = Symbol("side-chat-user-abort");
const SIDE_QUERY_FALLBACK = "加载侧边问答失败，请稍后重试。";
const SIDE_ASK_FALLBACK = "侧边问答请求失败，请稍后重试。";
const SIDE_DELETE_FALLBACK = "删除侧边问答失败，请稍后重试。";
const SIDE_STEER_FALLBACK = "发送补充指令失败，请稍后重试。";

type PendingSidePrompt = {
  text: string;
  targetSideThreadId: string | null;
};

type ActiveSideRequest = {
  id: number;
  controller: AbortController;
  text: string;
  abortedByUser: boolean;
};

function isUserAbortError(error: unknown): boolean {
  if (!error) return false;
  if (error === SIDE_USER_ABORT_REASON) return true;
  if (typeof error === "object" && "cause" in error) {
    if ((error as { cause?: unknown }).cause === SIDE_USER_ABORT_REASON) {
      return true;
    }
  }
  return false;
}

function steerNoticeText(result: LiveSteerResult): string {
  switch (result.kind) {
    case "queued":
      if (result.steerAction === "next-step")
        return "已插话 · 当前操作后接管。";
      if (result.steerAction === "cut" || result.steerAction === "segment-cut")
        return "已立即切入并引导当前回复。";
      return "已将补充指令插入主回合队列，下一步执行时自动生效。";
    case "stopping":
      return "主回合正在停止中，请等待停止完成后在主输入框发送。";
    case "idle":
      return "主回合已结束，请直接在主对话输入框发送新消息。";
  }
}

function SideCopyFooter({ text }: { text: string }) {
  const [copyActive, setCopyActive] = useState(false);
  return (
    <MessageFooter
      actions={
        <CopyAction
          ariaLabel="复制回复"
          onActiveChange={setCopyActive}
          text={text}
        />
      }
      align="start"
      pinned={copyActive}
    />
  );
}

export function SideChatDrawer({
  parentThreadId,
  anchorMessageId = null,
  isMainRunning = false,
  open,
  onOpenChange,
  initialSideThreadId = null,
  pendingInitialQuestion = null,
  onInitialQuestionConsumed,
  onSteerSent,
  className,
}: SideChatDrawerProps) {
  const queryClient = useQueryClient();
  const sideInputId = useId();
  const steerInputId = useId();
  const digestPanelId = useId();

  const [uncontrolledOpen, setUncontrolledOpen] = useState(true);
  const [prevParentId, setPrevParentId] = useState(parentThreadId);
  const [prevInitialId, setPrevInitialId] = useState(initialSideThreadId);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialSideThreadId,
  );
  const [draftingNew, setDraftingNew] = useState(false);
  const [digestExpanded, setDigestExpanded] = useState(false);
  const [sideDraft, setSideDraft] = useState("");
  const [steerDraft, setSteerDraft] = useState("");
  const [steerFeedback, setSteerFeedback] = useState<string | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<PendingSidePrompt | null>(
    null,
  );
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const activeRequestRef = useRef<ActiveSideRequest | null>(null);
  const requestSeqRef = useRef(0);
  const currentParentIdRef = useRef(parentThreadId);
  currentParentIdRef.current = parentThreadId;

  if (prevParentId !== parentThreadId) {
    setPrevParentId(parentThreadId);
    setPrevInitialId(initialSideThreadId);
    setSelectedId(initialSideThreadId);
    setDraftingNew(false);
    setDigestExpanded(false);
    setSideDraft("");
    setSteerDraft("");
    setSteerFeedback(null);
    setPendingPrompt(null);
  } else if (prevInitialId !== initialSideThreadId) {
    setPrevInitialId(initialSideThreadId);
    if (initialSideThreadId) {
      setSelectedId(initialSideThreadId);
      setDraftingNew(false);
    }
  }

  const isOpen = open ?? uncontrolledOpen;

  const listQuery = useQuery({
    ...sideThreadListQueryOptions(parentThreadId),
    enabled: isOpen && Boolean(parentThreadId),
  });

  const threads = listQuery.data ?? [];
  const anchoredMatch = anchorMessageId
    ? threads.find((item) => item.anchorMessageId === anchorMessageId)
    : undefined;
  const activeSideThreadId = draftingNew
    ? null
    : selectedId &&
        (threads.length === 0 ||
          threads.some((item) => item.id === selectedId) ||
          selectedId === initialSideThreadId)
      ? selectedId
      : (anchoredMatch?.id ?? threads[0]?.id ?? null);

  const detailQuery = useQuery({
    ...sideThreadDetailQueryOptions(activeSideThreadId),
    enabled: isOpen && Boolean(activeSideThreadId),
  });

  const createMutation = useMutation(
    createSideThreadMutationOptions(queryClient),
  );
  const askMutation = useMutation(askSideThreadMutationOptions(queryClient));
  const deleteMutation = useMutation(
    deleteSideThreadMutationOptions(queryClient),
  );
  const steerMutation = useMutation(sendLiveSteerMutationOptions());

  const createReset = createMutation.reset;
  const askReset = askMutation.reset;
  const deleteReset = deleteMutation.reset;
  const steerReset = steerMutation.reset;
  const resetSideMutations = useCallback(() => {
    createReset();
    askReset();
  }, [createReset, askReset]);

  const abortActiveRequest = useCallback(
    (options?: { restoreDraft?: boolean }) => {
      const current = activeRequestRef.current;
      activeRequestRef.current = null;
      if (current) {
        current.abortedByUser = true;
        current.controller.abort(SIDE_USER_ABORT_REASON);
        if (options?.restoreDraft) {
          setSideDraft(current.text);
        }
      }
      setPendingPrompt(null);
      resetSideMutations();
    },
    [resetSideMutations],
  );

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      abortActiveRequest({ restoreDraft: false });
    }
    if (open === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const prevOpenRef = useRef(isOpen);
  useEffect(() => {
    if (prevOpenRef.current && !isOpen) {
      abortActiveRequest({ restoreDraft: false });
    }
    prevOpenRef.current = isOpen;
  }, [isOpen, abortActiveRequest]);

  const consumedQuestionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    void parentThreadId;
    consumedQuestionKeyRef.current = null;
    steerReset();
    deleteReset();
    return () => {
      abortActiveRequest({ restoreDraft: false });
    };
  }, [parentThreadId, abortActiveRequest, steerReset, deleteReset]);

  const createMutate = createMutation.mutate;
  const onInitialQuestionConsumedRef = useRef(onInitialQuestionConsumed);
  onInitialQuestionConsumedRef.current = onInitialQuestionConsumed;

  const pendingQuestionKey =
    pendingInitialQuestion === null
      ? null
      : typeof pendingInitialQuestion === "string"
        ? `str:${pendingInitialQuestion}`
        : `obj:${pendingInitialQuestion.id}:${pendingInitialQuestion.text}`;
  const pendingQuestionText =
    pendingInitialQuestion === null
      ? ""
      : (typeof pendingInitialQuestion === "string"
          ? pendingInitialQuestion
          : pendingInitialQuestion.text
        ).trim();

  useEffect(() => {
    if (!isOpen || !parentThreadId || !pendingQuestionKey || !pendingQuestionText) {
      return;
    }
    if (consumedQuestionKeyRef.current === pendingQuestionKey) {
      return;
    }
    consumedQuestionKeyRef.current = pendingQuestionKey;
    abortActiveRequest({ restoreDraft: false });
    setDraftingNew(true);
    setSelectedId(null);
    setSideDraft("");
    onInitialQuestionConsumedRef.current?.();
    const controller = new AbortController();
    const reqId = ++requestSeqRef.current;
    const req: ActiveSideRequest = {
      id: reqId,
      controller,
      text: pendingQuestionText,
      abortedByUser: false,
    };
    activeRequestRef.current = req;
    setPendingPrompt({ text: pendingQuestionText, targetSideThreadId: null });
    createMutate(
      {
        parentThreadId,
        ...(anchorMessageId ? { anchorMessageId } : {}),
        question: pendingQuestionText,
        signal: controller.signal,
      },
      {
        onSuccess: (created) => {
          if (req.abortedByUser || activeRequestRef.current?.id !== reqId) {
            return;
          }
          activeRequestRef.current = null;
          setPendingPrompt(null);
          setSelectedId(created.id);
          setDraftingNew(false);
          setSideDraft("");
        },
        onError: () => {
          if (req.abortedByUser || activeRequestRef.current?.id !== reqId) {
            return;
          }
          activeRequestRef.current = null;
          setPendingPrompt(null);
          setSideDraft(req.text);
        },
      },
    );
  }, [
    abortActiveRequest,
    anchorMessageId,
    createMutate,
    isOpen,
    parentThreadId,
    pendingQuestionKey,
    pendingQuestionText,
  ]);

  const isAsking = createMutation.isPending || askMutation.isPending;
  const activeThread = detailQuery.data ?? null;
  const activeSummary =
    threads.find((item) => item.id === activeSideThreadId) ?? null;
  const digestText =
    activeThread?.contextDigest ?? activeSummary?.contextDigest ?? "";
  const effectiveAnchorId =
    activeThread?.anchorMessageId ??
    activeSummary?.anchorMessageId ??
    anchorMessageId;

  const submitSideQuestion = () => {
    const text = sideDraft.trim();
    if (!text || !parentThreadId || isAsking) return;

    const targetSideThreadId = activeSideThreadId;
    const controller = new AbortController();
    const reqId = ++requestSeqRef.current;
    const req: ActiveSideRequest = {
      id: reqId,
      controller,
      text,
      abortedByUser: false,
    };
    activeRequestRef.current = req;
    setPendingPrompt({ text, targetSideThreadId });
    setSideDraft("");

    if (!targetSideThreadId) {
      createMutation.mutate(
        {
          parentThreadId,
          ...(anchorMessageId ? { anchorMessageId } : {}),
          question: text,
          signal: controller.signal,
        },
        {
          onSuccess: (created) => {
            if (req.abortedByUser || activeRequestRef.current?.id !== reqId) {
              return;
            }
            activeRequestRef.current = null;
            setPendingPrompt(null);
            setSelectedId(created.id);
            setDraftingNew(false);
            setSideDraft("");
          },
          onError: () => {
            if (req.abortedByUser || activeRequestRef.current?.id !== reqId) {
              return;
            }
            activeRequestRef.current = null;
            setPendingPrompt(null);
            setSideDraft(req.text);
          },
        },
      );
      return;
    }

    askMutation.mutate(
      {
        sideThreadId: targetSideThreadId,
        parentThreadId,
        text,
        signal: controller.signal,
      },
      {
        onSuccess: () => {
          if (req.abortedByUser || activeRequestRef.current?.id !== reqId) {
            return;
          }
          activeRequestRef.current = null;
          setPendingPrompt(null);
          setSideDraft("");
        },
        onError: () => {
          if (req.abortedByUser || activeRequestRef.current?.id !== reqId) {
            return;
          }
          activeRequestRef.current = null;
          setPendingPrompt(null);
          setSideDraft(req.text);
        },
      },
    );
  };

  const handleCancelSideQuestion = () => {
    abortActiveRequest({ restoreDraft: true });
  };

  const handleSideFormSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSideQuestion();
  };

  const handleSideKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !isComposing(event)) {
      event.preventDefault();
      submitSideQuestion();
    }
  };

  const handleDeleteActive = async () => {
    if (!activeSideThreadId || deleteMutation.isPending) return;
    const targetParentId = parentThreadId;
    const targetSideId = activeSideThreadId;
    const threadTitle = activeSummary?.title ?? activeThread?.title;
    const ok = await confirmDialog({
      title: threadTitle
        ? `删除侧边问答「${threadTitle}」？`
        : "删除这条侧边问答？",
      description: "删除后将无法恢复，主对话记录不受影响。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok || currentParentIdRef.current !== targetParentId) return;
    deleteMutation.mutate(
      { sideThreadId: targetSideId, parentThreadId: targetParentId },
      {
        onSuccess: () => {
          if (currentParentIdRef.current === targetParentId) {
            setSelectedId((prev) => (prev === targetSideId ? null : prev));
            setDraftingNew(false);
          }
          toast.success("已删除该侧边问答");
        },
        onError: (error) => {
          toast.error(formatUserError(error, SIDE_DELETE_FALLBACK));
        },
      },
    );
  };

  const submitSteer = () => {
    const text = steerDraft.trim();
    if (!text || !parentThreadId || steerMutation.isPending) return;
    const targetParentId = parentThreadId;
    steerMutation.mutate(
      { threadId: targetParentId, text },
      {
        onSuccess: (result) => {
          const notice = steerNoticeText(result);
          if (result.kind === "queued") {
            void restoreQueue(targetParentId);
          }
          if (currentParentIdRef.current !== targetParentId) return;
          setSteerFeedback(notice);
          if (result.kind === "queued") {
            setSteerDraft("");
            toast.success("已插入补充指令");
          } else {
            toast.info(notice);
          }
          onSteerSent?.(result, text);
        },
        onError: (error) => {
          if (currentParentIdRef.current !== targetParentId) return;
          const msg = formatUserError(error, SIDE_STEER_FALLBACK);
          setSteerFeedback(msg);
          toast.error(msg);
        },
      },
    );
  };

  const handleSteerFormSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSteer();
  };

  const handleSteerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !isComposing(event)) {
      event.preventDefault();
      submitSteer();
    }
  };

  const rawQueryError = detailQuery.error ?? listQuery.error ?? null;
  const queryError =
    rawQueryError && !isUserAbortError(rawQueryError)
      ? formatUserError(rawQueryError, SIDE_QUERY_FALLBACK)
      : null;
  const rawMutationError = createMutation.error ?? askMutation.error ?? null;
  const mutationError =
    rawMutationError && !isUserAbortError(rawMutationError)
      ? formatUserError(rawMutationError, SIDE_ASK_FALLBACK)
      : null;
  const hasMessages = Boolean(activeThread && activeThread.messages.length > 0);
  const showPendingTurn = Boolean(
    pendingPrompt &&
      isAsking &&
      pendingPrompt.targetSideThreadId === activeSideThreadId,
  );
  const lastMessageId =
    activeThread?.messages[activeThread.messages.length - 1]?.id ?? null;
  const scrollTriggerKey = `${activeSideThreadId ?? ""}:${activeThread?.messages.length ?? 0}:${lastMessageId ?? ""}:${showPendingTurn ? (pendingPrompt?.text ?? "") : ""}`;

  useEffect(() => {
    void scrollTriggerKey;
    if (!isOpen) return;
    const container = transcriptRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [isOpen, scrollTriggerKey]);

  const retryFailedQueries = () => {
    if (listQuery.isError) void listQuery.refetch();
    if (activeSideThreadId && detailQuery.isError) void detailQuery.refetch();
  };

  const handleSideInteractionFollowup = useCallback(
    (event: InteractionFollowupEvent) => {
      const prompt = event.prompt.trim();
      if (!prompt) return;
      setSideDraft((prev) =>
        prev.trim() ? `${prev.trim()}\n${prompt}` : prompt,
      );
    },
    [],
  );

  const handleSideInteractionAction = useCallback(
    async (event: InteractionActionEvent) => {
      const copyText =
        typeof event.payload?.copyText === "string"
          ? event.payload.copyText
          : event.actionId === "copy" && typeof event.payload?.text === "string"
            ? event.payload.text
            : undefined;
      if (copyText) {
        await writeClipboard(copyText);
        toast.success("已复制");
      }
    },
    [],
  );

  return (
    <InteractionRuntimeProvider
      observationSink={NOOP_INTERACTION_OBSERVATION_SINK}
      onAction={handleSideInteractionAction}
      onFollowup={handleSideInteractionFollowup}
    >
      <Sheet onOpenChange={handleOpenChange} open={isOpen}>
      <SheetContent
        className={cn(
          "side-chat-sheet w-full gap-0 p-0 sm:max-w-[440px]",
          className,
        )}
        data-surface="elevated"
        data-testid="side-chat-drawer"
        side="right"
      >
        <SheetHeader className="border-b border-border px-4 py-3 pr-12">
          <div className="flex items-center gap-2">
            <IconMessageReply className="size-4 shrink-0 text-primary" />
            <SheetTitle className="text-base font-semibold">
              {"旁白侧边问答"}
            </SheetTitle>
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
              {"/side"}
            </span>
          </div>
          <SheetDescription className="text-xs font-medium text-muted-foreground">
            {"侧边提问 · 不污染主对话上下文"}
          </SheetDescription>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {
              "仅只读继承主对话摘要，问答只保存在本侧边线程，不会写入主对话记录或左侧历史列表。"
            }
          </p>
        </SheetHeader>

        <div className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto scrollbar-none">
            {threads.map((thread) => {
              const selected = !draftingNew && thread.id === activeSideThreadId;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    "max-w-[160px] shrink-0 truncate rounded-full border px-2.5 py-1 text-xs transition-colors",
                    selected
                      ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                      : "border-[var(--line)] bg-transparent text-muted-foreground hover:bg-[var(--hover-wash)] hover:text-foreground",
                  )}
                  key={thread.id}
                  onClick={() => {
                    abortActiveRequest({ restoreDraft: false });
                    setDraftingNew(false);
                    setSelectedId(thread.id);
                  }}
                  title={thread.title}
                  type="button"
                >
                  {thread.title}
                </button>
              );
            })}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              onClick={() => {
                abortActiveRequest({ restoreDraft: false });
                setDraftingNew(true);
                setSelectedId(null);
              }}
              size="xs"
              type="button"
              variant="outline"
            >
              <IconPlus />
              {"新提问"}
            </Button>
            {activeSideThreadId ? (
              <Button
                aria-label={"删除当前侧边问答"}
                disabled={deleteMutation.isPending}
                onClick={() => void handleDeleteActive()}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <IconTrash />
              </Button>
            ) : null}
          </div>
        </div>

        {(digestText || effectiveAnchorId) && (
          <div className="border-b border-[var(--line)] px-4 py-2">
            <button
              aria-controls={digestText ? digestPanelId : undefined}
              aria-expanded={Boolean(digestExpanded && digestText)}
              className="flex w-full items-center justify-between gap-2 text-left text-xs text-muted-foreground hover:text-foreground"
              disabled={!digestText}
              onClick={() => setDigestExpanded((prev) => !prev)}
              type="button"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-medium">
                <IconSparkles className="size-3.5 shrink-0 text-primary" />
                {effectiveAnchorId
                  ? "已锚定主对话消息的只读摘要"
                  : "主对话只读上下文摘要"}
              </span>
              {digestText ? (
                <IconChevronDown
                  className={cn(
                    "size-3.5 shrink-0 transition-transform duration-200",
                    digestExpanded && "rotate-180",
                  )}
                />
              ) : null}
            </button>
            <SmoothCollapse open={Boolean(digestExpanded && digestText)}>
              {digestText ? (
                <pre
                  className="mt-2 max-h-32 max-w-full overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg p-2.5 font-sans text-[11px] leading-relaxed text-[var(--ink-2)]"
                  data-surface="inset"
                  id={digestPanelId}
                >
                  {digestText}
                </pre>
              ) : null}
            </SmoothCollapse>
          </div>
        )}

        <div
          className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3"
          data-testid="side-chat-transcript"
          ref={transcriptRef}
        >
          {(listQuery.isPending && !showPendingTurn) ||
          (activeSideThreadId && detailQuery.isPending) ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-12 w-3/4 self-end rounded-xl" />
              <Skeleton className="h-16 w-4/5 rounded-xl" />
              <Skeleton className="h-10 w-2/3 self-end rounded-xl" />
            </div>
          ) : queryError && !hasMessages && !showPendingTurn ? (
            <InlineRecoveryBanner
              message={queryError}
              onRetry={retryFailedQueries}
              retryAriaLabel="重试加载侧边问答"
              retrying={listQuery.isFetching || detailQuery.isFetching}
              retryLabel="重试"
              role="alert"
              testId="side-chat-query-error"
              tone="danger"
            />
          ) : !hasMessages && !showPendingTurn ? (
            <div className="my-auto flex flex-col items-center justify-center gap-2 py-8 text-center">
              <IconMessageReply className="size-7 text-muted-foreground/60" />
              <p className="text-sm font-medium text-foreground">
                {"在这里旁白提问"}
              </p>
              <p className="max-w-[260px] text-xs leading-relaxed text-muted-foreground">
                {
                  "适合临时追问概念、核对细节或展开分支思考，主对话上下文保持干净。"
                }
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {(activeThread?.messages ?? []).map((message) => {
                const isUser = message.role === "user";
                return (
                  <Message align={isUser ? "end" : "start"} key={message.id}>
                    <MessageContent className="gap-1">
                      <MessageHeader>
                        {isUser ? "侧边提问" : "旁白回复"}
                      </MessageHeader>
                      {isUser ? (
                        <Bubble align="end" variant="muted">
                          <BubbleContent className="whitespace-pre-wrap">
                            {message.content}
                          </BubbleContent>
                        </Bubble>
                      ) : (
                        <>
                          <div className="min-w-0 w-full">
                            <BotBubbles
                              components={markdownComponents}
                              streaming={false}
                              text={message.content}
                            />
                          </div>
                          <SideCopyFooter text={message.content} />
                        </>
                      )}
                    </MessageContent>
                  </Message>
                );
              })}
              {showPendingTurn && pendingPrompt ? (
                <>
                  <Message align="end" data-testid="side-chat-pending-user">
                    <MessageContent className="gap-1">
                      <MessageHeader>{"侧边提问"}</MessageHeader>
                      <Bubble align="end" variant="muted">
                        <BubbleContent className="whitespace-pre-wrap">
                          {pendingPrompt.text}
                        </BubbleContent>
                      </Bubble>
                    </MessageContent>
                  </Message>
                  <Message
                    align="start"
                    data-testid="side-chat-pending-assistant"
                  >
                    <MessageContent className="gap-1">
                      <MessageHeader>{"旁白回复"}</MessageHeader>
                      <div
                        className="inline-flex items-center gap-2 rounded-2xl border border-[var(--line)] bg-[var(--inset-bg)] px-3 py-2 text-xs text-muted-foreground"
                        data-surface="inset"
                        role="status"
                      >
                        <IconLoader2
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-primary motion-safe:animate-spin"
                        />
                        <span>{"正在思考中…"}</span>
                      </div>
                    </MessageContent>
                  </Message>
                </>
              ) : null}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-col gap-3 border-t border-[var(--line)] p-4">
          <SmoothCollapse open={isMainRunning} unmountOnExit>
            <form
              className="flex flex-col gap-2 rounded-xl p-3"
              data-surface="inset"
              data-testid={isMainRunning ? "live-steer-panel" : undefined}
              onSubmit={handleSteerFormSubmit}
            >
              <div className="flex items-center justify-between gap-2">
                <label
                  className="flex items-center gap-1.5 text-xs font-semibold text-foreground"
                  htmlFor={steerInputId}
                >
                  <IconBolt className="size-3.5 text-primary" />
                  {"插入补充指令"}
                </label>
                <span className="text-[11px] font-medium text-primary">
                  {"主回合运行中"}
                </span>
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground">
                {
                  "插话改方向：直接注入当前正在执行的主对话回合，影响下一步推理。"
                }
              </p>
              <div className="flex items-end gap-2">
                <Textarea
                  className="min-h-10 min-w-0 flex-1 resize-none text-xs"
                  data-surface="inset"
                  dir="auto"
                  disabled={steerMutation.isPending}
                  id={steerInputId}
                  onChange={(event) => setSteerDraft(event.target.value)}
                  onKeyDown={handleSteerKeyDown}
                  placeholder="例如：先别改样式了，优先修好接口报错…"
                  rows={2}
                  value={steerDraft}
                />
                <Button
                  disabled={!steerDraft.trim() || steerMutation.isPending}
                  loading={steerMutation.isPending}
                  size="sm"
                  type="submit"
                  variant="default"
                >
                  {"插话"}
                </Button>
              </div>
              {steerFeedback ? (
                <p className="break-words [overflow-wrap:anywhere] text-[11px] text-muted-foreground" role="status">
                  {steerFeedback}
                </p>
              ) : null}
            </form>
          </SmoothCollapse>

          {mutationError ? (
            <InlineRecoveryBanner
              dismissLabel="关闭错误提示"
              message={mutationError}
              onDismiss={resetSideMutations}
              onRetry={submitSideQuestion}
              retryAriaLabel="重试发送侧边提问"
              retrying={isAsking}
              retryLabel="重试"
              role="alert"
              testId="side-chat-mutation-error"
              tone="danger"
            />
          ) : null}

          <form className="flex flex-col gap-2" onSubmit={handleSideFormSubmit}>
            <label
              className="text-xs font-medium text-muted-foreground"
              htmlFor={sideInputId}
            >
              {"旁白侧边问（仅保存在 /side，回车发送）"}
            </label>
            <div className="flex items-end gap-2">
              <Textarea
                className="min-h-11 min-w-0 flex-1 resize-none text-sm"
                data-surface="inset"
                dir="auto"
                disabled={isAsking}
                id={sideInputId}
                onChange={(event) => setSideDraft(event.target.value)}
                onKeyDown={handleSideKeyDown}
                placeholder="针对当前内容在侧边追问…（Shift+Enter 换行）"
                rows={2}
                value={sideDraft}
              />
              {isAsking ? (
                <Button
                  aria-label={"取消侧边提问"}
                  data-testid="side-chat-cancel-btn"
                  onClick={handleCancelSideQuestion}
                  size="icon"
                  title={"停止当前侧边提问"}
                  type="button"
                  variant="outline"
                >
                  <IconPlayerStopFilled className="size-3.5" />
                </Button>
              ) : (
                <Button
                  aria-label={"发送侧边提问"}
                  disabled={!sideDraft.trim()}
                  size="icon"
                  type="submit"
                  variant="secondary"
                >
                  <IconArrowUp />
                </Button>
              )}
            </div>
          </form>
        </div>
      </SheetContent>
      </Sheet>
    </InteractionRuntimeProvider>
  );
}

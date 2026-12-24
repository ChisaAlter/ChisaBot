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
import { t, useT } from "@/lib/i18n";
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
        return t("sideChat.steerQueuedNextStep");
      if (result.steerAction === "cut" || result.steerAction === "segment-cut")
        return t("sideChat.steerQueuedCut");
      return t("sideChat.steerQueuedNext");
    case "stopping":
      return t("sideChat.steerStopping");
    case "idle":
      return t("sideChat.steerIdle");
  }
}

function SideCopyFooter({ text }: { text: string }) {
  const t = useT();
  const [copyActive, setCopyActive] = useState(false);
  return (
    <MessageFooter
      actions={
        <CopyAction
          ariaLabel={t("sideChat.copyReplyAria")}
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
  const t = useT();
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
    if (
      !isOpen ||
      !parentThreadId ||
      !pendingQuestionKey ||
      !pendingQuestionText
    ) {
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
        ? t("sideChat.deleteTitleWithName", { title: threadTitle })
        : t("sideChat.deleteTitle"),
      description: t("sideChat.deleteDescription"),
      confirmLabel: t("sideChat.deleteConfirm"),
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
          toast.success(t("sideChat.deletedToast"));
        },
        onError: (error) => {
          toast.error(formatUserError(error, t("sideChat.deleteFallback")));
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
            toast.success(t("sideChat.steerInsertedToast"));
          } else {
            toast.info(notice);
          }
          onSteerSent?.(result, text);
        },
        onError: (error) => {
          if (currentParentIdRef.current !== targetParentId) return;
          const msg = formatUserError(error, t("sideChat.steerFallback"));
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
      ? formatUserError(rawQueryError, t("sideChat.queryFallback"))
      : null;
  const rawMutationError = createMutation.error ?? askMutation.error ?? null;
  const mutationError =
    rawMutationError && !isUserAbortError(rawMutationError)
      ? formatUserError(rawMutationError, t("sideChat.askFallback"))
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
        toast.success(t("sideChat.copiedToast"));
      }
    },
    [t],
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
                {t("sideChat.title")}
              </SheetTitle>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
                {"/side"}
              </span>
            </div>
            <SheetDescription className="text-xs font-medium text-muted-foreground">
              {t("sideChat.subtitle")}
            </SheetDescription>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t("sideChat.description")}
            </p>
          </SheetHeader>

          <div className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto scrollbar-none">
              {threads.map((thread) => {
                const selected =
                  !draftingNew && thread.id === activeSideThreadId;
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
                {t("sideChat.newQuestion")}
              </Button>
              {activeSideThreadId ? (
                <Button
                  aria-label={t("sideChat.deleteCurrentAria")}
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
                    ? t("sideChat.anchorDigest")
                    : t("sideChat.contextDigest")}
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
                retryAriaLabel={t("sideChat.retryLoadAria")}
                retrying={listQuery.isFetching || detailQuery.isFetching}
                retryLabel={t("common.retry")}
                role="alert"
                testId="side-chat-query-error"
                tone="danger"
              />
            ) : !hasMessages && !showPendingTurn ? (
              <div className="my-auto flex flex-col items-center justify-center gap-2 py-8 text-center">
                <IconMessageReply className="size-7 text-muted-foreground/60" />
                <p className="text-sm font-medium text-foreground">
                  {t("sideChat.emptyTitle")}
                </p>
                <p className="max-w-[260px] text-xs leading-relaxed text-muted-foreground">
                  {t("sideChat.emptyDescription")}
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
                          {isUser
                            ? t("sideChat.userRole")
                            : t("sideChat.assistantRole")}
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
                        <MessageHeader>{t("sideChat.userRole")}</MessageHeader>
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
                        <MessageHeader>
                          {t("sideChat.assistantRole")}
                        </MessageHeader>
                        <div
                          className="inline-flex items-center gap-2 rounded-2xl border border-[var(--line)] bg-[var(--inset-bg)] px-3 py-2 text-xs text-muted-foreground"
                          data-surface="inset"
                          role="status"
                        >
                          <IconLoader2
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-primary motion-safe:animate-spin"
                          />
                          <span>{t("sideChat.thinking")}</span>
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
                    {t("sideChat.steerTitle")}
                  </label>
                  <span className="text-[11px] font-medium text-primary">
                    {t("sideChat.steerRunning")}
                  </span>
                </div>
                <p className="text-[11px] leading-snug text-muted-foreground">
                  {t("sideChat.steerDescription")}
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
                    placeholder={t("sideChat.steerPlaceholder")}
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
                    {t("sideChat.steerButton")}
                  </Button>
                </div>
                {steerFeedback ? (
                  <p
                    className="break-words [overflow-wrap:anywhere] text-[11px] text-muted-foreground"
                    role="status"
                  >
                    {steerFeedback}
                  </p>
                ) : null}
              </form>
            </SmoothCollapse>

            {mutationError ? (
              <InlineRecoveryBanner
                dismissLabel={t("sideChat.dismissError")}
                message={mutationError}
                onDismiss={resetSideMutations}
                onRetry={submitSideQuestion}
                retryAriaLabel={t("sideChat.retrySendAria")}
                retrying={isAsking}
                retryLabel={t("common.retry")}
                role="alert"
                testId="side-chat-mutation-error"
                tone="danger"
              />
            ) : null}

            <form
              className="flex flex-col gap-2"
              onSubmit={handleSideFormSubmit}
            >
              <label
                className="text-xs font-medium text-muted-foreground"
                htmlFor={sideInputId}
              >
                {t("sideChat.inputLabel")}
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
                  placeholder={t("sideChat.inputPlaceholder")}
                  rows={2}
                  value={sideDraft}
                />
                {isAsking ? (
                  <Button
                    aria-label={t("sideChat.cancelAria")}
                    data-testid="side-chat-cancel-btn"
                    onClick={handleCancelSideQuestion}
                    size="icon"
                    title={t("sideChat.stopTitle")}
                    type="button"
                    variant="outline"
                  >
                    <IconPlayerStopFilled className="size-3.5" />
                  </Button>
                ) : (
                  <Button
                    aria-label={t("sideChat.sendAria")}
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

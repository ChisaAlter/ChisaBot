import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconCheck,
  IconCopy,
  IconExternalLink,
  IconRefresh,
  IconSparkles,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTimelineOpen } from "@/components/chat/turn-timeline";
import { hasVisibleWorkRow, WorkRow } from "@/components/chat/work-card";
import { useAsyncAction } from "@/components/ui/async-action";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { writeClipboard } from "@/components/ui/copy-button";
import { MessageContent, Message as MessageRow } from "@/components/ui/message";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { useTimeout } from "@/hooks";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { friendlyError } from "@/lib/chat/friendly-error";
import { tryOpenActiveModelPicker } from "@/lib/chat/quote-event";
import {
  nextWaitingCopyIndex,
  pickWaitingCopyIndex,
  WAITING_COPY_ROTATE_MS,
  waitingCopyPool,
} from "@/lib/chat/waiting-copy";
import { getLocale, t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { WorkEntry } from "./turn-compaction";
export let lastWaitingCopyIndex: number | undefined;

/**
 * 气泡内部灵动等待气泡：
 * - `showThinking === false`（默认）且无工具调用时，AI 等待首字/纯思考期展示趣味默认文案与三个跳动圆点，
 *   绝不渲染空白点泡或「思考中」字样、思考预览、秒表，更不挂在输入框上方。
 * - 长等待超过 `WAITING_COPY_ROTATE_MS` 时平稳轮播下一句；网络重连等显式状态提示优先展示且不轮播。
 */
export function AssistantWaitingDots({
  label,
  seed,
}: {
  label?: string | undefined;
  seed?: string | number | undefined;
}) {
  useT();
  const pool = waitingCopyPool(getLocale());
  const explicitLabel = label?.trim().replace(/[.…\s]+$/u, "") || undefined;
  const [copyIndex, setCopyIndex] = useState<number>(() => {
    const next = pickWaitingCopyIndex(seed, lastWaitingCopyIndex);
    lastWaitingCopyIndex = next;
    return next;
  });
  const prevSeedRef = useRef(seed);

  useEffect(() => {
    if (prevSeedRef.current === seed) return;
    prevSeedRef.current = seed;
    const next = pickWaitingCopyIndex(seed, lastWaitingCopyIndex);
    lastWaitingCopyIndex = next;
    setCopyIndex(next);
  }, [seed]);

  useEffect(() => {
    if (explicitLabel) return;
    const timer = window.setInterval(() => {
      setCopyIndex((prev) => {
        const next = nextWaitingCopyIndex(prev);
        lastWaitingCopyIndex = next;
        return next;
      });
    }, WAITING_COPY_ROTATE_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [explicitLabel]);

  const displayLabel = explicitLabel ?? pool[copyIndex] ?? pool[0] ?? "";

  return (
    <div
      className="chat-wait-row"
      data-slot="assistant-wait"
      data-testid="transcript-waiting-dots"
    >
      {displayLabel ? (
        <span className="chat-wait-label" key={displayLabel}>
          {displayLabel}
        </span>
      ) : null}
      <span
        aria-label={displayLabel || t("bubbles.waitingAria")}
        className="chat-wait-dots"
        role="status"
      >
        <span className="chat-wait-dot" />
        <span className="chat-wait-dot" />
        <span className="chat-wait-dot" />
      </span>
    </div>
  );
}

/**
 * 统一 AI 尾部气泡（彻底替代旧外部 `.chat-status-slot`、`PausedCapsule` 与 `StatusCapsule`）：
 * - 等待首包 / 纯思考 / 工具执行（尚未吐出正文时）、报错/未回答、等待人工确认（无正文但有过程）
 *   全部收敛在标准四均匀圆角 AI 气泡内部，气泡外零悬空状态条，输入框上方零「思考中」。
 */
export function AssistantTailBubble({
  agentId,
  awaitingPerson,
  connectionLabel,
  hasTailAssistantText,
  hasVisibleLiveAssistantText,
  live,
  liveKey,
  livePendingWork,
  liveSince,
  onRetry,
  onRetryUnanswered,
  onWithdraw,
  showThinking,
  showToolActivity,
  stopped,
  tailPendingWork,
  tailStop,
  toolNarratesWait,
}: {
  agentId?: string | undefined;
  awaitingPerson: boolean;
  connectionLabel?: string | undefined;
  hasTailAssistantText: boolean;
  hasVisibleLiveAssistantText: boolean;
  live: boolean;
  liveKey?: string | number | undefined;
  livePendingWork?: WorkEntry | undefined;
  liveSince: number;
  onRetry?: (() => void) | undefined;
  onRetryUnanswered?: (() => void) | undefined;
  onWithdraw?: (() => Promise<void> | void) | undefined;
  showThinking: boolean;
  showToolActivity: boolean;
  stopped?: string | undefined;
  tailPendingWork?: WorkEntry | undefined;
  tailStop?: string | undefined;
  toolNarratesWait: boolean;
}) {
  const [liveProcessOpen] = useTimelineOpen(livePendingWork?.key ?? "");
  const [waitingProcessOpen] = useTimelineOpen(tailPendingWork?.key ?? "");
  if (tailStop) {
    const errorCalls =
      tailPendingWork && !showToolActivity ? tailPendingWork.calls : [];
    const showErrorProcess = Boolean(
      tailPendingWork &&
        !hasTailAssistantText &&
        hasVisibleWorkRow({
          calls: errorCalls,
          live: false,
          reasoning: tailPendingWork.reasoning,
          showThinking,
        }),
    );
    return (
      <MessageRow align="start">
        <MessageContent>
          <Bubble
            align="start"
            bubbleTier="doc"
            className="chat-doc-flow chat-turn-bubble chat-turn-error-bubble w-full"
            data-testid="transcript-error-bubble"
            surface="bubble"
            variant="assistant"
          >
            <BubbleContent bubbleTier="doc" className="w-full" surface="bubble">
              {showErrorProcess && tailPendingWork ? (
                <div className="chat-bubble-process">
                  <WorkRow
                    agentId={agentId}
                    calls={errorCalls}
                    embedded
                    live={false}
                    notes={tailPendingWork.notes}
                    reasoning={tailPendingWork.reasoning}
                    reasoningSegments={tailPendingWork.reasoningSegments}
                    showThinking={showThinking}
                    turnKey={tailPendingWork.key}
                    unanswered
                  />
                </div>
              ) : null}
              <Stopped
                embedded
                onRetry={stopped ? onRetry : onRetryUnanswered}
                onWithdraw={onWithdraw}
                reason={tailStop}
              />
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </MessageRow>
    );
  }

  if (live && !hasVisibleLiveAssistantText && !toolNarratesWait) {
    const liveCalls =
      livePendingWork && !showToolActivity ? livePendingWork.calls : [];
    const showLiveProcess = Boolean(
      livePendingWork &&
        hasVisibleWorkRow({
          calls: liveCalls,
          live: true,
          reasoning: livePendingWork.reasoning,
          showThinking,
          statusLabel: connectionLabel,
        }),
    );
    const isExpandedLiveProcess = showLiveProcess && liveProcessOpen;
    return (
      <MessageRow align="start">
        <MessageContent>
          <Bubble
            align="start"
            bubbleTier={isExpandedLiveProcess ? "doc" : "short"}
            className={cn(
              "chat-turn-bubble",
              isExpandedLiveProcess
                ? "chat-doc-flow w-full"
                : showLiveProcess
                  ? "chat-short-flow chat-turn-process-pill"
                  : "chat-short-flow chat-turn-waiting-bubble",
            )}
            data-testid="transcript-live-bubble"
            surface="bubble"
            variant="assistant"
          >
            <BubbleContent
              bubbleTier={isExpandedLiveProcess ? "doc" : "short"}
              className={isExpandedLiveProcess ? "w-full" : undefined}
              surface="bubble"
            >
              {showLiveProcess && livePendingWork ? (
                <div className="chat-bubble-process is-only">
                  <WorkRow
                    agentId={agentId}
                    calls={liveCalls}
                    embedded
                    live
                    notes={livePendingWork.notes}
                    reasoning={livePendingWork.reasoning}
                    reasoningSegments={livePendingWork.reasoningSegments}
                    showThinking={showThinking}
                    since={liveSince}
                    statusLabel={connectionLabel}
                    turnKey={livePendingWork.key}
                  />
                </div>
              ) : (
                <AssistantWaitingDots
                  label={connectionLabel}
                  seed={liveKey ?? livePendingWork?.key ?? liveSince}
                />
              )}
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </MessageRow>
    );
  }

  if (awaitingPerson && !live && !hasTailAssistantText && tailPendingWork) {
    const waitingCalls = showToolActivity ? [] : tailPendingWork.calls;
    const showWaitingProcess = hasVisibleWorkRow({
      awaitingApproval: true,
      calls: waitingCalls,
      live: false,
      reasoning: tailPendingWork.reasoning,
      showThinking,
    });
    if (showWaitingProcess) {
      return (
        <MessageRow align="start">
          <MessageContent>
            <Bubble
              align="start"
              bubbleTier={waitingProcessOpen ? "doc" : "short"}
              className={cn(
                "chat-turn-bubble",
                waitingProcessOpen
                  ? "chat-doc-flow w-full"
                  : "chat-short-flow chat-turn-process-pill",
              )}
              data-testid="transcript-awaiting-bubble"
              surface="bubble"
              variant="assistant"
            >
              <BubbleContent
                bubbleTier={waitingProcessOpen ? "doc" : "short"}
                className={waitingProcessOpen ? "w-full" : undefined}
                surface="bubble"
              >
                <div className="chat-bubble-process is-only">
                  <WorkRow
                    agentId={agentId}
                    awaitingApproval
                    calls={waitingCalls}
                    embedded
                    live={false}
                    notes={tailPendingWork.notes}
                    reasoning={tailPendingWork.reasoning}
                    reasoningSegments={tailPendingWork.reasoningSegments}
                    showThinking={showThinking}
                    turnKey={tailPendingWork.key}
                  />
                </div>
              </BubbleContent>
            </Bubble>
          </MessageContent>
        </MessageRow>
      );
    }
  }

  return null;
}

/** 历史无可见正文回合（空停止 / 仅工具调用未出正文 / 无回答）的统一 AI 气泡表现。 */
export function AssistantNoAnswerBubble({
  agentId,
  explained = false,
  fallbackNote,
  onRetry,
  showThinking,
  showToolActivity,
  stopped = false,
  stoppedOnly = false,
  work,
}: {
  agentId?: string | undefined;
  explained?: boolean | undefined;
  fallbackNote?: string | undefined;
  onRetry?: (() => void) | undefined;
  showThinking: boolean;
  showToolActivity: boolean;
  stopped?: boolean | undefined;
  stoppedOnly?: boolean | undefined;
  work?: WorkEntry | undefined;
}) {
  useT();
  const [workOpen] = useTimelineOpen(work?.key ?? "");
  const calls = work && !showToolActivity ? work.calls : [];
  const showWork = Boolean(
    work &&
      hasVisibleWorkRow({
        calls,
        live: false,
        reasoning: work.reasoning,
        showThinking,
      }),
  );
  const hasNotice = !stoppedOnly || Boolean(stopped) || Boolean(fallbackNote);
  if (!showWork && !hasNotice) return null;
  const useDocBubble = showWork && (hasNotice || workOpen);
  const useProcessPill = showWork && !hasNotice && !workOpen;
  return (
    <MessageRow align="start">
      <MessageContent>
        <Bubble
          align="start"
          bubbleTier={useDocBubble ? "doc" : "short"}
          className={cn(
            "chat-turn-bubble",
            useDocBubble
              ? "chat-doc-flow w-full"
              : useProcessPill
                ? "chat-short-flow chat-turn-process-pill"
                : "chat-short-flow",
          )}
          surface="bubble"
          variant="assistant"
        >
          <BubbleContent
            bubbleTier={useDocBubble ? "doc" : "short"}
            className={useDocBubble ? "w-full" : undefined}
            surface="bubble"
          >
            {showWork && work ? (
              <div
                className={cn("chat-bubble-process", !hasNotice && "is-only")}
              >
                <WorkRow
                  agentId={agentId}
                  calls={calls}
                  embedded
                  live={false}
                  notes={work.notes}
                  reasoning={work.reasoning}
                  reasoningSegments={work.reasoningSegments}
                  showThinking={showThinking}
                  turnKey={work.key}
                  unanswered={!work.stopped && !work.answered}
                />
              </div>
            ) : null}
            {!stoppedOnly ? (
              <div
                className="chat-noanswer-inline"
                data-testid="turn-no-answer"
              >
                <span className="chat-noanswer-text min-w-0 break-words">
                  {stopped
                    ? explained
                      ? t("bubbles.stopped")
                      : t("bubbles.stoppedNoAnswer")
                    : t("bubbles.noAnswer")}
                </span>
                {onRetry ? (
                  <Button onClick={onRetry} size="sm" type="button">
                    <IconRefresh
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                    />
                    {t("common.retry")}
                  </Button>
                ) : null}
              </div>
            ) : stopped ? (
              <div className="chat-stopped-mark" data-testid="turn-stopped">
                {t("bubbles.stopped")}
              </div>
            ) : null}
            {fallbackNote ? (
              <div className="chat-fallback-note" data-testid="turn-fallback">
                {fallbackNote}
              </div>
            ) : null}
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </MessageRow>
  );
}

/**
 * The turn ended and no answer came.
 *
 * In the same slot as `Thinking`, and for the same reason it is there: the person is looking at the
 * bottom of the transcript, immediately under their own message, because that is where the answer
 * was going to appear. Saying so above the composer put the explanation in a different part of the
 * screen from the gap it explains, and left the last thing in the conversation looking unfinished.
 *
 * NOT A MESSAGE, deliberately. It has no id, is never anchored, and is gone the moment the next turn
 * starts. Making it a transcript row would put a sentence into the conversation that nobody said,
 * and the conversation is sent back to the model on the next turn, so the Bot would then read its
 * own obituary as something it had written.
 */
export function Stopped({
  embedded = false,
  onRetry,
  onWithdraw,
  reason,
}: {
  embedded?: boolean;
  onRetry?: () => void;
  onWithdraw?: () => Promise<void> | void;
  reason: string;
}) {
  const t = useT();
  const friendly = friendlyError(reason);
  const [open, setOpen] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [copied, setCopied] = useState(false);
  useTimeout(() => setCopied(false), copied ? 1800 : null);
  const copyDetail = useAsyncAction(
    async () => {
      if (!friendly.detail) return;
      await writeClipboard(friendly.detail);
      setCopied(true);
    },
    {
      errorToast: t("bubbles.copyErrorFailed"),
    },
  );
  const settingsLink = friendly.settingsLink;
  const needsAdminRole = Boolean(settingsLink?.to.startsWith("/admin"));
  const { data: isAdminUser = false } = useQuery({
    ...currentUserQueryOptions(),
    staleTime: Number.POSITIVE_INFINITY,
    enabled: needsAdminRole,
    throwOnError: false,
    select: (user) => user?.role === "admin",
  });
  const allowedSettingsLink =
    settingsLink && (!needsAdminRole || isAdminUser) ? settingsLink : undefined;
  const showRetry = Boolean(onRetry && friendly.retryable);
  const showSwitchModel = Boolean(friendly.suggestModelSwitch);
  const showSettingsLink = Boolean(allowedSettingsLink);
  const showCopy = Boolean(friendly.copyable && friendly.detail);
  const switchPrimary = !showRetry && !showSettingsLink;
  const handleWithdraw = () => {
    if (!onWithdraw || withdrawing) return;
    const result = onWithdraw();
    if (result && typeof (result as Promise<unknown>).finally === "function") {
      setWithdrawing(true);
      void (result as Promise<unknown>).finally(() => setWithdrawing(false));
    }
  };
  return (
    <div
      className={cn("chat-error-card", embedded && "is-embedded")}
      data-testid="transcript-stopped"
      role="alert"
    >
      <span aria-hidden="true" className="chat-error-icon">
        <IconAlertTriangle className="size-4" />
      </span>
      <div className="chat-error-body min-w-0 flex-1">
        <p className="chat-error-title">{friendly.title}</p>
        {friendly.hint ? (
          <p className="chat-error-hint">{friendly.hint}</p>
        ) : null}
        {friendly.detail || showCopy ? (
          <>
            <div className="chat-error-meta-actions">
              {friendly.detail ? (
                <button
                  aria-expanded={open}
                  className="chat-error-toggle"
                  onClick={() => setOpen((value) => !value)}
                  type="button"
                >
                  {open ? t("group.collapseDetails") : t("common.viewDetails")}
                </button>
              ) : null}
              {showCopy ? (
                <button
                  className={cn("chat-error-copy", copied && "is-copied")}
                  data-copied={copied ? "true" : "false"}
                  data-testid="transcript-copy-error"
                  disabled={copyDetail.state === "pending"}
                  onClick={() => void copyDetail.run()}
                  type="button"
                >
                  {copied ? (
                    <IconCheck
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                    />
                  ) : (
                    <IconCopy
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                    />
                  )}
                  {copied ? t("common.copied") : t("bubbles.copyErrorDetail")}
                </button>
              ) : null}
            </div>
            {friendly.detail ? (
              <SmoothCollapse open={open} unmountOnExit>
                <pre className="chat-error-detail">{friendly.detail}</pre>
              </SmoothCollapse>
            ) : null}
          </>
        ) : null}
        {allowedSettingsLink || onWithdraw || showRetry || showSwitchModel ? (
          <div className="chat-error-actions">
            {allowedSettingsLink ? (
              <Button
                data-model-setup={
                  allowedSettingsLink.to === "/admin/models" || undefined
                }
                data-testid="transcript-settings-link"
                render={<Link to={allowedSettingsLink.to} />}
                size="sm"
                variant={showRetry ? "outline" : "default"}
              >
                <IconExternalLink
                  aria-hidden="true"
                  className="size-3.5 shrink-0"
                />
                {allowedSettingsLink.label}
              </Button>
            ) : null}
            {showSwitchModel ? (
              <Button
                data-testid="transcript-switch-model"
                onClick={tryOpenActiveModelPicker}
                size="sm"
                type="button"
                variant={switchPrimary ? "default" : "outline"}
              >
                <IconSparkles className="size-3.5 shrink-0" />
                {t("bubbles.switchModel")}
              </Button>
            ) : null}
            {onWithdraw ? (
              <Button
                data-testid="transcript-withdraw"
                disabled={withdrawing}
                onClick={handleWithdraw}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconArrowBackUp className="size-3.5 shrink-0" />
                {withdrawing
                  ? t("msg.withdrawing")
                  : showRetry
                    ? t("msg.withdraw")
                    : t("bubbles.withdrawThis")}
              </Button>
            ) : null}
            {showRetry ? (
              <Button onClick={onRetry} size="sm" type="button">
                <IconRefresh className="size-3.5 shrink-0" />
                {t("common.retry")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

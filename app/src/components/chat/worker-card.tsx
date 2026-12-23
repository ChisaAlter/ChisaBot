import {
  IconArrowUpRight,
  IconCheck,
  IconLoader2,
  IconMessagePlus,
  IconPlayerStopFilled,
  IconSend2,
  IconX,
} from "@tabler/icons-react";
import { useId, useRef, useState } from "react";
import { jumpToQuotedMessage } from "@/components/chat/reply-quote";
import {
  type TimelineAnchorState,
  TurnTimeline,
  TurnTimelineNode,
} from "@/components/chat/turn-timeline";
import { Button } from "@/components/ui/button";
import { InlineRecoveryBanner } from "@/components/ui/inline-recovery-banner";
import {
  ContentEnter,
  SmoothCollapse,
} from "@/components/ui/motion-primitives";
import { useAutoFocus } from "@/hooks";
import { useBoundedLookup } from "@/hooks/use-bounded-lookup";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  formatTokens,
  formatUsdCost,
} from "@/lib/conversations/thread-context";
import {
  ACTIVE_WORKER,
  formatElapsed,
  parseWorkerResult,
  useThreadWorkers,
  useWorkerAction,
  WORKER_STATUS_ZH,
  type WorkerView,
} from "@/lib/conversations/workers";
import { useKeptVisible } from "@/lib/kept-visible";
import { useRetainedValue } from "@/lib/motion";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";

/**
 * 后台任务富节点（收编至 `TurnTimeline` 单轨体系）：
 * 单层 `data-surface="inset"`（`12px`），已完成默认收起为 `30px` 摘要行，点击可跳回结果消息或展开步骤清单。
 */
export function WorkerCard({
  workerId,
  pendingTitle,
}: {
  workerId?: string;
  pendingTitle?: string;
}) {
  const chat = useConversationScope();
  const threadId = chat?.threadId;
  const workers = useThreadWorkers(threadId);
  const lookup = useBoundedLookup({
    id: workerId,
    items: workers.data,
    query: workers,
    enabled: Boolean(threadId),
  });

  if (lookup.status === "found" && threadId) {
    const running =
      workers.data?.filter((item) => ACTIVE_WORKER.includes(item.status))
        .length ?? 0;
    return (
      <WorkerCardBody
        compact={running > 1}
        threadId={threadId}
        worker={lookup.item}
      />
    );
  }

  if (lookup.status === "error" || lookup.status === "not-found") {
    const isError = lookup.status === "error";
    const errorMessage =
      isError && lookup.error instanceof Error && lookup.error.message
        ? lookup.error.message
        : isError
          ? "未能加载任务状态，请检查连接后重试"
          : "未找到该后台任务记录，可能已清理或尚未同步";
    return (
      <InlineRecoveryBanner
        className="worker-card"
        dataStatus={lookup.status}
        message={errorMessage}
        onRetry={lookup.retry}
        retryAriaLabel="重试加载后台任务"
        retryLabel="重试"
        retrying={workers.isFetching}
        role={isError ? "alert" : "status"}
        testId="worker-card"
        title={pendingTitle || "后台任务"}
        tone="neutral"
      />
    );
  }

  return (
    <div
      className="worker-card tl-inset-node is-pending"
      data-status="pending"
      data-surface="inset"
      data-testid="worker-card"
    >
      <span
        aria-atomic="true"
        className="sr-only"
        data-testid="worker-progress"
        role="status"
      >
        {pendingTitle
          ? `后台任务「${pendingTitle}」正在交给后台`
          : "正在安排后台任务"}
      </span>
      <div className="flex items-center gap-2 text-xs text-[var(--ink-2)]">
        <IconLoader2
          aria-hidden="true"
          className="size-3.5 shrink-0 animate-spin text-[var(--accent)]"
        />
        <span className="truncate font-medium text-[var(--ink-1)]">
          {pendingTitle || "正在安排后台任务…"}
        </span>
        {pendingTitle ? (
          <span className="tl-branch-badge shrink-0">{"正在交给后台…"}</span>
        ) : null}
      </div>
    </div>
  );
}

/** 收成一行的摘要是给眼睛看的纯文字：去掉 markdown 记号。 */
export function plainSummary(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 收起的内容：读屏不读、Tab 进不去。 */
export function collapsedProps(open: boolean): {
  inert?: boolean;
  "aria-hidden"?: true;
} {
  return open ? {} : { inert: true, "aria-hidden": true };
}

/** 给读屏播的那一句：任务名 + 当前步骤 + 第几步；结束后是结果。 */
export function workerProgressText(worker: WorkerView): string {
  const done = worker.plan.filter((step) => step.status === "done").length;
  if (ACTIVE_WORKER.includes(worker.status)) {
    const plan = worker.plan.length
      ? `，步骤 ${done}/${worker.plan.length}`
      : "";
    return `后台任务「${worker.title}」${stepLine(worker)}${plan}`;
  }
  return `后台任务「${worker.title}」${WORKER_STATUS_ZH[worker.status]}`;
}

function WorkerProgressStatus({ worker }: { worker: WorkerView }) {
  return (
    <span
      aria-atomic="true"
      className="sr-only"
      data-testid="worker-progress"
      role="status"
    >
      {workerProgressText(worker)}
    </span>
  );
}

/** 当前步骤那一行：服务器给的；还没有就用清单里正在做的那一步。 */
function stepLine(worker: WorkerView): string {
  if (worker.status === "queued") return "等待空闲工作槽，即将开始";
  if (worker.step && !worker.step.startsWith("正在使用 ")) return worker.step;
  const current =
    worker.plan.find((step) => step.status === "current") ??
    worker.plan.find((step) => step.status === "pending");
  return current?.text || "正在看任务要求";
}

function workerNodeState(status: WorkerView["status"]): TimelineAnchorState {
  if (ACTIVE_WORKER.includes(status)) return "branch";
  if (status === "done") return "done";
  if (status === "cancelled") return "neutral";
  return "failed";
}

export function WorkerCardBody({
  compact,
  threadId,
  worker,
}: {
  compact: boolean;
  threadId: string;
  worker: WorkerView;
}) {
  const keptVisible = useKeptVisible();
  const active = ACTIVE_WORKER.includes(worker.status);
  const planId = useId();
  const now = useNow(active && keptVisible);
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const [steering, setSteering] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"" | "steer" | "cancel">("");
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const act = useWorkerAction(threadId);
  const input = useRef<HTMLInputElement>(null);
  useAutoFocus(input, steering);

  const started = worker.startedAt
    ? Date.parse(worker.startedAt)
    : Date.parse(worker.createdAt);
  const ended = worker.finishedAt ? Date.parse(worker.finishedAt) : now;
  const elapsed = formatElapsed(ended - started);
  const done = worker.plan.filter((step) => step.status === "done").length;
  const ok = worker.status === "done";
  const isOpen = steering ? true : (userToggled ?? (active && !compact));

  const run = async (kind: "steer" | "cancel") => {
    setBusy(kind);
    setError("");
    try {
      await act(worker.id, kind, kind === "steer" ? note.trim() : undefined);
      if (kind === "steer") {
        setNote("");
        setSteering(false);
        setSent(true);
        setTimeout(() => setSent(false), 2400);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "操作失败");
    } finally {
      setBusy("");
    }
  };

  const openResult = () => {
    const id = worker.resultMessageId;
    if (id && jumpToQuotedMessage(id)) return;
    setUserToggled((value) => !(value ?? isOpen));
  };

  const retainedError = useRetainedValue(error || null);
  const summaryText = active
    ? `${worker.title} · ${stepLine(worker)}`
    : `${worker.title} · ${
        ok
          ? (worker.summary ? plainSummary(worker.summary) : "") || "已完成"
          : worker.status === "cancelled"
            ? "已停止"
            : worker.error || "没有完成"
      }`;

  return (
    <div
      className={cn("worker-card", `is-${worker.status}`)}
      data-compact={compact ? "" : undefined}
      data-status={worker.status}
      data-testid="worker-card"
    >
      <WorkerProgressStatus worker={worker} />
      <TurnTimeline
        headerEnd={
          !active && worker.resultMessageId ? (
            <button
              className="tl-inline-btn"
              onClick={openResult}
              title="跳到结果"
              type="button"
            >
              <span>{"查看汇报"}</span>
              <IconArrowUpRight aria-hidden="true" className="size-3.5" />
            </button>
          ) : null
        }
        lazyBody={false}
        meta={elapsed}
        onOpenChange={(next) => setUserToggled(next)}
        open={isOpen}
        streaming={active}
        summary={summaryText}
        testId="worker-timeline"
        tone={
          active
            ? "branch"
            : ok
              ? "default"
              : worker.status === "cancelled"
                ? "warn"
                : "failed"
        }
        turnKey={`worker:${worker.id}`}
      >
        <TurnTimelineNode
          meta={
            <span className="inline-flex items-center gap-1.5">
              {worker.originKind === "demoted_turn" ? (
                <span
                  className="tl-branch-badge"
                  data-testid="worker-demoted-badge"
                >
                  {"主对话转入"}
                </span>
              ) : null}
              <span
                className={cn(
                  "tl-branch-badge",
                  ok
                    ? "is-done"
                    : !active && worker.status !== "cancelled"
                      ? "is-failed"
                      : undefined,
                )}
                data-testid="worker-status"
              >
                {WORKER_STATUS_ZH[worker.status]}
              </span>
            </span>
          }
          state={workerNodeState(worker.status)}
          title={worker.title}
        >
          <div className="tl-inset-node" data-surface="inset">
            <div
              className="break-words [overflow-wrap:anywhere] text-xs text-[var(--ink-2)]"
              data-testid="worker-step"
              key={worker.step ?? worker.status}
            >
              {active
                ? stepLine(worker)
                : ok
                  ? (worker.summary ? plainSummary(worker.summary) : "") ||
                    "已完成"
                  : worker.error || WORKER_STATUS_ZH[worker.status]}
            </div>

            {worker.usage && worker.usage.totalTokens > 0 ? (
              <div
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-[var(--ink-3)]"
                data-testid="worker-usage"
              >
                <span>
                  {`用量：${formatTokens(worker.usage.totalTokens)} tokens（入 ${formatTokens(worker.usage.inputTokens)} / 出 ${formatTokens(worker.usage.outputTokens)}）`}
                </span>
                <span>{"·"}</span>
                <span>
                  {worker.usage.costUsd !== null
                    ? `估算 ${formatUsdCost(worker.usage.costUsd)}${worker.usage.hasUnpricedTurns ? "（含未收录单价）" : ""}`
                    : "费用不可用"}
                </span>
              </div>
            ) : null}

            {worker.plan.length ? (
              <div className="flex flex-col gap-1.5">
                <div className="text-[11.5px] font-medium text-[var(--ink-4)]">
                  {`步骤 ${done}/${worker.plan.length}`}
                </div>
                <ol
                  className="flex flex-col gap-1"
                  data-testid="worker-plan"
                  id={planId}
                >
                  {worker.plan.map((step, index) => (
                    <li
                      className={cn(
                        "flex items-start gap-2 text-xs",
                        step.status === "done"
                          ? "text-[var(--ink-3)]"
                          : step.status === "current"
                            ? "font-medium text-[var(--ink-1)]"
                            : step.status === "blocked"
                              ? "text-[var(--sem-warn)]"
                              : "text-[var(--ink-4)]",
                      )}
                      // biome-ignore lint/suspicious/noArrayIndexKey: 静态列表：只追加、不重排、没有稳定 id
                      key={`${index}-${step.text}`}
                    >
                      <span
                        aria-hidden="true"
                        className="mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center"
                      >
                        {step.status === "done" ? (
                          <IconCheck
                            className="size-3 text-[var(--sem-success)]"
                            stroke={2.5}
                          />
                        ) : step.status === "blocked" ? (
                          "!"
                        ) : step.status === "current" ? (
                          <span className="size-1.5 rounded-full bg-[var(--accent)]" />
                        ) : (
                          <span className="size-1.5 rounded-full bg-[var(--line-strong)]" />
                        )}
                      </span>
                      <span className="min-w-0 break-words [overflow-wrap:anywhere]">{step.text}</span>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            {active ? (
              <div className="flex items-center gap-2 pt-0.5">
                <ContentEnter
                  className="flex w-full flex-wrap items-center gap-2"
                  key={steering ? "steer" : "idle"}
                >
                  {steering ? (
                    <form
                      className="flex w-full flex-wrap items-center gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (note.trim() && !busy) void run("steer");
                      }}
                    >
                      <input
                        aria-label="给这个后台任务补充说明"
                        className="h-8 min-w-[9rem] flex-1 rounded-lg border border-input bg-[var(--stage-bg)] px-2.5 text-xs text-[var(--ink-1)] outline-none"
                        dir="auto"
                        maxLength={2000}
                        onChange={(event) => setNote(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") setSteering(false);
                        }}
                        placeholder="补充说明，例如：只看 2026 年的"
                        ref={input}
                        value={note}
                      />
                      <Button
                        disabled={!note.trim() || busy === "steer"}
                        size="sm"
                        type="submit"
                      >
                        {busy === "steer" ? (
                          <IconLoader2 className="size-3.5 motion-safe:animate-spin" />
                        ) : (
                          <IconSend2 className="size-3.5" />
                        )}
                        {"发送"}
                      </Button>
                      <Button
                        aria-label="取消"
                        onClick={() => setSteering(false)}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <IconX className="size-3.5" />
                      </Button>
                    </form>
                  ) : (
                    <>
                      <Button
                        data-testid="worker-steer"
                        onClick={() => setSteering(true)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {sent ? (
                          <IconCheck className="size-3.5" />
                        ) : (
                          <IconMessagePlus className="size-3.5" />
                        )}
                        {sent ? "已发送" : "补充说明"}
                      </Button>
                      <Button
                        data-testid="worker-cancel"
                        disabled={busy === "cancel"}
                        onClick={() => void run("cancel")}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        {busy === "cancel" ? (
                          <IconLoader2 className="size-3.5 motion-safe:animate-spin" />
                        ) : (
                          <IconPlayerStopFilled className="size-3 text-[var(--sem-danger)]" />
                        )}
                        {busy === "cancel" ? "停止中…" : "停止"}
                      </Button>
                    </>
                  )}
                </ContentEnter>
              </div>
            ) : null}

            <SmoothCollapse open={Boolean(error)} unmountOnExit>
              {retainedError ? (
                <div
                  className="break-words [overflow-wrap:anywhere] text-xs text-[var(--sem-danger)]"
                  role="alert"
                >
                  {retainedError}
                </div>
              ) : null}
            </SmoothCollapse>
          </div>
        </TurnTimelineNode>
      </TurnTimeline>
    </div>
  );
}

/** 交回来的后台任务结果消息：统一为 `TurnTimeline` 折叠摘要行，点开见单层 `inset` 正文。 */
export function WorkerResultRow({
  messageId,
  text,
}: {
  messageId: string;
  text: string;
}) {
  const parsed = parseWorkerResult(text);
  if (!parsed) return null;
  const ok = parsed.status === "done";
  const stopped = parsed.status === "cancelled";
  return (
    <div
      className={cn(
        "worker-result",
        ok ? "is-done" : stopped ? "is-stopped" : "is-failed",
      )}
      data-message-id={messageId}
      data-testid="worker-result"
    >
      <TurnTimeline
        meta={stopped ? "已停止" : ok ? "查看结果" : "未完成"}
        summary={parsed.headline.replace(/。$/, "")}
        testId="worker-result-timeline"
        tone={ok ? "default" : stopped ? "warn" : "failed"}
        turnKey={`worker-result:${messageId}`}
      >
        <TurnTimelineNode
          state={ok ? "done" : stopped ? "neutral" : "failed"}
          title="后台任务详情"
        >
          <div className="tl-inset-node whitespace-pre-wrap" data-surface="inset">
            {parsed.body}
          </div>
        </TurnTimelineNode>
      </TurnTimeline>
    </div>
  );
}

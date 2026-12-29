import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  setTimelineOpen,
  type TimelineAnchorState,
  TurnTimeline,
  TurnTimelineNode,
  useDrawnOnceOpened,
  useTimelineOpen,
} from "@/components/chat/turn-timeline";
import { ActivityJumpButton } from "@/components/computer/activity-jump-button";
import { useExternalConnection } from "@/hooks";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  type LiveReasoningSegment,
  useLiveReasoningGroup,
  useLiveToolCallArgsMap,
} from "@/lib/chat/session-client";
import { useShowThinking } from "@/lib/chat/thinking-visibility";
import { setWorkUi, workUi } from "@/lib/chat/ui-memory";
import {
  currentWorkStep,
  isWorkCall,
  summarizeDoneWork,
  summarizeWork,
  type WorkCall,
  type WorkNote,
  workCallState,
  workTimeline,
} from "@/lib/chat/work-steps";
import { useT } from "@/lib/i18n";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";

/** 干活卡把当前这一步广播出去，右栏正在搭建的面板写「正在搜索「…」」（DESIGN.md §77.1）。 */
export const WORK_STEP_EVENT = "chisabot-work-step";
export type WorkStepDetail = { name: string; label: string } | null;
let lastStep: WorkStepDetail = null;
/** 最近广播的一步（卡片晚于广播挂上时先用它）。 */
export function lastWorkStep(): WorkStepDetail {
  return lastStep;
}
function announceStep(detail: WorkStepDetail) {
  lastStep = detail;
  window.dispatchEvent(
    new CustomEvent<WorkStepDetail>(WORK_STEP_EVENT, { detail }),
  );
}

/**
 * 统一过程时间线根节点（`WorkRow` → `TurnTimeline`，内嵌于 AI 回合气泡顶部）：
 * - 受全局偏好 `showThinking`（默认 `false`）门控：
 *   - `showThinking === false`：纯思考回合返回 `null`（零过程头、零「思考中/已思考」字样）；
 *     有真实工具调用时仅展示克制工具步骤摘要与时间线，不展示思考正文框；
 *   - `showThinking === true`：在气泡内顶部展示「思考中 / 已思考 N 秒」与原地可展开的 `inset` 思考正文。
 * - Trigger 恒定 `height: 30px`，流式→完成 0px 跳动，耗时在回合结束瞬间冻结。
 */
const startedAt = new Map<string, number>();
const finishedAt = new Map<string, number>();
/** 这一页亲眼看着停下来的那几轮（`markTurnRunEnded`）：同一轮再开始跑时重新计时。 */
const endedRuns = new Set<string>();

function remember(map: Map<string, number>, key: string, value: number) {
  if (map.has(key)) return;
  map.set(key, value);
  if (map.size > 50) map.delete(map.keys().next().value as string);
}

/**
 * 这一轮从什么时候开始（按 `turnKey` 记在模块里）。
 * 换成干活卡、切到别的频道再回来、卡片重挂，秒数都接着算，不归零。
 */
export function turnStartedAt(turnKey: string, now = Date.now()): number {
  if (endedRuns.has(turnKey)) restartTurnClock(turnKey);
  remember(startedAt, turnKey, now);
  return startedAt.get(turnKey) ?? now;
}

function restartTurnClock(turnKey: string) {
  endedRuns.delete(turnKey);
  startedAt.delete(turnKey);
  finishedAt.delete(turnKey);
  const ui = workUi(turnKey);
  if (ui?.seconds !== undefined || ui?.open) {
    setWorkUi(turnKey, { seconds: undefined, open: false });
  }
  setTimelineOpen(turnKey, false);
}

/** 这一轮这一次跑停下来了，立即冻结结束时刻并做封口标记，下次 `turnStartedAt` 再重新计时。 */
export function markTurnRunEnded(turnKey: string, now = Date.now()): void {
  const start = startedAt.get(turnKey);
  if (start === undefined) return;
  remember(finishedAt, turnKey, Math.max(start, now));
  endedRuns.add(turnKey);
  if (endedRuns.size > 50) {
    endedRuns.delete(endedRuns.values().next().value as string);
  }
}

/** 键盘焦点曾停在被收起的行内时，将焦点迁移到邻近可见消息行，避免焦点落到 body。 */
function moveFocusOffFolded(root: HTMLElement) {
  const folded = root.closest<HTMLElement>("[inert], [aria-hidden='true']");
  if (!folded) return;
  const row = folded.closest<HTMLElement>("[data-message-id]") ?? folded;
  const usable = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement &&
    el.hasAttribute("data-message-id") &&
    !el.hasAttribute("inert") &&
    el.getAttribute("aria-hidden") !== "true" &&
    (el.textContent ?? "").trim().length > 0;
  let target: Element | null = row.nextElementSibling;
  while (target && !usable(target)) target = target.nextElementSibling;
  if (!target) {
    target = row.previousElementSibling;
    while (target && !usable(target)) target = target.previousElementSibling;
  }
  if (!usable(target)) return;
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

/** 这一轮干了多少秒；从历史打开不知道时返回 null。 */
export function workSeconds(turnKey: string, now = Date.now()): number | null {
  const start = startedAt.get(turnKey);
  if (start === undefined) return null;
  remember(finishedAt, turnKey, Math.max(start, now));
  const seconds = Math.round(((finishedAt.get(turnKey) ?? now) - start) / 1000);
  return seconds >= 1 ? seconds : null;
}

/** 从最新非空推理行提炼单行摘要，供运行中折叠态轻量预览。 */
function reasoningPreviewLine(reasoning: string): string {
  const lines = reasoning.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = (lines[i] ?? "")
      .replace(/^\s*(?:#{1,6}|[-*+>]+|\d+[.)、])\s*/g, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length >= 2) {
      return cleaned.length > 48 ? `${cleaned.slice(0, 48)}…` : cleaned;
    }
  }
  return "";
}

function stepAnchorState(
  kind: string,
  state: string | undefined,
): TimelineAnchorState {
  if (kind === "note") return "neutral";
  if (state === "running") return "running";
  if (state === "failed" || state === "refused") return "failed";
  return "done";
}

/**
 * 纯函数判定：当前回合过程区是否会产生可见 DOM（供统一气泡外层精确决定是否挂载内嵌过程槽）。
 */
export function hasVisibleWorkRow({
  calls,
  live,
  reasoning,
  showThinking,
  statusLabel,
  awaitingApproval = false,
}: {
  calls: readonly WorkCall[];
  live: boolean;
  reasoning?: string | undefined;
  showThinking: boolean;
  statusLabel?: string | undefined;
  awaitingApproval?: boolean;
}): boolean {
  const visibleReasoning = showThinking && (reasoning?.trim().length ?? 0) > 0;
  const workCount = calls.filter((call) => isWorkCall(call.name)).length;
  if (awaitingApproval && !live) {
    return visibleReasoning || workCount > 0;
  }
  if (live) {
    if (statusLabel) return visibleReasoning || workCount > 0;
    if (workCount > 0) return true;
    return visibleReasoning;
  }
  if (workCount > 0) {
    if (showThinking) return true;
    const done = summarizeDoneWork(calls);
    if (!done) return false;
    if (done.generic && !done.failed && !done.stopped) return false;
    return true;
  }
  return visibleReasoning;
}

type WorkRowProps = {
  calls: readonly WorkCall[];
  turnKey: string;
  live: boolean;
  /** Transport recovery replaces the current action text in the same trigger line. */
  statusLabel?: string | undefined;
  /** 有形象头像时保留签名兼容。 */
  agentId?: string;
  /** 这一轮做完了却没有看得见的回答：done 态在窄屏下保留失败步数提示。 */
  unanswered?: boolean;
  /** 是否内嵌于统一 AI 气泡顶部（去外距、启用气泡内嵌视觉分隔）。 */
  embedded?: boolean;
  /** 当前等待用户确认/审批（静态琥珀点，不旋转不计时）。 */
  awaitingApproval?: boolean;
  /** 是否展示思考过程与耗时；未传时读取全局 `useShowThinking()`（默认 `false`）。 */
  showThinking?: boolean | undefined;
  /** 收进时间线的过程话（§90）。 */
  notes?: readonly WorkNote[];
  /** 同回合聚合后的真实思考正文。 */
  reasoning?: string | undefined;
  /** 同回合推理消息片段（用于叶子订阅实时推理流，不触发整棵 transcript 重渲）。 */
  reasoningSegments?: readonly LiveReasoningSegment[] | undefined;
  /** 这一轮开始的时刻。 */
  since?: number;
  /** 可选外部受控展开态。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

function sameCalls(a: readonly WorkCall[], b: readonly WorkCall[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ca = a[i];
    const cb = b[i];
    if (
      ca?.id !== cb?.id ||
      ca?.name !== cb?.name ||
      ca?.arguments !== cb?.arguments ||
      ca?.done !== cb?.done ||
      ca?.failed !== cb?.failed ||
      ca?.stopped !== cb?.stopped
    ) {
      return false;
    }
  }
  return true;
}

function sameNotes(
  a: readonly WorkNote[] | undefined,
  b: readonly WorkNote[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.at !== b[i]?.at || a[i]?.text !== b[i]?.text) return false;
  }
  return true;
}

function sameReasoningSegments(
  a: readonly LiveReasoningSegment[] | undefined,
  b: readonly LiveReasoningSegment[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id || a[i]?.text !== b[i]?.text) return false;
  }
  return true;
}

function sameWorkRowProps(prev: WorkRowProps, next: WorkRowProps): boolean {
  return (
    prev.turnKey === next.turnKey &&
    prev.live === next.live &&
    prev.statusLabel === next.statusLabel &&
    prev.agentId === next.agentId &&
    prev.unanswered === next.unanswered &&
    prev.embedded === next.embedded &&
    prev.awaitingApproval === next.awaitingApproval &&
    prev.showThinking === next.showThinking &&
    prev.reasoning === next.reasoning &&
    prev.since === next.since &&
    prev.open === next.open &&
    prev.onOpenChange === next.onOpenChange &&
    sameCalls(prev.calls, next.calls) &&
    sameNotes(prev.notes, next.notes) &&
    sameReasoningSegments(prev.reasoningSegments, next.reasoningSegments)
  );
}

export const WorkRow = memo(function WorkRow({
  calls,
  turnKey,
  live,
  statusLabel,
  agentId: _agentId,
  notes,
  reasoning,
  reasoningSegments,
  since,
  unanswered = false,
  embedded = false,
  awaitingApproval = false,
  showThinking: showThinkingProp,
  open: controlledOpen,
  onOpenChange,
}: WorkRowProps) {
  const t = useT();
  const scope = useConversationScope();
  const threadId = scope?.threadId;
  const storedShowThinking = useShowThinking();
  const showThinking = showThinkingProp ?? storedShowThinking;
  const [storedOpen] = useTimelineOpen(turnKey);
  const isOpen = controlledOpen ?? storedOpen;
  const bodyDrawn = useDrawnOnceOpened(isOpen, turnKey);
  const liveReasoning = useLiveReasoningGroup(
    showThinking ? threadId : undefined,
    showThinking ? reasoningSegments : undefined,
    reasoning,
  );
  const activeToolCallIds = useMemo(() => {
    if (!live || !threadId) return undefined;
    const ids: string[] = [];
    for (const call of calls) {
      if (!call.done && call.id) ids.push(call.id);
    }
    return ids.length > 0 ? ids : undefined;
  }, [calls, live, threadId]);
  const liveToolArgsMap = useLiveToolCallArgsMap(
    live ? threadId : undefined,
    activeToolCallIds,
  );
  const effectiveCalls = useMemo(() => {
    if (liveToolArgsMap.size === 0) return calls;
    let changed = false;
    const mapped = calls.map((call) => {
      if (!call.id) return call;
      const liveArgs = liveToolArgsMap.get(call.id);
      if (liveArgs === undefined || liveArgs === call.arguments) return call;
      changed = true;
      return { ...call, arguments: liveArgs };
    });
    return changed ? mapped : calls;
  }, [calls, liveToolArgsMap]);
  // Call unconditionally before `if (text === null) return null`; keep body mounted once opened for the 180ms collapse transition.
  const steps = useMemo(
    () => (bodyDrawn ? workTimeline(effectiveCalls, notes, live) : null),
    [bodyDrawn, effectiveCalls, notes, live],
  );

  if (live) turnStartedAt(turnKey, since ?? Date.now());
  const now = useNow(live);
  const wasLive = useRef(live);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const hadFocus = useRef(false);

  useLayoutEffect(() => {
    if (wasLive.current && !live) {
      markTurnRunEnded(turnKey);
      const root = rootRef.current;
      if (root && (hadFocus.current || root.contains(document.activeElement))) {
        moveFocusOffFolded(root);
      }
    }
    wasLive.current = live;
  }, [live, turnKey]);

  const [doneSeconds, setDoneSeconds] = useState<number | null>(() =>
    live ? null : (workSeconds(turnKey) ?? workUi(turnKey)?.seconds ?? null),
  );
  useExternalConnection(live ? null : `done:${turnKey}`, () => {
    const seconds = workSeconds(turnKey);
    if (seconds !== null) setWorkUi(turnKey, { seconds });
    setDoneSeconds(seconds ?? workUi(turnKey)?.seconds ?? null);
  });

  const step = live ? currentWorkStep(effectiveCalls) : null;
  const stepKey = step ? `${step.name}\n${step.label}` : "";
  useExternalConnection(live ? `step:${stepKey}` : null, () => {
    announceStep(step);
  });
  useExternalConnection(live, () => () => announceStep(null));

  const cleanReasoning = showThinking ? liveReasoning.trim() : "";
  const hasReasoning = cleanReasoning.length > 0;
  const workCount = effectiveCalls.filter((call) =>
    isWorkCall(call.name),
  ).length;
  const hasRunningCall =
    live &&
    effectiveCalls.some(
      (call) =>
        isWorkCall(call.name) && workCallState(call, true) === "running",
    );
  const summary = live && workCount > 0 ? summarizeWork(effectiveCalls) : null;
  const done =
    !live && workCount > 0 ? summarizeDoneWork(effectiveCalls) : null;
  const genericDone = Boolean(
    done && (done.generic || /^(做了 |Took )/.test(done.label)),
  );

  const isWaitingApproval = awaitingApproval && !live;
  const text = isWaitingApproval
    ? hasReasoning || workCount > 0
      ? t("work.waitingApproval")
      : null
    : live
      ? statusLabel && (hasReasoning || workCount > 0)
        ? statusLabel
        : hasRunningCall && summary
          ? summary.current
          : hasReasoning
            ? t("work.thinking")
            : summary
              ? summary.current
              : null
      : done && hasReasoning
        ? done.generic && !done.failed && !done.stopped
          ? t("work.thoughtDoneSteps", { count: workCount })
          : t("work.thoughtWith", { label: done.label })
        : done
          ? !showThinking && genericDone
            ? done.failed || done.stopped
              ? t("work.partialDone")
              : null
            : done.label
          : hasReasoning
            ? t("work.thought")
            : null;

  if (text === null) return null;

  const started = startedAt.get(turnKey) ?? now;
  const seconds = isWaitingApproval
    ? null
    : live
      ? Math.max(0, Math.floor((now - started) / 1000))
      : doneSeconds;
  const metaFailed =
    !live && done?.failed && !done.label.includes("步失败") ? done.failed : 0;
  const failedText = metaFailed
    ? t("work.failedSuffix", { count: metaFailed })
    : "";
  const toggleWord =
    hasReasoning && workCount === 0
      ? t("work.thinkingProcess")
      : t("work.steps");
  // 默认（未开启显示思考过程）不向用户展示耗时与步数，避免把内部过程指标铺在主聊天流里。
  const showSeconds = seconds !== null && seconds >= 1 && showThinking;
  const metaText = showThinking
    ? [
        metaFailed ? t("work.done.failed", { count: metaFailed }) : "",
        showSeconds ? t("work.seconds", { count: seconds }) : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const liveReasoningPreview =
    showThinking &&
    live &&
    !statusLabel &&
    text === t("work.thinking") &&
    hasReasoning
      ? reasoningPreviewLine(cleanReasoning)
      : "";

  return (
    <div
      className={cn("chat-work", embedded && "is-embedded")}
      data-embedded={embedded ? "true" : undefined}
      data-state={isWaitingApproval ? "waiting" : live ? "live" : "done"}
      ref={rootRef}
    >
      <TurnTimeline
        ariaLabel={t("work.toggleAria", {
          text,
          failed: failedText,
          word: toggleWord,
        })}
        bodyClassName="chat-work-steps max-h-80 overflow-y-auto"
        bodyTestId="chat-work-steps"
        className={embedded ? "is-embedded" : undefined}
        meta={metaText || undefined}
        onOpenChange={onOpenChange}
        onTriggerBlur={() => {
          hadFocus.current = false;
        }}
        onTriggerFocus={() => {
          hadFocus.current = true;
        }}
        open={controlledOpen}
        preview={liveReasoningPreview || undefined}
        streaming={live}
        summary={text}
        testId="work-turn-timeline"
        tone={
          isWaitingApproval
            ? "warn"
            : !live && done?.failed
              ? "failed"
              : "default"
        }
        triggerClassName={
          live ? "chat-work-card" : "chat-work-card chat-work-done"
        }
        triggerTestId={live ? "chat-work-card" : "chat-work-done"}
        turnKey={turnKey}
        unanswered={unanswered}
      >
        {steps !== null ? (
          <>
            {hasReasoning ? (
              <TurnTimelineNode
                state={live && !hasRunningCall ? "running" : "done"}
                title={live ? t("work.thinking") : t("work.thinkingProcess")}
              >
                <div
                  className="tl-thought-box chat-work-reasoning"
                  data-surface="inset"
                  data-testid="chat-work-reasoning"
                >
                  {cleanReasoning}
                </div>
              </TurnTimelineNode>
            ) : null}
            {steps.length > 0 || !hasReasoning ? (
              <ol className="tl-steps-list chat-work-steps-list">
                {steps.length === 0 ? (
                  <li>
                    <TurnTimelineNode
                      state="running"
                      title={t("work.preparing")}
                    />
                  </li>
                ) : (
                  steps.map((item, index) => (
                    <li
                      className={
                        item.kind === "note"
                          ? "chat-work-note"
                          : item.state === "running"
                            ? "is-current"
                            : undefined
                      }
                      data-kind={item.kind}
                      data-state={item.state}
                      // biome-ignore lint/suspicious/noArrayIndexKey: 静态列表：只追加、不重排、没有稳定 id
                      key={`${index}:${item.text}`}
                    >
                      <TurnTimelineNode
                        state={stepAnchorState(item.kind, item.state)}
                        title={
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 break-words">
                              {item.text}
                            </span>
                            <ActivityJumpButton
                              name={item.call?.name}
                              toolCallId={item.call?.id}
                            />
                          </span>
                        }
                      />
                    </li>
                  ))
                )}
              </ol>
            ) : null}
          </>
        ) : null}
      </TurnTimeline>
    </div>
  );
}, sameWorkRowProps);

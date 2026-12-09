import { useLayoutEffect, useRef, useState } from "react";
import {
  setTimelineOpen,
  type TimelineAnchorState,
  TurnTimeline,
  TurnTimelineNode,
} from "@/components/chat/turn-timeline";
import { ActivityJumpButton } from "@/components/computer/activity-jump-button";
import { useExternalConnection } from "@/hooks";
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
import { useNow } from "@/lib/use-now";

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
 * 唯一过程引擎根节点（`WorkRow` → `TurnTimeline`）：
 * - Trigger 恒定 `height: 30px`，彻底修复 done 态 40px vs live 态 38px 跳动；
 * - 已完成回合默认收起为 `30px` 单行摘要（首屏直达 AI 正文），运行中带柔和文字微光；
 * - 展开态走 `1.5px` 左竖轨 + 精确轴线锚点 + 模块级展开态持久化（防流式重渲染合拢）；
 * - 支持外部受控 `open` / `onOpenChange`，供页脚「过程」按钮双向联动。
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
  const seconds = Math.round(
    ((finishedAt.get(turnKey) ?? now) - start) / 1000,
  );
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

export function WorkRow({
  calls,
  turnKey,
  live,
  statusLabel,
  agentId: _agentId,
  notes,
  reasoning,
  since,
  unanswered = false,
  open: controlledOpen,
  onOpenChange,
}: {
  calls: readonly WorkCall[];
  turnKey: string;
  live: boolean;
  /** Transport recovery replaces the current action text in the same trigger line. */
  statusLabel?: string | undefined;
  /** 有形象头像时保留签名兼容。 */
  agentId?: string;
  /** 这一轮做完了却没有看得见的回答：done 态在窄屏下保留失败步数提示。 */
  unanswered?: boolean;
  /** 收进时间线的过程话（§90）。 */
  notes?: readonly WorkNote[];
  /** 同回合聚合后的真实思考正文。 */
  reasoning?: string | undefined;
  /** 这一轮开始的时刻。 */
  since?: number;
  /** 可选外部受控展开态（供页脚「过程」按钮双向联动）。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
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

  const step = live ? currentWorkStep(calls) : null;
  const stepKey = step ? `${step.name}\n${step.label}` : "";
  useExternalConnection(live ? `step:${stepKey}` : null, () => {
    announceStep(step);
  });
  useExternalConnection(live, () => () => announceStep(null));

  const cleanReasoning = reasoning?.trim() ?? "";
  const hasReasoning = cleanReasoning.length > 0;
  const workCount = calls.filter((call) => isWorkCall(call.name)).length;
  const hasRunningCall =
    live &&
    calls.some(
      (call) =>
        isWorkCall(call.name) && workCallState(call, true) === "running",
    );
  const summary = live ? summarizeWork(calls) : null;
  const done = live ? null : summarizeDoneWork(calls);
  const text = live
    ? statusLabel
      ? statusLabel
      : hasRunningCall && summary
        ? summary.current
        : hasReasoning
          ? "正在思考"
          : summary
            ? summary.current
            : null
    : done && hasReasoning
      ? done.generic && !done.failed && !done.stopped
        ? `已思考并完成 ${workCount} 步`
        : `已思考 · ${done.label}`
      : done
        ? done.label
        : hasReasoning
          ? "已思考"
          : null;

  if (text === null) return null;

  const started = startedAt.get(turnKey) ?? now;
  const seconds = live
    ? Math.max(0, Math.floor((now - started) / 1000))
    : doneSeconds;
  const metaFailed =
    !live && done?.failed && !done.label.includes("步失败") ? done.failed : 0;
  const failedText = metaFailed ? `，${metaFailed} 步失败` : "";
  const toggleWord = hasReasoning && workCount === 0 ? "思考过程" : "步骤";
  const metaText = [
    metaFailed ? `${metaFailed} 步失败` : "",
    seconds !== null && seconds >= 1 ? `${seconds} 秒` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const liveReasoningPreview =
    live && !statusLabel && text === "正在思考" && hasReasoning
      ? reasoningPreviewLine(cleanReasoning)
      : "";

  const steps = workTimeline(calls, notes, live);

  return (
    <div
      className="chat-work"
      data-state={live ? "live" : "done"}
      ref={rootRef}
    >
      <TurnTimeline
        ariaLabel={`${text}${failedText}，切换${toggleWord}`}
        bodyClassName="chat-work-steps max-h-80 overflow-y-auto"
        bodyTestId="chat-work-steps"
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
        tone={!live && done?.failed ? "failed" : "default"}
        triggerClassName={
          live ? "chat-work-card" : "chat-work-card chat-work-done"
        }
        triggerTestId={live ? "chat-work-card" : "chat-work-done"}
        turnKey={turnKey}
        unanswered={unanswered}
      >
        {hasReasoning ? (
          <TurnTimelineNode
            state={live && !hasRunningCall ? "running" : "done"}
            title={live ? "思考中" : "思考过程"}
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
                <TurnTimelineNode state="running" title="正在准备" />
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
                        <span className="min-w-0 break-words">{item.text}</span>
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
      </TurnTimeline>
    </div>
  );
}

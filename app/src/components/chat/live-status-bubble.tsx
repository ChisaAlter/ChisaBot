import { useEffect, useMemo, useRef, useState } from "react";
import { getLocale, t, useT } from "@/lib/i18n";
import { describeWorkerStep } from "../../../../shared/work-step";
import { cn } from "../../lib/utils";
import { Bubble, BubbleContent } from "../ui/bubble";
import { LiveRegion } from "../ui/live-announcer";

export const LIVE_STATUS_MIN_DWELL_MS = 800;
export const DEFAULT_LIVE_STATUS_LABEL = "正在看你的问题";

export type LiveToolStep = {
  name: string;
  args?: Record<string, unknown>;
};

export interface LiveStatusBubbleProps {
  /** 是否处于等待首字或工具执行中的激活态。 */
  active: boolean;
  /** 优先显示的中文状态文案（如「正在看你的问题」「正在恢复连接」「正在整理回复」）。 */
  label?: string | null;
  /** 可选工具步信息：经 `describeWorkerStep` 转为人话并屏蔽原始工具名。 */
  toolStep?: LiveToolStep | null;
  /** 当前累计工具步数；大于 0 时在跳动圆点后显示「第 N 步」。 */
  stepCount?: number;
  /** 群聊外层已有气泡时传 `"embedded"` 避免双层套娃气泡。 */
  surfaceMode?: "bubble" | "embedded";
  /** 最短驻留时间（毫秒），默认 800ms 防闪烁。 */
  minDwellMs?: number;
  /** 若外层已有实时正文气泡接管，可在需要时立即退场；默认 false 以保障最短驻留。 */
  handoffImmediate?: boolean;
  /** 供单测注入可控时钟。 */
  now?: () => number;
  /** 当组件彻底退场后触发（包含最短驻留计时结束）。 */
  onExited?: () => void;
  testId?: string;
  className?: string;
}

/**
 * 将状态文本归一化为纯人话且不带多余结尾省略号：
 * - 优先通过 `describeWorkerStep` 映射工具调用
 * - 屏蔽兜底「正在使用 <raw_tool>」，改写为「正在处理」
 * - 剔除末尾 `…` / `...`，让三个跳动圆点紧跟正文右侧而不重复
 */
export function formatLiveStatusLabel(
  rawLabel?: string | null,
  toolStep?: LiveToolStep | null,
): string {
  const fallback = t("live.default");
  let candidate = "";
  if (toolStep) {
    const described =
      describeWorkerStep(toolStep.name, toolStep.args ?? {}, getLocale()) ?? "";
    candidate =
      described.startsWith(t("live.usingPrefix")) ||
      described.startsWith("正在使用 ")
        ? t("live.processing")
        : described || t("live.processing");
  }

  if (!candidate && rawLabel) {
    const trimmed = rawLabel.trim();
    if (trimmed === "思考中" || trimmed === "Thinking") {
      candidate = fallback;
    } else if (
      trimmed.startsWith("正在使用 ") ||
      trimmed.startsWith("Using ")
    ) {
      candidate = t("live.processing");
    } else {
      candidate = trimmed;
    }
  }

  const normalized = (candidate || fallback).replace(/[.…\s]+$/u, "").trim();
  return normalized || fallback;
}

/**
 * 最短驻留控制器：进入激活态后至少保持 `minDwellMs` 可见，防止快进快出造成状态气泡闪烁。
 */
export function useMinimumDwell(
  active: boolean,
  minDwellMs = LIVE_STATUS_MIN_DWELL_MS,
  now: () => number = () => Date.now(),
  immediateRelease = false,
): boolean {
  const [visible, setVisible] = useState(active);
  const shownAtRef = useRef<number | null>(active ? now() : null);

  useEffect(() => {
    if (active) {
      if (shownAtRef.current === null) {
        shownAtRef.current = now();
      }
      setVisible(true);
      return;
    }

    if (immediateRelease || minDwellMs <= 0 || shownAtRef.current === null) {
      shownAtRef.current = null;
      setVisible(false);
      return;
    }

    const elapsed = Math.max(0, now() - shownAtRef.current);
    const remaining = minDwellMs - elapsed;
    if (remaining <= 0) {
      shownAtRef.current = null;
      setVisible(false);
      return;
    }

    const timer = window.setTimeout(() => {
      shownAtRef.current = null;
      setVisible(false);
    }, remaining);

    return () => {
      window.clearTimeout(timer);
    };
  }, [active, immediateRelease, minDwellMs, now]);

  return visible;
}

export function LiveStatusBubble({
  active,
  label,
  toolStep,
  stepCount,
  surfaceMode = "bubble",
  minDwellMs = LIVE_STATUS_MIN_DWELL_MS,
  handoffImmediate = false,
  now,
  onExited,
  testId = "live-status-bubble",
  className,
}: LiveStatusBubbleProps) {
  useT();
  const visible = useMinimumDwell(active, minDwellMs, now, handoffImmediate);
  const wasVisibleRef = useRef(visible);
  const lastTextRef = useRef<{ label: string; stepCount?: number }>({
    label: formatLiveStatusLabel(label, toolStep),
    stepCount,
  });

  const resolvedLabel = useMemo(
    () => formatLiveStatusLabel(label, toolStep),
    [label, toolStep],
  );

  if (active) {
    lastTextRef.current = { label: resolvedLabel, stepCount };
  }

  useEffect(() => {
    if (wasVisibleRef.current && !visible) {
      onExited?.();
    }
    wasVisibleRef.current = visible;
  }, [onExited, visible]);

  const displayLabel = active ? resolvedLabel : lastTextRef.current.label;
  const displayStepCount = active ? stepCount : lastTextRef.current.stepCount;
  const hasStepCount =
    typeof displayStepCount === "number" && displayStepCount > 0;
  const announcement = visible
    ? hasStepCount
      ? t("live.stepAnnouncement", {
          label: displayLabel,
          step: displayStepCount,
        })
      : displayLabel
    : "";
  const isEmbedded = surfaceMode === "embedded";

  return (
    <>
      <LiveRegion atomic politeness="polite">
        {announcement}
      </LiveRegion>
      {visible ? (
        <Bubble
          align="start"
          bubbleTier={isEmbedded ? "embedded" : "short"}
          className={cn("chat-live-status", className)}
          data-live-status={active ? "active" : "dwelling"}
          data-testid={testId}
          surface={isEmbedded ? "bare" : "bubble"}
          variant={isEmbedded ? "ghost" : "assistant"}
        >
          <BubbleContent
            bubbleTier={isEmbedded ? "embedded" : "short"}
            className="live-status-content"
            surface={isEmbedded ? "bare" : "bubble"}
          >
            <div className="live-status-row">
              <span className="live-status-label" data-slot="live-status-label">
                {displayLabel}
              </span>
              <span
                aria-hidden="true"
                className="live-status-dots"
                data-slot="live-status-dots"
              >
                <span className="live-status-dot" />
                <span className="live-status-dot" />
                <span className="live-status-dot" />
              </span>
              {hasStepCount ? (
                <span className="live-status-step" data-slot="live-status-step">
                  {t("live.step", { step: displayStepCount })}
                </span>
              ) : null}
            </div>
          </BubbleContent>
        </Bubble>
      ) : null}
    </>
  );
}

import { IconRefresh } from "@tabler/icons-react";
import { useState } from "react";
import { useTimeout } from "@/hooks";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  useLiveMessageText,
  useLiveStreamActivity,
} from "@/lib/chat/session-client";
import { useNow } from "@/lib/use-now";
import "./status-capsule.css";

/**
 * 等待时的单行状态条（与 `TurnTimeline` 恒定 `30px` 摘要行严格等高，零跳动过渡）：
 * 还没开始干活/思考轨迹时画在对话末尾（「思考中」），进入思考或干活后由回合顶部唯一
 * 过程引擎（`TurnTimeline` / `WorkRow`）无缝接力；等待人工审批时切为静态非旋转「等待你确认」提示。
 */
export function CapsuleSpinner() {
  return (
    <span aria-hidden="true" className="rs-spinner" data-testid="rs-spinner" />
  );
}

/** 秒数：不到 1 秒不写（刚出现那一下不闪「0 秒」）。 */
export function capsuleSeconds(since: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return seconds >= 1 ? `${seconds} 秒` : "";
}

export function StatusCapsule({
  label,
  since,
  testId = "status-capsule",
  variant,
  leaving = false,
}: {
  label: string;
  /** 从什么时候算起（这一轮开始的时刻）。 */
  since: number;
  testId?: string;
  /**
   * `pause`：说了一句之后的停顿（与 `TurnTimeline` 同高 30px，避免状态槽微跳）。
   * `waiting`：等待用户确认/审批（静态非旋转，不计时，不假装 AI 在思考）。
   */
  variant?: "pause" | "waiting";
  /** 退场淡出态（固定 30px 槽内 150ms 淡出，aria-hidden 且不占 testId）。 */
  leaving?: boolean;
}) {
  const isWaiting = variant === "waiting";
  const now = useNow(!leaving && !isWaiting);
  const time = isWaiting ? "" : capsuleSeconds(since, Math.max(now, since));
  return (
    <div
      aria-hidden={leaving || undefined}
      className="rs-capsule"
      data-leaving={leaving ? "true" : undefined}
      data-state={isWaiting ? "waiting" : "live"}
      data-surface="inset"
      data-testid={leaving ? undefined : testId}
      data-variant={variant}
    >
      {isWaiting ? (
        <span
          aria-hidden="true"
          className="rs-waiting-dot"
          data-testid="rs-waiting-dot"
        />
      ) : (
        <CapsuleSpinner />
      )}
      <span className="rs-capsule-label">{label}</span>
      <span aria-hidden="true" className="rs-capsule-time">
        {time}
      </span>
    </div>
  );
}

/**
 * 机器人说了一句、还没有下文：停 0.9 秒才出状态条，同时订阅流式增量避免吐字期误报。
 */
export function PausedCapsule({
  watch,
  since,
  label = "思考中",
  threadId,
  messageId,
}: {
  watch: string;
  since: number;
  label?: string | undefined;
  threadId?: string | undefined;
  messageId?: string | undefined;
}) {
  const scope = useConversationScope();
  const resolvedThreadId = threadId ?? scope?.threadId;
  const streamActivity = useLiveStreamActivity(resolvedThreadId);
  const liveMessage = useLiveMessageText(resolvedThreadId, messageId, watch);
  const activityWatch = `${liveMessage.text}\0${streamActivity.lastActivityAt}`;
  const [shown, setShown] = useState(false);
  const [prevWatch, setPrevWatch] = useState(activityWatch);
  if (activityWatch !== prevWatch) {
    setPrevWatch(activityWatch);
    setShown(false);
  }
  useTimeout(() => setShown(true), shown ? null : 900, activityWatch);
  if (!shown) return null;
  return (
    <StatusCapsule
      label={label}
      since={since}
      testId="transcript-pause-capsule"
      variant="pause"
    />
  );
}

/** 一轮结束了、却没有一个看得见的回答：一行轻说明 + 重试入口。 */
export function NoAnswerRow({
  explained = false,
  onRetry,
  stopped = false,
}: {
  explained?: boolean;
  onRetry?: (() => void) | undefined;
  stopped?: boolean;
}) {
  return (
    <div className="rs-noanswer" data-testid="turn-no-answer">
      <span className="rs-noanswer-text">
        {stopped
          ? explained
            ? "◼ 已停止"
            : "◼ 已停止，这一轮没有回答"
          : "这一轮没有回答"}
      </span>
      {onRetry ? (
        <button className="chat-error-retry" onClick={onRetry} type="button">
          <IconRefresh aria-hidden="true" className="size-3.5" />
          {"重试"}
        </button>
      ) : null}
    </div>
  );
}

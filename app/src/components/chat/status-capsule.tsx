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
 * 等待时的一行状态胶囊（回复显示①，2026-10-29，参考 Hark）：转圈 + 当前动作 + 已用秒数。
 *
 * 一轮里同一时刻只画一个：还没开始干活/思考轨迹时画在对话末尾（「思考中」），进入思考或干活后由回合顶部唯一
 * 过程区（WorkRow）承接；等待人工审批时切为静态非旋转「等待你确认」提示。
 *
 * - 玻璃质感与聊天气泡统一由 styles.css 按三档材质下发，减少透明度 / 性能模式下由 perf-noblur 换不透明底色。
 * - 动画只有 transform（转圈、进场上移）和 opacity（进场淡入）；减少动态效果时都不动。
 * - 读屏：胶囊自己不带 role=status——对话末尾有一个一直挂着的 role=status（chat-transcript.tsx 的
 *   `transcript-live-status`）。秒数 aria-hidden，不会每秒播一次。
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
   * `pause`：说了一句之后的停顿（与默认胶囊同高 38px，避免状态槽微跳）。
   * `waiting`：等待用户确认/审批（静态非旋转，不计时，不假装 AI 在思考）。
   */
  variant?: "pause" | "waiting";
  /** 退场淡出态（固定 38px 槽内 150ms 淡出，aria-hidden 且不占 testId）。 */
  leaving?: boolean;
}) {
  const isWaiting = variant === "waiting";
  const now = useNow(!leaving && !isWaiting);
  const time = isWaiting ? "" : capsuleSeconds(since, Math.max(now, since));
  return (
    <div
      aria-hidden={leaving || undefined}
      className="rs-capsule"
      data-surface="bubble"
      data-leaving={leaving ? "true" : undefined}
      data-state={isWaiting ? "waiting" : "live"}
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
 * 机器人说了一句、还没有下文（DESIGN.md §78.2）：停 0.9 秒才出胶囊——回答写完到这一轮真正结束通常不到 0.9 秒，
 * 不会在答案后面闪一下；同时订阅 `useLiveStreamActivity` 与局部流式文本增量，只要仍在流式吐字且 900ms 内有增量，
 * 绝不弹出假「思考中」。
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
  // useTimeout(..., 900, activityWatch) 已保证自上次文本/流式活动更新起满 900ms；
  // 不再用墙钟 Date.now() 二次门控，避免单调时钟与墙钟 1ms 截断造成 shown=true 且定时器取消的永久死区。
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

/**
 * 一轮结束了、却没有一个看得见的回答（回复显示①，2026-10-29）：工具失败后模型没再写字，或者只回了「---」。
 * 以前这一轮整段收起，画面上是一片空白；干活那一行也收起（§123 胶囊只在干活时出现），剩下这一句和重试。
 * 重试走现有的「重发没有回答的那一条」（`onRetryUnanswered`，和重新生成同一条路）；只有最后一轮带。
 */
export function NoAnswerRow({
  explained = false,
  onRetry,
  stopped = false,
}: {
  /** 服务器已在正文里写了停止说明：这一行只保留停止状态与重试。 */
  explained?: boolean;
  onRetry?: (() => void) | undefined;
  /** 主动停止不是错误；没有回答时仍要说明并留下继续入口。 */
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

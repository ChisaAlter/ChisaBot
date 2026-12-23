import { IconChevronDown, IconCornerDownRight } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  ConfirmResumeRow,
  isConfirmResume,
} from "@/components/chat/confirm-card";
import { LocalAgentResultRow } from "@/components/chat/local-agent-card";
import { ScheduleFiredRow } from "@/components/chat/schedule-row";
import { WorkerResultRow } from "@/components/chat/worker-card";
import { useAsyncAction } from "@/components/ui/async-action";
import { MessageScrollerButton } from "@/components/ui/message-scroller";
import { useExternalConnection } from "@/hooks";
import { approvalInboxOptions } from "@/lib/approvals";
import { objectConnectionKey } from "@/lib/connection-key";
import {
  type StatusOverlayItem,
  useReadMark,
} from "@/lib/conversations/thread-inbox";
import { WORKER_RESULT_MARKER } from "@/lib/conversations/workers";
import { useKeptVisibility } from "@/lib/kept-visible";
import type {
  MidTurnTriageInfo,
  TriageExecutionPhase,
  TriageOverrideAction,
} from "../../../../../shared/interaction-protocol";
import { LOCAL_AGENT_RESULT_MARKER } from "../../../../../shared/local-agents";
import { SCHEDULE_MARKER } from "../../../../../shared/schedules";

/**
 * 服务器放进对话、以 `role: "user"` 出现但不是人说的那几种消息（CB-046 从 `/bot` 搬来）：定时任务到点（§55）、
 * 后台任务交回结果（§38.2）、本地 agent 交回结果（§66）、后来才确认的那一步（§58）。画成一行，不是用户气泡，
 * 不能编辑；但它们各自开启一轮（服务器接着跑），所以收轮次时算一轮的开头。
 */
export function serverRowKind(
  text: string,
): "schedule" | "worker" | "local-agent" | "confirm" | null {
  if (text.startsWith(SCHEDULE_MARKER)) return "schedule";
  if (text.startsWith(LOCAL_AGENT_RESULT_MARKER)) return "local-agent";
  if (text.startsWith(WORKER_RESULT_MARKER)) return "worker";
  if (isConfirmResume(text)) return "confirm";
  return null;
}

export function ServerRow({
  messageId,
  text,
}: {
  messageId: string;
  text: string;
}) {
  const kind = serverRowKind(text);
  if (kind === "schedule")
    return (
      <div className="worker-result-msg" data-testid="schedule-fired-message">
        <ScheduleFiredRow messageId={messageId} text={text} />
      </div>
    );
  if (kind === "local-agent")
    return (
      <div
        className="worker-result-msg"
        data-testid="local-agent-result-message"
      >
        <LocalAgentResultRow messageId={messageId} text={text} />
      </div>
    );
  if (kind === "worker")
    return (
      <div className="worker-result-msg" data-testid="worker-result-message">
        <WorkerResultRow messageId={messageId} text={text} />
      </div>
    );
  return (
    <div className="confirm-resume-msg">
      <ConfirmResumeRow text={text} />
    </div>
  );
}

/**
 * 仅在当前 KeepAlive 页处于可见态时维持审批收件箱 10s 轮询（非重渲订阅 `useKeptVisibility()`），
 * 避免在 `ChatTranscriptImpl` 顶层消费 `KeptVisibleContext` 导致切换频道整树重渲，也不翻转 `enabled` 触发切页重拉。
 */
export function VisibleApprovalPoll({ enabled }: { enabled: boolean }) {
  const keptVisibility = useKeptVisibility();
  const queryClient = useQueryClient();
  useExternalConnection(
    enabled ? `approval-poll:${objectConnectionKey(keptVisibility)}` : false,
    () => {
      let timer: ReturnType<typeof setInterval> | null = null;
      const stop = () => {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      };
      const sync = () => {
        if (!keptVisibility.get()) {
          stop();
          return;
        }
        if (timer === null) {
          timer = setInterval(() => {
            if (
              !keptVisibility.get() ||
              (typeof document !== "undefined" &&
                document.visibilityState === "hidden")
            ) {
              return;
            }
            void queryClient.invalidateQueries({
              queryKey: approvalInboxOptions().queryKey,
            });
          }, 10_000);
        }
      };
      sync();
      const unsubscribe = keptVisibility.subscribe(sync);
      return () => {
        unsubscribe();
        stop();
      };
    },
  );
  return null;
}

/** 回答期间发的这条刚被机器人读到（DESIGN.md §38.1），几秒后淡出。 */
export function ReadMark({ messageId }: { messageId: string }) {
  return useReadMark(messageId) ? (
    <div className="flex justify-end">
      <span className="queued-read-mark" data-testid="queued-read">
        {"已读取"}
      </span>
    </div>
  ) : null;
}

/** 未落库直插用户消息的原位发送状态（替代旧虚线排队槽，贴合于用户气泡正下方）。 */
export type DirectDeliveryState = {
  status: "pending" | "failed" | "paused";
  error?: string;
  retryLabel?: string;
  retryAriaLabel?: string;
  withdrawLabel?: string;
  withdrawAriaLabel?: string;
  onRetry?: () => void;
  onWithdraw?: () => void;
};

/** 直插用户气泡下方原位送达状态提示与重试/撤回操作（零虚线排队槽）。 */
export function DirectDeliveryHint({
  delivery,
}: {
  delivery: DirectDeliveryState;
}) {
  const dotClass =
    delivery.status === "failed"
      ? "triage-dot is-danger"
      : delivery.status === "paused"
        ? "triage-dot is-warn"
        : "triage-dot is-pulsing";
  const label =
    delivery.status === "failed"
      ? delivery.error
        ? `没发出去 · ${delivery.error}`
        : "没发出去"
      : delivery.status === "paused"
        ? "已暂停 · 等待继续发送"
        : "待发出";
  return (
    <div
      className="user-triage-hint self-end"
      data-delivery-status={delivery.status}
      data-testid="direct-delivery-hint"
      role="status"
    >
      <span aria-hidden="true" className={dotClass} />
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
        {label}
      </span>
      {delivery.onRetry ? (
        <button
          aria-label={delivery.retryAriaLabel}
          className="triage-switch-pill shrink-0 whitespace-nowrap"
          onClick={delivery.onRetry}
          type="button"
        >
          {delivery.retryLabel ??
            (delivery.status === "paused" ? "发送这条" : "重试")}
        </button>
      ) : null}
      {delivery.onWithdraw ? (
        <button
          aria-label={delivery.withdrawAriaLabel}
          className="triage-switch-pill shrink-0 whitespace-nowrap"
          onClick={delivery.onWithdraw}
          type="button"
        >
          {delivery.withdrawLabel ?? "撤回"}
        </button>
      ) : null}
    </div>
  );
}

const TRIAGE_DETECTING_DEBOUNCE_MS = 150;

function overridePillLabel(
  override: TriageOverrideAction | undefined,
): string | null {
  switch (override) {
    case "stop_demoted_worker":
      return "停止后台任务";
    case "restore_interrupted_to_background":
      return "改放后台继续";
    case "switch_to_revision":
      return "改为直接打断";
    case "switch_to_parallel":
      return "转为独立后台任务";
    default:
      return null;
  }
}

function defaultTriageLabel(triage: MidTurnTriageInfo): string {
  const title = triage.demotedTaskTitle || triage.taskTitle;
  switch (triage.committedAction) {
    case "queued":
      return "已加入待发队列";
    case "steer_cut":
      return "已打断上一轮，按新要求继续";
    case "safe_boundary_steer":
    case "safe_boundary_revision":
      return "等待当前操作完成后，按新要求继续";
    case "demoted_current_to_background":
      return "原任务已转后台，主对话立即回复";
    case "demote_pending_safe_boundary":
      return "当前步骤完成后原任务转后台，随即回复此消息";
    case "delegated_new_to_background":
    case "delegated_parallel":
      return title
        ? `已派发独立后台任务「${title}」`
        : "已派发独立后台任务并行推进";
    case "status_replied":
      return "已返回当前运行状态";
    case "cancelled":
      return "已停止当前任务";
    case "supplement":
      return "已补充至当前对话";
    default:
      break;
  }
  if (triage.status === "detecting") return "正在判断打断或转后台…";
  if (triage.status === "revision") {
    return triage.safeBoundaryRequired
      ? "等待当前操作完成后，按新要求继续"
      : "已打断上一轮，按新要求继续";
  }
  if (triage.status === "parallel") {
    return title
      ? `已派发后台并行任务「${title}」`
      : "已派发独立后台任务并行推进";
  }
  if (triage.status === "supplement") return "已补充至当前对话";
  return "已停止当前任务";
}

/** 直插用户气泡下方极轻分诊过渡提示与 1 键纠偏轻胶囊（`detecting` 防抖 150ms 避免 Tier-1 零毫秒命中闪烁）。 */
export function UserTriageHint({
  triage,
  onOverride,
  detectingDebounceMs = TRIAGE_DETECTING_DEBOUNCE_MS,
}: {
  triage: MidTurnTriageInfo;
  onOverride?: (
    messageId: string,
    override: TriageOverrideAction,
  ) => Promise<void> | void;
  detectingDebounceMs?: number;
}) {
  const [showDetecting, setShowDetecting] = useState(
    triage.status === "detecting" && detectingDebounceMs <= 0,
  );
  useEffect(() => {
    if (triage.status !== "detecting") {
      setShowDetecting(false);
      return;
    }
    if (detectingDebounceMs <= 0) {
      setShowDetecting(true);
      return;
    }
    setShowDetecting(false);
    const timer = setTimeout(() => setShowDetecting(true), detectingDebounceMs);
    return () => clearTimeout(timer);
  }, [detectingDebounceMs, triage.status]);

  const switchAction = useAsyncAction(
    async (override: TriageOverrideAction) => {
      await onOverride?.(triage.messageId, override);
    },
    { errorToast: (error) => error.message || "切换路由失败，请稍后重试。" },
  );

  if (triage.status === "detecting" && !showDetecting) {
    return null;
  }

  const dotClass =
    triage.status === "detecting" ||
    triage.committedAction === "demote_pending_safe_boundary"
      ? "triage-dot is-pulsing"
      : triage.status === "revision" ||
          triage.committedAction === "steer_cut" ||
          triage.committedAction === "safe_boundary_steer"
        ? "triage-dot is-revision"
        : triage.status === "supplement" ||
            triage.committedAction === "status_replied"
          ? "triage-dot is-done"
          : "triage-dot";
  const label = triage.reason?.trim() || defaultTriageLabel(triage);
  const override =
    (triage.canOverride ?? triage.overrideEligible)
      ? (triage.overrideAction ?? triage.recommendedOverride)
      : undefined;
  const overrideLabel = overridePillLabel(override);
  return (
    <div
      className="user-triage-hint self-end"
      data-committed-action={triage.committedAction}
      data-testid="user-triage-hint"
      data-triage-status={triage.status}
      role="status"
      title={triage.rationaleZh || undefined}
    >
      <span aria-hidden="true" className={dotClass} />
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
        {label}
      </span>
      {override && overrideLabel && onOverride ? (
        <button
          className="triage-switch-pill shrink-0 whitespace-nowrap"
          data-override-action={override}
          data-testid="triage-switch-pill"
          disabled={switchAction.state === "pending"}
          onClick={() => void switchAction.run(override)}
          type="button"
        >
          {switchAction.state === "pending" ? "切换中…" : overrideLabel}
        </button>
      ) : null}
    </div>
  );
}

/** 原回合被下方新消息打断后的冷静标记（绝非红色错误卡），15s 内支持 1 键「改放后台继续」。 */
export function TurnInterruptedMarker({
  canRestore = false,
  onRestoreToBackground,
}: {
  canRestore?: boolean;
  onRestoreToBackground?: () => Promise<void> | void;
}) {
  const restoreAction = useAsyncAction(
    async () => {
      await onRestoreToBackground?.();
    },
    { errorToast: (error) => error.message || "恢复原任务到后台失败。" },
  );
  return (
    <div
      className="turn-interrupted-marker"
      data-testid="turn-interrupted-marker"
      role="status"
    >
      <IconCornerDownRight aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{"已由下方新消息打断"}</span>
      {canRestore && onRestoreToBackground ? (
        <button
          className="triage-switch-pill"
          data-testid="turn-restore-bg-pill"
          disabled={restoreAction.state === "pending"}
          onClick={() => void restoreAction.run()}
          type="button"
        >
          {restoreAction.state === "pending" ? "恢复中…" : "改放后台继续"}
        </button>
      ) : null}
    </div>
  );
}

function phaseLabelZh(
  phase: TriageExecutionPhase,
  msSinceLastEvent: number,
  suspectedStall: boolean,
): string {
  switch (phase) {
    case "model_streaming":
      if (!suspectedStall && msSinceLastEvent >= 15_000) {
        return "模型深度思考中";
      }
      return "正在生成回复";
    case "read_tool":
      return "正在读取信息";
    case "write_tool":
      return "正在执行操作";
    case "waiting_approval":
      return "正在等待审批确认";
    case "frontend_handoff":
      return "正在执行端侧工具";
    case "external_core":
      return "外部引擎运行中";
    default:
      return "正在处理中";
  }
}

function formatSeconds(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  return `${sec}s`;
}

/**
 * 零打扰 status_check（「你卡住了？」）瞬态状态浮层：
 * 不写入正式消息历史、不触发「这一轮没有收到回答」，可随 GET /inbox 刷新恢复，
 * 当检测到疑似卡死（`suspectedStall === true`）时隐藏「转后台」防止生成僵尸子代理，并给出「停止并重试」。
 */
export function StatusCheckOverlayRow({
  overlay,
  onStopCurrentTurn,
  onDemoteCurrentTurn,
  onStopAndRetryStalled,
}: {
  overlay: StatusOverlayItem;
  onStopCurrentTurn?: () => void;
  onDemoteCurrentTurn?: () => Promise<void> | void;
  onStopAndRetryStalled?: () => Promise<void> | void;
}) {
  const { snapshot } = overlay;
  const [retrying, setRetrying] = useState(false);
  const stalled = snapshot.suspectedStall === true;
  const canDemote = !stalled && overlay.canDemote !== false;
  const phaseLabel = phaseLabelZh(
    snapshot.phase,
    snapshot.msSinceLastEvent,
    stalled,
  );
  const activeToolNames = snapshot.activeTools
    .filter((tool) => tool.status !== "done")
    .map((tool) => tool.name);
  const deepThinkingNotice =
    !stalled &&
    snapshot.phase === "model_streaming" &&
    snapshot.msSinceLastEvent >= 15_000;
  const summaryText = stalled
    ? `当前任务响应停滞 · 已无输出 ${formatSeconds(snapshot.msSinceLastEvent)}`
    : deepThinkingNotice
      ? `${phaseLabel} · 已耗时 ${formatSeconds(snapshot.elapsedMs)}，当前未卡死`
      : `${phaseLabel} · 已耗时 ${formatSeconds(snapshot.elapsedMs)}${
          activeToolNames.length > 0 ? `（${activeToolNames.join("、")}）` : ""
        }`;

  return (
    <div
      className="status-overlay-card"
      data-phase={snapshot.phase}
      data-surface="inset"
      data-suspected-stall={stalled ? "true" : "false"}
      data-testid="status-check-overlay"
      role="status"
    >
      <div className="status-overlay-head">
        <span className="inline-flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={
              stalled ? "triage-dot is-warn" : "triage-dot is-pulsing"
            }
          />
          <span className="min-w-0 break-words font-medium text-[var(--ink-1)]">
            {summaryText}
          </span>
        </span>
        {overlay.text ? (
          <span className="status-overlay-query">{`问：「${overlay.text}」`}</span>
        ) : null}
      </div>

      <div className="status-overlay-ops">
        {onStopCurrentTurn && !stalled ? (
          <button
            className="triage-switch-pill"
            data-testid="status-overlay-stop"
            onClick={onStopCurrentTurn}
            type="button"
          >
            {"停止当前任务"}
          </button>
        ) : null}
        {canDemote && onDemoteCurrentTurn ? (
          <button
            className="triage-switch-pill"
            data-testid="status-overlay-demote"
            onClick={() => void onDemoteCurrentTurn()}
            type="button"
          >
            {"将当前任务转后台"}
          </button>
        ) : null}
        {stalled && onStopAndRetryStalled ? (
          <button
            className="triage-switch-pill"
            data-testid="status-overlay-stop-retry"
            disabled={retrying}
            onClick={() => {
              if (retrying) return;
              setRetrying(true);
              void Promise.resolve(onStopAndRetryStalled()).finally(() =>
                setRetrying(false),
              );
            }}
            type="button"
          >
            {retrying ? "停止中…" : "停止并重试"}
          </button>
        ) : stalled && onStopCurrentTurn ? (
          <button
            className="triage-switch-pill"
            data-testid="status-overlay-stop"
            onClick={onStopCurrentTurn}
            type="button"
          >
            {"停止当前任务"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 「回到底部」整个元素放模块级：transcript 每个 token 重渲，元素不变 React 就跳过它；按钮自己的滚动状态照常更新
 * （jank FIX-PLAN §5 / P2-1）。
 */
export const BOTTOM_PILL = (
  <MessageScrollerButton className="chat-bottom-pill">
    <IconChevronDown className="size-4" />
    <span className="chat-bottom-pill-t">{"回到底部"}</span>
  </MessageScrollerButton>
);

/**
 * Split a person's message into the skill they invoked and the rest of what they typed.
 *
 * ONLY A KNOWN COMMAND COUNTS. "/etc/hosts is broken" is a sentence, not a skill, and drawing a chip
 * around it would invent a thing that never happened. The names come from the same list the `/` menu
 * was built from, so this stays true as skills are granted and revoked.
 *
 * The trigger only opens at the start of a line, so the chip is the first token or there is none.
 */
export function splitSkillChip(
  text: string,
  commandNames: string,
): { chip: string; rest: string } | null {
  const match = /^\/([a-z0-9][a-z0-9-]*)(\s|$)/.exec(text);
  if (!match) {
    return null;
  }
  const known = commandNames.split(",").filter(Boolean);
  if (!known.includes(match[1])) {
    return null;
  }
  return { chip: match[1], rest: text.slice(match[0].length) };
}

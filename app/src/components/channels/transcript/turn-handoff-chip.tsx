import {
  IconArrowUpRight,
  IconCheck,
  IconLoader2,
  IconPlayerStopFilled,
} from "@tabler/icons-react";
import { memo, useState } from "react";
import { ACTIVE_WORKER, type WorkerView } from "@/lib/conversations/workers";
import { t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type TurnHandoffChipState =
  | "pending"
  | "active"
  | "done"
  | "stopped"
  | "failed";

export type TurnHandoffChipProps = {
  kind:
    | "demote_pending_safe_boundary"
    | "demoted_to_background"
    | "delegated_new_to_background";
  workerId?: string | null;
  workerTitle?: string | null;
  worker?: WorkerView | null;
  onInspectWorker?: (workerId: string) => void;
  onStopWorker?: (workerId: string) => Promise<void> | void;
  onOpenResult?: (resultMessageId: string) => void;
  className?: string;
};

export function resolveTurnHandoffChipState(
  kind: TurnHandoffChipProps["kind"],
  worker?: WorkerView | null,
): TurnHandoffChipState {
  if (kind === "demote_pending_safe_boundary") {
    if (worker && !ACTIVE_WORKER.includes(worker.status)) {
      if (worker.status === "done") return "done";
      if (worker.status === "cancelled") return "stopped";
      return "failed";
    }
    return "pending";
  }
  if (!worker) return "active";
  if (ACTIVE_WORKER.includes(worker.status)) return "active";
  if (worker.status === "done") return "done";
  if (worker.status === "cancelled") return "stopped";
  return "failed";
}

function statusCopy(state: TurnHandoffChipState): string {
  switch (state) {
    case "pending":
      return t("handoff.pending");
    case "active":
      return t("handoff.active");
    case "done":
      return t("handoff.done");
    case "stopped":
      return t("handoff.stopped");
    case "failed":
      return t("handoff.failed");
  }
}

/**
 * 原回合转入后台后的紧凑冷静交接条（`data-surface="inset"`，单层无冗余阴影）：
 * 展示原任务转后台实时状态，支持点击聚焦后台任务或 1 键停止后台原任务（`stop_demoted_worker`）。
 */
function TurnHandoffChipImpl({
  kind,
  workerId,
  workerTitle,
  worker,
  onInspectWorker,
  onStopWorker,
  onOpenResult,
  className,
}: TurnHandoffChipProps) {
  useT();
  const [stopping, setStopping] = useState(false);
  const state = resolveTurnHandoffChipState(kind, worker);
  const resolvedWorkerId = worker?.id ?? workerId ?? null;
  const title = worker?.title || workerTitle || t("handoff.originalTask");
  const stepText =
    state === "active"
      ? worker?.step?.trim() || t("handoff.advancing")
      : state === "pending"
        ? t("handoff.waitingSafeSwitch")
        : undefined;
  const canStop =
    Boolean(resolvedWorkerId && onStopWorker) &&
    (state === "pending" || state === "active");

  const handleStop = async () => {
    if (!resolvedWorkerId || !onStopWorker || stopping) return;
    setStopping(true);
    try {
      await onStopWorker(resolvedWorkerId);
    } finally {
      setStopping(false);
    }
  };

  return (
    <div
      className={cn("turn-handoff-chip", `is-${state}`, className)}
      data-handoff-state={state}
      data-surface="inset"
      data-testid="turn-handoff-chip"
      data-worker-id={resolvedWorkerId ?? undefined}
      role="status"
    >
      <div className="turn-handoff-chip-main">
        {state === "done" ? (
          <IconCheck
            aria-hidden="true"
            className="size-3.5 shrink-0 text-[var(--sem-success)]"
            stroke={2.5}
          />
        ) : (
          <span
            aria-hidden="true"
            className={cn(
              "triage-dot",
              state === "pending" || state === "active"
                ? "is-pulsing"
                : state === "stopped"
                  ? "is-warn"
                  : "is-danger",
            )}
          />
        )}
        <span className="shrink-0 font-medium text-[var(--ink-2)]">
          {statusCopy(state)}
        </span>
        <span className="turn-handoff-chip-title" title={title}>
          {`「${title}」`}
        </span>
        {stepText ? (
          <span className="turn-handoff-chip-step" title={stepText}>
            {`· ${stepText}`}
          </span>
        ) : null}
      </div>

      <div className="turn-handoff-chip-ops">
        {state === "done" && worker?.resultMessageId && onOpenResult ? (
          <button
            className="triage-switch-pill"
            data-testid="turn-handoff-open-result"
            onClick={() => onOpenResult(worker.resultMessageId as string)}
            type="button"
          >
            <span>{t("handoff.viewReport")}</span>
            <IconArrowUpRight aria-hidden="true" className="size-3" />
          </button>
        ) : resolvedWorkerId && onInspectWorker ? (
          <button
            className="triage-switch-pill"
            data-testid="turn-handoff-inspect"
            onClick={() => onInspectWorker(resolvedWorkerId)}
            type="button"
          >
            <span>{t("common.viewDetails")}</span>
          </button>
        ) : null}

        {canStop ? (
          <button
            className="triage-switch-pill"
            data-testid="turn-handoff-stop"
            disabled={stopping}
            onClick={() => void handleStop()}
            type="button"
          >
            {stopping ? (
              <IconLoader2
                aria-hidden="true"
                className="size-3 motion-safe:animate-spin"
              />
            ) : (
              <IconPlayerStopFilled
                aria-hidden="true"
                className="size-2.5 text-[var(--sem-danger)]"
              />
            )}
            <span>
              {stopping ? t("status.stopping") : t("triage.stopBackgroundTask")}
            </span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

TurnHandoffChipImpl.displayName = "TurnHandoffChip";
export const TurnHandoffChip = memo(TurnHandoffChipImpl);

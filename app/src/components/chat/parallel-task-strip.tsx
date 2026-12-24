import {
  IconChevronDown,
  IconCornerUpLeft,
  IconPlayerStopFilled,
} from "@tabler/icons-react";
import { memo, useCallback, useMemo, useState } from "react";
import { t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type {
  ParallelTaskStatus,
  ParallelTaskSummary,
} from "../../../../shared/interaction-protocol";

const ACTIVE_STATUSES = new Set<ParallelTaskStatus>([
  "queued",
  "running",
  "waiting",
]);

function isActiveParallelTask(task: ParallelTaskSummary): boolean {
  return ACTIVE_STATUSES.has(task.status);
}

function statusLabel(status: ParallelTaskStatus): string {
  switch (status) {
    case "waiting":
      return t("parallel.waiting");
    case "queued":
      return t("parallel.queued");
    default:
      return t("parallel.running");
  }
}

export type ParallelTaskStripProps = {
  /** 当前会话关联的并行后台任务摘要（仅展示进行中的任务）。 */
  tasks: readonly ParallelTaskSummary[];
  /** 点击「原话」定位到触发该并行任务的用户消息。 */
  onJumpToMessage?: (messageId: string) => void;
  /** 点击单任务「停止」按钮时回调。 */
  onStopTask?: (taskId: string) => void | Promise<void>;
  /** 外部已知正在停止中的任务 ID 集合。 */
  stoppingTaskIds?: ReadonlySet<string> | readonly string[];
  /** 初始是否展开，默认收起为 32px 单行轻量胶囊。 */
  defaultOpen?: boolean;
  className?: string;
};

/**
 * 轻量并行后台任务条（替代旧排队槽）：
 * - 默认收起为 32px 单行摘要胶囊（脉动点 + N 个任务并行推进中 + 展开查看）；
 * - 展开后展示每个并行任务的当前步骤、原话定位按钮与单独停止按钮；
 * - 无活跃并行任务时返回 null，不占任何底留白空间。
 */
function ParallelTaskStripImpl({
  tasks,
  onJumpToMessage,
  onStopTask,
  stoppingTaskIds,
  defaultOpen = false,
  className,
}: ParallelTaskStripProps) {
  useT();
  const [open, setOpen] = useState(defaultOpen);
  const [localStopping, setLocalStopping] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const activeTasks = useMemo(
    () => tasks.filter(isActiveParallelTask),
    [tasks],
  );

  const externalStoppingSet = useMemo(() => {
    if (!stoppingTaskIds) return null;
    return stoppingTaskIds instanceof Set
      ? stoppingTaskIds
      : new Set(stoppingTaskIds);
  }, [stoppingTaskIds]);

  const handleStop = useCallback(
    async (taskId: string) => {
      if (!onStopTask) return;
      if (localStopping.has(taskId) || externalStoppingSet?.has(taskId)) return;
      setLocalStopping((prev) => {
        const next = new Set(prev);
        next.add(taskId);
        return next;
      });
      try {
        await onStopTask(taskId);
      } finally {
        setLocalStopping((prev) => {
          if (!prev.has(taskId)) return prev;
          const next = new Set(prev);
          next.delete(taskId);
          return next;
        });
      }
    },
    [externalStoppingSet, localStopping, onStopTask],
  );

  if (activeTasks.length === 0) return null;

  const briefSummary = activeTasks.map((task) => task.title).join(" · ");

  return (
    <div
      className={cn("parallel-task-strip", className)}
      data-open={open ? "true" : "false"}
      data-surface="bubble"
      data-testid="parallel-task-strip"
    >
      <button
        aria-controls="parallel-task-strip-list"
        aria-expanded={open}
        className="parallel-strip-head"
        data-testid="parallel-task-strip-toggle"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <span className="parallel-strip-left">
          <span
            aria-hidden="true"
            className="inline-block size-2 shrink-0 rounded-full bg-[var(--task-info)] motion-safe:animate-pulse"
          />
          <span className="parallel-strip-title">
            {t("parallel.count", { count: activeTasks.length })}
          </span>
          <span className="parallel-strip-brief" title={briefSummary}>
            {briefSummary}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-[var(--ink-3)]">
          <span>{open ? t("parallel.collapse") : t("parallel.expand")}</span>
          <IconChevronDown
            aria-hidden="true"
            className={cn(
              "size-3.5 transition-transform duration-200 ease-out motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </span>
      </button>

      {open ? (
        <ul
          aria-label={t("parallel.listAria")}
          className="parallel-strip-list m-0 list-none"
          id="parallel-task-strip-list"
        >
          {activeTasks.map((task) => {
            const isStopping =
              localStopping.has(task.id) ||
              Boolean(externalStoppingSet?.has(task.id));
            const stepText =
              task.step?.trim() ||
              task.originMessageExcerpt?.trim() ||
              t("parallel.ongoing");
            const originMessageId =
              task.demotedFromMessageId ?? task.originMessageId;
            const isDemoted = task.originKind === "demoted_turn";
            return (
              <li
                className="parallel-task-item"
                data-origin-kind={task.originKind ?? "delegated"}
                data-status={task.status}
                data-task-id={task.id}
                data-testid={`parallel-task-item-${task.id}`}
                key={task.id}
              >
                <div className="parallel-task-info">
                  <div className="parallel-task-name">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "inline-block size-1.5 shrink-0 rounded-full",
                        task.status === "waiting"
                          ? "bg-[var(--sem-warn)]"
                          : "bg-[var(--task-info)]",
                      )}
                    />
                    <span className="min-w-0 truncate" title={task.title}>
                      {task.title}
                    </span>
                    {isDemoted ? (
                      <span
                        className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--accent-ink)]"
                        data-testid={`parallel-task-demoted-badge-${task.id}`}
                      >
                        {t("parallel.demoted")}
                      </span>
                    ) : null}
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-medium leading-none",
                        task.status === "waiting"
                          ? "bg-[var(--sem-warn-soft)] text-[var(--sem-warn)]"
                          : "bg-[var(--control-bg)] text-[var(--ink-3)]",
                      )}
                    >
                      {statusLabel(task.status)}
                    </span>
                  </div>
                  <div className="parallel-task-step" title={stepText}>
                    {stepText}
                  </div>
                </div>
                <div className="parallel-task-ops">
                  {originMessageId && onJumpToMessage ? (
                    <button
                      aria-label={t("parallel.jumpAria", {
                        title: task.title,
                      })}
                      className="touch-target relative inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--line)] bg-[var(--control-bg)] px-2 text-[11.5px] font-medium text-[var(--ink-2)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--ink-1)] outline-none"
                      data-testid={`parallel-task-jump-${task.id}`}
                      onClick={() => onJumpToMessage(originMessageId)}
                      title={
                        task.originMessageExcerpt
                          ? t("parallel.originQuote", {
                              text: task.originMessageExcerpt,
                            })
                          : t("parallel.jump")
                      }
                      type="button"
                    >
                      <IconCornerUpLeft
                        aria-hidden="true"
                        className="size-3 shrink-0"
                      />
                      <span>{t("parallel.origin")}</span>
                    </button>
                  ) : null}
                  {onStopTask && task.canStop !== false ? (
                    <button
                      aria-label={t("parallel.stopAria", {
                        title: task.title,
                      })}
                      className="touch-target relative inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[color-mix(in_srgb,var(--sem-danger)_36%,transparent)] bg-[var(--sem-danger-soft)] px-2 text-[11.5px] font-medium text-[var(--sem-danger)] transition-opacity hover:opacity-90 outline-none disabled:cursor-default disabled:opacity-55"
                      data-testid={`parallel-task-stop-${task.id}`}
                      disabled={isStopping}
                      onClick={() => void handleStop(task.id)}
                      type="button"
                    >
                      <IconPlayerStopFilled
                        aria-hidden="true"
                        className="size-2.5 shrink-0"
                      />
                      <span>
                        {isStopping
                          ? t("parallel.stopping")
                          : t("parallel.stop")}
                      </span>
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

ParallelTaskStripImpl.displayName = "ParallelTaskStrip";
export const ParallelTaskStrip = memo(ParallelTaskStripImpl);

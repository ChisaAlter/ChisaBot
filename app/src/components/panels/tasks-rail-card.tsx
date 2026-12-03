import {
  IconAlertTriangle,
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconCircleCheck,
  IconCircleDashed,
  IconCircleOff,
  IconCircleX,
  IconDots,
  IconEye,
  IconGitBranch,
  IconMessageForward,
  IconPaperclip,
  IconPinned,
  IconPinnedOff,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlayerStop,
  IconPlus,
  IconRefresh,
  IconShieldCheck,
  IconX,
} from "@tabler/icons-react";
import {
  type QueryClient,
  type UseQueryResult,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useContext, useMemo, useState } from "react";
import { ConfirmRow } from "@/components/approvals/confirm-row";
import { CreateTask } from "@/components/task-center/create-task";
import {
  ACTIVE_STATUSES,
  buildTaskChatPrompt,
  CATEGORY_LABELS,
  RISK_LABELS,
  STATUS_LABELS,
  taskDate,
  taskProvenanceLabels,
} from "@/components/task-center/labels";
import { useOpenTaskCenter } from "@/components/task-center/task-center-provider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PresenceItem, PresenceList } from "@/components/ui/presence";
import { toast } from "@/components/ui/toast";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { useOpenThread } from "@/lib/channels/open-thread";
import { sendPromptToChat } from "@/lib/chat/quote-event";
import { ClientError } from "@/lib/client";
import {
  type TaskControl,
  taskCenterApi,
  taskCenterKeys,
} from "@/lib/task-center-api";
import {
  getItemOrderMeta,
  type ItemOrderMeta,
  moveRailItem,
  type RailOrderSection,
  sortSectionItems,
  toggleRailItemPin,
  useTaskRailOrder,
} from "@/lib/task-rail-order";
import { confirmKeys } from "@/lib/confirmations";
import {
  formatElapsed,
  useOwnerWorkers,
  type WorkerView,
  WORKER_STATUS_ZH,
} from "@/lib/conversations/workers";
import { useQuery } from "@tanstack/react-query";
import {
  WorkflowSaveError,
  workflowKeys,
  workflowsApi,
} from "@/lib/workflows";
import type {
  TaskCenterDecision,
  TaskCenterSnapshot,
  TaskCenterTask,
} from "../../../../shared/task-center";
import { activeTaskCount } from "../../../../shared/task-center";
import {
  ACTIVE_RUN_STATUSES,
  RUN_STATUS_LABEL,
  type WorkflowRunView,
  type WorkflowStepStatus,
} from "../../../../shared/workflows";
import {
  RailTasksActiveContext,
  useRailTasksSummary,
} from "./rail-tasks-summary";
import {
  CATEGORY_ICONS,
  formatRailErrorSummary,
  type RailDetailTarget,
  TaskRailDetailDialog,
} from "./task-rail-detail-dialog";
import "../task-center/task-center.css";
import "./tasks-rail-card.css";

export { RailTasksActiveContext, useRailTasksSummary };

/**
 * 右栏「任务」选项卡内容：集中展示待确认审批、进行中的任务与工作流步骤进度、近期交付记录，
 * 支持原位操作（三点菜单：取消、置顶、上移、下移、暂停/继续/重试）与点击卡片丝滑弹窗查看详情。
 */
export function TasksRailCard() {
  const active = useContext(RailTasksActiveContext);
  const openTaskCenter = useOpenTaskCenter();
  const queryClient = useQueryClient();
  const {
    snapshot,
    workflows,
    pendingDecisions,
    activeTasks,
    activeRuns,
    workers,
    activeWorkers,
    confirmRequests,
    approvalCount,
  } = useRailTasksSummary(active);
  const [createOpen, setCreateOpen] = useState(false);
  const [detailTarget, setDetailTarget] = useState<RailDetailTarget | null>(
    null,
  );

  const data = snapshot.data;
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  const finishedTasks = tasks.filter((task) =>
    ["succeeded", "failed", "cancelled"].includes(task.status),
  );

  return (
    <div className="task-rail" data-testid="tasks-rail-card">
      <header className="task-rail-header">
        <div className="task-rail-header-actions">
          <button
            className="task-rail-new-btn"
            onClick={() => setCreateOpen(true)}
            type="button"
          >
            <IconPlus aria-hidden className="size-3.5" />
            {"新建"}
          </button>
          <button
            className="task-rail-center-link"
            type="button"
            onClick={() =>
              openTaskCenter(
                approvalCount > 0
                  ? "outbox"
                  : activeTasks.length > 0
                    ? "active"
                    : "board",
              )
            }
          >
            {"任务中心"}
          </button>
        </div>
      </header>
      <TasksRailBody
        activeRuns={activeRuns}
        activeTasks={activeTasks}
        activeWorkers={activeWorkers}
        allWorkers={workers}
        confirmRequests={confirmRequests}
        detailTarget={detailTarget}
        finishedTasks={finishedTasks}
        inboxCount={data?.counts?.inbox ?? 0}
        onOpenDetail={setDetailTarget}
        pendingCount={data?.decisionCounts?.pending ?? pendingDecisions.length}
        pendingDecisions={pendingDecisions}
        snapshot={snapshot}
        taskCount={data?.counts ? activeTaskCount(data.counts) : 0}
        workflows={workflows}
      />
      <CreateTask
        onCreated={(createdId) => {
          setCreateOpen(false);
          void queryClient.invalidateQueries({ queryKey: taskCenterKeys.all });
          setDetailTarget({ kind: "task", taskId: createdId });
        }}
        onOpenChange={setCreateOpen}
        open={createOpen}
      />
    </div>
  );
}

type ActiveRailEntry =
  | { kind: "run"; itemId: string; run: WorkflowRunView }
  | { kind: "task"; itemId: string; task: TaskCenterTask };

function TasksRailBody({
  snapshot,
  workflows,
  pendingDecisions,
  activeTasks,
  activeRuns,
  activeWorkers,
  allWorkers,
  confirmRequests,
  finishedTasks,
  pendingCount,
  taskCount,
  inboxCount,
  detailTarget,
  onOpenDetail,
}: {
  snapshot: ReturnType<typeof useRailTasksSummary>["snapshot"];
  workflows: ReturnType<typeof useRailTasksSummary>["workflows"];
  pendingDecisions: TaskCenterDecision[];
  activeTasks: TaskCenterTask[];
  activeRuns: WorkflowRunView[];
  activeWorkers: WorkerView[];
  allWorkers: WorkerView[];
  confirmRequests: import("../../../../shared/confirmations").ConfirmRequestView[];
  finishedTasks: TaskCenterTask[];
  pendingCount: number;
  taskCount: number;
  inboxCount: number;
  detailTarget: RailDetailTarget | null;
  onOpenDetail: (target: RailDetailTarget | null) => void;
}) {
  const openTaskCenter = useOpenTaskCenter();
  const queryClient = useQueryClient();
  const orderMap = useTaskRailOrder();
  const [retrying, setRetrying] = useState(false);
  const snapshotFailed = railQueryFailed(snapshot);
  const workflowsFailed = railQueryFailed(workflows);
  const loading = railQueryLoading(snapshot) || railQueryLoading(workflows);

  const refreshTasks = () => {
    void queryClient.invalidateQueries({ queryKey: taskCenterKeys.all });
  };
  const refreshWorkflows = () => {
    void queryClient.invalidateQueries({ queryKey: workflowKeys.all });
  };

  const sortedDecisions = useMemo(
    () =>
      sortSectionItems(
        pendingDecisions,
        (d) => `decision:${d.id}`,
        orderMap.decisions,
      ),
    [pendingDecisions, orderMap.decisions],
  );
  const sortedDecisionIds = useMemo(
    () => sortedDecisions.map((d) => `decision:${d.id}`),
    [sortedDecisions],
  );

  const sortedActiveEntries = useMemo(() => {
    const raw: ActiveRailEntry[] = [
      ...activeRuns.map(
        (run): ActiveRailEntry => ({
          kind: "run",
          itemId: `run:${run.id}`,
          run,
        }),
      ),
      ...activeTasks.map(
        (task): ActiveRailEntry => ({
          kind: "task",
          itemId: `task:${task.id}`,
          task,
        }),
      ),
    ];
    return sortSectionItems(raw, (entry) => entry.itemId, orderMap.active);
  }, [activeRuns, activeTasks, orderMap.active]);

  const sortedActiveIds = useMemo(
    () => sortedActiveEntries.map((entry) => entry.itemId),
    [sortedActiveEntries],
  );

  const recentTasks = useMemo(
    () =>
      sortSectionItems(
        finishedTasks,
        (task) => `task:${task.id}`,
        orderMap.recent,
      ).slice(0, 5),
    [finishedTasks, orderMap.recent],
  );
  const sortedRecentIds = useMemo(
    () => recentTasks.map((task) => `task:${task.id}`),
    [recentTasks],
  );

  const recentWorkers = useMemo(() => {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    return allWorkers
      .filter(
        (worker) =>
          (worker.status === "done" || worker.status === "failed") &&
          worker.finishedAt !== null &&
          Date.parse(worker.finishedAt) >= cutoff,
      )
      .slice(0, 5);
  }, [allWorkers]);

  const sortedSectionIds: Record<RailOrderSection, string[]> = {
    decisions: sortedDecisionIds,
    active: sortedActiveIds,
    recent: sortedRecentIds,
  };

  const hasActiveOrPending =
    sortedDecisions.length > 0 ||
    sortedActiveEntries.length > 0 ||
    activeWorkers.length > 0 ||
    confirmRequests.length > 0;

  return (
    <>
      <div className="task-rail-sections">
        {snapshotFailed || workflowsFailed ? (
          <div className="task-rail-notice" role="alert">
            <p>
              {snapshotFailed && workflowsFailed
                ? "任务和工作流暂时无法刷新。"
                : snapshotFailed
                  ? "任务暂时无法刷新。"
                  : "工作流暂时无法刷新。"}
            </p>
            <Button
              // 只跟着用户点的这次重试转圈；后台 5 秒轮询不让按钮跟着闪。
              loading={retrying}
              onClick={() => {
                setRetrying(true);
                void Promise.allSettled([
                  snapshotFailed ? snapshot.refetch() : null,
                  workflowsFailed ? workflows.refetch() : null,
                ]).finally(() => setRetrying(false));
              }}
              size="sm"
              variant="outline"
            >
              {"重试"}
            </Button>
          </div>
        ) : null}
        {loading ? (
          <div
            aria-label="正在加载任务进度"
            className="task-rail-loading"
            role="status"
          >
            <span className="sky-skel-glass" />
            <span className="sky-skel-glass" />
            <span className="sky-skel-glass" />
          </div>
        ) : null}

        {confirmRequests.length > 0 ? (
          <RailConfirmationsSection
            confirmRequests={confirmRequests}
            workers={allWorkers}
          />
        ) : null}

        {sortedDecisions.length > 0 ? (
          <RailSection
            count={
              pendingCount > sortedDecisions.length
                ? `${sortedDecisions.length} / ${pendingCount} 待确认`
                : `${pendingCount} 待确认`
            }
            title="需要你确认"
          >
            <PresenceList>
              {sortedDecisions.map((decision, index) => {
                const itemId = `decision:${decision.id}`;
                const tasksList = Array.isArray(snapshot.data?.tasks)
                  ? snapshot.data.tasks
                  : [];
                const matchedTask = tasksList.find((t) => t.id === decision.taskId);
                return (
                  <PresenceItem key={decision.id} layoutKey={index}>
                    <RailDecisionItem
                      decision={decision}
                      itemId={itemId}
                      onChanged={refreshTasks}
                      onOpenDetail={() =>
                        onOpenDetail({
                          kind: "task",
                          taskId: decision.taskId,
                          initialTask: matchedTask,
                          decision,
                          section: "decisions",
                          orderItemId: itemId,
                        })
                      }
                      onStale={() => dropStaleDecision(queryClient, decision.id)}
                      orderMeta={getItemOrderMeta(
                        orderMap.decisions,
                        sortedDecisionIds,
                        itemId,
                      )}
                      sectionIds={sortedDecisionIds}
                    />
                  </PresenceItem>
                );
              })}
            </PresenceList>
            {pendingCount > sortedDecisions.length ? (
              <button
                className="task-rail-center-link"
                type="button"
                onClick={() => openTaskCenter("outbox")}
              >
                查看全部 {pendingCount} 项待确认
              </button>
            ) : null}
          </RailSection>
        ) : null}

        {sortedActiveEntries.length > 0 ? (
          <RailSection
            count={
              taskCount > activeTasks.length
                ? `${activeRuns.length + activeTasks.length} / ${activeRuns.length + taskCount} 项`
                : `${activeRuns.length + activeTasks.length} 项`
            }
            title="任务与工作流"
          >
            <PresenceList>
              {sortedActiveEntries.map((entry, index) => (
                <PresenceItem key={entry.itemId} layoutKey={index}>
                  {entry.kind === "run" ? (
                    <RailWorkflowRunItem
                      itemId={entry.itemId}
                      onChanged={refreshWorkflows}
                      onOpenDetail={() =>
                        onOpenDetail({
                          kind: "workflow",
                          runId: entry.run.id,
                          initialRun: entry.run,
                          section: "active",
                          orderItemId: entry.itemId,
                        })
                      }
                      orderMeta={getItemOrderMeta(
                        orderMap.active,
                        sortedActiveIds,
                        entry.itemId,
                      )}
                      run={entry.run}
                      sectionIds={sortedActiveIds}
                    />
                  ) : (
                    <RailTaskItem
                      itemId={entry.itemId}
                      onChanged={refreshTasks}
                      onOpenDetail={() =>
                        onOpenDetail({
                          kind: "task",
                          taskId: entry.task.id,
                          initialTask: entry.task,
                          section: "active",
                          orderItemId: entry.itemId,
                        })
                      }
                      orderMeta={getItemOrderMeta(
                        orderMap.active,
                        sortedActiveIds,
                        entry.itemId,
                      )}
                      section="active"
                      sectionIds={sortedActiveIds}
                      task={entry.task}
                    />
                  )}
                </PresenceItem>
              ))}
            </PresenceList>
            {taskCount > activeTasks.length ? (
              <button
                className="task-rail-center-link"
                type="button"
                onClick={() => openTaskCenter("active")}
              >
                查看全部 {taskCount} 项任务
              </button>
            ) : null}
          </RailSection>
        ) : null}

        {activeWorkers.length > 0 ? (
          <RailSection count={`${activeWorkers.length} 项`} title="后台任务">
            <PresenceList>
              {activeWorkers.slice(0, 7).map((worker, index) => (
                <PresenceItem key={worker.id} layoutKey={index}>
                  <RailWorkerItem worker={worker} />
                </PresenceItem>
              ))}
            </PresenceList>
          </RailSection>
        ) : null}

        {!hasActiveOrPending &&
        !loading &&
        !snapshotFailed &&
        !workflowsFailed ? (
          recentTasks.length > 0 ? (
            <p className="task-rail-idle-hint" role="status">
              {"现在没有进行中的任务"}
            </p>
          ) : (
            <div className="task-rail-empty">
              <IconCircleCheck aria-hidden className="size-5" />
              <div>
                <p>{"当前没有待跟进的任务"}</p>
                {inboxCount > 0 ? (
                  <button
                    className="task-rail-center-link"
                    type="button"
                    onClick={() => openTaskCenter("inbox")}
                  >
                    {`查看 ${inboxCount} 项待安排事项`}
                  </button>
                ) : (
                  <span>
                    {"可以在对话中交办，或点右上角「新建」直接创建。"}
                  </span>
                )}
              </div>
            </div>
          )
        ) : null}

        {recentTasks.length > 0 || recentWorkers.length > 0 ? (
          <RailSection
            count={`${recentTasks.length + recentWorkers.length} 项`}
            title="最近交付"
          >
            <PresenceList>
              {recentWorkers.map((worker, index) => (
                <PresenceItem key={worker.id} layoutKey={index}>
                  <RailWorkerItem recent worker={worker} />
                </PresenceItem>
              ))}
              {recentTasks.map((task, index) => {
                const itemId = `task:${task.id}`;
                return (
                  <PresenceItem key={task.id} layoutKey={index}>
                    <RailTaskItem
                      itemId={itemId}
                      onChanged={refreshTasks}
                      onOpenDetail={() =>
                        onOpenDetail({
                          kind: "task",
                          taskId: task.id,
                          initialTask: task,
                          section: "recent",
                          orderItemId: itemId,
                        })
                      }
                      orderMeta={getItemOrderMeta(
                        orderMap.recent,
                        sortedRecentIds,
                        itemId,
                      )}
                      recent
                      section="recent"
                      sectionIds={sortedRecentIds}
                      task={task}
                    />
                  </PresenceItem>
                );
              })}
            </PresenceList>
          </RailSection>
        ) : null}
      </div>

      <TaskRailDetailDialog
        allDecisions={
          Array.isArray(snapshot.data?.outbox) ? snapshot.data.outbox : []
        }
        allTasks={
          Array.isArray(snapshot.data?.tasks) ? snapshot.data.tasks : []
        }
        onClose={() => onOpenDetail(null)}
        sortedSectionIds={sortedSectionIds}
        target={detailTarget}
      />
    </>
  );
}

/**
 * 这条查询现在算不算「失败」：本身报错，或者报错后后台轮询正在重拉、手上还没有任何数据。
 *
 * TanStack Query 在没有数据时重新拉取，会把 status 从 error 改回 pending、清掉 error；
 * 只看 isError / isPending 的话，每 5 秒轮询一次，提示就会被骨架屏顶掉约 1 秒。
 */
export function railQueryFailed(
  query: Pick<UseQueryResult, "isError" | "data" | "errorUpdateCount">,
): boolean {
  return (
    query.isError || (query.data === undefined && query.errorUpdateCount > 0)
  );
}

/** 骨架屏只给「第一次加载、还没失败过」——后台轮询时保留当前内容或错误提示。 */
export function railQueryLoading(
  query: Pick<
    UseQueryResult,
    "isError" | "isPending" | "data" | "errorUpdateCount"
  >,
): boolean {
  return query.isPending && !railQueryFailed(query);
}

/** 409（已在别处处理）/ 404（已不存在）：这张卡片已过期，要立刻刷新，不等 5 秒轮询。 */
export function isStaleActionError(err: unknown): boolean {
  const status =
    err instanceof ClientError || err instanceof WorkflowSaveError
      ? err.status
      : undefined;
  return status === 409 || status === 404;
}

/** 先从缓存里拿掉这条确认请求，让卡片马上消失；随后的刷新再以服务端为准。 */
function dropStaleDecision(queryClient: QueryClient, decisionId: string) {
  queryClient.setQueryData<TaskCenterSnapshot>(
    taskCenterKeys.snapshot,
    (prev) => {
      if (!prev) return prev;
      const outbox = Array.isArray(prev.outbox) ? prev.outbox : [];
      return {
        ...prev,
        outbox: outbox.filter((item) => item.id !== decisionId),
        ...(prev.decisionCounts &&
        outbox.some(
          (item) => item.id === decisionId && item.status === "pending",
        )
          ? {
              decisionCounts: {
                ...prev.decisionCounts,
                pending: Math.max(0, prev.decisionCounts.pending - 1),
              },
            }
          : {}),
      };
    },
  );
}

function RailSection({
  title,
  count,
  children,
}: {
  title: string;
  count: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="task-rail-section">
      <div className="task-rail-section-head">
        <h3>{title}</h3>
        <span>{count}</span>
      </div>
      <div className="task-rail-cards relative">{children}</div>
    </section>
  );
}

type CardTone = "info" | "warning" | "success" | "danger" | "neutral";

/** 卡片状态语义：图标与色调成对，暂停与取消共用中性色但图标不同。 */
type StatusKind =
  | "active"
  | "attention"
  | "paused"
  | "success"
  | "danger"
  | "cancelled";

const STATUS_KIND_VISUAL: Record<
  StatusKind,
  { tone: CardTone; Icon: typeof IconCircleDashed }
> = {
  active: { tone: "info", Icon: IconCircleDashed },
  attention: { tone: "warning", Icon: IconAlertTriangle },
  paused: { tone: "neutral", Icon: IconPlayerPause },
  success: { tone: "success", Icon: IconCircleCheck },
  danger: { tone: "danger", Icon: IconCircleX },
  cancelled: { tone: "neutral", Icon: IconCircleOff },
};

function CardStatus({
  kind,
  children,
}: {
  kind: StatusKind;
  children: ReactNode;
}) {
  const { tone, Icon } = STATUS_KIND_VISUAL[kind];
  return (
    <span className="task-rail-status" data-kind={kind} data-tone={tone}>
      <Icon
        aria-hidden
        className="size-3.5"
        data-testid={`task-rail-status-icon-${kind}`}
      />
      {children}
    </span>
  );
}

function taskStatusKind(
  status: TaskCenterTask["status"],
  opts: { recent?: boolean; hasError?: boolean } = {},
): StatusKind {
  if (status === "failed") return "danger";
  if (status === "succeeded") return "success";
  if (status === "cancelled") return "cancelled";
  if (status === "paused") return "paused";
  if (
    status === "waiting_approval" ||
    status === "waiting_dependencies" ||
    (opts.hasError && !opts.recent)
  ) {
    return "attention";
  }
  return "active";
}

function CardMeta({ at, children }: { at: string; children?: ReactNode }) {
  return (
    <div className="task-rail-meta">
      <time dateTime={at}>{taskDate(at)}</time>
      {children}
    </div>
  );
}

type CardMenuAction = {
  key: string;
  label: string;
  Icon: typeof IconEye;
  onSelect: () => void;
  disabled?: boolean;
  destructive?: boolean;
};

function CardMoreMenu({
  title,
  section,
  sectionIds,
  itemId,
  orderMeta,
  onOpenDetail,
  primaryActions = [],
  destructiveAction,
}: {
  title: string;
  section: RailOrderSection;
  sectionIds: readonly string[];
  itemId: string;
  orderMeta: ItemOrderMeta;
  onOpenDetail: () => void;
  primaryActions?: CardMenuAction[];
  destructiveAction?: CardMenuAction;
}) {
  return (
    <div className="task-rail-more-slot">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              aria-label={`「${title}」的更多操作`}
              className="task-rail-more-btn"
              data-testid="task-rail-more-trigger"
              type="button"
            />
          }
        >
          <IconDots aria-hidden className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="glass-pop sg-menu w-[196px]"
          side="bottom"
          sideOffset={6}
        >
          <DropdownMenuGroup>
            <DropdownMenuItem className="glass-mi" onClick={onOpenDetail}>
              <IconEye className="size-4" />
              <span className="min-w-0 flex-1">{"查看详情"}</span>
            </DropdownMenuItem>
            {primaryActions.map((actItem) => (
              <DropdownMenuItem
                className="glass-mi"
                disabled={actItem.disabled}
                key={actItem.key}
                onClick={actItem.onSelect}
              >
                <actItem.Icon className="size-4" />
                <span className="min-w-0 flex-1">{actItem.label}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>

          <DropdownMenuSeparator className="glass-sep" />

          <DropdownMenuGroup>
            <DropdownMenuItem
              className="glass-mi"
              onClick={() => {
                const pinned = toggleRailItemPin(section, sectionIds, itemId);
                toast.info(pinned ? "已置顶" : "已取消置顶");
              }}
            >
              {orderMeta.pinned ? (
                <IconPinnedOff className="size-4" />
              ) : (
                <IconPinned className="size-4" />
              )}
              <span className="min-w-0 flex-1">
                {orderMeta.pinned ? "取消置顶" : "置顶"}
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="glass-mi"
              disabled={!orderMeta.canMoveUp}
              onClick={() => {
                moveRailItem(section, sectionIds, itemId, -1);
              }}
            >
              <IconArrowUp className="size-4" />
              <span className="min-w-0 flex-1">{"上移"}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="glass-mi"
              disabled={!orderMeta.canMoveDown}
              onClick={() => {
                moveRailItem(section, sectionIds, itemId, 1);
              }}
            >
              <IconArrowDown className="size-4" />
              <span className="min-w-0 flex-1">{"下移"}</span>
            </DropdownMenuItem>
          </DropdownMenuGroup>

          {destructiveAction ? (
            <>
              <DropdownMenuSeparator className="glass-sep" />
              <DropdownMenuItem
                className="glass-mi"
                disabled={destructiveAction.disabled}
                onClick={destructiveAction.onSelect}
                variant="destructive"
              >
                <destructiveAction.Icon className="size-4" />
                <span className="min-w-0 flex-1">
                  {destructiveAction.label}
                </span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function RailDecisionItem({
  decision,
  itemId,
  sectionIds,
  orderMeta,
  onOpenDetail,
  onChanged,
  onStale,
}: {
  decision: TaskCenterDecision;
  itemId: string;
  sectionIds: readonly string[];
  orderMeta: ItemOrderMeta;
  onOpenDetail: () => void;
  onChanged: () => void;
  onStale: () => void;
}) {
  const decide = useMutation({
    mutationFn: (approved: boolean) =>
      taskCenterApi.decide(decision.id, approved),
    onSuccess: onChanged,
    onError: (err) => {
      if (isStaleActionError(err)) {
        // 别处已经处理过：卡片立刻拿掉并刷新，提示用中性语气，不当成失败。
        onStale();
        onChanged();
        toast.info(
          err instanceof Error ? err.message : "这条确认请求已经处理。",
        );
        return;
      }
      toast.error(err instanceof Error ? err.message : "操作失败");
    },
  });

  const cancelTask = useMutation({
    mutationFn: () => taskCenterApi.controlTask(decision.taskId, "cancel"),
    onSuccess: () => {
      onChanged();
      toast.success("已取消该任务");
    },
    onError: (err) => {
      if (isStaleActionError(err)) {
        onStale();
        onChanged();
        toast.info("任务状态已更新。");
        return;
      }
      toast.error(err instanceof Error ? err.message : "取消失败");
    },
  });

  return (
    <article
      className="task-rail-item"
      data-kind="decision"
      data-pinned={orderMeta.pinned || undefined}
      data-tone="warning"
    >
      <button
        className="task-rail-item-link"
        onClick={onOpenDetail}
        type="button"
      >
        <div className="task-rail-item-head">
          <span className="task-rail-kind">
            <span aria-hidden className="task-rail-kind-icon">
              <IconShieldCheck className="size-3.5" />
            </span>
            {RISK_LABELS[decision.proposedAction.risk]}
            {orderMeta.pinned ? (
              <span className="task-rail-pin-chip">
                <IconPinned aria-hidden className="size-3" />
                {"置顶"}
              </span>
            ) : null}
          </span>
          <CardStatus kind="attention">{"待确认"}</CardStatus>
        </div>
        <h4 className="task-rail-title">{decision.proposedAction.title}</h4>
        <p className="task-rail-description">{decision.summary}</p>
        <CardMeta at={decision.createdAt} />
      </button>
      <CardMoreMenu
        destructiveAction={{
          key: "cancel",
          label: "取消任务",
          Icon: IconCircleOff,
          disabled: cancelTask.isPending,
          onSelect: () => cancelTask.mutate(),
        }}
        itemId={itemId}
        onOpenDetail={onOpenDetail}
        orderMeta={orderMeta}
        primaryActions={[
          {
            key: "approve",
            label: "批准执行",
            Icon: IconCheck,
            disabled: decide.isPending,
            onSelect: () => decide.mutate(true),
          },
          {
            key: "reject",
            label: "拒绝操作",
            Icon: IconX,
            disabled: decide.isPending,
            onSelect: () => decide.mutate(false),
          },
        ]}
        section="decisions"
        sectionIds={sectionIds}
        title={decision.proposedAction.title}
      />
      <div className="task-rail-actions">
        <Button
          disabled={decide.isPending}
          mutation={decide}
          mutationWhen={decide.variables === true}
          onClick={() => decide.mutate(true)}
          size="sm"
        >
          <IconCheck aria-hidden className="size-3.5" />
          {"批准"}
        </Button>
        <Button
          disabled={decide.isPending}
          mutation={decide}
          mutationWhen={decide.variables === false}
          onClick={() => decide.mutate(false)}
          size="sm"
          variant="outline"
        >
          <IconX aria-hidden className="size-3.5" />
          {"拒绝"}
        </Button>
      </div>
    </article>
  );
}

function RailWorkflowRunItem({
  run,
  itemId,
  sectionIds,
  orderMeta,
  onOpenDetail,
  onChanged,
}: {
  run: WorkflowRunView;
  itemId: string;
  sectionIds: readonly string[];
  orderMeta: ItemOrderMeta;
  onOpenDetail: () => void;
  onChanged: () => void;
}) {
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const totalSteps = steps.length;
  const doneSteps = steps.filter(
    (s) => s.status === "succeeded" || s.status === "skipped",
  ).length;
  const activeStep = steps.find(
    (s) => s.status === "running" || s.status === "waiting_approval",
  );
  const description = workflowRunDescription(run, doneSteps, activeStep);
  const percent =
    totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : 0;
  const kind: StatusKind =
    run.status === "waiting_approval" ? "attention" : "active";
  const tone = STATUS_KIND_VISUAL[kind].tone;

  const approve = useMutation({
    mutationFn: ({
      stepId,
      decision,
    }: {
      stepId: string;
      decision: "approve" | "reject";
    }) => workflowsApi.approve(run.id, stepId, decision),
    onSuccess: onChanged,
    onError: (err) => {
      if (isStaleActionError(err)) {
        // 别处已批准后运行常会继续：先重新拉取，完成后再一次替换缓存，
        // 不要先从缓存拿掉卡片（否则 3–8ms 后又加回来会闪一下）。
        onChanged();
        toast.info(err instanceof Error ? err.message : "这一步已经处理过了。");
        return;
      }
      toast.error(err instanceof Error ? err.message : "审批操作失败");
    },
  });

  const cancelRun = useMutation({
    mutationFn: () => workflowsApi.cancel(run.id),
    onSuccess: () => {
      onChanged();
      toast.success("已停止工作流运行");
    },
    onError: (err) => {
      if (isStaleActionError(err)) {
        onChanged();
        toast.info("该工作流运行已经结束。");
        return;
      }
      toast.error(err instanceof Error ? err.message : "停止失败");
    },
  });

  const displayTitle = `${run.icon ? `${run.icon} ` : ""}${run.workflowName}`;

  return (
    <article
      className="task-rail-item"
      data-kind="workflow"
      data-pinned={orderMeta.pinned || undefined}
      data-tone={tone}
    >
      <button
        className="task-rail-item-link"
        onClick={onOpenDetail}
        type="button"
      >
        <div className="task-rail-item-head">
          <span className="task-rail-kind">
            <span aria-hidden className="task-rail-kind-icon">
              <IconGitBranch className="size-3.5" />
            </span>
            {"工作流"}
            {orderMeta.pinned ? (
              <span className="task-rail-pin-chip">
                <IconPinned aria-hidden className="size-3" />
                {"置顶"}
              </span>
            ) : null}
          </span>
          <CardStatus kind={kind}>{RUN_STATUS_LABEL[run.status]}</CardStatus>
        </div>
        <h4 className="task-rail-title">{displayTitle}</h4>
        <p className="task-rail-description">{description}</p>
        {/* 按钮的可读名称只念一句「已完成 2/5 步」；可见的标签行和进度条是同一件事的图示，读屏跳过。 */}
        <span className="sr-only">{`已完成 ${doneSteps}/${totalSteps} 步`}</span>
        <div aria-hidden className="task-rail-progress-label">
          <span>{"步骤进度"}</span>
          <span>{`${doneSteps}/${totalSteps} 步`}</span>
        </div>
        <div aria-hidden className="task-rail-progress-track">
          <span
            className="task-rail-progress-fill"
            style={{
              transform: `scaleX(${Math.max(0, Math.min(100, percent)) / 100})`,
            }}
          />
          <progress
            aria-hidden
            className="sr-only"
            data-progress={`${doneSteps}/${totalSteps}`}
            max={100}
            value={percent}
          />
        </div>
        <CardMeta at={run.startedAt ?? run.createdAt} />
      </button>
      <CardMoreMenu
        destructiveAction={
          ACTIVE_RUN_STATUSES.includes(run.status)
            ? {
                key: "stop",
                label: "停止工作流",
                Icon: IconPlayerStop,
                disabled: cancelRun.isPending,
                onSelect: () => cancelRun.mutate(),
              }
            : undefined
        }
        itemId={itemId}
        onOpenDetail={onOpenDetail}
        orderMeta={orderMeta}
        primaryActions={
          run.status === "waiting_approval" && activeStep
            ? [
                {
                  key: "approve-step",
                  label: "批准步骤",
                  Icon: IconCheck,
                  disabled: approve.isPending,
                  onSelect: () =>
                    approve.mutate({
                      stepId: activeStep.id,
                      decision: "approve",
                    }),
                },
                {
                  key: "reject-step",
                  label: "打回/拒绝",
                  Icon: IconX,
                  disabled: approve.isPending,
                  onSelect: () =>
                    approve.mutate({
                      stepId: activeStep.id,
                      decision: "reject",
                    }),
                },
              ]
            : []
        }
        section="active"
        sectionIds={sectionIds}
        title={run.workflowName}
      />
      {run.status === "waiting_approval" && activeStep ? (
        <div className="task-rail-actions">
          <Button
            disabled={approve.isPending}
            mutation={approve}
            mutationWhen={approve.variables?.decision === "approve"}
            onClick={() =>
              approve.mutate({ stepId: activeStep.id, decision: "approve" })
            }
            size="sm"
          >
            <IconCheck aria-hidden className="size-3.5" />
            {"批准步骤"}
          </Button>
          <Button
            disabled={approve.isPending}
            mutation={approve}
            mutationWhen={approve.variables?.decision === "reject"}
            onClick={() =>
              approve.mutate({ stepId: activeStep.id, decision: "reject" })
            }
            size="sm"
            variant="outline"
          >
            <IconX aria-hidden className="size-3.5" />
            {"打回/拒绝"}
          </Button>
        </div>
      ) : null}
    </article>
  );
}

const FINISHED_STEP_STATUSES: readonly WorkflowStepStatus[] = [
  "succeeded",
  "skipped",
  "failed",
  "cancelled",
];

/** 工作流卡片的一句话说明：正在做哪一步 / 还没开始 / 步骤都结束了在收尾 / 还没排出步骤。 */
export function workflowRunDescription(
  run: Pick<WorkflowRunView, "status" | "steps">,
  doneSteps: number,
  activeStep?: { name: string },
): string {
  if (activeStep) return `当前：${activeStep.name}`;
  if (run.status === "queued") return "等待工作流开始";
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const total = steps.length;
  if (total > 0 && doneSteps === total) return "步骤已全部完成，正在收尾…";
  if (
    total > 0 &&
    steps.every((step) => FINISHED_STEP_STATUSES.includes(step.status))
  ) {
    return "步骤已结束，正在收尾…";
  }
  return "准备执行步骤…";
}

function RailTaskItem({
  task,
  itemId,
  section,
  sectionIds,
  orderMeta,
  onOpenDetail,
  onChanged,
  recent = false,
}: {
  task: TaskCenterTask;
  itemId: string;
  section: RailOrderSection;
  sectionIds: readonly string[];
  orderMeta: ItemOrderMeta;
  onOpenDetail: () => void;
  onChanged: () => void;
  recent?: boolean;
}) {
  const navigate = useNavigate();
  const control = useMutation({
    mutationFn: (action: TaskControl) =>
      taskCenterApi.controlTask(task.id, action),
    onSuccess: onChanged,
    onError: (err) => {
      if (isStaleActionError(err)) {
        onChanged();
        toast.info(err instanceof Error ? err.message : "任务状态已经变化。");
        return;
      }
      toast.error(err instanceof Error ? err.message : "操作失败");
    },
  });

  const isRunning = task.status === "running" || task.status === "planning";
  const isPaused = task.status === "paused";
  const isBlockedWithError =
    (task.status === "queued" || task.status === "waiting_dependencies") &&
    Boolean(task.error);
  const isTerminal =
    task.status === "succeeded" ||
    task.status === "failed" ||
    task.status === "cancelled";

  const kind = taskStatusKind(task.status, {
    recent,
    hasError: Boolean(task.error),
  });
  const tone = STATUS_KIND_VISUAL[kind].tone;
  const rawDescription = task.error || task.summary || task.description;
  const description = task.error
    ? formatRailErrorSummary(task.error)
    : rawDescription;
  const CategoryIcon = CATEGORY_ICONS[task.category];
  const provenance = taskProvenanceLabels(task);

  const primaryMenuActions: CardMenuAction[] = [];
  if (task.status === "inbox") {
    primaryMenuActions.push({
      key: "start",
      label: "开始任务",
      Icon: IconPlayerPlay,
      disabled: control.isPending,
      onSelect: () => control.mutate("start"),
    });
  } else if (ACTIVE_STATUSES.includes(task.status)) {
    primaryMenuActions.push({
      key: "pause",
      label: "暂停任务",
      Icon: IconPlayerPause,
      disabled: control.isPending,
      onSelect: () => control.mutate("pause"),
    });
  } else if (task.status === "paused") {
    primaryMenuActions.push({
      key: "resume",
      label: "继续任务",
      Icon: IconPlayerPlay,
      disabled: control.isPending,
      onSelect: () => control.mutate("resume"),
    });
  } else if (task.status === "failed") {
    primaryMenuActions.push({
      key: "retry",
      label: "重试任务",
      Icon: IconRefresh,
      disabled: control.isPending,
      onSelect: () => control.mutate("retry"),
    });
  }
  primaryMenuActions.push({
    key: "send-to-chat",
    label: "发到当前对话",
    Icon: IconMessageForward,
    onSelect: () => {
      sendPromptToChat(
        navigate as (opts: never) => unknown,
        buildTaskChatPrompt(task),
      );
      toast.success("已填入当前对话输入框");
    },
  });

  return (
    <article
      className="task-rail-item"
      data-kind={recent ? "recent" : "task"}
      data-pinned={orderMeta.pinned || undefined}
      data-tone={tone}
    >
      <button
        className="task-rail-item-link"
        onClick={onOpenDetail}
        type="button"
      >
        <div className="task-rail-item-head">
          <span className="task-rail-kind">
            <span aria-hidden className="task-rail-kind-icon">
              <CategoryIcon className="size-3.5" />
            </span>
            {CATEGORY_LABELS[task.category]}
            {orderMeta.pinned ? (
              <span className="task-rail-pin-chip">
                <IconPinned aria-hidden className="size-3" />
                {"置顶"}
              </span>
            ) : null}
          </span>
          <CardStatus kind={kind}>{STATUS_LABELS[task.status]}</CardStatus>
        </div>
        <h4 className="task-rail-title">{task.title}</h4>
        {description ? (
          <p
            className="task-rail-description"
            data-error={Boolean(task.error) || undefined}
          >
            {description}
          </p>
        ) : null}
        <CardMeta at={task.finishedAt ?? task.updatedAt}>
          {recent && provenance.laneLabel ? (
            <span className="task-rail-provenance-chip">
              {provenance.laneLabel}
            </span>
          ) : null}
          {provenance.cardId ? (
            <span className="task-rail-provenance-chip">
              {provenance.cardId}
            </span>
          ) : null}
          {task.artifacts.length > 0 ? (
            <span className="task-rail-artifacts">
              <IconPaperclip aria-hidden className="size-3.5" />
              {`${task.artifacts.length} 个附件`}
            </span>
          ) : null}
        </CardMeta>
      </button>

      <CardMoreMenu
        destructiveAction={
          !isTerminal
            ? {
                key: "cancel",
                label: "取消任务",
                Icon: IconCircleOff,
                disabled: control.isPending,
                onSelect: () => control.mutate("cancel"),
              }
            : undefined
        }
        itemId={itemId}
        onOpenDetail={onOpenDetail}
        orderMeta={orderMeta}
        primaryActions={primaryMenuActions}
        section={section}
        sectionIds={sectionIds}
        title={task.title}
      />

      {!recent && (isRunning || isPaused || isBlockedWithError) ? (
        <div className="task-rail-actions">
          {isRunning || isPaused ? (
            <Button
              disabled={control.isPending}
              mutation={control}
              mutationWhen={
                control.variables === (isPaused ? "resume" : "pause")
              }
              onClick={() => control.mutate(isPaused ? "resume" : "pause")}
              size="sm"
              variant="outline"
            >
              {isPaused ? (
                <IconPlayerPlay aria-hidden className="size-3.5" />
              ) : (
                <IconPlayerPause aria-hidden className="size-3.5" />
              )}
              {isPaused ? "继续任务" : "暂停任务"}
            </Button>
          ) : null}
          {isBlockedWithError ? (
            <Button
              disabled={control.isPending}
              mutation={control}
              mutationWhen={control.variables === "cancel"}
              onClick={() => control.mutate("cancel")}
              size="sm"
              variant="outline"
            >
              <IconX aria-hidden className="size-3.5" />
              {"取消任务"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}


/** 右栏顶部「待你确认」分区：审批中心 actionable 的确认卡片就地操作（复用共享查询缓存，不超 5 行）。 */
function RailConfirmationsSection({
  confirmRequests,
  workers,
}: {
  confirmRequests: import("../../../../shared/confirmations").ConfirmRequestView[];
  workers: WorkerView[];
}) {
  const queryClient = useQueryClient();
  const bots = useQuery(agentListQueryOptions());
  const workerTitle = useMemo(() => {
    const titles = new Map(workers.map((worker) => [worker.id, worker.title]));
    return (id: string | undefined) => (id ? titles.get(id) : undefined);
  }, [workers]);
  const botName = useMemo(() => {
    const names = new Map((bots.data ?? []).map((bot) => [bot.id, bot.name]));
    return (id: string) => names.get(id) ?? "机器人";
  }, [bots.data]);
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: confirmKeys.all });
    await queryClient.invalidateQueries({ queryKey: ["owner-workers"] });
  };
  const visible = confirmRequests.slice(0, 5);
  const overflow = confirmRequests.length - visible.length;

  return (
    <section
      aria-label="待你确认"
      className="task-rail-section"
      data-tone="warning"
      id="rail-pending-confirmations"
    >
      <div className="task-rail-section-head">
        <h3>{"待你确认"}</h3>
        <span>{`${confirmRequests.length} 项`}</span>
      </div>
      <div className="task-rail-cards relative">
        {visible.map((request) => {
          const fromWorker = workerTitle(request.workerId);
          return (
            <div key={request.id}>
              {request.workerId ? (
                <span className="task-rail-provenance-chip">
                  {`来自任务：${fromWorker ?? "后台任务"}`}
                </span>
              ) : null}
              <ConfirmRow
                botName={botName(request.agentId)}
                onDecided={refresh}
                request={request}
              />
            </div>
          );
        })}
        {overflow > 0 ? (
          <Link className="task-rail-center-link" to="/approvals">
            {`查看全部 ${confirmRequests.length} 项待确认`}
          </Link>
        ) : null}
      </div>
    </section>
  );
}

/**
 * 后台任务（delegate_task worker）精简行：状态点 + 标题 + 当前步 + 用时。
 * waiting 行内联「去确认 →」锚到待确认分区；点击主体跳回发起它的对话（parentThreadId）。
 */
function RailWorkerItem({
  worker,
  recent = false,
}: {
  worker: WorkerView;
  recent?: boolean;
}) {
  const openThread = useOpenThread();
  const [opening, setOpening] = useState(false);
  const elapsed = formatElapsed(
    Date.parse(worker.finishedAt ?? new Date().toISOString()) -
      Date.parse(worker.startedAt ?? worker.createdAt),
  );
  const dotKind = recent
    ? worker.status === "done"
      ? "success"
      : "danger"
    : worker.status === "waiting"
      ? "attention"
      : worker.status === "running"
        ? "active"
        : "paused";

  const open = async () => {
    setOpening(true);
    try {
      await openThread(worker.agentId, worker.parentThreadId);
    } finally {
      setOpening(false);
    }
  };

  return (
    <article
      className="task-rail-item"
      data-kind={recent ? "recent" : "worker"}
      data-tone={STATUS_KIND_VISUAL[dotKind].tone}
    >
      <button
        className="task-rail-item-link"
        disabled={opening}
        onClick={() => void open()}
        type="button"
      >
        <div className="task-rail-item-head">
          <span className="task-rail-kind">
            <span
              aria-hidden
              className="task-rail-worker-dot"
              data-pulse={worker.status === "waiting" || undefined}
              data-status={worker.status}
            />
            {"后台任务"}
          </span>
          <CardStatus kind={dotKind}>
            {WORKER_STATUS_ZH[worker.status]}
          </CardStatus>
        </div>
        <h4 className="task-rail-title">{worker.title}</h4>
        {worker.step ? (
          <p className="task-rail-description">{worker.step}</p>
        ) : null}
        <div className="task-rail-meta">
          <span>{elapsed}</span>
          {worker.status === "waiting" && !recent ? (
            <button
              className="task-rail-center-link"
              onClick={(event) => {
                event.stopPropagation();
                document
                  .getElementById("rail-pending-confirmations")
                  ?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
              type="button"
            >
              {"去确认 →"}
            </button>
          ) : null}
        </div>
      </button>
    </article>
  );
}

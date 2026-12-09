import { Popover } from "@base-ui/react/popover";
import {
  IconActivity,
  IconArrowUpRight,
  IconChevronDown,
  IconHistory,
  IconInbox,
  IconLayoutKanban,
  IconPlus,
  IconRefresh,
  IconSearch,
} from "@tabler/icons-react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { PageShell, PageSkeleton } from "@/components/layout/page-shell";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ContentEnter,
  SmoothCollapse,
} from "@/components/ui/motion-primitives";
import { useExternalConnection, useResizeObserver } from "@/hooks";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { smoothScrollIntoView } from "@/lib/motion";
import {
  taskCenterApi,
  taskCenterKeys,
  taskCenterSnapshotOptions,
  taskCenterWatchItemsOptions,
  taskListOptions,
} from "@/lib/task-center-api";
import { cn } from "@/lib/utils";
import {
  activeTaskCount,
  TASK_CATEGORIES,
  type TaskCapability,
  type TaskCategory,
  type TaskCenterTask,
  type TaskListView,
} from "../../../../shared/task-center";
import type { TaskWatchItem } from "../../../../shared/task-center-proactive";
import { CreateTask } from "./create-task";
import { CATEGORY_LABELS, formatExecutorLabel, taskDate } from "./labels";
import { TaskBoard } from "./task-board";
import { TaskDetail, TaskStatusBadge } from "./task-detail";
import "./task-center.css";

export type TaskCenterView = "inbox" | "board" | "active" | "history";
const views = [
  { id: "inbox", label: "收件箱", icon: IconInbox },
  { id: "board", label: "看板", icon: IconLayoutKanban },
  { id: "active", label: "进行中", icon: IconActivity },
  { id: "history", label: "历史", icon: IconHistory },
] as const;
const titles: Record<TaskCenterView, string> = {
  inbox: "等待安排的事项",
  board: "任务看板",
  active: "正在推进",
  history: "历史与交付",
};
const descriptions: Partial<Record<TaskCenterView, string>> = {
  inbox: "主动发现的待办和你交付的目标，统一在这里安排。",
  board:
    "在四列看板上统筹个人任务与本机 Markdown 路线图，点击即可交给机器人推进并自动回写成果。",
  active: "跟踪执行、等待和暂停的任务，随时查看进度或介入。",
  history: "查看已交付成果、失败原因和取消记录。",
};

export function TaskCenter({
  view,
  taskId,
  onNavigate,
  onClose,
}: {
  view: TaskCenterView;
  taskId?: string;
  onNavigate: (view: TaskCenterView, taskId?: string) => void;
  onClose?: () => void;
}) {
  const snapshot = useQuery(taskCenterSnapshotOptions());
  const { data: currentUser } = useQuery(currentUserQueryOptions());
  const isAdmin = currentUser?.role === "admin";
  const visibleViews = isAdmin
    ? views
    : views.filter((item) => item.id !== "board");
  const effectiveView: TaskCenterView =
    !isAdmin && view === "board" ? "inbox" : view;
  const queryClient = useQueryClient();
  const routerNavigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const taskView = ["inbox", "active", "history"].includes(effectiveView);
  const tasks = useInfiniteQuery(
    taskListOptions(
      {
        view: taskView ? (effectiveView as TaskListView) : "inbox",
        ...(category ? { category: category as TaskCategory } : {}),
        ...(search.trim() ? { search: search.trim() } : {}),
      },
      taskView,
    ),
  );
  const watchItemsQuery = useQuery({
    ...taskCenterWatchItemsOptions(effectiveView === "inbox"),
    retry: false,
  });
  const activeWatchItems = (watchItemsQuery.data?.watchItems ?? []).filter(
    (item) => item.status === "watching",
  );
  const navigation = useRef<HTMLElement>(null);
  const revealSelection = () => {
    const nav = navigation.current;
    if (!nav) return;
    const selected = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (!selected || nav.scrollWidth <= nav.clientWidth) return;
    smoothScrollIntoView(selected, { inline: "center", block: "nearest" });
  };
  useExternalConnection(effectiveView, () => {
    navigation.current?.closest(".page-scroll")?.scrollTo({ top: 0 });
    revealSelection();
  });
  useResizeObserver(navigation, revealSelection, true, effectiveView);
  const data = snapshot.data;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: taskCenterKeys.all });
  };
  const openTaskSettings = (
    tab: "sources" | "context" | "capabilities" = "sources",
  ) => {
    void routerNavigate({ to: "/settings/tasks", search: { tab } });
  };
  const activeCount = data ? activeTaskCount(data.counts) : 0;
  const displayed = [
    ...new Map(
      tasks.data?.pages
        .flatMap((page) => page.tasks)
        .map((item) => [item.id, item]),
    ).values(),
  ];
  const tasksFailed =
    tasks.isError || (!tasks.data && tasks.errorUpdateCount > 0);
  return (
    <PageShell
      title="任务中心"
      width="wide"
      className="tc-page"
      description="把目标交给机器人，在这里掌握进展与关键决策。"
      action={
        <div className="tc-header-actions">
          <Link
            className={buttonVariants({ variant: "ghost" })}
            search={{ tab: "sources" }}
            to="/settings/tasks"
          >
            任务设置
          </Link>
          <Button ref={createTrigger} onClick={() => setCreateOpen(true)}>
            <IconPlus />
            新建任务
          </Button>
        </div>
      }
    >
      <div className="tc-service-bar">
        <Popover.Root>
          <Popover.Trigger
            className="tc-service-state"
            data-running={data?.running ?? false}
            type="button"
          >
            <span aria-hidden />
            {data
              ? data.running
                ? "后台巡检运行中"
                : "后台巡检已停止"
              : "正在连接任务中心"}
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner
              align="start"
              className="isolate z-popover"
              sideOffset={8}
            >
              <Popover.Popup
                className="tc-service-note"
                data-slot="popover-content"
              >
                {data?.running
                  ? "后台正在按信息源设置检查待办，任务进展会显示在这里。"
                  : "保存的任务会保留，服务恢复后继续检查。"}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        {data ? (
          <span className="tc-muted">
            每人最多并行 {data.concurrency} 个任务
          </span>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          onClick={refresh}
          state={snapshot.isFetching ? "pending" : "idle"}
          feedback={{
            pending: "刷新中…",
            success: "已刷新",
            error: "刷新失败",
          }}
        >
          <IconRefresh />
          刷新
        </Button>
      </div>
      <nav ref={navigation} className="tc-nav" aria-label="任务中心分区">
        {visibleViews.map(({ id, label, icon: Icon }) => {
          const count =
            id === "inbox"
              ? (data?.counts.inbox ?? 0)
              : id === "active"
                ? activeCount
                : 0;
          return (
            <button
              key={id}
              type="button"
              aria-current={effectiveView === id ? "page" : undefined}
              aria-label={count ? `${label}，${count} 项` : label}
              className={cn("tc-nav-item", effectiveView === id && "is-active")}
              onClick={() => onNavigate(id)}
            >
              <Icon size={17} aria-hidden />
              <span>{label}</span>
              {id === "inbox" || id === "active" ? (
                <span
                  className="tc-nav-count"
                  aria-hidden="true"
                  data-empty={!count}
                >
                  {count > 99 ? "99+" : count || "0"}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>
      {snapshot.error ? (
        <div className="tc-error" role="alert">
          <strong>任务中心暂时无法加载</strong>
          <p>{snapshot.error.message}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void snapshot.refetch()}
          >
            重新连接
          </Button>
        </div>
      ) : null}
      {snapshot.isPending ? <PageSkeleton rows={4} /> : null}
      {data ? (
        <div className={cn("tc-workspace", taskId && "has-detail")}>
          <ContentEnter className="tc-main" key={effectiveView}>
            <div className="tc-section-heading">
              <h2>{titles[effectiveView]}</h2>
              {descriptions[effectiveView] ? (
                <p className="tc-muted">{descriptions[effectiveView]}</p>
              ) : null}
            </div>
            {effectiveView === "inbox" && activeWatchItems.length > 0 ? (
              <InboxWatchSummary
                items={activeWatchItems}
                onManageSources={() => openTaskSettings("sources")}
                onPromoted={refresh}
              />
            ) : null}
            {taskView ? (
              <>
                <div className="tc-filterbar">
                  <label className="tc-search">
                    <IconSearch size={17} aria-hidden />
                    <Input
                      aria-label="搜索任务"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="搜索任务和交付结果"
                      maxLength={500}
                    />
                  </label>
                  <select
                    className="tc-select"
                    aria-label="按分类筛选任务"
                    value={category}
                    onChange={(event) => setCategory(event.target.value)}
                  >
                    <option value="">全部分类</option>
                    {TASK_CATEGORIES.map((value) => (
                      <option key={value} value={value}>
                        {CATEGORY_LABELS[value]}
                      </option>
                    ))}
                  </select>
                </div>
                {tasksFailed ? (
                  <ListError
                    error={tasks.error}
                    retry={() => tasks.refetch({ throwOnError: true })}
                  />
                ) : null}
                {tasks.isPending && !tasksFailed ? (
                  <PageSkeleton rows={3} />
                ) : displayed.length ? (
                  <ul className="tc-task-list">
                    {displayed.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        selected={task.id === taskId}
                        onSelect={() => onNavigate(effectiveView, task.id)}
                      />
                    ))}
                  </ul>
                ) : !tasksFailed ? (
                  <div className="tc-empty">
                    <IconInbox size={30} aria-hidden />
                    <h3>
                      {search || category
                        ? "没有匹配的任务"
                        : effectiveView === "inbox"
                          ? "Inbox 暂时没有待办"
                          : effectiveView === "active"
                            ? "当前没有进行中的任务"
                            : "尚无历史记录"}
                    </h3>
                    <p>
                      {search || category
                        ? "换个关键词，或查看全部分类。"
                        : effectiveView === "inbox"
                          ? "添加信息源，让机器人定期发现值得推进的事项。也可以直接交付一个目标。"
                          : effectiveView === "active"
                            ? "从 Inbox 选一项开始，计划与进度会出现在这里。"
                            : "任务完成后，可以在这里重新打开成果与执行记录。"}
                    </p>
                    {effectiveView === "inbox" && !search && !category ? (
                      <Button
                        variant="outline"
                        onClick={() => openTaskSettings("sources")}
                      >
                        配置信息源
                        <IconArrowUpRight />
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {tasks.data ? (
                  <ListMore
                    shown={displayed.length}
                    total={tasks.data.pages[0]?.total ?? 0}
                    hasMore={tasks.hasNextPage}
                    loading={tasks.isFetchingNextPage}
                    onMore={() => void tasks.fetchNextPage()}
                  />
                ) : null}
              </>
            ) : null}
            {isAdmin && effectiveView === "board" ? (
              <TaskBoard
                onCloseCenter={onClose}
                onOpenSources={() => openTaskSettings("sources")}
                onOpenTask={(id) => onNavigate(effectiveView, id)}
                tasks={data.tasks}
              />
            ) : null}
          </ContentEnter>
          {taskId ? (
            <ContentEnter key={taskId}>
              <TaskDetail
                id={taskId}
                allTasks={[...data.tasks, ...displayed]}
                onClose={() => onNavigate(effectiveView)}
                onSelect={(id) => onNavigate(effectiveView, id)}
              />
            </ContentEnter>
          ) : null}
        </div>
      ) : null}
      <CreateTask
        finalFocus={createTrigger}
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(id) => {
          setCreateOpen(false);
          refresh();
          onNavigate("active", id);
        }}
      />
    </PageShell>
  );
}

function InboxWatchSummary({
  items,
  onManageSources,
  onPromoted,
}: {
  items: TaskWatchItem[];
  onManageSources: () => void;
  onPromoted: () => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(true);
  const promoteMutation = useMutation({
    mutationFn: (id: string) => taskCenterApi.promoteWatchItem(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: taskCenterKeys.watchItems,
      });
      void queryClient.invalidateQueries({ queryKey: taskCenterKeys.budget });
      void queryClient.invalidateQueries({ queryKey: taskCenterKeys.snapshot });
      void queryClient.invalidateQueries({
        queryKey: ["task-center", "tasks"],
      });
      onPromoted();
    },
  });
  const previewItems = items.slice(0, 3);
  const remainingCount = items.length - previewItems.length;

  return (
    <section
      aria-label="暂缓观察摘要"
      className="mb-4 rounded-2xl border border-border bg-[var(--glass-1)] px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          aria-expanded={open}
          className="inline-flex cursor-pointer items-center gap-1.5 py-1 text-sm font-medium text-foreground transition-colors hover:text-primary"
          onClick={() => setOpen((prev) => !prev)}
          type="button"
        >
          <IconChevronDown
            aria-hidden
            className={`size-3.5 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
          />
          <span>暂缓观察（{items.length}）</span>
        </button>
        <Button
          onClick={onManageSources}
          size="sm"
          type="button"
          variant="ghost"
        >
          前往来源设置管理
          <IconArrowUpRight />
        </Button>
      </div>
      <SmoothCollapse open={open}>
        <div className="mt-2 space-y-2 border-t border-border/70 pt-2">
          {promoteMutation.error ? (
            <p className="text-xs text-destructive" role="alert">
              {promoteMutation.error.message}
            </p>
          ) : null}
          <ul className="divide-y divide-border/60">
            {previewItems.map((item) => {
              const promoting =
                promoteMutation.isPending &&
                promoteMutation.variables === item.id;
              return (
                <li
                  className="flex flex-wrap items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
                  key={item.id}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="truncate text-sm font-medium">{item.title}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {item.reason} · 已核实 {item.checkCount} 次
                    </p>
                  </div>
                  <Button
                    disabled={promoteMutation.isPending}
                    onClick={() => promoteMutation.mutate(item.id)}
                    size="sm"
                    state={promoting ? "pending" : "idle"}
                    type="button"
                    variant="outline"
                  >
                    转入 Inbox
                  </Button>
                </li>
              );
            })}
          </ul>
          {remainingCount > 0 ? (
            <p className="text-xs text-muted-foreground">
              另有 {remainingCount} 条暂缓观察事项，可在来源设置页查看全部。
            </p>
          ) : null}
        </div>
      </SmoothCollapse>
    </section>
  );
}

function ListError({
  error,
  retry,
}: {
  error: Error | null;
  retry: () => Promise<unknown>;
}) {
  const lastError = useRef(error);
  if (error) lastError.current = error;
  const reload = useAsyncAction(retry, { errorToast: false });
  return (
    <div className="tc-error" role="alert">
      <p>{lastError.current?.message ?? "列表暂时无法加载。"}</p>
      <Button
        variant="ghost"
        state={reload.state}
        feedback="refresh"
        onClick={() => void reload.run()}
      >
        重新加载
      </Button>
    </div>
  );
}
function ListMore({
  shown,
  total,
  hasMore,
  loading,
  onMore,
}: {
  shown: number;
  total: number;
  hasMore: boolean;
  loading: boolean;
  onMore: () => void;
}) {
  if (!total) return null;
  return (
    <div className="tc-actions">
      <span className="tc-meta">
        已显示 {shown} / {total} 项
      </span>
      {hasMore ? (
        <Button variant="outline" size="sm" loading={loading} onClick={onMore}>
          加载更多
        </Button>
      ) : null}
    </div>
  );
}

function TaskRow({
  task,
  selected,
  onSelect,
}: {
  task: TaskCenterTask;
  selected: boolean;
  onSelect: () => void;
}) {
  const queryClient = useQueryClient();
  const capabilities = queryClient.getQueryData<{
    capabilities: TaskCapability[];
  }>(taskCenterKeys.capabilities)?.capabilities;
  return (
    <li>
      <button
        type="button"
        className={cn("tc-task-row", selected && "is-selected")}
        onClick={onSelect}
        aria-pressed={selected}
      >
        <span className="tc-task-level" title={`自主程度 L${task.level}`}>
          L{task.level}
        </span>
        <span className="tc-task-copy">
          <span className="tc-task-title">{task.title}</span>
          <span className="tc-task-summary">
            {task.error ?? task.summary ?? task.description}
          </span>
          <span className="tc-meta">
            {CATEGORY_LABELS[task.category]} ·{" "}
            {formatExecutorLabel(task.executor, capabilities)}
            {task.parentId ? " · 子任务" : ""}
            <span className="tc-task-date">{taskDate(task.updatedAt)}</span>
          </span>
        </span>
        <TaskStatusBadge task={task} />
      </button>
    </li>
  );
}

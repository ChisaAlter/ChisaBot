import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  TaskCenter,
  type TaskCenterView,
} from "@/components/task-center/task-center";
import { pageHead } from "@/lib/page-title";

type LegacyTaskSettingsTab = "sources" | "context" | "capabilities";
type TasksRouteView = TaskCenterView | "outbox" | LegacyTaskSettingsTab;

const EXECUTION_VIEWS = new Set<string>(["inbox", "board", "active", "history"]);
const LEGACY_SETTINGS_VIEWS = new Set<string>([
  "sources",
  "context",
  "capabilities",
]);

export const Route = createFileRoute("/_authed/_app/tasks")({
  head: () => pageHead("任务中心"),
  validateSearch: (
    search: Record<string, unknown>,
  ): { view?: TasksRouteView; task?: string } => {
    const raw = typeof search.view === "string" ? search.view : "";
    const view: TasksRouteView | undefined =
      raw === "outbox" ||
      EXECUTION_VIEWS.has(raw) ||
      LEGACY_SETTINGS_VIEWS.has(raw)
        ? (raw as TasksRouteView)
        : undefined;
    return {
      ...(view ? { view } : {}),
      ...(typeof search.task === "string" ? { task: search.task } : {}),
    };
  },
  beforeLoad: ({ search }) => {
    if (search.view === "outbox") {
      throw redirect({ to: "/approvals", replace: true });
    }
    if (search.view && LEGACY_SETTINGS_VIEWS.has(search.view)) {
      throw redirect({
        to: "/settings/tasks",
        search: { tab: search.view as LegacyTaskSettingsTab },
        replace: true,
      });
    }
  },
  loaderDeps: ({ search }) => ({ view: search.view }),
  loader: ({ context, deps }) => {
    void import("@/lib/task-center-api")
      .then(({ taskCenterSnapshotOptions, taskListOptions }) => {
        void context.queryClient.prefetchQuery(taskCenterSnapshotOptions());
        if (deps.view !== "board") {
          const view =
            deps.view === "active" || deps.view === "history"
              ? deps.view
              : "inbox";
          void context.queryClient.prefetchInfiniteQuery(
            taskListOptions({ view }),
          );
        }
      })
      .catch(() => undefined);
  },
  component: TaskCenterRoute,
});

function TaskCenterRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const activeView: TaskCenterView =
    search.view && EXECUTION_VIEWS.has(search.view)
      ? (search.view as TaskCenterView)
      : "inbox";
  return (
    <TaskCenter
      view={activeView}
      taskId={search.task}
      onNavigate={(view, task) =>
        void navigate({
          search: { view, ...(task ? { task } : {}) },
        })
      }
    />
  );
}

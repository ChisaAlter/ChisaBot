import {
  IconAdjustments,
  IconArrowUpRight,
  IconListDetails,
  IconUser,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PageShell, PageSkeleton } from "@/components/layout/page-shell";
import { CapabilitiesSettings } from "@/components/task-center/capabilities-settings";
import { ContextSettings } from "@/components/task-center/context-settings";
import { SourceSettings } from "@/components/task-center/source-settings";
import { Button, buttonVariants } from "@/components/ui/button";
import { ContentEnter } from "@/components/ui/motion-primitives";
import { pageHead } from "@/lib/page-title";
import {
  taskCenterKeys,
  taskCenterSnapshotOptions,
} from "@/lib/task-center-api";
import { cn } from "@/lib/utils";
import "@/components/task-center/task-center.css";

export type TaskSettingsTab = "sources" | "context" | "capabilities";

const TABS: readonly {
  id: TaskSettingsTab;
  label: string;
  icon: typeof IconAdjustments;
}[] = [
  { id: "sources", label: "信息源", icon: IconAdjustments },
  { id: "context", label: "我的上下文", icon: IconUser },
  { id: "capabilities", label: "工具与智能体", icon: IconListDetails },
];

const TAB_IDS = new Set<string>(TABS.map((tab) => tab.id));

export const Route = createFileRoute("/_authed/settings/tasks")({
  head: () => pageHead("任务设置"),
  validateSearch: (
    search: Record<string, unknown>,
  ): { tab?: TaskSettingsTab } => ({
    ...(typeof search.tab === "string" && TAB_IDS.has(search.tab)
      ? { tab: search.tab as TaskSettingsTab }
      : {}),
  }),
  component: TaskSettingsPage,
});

function TaskSettingsPage() {
  const { tab = "sources" } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const snapshot = useQuery(taskCenterSnapshotOptions());
  const sourceErrors =
    snapshot.data?.sources.filter((source) => source.lastStatus === "failed")
      .length ?? 0;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: taskCenterKeys.all });
  };

  return (
    <PageShell
      action={
        <Link
          className={buttonVariants({ variant: "outline", size: "sm" })}
          search={{ view: "inbox" }}
          to="/tasks"
        >
          前往任务中心
          <IconArrowUpRight />
        </Link>
      }
      className="tc-page"
      description="配置任务中心的后台巡检信息源、个人工作上下文，以及可用执行器与工具。"
      title="任务设置"
      width="wide"
    >
      <nav aria-label="任务设置分区" className="tc-nav">
        {TABS.map(({ id, label, icon: Icon }) => {
          const count = id === "sources" ? sourceErrors : 0;
          return (
            <button
              aria-current={tab === id ? "page" : undefined}
              aria-label={count ? `${label}，${count} 项异常` : label}
              className={cn("tc-nav-item", tab === id && "is-active")}
              key={id}
              onClick={() => void navigate({ search: { tab: id } })}
              type="button"
            >
              <Icon aria-hidden size={17} />
              <span>{label}</span>
              {id === "sources" ? (
                <span
                  aria-hidden="true"
                  className="tc-nav-count"
                  data-empty={!count}
                >
                  {count > 99 ? "99+" : count || "0"}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>
      <ContentEnter key={tab}>
        {tab === "sources" ? (
          snapshot.error ? (
            <div className="tc-error" role="alert">
              <strong>任务中心暂时无法加载</strong>
              <p>{snapshot.error.message}</p>
              <Button
                onClick={() => void snapshot.refetch()}
                size="sm"
                variant="outline"
              >
                重新连接
              </Button>
            </div>
          ) : snapshot.isPending || !snapshot.data ? (
            <PageSkeleton rows={4} />
          ) : (
            <SourceSettings
              onChanged={refresh}
              sources={snapshot.data.sources}
            />
          )
        ) : null}
        {tab === "context" ? <ContextSettings /> : null}
        {tab === "capabilities" ? <CapabilitiesSettings /> : null}
      </ContentEnter>
    </PageShell>
  );
}

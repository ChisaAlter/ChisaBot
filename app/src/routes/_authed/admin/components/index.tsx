import { pageHead } from "@/lib/page-title";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { AdminComponentPreview } from "@/components/component-preview";
import { PageShell, PageSkeleton } from "@/components/layout/page-shell";
import { ComputerPlaceholder } from "@/components/computer/placeholder";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { ErrorCard } from "@/components/ui/skyglass";
import { componentListQueryOptions } from "@/lib/components/queries";
import { LazyConversationToolsProvider } from "@/lib/conversations/lazy-provider";
import { requireExtra } from "@/lib/deployment/extras";
import { cn } from "@/lib/utils";

/**
 * The gallery of compiled components. Governance for any one of them is its own page, because a
 * component carries per-Bot grants, per-function grants and an editable description — more than a
 * tile can hold.
 */
export const Route = createFileRoute("/_authed/admin/components/")({
  head: () => pageHead("UI 组件"),
  // 功能精简（DESIGN.md §74）：默认隐藏，CHISABOT_EXTRAS 含 components 才能进。
  beforeLoad: requireExtra("components"),
  // 组件预览里的工具卡片要 会话客户端 上下文；它不再包整个应用，只包聊天主区（DESIGN.md §41.5），这里自己包一层，按需加载。
  component: () => (
    <LazyConversationToolsProvider>
      <RouteComponent />
    </LazyConversationToolsProvider>
  ),
});

function RouteComponent() {
  const components = useQuery(componentListQueryOptions());

  return (
    <PageShell
      description={
        "每个机器人可以回答的内容。每个已发布的组件对每个机器人可用；在此处关闭一个，该机器人将永远不会被告知。每次更改和每次拒绝都是审计中的一行。"
      }
      title={"UI 组件"}
    >
      {/*
       * Pending, error, empty, rows — in that order. Pending draws nothing rather than a
       * placeholder, and it has to come first: the empty sentence would otherwise stand there
       * asserting there are no components for as long as the fetch takes.
       */}
      {components.isPending ? (
        <PageSkeleton />
      ) : components.error ? (
        <ErrorCard
          className="mt-12"
          description="无法加载组件。"
          onRetry={() => void components.refetch()}
          title="组件读取失败"
        />
      ) : components.data?.length === 0 ? (
        <Empty className="mt-12 min-h-[30dvh] border border-dashed">
          <EmptyHeader>
            <EmptyTitle>{"尚未有组件"}</EmptyTitle>
            <EmptyDescription className="text-pretty">
              {"您的代理可以使用的组件将显示在这里。"}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="mx-auto mt-12 grid w-full max-w-2xl grid-cols-1 gap-4 md:grid-cols-2">
          {components.data?.map((component) => (
            /*
             * A real link rather than a button, so a component can be opened in a new tab the way
             * anything else addressable can. Its name comes from the title and description below:
             * the preview is `aria-hidden`, so nothing inside it reaches the accessible name.
             */
            <Link
              className="flex aspect-square flex-col overflow-hidden rounded-lg border border-border bg-card text-left outline-none transition-colors hover:border-ring focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)]"
              data-testid={`component-${component.name}`}
              key={component.name}
              params={{ name: component.name }}
              to="/admin/components/$name"
            >
              <div className="min-h-28 p-4">
                <div className="flex flex-row items-center gap-2">
                  <div
                    className={cn("inline-block size-1.5 rounded-full", {
                      "bg-muted-foreground": !component.published,
                      "bg-success": component.published,
                    })}
                  />
                  <h4 className="line-clamp-1 font-medium text-sm">
                    {component.title}
                  </h4>
                </div>
                <p className="mt-2 line-clamp-2 text-muted-foreground text-xs">
                  {component.draftDescription}
                </p>
              </div>
              <div className="relative flex-1">
                {/*
                 * The artwork is sized explicitly. Left to itself it carries a viewBox and no width
                 * or height, which resolves to the full width and a height derived from its 3:2
                 * ratio — taller than this box, and `overflow-hidden` clips at the border rather
                 * than the padding, so it escaped the inset and met the tile's corners square.
                 * `slice` crops it to whatever shape it is given instead.
                 */}
                <div className="absolute top-0 left-0 h-full w-full p-3">
                  <ComputerPlaceholder className="h-full w-full rounded-md" />
                </div>
                <div className="absolute top-0 left-0 z-10 h-full w-full p-3">
                  <AdminComponentPreview
                    kind={component.kind}
                    name={component.name}
                  />
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </PageShell>
  );
}

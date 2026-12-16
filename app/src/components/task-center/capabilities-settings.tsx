import { IconCheck, IconClock } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { AgentsRailCard } from "@/components/panels/agents-rail-card";
import {
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { taskCenterCapabilityOptions } from "@/lib/task-center-api";

const KIND_LABELS = {
  executor: "执行 Agent",
  source: "信息源",
  tool: "工具",
} as const;

export function CapabilitiesSettings() {
  const query = useQuery(taskCenterCapabilityOptions());
  if (query.isPending) return <PageSkeleton rows={3} />;
  if (query.error) {
    return (
      <ErrorCard
        action={
          <Button
            className="mt-2"
            onClick={() => void query.refetch()}
            size="sm"
            variant="outline"
          >
            {"重试"}
          </Button>
        }
        description={query.error.message}
        title="能力列表暂时无法加载"
      />
    );
  }
  const capabilities = query.data?.capabilities ?? [];
  return (
    <div className="space-y-6">
      <p className="text-sm leading-relaxed text-muted-foreground">
        {"执行器和工具的当前可用状态。任务会按实际能力与授权选择执行路径。"}
      </p>
      <AgentsRailCard />
      {(["executor", "source", "tool"] as const).map((kind) => {
        const entries = capabilities.filter((entry) => entry.kind === kind);
        return entries.length ? (
          <PageSection key={kind} title={KIND_LABELS[kind]}>
            <PageRows>
              {entries.map((entry, index) => (
                <div key={entry.id}>
                  {index > 0 ? <Separator /> : null}
                  <SettingsRow
                    actions={
                      <StatusPill tone={entry.available ? "ok" : "neutral"}>
                        {entry.available ? "可用" : "待配置"}
                      </StatusPill>
                    }
                    description={entry.detail}
                    icon={entry.available ? IconCheck : IconClock}
                    kind="control"
                    title={entry.name}
                  />
                </div>
              ))}
            </PageRows>
          </PageSection>
        ) : null;
      })}
      {!capabilities.length ? (
        <PageEmpty>{"尚未报告可用能力，请检查服务器执行器配置。"}</PageEmpty>
      ) : null}
    </div>
  );
}

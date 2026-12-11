import { IconCheck, IconClock } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { PageSkeleton } from "@/components/layout/page-shell";
import { AgentsRailCard } from "@/components/panels/agents-rail-card";
import { Button } from "@/components/ui/button";
import { ErrorCard } from "@/components/ui/skyglass";
import { taskCenterCapabilityOptions } from "@/lib/task-center-api";
import "./task-center.css";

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
            重试
          </Button>
        }
        description={query.error.message}
        title="能力列表暂时无法加载"
      />
    );
  }
  const capabilities = query.data?.capabilities ?? [];
  return (
    <div className="tc-capabilities">
      <p className="tc-muted">
        执行器和工具的当前可用状态。任务会按实际能力与授权选择执行路径。
      </p>
      <AgentsRailCard />
      {(["executor", "source", "tool"] as const).map((kind) => {
        const entries = capabilities.filter((entry) => entry.kind === kind);
        return entries.length ? (
          <section className="tc-section" key={kind}>
            <h3>
              {kind === "executor"
                ? "执行 Agent"
                : kind === "source"
                  ? "信息源"
                  : "工具"}
            </h3>
            <ul>
              {entries.map((entry) => (
                <li key={entry.id}>
                  <span className="tc-capability-icon">
                    {entry.available ? (
                      <IconCheck size={18} />
                    ) : (
                      <IconClock size={18} />
                    )}
                  </span>
                  <div>
                    <strong>{entry.name}</strong>
                    <p>{entry.detail}</p>
                  </div>
                  <span
                    className="tc-status"
                    data-status={entry.available ? "succeeded" : "paused"}
                  >
                    {entry.available ? "可用" : "待配置"}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null;
      })}
      {!capabilities.length ? (
        <p className="tc-notice">尚未报告可用能力，请检查服务器执行器配置。</p>
      ) : null}
    </div>
  );
}

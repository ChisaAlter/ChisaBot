import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { ConfirmRow } from "@/components/approvals/confirm-row";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { confirmKeys } from "@/lib/confirmations";
import { type WorkerView, workerKeys } from "@/lib/conversations/workers";
import type { ConfirmRequestView } from "../../../../shared/confirmations";

/** 右栏顶部「待你确认 / 确认跟进中」分区：审批中心 actionable 卡片就地确认与失败续跑直达父对话。 */
export function RailConfirmationsSection({
  confirmRequests,
  workers,
}: {
  confirmRequests: readonly ConfirmRequestView[];
  workers: readonly WorkerView[];
}) {
  const queryClient = useQueryClient();
  const bots = useQuery(agentListQueryOptions());
  const workersById = useMemo(
    () => new Map(workers.map((worker) => [worker.id, worker])),
    [workers],
  );
  const botName = useMemo(() => {
    const names = new Map((bots.data ?? []).map((bot) => [bot.id, bot.name]));
    return (id: string) => names.get(id) ?? "机器人";
  }, [bots.data]);

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: confirmKeys.all }),
      queryClient.invalidateQueries({ queryKey: workerKeys.owner }),
    ]);
  };

  const pendingCount = confirmRequests.filter(
    (request) => request.status === "pending",
  ).length;
  const heading =
    pendingCount === confirmRequests.length
      ? "待你确认"
      : pendingCount > 0
        ? "待你确认与跟进"
        : "确认跟进中";
  const countLabel =
    pendingCount > 0 && pendingCount < confirmRequests.length
      ? `${pendingCount} 待确认 · ${confirmRequests.length} 项`
      : `${confirmRequests.length} 项`;
  const sectionTone = pendingCount > 0 ? "warning" : "info";

  const visible = confirmRequests.slice(0, 5);
  const overflow = confirmRequests.length - visible.length;

  return (
    <section
      aria-label={heading}
      className="task-rail-section"
      data-tone={sectionTone}
      id="rail-pending-confirmations"
    >
      <div className="task-rail-section-head">
        <h3>{heading}</h3>
        <span>{countLabel}</span>
      </div>
      <div className="task-rail-cards relative">
        {visible.map((request) => {
          const matchedWorker = request.workerId
            ? workersById.get(request.workerId)
            : undefined;
          const rowTone =
            request.continuation?.state === "failed"
              ? "danger"
              : request.status === "pending"
                ? "warning"
                : "info";
          return (
            <div
              className="task-rail-item task-rail-confirm-card"
              data-tone={rowTone}
              key={request.id}
            >
              {request.workerId ? (
                <span className="task-rail-provenance-chip">
                  {`来自任务：${matchedWorker?.title ?? "后台任务"}`}
                </span>
              ) : null}
              <ConfirmRow
                botName={botName(request.agentId)}
                onDecided={refresh}
                request={request}
                threadTarget={matchedWorker?.parentThreadId ?? null}
              />
            </div>
          );
        })}
        {overflow > 0 ? (
          <Link className="task-rail-center-link" to="/approvals">
            {`查看全部 ${confirmRequests.length} 项${pendingCount > 0 ? "待确认" : "确认"}`}
          </Link>
        ) : null}
      </div>
    </section>
  );
}

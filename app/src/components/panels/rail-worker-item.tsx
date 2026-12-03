import { useContext } from "react";
import { useAsyncAction } from "@/components/ui/async-action";
import { useOpenThread } from "@/lib/channels/open-thread";
import {
  ACTIVE_WORKER,
  formatElapsed,
  WORKER_STATUS_ZH,
  type WorkerView,
} from "@/lib/conversations/workers";
import { smoothScrollIntoView } from "@/lib/motion";
import { useNow } from "@/lib/use-now";
import { CardStatus, STATUS_KIND_VISUAL } from "./rail-card-primitives";
import { RailTasksActiveContext } from "./rail-tasks-summary";

/**
 * 后台任务（delegate_task worker）精简行：状态点 + 标题 + 当前步 + 用时。
 * waiting 行的「去确认 →」放在同级 `.task-rail-actions` 内（避免嵌套 `<button>`），点击锚到待确认分区；
 * 点击主体跳回发起它的对话（parentThreadId）。
 */
export function RailWorkerItem({
  worker,
  recent = false,
}: {
  worker: WorkerView;
  recent?: boolean;
}) {
  const active = useContext(RailTasksActiveContext);
  const now = useNow(
    !recent && ACTIVE_WORKER.includes(worker.status) && active,
  );
  const openThread = useOpenThread();
  const open = useAsyncAction(
    () => openThread(worker.agentId, worker.parentThreadId),
    { errorToast: (error) => error.message },
  );

  const endMs = worker.finishedAt ? Date.parse(worker.finishedAt) : now;
  const startMs = Date.parse(worker.startedAt ?? worker.createdAt);
  const elapsed = formatElapsed(endMs - startMs);
  const dotKind = recent
    ? worker.status === "done"
      ? "success"
      : "danger"
    : worker.status === "waiting"
      ? "attention"
      : worker.status === "running"
        ? "active"
        : "paused";

  return (
    <article
      className="task-rail-item"
      data-kind={recent ? "recent" : "worker"}
      data-tone={STATUS_KIND_VISUAL[dotKind].tone}
    >
      <button
        className="task-rail-item-link"
        disabled={open.state === "pending"}
        onClick={() => void open.run()}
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
        </div>
      </button>
      {worker.status === "waiting" && !recent ? (
        <div className="task-rail-actions">
          <button
            className="task-rail-center-link"
            onClick={() =>
              smoothScrollIntoView(
                document.getElementById("rail-pending-confirmations"),
                { block: "start" },
              )
            }
            type="button"
          >
            {"去确认 →"}
          </button>
        </div>
      ) : null}
    </article>
  );
}

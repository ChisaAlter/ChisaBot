import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback } from "react";
import type { TaskCenterView } from "./task-center";

export type OpenTaskCenterTarget =
  | TaskCenterView
  | "outbox"
  | "sources"
  | "context"
  | "capabilities";
type OpenTaskCenter = (view?: OpenTaskCenterTarget, taskId?: string) => void;

/** 兼容包装：任务中心已升级为独立路由 `/tasks`，不再挂载弹层。 */
export function TaskCenterProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function useOpenTaskCenter(): OpenTaskCenter {
  const navigate = useNavigate();
  return useCallback<OpenTaskCenter>(
    (view = "inbox", taskId) => {
      if (view === "outbox") {
        void navigate({ to: "/approvals" });
        return;
      }
      if (view === "sources" || view === "context" || view === "capabilities") {
        void navigate({ to: "/settings/tasks", search: { tab: view } });
        return;
      }
      void navigate({
        to: "/tasks",
        search: { view, ...(taskId ? { task: taskId } : {}) },
      });
    },
    [navigate],
  );
}

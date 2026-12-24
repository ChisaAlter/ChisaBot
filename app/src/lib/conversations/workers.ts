import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { tryClient } from "@/lib/client";
import { objectConnectionKey } from "@/lib/connection-key";
import { useKeptVisibility } from "@/lib/kept-visible";
import { pollingInterval } from "@/lib/polling";
import type { WorkerOriginKind } from "../../../../shared/interaction-protocol";

/**
 * 后台任务（DESIGN.md §38.2；服务器 server/src/workers/service.ts）在界面上的数据：这个对话里委派过的
 * 任务、它们的状态 / 当前步骤 / 清单。有任务在跑时每 1.5 秒取一次，都结束了就停。
 */
export type WorkerStatus =
  | "queued"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "cancelled";
export type WorkerPlanStep = {
  text: string;
  status: "done" | "current" | "pending" | "blocked";
};
export type WorkerUsageSummary = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  model?: string;
  costUsd: number | null;
  hasUnpricedTurns?: boolean;
};

export type WorkerView = {
  id: string;
  title: string;
  /** 发起这个任务的对话。 */
  parentThreadId: string;
  /** 这个任务属于哪个机器人。 */
  agentId: string;
  status: WorkerStatus;
  step: string | null;
  plan: WorkerPlanStep[];
  summary: string | null;
  error: string | null;
  resultMessageId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  originKind?: WorkerOriginKind;
  demotedFromRunId?: string | null;
  demotedFromMessageId?: string | null;
  originMessageId?: string | null;
  originMessageExcerpt?: string | null;
  usage?: WorkerUsageSummary;
};

export const ACTIVE_WORKER: readonly WorkerStatus[] = [
  "queued",
  "running",
  "waiting",
];
export const workerKeys = {
  owner: ["owner-workers"] as const,
  thread: (threadId: string) => ["thread-workers", threadId] as const,
};

export function workersApi(threadId: string) {
  return `/api/conversations/threads/${encodeURIComponent(threadId)}/workers`;
}

export function useThreadWorkers(threadId: string | null | undefined) {
  const visibility = useKeptVisibility();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: workerKeys.thread(threadId ?? ""),
    enabled: Boolean(threadId),
    queryFn: async (): Promise<WorkerView[]> => {
      if (!threadId) return [];
      const response = await tryClient(workersApi(threadId));
      if (!response.ok) return [];
      return (
        ((await response.json()) as { workers?: WorkerView[] }).workers ?? []
      );
    },
    refetchInterval: pollingInterval<WorkerView[]>({
      intervalMs: (state) =>
        (state.state.data ?? []).some((worker) =>
          ACTIVE_WORKER.includes(worker.status),
        )
          ? 1500
          : false,
      enabled: () => visibility.get(),
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 1000,
  });
  const hasActiveRef = useRef(false);
  hasActiveRef.current = (query.data ?? []).some((worker) =>
    ACTIVE_WORKER.includes(worker.status),
  );
  useExternalConnection(
    threadId
      ? `workers-vis:${threadId}:${objectConnectionKey(visibility)}:${objectConnectionKey(queryClient)}`
      : false,
    () => {
      if (!threadId) return;
      let wasVisible = visibility.get();
      return visibility.subscribe(() => {
        const nowVisible = visibility.get();
        if (!wasVisible && nowVisible && hasActiveRef.current) {
          void queryClient.invalidateQueries({
            queryKey: workerKeys.thread(threadId),
          });
        }
        wasVisible = nowVisible;
      });
    },
  );
  return query;
}

/** 停止 / 补充说明。完成后立刻刷新卡片。 */
export function useWorkerAction(threadId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useCallback(
    async (workerId: string, action: "cancel" | "steer", text?: string) => {
      if (!threadId) throw new Error("no thread");
      const response = await tryClient(workersApi(threadId), {
        method: "POST",
        body: { workerId, action, ...(text ? { text } : {}) },
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error || "操作失败");
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: workerKeys.thread(threadId),
        }),
        queryClient.invalidateQueries({
          queryKey: workerKeys.owner,
        }),
      ]);
    },
    [threadId, queryClient],
  );
}

export const WORKER_RESULT_MARKER = "⟦chisabot:worker-result:";

/** 「⟦chisabot:worker-result:<id>:<status>⟧\n后台任务「标题」已完成。\n\n结果…」拆开。 */
export function parseWorkerResult(
  text: string,
): { workerId: string; status: string; headline: string; body: string } | null {
  if (!text.startsWith(WORKER_RESULT_MARKER)) return null;
  const end = text.indexOf("⟧");
  if (end < 0) return null;
  const [workerId = "", status = ""] = text
    .slice(WORKER_RESULT_MARKER.length, end)
    .split(":");
  const rest = text.slice(end + 1).replace(/^\n/, "");
  const [headline = "", ...lines] = rest.split("\n");
  // 旧结果里工人自己写进去的标记（服务器现在会剥掉）也不显示。
  const body = lines
    .join("\n")
    .replace(/⟦chisabot:[^⟧\n]{0,200}⟧[ \t]*/gu, "")
    .trim();
  return { workerId, status, headline: headline.trim(), body };
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms)) return "0 秒";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return `${minutes} 分 ${String(seconds % 60).padStart(2, "0")} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export const WORKER_STATUS_ZH: Record<WorkerStatus, string> = {
  queued: "排队中",
  running: "运行中",
  waiting: "等待你",
  done: "已完成",
  failed: "失败",
  cancelled: "已停止",
};

/** 右栏「任务」指挥中心：跨对话列出这个人全部后台任务（server /api/workers），活跃时 1.5s 轮询。 */
export function useOwnerWorkers(active = true) {
  const visibility = useKeptVisibility();
  return useQuery({
    queryKey: workerKeys.owner,
    queryFn: async (): Promise<WorkerView[]> => {
      const response = await tryClient("/api/workers");
      if (response.status === 404) return [];
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error || "无法加载后台任务");
      }
      return (
        ((await response.json()) as { workers?: WorkerView[] }).workers ?? []
      );
    },
    refetchInterval: pollingInterval<WorkerView[]>({
      intervalMs: (query) => {
        const failed =
          query.state.status === "error" ||
          (query.state.data === undefined && (query.state.errorUpdateCount ?? 0) > 0);
        if (failed) return 5_000;
        return (query.state.data ?? []).some((worker) =>
          ACTIVE_WORKER.includes(worker.status),
        )
          ? 1500
          : false;
      },
      enabled: () => active && visibility.get(),
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 1000,
  });
}

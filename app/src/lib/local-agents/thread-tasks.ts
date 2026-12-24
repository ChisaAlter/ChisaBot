import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { client } from "@/lib/client";
import { pollingInterval } from "@/lib/polling";
import {
  ACTIVE_LOCAL_TASK,
  LOCAL_AGENT_RESULT_MARKER,
  type LocalAgentLine,
  type LocalAgentTaskView,
} from "../../../../shared/local-agents";
import { LOCAL_AGENT_FALLBACK, localAgentKeys } from "./keys";

export function useThreadLocalTasks(threadId: string | null | undefined) {
  return useQuery({
    queryKey: localAgentKeys.thread(threadId ?? ""),
    enabled: Boolean(threadId),
    queryFn: ({ signal }): Promise<LocalAgentTaskView[]> =>
      client(
        `/api/local-agents/threads/${encodeURIComponent(threadId ?? "")}/tasks`,
        "tasks",
        { fallback: LOCAL_AGENT_FALLBACK, signal },
      ),
    refetchInterval: pollingInterval<LocalAgentTaskView[]>({
      intervalMs: (query) =>
        (query.state.data ?? []).some((task) =>
          ACTIVE_LOCAL_TASK.includes(task.status),
        )
          ? 1200
          : false,
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 800,
    meta: { silentError: true },
  });
}

export type FullLocalTask = LocalAgentTaskView & {
  task: string;
  transcript: LocalAgentLine[];
};

export function localTaskQueryOptions(taskId: string) {
  return queryOptions({
    queryKey: localAgentKeys.task(taskId),
    queryFn: ({ signal }): Promise<FullLocalTask> =>
      client(`/api/local-agents/tasks/${encodeURIComponent(taskId)}`, "task", {
        fallback: LOCAL_AGENT_FALLBACK,
        signal,
      }),
    staleTime: 1000,
  });
}

/** 停止 / 应用改动 / 放弃改动。完成后刷新卡片。 */
export function useLocalTaskAction(threadId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useCallback(
    async (taskId: string, action: "stop" | "apply" | "discard") => {
      const task = await client<LocalAgentTaskView>(
        `/api/local-agents/tasks/${encodeURIComponent(taskId)}/${action}`,
        "task",
        { method: "POST", fallback: LOCAL_AGENT_FALLBACK },
      );
      if (threadId)
        await queryClient.invalidateQueries({
          queryKey: localAgentKeys.thread(threadId),
        });
      await queryClient.invalidateQueries({
        queryKey: localAgentKeys.task(taskId),
      });
      return task;
    },
    [threadId, queryClient],
  );
}

export type ContinueLocalTaskInput = {
  prompt?: string;
  answers?: Record<string, string | string[]>;
  mode?: "wait" | "async";
  waitTimeoutMs?: number;
};

export type ContinueLocalTaskResult = {
  task: LocalAgentTaskView;
  timedOut?: boolean;
};

/** 同上下文多轮续接（POST /api/local-agents/tasks/:id/continue）。完成后刷新线程与任务缓存。 */
export function useContinueLocalTask(threadId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useCallback(
    async (
      taskId: string,
      input: ContinueLocalTaskInput,
    ): Promise<ContinueLocalTaskResult> => {
      const response = await client(
        `/api/local-agents/tasks/${encodeURIComponent(taskId)}/continue`,
        {
          method: "POST",
          body: input,
          fallback: LOCAL_AGENT_FALLBACK,
          ...(input.mode === "wait" ? { timeoutMs: 185_000 } : {}),
        },
      );
      const result = (await response.json()) as ContinueLocalTaskResult;
      if (threadId) {
        await queryClient.invalidateQueries({
          queryKey: localAgentKeys.thread(threadId),
        });
      }
      await queryClient.invalidateQueries({
        queryKey: localAgentKeys.task(taskId),
      });
      return result;
    },
    [threadId, queryClient],
  );
}

/** 提交 needs_input 结构化追问回答（POST /api/local-agents/tasks/:id/answer）。完成后刷新线程与任务缓存。 */
export function useAnswerLocalTask(threadId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useCallback(
    async (
      taskId: string,
      answers: Record<string, string | string[]>,
      meta: { requestId: string; attempt?: number },
    ): Promise<LocalAgentTaskView> => {
      const task = await client<LocalAgentTaskView>(
        `/api/local-agents/tasks/${encodeURIComponent(taskId)}/answer`,
        "task",
        {
          method: "POST",
          body: {
            answers,
            requestId: meta.requestId,
            ...(meta.attempt !== undefined ? { attempt: meta.attempt } : {}),
          },
          fallback: LOCAL_AGENT_FALLBACK,
        },
      );
      if (threadId) {
        await queryClient.invalidateQueries({
          queryKey: localAgentKeys.thread(threadId),
        });
      }
      await queryClient.invalidateQueries({
        queryKey: localAgentKeys.task(taskId),
      });
      return task;
    },
    [threadId, queryClient],
  );
}

/** 设备的审批（同 设置 → 设备 的「等待你审批」）：任务卡片上直接允许 / 拒绝。 */
export async function decideDeviceApproval(
  approvalId: string,
  decision: "approve" | "deny",
) {
  await client(`/api/devices/approvals/${encodeURIComponent(approvalId)}`, {
    method: "POST",
    body: { decision },
    fallback: "这个审批已经处理过或已过期。",
  });
}

/** 「⟦chisabot:local-agent-result:<id>:<status>⟧\n标题行\n\n正文」拆开。 */
export function parseLocalAgentResult(
  text: string,
): { taskId: string; status: string; headline: string; body: string } | null {
  if (!text.startsWith(LOCAL_AGENT_RESULT_MARKER)) return null;
  const end = text.indexOf("⟧");
  if (end < 0) return null;
  const [taskId = "", status = ""] = text
    .slice(LOCAL_AGENT_RESULT_MARKER.length, end)
    .split(":");
  const rest = text.slice(end + 1).replace(/^\n/, "");
  const [headline = "", ...lines] = rest.split("\n");
  return {
    taskId,
    status,
    headline: headline.trim(),
    body: lines.join("\n").trim(),
  };
}

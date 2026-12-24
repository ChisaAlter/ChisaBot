import {
  type QueryClient,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import { continuationIsActive } from "@/lib/chat/continuation";
import { client } from "@/lib/client";
import { objectConnectionKey } from "@/lib/connection-key";
import { useKeptVisibility } from "@/lib/kept-visible";
import { pollingInterval } from "@/lib/polling";
import type {
  ConfirmCategory,
  ConfirmMode,
  ConfirmPrefView,
  ConfirmRequestView,
  ConfirmRuleView,
} from "../../../shared/confirmations";

const confirmationIsUnsettled = (request: ConfirmRequestView) =>
  request.status === "pending" || continuationIsActive(request.continuation);

/** 确认卡片 + 审批偏好（DESIGN.md §58）。 */
export const confirmKeys = {
  all: ["confirmations"] as const,
  pages: ["confirmations", "page"] as const,
  prefs: ["confirmations", "prefs"] as const,
  recent: ["confirmations", "recent"] as const,
  threads: ["confirmations", "thread"] as const,
  thread: (threadId: string) => ["confirmations", "thread", threadId] as const,
};

export function invalidateConfirmationRequests(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: confirmKeys.pages });
  void queryClient.invalidateQueries({ queryKey: confirmKeys.recent });
  void queryClient.invalidateQueries({ queryKey: confirmKeys.threads });
}

export function confirmPrefsQueryOptions() {
  return queryOptions({
    queryKey: confirmKeys.prefs,
    queryFn: async ({
      signal,
    }): Promise<{ prefs: ConfirmPrefView[]; rules: ConfirmRuleView[] }> => {
      const response = await client("/api/confirmations/prefs", {
        fallback: "无法加载审批偏好",
        signal,
      });
      return response.json();
    },
    refetchOnWindowFocus: "always",
  });
}

export function recentConfirmationsQueryOptions(options?: {
  poll?: boolean | (() => boolean);
}) {
  const poll = options?.poll ?? true;
  return queryOptions({
    queryKey: confirmKeys.recent,
    queryFn: ({ signal }): Promise<ConfirmRequestView[]> =>
      loadConfirmations({ limit: 20 }, signal),
    refetchInterval: pollingInterval<ConfirmRequestView[]>({
      intervalMs: (query) =>
        (query.state.data ?? []).some(confirmationIsUnsettled) ? 2000 : false,
      enabled: poll,
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
  });
}

type ConfirmationsPage = {
  requests: ConfirmRequestView[];
  nextCursor: string | null;
};

export function useConfirmationPage(view: "recent" | "actionable") {
  const cache = useQueryClient();
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const query = useQuery(
    confirmationPageQueryOptions({ view, cursor: cursors.at(-1) }),
  );
  const nextCursor = query.data?.nextCursor;
  return {
    query,
    pageNumber: cursors.length,
    previous:
      cursors.length > 1
        ? async () => {
            await cache.fetchQuery(
              confirmationPageQueryOptions({ view, cursor: cursors.at(-2) }),
            );
            setCursors((current) => current.slice(0, -1));
          }
        : undefined,
    next: nextCursor
      ? async () => {
          await cache.fetchQuery(
            confirmationPageQueryOptions({ view, cursor: nextCursor }),
          );
          setCursors((current) => [...current, nextCursor]);
        }
      : undefined,
  };
}

export function confirmationPageQueryOptions(options: {
  view: "recent" | "actionable";
  cursor?: string;
  limit?: number;
  threadId?: string;
  poll?: boolean;
}) {
  const { poll = true, ...pageOptions } = options;
  return queryOptions({
    queryKey: [...confirmKeys.pages, pageOptions] as const,
    queryFn: ({ signal }) => loadConfirmationPage(pageOptions, signal),
    refetchInterval: pollingInterval<ConfirmationsPage>({
      intervalMs: (query) => {
        const failed =
          query.state.status === "error" ||
          (query.state.data === undefined && (query.state.errorUpdateCount ?? 0) > 0);
        if (failed) return 5_000;
        return Array.isArray(query.state.data?.requests) &&
          query.state.data.requests.some(confirmationIsUnsettled)
          ? 2000
          : false;
      },
      enabled: poll,
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
    staleTime: 1000,
  });
}

async function loadConfirmationPage(
  options: {
    view: "recent" | "actionable";
    cursor?: string;
    limit?: number;
    threadId?: string;
  },
  signal: AbortSignal,
): Promise<ConfirmationsPage> {
  const params = new URLSearchParams({ limit: String(options.limit ?? 50) });
  if (options.threadId) params.set("thread", options.threadId);
  if (options.view === "actionable") params.set("view", options.view);
  if (options.cursor) params.set("cursor", options.cursor);
  const response = await client(`/api/confirmations/requests?${params}`, {
    fallback: "无法加载确认状态",
    signal,
  });
  const raw = (await response.json()) as Partial<ConfirmationsPage> | null;
  return {
    requests: Array.isArray(raw?.requests) ? raw.requests : [],
    nextCursor: typeof raw?.nextCursor === "string" ? raw.nextCursor : null,
  };
}

/** Keep recent history bounded. Pending confirmations must be reachable even with a long queue. */
async function loadConfirmations(
  options: { threadId?: string; limit: number },
  signal: AbortSignal,
): Promise<ConfirmRequestView[]> {
  const [recent, outstanding] = await Promise.all([
    loadConfirmationPage({ ...options, view: "recent" }, signal),
    loadConfirmationPage({ ...options, view: "actionable", limit: 100 }, signal),
  ]);
  let cursor = outstanding.nextCursor;
  while (cursor) {
    const page = await loadConfirmationPage({ ...options, view: "actionable", limit: 100, cursor }, signal);
    outstanding.requests.push(...page.requests);
    cursor = page.nextCursor;
  }
  const merged = new Map(
    [...recent.requests, ...outstanding.requests].map((request) => [
      request.id,
      request,
    ]),
  );
  return [...merged.values()].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
}
/**
 * 一段对话里的确认卡片。有卡片在等、或有工具调用还没结果（卡片可能马上出现）时每 1.5 秒取一次；
 * 其余时候只在打开 / 回到窗口时取。所有设备读同一份，所以在手机上点了确认，电脑上的卡片也会跟着变。
 */
export function useThreadConfirmations(
  threadId: string | null | undefined,
  watching: boolean,
) {
  const visibility = useKeptVisibility();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: confirmKeys.thread(threadId ?? ""),
    enabled: Boolean(threadId),
    queryFn: ({ signal }): Promise<ConfirmRequestView[]> =>
      threadId
        ? loadConfirmations({ threadId, limit: 100 }, signal)
        : Promise.resolve([]),
    refetchInterval: pollingInterval<ConfirmRequestView[]>({
      intervalMs: (state) =>
        watching || (state.state.data ?? []).some(confirmationIsUnsettled)
          ? 1500
          : false,
      enabled: () => visibility.get(),
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 1000,
  });
  const needsPollRef = useRef(false);
  needsPollRef.current =
    watching || (query.data ?? []).some(confirmationIsUnsettled);
  useExternalConnection(
    threadId
      ? `confirm-vis:${threadId}:${objectConnectionKey(visibility)}:${objectConnectionKey(queryClient)}`
      : false,
    () => {
      if (!threadId) return;
      let wasVisible = visibility.get();
      return visibility.subscribe(() => {
        const nowVisible = visibility.get();
        if (!wasVisible && nowVisible && needsPollRef.current) {
          void queryClient.invalidateQueries({
            queryKey: confirmKeys.thread(threadId),
          });
        }
        wasVisible = nowVisible;
      });
    },
  );
  return query;
}

export type BulkConfirmationDecisionItem = {
  id: string;
  ok: boolean;
  status?: ConfirmRequestView["status"];
  error?: string;
};

export type BulkConfirmationDecisionResult = {
  results: BulkConfirmationDecisionItem[];
  succeeded: number;
  failed: number;
};

export async function bulkDecideConfirmations(
  ids: string[],
  decision: "approve" | "deny",
): Promise<BulkConfirmationDecisionResult> {
  const response = await client("/api/confirmations/requests/bulk", {
    method: "POST",
    body: { ids, decision },
    fallback:
      decision === "approve" ? "批量确认失败，请重试" : "批量取消失败，请重试",
  });
  return response.json();
}

export function decideConfirmation(
  id: string,
  decision: "approve" | "deny",
): Promise<ConfirmRequestView> {
  return client(
    `/api/confirmations/requests/${encodeURIComponent(id)}`,
    "request",
    {
      method: "POST",
      body: { decision },
      fallback:
        decision === "approve" ? "确认失败，请重试" : "取消失败，请重试",
    },
  );
}

export function retryConfirmation(id: string): Promise<ConfirmRequestView> {
  return client(
    `/api/confirmations/requests/${encodeURIComponent(id)}/retry`,
    "request",
    {
      method: "POST",
      fallback: "继续处理未能提交，请重试",
    },
  );
}

export function setConfirmPref(
  category: ConfirmCategory,
  mode: ConfirmMode,
  note?: string | null,
): Promise<ConfirmPrefView> {
  return client(`/api/confirmations/prefs/${category}`, "pref", {
    method: "PUT",
    body: { mode, ...(note !== undefined ? { note } : {}) },
    fallback: "保存失败，请重试",
  });
}

export function addConfirmRule(input: {
  text: string;
  category: ConfirmCategory;
  mode: ConfirmMode;
  keywords?: string[];
}): Promise<ConfirmRuleView> {
  return client("/api/confirmations/rules", "rule", {
    method: "POST",
    body: input,
    fallback: "添加失败，请重试",
  });
}

export async function deleteConfirmRule(id: string) {
  await client(`/api/confirmations/rules/${encodeURIComponent(id)}`, {
    method: "DELETE",
    fallback: "删除失败，请重试",
  });
}

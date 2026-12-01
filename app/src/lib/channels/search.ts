/**
 * 会话全文搜索（FIX-03 / CB-106 / CB-157）：
 * Ctrl+K 除本地标题 / 摘要 / 最近消息与机器人列表外，还会经防抖与可取消请求检索服务端
 * 1:1 可见消息、群聊消息与分页外会话元数据。
 */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTimeout } from "@/hooks";
import { client } from "@/lib/client";

export const CHANNEL_SEARCH_DEBOUNCE_MS = 200;

export type ChannelSearchHit = {
  channelId: string;
  threadId: string;
  name: string;
  summary: string | null;
  snippet: string;
  highlight: { start: number; end: number };
  messageId: string | null;
  role: string | null;
  /** 旧服务器没有这些字段（CB-106 / CB-157 新增）。 */
  agentId?: string | null;
  agentIds?: string[];
  matchKind?: "message" | "metadata";
  updatedAt?: string | null;
};

export const channelSearchKeys = {
  all: ["channels", "search"] as const,
  query: (q: string) => ["channels", "search", q] as const,
};

export async function searchChannelMessages(
  query: string,
  options?: { signal?: AbortSignal },
): Promise<ChannelSearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const response = await client(
    `/api/channels/search?q=${encodeURIComponent(q)}`,
    {
      fallback: "搜索失败",
      signal: options?.signal,
    },
  );
  const body = (await response.json()) as { hits?: ChannelSearchHit[] };
  return body.hits ?? [];
}

export function useChannelMessageSearch(
  query: string,
  debounceMs = CHANNEL_SEARCH_DEBOUNCE_MS,
) {
  const trimmed = query.trim();
  const immediate = trimmed.length === 0 || debounceMs <= 0;
  const [debounced, setDebounced] = useState(() => (immediate ? trimmed : ""));
  if (immediate && debounced !== trimmed) {
    setDebounced(trimmed);
  }
  const pendingDebounce = !immediate && debounced !== trimmed;
  useTimeout(
    () => setDebounced(trimmed),
    pendingDebounce ? debounceMs : null,
    trimmed,
  );
  const activeQuery = immediate ? trimmed : debounced;
  // 正在继续键入（防抖窗口内）立即切离旧 queryKey，让 React Query 因旧 query 失去 observer 而同步中止在飞请求。
  const effectiveQuery = pendingDebounce ? "" : activeQuery;
  const result = useQuery({
    queryKey: channelSearchKeys.query(effectiveQuery),
    queryFn: ({ signal }) => searchChannelMessages(effectiveQuery, { signal }),
    enabled: effectiveQuery.length > 0,
    staleTime: 15_000,
  });
  return {
    ...result,
    /** 防抖等待中或网络请求在飞：避免界面在输入中途过早闪出空状态。 */
    isSearching: pendingDebounce || result.isFetching,
    debouncedQuery: effectiveQuery,
  };
}

/** 把 snippet 按 highlight 拆成三段，中间那段画高亮。 */
export function highlightParts(
  snippet: string,
  highlight: { start: number; end: number } | undefined,
): { before: string; match: string; after: string } {
  if (!highlight || highlight.start < 0 || highlight.end <= highlight.start) {
    return { before: snippet, match: "", after: "" };
  }
  const start = Math.max(0, Math.min(snippet.length, highlight.start));
  const end = Math.max(start, Math.min(snippet.length, highlight.end));
  return {
    before: snippet.slice(0, start),
    match: snippet.slice(start, end),
    after: snippet.slice(end),
  };
}

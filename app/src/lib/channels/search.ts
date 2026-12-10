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

export type ChannelSearchFilters = {
  channelId?: string | null;
  agentId?: string | null;
  role?: "user" | "assistant" | null;
  from?: string | null;
  to?: string | null;
  limit?: number;
  multiHit?: boolean;
};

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
  createdAt?: string | null;
  approximateTimestamp?: boolean;
  channelMatchCount?: number;
};

export type ChannelThreadSearchHit = {
  messageId: string | null;
  snippet: string;
  highlight: { start: number; end: number };
  role: string;
  agentId: string | null;
  createdAt: string | null;
  approximateTimestamp?: boolean;
};

export type ChannelThreadSearchResponse = {
  hits: ChannelThreadSearchHit[];
  total: number;
  hasMore: boolean;
  backfillComplete: boolean;
};

function normalizeFilters(filters?: ChannelSearchFilters) {
  return {
    channelId: filters?.channelId?.trim() || "",
    agentId: filters?.agentId?.trim() || "",
    role: filters?.role || "",
    from: filters?.from?.trim() || "",
    to: filters?.to?.trim() || "",
    limit: filters?.limit ?? 0,
    multiHit: Boolean(filters?.multiHit),
  };
}

export function buildChannelSearchQueryString(
  query: string,
  filters?: ChannelSearchFilters,
): string {
  const params = new URLSearchParams();
  params.set("q", query.trim());
  const normalized = normalizeFilters(filters);
  if (normalized.channelId) params.set("channelId", normalized.channelId);
  if (normalized.agentId) params.set("agentId", normalized.agentId);
  if (normalized.role) params.set("role", normalized.role);
  if (normalized.from) params.set("from", normalized.from);
  if (normalized.to) params.set("to", normalized.to);
  if (normalized.limit > 0) params.set("limit", String(normalized.limit));
  if (normalized.multiHit) params.set("multiHit", "1");
  return params.toString();
}

export const channelSearchKeys = {
  all: ["channels", "search"] as const,
  query: (q: string, filters?: ChannelSearchFilters) =>
    ["channels", "search", q, normalizeFilters(filters)] as const,
  thread: (channelId: string, q: string) =>
    ["channels", "thread-search", channelId, q] as const,
};

export async function searchChannelMessages(
  query: string,
  filtersOrOptions?: ChannelSearchFilters | { signal?: AbortSignal },
  options?: { signal?: AbortSignal },
): Promise<ChannelSearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const hasSignalOnly =
    filtersOrOptions !== undefined &&
    "signal" in filtersOrOptions &&
    !("channelId" in filtersOrOptions) &&
    !("agentId" in filtersOrOptions) &&
    !("role" in filtersOrOptions) &&
    !("from" in filtersOrOptions) &&
    !("to" in filtersOrOptions) &&
    !("limit" in filtersOrOptions) &&
    !("multiHit" in filtersOrOptions);
  const filters = hasSignalOnly
    ? undefined
    : (filtersOrOptions as ChannelSearchFilters | undefined);
  const signal = hasSignalOnly
    ? (filtersOrOptions as { signal?: AbortSignal }).signal
    : options?.signal;
  const qs = buildChannelSearchQueryString(q, filters);
  const response = await client(`/api/channels/search?${qs}`, {
    fallback: "搜索失败",
    signal,
  });
  const body = (await response.json()) as { hits?: ChannelSearchHit[] };
  return body.hits ?? [];
}

export async function searchChannelThreadMessages(
  channelId: string,
  query: string,
  options?: { limit?: number; offset?: number; signal?: AbortSignal },
): Promise<ChannelThreadSearchResponse> {
  const q = query.trim();
  if (!q || !channelId.trim()) {
    return { hits: [], total: 0, hasMore: false, backfillComplete: true };
  }
  const params = new URLSearchParams();
  params.set("q", q);
  if (options?.limit !== undefined) params.set("limit", String(options.limit));
  if (options?.offset !== undefined)
    params.set("offset", String(options.offset));
  const response = await client(
    `/api/channels/${encodeURIComponent(channelId)}/search?${params.toString()}`,
    {
      fallback: "对话内搜索失败",
      signal: options?.signal,
    },
  );
  const body = (await response.json()) as Partial<ChannelThreadSearchResponse>;
  return {
    hits: Array.isArray(body.hits) ? body.hits : [],
    total: typeof body.total === "number" ? body.total : 0,
    hasMore: body.hasMore === true,
    backfillComplete: body.backfillComplete !== false,
  };
}

export function useChannelMessageSearch(
  query: string,
  filters?: ChannelSearchFilters,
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
    queryKey: channelSearchKeys.query(effectiveQuery, filters),
    queryFn: ({ signal }) =>
      searchChannelMessages(effectiveQuery, filters, { signal }),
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

export function useChannelInThreadSearch(
  channelId: string | undefined,
  query: string,
  debounceMs = CHANNEL_SEARCH_DEBOUNCE_MS,
) {
  const trimmed = query.trim();
  const targetChannelId = channelId?.trim() ?? "";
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
  const effectiveQuery = pendingDebounce ? "" : activeQuery;
  const result = useQuery({
    queryKey: channelSearchKeys.thread(targetChannelId, effectiveQuery),
    queryFn: ({ signal }) =>
      searchChannelThreadMessages(targetChannelId, effectiveQuery, {
        limit: 100,
        signal,
      }),
    enabled: targetChannelId.length > 0 && effectiveQuery.length > 0,
    staleTime: 15_000,
    retry: false,
  });
  return {
    ...result,
    isSearching:
      targetChannelId.length > 0 &&
      trimmed.length > 0 &&
      (pendingDebounce || result.isFetching),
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

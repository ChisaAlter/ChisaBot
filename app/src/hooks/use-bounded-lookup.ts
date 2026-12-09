import { useCallback, useState } from "react";
import { useKeptVisible } from "@/lib/kept-visible";
import { useTimeout } from "./use-timers";

/** 刚委派的任务最多补查次数：防止历史已清理的孤儿 ID 陷入无限重试死循环。 */
export const DEFAULT_MAX_LOOKUP_RETRIES = 6;
export const DEFAULT_LOOKUP_RETRY_DELAY_MS = 400;

export type BoundedLookupStatus = "loading" | "found" | "not-found" | "error";

export type BoundedLookupQueryLike = {
  isError: boolean;
  error?: unknown;
  fetchStatus: "fetching" | "paused" | "idle";
  refetch: () => Promise<unknown> | unknown;
};

export type UseBoundedLookupOptions<T> = {
  id: string | undefined;
  items: readonly T[] | undefined;
  query: BoundedLookupQueryLike;
  findItem?: (item: T, id: string) => boolean;
  enabled?: boolean;
  maxRetries?: number;
  retryDelayMs?: number;
};

export type BoundedLookupResult<T> =
  | {
      status: "found";
      item: T;
      error: undefined;
      attempts: number;
      retry: () => void;
    }
  | {
      status: "loading";
      item: undefined;
      error: undefined;
      attempts: number;
      retry: () => void;
    }
  | {
      status: "not-found";
      item: undefined;
      error: undefined;
      attempts: number;
      retry: () => void;
    }
  | {
      status: "error";
      item: undefined;
      error: unknown;
      attempts: number;
      retry: () => void;
    };

function defaultFindById<T>(item: T, id: string): boolean {
  return (
    typeof item === "object" &&
    item !== null &&
    "id" in item &&
    (item as { id?: unknown }).id === id
  );
}

/**
 * 有界缺失补查 Hook：
 * - 通过 `useKeptVisible()` 在页签/保活频道不可见时自动暂停轮询；
 * - 目标记录缺失时最多按 `retryDelayMs` 重试 `maxRetries`（默认 6）次后停止，进入 `"not-found"`；
 * - 查询报错时立即停止轮询，进入 `"error"`；
 * - 返回 `retry()`，将重试计数归零并立刻触发 `query.refetch()`。
 */
export function useBoundedLookup<T>({
  id,
  items,
  query,
  findItem = defaultFindById,
  enabled = true,
  maxRetries = DEFAULT_MAX_LOOKUP_RETRIES,
  retryDelayMs = DEFAULT_LOOKUP_RETRY_DELAY_MS,
}: UseBoundedLookupOptions<T>): BoundedLookupResult<T> {
  const keptVisible = useKeptVisible();
  const [retryState, setRetryState] = useState<{
    id: string | undefined;
    attempts: number;
    epoch: number;
    holdStatus: "error" | "not-found" | null;
    holdError: unknown;
  }>(() => ({
    id,
    attempts: 0,
    epoch: 0,
    holdStatus: null,
    holdError: undefined,
  }));

  if (retryState.id !== id) {
    setRetryState((prev) => ({
      id,
      attempts: 0,
      epoch: prev.epoch + 1,
      holdStatus: null,
      holdError: undefined,
    }));
  }

  const attempts = retryState.id === id ? retryState.attempts : 0;
  const epoch = retryState.epoch;
  const holdStatus = retryState.id === id ? retryState.holdStatus : null;
  const holdError = retryState.id === id ? retryState.holdError : undefined;
  const item = id ? items?.find((candidate) => findItem(candidate, id)) : undefined;

  const shouldRetryMissing =
    enabled &&
    keptVisible &&
    Boolean(id) &&
    items !== undefined &&
    item === undefined &&
    !query.isError &&
    query.fetchStatus === "idle" &&
    attempts < maxRetries;

  const refetch = query.refetch;
  useTimeout(
    () => {
      setRetryState((prev) =>
        prev.id === id
          ? {
              id,
              attempts: prev.attempts + 1,
              epoch: prev.epoch,
              holdStatus: null,
              holdError: undefined,
            }
          : {
              id,
              attempts: 1,
              epoch: prev.epoch + 1,
              holdStatus: null,
              holdError: undefined,
            },
      );
      void refetch();
    },
    shouldRetryMissing ? retryDelayMs : null,
    `${id ?? ""}:${attempts}:${epoch}`,
  );

  const isTerminalNotFound =
    !query.isError && items !== undefined && attempts >= maxRetries;
  const nextHoldStatus: "error" | "not-found" | null = query.isError
    ? "error"
    : isTerminalNotFound
      ? "not-found"
      : null;
  const retry = useCallback(() => {
    setRetryState((prev) => ({
      id,
      attempts: 0,
      epoch: prev.epoch + 1,
      holdStatus: nextHoldStatus,
      holdError: query.isError ? query.error : undefined,
    }));
    void refetch();
  }, [id, nextHoldStatus, query.error, query.isError, refetch]);

  if (item !== undefined) {
    return {
      status: "found",
      item,
      error: undefined,
      attempts,
      retry,
    };
  }

  if (!enabled || !id) {
    return {
      status: "loading",
      item: undefined,
      error: undefined,
      attempts,
      retry,
    };
  }

  if (query.isError) {
    return {
      status: "error",
      item: undefined,
      error: query.error,
      attempts,
      retry,
    };
  }

  if (attempts === 0 && query.fetchStatus === "fetching" && holdStatus !== null) {
    if (holdStatus === "error") {
      return {
        status: "error",
        item: undefined,
        error: holdError,
        attempts,
        retry,
      };
    }
    return {
      status: "not-found",
      item: undefined,
      error: undefined,
      attempts,
      retry,
    };
  }

  if (isTerminalNotFound) {
    return {
      status: "not-found",
      item: undefined,
      error: undefined,
      attempts,
      retry,
    };
  }

  if (query.fetchStatus === "fetching") {
    return {
      status: "loading",
      item: undefined,
      error: undefined,
      attempts,
      retry,
    };
  }

  return {
    status: "loading",
    item: undefined,
    error: undefined,
    attempts,
    retry,
  };
}

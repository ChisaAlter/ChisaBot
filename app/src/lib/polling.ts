/**
 * Shared polling policy for React Query `refetchInterval` callbacks.
 *
 * - Enforces a minimum interval so no screen can hammer the API faster than 1.5 s.
 * - Backs off exponentially on consecutive fetch failures, capped at 60 s, and resets
 *   to the base interval as soon as a request succeeds.
 * - Keeps the interval scheduled while the tab is hidden; callers pair it with
 *   `refetchIntervalInBackground: false` so React Query pauses fetches in the background
 *   and resumes automatically when the tab becomes visible again.
 */
export const POLL_MIN_INTERVAL_MS = 1_500;
export const POLL_MAX_BACKOFF_MS = 60_000;
export const POLL_MAX_BACKOFF_EXPONENT = 4;

export type PollingQuery<TData = unknown> = {
  state: {
    fetchFailureCount: number;
    data?: TData;
    status?: string;
    errorUpdateCount?: number;
    dataUpdateCount?: number;
  };
};

export type PollingIntervalOptions<TData = unknown> = {
  /** Base interval, or a function returning the interval for the current query state. */
  intervalMs:
    | number
    | false
    | ((query: PollingQuery<TData>) => number | false);
  /** Optional gate; false pauses polling. */
  enabled?: boolean | (() => boolean);
  /** Cap for exponential failure backoff. Defaults to 60 s. */
  maxBackoffMs?: number;
};

export function nextPollDelay(
  baseMs: number,
  failureCount: number,
  maxBackoffMs = POLL_MAX_BACKOFF_MS,
): number {
  const base =
    Number.isFinite(baseMs) && baseMs > 0
      ? Math.max(POLL_MIN_INTERVAL_MS, Math.floor(baseMs))
      : POLL_MIN_INTERVAL_MS;
  const failures = Number.isFinite(failureCount)
    ? Math.max(0, Math.floor(failureCount))
    : 0;
  if (failures === 0) return base;
  const cap = Math.max(
    base,
    Number.isFinite(maxBackoffMs) && maxBackoffMs > 0
      ? Math.floor(maxBackoffMs)
      : POLL_MAX_BACKOFF_MS,
  );
  const delay = base * 2 ** Math.min(failures, POLL_MAX_BACKOFF_EXPONENT);
  return Math.min(delay, cap);
}

export function pollingInterval(options: {
  intervalMs: number | false;
  enabled?: boolean | (() => boolean);
  maxBackoffMs?: number;
}): (query: PollingQuery<unknown>) => number | false;
export function pollingInterval<TData>(
  options: PollingIntervalOptions<TData>,
): (query: PollingQuery<TData>) => number | false;
export function pollingInterval<TData>(
  options: PollingIntervalOptions<TData>,
): (query: PollingQuery<TData>) => number | false {
  const {
    intervalMs,
    enabled = true,
    maxBackoffMs = POLL_MAX_BACKOFF_MS,
  } = options;
  return (query) => {
    if (typeof enabled === "function" ? !enabled() : !enabled) return false;
    const base =
      typeof intervalMs === "function" ? intervalMs(query) : intervalMs;
    if (base === false) return false;
    return nextPollDelay(base, query.state.fetchFailureCount, maxBackoffMs);
  };
}

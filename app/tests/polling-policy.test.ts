import { afterEach, describe, expect, test } from "bun:test";
import {
  nextPollDelay,
  POLL_MAX_BACKOFF_MS,
  POLL_MIN_INTERVAL_MS,
  type PollingQuery,
  pollingInterval,
} from "../src/lib/polling";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: state === "hidden",
  });
}

function query<TData = unknown>(
  data: TData | undefined,
  fetchFailureCount = 0,
): PollingQuery<TData> {
  return {
    state: {
      fetchFailureCount,
      data,
      status: fetchFailureCount > 0 && data === undefined ? "error" : "success",
    },
  };
}

afterEach(() => {
  setVisibility("visible");
});

describe("polling policy", () => {
  test("enforces a minimum interval and backs off exponentially on failures", () => {
    expect(POLL_MIN_INTERVAL_MS).toBe(1_500);
    expect(nextPollDelay(500, 0)).toBe(POLL_MIN_INTERVAL_MS);
    expect(nextPollDelay(5_000, 0)).toBe(5_000);
    expect(nextPollDelay(5_000, 1)).toBe(10_000);
    expect(nextPollDelay(5_000, 2)).toBe(20_000);
    expect(nextPollDelay(5_000, 3)).toBe(40_000);
    expect(nextPollDelay(5_000, 4)).toBe(POLL_MAX_BACKOFF_MS);
    expect(nextPollDelay(5_000, 99)).toBe(POLL_MAX_BACKOFF_MS);
    expect(nextPollDelay(30_000, 1)).toBe(POLL_MAX_BACKOFF_MS);
    expect(nextPollDelay(5_000, 2, 12_000)).toBe(12_000);
    expect(nextPollDelay(Number.NaN, 0)).toBe(POLL_MIN_INTERVAL_MS);
  });

  test("pauses when disabled and keeps the interval scheduled while hidden", () => {
    setVisibility("visible");
    const constant = pollingInterval({ intervalMs: 5_000 });
    expect(constant(query(undefined))).toBe(5_000);
    expect(constant(query(undefined, 2))).toBe(20_000);

    const gated = pollingInterval({
      intervalMs: 5_000,
      enabled: () => false,
    });
    expect(gated(query(undefined))).toBe(false);

    const disabled = pollingInterval({ intervalMs: 5_000, enabled: false });
    expect(disabled(query(undefined))).toBe(false);

    // Returning false while hidden would clear React Query's interval and never resume
    // for queries without refetchOnWindowFocus; refetchIntervalInBackground pauses fetches.
    setVisibility("hidden");
    expect(constant(query(undefined))).toBe(5_000);
  });

  test("supports dynamic intervals and applies backoff on top", () => {
    setVisibility("visible");
    const dynamic = pollingInterval<{ active: boolean }>({
      intervalMs: (current) => (current.state.data?.active ? 2_000 : false),
    });
    expect(dynamic(query({ active: false }))).toBe(false);
    expect(dynamic(query({ active: true }))).toBe(2_000);
    expect(dynamic(query({ active: true }, 2))).toBe(8_000);
  });
});

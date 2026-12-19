import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  flushThreadNow,
  resetStreamFlushForTest,
  scheduleThreadFlush,
} from "@/lib/chat/stream-flush";
import {
  getPerfSummary,
  installPerfTelemetry,
  isPerfTelemetryEnabled,
  markComposerInput,
  markRouteSwitchEnd,
  markRouteSwitchStart,
  PERF_RING_CAPACITY,
  PERF_TELEMETRY_STORAGE_KEY,
  recordRoutePreload,
  recordStreamFlush,
  resetPerfMetricsForTest,
} from "@/lib/perf/metrics";

describe("opt-in perf telemetry (metrics.ts)", () => {
  const savedMark = performance.mark;
  const savedMeasure = performance.measure;
  const savedNow = performance.now;
  const savedPerfObserver = globalThis.PerformanceObserver;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancelRaf = globalThis.cancelAnimationFrame;

  let marks: string[] = [];
  let measures: Array<{ name: string; options?: unknown }> = [];
  let fakeNow = 100;

  beforeEach(() => {
    marks = [];
    measures = [];
    fakeNow = 100;
    localStorage.removeItem(PERF_TELEMETRY_STORAGE_KEY);
    resetStreamFlushForTest();
    resetPerfMetricsForTest();

    performance.mark = ((name: string) => {
      marks.push(name);
      return { name, entryType: "mark", startTime: fakeNow, duration: 0 };
    }) as typeof performance.mark;
    performance.measure = ((name: string, options?: unknown) => {
      measures.push({ name, options });
      return { name, entryType: "measure", startTime: fakeNow, duration: 0 };
    }) as typeof performance.measure;
    performance.now = () => fakeNow;
  });

  afterEach(() => {
    localStorage.removeItem(PERF_TELEMETRY_STORAGE_KEY);
    resetPerfMetricsForTest();
    resetStreamFlushForTest();
    performance.mark = savedMark;
    performance.measure = savedMeasure;
    performance.now = savedNow;
    globalThis.PerformanceObserver = savedPerfObserver;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.cancelAnimationFrame = savedCancelRaf;
  });

  test("is disabled by default with zero marks, zero observer, and no window.__chisabotPerf", () => {
    let observerConstructed = false;
    globalThis.PerformanceObserver = class FakeObserver {
      constructor() {
        observerConstructed = true;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof PerformanceObserver;

    expect(isPerfTelemetryEnabled()).toBe(false);
    expect(installPerfTelemetry()).toBe(false);
    expect(window.__chisabotPerf).toBeUndefined();
    expect(observerConstructed).toBe(false);

    recordStreamFlush(5, 12, "frame");
    recordRoutePreload(4, 3);
    markRouteSwitchStart();
    fakeNow += 45;
    markRouteSwitchEnd("navigate");
    markComposerInput();

    expect(marks).toEqual([]);
    expect(measures).toEqual([]);
    expect(getPerfSummary()).toEqual({
      enabled: false,
      counts: {
        total: 0,
        streamVisible: 0,
        routeSwitch: 0,
        composerInput: 0,
        loaf: 0,
      },
      streamVisible: { count: 0, p50: 0, p95: 0, max: 0 },
      routeSwitch: { count: 0, p50: 0, p95: 0, max: 0 },
      composerInput: { count: 0, p50: 0, p95: 0, max: 0 },
      loaf: { count: 0, p50: 0, p95: 0, max: 0 },
    });
  });

  test("enforces bounded 300-entry ring buffer retaining the latest entries in order", () => {
    localStorage.setItem(PERF_TELEMETRY_STORAGE_KEY, "1");
    globalThis.PerformanceObserver =
      undefined as unknown as typeof PerformanceObserver;

    expect(installPerfTelemetry()).toBe(true);
    expect(window.__chisabotPerf?.enabled).toBe(true);

    const totalInserted = PERF_RING_CAPACITY + 150;
    for (let i = 1; i <= totalInserted; i += 1) {
      fakeNow = i * 10;
      recordStreamFlush(i, i, "frame");
    }

    const entries = window.__chisabotPerf?.entries() ?? [];
    expect(entries.length).toBe(PERF_RING_CAPACITY);
    expect(entries[0]?.durationMs).toBe(151);
    expect(entries[entries.length - 1]?.durationMs).toBe(450);

    const summary = window.__chisabotPerf?.summary();
    expect(summary?.enabled).toBe(true);
    expect(summary?.counts.total).toBe(PERF_RING_CAPACITY);
    expect(summary?.counts.streamVisible).toBe(PERF_RING_CAPACITY);
    // Range 151..450 (300 items): p50 = index 149 (300), p95 = index 284 (435), max = 450
    expect(summary?.streamVisible).toEqual({
      count: 300,
      p50: 300,
      p95: 435,
      max: 450,
    });
  });

  test("computes p50/p95/max across metrics, wires stream-flush without PII, and resets cleanly", () => {
    localStorage.setItem(PERF_TELEMETRY_STORAGE_KEY, "1");
    let loafCallback:
      | ((list: { getEntries: () => Array<{ duration: number; startTime: number }> }) => void)
      | null = null;
    globalThis.PerformanceObserver = class FakeObserver {
      constructor(
        cb: (list: { getEntries: () => Array<{ duration: number; startTime: number }> }) => void,
      ) {
        loafCallback = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof PerformanceObserver;

    expect(installPerfTelemetry()).toBe(true);

    // Trigger stream-flush observer with a sensitive thread ID; verify it is never stored.
    let ran = 0;
    scheduleThreadFlush("secret-thread-id-123", () => {
      ran += 1;
      fakeNow += 4;
    });
    flushThreadNow("secret-thread-id-123");
    expect(ran).toBe(1);

    // Route switch timings + preload.
    fakeNow = 200;
    markRouteSwitchStart();
    fakeNow = 225;
    markRouteSwitchEnd("settings");
    recordRoutePreload(6, 0);

    // Double-rAF composer input timing (coalesces concurrent bursts).
    const rafQueue: Array<() => void> = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(fakeNow));
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    fakeNow = 300;
    markComposerInput();
    markComposerInput(); // coalesced while first double-rAF is pending
    expect(rafQueue.length).toBe(1);
    fakeNow = 308;
    rafQueue.shift()?.();
    expect(rafQueue.length).toBe(1);
    fakeNow = 319;
    rafQueue.shift()?.();
    expect(rafQueue.length).toBe(0);

    // Feed LoAF entries.
    expect(loafCallback).not.toBeNull();
    (
      loafCallback as unknown as (list: {
        getEntries: () => Array<{ duration: number; startTime: number }>;
      }) => void
    )({
      getEntries: () => [
        { duration: 60, startTime: 400 },
        { duration: 85, startTime: 500 },
        { duration: 120, startTime: 600 },
      ],
    });

    const entries = window.__chisabotPerf?.entries() ?? [];
    expect(JSON.stringify(entries)).not.toContain("secret-thread-id-123");
    expect(marks).toContain("chisabot:stream-visible");
    expect(marks).toContain("chisabot:route-switch:start");
    expect(marks).toContain("chisabot:route-switch:end");
    expect(marks).toContain("chisabot:route-switch:preload");
    expect(marks).toContain("chisabot:composer-input:start");
    expect(measures.map((m) => m.name)).toContain("chisabot:composer-input");
    expect(measures.map((m) => m.name)).toContain("chisabot:route-switch");

    const summary = window.__chisabotPerf?.summary();
    expect(summary?.counts).toEqual({
      total: 7,
      streamVisible: 1,
      routeSwitch: 2,
      composerInput: 1,
      loaf: 3,
    });
    expect(summary?.streamVisible.max).toBe(4);
    expect(summary?.routeSwitch).toEqual({
      count: 2,
      p50: 0,
      p95: 25,
      max: 25,
    });
    expect(summary?.composerInput).toEqual({
      count: 1,
      p50: 19,
      p95: 19,
      max: 19,
    });
    expect(summary?.loaf).toEqual({
      count: 3,
      p50: 85,
      p95: 120,
      max: 120,
    });

    window.__chisabotPerf?.reset();
    expect(window.__chisabotPerf?.entries()).toEqual([]);
    expect(window.__chisabotPerf?.summary().counts.total).toBe(0);
  });

  test("handles missing and throwing PerformanceObserver gracefully", () => {
    localStorage.setItem(PERF_TELEMETRY_STORAGE_KEY, "1");

    globalThis.PerformanceObserver =
      undefined as unknown as typeof PerformanceObserver;
    expect(() => installPerfTelemetry()).not.toThrow();
    expect(window.__chisabotPerf?.enabled).toBe(true);
    resetPerfMetricsForTest();

    globalThis.PerformanceObserver = class ThrowingObserver {
      observe() {
        throw new Error("unsupported entry type");
      }
      disconnect() {}
    } as unknown as typeof PerformanceObserver;
    expect(() => installPerfTelemetry()).not.toThrow();
    recordStreamFlush(2, 5, "frame");
    expect(window.__chisabotPerf?.summary().counts.streamVisible).toBe(1);
  });
});

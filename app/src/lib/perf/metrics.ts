import { setStreamFlushObserver } from "@/lib/chat/stream-flush";

export const PERF_TELEMETRY_STORAGE_KEY = "chisabot.perf";
export const PERF_RING_CAPACITY = 300;

export type PerfMetricName =
  | "chisabot:stream-visible"
  | "chisabot:route-switch"
  | "chisabot:composer-input"
  | "long-animation-frame";

/**
 * Bounded, non-PII telemetry record.
 * Never store message text, thread IDs, user IDs, script URLs, or full route queries.
 */
export type PerfMetricEntry = {
  name: PerfMetricName;
  durationMs: number;
  startTimeMs: number;
  count?: number;
  reason?: string;
};

export type PerfMetricStats = {
  count: number;
  p50: number;
  p95: number;
  max: number;
};

export type PerfTelemetrySummary = {
  enabled: boolean;
  counts: {
    total: number;
    streamVisible: number;
    routeSwitch: number;
    composerInput: number;
    loaf: number;
  };
  streamVisible: PerfMetricStats;
  routeSwitch: PerfMetricStats;
  composerInput: PerfMetricStats;
  loaf: PerfMetricStats;
};

export type ChisabotPerfApi = {
  readonly enabled: true;
  summary: () => PerfTelemetrySummary;
  reset: () => void;
  entries: () => PerfMetricEntry[];
};

declare global {
  interface Window {
    __chisabotPerf?: ChisabotPerfApi;
  }
}

const ring: Array<PerfMetricEntry | undefined> = new Array(PERF_RING_CAPACITY);
let ringHead = 0;
let ringSize = 0;

let installed = false;
let ownsWindowApi = false;
let ownsFlushObserver = false;
let loafObserver: PerformanceObserver | null = null;
let routeSwitchStartedAt: number | null = null;
let composerRafPending = false;
let composerRaf1: number | null = null;
let composerRaf2: number | null = null;

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * Opt-in gate backed by `localStorage["chisabot.perf"] === "1"`.
 * Safe in SSR, restricted storage contexts, and test runtimes without DOM globals.
 */
export function isPerfTelemetryEnabled(): boolean {
  try {
    const storage =
      typeof localStorage !== "undefined"
        ? localStorage
        : typeof window !== "undefined"
          ? window.localStorage
          : undefined;
    return storage?.getItem(PERF_TELEMETRY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function pushEntry(entry: PerfMetricEntry): void {
  ring[ringHead] = entry;
  ringHead = (ringHead + 1) % PERF_RING_CAPACITY;
  if (ringSize < PERF_RING_CAPACITY) {
    ringSize += 1;
  }
}

function readEntries(): PerfMetricEntry[] {
  if (ringSize === 0) return [];
  const start =
    ringSize < PERF_RING_CAPACITY ? 0 : ringHead;
  const out: PerfMetricEntry[] = [];
  for (let i = 0; i < ringSize; i += 1) {
    const item = ring[(start + i) % PERF_RING_CAPACITY];
    if (item) out.push(item);
  }
  return out;
}

function computeStats(values: number[]): PerfMetricStats {
  const len = values.length;
  if (len === 0) {
    return { count: 0, p50: 0, p95: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (pct: number): number => {
    const idx = Math.min(len - 1, Math.max(0, Math.ceil((pct / 100) * len) - 1));
    return roundMs(sorted[idx] ?? 0);
  };
  return {
    count: len,
    p50: pick(50),
    p95: pick(95),
    max: roundMs(sorted[len - 1] ?? 0),
  };
}

function emptyStats(): PerfMetricStats {
  return { count: 0, p50: 0, p95: 0, max: 0 };
}

function emitMark(name: string): void {
  if (
    typeof performance === "undefined" ||
    typeof performance.mark !== "function"
  ) {
    return;
  }
  try {
    performance.mark(name);
  } catch {
    // Ignore unsupported or restricted Performance API implementations.
  }
}

function emitMeasure(
  name: string,
  startTimeMs: number,
  durationMs: number,
): void {
  if (
    typeof performance === "undefined" ||
    typeof performance.measure !== "function"
  ) {
    return;
  }
  try {
    performance.measure(name, {
      start: startTimeMs,
      duration: Math.max(0, durationMs),
    });
  } catch {
    // Fallback for engines lacking the options-object overload.
    try {
      performance.measure(name);
    } catch {
      // Best-effort User Timing emission only.
    }
  }
}

function cancelComposerRaf(): void {
  composerRafPending = false;
  if (composerRaf1 !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(composerRaf1);
  }
  if (composerRaf2 !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(composerRaf2);
  }
  composerRaf1 = null;
  composerRaf2 = null;
}

function installLoafObserver(): void {
  if (loafObserver || typeof PerformanceObserver !== "function") return;
  try {
    const obs = new PerformanceObserver((list) => {
      if (!isPerfTelemetryEnabled()) return;
      for (const entry of list.getEntries()) {
        pushEntry({
          name: "long-animation-frame",
          durationMs: roundMs(entry.duration),
          startTimeMs: roundMs(entry.startTime),
        });
      }
    });
    obs.observe({ type: "long-animation-frame", buffered: true });
    loafObserver = obs;
  } catch {
    loafObserver = null;
  }
}

function handleStreamFlush(
  _threadId: string,
  reason: string,
  callbackCount: number,
  durationMs = 0,
): void {
  recordStreamFlush(callbackCount, durationMs, reason);
}

/** Returns an aggregated summary with p50/p95/max latencies (zeroed when disabled). */
export function getPerfSummary(): PerfTelemetrySummary {
  const enabled = isPerfTelemetryEnabled();
  if (!enabled) {
    return {
      enabled: false,
      counts: {
        total: 0,
        streamVisible: 0,
        routeSwitch: 0,
        composerInput: 0,
        loaf: 0,
      },
      streamVisible: emptyStats(),
      routeSwitch: emptyStats(),
      composerInput: emptyStats(),
      loaf: emptyStats(),
    };
  }
  const streamValues: number[] = [];
  const routeValues: number[] = [];
  const composerValues: number[] = [];
  const loafValues: number[] = [];
  const items = readEntries();
  for (const item of items) {
    switch (item.name) {
      case "chisabot:stream-visible":
        streamValues.push(item.durationMs);
        break;
      case "chisabot:route-switch":
        routeValues.push(item.durationMs);
        break;
      case "chisabot:composer-input":
        composerValues.push(item.durationMs);
        break;
      case "long-animation-frame":
        loafValues.push(item.durationMs);
        break;
    }
  }
  return {
    enabled: true,
    counts: {
      total: items.length,
      streamVisible: streamValues.length,
      routeSwitch: routeValues.length,
      composerInput: composerValues.length,
      loaf: loafValues.length,
    },
    streamVisible: computeStats(streamValues),
    routeSwitch: computeStats(routeValues),
    composerInput: computeStats(composerValues),
    loaf: computeStats(loafValues),
  };
}

/** Clears buffered telemetry entries and in-flight timing marks. */
export function resetPerfMetrics(): void {
  ring.fill(undefined);
  ringHead = 0;
  ringSize = 0;
  routeSwitchStartedAt = null;
  cancelComposerRaf();
}

function attachWindowApi(): void {
  if (typeof window === "undefined") return;
  const api: ChisabotPerfApi = {
    enabled: true,
    summary: getPerfSummary,
    reset: resetPerfMetrics,
    entries: readEntries,
  };
  window.__chisabotPerf = api;
  ownsWindowApi = true;
}

/**
 * Installs opt-in observers and `window.__chisabotPerf` iff `chisabot.perf === "1"`.
 * Pure no-op when disabled.
 */
export function installPerfTelemetry(): boolean {
  if (!isPerfTelemetryEnabled()) return false;
  if (!installed) {
    installed = true;
    setStreamFlushObserver(handleStreamFlush);
    ownsFlushObserver = true;
    installLoafObserver();
    attachWindowApi();
  } else {
    if (!ownsFlushObserver) {
      setStreamFlushObserver(handleStreamFlush);
      ownsFlushObserver = true;
    }
    if (!loafObserver) {
      installLoafObserver();
    }
    if (typeof window !== "undefined" && !window.__chisabotPerf) {
      attachWindowApi();
    }
  }
  return true;
}

function ensureInstalledIfEnabled(): boolean {
  if (!isPerfTelemetryEnabled()) return false;
  if (!installed) installPerfTelemetry();
  return true;
}

/** Records a coalesced stream flush becoming visible (no threadId or text stored). */
export function recordStreamFlush(
  count: number,
  durationMs = 0,
  reason?: string,
): void {
  if (!ensureInstalledIfEnabled()) return;
  const now = nowMs();
  const dur = roundMs(durationMs);
  pushEntry({
    name: "chisabot:stream-visible",
    durationMs: dur,
    startTimeMs: roundMs(Math.max(0, now - dur)),
    count,
    ...(reason ? { reason } : {}),
  });
  emitMark("chisabot:stream-visible");
  if (dur > 0) {
    emitMeasure("chisabot:stream-visible", Math.max(0, now - dur), dur);
  }
}

/** Marks the start of a route transition (no URL or query stored). */
export function markRouteSwitchStart(): void {
  if (!ensureInstalledIfEnabled()) return;
  routeSwitchStartedAt = nowMs();
  emitMark("chisabot:route-switch:start");
}

/** Completes a pending route transition measure started with `markRouteSwitchStart`. */
export function markRouteSwitchEnd(reason?: string): void {
  if (!ensureInstalledIfEnabled()) return;
  const now = nowMs();
  const start = routeSwitchStartedAt ?? now;
  routeSwitchStartedAt = null;
  const dur = roundMs(Math.max(0, now - start));
  pushEntry({
    name: "chisabot:route-switch",
    durationMs: dur,
    startTimeMs: roundMs(start),
    ...(reason ? { reason } : {}),
  });
  emitMark("chisabot:route-switch:end");
  emitMeasure("chisabot:route-switch", start, dur);
}

/** Records idle navigation preload batch initiation under `chisabot:route-switch`. */
export function recordRoutePreload(count: number, durationMs = 0): void {
  if (!ensureInstalledIfEnabled()) return;
  const now = nowMs();
  const dur = roundMs(durationMs);
  pushEntry({
    name: "chisabot:route-switch",
    durationMs: dur,
    startTimeMs: roundMs(Math.max(0, now - dur)),
    count,
    reason: "preload",
  });
  emitMark("chisabot:route-switch:preload");
  if (dur > 0) {
    emitMeasure("chisabot:route-switch", Math.max(0, now - dur), dur);
  }
}

/**
 * Measures composer input-to-presentation latency via double-rAF (`chisabot:composer-input`).
 * Coalesces concurrent bursts so rapid typing never queues unbounded rAF chains.
 */
export function markComposerInput(): void {
  if (!ensureInstalledIfEnabled()) return;
  if (composerRafPending) return;
  const start = nowMs();
  emitMark("chisabot:composer-input:start");
  if (typeof requestAnimationFrame !== "function") {
    const dur = roundMs(Math.max(0, nowMs() - start));
    pushEntry({
      name: "chisabot:composer-input",
      durationMs: dur,
      startTimeMs: roundMs(start),
    });
    emitMeasure("chisabot:composer-input", start, dur);
    return;
  }
  composerRafPending = true;
  composerRaf1 = requestAnimationFrame(() => {
    composerRaf1 = null;
    if (!composerRafPending) return;
    composerRaf2 = requestAnimationFrame(() => {
      composerRaf2 = null;
      composerRafPending = false;
      if (!isPerfTelemetryEnabled()) return;
      const dur = roundMs(Math.max(0, nowMs() - start));
      pushEntry({
        name: "chisabot:composer-input",
        durationMs: dur,
        startTimeMs: roundMs(start),
      });
      emitMeasure("chisabot:composer-input", start, dur);
    });
  });
}

/** Full teardown helper for isolated unit tests. */
export function resetPerfMetricsForTest(): void {
  resetPerfMetrics();
  if (loafObserver) {
    try {
      loafObserver.disconnect();
    } catch {
      // Ignore teardown errors in test stubs.
    }
    loafObserver = null;
  }
  if (ownsFlushObserver) {
    setStreamFlushObserver(null);
    ownsFlushObserver = false;
  }
  if (ownsWindowApi && typeof window !== "undefined") {
    delete window.__chisabotPerf;
    ownsWindowApi = false;
  }
  installed = false;
}

// Auto-install only when explicitly opted in; zero side effects by default.
if (isPerfTelemetryEnabled()) {
  installPerfTelemetry();
}

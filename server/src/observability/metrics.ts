import { opsCounterSnapshot } from "../../../shared/ops-counters";

export const HTTP_DURATION_BUCKETS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000,
] as const;

type RouteStats = {
  buckets: number[];
  sum: number;
  count: number;
};

const httpRequests = new Map<string, number>();
const routeStats = new Map<string, RouteStats>();
let durationSumMs = 0;
let durationCount = 0;
let errorsTotal = 0;

let lastTick = performance.now();
let maxEventLoopLagMs = 0;
const lagTimer = setInterval(() => {
  const now = performance.now();
  const lag = Math.max(0, now - lastTick - 1000);
  if (lag > maxEventLoopLagMs) maxEventLoopLagMs = lag;
  lastTick = now;
}, 1000);
lagTimer.unref?.();

export function normalizeRoute(path: string): string {
  const clean = (path.split("?")[0] ?? "/").trim() || "/";
  const normalized = clean
    .replace(
      /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi,
      "/:id",
    )
    .replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, "/:id")
    .replace(/\/\d+(?=\/|$)/g, "/:id")
    .replace(/\/[A-Za-z0-9_-]{24,}(?=\/|$)/g, "/:id");
  return normalized.length > 120
    ? `${normalized.slice(0, 117)}...`
    : normalized;
}

export function recordHttpRequest(
  method: string,
  status: number,
  durationMs: number,
  route?: string,
): void {
  const upperMethod = method.toUpperCase();
  const key = `${upperMethod}|${status}`;
  httpRequests.set(key, (httpRequests.get(key) ?? 0) + 1);
  const duration = Math.max(0, durationMs);
  durationSumMs += duration;
  durationCount += 1;
  if (status >= 500) errorsTotal += 1;
  const routeKey = `${upperMethod}|${normalizeRoute(route ?? "/unknown")}`;
  let stats = routeStats.get(routeKey);
  if (!stats) {
    stats = {
      buckets: HTTP_DURATION_BUCKETS_MS.map(() => 0),
      sum: 0,
      count: 0,
    };
    routeStats.set(routeKey, stats);
  }
  stats.sum += duration;
  stats.count += 1;
  for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index++) {
    if (duration <= HTTP_DURATION_BUCKETS_MS[index]) {
      stats.buckets[index] = (stats.buckets[index] ?? 0) + 1;
      break;
    }
  }
}

export function resetMetricsForTests(): void {
  httpRequests.clear();
  routeStats.clear();
  durationSumMs = 0;
  durationCount = 0;
  errorsTotal = 0;
  maxEventLoopLagMs = 0;
  lastTick = performance.now();
}

export function escapeLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n");
}

export function metricName(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_]/g, "_");
}

function histogramQuantile(stats: RouteStats, quantile: number): number {
  if (stats.count === 0) return 0;
  const target = quantile * stats.count;
  let cumulative = 0;
  let lower = 0;
  for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index++) {
    const upper = HTTP_DURATION_BUCKETS_MS[index] ?? 0;
    const count = stats.buckets[index] ?? 0;
    if (cumulative + count >= target) {
      const fraction = count === 0 ? 0 : (target - cumulative) / count;
      return lower + (upper - lower) * fraction;
    }
    cumulative += count;
    lower = upper;
  }
  return lower;
}

export function renderPrometheusMetrics(
  options: { now?: number; extra?: string[] } = {},
): string {
  const now = options.now ?? Date.now();
  const lines: string[] = [];
  lines.push("# HELP chisabot_http_requests_total Total HTTP requests handled.");
  lines.push("# TYPE chisabot_http_requests_total counter");
  for (const [key, count] of [...httpRequests.entries()].sort()) {
    const [method, status] = key.split("|");
    lines.push(
      `chisabot_http_requests_total{method="${escapeLabel(method ?? "")}",status="${escapeLabel(status ?? "")}"} ${count}`,
    );
  }
  lines.push(
    "# HELP chisabot_http_request_duration_ms_sum Sum of HTTP request durations.",
  );
  lines.push("# TYPE chisabot_http_request_duration_ms_sum counter");
  lines.push(`chisabot_http_request_duration_ms_sum ${durationSumMs}`);
  lines.push(
    "# HELP chisabot_http_request_duration_ms_count Count of timed HTTP requests.",
  );
  lines.push("# TYPE chisabot_http_request_duration_ms_count counter");
  lines.push(`chisabot_http_request_duration_ms_count ${durationCount}`);
  lines.push(
    "# HELP chisabot_http_request_duration_ms_bucket HTTP request duration histogram by route.",
  );
  lines.push("# TYPE chisabot_http_request_duration_ms histogram");
  for (const [key, stats] of [...routeStats.entries()].sort()) {
    const [method, route] = key.split("|");
    const labels = `method="${escapeLabel(method ?? "")}",route="${escapeLabel(route ?? "")}"`;
    let cumulative = 0;
    for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index++) {
      cumulative += stats.buckets[index] ?? 0;
      lines.push(
        `chisabot_http_request_duration_ms_bucket{${labels},le="${HTTP_DURATION_BUCKETS_MS[index]}"} ${cumulative}`,
      );
    }
    lines.push(
      `chisabot_http_request_duration_ms_bucket{${labels},le="+Inf"} ${stats.count}`,
    );
    lines.push(
      `chisabot_http_request_duration_ms_sum{${labels}} ${stats.sum}`,
    );
    lines.push(
      `chisabot_http_request_duration_ms_count{${labels}} ${stats.count}`,
    );
    for (const quantile of [0.5, 0.9, 0.95, 0.99]) {
      lines.push(
        `chisabot_http_request_duration_ms_quantile{${labels},quantile="${quantile}"} ${histogramQuantile(stats, quantile).toFixed(3)}`,
      );
    }
  }
  lines.push("# HELP chisabot_http_errors_total Total HTTP 5xx responses.");
  lines.push("# TYPE chisabot_http_errors_total counter");
  lines.push(`chisabot_http_errors_total ${errorsTotal}`);
  lines.push(
    "# HELP chisabot_process_uptime_seconds Process uptime in seconds.",
  );
  lines.push("# TYPE chisabot_process_uptime_seconds gauge");
  lines.push(`chisabot_process_uptime_seconds ${process.uptime().toFixed(3)}`);
  const memory = process.memoryUsage();
  lines.push(
    "# HELP chisabot_process_resident_memory_bytes Resident memory size.",
  );
  lines.push("# TYPE chisabot_process_resident_memory_bytes gauge");
  lines.push(`chisabot_process_resident_memory_bytes ${memory.rss}`);
  lines.push(
    "# HELP chisabot_process_heap_used_bytes V8/Bun heap used bytes.",
  );
  lines.push("# TYPE chisabot_process_heap_used_bytes gauge");
  lines.push(`chisabot_process_heap_used_bytes ${memory.heapUsed}`);
  lines.push(
    "# HELP chisabot_process_heap_total_bytes V8/Bun heap total bytes.",
  );
  lines.push("# TYPE chisabot_process_heap_total_bytes gauge");
  lines.push(`chisabot_process_heap_total_bytes ${memory.heapTotal}`);
  lines.push(
    "# HELP chisabot_process_external_memory_bytes External memory bytes.",
  );
  lines.push("# TYPE chisabot_process_external_memory_bytes gauge");
  lines.push(`chisabot_process_external_memory_bytes ${memory.external}`);
  const cpu = process.cpuUsage();
  lines.push(
    "# HELP chisabot_process_cpu_seconds_total Total user and system CPU time in seconds.",
  );
  lines.push("# TYPE chisabot_process_cpu_seconds_total counter");
  lines.push(
    `chisabot_process_cpu_seconds_total ${((cpu.user + cpu.system) / 1_000_000).toFixed(3)}`,
  );
  lines.push(
    "# HELP chisabot_event_loop_lag_ms_max Maximum observed event loop lag in milliseconds.",
  );
  lines.push("# TYPE chisabot_event_loop_lag_ms_max gauge");
  lines.push(`chisabot_event_loop_lag_ms_max ${maxEventLoopLagMs.toFixed(3)}`);
  lines.push("# HELP chisabot_ops_events_total Ops error-budget event totals.");
  lines.push("# TYPE chisabot_ops_events_total counter");
  const snapshot = opsCounterSnapshot(now);
  for (const [code, count] of Object.entries(snapshot.totals).sort()) {
    lines.push(
      `chisabot_ops_events_total{code="${escapeLabel(metricName(code))}"} ${count}`,
    );
  }
  for (const line of options.extra ?? []) lines.push(line);
  return `${lines.join("\n")}\n`;
}

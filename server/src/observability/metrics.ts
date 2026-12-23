import { opsCounterSnapshot } from "../../../shared/ops-counters";

const httpRequests = new Map<string, number>();
let durationSumMs = 0;
let durationCount = 0;
let errorsTotal = 0;

export function recordHttpRequest(
  method: string,
  status: number,
  durationMs: number,
): void {
  const key = `${method.toUpperCase()}|${status}`;
  httpRequests.set(key, (httpRequests.get(key) ?? 0) + 1);
  durationSumMs += Math.max(0, durationMs);
  durationCount += 1;
  if (status >= 500) errorsTotal += 1;
}

export function resetMetricsForTests(): void {
  httpRequests.clear();
  durationSumMs = 0;
  durationCount = 0;
  errorsTotal = 0;
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

function metricName(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_]/g, "_");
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
  lines.push("# HELP chisabot_http_request_duration_ms_sum Sum of HTTP request durations.");
  lines.push("# TYPE chisabot_http_request_duration_ms_sum counter");
  lines.push(`chisabot_http_request_duration_ms_sum ${durationSumMs}`);
  lines.push("# HELP chisabot_http_request_duration_ms_count Count of timed HTTP requests.");
  lines.push("# TYPE chisabot_http_request_duration_ms_count counter");
  lines.push(`chisabot_http_request_duration_ms_count ${durationCount}`);
  lines.push("# HELP chisabot_http_errors_total Total HTTP 5xx responses.");
  lines.push("# TYPE chisabot_http_errors_total counter");
  lines.push(`chisabot_http_errors_total ${errorsTotal}`);
  lines.push("# HELP chisabot_process_uptime_seconds Process uptime in seconds.");
  lines.push("# TYPE chisabot_process_uptime_seconds gauge");
  lines.push(`chisabot_process_uptime_seconds ${process.uptime().toFixed(3)}`);
  lines.push("# HELP chisabot_process_resident_memory_bytes Resident memory size.");
  lines.push("# TYPE chisabot_process_resident_memory_bytes gauge");
  lines.push(
    `chisabot_process_resident_memory_bytes ${process.memoryUsage().rss}`,
  );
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

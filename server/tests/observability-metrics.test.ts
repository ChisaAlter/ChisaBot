import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "../src/db/client";
import {
  normalizeRoute,
  recordHttpRequest,
  renderPrometheusMetrics,
  resetMetricsForTests,
} from "../src/observability/metrics";
import {
  collectOpsRuntimeSnapshot,
  collectRuntimeMetrics,
} from "../src/observability/runtime-metrics";

beforeEach(() => {
  resetMetricsForTests();
});

describe("prometheus metrics", () => {
  test("normalizes dynamic route segments", () => {
    expect(normalizeRoute("/api/threads/123/messages?x=1")).toBe(
      "/api/threads/:id/messages",
    );
    expect(
      normalizeRoute("/api/threads/0f8fad5b-d9cb-469f-a165-70867728950e"),
    ).toBe("/api/threads/:id");
    expect(normalizeRoute("/api/threads/abcdef0123456789abcdef")).toBe(
      "/api/threads/:id",
    );
  });

  test("renders per-route histogram, quantiles and process metrics", () => {
    recordHttpRequest("GET", 200, 12, "/api/version");
    recordHttpRequest("GET", 200, 120, "/api/version");
    recordHttpRequest("POST", 500, 900, "/api/threads/:id/messages");
    const body = renderPrometheusMetrics();
    expect(body).toContain(
      'chisabot_http_request_duration_ms_bucket{method="GET",route="/api/version",le="25"} 1',
    );
    expect(body).toContain(
      'chisabot_http_request_duration_ms_bucket{method="GET",route="/api/version",le="+Inf"} 2',
    );
    expect(body).toContain(
      'chisabot_http_request_duration_ms_quantile{method="GET",route="/api/version",quantile="0.5"}',
    );
    expect(body).toContain("chisabot_process_cpu_seconds_total");
    expect(body).toContain("chisabot_process_heap_used_bytes");
    expect(body).toContain("chisabot_event_loop_lag_ms_max");
    expect(body).toContain("chisabot_http_errors_total 1");
  });
});

describe("runtime metrics", () => {
  function fakeDatabase() {
    return {
      $client: {
        unsafe: async (statement: string) => {
          if (statement.includes("pg_database_size")) return [{ bytes: "1048576" }];
          if (statement.includes("pg_stat_user_tables"))
            return [{ relname: "chisabot_local_threads", bytes: "524288", rows: "12" }];
          if (statement.includes("pg_stat_activity"))
            return [
              { state: "active", count: "2" },
              { state: "idle", count: "5" },
            ];
          if (statement.includes("chisabot_dsh_runs")) return [{ count: "3" }];
          if (statement.includes("chisabot_local_threads WHERE lock_expires_at"))
            return [{ count: "1" }];
          if (statement.includes("chisabot_tool_operations")) return [{ count: "4" }];
          if (statement.includes("chisabot_usage_events"))
            return [
              {
                model_id: "gpt-4o",
                requests: "10",
                input_tokens: "1000000",
                output_tokens: "500000",
                cache_read_tokens: "400000",
                cache_observed_input: "1000000",
              },
            ];
          return [];
        },
      },
    } as unknown as Database;
  }

  test("collects DB size, table size, queue depth and 24h usage", async () => {
    const lines = (await collectRuntimeMetrics(fakeDatabase())).join("\n");
    expect(lines).toContain("chisabot_db_size_bytes 1048576");
    expect(lines).toContain(
      'chisabot_db_table_size_bytes{table="chisabot_local_threads"} 524288',
    );
    expect(lines).toContain(
      'chisabot_db_table_rows{table="chisabot_local_threads"} 12',
    );
    expect(lines).toContain('chisabot_db_connections{state="active"} 2');
    expect(lines).toContain('chisabot_queue_depth{queue="dsh_runs"} 3');
    expect(lines).toContain('chisabot_queue_depth{queue="thread_locks"} 1');
    expect(lines).toContain('chisabot_queue_depth{queue="tool_operations"} 4');
    expect(lines).toContain(
      'chisabot_llm_requests_24h_total{model="gpt-4o"} 10',
    );
    expect(lines).toContain(
      'chisabot_llm_tokens_24h_total{model="gpt-4o",kind="input"} 1000000',
    );
    expect(lines).toContain(
      'chisabot_llm_cache_hit_rate_24h{model="gpt-4o"} 0.400000',
    );
    expect(lines).toContain(
      'chisabot_llm_cost_usd_24h_estimate{model="gpt-4o"} 7.500000',
    );
  });

  test("missing database yields null snapshot without throwing", async () => {
    const snapshot = await collectOpsRuntimeSnapshot(undefined);
    expect(snapshot.database.sizeBytes).toBeNull();
    expect(snapshot.queue.activeRuns).toBeNull();
    expect(snapshot.usage.requests24h).toBeNull();
    expect(await collectRuntimeMetrics(undefined)).toEqual([]);
  });
});

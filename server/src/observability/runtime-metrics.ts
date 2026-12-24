import { lookupModelPrice } from "../../../shared/usage-pricing";
import type { Database } from "../db/client";
import { escapeLabel } from "./metrics";

export type OpsRuntimeSnapshot = {
  database: { sizeBytes: number | null };
  queue: {
    activeRuns: number | null;
    activeThreads: number | null;
    pendingToolOps: number | null;
  };
  usage: {
    requests24h: number | null;
    inputTokens24h: number | null;
    outputTokens24h: number | null;
    cacheReadTokens24h: number | null;
    cacheHitRate24h: number | null;
    costUsd24hEstimate: number | null;
  };
};

type UsageRow = {
  model_id: string;
  requests: number | string;
  input_tokens: number | string;
  output_tokens: number | string;
  cache_read_tokens: number | string;
  cache_observed_input: number | string;
};

const QUERY_TIMEOUT_MS = 2_000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function safeQuery<T>(
  database: Database | undefined,
  statement: string,
): Promise<T[] | null> {
  if (!database) return null;
  try {
    return await withTimeout(
      database.$client.unsafe<T[]>(statement),
      QUERY_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function collectUsage(database: Database | undefined): Promise<{
  rows: UsageRow[];
  totals: OpsRuntimeSnapshot["usage"];
}> {
  const rows = await safeQuery<UsageRow>(
    database,
    `SELECT model_id,
            count(*)::bigint AS requests,
            COALESCE(SUM(GREATEST(input_tokens, 0)), 0)::bigint AS input_tokens,
            COALESCE(SUM(GREATEST(output_tokens, 0)), 0)::bigint AS output_tokens,
            COALESCE(SUM(GREATEST(cache_read_tokens, 0)), 0)::bigint AS cache_read_tokens,
            COALESCE(SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN GREATEST(input_tokens, 0) ELSE 0 END), 0)::bigint AS cache_observed_input
     FROM chisabot_usage_events
     WHERE created_at >= now() - interval '24 hours'
     GROUP BY model_id
     ORDER BY requests DESC
     LIMIT 50`,
  );
  if (!rows) {
    return {
      rows: [],
      totals: {
        requests24h: null,
        inputTokens24h: null,
        outputTokens24h: null,
        cacheReadTokens24h: null,
        cacheHitRate24h: null,
        costUsd24hEstimate: null,
      },
    };
  }
  let requests = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheObserved = 0;
  let cost = 0;
  let priced = 0;
  for (const row of rows) {
    const rowInput = toNumber(row.input_tokens);
    const rowOutput = toNumber(row.output_tokens);
    requests += toNumber(row.requests);
    input += rowInput;
    output += rowOutput;
    cacheRead += toNumber(row.cache_read_tokens);
    cacheObserved += toNumber(row.cache_observed_input);
    const price = lookupModelPrice(String(row.model_id ?? ""));
    if (price) {
      cost +=
        (rowInput / 1_000_000) * price.inputPer1M +
        (rowOutput / 1_000_000) * price.outputPer1M;
      priced += 1;
    }
  }
  return {
    rows,
    totals: {
      requests24h: requests,
      inputTokens24h: input,
      outputTokens24h: output,
      cacheReadTokens24h: cacheRead,
      cacheHitRate24h: cacheObserved > 0 ? cacheRead / cacheObserved : null,
      costUsd24hEstimate: priced > 0 ? Math.round(cost * 1e6) / 1e6 : null,
    },
  };
}

export async function collectOpsRuntimeSnapshot(
  database: Database | undefined,
  precomputedUsage?: Promise<Awaited<ReturnType<typeof collectUsage>>>,
): Promise<OpsRuntimeSnapshot> {
  const [sizeRows, activeRuns, activeThreads, pendingToolOps, usage] =
    await Promise.all([
      safeQuery<{ bytes: number | string }>(
        database,
        "SELECT pg_database_size(current_database())::bigint AS bytes",
      ),
      safeQuery<{ count: number | string }>(
        database,
        "SELECT count(*)::bigint AS count FROM chisabot_dsh_runs WHERE status IN ('admitting','observing','projecting')",
      ),
      safeQuery<{ count: number | string }>(
        database,
        "SELECT count(*)::bigint AS count FROM chisabot_local_threads WHERE lock_expires_at > now()",
      ),
      safeQuery<{ count: number | string }>(
        database,
        "SELECT count(*)::bigint AS count FROM chisabot_tool_operations WHERE status = 'dispatching'",
      ),
      precomputedUsage ?? collectUsage(database),
    ]);
  return {
    database: {
      sizeBytes: sizeRows?.[0] ? toNumber(sizeRows[0].bytes) : null,
    },
    queue: {
      activeRuns: activeRuns?.[0] ? toNumber(activeRuns[0].count) : null,
      activeThreads: activeThreads?.[0] ? toNumber(activeThreads[0].count) : null,
      pendingToolOps: pendingToolOps?.[0]
        ? toNumber(pendingToolOps[0].count)
        : null,
    },
    usage: usage.totals,
  };
}

export async function collectRuntimeMetrics(
  database: Database | undefined,
): Promise<string[]> {
  const lines: string[] = [];
  const usagePromise = collectUsage(database);
  const [snapshot, tableRows, connectionRows, usage] = await Promise.all([
    collectOpsRuntimeSnapshot(database, usagePromise),
    safeQuery<{ relname: string; bytes: number | string; rows: number | string }>(
      database,
      `SELECT relname,
              pg_total_relation_size(relid)::bigint AS bytes,
              n_live_tup::bigint AS rows
       FROM pg_stat_user_tables
       ORDER BY pg_total_relation_size(relid) DESC
       LIMIT 20`,
    ),
    safeQuery<{ state: string; count: number | string }>(
      database,
      `SELECT COALESCE(state, 'unknown') AS state, count(*)::bigint AS count
       FROM pg_stat_activity
       WHERE datname = current_database()
       GROUP BY 1`,
    ),
    usagePromise,
  ]);

  if (snapshot.database.sizeBytes !== null) {
    lines.push(
      "# HELP chisabot_db_size_bytes PostgreSQL database size in bytes.",
      "# TYPE chisabot_db_size_bytes gauge",
      `chisabot_db_size_bytes ${snapshot.database.sizeBytes}`,
    );
  }
  if (tableRows) {
    lines.push(
      "# HELP chisabot_db_table_size_bytes Total size of user tables in bytes.",
      "# TYPE chisabot_db_table_size_bytes gauge",
    );
    for (const row of tableRows) {
      const table = escapeLabel(String(row.relname ?? "unknown"));
      lines.push(
        `chisabot_db_table_size_bytes{table="${table}"} ${toNumber(row.bytes)}`,
      );
    }
    lines.push(
      "# HELP chisabot_db_table_rows Estimated live rows per user table.",
      "# TYPE chisabot_db_table_rows gauge",
    );
    for (const row of tableRows) {
      const table = escapeLabel(String(row.relname ?? "unknown"));
      lines.push(
        `chisabot_db_table_rows{table="${table}"} ${toNumber(row.rows)}`,
      );
    }
  }
  if (connectionRows) {
    lines.push(
      "# HELP chisabot_db_connections PostgreSQL connections to this database by state.",
      "# TYPE chisabot_db_connections gauge",
    );
    for (const row of connectionRows) {
      lines.push(
        `chisabot_db_connections{state="${escapeLabel(String(row.state ?? "unknown"))}"} ${toNumber(row.count)}`,
      );
    }
  }
  const queueEntries = [
    ["dsh_runs", snapshot.queue.activeRuns],
    ["thread_locks", snapshot.queue.activeThreads],
    ["tool_operations", snapshot.queue.pendingToolOps],
  ] as const;
  if (queueEntries.some(([, value]) => value !== null)) {
    lines.push(
      "# HELP chisabot_queue_depth Active work waiting or running.",
      "# TYPE chisabot_queue_depth gauge",
    );
    for (const [queue, value] of queueEntries) {
      if (value !== null)
        lines.push(`chisabot_queue_depth{queue="${queue}"} ${value}`);
    }
  }
  if (usage.rows.length) {
    lines.push(
      "# HELP chisabot_llm_requests_24h_total Model requests in the last 24 hours.",
      "# TYPE chisabot_llm_requests_24h_total gauge",
    );
    for (const row of usage.rows) {
      const model = escapeLabel(String(row.model_id ?? "unknown"));
      lines.push(
        `chisabot_llm_requests_24h_total{model="${model}"} ${toNumber(row.requests)}`,
      );
    }
    lines.push(
      "# HELP chisabot_llm_tokens_24h_total Model tokens in the last 24 hours.",
      "# TYPE chisabot_llm_tokens_24h_total gauge",
    );
    for (const row of usage.rows) {
      const model = escapeLabel(String(row.model_id ?? "unknown"));
      lines.push(
        `chisabot_llm_tokens_24h_total{model="${model}",kind="input"} ${toNumber(row.input_tokens)}`,
        `chisabot_llm_tokens_24h_total{model="${model}",kind="output"} ${toNumber(row.output_tokens)}`,
        `chisabot_llm_tokens_24h_total{model="${model}",kind="cache_read"} ${toNumber(row.cache_read_tokens)}`,
      );
    }
    lines.push(
      "# HELP chisabot_llm_cache_hit_rate_24h Observed cache-read token share in the last 24 hours.",
      "# TYPE chisabot_llm_cache_hit_rate_24h gauge",
    );
    for (const row of usage.rows) {
      const model = escapeLabel(String(row.model_id ?? "unknown"));
      const observed = toNumber(row.cache_observed_input);
      const rate = observed > 0 ? toNumber(row.cache_read_tokens) / observed : 0;
      lines.push(
        `chisabot_llm_cache_hit_rate_24h{model="${model}"} ${rate.toFixed(6)}`,
      );
    }
    lines.push(
      "# HELP chisabot_llm_cost_usd_24h_estimate Estimated model cost in USD for the last 24 hours.",
      "# TYPE chisabot_llm_cost_usd_24h_estimate gauge",
    );
    for (const row of usage.rows) {
      const price = lookupModelPrice(String(row.model_id ?? ""));
      if (!price) continue;
      const model = escapeLabel(String(row.model_id ?? "unknown"));
      const cost =
        (toNumber(row.input_tokens) / 1_000_000) * price.inputPer1M +
        (toNumber(row.output_tokens) / 1_000_000) * price.outputPer1M;
      lines.push(
        `chisabot_llm_cost_usd_24h_estimate{model="${model}"} ${cost.toFixed(6)}`,
      );
    }
  }
  if (usage.totals.costUsd24hEstimate !== null) {
    lines.push(
      "# HELP chisabot_llm_cost_usd_24h_estimate_total Total estimated model cost in USD for the last 24 hours.",
      "# TYPE chisabot_llm_cost_usd_24h_estimate_total gauge",
      `chisabot_llm_cost_usd_24h_estimate_total ${usage.totals.costUsd24hEstimate}`,
    );
  }
  return lines;
}

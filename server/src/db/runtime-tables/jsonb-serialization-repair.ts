import { logger } from "../../lib/logger";
import type { UnsafeSqlRunner } from "./types";

/**
 * Whitelist of mutable columns declared through `server/src/db/schema/json.ts` (`jsonb()`)
 * that suffered Drizzle-stringify + Bun.SQL `prepare: true` re-encoding.
 *
 * `audit_events.payload` is intentionally excluded: `audit_events` is an append-only audit
 * table protected by the `audit_events_append_only` BEFORE UPDATE trigger, which raises P0001
 * on any UPDATE and must never be disabled or bypassed. Historical string-scalar payloads stay
 * readable (Drizzle jsonb read mapping parses them back to objects; SQL `payload->>'key'`
 * returns NULL on a string scalar without raising), and `prepare: false` stops new string rows.
 */
export const JSONB_DOUBLE_ENCODING_WHITELIST: readonly {
  table: string;
  column: string;
}[] = [
  { table: "enterprise_settings", column: "value" },
  { table: "network_policies", column: "rules" },
  { table: "approval_requests", column: "action" },
  { table: "approval_requests", column: "result" },
  { table: "computer_snapshot", column: "elements" },
  { table: "computer_activity_steps", column: "detail" },
  { table: "users", column: "preferences" },
  { table: "agents", column: "configuration" },
  { table: "agents", column: "override" },
  { table: "channels", column: "override" },
  { table: "credentials", column: "metadata" },
  { table: "routine_runs", column: "waiting" },
  { table: "devices", column: "capabilities" },
  { table: "devices", column: "allowed_roots" },
  { table: "group_messages", column: "details" },
  { table: "live_panels", column: "sources" },
  { table: "live_panels", column: "data_sources" },
  { table: "live_panels", column: "source_state" },
  { table: "live_panels", column: "previous" },
  { table: "panel_library_versions", column: "definition" },
  { table: "bot_panel_instances", column: "size" },
  { table: "bot_panel_instance_versions", column: "definition" },
  { table: "panel_drafts", column: "definition" },
  { table: "panel_states", column: "payload" },
  { table: "panel_operations", column: "result" },
  { table: "panel_capability_grants", column: "grant" },
  { table: "panel_task_requests", column: "args" },
  { table: "sign_in_requests", column: "continuation" },
  { table: "mcp_tools", column: "input_schema" },
  { table: "sandboxed_components", column: "draft_argument_schema" },
  { table: "sandboxed_components", column: "published_argument_schema" },
  { table: "sandboxed_components", column: "sample_arguments" },
  { table: "responsibilities", column: "subscriptions" },
  { table: "responsibility_events", column: "payload" },
  { table: "responsibility_runs", column: "waiting" },
  { table: "responsibility_runs", column: "continuation" },
  { table: "responsibility_triggers", column: "config" },
  { table: "work_items", column: "payload" },
  { table: "workflows", column: "definition" },
  { table: "workflow_runs", column: "definition" },
  { table: "workflow_runs", column: "inputs" },
  { table: "workflow_runs", column: "bindings" },
  { table: "workflow_runs", column: "state" },
  { table: "workflow_run_events", column: "data" },
];

export type JsonbRepairColumnStat = {
  table: string;
  column: string;
  badBefore: number;
  updated: number;
  badAfter: number;
};

export type JsonbRepairReport = {
  schema: string;
  totalUpdated: number;
  tables: JsonbRepairColumnStat[];
};

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function badRowCondition(column: string): string {
  const col = quoteIdent(column);
  return `jsonb_typeof(${col}) = 'string' AND left(btrim(${col} #>> '{}'), 1) IN ('{', '[') AND pg_input_is_valid(ltrim(${col} #>> '{}'), 'jsonb')`;
}

async function scalarCount(
  sql: UnsafeSqlRunner,
  query: string,
): Promise<number> {
  const rows = (await sql.unsafe(query)) as unknown as Record<string, unknown>[];
  return Number(rows[0]?.n ?? 0);
}

async function runRepairStatements(
  sql: UnsafeSqlRunner,
  schema: string,
): Promise<JsonbRepairReport> {
  await sql.unsafe("SET LOCAL lock_timeout = '10s'");
  const stats: JsonbRepairColumnStat[] = [];
  let totalUpdated = 0;

  for (const { table, column } of JSONB_DOUBLE_ENCODING_WHITELIST) {
    const present = await scalarCount(
      sql,
      `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${table}' AND column_name = '${column}' AND data_type = 'jsonb'`,
    );
    if (present === 0) {
      stats.push({ table, column, badBefore: 0, updated: 0, badAfter: 0 });
      continue;
    }

    const tableRef = `${quoteIdent(schema)}.${quoteIdent(table)}`;
    const condition = badRowCondition(column);
    const countQuery = `SELECT count(*)::int AS n FROM ${tableRef} WHERE ${condition}`;
    const badBefore = await scalarCount(sql, countQuery);
    let updated = 0;
    if (badBefore > 0) {
      const result = (await sql.unsafe(
        `UPDATE ${tableRef} SET ${quoteIdent(column)} = (${quoteIdent(column)} #>> '{}')::jsonb WHERE ${condition} RETURNING 1`,
      )) as unknown as unknown[];
      updated = Array.isArray(result)
        ? result.length
        : Number((result as { count?: number }).count ?? 0);
    }
    const badAfter = await scalarCount(sql, countQuery);
    totalUpdated += updated;
    stats.push({ table, column, badBefore, updated, badAfter });
  }

  return { schema, totalUpdated, tables: stats };
}

/**
 * Unwraps only double-encoded JSON object/array string scalars on whitelisted custom jsonb columns.
 * Plain strings (including '{hello' or '123'), numbers, booleans, NULL, and already-valid objects or
 * arrays never match the WHERE. Runs inside a single transaction and is idempotent.
 */
export async function repairDoubleEncodedJsonbColumns(
  client: UnsafeSqlRunner,
  options: {
    schema?: string;
    log?: (line: string) => void;
  } = {},
): Promise<JsonbRepairReport> {
  const schema = options.schema ?? "public";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid schema identifier for jsonb repair: ${schema}`);
  }

  const beginCapable = client as UnsafeSqlRunner & {
    begin?: (fn: (tx: UnsafeSqlRunner) => Promise<JsonbRepairReport>) => Promise<JsonbRepairReport>;
  };

  let report: JsonbRepairReport;
  if (typeof beginCapable.begin === "function") {
    report = await beginCapable.begin((tx) => runRepairStatements(tx, schema));
  } else {
    await client.unsafe("BEGIN");
    try {
      report = await runRepairStatements(client, schema);
      await client.unsafe("COMMIT");
    } catch (error) {
      await client.unsafe("ROLLBACK");
      throw error;
    }
  }

  const activeTables = report.tables.filter(
    (t) => t.badBefore > 0 || t.updated > 0 || t.badAfter > 0,
  );
  const logLine = JSON.stringify({
    type: "jsonb-double-encoding-repair",
    schema: report.schema,
    totalUpdated: report.totalUpdated,
    tables: activeTables,
  });
  if (options.log) options.log(logLine);
  else logger.info(logLine);

  return report;
}

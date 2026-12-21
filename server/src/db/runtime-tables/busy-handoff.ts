import type { UnsafeSqlRunner } from "./types";

/**
 * Busy-send Queue Mode & Non-Queue Background Handoff schema extensions (Phase 1).
 *
 * All ALTER TABLE / CREATE INDEX statements are guarded with `to_regclass(...) IS NOT NULL`
 * so `ensureAllRuntimeTables` remains safe when executed before domain stores create their
 * base tables (e.g. PGlite bootstrap), while each store's `ensure()` also invokes its
 * matching helper immediately after ensuring its base table.
 */

export const THREAD_INBOX_HANDOFF_DDL_SQL = `
DO $$ BEGIN
  IF to_regclass('public.chisabot_thread_inbox') IS NOT NULL THEN
    ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS queue_order bigint NOT NULL DEFAULT 0;
    ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS hold_reason text;
    ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS route_strategy text;
    ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS demoted_worker_id text;
    ALTER TABLE chisabot_thread_inbox ADD COLUMN IF NOT EXISTS status_snapshot jsonb;
    CREATE INDEX IF NOT EXISTS chisabot_thread_inbox_queue_order
      ON chisabot_thread_inbox(thread_id, status, queue_order, created_at, id);
  END IF;
END $$;
`;

export const WORKERS_HANDOFF_DDL_SQL = `
DO $$ BEGIN
  IF to_regclass('public.chisabot_workers') IS NOT NULL THEN
    ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS source_kind text NOT NULL DEFAULT 'delegated';
    ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS demoted_from_run_id text;
    ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS demoted_by_message_id text;
    ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS demotion_mode text;
    ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS handoff_context jsonb;
    ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS adopted_local_agent_task_id text;
    ALTER TABLE chisabot_workers ADD COLUMN IF NOT EXISTS adopted_dsh_session_id text;
    CREATE UNIQUE INDEX IF NOT EXISTS chisabot_workers_demoted_run
      ON chisabot_workers(demoted_from_run_id)
      WHERE demoted_from_run_id IS NOT NULL AND status <> 'cancelled';
  END IF;
END $$;
`;

export const LOCAL_RUNS_HANDOFF_DDL_SQL = `
DO $$ BEGIN
  IF to_regclass('public.chisabot_local_runs') IS NOT NULL THEN
    ALTER TABLE chisabot_local_runs ADD COLUMN IF NOT EXISTS demoted_to_worker_id text;
  END IF;
END $$;
`;

export const TOOL_OPERATIONS_HANDOFF_DDL_SQL = `
DO $$ BEGIN
  IF to_regclass('public.chisabot_tool_operations') IS NOT NULL THEN
    ALTER TABLE chisabot_tool_operations ADD COLUMN IF NOT EXISTS adopted_by_worker_id text;
  END IF;
END $$;
`;

export const BUSY_HANDOFF_SCHEMA_SQL = [
  THREAD_INBOX_HANDOFF_DDL_SQL,
  WORKERS_HANDOFF_DDL_SQL,
  LOCAL_RUNS_HANDOFF_DDL_SQL,
  TOOL_OPERATIONS_HANDOFF_DDL_SQL,
].join("\n");

export async function ensureThreadInboxHandoffColumns(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(THREAD_INBOX_HANDOFF_DDL_SQL);
}

export async function ensureWorkersHandoffColumns(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(WORKERS_HANDOFF_DDL_SQL);
}

export async function ensureLocalRunsHandoffColumns(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(LOCAL_RUNS_HANDOFF_DDL_SQL);
}

export async function ensureToolOperationsHandoffColumns(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(TOOL_OPERATIONS_HANDOFF_DDL_SQL);
}

export async function ensureBusyHandoffTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await ensureThreadInboxHandoffColumns(client);
  await ensureWorkersHandoffColumns(client);
  await ensureLocalRunsHandoffColumns(client);
  await ensureToolOperationsHandoffColumns(client);
}

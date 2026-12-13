import type { UnsafeSqlRunner } from "./types";

export const THREAD_BRANCHES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_thread_branch_nodes (
  thread_id text NOT NULL REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
  message_id text NOT NULL,
  parent_message_id text,
  sibling_order integer NOT NULL DEFAULT 0,
  role text NOT NULL,
  message jsonb NOT NULL,
  run_id text,
  event_seq_start bigint,
  event_seq_end bigint,
  active_child_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, message_id)
);
CREATE INDEX IF NOT EXISTS chisabot_thread_branch_nodes_parent
  ON chisabot_thread_branch_nodes (thread_id, parent_message_id, sibling_order);
CREATE TABLE IF NOT EXISTS chisabot_thread_branch_state (
  thread_id text PRIMARY KEY REFERENCES chisabot_local_threads(id) ON DELETE CASCADE,
  active_root_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function ensureThreadBranchesTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  const rows = (await client.unsafe(
    "SELECT to_regclass('public.chisabot_local_threads')::text AS tbl",
  )) as { tbl: string | null }[];
  if (rows[0]?.tbl) {
    await client.unsafe(THREAD_BRANCHES_SCHEMA_SQL);
  }
}

import type { UnsafeSqlRunner } from "./types";

export const DSH_PENDING_DISPOSALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_dsh_pending_disposals (
  target_id text NOT NULL,
  session_id text NOT NULL,
  target_json jsonb NOT NULL,
  actor_id text NOT NULL,
  run_id text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 12,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (target_id, session_id)
);
CREATE INDEX IF NOT EXISTS chisabot_dsh_pending_disposals_retry_idx
  ON chisabot_dsh_pending_disposals (attempts, updated_at);
`;

export async function ensureDshPendingDisposalsTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(DSH_PENDING_DISPOSALS_SCHEMA_SQL);
}

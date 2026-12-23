import type { UnsafeSqlRunner } from "./types";

export const CONTINUATION_GUARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_continuation_guard (
  thread_id text PRIMARY KEY,
  no_progress_strikes integer NOT NULL DEFAULT 0,
  last_error text,
  same_error_strikes integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function ensureContinuationGuardTable(client: UnsafeSqlRunner) {
  await client.unsafe(CONTINUATION_GUARD_SCHEMA_SQL);
}

import type { UnsafeSqlRunner } from "./types";

export const USAGE_EVENTS_CACHE_TIMING_MIGRATION_SQL = `
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS cache_read_tokens bigint;
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS cache_write_tokens bigint;
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS ttft_ms bigint;
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS generation_ms bigint;
`;

export const USAGE_EVENTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_usage_events (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  kind text NOT NULL DEFAULT 'chat',
  model_id text NOT NULL,
  effort text NOT NULL DEFAULT 'default',
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  reasoning_tokens bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chisabot_usage_events_user_created
  ON chisabot_usage_events (owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chisabot_usage_events_created
  ON chisabot_usage_events (created_at);
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT '';
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS agent_id text NOT NULL DEFAULT '';
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS scenario text NOT NULL DEFAULT '';
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS duration_ms bigint NOT NULL DEFAULT 0;
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ok';
ALTER TABLE chisabot_usage_events ADD COLUMN IF NOT EXISTS error_kind text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_chisabot_usage_events_user_agent_created
  ON chisabot_usage_events (owner_user_id, agent_id, created_at DESC);
${USAGE_EVENTS_CACHE_TIMING_MIGRATION_SQL}
`;

export async function ensureUsageEventsTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(USAGE_EVENTS_SCHEMA_SQL);
}

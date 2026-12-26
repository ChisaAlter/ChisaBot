import type { UnsafeSqlRunner } from "./types";

export const MEMORY_REVIEW_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_memory_review_settings (
  owner_user_id text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  idle_minutes integer NOT NULL DEFAULT 30,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS chisabot_memory_review_state (
  owner_user_id text NOT NULL,
  thread_id text NOT NULL,
  agent_id text,
  reviewed_message_count integer NOT NULL DEFAULT 0,
  last_reviewed_at timestamptz,
  last_attempt_at timestamptz,
  last_error text,
  PRIMARY KEY (owner_user_id, thread_id)
);
CREATE TABLE IF NOT EXISTS chisabot_memory_review_batches (
  batch_id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  agent_id text,
  thread_id text,
  summary text NOT NULL DEFAULT '',
  changes jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz
);
CREATE INDEX IF NOT EXISTS chisabot_memory_review_batches_owner
  ON chisabot_memory_review_batches (owner_user_id, created_at DESC);
ALTER TABLE chisabot_memory_review_state ADD COLUMN IF NOT EXISTS signal_carry jsonb;
ALTER TABLE chisabot_memory_review_settings ADD COLUMN IF NOT EXISTS instruction_fingerprint text;
`;

export async function ensureMemoryReviewTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(MEMORY_REVIEW_SCHEMA_SQL);
}

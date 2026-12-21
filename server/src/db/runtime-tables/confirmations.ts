import type { UnsafeSqlRunner } from "./types";

export const CONFIRMATIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_confirm_prefs (
  owner_user_id text NOT NULL, category text NOT NULL, mode text NOT NULL,
  note text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, category)
);
CREATE TABLE IF NOT EXISTS chisabot_confirm_rules (
  id text PRIMARY KEY, owner_user_id text NOT NULL, text text NOT NULL, category text NOT NULL,
  mode text NOT NULL, keywords jsonb NOT NULL DEFAULT '[]'::jsonb, source text NOT NULL DEFAULT 'user',
  agent_id text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chisabot_confirm_rules_owner ON chisabot_confirm_rules(owner_user_id, created_at);
CREATE TABLE IF NOT EXISTS chisabot_confirm_requests (
  id text PRIMARY KEY, owner_user_id text NOT NULL, agent_id text NOT NULL,
  thread_id text, tool_call_id text, category text NOT NULL, tool text NOT NULL,
  title text NOT NULL, target text, details jsonb NOT NULL DEFAULT '[]'::jsonb, digest text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending', decided_via text, external text, consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), decided_at timestamptz,
  expires_at timestamptz NOT NULL
);
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS continuation jsonb;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS origin_task_id text;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS origin_task_title text;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS reply_to_message_id text;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS reply_to_excerpt text;
ALTER TABLE chisabot_confirm_requests ADD COLUMN IF NOT EXISTS demoted_worker_id text;
CREATE INDEX IF NOT EXISTS chisabot_confirm_requests_thread ON chisabot_confirm_requests(owner_user_id, thread_id, created_at);
CREATE INDEX IF NOT EXISTS chisabot_confirm_requests_owner ON chisabot_confirm_requests(owner_user_id, created_at);
CREATE INDEX IF NOT EXISTS chisabot_confirm_requests_external ON chisabot_confirm_requests(external) WHERE external IS NOT NULL;
CREATE TABLE IF NOT EXISTS chisabot_bot_permissions (
  owner_user_id text NOT NULL, agent_id text NOT NULL, mode text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by text,
  PRIMARY KEY (owner_user_id, agent_id)
);
`;

export async function ensureConfirmationTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(CONFIRMATIONS_SCHEMA_SQL);
}

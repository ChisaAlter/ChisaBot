import type { UnsafeSqlRunner } from "./types";

export const VAULT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_vault_secrets (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  name text NOT NULL,
  label text NOT NULL,
  domains jsonb NOT NULL DEFAULT '[]'::jsonb,
  value text NOT NULL,
  hint text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  UNIQUE (owner_user_id, name)
);
CREATE TABLE IF NOT EXISTS chisabot_vault_requests (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  agent_id text NOT NULL,
  name text NOT NULL,
  label text NOT NULL,
  purpose text,
  domains jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chisabot_vault_requests_owner ON chisabot_vault_requests (owner_user_id, created_at DESC);
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS service text;
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS fields jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS call_key text;
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS thread_id text;
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS run_id text;
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS continuation jsonb;
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS receipt jsonb;
ALTER TABLE chisabot_vault_requests ADD COLUMN IF NOT EXISTS submission_id text;
DROP INDEX IF EXISTS chisabot_vault_requests_call_key_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS chisabot_vault_requests_call_key_owner_uidx ON chisabot_vault_requests (owner_user_id, call_key) WHERE call_key IS NOT NULL;
`;

export async function ensureVaultTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(VAULT_SCHEMA_SQL);
}

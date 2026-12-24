import type { UnsafeSqlRunner } from "./types";

export const EXTERNAL_API_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_api_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  name text NOT NULL,
  token_prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS chisabot_api_tokens_user_created
  ON chisabot_api_tokens(user_id, created_at DESC);
`;

export async function ensureExternalApiTables(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(EXTERNAL_API_SCHEMA_SQL);
}

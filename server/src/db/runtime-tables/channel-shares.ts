import type { UnsafeSqlRunner } from "./types";

export const CHANNEL_SHARES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_channel_shares (
  id text PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  owner_user_id text NOT NULL,
  channel_id text NOT NULL,
  title text NOT NULL,
  bot_name text,
  message_count integer NOT NULL DEFAULT 0,
  snapshot_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS chisabot_channel_shares_owner_channel
  ON chisabot_channel_shares (owner_user_id, channel_id, created_at DESC);
`;

export async function ensureChannelSharesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(CHANNEL_SHARES_SCHEMA_SQL);
}

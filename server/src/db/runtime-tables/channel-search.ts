import type { UnsafeSqlRunner } from "./types";

export const CHANNEL_SEARCH_INDEX_STATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS channel_search_index_state (
  key text PRIMARY KEY,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

export const CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS channel_search_messages (
  owner_user_id text NOT NULL,
  channel_id text NOT NULL,
  thread_id text NOT NULL DEFAULT '',
  message_id text NOT NULL,
  source_kind text NOT NULL,
  role text NOT NULL,
  agent_id text,
  message_ord integer NOT NULL DEFAULT 0,
  message_created_at timestamptz NOT NULL DEFAULT now(),
  body_text text NOT NULL,
  search_grams text[] NOT NULL DEFAULT '{}'::text[],
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_kind, channel_id, thread_id, message_id),
  CONSTRAINT channel_search_messages_source_kind_check CHECK (source_kind IN ('direct', 'group')),
  CONSTRAINT channel_search_messages_role_check CHECK (role IN ('user', 'assistant'))
);
CREATE INDEX IF NOT EXISTS channel_search_messages_grams_gin_idx
  ON channel_search_messages USING gin (search_grams) WITH (fastupdate = off);
CREATE INDEX IF NOT EXISTS channel_search_messages_owner_channel_recency_idx
  ON channel_search_messages USING btree (owner_user_id, channel_id, message_created_at DESC, message_ord DESC);
CREATE INDEX IF NOT EXISTS channel_search_messages_thread_idx
  ON channel_search_messages USING btree (source_kind, thread_id);
CREATE INDEX IF NOT EXISTS channel_search_messages_channel_recency_idx
  ON channel_search_messages USING btree (channel_id, message_created_at DESC, message_ord DESC);
${CHANNEL_SEARCH_INDEX_STATE_SCHEMA_SQL}`;

export async function ensureChannelSearchIndexStateTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(CHANNEL_SEARCH_INDEX_STATE_SCHEMA_SQL);
}

export async function ensureChannelSearchMessagesTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(CHANNEL_SEARCH_MESSAGES_SCHEMA_SQL);
}

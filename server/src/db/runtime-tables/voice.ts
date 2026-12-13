import type { UnsafeSqlRunner } from "./types";

export const VOICE_TURNS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_voice_turns (
  turn_id text PRIMARY KEY,
  call_id text NOT NULL,
  user_id text NOT NULL,
  bot_id text NOT NULL,
  channel_id text NOT NULL,
  user_text text NOT NULL,
  spoken_text text NOT NULL DEFAULT '',
  draft_text text,
  interrupted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function ensureVoiceTurnsTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(VOICE_TURNS_SCHEMA_SQL);
}

/**
 * Unified runtime table DDL bootstrap for tables not yet frozen into a numbered Drizzle SQL migration.
 *
 * Executed both by `server/scripts/migrate.ts` (PostgreSQL deployments) and by
 * `server/src/db/pglite-client.ts` (embedded PGlite desktop-local & test runtimes), so business
 * modules and `server/src/index.ts` never scatter inline `CREATE TABLE IF NOT EXISTS` statements.
 */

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

export type UnsafeSqlRunner = {
  unsafe(sqlText: string, params?: unknown[]): Promise<unknown>;
};

export async function ensureVoiceTurnsTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(VOICE_TURNS_SCHEMA_SQL);
}

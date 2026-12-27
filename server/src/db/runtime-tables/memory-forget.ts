import type { UnsafeSqlRunner } from "./types";

export const MEMORY_FORGET_BACKUP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_memory_forget_backups (
  batch_id text NOT NULL,
  owner_user_id text NOT NULL,
  note_id text NOT NULL,
  original jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, note_id)
);
CREATE INDEX IF NOT EXISTS chisabot_memory_forget_backups_owner
  ON chisabot_memory_forget_backups (owner_user_id, created_at DESC);
`;

export async function ensureMemoryForgetBackupTable(
  client: UnsafeSqlRunner,
): Promise<void> {
  await client.unsafe(MEMORY_FORGET_BACKUP_SCHEMA_SQL);
}

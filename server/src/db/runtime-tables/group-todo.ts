import type { UnsafeSqlRunner } from "./types";

export const GROUP_TODOS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_todos (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS group_todos_channel_idx ON group_todos(channel_id, created_at, id);
`;

export async function ensureGroupTodosTable(client: UnsafeSqlRunner) {
  await client.unsafe(GROUP_TODOS_SCHEMA_SQL);
}

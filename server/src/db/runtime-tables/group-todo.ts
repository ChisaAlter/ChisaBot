import type { UnsafeSqlRunner } from "./types";

function groupTodosSchemaSql(options: {
  channelFk?: boolean;
  userFk?: boolean;
} = {}): string {
  const channelFk =
    options.channelFk === false
      ? ""
      : " REFERENCES channels(id) ON DELETE CASCADE";
  const userFk =
    options.userFk === false ? "" : " REFERENCES users(id) ON DELETE CASCADE";
  return `
CREATE TABLE IF NOT EXISTS group_todos (
  id text PRIMARY KEY,
  channel_id text NOT NULL${channelFk},
  owner_user_id text NOT NULL${userFk},
  text text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS group_todos_channel_idx ON group_todos(channel_id, created_at, id);
`;
}

export const GROUP_TODOS_SCHEMA_SQL = groupTodosSchemaSql();

async function tableExists(
  client: UnsafeSqlRunner,
  table: string,
): Promise<boolean> {
  const rows = (await client.unsafe(
    "SELECT to_regclass($1) IS NOT NULL AS exists",
    [`public.${table}`],
  )) as Array<{ exists?: boolean }>;
  return rows[0]?.exists === true;
}

export async function ensureGroupTodosTable(client: UnsafeSqlRunner) {
  const [hasChannels, hasUsers] = await Promise.all([
    tableExists(client, "channels"),
    tableExists(client, "users"),
  ]);
  await client.unsafe(
    groupTodosSchemaSql({ channelFk: hasChannels, userFk: hasUsers }),
  );
}

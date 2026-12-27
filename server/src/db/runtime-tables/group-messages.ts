import type { UnsafeSqlRunner } from "./types";

/**
 * 频道（群聊）消息表的查询索引。`group_messages` 本体由 Drizzle 迁移创建，这里只补索引（幂等）。
 *
 * OpenBot #42212 同族（只借思路不复制代码）：启动/去重检查应按来源 ID 走索引单行查询，
 * 不读整段频道历史（含已完成消息）。`details->>'sourceMessageId'` 是入站来源去重的查询键。
 */
export const GROUP_MESSAGES_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS group_messages_source_idx
  ON group_messages (channel_id, ((details->>'sourceMessageId')));
CREATE INDEX IF NOT EXISTS group_messages_waiting_approval_idx
  ON group_messages (((details->>'approvalId'))) WHERE status = 'waiting';
`;

export async function ensureGroupMessageIndexes(
  client: UnsafeSqlRunner,
): Promise<void> {
  const rows = (await client.unsafe(
    "SELECT to_regclass('group_messages')::text AS present",
  )) as { present: string | null }[] | undefined;
  if (!rows?.[0]?.present) return;
  await client.unsafe(GROUP_MESSAGES_INDEXES_SQL);
}

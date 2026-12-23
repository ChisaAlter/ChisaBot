import type { Message, RunAgentInput } from "@ag-ui/client";
import type { Database } from "../db/client";

type SqlExecutor = Pick<Database["$client"], "unsafe">;

/**
 * PERF-02: 只把线程里还没有的消息写进 commands / dsh_runs 的 input。
 *
 * 客户端上翻历史后会把整段已加载消息一起上传；服务端 `run-execution` 本来就会用
 * `mergeConversationMessages(stored, incoming)` 以存储历史为准合并，所以旧消息对运行没有贡献，
 * 却会让每轮 input 变成 O(n) 并永久留在库里。这里按存储消息 id 过滤，只保留新消息；
 * 重新生成等场景若新消息为空，至少保留最后一条用户消息，保证 admission / 恢复仍能定位本轮。
 */
export async function trimInputMessagesToNew(
  sql: SqlExecutor,
  threadId: string,
  messages: readonly Message[],
): Promise<Message[]> {
  if (messages.length === 0) return [];
  const rows = await sql.unsafe<{ ids: unknown }[]>(
    `SELECT COALESCE(
       (
         SELECT jsonb_agg(elem->>'id')
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(t.messages) = 'array' THEN t.messages ELSE '[]'::jsonb END
         ) AS elem
         WHERE elem->>'id' IS NOT NULL
       ),
       '[]'::jsonb
     ) AS ids
     FROM chisabot_local_threads t
     WHERE t.id = $1`,
    [threadId],
  );
  const stored = new Set(
    Array.isArray(rows[0]?.ids)
      ? (rows[0].ids as unknown[]).filter(
          (id): id is string => typeof id === "string",
        )
      : [],
  );
  if (stored.size === 0) return [...messages];
  const fresh = messages.filter((message) => !stored.has(message.id));
  const latestUser = messages.findLast((message) => message.role === "user");
  if (latestUser && !fresh.some((message) => message.id === latestUser.id)) {
    fresh.push(latestUser);
  }
  return fresh;
}

export async function trimRunInputToNewMessages(
  sql: SqlExecutor,
  input: RunAgentInput,
): Promise<RunAgentInput> {
  const messages = await trimInputMessagesToNew(
    sql,
    input.threadId,
    input.messages,
  );
  return messages.length === input.messages.length
    ? input
    : { ...input, messages };
}

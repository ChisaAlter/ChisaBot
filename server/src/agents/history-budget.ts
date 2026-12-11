/**
 * 历史恢复工具名与旧版历史摘要缓存清理（原 Hermes 内核压缩引擎已退役）：
 *
 * - {@link HISTORY_RECOVER_TOOL}：供 `agents/history-recover.ts` 挂载按消息 id 取回原文的工具。
 * - {@link forgetHistorySummaries}：供 `local-conversations.ts` 在截断或切换分支时清理旧版
 *   `chisabot_history_summaries` 表中可能残留的摘要行；新库无此表时静默返回 0。
 */
import type { Database } from "../db/client";

/**
 * 取回被省略内容的工具名（实现在 agents/history-recover.ts）：占位符和摘要把这个名字
 * 连同消息 id 一起写给模型，模型按需取回原文——原文一直在数据库里，这里只改发出的副本。
 */
export const HISTORY_RECOVER_TOOL = "history_recover";

/**
 * 截断（重新生成 / 编辑后重发）后：覆盖范围里有被截掉的消息的摘要全部删掉（local-conversations.ts 调用）。
 * 表不存在 / 出错时返回 0，不影响截断本身（内容摘要对不上的缓存本来也不会被用到）。
 */
export async function forgetHistorySummaries(
  database: Database,
  threadId: string,
  removedIds: readonly string[],
): Promise<number> {
  if (!removedIds.length) return 0;
  try {
    const rows = await database.$client.unsafe<{ id: string }[]>(
      `DELETE FROM chisabot_history_summaries
       WHERE thread_id = $1 AND message_ids ?| ARRAY(SELECT jsonb_array_elements_text($2::text::jsonb))
       RETURNING id::text AS id`,
      [threadId, JSON.stringify(removedIds)],
    );
    return rows.length;
  } catch {
    return 0;
  }
}

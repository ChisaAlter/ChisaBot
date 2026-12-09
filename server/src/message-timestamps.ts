import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../shared/message-timestamp";
import { isRecordObject as isRecord } from "../../shared/record-guards";
import type { Database } from "./db/client";

/**
 * 老消息零迁移只读时间戳回填器（CB-160）：
 * - 不建新表、不改 schema、不写回 `chisabot_local_threads.messages`；
 * - 仅针对缺失 `metadata.createdAt` 的 `user` / `assistant` 消息按精确 `(thread_id, messageId)` 查询
 *   `chisabot_local_events`（取 `MIN(created_at)` 防止多轮 `RUN_STARTED` 重复携带导致漂移），
 *   用户消息未命中时再补查 `chisabot_thread_inbox` 与 `chisabot_conversation_commands`；
 * - 精确匹配不到时严格返回无时间（严禁用会话 `updated_at`、`created_at` 或邻近消息时间冒充）；
 * - 历史事件 `created_at` 写后不可变，进程内按 `(threadId, messageId)` 有界缓存 20,000 条。
 */

const CACHE_LIMIT = 20_000;

export type TimestampRow = {
  message_id: string | null;
  created_at: Date | string | null;
};

export type TimestampQueryExecutor = (
  query: string,
  params: readonly string[],
) => Promise<TimestampRow[]>;

export const ASSISTANT_TIMESTAMP_SQL = `SELECT event->>'messageId' AS message_id, MIN(created_at) AS created_at
 FROM chisabot_local_events
 WHERE thread_id = $1
   AND event->>'type' = 'TEXT_MESSAGE_START'
   AND event->>'messageId' IN (SELECT jsonb_array_elements_text($2::text::jsonb))
 GROUP BY event->>'messageId'`;

export const USER_RUN_STARTED_TIMESTAMP_SQL = `SELECT m->>'id' AS message_id, MIN(e.created_at) AS created_at
 FROM chisabot_local_events e
 CROSS JOIN LATERAL jsonb_array_elements(
   CASE WHEN jsonb_typeof(e.event->'input'->'messages') = 'array'
        THEN e.event->'input'->'messages' ELSE '[]'::jsonb END
 ) AS m
 WHERE e.thread_id = $1
   AND e.event->>'type' = 'RUN_STARTED'
   AND m->>'id' IN (SELECT jsonb_array_elements_text($2::text::jsonb))
 GROUP BY m->>'id'`;

export const USER_INBOX_TIMESTAMP_SQL = `SELECT id AS message_id, created_at
 FROM chisabot_thread_inbox
 WHERE thread_id = $1
   AND id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`;

export const USER_COMMAND_TIMESTAMP_SQL = `SELECT command_id AS message_id, created_at
 FROM chisabot_conversation_commands
 WHERE thread_id = $1
   AND command_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`;

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** 扫描消息列表中缺失 `metadata.createdAt` 的 `user` / `assistant` 消息 ID（去重保序）。 */
export function collectMissingMessageTimestampIds(
  messages: readonly unknown[],
): {
  missingAssistantIds: string[];
  missingUserIds: string[];
} {
  const missingAssistantIds = new Set<string>();
  const missingUserIds = new Set<string>();

  for (const message of messages) {
    if (!isRecord(message)) continue;
    const role = message.role;
    if (role !== "user" && role !== "assistant") continue;
    const id = message.id;
    if (typeof id !== "string" || id.length === 0) continue;
    if (readMessageCreatedAt(message) !== undefined) continue;
    if (role === "assistant") missingAssistantIds.add(id);
    else missingUserIds.add(id);
  }

  return {
    missingAssistantIds: [...missingAssistantIds],
    missingUserIds: [...missingUserIds],
  };
}

/** 不可变地将查得的权威时间戳写回缺失 `metadata.createdAt` 的 `user` / `assistant` 消息。 */
export function applyResolvedMessageTimestamps<T>(
  messages: readonly T[],
  resolved: ReadonlyMap<string, string>,
): { messages: T[]; materializedCount: number } {
  if (resolved.size === 0 || messages.length === 0) {
    return { messages: [...messages], materializedCount: 0 };
  }
  let materializedCount = 0;
  const next = messages.map((message) => {
    if (!isRecord(message)) return message;
    const role = message.role;
    if (role !== "user" && role !== "assistant") return message;
    const id = message.id;
    if (typeof id !== "string" || id.length === 0) return message;
    if (readMessageCreatedAt(message) !== undefined) return message;
    const iso = resolved.get(id);
    if (!iso) return message;
    const stamped = withMessageCreatedAt(message, iso) as T;
    if (stamped !== message) materializedCount += 1;
    return stamped;
  });
  return { messages: next, materializedCount };
}

/**
 * CB-160 / CB-031 共用的权威时间戳精确查询（fail-closed）：
 * - 助手消息按 `TEXT_MESSAGE_START` 取 `MIN(created_at)`；
 * - 用户消息依次按 `RUN_STARTED`（`MIN(created_at)`）→ `chisabot_thread_inbox` → `chisabot_conversation_commands` 精确匹配；
 * - 查不到严格留空，绝不伪造；数据库错误向外抛出，禁止上层在查询失败时继续裁剪事件。
 */
export async function resolveAuthoritativeMessageTimestamps(params: {
  threadId: string;
  missingAssistantIds: readonly string[];
  missingUserIds: readonly string[];
  query: TimestampQueryExecutor;
  hasInboxTable?: () => Promise<boolean>;
}): Promise<Map<string, string>> {
  const {
    threadId,
    missingAssistantIds,
    missingUserIds,
    query,
    hasInboxTable,
  } = params;
  const found = new Map<string, string>();

  if (missingAssistantIds.length > 0) {
    const rows = await query(ASSISTANT_TIMESTAMP_SQL, [
      threadId,
      JSON.stringify(missingAssistantIds),
    ]);
    for (const row of rows) {
      const iso = toIsoString(row.created_at);
      if (row.message_id && iso) found.set(row.message_id, iso);
    }
  }

  if (missingUserIds.length > 0) {
    const matched = new Set<string>();
    const primaryRows = await query(USER_RUN_STARTED_TIMESTAMP_SQL, [
      threadId,
      JSON.stringify(missingUserIds),
    ]);
    for (const row of primaryRows) {
      const iso = toIsoString(row.created_at);
      if (row.message_id && iso) {
        found.set(row.message_id, iso);
        matched.add(row.message_id);
      }
    }

    const afterPrimary = missingUserIds.filter((id) => !matched.has(id));
    if (
      afterPrimary.length > 0 &&
      (!hasInboxTable || (await hasInboxTable()))
    ) {
      const inboxRows = await query(USER_INBOX_TIMESTAMP_SQL, [
        threadId,
        JSON.stringify(afterPrimary),
      ]);
      for (const row of inboxRows) {
        const iso = toIsoString(row.created_at);
        if (row.message_id && iso) {
          found.set(row.message_id, iso);
          matched.add(row.message_id);
        }
      }
    }

    const afterInbox = missingUserIds.filter((id) => !matched.has(id));
    if (afterInbox.length > 0) {
      const commandRows = await query(USER_COMMAND_TIMESTAMP_SQL, [
        threadId,
        JSON.stringify(afterInbox),
      ]);
      for (const row of commandRows) {
        const iso = toIsoString(row.created_at);
        if (row.message_id && iso) {
          found.set(row.message_id, iso);
          matched.add(row.message_id);
        }
      }
    }
  }

  return found;
}

function cacheKey(threadId: string, messageId: string): string {
  return `${threadId}\0${messageId}`;
}

export type MessageTimestampsStore = ReturnType<typeof createMessageTimestamps>;

export function createMessageTimestamps(database: Database) {
  const sql = database.$client;
  const cache = new Map<string, string | null>();

  const readCache = (key: string): string | null | undefined => {
    if (!cache.has(key)) return undefined;
    const value = cache.get(key) ?? null;
    // LRU 刷新热点键
    cache.delete(key);
    cache.set(key, value);
    return value;
  };

  const writeCache = (key: string, value: string | null): void => {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size <= CACHE_LIMIT) return;
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  };

  async function queryRows(
    query: string,
    params: readonly unknown[],
  ): Promise<{ ok: true; rows: TimestampRow[] } | { ok: false; rows: [] }> {
    try {
      const rows = await sql.unsafe<TimestampRow[]>(query, [...params]);
      return { ok: true, rows };
    } catch {
      return { ok: false, rows: [] };
    }
  }

  async function lookupMissingWithStatus(
    threadId: string,
    missingAssistantIds: readonly string[],
    missingUserIds: readonly string[],
  ): Promise<{ found: Map<string, string>; complete: boolean }> {
    const found = new Map<string, string>();
    let complete = true;

    if (missingAssistantIds.length > 0) {
      const result = await queryRows(ASSISTANT_TIMESTAMP_SQL, [
        threadId,
        JSON.stringify(missingAssistantIds),
      ]);
      if (result.ok) {
        const matched = new Set<string>();
        for (const row of result.rows) {
          const iso = toIsoString(row.created_at);
          if (row.message_id && iso) {
            found.set(row.message_id, iso);
            matched.add(row.message_id);
            writeCache(cacheKey(threadId, row.message_id), iso);
          }
        }
        for (const id of missingAssistantIds) {
          if (!matched.has(id)) {
            writeCache(cacheKey(threadId, id), null);
          }
        }
      } else {
        complete = false;
      }
    }

    if (missingUserIds.length > 0) {
      const matched = new Set<string>();
      const primary = await queryRows(USER_RUN_STARTED_TIMESTAMP_SQL, [
        threadId,
        JSON.stringify(missingUserIds),
      ]);
      if (primary.ok) {
        for (const row of primary.rows) {
          const iso = toIsoString(row.created_at);
          if (row.message_id && iso) {
            found.set(row.message_id, iso);
            matched.add(row.message_id);
            writeCache(cacheKey(threadId, row.message_id), iso);
          }
        }
      }

      const afterPrimary = missingUserIds.filter((id) => !matched.has(id));
      let inboxOk = true;
      if (afterPrimary.length > 0) {
        const inbox = await queryRows(USER_INBOX_TIMESTAMP_SQL, [
          threadId,
          JSON.stringify(afterPrimary),
        ]);
        inboxOk = inbox.ok;
        if (inbox.ok) {
          for (const row of inbox.rows) {
            const iso = toIsoString(row.created_at);
            if (row.message_id && iso) {
              found.set(row.message_id, iso);
              matched.add(row.message_id);
              writeCache(cacheKey(threadId, row.message_id), iso);
            }
          }
        }
      }

      const afterInbox = missingUserIds.filter((id) => !matched.has(id));
      let commandsOk = true;
      if (afterInbox.length > 0) {
        const commands = await queryRows(USER_COMMAND_TIMESTAMP_SQL, [
          threadId,
          JSON.stringify(afterInbox),
        ]);
        commandsOk = commands.ok;
        if (commands.ok) {
          for (const row of commands.rows) {
            const iso = toIsoString(row.created_at);
            if (row.message_id && iso) {
              found.set(row.message_id, iso);
              matched.add(row.message_id);
              writeCache(cacheKey(threadId, row.message_id), iso);
            }
          }
        }
      }

      // 仅在全部来源查询均未发生异常时缓存 miss，避免短暂 DB 故障把可回填消息钉死为空。
      if (primary.ok && inboxOk && commandsOk) {
        for (const id of missingUserIds) {
          if (!matched.has(id)) {
            writeCache(cacheKey(threadId, id), null);
          }
        }
      } else {
        complete = false;
      }
    }

    return { found, complete };
  }

  /**
   * 仅对缺失 `metadata.createdAt` 的 `user` / `assistant` 消息做精确只读回填，
   * 并返回是否所有数据库查询均无异常；全部已有时间戳时 0 SQL 短路返回；不修改传入对象。
   */
  async function annotateMessagesWithStatus<T>(
    threadId: string,
    messages: readonly T[],
  ): Promise<{ messages: T[]; complete: boolean }> {
    if (messages.length === 0) return { messages: [], complete: true };
    const resolved = new Map<string, string>();
    const missingAssistantIds = new Set<string>();
    const missingUserIds = new Set<string>();

    for (const message of messages) {
      if (!isRecord(message)) continue;
      const role = message.role;
      if (role !== "user" && role !== "assistant") continue;
      const id = message.id;
      if (typeof id !== "string" || id.length === 0) continue;
      if (readMessageCreatedAt(message) !== undefined) continue;

      const cached = readCache(cacheKey(threadId, id));
      if (cached !== undefined) {
        if (cached !== null) resolved.set(id, cached);
        continue;
      }
      if (role === "assistant") missingAssistantIds.add(id);
      else missingUserIds.add(id);
    }

    let complete = true;
    if (missingAssistantIds.size > 0 || missingUserIds.size > 0) {
      const queried = await lookupMissingWithStatus(
        threadId,
        [...missingAssistantIds],
        [...missingUserIds],
      );
      complete = queried.complete;
      for (const [id, iso] of queried.found) resolved.set(id, iso);
    }

    if (resolved.size === 0) return { messages: [...messages], complete };

    return {
      messages: applyResolvedMessageTimestamps(messages, resolved).messages,
      complete,
    };
  }

  /**
   * 仅对缺失 `metadata.createdAt` 的 `user` / `assistant` 消息做精确只读回填；
   * 全部已有时间戳时 0 SQL 短路返回；不修改传入对象。
   */
  async function annotateMessages<T>(
    threadId: string,
    messages: readonly T[],
  ): Promise<T[]> {
    return (await annotateMessagesWithStatus(threadId, messages)).messages;
  }

  return {
    annotateMessages,
    annotateMessagesWithStatus,
    cacheSize: () => cache.size,
  };
}

/** 同一个数据库共享一份回填缓存（与 `imageDimsFor` 同模式）。 */
const stores = new WeakMap<object, MessageTimestampsStore>();
export function messageTimestampsFor(
  database: Database,
): MessageTimestampsStore {
  let store = stores.get(database);
  if (!store) {
    store = createMessageTimestamps(database);
    stores.set(database, store);
  }
  return store;
}

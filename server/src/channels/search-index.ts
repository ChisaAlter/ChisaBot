/**
 * Normalized channel message search indexing (`channel_search_messages`):
 * - Extracts visible plain text for `user` / `assistant` messages and strips `⟦chisabot:...⟧` prefixes.
 * - Builds deduplicated lowercase Unicode unigrams + bigrams for built-in PostgreSQL `text[]` GIN indexing.
 * - Synchronizes direct (`chisabot_local_threads`) and group (`group_messages`) write paths atomically,
 *   diffing direct thread messages so unchanged turns incur zero bigram recomputation or DB writes.
 * - Provides an idempotent bounded-batch backfill routine for existing threads and group messages.
 */
import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { channelSearchMessages } from "../db/schema/conversations";

/** 只有用户与助手可见对话消息在聊天列表中有 [data-message-id] 锚点，tool / system / activity / reasoning 绝不暴露进搜索结果。 */
export const SEARCHABLE_MESSAGE_ROLES = new Set(["user", "assistant"]);

export function isSearchableMessageRole(
  role: unknown,
): role is "user" | "assistant" {
  return typeof role === "string" && SEARCHABLE_MESSAGE_ROLES.has(role);
}

export const SYNTHETIC_ORD_MESSAGE_ID_PREFIX = "__ord__:";

export function toPublicMessageId(
  messageId: string | null | undefined,
): string | null {
  if (typeof messageId !== "string" || messageId.length === 0) return null;
  if (messageId.startsWith(SYNTHETIC_ORD_MESSAGE_ID_PREFIX)) return null;
  return messageId;
}

export function extractSearchableText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; text?: string };
    if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
  }
  return parts.join("\n");
}

export function stripChisabotPrefix(body: string): string {
  return body.startsWith("⟦chisabot:") ? body.replace(/^⟦[^⟧]*⟧\n?/, "") : body;
}

/**
 * Generates deduplicated lowercase Unicode character unigrams and bigrams.
 * Unigrams support 1-character queries (e.g. single CJK ideographs); bigrams support 2+ character queries.
 */
export function buildSearchGrams(text: string): string[] {
  const chars = Array.from(text.toLowerCase());
  if (chars.length === 0) return [];
  const grams = new Set<string>();
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch !== undefined) grams.add(ch);
    const next = chars[i + 1];
    if (ch !== undefined && next !== undefined) {
      grams.add(ch + next);
    }
  }
  return Array.from(grams);
}

/**
 * Generates query grams for `search_grams @> $grams::text[]`:
 * - 1 code point -> `[char]` (matches stored unigrams)
 * - 2+ code points -> deduplicated adjacent bigrams (more selective than unigrams)
 */
export function buildQueryGrams(query: string): string[] {
  const chars = Array.from(query.toLowerCase());
  if (chars.length === 0) return [];
  if (chars.length === 1) {
    const only = chars[0];
    return only !== undefined ? [only] : [];
  }
  const grams = new Set<string>();
  for (let i = 0; i < chars.length - 1; i += 1) {
    const a = chars[i];
    const b = chars[i + 1];
    if (a !== undefined && b !== undefined) {
      grams.add(a + b);
    }
  }
  return Array.from(grams);
}

export type SearchIndexSqlClient = {
  unsafe(sqlText: string, params?: unknown[]): PromiseLike<unknown>;
};

async function queryRows<T>(
  sql: SearchIndexSqlClient,
  sqlText: string,
  params?: unknown[],
): Promise<T[]> {
  return (await sql.unsafe(sqlText, params)) as T[];
}

export type SearchableMessageInput = {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  createdAt?: unknown;
  metadata?: unknown;
};

type DesiredDirectRow = {
  messageId: string;
  role: "user" | "assistant";
  agentId: string | null;
  messageOrd: number;
  messageCreatedAt: Date;
  bodyText: string;
};

type ExistingDirectRow = {
  channel_id: string;
  message_id: string;
  role: string;
  agent_id: string | null;
  message_ord: number;
  message_created_at: Date | string;
  body_text: string;
};

type ThreadTargetRow = {
  channel_id: string | null;
  owner_user_id: string;
  agent_id: string | null;
  fallback_at: Date | string | null;
};

function parseValidDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function extractMessageTimestamp(
  message: SearchableMessageInput,
  fallback: Date,
): Date {
  const meta =
    message.metadata && typeof message.metadata === "object"
      ? (message.metadata as Record<string, unknown>)
      : null;
  const fromMeta =
    parseValidDate(meta?.createdAt) ?? parseValidDate(meta?.created_at);
  if (fromMeta) return fromMeta;
  const fromTop = parseValidDate(message.createdAt);
  return fromTop ?? fallback;
}

async function hasSearchIndexTables(
  sql: SearchIndexSqlClient,
): Promise<{ hasSearch: boolean; hasMappings: boolean }> {
  const rows = await queryRows<{ has_search: boolean; has_mappings: boolean }>(
    sql,
    `SELECT to_regclass('public.channel_search_messages') IS NOT NULL AS has_search,
            to_regclass('public.chisabot_channel_mappings') IS NOT NULL AS has_mappings`,
  );
  return {
    hasSearch: Boolean(rows[0]?.has_search),
    hasMappings: Boolean(rows[0]?.has_mappings),
  };
}

async function resolveDirectThreadTarget(
  sql: SearchIndexSqlClient,
  threadId: string,
): Promise<{
  channelId: string | null;
  ownerUserId: string;
  agentId: string | null;
  fallbackAt: Date;
} | null> {
  const rows = await queryRows<ThreadTargetRow>(
    sql,
    `SELECT m.channel_id,
            t.owner_user_id,
            t.agent_id,
            COALESCE(t.updated_at, t.created_at, now()) AS fallback_at
     FROM chisabot_local_threads t
     LEFT JOIN chisabot_channel_mappings m
       ON m.thread_id = t.id AND m.user_id = t.owner_user_id
     WHERE t.id = $1
     LIMIT 1`,
    [threadId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    channelId: row.channel_id ?? null,
    ownerUserId: row.owner_user_id,
    agentId: row.agent_id ?? null,
    fallbackAt: parseValidDate(row.fallback_at) ?? new Date(),
  };
}

const UPSERT_CHUNK_SIZE = 50;

async function upsertDirectRowsChunked(
  sql: SearchIndexSqlClient,
  ownerUserId: string,
  channelId: string,
  threadId: string,
  rows: DesiredDirectRow[],
): Promise<void> {
  for (let start = 0; start < rows.length; start += UPSERT_CHUNK_SIZE) {
    const chunk = rows.slice(start, start + UPSERT_CHUNK_SIZE);
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;
    for (const row of chunk) {
      const grams = buildSearchGrams(row.bodyText);
      valuesSql.push(
        `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, 'direct', $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, $${paramIndex + 7}::timestamptz, $${paramIndex + 8}, $${paramIndex + 9}::text[], now())`,
      );
      params.push(
        ownerUserId,
        channelId,
        threadId,
        row.messageId,
        row.role,
        row.agentId,
        row.messageOrd,
        row.messageCreatedAt.toISOString(),
        row.bodyText,
        grams,
      );
      paramIndex += 10;
    }
    await sql.unsafe(
      `INSERT INTO channel_search_messages (
         owner_user_id,
         channel_id,
         thread_id,
         message_id,
         source_kind,
         role,
         agent_id,
         message_ord,
         message_created_at,
         body_text,
         search_grams,
         updated_at
       )
       VALUES ${valuesSql.join(", ")}
       ON CONFLICT (source_kind, channel_id, thread_id, message_id)
       DO UPDATE SET
         owner_user_id = EXCLUDED.owner_user_id,
         role = EXCLUDED.role,
         agent_id = EXCLUDED.agent_id,
         message_ord = EXCLUDED.message_ord,
         message_created_at = EXCLUDED.message_created_at,
         body_text = EXCLUDED.body_text,
         search_grams = EXCLUDED.search_grams,
         updated_at = now()`,
      params,
    );
  }
}

export type SyncDirectThreadInput = {
  threadId: string;
  messages: readonly unknown[];
  ownerUserId?: string;
  channelId?: string;
  agentId?: string | null;
  fallbackTimestamp?: Date | string | null;
};

export type SyncDirectThreadResult = {
  upserted: number;
  deleted: number;
};

/**
 * Diffs a direct thread's `messages` array against existing rows in `channel_search_messages`,
 * deleting removed messages and upserting only inserted or changed messages.
 */
export async function syncDirectThreadSearchMessages(
  sql: SearchIndexSqlClient,
  input: SyncDirectThreadInput,
): Promise<SyncDirectThreadResult> {
  const tables = await hasSearchIndexTables(sql);
  if (!tables.hasSearch || !tables.hasMappings) {
    return { upserted: 0, deleted: 0 };
  }

  let channelId = input.channelId ?? null;
  let ownerUserId = input.ownerUserId ?? null;
  let agentId = input.agentId ?? null;
  let fallbackAt = parseValidDate(input.fallbackTimestamp) ?? null;

  if (!channelId || !ownerUserId || !fallbackAt) {
    const resolved = await resolveDirectThreadTarget(sql, input.threadId);
    if (!resolved) {
      await sql.unsafe(
        "DELETE FROM channel_search_messages WHERE source_kind = 'direct' AND thread_id = $1",
        [input.threadId],
      );
      return { upserted: 0, deleted: 0 };
    }
    channelId = channelId ?? resolved.channelId;
    ownerUserId = ownerUserId ?? resolved.ownerUserId;
    agentId = input.agentId !== undefined ? input.agentId : resolved.agentId;
    fallbackAt = fallbackAt ?? resolved.fallbackAt;
  }

  if (!channelId) {
    const removed = await queryRows<{ message_id: string }>(
      sql,
      "DELETE FROM channel_search_messages WHERE source_kind = 'direct' AND thread_id = $1 RETURNING message_id",
      [input.threadId],
    );
    return { upserted: 0, deleted: removed.length };
  }

  const desired = new Map<string, DesiredDirectRow>();
  for (let ord = 0; ord < input.messages.length; ord += 1) {
    const rawMessage = input.messages[ord];
    if (!rawMessage || typeof rawMessage !== "object") continue;
    const message = rawMessage as SearchableMessageInput;
    if (!isSearchableMessageRole(message.role)) continue;
    const raw = extractSearchableText(message.content);
    if (!raw) continue;
    const bodyText = stripChisabotPrefix(raw);
    if (!bodyText.trim()) continue;
    const messageId =
      typeof message.id === "string" && message.id.length > 0
        ? message.id
        : `${SYNTHETIC_ORD_MESSAGE_ID_PREFIX}${ord}`;
    desired.set(messageId, {
      messageId,
      role: message.role,
      agentId,
      messageOrd: ord,
      messageCreatedAt: extractMessageTimestamp(message, fallbackAt),
      bodyText,
    });
  }

  const existingRows = await queryRows<ExistingDirectRow>(
    sql,
    `SELECT channel_id, message_id, role, agent_id, message_ord, message_created_at, body_text
     FROM channel_search_messages
     WHERE source_kind = 'direct' AND thread_id = $1`,
    [input.threadId],
  );

  const existingById = new Map<string, ExistingDirectRow>();
  const staleChannelIds = new Set<string>();
  const toDeleteIds: string[] = [];

  for (const row of existingRows) {
    if (row.channel_id !== channelId) {
      staleChannelIds.add(row.channel_id);
      continue;
    }
    existingById.set(row.message_id, row);
    if (!desired.has(row.message_id)) {
      toDeleteIds.push(row.message_id);
    }
  }

  let deletedCount = 0;
  if (staleChannelIds.size > 0) {
    const removedStale = await queryRows<{ message_id: string }>(
      sql,
      `DELETE FROM channel_search_messages
       WHERE source_kind = 'direct' AND thread_id = $1 AND channel_id <> $2
       RETURNING message_id`,
      [input.threadId, channelId],
    );
    deletedCount += removedStale.length;
  }

  if (toDeleteIds.length > 0) {
    await sql.unsafe(
      `DELETE FROM channel_search_messages
       WHERE source_kind = 'direct'
         AND channel_id = $1
         AND thread_id = $2
         AND message_id = ANY($3::text[])`,
      [channelId, input.threadId, toDeleteIds],
    );
    deletedCount += toDeleteIds.length;
  }

  const toUpsert: DesiredDirectRow[] = [];
  for (const [messageId, next] of desired) {
    const prev = existingById.get(messageId);
    if (!prev) {
      toUpsert.push(next);
      continue;
    }
    const prevTime = parseValidDate(prev.message_created_at)?.getTime() ?? null;
    const nextTime = next.messageCreatedAt.getTime();
    if (
      prev.body_text !== next.bodyText ||
      prev.role !== next.role ||
      (prev.agent_id ?? null) !== (next.agentId ?? null) ||
      Number(prev.message_ord) !== next.messageOrd ||
      prevTime !== nextTime
    ) {
      toUpsert.push(next);
    }
  }

  if (toUpsert.length > 0) {
    await upsertDirectRowsChunked(
      sql,
      ownerUserId,
      channelId,
      input.threadId,
      toUpsert,
    );
  }

  return { upserted: toUpsert.length, deleted: deletedCount };
}

export type UpsertDirectMessageInput = {
  threadId: string;
  message: SearchableMessageInput;
  messageOrd?: number;
};

/**
 * Single-message incremental upsert/delete for `appendUserMessageInTx` and `updatePersistedUserMessage`.
 */
export async function upsertDirectSearchMessage(
  sql: SearchIndexSqlClient,
  input: UpsertDirectMessageInput,
): Promise<void> {
  const messageId =
    typeof input.message.id === "string" && input.message.id.length > 0
      ? input.message.id
      : null;
  if (!messageId) return;

  const tables = await hasSearchIndexTables(sql);
  if (!tables.hasSearch || !tables.hasMappings) return;

  const raw = extractSearchableText(input.message.content);
  const bodyText = raw ? stripChisabotPrefix(raw) : "";
  if (!isSearchableMessageRole(input.message.role) || !bodyText.trim()) {
    await sql.unsafe(
      `DELETE FROM channel_search_messages
       WHERE source_kind = 'direct' AND thread_id = $1 AND message_id = $2`,
      [input.threadId, messageId],
    );
    return;
  }

  const resolved = await resolveDirectThreadTarget(sql, input.threadId);
  if (!resolved?.channelId) return;

  const grams = buildSearchGrams(bodyText);
  const messageCreatedAt = extractMessageTimestamp(
    input.message,
    resolved.fallbackAt,
  );
  const hasExplicitOrd = typeof input.messageOrd === "number";

  await sql.unsafe(
    `INSERT INTO channel_search_messages (
       owner_user_id,
       channel_id,
       thread_id,
       message_id,
       source_kind,
       role,
       agent_id,
       message_ord,
       message_created_at,
       body_text,
       search_grams,
       updated_at
     )
     VALUES ($1, $2, $3, $4, 'direct', $5, $6, $7, $8::timestamptz, $9, $10::text[], now())
     ON CONFLICT (source_kind, channel_id, thread_id, message_id)
     DO UPDATE SET
       owner_user_id = EXCLUDED.owner_user_id,
       role = EXCLUDED.role,
       agent_id = EXCLUDED.agent_id,
       message_ord = ${hasExplicitOrd ? "EXCLUDED.message_ord" : "channel_search_messages.message_ord"},
       message_created_at = EXCLUDED.message_created_at,
       body_text = EXCLUDED.body_text,
       search_grams = EXCLUDED.search_grams,
       updated_at = now()`,
    [
      resolved.ownerUserId,
      resolved.channelId,
      input.threadId,
      messageId,
      input.message.role,
      resolved.agentId,
      input.messageOrd ?? 0,
      messageCreatedAt.toISOString(),
      bodyText,
      grams,
    ],
  );
}

export async function deleteDirectSearchMessage(
  sql: SearchIndexSqlClient,
  threadId: string,
  messageId: string,
): Promise<void> {
  const tables = await hasSearchIndexTables(sql);
  if (!tables.hasSearch) return;
  await sql.unsafe(
    `DELETE FROM channel_search_messages
     WHERE source_kind = 'direct' AND thread_id = $1 AND message_id = $2`,
    [threadId, messageId],
  );
}

export async function deleteDirectThreadSearchMessages(
  sql: SearchIndexSqlClient,
  threadId: string,
): Promise<void> {
  const tables = await hasSearchIndexTables(sql);
  if (!tables.hasSearch) return;
  await sql.unsafe(
    "DELETE FROM channel_search_messages WHERE source_kind = 'direct' AND thread_id = $1",
    [threadId],
  );
}

export async function deleteDirectUserSearchMessages(
  sql: SearchIndexSqlClient,
  ownerUserId: string,
): Promise<void> {
  const tables = await hasSearchIndexTables(sql);
  if (!tables.hasSearch) return;
  await sql.unsafe(
    "DELETE FROM channel_search_messages WHERE source_kind = 'direct' AND owner_user_id = $1",
    [ownerUserId],
  );
}

export type GroupMessageSearchRowInput = {
  id: string;
  ownerUserId: string;
  channelId: string;
  threadId?: string | null;
  agentId?: string | null;
  text: string;
  createdAt?: Date | string | null;
};

type DrizzleExecutor = Pick<Database, "insert" | "delete">;

/**
 * Synchronizes a single `group_messages` row into `channel_search_messages` inside a Drizzle transaction.
 */
export async function syncGroupMessageSearchRow(
  tx: DrizzleExecutor,
  row: GroupMessageSearchRowInput,
): Promise<void> {
  const bodyText = stripChisabotPrefix(row.text);
  const threadId = row.threadId ?? "";
  if (!bodyText.trim()) {
    await tx
      .delete(channelSearchMessages)
      .where(
        and(
          eq(channelSearchMessages.sourceKind, "group"),
          eq(channelSearchMessages.channelId, row.channelId),
          eq(channelSearchMessages.messageId, row.id),
        ),
      );
    return;
  }

  const speakerId =
    typeof row.agentId === "string" && row.agentId.length > 0
      ? row.agentId
      : null;
  const role: "user" | "assistant" = speakerId ? "assistant" : "user";
  const messageCreatedAt = parseValidDate(row.createdAt) ?? new Date();
  const searchGrams = buildSearchGrams(bodyText);

  await tx
    .insert(channelSearchMessages)
    .values({
      ownerUserId: row.ownerUserId,
      channelId: row.channelId,
      threadId,
      messageId: row.id,
      sourceKind: "group",
      role,
      agentId: speakerId,
      messageOrd: 0,
      messageCreatedAt,
      bodyText,
      searchGrams,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        channelSearchMessages.sourceKind,
        channelSearchMessages.channelId,
        channelSearchMessages.threadId,
        channelSearchMessages.messageId,
      ],
      set: {
        ownerUserId: row.ownerUserId,
        role,
        agentId: speakerId,
        messageCreatedAt,
        bodyText,
        searchGrams,
        updatedAt: new Date(),
      },
    });
}

export type BackfillChannelSearchOptions = {
  batchSize?: number;
};

export type BackfillChannelSearchResult = {
  threadsProcessed: number;
  directMessagesUpserted: number;
  directMessagesDeleted: number;
  groupMessagesProcessed: number;
  groupMessagesUpserted: number;
  groupMessagesDeleted: number;
};

type ThreadBackfillRow = {
  id: string;
  owner_user_id: string;
  channel_id: string;
  agent_id: string | null;
  messages: SearchableMessageInput[] | string | null;
  updated_at: Date | string | null;
};

type GroupBackfillRow = {
  id: string;
  owner_user_id: string;
  channel_id: string;
  thread_id: string | null;
  agent_id: string | null;
  text: string;
  created_at: Date | string | null;
};

function parseMessagesColumn(
  value: SearchableMessageInput[] | string | null,
): SearchableMessageInput[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed as SearchableMessageInput[];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Idempotently backfills `channel_search_messages` from existing `chisabot_local_threads`
 * and `group_messages` rows in bounded keyset-paginated batches.
 */
export async function backfillChannelSearchMessages(
  database: Database,
  options: BackfillChannelSearchOptions = {},
): Promise<BackfillChannelSearchResult> {
  const batchSize = Math.min(Math.max(Math.trunc(options.batchSize ?? 100), 1), 1000);
  const client = database.$client;
  const result: BackfillChannelSearchResult = {
    threadsProcessed: 0,
    directMessagesUpserted: 0,
    directMessagesDeleted: 0,
    groupMessagesProcessed: 0,
    groupMessagesUpserted: 0,
    groupMessagesDeleted: 0,
  };

  let lastThreadId = "";
  while (true) {
    const batch = await client.unsafe<ThreadBackfillRow[]>(
      `SELECT t.id,
              t.owner_user_id,
              m.channel_id,
              t.agent_id,
              t.messages,
              COALESCE(t.updated_at, t.created_at, now()) AS updated_at
       FROM chisabot_local_threads t
       INNER JOIN chisabot_channel_mappings m
         ON m.thread_id = t.id AND m.user_id = t.owner_user_id
       WHERE t.id > $1
       ORDER BY t.id ASC
       LIMIT $2`,
      [lastThreadId, batchSize],
    );
    if (batch.length === 0) break;

    for (const row of batch) {
      const messages = parseMessagesColumn(row.messages);
      const synced = await syncDirectThreadSearchMessages(client, {
        threadId: row.id,
        ownerUserId: row.owner_user_id,
        channelId: row.channel_id,
        agentId: row.agent_id,
        messages,
        fallbackTimestamp: row.updated_at,
      });
      result.threadsProcessed += 1;
      result.directMessagesUpserted += synced.upserted;
      result.directMessagesDeleted += synced.deleted;
    }

    const last = batch[batch.length - 1];
    if (!last || batch.length < batchSize) break;
    lastThreadId = last.id;
  }

  let lastGroupId = "";
  while (true) {
    const batch = await client.unsafe<GroupBackfillRow[]>(
      `SELECT id, owner_user_id, channel_id, thread_id, agent_id, text, created_at
       FROM group_messages
       WHERE id > $1
       ORDER BY id ASC
       LIMIT $2`,
      [lastGroupId, batchSize],
    );
    if (batch.length === 0) break;

    const toUpsert: {
      ownerUserId: string;
      channelId: string;
      threadId: string;
      messageId: string;
      role: "user" | "assistant";
      agentId: string | null;
      messageCreatedAt: Date;
      bodyText: string;
    }[] = [];
    const toDeleteIds: string[] = [];

    for (const row of batch) {
      result.groupMessagesProcessed += 1;
      const bodyText = stripChisabotPrefix(row.text ?? "");
      if (!bodyText.trim()) {
        toDeleteIds.push(row.id);
        continue;
      }
      const speakerId =
        typeof row.agent_id === "string" && row.agent_id.length > 0
          ? row.agent_id
          : null;
      toUpsert.push({
        ownerUserId: row.owner_user_id,
        channelId: row.channel_id,
        threadId: row.thread_id ?? "",
        messageId: row.id,
        role: speakerId ? "assistant" : "user",
        agentId: speakerId,
        messageCreatedAt: parseValidDate(row.created_at) ?? new Date(),
        bodyText,
      });
    }

    if (toDeleteIds.length > 0) {
      const removed = await client.unsafe<{ message_id: string }[]>(
        `DELETE FROM channel_search_messages
         WHERE source_kind = 'group' AND message_id = ANY($1::text[])
         RETURNING message_id`,
        [toDeleteIds],
      );
      result.groupMessagesDeleted += removed.length;
    }

    for (let start = 0; start < toUpsert.length; start += UPSERT_CHUNK_SIZE) {
      const chunk = toUpsert.slice(start, start + UPSERT_CHUNK_SIZE);
      const valuesSql: string[] = [];
      const params: unknown[] = [];
      let paramIndex = 1;
      for (const item of chunk) {
        const grams = buildSearchGrams(item.bodyText);
        valuesSql.push(
          `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, 'group', $${paramIndex + 4}, $${paramIndex + 5}, 0, $${paramIndex + 6}::timestamptz, $${paramIndex + 7}, $${paramIndex + 8}::text[], now())`,
        );
        params.push(
          item.ownerUserId,
          item.channelId,
          item.threadId,
          item.messageId,
          item.role,
          item.agentId,
          item.messageCreatedAt.toISOString(),
          item.bodyText,
          grams,
        );
        paramIndex += 9;
      }
      const inserted = await client.unsafe<{ message_id: string }[]>(
        `INSERT INTO channel_search_messages (
           owner_user_id,
           channel_id,
           thread_id,
           message_id,
           source_kind,
           role,
           agent_id,
           message_ord,
           message_created_at,
           body_text,
           search_grams,
           updated_at
         )
         VALUES ${valuesSql.join(", ")}
         ON CONFLICT (source_kind, channel_id, thread_id, message_id)
         DO UPDATE SET
           owner_user_id = EXCLUDED.owner_user_id,
           role = EXCLUDED.role,
           agent_id = EXCLUDED.agent_id,
           message_created_at = EXCLUDED.message_created_at,
           body_text = EXCLUDED.body_text,
           search_grams = EXCLUDED.search_grams,
           updated_at = now()
         WHERE channel_search_messages.body_text IS DISTINCT FROM EXCLUDED.body_text
            OR channel_search_messages.role IS DISTINCT FROM EXCLUDED.role
            OR channel_search_messages.agent_id IS DISTINCT FROM EXCLUDED.agent_id
            OR channel_search_messages.owner_user_id IS DISTINCT FROM EXCLUDED.owner_user_id
            OR channel_search_messages.message_created_at IS DISTINCT FROM EXCLUDED.message_created_at
         RETURNING message_id`,
        params,
      );
      result.groupMessagesUpserted += inserted.length;
    }

    const last = batch[batch.length - 1];
    if (!last || batch.length < batchSize) break;
    lastGroupId = last.id;
  }

  return result;
}

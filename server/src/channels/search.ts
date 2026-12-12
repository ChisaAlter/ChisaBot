/**
 * 会话全文搜索（FIX-03 / CB-106 / CB-157）：
 * 通过标准化索引表 `channel_search_messages`（内置 PostgreSQL `text[]` unigram/bigram GIN 索引）
 * 检索当前用户有权限访问的 1:1 对话可见消息（user / assistant）与群聊消息（group_messages），
 * 并以独立分支匹配会话元数据（标题 / 摘要 / 最近消息 / 参与机器人名），返回摘要、高亮区间与参与机器人。
 */
import { makePgArray } from "drizzle-orm/pg-core";
import type { AgentActor } from "../agents/profile-types";
import type { Database } from "../db/client";
import { DRAFT_AGENT_CHANNEL_DESCRIPTION } from "./drafts";
import {
  buildQueryGrams,
  extractSearchableText,
  isChannelSearchBackfillComplete,
  isSearchableMessageRole,
  SEARCHABLE_MESSAGE_ROLES,
  stripChisabotPrefix,
  toPublicMessageId,
} from "./search-index";

export { isSearchableMessageRole, SEARCHABLE_MESSAGE_ROLES };

export type ChannelSearchFilters = {
  channelId?: string;
  agentId?: string;
  role?: "user" | "assistant";
  from?: Date;
  to?: Date;
  limit?: number;
  multiHit?: boolean;
};

export type ChannelSearchHit = {
  channelId: string;
  threadId: string;
  name: string;
  summary: string | null;
  snippet: string;
  highlight: { start: number; end: number };
  messageId: string | null;
  role: string | null;
  /** 这段对话的机器人（CB-106：结果里显示机器人名）；群聊用户发言或群聊元数据命中时为 null。 */
  agentId: string | null;
  /** 会话全部参与机器人 id（CB-157：群聊多头像与分页外命中行头像）。 */
  agentIds: string[];
  /** 命中来源：message 为消息正文（支持深链），metadata 为标题 / 摘要 / 最近消息 / 机器人名。 */
  matchKind: "message" | "metadata";
  /**
   * 对话最近一次更新的时间。1:1 消息本身不存时间戳（chisabot_local_threads.messages 只有 id/role/content），
   * 所以这里给的是会话时间，界面上写「最近活动」而不是冒充消息时间。
   */
  updatedAt: string | null;
  /** 索引记录的消息时间（1:1 旧消息可能回退为会话时间，配合 approximateTimestamp 标注）。 */
  createdAt?: string | null;
  /** 1:1 旧消息缺乏逐条时间戳，按会话时间近似过滤与展示。 */
  approximateTimestamp?: boolean;
  /** 该会话在本次搜索条件下的总命中数（用于侧栏多条匹配徽章与展开）。 */
  channelMatchCount?: number;
};

export type ChannelThreadSearchHit = {
  messageId: string | null;
  snippet: string;
  highlight: { start: number; end: number };
  role: string;
  agentId: string | null;
  createdAt: string | null;
  approximateTimestamp?: boolean;
};

export type ChannelThreadSearchResult = {
  hits: ChannelThreadSearchHit[];
  total: number;
  hasMore: boolean;
  backfillComplete: boolean;
};

type MessageMatchRow = {
  channel_id: string;
  name: string;
  summary: string | null;
  thread_id: string | null;
  message_id: string;
  source_kind: "direct" | "group";
  role: string;
  message_agent_id: string | null;
  thread_agent_id: string | null;
  agent_ids?: string[] | string | null;
  body_text: string;
  updated_at: Date | string | null;
  message_created_at?: Date | string | null;
  sort_at: Date | string | null;
  channel_hit_count?: number | string | null;
};

type ChannelThreadMatchRow = {
  message_id: string;
  source_kind: "direct" | "group";
  role: string;
  agent_id: string | null;
  body_text: string;
  message_created_at: Date | string | null;
  message_ord: number;
  total_count: number | string;
};

type MetadataMatchRow = {
  channel_id: string;
  name: string;
  summary: string | null;
  last_message: string | null;
  thread_id: string | null;
  thread_agent_id: string | null;
  agent_ids?: string[] | string | null;
  agent_names?: string[] | string | null;
  updated_at: Date | string | null;
  sort_at: Date | string | null;
};

function parseJsonArray<T>(value: T[] | string | null | undefined): T[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      return [];
    }
  }
  return [];
}

function parseStringArray(
  value: string[] | string | null | undefined,
): string[] {
  return parseJsonArray<unknown>(value).filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toSortMs(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/** 从消息正文里抽出含 needle 的一小段，并标出高亮区间。 */
export function snippetAround(
  haystack: string,
  needle: string,
  radius = 48,
  lowerNeedle?: string,
): { snippet: string; highlight: { start: number; end: number } } | null {
  const lower = haystack.toLowerCase();
  const n = lowerNeedle ?? needle.toLowerCase();
  const at = lower.indexOf(n);
  if (at < 0) return null;
  const start = Math.max(0, at - radius);
  const end = Math.min(haystack.length, at + needle.length + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < haystack.length ? "…" : "";
  const slice = haystack.slice(start, end).replace(/\s+/g, " ").trim();
  const snippet = `${prefix}${slice}${suffix}`;
  const hi = snippet.toLowerCase().indexOf(n);
  if (hi < 0) {
    return {
      snippet,
      highlight: { start: prefix.length, end: prefix.length + needle.length },
    };
  }
  return { snippet, highlight: { start: hi, end: hi + needle.length } };
}

function matchMetadataSnippet(
  row: MetadataMatchRow,
  needle: string,
  lowerNeedle: string,
): { snippet: string; highlight: { start: number; end: number } } | null {
  for (const field of [row.summary, row.last_message, row.name]) {
    if (!field) continue;
    const found = snippetAround(field, needle, 48, lowerNeedle);
    if (found) return found;
  }
  for (const botName of parseStringArray(row.agent_names)) {
    const found = snippetAround(botName, needle, 48, lowerNeedle);
    if (found) {
      const prefix = "机器人：";
      return {
        snippet: `${prefix}${found.snippet}`,
        highlight: {
          start: found.highlight.start + prefix.length,
          end: found.highlight.end + prefix.length,
        },
      };
    }
  }
  return null;
}

export const CHANNEL_SEARCH_MESSAGES_SQL = `WITH matched_messages AS (
  SELECT DISTINCT ON (csm.channel_id)
         csm.channel_id,
         csm.thread_id,
         csm.message_id,
         csm.source_kind,
         csm.role,
         csm.agent_id,
         csm.body_text,
         csm.message_created_at,
         csm.message_ord
  FROM channel_search_messages csm
  INNER JOIN channel_memberships cm
    ON cm.channel_id = csm.channel_id AND cm.user_id = $1
  INNER JOIN channels c
    ON c.id = cm.channel_id
   AND c.deleted_at IS NULL
   AND (c.description IS DISTINCT FROM $5 OR c.last_message_at IS NOT NULL)
  WHERE csm.search_grams @> $2::text[]
    AND csm.body_text ILIKE $3 ESCAPE '\\'
    AND (csm.source_kind = 'group' OR csm.owner_user_id = $1)
  ORDER BY csm.channel_id,
           CASE WHEN csm.source_kind = 'direct' THEN 0 ELSE 1 END ASC,
           csm.message_created_at DESC,
           csm.message_ord DESC,
           csm.message_id DESC
)
SELECT mm.channel_id,
       c.name,
       c.summary,
       COALESCE(NULLIF(mm.thread_id, ''), m.thread_id, '') AS thread_id,
       mm.message_id,
       mm.source_kind,
       mm.role,
       mm.agent_id AS message_agent_id,
       t.agent_id AS thread_agent_id,
       to_jsonb(COALESCE(ca_agg.agent_ids, ARRAY[]::text[])) AS agent_ids,
       mm.body_text,
       CASE
         WHEN mm.source_kind = 'group'
           THEN COALESCE(mm.message_created_at, c.last_message_at, c.updated_at, c.created_at)
         ELSE COALESCE(t.updated_at, c.last_message_at, c.updated_at, c.created_at)
       END AS updated_at,
       COALESCE(c.last_message_at, c.created_at) AS sort_at
FROM matched_messages mm
INNER JOIN channels c ON c.id = mm.channel_id
LEFT JOIN chisabot_channel_mappings m ON m.channel_id = c.id AND m.user_id = $1
LEFT JOIN chisabot_local_threads t ON t.id = m.thread_id AND t.owner_user_id = $1
LEFT JOIN LATERAL (
  SELECT array_agg(ca.agent_id ORDER BY ca.created_at ASC, ca.agent_id ASC) AS agent_ids
  FROM channel_agents ca
  WHERE ca.channel_id = c.id
) ca_agg ON true
ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
LIMIT $4`;

export const CHANNEL_SEARCH_METADATA_SQL = `SELECT c.id AS channel_id,
       c.name,
       c.summary,
       c.last_message,
       COALESCE(m.thread_id, '') AS thread_id,
       t.agent_id AS thread_agent_id,
       to_jsonb(COALESCE(ca_agg.agent_ids, ARRAY[]::text[])) AS agent_ids,
       to_jsonb(COALESCE(ca_agg.agent_names, ARRAY[]::text[])) AS agent_names,
       COALESCE(t.updated_at, c.last_message_at, c.updated_at, c.created_at) AS updated_at,
       COALESCE(c.last_message_at, c.created_at) AS sort_at
FROM channel_memberships cm
INNER JOIN channels c ON c.id = cm.channel_id
  AND c.deleted_at IS NULL
  AND (c.description IS DISTINCT FROM $4 OR c.last_message_at IS NOT NULL)
LEFT JOIN chisabot_channel_mappings m ON m.channel_id = c.id AND m.user_id = $1
LEFT JOIN chisabot_local_threads t ON t.id = m.thread_id AND t.owner_user_id = $1
LEFT JOIN LATERAL (
  SELECT array_agg(ca.agent_id ORDER BY ca.created_at ASC, ca.agent_id ASC) AS agent_ids,
         array_agg(a.name ORDER BY ca.created_at ASC, ca.agent_id ASC)
           FILTER (WHERE a.name IS NOT NULL) AS agent_names
  FROM channel_agents ca
  LEFT JOIN agents a ON a.id = ca.agent_id
  WHERE ca.channel_id = c.id
) ca_agg ON true
WHERE cm.user_id = $1
  AND (
    c.name ILIKE $2 ESCAPE '\\'
    OR c.summary ILIKE $2 ESCAPE '\\'
    OR c.last_message ILIKE $2 ESCAPE '\\'
    OR EXISTS (
      SELECT 1
      FROM channel_agents ca2
      INNER JOIN agents a2 ON a2.id = ca2.agent_id
      WHERE ca2.channel_id = c.id
        AND a2.name ILIKE $2 ESCAPE '\\'
    )
  )
ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
LIMIT $3`;

const LEGACY_CANDIDATES_PER_CHANNEL = 5;

type LegacySearchRow = {
  channel_id: string;
  name: string;
  summary: string | null;
  thread_id: string | null;
  agent_id: string | null;
  agent_ids?: string[] | string | null;
  updated_at: Date | string | null;
  sort_at: Date | string | null;
  messages: { id?: string; role?: string; content?: unknown }[] | string | null;
  group_messages?:
    | {
        id?: string;
        text?: string;
        agent_id?: string | null;
        thread_id?: string | null;
        created_at?: Date | string | null;
      }[]
    | string
    | null;
};

async function queryLegacyFallbackMessageHits(
  database: Database,
  actor: AgentActor,
  needle: string,
  lowerNeedle: string,
  pattern: string,
  candidateLimit: number,
): Promise<{ sortAtMs: number; hit: ChannelSearchHit }[]> {
  const rows = await database.$client.unsafe<LegacySearchRow[]>(
    `SELECT c.id AS channel_id,
            c.name,
            c.summary,
            COALESCE(m.thread_id, '') AS thread_id,
            t.agent_id,
            to_jsonb(COALESCE(ca_agg.agent_ids, ARRAY[]::text[])) AS agent_ids,
            COALESCE(group_matched.latest_at, t.updated_at, c.last_message_at, c.updated_at, c.created_at) AS updated_at,
            COALESCE(c.last_message_at, c.created_at) AS sort_at,
            COALESCE(matched.messages, '[]'::jsonb) AS messages,
            COALESCE(group_matched.messages, '[]'::jsonb) AS group_messages
     FROM channel_memberships cm
     INNER JOIN channels c ON c.id = cm.channel_id
       AND c.deleted_at IS NULL
       AND (c.description IS DISTINCT FROM $4 OR c.last_message_at IS NOT NULL)
     LEFT JOIN chisabot_channel_mappings m ON m.channel_id = c.id AND m.user_id = $1
     LEFT JOIN chisabot_local_threads t ON t.id = m.thread_id AND t.owner_user_id = $1
     LEFT JOIN LATERAL (
       SELECT array_agg(ca.agent_id ORDER BY ca.created_at ASC, ca.agent_id ASC) AS agent_ids
       FROM channel_agents ca
       WHERE ca.channel_id = c.id
     ) ca_agg ON true
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(sub.elem ORDER BY sub.ord ASC) AS messages
       FROM (
         SELECT arr.elem, arr.ord
         FROM jsonb_array_elements(
           CASE
             WHEN t.id IS NOT NULL
               AND jsonb_typeof(t.messages) = 'array'
               AND t.messages::text ILIKE $2 ESCAPE '\\'
             THEN t.messages
             ELSE '[]'::jsonb
           END
         ) WITH ORDINALITY AS arr(elem, ord)
         WHERE arr.elem->>'role' IN ('user', 'assistant')
           AND (
             (jsonb_typeof(arr.elem->'content') = 'string' AND arr.elem->>'content' ILIKE $2 ESCAPE '\\')
             OR (
               jsonb_typeof(arr.elem->'content') = 'array'
               AND EXISTS (
                 SELECT 1
                 FROM jsonb_array_elements(arr.elem->'content') part
                 WHERE part->>'type' = 'text' AND part->>'text' ILIKE $2 ESCAPE '\\'
               )
             )
           )
         ORDER BY arr.ord DESC
         LIMIT ${LEGACY_CANDIDATES_PER_CHANNEL}
       ) sub
     ) matched ON true
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(
                jsonb_build_object(
                  'id', sub.id,
                  'text', sub.text,
                  'agent_id', sub.agent_id,
                  'thread_id', sub.thread_id,
                  'created_at', sub.created_at
                )
                ORDER BY sub.created_at ASC, sub.id ASC
              ) AS messages,
              MAX(sub.created_at) AS latest_at
       FROM (
         SELECT gm.id, gm.text, gm.agent_id, gm.thread_id, gm.created_at
         FROM group_messages gm
         WHERE gm.channel_id = c.id
           AND gm.text <> ''
           AND gm.text ILIKE $2 ESCAPE '\\'
         ORDER BY gm.created_at DESC, gm.id DESC
         LIMIT ${LEGACY_CANDIDATES_PER_CHANNEL}
       ) sub
     ) group_matched ON true
     WHERE cm.user_id = $1
       AND (matched.messages IS NOT NULL OR group_matched.messages IS NOT NULL)
     ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
     LIMIT $3`,
    [actor.id, pattern, candidateLimit, DRAFT_AGENT_CHANNEL_DESCRIPTION],
  );

  const out: { sortAtMs: number; hit: ChannelSearchHit }[] = [];
  for (const row of rows) {
    const rowAgentIds = parseStringArray(row.agent_ids);
    const agentIds =
      rowAgentIds.length > 0 ? rowAgentIds : row.agent_id ? [row.agent_id] : [];
    const singleAgentId =
      row.agent_id ?? (agentIds.length === 1 ? (agentIds[0] ?? null) : null);
    const sortAtMs = toSortMs(row.sort_at);

    let matched = false;
    const messages = parseJsonArray<{
      id?: string;
      role?: string;
      content?: unknown;
    }>(row.messages);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (!message || !isSearchableMessageRole(message.role)) continue;
      const body = extractSearchableText(message.content);
      if (!body) continue;
      const found = snippetAround(
        stripChisabotPrefix(body),
        needle,
        48,
        lowerNeedle,
      );
      if (!found) continue;
      out.push({
        sortAtMs,
        hit: {
          channelId: row.channel_id,
          threadId: row.thread_id ?? "",
          name: row.name,
          summary: row.summary,
          snippet: found.snippet,
          highlight: found.highlight,
          messageId: typeof message.id === "string" ? message.id : null,
          role: message.role,
          agentId: singleAgentId,
          agentIds,
          matchKind: "message",
          updatedAt: toIsoString(row.updated_at),
        },
      });
      matched = true;
      break;
    }
    if (matched) continue;

    const groupMessages = parseJsonArray<{
      id?: string;
      text?: string;
      agent_id?: string | null;
      thread_id?: string | null;
      created_at?: Date | string | null;
    }>(row.group_messages);
    for (let i = groupMessages.length - 1; i >= 0; i -= 1) {
      const gm = groupMessages[i];
      if (!gm || typeof gm.text !== "string" || !gm.text.trim()) continue;
      const found = snippetAround(
        stripChisabotPrefix(gm.text),
        needle,
        48,
        lowerNeedle,
      );
      if (!found) continue;
      const speakerId =
        typeof gm.agent_id === "string" && gm.agent_id.length > 0
          ? gm.agent_id
          : null;
      out.push({
        sortAtMs,
        hit: {
          channelId: row.channel_id,
          threadId: gm.thread_id ?? row.thread_id ?? "",
          name: row.name,
          summary: row.summary,
          snippet: found.snippet,
          highlight: found.highlight,
          messageId: typeof gm.id === "string" ? gm.id : null,
          role: speakerId ? "assistant" : "user",
          agentId: speakerId,
          agentIds:
            agentIds.length > 0 ? agentIds : speakerId ? [speakerId] : [],
          matchKind: "message",
          updatedAt: toIsoString(gm.created_at ?? row.updated_at),
        },
      });
      break;
    }
  }
  return out;
}

function buildFilteredGlobalMessageQuery(input: {
  actorId: string;
  queryGrams: string[];
  pattern: string;
  candidateLimit: number;
  draftDescription: string;
  filters: ChannelSearchFilters;
  allowMultiplePerChannel: boolean;
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [
    input.actorId,
    makePgArray(input.queryGrams),
    input.pattern,
    input.candidateLimit,
    input.draftDescription,
  ];
  const extraConditions: string[] = [];

  if (input.filters.channelId) {
    params.push(input.filters.channelId);
    extraConditions.push(`csm.channel_id = $${params.length}`);
  }
  if (input.filters.agentId) {
    params.push(input.filters.agentId);
    extraConditions.push(`csm.agent_id = $${params.length}`);
  }
  if (input.filters.role) {
    params.push(input.filters.role);
    extraConditions.push(`csm.role = $${params.length}`);
  }
  if (input.filters.from) {
    params.push(input.filters.from.toISOString());
    extraConditions.push(`csm.message_created_at >= $${params.length}::timestamptz`);
  }
  if (input.filters.to) {
    params.push(input.filters.to.toISOString());
    extraConditions.push(`csm.message_created_at <= $${params.length}::timestamptz`);
  }

  const whereExtra =
    extraConditions.length > 0 ? `\n    AND ${extraConditions.join("\n    AND ")}` : "";

  if (input.allowMultiplePerChannel) {
    const sql = `WITH matched_messages AS (
  SELECT csm.channel_id,
         csm.thread_id,
         csm.message_id,
         csm.source_kind,
         csm.role,
         csm.agent_id,
         csm.body_text,
         csm.message_created_at,
         csm.message_ord,
         COUNT(*) OVER (PARTITION BY csm.channel_id) AS channel_hit_count
  FROM channel_search_messages csm
  INNER JOIN channel_memberships cm
    ON cm.channel_id = csm.channel_id AND cm.user_id = $1
  INNER JOIN channels c
    ON c.id = cm.channel_id
   AND c.deleted_at IS NULL
   AND (c.description IS DISTINCT FROM $5 OR c.last_message_at IS NOT NULL)
  WHERE csm.search_grams @> $2::text[]
    AND csm.body_text ILIKE $3 ESCAPE '\\'
    AND (csm.source_kind = 'group' OR csm.owner_user_id = $1)${whereExtra}
  ORDER BY csm.message_created_at DESC,
           csm.message_ord DESC,
           csm.message_id DESC
  LIMIT $4
)
SELECT mm.channel_id,
       c.name,
       c.summary,
       COALESCE(NULLIF(mm.thread_id, ''), m.thread_id, '') AS thread_id,
       mm.message_id,
       mm.source_kind,
       mm.role,
       mm.agent_id AS message_agent_id,
       t.agent_id AS thread_agent_id,
       to_jsonb(COALESCE(ca_agg.agent_ids, ARRAY[]::text[])) AS agent_ids,
       mm.body_text,
       CASE
         WHEN mm.source_kind = 'group'
           THEN COALESCE(mm.message_created_at, c.last_message_at, c.updated_at, c.created_at)
         ELSE COALESCE(t.updated_at, c.last_message_at, c.updated_at, c.created_at)
       END AS updated_at,
       mm.message_created_at,
       COALESCE(mm.message_created_at, c.last_message_at, c.created_at) AS sort_at,
       mm.channel_hit_count
FROM matched_messages mm
INNER JOIN channels c ON c.id = mm.channel_id
LEFT JOIN chisabot_channel_mappings m ON m.channel_id = c.id AND m.user_id = $1
LEFT JOIN chisabot_local_threads t ON t.id = m.thread_id AND t.owner_user_id = $1
LEFT JOIN LATERAL (
  SELECT array_agg(ca.agent_id ORDER BY ca.created_at ASC, ca.agent_id ASC) AS agent_ids
  FROM channel_agents ca
  WHERE ca.channel_id = c.id
) ca_agg ON true
ORDER BY mm.message_created_at DESC, mm.message_ord DESC, mm.message_id DESC
LIMIT $4`;
    return { sql, params };
  }

  const sql = `WITH matched_messages AS (
  SELECT DISTINCT ON (csm.channel_id)
         csm.channel_id,
         csm.thread_id,
         csm.message_id,
         csm.source_kind,
         csm.role,
         csm.agent_id,
         csm.body_text,
         csm.message_created_at,
         csm.message_ord,
         COUNT(*) OVER (PARTITION BY csm.channel_id) AS channel_hit_count
  FROM channel_search_messages csm
  INNER JOIN channel_memberships cm
    ON cm.channel_id = csm.channel_id AND cm.user_id = $1
  INNER JOIN channels c
    ON c.id = cm.channel_id
   AND c.deleted_at IS NULL
   AND (c.description IS DISTINCT FROM $5 OR c.last_message_at IS NOT NULL)
  WHERE csm.search_grams @> $2::text[]
    AND csm.body_text ILIKE $3 ESCAPE '\\'
    AND (csm.source_kind = 'group' OR csm.owner_user_id = $1)${whereExtra}
  ORDER BY csm.channel_id,
           CASE WHEN csm.source_kind = 'direct' THEN 0 ELSE 1 END ASC,
           csm.message_created_at DESC,
           csm.message_ord DESC,
           csm.message_id DESC
)
SELECT mm.channel_id,
       c.name,
       c.summary,
       COALESCE(NULLIF(mm.thread_id, ''), m.thread_id, '') AS thread_id,
       mm.message_id,
       mm.source_kind,
       mm.role,
       mm.agent_id AS message_agent_id,
       t.agent_id AS thread_agent_id,
       to_jsonb(COALESCE(ca_agg.agent_ids, ARRAY[]::text[])) AS agent_ids,
       mm.body_text,
       CASE
         WHEN mm.source_kind = 'group'
           THEN COALESCE(mm.message_created_at, c.last_message_at, c.updated_at, c.created_at)
         ELSE COALESCE(t.updated_at, c.last_message_at, c.updated_at, c.created_at)
       END AS updated_at,
       mm.message_created_at,
       COALESCE(c.last_message_at, c.created_at) AS sort_at,
       mm.channel_hit_count
FROM matched_messages mm
INNER JOIN channels c ON c.id = mm.channel_id
LEFT JOIN chisabot_channel_mappings m ON m.channel_id = c.id AND m.user_id = $1
LEFT JOIN chisabot_local_threads t ON t.id = m.thread_id AND t.owner_user_id = $1
LEFT JOIN LATERAL (
  SELECT array_agg(ca.agent_id ORDER BY ca.created_at ASC, ca.agent_id ASC) AS agent_ids
  FROM channel_agents ca
  WHERE ca.channel_id = c.id
) ca_agg ON true
ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
LIMIT $4`;
  return { sql, params };
}

function buildFilteredMetadataQuery(input: {
  actorId: string;
  pattern: string;
  candidateLimit: number;
  draftDescription: string;
  filters: ChannelSearchFilters;
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [
    input.actorId,
    input.pattern,
    input.candidateLimit,
    input.draftDescription,
  ];
  const extraConditions: string[] = [];
  if (input.filters.channelId) {
    params.push(input.filters.channelId);
    extraConditions.push(`c.id = $${params.length}`);
  }
  if (input.filters.agentId) {
    params.push(input.filters.agentId);
    extraConditions.push(
      `(t.agent_id = $${params.length} OR EXISTS (SELECT 1 FROM channel_agents caf WHERE caf.channel_id = c.id AND caf.agent_id = $${params.length}))`,
    );
  }
  const whereExtra =
    extraConditions.length > 0 ? `\n  AND ${extraConditions.join("\n  AND ")}` : "";
  const sql = `SELECT c.id AS channel_id,
       c.name,
       c.summary,
       c.last_message,
       COALESCE(m.thread_id, '') AS thread_id,
       t.agent_id AS thread_agent_id,
       to_jsonb(COALESCE(ca_agg.agent_ids, ARRAY[]::text[])) AS agent_ids,
       to_jsonb(COALESCE(ca_agg.agent_names, ARRAY[]::text[])) AS agent_names,
       COALESCE(t.updated_at, c.last_message_at, c.updated_at, c.created_at) AS updated_at,
       COALESCE(c.last_message_at, c.created_at) AS sort_at
FROM channel_memberships cm
INNER JOIN channels c ON c.id = cm.channel_id
  AND c.deleted_at IS NULL
  AND (c.description IS DISTINCT FROM $4 OR c.last_message_at IS NOT NULL)
LEFT JOIN chisabot_channel_mappings m ON m.channel_id = c.id AND m.user_id = $1
LEFT JOIN chisabot_local_threads t ON t.id = m.thread_id AND t.owner_user_id = $1
LEFT JOIN LATERAL (
  SELECT array_agg(ca.agent_id ORDER BY ca.created_at ASC, ca.agent_id ASC) AS agent_ids,
         array_agg(a.name ORDER BY ca.created_at ASC, ca.agent_id ASC)
           FILTER (WHERE a.name IS NOT NULL) AS agent_names
  FROM channel_agents ca
  LEFT JOIN agents a ON a.id = ca.agent_id
  WHERE ca.channel_id = c.id
) ca_agg ON true
WHERE cm.user_id = $1${whereExtra}
  AND (
    c.name ILIKE $2 ESCAPE '\\'
    OR c.summary ILIKE $2 ESCAPE '\\'
    OR c.last_message ILIKE $2 ESCAPE '\\'
    OR EXISTS (
      SELECT 1
      FROM channel_agents ca2
      INNER JOIN agents a2 ON a2.id = ca2.agent_id
      WHERE ca2.channel_id = c.id
        AND a2.name ILIKE $2 ESCAPE '\\'
    )
  )
ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
LIMIT $3`;
  return { sql, params };
}

function matchesSearchFilters(
  hit: ChannelSearchHit,
  filters: ChannelSearchFilters,
): boolean {
  if (filters.channelId && hit.channelId !== filters.channelId) return false;
  if (filters.role && hit.role !== filters.role) return false;
  if (filters.agentId && hit.agentId !== filters.agentId) return false;
  if (filters.from || filters.to) {
    const rawTs = hit.createdAt ?? hit.updatedAt;
    if (!rawTs) return false;
    const ms = Date.parse(rawTs);
    if (Number.isNaN(ms)) return false;
    if (filters.from && ms < filters.from.getTime()) return false;
    if (filters.to && ms > filters.to.getTime()) return false;
  }
  return true;
}

export async function searchChannelMessages(
  database: Database,
  actor: AgentActor,
  query: string,
  limitOrOptions: number | ChannelSearchFilters = 25,
): Promise<ChannelSearchHit[]> {
  const needle = query.trim();
  if (!needle || needle.length > 100) return [];
  const filters: ChannelSearchFilters =
    typeof limitOrOptions === "number"
      ? { limit: limitOrOptions }
      : limitOrOptions;
  const lowerNeedle = needle.toLowerCase();
  const max = Math.min(Math.max(filters.limit ?? 25, 1), 50);
  const allowMultiplePerChannel = Boolean(
    filters.channelId || filters.multiHit,
  );
  const candidateLimit = allowMultiplePerChannel ? max : max * 3;
  const pattern = `%${needle.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const queryGrams = buildQueryGrams(needle);
  const backfillComplete = await isChannelSearchBackfillComplete(
    database.$client,
  );
  const hasMessageOnlyFilters = Boolean(
    filters.role || filters.from || filters.to,
  );

  const messageQuery =
    queryGrams.length > 0
      ? buildFilteredGlobalMessageQuery({
          actorId: actor.id,
          queryGrams,
          pattern,
          candidateLimit,
          draftDescription: DRAFT_AGENT_CHANNEL_DESCRIPTION,
          filters,
          allowMultiplePerChannel,
        })
      : null;

  const metadataQuery = !hasMessageOnlyFilters
    ? buildFilteredMetadataQuery({
        actorId: actor.id,
        pattern,
        candidateLimit,
        draftDescription: DRAFT_AGENT_CHANNEL_DESCRIPTION,
        filters,
      })
    : null;

  const [messageRows, metadataRows, legacyMessageHits] = await Promise.all([
    messageQuery
      ? database.$client.unsafe<MessageMatchRow[]>(
          messageQuery.sql,
          messageQuery.params,
        )
      : Promise.resolve([] as MessageMatchRow[]),
    metadataQuery
      ? database.$client.unsafe<MetadataMatchRow[]>(
          metadataQuery.sql,
          metadataQuery.params,
        )
      : Promise.resolve([] as MetadataMatchRow[]),
    backfillComplete
      ? Promise.resolve([] as { sortAtMs: number; hit: ChannelSearchHit }[])
      : queryLegacyFallbackMessageHits(
          database,
          actor,
          needle,
          lowerNeedle,
          pattern,
          candidateLimit,
        ),
  ]);

  const entries: { sortAtMs: number; order: number; hit: ChannelSearchHit }[] =
    [];
  const seenKeys = new Set<string>();
  const seenChannels = new Set<string>();
  let order = 0;

  for (const row of messageRows) {
    if (!row) continue;
    const dedupeKey = allowMultiplePerChannel
      ? `${row.channel_id}\0${row.message_id}`
      : row.channel_id;
    if (seenKeys.has(dedupeKey)) continue;
    if (!isSearchableMessageRole(row.role)) continue;
    const found = snippetAround(row.body_text, needle, 48, lowerNeedle);
    if (!found) continue;

    const rowAgentIds = parseStringArray(row.agent_ids);
    const channelMatchCount = Number(row.channel_hit_count ?? 1);
    const createdAt = toIsoString(row.message_created_at ?? row.updated_at);
    const approximateTimestamp = row.source_kind === "direct";

    let hit: ChannelSearchHit;
    if (row.source_kind === "group") {
      const speakerId =
        typeof row.message_agent_id === "string" &&
        row.message_agent_id.length > 0
          ? row.message_agent_id
          : null;
      hit = {
        channelId: row.channel_id,
        threadId: row.thread_id ?? "",
        name: row.name,
        summary: row.summary,
        snippet: found.snippet,
        highlight: found.highlight,
        messageId: toPublicMessageId(row.message_id),
        role: row.role,
        agentId: speakerId,
        agentIds:
          rowAgentIds.length > 0 ? rowAgentIds : speakerId ? [speakerId] : [],
        matchKind: "message",
        updatedAt: toIsoString(row.updated_at),
        createdAt,
        approximateTimestamp: false,
        ...(Number.isFinite(channelMatchCount) && channelMatchCount > 0
          ? { channelMatchCount }
          : {}),
      };
    } else {
      const threadAgentId = row.thread_agent_id ?? row.message_agent_id ?? null;
      const agentIds =
        rowAgentIds.length > 0
          ? rowAgentIds
          : threadAgentId
            ? [threadAgentId]
            : [];
      const singleAgentId =
        threadAgentId ?? (agentIds.length === 1 ? (agentIds[0] ?? null) : null);
      hit = {
        channelId: row.channel_id,
        threadId: row.thread_id ?? "",
        name: row.name,
        summary: row.summary,
        snippet: found.snippet,
        highlight: found.highlight,
        messageId: toPublicMessageId(row.message_id),
        role: row.role,
        agentId: singleAgentId,
        agentIds,
        matchKind: "message",
        updatedAt: toIsoString(row.updated_at),
        createdAt,
        approximateTimestamp,
        ...(Number.isFinite(channelMatchCount) && channelMatchCount > 0
          ? { channelMatchCount }
          : {}),
      };
    }

    seenKeys.add(dedupeKey);
    seenChannels.add(row.channel_id);
    entries.push({
      sortAtMs: toSortMs(row.sort_at),
      order: order++,
      hit,
    });
  }

  for (const legacy of legacyMessageHits) {
    if (!matchesSearchFilters(legacy.hit, filters)) continue;
    const dedupeKey = allowMultiplePerChannel
      ? `${legacy.hit.channelId}\0${legacy.hit.messageId ?? legacy.hit.snippet}`
      : legacy.hit.channelId;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    seenChannels.add(legacy.hit.channelId);
    entries.push({
      sortAtMs: legacy.sortAtMs,
      order: order++,
      hit: legacy.hit,
    });
  }

  for (const row of metadataRows) {
    if (!row || seenChannels.has(row.channel_id)) continue;
    const metaMatch = matchMetadataSnippet(row, needle, lowerNeedle);
    if (!metaMatch) continue;

    const rowAgentIds = parseStringArray(row.agent_ids);
    const agentIds =
      rowAgentIds.length > 0
        ? rowAgentIds
        : row.thread_agent_id
          ? [row.thread_agent_id]
          : [];
    const singleAgentId =
      row.thread_agent_id ??
      (agentIds.length === 1 ? (agentIds[0] ?? null) : null);

    seenKeys.add(row.channel_id);
    seenChannels.add(row.channel_id);
    entries.push({
      sortAtMs: toSortMs(row.sort_at),
      order: order++,
      hit: {
        channelId: row.channel_id,
        threadId: row.thread_id ?? "",
        name: row.name,
        summary: row.summary,
        snippet: metaMatch.snippet,
        highlight: metaMatch.highlight,
        messageId: null,
        role: null,
        agentId: agentIds.length > 1 ? null : singleAgentId,
        agentIds,
        matchKind: "metadata",
        updatedAt: toIsoString(row.updated_at),
      },
    });
  }

  return entries
    .sort((a, b) =>
      allowMultiplePerChannel
        ? a.order - b.order
        : b.sortAtMs - a.sortAtMs || a.order - b.order,
    )
    .slice(0, max)
    .map((entry) => entry.hit);
}

export async function searchChannelThreadMessages(
  database: Database,
  actor: AgentActor,
  channelId: string,
  query: string,
  options: {
    limit?: number;
    offset?: number;
    role?: "user" | "assistant";
    agentId?: string;
    from?: Date;
    to?: Date;
  } = {},
): Promise<ChannelThreadSearchResult | null> {
  const memberRows = await database.$client.unsafe<{ id: string }[]>(
    `SELECT c.id
     FROM channel_memberships cm
     INNER JOIN channels c ON c.id = cm.channel_id AND c.deleted_at IS NULL
     WHERE cm.user_id = $1 AND cm.channel_id = $2
     LIMIT 1`,
    [actor.id, channelId],
  );
  if (memberRows.length === 0) return null;

  const needle = query.trim();
  const backfillComplete = await isChannelSearchBackfillComplete(
    database.$client,
  );
  if (!needle || needle.length > 100) {
    return { hits: [], total: 0, hasMore: false, backfillComplete };
  }

  const lowerNeedle = needle.toLowerCase();
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  const pattern = `%${needle.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const queryGrams = buildQueryGrams(needle);
  if (queryGrams.length === 0) {
    return { hits: [], total: 0, hasMore: false, backfillComplete };
  }

  const params: unknown[] = [
    actor.id,
    channelId,
    makePgArray(queryGrams),
    pattern,
  ];
  const extraConditions: string[] = [];
  if (options.role) {
    params.push(options.role);
    extraConditions.push(`csm.role = $${params.length}`);
  }
  if (options.agentId) {
    params.push(options.agentId);
    extraConditions.push(`csm.agent_id = $${params.length}`);
  }
  if (options.from) {
    params.push(options.from.toISOString());
    extraConditions.push(
      `csm.message_created_at >= $${params.length}::timestamptz`,
    );
  }
  if (options.to) {
    params.push(options.to.toISOString());
    extraConditions.push(
      `csm.message_created_at <= $${params.length}::timestamptz`,
    );
  }
  params.push(limit);
  const limitParam = `$${params.length}`;
  params.push(offset);
  const offsetParam = `$${params.length}`;

  const whereExtra =
    extraConditions.length > 0
      ? `\n    AND ${extraConditions.join("\n    AND ")}`
      : "";

  const rows = await database.$client.unsafe<ChannelThreadMatchRow[]>(
    `SELECT csm.message_id,
            csm.source_kind,
            csm.role,
            csm.agent_id,
            csm.body_text,
            csm.message_created_at,
            csm.message_ord,
            COUNT(*) OVER() AS total_count
     FROM channel_search_messages csm
     INNER JOIN channel_memberships cm
       ON cm.channel_id = csm.channel_id AND cm.user_id = $1
     INNER JOIN channels c
       ON c.id = cm.channel_id AND c.deleted_at IS NULL
     WHERE csm.channel_id = $2
       AND csm.search_grams @> $3::text[]
       AND csm.body_text ILIKE $4 ESCAPE '\\'
       AND (csm.source_kind = 'group' OR csm.owner_user_id = $1)${whereExtra}
     ORDER BY csm.message_created_at DESC,
              csm.message_ord DESC,
              csm.message_id DESC
     LIMIT ${limitParam}
     OFFSET ${offsetParam}`,
    params,
  );

  const hits: ChannelThreadSearchHit[] = [];
  let total = 0;
  for (const row of rows) {
    total = Number(row.total_count ?? total);
    if (!isSearchableMessageRole(row.role)) continue;
    const found = snippetAround(row.body_text, needle, 48, lowerNeedle);
    if (!found) continue;
    hits.push({
      messageId: toPublicMessageId(row.message_id),
      snippet: found.snippet,
      highlight: found.highlight,
      role: row.role,
      agentId:
        typeof row.agent_id === "string" && row.agent_id.length > 0
          ? row.agent_id
          : null,
      createdAt: toIsoString(row.message_created_at),
      approximateTimestamp: row.source_kind === "direct",
    });
  }

  return {
    hits,
    total: Number.isFinite(total) ? total : hits.length,
    hasMore: offset + hits.length < (Number.isFinite(total) ? total : hits.length),
    backfillComplete,
  };
}

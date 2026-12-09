/**
 * 会话全文搜索（FIX-03 / CB-106 / CB-157）：
 * 通过标准化索引表 `channel_search_messages`（内置 PostgreSQL `text[]` unigram/bigram GIN 索引）
 * 检索当前用户有权限访问的 1:1 对话可见消息（user / assistant）与群聊消息（group_messages），
 * 并以独立分支匹配会话元数据（标题 / 摘要 / 最近消息 / 参与机器人名），返回摘要、高亮区间与参与机器人。
 */
import type { AgentActor } from "../agents/profile-types";
import type { Database } from "../db/client";
import { DRAFT_AGENT_CHANNEL_DESCRIPTION } from "./drafts";
import {
  buildQueryGrams,
  isSearchableMessageRole,
  SEARCHABLE_MESSAGE_ROLES,
  toPublicMessageId,
} from "./search-index";

export { isSearchableMessageRole, SEARCHABLE_MESSAGE_ROLES };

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
  sort_at: Date | string | null;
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

export async function searchChannelMessages(
  database: Database,
  actor: AgentActor,
  query: string,
  limit = 25,
): Promise<ChannelSearchHit[]> {
  const needle = query.trim();
  if (!needle || needle.length > 100) return [];
  const lowerNeedle = needle.toLowerCase();
  const max = Math.min(Math.max(limit, 1), 50);
  const candidateLimit = max * 3;
  const pattern = `%${needle.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const queryGrams = buildQueryGrams(needle);

  const [messageRows, metadataRows] = await Promise.all([
    queryGrams.length > 0
      ? database.$client.unsafe<MessageMatchRow[]>(
          CHANNEL_SEARCH_MESSAGES_SQL,
          [
            actor.id,
            queryGrams,
            pattern,
            candidateLimit,
            DRAFT_AGENT_CHANNEL_DESCRIPTION,
          ],
        )
      : Promise.resolve([] as MessageMatchRow[]),
    database.$client.unsafe<MetadataMatchRow[]>(CHANNEL_SEARCH_METADATA_SQL, [
      actor.id,
      pattern,
      candidateLimit,
      DRAFT_AGENT_CHANNEL_DESCRIPTION,
    ]),
  ]);

  const byChannel = new Map<
    string,
    { sortAtMs: number; order: number; hit: ChannelSearchHit }
  >();
  let order = 0;

  for (const row of messageRows) {
    if (!row || byChannel.has(row.channel_id)) continue;
    if (!isSearchableMessageRole(row.role)) continue;
    const found = snippetAround(row.body_text, needle, 48, lowerNeedle);
    if (!found) continue;

    const rowAgentIds = parseStringArray(row.agent_ids);
    if (row.source_kind === "group") {
      const speakerId =
        typeof row.message_agent_id === "string" &&
        row.message_agent_id.length > 0
          ? row.message_agent_id
          : null;
      byChannel.set(row.channel_id, {
        sortAtMs: toSortMs(row.sort_at),
        order: order++,
        hit: {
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
        },
      });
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
      byChannel.set(row.channel_id, {
        sortAtMs: toSortMs(row.sort_at),
        order: order++,
        hit: {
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
        },
      });
    }
  }

  for (const row of metadataRows) {
    if (!row || byChannel.has(row.channel_id)) continue;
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

    byChannel.set(row.channel_id, {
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

  return Array.from(byChannel.values())
    .sort((a, b) => b.sortAtMs - a.sortAtMs || a.order - b.order)
    .slice(0, max)
    .map((entry) => entry.hit);
}

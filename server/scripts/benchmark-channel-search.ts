/**
 * Reproducible before-and-after benchmark comparing the baseline unindexed lateral JSONB/text scan
 * against the normalized `channel_search_messages` CJK bigram GIN index query.
 *
 * Usage:
 *   bun server/scripts/benchmark-channel-search.ts
 */
import { join } from "node:path";
import type { Message } from "@ag-ui/client";
import type { AgentActor } from "../src/agents/profile-types";
import { DRAFT_AGENT_CHANNEL_DESCRIPTION } from "../src/channels/drafts";
import {
  CHANNEL_SEARCH_MESSAGES_SQL,
  searchChannelMessages,
} from "../src/channels/search";
import {
  buildQueryGrams,
  syncDirectThreadSearchMessages,
} from "../src/channels/search-index";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createPgliteDatabase } from "../src/db/pglite-client";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

const BASELINE_LATERAL_SQL = `SELECT c.id AS channel_id,
       c.name,
       c.summary,
       c.last_message,
       COALESCE(m.thread_id, '') AS thread_id,
       t.agent_id,
       COALESCE(matched.messages, '[]'::jsonb) AS messages,
       COALESCE(group_matched.messages, '[]'::jsonb) AS group_messages
FROM channel_memberships cm
INNER JOIN channels c ON c.id = cm.channel_id
  AND c.deleted_at IS NULL
  AND (c.description IS DISTINCT FROM $4 OR c.last_message_at IS NOT NULL)
LEFT JOIN chisabot_channel_mappings m ON m.channel_id = c.id AND m.user_id = $1
LEFT JOIN chisabot_local_threads t ON t.id = m.thread_id AND t.owner_user_id = $1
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
    LIMIT 5
  ) sub
) matched ON true
LEFT JOIN LATERAL (
  SELECT jsonb_agg(
           jsonb_build_object('id', sub.id, 'text', sub.text)
           ORDER BY sub.created_at ASC, sub.id ASC
         ) AS messages
  FROM (
    SELECT gm.id, gm.text, gm.created_at
    FROM group_messages gm
    WHERE gm.channel_id = c.id
      AND gm.text <> ''
      AND gm.text ILIKE $2 ESCAPE '\\'
    ORDER BY gm.created_at DESC, gm.id DESC
    LIMIT 5
  ) sub
) group_matched ON true
WHERE cm.user_id = $1
  AND (
    matched.messages IS NOT NULL
    OR group_matched.messages IS NOT NULL
    OR c.name ILIKE $2 ESCAPE '\\'
    OR c.summary ILIKE $2 ESCAPE '\\'
    OR c.last_message ILIKE $2 ESCAPE '\\'
  )
ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
LIMIT $3`;

const actor: AgentActor = {
  id: "bench-user",
  role: "user",
};

const DIRECT_CHANNELS = 80;
const MESSAGES_PER_DIRECT = 30;
const ITERATIONS = 10;

async function main() {
  const handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });
  try {
    await ensureAllRuntimeTables(handle.db.$client);
    const db = handle.db;

    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('bench-user', 'bench@example.com', 'Bench')`,
    );
    await db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES ('bench-agent', 'BenchBot', 'built_in', '{}'::jsonb)`,
    );

    const filler =
      "这是一段模拟真实长对话的填充内容，讨论架构设计、接口契约、异步队列、数据库事务与可观测性指标。".repeat(
        4,
      );

    for (let c = 0; c < DIRECT_CHANNELS; c += 1) {
      const chId = `ch-${String(c).padStart(3, "0")}`;
      const thId = `th-${String(c).padStart(3, "0")}`;
      await db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at)
         VALUES ($1, $2, 'bench', now() - ($3 || ' minutes')::interval)`,
        [chId, `工作频道 ${c}`, String(c)],
      );
      await db.$client.unsafe(
        `INSERT INTO channel_memberships (channel_id, user_id) VALUES ($1, 'bench-user')`,
        [chId],
      );
      await db.$client.unsafe(
        `INSERT INTO channel_agents (channel_id, agent_id) VALUES ($1, 'bench-agent')`,
        [chId],
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id) VALUES ('bench-user', $1, $2)`,
        [chId, thId],
      );

      const messages: Message[] = [];
      for (let m = 0; m < MESSAGES_PER_DIRECT; m += 1) {
        let body = `${filler} [ch=${c} turn=${m}]`;
        if (c === 12 && m === 14) {
          body = `${body} 特殊单字锚点：鲲 以及双字词：星穹 以及三字词：观测站`;
        } else if (c === 42 && m === 20) {
          body = `${body} latin anchors: z / qx / hyperion`;
        }
        messages.push({
          id: `m-${c}-${m}`,
          role: m % 2 === 0 ? "user" : "assistant",
          content: body,
        });
      }

      await db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
         VALUES ($1, 'bench-user', 'bench-agent', $2::text::jsonb)`,
        [thId, JSON.stringify(messages)],
      );
      await syncDirectThreadSearchMessages(db.$client, {
        threadId: thId,
        ownerUserId: "bench-user",
        channelId: chId,
        agentId: "bench-agent",
        messages,
      });
    }

    await db.$client.unsafe("ANALYZE channel_search_messages");
    await db.$client.unsafe("ANALYZE chisabot_local_threads");
    await db.$client.unsafe("ANALYZE channel_memberships");
    await db.$client.unsafe("ANALYZE channels");

    const queries = [
      { label: "1-char CJK (鲲)", q: "鲲" },
      { label: "2-char CJK (星穹)", q: "星穹" },
      { label: "3-char CJK (观测站)", q: "观测站" },
      { label: "1-char Latin (z)", q: "z" },
      { label: "2-char Latin (qx)", q: "qx" },
      { label: "3+-char Latin (hyperion)", q: "hyperion" },
    ];

    console.log(
      `Seeded ${DIRECT_CHANNELS} channels x ${MESSAGES_PER_DIRECT} messages = ${DIRECT_CHANNELS * MESSAGES_PER_DIRECT} indexed rows.`,
    );
    console.log("");

    for (const { label, q } of queries) {
      const pattern = `%${q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
      // Warmup
      await db.$client.unsafe(BASELINE_LATERAL_SQL, [
        actor.id,
        pattern,
        75,
        DRAFT_AGENT_CHANNEL_DESCRIPTION,
      ]);
      await searchChannelMessages(db, actor, q, 25);

      const baseStart = performance.now();
      for (let i = 0; i < ITERATIONS; i += 1) {
        await db.$client.unsafe(BASELINE_LATERAL_SQL, [
          actor.id,
          pattern,
          75,
          DRAFT_AGENT_CHANNEL_DESCRIPTION,
        ]);
      }
      const baseAvgMs = (performance.now() - baseStart) / ITERATIONS;

      const idxStart = performance.now();
      let hitCount = 0;
      for (let i = 0; i < ITERATIONS; i += 1) {
        const hits = await searchChannelMessages(db, actor, q, 25);
        hitCount = hits.length;
      }
      const idxAvgMs = (performance.now() - idxStart) / ITERATIONS;
      const speedup = baseAvgMs / Math.max(idxAvgMs, 0.001);

      console.log(
        `${label.padEnd(26)} | baseline: ${baseAvgMs.toFixed(2).padStart(7)} ms | indexed: ${idxAvgMs.toFixed(2).padStart(6)} ms | speedup: ${speedup.toFixed(1)}x | hits: ${hitCount}`,
      );
    }

    console.log("\nEXPLAIN ANALYZE (indexed query for '观测站'):");
    const explain = await db.$client.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, FORMAT TEXT) ${CHANNEL_SEARCH_MESSAGES_SQL}`,
      [
        actor.id,
        buildQueryGrams("观测站"),
        "%观测站%",
        75,
        DRAFT_AGENT_CHANNEL_DESCRIPTION,
      ],
    );
    for (const row of explain) {
      console.log(`  ${row["QUERY PLAN"]}`);
    }
  } finally {
    await handle.close();
  }
}

await main();

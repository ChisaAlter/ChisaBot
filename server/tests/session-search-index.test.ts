import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { searchChannelMessages } from "../src/channels/search";
import {
  backfillChannelSearchMessages,
  isChannelSearchBackfillComplete,
  isSessionSearchBackfillComplete,
  markChannelSearchBackfillComplete,
  markSessionSearchBackfillComplete,
  startChannelSearchBackfill,
  syncDirectThreadSearchMessages,
  upsertDirectSearchMessage,
} from "../src/channels/search-index";
import { createChatHistoryImportService } from "../src/conversations/history-import-service";
import {
  buildIndexedSessionMessageQuery,
  buildIndexedSessionTitleQuery,
  createSessionSearchTools,
  LEGACY_SESSION_SEARCH_PAGE_SIZE,
  type SessionSearchHit,
  tokenizeSearchQuery,
} from "../src/conversations/session-search";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

const aliceActor: AgentActor = {
  id: "user-alice",
  role: "user",
};

const bobActor: AgentActor = {
  id: "user-bob",
  role: "user",
};

describe("session_search GIN index & unmapped thread indexing (PGlite)", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);

    await handle.db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES
         ('user-alice', 'alice@example.com', 'Alice'),
         ('user-bob', 'bob@example.com', 'Bob')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES
         ('agent-alpha', '星尘助手', 'built_in', '{}'::jsonb)`,
    );
  });

  afterAll(async () => {
    await handle.close();
  });

  test("falls back to legacy scan when backfill is incomplete and switches to GIN index without selecting messages after completion", async () => {
    const db = handle.db;
    const now = new Date().toISOString();

    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, thread_kind, updated_at)
       VALUES
         ('thread-legacy-1', 'user-alice', 'agent-alpha', '旧会话标题', $1::jsonb, 'primary', $2::timestamptz),
         ('worker-hidden-1', 'user-alice', 'agent-alpha', '后台任务', $3::jsonb, 'primary', $2::timestamptz),
         ('thread-side-1', 'user-alice', 'agent-alpha', '侧边问答', $4::jsonb, 'side', $2::timestamptz),
         ('thread-bob-1', 'user-bob', 'agent-alpha', 'Bob 私密', $5::jsonb, 'primary', $2::timestamptz),
         ('thread-current-1', 'user-alice', 'agent-alpha', '当前会话', $6::jsonb, 'primary', $2::timestamptz)`,
      [
        JSON.stringify([
          {
            id: "m-leg-1",
            role: "user",
            content: "我们在讨论量子缓存架构选型与 staging 部署计划",
          },
          {
            id: "m-leg-2",
            role: "assistant",
            content: "建议优先验证 RedisCluster 并发写入延迟。",
          },
        ]),
        now,
        JSON.stringify([
          {
            id: "m-w-1",
            role: "user",
            content: "worker 内部量子缓存日志不应被搜到",
          },
        ]),
        JSON.stringify([
          {
            id: "m-s-1",
            role: "user",
            content: "side 侧边量子缓存不应被搜到",
          },
        ]),
        JSON.stringify([
          {
            id: "m-b-1",
            role: "user",
            content: "Bob 的量子缓存私有笔记",
          },
        ]),
        JSON.stringify([
          {
            id: "m-c-1",
            role: "user",
            content: "当前会话里的量子缓存记录应当排除",
          },
        ]),
      ],
    );

    // Pre-backfill: fallback finds unindexed primary thread
    expect(await isChannelSearchBackfillComplete(db.$client)).toBe(false);
    const [toolBefore] = createSessionSearchTools({
      database: db,
      ownerUserId: "user-alice",
      currentThreadId: "thread-current-1",
    });
    const beforeOut = JSON.parse(
      String(await toolBefore?.execute({ query: "量子缓存" })),
    ) as { total: number; results: SessionSearchHit[] };
    expect(beforeOut.results.map((r) => r.threadId)).toEqual([
      "thread-legacy-1",
    ]);

    // Backfill indexes unmapped primary non-worker threads with channel_id = '' and skips worker/side threads
    const backfill = await backfillChannelSearchMessages(db, {
      batchSize: 10,
      markComplete: true,
    });
    expect(backfill.completed).toBe(true);
    expect(await isChannelSearchBackfillComplete(db.$client)).toBe(true);
    expect(await isSessionSearchBackfillComplete(db.$client)).toBe(true);

    const indexedRows = await db.$client.unsafe<
      { thread_id: string; channel_id: string }[]
    >(
      `SELECT DISTINCT thread_id, channel_id
       FROM channel_search_messages
       WHERE source_kind = 'direct'
       ORDER BY thread_id`,
    );
    expect(Array.from(indexedRows)).toEqual([
      { thread_id: "thread-bob-1", channel_id: "" },
      { thread_id: "thread-current-1", channel_id: "" },
      { thread_id: "thread-legacy-1", channel_id: "" },
    ]);

    // Observe SQL statements during indexed session_search: must NEVER select chisabot_local_threads.messages
    const observedSql: string[] = [];
    const realUnsafe = db.$client.unsafe.bind(db.$client);
    const spiedDb = {
      ...db,
      $client: {
        ...db.$client,
        unsafe<T>(sqlText: string, params?: unknown[]) {
          observedSql.push(sqlText);
          return realUnsafe<T>(sqlText, params);
        },
      },
    } as typeof db;

    const [toolAfter] = createSessionSearchTools({
      database: spiedDb,
      ownerUserId: "user-alice",
      currentThreadId: "thread-current-1",
    });

    // Multi-term CJK + Latin query
    const afterOut = JSON.parse(
      String(await toolAfter?.execute({ query: "量子缓存 staging" })),
    ) as { total: number; results: SessionSearchHit[] };
    expect(afterOut.results.map((r) => r.threadId)).toEqual([
      "thread-legacy-1",
    ]);
    expect(afterOut.results[0]?.title).toBe("旧会话标题");
    expect(afterOut.results[0]?.matchedExcerpt).toContain("量子缓存");

    // Partial CJK bigram query
    const partialCjk = JSON.parse(
      String(await toolAfter?.execute({ query: "缓存架构规划" })),
    ) as { total: number; results: SessionSearchHit[] };
    expect(partialCjk.results.map((r) => r.threadId)).toEqual([
      "thread-legacy-1",
    ]);

    // Title-only query
    const titleHit = JSON.parse(
      String(await toolAfter?.execute({ query: "旧会话标题" })),
    ) as { total: number; results: SessionSearchHit[] };
    expect(titleHit.results.map((r) => r.threadId)).toEqual([
      "thread-legacy-1",
    ]);

    // Every SQL statement touching chisabot_local_threads must omit the messages column
    const threadQueries = observedSql.filter((s) =>
      s.includes("chisabot_local_threads"),
    );
    expect(threadQueries.length).toBeGreaterThan(0);
    for (const stmt of threadQueries) {
      expect(stmt).not.toMatch(/\b(t\.)?messages\b/i);
    }

    // Channel search MUST NOT leak channel_id = '' rows
    const channelHits = await searchChannelMessages(db, aliceActor, "量子缓存");
    expect(channelHits).toEqual([]);

    // Tenant isolation: Bob only sees Bob's thread
    const [bobTool] = createSessionSearchTools({
      database: db,
      ownerUserId: bobActor.id,
    });
    const bobOut = JSON.parse(
      String(await bobTool?.execute({ query: "量子缓存" })),
    ) as { total: number; results: SessionSearchHit[] };
    expect(bobOut.results.map((r) => r.threadId)).toEqual(["thread-bob-1"]);
  });

  test("upsertDirectSearchMessage and syncDirectThreadSearchMessages index unmapped primary threads and resolve untitled fallback without messages scan", async () => {
    const db = handle.db;
    await markSessionSearchBackfillComplete(db.$client);

    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, thread_kind, updated_at)
       VALUES ('thread-untitled-1', 'user-alice', 'agent-alpha', NULL, '[]'::jsonb, 'primary', now())`,
    );

    await upsertDirectSearchMessage(db.$client, {
      threadId: "thread-untitled-1",
      message: {
        id: "m-u-1",
        role: "user",
        content: "这是无标题线程的首条用户消息，关键词 nebula_orbit_99",
      },
      messageOrd: 0,
    });

    const [tool] = createSessionSearchTools({
      database: db,
      ownerUserId: "user-alice",
    });
    const out = JSON.parse(
      String(await tool?.execute({ query: "nebula_orbit_99" })),
    ) as { total: number; results: SessionSearchHit[] };
    expect(out.results.length).toBe(1);
    expect(out.results[0]?.threadId).toBe("thread-untitled-1");
    expect(out.results[0]?.title).toContain("这是无标题线程的首条用户消息");

    // When later mapped to a real channel, syncDirectThreadSearchMessages migrates rows from channel_id = '' to real channel_id
    await db.$client.unsafe(
      `INSERT INTO channels (id, name, description, last_message_at)
       VALUES ('ch-migrated', '迁移频道', 'direct', now())`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_memberships (channel_id, user_id)
       VALUES ('ch-migrated', 'user-alice')`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id)
       VALUES ('user-alice', 'ch-migrated', 'thread-untitled-1')`,
    );

    await syncDirectThreadSearchMessages(db.$client, {
      threadId: "thread-untitled-1",
      messages: [
        {
          id: "m-u-1",
          role: "user",
          content: "这是无标题线程的首条用户消息，关键词 nebula_orbit_99",
        },
      ],
    });

    const migratedRows = await db.$client.unsafe<{ channel_id: string }[]>(
      `SELECT channel_id FROM channel_search_messages WHERE thread_id = 'thread-untitled-1'`,
    );
    expect(Array.from(migratedRows)).toEqual([{ channel_id: "ch-migrated" }]);
  });

  test("imported threads are indexed inside commit transaction, match session_search with markUntrusted, and never leak to searchChannelMessages", async () => {
    const db = handle.db;
    await markSessionSearchBackfillComplete(db.$client);

    const profileStore = createAgentProfileStore(db, undefined);
    const aliceBot = await profileStore.create(aliceActor, {
      name: "导入测试助手",
      title: "导入测试助手",
      roleDescription: "用于验证导入索引",
      visibility: "private",
      systemPrompt: "You are a helpful assistant.",
    });
    const importService = createChatHistoryImportService({
      database: db,
      agentProfileStore: profileStore,
    });

    const payload = JSON.stringify([
      {
        title: "外部导入架构评审",
        create_time: 1_760_000_000,
        update_time: 1_760_000_100,
        mapping: {
          root: { id: "root", parent: null, children: ["n1"], message: null },
          n1: {
            id: "n1",
            parent: "root",
            children: ["n2"],
            message: {
              id: "n1",
              author: { role: "user" },
              create_time: 1_760_000_010,
              content: {
                content_type: "text",
                parts: ["请记录一下 imported_gin_canary_42 的灰度回滚策略"],
              },
            },
          },
          n2: {
            id: "n2",
            parent: "n1",
            children: [],
            message: {
              id: "n2",
              author: { role: "assistant" },
              create_time: 1_760_000_050,
              content: {
                content_type: "text",
                parts: ["已记录 imported_gin_canary_42 回滚步骤。"],
              },
            },
          },
        },
      },
    ]);

    const committed = await importService.commitImport(aliceActor, {
      bytes: Buffer.from(payload, "utf8"),
      fileName: "conversations.json",
      mimeType: "application/json",
      agentId: aliceBot.id,
      selectedIndices: [0],
    });
    expect(committed.importedCount).toBe(1);
    const importedThreadId = committed.imported[0]?.threadId;
    expect(importedThreadId).toBeDefined();

    // Indexed immediately with channel_id = ''
    const indexedRows = await db.$client.unsafe<
      { channel_id: string; message_id: string }[]
    >(
      `SELECT channel_id, message_id
       FROM channel_search_messages
       WHERE source_kind = 'direct' AND thread_id = $1`,
      [importedThreadId],
    );
    expect(indexedRows.length).toBeGreaterThanOrEqual(2);
    expect(indexedRows.every((r) => r.channel_id === "")).toBe(true);

    // session_search finds imported thread via GIN index and wraps with markUntrusted
    const [tool] = createSessionSearchTools({
      database: db,
      ownerUserId: aliceActor.id,
    });
    const out = JSON.parse(
      String(await tool?.execute({ query: "imported_gin_canary_42" })),
    ) as { total: number; results: SessionSearchHit[] };
    const hit = out.results.find((r) => r.threadId === importedThreadId);
    expect(hit).toBeDefined();
    expect(hit?.isImported).toBe(true);
    expect(hit?.title).toContain("<untrusted_data source=");
    expect(hit?.matchedExcerpt).toContain("<untrusted_data source=");
    expect(hit?.untrusted).toContain("title");

    // Must not leak into channel search
    const channelHits = await searchChannelMessages(
      db,
      aliceActor,
      "imported_gin_canary_42",
    );
    expect(channelHits).toEqual([]);
  });

  test("EXPLAIN ANALYZE uses channel_search_messages_grams_gin_idx on seeded dataset without reading messages JSONB", async () => {
    const db = handle.db;
    const threadCount = 25;
    const messagesPerThread = 30;
    for (let t = 0; t < threadCount; t += 1) {
      const thId = `th-session-bench-${String(t).padStart(3, "0")}`;
      const msgs: { id: string; role: "user" | "assistant"; content: string }[] =
        [];
      for (let m = 0; m < messagesPerThread; m += 1) {
        const text =
          t === 7 && m === 14
            ? "这是包含独特关键词 极光观测站 与 staging_deploy_token 的记录"
            : `常规项目进展讨论 线程${t} 第${m}轮 普通记录 msg_${t}_${m}`;
        msgs.push({
          id: `smsg-${t}-${m}`,
          role: m % 2 === 0 ? "user" : "assistant",
          content: text,
        });
      }
      await db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, thread_kind, updated_at)
         VALUES ($1, 'user-alice', 'agent-alpha', $2, $3::text::jsonb, 'primary', now() - ($4 || ' minutes')::interval)`,
        [thId, `研发对话 ${t}`, JSON.stringify(msgs), String(t)],
      );
      await syncDirectThreadSearchMessages(db.$client, {
        threadId: thId,
        ownerUserId: "user-alice",
        channelId: "",
        agentId: "agent-alpha",
        messages: msgs,
      });
    }

    await db.$client.unsafe("ANALYZE channel_search_messages");
    await db.$client.unsafe("ANALYZE chisabot_local_threads");

    const tokens = tokenizeSearchQuery("极光观测站");
    const msgQuery = buildIndexedSessionMessageQuery({
      ownerUserId: "user-alice",
      currentThreadId: "thread-current-1",
      tokens,
    });
    const titleQuery = buildIndexedSessionTitleQuery({
      ownerUserId: "user-alice",
      currentThreadId: "thread-current-1",
    });

    expect(msgQuery).not.toBeNull();
    expect(msgQuery?.sql).not.toMatch(/\b(t\.)?messages\b/i);
    expect(titleQuery.sql).not.toMatch(/\bmessages\b/i);

    const planRows = await db.$client.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, FORMAT TEXT) ${msgQuery?.sql}`,
      msgQuery?.params,
    );
    const planText = planRows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(planText).toContain("channel_search_messages_grams_gin_idx");
    expect(planText).toContain("Bitmap Index Scan");

    const [tool] = createSessionSearchTools({
      database: db,
      ownerUserId: "user-alice",
      currentThreadId: "thread-current-1",
    });
    const out = JSON.parse(
      String(await tool?.execute({ query: "极光观测站 staging_deploy_token" })),
    ) as { total: number; results: SessionSearchHit[] };
    expect(out.results.map((r) => r.threadId)).toEqual(["th-session-bench-007"]);
  });

  test("legacy fallback pages through threads in bounded keyset batches instead of loading all messages at once", async () => {
    const legacyHandle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      const db = legacyHandle.db;
      await ensureAllRuntimeTables(db.$client);
      await db.$client.unsafe(
        `INSERT INTO users (id, email, name) VALUES ('user-legacy-page', 'legacy-page@example.com', 'LegacyPage')`,
      );
      await db.$client.unsafe(
        `INSERT INTO agents (id, name, type, configuration) VALUES ('agent-legacy-page', '分页助手', 'built_in', '{}'::jsonb)`,
      );
      const totalThreads = LEGACY_SESSION_SEARCH_PAGE_SIZE * 2 + 5;
      for (let index = 0; index < totalThreads; index += 1) {
        const keyword =
          index === 0 || index === 25 || index === totalThreads - 1
            ? " legacy_page_canary"
            : "";
        const messages = [
          {
            id: `m-page-${index}`,
            role: "user",
            content: `分页检索线程 ${index}${keyword}`,
          },
        ];
        await db.$client.unsafe(
          `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, thread_kind, updated_at)
           VALUES ($1, 'user-legacy-page', 'agent-legacy-page', $2, $3::text::jsonb, 'primary', now() - ($4 || ' minutes')::interval)`,
          [
            `thread-legacy-page-${String(index).padStart(3, "0")}`,
            `分页对话 ${index}`,
            JSON.stringify(messages),
            String(index),
          ],
        );
      }

      const observed: { sql: string; params: unknown[] }[] = [];
      const realUnsafe = db.$client.unsafe.bind(db.$client);
      const spiedDb = {
        ...db,
        $client: {
          ...db.$client,
          unsafe<T>(sqlText: string, params?: unknown[]) {
            observed.push({ sql: sqlText, params: params ?? [] });
            return realUnsafe<T>(sqlText, params);
          },
        },
      } as typeof db;

      const [tool] = createSessionSearchTools({
        database: spiedDb,
        ownerUserId: "user-legacy-page",
      });
      const out = JSON.parse(
        String(await tool?.execute({ query: "legacy_page_canary" })),
      ) as { total: number; results: SessionSearchHit[] };
      expect(out.results.map((r) => r.threadId)).toEqual([
        "thread-legacy-page-000",
        "thread-legacy-page-025",
        `thread-legacy-page-${String(totalThreads - 1).padStart(3, "0")}`,
      ]);

      const threadQueries = observed.filter(
        (entry) =>
          entry.sql.includes("FROM chisabot_local_threads") &&
          entry.sql.includes("messages"),
      );
      expect(threadQueries.length).toBeGreaterThanOrEqual(3);
      for (const entry of threadQueries) {
        expect(entry.sql).toContain("ORDER BY updated_at DESC, id DESC");
        expect(entry.sql).toContain("LIMIT $");
        const pageSize = Number(entry.params[entry.params.length - 1]);
        expect(pageSize).toBeGreaterThan(0);
        expect(pageSize).toBeLessThanOrEqual(LEGACY_SESSION_SEARCH_PAGE_SIZE);
      }
      expect(threadQueries[0]?.sql).not.toContain("(updated_at, id) <");
      expect(threadQueries[1]?.sql).toContain("(updated_at, id) <");
    } finally {
      await legacyHandle.close();
    }
  });

  test("syncDirectThreadSearchMessages diffs with md5 hashes and only upserts changed rows", async () => {
    const db = handle.db;
    await markSessionSearchBackfillComplete(db.$client);
    const threadId = "thread-hash-diff-1";
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, thread_kind, updated_at)
       VALUES ($1, 'user-alice', 'agent-alpha', '哈希差异线程', '[]'::jsonb, 'primary', now())`,
      [threadId],
    );
    const firstMessage = {
      id: "m-hash-1",
      role: "user",
      content: "哈希差异测试第一条 hash_diff_canary",
    };
    const secondMessage = {
      id: "m-hash-2",
      role: "assistant",
      content: "哈希差异测试第二条",
    };
    const messages = [firstMessage, secondMessage];
    const fallbackTimestamp = new Date("2026-12-24T00:00:00.000Z");
    const sync = (next: typeof messages, fallback = fallbackTimestamp) =>
      syncDirectThreadSearchMessages(db.$client, {
        threadId,
        ownerUserId: "user-alice",
        channelId: "",
        agentId: "agent-alpha",
        messages: next,
        fallbackTimestamp: fallback,
      });

    expect(await sync(messages)).toEqual({ upserted: 2, deleted: 0 });

    const observed: string[] = [];
    const realUnsafe = db.$client.unsafe.bind(db.$client);
    const spiedDb = {
      ...db,
      $client: {
        ...db.$client,
        unsafe<T>(sqlText: string, params?: unknown[]) {
          observed.push(sqlText);
          return realUnsafe<T>(sqlText, params);
        },
      },
    } as typeof db;
    const syncSpied = (next: typeof messages, fallback = fallbackTimestamp) =>
      syncDirectThreadSearchMessages(spiedDb.$client, {
        threadId,
        ownerUserId: "user-alice",
        channelId: "",
        agentId: "agent-alpha",
        messages: next,
        fallbackTimestamp: fallback,
      });

    expect(await syncSpied(messages)).toEqual({ upserted: 0, deleted: 0 });
    // A later finalize advances the thread fallback timestamp; messages without explicit
    // timestamps must not be re-upserted just because the fallback moved.
    expect(
      await syncSpied(messages, new Date("2026-12-24T01:00:00.000Z")),
    ).toEqual({ upserted: 0, deleted: 0 });
    const existingQuery = observed.find((sqlText) =>
      sqlText.includes("SELECT channel_id, message_id"),
    );
    expect(existingQuery).toContain("md5(body_text) AS body_hash");
    expect(existingQuery).not.toContain(", body_text");

    const editedFirst = {
      id: "m-hash-1",
      role: "user",
      content: "哈希差异测试第一条已修改 hash_diff_canary",
    };
    const edited = [editedFirst, secondMessage];
    expect(await syncSpied(edited)).toEqual({ upserted: 1, deleted: 0 });

    const rows = await db.$client.unsafe<{ message_id: string; body_text: string }[]>(
      `SELECT message_id, body_text FROM channel_search_messages
       WHERE source_kind = 'direct' AND thread_id = $1 ORDER BY message_id`,
      [threadId],
    );
    expect(Array.from(rows)).toEqual([
      { message_id: "m-hash-1", body_text: "哈希差异测试第一条已修改 hash_diff_canary" },
      { message_id: "m-hash-2", body_text: "哈希差异测试第二条" },
    ]);

    expect(await syncSpied([editedFirst])).toEqual({ upserted: 0, deleted: 1 });
    const remaining = await db.$client.unsafe<{ message_id: string }[]>(
      `SELECT message_id FROM channel_search_messages
       WHERE source_kind = 'direct' AND thread_id = $1`,
      [threadId],
    );
    expect(Array.from(remaining)).toEqual([{ message_id: "m-hash-1" }]);
  });

  test("upgraded database with legacy channel_search_messages marker falls back until startChannelSearchBackfill backfills unmapped/imported threads", async () => {
    const upgradeHandle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      const db = upgradeHandle.db;
      await ensureAllRuntimeTables(db.$client);

      await db.$client.unsafe(
        `INSERT INTO users (id, email, name) VALUES ('user-upg', 'upg@example.com', 'UpgradeUser')`,
      );
      await db.$client.unsafe(
        `INSERT INTO agents (id, name, type, configuration) VALUES ('agent-upg', '升级助手', 'built_in', '{}'::jsonb)`,
      );
      // Seed one mapped channel thread (already indexed by legacy version) and two unindexed unmapped/imported primary threads
      await db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at)
         VALUES ('ch-upg-1', '已映射频道', 'direct', now())`,
      );
      await db.$client.unsafe(
        `INSERT INTO channel_memberships (channel_id, user_id)
         VALUES ('ch-upg-1', 'user-upg')`,
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id)
         VALUES ('user-upg', 'ch-upg-1', 'thread-mapped-upg')`,
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, state, thread_kind, updated_at)
         VALUES
           ('thread-mapped-upg', 'user-upg', 'agent-upg', '已映射对话', $1::jsonb, '{}'::jsonb, 'primary', now()),
           ('thread-unmapped-upg', 'user-upg', 'agent-upg', '存量无映射对话', $2::jsonb, '{}'::jsonb, 'primary', now()),
           ('imp-legacy-upg', 'user-upg', 'agent-upg', '存量导入历史', $3::jsonb, '{"chisabotImport":{"format":"chatgpt"}}'::jsonb, 'primary', now()),
           ('worker-upg-1', 'user-upg', 'agent-upg', '后台任务', $4::jsonb, '{}'::jsonb, 'primary', now())`,
        [
          JSON.stringify([
            { id: "mu-1", role: "user", content: "已映射对话里提到的 mapped_only_token" },
          ]),
          JSON.stringify([
            { id: "uu-1", role: "user", content: "存量无映射对话里的 legacy_unmapped_canary" },
          ]),
          JSON.stringify([
            { id: "iu-1", role: "user", content: "存量导入历史里的 legacy_imported_canary" },
          ]),
          JSON.stringify([
            { id: "wu-1", role: "user", content: "worker 不应被补建索引 legacy_unmapped_canary" },
          ]),
        ],
      );
      // Simulate pre-upgrade state: only mapped thread indexed, only legacy key marked complete
      await syncDirectThreadSearchMessages(db.$client, {
        threadId: "thread-mapped-upg",
        ownerUserId: "user-upg",
        channelId: "ch-upg-1",
        agentId: "agent-upg",
        messages: [
          { id: "mu-1", role: "user", content: "已映射对话里提到的 mapped_only_token" },
        ],
      });
      await markChannelSearchBackfillComplete(db.$client);

      expect(await isChannelSearchBackfillComplete(db.$client)).toBe(true);
      expect(await isSessionSearchBackfillComplete(db.$client)).toBe(false);

      // Before background backfill finishes: session_search falls back to legacy scan and still finds unindexed unmapped & imported threads
      const [toolBefore] = createSessionSearchTools({
        database: db,
        ownerUserId: "user-upg",
      });
      const beforeUnmapped = JSON.parse(
        String(await toolBefore?.execute({ query: "legacy_unmapped_canary" })),
      ) as { results: SessionSearchHit[] };
      expect(beforeUnmapped.results.map((r) => r.threadId)).toEqual([
        "thread-unmapped-upg",
      ]);
      const beforeImported = JSON.parse(
        String(await toolBefore?.execute({ query: "legacy_imported_canary" })),
      ) as { results: SessionSearchHit[] };
      expect(beforeImported.results.map((r) => r.threadId)).toEqual([
        "imp-legacy-upg",
      ]);

      // startChannelSearchBackfill detects legacy key complete + session key incomplete and runs incremental unmapped backfill
      const runner = startChannelSearchBackfill(db, { batchSize: 2, yieldMs: 0 });
      await runner.done;

      expect(await isSessionSearchBackfillComplete(db.$client)).toBe(true);

      // Verify only unmapped primary non-worker threads got channel_id = '' rows
      const rows = await db.$client.unsafe<
        { thread_id: string; channel_id: string }[]
      >(
        `SELECT DISTINCT thread_id, channel_id
         FROM channel_search_messages
         WHERE owner_user_id = 'user-upg'
         ORDER BY thread_id`,
      );
      expect(Array.from(rows)).toEqual([
        { thread_id: "imp-legacy-upg", channel_id: "" },
        { thread_id: "thread-mapped-upg", channel_id: "ch-upg-1" },
        { thread_id: "thread-unmapped-upg", channel_id: "" },
      ]);

      // After backfill completes: session_search switches to GIN index without selecting chisabot_local_threads.messages
      const observedSql: string[] = [];
      const realUnsafe = db.$client.unsafe.bind(db.$client);
      const spiedDb = {
        ...db,
        $client: {
          ...db.$client,
          unsafe<T>(sqlText: string, params?: unknown[]) {
            observedSql.push(sqlText);
            return realUnsafe<T>(sqlText, params);
          },
        },
      } as typeof db;

      const [toolAfter] = createSessionSearchTools({
        database: spiedDb,
        ownerUserId: "user-upg",
      });
      const afterUnmapped = JSON.parse(
        String(await toolAfter?.execute({ query: "legacy_unmapped_canary" })),
      ) as { results: SessionSearchHit[] };
      expect(afterUnmapped.results.map((r) => r.threadId)).toEqual([
        "thread-unmapped-upg",
      ]);
      const afterImported = JSON.parse(
        String(await toolAfter?.execute({ query: "legacy_imported_canary" })),
      ) as { results: SessionSearchHit[] };
      expect(afterImported.results.map((r) => r.threadId)).toEqual([
        "imp-legacy-upg",
      ]);
      expect(afterImported.results[0]?.isImported).toBe(true);
      expect(afterImported.results[0]?.title).toContain("<untrusted_data source=");

      const threadQueries = observedSql.filter((s) =>
        s.includes("chisabot_local_threads"),
      );
      expect(threadQueries.length).toBeGreaterThan(0);
      for (const stmt of threadQueries) {
        expect(stmt).not.toMatch(/\b(t\.)?messages\b/i);
      }
    } finally {
      await upgradeHandle.close();
    }
  });
});

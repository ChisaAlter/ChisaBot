import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { EventType, type Message } from "@ag-ui/client";
import { makePgArray } from "drizzle-orm/pg-core";
import type { AgentActor } from "../src/agents/profile-types";
import { DRAFT_AGENT_CHANNEL_DESCRIPTION } from "../src/channels/drafts";
import { createGroupStore } from "../src/channels/group";
import {
  CHANNEL_SEARCH_MESSAGES_SQL,
  CHANNEL_SEARCH_METADATA_SQL,
  searchChannelMessages,
  snippetAround,
} from "../src/channels/search";
import {
  backfillChannelSearchMessages,
  buildQueryGrams,
  buildSearchGrams,
  isChannelSearchBackfillComplete,
  startChannelSearchBackfill,
  stripChisabotPrefix,
  syncDirectThreadSearchMessages,
  upsertDirectSearchMessage,
} from "../src/channels/search-index";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { recoveringSql } from "../src/db/recovery";
import {
  ConversationStore,
  closeInterruptedRun,
} from "../src/local-conversations";
import { ensureTruncationTable, truncateThread } from "../src/thread-truncate";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

const aliceActor: AgentActor = {
  id: "user-alice",
  role: "user",
};

const bobActor: AgentActor = {
  id: "user-bob",
  role: "user",
};

const outsiderActor: AgentActor = {
  id: "user-outsider",
  role: "user",
};

describe("buildSearchGrams & buildQueryGrams", () => {
  test("generates deduplicated lowercase unigrams and bigrams for CJK and Latin", () => {
    const grams = new Set(buildSearchGrams("部署到Prod环境"));
    expect(grams.has("部")).toBe(true);
    expect(grams.has("署")).toBe(true);
    expect(grams.has("部署")).toBe(true);
    expect(grams.has("署到")).toBe(true);
    expect(grams.has("pr")).toBe(true);
    expect(grams.has("ro")).toBe(true);
    expect(grams.has("od")).toBe(true);
    expect(grams.has("环境")).toBe(true);
  });

  test("query grams use unigram for 1-char queries and bigrams for 2+-char queries", () => {
    expect(buildQueryGrams("猫")).toEqual(["猫"]);
    expect(buildQueryGrams("A")).toEqual(["a"]);
    expect(buildQueryGrams("部署")).toEqual(["部署"]);
    expect(buildQueryGrams("Deploy")).toEqual(["de", "ep", "pl", "lo", "oy"]);
    expect(buildQueryGrams("100%")).toEqual(["10", "00", "0%"]);
  });

  test("strips chisabot prefix before indexing", () => {
    expect(stripChisabotPrefix("⟦chisabot:meta=1⟧\n真正正文")).toBe(
      "真正正文",
    );
    expect(stripChisabotPrefix("普通消息")).toBe("普通消息");
  });
});

describe("channel_search_messages PGlite integration", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    // Ensure runtime DDL is idempotent on top of Drizzle migrations.
    await ensureAllRuntimeTables(handle.db.$client);
    await ensureAllRuntimeTables(handle.db.$client);
    await ensureTruncationTable(handle.db);

    // Seed users and agents.
    await handle.db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES
         ('user-alice', 'alice@example.com', 'Alice'),
         ('user-bob', 'bob@example.com', 'Bob'),
         ('user-outsider', 'outsider@example.com', 'Outsider')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES
         ('agent-alpha', '星尘助手', 'built_in', '{}'::jsonb),
         ('agent-beta', 'NexusBot', 'built_in', '{}'::jsonb)`,
    );
  });

  afterAll(async () => {
    await handle.close();
  });

  test("search SQL never casts chisabot_local_threads.messages or calls jsonb_array_elements", () => {
    expect(CHANNEL_SEARCH_MESSAGES_SQL).not.toContain("jsonb_array_elements");
    expect(CHANNEL_SEARCH_MESSAGES_SQL).not.toContain("messages::text");
    expect(CHANNEL_SEARCH_METADATA_SQL).not.toContain("jsonb_array_elements");
    expect(CHANNEL_SEARCH_METADATA_SQL).not.toContain("messages::text");
  });

  test("direct write paths, role exclusions, prefix stripping, CJK/Latin/wildcard queries, and highlight offsets", async () => {
    const db = handle.db;
    const store = new ConversationStore(db);

    await db.$client.unsafe(
      `INSERT INTO channels (id, name, description, summary, last_message, last_message_at)
       VALUES
         ('ch-direct-1', '研发频道', 'direct chat', '关于季度发布计划', '最新进展', '2026-12-01T10:00:00Z'),
         ('ch-deleted', '已删除频道', 'deleted', NULL, NULL, '2026-12-02T10:00:00Z'),
         ('ch-draft', '空草稿', $1, NULL, NULL, NULL)`,
      [DRAFT_AGENT_CHANNEL_DESCRIPTION],
    );
    await db.$client.unsafe(
      `UPDATE channels SET deleted_at = '2026-12-02T11:00:00Z' WHERE id = 'ch-deleted'`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_memberships (channel_id, user_id) VALUES
         ('ch-direct-1', 'user-alice'),
         ('ch-deleted', 'user-alice'),
         ('ch-draft', 'user-alice')`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_agents (channel_id, agent_id) VALUES
         ('ch-direct-1', 'agent-alpha')`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id) VALUES
         ('user-alice', 'ch-direct-1', 'thread-direct-1'),
         ('user-alice', 'ch-deleted', 'thread-deleted'),
         ('user-alice', 'ch-draft', 'thread-draft')`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, run_id, lock_expires_at) VALUES
         ('thread-direct-1', 'user-alice', 'agent-alpha', 'run-1', now() + interval '5 minutes'),
         ('thread-deleted', 'user-alice', 'agent-alpha', 'run-del', now() + interval '5 minutes'),
         ('thread-draft', 'user-alice', 'agent-alpha', 'run-draft', now() + interval '5 minutes')`,
    );

    const initialMessages: Message[] = [
      {
        id: "msg-sys",
        role: "system",
        content: "绝密系统提示词 secret_system_token",
      },
      {
        id: "msg-tool",
        role: "tool",
        toolCallId: "tc-1",
        content: "工具输出 secret_tool_token",
      },
      {
        id: "msg-reason",
        role: "reasoning",
        content: "内部思考 secret_reasoning_token",
      } as unknown as Message,
      {
        id: "msg-act",
        role: "activity",
        activityType: "status",
        content: { text: "secret_activity_token" },
      } as unknown as Message,
      {
        id: "msg-u1",
        role: "user",
        content: "⟦chisabot:hidden_prefix_xyz⟧\n今天要把猫粮送到生产环境，进度100%_ok\\done",
      },
      {
        id: "msg-a1",
        role: "assistant",
        content: [
          {
            type: "text",
            text: "收到，已经准备好 DeployPipeline 部署脚本。",
          },
        ] as unknown as string,
      },
    ];

    await store.snapshot("thread-direct-1", "run-1", initialMessages, {}, 1n);
    await store.snapshot(
      "thread-deleted",
      "run-del",
      [{ id: "msg-del", role: "user", content: "猫粮在已删除频道" }],
      {},
      1n,
    );
    await store.snapshot(
      "thread-draft",
      "run-draft",
      [{ id: "msg-draft", role: "user", content: "猫粮在空草稿频道" }],
      {},
      1n,
    );

    // 1. Non-searchable roles never appear.
    for (const secret of [
      "secret_system_token",
      "secret_tool_token",
      "secret_reasoning_token",
      "secret_activity_token",
      "hidden_prefix_xyz",
    ]) {
      const hits = await searchChannelMessages(db, aliceActor, secret);
      expect(hits).toEqual([]);
    }

    // 2. 1-character CJK query.
    const oneCharHits = await searchChannelMessages(db, aliceActor, "猫");
    expect(oneCharHits).toHaveLength(1);
    expect(oneCharHits[0]?.channelId).toBe("ch-direct-1");
    expect(oneCharHits[0]?.messageId).toBe("msg-u1");
    expect(oneCharHits[0]?.role).toBe("user");
    expect(oneCharHits[0]?.agentId).toBe("agent-alpha");
    expect(oneCharHits[0]?.matchKind).toBe("message");
    const expectedOneChar = snippetAround(
      "今天要把猫粮送到生产环境，进度100%_ok\\done",
      "猫",
    );
    expect(expectedOneChar).not.toBeNull();
    if (expectedOneChar) {
      expect(oneCharHits[0]?.snippet).toBe(expectedOneChar.snippet);
      expect(oneCharHits[0]?.highlight).toEqual(expectedOneChar.highlight);
    }

    // 3. 2-character CJK query.
    const twoCharHits = await searchChannelMessages(db, aliceActor, "部署");
    expect(twoCharHits).toHaveLength(1);
    expect(twoCharHits[0]?.messageId).toBe("msg-a1");
    expect(twoCharHits[0]?.role).toBe("assistant");

    // 4. 3+-character CJK query.
    const multiCjkHits = await searchChannelMessages(
      db,
      aliceActor,
      "生产环境",
    );
    expect(multiCjkHits).toHaveLength(1);
    expect(multiCjkHits[0]?.messageId).toBe("msg-u1");

    // 5. Case-insensitive Latin query.
    const latinHits = await searchChannelMessages(
      db,
      aliceActor,
      "deploypipeline",
    );
    expect(latinHits).toHaveLength(1);
    expect(latinHits[0]?.messageId).toBe("msg-a1");
    const hi = latinHits[0]?.highlight;
    expect(
      latinHits[0]?.snippet.slice(hi?.start, hi?.end).toLowerCase(),
    ).toBe("deploypipeline");

    // 6. Escaped wildcards (%, _, \).
    const wildcardHits = await searchChannelMessages(
      db,
      aliceActor,
      "100%_ok\\done",
    );
    expect(wildcardHits).toHaveLength(1);
    expect(wildcardHits[0]?.messageId).toBe("msg-u1");

    // Wildcard characters must not match arbitrary text.
    const nonMatchingWildcard = await searchChannelMessages(
      db,
      aliceActor,
      "100X_ok",
    );
    expect(nonMatchingWildcard).toEqual([]);

    // 7. Outsider cannot see Alice's channel.
    expect(await searchChannelMessages(db, outsiderActor, "部署")).toEqual([]);

    // 8. Metadata match (summary and agent name).
    const summaryHits = await searchChannelMessages(
      db,
      aliceActor,
      "季度发布",
    );
    expect(summaryHits).toHaveLength(1);
    expect(summaryHits[0]?.matchKind).toBe("metadata");
    expect(summaryHits[0]?.messageId).toBeNull();

    const botNameHits = await searchChannelMessages(
      db,
      aliceActor,
      "星尘助手",
    );
    expect(botNameHits).toHaveLength(1);
    expect(botNameHits[0]?.matchKind).toBe("metadata");
    expect(botNameHits[0]?.snippet).toBe("机器人：星尘助手");
    expect(botNameHits[0]?.highlight).toEqual({ start: 4, end: 8 });

    // 9. Snapshot diffing: re-running snapshot with one added message only upserts the new message.
    const beforeStamp = await db.$client.unsafe<
      { message_id: string; updated_at: string }[]
    >(
      `SELECT message_id, updated_at::text AS updated_at
       FROM channel_search_messages
       WHERE thread_id = 'thread-direct-1' AND message_id = 'msg-u1'`,
    );
    const diffResult = await syncDirectThreadSearchMessages(db.$client, {
      threadId: "thread-direct-1",
      messages: [
        ...initialMessages,
        { id: "msg-u2", role: "user", content: "追加一条新消息：星际航行" },
      ],
    });
    expect(diffResult).toEqual({ upserted: 1, deleted: 0 });
    const afterStamp = await db.$client.unsafe<
      { message_id: string; updated_at: string }[]
    >(
      `SELECT message_id, updated_at::text AS updated_at
       FROM channel_search_messages
       WHERE thread_id = 'thread-direct-1' AND message_id = 'msg-u1'`,
    );
    expect(afterStamp[0]?.updated_at).toBe(beforeStamp[0]?.updated_at);

    // 10. appendUserMessageInTx, updatePersistedUserMessage, removePersistedUserMessage.
    await store.appendUserMessageInTx(db.$client, "thread-direct-1", {
      id: "msg-queued",
      role: "user",
      content: "排队消息：量子计算",
    });
    expect(
      (await searchChannelMessages(db, aliceActor, "量子计算")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["msg-queued"]);

    await store.updatePersistedUserMessage("thread-direct-1", {
      id: "msg-queued",
      role: "user",
      content: "编辑后消息：光子芯片",
    });
    expect(await searchChannelMessages(db, aliceActor, "量子计算")).toEqual([]);
    expect(
      (await searchChannelMessages(db, aliceActor, "光子芯片")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["msg-queued"]);

    await store.removePersistedUserMessage("thread-direct-1", "msg-queued");
    expect(await searchChannelMessages(db, aliceActor, "光子芯片")).toEqual([]);

    // 11. Thread truncation removes truncated messages from search index immediately.
    const cut = {
      id: 'msg,cut"\\{2}',
      role: "user" as const,
      content: '将被截断的关键词：陨铁剑，编码 "甲,乙"\\{2}',
    };
    await db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL WHERE id = 'thread-direct-1'`,
    );
    await db.$client.unsafe(
      `UPDATE chisabot_local_threads SET messages = $2::text::jsonb WHERE id = $1`,
      [
        "thread-direct-1",
        JSON.stringify([
          { id: "msg-keep", role: "user", content: "保留的关键词：青铜器" },
          cut,
        ]),
      ],
    );
    await syncDirectThreadSearchMessages(db.$client, {
      threadId: "thread-direct-1",
      messages: [
        { id: "msg-keep", role: "user", content: "保留的关键词：青铜器" },
        cut,
      ],
    });
    expect(
      (await searchChannelMessages(db, aliceActor, '"甲,乙"\\{2}')).map(
        (hit) => hit.messageId,
      ),
    ).toEqual([cut.id]);

    await truncateThread(db, {
      threadId: "thread-direct-1",
      ownerUserId: "user-alice",
      fromMessageId: cut.id,
      mode: "edit",
    });
    expect(await searchChannelMessages(db, aliceActor, "陨铁剑")).toEqual([]);
    expect(
      (await searchChannelMessages(db, aliceActor, "青铜器")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["msg-keep"]);
  });

  test("group message write paths (enqueue, progress, finish, append) and multi-member access", async () => {
    const db = handle.db;
    let mintedSeq = 0;
    const groupStore = createGroupStore(db, () => `minted-thread-${++mintedSeq}`);

    await db.$client.unsafe(
      `INSERT INTO channels (id, name, description, last_message_at) VALUES
         ('ch-group-1', '多人群聊', 'group chat', '2026-12-03T10:00:00Z')`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_memberships (channel_id, user_id) VALUES
         ('ch-group-1', 'user-alice'),
         ('ch-group-1', 'user-bob')`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_agents (channel_id, agent_id) VALUES
         ('ch-group-1', 'agent-alpha'),
         ('ch-group-1', 'agent-beta')`,
    );

    // Submit user message in group.
    await groupStore.submit({
      ownerUserId: "user-alice",
      channelId: "ch-group-1",
      messageId: "gm-u1",
      text: "大家看一下火星探测报告",
      agentIds: ["agent-alpha", "agent-beta"],
      depth: 0,
    });

    // Both Alice and Bob (as channel members) can find the group message; outsider cannot.
    const bobHits = await searchChannelMessages(db, bobActor, "火星探测");
    expect(bobHits).toHaveLength(1);
    expect(bobHits[0]?.channelId).toBe("ch-group-1");
    expect(bobHits[0]?.messageId).toBe("gm-u1");
    expect(bobHits[0]?.role).toBe("user");
    expect(bobHits[0]?.agentId).toBeNull();
    expect(bobHits[0]?.agentIds).toEqual(["agent-alpha", "agent-beta"]);
    expect(await searchChannelMessages(db, outsiderActor, "火星探测")).toEqual(
      [],
    );

    // start + progress + finish for bot reply.
    await groupStore.start(
      {
        ownerUserId: "user-alice",
        channelId: "ch-group-1",
        messageId: "gm-u1",
        text: "大家看一下火星探测报告",
        agentIds: ["agent-alpha"],
        depth: 0,
      },
      "agent-alpha",
      "group-thread-alpha",
    );
    await groupStore.progress("gm-u1:agent-alpha", "正在分析木星轨道");
    expect(
      (await searchChannelMessages(db, bobActor, "木星轨道")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["gm-u1:agent-alpha"]);

    await groupStore.finish(
      "gm-u1:agent-alpha",
      "最终结论：土星光环数据已更新",
      "completed",
    );
    // Old progress text is replaced, new finish text is indexed.
    expect(await searchChannelMessages(db, bobActor, "木星轨道")).toEqual([]);
    const finishHits = await searchChannelMessages(db, bobActor, "土星光环");
    expect(finishHits).toHaveLength(1);
    expect(finishHits[0]?.messageId).toBe("gm-u1:agent-alpha");
    expect(finishHits[0]?.role).toBe("assistant");
    expect(finishHits[0]?.agentId).toBe("agent-alpha");
    expect(finishHits[0]?.threadId).toBe("group-thread-alpha");

    // append() direct group message.
    const appended = await groupStore.append({
      id: "gm-append-1",
      channelId: "ch-group-1",
      ownerUserId: "user-bob",
      agentId: "agent-beta",
      threadId: "group-thread-beta",
      text: "补充一条水星观测记录",
      details: {},
    });
    expect(appended).toBe(true);
    const appendHits = await searchChannelMessages(db, aliceActor, "水星观测");
    expect(appendHits).toHaveLength(1);
    expect(appendHits[0]?.messageId).toBe("gm-append-1");
    expect(appendHits[0]?.agentId).toBe("agent-beta");
  });

  test("idempotent bounded-batch backfill populates channel_search_messages from existing data", async () => {
    const db = handle.db;
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM channel_search_messages");

    const first = await backfillChannelSearchMessages(db, { batchSize: 1 });
    expect(first.threadsProcessed).toBeGreaterThanOrEqual(1);
    expect(first.directMessagesUpserted).toBeGreaterThanOrEqual(1);
    expect(first.groupMessagesProcessed).toBeGreaterThanOrEqual(3);
    expect(first.groupMessagesUpserted).toBeGreaterThanOrEqual(3);

    // Search works again after backfill.
    expect(
      (await searchChannelMessages(db, aliceActor, "青铜器")).length,
    ).toBe(1);
    expect(
      (await searchChannelMessages(db, bobActor, "土星光环")).length,
    ).toBe(1);

    // Second pass is a pure no-op (0 upserts, 0 deletes).
    const second = await backfillChannelSearchMessages(db, { batchSize: 1 });
    expect(second.directMessagesUpserted).toBe(0);
    expect(second.directMessagesDeleted).toBe(0);
    expect(second.groupMessagesUpserted).toBe(0);
    expect(second.groupMessagesDeleted).toBe(0);
  });

  test("EXPLAIN ANALYZE uses GIN index on channel_search_messages for seeded multi-channel dataset", async () => {
    const db = handle.db;
    const channelCount = 25;
    const messagesPerChannel = 30;

    for (let c = 0; c < channelCount; c += 1) {
      const chId = `ch-bench-${String(c).padStart(3, "0")}`;
      const thId = `th-bench-${String(c).padStart(3, "0")}`;
      await db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at)
         VALUES ($1, $2, 'bench', now() - ($3 || ' minutes')::interval)`,
        [chId, `频道 ${c}`, String(c)],
      );
      await db.$client.unsafe(
        `INSERT INTO channel_memberships (channel_id, user_id) VALUES ($1, 'user-alice')`,
        [chId],
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id) VALUES ('user-alice', $1, $2)`,
        [chId, thId],
      );
      const msgs: Message[] = [];
      for (let m = 0; m < messagesPerChannel; m += 1) {
        const text =
          c === 5 && m === 18
            ? "这是一条包含独特关键词：极光观测站 的测试消息"
            : `普通日常讨论内容 频道${c} 第${m}轮 对话记录 abc${c}_${m}`;
        msgs.push({
          id: `bmsg-${c}-${m}`,
          role: m % 2 === 0 ? "user" : "assistant",
          content: text,
        });
      }
      await db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
         VALUES ($1, 'user-alice', 'agent-alpha', $2::text::jsonb)`,
        [thId, JSON.stringify(msgs)],
      );
      await syncDirectThreadSearchMessages(db.$client, {
        threadId: thId,
        ownerUserId: "user-alice",
        channelId: chId,
        agentId: "agent-alpha",
        messages: msgs,
      });
    }

    await db.$client.unsafe("ANALYZE channel_search_messages");
    await db.$client.unsafe("ANALYZE channel_memberships");
    await db.$client.unsafe("ANALYZE channels");

    const explainRows = await db.$client.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, FORMAT TEXT) ${CHANNEL_SEARCH_MESSAGES_SQL}`,
      [
        aliceActor.id,
        makePgArray(buildQueryGrams("极光观测站")),
        "%极光观测站%",
        75,
        DRAFT_AGENT_CHANNEL_DESCRIPTION,
      ],
    );
    const planText = explainRows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(planText).toContain("channel_search_messages_grams_gin_idx");
    expect(planText).toContain("Bitmap Index Scan");

    const hits = await searchChannelMessages(db, aliceActor, "极光观测站");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.channelId).toBe("ch-bench-005");
    expect(hits[0]?.messageId).toBe("bmsg-5-18");
  });

  test("appendUserMessageInTx idempotent replay preserves original message_ord", async () => {
    const db = handle.db;
    const store = new ConversationStore(db);

    await db.$client.unsafe(
      `INSERT INTO channels (id, name, description, last_message_at)
       VALUES ('ch-ord-1', '顺序频道', 'direct', now())`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_memberships (channel_id, user_id) VALUES ('ch-ord-1', 'user-alice')`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id)
       VALUES ('user-alice', 'ch-ord-1', 'th-ord-1')`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ('th-ord-1', 'user-alice', 'agent-alpha', '[]'::jsonb)`,
    );

    const m0: Message = { id: "ord-m0", role: "user", content: "第一条" };
    const m1: Message = { id: "ord-m1", role: "assistant", content: "第二条" };
    const m2: Message = { id: "ord-m2", role: "user", content: "第三条" };

    await store.appendUserMessageInTx(db.$client, "th-ord-1", m0);
    await db.$client.unsafe(
      `UPDATE chisabot_local_threads SET messages = $2::text::jsonb WHERE id = $1`,
      ["th-ord-1", JSON.stringify([m0, m1])],
    );
    await syncDirectThreadSearchMessages(db.$client, {
      threadId: "th-ord-1",
      messages: [m0, m1],
      cacheKey: db.$client,
    });
    await store.appendUserMessageInTx(db.$client, "th-ord-1", m2);

    // Replay m0 idempotently after m1 and m2 exist: m0 must stay at message_ord = 0, not 2!
    await store.appendUserMessageInTx(db.$client, "th-ord-1", m0);

    const ordRows = await db.$client.unsafe<
      { message_id: string; message_ord: number }[]
    >(
      `SELECT message_id, message_ord
       FROM channel_search_messages
       WHERE source_kind = 'direct' AND thread_id = 'th-ord-1'
       ORDER BY message_ord ASC`,
    );
    expect(ordRows.map((r) => [r.message_id, Number(r.message_ord)])).toEqual([
      ["ord-m0", 0],
      ["ord-m1", 1],
      ["ord-m2", 2],
    ]);
  });

  test("hasSearchIndexTables WeakMap cache avoids repeated to_regclass queries and syncGroupMessageSearchRow tolerates missing table", async () => {
    const isolated = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      await ensureAllRuntimeTables(isolated.db.$client);
      await isolated.db.$client.unsafe(
        `INSERT INTO users (id, email, name) VALUES ('u-cache', 'uc@example.com', 'UC')`,
      );
      await isolated.db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at)
         VALUES ('ch-cache', '缓存频道', 'direct', now())`,
      );
      await isolated.db.$client.unsafe(
        `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id)
         VALUES ('u-cache', 'ch-cache', 'th-cache')`,
      );
      await isolated.db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
         VALUES ('th-cache', 'u-cache', 'agent-alpha', '[]'::jsonb)`,
      );

      let regclassCount = 0;
      const rawClient = isolated.db.$client;
      // The production pool resolves methods via a callable proxy.
      const pooled = recoveringSql(() => rawClient);
      expect(await isChannelSearchBackfillComplete(pooled)).toBe(
        await isChannelSearchBackfillComplete(isolated.db),
      );
      const origUnsafe = rawClient.unsafe.bind(rawClient);
      const instrumentedClient = Object.assign(
        Object.create(Object.getPrototypeOf(rawClient)),
        rawClient,
        {
          unsafe: async (sqlText: string, params?: unknown[]) => {
            // The Bun PostgreSQL driver does not bind JS arrays as text[].
            expect(params?.some(Array.isArray) ?? false).toBe(false);
            if (sqlText.includes("to_regclass('public.channel_search_messages')")) {
              regclassCount += 1;
            }
            return origUnsafe(sqlText, params);
          },
        },
      );

      await upsertDirectSearchMessage(instrumentedClient, {
        threadId: "th-cache",
        message: { id: "cm-1", role: "user", content: "第一次查询表存在" },
      });
      await upsertDirectSearchMessage(instrumentedClient, {
        threadId: "th-cache",
        message: { id: "cm-2", role: "user", content: "第二次命中缓存" },
      });
      await syncDirectThreadSearchMessages(instrumentedClient, {
        threadId: "th-cache",
        messages: [{ id: "cm-1", role: "user", content: "第三次命中缓存" }],
      });
      expect(regclassCount).toBe(1);

      // Missing table guard in group store: dropping channel_search_messages must not fail or abort tx.
      await isolated.db.$client.unsafe("DROP TABLE channel_search_messages");
      const groupStore = createGroupStore(isolated.db, () => "t-missing-table");
      await groupStore.submit({
        ownerUserId: "u-cache",
        channelId: "ch-cache",
        messageId: "gm-notable-1",
        text: "无索引表仍正常写入群聊",
        agentIds: ["agent-alpha"],
        depth: 0,
      });
      await groupStore.start(
        {
          ownerUserId: "u-cache",
          channelId: "ch-cache",
          messageId: "gm-notable-1",
          text: "无索引表仍正常写入群聊",
          agentIds: ["agent-alpha"],
          depth: 0,
        },
        "agent-alpha",
        "gt-notable",
      );
      await groupStore.progress("gm-notable-1:agent-alpha", "处理中");
      await groupStore.finish("gm-notable-1:agent-alpha", "完成回复", "completed");
      expect(
        await groupStore.append({
          id: "gm-notable-2",
          channelId: "ch-cache",
          ownerUserId: "u-cache",
          agentId: "agent-alpha",
          threadId: "gt-notable",
          text: "追加消息",
          details: {},
        }),
      ).toBe(true);
    } finally {
      await isolated.close();
    }
  });

  test("pre-backfill fallback serves unindexed legacy messages until background backfill completes and switches to index-only", async () => {
    const isolated = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      await ensureAllRuntimeTables(isolated.db.$client);
      const db = isolated.db;
      const actor: AgentActor = { id: "u-legacy", role: "user" };

      await db.$client.unsafe(
        `INSERT INTO users (id, email, name) VALUES ('u-legacy', 'ul@example.com', 'Legacy')`,
      );
      await db.$client.unsafe(
        `INSERT INTO agents (id, name, type, configuration) VALUES ('agent-legacy', 'LegacyBot', 'built_in', '{}'::jsonb)`,
      );
      await db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at) VALUES
           ('ch-leg-direct', '旧私聊', 'direct', '2026-12-01T10:00:00Z'),
           ('ch-leg-group', '旧群聊', 'group', '2026-12-02T10:00:00Z')`,
      );
      await db.$client.unsafe(
        `INSERT INTO channel_memberships (channel_id, user_id) VALUES
           ('ch-leg-direct', 'u-legacy'),
           ('ch-leg-group', 'u-legacy')`,
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id)
         VALUES ('u-legacy', 'ch-leg-direct', 'th-leg-direct')`,
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
         VALUES ('th-leg-direct', 'u-legacy', 'agent-legacy', $1::text::jsonb)`,
        [
          JSON.stringify([
            {
              id: "leg-sys",
              role: "system",
              content: "system_hidden_legacy_token",
            },
            {
              id: "leg-u1",
              role: "user",
              content: "⟦chisabot:prefix_hidden⟧\n未回填的历史私聊：银河系漫游指南",
            },
          ]),
        ],
      );
      await db.$client.unsafe(
        `INSERT INTO group_messages (id, owner_user_id, channel_id, thread_id, agent_id, text, status)
         VALUES ('leg-gm1', 'u-legacy', 'ch-leg-group', 'th-leg-group', 'agent-legacy', '未回填的历史群聊：三体黑暗森林', 'completed')`,
      );

      // Before backfill: state is incomplete, fallback searches legacy tables safely.
      expect(await isChannelSearchBackfillComplete(db)).toBe(false);
      expect(
        await searchChannelMessages(db, actor, "system_hidden_legacy_token"),
      ).toEqual([]);
      const preDirect = await searchChannelMessages(db, actor, "银河系漫游");
      expect(preDirect).toHaveLength(1);
      expect(preDirect[0]?.messageId).toBe("leg-u1");

      const preGroup = await searchChannelMessages(db, actor, "黑暗森林");
      expect(preGroup).toHaveLength(1);
      expect(preGroup[0]?.messageId).toBe("leg-gm1");

      // Run background backfill runner and wait for completion.
      const runner = startChannelSearchBackfill(db, {
        batchSize: 1,
        yieldMs: 1,
      });
      await runner.done;
      expect(await isChannelSearchBackfillComplete(db)).toBe(true);

      // Observe SQL statements after backfill: search must NOT scan legacy jsonb_array_elements or group_messages.
      const queriesAfter: string[] = [];
      const origUnsafe = db.$client.unsafe.bind(db.$client);
      const spyDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
        $client: Object.assign(
          Object.create(Object.getPrototypeOf(db.$client)),
          db.$client,
          {
            unsafe: async (sqlText: string, params?: unknown[]) => {
              queriesAfter.push(sqlText);
              return origUnsafe(sqlText, params);
            },
          },
        ),
      }) as typeof db;

      const postDirect = await searchChannelMessages(spyDb, actor, "银河系漫游");
      const postGroup = await searchChannelMessages(spyDb, actor, "黑暗森林");
      expect(postDirect.map((h) => h.messageId)).toEqual(["leg-u1"]);
      expect(postGroup.map((h) => h.messageId)).toEqual(["leg-gm1"]);
      for (const sqlText of queriesAfter) {
        expect(sqlText).not.toContain("jsonb_array_elements");
        expect(sqlText).not.toContain("FROM group_messages");
      }
    } finally {
      await isolated.close();
    }
  });

  const createSqlSpyDb = (db: typeof handle.db) => {
    const queries: { sqlText: string; rowCount: number }[] = [];
    const origUnsafe = db.$client.unsafe.bind(db.$client);
    const origBegin = db.$client.begin.bind(db.$client);
    const wrapUnsafe =
      (fn: (sqlText: string, params?: unknown[]) => Promise<unknown>) =>
      async (sqlText: string, params?: unknown[]) => {
        const result = await fn(sqlText, params);
        queries.push({
          sqlText,
          rowCount: Array.isArray(result) ? result.length : 0,
        });
        return result;
      };
    const spyDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      $client: Object.assign(
        Object.create(Object.getPrototypeOf(db.$client)),
        db.$client,
        {
          unsafe: wrapUnsafe(origUnsafe),
          begin: async <R>(
            fn: (tx: {
              unsafe<T = unknown>(
                sqlText: string,
                params?: unknown[],
              ): Promise<T>;
            }) => Promise<R>,
          ) =>
            origBegin(async (tx) => {
              const origTxUnsafe = tx.unsafe.bind(tx);
              const spyTx = Object.assign(
                Object.create(Object.getPrototypeOf(tx)),
                tx,
                { unsafe: wrapUnsafe(origTxUnsafe) },
              );
              return fn(spyTx);
            }),
        },
      ),
    }) as typeof db;
    return { spyDb, queries };
  };

  test("snapshot with { syncSearchIndex: false } updates thread without querying channel_search_messages; default snapshot and closeInterruptedRun sync replies", async () => {
    const db = handle.db;
    const { spyDb, queries } = createSqlSpyDb(db);
    const store = new ConversationStore(spyDb);

    await db.$client.unsafe(
      `INSERT INTO channels (id, name, description, last_message_at) VALUES
         ('ch-ckpt-1', '流式检查点频道', 'direct', '2026-12-03T10:00:00Z'),
         ('ch-ckpt-crash', '崩溃恢复频道', 'direct', '2026-12-03T10:01:00Z')`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_memberships (channel_id, user_id) VALUES
         ('ch-ckpt-1', 'user-alice'),
         ('ch-ckpt-crash', 'user-alice')`,
    );
    await db.$client.unsafe(
      `INSERT INTO channel_agents (channel_id, agent_id) VALUES
         ('ch-ckpt-1', 'agent-alpha'),
         ('ch-ckpt-crash', 'agent-alpha')`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id) VALUES
         ('user-alice', 'ch-ckpt-1', 'thread-ckpt-1'),
         ('user-alice', 'ch-ckpt-crash', 'thread-ckpt-crash')`,
    );
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, run_id, lock_expires_at) VALUES
         ('thread-ckpt-1', 'user-alice', 'agent-alpha', 'run-ckpt-1', now() + interval '5 minutes'),
         ('thread-ckpt-crash', 'user-alice', 'agent-alpha', 'run-crash-1', now() + interval '5 minutes')`,
    );

    const userMsg: Message = {
      id: "msg-ckpt-u1",
      role: "user",
      content: "请分析检查点同步策略：白矮星光谱",
    };
    const partialAssistantMsg: Message = {
      id: "msg-ckpt-a1",
      role: "assistant",
      content: "正在流式输出草稿：脉冲星中继站",
    };
    const finalAssistantMsg: Message = {
      id: "msg-ckpt-a1",
      role: "assistant",
      content: "完整最终答复：超新星遗迹目录",
    };

    // Turn start uses default syncSearchIndex: true, so user message is immediately searchable.
    await store.snapshot("thread-ckpt-1", "run-ckpt-1", [userMsg], {}, 1n);
    expect(
      (await searchChannelMessages(db, aliceActor, "白矮星光谱")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["msg-ckpt-u1"]);

    // Intermediate streaming checkpoint skips search index queries and writes.
    queries.length = 0;
    await store.snapshot(
      "thread-ckpt-1",
      "run-ckpt-1",
      [userMsg, partialAssistantMsg],
      { checkpointStep: 1 },
      2n,
      { syncSearchIndex: false },
    );

    const checkpointSearchQueries = queries.filter((q) =>
      q.sqlText.includes("channel_search_messages"),
    );
    expect(checkpointSearchQueries).toEqual([]);

    // Thread row itself must still be updated with the latest messages, state, and snapshot_sequence.
    const threadRows = await db.$client.unsafe<
      {
        messages: Message[];
        state: Record<string, unknown>;
        snapshot_sequence: string;
      }[]
    >(
      `SELECT messages, state, snapshot_sequence::text AS snapshot_sequence
       FROM chisabot_local_threads
       WHERE id = 'thread-ckpt-1'`,
    );
    expect(threadRows).toHaveLength(1);
    expect(threadRows[0]?.snapshot_sequence).toBe("2");
    expect(threadRows[0]?.state).toEqual({ checkpointStep: 1 });
    expect(threadRows[0]?.messages.map((m) => m.id)).toEqual([
      "msg-ckpt-u1",
      "msg-ckpt-a1",
    ]);

    // Partial streaming reply is not indexed yet, while user message remains searchable.
    expect(await searchChannelMessages(db, aliceActor, "脉冲星中继站")).toEqual(
      [],
    );
    expect(
      (await searchChannelMessages(db, aliceActor, "白矮星光谱")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["msg-ckpt-u1"]);

    // Finalize (default syncSearchIndex: true) indexes the completed reply.
    await store.snapshot(
      "thread-ckpt-1",
      "run-ckpt-1",
      [userMsg, finalAssistantMsg],
      { checkpointStep: 2 },
      3n,
    );
    expect(await searchChannelMessages(db, aliceActor, "脉冲星中继站")).toEqual(
      [],
    );
    expect(
      (await searchChannelMessages(db, aliceActor, "超新星遗迹目录")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["msg-ckpt-a1"]);

    // Crash recovery: checkpoint skips search sync, server crashes before finalize,
    // and closeInterruptedRun replays trailing events and syncs the recovered reply.
    const crashUserMsg: Message = {
      id: "msg-crash-u1",
      role: "user",
      content: "崩溃测试提问：暗物质晕模型",
    };
    await store.snapshot(
      "thread-ckpt-crash",
      "run-crash-1",
      [crashUserMsg],
      {},
      0n,
    );
    await store.append("thread-ckpt-crash", "run-crash-1", {
      type: EventType.RUN_STARTED,
      threadId: "thread-ckpt-crash",
      runId: "run-crash-1",
    });
    await store.append("thread-ckpt-crash", "run-crash-1", {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "msg-crash-a1",
      role: "assistant",
    });
    const contentSeq = await store.append("thread-ckpt-crash", "run-crash-1", {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "msg-crash-a1",
      delta: "中断前已生成片段：星云观测站",
    });
    await store.snapshot(
      "thread-ckpt-crash",
      "run-crash-1",
      [
        crashUserMsg,
        {
          id: "msg-crash-a1",
          role: "assistant",
          content: "中断前已生成片段：星云观测站",
        },
      ],
      {},
      contentSeq,
      { syncSearchIndex: false },
    );
    expect(await searchChannelMessages(db, aliceActor, "星云观测站")).toEqual(
      [],
    );

    // Simulate process crash releasing the run lock before finalize ran.
    await db.$client.unsafe(
      `UPDATE chisabot_local_threads
       SET run_id = NULL, lock_expires_at = NULL
       WHERE id = 'thread-ckpt-crash'`,
    );
    const recovered = await closeInterruptedRun(
      db,
      "thread-ckpt-crash",
      "run-crash-1",
    );
    expect(recovered).toBe(true);
    expect(
      (await searchChannelMessages(db, aliceActor, "星云观测站")).map(
        (h) => h.messageId,
      ),
    ).toEqual(["msg-crash-a1"]);
  });

  test(
    "PGlite benchmark: 20 streaming checkpoints on a 200-message thread skip all channel_search_messages reads",
    async () => {
      const db = handle.db;
      const { spyDb, queries } = createSqlSpyDb(db);
      const store = new ConversationStore(spyDb);

      await db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at)
         VALUES ('ch-bench-200', '基准测试频道', 'direct', '2026-12-04T10:00:00Z')`,
      );
      await db.$client.unsafe(
        `INSERT INTO channel_memberships (channel_id, user_id)
         VALUES ('ch-bench-200', 'user-alice')`,
      );
      await db.$client.unsafe(
        `INSERT INTO channel_agents (channel_id, agent_id)
         VALUES ('ch-bench-200', 'agent-alpha')`,
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id)
         VALUES ('user-alice', 'ch-bench-200', 'thread-bench-200')`,
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, run_id, lock_expires_at)
         VALUES ('thread-bench-200', 'user-alice', 'agent-alpha', 'run-bench-200', now() + interval '5 minutes')`,
      );

      const history: Message[] = Array.from({ length: 200 }, (_, i) => ({
        id: `bench-msg-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `历史消息 #${i}：用于模拟长对话线程的检索索引负载，包含多段中文与 DeploymentPipeline_${i} 日志详情。`,
      }));

      // Seed initial 200 historical messages into chisabot_local_threads and channel_search_messages.
      await store.snapshot("thread-bench-200", "run-bench-200", history, {}, 1n);

      const checkpointCount = 20;

      // Baseline: syncSearchIndex enabled on every streaming checkpoint.
      queries.length = 0;
      const baselineStart = performance.now();
      for (let i = 0; i < checkpointCount; i += 1) {
        const streamingMessages: Message[] = [
          ...history,
          {
            id: "bench-stream-a1",
            role: "assistant",
            content: `${"流式回复片段 ".repeat(i + 1)}token_${i}`,
          },
        ];
        await store.snapshot(
          "thread-bench-200",
          "run-bench-200",
          streamingMessages,
          { step: i },
          BigInt(i + 2),
          { syncSearchIndex: true },
        );
      }
      const baselineMs = performance.now() - baselineStart;
      const baselineSearchQueries = queries.filter((q) =>
        q.sqlText.includes("channel_search_messages"),
      );
      const baselineReadRows = queries
        .filter((q) => q.sqlText.includes("FROM channel_search_messages"))
        .reduce((sum, q) => sum + q.rowCount, 0);

      // Post-fix: syncSearchIndex: false on every streaming checkpoint.
      queries.length = 0;
      const postFixStart = performance.now();
      for (let i = 0; i < checkpointCount; i += 1) {
        const streamingMessages: Message[] = [
          ...history,
          {
            id: "bench-stream-a1",
            role: "assistant",
            content: `${"流式回复片段 ".repeat(i + 1)}postfix_token_${i}`,
          },
        ];
        await store.snapshot(
          "thread-bench-200",
          "run-bench-200",
          streamingMessages,
          { step: i + checkpointCount },
          BigInt(i + 2 + checkpointCount),
          { syncSearchIndex: false },
        );
      }
      const postFixMs = performance.now() - postFixStart;
      const postFixSearchQueries = queries.filter((q) =>
        q.sqlText.includes("channel_search_messages"),
      );
      const postFixReadRows = queries
        .filter((q) => q.sqlText.includes("FROM channel_search_messages"))
        .reduce((sum, q) => sum + q.rowCount, 0);

      console.info(
        JSON.stringify({
          type: "checkpoint-search-sync-benchmark",
          historyMessages: history.length,
          checkpoints: checkpointCount,
          baselineMs: Number(baselineMs.toFixed(2)),
          postFixMs: Number(postFixMs.toFixed(2)),
          speedup: Number((baselineMs / Math.max(postFixMs, 0.01)).toFixed(2)),
          baselineSearchQueries: baselineSearchQueries.length,
          baselineReadRows,
          postFixSearchQueries: postFixSearchQueries.length,
          postFixReadRows,
        }),
      );

      // Wall-clock timing is only logged above: it swings with parallel test load, so
      // the behavior is asserted on query/row counts instead of a millisecond race.
      expect(baselineSearchQueries.length).toBeGreaterThan(0);
      expect(baselineReadRows).toBeGreaterThanOrEqual(
        checkpointCount * history.length,
      );
      expect(postFixSearchQueries).toEqual([]);
      expect(postFixReadRows).toBe(0);
    },
    30_000,
  );

  test("recoveringSql proxy exposes has-trap parity and syncDirectThreadSearchMessages succeeds inside begin(tx)", async () => {
    const isolated = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      await ensureAllRuntimeTables(isolated.db.$client);
      await isolated.db.$client.unsafe(
        `INSERT INTO users (id, email, name)
         VALUES ('u-proxy', 'proxy@local', 'Proxy User')`,
      );
      await isolated.db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at)
         VALUES ('ch-proxy', '代理频道', 'direct', now())`,
      );
      await isolated.db.$client.unsafe(
        `INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id)
         VALUES ('u-proxy', 'ch-proxy', 'th-proxy')`,
      );
      await isolated.db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
         VALUES ('th-proxy', 'u-proxy', 'agent-alpha', '[]'::jsonb)`,
      );

      const rawClient = isolated.db.$client;
      const pooled = recoveringSql(() => rawClient);

      // Top-level recoveringSql proxy must keep `in` consistent with property access.
      expect("unsafe" in pooled).toBe(true);
      expect("begin" in pooled).toBe(true);
      expect("options" in pooled).toBe(true);
      expect("then" in pooled).toBe(false);
      expect("$client" in pooled).toBe(false);
      expect("insert" in pooled).toBe(false);

      // Real production path: LocalConversationStore.snapshot runs inside `client.begin((tx) => ...)`.
      const txResult = await pooled.begin(async (tx) => {
        expect("unsafe" in tx).toBe(true);
        expect(typeof tx.unsafe).toBe("function");
        expect("then" in tx).toBe(false);
        expect("insert" in tx).toBe(false);
        return syncDirectThreadSearchMessages(tx, {
          threadId: "th-proxy",
          ownerUserId: "u-proxy",
          agentId: "agent-alpha",
          messages: [
            {
              id: "m-proxy-1",
              role: "user",
              content: "切换模型后依然能正常保存并索引",
            },
          ],
          cacheKey: pooled,
        });
      });
      expect(txResult).toEqual({ upserted: 1, deleted: 0 });

      // Even a callable proxy without a `has` trap must still take the raw SQL path.
      const getOnlyProxy = new Proxy((..._args: unknown[]) => {}, {
        get(_target, key) {
          if (key === "unsafe") {
            return rawClient.unsafe.bind(rawClient);
          }
          return undefined;
        },
      }) as unknown as typeof rawClient;
      expect("unsafe" in getOnlyProxy).toBe(false);
      expect(typeof getOnlyProxy.unsafe).toBe("function");

      const proxyResult = await syncDirectThreadSearchMessages(getOnlyProxy, {
        threadId: "th-proxy",
        ownerUserId: "u-proxy",
        agentId: "agent-alpha",
        messages: [
          {
            id: "m-proxy-1",
            role: "user",
            content: "切换模型后依然能正常保存并索引",
          },
          {
            id: "m-proxy-2",
            role: "assistant",
            content: "已收到并写入搜索索引",
          },
        ],
        cacheKey: rawClient,
      });
      expect(proxyResult).toEqual({ upserted: 1, deleted: 0 });

      const indexed = (await rawClient.unsafe(
        `SELECT message_id, body_text FROM channel_search_messages
         WHERE source_kind = 'direct' AND thread_id = 'th-proxy'
         ORDER BY message_ord ASC`,
      )) as { message_id: string; body_text: string }[];
      expect(indexed.map((r) => r.message_id)).toEqual([
        "m-proxy-1",
        "m-proxy-2",
      ]);
    } finally {
      await isolated.close();
    }
  });
});

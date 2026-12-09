import { afterEach, describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createPgliteDatabase, type Database } from "../src/db/client";
import {
  assembleMemoryContext,
  createMemoryNotes,
  dayIn,
} from "../src/memory-notes/service";

type RecordedQuery = {
  sql: string;
  params: unknown[];
  rowCount: number;
};

async function createInstrumentedDb() {
  const handle = await createPgliteDatabase("pglite://memory");
  const queries: RecordedQuery[] = [];
  const rawSql = handle.db.$client;

  const wrapUnsafe = (
    target: {
      unsafe: (sqlText: string, params?: unknown[]) => Promise<unknown>;
    },
  ) => {
    const orig = target.unsafe.bind(target);
    return async (sqlText: string, params?: unknown[]) => {
      const result = await orig(sqlText, params);
      const rowCount = Array.isArray(result) ? result.length : 0;
      queries.push({
        sql: sqlText.replace(/\s+/g, " ").trim(),
        params: params ?? [],
        rowCount,
      });
      return result;
    };
  };

  const proxyClient = Object.assign(
    Object.create(Object.getPrototypeOf(rawSql)),
    rawSql,
    {
      unsafe: wrapUnsafe(rawSql),
      begin: async <T>(
        fn: (tx: {
          unsafe: (sqlText: string, params?: unknown[]) => Promise<unknown>;
        }) => Promise<T>,
      ): Promise<T> =>
        rawSql.begin(async (tx) => {
          const wrappedTx = {
            unsafe: wrapUnsafe(tx),
          };
          return await fn(wrappedTx);
        }),
    },
  );

  const db = Object.assign(
    Object.create(Object.getPrototypeOf(handle.db)),
    handle.db,
    { $client: proxyClient },
  ) as Database;

  // Create agent_profiles table to verify single-bot point lookup vs global deleted scan
  await rawSql.unsafe(`
    CREATE TABLE IF NOT EXISTS agent_profiles (
      agent_id text PRIMARY KEY,
      deleted_at timestamptz
    );
  `);

  return {
    db,
    rawSql,
    queries,
    clearQueries: () => {
      queries.length = 0;
    },
    close: handle.close,
  };
}

function noteFetchQueries(queries: readonly RecordedQuery[]) {
  return queries.filter(
    (q) =>
      /SELECT\s+\*\s+FROM\s+chisabot_memory_notes/i.test(q.sql) ||
      (/FROM\s+chisabot_memory_notes/i.test(q.sql) &&
        !/count\(\*\)/i.test(q.sql) &&
        !/CREATE TABLE/i.test(q.sql)),
  );
}

function deletedProfileScanQueries(queries: readonly RecordedQuery[]) {
  return queries.filter((q) =>
    /SELECT\s+agent_id\s+FROM\s+agent_profiles\s+WHERE\s+deleted_at\s+IS\s+NOT\s+NULL/i.test(
      q.sql,
    ),
  );
}

describe("memory-notes watermark-validated LRU cache & /dream/last", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  test("benchmark & regression: 3,000 owned + 200 shared notes transfer 0 note rows on cache hit, 0 global agent_profiles scans, and drop latency", async () => {
    const env = await createInstrumentedDb();
    closers.push(env.close);
    const notes = createMemoryNotes(env.db, { timeZone: "Asia/Shanghai" });
    await notes.ensure();

    // Seed deleted & active agent profiles
    await env.rawSql.unsafe(
      `INSERT INTO agent_profiles (agent_id, deleted_at)
       VALUES ('bot_active', NULL), ('bot_deleted_1', now()), ('bot_deleted_2', now())`,
    );

    // Bulk insert 3,000 owned notes and 200 shared notes via raw SQL
    await env.rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, created_at, updated_at)
      SELECT
        'mem_' || lpad(to_hex(i), 16, '0'),
        'user_bench',
        (ARRAY['profile', 'preference', 'person', 'place', 'project', 'note', 'daily'])[1 + (i % 7)],
        CASE WHEN (i % 7) = 6 THEN '2026-12-09' ELSE 'subject_' || i END,
        'Benchmark memory note content number ' || i || ' with Coffee Latte and 杭州西湖 details ' || repeat('x', 80),
        'context_' || (i % 10),
        CASE WHEN (i % 5) = 0 THEN 'bot_active' ELSE NULL END,
        false,
        CASE WHEN (i % 10) = 0 THEN 'bot_private' ELSE 'private' END,
        now() - (i || ' seconds')::interval,
        now() - (i || ' seconds')::interval
      FROM generate_series(1, 3000) AS i;
    `);
    await env.rawSql.unsafe(`
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, created_at, updated_at)
      SELECT
        'mem_sh' || lpad(to_hex(i), 14, '0'),
        'user_admin',
        'note',
        'shared_kb_' || i,
        'Shared knowledge base entry ' || i || ' about Kubernetes cluster operations ' || repeat('y', 80),
        '公共知识库',
        NULL,
        true,
        CASE WHEN (i % 2) = 0 THEN 'public' ELSE 'team' END,
        now() - (i || ' seconds')::interval,
        now() - (i || ' seconds')::interval
      FROM generate_series(1, 200) AS i;
    `);

    // Cold call (populates snapshot cache)
    env.clearQueries();
    const coldStart = performance.now();
    const coldOutput = await notes.context("user_bench", "bot_active", {
      question: "Coffee Latte",
    });
    const coldMs = performance.now() - coldStart;
    const coldQueries = [...env.queries];

    expect(coldOutput).toContain("# 长期记忆");
    expect(coldOutput).toContain("## 相关记忆召回（按相关性排序）");
    expect(deletedProfileScanQueries(coldQueries)).toHaveLength(0);
    expect(noteFetchQueries(coldQueries).length).toBeGreaterThan(0);

    // Warm repeat calls (must transfer zero note rows & run zero global deleted-profile scans)
    const warmIterations = 5;
    let warmTotalMs = 0;
    for (let i = 0; i < warmIterations; i++) {
      env.clearQueries();
      const warmStart = performance.now();
      const warmOutput = await notes.context("user_bench", "bot_active", {
        question: i % 2 === 0 ? "Coffee Latte" : "Kubernetes cluster",
      });
      warmTotalMs += performance.now() - warmStart;

      if (i % 2 === 0) {
        expect(warmOutput).toBe(coldOutput);
      } else {
        expect(warmOutput).toContain("Kubernetes cluster");
      }

      expect(deletedProfileScanQueries(env.queries)).toHaveLength(0);
      const fetchedNoteQueries = noteFetchQueries(env.queries);
      expect(fetchedNoteQueries).toHaveLength(0);
      const transferredNoteRows = fetchedNoteQueries.reduce(
        (sum, q) => sum + q.rowCount,
        0,
      );
      expect(transferredNoteRows).toBe(0);
    }

    const avgWarmMs = warmTotalMs / warmIterations;
    expect(avgWarmMs).toBeLessThan(coldMs);
  }, 30_000);

  test("parity: cached vs uncached context() produces bit-for-bit identical output across all visibilities, group chat, deleted bot, and query types", async () => {
    const env = await createInstrumentedDb();
    closers.push(env.close);
    const tz = "Asia/Shanghai";
    const notes = createMemoryNotes(env.db, { timeZone: tz });
    await notes.ensure();

    await env.rawSql.unsafe(
      `INSERT INTO agent_profiles (agent_id, deleted_at)
       VALUES ('bot_a', NULL), ('bot_b', NULL), ('bot_dead', now())`,
    );

    const today = dayIn(tz);
    const yesterday = dayIn(tz, new Date(Date.now() - 86_400_000));

    // Seed notes across private, bot_private (bot_a, bot_b, bot_dead), team, public, legacy shared=true
    await env.rawSql.unsafe(
      `INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
       VALUES
         ('mem_aaaa0001', 'u1', 'profile', '称呼', '叫我小智，住上海浦东', NULL, NULL, false, 'private'),
         ('mem_aaaa0002', 'u1', 'preference', NULL, '喜欢喝无糖冰美式 Espresso', '工作日上午', 'bot_a', false, 'private'),
         ('mem_aaaa0003', 'u1', 'note', '机密暗号', '仅 bot_a 可见的私有暗号 alpha-secret', NULL, 'bot_a', false, 'bot_private'),
         ('mem_aaaa0004', 'u1', 'note', '其他机器人机密', '仅 bot_b 可见的私有暗号 beta-secret', NULL, 'bot_b', false, 'bot_private'),
         ('mem_aaaa0005', 'u1', 'note', '已删机器人机密', 'bot_dead 的私有暗号 dead-secret', NULL, 'bot_dead', false, 'bot_private'),
         ('mem_aaaa0006', 'u1', 'daily', $1, '今天完成了记忆缓存重构', NULL, 'bot_a', false, 'private'),
         ('mem_aaaa0007', 'u1', 'daily', $2, '昨天测试了 PostgreSQL 索引', NULL, 'bot_a', false, 'private'),
         ('mem_aaaa0008', 'u1', 'daily', '2025-01-01', '很久以前的老日志不应进前缀', NULL, 'bot_a', false, 'private'),
         ('mem_aaaa0009', 'u1', 'project', '团队规范', '后端接口统一使用 Hono 与 Zod 校验', '团队研发', NULL, true, 'team'),
         ('mem_aaaa0010', 'u2', 'note', '公共手册', 'ChisaBot deploy guide for Docker Compose', '公共知识库', NULL, true, 'public'),
         ('mem_aaaa0011', 'u2', 'note', '历史共享', 'Legacy shared=true compatibility note 兼容测试', NULL, NULL, true, 'private'),
         ('mem_aaaa0012', 'u2', 'note', '他人私密', 'u2 的私密笔记绝不可泄漏', NULL, NULL, false, 'private')`,
      [today, yesterday],
    );

    // Fetch all rows raw for uncached reference via assembleMemoryContext
    const allRows = await env.rawSql.unsafe<
      Array<{
        id: string;
        owner_user_id: string;
        kind:
          | "profile"
          | "preference"
          | "person"
          | "place"
          | "project"
          | "note"
          | "daily";
        subject: string | null;
        content: string;
        context: string | null;
        agent_id: string | null;
        visibility: "private" | "bot_private" | "team" | "public";
        shared: boolean;
        created_at: Date | string;
        updated_at: Date | string;
      }>
    >("SELECT * FROM chisabot_memory_notes ORDER BY updated_at DESC");

    const deletedSet = new Set(["bot_dead"]);
    const cases: Array<{
      label: string;
      agentId: string;
      isGroupChat: boolean;
      question?: string;
    }> = [
      { label: "private empty query", agentId: "bot_a", isGroupChat: false },
      {
        label: "private CJK query",
        agentId: "bot_a",
        isGroupChat: false,
        question: "无糖冰美式",
      },
      {
        label: "private Latin query",
        agentId: "bot_a",
        isGroupChat: false,
        question: "Docker Compose",
      },
      {
        label: "private bot_private isolation bot_a",
        agentId: "bot_a",
        isGroupChat: false,
        question: "alpha-secret beta-secret",
      },
      {
        label: "private bot_private isolation bot_b",
        agentId: "bot_b",
        isGroupChat: false,
        question: "alpha-secret beta-secret",
      },
      {
        label: "group chat empty query",
        agentId: "bot_a",
        isGroupChat: true,
      },
      {
        label: "group chat CJK & legacy shared",
        agentId: "bot_a",
        isGroupChat: true,
        question: "兼容测试 团队规范",
      },
      {
        label: "group chat hides private & bot_private",
        agentId: "bot_a",
        isGroupChat: true,
        question: "小智 alpha-secret",
      },
      {
        label: "deleted bot returns empty",
        agentId: "bot_dead",
        isGroupChat: false,
        question: "dead-secret",
      },
    ];

    for (const c of cases) {
      const expected = deletedSet.has(c.agentId)
        ? ""
        : assembleMemoryContext(
            allRows,
            {
              userId: "u1",
              agentId: c.agentId,
              isGroupChat: c.isGroupChat,
              deletedBotIds: deletedSet,
              isAdmin: false,
            },
            {
              today,
              yesterday,
              timeZone: tz,
              question: c.question,
            },
          );

      // First call (cold)
      const first = await notes.context("u1", c.agentId, {
        isGroupChat: c.isGroupChat,
        question: c.question,
      });
      // Second call (warm cache hit)
      const second = await notes.context("u1", c.agentId, {
        isGroupChat: c.isGroupChat,
        question: c.question,
      });

      expect(first, `${c.label} cold`).toBe(expected);
      expect(second, `${c.label} warm`).toBe(expected);
    }

    // Verify SQL pushdown in group chat: owned private/bot_private rows are never transferred from DB
    const freshNotes = createMemoryNotes(env.db, { timeZone: tz });
    env.clearQueries();
    const groupOut = await freshNotes.context("u1", "bot_a", {
      isGroupChat: true,
    });
    expect(groupOut).not.toContain("叫我小智");
    expect(groupOut).not.toContain("alpha-secret");
    expect(groupOut).toContain("团队规范");
    expect(groupOut).toContain("公共手册");
    expect(groupOut).toContain("历史共享");
    const groupSelects = noteFetchQueries(env.queries);
    expect(groupSelects.some((q) => /visibility IN \('team', 'public'\)/i.test(q.sql))).toBe(true);
    // Owned private/bot_private rows were NOT transferred (only 1 owned shared row + 2 other shared rows = 3)
    const groupRowsTransferred = groupSelects.reduce((s, q) => s + q.rowCount, 0);
    expect(groupRowsTransferred).toBe(3);
  });

  test("consistency: raw SQL writes refresh cache via watermark mismatch and local writes evict immediately", async () => {
    const env = await createInstrumentedDb();
    closers.push(env.close);
    const notes = createMemoryNotes(env.db, { timeZone: "Asia/Shanghai" });
    await notes.ensure();

    const created = await notes.create(
      "u1",
      {
        kind: "note",
        subject: "初始",
        content: "initial-note-v1",
        visibility: "bot_private",
      },
      "bot_1",
    );

    // Populate cache
    const ctx1 = await notes.context("u1", "bot_1", {
      question: "initial-note-v1",
    });
    expect(ctx1).toContain("initial-note-v1");

    // 1) Simulate external raw SQL INSERT (like personal-sources/service.ts:L1767)
    const today = dayIn("Asia/Shanghai");
    await env.rawSql.unsafe(
      `INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context)
       VALUES ('mem_ext00000001', 'u1', 'daily', $1, '- [Webhook] external-webhook-event', 'webhook_trigger')`,
      [today],
    );
    const ctx2 = await notes.context("u1", "bot_1", {
      question: "external-webhook-event",
    });
    expect(ctx2).toContain("external-webhook-event");

    // 2) Simulate external raw SQL UPDATE (like personal-sources/service.ts:L1756)
    await env.rawSql.unsafe(
      `UPDATE chisabot_memory_notes SET content = 'external-webhook-updated', updated_at = now() + interval '1 second'
       WHERE id = 'mem_ext00000001'`,
    );
    const ctx3 = await notes.context("u1", "bot_1", {
      question: "external-webhook-updated",
    });
    expect(ctx3).toContain("external-webhook-updated");

    // 3) Simulate external raw SQL DELETE (like agents/purge.ts:L326)
    await env.rawSql.unsafe(
      `DELETE FROM chisabot_memory_notes WHERE agent_id = 'bot_1' AND visibility = 'bot_private'`,
    );
    const ctx4 = await notes.context("u1", "bot_1", {
      question: "initial-note-v1",
    });
    expect(ctx4).not.toContain("initial-note-v1");
    expect(created.note.id).toBeTruthy();

    // 4) Local write eviction: create -> update -> remove
    const c2 = await notes.create(
      "u1",
      { kind: "note", subject: "本地写入", content: "local-v1" },
      "bot_1",
    );
    expect(await notes.context("u1", "bot_1", { question: "local-v1" })).toContain(
      "local-v1",
    );
    await notes.update("u1", c2.note.id, { content: "local-v2" }, { agentId: "bot_1" });
    expect(await notes.context("u1", "bot_1", { question: "local-v2" })).toContain(
      "local-v2",
    );
    await notes.remove("u1", [c2.note.id], { agentId: "bot_1" });
    expect(await notes.context("u1", "bot_1", { question: "local-v2" })).not.toContain(
      "local-v2",
    );
  });

  test("route: GET /dream/last returns latest MemoryTidyLast using only lastTidy without querying chisabot_memory_notes", async () => {
    const env = await createInstrumentedDb();
    closers.push(env.close);
    const notes = createMemoryNotes(env.db, { timeZone: "Asia/Shanghai" });
    await notes.ensure();

    // Create two duplicate notes that dream() can merge
    await notes.create(
      "u_dream",
      { kind: "note", subject: "购物清单", content: "买牛奶" },
      null,
    );
    await env.rawSql.unsafe(
      `INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
       VALUES ('mem_dup00000002', 'u_dream', 'note', '购物清单', '买鸡蛋', NULL, NULL, false, 'private')`,
    );

    const fakeAuth: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", {
        id: "u_dream",
        email: "u@example.com",
        name: "User",
        role: "user",
      } as unknown as AppVariables["actor"]);
      await next();
    };
    const app = notes.routes(fakeAuth);

    // Before any tidy, /dream/last returns { last: null } and does not touch chisabot_memory_notes
    env.clearQueries();
    const resBefore = await app.request("/dream/last");
    expect(resBefore.status).toBe(200);
    expect(await resBefore.json()).toEqual({ last: null });
    expect(
      env.queries.filter((q) => /chisabot_memory_notes/i.test(q.sql)),
    ).toHaveLength(0);
    expect(
      env.queries.filter((q) => /chisabot_memory_tidy_backups/i.test(q.sql)),
    ).toHaveLength(1);

    // Run preview + apply via backward-compatible GET /dream & POST /dream
    const previewRes = await app.request("/dream");
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      preview: { token: string; mergedCount: number };
      last: unknown;
    };
    expect(previewBody.preview.mergedCount).toBe(1);
    expect(previewBody.last).toBeNull();

    const applyRes = await app.request("/dream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: previewBody.preview.token }),
    });
    expect(applyRes.status).toBe(200);
    const applyBody = (await applyRes.json()) as { batchId: string };
    expect(applyBody.batchId).toMatch(/^tidy_/);

    // Now GET /dream/last returns the latest MemoryTidyLast WITHOUT querying chisabot_memory_notes
    env.clearQueries();
    const resAfter = await app.request("/dream/last");
    expect(resAfter.status).toBe(200);
    const afterBody = (await resAfter.json()) as {
      last: {
        batchId: string;
        createdAt: string;
        mergedCount: number;
        deduplicatedCount: number;
      } | null;
    };
    expect(afterBody.last?.batchId).toBe(applyBody.batchId);
    expect(afterBody.last?.mergedCount).toBe(1);
    expect(
      env.queries.filter((q) => /chisabot_memory_notes/i.test(q.sql)),
    ).toHaveLength(0);
    expect(
      env.queries.filter((q) => /chisabot_memory_tidy_backups/i.test(q.sql)),
    ).toHaveLength(1);
  });

  test("LRU bound: exceeding 64 distinct owner snapshots evicts the oldest entry", async () => {
    const env = await createInstrumentedDb();
    closers.push(env.close);
    const notes = createMemoryNotes(env.db, { timeZone: "Asia/Shanghai" });
    await notes.ensure();

    // Populate 65 distinct owners (0..64) so owner_0 is evicted once owner_64 is inserted
    for (let i = 0; i <= 64; i++) {
      await notes.context(`lru_owner_${i}`, "bot_lru");
    }

    // owner_64 should be a cache hit (0 note SELECTs)
    env.clearQueries();
    await notes.context("lru_owner_64", "bot_lru");
    expect(noteFetchQueries(env.queries)).toHaveLength(0);

    // owner_0 was evicted by the 64-entry LRU cap, so it must re-fetch from DB
    env.clearQueries();
    await notes.context("lru_owner_0", "bot_lru");
    expect(noteFetchQueries(env.queries).length).toBeGreaterThan(0);
  });

  test("context recalls legacy rows with NULL visibility via IS DISTINCT FROM 'bot_private'", async () => {
    const env = await createInstrumentedDb();
    closers.push(env.close);
    const notes = createMemoryNotes(env.db, { timeZone: "Asia/Shanghai" });
    await notes.ensure();

    await env.rawSql.unsafe(`
      ALTER TABLE chisabot_memory_notes ALTER COLUMN visibility DROP NOT NULL;
      INSERT INTO chisabot_memory_notes (id, owner_user_id, kind, subject, content, agent_id, shared, visibility)
      VALUES
        ('mem_nullvis0001', 'u_null', 'note', '历史私密', 'legacy-null-visibility-note', 'bot_writer', false, NULL),
        ('mem_botpriv0002', 'u_null', 'note', '专属屏蔽', 'other-bot-private-note', 'bot_writer', false, 'bot_private');
    `);

    const ctx = await notes.context("u_null", "bot_reader", {
      question: "legacy-null-visibility-note other-bot-private-note",
    });
    expect(ctx).toContain("legacy-null-visibility-note");
    expect(ctx).not.toContain("other-bot-private-note");
  });
});

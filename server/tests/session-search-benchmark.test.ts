import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  markChannelSearchBackfillComplete,
  markSessionSearchBackfillComplete,
  syncDirectThreadSearchMessages,
} from "../src/channels/search-index";
import { createSessionSearchTools } from "../src/conversations/session-search";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

describe("session_search indexed vs legacy scan benchmark (PGlite)", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('user-perf', 'perf@example.com', 'Perf')`,
    );
    await handle.db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES ('agent-alpha', 'bot', 'built_in', '{}'::jsonb)`,
    );

    const threadCount = 100;
    const messagesPerThread = 20;
    for (let t = 0; t < threadCount; t += 1) {
      const threadId = `th-perf-${String(t).padStart(3, "0")}`;
      const messages = Array.from({ length: messagesPerThread }, (_, m) => ({
        id: `m-${t}-${m}`,
        role: m % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content:
          t === 42 && m === 9
            ? "独特关键词 极光观测站 记录与部署说明"
            : `常规讨论 线程${t} 第${m}轮 ${"内容".repeat(20)}`,
      }));
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, name, messages, thread_kind, updated_at)
         VALUES ($1, 'user-perf', 'agent-alpha', $2, $3::jsonb, 'primary', now() - ($4 || ' minutes')::interval)`,
        [threadId, `对话 ${t}`, JSON.stringify(messages), String(t)],
      );
      await syncDirectThreadSearchMessages(handle.db.$client, {
        threadId,
        ownerUserId: "user-perf",
        channelId: "",
        agentId: "agent-alpha",
        messages,
      });
    }
    await handle.db.$client.unsafe("ANALYZE channel_search_messages");
    await handle.db.$client.unsafe("ANALYZE chisabot_local_threads");
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  test("indexed path beats the legacy full-messages scan after backfill completes", async () => {
    const db = handle.db;
    const runs = 10;
    const query = "极光观测站";

    // Legacy path: no backfill marker yet, so session_search scans thread messages JSONB.
    const [legacyTool] = createSessionSearchTools({
      database: db,
      ownerUserId: "user-perf",
      currentThreadId: undefined,
    });
    const legacyWarm = JSON.parse(
      String(await legacyTool?.execute({ query })),
    ) as { total: number; results: { threadId: string }[] };
    expect(legacyWarm.results.map((r) => r.threadId)).toContain("th-perf-042");

    const legacyStart = performance.now();
    for (let i = 0; i < runs; i += 1) await legacyTool?.execute({ query });
    const legacyMs = performance.now() - legacyStart;

    // Indexed path: same query once the GIN-indexed search table is marked complete.
    await markChannelSearchBackfillComplete(db.$client);
    await markSessionSearchBackfillComplete(db.$client);
    const [indexedTool] = createSessionSearchTools({
      database: db,
      ownerUserId: "user-perf",
      currentThreadId: undefined,
    });
    const indexedWarm = JSON.parse(
      String(await indexedTool?.execute({ query })),
    ) as { total: number; results: { threadId: string }[] };
    expect(indexedWarm.results.map((r) => r.threadId)).toContain(
      "th-perf-042",
    );

    const indexedStart = performance.now();
    for (let i = 0; i < runs; i += 1) await indexedTool?.execute({ query });
    const indexedMs = performance.now() - indexedStart;

    console.info(
      JSON.stringify({
        benchmark: "session_search-indexed-vs-legacy",
        threads: 100,
        messagesPerThread: 20,
        runs,
        legacyAvgMs: Number((legacyMs / runs).toFixed(2)),
        indexedAvgMs: Number((indexedMs / runs).toFixed(2)),
        speedup: Number((legacyMs / Math.max(indexedMs, 0.01)).toFixed(1)),
      }),
    );

    expect(indexedMs).toBeLessThan(legacyMs);
  }, 60_000);

  test("marking backfill complete issues ANALYZE so the planner picks the GIN index", async () => {
    const db = handle.db;
    const executed: string[] = [];
    const original = db.$client.unsafe.bind(db.$client);
    const spied = {
      ...db,
      $client: {
        ...db.$client,
        unsafe<T>(sqlText: string, params?: unknown[]) {
          executed.push(sqlText);
          return original<T>(sqlText, params as never);
        },
      },
    } as typeof db;
    // A fresh handle would not run ANALYZE; force the state table to look incomplete.
    await db.$client.unsafe(
      "/* whereless write intended: test fixture resetting backfill completion markers */ DELETE FROM channel_search_index_state",
    );
    await markSessionSearchBackfillComplete(spied.$client as never);
    expect(
      executed.some((q) => q.trim().toLowerCase().startsWith("analyze")),
    ).toBe(true);
  });
});

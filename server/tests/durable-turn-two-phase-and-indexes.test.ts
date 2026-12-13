import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { createSchedules } from "../src/schedules/service";
import { readDurableTurn } from "../src/turns/durable-outcome";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

function wrapQuerySpy(database: Database) {
  const queries: string[] = [];
  const origUnsafe = database.$client.unsafe.bind(database.$client);
  const proxyClient = new Proxy(database.$client, {
    get(target, prop, receiver) {
      if (prop === "unsafe") {
        return (query: string, params?: unknown[]) => {
          queries.push(query);
          return origUnsafe(query, params as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const spiedDb = Object.create(database, {
    $client: { value: proxyClient, enumerable: true },
  }) as Database;
  return { spiedDb, queries };
}

describe("readDurableTurn two-phase reads, chisabot_dsh_runs indexes, and batched schedule reconciliation", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  test("WeakMap caches only positive to_regclass results (re-queries while table absent)", async () => {
    const bareHandle = await createPgliteDatabase("pglite://memory");
    try {
      await bareHandle.db.$client.unsafe(`
        CREATE TABLE chisabot_local_threads (
          id text PRIMARY KEY, owner_user_id text NOT NULL, agent_id text NOT NULL,
          messages jsonb NOT NULL DEFAULT '[]'::jsonb
        );
        CREATE TABLE chisabot_local_runs (
          thread_id text NOT NULL, run_id text NOT NULL, status text NOT NULL,
          execution jsonb, created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (thread_id, run_id)
        );
      `);
      // Emulate a database client where chisabot_dsh_runs does not exist yet:
      // intercept the queued check so we directly exercise the to_regclass branch.
      let regclassCalls = 0;
      let tableExists = false;
      const fakeDb = {
        $client: {
          unsafe: async (sqlText: string) => {
            if (sqlText.includes("to_regclass")) {
              regclassCalls++;
              return [{ available: tableExists }];
            }
            return [];
          },
        },
      } as unknown as Database;

      expect(await readDurableTurn(fakeDb, "u1", "t1")).toBeNull();
      expect(await readDurableTurn(fakeDb, "u1", "t1")).toBeNull();
      expect(regclassCalls).toBe(2);

      tableExists = true;
      expect(await readDurableTurn(fakeDb, "u1", "t1")).toBeNull();
      expect(await readDurableTurn(fakeDb, "u1", "t1")).toBeNull();
      expect(await readDurableTurn(fakeDb, "u1", "t1")).toBeNull();
      // Cached after the first positive response
      expect(regclassCalls).toBe(3);
    } finally {
      await bareHandle.close();
    }
  });

  test("running, waiting, and failed polls skip t.messages/jsonb_agg and to_regclass after warm-up; finished matches exact payload", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const db = handle.db;
    const sql = db.$client;

    const largeMessages = [
      ...Array.from({ length: 220 }, (_, i) => ({
        id: `hist-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `历史消息 #${i}：${"数据".repeat(120)}`,
      })),
      { id: "out-assistant-1", role: "assistant", content: "最终交付正文" },
    ];

    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages) VALUES
       ('th-running', 'u-dur', 'bot-1', $1::jsonb),
       ('th-waiting', 'u-dur', 'bot-1', $1::jsonb),
       ('th-failed', 'u-dur', 'bot-1', $1::jsonb),
       ('th-finished', 'u-dur', 'bot-1', $1::jsonb)`,
      [JSON.stringify(largeMessages)],
    );

    const dshInput = JSON.stringify({
      messages: largeMessages.slice(0, 220),
    });
    await sql.unsafe(
      `INSERT INTO chisabot_dsh_runs (thread_id, run_id, owner_user_id, bot_id, session_id, binding_revision, generation, baseline, input, status) VALUES
       ('th-running', 'r-run', 'u-dur', 'bot-1', 's-1', 1, 'g-1', 0, $1::jsonb, 'observing'),
       ('th-waiting', 'r-wait', 'u-dur', 'bot-1', 's-2', 1, 'g-1', 0, $1::jsonb, 'waiting'),
       ('th-failed', 'r-fail', 'u-dur', 'bot-1', 's-3', 1, 'g-1', 0, $1::jsonb, 'failed'),
       ('th-finished', 'r-fin', 'u-dur', 'bot-1', 's-4', 1, 'g-1', 0, $1::jsonb, 'settled')`,
      [dshInput],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES
       ('th-running', 'r-run', 'running'),
       ('th-waiting', 'r-wait', 'waiting'),
       ('th-failed', 'r-fail', 'failed'),
       ('th-finished', 'r-fin', 'finished')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event) VALUES
       ('th-failed', 'r-fail', 1001, '{"type":"RUN_ERROR","message":"远端模型超时"}'::jsonb),
       ('th-finished', 'r-fin', 1002, '{"type":"TEXT_MESSAGE_START","messageId":"out-assistant-1"}'::jsonb),
       ('th-finished', 'r-fin', 1003, '{"type":"RUN_FINISHED"}'::jsonb)`,
    );

    const { spiedDb, queries } = wrapQuerySpy(db);

    // Warm-up call caches to_regclass
    const firstRun = await readDurableTurn(spiedDb, "u-dur", "th-running");
    expect(firstRun).toEqual({
      runId: "r-run",
      status: "running",
      replyText: "",
    });
    expect(queries.filter((q) => q.includes("to_regclass"))).toHaveLength(1);
    expect(queries.some((q) => q.includes("t.messages"))).toBe(false);
    expect(queries.some((q) => q.includes("jsonb_agg"))).toBe(false);

    // Subsequent running, waiting, and failed calls: 0 to_regclass, 0 t.messages, 0 jsonb_agg
    queries.length = 0;
    const runState = await readDurableTurn(spiedDb, "u-dur", "th-running");
    const waitState = await readDurableTurn(spiedDb, "u-dur", "th-waiting");
    const failState = await readDurableTurn(spiedDb, "u-dur", "th-failed");
    expect(runState).toEqual({
      runId: "r-run",
      status: "running",
      replyText: "",
    });
    expect(waitState).toEqual({
      runId: "r-wait",
      status: "waiting",
      replyText: "",
    });
    expect(failState).toEqual({
      runId: "r-fail",
      status: "failed",
      replyText: "",
      error: "远端模型超时",
    });
    expect(queries.filter((q) => q.includes("to_regclass"))).toHaveLength(0);
    expect(queries.some((q) => q.includes("t.messages"))).toBe(false);
    expect(queries.some((q) => q.includes("jsonb_agg"))).toBe(false);

    // Finished turn executes Phase 2 and returns exact messages + replyText
    queries.length = 0;
    const finState = await readDurableTurn(spiedDb, "u-dur", "th-finished");
    expect(finState?.runId).toBe("r-fin");
    expect(finState?.status).toBe("finished");
    expect(finState?.replyText).toBe("最终交付正文");
    expect(finState?.messages?.map((m) => m.id)).toEqual(["out-assistant-1"]);
    expect(queries.filter((q) => q.includes("t.messages"))).toHaveLength(1);
    expect(queries.filter((q) => q.includes("jsonb_agg"))).toHaveLength(1);
  });

  test("EXPLAIN (ANALYZE, BUFFERS) on 1,200+ dsh_runs rows uses both new indexes and benchmarks 100 poll cycles", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const db = handle.db;
    const sql = db.$client;

    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       SELECT 'th-bench-' || g, 'u-bench-' || (g % 25), 'bot-1',
         CASE WHEN g = 1 THEN $1::jsonb ELSE '[]'::jsonb END
       FROM generate_series(1, 50) AS g
       ON CONFLICT (id) DO NOTHING`,
      [
        JSON.stringify(
          Array.from({ length: 220 }, (_, i) => ({
            id: `bmsg-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `长会话消息 #${i}：${"内容".repeat(160)}`,
          })),
        ),
      ],
    );

    await sql.unsafe(`
      INSERT INTO chisabot_dsh_runs (
        thread_id, run_id, owner_user_id, bot_id, session_id, binding_revision,
        generation, baseline, input, status, created_at
      )
      SELECT
        'th-bench-' || ((g % 50) + 1),
        'run-bench-' || g,
        'u-bench-' || (((g % 50) + 1) % 25),
        'bot-1',
        'sess-' || g,
        1,
        'gen-1',
        0,
        CASE
          WHEN g <= 400 THEN jsonb_build_object(
            'forwardedProps', jsonb_build_object('chisabotSchedule', jsonb_build_object('runId', 'srun-' || g)),
            'messages', '[]'::jsonb
          )
          WHEN g = 1250 THEN jsonb_build_object(
            'messages', jsonb_build_array(jsonb_build_object('id', 'in-1', 'role', 'user', 'content', repeat('x', 16000)))
          )
          ELSE jsonb_build_object('messages', '[]'::jsonb)
        END,
        CASE WHEN g = 1250 THEN 'observing' ELSE 'settled' END,
        now() - ((1250 - g) || ' seconds')::interval
      FROM generate_series(1, 1250) AS g
    `);
    await sql.unsafe(`
      INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event)
      SELECT 'th-bench-1', 'run-bench-1250', 5000 + g,
        jsonb_build_object('type', 'TEXT_MESSAGE_START', 'messageId', 'ev-' || g, 'padding', repeat('p', 512))
      FROM generate_series(1, 40) AS g
    `);
    await sql.unsafe("ANALYZE chisabot_dsh_runs");
    await sql.unsafe("ANALYZE chisabot_local_threads");
    await sql.unsafe("ANALYZE chisabot_local_events");

    // 1. Omitted-runId lookup hits chisabot_dsh_runs_owner_thread_created_idx
    const explainOwnerThread = await sql.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT d.run_id, d.status
       FROM chisabot_dsh_runs d
       WHERE d.owner_user_id = 'u-bench-1' AND d.thread_id = 'th-bench-1'
       ORDER BY d.created_at DESC LIMIT 1`,
    );
    const planOwnerThread = explainOwnerThread
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(planOwnerThread).toContain(
      "chisabot_dsh_runs_owner_thread_created_idx",
    );

    // 2. Schedule JSONB predicate hits chisabot_dsh_runs_schedule_run_idx
    const explainScheduleLookup = await sql.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT thread_id, run_id, status
       FROM chisabot_dsh_runs d
       WHERE d.owner_user_id = 'u-bench-2'
         AND (d.input->'forwardedProps'->'chisabotSchedule'->>'runId') = 'srun-1'
       ORDER BY created_at DESC LIMIT 1`,
    );
    const planScheduleLookup = explainScheduleLookup
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(planScheduleLookup).toContain("chisabot_dsh_runs_schedule_run_idx");

    // 3. NOT EXISTS predicate (used by reclaimInterruptedOnBoot & reclaimStuckRuns) hits chisabot_dsh_runs_schedule_run_idx
    const explainNotExists = await sql.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT 1
       FROM (VALUES ('u-bench-2'::text, 'srun-1'::text)) AS r(owner_user_id, id)
       WHERE NOT EXISTS (
         SELECT 1 FROM chisabot_dsh_runs d
         WHERE d.owner_user_id = r.owner_user_id
           AND (d.input->'forwardedProps'->'chisabotSchedule'->>'runId') = r.id
       )`,
    );
    const planNotExists = explainNotExists
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(planNotExists).toContain("chisabot_dsh_runs_schedule_run_idx");

    // 4. Before-vs-after benchmark across 100 poll cycles on large 220-message thread ('th-bench-1', owner 'u-bench-1')
    const queuedSql = `SELECT r.run_id,r.status FROM chisabot_local_runs r
      JOIN chisabot_local_threads t ON t.id=r.thread_id WHERE t.owner_user_id=$1 AND r.thread_id=$2
      AND ($3::text IS NULL OR r.run_id=$3) AND r.execution IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=r.thread_id AND d.run_id=r.run_id)
      ORDER BY r.created_at DESC LIMIT 1`;
    const legacySql = `SELECT d.run_id,d.status,r.status AS local_status,t.messages,d.input->'messages' AS initial_messages,
      (SELECT event FROM chisabot_local_events e WHERE e.thread_id=d.thread_id AND e.run_id=d.run_id
        AND event->>'type' IN ('RUN_ERROR','RUN_FINISHED') ORDER BY sequence DESC LIMIT 1) AS terminal,
      (SELECT coalesce(jsonb_agg(event),'[]'::jsonb) FROM chisabot_local_events e WHERE e.thread_id=d.thread_id AND e.run_id=d.run_id
        AND event->>'type' IN ('TEXT_MESSAGE_START','TOOL_CALL_START','TOOL_CALL_RESULT','ACTIVITY_SNAPSHOT','MESSAGES_SNAPSHOT')) AS projection_events
      FROM chisabot_dsh_runs d JOIN chisabot_local_threads t ON t.id=d.thread_id AND t.owner_user_id=d.owner_user_id
      LEFT JOIN chisabot_local_runs r ON r.thread_id=d.thread_id AND r.run_id=d.run_id
      WHERE d.owner_user_id=$1 AND d.thread_id=$2
      ORDER BY d.created_at DESC LIMIT 1`;

    // Warm up caches and assert both return the live observing run
    const warmed = await readDurableTurn(db, "u-bench-1", "th-bench-1");
    expect(warmed?.runId).toBe("run-bench-1250");
    expect(warmed?.status).toBe("running");
    await sql.unsafe(legacySql, ["u-bench-1", "th-bench-1"]);

    const beforeStart = performance.now();
    let beforeQueries = 0;
    for (let i = 0; i < 100; i++) {
      await sql.unsafe(queuedSql, ["u-bench-1", "th-bench-1", null]);
      await sql.unsafe(
        "SELECT to_regclass('public.chisabot_dsh_runs') IS NOT NULL AS available",
      );
      await sql.unsafe(legacySql, ["u-bench-1", "th-bench-1"]);
      beforeQueries += 3;
    }
    const beforeMs = performance.now() - beforeStart;

    const { spiedDb: benchDb, queries: afterQueryLog } = wrapQuerySpy(db);
    // Warm WeakMap for benchDb
    await readDurableTurn(benchDb, "u-bench-1", "th-bench-1");
    afterQueryLog.length = 0;
    const afterMeasuredStart = performance.now();
    for (let i = 0; i < 100; i++) {
      await readDurableTurn(benchDb, "u-bench-1", "th-bench-1");
    }
    const afterMs = performance.now() - afterMeasuredStart;

    // Extract single-poll EXPLAIN shared buffer hits for legacy vs Phase 1
    const legacyExplain = await sql.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS) ${legacySql}`,
      ["u-bench-1", "th-bench-1"],
    );
    const phase1Explain = await sql.unsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT d.run_id, d.status, r.status AS local_status,
         (SELECT event FROM chisabot_local_events e WHERE e.thread_id=d.thread_id AND e.run_id=d.run_id
           AND event->>'type' IN ('RUN_ERROR','RUN_FINISHED') ORDER BY sequence DESC LIMIT 1) AS terminal
       FROM chisabot_dsh_runs d JOIN chisabot_local_threads t ON t.id=d.thread_id AND t.owner_user_id=d.owner_user_id
       LEFT JOIN chisabot_local_runs r ON r.thread_id=d.thread_id AND r.run_id=d.run_id
       WHERE d.owner_user_id=$1 AND d.thread_id=$2
       ORDER BY d.created_at DESC LIMIT 1`,
      ["u-bench-1", "th-bench-1"],
    );
    const parseBuffers = (rows: { "QUERY PLAN": string }[]) => {
      const m = rows
        .map((r) => r["QUERY PLAN"])
        .join("\n")
        .match(/Buffers:\s+shared hit=(\d+)/);
      return m ? Number(m[1]) : 0;
    };
    const legacyHits = parseBuffers(legacyExplain);
    const phase1Hits = parseBuffers(phase1Explain);

    console.info(
      JSON.stringify({
        benchmark: "durable-turn-100-polls-220-messages",
        beforeMs: Number(beforeMs.toFixed(2)),
        afterMs: Number(afterMs.toFixed(2)),
        beforeQueries,
        afterQueries: afterQueryLog.length,
        legacySharedHitBuffers: legacyHits,
        phase1SharedHitBuffers: phase1Hits,
      }),
    );

    expect(afterQueryLog.filter((q) => q.includes("to_regclass"))).toHaveLength(
      0,
    );
    expect(afterQueryLog.some((q) => q.includes("t.messages"))).toBe(false);
    expect(afterQueryLog.length).toBeLessThan(beforeQueries);
    expect(phase1Hits).toBeLessThan(legacyHits);
    expect(afterMs).toBeLessThan(beforeMs);
  });

  test("reconcileDurableRuns skips readDurableTurn for active & unchanged waiting runs, settles finished/failed/new-waiting", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const db = handle.db;
    const sql = db.$client;

    const { spiedDb, queries } = wrapQuerySpy(db);
    const service = createSchedules(spiedDb, {
      runTurn: async () => ({ replyText: "unused" }),
      botAvailable: async () => true,
      resolveThread: async (_owner, agentId) => ({
        agentId: agentId || "bot-sched",
        threadId: "th-unused",
      }),
    });
    await service.ensure();

    await sql.unsafe(
      `INSERT INTO chisabot_schedules (id, owner_user_id, agent_id, thread_id, title, instruction, kind, cron, timezone, status, next_run_at) VALUES
       ('sch-active', 'u-sch', 'bot-sched', 'th-sch-active', '活跃任务', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour'),
       ('sch-wait-same', 'u-sch', 'bot-sched', 'th-sch-wait-same', '已等待任务', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour'),
       ('sch-fin', 'u-sch', 'bot-sched', 'th-sch-fin', '完成任务', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour'),
       ('sch-fail', 'u-sch', 'bot-sched', 'th-sch-fail', '失败任务', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour'),
       ('sch-new-wait', 'u-sch', 'bot-sched', 'th-sch-new-wait', '刚进入等待', 'p', 'cron', '0 * * * *', 'Asia/Shanghai', 'active', now() + interval '1 hour')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages) VALUES
       ('th-sch-active', 'u-sch', 'bot-sched', '[]'::jsonb),
       ('th-sch-wait-same', 'u-sch', 'bot-sched', '[]'::jsonb),
       ('th-sch-fin', 'u-sch', 'bot-sched', '[{"id":"fin-reply","role":"assistant","content":"定时巡检完成报告"}]'::jsonb),
       ('th-sch-fail', 'u-sch', 'bot-sched', '[]'::jsonb),
       ('th-sch-new-wait', 'u-sch', 'bot-sched', '[]'::jsonb)`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_schedule_runs (id, schedule_id, owner_user_id, scheduled_for, status, manual) VALUES
       ('sr-active', 'sch-active', 'u-sch', now(), 'running', true),
       ('sr-wait-same', 'sch-wait-same', 'u-sch', now(), 'waiting', true),
       ('sr-fin', 'sch-fin', 'u-sch', now(), 'running', true),
       ('sr-fail', 'sch-fail', 'u-sch', now(), 'running', true),
       ('sr-new-wait', 'sch-new-wait', 'u-sch', now(), 'running', true)`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_dsh_runs (thread_id, run_id, owner_user_id, bot_id, session_id, binding_revision, generation, baseline, input, status) VALUES
       ('th-sch-active', 'dr-active', 'u-sch', 'bot-sched', 'ss-1', 1, 'g-1', 0, '{"forwardedProps":{"chisabotSchedule":{"runId":"sr-active"}},"messages":[]}'::jsonb, 'observing'),
       ('th-sch-wait-same', 'dr-wait-same', 'u-sch', 'bot-sched', 'ss-2', 1, 'g-1', 0, '{"forwardedProps":{"chisabotSchedule":{"runId":"sr-wait-same"}},"messages":[]}'::jsonb, 'waiting'),
       ('th-sch-fin', 'dr-fin', 'u-sch', 'bot-sched', 'ss-3', 1, 'g-1', 0, '{"forwardedProps":{"chisabotSchedule":{"runId":"sr-fin"}},"messages":[]}'::jsonb, 'settled'),
       ('th-sch-fail', 'dr-fail', 'u-sch', 'bot-sched', 'ss-fail', 1, 'g-1', 0, '{"forwardedProps":{"chisabotSchedule":{"runId":"sr-fail"}},"messages":[]}'::jsonb, 'failed'),
       ('th-sch-new-wait', 'dr-new-wait', 'u-sch', 'bot-sched', 'ss-4', 1, 'g-1', 0, '{"forwardedProps":{"chisabotSchedule":{"runId":"sr-new-wait"}},"messages":[]}'::jsonb, 'waiting')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES
       ('th-sch-active', 'dr-active', 'running'),
       ('th-sch-wait-same', 'dr-wait-same', 'waiting'),
       ('th-sch-fin', 'dr-fin', 'finished'),
       ('th-sch-fail', 'dr-fail', 'failed'),
       ('th-sch-new-wait', 'dr-new-wait', 'waiting')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event) VALUES
       ('th-sch-fin', 'dr-fin', 2001, '{"type":"TEXT_MESSAGE_START","messageId":"fin-reply"}'::jsonb),
       ('th-sch-fin', 'dr-fin', 2002, '{"type":"RUN_FINISHED"}'::jsonb),
       ('th-sch-fail', 'dr-fail', 2003, '{"type":"RUN_ERROR","message":"定时执行异常"}'::jsonb)`,
    );

    // First sweep: settles sr-fin -> ok, sr-fail -> failed, sr-new-wait -> waiting; skips sr-active & sr-wait-same
    queries.length = 0;
    await service.sweep();

    const settledRuns = await sql.unsafe<
      { id: string; status: string; result: string | null }[]
    >(
      `SELECT id, status, result FROM chisabot_schedule_runs
       WHERE id IN ('sr-active','sr-wait-same','sr-fin','sr-fail','sr-new-wait')
       ORDER BY id`,
    );
    const byId = Object.fromEntries(settledRuns.map((r) => [r.id, r]));
    expect(byId["sr-active"]?.status).toBe("running");
    expect(byId["sr-wait-same"]?.status).toBe("waiting");
    expect(byId["sr-fin"]?.status).toBe("ok");
    expect(byId["sr-fin"]?.result).toContain("定时巡检完成报告");
    expect(byId["sr-fail"]?.status).toBe("failed");
    expect(byId["sr-fail"]?.result).toContain("定时执行异常");
    expect(byId["sr-new-wait"]?.status).toBe("waiting");

    // Second sweep: now only sr-active (running), sr-wait-same (waiting), and sr-new-wait (waiting) remain.
    // reconcileDurableRuns must issue ONE batch query and ZERO readDurableTurn calls!
    queries.length = 0;
    await service.sweep();
    const readDurableQueries = queries.filter(
      (q) =>
        q.includes("r.execution IS NOT NULL") ||
        q.includes("t.messages") ||
        q.includes("jsonb_agg"),
    );
    expect(readDurableQueries).toHaveLength(0);
  });
});

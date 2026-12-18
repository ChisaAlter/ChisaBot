import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-meta-proj";
const BOT_ID = "bot-meta-proj";
const THREAD_ID = "thread-meta-proj-1";
const EMPTY_THREAD_ID = "thread-meta-proj-empty";

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

type CapturedQuery = { sql: string; bytes: number };

describe("local-conversations metadata endpoints SQL projection & cache reuse (PGlite)", () => {
  let tmpDir: string;
  let handle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;
  let captured: CapturedQuery[] = [];
  let recording = false;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "chisabot-meta-proj-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tmpDir, "pg")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);

    // Seed 100 messages with realistic payloads
    const messages = Array.from({ length: 100 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Message #${i} ${"payload-".repeat(250)}`,
    }));

    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, state)
       VALUES ($1, $2, $3, $4::jsonb, '{}'::jsonb)`,
      [THREAD_ID, OWNER_ID, BOT_ID, JSON.stringify(messages)],
    );

    // Seed 40 RUN_STARTED events carrying large context/tools blobs (~20 KB each)
    const bigBlob = "X".repeat(20_000);
    let seq = 1;
    const baseTime = Date.parse("2026-12-10T10:00:00.000Z");

    for (let i = 0; i < 40; i += 1) {
      const runId = `run-${i}`;
      const isStopped = i === 10 || i === 25;
      const isFallback = i === 15 || i === 30;
      const status = isStopped ? "stopped" : "completed";
      const createdAt = new Date(baseTime + i * 60_000);
      // Run 38 and 39 both include newest user message m-98 to verify earliest-in-window semantics
      const inputMsgs =
        i >= 38
          ? [{ id: "m-98", role: "user", content: "newest" }]
          : i === 25
            ? [
                { id: "m-50", role: "user", content: "stopped multi" },
                { id: "m-51", role: "assistant", content: "tool follow-up" },
              ]
            : [{ id: `m-${(i * 2) % 98}`, role: "user", content: "turn" }];

      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_runs (thread_id, run_id, status, created_at, finished_at)
         VALUES ($1, $2, $3, $4, $4)`,
        [THREAD_ID, runId, status, createdAt],
      );

      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [
          THREAD_ID,
          runId,
          seq++,
          JSON.stringify({
            type: "RUN_STARTED",
            input: {
              messages: inputMsgs,
              context: [{ description: "large", value: bigBlob }],
              tools: [{ name: "huge_tool", schema: bigBlob }],
            },
          }),
          createdAt,
        ],
      );

      if (isFallback) {
        await handle.db.$client.unsafe(
          `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5)`,
          [
            THREAD_ID,
            runId,
            seq++,
            JSON.stringify({
              type: "RUN_FINISHED",
              metadata: {
                modelFallback: {
                  from: "openai/gpt-5",
                  to: "anthropic/claude-sonnet",
                  reason: i === 15 ? "quota" : "unavailable",
                },
              },
            }),
            createdAt,
          ],
        );
      }
    }

    // Also insert one malformed RUN_STARTED with non-array input.messages to ensure jsonb_typeof guard holds
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status, created_at, finished_at)
       VALUES ($1, 'run-malformed', 'stopped', $2, $2)`,
      [THREAD_ID, new Date(baseTime - 60_000)],
    );
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event, created_at)
       VALUES ($1, 'run-malformed', $2, $3::jsonb, $4)`,
      [
        THREAD_ID,
        seq++,
        JSON.stringify({
          type: "RUN_STARTED",
          input: { messages: "not-an-array" },
        }),
        new Date(baseTime - 60_000),
      ],
    );

    // Wrap $client.unsafe to inspect SQL text and transferred row byte volume
    const client = handle.db.$client;
    const origUnsafe = client.unsafe.bind(client);
    client.unsafe = (async (query: string, params?: unknown[]) => {
      const result = await origUnsafe(query, params);
      if (recording) {
        captured.push({
          sql: query,
          bytes: Buffer.byteLength(JSON.stringify(Array.from(result)), "utf8"),
        });
      }
      return result;
    }) as typeof client.unsafe;

    backend = await createLocalConversations(handle.db);
  }, 30_000);

  afterAll(async () => {
    if (handle) await handle.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  async function callEndpoint(threadId: string, op: string) {
    const res = await backend.handle(
      new Request(`http://local/api/conversations/threads/${threadId}/${op}`),
      OWNER_ID,
    );
    expect(res).toBeDefined();
    expect(res?.status).toBe(200);
    return (await res?.json()) as Record<string, unknown>;
  }

  test("cold cache: /stopped, /fallbacks, and /sent-at return exact results without selecting full event or messages blobs", async () => {
    captured = [];
    recording = true;
    const t0 = performance.now();
    const stopped = await callEndpoint(THREAD_ID, "stopped");
    const fallbacks = await callEndpoint(THREAD_ID, "fallbacks");
    const sentAt = await callEndpoint(THREAD_ID, "sent-at");
    const elapsedMs = performance.now() - t0;
    recording = false;

    expect(stopped.userMessageIds).toEqual(["m-50", "m-20"]);
    expect(fallbacks.turns).toEqual([
      {
        userMessageId: "m-60",
        from: "openai/gpt-5",
        to: "anthropic/claude-sonnet",
        reason: "unavailable",
        notice: expect.any(String),
      },
      {
        userMessageId: "m-30",
        from: "openai/gpt-5",
        to: "anthropic/claude-sonnet",
        reason: "quota",
        notice: expect.any(String),
      },
    ]);
    // Must pick earliest occurrence (run-38, not run-39) inside the last-40 window
    expect(sentAt.userMessageId).toBe("m-98");
    expect(sentAt.at).toBe(
      new Date(Date.parse("2026-12-10T10:00:00.000Z") + 38 * 60_000).toISOString(),
    );
    expect(typeof sentAt.now).toBe("string");

    // Assert zero full event / full messages blob selection
    for (const q of captured) {
      expect(q.sql).not.toMatch(/\bSELECT\s+e\.event\b/i);
      expect(q.sql).not.toMatch(/\bSELECT\s+s\.event\b/i);
      expect(q.sql).not.toMatch(/\bSELECT\s+event\b/i);
      expect(q.sql).not.toMatch(/\bSELECT\s+messages\b/i);
    }

    const totalBytes = captured.reduce((sum, q) => sum + q.bytes, 0);
    // 40 * ~40KB events + 100 * 2KB messages would exceed 1.8 MB; projected rows stay tiny (< 16 KB)
    expect(totalBytes).toBeLessThan(16_384);
    expect(elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test("warm messagesCache: /stopped, /fallbacks, and /sent-at skip unnesting chisabot_local_threads.messages in SQL", async () => {
    // Warm the cache via GET /messages
    await callEndpoint(THREAD_ID, "messages");

    captured = [];
    recording = true;
    const stopped = await callEndpoint(THREAD_ID, "stopped");
    const fallbacks = await callEndpoint(THREAD_ID, "fallbacks");
    const sentAt = await callEndpoint(THREAD_ID, "sent-at");
    recording = false;

    expect(stopped.userMessageIds).toEqual(["m-50", "m-20"]);
    expect((fallbacks.turns as unknown[]).length).toBe(2);
    expect(sentAt.userMessageId).toBe("m-98");

    // On warm cache hit, none of the queries unnest chisabot_local_threads.messages
    const unnestThreadQueries = captured.filter(
      (q) =>
        /chisabot_local_threads/i.test(q.sql) &&
        /jsonb_array_elements/i.test(q.sql),
    );
    expect(unnestThreadQueries).toEqual([]);

    const totalBytes = captured.reduce((sum, q) => sum + q.bytes, 0);
    expect(totalBytes).toBeLessThan(4_096);
  });

  test("a stop follows the selected answer when a retry shares its parent", async () => {
    const thread = "thread-stop-regeneration";
    const sql = handle.db.$client;
    const user = { role: "user", id: "question", content: "hello" };
    const answer = { role: "assistant", id: "reply", content: "done" };
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [thread, OWNER_ID, BOT_ID, JSON.stringify([user, answer])],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status, created_at) VALUES
       ($1, 'initial', 'stopped', now() - interval '1 minute'),
       ($1, 'retry', 'finished', now())`,
      [thread],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_thread_branch_nodes
        (thread_id, message_id, parent_message_id, role, message, run_id, active_child_id) VALUES
       ($1, 'question', NULL, 'user', $2::jsonb, NULL, 'reply'),
       ($1, 'reply', 'question', 'assistant', $3::jsonb, 'retry', NULL)`,
      [thread, JSON.stringify(user), JSON.stringify(answer)],
    );
    for (const run of ["initial", "retry"]) {
      const messages = run === "initial" ? [user] : [];
      await sql.unsafe(
        `INSERT INTO chisabot_conversation_commands
          (thread_id, command_id, run_id, owner_user_id, bot_id, payload, input)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,'{}')`,
        [thread, run === "retry" ? "regenerate:1:question" : user.id, run,
          OWNER_ID, BOT_ID, JSON.stringify({ message: user })],
      );
      await sql.unsafe(
        `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [thread, run, run === "initial" ? 501 : 502,
          JSON.stringify({ type: "RUN_STARTED", input: { messages } })],
      );
    }
    expect(await callEndpoint(thread, "stopped")).toEqual({ userMessageIds: [] });
    await sql.unsafe(
      "UPDATE chisabot_local_runs SET status='stopped' WHERE thread_id=$1 AND run_id='retry'",
      [thread],
    );
    expect(await callEndpoint(thread, "stopped")).toEqual({ userMessageIds: [user.id] });
  });

  test("preserves exact empty-thread handling for uncreated threads", async () => {
    const stopped = await callEndpoint(EMPTY_THREAD_ID, "stopped");
    const fallbacks = await callEndpoint(EMPTY_THREAD_ID, "fallbacks");
    const sentAt = await callEndpoint(EMPTY_THREAD_ID, "sent-at");

    expect(stopped).toEqual({ userMessageIds: [] });
    expect(fallbacks).toEqual({ turns: [] });
    expect(sentAt).toEqual({ userMessageId: null, at: null, now: null });
  });
});

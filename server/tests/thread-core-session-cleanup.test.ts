import { afterEach, describe, expect, test } from "bun:test";
import {
  collectThreadSessionRefs,
  deleteThreadCoreSessionCopies,
} from "../src/conversations/thread-session-refs";
import { createPgliteDatabase } from "../src/db/client";
import { handleThreadDeleteRoute } from "../src/local-conversations/thread-routes";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

async function setupDb() {
  const handle = await createPgliteDatabase("pglite://memory");
  closers.push(handle.close);
  const db = handle.db;
  const sql = db.$client;
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_local_threads (
    id text PRIMARY KEY, owner_user_id text NOT NULL, organization_id text,
    agent_id text NOT NULL, name text, archived boolean NOT NULL DEFAULT false,
    messages jsonb NOT NULL DEFAULT '[]'::jsonb, state jsonb NOT NULL DEFAULT '{}'::jsonb,
    run_id text, lock_expires_at timestamptz,
    thread_kind text NOT NULL DEFAULT 'primary',
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_thread_core_sessions (
    thread_id text NOT NULL, owner_user_id text NOT NULL, bot_id text NOT NULL,
    canonical_target text NOT NULL, external_session_id text, candidate_session_id text,
    canonical_prefix_sha256 text NOT NULL DEFAULT '', config_fingerprint text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'ready',
    PRIMARY KEY (thread_id, owner_user_id, bot_id, canonical_target)
  )`);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_run_core_bindings (
    run_id text PRIMARY KEY, thread_id text NOT NULL, owner_user_id text NOT NULL,
    bot_id text NOT NULL, canonical_target text NOT NULL,
    config_fingerprint text NOT NULL DEFAULT ''
  )`);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_run_commit_witnesses (
    thread_id text NOT NULL, run_id text NOT NULL, attempt integer NOT NULL,
    canonical_target text NOT NULL, config_fingerprint text NOT NULL DEFAULT '',
    canonical_message_count integer NOT NULL DEFAULT 0,
    canonical_prefix_sha256 text NOT NULL DEFAULT '', truncation_count integer NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, run_id, attempt)
  )`);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_thread_inbox (
    id text PRIMARY KEY, thread_id text NOT NULL
  )`);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_thread_inbox_control (
    thread_id text PRIMARY KEY
  )`);
  return { db, sql };
}

const TARGETS = [
  "native:dsh",
  "native:builtin",
  "instance:codex-1",
  "instance:claude-1",
  "instance:gemini-1",
  "instance:other-provider-1",
];

async function seedThreadCopies(
  sql: Awaited<ReturnType<typeof setupDb>>["sql"],
  threadId: string,
  owner: string,
) {
  for (const [index, target] of TARGETS.entries()) {
    await sql.unsafe(
      `INSERT INTO chisabot_thread_core_sessions
         (thread_id, owner_user_id, bot_id, canonical_target, external_session_id, candidate_session_id)
       VALUES ($1, $2, 'bot-1', $3, $4, $5)`,
      [threadId, owner, target, `sess-${index}`, `cand-${index}`],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_run_core_bindings
         (run_id, thread_id, owner_user_id, bot_id, canonical_target)
       VALUES ($1, $2, $3, 'bot-1', $4)`,
      [`run-${threadId}-${index}`, threadId, owner, target],
    );
    await sql.unsafe(
      `INSERT INTO chisabot_run_commit_witnesses
         (thread_id, run_id, attempt, canonical_target)
       VALUES ($1, $2, 1, $3)`,
      [threadId, `witness-${threadId}-${index}`, target],
    );
  }
}

async function countCopies(
  sql: Awaited<ReturnType<typeof setupDb>>["sql"],
  threadId: string,
) {
  const counts: number[] = [];
  for (const table of [
    "chisabot_thread_core_sessions",
    "chisabot_run_core_bindings",
    "chisabot_run_commit_witnesses",
  ]) {
    const [row] = await sql.unsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM ${table} WHERE thread_id = $1`,
      [threadId],
    );
    counts.push(Number(row?.n ?? 0));
  }
  return counts;
}

describe("provider session DB copy cleanup (OpenBot #42176)", () => {
  test("deleteThreadCoreSessionCopies clears every canonical target across all three tables", async () => {
    const { sql } = await setupDb();
    await seedThreadCopies(sql, "thread-a", "owner-1");
    await seedThreadCopies(sql, "thread-b", "owner-1");
    const removed = await deleteThreadCoreSessionCopies(sql, ["thread-a"]);
    expect(removed).toBe(TARGETS.length * 3);
    expect(await countCopies(sql, "thread-a")).toEqual([0, 0, 0]);
    // 其他线程的副本不受影响
    expect(await countCopies(sql, "thread-b")).toEqual([
      TARGETS.length,
      TARGETS.length,
      TARGETS.length,
    ]);
  });

  test("deleteThreadCoreSessionCopies tolerates missing tables and empty input", async () => {
    const { sql } = await setupDb();
    expect(await deleteThreadCoreSessionCopies(sql, [])).toBe(0);
    const bare = await createPgliteDatabase("pglite://memory");
    closers.push(bare.close);
    expect(
      await deleteThreadCoreSessionCopies(bare.db.$client, ["thread-x"]),
    ).toBe(0);
  });

  test("collectThreadSessionRefs also covers core-session DSH external/candidate sessions", async () => {
    const tables = new Set([
      "public.chisabot_runtime_bindings",
      "public.chisabot_dsh_runs",
      "public.chisabot_thread_core_sessions",
    ]);
    const fakeSql = {
      unsafe: async (query: string, params?: unknown[]) => {
        if (query.startsWith("SELECT to_regclass"))
          return [{ present: tables.has(String(params?.[0])) }];
        if (query.includes("chisabot_runtime_bindings")) return [];
        if (query.includes("chisabot_dsh_runs")) return [];
        if (query.includes("chisabot_thread_core_sessions")) {
          return [
            {
              external_session_id: "sess-ext",
              candidate_session_id: "sess-cand",
            },
            { external_session_id: "../escape", candidate_session_id: null },
          ];
        }
        return [];
      },
    };
    const refs = await collectThreadSessionRefs(fakeSql as never, "thread-1");
    expect(refs).toEqual([
      { sessionId: "sess-ext", runtimeId: null },
      { sessionId: "sess-cand", runtimeId: null },
    ]);
  });

  test("DELETE thread route removes provider session copies for every canonical target", async () => {
    const { db, sql } = await setupDb();
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id)
       VALUES ('thread-a', 'owner-1', 'bot-1'), ('thread-b', 'owner-1', 'bot-1')`,
    );
    await seedThreadCopies(sql, "thread-a", "owner-1");
    await seedThreadCopies(sql, "thread-b", "owner-1");
    const response = await handleThreadDeleteRoute(
      {
        request: new Request("http://local/threads/thread-a", {
          method: "DELETE",
        }),
        actorId: "owner-1",
        url: new URL("http://local/threads/thread-a"),
        threadId: "thread-a",
        operation: undefined,
        subOperation: undefined,
        row: {
          id: "thread-a",
          owner_user_id: "owner-1",
          agent_id: "bot-1",
        } as never,
      },
      { database: db } as never,
    );
    expect(response?.status).toBe(204);
    expect(await countCopies(sql, "thread-a")).toEqual([0, 0, 0]);
    expect(await countCopies(sql, "thread-b")).toEqual([
      TARGETS.length,
      TARGETS.length,
      TARGETS.length,
    ]);
    const remaining = await sql.unsafe<{ id: string }[]>(
      "SELECT id FROM chisabot_local_threads ORDER BY id",
    );
    expect(remaining.map((row) => row.id)).toEqual(["thread-b"]);
  });
});

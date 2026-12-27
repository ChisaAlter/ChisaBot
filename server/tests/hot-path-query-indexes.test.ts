import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createGroupStore } from "../src/channels/group";
import { backgroundCount } from "../src/conversations/capacity";
import { createDshRunJournal } from "../src/conversations/run-journal";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
  runPgliteMigrations,
} from "../src/db/pglite-client";
import {
  ASSISTANT_TIMESTAMP_SQL,
  createMessageTimestamps,
} from "../src/message-timestamps";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");

async function explain(
  handle: PgliteDatabaseHandle,
  query: string,
  params: unknown[] = [],
): Promise<string> {
  const rows = await handle.db.$client.unsafe<{ "QUERY PLAN": string }[]>(
    `EXPLAIN (ANALYZE, BUFFERS) ${query}`,
    params,
  );
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

async function insertUsers(handle: PgliteDatabaseHandle, ids: string[]) {
  for (const id of ids) {
    await handle.db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`,
      [id, `${id}@example.com`, id],
    );
  }
}

async function insertThread(
  handle: PgliteDatabaseHandle,
  id: string,
  owner = "hot-owner",
) {
  await handle.db.$client.unsafe(
    `INSERT INTO chisabot_local_threads
       (id, owner_user_id, agent_id, name, messages, state, thread_kind)
     VALUES ($1, $2, 'hot-bot', $3, '[]'::text::jsonb, '{}'::text::jsonb, 'primary')`,
    [id, owner, id],
  );
}

describe("hot path indexes: migration 0083", () => {
  test("fresh migrations create the JSONB expression, partial approval, and RUN_ERROR indexes", async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    try {
      const rows = await handle.db.$client.unsafe<
        { indexname: string; indexdef: string }[]
      >(
        `SELECT indexname, indexdef FROM pg_indexes
         WHERE indexname IN (
           'chisabot_local_events_thread_type_seq_idx',
           'chisabot_local_events_run_error_idx',
           'group_messages_waiting_approval_idx'
         )
         ORDER BY indexname`,
      );
      expect(rows.map((row) => row.indexname)).toEqual([
        "chisabot_local_events_run_error_idx",
        "chisabot_local_events_thread_type_seq_idx",
        "group_messages_waiting_approval_idx",
      ]);
      const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));
      expect(byName.get("chisabot_local_events_thread_type_seq_idx")).toContain(
        "event ->> 'type'",
      );
      expect(byName.get("chisabot_local_events_run_error_idx")).toContain(
        "WHERE",
      );
      expect(byName.get("group_messages_waiting_approval_idx")).toContain(
        "details ->> 'approvalId'",
      );
      expect(byName.get("group_messages_waiting_approval_idx")).toContain(
        "WHERE",
      );
    } finally {
      await handle.close();
    }
  });

  test("upgrades a previous-head (0082) database with existing data to 0083", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-0082-"));
    let handle: PgliteDatabaseHandle | undefined;
    try {
      cpSync(MIGRATIONS_DIR, tempDir, { recursive: true });
      const journalPath = join(tempDir, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: { idx: number }[];
      };
      const previousEntries = journal.entries.filter(
        (entry) => entry.idx <= 82,
      );
      expect(previousEntries).toHaveLength(83);
      writeFileSync(
        journalPath,
        `${JSON.stringify({ ...journal, entries: previousEntries }, null, 2)}\n`,
      );

      handle = await createPgliteDatabase("pglite://memory", {
        migrationsDir: tempDir,
      });
      await insertUsers(handle, ["hot-owner"]);
      await handle.db.$client.unsafe(
        `INSERT INTO channels (id, name, description, last_message_at)
         VALUES ('upgrade-ch', '升级频道', '', now())`,
      );
      await handle.db.$client.unsafe(
        `INSERT INTO group_messages
           (id, channel_id, owner_user_id, agent_id, thread_id, text, status, details)
         VALUES ('upgrade-gm', 'upgrade-ch', 'hot-owner', 'hot-bot', 'upgrade-th', '升级前数据', 'waiting', '{"approvalId":"upgrade-approval"}'::text::jsonb)`,
      );
      await insertThread(handle, "upgrade-th");
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_events (thread_id, run_id, event)
         VALUES ('upgrade-th', 'upgrade-run', '{"type":"TEXT_MESSAGE_START","messageId":"upgrade-a"}'::text::jsonb)`,
      );

      const beforeIndexes = await handle.db.$client.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_indexes
         WHERE indexname = 'chisabot_local_events_thread_type_seq_idx'`,
      );
      expect(beforeIndexes[0]?.n).toBe(0);

      const applied = await runPgliteMigrations(handle.pg, MIGRATIONS_DIR);
      expect(applied.applied).toBe(1);

      const afterIndexes = await handle.db.$client.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_indexes
         WHERE indexname IN (
           'chisabot_local_events_thread_type_seq_idx',
           'chisabot_local_events_run_error_idx',
           'group_messages_waiting_approval_idx'
         )`,
      );
      expect(afterIndexes[0]?.n).toBe(3);
      const waiting = await createGroupStore(
        handle.db,
        () => "unused-thread",
      ).waitingFor("upgrade-approval");
      expect(waiting?.id).toBe("upgrade-gm");
      const timestamped = await createMessageTimestamps(
        handle.db,
      ).annotateMessages("upgrade-th", [
        { id: "upgrade-a", role: "assistant", content: "hi" },
      ]);
      expect(
        (timestamped[0] as { metadata?: { createdAt?: string } }).metadata
          ?.createdAt,
      ).toBeTruthy();
    } finally {
      await handle?.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("hot path indexes: message timestamps lookup", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await insertUsers(handle, ["hot-owner"]);
    await insertThread(handle, "ts-thread");
    const rows: unknown[][] = [];
    for (let run = 0; run < 60; run += 1) {
      rows.push([
        "ts-thread",
        `ts-run-${run}`,
        JSON.stringify({
          type: "TEXT_MESSAGE_START",
          messageId: `ts-a-${run}`,
          role: "assistant",
        }),
      ]);
      for (let d = 0; d < 60; d += 1) {
        rows.push([
          "ts-thread",
          `ts-run-${run}`,
          JSON.stringify({
            type: "TEXT_MESSAGE_CONTENT",
            messageId: `ts-a-${run}`,
            delta: `chunk ${d}`,
          }),
        ]);
      }
    }
    for (let offset = 0; offset < rows.length; offset += 300) {
      const chunk = rows.slice(offset, offset + 300);
      const params: unknown[] = [];
      const tuples = chunk.map((row) => {
        const base = params.length + 1;
        params.push(...row);
        return `($${base}, $${base + 1}, $${base + 2}::text::jsonb)`;
      });
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_events (thread_id, run_id, event) VALUES ${tuples.join(",")}`,
        params,
      );
    }
    await handle.db.$client.unsafe("ANALYZE chisabot_local_events");
  }, 30_000);

  afterAll(async () => {
    await handle.close();
  });

  test("assistant timestamp query uses the thread+type+sequence expression index", async () => {
    const plan = await explain(handle, ASSISTANT_TIMESTAMP_SQL, [
      "ts-thread",
      JSON.stringify(["ts-a-10", "ts-a-20", "ts-a-30"]),
    ]);
    expect(plan).toContain("chisabot_local_events_thread_type_seq_idx");
  });

  test("timestamps resolve to the authoritative earliest TEXT_MESSAGE_START and unknown ids stay unstamped", async () => {
    const annotated = await createMessageTimestamps(handle.db).annotateMessages(
      "ts-thread",
      [
        { id: "ts-a-10", role: "assistant", content: "one" },
        { id: "ts-a-20", role: "assistant", content: "two" },
        { id: "ts-missing", role: "assistant", content: "three" },
      ],
    );
    expect(
      (annotated[0] as { metadata?: { createdAt?: string } }).metadata
        ?.createdAt,
    ).toBeTruthy();
    expect(
      (annotated[1] as { metadata?: { createdAt?: string } }).metadata
        ?.createdAt,
    ).toBeTruthy();
    expect(
      (annotated[2] as { metadata?: { createdAt?: string } }).metadata
        ?.createdAt,
    ).toBeUndefined();
  });
});

describe("hot path indexes: group waitingFor", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await insertUsers(handle, ["hot-owner"]);
    await handle.db.$client.unsafe(
      `INSERT INTO channels (id, name, description, last_message_at)
       VALUES ('gm-ch', '群', '', now())`,
    );
    const values: string[] = [];
    for (let i = 0; i < 5000; i += 1) {
      const waiting = i >= 4900;
      const details = JSON.stringify(
        waiting ? { approvalId: `gm-approval-${i}` } : { silent: i % 2 === 0 },
      ).replace(/'/g, "''");
      values.push(
        `('gm-${i}', 'gm-ch', 'hot-owner', 'hot-bot', 'gm-th', '消息 ${i}', '${waiting ? "waiting" : "completed"}', '${details}'::jsonb)`,
      );
    }
    for (let offset = 0; offset < values.length; offset += 500) {
      await handle.db.$client.unsafe(
        `INSERT INTO group_messages
           (id, channel_id, owner_user_id, agent_id, thread_id, text, status, details)
         VALUES ${values.slice(offset, offset + 500).join(",")}`,
      );
    }
    await handle.db.$client.unsafe(
      `INSERT INTO group_messages
         (id, channel_id, owner_user_id, agent_id, thread_id, text, status, details)
       VALUES ('gm-completed-approval', 'gm-ch', 'hot-owner', 'hot-bot', 'gm-th', 'done', 'completed', '{"approvalId":"gm-completed-only"}'::jsonb)`,
    );
    await handle.db.$client.unsafe("ANALYZE group_messages");
  }, 30_000);

  afterAll(async () => {
    await handle.close();
  });

  test("waiting approval lookup uses the partial expression index", async () => {
    const plan = await explain(
      handle,
      `SELECT * FROM group_messages
       WHERE status = 'waiting' AND details->>'approvalId' = $1 LIMIT 1`,
      ["gm-approval-4950"],
    );
    expect(plan).toContain("group_messages_waiting_approval_idx");
  });

  test("GroupStore.waitingFor finds only waiting rows for that approval id", async () => {
    const store = createGroupStore(handle.db, () => "unused-thread");
    expect((await store.waitingFor("gm-approval-4950"))?.id).toBe("gm-4950");
    expect(await store.waitingFor("gm-missing")).toBeNull();
    expect(await store.waitingFor("gm-completed-only")).toBeNull();
  });
});

describe("hot path indexes: capacity backgroundCount semantics", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await insertUsers(handle, ["hot-owner", "other-owner"]);
    for (const [id, owner] of [
      ["cap-t1", "hot-owner"],
      ["cap-t2", "hot-owner"],
      ["cap-t3", "hot-owner"],
      ["cap-t4", "hot-owner"],
      ["cap-t5", "hot-owner"],
      ["cap-t6", "hot-owner"],
      ["cap-dsh-bg", "hot-owner"],
      ["cap-dsh-fg", "hot-owner"],
      ["cap-dsh-null-routine", "hot-owner"],
      ["cap-dsh-null-person", "hot-owner"],
      ["cap-dsh-null-im", "hot-owner"],
      ["cap-t-other", "other-owner"],
    ]) {
      await insertThread(handle, id, owner);
    }
    // Local-runs branch: only locked threads whose current run is background count.
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id='cap-r-bg-1', lock_expires_at=now()+interval '1 hour' WHERE id='cap-t1'`,
    );
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id='cap-r-bg-2', lock_expires_at=now()+interval '1 hour' WHERE id='cap-t2'`,
    );
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id='cap-r-fg', lock_expires_at=now()+interval '1 hour' WHERE id='cap-t3'`,
    );
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id='cap-r-expired', lock_expires_at=now()-interval '1 hour' WHERE id='cap-t4'`,
    );
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id=NULL, lock_expires_at=now()+interval '1 hour' WHERE id='cap-t5'`,
    );
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id='cap-r-bg-other', lock_expires_at=now()+interval '1 hour' WHERE id='cap-t-other'`,
    );
    const runRows: [string, string, string, string | null][] = [
      ["cap-t1", "cap-r-bg-1", "finished", '{"kind":"background"}'],
      ["cap-t2", "cap-r-bg-2", "finished", '{"kind":"background"}'],
      ["cap-t3", "cap-r-fg", "finished", '{"kind":"foreground"}'],
      ["cap-t4", "cap-r-expired", "finished", '{"kind":"background"}'],
      ["cap-t5", "cap-r-unlocked", "finished", '{"kind":"background"}'],
      ["cap-t-other", "cap-r-bg-other", "finished", '{"kind":"background"}'],
      ["cap-dsh-bg", "cap-r-dsh-bg", "finished", '{"kind":"background"}'],
      ["cap-dsh-fg", "cap-r-dsh-fg", "finished", '{"kind":"foreground"}'],
      ["cap-dsh-null-routine", "cap-r-null-routine", "finished", null],
      ["cap-dsh-null-person", "cap-r-null-person", "finished", null],
      ["cap-dsh-null-im", "cap-r-null-im", "finished", null],
    ];
    for (const [thread, run, status, execution] of runRows) {
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_runs (thread_id, run_id, status, execution)
         VALUES ($1, $2, $3, $4::text::jsonb)`,
        [thread, run, status, execution],
      );
    }
    const dshRows: [string, string, string, string, string, unknown][] = [
      // active dsh rows: expected contributors marked in comments
      [
        "cap-dsh-bg",
        "cap-r-dsh-bg",
        "hot-owner",
        "admitting",
        "settled",
        { kind: "person" },
      ], // +1 background execution
      [
        "cap-dsh-fg",
        "cap-r-dsh-fg",
        "hot-owner",
        "observing",
        "settled",
        { kind: "person" },
      ], // no
      [
        "cap-dsh-null-routine",
        "cap-r-null-routine",
        "hot-owner",
        "projecting",
        "settled",
        { kind: "routine", id: "r1" },
      ], // +1
      [
        "cap-dsh-null-person",
        "cap-r-null-person",
        "hot-owner",
        "admitting",
        "settled",
        { kind: "person" },
      ], // no
      [
        "cap-dsh-null-im",
        "cap-r-null-im",
        "hot-owner",
        "observing",
        "settled",
        { kind: "routine", id: "im:foo" },
      ], // no
      [
        "cap-dsh-no-run-handoff",
        "cap-r-norun-handoff",
        "hot-owner",
        "projecting",
        "settled",
        { kind: "handoff", id: "bot" },
      ], // +1
      [
        "cap-dsh-no-run-schedule",
        "cap-r-norun-schedule",
        "hot-owner",
        "admitting",
        "settled",
        { kind: "routine", id: "schedule:abc" },
      ], // +1
      [
        "cap-dsh-no-run-person",
        "cap-r-norun-person",
        "hot-owner",
        "observing",
        "settled",
        { kind: "person" },
      ], // no
      [
        "cap-dsh-settled",
        "cap-r-dsh-bg",
        "hot-owner",
        "settled",
        "settled",
        { kind: "person" },
      ], // no (not active)
      [
        "cap-dsh-other",
        "cap-r-other",
        "other-owner",
        "admitting",
        "settled",
        { kind: "handoff", id: "bot" },
      ], // no (other owner)
      // Same pair as a locked background local run: UNION must count it once.
      [
        "cap-t1",
        "cap-r-bg-1",
        "hot-owner",
        "observing",
        "settled",
        { kind: "person" },
      ], // already counted
    ];
    for (const [thread, run, owner, status, suffix, initiator] of dshRows) {
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_dsh_runs
           (thread_id, run_id, owner_user_id, bot_id, session_id, binding_revision, generation, baseline, input, status, stop_requested, initiator)
         VALUES ($1, $2, $3, 'hot-bot', $4, 1, 'gen-1', 0, '{}'::text::jsonb, $5, false, $6::text::jsonb)`,
        [
          thread,
          run,
          owner,
          `sess-${run}-${suffix}`,
          status,
          JSON.stringify(initiator),
        ],
      );
    }
  }, 30_000);

  afterAll(async () => {
    await handle.close();
  });

  test("counts background local runs and active DSH rows with the existing fallback rules", async () => {
    // local: cap-r-bg-1, cap-r-bg-2 (2); dsh: bg, null-routine, handoff, schedule (4);
    // overlapping cap-t1/cap-r-bg-1 pair is deduplicated by UNION.
    expect(await backgroundCount(handle.db.$client, "hot-owner")).toBe(6);
    expect(await backgroundCount(handle.db.$client, "other-owner")).toBe(2);
    expect(await backgroundCount(handle.db.$client, "nobody")).toBe(0);
  });
});

describe("hot path indexes: corrupted completed run recovery rewrite", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await insertUsers(handle, ["hot-owner"]);
    const edited = {
      type: "RUN_ERROR",
      code: "DSH_RUNTIME_ERROR",
      message: "这段对话已被编辑，旧版本的执行不能写入当前对话。",
    };
    const finished = { type: "RUN_FINISHED", outcome: { type: "completed" } };
    const interrupted = {
      type: "RUN_FINISHED",
      outcome: { type: "interrupt" },
    };
    const cases: [string, string, string, unknown[], string][] = [
      // thread, run, local run status, events, expected local status
      [
        "corrupt-t1",
        "corrupt-r1",
        "error",
        [finished, interrupted, edited],
        "finished",
      ],
      [
        "corrupt-t2",
        "corrupt-r2",
        "error",
        [{ type: "RUN_STARTED" }, interrupted, edited],
        "error",
      ],
      ["corrupt-t3", "corrupt-r3", "error", [edited, finished], "error"],
      ["corrupt-t4", "corrupt-r4", "error", [edited], "error"],
      [
        "corrupt-t5",
        "corrupt-r5",
        "error",
        [finished, finished, edited, edited],
        "finished",
      ],
      [
        "corrupt-t6",
        "corrupt-r6",
        "error",
        [finished, edited, finished],
        "finished",
      ],
      ["corrupt-t7", "corrupt-r7", "error", [finished, edited], "error"],
    ];
    for (const [thread, run, localStatus, events] of cases) {
      await insertThread(handle, thread);
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, $3)`,
        [thread, run, localStatus],
      );
      for (const event of events) {
        await handle.db.$client.unsafe(
          `INSERT INTO chisabot_local_events (thread_id, run_id, event) VALUES ($1, $2, $3::text::jsonb)`,
          [thread, run, JSON.stringify(event)],
        );
      }
    }
    // Locked thread for corrupt-r7: recovery skips it.
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id='corrupt-r7', lock_expires_at=now()+interval '1 hour' WHERE id='corrupt-t7'`,
    );
  }, 30_000);

  afterAll(async () => {
    await handle.close();
  });

  test("repairs pairs with an error after the earliest non-interrupt finish and preserves the rest", async () => {
    const journal = createDshRunJournal(handle.db);
    const healed = await journal.reconcileCorruptedCompletedRuns();
    expect(healed).toEqual({
      repaired: 3,
      removedEvents: 4,
      restoredBindings: 0,
    });
    const statuses = await handle.db.$client.unsafe<
      { thread_id: string; status: string }[]
    >(
      `SELECT thread_id, status FROM chisabot_local_runs
       WHERE thread_id LIKE 'corrupt-t%' ORDER BY thread_id`,
    );
    expect(statuses.map((row) => [row.thread_id, row.status])).toEqual([
      ["corrupt-t1", "finished"],
      ["corrupt-t2", "error"],
      ["corrupt-t3", "error"],
      ["corrupt-t4", "error"],
      ["corrupt-t5", "finished"],
      ["corrupt-t6", "finished"],
      ["corrupt-t7", "error"],
    ]);
    const remainingErrors = await handle.db.$client.unsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM chisabot_local_events
       WHERE event->>'type' = 'RUN_ERROR'`,
    );
    // t2 interrupt-only, t3 error-before-finish, t4 genuine error, t7 locked = 4 preserved.
    expect(remainingErrors[0]?.n).toBe(4);
  });
});

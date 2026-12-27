import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createWorkQueue } from "../src/work/queue";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);

/**
 * Durable queue guarantees the unified budget ledger now also relies on: no lost work on
 * restart, no duplicate execution, idempotent offer keyed by (kind, key), and rows written
 * by the previous version remain claimable without migration.
 *
 * "Restart" in these tests is a fresh createWorkQueue() over the same database, which is
 * exactly what a new replica sees.
 */
describe("work_items durability and idempotency (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-work-queue-"));
    const dbDir = join(tempRoot, "pg");
    handle = await createPgliteDatabase(
      `pglite://${dbDir.replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
  });

  beforeEach(async () => {
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items",
    );
  });

  afterAll(async () => {
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("offer is idempotent on (kind, key): the same key is never a second job", async () => {
    const queue = createWorkQueue(db);
    const item = { kind: "test.kind", key: "k-1", payload: { a: 1 } };
    expect(await queue.offer(item)).toBe("queued");
    expect(await queue.offer(item)).toBe("already");
    const [row] = await db.$client.unsafe<{ count: number }[]>(
      "SELECT count(*)::int AS count FROM work_items WHERE kind = 'test.kind' AND key = 'k-1'",
    );
    expect(row?.count).toBe(1);
    expect(await queue.claim({ kind: "test.kind", owner: "o1", leaseMs: 60_000 })).toHaveLength(1);
  });

  test("a claimed item is not handed to a second owner until its lease expires, then it is recovered", async () => {
    const queue = createWorkQueue(db);
    await queue.offer({ kind: "test.kind", key: "k-lease", payload: { n: 1 } });
    const first = await queue.claim({ kind: "test.kind", owner: "o1", leaseMs: 60_000 });
    expect(first).toHaveLength(1);
    expect(first[0]?.attempts).toBe(1);

    // A fresh replica (restart) sees the lease and takes nothing.
    const restarted = createWorkQueue(db);
    expect(
      await restarted.claim({ kind: "test.kind", owner: "o2", leaseMs: 60_000 }),
    ).toHaveLength(0);

    // The owner died without finishing: once the lease is in the past, the next claim recovers it.
    await db.$client.unsafe(
      "UPDATE work_items SET lease_until = now() - interval '1 second' WHERE kind = 'test.kind' AND key = 'k-lease'",
    );
    const recovered = await restarted.claim({
      kind: "test.kind",
      owner: "o2",
      leaseMs: 60_000,
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.attempts).toBe(2);
    expect(recovered[0]?.payload).toEqual({ n: 1 });
  });

  test("finish/renew from a stale owner is refused, so an interrupted turn cannot be double-completed", async () => {
    const queue = createWorkQueue(db);
    await queue.offer({ kind: "test.kind", key: "k-stale" });
    await queue.claim({ kind: "test.kind", owner: "o1", leaseMs: 60_000 });
    await db.$client.unsafe(
      "UPDATE work_items SET lease_until = now() - interval '1 second' WHERE kind = 'test.kind' AND key = 'k-stale'",
    );
    await queue.claim({ kind: "test.kind", owner: "o2", leaseMs: 60_000 });
    expect(await queue.renew({ kind: "test.kind", key: "k-stale", owner: "o1", leaseMs: 1_000 })).toBe(false);
    expect(await queue.finish({ kind: "test.kind", key: "k-stale", owner: "o1" })).toBe(false);
    expect(await queue.finish({ kind: "test.kind", key: "k-stale", owner: "o2" })).toBe(true);
    // Finished rows are kept as the dedupe collision, so a late re-offer is still "already".
    expect(await queue.offer({ kind: "test.kind", key: "k-stale" })).toBe("already");
  });

  test("rows written by the previous version (empty payload, no extra columns) remain claimable after upgrade", async () => {
    // Same INSERT the pre-upgrade code issued: only kind/key/run_at/payload defaults.
    await db.$client.unsafe(
      "INSERT INTO work_items(kind,key,run_at,payload,created_at) VALUES('legacy.kind','legacy-1', now() - interval '1 minute', '{}'::jsonb, now() - interval '1 minute')",
    );
    const queue = createWorkQueue(db);
    const claimed = await queue.claim({ kind: "legacy.kind", owner: "o1", leaseMs: 60_000 });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ kind: "legacy.kind", key: "legacy-1", payload: {}, attempts: 1 });
    expect(await queue.finish({ kind: "legacy.kind", key: "legacy-1", owner: "o1" })).toBe(true);
  });

  test("pending wake-ups written under the unified ledger are visible to the same work_items queue", async () => {
    await db.$client.unsafe(
      "INSERT INTO work_items(kind,key,run_at,payload) VALUES('bot.wakeup',$1, now() - interval '1 second', $2::text::jsonb)",
      [
        "wake:[\"u\",\"b\"]:1",
        JSON.stringify({ ownerUserId: "u", agentId: "b", reason: "r", dueAt: new Date().toISOString(), scheduledAt: new Date().toISOString() }),
      ],
    );
    const queue = createWorkQueue(db);
    const claimed = await queue.claim({
      kind: "bot.wakeup",
      owner: "o1",
      leaseMs: 60_000,
      maxAttempts: 1,
    });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.key).toBe('wake:["u","b"]:1');
  });
});

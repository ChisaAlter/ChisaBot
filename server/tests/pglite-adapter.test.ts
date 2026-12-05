import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import {
  customType,
  integer,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { sweepAuditTrail, sweepLocalEvents } from "../src/audit-retention";
import {
  CHANNEL_ACTIVITY_TOPIC,
  createChannelEventHub,
  startChannelActivityListener,
} from "../src/channels/events";
import {
  ACTIVITY_TOPIC,
  createActivityStore,
} from "../src/computer/activity-store";
import { startPolicyListener } from "../src/computer/policy-listener";
import { ACTION_POLICY_TOPIC } from "../src/computer/policy-store";
import { createPgliteNotificationDriver } from "../src/db/listener";
import {
  createPgliteDatabase,
  isPgliteUrl,
  parsePgliteDataDir,
  runPgliteMigrations,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { jsonb } from "../src/db/schema/json";
import { dispatchDurable } from "../src/delivery/durable-dispatch";
import { sleepMs } from "../src/runtime/compat";
import {
  createWorkQueue,
  startWorkOfferedListener,
  WORK_OFFERED_TOPIC,
} from "../src/work/queue";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

const bindingProbe = pgTable("pglite_binding_probe", {
  id: integer("id").notNull(),
  instant: timestamp("instant", { withTimezone: true }),
  payload: jsonb("payload"),
  labels: text("labels").array(),
  bytes: customType<{ data: Buffer; driverData: Buffer }>({
    dataType: () => "bytea",
  })("bytes"),
});

describe("pglite URL parsing", () => {
  test("detects pglite:// URLs and parses memory, POSIX, and Windows paths", () => {
    expect(isPgliteUrl("pglite://memory")).toBe(true);
    expect(isPgliteUrl("PGLITE:///tmp/pgdata")).toBe(true);
    expect(isPgliteUrl("postgres://localhost:5432/db")).toBe(false);

    expect(parsePgliteDataDir("pglite://memory")).toBe("memory://");
    expect(parsePgliteDataDir("pglite://memory?foo=1")).toBe("memory://");
    expect(parsePgliteDataDir("pglite:///var/lib/chisabot/pgdata")).toBe(
      "/var/lib/chisabot/pgdata",
    );
    expect(parsePgliteDataDir("pglite:///C:/Users/chisa/pgdata")).toBe(
      "C:/Users/chisa/pgdata",
    );
    expect(parsePgliteDataDir("pglite://C:/Users/chisa/pgdata")).toBe(
      "C:/Users/chisa/pgdata",
    );
    expect(parsePgliteDataDir("pglite:///tmp/my%20data/pg")).toBe(
      "/tmp/my data/pg",
    );
    expect(() => parsePgliteDataDir("pglite://relative/path")).toThrow();
    expect(() => parsePgliteDataDir("postgres://localhost/db")).toThrow();
  });
});

describe("pglite embedded adapter", () => {
  test("applies all Drizzle migrations idempotently, supports CRUD/types/transactions/advisory locks/LISTEN/NOTIFY/retention", async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    const { db, pg } = handle;
    try {
      // 1. Migrations ran and recorded in drizzle.__drizzle_migrations; second run is idempotent.
      const secondRun = await runPgliteMigrations(pg, MIGRATIONS_DIR);
      expect(secondRun.total).toBeGreaterThanOrEqual(76);
      expect(secondRun.applied).toBe(0);

      const appliedRows = await db.$client.unsafe<{ count: string }[]>(
        `SELECT count(*)::text AS count FROM "drizzle"."__drizzle_migrations"`,
      );
      expect(Number(appliedRows[0]?.count)).toBe(secondRun.total);

      // 2. Drizzle schema CRUD + Date/jsonb/text[]/bytea binding parity + tx.execute() Array/.count contract.
      await db.insert(users).values({
        id: "pglite-user-1",
        email: "local@chisabot.test",
        name: "Local User",
        emailVerified: false,
      });
      const fetchedUsers = await db.select().from(users);
      expect(fetchedUsers.some((u) => u.id === "pglite-user-1")).toBe(true);

      const instant = new Date("2026-11-09T02:03:04.567Z");
      const payload = { nested: { count: 2 }, text: "千早", enabled: true };
      const labels = ["comma,value", 'quote"value', "千早"];
      const bytes = Buffer.from([0, 1, 127, 128, 255]);

      await db.transaction(async (tx) => {
        await tx.execute(sql`CREATE TEMPORARY TABLE pglite_binding_probe (
          id int NOT NULL, instant timestamptz, payload jsonb, labels text[], bytes bytea
        ) ON COMMIT DROP`);
        await tx.insert(bindingProbe).values([
          { id: 1, instant, payload, labels, bytes },
          {
            id: 2,
            instant: null,
            payload: null,
            labels: [],
            bytes: Buffer.alloc(0),
          },
        ]);
        const rows = await tx
          .select()
          .from(bindingProbe)
          .orderBy(bindingProbe.id);
        expect(rows[0]?.instant?.toISOString()).toBe(instant.toISOString());
        expect(rows[0]?.payload).toEqual(payload);
        expect(rows[0]?.labels).toEqual(labels);
        expect(Buffer.from(rows[0]?.bytes ?? [])).toEqual(bytes);
        expect(rows[1]?.instant).toBeNull();
        expect(rows[1]?.payload).toBeNull();

        const rawExec = (await tx.execute(
          sql`SELECT jsonb_typeof(payload) AS shape, payload->>'text' AS text FROM pglite_binding_probe WHERE id = 1`,
        )) as unknown as Array<{ shape: string; text: string }> & {
          count: number;
        };
        expect(Array.isArray(rawExec)).toBe(true);
        expect(rawExec[0]?.shape).toBe("object");
        expect(rawExec[0]?.text).toBe("千早");
        expect(rawExec.count).toBe(1);
      });

      // 3. $client.begin commit and rollback.
      await db.$client.unsafe(
        `CREATE TABLE pglite_tx_probe (id text PRIMARY KEY, val text NOT NULL)`,
      );
      await db.$client.begin(async (tx) => {
        await tx.unsafe(
          `INSERT INTO pglite_tx_probe (id, val) VALUES ($1, $2)`,
          ["k1", "committed"],
        );
      });
      await expect(
        db.$client.begin(async (tx) => {
          await tx.unsafe(
            `INSERT INTO pglite_tx_probe (id, val) VALUES ($1, $2)`,
            ["k2", "rolled-back"],
          );
          throw new Error("force rollback");
        }),
      ).rejects.toThrow("force rollback");

      const txRows = await db.$client.unsafe<{ id: string }[]>(
        `SELECT id FROM pglite_tx_probe ORDER BY id`,
      );
      expect(txRows.map((r) => r.id)).toEqual(["k1"]);

      // 4. $client.reserve() + in-process advisory lock mutual exclusion (dispatchDurable).
      const entered: string[] = [];
      let state: "queued" | "sending" | "sent" = "queued";
      const runDispatch = (tag: string) =>
        dispatchDurable({
          database: db,
          key: "same-lease-key",
          load: async () => ({ state }),
          settle: async (_reader, nextState) => {
            if (nextState === "sending" || nextState === "sent") {
              state = nextState;
            }
          },
          target: async () => ({
            send: async () => {
              entered.push(tag);
              await sleepMs(40);
              return { ok: true };
            },
          }),
        });

      const [r1, r2] = await Promise.all([
        runDispatch("first"),
        runDispatch("second"),
      ]);
      expect(entered).toHaveLength(1);
      expect([r1, r2].sort()).toEqual(["sent", undefined].sort());

      // Release cleans up un-unlocked locks automatically.
      const connA = await db.$client.reserve();
      const [lockA] = await connA.unsafe<{ locked: boolean }[]>(
        "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked",
        ["auto-release-key"],
      );
      expect(lockA?.locked).toBe(true);
      const connB = await db.$client.reserve();
      const [lockB1] = await connB.unsafe<{ locked: boolean }[]>(
        "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked",
        ["auto-release-key"],
      );
      expect(lockB1?.locked).toBe(false);
      await connA.release();
      const [lockB2] = await connB.unsafe<{ locked: boolean }[]>(
        "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked",
        ["auto-release-key"],
      );
      expect(lockB2?.locked).toBe(true);
      await connB.release();

      // 5. LISTEN/NOTIFY via createPgliteNotificationDriver across all 4 listeners.
      const notificationDriver = createPgliteNotificationDriver(pg);

      // 5a. Channel activity listener
      const receivedChannelEvents: string[] = [];
      const hub = createChannelEventHub();
      hub.register("pglite-user-1", (payloadStr) => {
        receivedChannelEvents.push(payloadStr);
      });
      const channelListener = await startChannelActivityListener(
        "pglite://memory",
        hub,
        { notificationDriver },
      );

      // 5b. Policy listener
      let policyRefreshCount = 0;
      const policyListener = await startPolicyListener(
        "pglite://memory",
        {
          get: () => ({ allow: [], deny: [] }),
          load: async () => "default",
          save: async () => {},
          refresh: async () => {
            policyRefreshCount += 1;
            return { allow: [], deny: [] };
          },
        } as never,
        { notificationDriver },
      );

      // 5c. Work offered listener + work queue
      const offeredKinds: string[] = [];
      const workListener = await startWorkOfferedListener(
        "pglite://memory",
        (kind) => offeredKinds.push(kind),
        { notificationDriver },
      );
      const queue = createWorkQueue(db);

      // 5d. Computer activity store listener
      const activityEvents: Array<{ stepId: string }> = [];
      const activityStore = createActivityStore(db, "pglite://memory", {
        notificationDriver,
      });
      const unsubActivity = activityStore.subscribe((ev) => {
        activityEvents.push({ stepId: ev.stepId });
      });

      await db.execute(
        sql`SELECT pg_notify(${CHANNEL_ACTIVITY_TOPIC}, ${JSON.stringify({
          channelId: "ch-1",
          memberIds: ["pglite-user-1"],
          lastMessage: "hello pglite",
          lastMessageAt: new Date().toISOString(),
          lastMessageAgentId: "bot-1",
        })})`,
      );
      await db.execute(sql`SELECT pg_notify(${ACTION_POLICY_TOPIC}, '')`);
      await queue.offer({ kind: "handoff", key: "k-notify-1", payload: {} });
      await db.execute(
        sql`SELECT pg_notify(${ACTIVITY_TOPIC}, ${JSON.stringify({
          computerId: "bot-1",
          threadId: null,
          stepId: "step-1",
          status: "ok",
        })})`,
      );
      await db.execute(sql`SELECT pg_notify(${WORK_OFFERED_TOPIC}, 'ping')`);

      // Wait briefly for microtask/event notification callbacks.
      await sleepMs(60);

      expect(receivedChannelEvents.length).toBe(1);
      expect(receivedChannelEvents[0]).toContain("hello pglite");
      // 1 on initial listen establish + 1 on NOTIFY
      expect(policyRefreshCount).toBeGreaterThanOrEqual(2);
      expect(offeredKinds).toContain("handoff");
      expect(offeredKinds).toContain("ping");
      expect(activityEvents.some((e) => e.stepId === "step-1")).toBe(true);

      unsubActivity();
      await activityStore.stop();
      await workListener.stop();
      await policyListener.stop();
      await channelListener.stop();

      // 6. Retention sweeps work against PGlite without TCP sockets.
      const auditRes = await sweepAuditTrail("pglite://memory", 30, {
        database: db,
      });
      expect(auditRes.deleted).toBe(0);
      const localEventsRes = await sweepLocalEvents("pglite://memory", 14, {
        database: db,
      });
      expect(localEventsRes.deleted).toBe(0);
    } finally {
      await handle.close();
    }
  }, 30_000);

  test("persists data on disk across close and reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chisabot-pglite-disk-"));
    const pgDir = join(dir, "pgdata");
    const url = `pglite://${pgDir.startsWith("/") ? pgDir : `/${pgDir}`}`;
    try {
      const first = await createPgliteDatabase(url);
      try {
        await first.db.$client.unsafe(
          `CREATE TABLE persist_probe (id text PRIMARY KEY, note text NOT NULL)`,
        );
        await first.db.$client.unsafe(
          `INSERT INTO persist_probe (id, note) VALUES ($1, $2)`,
          ["row-1", "persisted-value"],
        );
      } finally {
        await first.close();
      }

      const second = await createPgliteDatabase(url);
      try {
        const rows = await second.db.$client.unsafe<
          { id: string; note: string }[]
        >(`SELECT id, note FROM persist_probe ORDER BY id`);
        expect(rows).toEqual([{ id: "row-1", note: "persisted-value" }]);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

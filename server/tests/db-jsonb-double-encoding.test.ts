import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { SQL } from "bun";
import { sql as dsql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { Hono, type MiddlewareHandler } from "hono";
import { createPlatformAdminRoutes } from "../src/admin/platform-routes";
import { createApprovalRoutes } from "../src/approvals/routes";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import type { ApprovalAction } from "../src/approvals/types";
import { createAuditReader } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { DATA_FUNCTIONS } from "../src/components/functions";
import { addressOf, createDatabase, type Database } from "../src/db/client";
import {
  ensureAllRuntimeTables,
  JSONB_DOUBLE_ENCODING_WHITELIST,
  repairDoubleEncodedJsonbColumns,
} from "../src/db/ensure-runtime-tables";
import * as schema from "../src/db/schema";
import { approvalRequests } from "../src/db/schema/approvals";

const REPO_ROOT = join(import.meta.dir, "..", "..");

function runContainerMigrateCommand(databaseUrl: string) {
  const result = Bun.spawnSync([process.execPath, "scripts/migrate.ts"], {
    cwd: join(REPO_ROOT, "server"),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      CHISABOT_SKIP_SEARCH_BACKFILL: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  };
}

function requirePgUrl(): string {
  const url = process.env.CHISABOT_TEST_PG_URL;
  if (!url) {
    throw new Error(
      "CHISABOT_TEST_PG_URL is required. Run `bun run test:server` (which auto-provisions a disposable Docker Postgres 16 container) or pass CHISABOT_TEST_PG_URL explicitly.",
    );
  }
  return url;
}

const jsonLiteral = (value: unknown) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
const jsonStringLiteral = (value: string) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;

function makeAction(id: string, ownerId: string): ApprovalAction {
  return {
    actorId: ownerId,
    botId: "bot-hotfix-jsonb",
    toolRef: "mcp/gmail/send",
    effect: "send",
    scope: "alice@example.com",
    args: { to: "alice@example.com", subject: `hello-${id}` },
    runId: `run-${id}`,
    threadId: `thread-${id}`,
    toolCallId: `tc-${id}`,
    actionDigest: `digest-${id}`,
    equivalence: `equiv-${id}`,
    userTurns: 1,
    continuation: {
      runId: `run-${id}`,
      threadId: `thread-${id}`,
      toolCallId: `tc-${id}`,
      toolName: "mcp__gmail__send",
      args: { to: "alice@example.com", body: "secret-body" },
      messages: [{ id: `u-${id}`, role: "user", content: "secret-body" }],
      state: { scratch: "big" },
      context: [],
      forwardedProps: { originKind: "worker", originId: "w-1" },
    },
  } as ApprovalAction;
}

describe("PostgreSQL jsonb serialization contract and double-encoding repair (real Postgres)", () => {
  let db: Database;
  const schemaName = `jsonb_hotfix_test_${randomBytes(5).toString("hex")}`;

  beforeAll(() => {
    db = createDatabase(requirePgUrl(), { max: 5 });
  });

  afterAll(async () => {
    await db.$client
      .unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
      .catch(() => undefined);
    await db.$client.close();
  });

  test("whitelist covers exactly 44 distinct mutable custom jsonb columns that all exist as jsonb in public, excluding append-only audit_events.payload", async () => {
    expect(JSONB_DOUBLE_ENCODING_WHITELIST).toHaveLength(44);
    const keys = new Set(
      JSONB_DOUBLE_ENCODING_WHITELIST.map((c) => `${c.table}.${c.column}`),
    );
    expect(keys.size).toBe(44);
    expect(keys.has("audit_events.payload")).toBe(false);
    expect(keys.has("devices.allowed_roots")).toBe(true);

    for (const { table, column } of JSONB_DOUBLE_ENCODING_WHITELIST) {
      const rows = await db.$client.unsafe<{ data_type: string }[]>(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = '${column}'`,
      );
      expect(rows, `${table}.${column}`).toHaveLength(1);
      expect(rows[0]?.data_type).toBe("jsonb");
    }
  });

  test(
    "44 columns repair double-encoded object/array strings inside one transaction, preserve {hello/plain/NULL/valid controls, and are idempotent",
    async () => {
      await db.$client.unsafe(`CREATE SCHEMA "${schemaName}"`);
      const byTable = new Map<string, string[]>();
      for (const { table, column } of JSONB_DOUBLE_ENCODING_WHITELIST) {
        const cols = byTable.get(table) ?? [];
        cols.push(column);
        byTable.set(table, cols);
      }

      for (const [table, columns] of byTable) {
        const colDefs = columns.map((c) => `"${c}" jsonb`).join(", ");
        await db.$client.unsafe(
          `CREATE TABLE "${schemaName}"."${table}" (id text PRIMARY KEY, ${colDefs})`,
        );
        const colNames = columns.map((c) => `"${c}"`).join(", ");
        const rowsSql = [
          jsonStringLiteral(JSON.stringify({ marker: "bad-obj", n: 1 })),
          jsonStringLiteral(JSON.stringify([{ marker: "bad-arr" }, "p2"])),
          jsonLiteral({ marker: "good-obj", n: 2 }),
          jsonLiteral([{ marker: "good-arr" }, 42]),
          jsonStringLiteral("{hello world"),
          jsonStringLiteral("hello"),
          jsonStringLiteral("123"),
          "NULL",
        ].map(
          (val, i) =>
            `('slot-${i + 1}', ${columns.map(() => val).join(", ")})`,
        );
        await db.$client.unsafe(
          `INSERT INTO "${schemaName}"."${table}" (id, ${colNames}) VALUES ${rowsSql.join(", ")}`,
        );
      }

      const beforeControl = new Map<string, string>();
      for (const [table] of byTable) {
        const rows = await db.$client.unsafe<{ id: string; xmin: string }[]>(
          `SELECT id, xmin::text AS xmin FROM "${schemaName}"."${table}"`,
        );
        for (const r of rows) {
          if (!r.id.startsWith("slot-1") && !r.id.startsWith("slot-2")) {
            beforeControl.set(`${table}/${r.id}`, r.xmin);
          }
        }
      }

      const firstReport = await repairDoubleEncodedJsonbColumns(db.$client, {
        schema: schemaName,
        log: () => undefined,
      });
      expect(firstReport.tables).toHaveLength(44);
      expect(firstReport.totalUpdated).toBe(88);
      for (const stat of firstReport.tables) {
        expect(stat.badBefore).toBe(2);
        expect(stat.updated).toBe(2);
        expect(stat.badAfter).toBe(0);
      }

      const expectBySlot: Record<string, unknown> = {
        "slot-1": { marker: "bad-obj", n: 1 },
        "slot-2": [{ marker: "bad-arr" }, "p2"],
        "slot-3": { marker: "good-obj", n: 2 },
        "slot-4": [{ marker: "good-arr" }, 42],
      };
      const expectStringBySlot: Record<string, string | null> = {
        "slot-5": "{hello world",
        "slot-6": "hello",
        "slot-7": "123",
        "slot-8": null,
      };

      for (const [table, columns] of byTable) {
        for (const column of columns) {
          for (const [slot, expected] of Object.entries(expectBySlot)) {
            const rows = await db.$client.unsafe<
              { t: string; eq: boolean }[]
            >(
              `SELECT jsonb_typeof("${column}") AS t, ("${column}" = ${jsonLiteral(expected)}) AS eq FROM "${schemaName}"."${table}" WHERE id = '${slot}'`,
            );
            const wantType = Array.isArray(expected) ? "array" : "object";
            expect(rows[0]?.t).toBe(wantType);
            expect(rows[0]?.eq).toBe(true);
          }
          for (const [slot, expectedText] of Object.entries(expectStringBySlot)) {
            const rows = await db.$client.unsafe<
              { t: string | null; txt: string | null }[]
            >(
              `SELECT jsonb_typeof("${column}") AS t, "${column}" #>> '{}' AS txt FROM "${schemaName}"."${table}" WHERE id = '${slot}'`,
            );
            if (expectedText === null) {
              expect(rows[0]?.t).toBe(null);
              expect(rows[0]?.txt).toBe(null);
            } else {
              expect(rows[0]?.t).toBe("string");
              expect(rows[0]?.txt).toBe(expectedText);
            }
          }
        }

        const xmins = await db.$client.unsafe<{ id: string; xmin: string }[]>(
          `SELECT id, xmin::text AS xmin FROM "${schemaName}"."${table}"`,
        );
        for (const r of xmins) {
          const wantXmin = beforeControl.get(`${table}/${r.id}`);
          if (wantXmin !== undefined) {
            expect(r.xmin).toBe(wantXmin);
          }
        }
      }

      const secondReport = await repairDoubleEncodedJsonbColumns(db.$client, {
        schema: schemaName,
        log: () => undefined,
      });
      expect(secondReport.totalUpdated).toBe(0);
      for (const stat of secondReport.tables) {
        expect(stat.badBefore).toBe(0);
        expect(stat.updated).toBe(0);
        expect(stat.badAfter).toBe(0);
      }

      const afterSecond = new Map<string, string>();
      for (const [table] of byTable) {
        const rows = await db.$client.unsafe<{ id: string; xmin: string }[]>(
          `SELECT id, xmin::text AS xmin FROM "${schemaName}"."${table}"`,
        );
        for (const r of rows) afterSecond.set(`${table}/${r.id}`, r.xmin);
      }
      const third = await repairDoubleEncodedJsonbColumns(db.$client, {
        schema: schemaName,
        log: () => undefined,
      });
      expect(third.totalUpdated).toBe(0);
      for (const [table] of byTable) {
        const rows = await db.$client.unsafe<{ id: string; xmin: string }[]>(
          `SELECT id, xmin::text AS xmin FROM "${schemaName}"."${table}"`,
        );
        for (const r of rows) {
          const wantXmin = afterSecond.get(`${table}/${r.id}`);
          if (wantXmin === undefined) {
            throw new Error(`Missing xmin snapshot for ${table}/${r.id}`);
          }
          expect(r.xmin).toBe(wantXmin);
        }
      }
    },
    60_000,
  );

  test("repair rolls back atomically when any statement in the transaction fails", async () => {
    const txSchema = `${schemaName}_rollback`;
    await db.$client.unsafe(`CREATE SCHEMA "${txSchema}"`);
    await db.$client.unsafe(
      `CREATE TABLE "${txSchema}"."enterprise_settings" (id text PRIMARY KEY, value jsonb)`,
    );
    await db.$client.unsafe(
      `CREATE TABLE "${txSchema}"."network_policies" (id text PRIMARY KEY, rules jsonb)`,
    );
    await db.$client.unsafe(
      `INSERT INTO "${txSchema}"."enterprise_settings" (id, value) VALUES ('r1', ${jsonStringLiteral(JSON.stringify({ a: 1 }))})`,
    );
    await db.$client.unsafe(
      `INSERT INTO "${txSchema}"."network_policies" (id, rules) VALUES ('r2', ${jsonStringLiteral(JSON.stringify({ b: 2 }))})`,
    );
    await db.$client.unsafe(`
      CREATE FUNCTION "${txSchema}"."force_fail"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN RAISE EXCEPTION 'forced repair failure'; END
      $fn$;
    `);
    await db.$client.unsafe(
      `CREATE TRIGGER force_fail BEFORE UPDATE ON "${txSchema}"."network_policies" FOR EACH ROW EXECUTE FUNCTION "${txSchema}"."force_fail"()`,
    );

    let failure: unknown = null;
    await repairDoubleEncodedJsonbColumns(db.$client, {
      schema: txSchema,
      log: () => undefined,
    }).then(
      () => undefined,
      (error) => {
        failure = error;
      },
    );
    expect(failure).not.toBe(null);
    const rows = await db.$client.unsafe<{ t: string }[]>(
      `SELECT jsonb_typeof("value") AS t FROM "${txSchema}"."enterprise_settings" WHERE id = 'r1'`,
    );
    expect(rows[0]?.t).toBe("string");
    await db.$client.unsafe(`DROP SCHEMA "${txSchema}" CASCADE`);
  });

  test("full Drizzle migrations with real append-only trigger: repeated container migrate on non-empty bad rows exits 0, never UPDATEs audit_events, repairs devices.allowed_roots, and audit read SQL/HTTP stay safe", async () => {
    const suffix = randomBytes(6).toString("hex");
    const dbName = `jsonb_mig_${suffix}`;
    const adminClient = createDatabase(requirePgUrl(), { max: 2 });
    const migUrl = new URL(requirePgUrl());
    migUrl.pathname = `/${dbName}`;
    const migUrlStr = migUrl.toString();

    let migDb: Database | undefined;
    let httpServer: ReturnType<typeof Bun.serve> | undefined;

    try {
      await adminClient.$client.unsafe(`CREATE DATABASE "${dbName}"`);
      const firstMigrate = runContainerMigrateCommand(migUrlStr);
      expect(firstMigrate.exitCode, firstMigrate.stderr).toBe(0);
      expect(firstMigrate.stdout).toContain('"type":"migrations-applied"');

      migDb = createDatabase(migUrlStr, { max: 4 });
      const client = migDb.$client;
      const triggerRows = await client.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'audit_events_append_only' AND NOT tgisinternal AND tgenabled <> 'D' AND (tgtype & 16) <> 0`,
      );
      expect(Number(triggerRows[0]?.n)).toBe(1);

      const allUpdateTriggers = await client.unsafe<{ relname: string }[]>(
        `SELECT DISTINCT c.relname FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT tg.tgisinternal AND tg.tgenabled <> 'D' AND (tg.tgtype & 16) <> 0`,
      );
      expect(allUpdateTriggers.map((r) => r.relname)).toEqual(["audit_events"]);

      const legacyIds = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      const legacyPayloads = [
        { bot: "bot-hf1b-a", step: 1 },
        { bot: "bot-hf1b-b", reason: "denied", decision: { rule: "r1" } },
        ["legacy-array", 7],
        "plain legacy string",
      ];
      for (let i = 0; i < legacyIds.length; i += 1) {
        await client.unsafe(
          `INSERT INTO audit_events (id, event_type, target_type, payload) VALUES ($1::uuid, $2, 'bot', to_jsonb($3::text))`,
          [
            legacyIds[i],
            i === 1 ? "component.refused" : "component.test",
            JSON.stringify(legacyPayloads[i]),
          ],
        );
      }
      const goodAuditId = randomUUID();
      await client.unsafe(
        `INSERT INTO audit_events (id, event_type, target_type, payload) VALUES ($1::uuid, 'bot.activity', 'bot', $2::jsonb)`,
        [goodAuditId, JSON.stringify({ bot: "bot-good" })],
      );

      const devId = `dev-hf1b-${suffix}`;
      await client.unsafe(
        `INSERT INTO devices (id, owner_user_id, name, platform, token_hash, capabilities, allowed_roots) VALUES ($1, 'user-hf1b', 'HF1B PC', 'linux', $2, '[]'::jsonb, ${jsonStringLiteral(JSON.stringify(["/data/root", "/srv/share"]))})`,
        [devId, `token-hash-${suffix}`],
      );

      const snapshotAudit = async () =>
        (
          await client.unsafe<{ id: string; xmin: string; p: string }[]>(
            `SELECT id::text AS id, xmin::text AS xmin, payload::text AS p FROM audit_events ORDER BY id`,
          )
        ).map((r) => ({ id: r.id, xmin: r.xmin, p: r.p }));

      const beforeAudit = await snapshotAudit();
      expect(beforeAudit).toHaveLength(5);
      const badTypeBefore = await client.unsafe<{ t: string }[]>(
        `SELECT jsonb_typeof(allowed_roots) AS t FROM devices WHERE id = $1`,
        [devId],
      );
      expect(badTypeBefore[0]?.t).toBe("string");

      const secondMigrate = runContainerMigrateCommand(migUrlStr);
      expect(secondMigrate.exitCode, secondMigrate.stderr).toBe(0);
      expect(secondMigrate.stderr).not.toContain("P0001");
      expect(secondMigrate.stderr).not.toContain("append-only");
      expect(secondMigrate.stdout).toContain('"type":"migrations-applied"');

      expect(await snapshotAudit()).toEqual(beforeAudit);

      const devAfter = await client.unsafe<{ t: string; v: unknown }[]>(
        `SELECT jsonb_typeof(allowed_roots) AS t, allowed_roots AS v FROM devices WHERE id = $1`,
        [devId],
      );
      expect(devAfter[0]?.t).toBe("array");
      expect(devAfter[0]?.v).toEqual(["/data/root", "/srv/share"]);

      let triggerRefusal: unknown = null;
      await client
        .unsafe(
          `UPDATE audit_events SET target_type = target_type WHERE id = $1::uuid`,
          [legacyIds[0]],
        )
        .then(
          () => undefined,
          (error: unknown) => {
            triggerRefusal = error;
          },
        );
      expect(
        String((triggerRefusal as Error | null)?.message ?? triggerRefusal),
      ).toContain("Audit events are append-only");

      const rerun = await repairDoubleEncodedJsonbColumns(client, {
        log: () => undefined,
      });
      expect(rerun.totalUpdated).toBe(0);
      await ensureAllRuntimeTables(client);
      expect(await snapshotAudit()).toEqual(beforeAudit);

      const opRows = await client.unsafe<
        { arrow: string | null; path: string | null; has: boolean }[]
      >(
        `SELECT payload->>'bot' AS arrow, payload->'decision'->>'rule' AS path, (payload ? 'bot') AS has FROM audit_events WHERE id = $1::uuid`,
        [legacyIds[1]],
      );
      expect(opRows[0]).toEqual({ arrow: null, path: null, has: false });

      const auditRoutes = createPlatformAdminRoutes({
        requireUser: async (context, next) => {
          context.set("actor", {
            id: "admin-hf1b",
            email: "admin-hf1b@example.com",
            name: "HF1B Admin",
            role: "admin",
          });
          await next();
        },
        jsonWriteBodyLimit: async (_context, next) => {
          await next();
        },
        auditReader: createAuditReader(migDb),
      });
      httpServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: auditRoutes.fetch,
      });
      const base = `http://127.0.0.1:${httpServer.port}`;

      const listRes = await fetch(`${base}/api/admin/audit-events?limit=50`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        events: Array<{ id: string; payload: unknown }>;
      };
      const listedLegacy = listBody.events.find((e) => e.id === legacyIds[0]);
      expect(listedLegacy).toBeDefined();
      expect(listedLegacy?.payload).toEqual(legacyPayloads[0]);

      const exportRes = await fetch(
        `${base}/api/admin/audit-events/export?format=jsonl`,
      );
      expect(exportRes.status).toBe(200);
      const exportText = await exportRes.text();
      for (const id of legacyIds) expect(exportText).toContain(id);

      for (const role of ["admin", "user"] as const) {
        const actor = { id: "user-hf1b", role };
        const activity = (await DATA_FUNCTIONS[0]?.run(migDb, {}, actor)) as {
          rows: unknown[];
        };
        expect(Array.isArray(activity.rows)).toBe(true);
        const refusals = (await DATA_FUNCTIONS[1]?.run(migDb, {}, actor)) as {
          rows: Array<{ bot: string | null }>;
        };
        expect(Array.isArray(refusals.rows)).toBe(true);
      }
    } finally {
      httpServer?.stop(true);
      if (migDb) await migDb.$client.close();
      await adminClient.$client.unsafe(
        `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`,
      );
      await adminClient.$client.close();
    }
  }, 120_000);

  test("fixed createDatabase writes real jsonb objects and approvals HTTP list works before and after legacy-row repair; old prepare:true reader reads repaired objects safely", async () => {
    const suffix = randomUUID().slice(0, 8);
    const ownerId = `user-hotfix-jsonb-${suffix}`;
    const pendingId = `ap-hotfix-drizzle-${suffix}`;
    const doneId = `ap-hotfix-done-${suffix}`;
    const legacyBadId = `ap-hotfix-legacy-${suffix}`;

    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ($1, $2, 'Hotfix Tester') ON CONFLICT (id) DO NOTHING`,
      [ownerId, `${ownerId}@example.com`],
    );

    const pendingAction = makeAction(pendingId, ownerId);
    const doneAction = makeAction(doneId, ownerId);
    await db.insert(approvalRequests).values([
      {
        id: pendingId,
        ownerUserId: ownerId,
        runId: pendingAction.runId,
        toolCallId: pendingAction.toolCallId,
        actionDigest: pendingAction.actionDigest,
        action: pendingAction,
        status: "pending",
      },
      {
        id: doneId,
        ownerUserId: ownerId,
        runId: doneAction.runId,
        toolCallId: doneAction.toolCallId,
        actionDigest: doneAction.actionDigest,
        action: doneAction,
        status: "completed",
        decision: "allow_once",
        result: { content: "sent ok" },
      },
    ]);

    const txId = `ap-hotfix-tx-${suffix}`;
    const txAction = makeAction(txId, ownerId);
    await db.transaction(async (tx) => {
      await tx.insert(approvalRequests).values({
        id: txId,
        ownerUserId: ownerId,
        runId: txAction.runId,
        toolCallId: txAction.toolCallId,
        actionDigest: txAction.actionDigest,
        action: txAction,
        status: "completed",
        decision: "allow_once",
        result: { content: "tx ok" },
      });
    });

    const typeRows = await db.$client.unsafe<
      { id: string; at: string; rt: string | null }[]
    >(
      `SELECT id, jsonb_typeof(action) AS at, jsonb_typeof(result) AS rt FROM approval_requests WHERE owner_user_id = $1 ORDER BY id`,
      [ownerId],
    );
    expect(typeRows).toHaveLength(3);
    expect(typeRows.every((r) => r.at === "object")).toBe(true);
    expect(typeRows.find((r) => r.id === doneId)?.rt).toBe("object");
    expect(typeRows.find((r) => r.id === txId)?.rt).toBe("object");
    expect(typeRows.find((r) => r.id === pendingId)?.rt).toBe(null);

    const store = createApprovalStore(db);
    const service = createApprovalService(store);
    const app = new Hono<{ Variables: AppVariables }>();
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", { id: ownerId } as AppVariables["actor"]);
      await next();
    };
    app.route("/api/approvals", createApprovalRoutes(service, requireUser));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
    });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      for (const path of [
        "/api/approvals",
        "/api/approvals?view=pending",
        "/api/approvals?view=history",
      ]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          requests: Array<{ id: string; action: { toolRef: string } }>;
        };
        expect(Array.isArray(body.requests)).toBe(true);
        expect(
          body.requests.some((r) => r.id === pendingId || r.id === doneId),
        ).toBe(true);
      }

      const legacyAction = makeAction(legacyBadId, ownerId);
      await db.$client.unsafe(
        `INSERT INTO approval_requests (id, owner_user_id, run_id, tool_call_id, action_digest, action, status, result) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending', $7::jsonb)`,
        [
          legacyBadId,
          ownerId,
          legacyAction.runId,
          legacyAction.toolCallId,
          legacyAction.actionDigest,
          JSON.stringify(JSON.stringify(legacyAction)),
          JSON.stringify(JSON.stringify({ content: "legacy" })),
        ],
      );

      const beforeRepair = await fetch(`${base}/api/approvals?view=pending`);
      expect(beforeRepair.status).toBe(500);
      const beforeDefault = await fetch(`${base}/api/approvals`);
      expect(beforeDefault.status).toBe(500);

      const repaired = await repairDoubleEncodedJsonbColumns(db.$client, {
        log: () => undefined,
      });
      expect(repaired.totalUpdated).toBeGreaterThanOrEqual(2);

      const mountedBadId = `ap-hotfix-mounted-${suffix}`;
      await db.$client.unsafe(
        `INSERT INTO approval_requests (id, owner_user_id, run_id, tool_call_id, action_digest, action, status) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'completed')`,
        [
          mountedBadId,
          ownerId,
          `run-${mountedBadId}`,
          `tc-${mountedBadId}`,
          `dg-${mountedBadId}`,
          JSON.stringify(JSON.stringify(makeAction(mountedBadId, ownerId))),
        ],
      );
      await ensureAllRuntimeTables(db.$client);
      const mountedType = await db.$client.unsafe<{ t: string }[]>(
        `SELECT jsonb_typeof(action) AS t FROM approval_requests WHERE id = $1`,
        [mountedBadId],
      );
      expect(mountedType[0]?.t).toBe("object");

      const afterPending = await fetch(`${base}/api/approvals?view=pending`);
      expect(afterPending.status).toBe(200);
      const afterBody = (await afterPending.json()) as {
        requests: Array<{ id: string; action: { toolRef: string } }>;
      };
      const found = afterBody.requests.find((r) => r.id === legacyBadId);
      expect(found?.action.toolRef).toBe("mcp/gmail/send");

      const afterDefault = await fetch(`${base}/api/approvals`);
      expect(afterDefault.status).toBe(200);
      const afterHistory = await fetch(`${base}/api/approvals?view=history`);
      expect(afterHistory.status).toBe(200);

      // Rollback compatibility: old Bun.SQL prepare:true READER on already-valid jsonb objects.
      const oldClient = new SQL({
        ...addressOf(requirePgUrl()),
        prepare: true,
        max: 1,
      });
      try {
        const oldDb = drizzle({ client: oldClient, schema });
        const readRows = await oldDb
          .select({ id: approvalRequests.id, action: approvalRequests.action })
          .from(approvalRequests)
          .where(
            dsql`${approvalRequests.id} IN (${pendingId}, ${legacyBadId})`,
          );
        expect(readRows).toHaveLength(2);
        for (const r of readRows) {
          const act = r.action as unknown as ApprovalAction;
          expect(typeof act).toBe("object");
          expect(act.toolRef).toBe("mcp/gmail/send");
        }
        const minusRows = await oldClient.unsafe<
          { id: string; hasCont: boolean }[]
        >(
          `SELECT id, (action - 'continuation') ? 'continuation' AS "hasCont" FROM approval_requests WHERE id IN ($1, $2)`,
          [pendingId, legacyBadId],
        );
        expect(minusRows).toHaveLength(2);
        for (const r of minusRows) expect(r.hasCont).toBe(false);
      } finally {
        await oldClient.end();
      }
    } finally {
      server.stop(true);
      await db.$client
        .unsafe(`DELETE FROM approval_requests WHERE owner_user_id = $1`, [
          ownerId,
        ])
        .catch(() => undefined);
      await db.$client
        .unsafe(`DELETE FROM users WHERE id = $1`, [ownerId])
        .catch(() => undefined);
    }
  }, 60_000);
});

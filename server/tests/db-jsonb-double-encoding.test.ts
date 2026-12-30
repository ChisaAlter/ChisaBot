import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { SQL } from "bun";
import { sql as dsql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { Hono, type MiddlewareHandler } from "hono";
import { createApprovalRoutes } from "../src/approvals/routes";
import {
  createApprovalService,
} from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import type { ApprovalAction } from "../src/approvals/types";
import type { AppVariables } from "../src/auth/guards";
import { addressOf, createDatabase, type Database } from "../src/db/client";
import {
  ensureAllRuntimeTables,
  JSONB_DOUBLE_ENCODING_WHITELIST,
  repairDoubleEncodedJsonbColumns,
} from "../src/db/ensure-runtime-tables";
import * as schema from "../src/db/schema";
import { approvalRequests } from "../src/db/schema/approvals";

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

  test("whitelist covers exactly 45 distinct custom jsonb columns that all exist as jsonb in public", async () => {
    expect(JSONB_DOUBLE_ENCODING_WHITELIST).toHaveLength(45);
    const keys = new Set(
      JSONB_DOUBLE_ENCODING_WHITELIST.map((c) => `${c.table}.${c.column}`),
    );
    expect(keys.size).toBe(45);

    for (const { table, column } of JSONB_DOUBLE_ENCODING_WHITELIST) {
      const rows = await db.$client.unsafe<{ data_type: string }[]>(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = '${column}'`,
      );
      expect(rows, `${table}.${column}`).toHaveLength(1);
      expect(rows[0]?.data_type).toBe("jsonb");
    }
  });

  test(
    "45 columns repair double-encoded object/array strings inside one transaction, preserve {hello/plain/NULL/valid controls, and are idempotent",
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
      expect(firstReport.tables).toHaveLength(45);
      expect(firstReport.totalUpdated).toBe(90);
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
      `CREATE TABLE "${txSchema}"."audit_events" (id text PRIMARY KEY, payload jsonb)`,
    );
    await db.$client.unsafe(
      `INSERT INTO "${txSchema}"."enterprise_settings" (id, value) VALUES ('r1', ${jsonStringLiteral(JSON.stringify({ a: 1 }))})`,
    );
    await db.$client.unsafe(
      `INSERT INTO "${txSchema}"."audit_events" (id, payload) VALUES ('r2', ${jsonStringLiteral(JSON.stringify({ b: 2 }))})`,
    );
    await db.$client.unsafe(`
      CREATE FUNCTION "${txSchema}"."force_fail"() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN RAISE EXCEPTION 'forced repair failure'; END
      $fn$;
    `);
    await db.$client.unsafe(
      `CREATE TRIGGER force_fail BEFORE UPDATE ON "${txSchema}"."audit_events" FOR EACH ROW EXECUTE FUNCTION "${txSchema}"."force_fail"()`,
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
        expect(body.requests.some((r) => r.id === pendingId || r.id === doneId)).toBe(true);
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
          .where(dsql`${approvalRequests.id} IN (${pendingId}, ${legacyBadId})`);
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
        .unsafe(`DELETE FROM approval_requests WHERE owner_user_id = $1`, [ownerId])
        .catch(() => undefined);
      await db.$client
        .unsafe(`DELETE FROM users WHERE id = $1`, [ownerId])
        .catch(() => undefined);
    }
  }, 60_000);
});

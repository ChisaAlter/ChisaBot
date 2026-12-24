import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createPlatformAdminRoutes } from "../src/admin/platform-routes";
import {
  createAuditReader,
  createAuditStore,
  recordAuditEvent,
} from "../src/audit";
import {
  AUDIT_CSV_HEADER,
  auditEventCsvRow,
  csvCell,
  parseAuditExportFormat,
  streamAuditExport,
} from "../src/audit-export";
import { sweepAuditTrail } from "../src/audit-retention";
import {
  createAuditRetentionService,
  DEFAULT_AUDIT_RETENTION_DAYS,
  resolveAuditRetention,
} from "../src/audit-retention-setting";
import { createGatewayRoleSyncRoutes } from "../src/auth/gateway-role-sync";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createQuotaRoutes } from "../src/quotas/routes";
import type { QuotaService } from "../src/quotas/service";

let db: Database;
let closeDb: (() => Promise<void>) | null = null;

const GATEWAY_SECRET = "0123456789abcdef0123456789abcdef";

beforeAll(async () => {
  const handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: join(import.meta.dir, "..", "drizzle"),
  });
  db = handle.db;
  closeDb = handle.close;
  await ensureAllRuntimeTables(db.$client);
  await db.$client.unsafe(`
    insert into audit_events (actor_user_id, initiator_kind, initiator_id, event_type, target_type, target_id, payload, created_at)
    values
      ('u1', 'person', null, 'computer.action_allowed', 'computer', 'bot-1', '{"action":"click","note":"a,b\\"c"}'::jsonb, now() - interval '400 days'),
      ('u2', 'person', null, 'computer.action_refused', 'computer', 'bot-2', '{"reason":"blocked"}'::jsonb, now() - interval '40 days'),
      ('u1', 'routine', 'routine-1', 'configuration.changed', 'configuration', 'cfg-1', '{"key":"theme"}'::jsonb, now() - interval '10 days'),
      ('u3', 'person', null, 'quota.changed', 'user', 'u2', '{"after":{"dailyTokenLimit":1000}}'::jsonb, now() - interval '1 day')
  `);
}, 30000);

afterAll(async () => {
  if (closeDb) {
    await closeDb();
    closeDb = null;
  }
}, 30000);

function adminRoutes(role: "admin" | "user" = "admin") {
  return createPlatformAdminRoutes({
    requireUser: async (context, next) => {
      context.set("actor", {
        id: "admin-1",
        email: "admin@example.com",
        name: "Admin",
        role,
      });
      await next();
    },
    jsonWriteBodyLimit: async (_context, next) => {
      await next();
    },
    auditReader: createAuditReader(db),
    auditStore: createAuditStore(db),
    database: db,
  });
}

describe("audit query filters and pagination", () => {
  test("filters by date range, actor, target and event type", async () => {
    const reader = createAuditReader(db);
    const byActor = await reader.list({ actorUserId: "u1", limit: 50 });
    expect(byActor.events.map((event) => event.eventType).sort()).toEqual([
      "computer.action_allowed",
      "configuration.changed",
    ]);

    const byTarget = await reader.list({
      targetType: "user",
      targetId: "u2",
      limit: 50,
    });
    expect(byTarget.events.map((event) => event.eventType)).toEqual([
      "quota.changed",
    ]);

    const byType = await reader.list({
      eventType: "computer.action_allowed,computer.action_refused",
      limit: 50,
    });
    expect(byType.events).toHaveLength(2);

    const recent = await reader.list({
      from: new Date(Date.now() - 45 * 86_400_000).toISOString(),
      to: new Date().toISOString(),
      limit: 50,
    });
    expect(recent.events.map((event) => event.eventType).sort()).toEqual([
      "computer.action_refused",
      "configuration.changed",
      "quota.changed",
    ]);
  });

  test("pages with a cursor without duplicates or gaps", async () => {
    const reader = createAuditReader(db);
    const first = await reader.list({ limit: 2 });
    expect(first.events).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = await reader.list({
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.events).toHaveLength(2);
    const ids = [...first.events, ...second.events].map((event) => event.id);
    expect(new Set(ids).size).toBe(4);
  });
});

describe("audit export streaming", () => {
  test("escapes CSV cells and rows", () => {
    expect(csvCell('a,b"c\nd')).toBe('"a,b""c\nd"');
    expect(csvCell(null)).toBe("");
    const row = auditEventCsvRow({
      id: "id-1",
      actorUserId: "u1",
      initiatorKind: "person",
      initiatorId: null,
      eventType: "configuration.changed",
      targetType: "configuration",
      targetId: "cfg-1",
      payload: { note: 'a,b"c' },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(row).toContain('""note""');
    expect(row).toContain("a,b");
    expect(row).toContain('""c""');
  });

  test("streams CSV, JSON and JSONL with filters applied", async () => {
    const reader = createAuditReader(db);
    const csv = await new Response(
      streamAuditExport({
        reader,
        query: { limit: 2, actorUserId: "u1" },
        format: "csv",
        batchSize: 1,
      }),
    ).text();
    expect(csv.startsWith(`${AUDIT_CSV_HEADER}\r\n`)).toBe(true);
    expect(csv).toContain("computer.action_allowed");
    expect(csv).toContain("configuration.changed");
    expect(csv).not.toContain("quota.changed");

    const json = await new Response(
      streamAuditExport({
        reader,
        query: { limit: 2, targetType: "user" },
        format: "json",
        batchSize: 1,
      }),
    ).text();
    const parsed = JSON.parse(json) as Array<{ eventType: string }>;
    expect(parsed.map((event) => event.eventType)).toEqual(["quota.changed"]);

    const jsonl = await new Response(
      streamAuditExport({
        reader,
        query: { limit: 2, eventType: "computer.action_refused" },
        format: "jsonl",
        batchSize: 1,
      }),
    ).text();
    const lines = jsonl.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}").eventType).toBe(
      "computer.action_refused",
    );

    expect(parseAuditExportFormat("csv")).toBe("csv");
    expect(parseAuditExportFormat("json")).toBe("json");
    expect(parseAuditExportFormat("ndjson")).toBe("jsonl");
    expect(() => parseAuditExportFormat("xml")).toThrow();
  });

  test("admin export route streams and records audit.exported", async () => {
    const routes = adminRoutes("admin");
    const response = await routes.request(
      "/api/admin/audit-events/export?format=csv&actorUserId=u1",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/csv");
    expect(response.headers.get("content-disposition")).toContain(
      "audit-events-",
    );
    const body = await response.text();
    expect(body).toContain("computer.action_allowed");
    expect(body).not.toContain("quota.changed");

    const exported = await db.$client.unsafe<{ count: number }[]>(
      "select count(*)::int as count from audit_events where event_type = 'audit.exported'",
    );
    expect(exported[0]?.count).toBe(1);

    const forbidden = await adminRoutes("user").request(
      "/api/admin/audit-events/export?format=csv",
    );
    expect(forbidden.status).toBe(403);

    const invalid = await routes.request(
      "/api/admin/audit-events/export?format=xml",
    );
    expect(invalid.status).toBe(400);

    const badDate = await routes.request(
      "/api/admin/audit-events/export?from=not-a-date",
    );
    expect(badDate.status).toBe(400);
  });
});

describe("audit retention policy", () => {
  test("resolves default 365, env override and admin setting precedence", async () => {
    const defaultStatus = await resolveAuditRetention({});
    expect(defaultStatus.days).toBe(DEFAULT_AUDIT_RETENTION_DAYS);
    expect(defaultStatus.source).toBe("default");

    const envStatus = await resolveAuditRetention({ envDays: 90 });
    expect(envStatus.days).toBe(90);
    expect(envStatus.source).toBe("env");

    const service = createAuditRetentionService({
      database: db,
      envDays: 90,
      auditStore: createAuditStore(db),
    });
    const saved = await service.save({ days: 30 }, "admin-1");
    expect(saved.days).toBe(30);
    expect(saved.source).toBe("setting");
    expect(saved.settingDays).toBe(30);

    const forever = await service.save({ days: null }, "admin-1");
    expect(forever.days).toBeNull();
    expect(forever.source).toBe("setting");

    await expect(service.save({ days: 0 }, "admin-1")).rejects.toThrow();
    await expect(service.save({ days: 1.5 }, "admin-1")).rejects.toThrow();
    await expect(service.save({ days: 99999 }, "admin-1")).rejects.toThrow();

    const events = await db.$client.unsafe<{ count: number }[]>(
      "select count(*)::int as count from audit_events where event_type = 'audit.retention_changed'",
    );
    expect(events[0]?.count).toBe(2);
  });

  test("route exposes and updates retention for admins only", async () => {
    const service = createAuditRetentionService({
      database: db,
      envDays: null,
      auditStore: createAuditStore(db),
    });
    const app = service.routes(async (context, next) => {
      context.set("actor", {
        id: "admin-1",
        email: "admin@example.com",
        role: "admin",
      });
      await next();
    });
    const get = await app.request("/");
    expect(get.status).toBe(200);
    const body = (await get.json()) as { days: number | null; source: string };
    expect(body.source).toBe("setting");

    const put = await app.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ days: 120 }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { days: number }).days).toBe(120);

    const invalid = await app.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ days: -1 }),
    });
    expect(invalid.status).toBe(400);

    const userApp = service.routes(async (context, next) => {
      context.set("actor", {
        id: "u1",
        email: "user@example.com",
        role: "user",
      });
      await next();
    });
    expect((await userApp.request("/")).status).toBe(403);
  });

  test("sweep removes rows older than the window and keeps recent rows", async () => {
    const before = await db.$client.unsafe<{ count: number }[]>(
      "select count(*)::int as count from audit_events",
    );
    const result = await sweepAuditTrail("pglite://memory", 365, {
      database: db,
    });
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    const old = await db.$client.unsafe<{ count: number }[]>(
      "select count(*)::int as count from audit_events where created_at < now() - interval '365 days'",
    );
    expect(old[0]?.count).toBe(0);
    const after = await db.$client.unsafe<{ count: number }[]>(
      "select count(*)::int as count from audit_events",
    );
    expect(after[0]?.count).toBeLessThan(before[0]?.count ?? 0);
  });
});

describe("gateway audit ingestion", () => {
  test("accepts local-caller batches and rejects untrusted or invalid requests", async () => {
    const routes = createGatewayRoleSyncRoutes({
      gatewaySecret: GATEWAY_SECRET,
      auditStore: createAuditStore(db),
      syncAccountRole: async () => ({ applied: true, currentVersion: 1 }),
    });
    const createdAt = Date.now() - 60_000;
    const accepted = await routes.request("/audit-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-chisabot-local-caller": GATEWAY_SECRET,
      },
      body: JSON.stringify({
        events: [
          {
            eventType: "gateway.account_created",
            actorUserId: "dev-local-user",
            actorName: "admin",
            targetType: "user",
            targetId: "u_new",
            payload: { username: "newbie", role: "user" },
            createdAt,
          },
        ],
      }),
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, accepted: 1 });

    const rows = await db.$client.unsafe<
      {
        event_type: string;
        actor_user_id: string;
        target_id: string;
        payload: Record<string, unknown>;
      }[]
    >(
      "select event_type, actor_user_id, target_id, payload from audit_events where event_type = 'gateway.account_created'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_user_id).toBe("dev-local-user");
    expect(rows[0]?.target_id).toBe("u_new");
    expect(rows[0]?.payload.gateway).toBe(true);
    expect(rows[0]?.payload.actorName).toBe("admin");

    const forwarded = await routes.request("/audit-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-chisabot-local-caller": GATEWAY_SECRET,
        "x-forwarded-for": "203.0.113.5",
      },
      body: JSON.stringify({ events: [] }),
    });
    expect(forwarded.status).toBe(404);

    const wrongSecret = await routes.request("/audit-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-chisabot-local-caller": "wrong-secret",
      },
      body: JSON.stringify({ events: [] }),
    });
    expect(wrongSecret.status).toBe(404);

    const invalid = await routes.request("/audit-events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-chisabot-local-caller": GATEWAY_SECRET,
      },
      body: JSON.stringify({
        events: [
          {
            eventType: "computer.action_allowed",
            targetType: "computer",
          },
        ],
      }),
    });
    expect(invalid.status).toBe(400);
  });

  test("records quota changes and admin user export", async () => {
    const auditStore = createAuditStore(db);
    const previous = {
      userId: "u2",
      dailyTokenLimit: 100,
      monthlyTokenLimit: 1000,
      dailyRequestLimit: 10,
      bypassAdmin: true,
      updatedBy: "admin-1",
      updatedAt: new Date().toISOString(),
    };
    const quotaService = {
      getQuota: async () => previous,
      setQuota: async (input: {
        userId: string;
        dailyTokenLimit?: number | null;
        monthlyTokenLimit?: number | null;
        dailyRequestLimit?: number | null;
        bypassAdmin?: boolean;
        updatedBy?: string;
      }) => ({
        ...previous,
        dailyTokenLimit: input.dailyTokenLimit ?? null,
        monthlyTokenLimit: input.monthlyTokenLimit ?? null,
        dailyRequestLimit: input.dailyRequestLimit ?? null,
        bypassAdmin: input.bypassAdmin ?? true,
        updatedBy: input.updatedBy ?? "",
      }),
    } as unknown as QuotaService;
    const quotaRoutes = createQuotaRoutes({
      requireUser: async (context, next) => {
        context.set("actor", {
          id: "admin-1",
          email: "admin@example.com",
          role: "admin",
        });
        await next();
      },
      jsonWriteBodyLimit: async (_context, next) => {
        await next();
      },
      quotaService,
      auditStore,
    });
    const quotaResponse = await quotaRoutes.request("/api/admin/quotas/u2", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dailyTokenLimit: 1000,
        monthlyTokenLimit: 5000,
        dailyRequestLimit: 50,
        bypassAdmin: false,
      }),
    });
    expect(quotaResponse.status).toBe(200);
    const quotaAudit = await db.$client.unsafe<
      {
        actor_user_id: string;
        target_id: string;
        payload: Record<string, unknown>;
      }[]
    >(
      "select actor_user_id, target_id, payload from audit_events where event_type = 'quota.changed' and actor_user_id = 'admin-1'",
    );
    expect(quotaAudit).toHaveLength(1);
    expect(quotaAudit[0]?.actor_user_id).toBe("admin-1");
    expect(quotaAudit[0]?.target_id).toBe("u2");
    const after = quotaAudit[0]?.payload.after as
      | { dailyTokenLimit?: number }
      | undefined;
    expect(after?.dailyTokenLimit).toBe(1000);

    const routes = adminRoutes("admin");
    await db.$client.unsafe(`
      insert into users (id, email, name) values ('export-user', 'export@example.com', 'Export User')
    `);
    const exported = await routes.request(
      "/api/admin/users/export-user/export",
    );
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-disposition")).toContain(
      "chisabot-export-export-user-",
    );
    const body = (await exported.json()) as { user: { email: string } };
    expect(body.user.email).toBe("export@example.com");

    const missing = await routes.request("/api/admin/users/missing/export");
    expect(missing.status).toBe(404);
  });
});

describe("audit record helper", () => {
  test("redacts sensitive payload keys", async () => {
    const store = createAuditStore(db);
    await recordAuditEvent(store, {
      eventType: "configuration.changed",
      targetType: "configuration",
      targetId: "cfg-redact",
      actorUserId: "u1",
      payload: { apiKey: "secret-value", nested: { password: "pw" } },
    });
    const rows = await db.$client.unsafe<
      { payload: Record<string, unknown> }[]
    >("select payload from audit_events where target_id = 'cfg-redact'");
    expect(rows[0]?.payload.apiKey).toBe("[REDACTED]");
    expect(JSON.stringify(rows[0]?.payload)).not.toContain("secret-value");
  });
});

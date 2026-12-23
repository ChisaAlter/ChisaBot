import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import { createPgliteDatabase, type Database } from "../src/db/client";
import {
  createMemoryUsageBreakdownStorage,
  createPgUsageBreakdownStorage,
  createUsageBreakdownService,
  type ListUsageEventsOptions,
  type UsageBreakdownDatabase,
  type UsageBreakdownStorage,
} from "../src/quotas/usage-breakdown";

const FIXED_NOW_MS = Date.parse("2026-06-15T12:00:00.000Z");

function createRequireActor(
  actor: AuthenticatedActor,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", actor);
    await next();
  };
}

const ADMIN_ACTOR: AuthenticatedActor = {
  id: "user-admin",
  email: "admin@example.com",
  name: "Admin",
  role: "admin",
};

const MEMBER_ACTOR: AuthenticatedActor = {
  id: "user-member",
  email: "member@example.com",
  name: "Member",
  role: "user",
};

type CapturedQuery = {
  sql: string;
  params: unknown[];
};

function createMockPgDatabase(): {
  database: UsageBreakdownDatabase;
  queries: CapturedQuery[];
} {
  const queries: CapturedQuery[] = [];
  const database: UsageBreakdownDatabase = {
    $client: {
      unsafe: (async (query: string, params: unknown[] = []) => {
        queries.push({ sql: query, params: [...params] });
        return [];
      }) as unknown as Database["$client"]["unsafe"],
    },
  };
  return { database, queries };
}

describe("createPgUsageBreakdownStorage.listEventsSince SQL pushdown", () => {
  test("two-argument call omits upper bounds and LIMIT while preserving ORDER BY created_at DESC", async () => {
    const { database, queries } = createMockPgDatabase();
    const storage = createPgUsageBreakdownStorage(database);

    await storage.listEventsSince("user-1", "2026-06-01T00:00:00.000Z");

    expect(queries).toHaveLength(1);
    const captured = queries[0];
    expect(captured).toBeDefined();
    expect(captured?.sql).toContain(
      "WHERE owner_user_id = $1 AND created_at >= $2",
    );
    expect(captured?.sql).toContain("ORDER BY created_at DESC");
    expect(captured?.sql).not.toContain("created_at < ");
    expect(captured?.sql).not.toContain("created_at <= ");
    expect(captured?.sql).not.toContain("LIMIT");
    expect(captured?.params).toEqual(["user-1", "2026-06-01T00:00:00.000Z"]);
  });

  test("appends parameterized beforeIso, untilIso, and LIMIT clauses", async () => {
    const { database, queries } = createMockPgDatabase();
    const storage = createPgUsageBreakdownStorage(database);

    await storage.listEventsSince("user-1", "2026-06-01T00:00:00.000Z", {
      beforeIso: "2026-06-12T00:00:00.000Z",
      untilIso: "2026-06-10T23:59:59.999Z",
      limit: 51,
    });

    expect(queries).toHaveLength(1);
    const captured = queries[0];
    expect(captured).toBeDefined();
    expect(captured?.sql).toContain(
      "WHERE owner_user_id = $1 AND created_at >= $2 AND created_at < $3 AND created_at <= $4",
    );
    expect(captured?.sql).toContain("ORDER BY created_at DESC");
    expect(captured?.sql).toContain("LIMIT $5");
    expect(captured?.params).toEqual([
      "user-1",
      "2026-06-01T00:00:00.000Z",
      "2026-06-12T00:00:00.000Z",
      "2026-06-10T23:59:59.999Z",
      51,
    ]);
  });

  test("ignores invalid or non-positive limit values and blank timestamp options", async () => {
    const invalidLimits = [
      0,
      -1,
      -100,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];

    for (const limit of invalidLimits) {
      const { database, queries } = createMockPgDatabase();
      const storage = createPgUsageBreakdownStorage(database);
      await storage.listEventsSince("user-1", "2026-06-01T00:00:00.000Z", {
        beforeIso: "   ",
        untilIso: "",
        limit,
      });

      expect(queries).toHaveLength(1);
      expect(queries[0]?.sql).not.toContain("LIMIT");
      expect(queries[0]?.sql).not.toContain("created_at < ");
      expect(queries[0]?.sql).not.toContain("created_at <= ");
      expect(queries[0]?.params).toEqual([
        "user-1",
        "2026-06-01T00:00:00.000Z",
      ]);
    }
  });
});

describe("usage routes SQL pushdown regression", () => {
  test("GET /extended pushes untilIso (inclusive end-of-day) and paged LIMIT into SQL", async () => {
    const { database, queries } = createMockPgDatabase();
    const service = createUsageBreakdownService(
      createPgUsageBreakdownStorage(database),
      { now: () => FIXED_NOW_MS },
    );
    const app = service.routes(createRequireActor(ADMIN_ACTOR));

    const resWithUntil = await app.request(
      "/extended?since=2026-06-01&until=2026-06-10",
    );
    expect(resWithUntil.status).toBe(200);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain("created_at <= $3");
    expect(queries[0]?.sql).toContain("ORDER BY created_at DESC, id DESC");
    expect(queries[0]?.sql).toContain("LIMIT $4");
    expect(queries[0]?.params).toEqual([
      ADMIN_ACTOR.id,
      "2026-06-01T00:00:00.000Z",
      "2026-06-10T23:59:59.999Z",
      5_000,
    ]);

    const resWithoutUntil = await app.request("/extended?days=7");
    expect(resWithoutUntil.status).toBe(200);
    expect(queries).toHaveLength(2);
    expect(queries[1]?.sql).not.toContain("created_at <= ");
    expect(queries[1]?.sql).toContain("LIMIT $3");
    expect(queries[1]?.params[2]).toBe(5_000);
  });

  test("GET /detail pushes strict beforeIso and LIMIT (limit + 1) into SQL", async () => {
    const { database, queries } = createMockPgDatabase();
    const service = createUsageBreakdownService(
      createPgUsageBreakdownStorage(database),
      { now: () => FIXED_NOW_MS },
    );
    const app = service.routes(createRequireActor(MEMBER_ACTOR));

    const resWithBefore = await app.request(
      "/detail?limit=25&before=2026-06-10T12:00:00.000Z",
    );
    expect(resWithBefore.status).toBe(200);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain("created_at < $3");
    expect(queries[0]?.sql).toContain("ORDER BY created_at DESC");
    expect(queries[0]?.sql).toContain("LIMIT $4");
    expect(queries[0]?.params).toEqual([
      MEMBER_ACTOR.id,
      new Date(FIXED_NOW_MS - 90 * 86_400_000).toISOString(),
      "2026-06-10T12:00:00.000Z",
      26,
    ]);

    const resDefault = await app.request("/detail");
    expect(resDefault.status).toBe(200);
    expect(queries).toHaveLength(2);
    expect(queries[1]?.sql).not.toContain("created_at < ");
    expect(queries[1]?.sql).toContain("LIMIT $3");
    expect(queries[1]?.params[2]).toBe(51);
  });

  test("GET /export.csv streams pages with untilIso and paged LIMIT into SQL", async () => {
    const { database, queries } = createMockPgDatabase();
    const service = createUsageBreakdownService(
      createPgUsageBreakdownStorage(database),
      { now: () => FIXED_NOW_MS },
    );
    const app = service.routes(createRequireActor(ADMIN_ACTOR));

    const resWithUntil = await app.request(
      "/export.csv?since=2026-06-01&until=2026-06-10",
    );
    expect(resWithUntil.status).toBe(200);
    await resWithUntil.text();
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain("created_at <= $3");
    expect(queries[0]?.sql).toContain("ORDER BY created_at DESC, id DESC");
    expect(queries[0]?.sql).toContain("LIMIT $4");
    expect(queries[0]?.params).toEqual([
      ADMIN_ACTOR.id,
      "2026-06-01T00:00:00.000Z",
      "2026-06-10T23:59:59.999Z",
      2_000,
    ]);

    const resWithoutUntil = await app.request("/export.csv?days=14");
    expect(resWithoutUntil.status).toBe(200);
    await resWithoutUntil.text();
    expect(queries).toHaveLength(2);
    expect(queries[1]?.sql).not.toContain("created_at <= ");
    expect(queries[1]?.sql).toContain("LIMIT $3");
    expect(queries[1]?.params[2]).toBe(2_000);
  });
});

function registerBehaviorSuite(
  label: string,
  createStorage: () => Promise<UsageBreakdownStorage>,
): void {
  describe(`usage breakdown routes & storage parity (${label})`, () => {
    let storage: UsageBreakdownStorage;

    beforeAll(async () => {
      storage = await createStorage();
      await storage.ensure();

      const timestamps = [
        "2026-06-05T10:00:00.000Z",
        "2026-06-08T12:00:00.000Z",
        "2026-06-10T23:59:59.999Z",
        "2026-06-11T00:00:00.000Z",
        "2026-06-14T18:30:00.000Z",
      ];
      for (const [index, ts] of timestamps.entries()) {
        await storage.insertEvent({
          ownerUserId: ADMIN_ACTOR.id,
          kind: "chat",
          modelId: `model-${index + 1}`,
          inputTokens: 100 * (index + 1),
          outputTokens: 50 * (index + 1),
          durationMs: 120 + index * 10,
          createdAt: new Date(ts),
          provider: "openai",
          scenario: "chat",
        });
      }
    }, 30_000);

    test("/detail paginates with strict < before cursor and accurate hasMore", async () => {
      const service = createUsageBreakdownService(storage, {
        now: () => FIXED_NOW_MS,
      });
      const app = service.routes(createRequireActor(ADMIN_ACTOR));

      const page1Res = await app.request("/detail?limit=2");
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as {
        events: { createdAt: string; modelId: string }[];
        hasMore: boolean;
      };
      expect(page1.events.map((e) => e.createdAt)).toEqual([
        "2026-06-14T18:30:00.000Z",
        "2026-06-11T00:00:00.000Z",
      ]);
      expect(page1.hasMore).toBe(true);

      const cursor1 = page1.events[1]?.createdAt ?? "";
      const page2Res = await app.request(
        `/detail?limit=2&before=${encodeURIComponent(cursor1)}`,
      );
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as {
        events: { createdAt: string }[];
        hasMore: boolean;
      };
      expect(page2.events.map((e) => e.createdAt)).toEqual([
        "2026-06-10T23:59:59.999Z",
        "2026-06-08T12:00:00.000Z",
      ]);
      expect(page2.hasMore).toBe(true);

      const cursor2 = page2.events[1]?.createdAt ?? "";
      const page3Res = await app.request(
        `/detail?limit=2&before=${encodeURIComponent(cursor2)}`,
      );
      expect(page3Res.status).toBe(200);
      const page3 = (await page3Res.json()) as {
        events: { createdAt: string }[];
        hasMore: boolean;
      };
      expect(page3.events.map((e) => e.createdAt)).toEqual([
        "2026-06-05T10:00:00.000Z",
      ]);
      expect(page3.hasMore).toBe(false);

      // Inverted range (before earlier than 90-day sinceIso) returns empty list cleanly
      const invertedRes = await app.request(
        "/detail?limit=2&before=2025-01-01T00:00:00.000Z",
      );
      expect(invertedRes.status).toBe(200);
      const inverted = (await invertedRes.json()) as {
        events: unknown[];
        hasMore: boolean;
      };
      expect(inverted.events).toEqual([]);
      expect(inverted.hasMore).toBe(false);
    });

    test("/extended preserves inclusive end-of-day until=YYYY-MM-DD, ISO until, and inverted ranges", async () => {
      const service = createUsageBreakdownService(storage, {
        now: () => FIXED_NOW_MS,
      });
      const app = service.routes(createRequireActor(ADMIN_ACTOR));

      // YYYY-MM-DD includes 2026-06-10T23:59:59.999Z and excludes 2026-06-11T00:00:00.000Z
      const dayRes = await app.request(
        "/extended?since=2026-06-08&until=2026-06-10",
      );
      expect(dayRes.status).toBe(200);
      const dayBody = (await dayRes.json()) as {
        window: { eventCount: number; truncated: boolean };
      };
      expect(dayBody.window.eventCount).toBe(2);
      expect(dayBody.window.truncated).toBe(false);

      // Exact ISO until excludes 2026-06-10T23:59:59.999Z
      const isoRes = await app.request(
        "/extended?since=2026-06-08T00:00:00.000Z&until=2026-06-10T12:00:00.000Z",
      );
      expect(isoRes.status).toBe(200);
      const isoBody = (await isoRes.json()) as {
        window: { eventCount: number; truncated: boolean };
      };
      expect(isoBody.window.eventCount).toBe(1);
      expect(isoBody.window.truncated).toBe(false);

      // Inverted range since > until returns 0 events
      const invertedRes = await app.request(
        "/extended?since=2026-06-14&until=2026-06-05",
      );
      expect(invertedRes.status).toBe(200);
      const invertedBody = (await invertedRes.json()) as {
        window: { eventCount: number; truncated: boolean };
      };
      expect(invertedBody.window.eventCount).toBe(0);
      expect(invertedBody.window.truncated).toBe(false);
    });

    test("/export.csv respects date bounds, keeps admin authorization, and handles inverted ranges", async () => {
      const service = createUsageBreakdownService(storage, {
        now: () => FIXED_NOW_MS,
      });

      const memberApp = service.routes(createRequireActor(MEMBER_ACTOR));
      const forbiddenRes = await memberApp.request("/export.csv");
      expect(forbiddenRes.status).toBe(403);

      const adminApp = service.routes(createRequireActor(ADMIN_ACTOR));
      const boundedRes = await adminApp.request(
        "/export.csv?since=2026-06-08&until=2026-06-10",
      );
      expect(boundedRes.status).toBe(200);
      const csv = await boundedRes.text();
      const lines = csv.trim().split("\r\n");
      expect(lines).toHaveLength(3); // header + 2 rows
      expect(lines[0]).toContain("created_at,kind,scenario");
      expect(lines[1]).toStartWith("2026-06-10T23:59:59.999Z,");
      expect(lines[2]).toStartWith("2026-06-08T12:00:00.000Z,");

      const invertedRes = await adminApp.request(
        "/export.csv?since=2026-06-14&until=2026-06-05",
      );
      expect(invertedRes.status).toBe(200);
      const invertedLines = (await invertedRes.text()).trim().split("\r\n");
      expect(invertedLines).toHaveLength(1); // header only
    });

    test("listEventsSince ignores non-positive/invalid limits and supports 2-arg service.breakdown", async () => {
      const all = await storage.listEventsSince(
        ADMIN_ACTOR.id,
        "2026-06-01T00:00:00.000Z",
        { limit: 0 },
      );
      expect(all).toHaveLength(5);

      const negative = await storage.listEventsSince(
        ADMIN_ACTOR.id,
        "2026-06-01T00:00:00.000Z",
        { limit: -5 },
      );
      expect(negative).toHaveLength(5);

      const service = createUsageBreakdownService(storage, {
        now: () => FIXED_NOW_MS,
      });
      const breakdown = await service.breakdown(
        ADMIN_ACTOR.id,
        "UTC",
        FIXED_NOW_MS,
      );
      expect(breakdown.last30Days.totals.requests).toBe(5);
    });
  });
}

registerBehaviorSuite("memory", async () =>
  createMemoryUsageBreakdownStorage({ now: () => FIXED_NOW_MS }),
);

let closePgliteDb: (() => Promise<void>) | null = null;
registerBehaviorSuite("pglite", async () => {
  const handle = await createPgliteDatabase("pglite://memory");
  closePgliteDb = handle.close;
  return createPgUsageBreakdownStorage(handle.db, { now: () => FIXED_NOW_MS });
});

afterAll(async () => {
  if (closePgliteDb) {
    await closePgliteDb();
    closePgliteDb = null;
  }
});

describe("large dataset (50,000 events) bounded transfer and truncation", () => {
  const TOTAL_EVENTS = 50_000;
  let storage: UsageBreakdownStorage;
  let lastReturnedRows = 0;
  let lastOptions: ListUsageEventsOptions | undefined;

  beforeAll(async () => {
    const baseStorage = createMemoryUsageBreakdownStorage({
      now: () => FIXED_NOW_MS,
    });
    for (let i = 0; i < TOTAL_EVENTS; i += 1) {
      await baseStorage.insertEvent({
        ownerUserId: ADMIN_ACTOR.id,
        kind: "chat",
        modelId: "gpt-4o-mini",
        inputTokens: 100,
        outputTokens: 50,
        durationMs: 100 + (i % 50),
        createdAt: FIXED_NOW_MS - i * 1000,
      });
    }
    storage = {
      ensure: () => baseStorage.ensure(),
      insertEvent: (input) => baseStorage.insertEvent(input),
      async listEventsSince(ownerUserId, sinceIso, options) {
        lastOptions = options;
        const rows = await baseStorage.listEventsSince(
          ownerUserId,
          sinceIso,
          options,
        );
        lastReturnedRows = rows.length;
        return rows;
      },
    };
  }, 30_000);

  test("/extended pages through all 50,000 events and reports no truncation at the cap", async () => {
    const service = createUsageBreakdownService(storage, {
      now: () => FIXED_NOW_MS,
    });
    const app = service.routes(createRequireActor(ADMIN_ACTOR));

    const res = await app.request("/extended?days=30");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      window: { eventCount: number; truncated: boolean };
    };
    expect(lastOptions?.limit).toBe(5_001);
    expect(lastReturnedRows).toBe(5_000);
    expect(body.window.eventCount).toBe(50_000);
    expect(body.window.truncated).toBe(false);

    // Exact 10,000 events window sets truncated=false
    const exactSince = new Date(FIXED_NOW_MS - 9_999 * 1000).toISOString();
    const exactRes = await app.request(
      `/extended?since=${encodeURIComponent(exactSince)}`,
    );
    expect(exactRes.status).toBe(200);
    const exactBody = (await exactRes.json()) as {
      window: { eventCount: number; truncated: boolean };
    };
    expect(exactBody.window.eventCount).toBe(10_000);
    expect(exactBody.window.truncated).toBe(false);
  }, 30_000);

  test("/detail fetches only limit + 1 rows out of 50,000", async () => {
    const service = createUsageBreakdownService(storage, {
      now: () => FIXED_NOW_MS,
    });
    const app = service.routes(createRequireActor(ADMIN_ACTOR));

    const res = await app.request("/detail?limit=50");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      events: unknown[];
      hasMore: boolean;
    };
    expect(lastOptions?.limit).toBe(51);
    expect(lastReturnedRows).toBe(51);
    expect(body.events).toHaveLength(50);
    expect(body.hasMore).toBe(true);
  });

  test("/export.csv streams all 50,000 rows in pages instead of truncating at 20,000", async () => {
    const service = createUsageBreakdownService(storage, {
      now: () => FIXED_NOW_MS,
    });
    const app = service.routes(createRequireActor(ADMIN_ACTOR));

    const res = await app.request("/export.csv?days=30");
    expect(res.status).toBe(200);
    const csv = await res.text();
    const lineCount = csv.trim().split("\r\n").length;
    expect(lastOptions?.limit).toBe(2_000);
    expect(lineCount).toBe(50_001); // 1 header + 50,000 data rows
  }, 30_000);
});

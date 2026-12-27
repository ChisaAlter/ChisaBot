import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import type { Database } from "../src/db/client";
import {
  createMemoryUsageBreakdownStorage,
  createPgUsageBreakdownStorage,
  createUsageBreakdownService,
  type UsageBreakdownDatabase,
} from "../src/quotas/usage-breakdown";

const FIXED_NOW_MS = Date.parse("2026-12-27T04:00:00.000Z");

const OWNER: AuthenticatedActor = {
  id: "user-owner",
  email: "owner@example.com",
  name: "Owner",
  role: "user",
};

const requireOwner: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  context.set("actor", OWNER);
  await next();
};

const ADMIN: AuthenticatedActor = { ...OWNER, role: "admin" };

const requireAdmin: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  context.set("actor", ADMIN);
  await next();
};

type CapturedQuery = { sql: string; params: unknown[] };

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

async function seedEvents(
  service: ReturnType<typeof createUsageBreakdownService>,
) {
  const base = FIXED_NOW_MS - 3_600_000;
  await service.record({
    ownerUserId: OWNER.id,
    kind: "chat",
    modelId: "model-a",
    provider: "openai",
    agentId: "bot-a",
    inputTokens: 1_000,
    outputTokens: 100,
    createdAt: base,
  });
  await service.record({
    ownerUserId: OWNER.id,
    kind: "chat",
    modelId: "model-b",
    provider: "anthropic",
    agentId: "bot-b",
    inputTokens: 2_000,
    outputTokens: 200,
    createdAt: base + 1_000,
  });
  await service.record({
    ownerUserId: OWNER.id,
    kind: "summary",
    modelId: "model-b",
    provider: "anthropic",
    agentId: "bot-b",
    inputTokens: 300,
    outputTokens: 30,
    createdAt: base + 2_000,
  });
}

describe("usage view agent (slot) filter", () => {
  test("GET /extended?agentId=... aggregates only that bot's events", async () => {
    const storage = createMemoryUsageBreakdownStorage({ now: () => FIXED_NOW_MS });
    const service = createUsageBreakdownService(storage, { now: () => FIXED_NOW_MS });
    await seedEvents(service);
    const app = service.routes(requireOwner);

    const all = await app.request("/extended?days=7");
    expect(all.status).toBe(200);
    const allBody = (await all.json()) as {
      analytics: { summary: { requests: number } };
      window: { eventCount: number; agentId?: string };
    };
    expect(allBody.analytics.summary.requests).toBe(3);
    expect(allBody.window.agentId).toBeUndefined();

    const filtered = await app.request("/extended?days=7&agentId=bot-b");
    expect(filtered.status).toBe(200);
    const filteredBody = (await filtered.json()) as {
      analytics: {
        summary: { requests: number; inputTokens: number };
        byAgent: { key: string; requests: number }[];
      };
      window: { eventCount: number; agentId?: string };
    };
    expect(filteredBody.analytics.summary.requests).toBe(2);
    expect(filteredBody.analytics.summary.inputTokens).toBe(2_300);
    expect(filteredBody.analytics.byAgent.map((b) => b.key)).toEqual(["bot-b"]);
    expect(filteredBody.window.eventCount).toBe(2);
    expect(filteredBody.window.agentId).toBe("bot-b");

    // 空白 agentId 视为不筛选
    const blank = await app.request("/extended?days=7&agentId=%20%20");
    const blankBody = (await blank.json()) as { analytics: { summary: { requests: number } } };
    expect(blankBody.analytics.summary.requests).toBe(3);
  });

  test("GET /detail and /export.csv honor the same agent filter", async () => {
    const storage = createMemoryUsageBreakdownStorage({ now: () => FIXED_NOW_MS });
    const service = createUsageBreakdownService(storage, { now: () => FIXED_NOW_MS });
    await seedEvents(service);
    const app = service.routes(requireOwner);

    const detail = await app.request("/detail?limit=10&agentId=bot-a");
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      events: { agentId: string; modelId: string }[];
    };
    expect(detailBody.events).toHaveLength(1);
    expect(detailBody.events[0]?.agentId).toBe("bot-a");
    expect(detailBody.events[0]?.modelId).toBe("model-a");

    const adminApp = service.routes(requireAdmin);
    const csv = await adminApp.request("/export.csv?days=7&agentId=bot-b");
    expect(csv.status).toBe(200);
    const csvText = await csv.text();
    const lines = csvText.trim().split("\r\n");
    expect(lines.length).toBe(3); // header + 2 bot-b events
    expect(csvText).toContain("model-b");
    expect(csvText).not.toContain("model-a");
  });

  test("Postgres listEventsSince pushes agent_id into SQL with an indexed predicate", async () => {
    const { database, queries } = createMockPgDatabase();
    const storage = createPgUsageBreakdownStorage(database);

    await storage.listEventsSince("user-1", "2026-12-01T00:00:00.000Z", {
      agentId: "bot-a",
      limit: 50,
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain("agent_id = $3");
    expect(queries[0]?.sql).toContain("ORDER BY created_at DESC, id DESC");
    expect(queries[0]?.sql).toContain("LIMIT $4");
    expect(queries[0]?.params).toEqual([
      "user-1",
      "2026-12-01T00:00:00.000Z",
      "bot-a",
      50,
    ]);

    await storage.listEventsSince("user-1", "2026-12-01T00:00:00.000Z");
    expect(queries[1]?.sql).not.toContain("agent_id =");
  });

  test("GET /detail passes agentId through to SQL pushdown", async () => {
    const { database, queries } = createMockPgDatabase();
    const service = createUsageBreakdownService(
      createPgUsageBreakdownStorage(database),
      { now: () => FIXED_NOW_MS },
    );
    const app = service.routes(requireOwner);
    const response = await app.request("/detail?agentId=bot-b&before=2026-12-26T00:00:00.000Z");
    expect(response.status).toBe(200);
    expect(queries[0]?.sql).toContain("agent_id = $4");
    expect(queries[0]?.params[3]).toBe("bot-b");
  });
});

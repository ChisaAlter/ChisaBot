import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import {
  createMemoryUsageBreakdownStorage,
  createUsageBreakdownService,
} from "../src/quotas/usage-breakdown";

const ADMIN: AuthenticatedActor = {
  id: "user-admin",
  email: "admin@example.com",
  name: "Admin",
  role: "admin",
};

const requireAdmin: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  context.set("actor", ADMIN);
  await next();
};

describe("PERF-08 usage export and analytics pagination", () => {
  test("CSV export streams every event across pages without truncation", async () => {
    const storage = createMemoryUsageBreakdownStorage({
      now: () => Date.parse("2026-12-20T00:00:00.000Z"),
    });
    await storage.ensure();
    const total = 2_500;
    const base = Date.parse("2026-12-01T00:00:00.000Z");
    for (let index = 0; index < total; index += 1) {
      await storage.insertEvent({
        ownerUserId: ADMIN.id,
        kind: "chat",
        modelId: "gpt-test",
        inputTokens: 10,
        outputTokens: 5,
        createdAt: base + index * 1_000,
      });
    }
    const service = createUsageBreakdownService(storage, {
      now: () => Date.parse("2026-12-20T00:00:00.000Z"),
    });
    const app = service.routes(requireAdmin);
    const response = await app.request("/export.csv?days=30");
    expect(response.status).toBe(200);
    const csv = await response.text();
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toContain("created_at,kind,scenario");
    expect(lines).toHaveLength(total + 1);
    expect(new Set(lines.slice(1)).size).toBe(total);
  });

  test("extended analytics covers more than the old 10k cap and reports truncation accurately", async () => {
    const storage = createMemoryUsageBreakdownStorage({
      now: () => Date.parse("2026-12-20T00:00:00.000Z"),
    });
    await storage.ensure();
    const total = 10_050;
    const base = Date.parse("2026-12-01T00:00:00.000Z");
    for (let index = 0; index < total; index += 1) {
      await storage.insertEvent({
        ownerUserId: ADMIN.id,
        kind: "chat",
        modelId: "gpt-test",
        inputTokens: 1,
        outputTokens: 1,
        createdAt: base + index * 1_000,
      });
    }
    const service = createUsageBreakdownService(storage, {
      now: () => Date.parse("2026-12-20T00:00:00.000Z"),
    });
    const app = service.routes(requireAdmin);
    const response = await app.request("/extended?days=30");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      analytics: { summary: { requests: number } };
      window: { eventCount: number; truncated: boolean };
    };
    expect(body.window.eventCount).toBe(total);
    expect(body.window.truncated).toBe(false);
    expect(body.analytics.summary.requests).toBe(total);
  });
});

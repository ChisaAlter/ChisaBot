import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import type { PeopleStore } from "../src/people/store";
import { createQuotaRoutes } from "../src/quotas/routes";
import {
  createMemoryQuotaStorage,
  createQuotaService,
  type QuotaService,
} from "../src/quotas/service";
import {
  buildUsageAnalytics,
  buildUsageCsv,
  toUsageDetailRow,
} from "../src/quotas/usage-analytics";
import type { UsageEventRecord } from "../src/quotas/usage-breakdown";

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

function requireActor(
  actor: AuthenticatedActor,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", actor);
    await next();
  };
}

const jsonWriteBodyLimit = bodyLimit({
  maxSize: 2 * 1024,
  onError: (context) => context.json({ error: "请求体过大。" }, 413),
});

function makeEvent(
  overrides: Partial<UsageEventRecord> = {},
): UsageEventRecord {
  return {
    id: "evt-1",
    ownerUserId: "user-admin",
    createdAt: "2026-06-15T10:00:00.000Z",
    kind: "chat",
    scenario: "general",
    provider: "openai",
    agentId: "bot-main",
    modelId: "gpt-4o",
    effort: "medium",
    status: "ok",
    errorKind: "",
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    reasoningTokens: 500,
    durationMs: 250,
    ...overrides,
  };
}

describe("quotas/usage-analytics", () => {
  test("buildUsageAnalytics handles empty input cleanly", () => {
    const report = buildUsageAnalytics([]);
    expect(report.summary).toEqual({
      requests: 0,
      errors: 0,
      failureRate: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      costCoverage: 0,
      latency: { avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, samples: 0 },
    });
    expect(report.byProvider).toEqual([]);
    expect(report.byAgent).toEqual([]);
    expect(report.byScenario).toEqual([]);
    expect(report.byModel).toEqual([]);
    expect(report.byKind).toEqual([]);
  });

  test("buildUsageAnalytics computes costs, coverage, latency percentiles, fallback keys, and sorting", () => {
    const events: UsageEventRecord[] = [
      // gpt-4o: 1M in ($2.5) + 0.1M out ($1.0) = $3.50
      makeEvent({
        id: "e1",
        provider: "openai",
        agentId: "bot-a",
        scenario: "coding",
        modelId: "gpt-4o",
        durationMs: 100,
        status: "ok",
      }),
      // openai/gpt-4o-mini: 1M in ($0.15) + 1M out ($0.60) = $0.75
      makeEvent({
        id: "e2",
        provider: "openai",
        agentId: "bot-b",
        scenario: "",
        modelId: "openai/gpt-4o-mini",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        reasoningTokens: 0,
        durationMs: 400,
        status: "error",
        errorKind: "rate_limit",
      }),
      // unpriced custom model with 0 duration (excluded from latency samples)
      makeEvent({
        id: "e3",
        provider: "local",
        agentId: "",
        scenario: "coding",
        modelId: "my-unpriced-local-llm",
        inputTokens: 50_000,
        outputTokens: 10_000,
        reasoningTokens: 200,
        durationMs: 0,
        status: "ok",
      }),
      makeEvent({
        id: "e4",
        provider: "local",
        agentId: "bot-a",
        scenario: "coding",
        modelId: "gpt-4o-2024-11-20",
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        durationMs: 1_000,
        status: "ok",
      }),
    ];

    const report = buildUsageAnalytics(events);
    expect(report.summary.requests).toBe(4);
    expect(report.summary.errors).toBe(1);
    expect(report.summary.failureRate).toBeCloseTo(0.25, 6);
    expect(report.summary.inputTokens).toBe(2_050_000);
    expect(report.summary.outputTokens).toBe(1_110_000);
    expect(report.summary.reasoningTokens).toBe(700);
    // 3 of 4 events priced: $3.5 + $0.75 + $0 = $4.25
    expect(report.summary.costUsd).toBe(4.25);
    expect(report.summary.costCoverage).toBeCloseTo(0.75, 6);
    // Latency samples: [100, 400, 1000]
    expect(report.summary.latency).toEqual({
      avgMs: 500,
      p50Ms: 400,
      p95Ms: 1000,
      maxMs: 1000,
      samples: 3,
    });

    // Ties in request count sort lexicographically by key ("local" < "openai")
    expect(report.byProvider.map((b) => b.key)).toEqual(["local", "openai"]);
    expect(report.byScenario.map((b) => b.key)).toEqual([
      "coding",
      "（未标注）",
    ]);
    expect(report.byAgent.some((b) => b.key === "（未标注）")).toBe(true);
    const unpricedBucket = report.byModel.find(
      (b) => b.key === "my-unpriced-local-llm",
    );
    expect(unpricedBucket?.costUsd).toBeNull();
    expect(unpricedBucket?.costCoverage).toBe(0);
    expect(unpricedBucket?.avgDurationMs).toBe(0);
  });

  test("buildUsageCsv emits CRLF RFC4180 metadata-only CSV and toUsageDetailRow strips ownerUserId", () => {
    const priced = makeEvent({
      scenario: 'qa, "strict"\nline2',
      modelId: "gpt-4o",
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    const unpriced = makeEvent({
      id: "evt-2",
      modelId: "unknown-custom",
      inputTokens: 10,
      outputTokens: 20,
    });

    const csv = buildUsageCsv([priced, unpriced]);
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(csv).not.toContain("ownerUserId");
    expect(csv).not.toContain("prompt");
    // Escaped scenario cell with quotes, comma, and newline
    expect(csv).toContain('"qa, ""strict""\nline2"');
    // Priced cost = 2.500000, unpriced cost = empty trailing cell
    expect(csv).toContain(",2.500000\r\n");
    expect(csv).toContain(",10,20,500,250,\r\n");

    const projected = toUsageDetailRow(priced);
    expect("ownerUserId" in projected).toBe(false);
    expect(projected.id).toBe("evt-1");
    expect(projected.modelId).toBe("gpt-4o");
  });
});

describe("quotas/routes", () => {
  test("returns 503 when quotaService is unavailable or throws", async () => {
    const unavailableApp = createQuotaRoutes({
      requireUser: requireActor(ADMIN_ACTOR),
      jsonWriteBodyLimit,
    });

    expect((await unavailableApp.request("/api/me/quota")).status).toBe(503);
    expect((await unavailableApp.request("/api/admin/quotas")).status).toBe(
      503,
    );
    expect(
      (
        await unavailableApp.request("/api/admin/quotas/u-1", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dailyTokenLimit: 100 }),
        })
      ).status,
    ).toBe(503);

    const failingService: QuotaService = {
      async checkAdmission() {},
      async admit() {
        return null;
      },
      async recordUsage() {},
      async getQuota() {
        throw new Error("db down");
      },
      async setQuota() {
        throw new Error("db down");
      },
      async deleteQuota() {
        throw new Error("db down");
      },
      async listQuotasWithUsage() {
        throw new Error("db down");
      },
      async getUserSummary() {
        throw new Error("db down");
      },
    };
    const failingApp = createQuotaRoutes({
      requireUser: requireActor(ADMIN_ACTOR),
      jsonWriteBodyLimit,
      quotaService: failingService,
    });

    expect((await failingApp.request("/api/me/quota")).status).toBe(503);
    expect((await failingApp.request("/api/admin/quotas")).status).toBe(503);
    expect(
      (
        await failingApp.request("/api/admin/quotas/u-1", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dailyTokenLimit: 100 }),
        })
      ).status,
    ).toBe(503);
  });

  test("enforces admin authorization on admin quota routes", async () => {
    const quotaService = createQuotaService(createMemoryQuotaStorage());
    const memberApp = createQuotaRoutes({
      requireUser: requireActor(MEMBER_ACTOR),
      jsonWriteBodyLimit,
      quotaService,
    });

    const meRes = await memberApp.request("/api/me/quota");
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get("cache-control")).toBe("no-store");

    expect((await memberApp.request("/api/admin/quotas")).status).toBe(403);
    expect(
      (
        await memberApp.request("/api/admin/quotas/user-member", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dailyTokenLimit: 1000 }),
        })
      ).status,
    ).toBe(403);
  });

  test("lists merged quotas + people sorted by monthlyTotalTokens and falls back if peopleStore fails", async () => {
    const quotaService = createQuotaService(createMemoryQuotaStorage());
    await quotaService.setQuota({
      userId: "user-low",
      dailyTokenLimit: 5000,
      updatedBy: ADMIN_ACTOR.id,
    });
    await quotaService.recordUsage({
      userId: "user-high",
      model: "gpt-4o",
      inputTokens: 1000,
      outputTokens: 500,
    });
    await quotaService.recordUsage({
      userId: "user-low",
      model: "gpt-4o-mini",
      inputTokens: 100,
      outputTokens: 50,
    });

    const peopleStore = {
      async list() {
        return {
          people: [
            {
              id: "user-high",
              name: "High User",
              email: "high@example.com",
              role: "user" as const,
            },
            {
              id: "user-idle",
              name: "Idle User",
              email: "idle@example.com",
              role: "user" as const,
            },
          ],
        };
      },
    } as unknown as PeopleStore;

    const adminApp = createQuotaRoutes({
      requireUser: requireActor(ADMIN_ACTOR),
      jsonWriteBodyLimit,
      quotaService,
      peopleStore,
    });

    const listRes = await adminApp.request("/api/admin/quotas");
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const body = (await listRes.json()) as {
      quotas: Array<{
        userId: string;
        displayName?: string | null;
        usage: { monthlyTotalTokens: number; byModel: Array<{ model: string }> };
      }>;
    };
    // Sorted: user-high (1500), user-low (150), then 0-token users alphabetically: user-admin, user-idle
    expect(body.quotas.map((q) => q.userId)).toEqual([
      "user-high",
      "user-low",
      "user-admin",
      "user-idle",
    ]);
    expect(body.quotas[0]?.displayName).toBe("High User");
    expect(body.quotas[0]?.usage.byModel[0]?.model).toBe("gpt-4o");

    // When peopleStore throws, route still succeeds with quota/usage + current admin actor
    const degradedPeople = {
      async list() {
        throw new Error("people store unavailable");
      },
    } as unknown as PeopleStore;
    const degradedApp = createQuotaRoutes({
      requireUser: requireActor(ADMIN_ACTOR),
      jsonWriteBodyLimit,
      quotaService,
      peopleStore: degradedPeople,
    });
    const degradedRes = await degradedApp.request("/api/admin/quotas");
    expect(degradedRes.status).toBe(200);
    const degradedBody = (await degradedRes.json()) as {
      quotas: Array<{ userId: string }>;
    };
    expect(degradedBody.quotas.map((q) => q.userId)).toEqual([
      "user-high",
      "user-low",
      "user-admin",
    ]);
  });

  test("PUT /api/admin/quotas/:userId validates inputs, enforces bodyLimit, and persists quotas", async () => {
    const quotaService = createQuotaService(createMemoryQuotaStorage());
    const adminApp = createQuotaRoutes({
      requireUser: requireActor(ADMIN_ACTOR),
      jsonWriteBodyLimit,
      quotaService,
    });

    // Invalid JSON
    const invalidJson = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    expect(invalidJson.status).toBe(400);

    // Array body
    const arrayBody = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "[]",
    });
    expect(arrayBody.status).toBe(400);

    // Wrong field types
    const wrongType = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dailyTokenLimit: "1000" }),
    });
    expect(wrongType.status).toBe(400);

    const wrongBypass = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bypassAdmin: "yes" }),
    });
    expect(wrongBypass.status).toBe(400);

    // QuotaValidationError (negative / non-integer / > int32 for dailyRequestLimit)
    const negativeLimit = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dailyTokenLimit: -1 }),
    });
    expect(negativeLimit.status).toBe(400);

    const overflowReqLimit = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dailyRequestLimit: 2_147_483_648 }),
    });
    expect(overflowReqLimit.status).toBe(400);

    // Oversized body -> 413
    const hugeRes = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(3 * 1024) }),
    });
    expect(hugeRes.status).toBe(413);

    // Valid update -> 200 and persisted
    const validRes = await adminApp.request("/api/admin/quotas/u-1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dailyTokenLimit: 50_000,
        monthlyTokenLimit: 500_000,
        dailyRequestLimit: 25,
        bypassAdmin: false,
      }),
    });
    expect(validRes.status).toBe(200);
    const saved = (await validRes.json()) as {
      quota: {
        userId: string;
        dailyTokenLimit: number | null;
        monthlyTokenLimit: number | null;
        dailyRequestLimit: number | null;
        bypassAdmin: boolean;
        updatedBy: string;
      };
    };
    expect(saved.quota).toMatchObject({
      userId: "u-1",
      dailyTokenLimit: 50_000,
      monthlyTokenLimit: 500_000,
      dailyRequestLimit: 25,
      bypassAdmin: false,
      updatedBy: ADMIN_ACTOR.id,
    });

    // Verify GET /api/me/quota reflects projected usage for saved user
    await quotaService.recordUsage({
      userId: "u-1",
      model: "gpt-4o",
      inputTokens: 120,
      outputTokens: 80,
      cacheReadTokens: 40,
    });
    const u1App = createQuotaRoutes({
      requireUser: requireActor({
        id: "u-1",
        email: "u1@example.com",
        role: "user",
      }),
      jsonWriteBodyLimit,
      quotaService,
    });
    const meSummaryRes = await u1App.request("/api/me/quota");
    expect(meSummaryRes.status).toBe(200);
    const meSummary = (await meSummaryRes.json()) as {
      summary: {
        bypassed: boolean;
        usage: {
          dailyInputTokens: number;
          dailyOutputTokens: number;
          dailyCacheReadTokens: number;
          dailyTotalTokens: number;
          dailyRequests: number;
        };
      };
    };
    expect(meSummary.summary.bypassed).toBe(false);
    expect(meSummary.summary.usage.dailyInputTokens).toBe(120);
    expect(meSummary.summary.usage.dailyOutputTokens).toBe(80);
    expect(meSummary.summary.usage.dailyCacheReadTokens).toBe(40);
    expect(meSummary.summary.usage.dailyTotalTokens).toBe(200);
    expect(meSummary.summary.usage.dailyRequests).toBe(1);
  });
});

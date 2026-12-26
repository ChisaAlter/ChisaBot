import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createPgliteDatabase, type PgliteDatabaseHandle } from "../src/db/pglite-client";
import {
  aggregateUsageRows,
  createMemoryQuotaStorage,
  createPgQuotaStorage,
  createQuotaService,
  evaluateQuotaAdmission,
  QuotaExceededError,
  type QuotaService,
  type QuotaStorage,
  QuotaValidationError,
  type UserQuotaRecord,
  utcDateParts,
} from "../src/quotas/service";

const DAY_1_MS = Date.parse("2026-06-15T23:59:30.000Z");
const DAY_2_MS = Date.parse("2026-06-16T00:00:10.000Z");
const NEXT_MONTH_MS = Date.parse("2026-07-01T00:00:05.000Z");

describe("quotas/service pure helpers", () => {
  test("utcDateParts handles midnight, month rollover, and leap years", () => {
    const june15 = utcDateParts(DAY_1_MS);
    expect(june15).toEqual({
      day: "2026-06-15",
      month: "2026-06",
      resetAtUtc: "2026-06-16T00:00:00.000Z",
      nextMonthResetAtUtc: "2026-07-01T00:00:00.000Z",
    });

    // Cache hit within the same UTC day returns equivalent parts
    expect(utcDateParts(Date.parse("2026-06-15T00:00:00.000Z"))).toEqual(
      june15,
    );

    const leapFeb28 = utcDateParts(Date.parse("2028-02-28T12:00:00.000Z"));
    expect(leapFeb28.resetAtUtc).toBe("2028-02-29T00:00:00.000Z");
    expect(leapFeb28.nextMonthResetAtUtc).toBe("2028-03-01T00:00:00.000Z");

    const yearEnd = utcDateParts(Date.parse("2026-12-31T23:59:59.000Z"));
    expect(yearEnd.resetAtUtc).toBe("2027-01-01T00:00:00.000Z");
    expect(yearEnd.nextMonthResetAtUtc).toBe("2027-01-01T00:00:00.000Z");
  });

  test("aggregateUsageRows avoids double-counting cacheReadTokens, clamps negatives, and sorts byModel", () => {
    const agg = aggregateUsageRows(
      [
        {
          userId: "u1",
          day: "2026-06-14",
          model: "model-b",
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 80,
          requests: 2,
        },
        {
          userId: "u1",
          day: "2026-06-15",
          model: "model-a",
          inputTokens: 300,
          outputTokens: 200,
          cacheReadTokens: 150,
          requests: 3,
        },
        {
          userId: "u1",
          day: "2026-06-15",
          model: "model-b",
          inputTokens: -50,
          outputTokens: 10,
          cacheReadTokens: -5,
          requests: 1,
        },
      ],
      "2026-06-15",
    );

    expect(agg.daily).toEqual({
      inputTokens: 300,
      outputTokens: 210,
      cacheReadTokens: 150,
      totalTokens: 510,
      requests: 4,
    });
    expect(agg.monthly).toEqual({
      inputTokens: 400,
      outputTokens: 260,
      cacheReadTokens: 230,
      totalTokens: 660,
      requests: 6,
    });
    expect(agg.byModel.map((m) => m.model)).toEqual(["model-a", "model-b"]);
  });

  test("evaluateQuotaAdmission enforces priority (daily_requests -> daily_tokens -> monthly_tokens) and admin bypass", () => {
    const quota: UserQuotaRecord = {
      userId: "u1",
      dailyTokenLimit: 1000,
      monthlyTokenLimit: 2000,
      dailyRequestLimit: 5,
      bypassAdmin: true,
      updatedBy: "admin",
      updatedAt: "2026-06-15T00:00:00.000Z",
    };
    const overAll = aggregateUsageRows(
      [
        {
          userId: "u1",
          day: "2026-06-15",
          model: "gpt-4o",
          inputTokens: 1500,
          outputTokens: 1000,
          cacheReadTokens: 0,
          requests: 5,
        },
      ],
      "2026-06-15",
    );

    // No quota -> allowed
    expect(
      evaluateQuotaAdmission({
        quota: null,
        isAdmin: false,
        usage: overAll,
        now: DAY_1_MS,
      }),
    ).toEqual({ allowed: true, bypassed: false });

    // Admin with bypassAdmin=true -> bypassed
    expect(
      evaluateQuotaAdmission({
        quota,
        isAdmin: true,
        usage: overAll,
        now: DAY_1_MS,
      }),
    ).toEqual({ allowed: true, bypassed: true });

    // Admin with bypassAdmin=false -> enforced
    expect(
      evaluateQuotaAdmission({
        quota: { ...quota, bypassAdmin: false },
        isAdmin: true,
        usage: overAll,
        now: DAY_1_MS,
      }),
    ).toEqual({
      allowed: false,
      limitType: "daily_requests",
      used: 5,
      limit: 5,
      resetAtUtc: "2026-06-16T00:00:00.000Z",
    });

    // When requests under limit, daily_tokens triggers next
    const overTokens = aggregateUsageRows(
      [
        {
          userId: "u1",
          day: "2026-06-15",
          model: "gpt-4o",
          inputTokens: 600,
          outputTokens: 400,
          cacheReadTokens: 0,
          requests: 2,
        },
      ],
      "2026-06-15",
    );
    expect(
      evaluateQuotaAdmission({
        quota,
        isAdmin: false,
        usage: overTokens,
        now: DAY_1_MS,
      }),
    ).toEqual({
      allowed: false,
      limitType: "daily_tokens",
      used: 1000,
      limit: 1000,
      resetAtUtc: "2026-06-16T00:00:00.000Z",
    });

    // When daily is under limit, monthly_tokens triggers with nextMonthResetAtUtc
    const overMonthly = aggregateUsageRows(
      [
        {
          userId: "u1",
          day: "2026-06-14",
          model: "gpt-4o",
          inputTokens: 1800,
          outputTokens: 200,
          cacheReadTokens: 0,
          requests: 2,
        },
      ],
      "2026-06-15",
    );
    expect(
      evaluateQuotaAdmission({
        quota,
        isAdmin: false,
        usage: overMonthly,
        now: DAY_1_MS,
      }),
    ).toEqual({
      allowed: false,
      limitType: "monthly_tokens",
      used: 2000,
      limit: 2000,
      resetAtUtc: "2026-07-01T00:00:00.000Z",
    });
  });
});

const closers: Array<() => Promise<void>> = [];

function registerQuotaBehaviorSuite(
  backendName: "memory" | "pglite",
  setup: {
    beforeAll?: () => Promise<void>;
    createStorage: () => Promise<QuotaStorage>;
  },
) {
  describe(`quotas/service (${backendName})`, () => {
    let service: QuotaService;

    if (setup.beforeAll) {
      beforeAll(setup.beforeAll);
    }

    beforeEach(async () => {
      const storage = await setup.createStorage();
      service = createQuotaService(storage);
    });

    test("CRUD quotas and validates invalid quota inputs", async () => {
      expect(await service.getQuota("u-crud")).toBeNull();
      const created = await service.setQuota({
        userId: "u-crud",
        dailyTokenLimit: 10_000,
        monthlyTokenLimit: 100_000,
        dailyRequestLimit: 50,
        bypassAdmin: false,
        updatedBy: "admin-1",
      });
      expect(created.dailyTokenLimit).toBe(10_000);
      expect(created.bypassAdmin).toBe(false);
      expect(await service.getQuota("u-crud")).toEqual(created);

      // Update overwrites existing row
      const updated = await service.setQuota({
        userId: "u-crud",
        dailyTokenLimit: null,
        monthlyTokenLimit: 200_000,
        dailyRequestLimit: 100,
        bypassAdmin: true,
        updatedBy: "admin-2",
      });
      expect(updated.dailyTokenLimit).toBeNull();
      expect(updated.monthlyTokenLimit).toBe(200_000);
      expect(updated.bypassAdmin).toBe(true);

      expect(await service.deleteQuota("u-crud")).toBe(true);
      expect(await service.deleteQuota("u-crud")).toBe(false);
      expect(await service.getQuota("u-crud")).toBeNull();

      await expect(
        service.setQuota({ userId: "   ", dailyTokenLimit: 100 }),
      ).rejects.toBeInstanceOf(QuotaValidationError);
      await expect(
        service.setQuota({ userId: "u-bad", dailyTokenLimit: -1 }),
      ).rejects.toBeInstanceOf(QuotaValidationError);
      await expect(
        service.setQuota({ userId: "u-bad", monthlyTokenLimit: 1.5 }),
      ).rejects.toBeInstanceOf(QuotaValidationError);
      await expect(
        service.setQuota({ userId: "u-bad", dailyRequestLimit: 2_147_483_648 }),
      ).rejects.toBeInstanceOf(QuotaValidationError);
    });

    test("admit reserves quota atomically and recordUsage settles delta or releases on failure", async () => {
      await service.setQuota({
        userId: "u-res",
        dailyTokenLimit: 1000,
        monthlyTokenLimit: 2000,
        dailyRequestLimit: 2,
        bypassAdmin: true,
      });

      // Reserve 1 request + ceil(400/4)=100 input + 300 output = 400 tokens
      const res1 = await service.admit({
        userId: "u-res",
        isAdmin: false,
        model: "gpt-4o",
        requestChars: 400,
        maxOutputTokens: 300,
        now: DAY_1_MS,
      });
      expect(res1).toEqual({
        userId: "u-res",
        day: "2026-06-15",
        model: "gpt-4o",
        inputTokens: 100,
        outputTokens: 300,
      });

      const midSummary = await service.getUserSummary("u-res", false, DAY_1_MS);
      expect(midSummary.usage.daily.totalTokens).toBe(400);
      expect(midSummary.usage.daily.requests).toBe(1);

      // Settle actual < reserved across UTC midnight: delta applies to reservation's original day ("2026-06-15")
      await service.recordUsage({
        userId: "u-res",
        model: "ignored-when-reservation-present",
        inputTokens: 80,
        outputTokens: 120,
        cacheReadTokens: 30,
        now: DAY_2_MS,
        reservation: res1 ?? undefined,
      });

      const afterDay1 = await service.getUserSummary("u-res", false, DAY_1_MS);
      expect(afterDay1.usage.daily.inputTokens).toBe(80);
      expect(afterDay1.usage.daily.outputTokens).toBe(120);
      expect(afterDay1.usage.daily.totalTokens).toBe(200);
      expect(afterDay1.usage.daily.cacheReadTokens).toBe(30);
      expect(afterDay1.usage.daily.requests).toBe(1);

      // Reserve a second call and simulate upstream failure -> releases reservation completely
      const res2 = await service.admit({
        userId: "u-res",
        isAdmin: false,
        model: "gpt-4o",
        requestChars: 400,
        maxOutputTokens: 500,
        now: DAY_1_MS,
      });
      expect(res2).not.toBeNull();
      await service.recordUsage({
        userId: "u-res",
        model: "gpt-4o",
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
        now: DAY_1_MS,
        reservation: res2 ?? undefined,
      });

      const afterRelease = await service.getUserSummary(
        "u-res",
        false,
        DAY_1_MS,
      );
      expect(afterRelease.usage.daily.totalTokens).toBe(200);
      expect(afterRelease.usage.daily.requests).toBe(1);
    });

    test("concurrent admit calls respect hard dailyRequestLimit and dailyTokenLimit without over-admission", async () => {
      await service.setQuota({
        userId: "u-race",
        dailyTokenLimit: 1000,
        monthlyTokenLimit: 5000,
        dailyRequestLimit: 2,
        bypassAdmin: false,
      });

      const results = await Promise.allSettled([
        service.admit({
          userId: "u-race",
          isAdmin: false,
          model: "gpt-4o",
          requestChars: 400,
          maxOutputTokens: 300,
          now: DAY_1_MS,
        }),
        service.admit({
          userId: "u-race",
          isAdmin: false,
          model: "gpt-4o",
          requestChars: 400,
          maxOutputTokens: 300,
          now: DAY_1_MS,
        }),
        service.admit({
          userId: "u-race",
          isAdmin: false,
          model: "gpt-4o",
          requestChars: 400,
          maxOutputTokens: 300,
          now: DAY_1_MS,
        }),
        service.admit({
          userId: "u-race",
          isAdmin: false,
          model: "gpt-4o",
          requestChars: 400,
          maxOutputTokens: 300,
          now: DAY_1_MS,
        }),
      ]);

      const admitted = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(admitted).toHaveLength(2);
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        if (r.status === "rejected") {
          expect(r.reason).toBeInstanceOf(QuotaExceededError);
          expect((r.reason as QuotaExceededError).limitType).toBe(
            "daily_requests",
          );
        }
      }

      const summary = await service.getUserSummary("u-race", false, DAY_1_MS);
      expect(summary.usage.daily.requests).toBe(2);
      expect(summary.usage.daily.totalTokens).toBe(800);
    });

    test("UTC day and month rollovers reset daily and monthly quotas accurately", async () => {
      await service.setQuota({
        userId: "u-roll",
        dailyTokenLimit: 500,
        monthlyTokenLimit: 800,
        dailyRequestLimit: 1,
        bypassAdmin: true,
      });

      await service.recordUsage({
        userId: "u-roll",
        model: "gpt-4o",
        inputTokens: 300,
        outputTokens: 200,
        now: DAY_1_MS,
      });

      // Blocked on Day 1
      await expect(
        service.checkAdmission("u-roll", false, DAY_1_MS),
      ).rejects.toBeInstanceOf(QuotaExceededError);

      // Admin bypassed when bypassAdmin=true
      expect(
        await service.admit({
          userId: "u-roll",
          isAdmin: true,
          model: "gpt-4o",
          now: DAY_1_MS,
        }),
      ).toBeNull();

      // Day 2 resets daily counters (500/800 monthly used -> admitted!)
      await expect(
        service.checkAdmission("u-roll", false, DAY_2_MS),
      ).resolves.toBeUndefined();
      await service.recordUsage({
        userId: "u-roll",
        model: "gpt-4o",
        inputTokens: 200,
        outputTokens: 100,
        now: DAY_2_MS,
      });

      // Monthly limit (800) reached on Day 2 -> blocked with monthly_tokens
      let caught: unknown;
      try {
        await service.checkAdmission("u-roll", false, DAY_2_MS);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(QuotaExceededError);
      expect((caught as QuotaExceededError).limitType).toBe("daily_requests");

      // Raise dailyRequestLimit so monthly_tokens is the active cap
      await service.setQuota({
        userId: "u-roll",
        dailyTokenLimit: 500,
        monthlyTokenLimit: 800,
        dailyRequestLimit: 10,
        bypassAdmin: true,
      });
      try {
        await service.checkAdmission("u-roll", false, DAY_2_MS);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(QuotaExceededError);
      expect((caught as QuotaExceededError).limitType).toBe("monthly_tokens");

      // Next month resets monthly usage -> allowed again
      await expect(
        service.checkAdmission("u-roll", false, NEXT_MONTH_MS),
      ).resolves.toBeUndefined();

      const list = await service.listQuotasWithUsage(DAY_2_MS);
      expect(list.map((r) => r.userId)).toEqual(["u-roll"]);
      expect(list[0]?.usage.monthly.totalTokens).toBe(800);
      expect(list[0]?.usage.daily.totalTokens).toBe(300);
    });
  });
}

registerQuotaBehaviorSuite("memory", {
  createStorage: async () => createMemoryQuotaStorage(),
});

let pgHandle: PgliteDatabaseHandle | null = null;
registerQuotaBehaviorSuite("pglite", {
  beforeAll: async () => {
    pgHandle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    closers.push(pgHandle.close);
  },
  createStorage: async () => {
    if (!pgHandle) throw new Error("PGlite handle not initialized");
    await pgHandle.db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_usage_ledger",
    );
    await pgHandle.db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_user_quotas",
    );
    return createPgQuotaStorage(pgHandle.db);
  },
});

afterAll(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

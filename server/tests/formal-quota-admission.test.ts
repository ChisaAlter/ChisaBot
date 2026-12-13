/**
 * 形式化状态机与属性测试：硬配额并发准入与预留结算（`server/src/quotas/service.ts`）
 *
 * 1. BFS 穷举模型检验：验证在日请求上限、日 Token 上限与月 Token 上限约束下，
 *    预留（admit）/ 正常结算（settle）/ 失败释放（release）/ UTC 跨日重置四类动作的
 *    任意组合均不会越过硬上限，且失败释放精确守恒额度；
 * 2. `fast-check` 属性测试：直接驱动生产 `createQuotaService(createMemoryQuotaStorage())`，
 *    验证随机交错与并发 `Promise.all` 准入不会超发请求数或突破已声明硬 Token 上限。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type ModelTransition,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  createMemoryQuotaStorage,
  createQuotaService,
  QuotaExceededError,
  type QuotaReservation,
} from "../src/quotas/service";

const MODEL_DAILY_REQ_LIMIT = 2;
const MODEL_DAILY_TOKEN_LIMIT = 4;
const MODEL_MONTHLY_TOKEN_LIMIT = 6;
const MODEL_RESERVE_COST = 2;

type QuotaModelState = {
  day: 0 | 1;
  dailyReqs: number;
  dailyTokens: number;
  monthlyTokens: number;
  /** In-flight reservations on day 0 grouped by exact reserved tokens (1 or 2). */
  inFlightDay0r1: number;
  inFlightDay0r2: number;
  /** In-flight reservations on day 1 grouped by exact reserved tokens (1 or 2). */
  inFlightDay1r1: number;
  inFlightDay1r2: number;
  capViolation: boolean;
  conservationViolation: boolean;
};

function canAdmit(s: Readonly<QuotaModelState>): boolean {
  return (
    s.dailyReqs < MODEL_DAILY_REQ_LIMIT &&
    s.dailyTokens < MODEL_DAILY_TOKEN_LIMIT &&
    s.monthlyTokens < MODEL_MONTHLY_TOKEN_LIMIT
  );
}

function buildQuotaTransitions(): ModelTransition<QuotaModelState>[] {
  return [
    {
      name: "admit",
      guard: (s) => canAdmit(s),
      apply: (s) => {
        const headroom = Math.max(
          0,
          Math.min(
            MODEL_DAILY_TOKEN_LIMIT - s.dailyTokens,
            MODEL_MONTHLY_TOKEN_LIMIT - s.monthlyTokens,
          ),
        );
        const reserved = Math.min(MODEL_RESERVE_COST, headroom);
        const dailyReqs = s.dailyReqs + 1;
        const dailyTokens = s.dailyTokens + reserved;
        const monthlyTokens = s.monthlyTokens + reserved;
        const capViolation =
          s.capViolation ||
          dailyReqs > MODEL_DAILY_REQ_LIMIT ||
          dailyTokens > MODEL_DAILY_TOKEN_LIMIT ||
          monthlyTokens > MODEL_MONTHLY_TOKEN_LIMIT;
        return {
          ...s,
          dailyReqs,
          dailyTokens,
          monthlyTokens,
          inFlightDay0r1:
            s.day === 0 && reserved === 1
              ? s.inFlightDay0r1 + 1
              : s.inFlightDay0r1,
          inFlightDay0r2:
            s.day === 0 && reserved === 2
              ? s.inFlightDay0r2 + 1
              : s.inFlightDay0r2,
          inFlightDay1r1:
            s.day === 1 && reserved === 1
              ? s.inFlightDay1r1 + 1
              : s.inFlightDay1r1,
          inFlightDay1r2:
            s.day === 1 && reserved === 2
              ? s.inFlightDay1r2 + 1
              : s.inFlightDay1r2,
          capViolation,
        };
      },
    },
    {
      name: "settle-half-day0",
      guard: (s) => s.inFlightDay0r2 > 0,
      apply: (s) => {
        // Actual = 1 token vs reserved = 2 (delta = -1); request remains 1
        const dailyTokens =
          s.day === 0 ? s.dailyTokens - 1 : s.dailyTokens;
        const monthlyTokens = s.monthlyTokens - 1;
        return {
          ...s,
          dailyTokens,
          monthlyTokens,
          inFlightDay0r2: s.inFlightDay0r2 - 1,
          conservationViolation:
            s.conservationViolation || dailyTokens < 0 || monthlyTokens < 0,
        };
      },
    },
    {
      name: "release-fail-day0-r2",
      guard: (s) => s.inFlightDay0r2 > 0,
      apply: (s) => {
        const nextDailyReqs = s.day === 0 ? s.dailyReqs - 1 : s.dailyReqs;
        const nextDailyTokens =
          s.day === 0 ? s.dailyTokens - 2 : s.dailyTokens;
        const nextMonthlyTokens = s.monthlyTokens - 2;
        const conservationViolation =
          s.conservationViolation ||
          nextDailyReqs < 0 ||
          nextDailyTokens < 0 ||
          nextMonthlyTokens < 0;
        return {
          ...s,
          dailyReqs: Math.max(0, nextDailyReqs),
          dailyTokens: Math.max(0, nextDailyTokens),
          monthlyTokens: Math.max(0, nextMonthlyTokens),
          inFlightDay0r2: s.inFlightDay0r2 - 1,
          conservationViolation,
        };
      },
    },
    {
      name: "settle-half-day1-r2",
      guard: (s) => s.inFlightDay1r2 > 0,
      apply: (s) => ({
        ...s,
        dailyTokens: s.dailyTokens - 1,
        monthlyTokens: s.monthlyTokens - 1,
        inFlightDay1r2: s.inFlightDay1r2 - 1,
        conservationViolation:
          s.conservationViolation ||
          s.dailyTokens - 1 < 0 ||
          s.monthlyTokens - 1 < 0,
      }),
    },
    {
      name: "release-fail-day1-r1",
      guard: (s) => s.inFlightDay1r1 > 0,
      apply: (s) => {
        const nextDailyReqs = s.dailyReqs - 1;
        const nextDailyTokens = s.dailyTokens - 1;
        const nextMonthlyTokens = s.monthlyTokens - 1;
        const conservationViolation =
          s.conservationViolation ||
          nextDailyReqs < 0 ||
          nextDailyTokens < 0 ||
          nextMonthlyTokens < 0;
        return {
          ...s,
          dailyReqs: Math.max(0, nextDailyReqs),
          dailyTokens: Math.max(0, nextDailyTokens),
          monthlyTokens: Math.max(0, nextMonthlyTokens),
          inFlightDay1r1: s.inFlightDay1r1 - 1,
          conservationViolation,
        };
      },
    },
    {
      name: "release-fail-day1-r2",
      guard: (s) => s.inFlightDay1r2 > 0,
      apply: (s) => {
        const nextDailyReqs = s.dailyReqs - 1;
        const nextDailyTokens = s.dailyTokens - 2;
        const nextMonthlyTokens = s.monthlyTokens - 2;
        const conservationViolation =
          s.conservationViolation ||
          nextDailyReqs < 0 ||
          nextDailyTokens < 0 ||
          nextMonthlyTokens < 0;
        return {
          ...s,
          dailyReqs: Math.max(0, nextDailyReqs),
          dailyTokens: Math.max(0, nextDailyTokens),
          monthlyTokens: Math.max(0, nextMonthlyTokens),
          inFlightDay1r2: s.inFlightDay1r2 - 1,
          conservationViolation,
        };
      },
    },
    {
      name: "utc-day-rollover",
      guard: (s) => s.day === 0,
      apply: (s) => ({
        ...s,
        day: 1,
        dailyReqs: 0,
        dailyTokens: 0,
      }),
    },
  ];
}

describe("formal/quota-admission", () => {
  test("BFS exhaustive verification proves hard cap compliance and failure release conservation", () => {
    const model: StateModel<QuotaModelState> = {
      name: "quota-admission-reservation",
      initial: () => ({
        day: 0,
        dailyReqs: 0,
        dailyTokens: 0,
        monthlyTokens: 0,
        inFlightDay0r1: 0,
        inFlightDay0r2: 0,
        inFlightDay1r1: 0,
        inFlightDay1r2: 0,
        capViolation: false,
        conservationViolation: false,
      }),
      canonicalize: (s) =>
        `${s.day}|${s.dailyReqs}|${s.dailyTokens}|${s.monthlyTokens}|${s.inFlightDay0r1}|${s.inFlightDay0r2}|${s.inFlightDay1r1}|${s.inFlightDay1r2}`,
      transitions: buildQuotaTransitions(),
      isTerminal: (s) =>
        s.day === 1 &&
        !canAdmit(s) &&
        s.inFlightDay0r1 === 0 &&
        s.inFlightDay0r2 === 0 &&
        s.inFlightDay1r1 === 0 &&
        s.inFlightDay1r2 === 0,
      invariants: [
        {
          name: "never-exceeds-daily-or-monthly-cap",
          check: (s) => !s.capViolation,
        },
        {
          name: "release-never-underflows-counters",
          check: (s) => !s.conservationViolation,
        },
        {
          name: "monthly-tokens-at-least-daily-tokens",
          check: (s) => s.monthlyTokens >= s.dailyTokens,
        },
      ],
    };

    const result = assertModelHolds(model, { maxStates: 20_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(20);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check property: production QuotaService enforces hard caps under interleaved admit/settle/release/rollover", async () => {
    type Action =
      | { kind: "admit"; requestChars: number; maxOutputTokens: number }
      | { kind: "settle"; ratio: number }
      | { kind: "fail" }
      | { kind: "nextDay" };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        kind: fc.constant("admit" as const),
        requestChars: fc.integer({ min: 4, max: 400 }),
        maxOutputTokens: fc.integer({ min: 10, max: 200 }),
      }),
      fc.record({
        kind: fc.constant("settle" as const),
        ratio: fc.double({ min: 0, max: 1, noNaN: true }),
      }),
      fc.record({ kind: fc.constant("fail" as const) }),
      fc.record({ kind: fc.constant("nextDay" as const) }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 50, max: 800 }),
        fc.integer({ min: 100, max: 1600 }),
        fc.array(actionArb, { minLength: 1, maxLength: 30 }),
        async (dailyReqLimit, dailyTokenLimit, monthlyTokenLimit, actions) => {
          const effectiveMonthlyLimit = Math.max(
            dailyTokenLimit,
            monthlyTokenLimit,
          );
          const service = createQuotaService(createMemoryQuotaStorage());
          const userId = "fc-quota-user";
          await service.setQuota({
            userId,
            dailyRequestLimit: dailyReqLimit,
            dailyTokenLimit,
            monthlyTokenLimit: effectiveMonthlyLimit,
            bypassAdmin: false,
          });

          let dayOffset = 0;
          const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
          const currentNow = () => baseMs + dayOffset * 86_400_000;
          const pending: QuotaReservation[] = [];

          for (const action of actions) {
            if (action.kind === "nextDay") {
              if (dayOffset < 20) dayOffset += 1;
              continue;
            }
            if (action.kind === "admit") {
              try {
                const reservation = await service.admit({
                  userId,
                  isAdmin: false,
                  model: "gpt-4o",
                  requestChars: action.requestChars,
                  maxOutputTokens: action.maxOutputTokens,
                  now: currentNow(),
                });
                expect(reservation).not.toBeNull();
                if (reservation) pending.push(reservation);
              } catch (err) {
                expect(err).toBeInstanceOf(QuotaExceededError);
              }
            } else if (action.kind === "settle" && pending.length > 0) {
              const reservation = pending.shift();
              if (!reservation) continue;
              const actualIn = Math.floor(
                reservation.inputTokens * action.ratio,
              );
              const actualOut = Math.floor(
                reservation.outputTokens * action.ratio,
              );
              await service.recordUsage({
                userId,
                model: reservation.model,
                inputTokens: actualIn,
                outputTokens: actualOut,
                now: currentNow(),
                reservation,
              });
            } else if (action.kind === "fail" && pending.length > 0) {
              const reservation = pending.shift();
              if (!reservation) continue;
              await service.recordUsage({
                userId,
                model: reservation.model,
                inputTokens: 0,
                outputTokens: 0,
                requests: 0,
                now: currentNow(),
                reservation,
              });
            }

            const summary = await service.getUserSummary(
              userId,
              false,
              currentNow(),
            );
            expect(summary.usage.daily.requests).toBeLessThanOrEqual(
              dailyReqLimit,
            );
            expect(summary.usage.daily.totalTokens).toBeLessThanOrEqual(
              dailyTokenLimit,
            );
            expect(summary.usage.monthly.totalTokens).toBeLessThanOrEqual(
              effectiveMonthlyLimit,
            );
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  test("fast-check property: concurrent admit bursts never exceed dailyRequestLimit or dailyTokenLimit", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 100, max: 500 }),
        fc.integer({ min: 2, max: 12 }),
        async (reqLimit, tokenLimit, concurrency) => {
          const service = createQuotaService(createMemoryQuotaStorage());
          const userId = "fc-burst-user";
          const now = Date.parse("2026-06-15T12:00:00.000Z");
          await service.setQuota({
            userId,
            dailyRequestLimit: reqLimit,
            dailyTokenLimit: tokenLimit,
            monthlyTokenLimit: tokenLimit * 2,
            bypassAdmin: false,
          });

          const settled = await Promise.allSettled(
            Array.from({ length: concurrency }, () =>
              service.admit({
                userId,
                isAdmin: false,
                model: "gpt-4o",
                requestChars: 200,
                maxOutputTokens: 100,
                now,
              }),
            ),
          );

          const admittedCount = settled.filter(
            (r) => r.status === "fulfilled",
          ).length;
          expect(admittedCount).toBeLessThanOrEqual(reqLimit);
          for (const r of settled) {
            if (r.status === "rejected") {
              expect(r.reason).toBeInstanceOf(QuotaExceededError);
            }
          }

          const summary = await service.getUserSummary(userId, false, now);
          expect(summary.usage.daily.requests).toBe(admittedCount);
          expect(summary.usage.daily.totalTokens).toBeLessThanOrEqual(
            tokenLimit,
          );
        },
      ),
      { numRuns: 50 },
    );
  });
});

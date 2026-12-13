import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  cooldownMs,
  coolingDown,
  fallbackLanguageModel,
  isQuotaError,
  isSubscriptionError,
  MAX_COOLDOWN_MS,
  resetModelCooldowns,
} from "../src/agents/model-fallback";

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1_000;

describe("formal model-fallback properties", () => {
  beforeEach(() => {
    resetModelCooldowns();
  });

  afterEach(() => {
    resetModelCooldowns();
  });

  test("isQuotaError and isSubscriptionError are strictly mutually exclusive for all status/message pairs", () => {
    const statusArb = fc.oneof(
      fc.constant(undefined),
      fc.constantFrom(400, 401, 402, 403, 404, 413, 422, 429, 500, 502, 503),
      fc.integer({ min: 100, max: 599 }),
    );
    const snippetArb = fc.oneof(
      fc.string({ maxLength: 60 }),
      fc.constantFrom(
        "Rate limit exceeded",
        "Daily free limit reached",
        "Insufficient quota for model",
        "Not included in your current plan",
        "Upgrade your subscription plan",
        "Plan does not include this model, quota limit reached",
        "403 forbidden: subscription required",
        "Too many requests",
        "Payment required",
      ),
    );

    fc.assert(
      fc.property(statusArb, snippetArb, (statusCode, message) => {
        const error = Object.assign(new Error(message), {
          ...(statusCode !== undefined ? { statusCode } : {}),
        });
        expect(isQuotaError(error) && isSubscriptionError(error)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  test("cooldownMs is always strictly positive and bounded by 24h across arbitrary retry hints", () => {
    const hintArb = fc.oneof(
      fc.string({ maxLength: 80 }),
      fc
        .tuple(
          fc.integer({ min: 0, max: 500 }),
          fc.integer({ min: 0, max: 500 }),
          fc.integer({ min: 0, max: 500 }),
        )
        .map(([h, m, s]) => `Try again in ${h}h ${m}m ${s}s`),
      fc
        .integer({ min: 0, max: 1_000_000 })
        .map((secs) => `Retry-After: ${secs}`),
    );
    const headerArb = fc.oneof(
      fc.constant(undefined),
      fc.integer({ min: -100, max: 200_000 }).map((n) => String(n)),
      fc.string({ maxLength: 20 }),
    );

    fc.assert(
      fc.property(hintArb, headerArb, (message, retryAfter) => {
        const error = Object.assign(new Error(message), {
          ...(retryAfter !== undefined
            ? { responseHeaders: { "retry-after": retryAfter } }
            : {}),
        });
        const ms = cooldownMs(error);
        expect(Number.isFinite(ms)).toBe(true);
        expect(ms).toBeGreaterThan(0);
        expect(ms).toBeLessThanOrEqual(TWENTY_FOUR_HOURS_MS);
      }),
      { numRuns: 300 },
    );
  });

  test("consecutive unavailable failures back off monotonically and never exceed MAX_COOLDOWN_MS", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 8 }),
        async (consecutiveCount) => {
          resetModelCooldowns();
          let now = 10_000_000;
          const recordedSeconds: number[] = [];

          const primary = {
            modelId: "prov/backoff-primary",
            doGenerate: async (_options?: unknown) => {
              throw Object.assign(new Error("Service unavailable"), {
                statusCode: 503,
              });
            },
          };
          const backup = {
            modelId: "prov/backoff-backup",
            doGenerate: async (_options?: unknown) => ({ text: "ok" }),
          };

          const wrapped = fallbackLanguageModel(primary, primary.modelId, {
            candidates: async () => ["prov/backoff-backup"],
            build: () => backup,
            now: () => now,
            firstOutputMs: 0,
            log: (entry) => {
              if (
                entry.event === "primary-unavailable" &&
                typeof entry.cooldownSeconds === "number"
              ) {
                recordedSeconds.push(entry.cooldownSeconds);
              }
            },
          });

          for (let i = 0; i < consecutiveCount; i++) {
            await wrapped.doGenerate({});
            // Advance past the recorded cooldown so next call probes primary again
            const lastSec = recordedSeconds[recordedSeconds.length - 1] ?? 1;
            now += (lastSec + 2) * 1_000;
          }

          expect(recordedSeconds).toHaveLength(consecutiveCount);
          const maxSeconds = Math.round(MAX_COOLDOWN_MS / 1_000);
          for (let i = 0; i < recordedSeconds.length; i++) {
            const cur = recordedSeconds[i] ?? -1;
            expect(cur).toBeGreaterThan(0);
            expect(cur).toBeLessThanOrEqual(maxSeconds);
            if (i > 0) {
              expect(cur).toBeGreaterThanOrEqual(recordedSeconds[i - 1] ?? 0);
            }
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  test("mid-stream failure after any emitted text chunk never cools primary or falls back", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ minLength: 1, maxLength: 16 }), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.string({ minLength: 1, maxLength: 40 }),
        async (deltas, errorMessage) => {
          resetModelCooldowns();
          let backupUsed = false;

          const primary = {
            modelId: "prov/mid-prop",
            doStream: async (_options?: unknown) => {
              let idx = 0;
              return {
                stream: new ReadableStream<{ type?: string; delta?: string }>({
                  pull(controller) {
                    if (idx < deltas.length) {
                      const delta = deltas[idx];
                      idx += 1;
                      if (delta !== undefined) {
                        controller.enqueue({
                          type: "text-delta",
                          delta,
                        });
                      }
                      return;
                    }
                    controller.error(new Error(errorMessage));
                  },
                }),
              };
            },
          };
          const backup = {
            modelId: "prov/mid-backup",
            doStream: async (_options?: unknown) => {
              backupUsed = true;
              return {
                stream: new ReadableStream({
                  start(c) {
                    c.close();
                  },
                }),
              };
            },
          };

          const wrapped = fallbackLanguageModel(primary, primary.modelId, {
            candidates: async () => ["prov/mid-backup"],
            build: () => backup,
            firstOutputMs: 500,
            log: () => {},
          });

          const { stream } = await wrapped.doStream({});
          const reader = stream.getReader();
          let caught: unknown;
          try {
            while (true) {
              const { done } = await reader.read();
              if (done) break;
            }
          } catch (err) {
            caught = err;
          }

          expect(caught).toBeInstanceOf(Error);
          expect((caught as Error).message).toBe(errorMessage);
          expect(backupUsed).toBe(false);
          expect(coolingDown("prov/mid-prop")).toBe(false);
        },
      ),
      { numRuns: 40 },
    );
  });
});

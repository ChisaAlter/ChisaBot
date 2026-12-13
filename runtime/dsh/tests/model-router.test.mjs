import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  ChisaModelRouter,
  MAX_MODEL_BREAKER_ENTRIES,
  ModelBreakers,
} from "../src/model-router.mjs";

describe("runtime/dsh ModelBreakers and ChisaModelRouter", () => {
  it("applies exponential cooldown backoff capped at maxMs, single-turn half-open probing, stale probe expiry, and 256 LRU eviction", () => {
    let now = 1_000_000;
    const breakers = new ModelBreakers(() => now, MAX_MODEL_BREAKER_ENTRIES);

    // 1st failure: 60s cooldown
    breakers.fail("p1", "TIMEOUT");
    assert.ok(breakers.cooling("p1"));
    assert.equal(breakers.cooling("p1").openUntil, now + 60_000);

    // Advance past 1st cooldown -> no longer cooling; probe marks single-turn half-open
    now += 60_000;
    assert.equal(breakers.cooling("p1"), undefined);
    breakers.probe("p1");
    // While probe is active (< 300s), other turns see it as cooling
    assert.ok(breakers.cooling("p1"));

    // Failure during probe doubles cooldown to 120s
    breakers.fail("p1", "SERVER");
    assert.equal(breakers.cooling("p1").openUntil, now + 120_000);

    // Repeated failures cap at 600s (maxMs)
    for (let i = 0; i < 6; i += 1) {
      now += 600_000;
      breakers.fail("p1", "RATE_LIMIT");
    }
    assert.equal(breakers.cooling("p1").openUntil, now + 600_000);

    // Stale probe (> 300_000ms) automatically clears probing flag
    now += 600_000;
    breakers.probe("p1");
    assert.ok(breakers.cooling("p1"));
    now += 300_000;
    assert.equal(breakers.cooling("p1"), undefined);

    // ok() clears the breaker completely
    breakers.ok("p1");
    assert.equal(breakers.entries.has("p1"), false);

    // 256-entry LRU eviction keeps most recently failed keys
    for (let i = 0; i < MAX_MODEL_BREAKER_ENTRIES + 5; i += 1) {
      breakers.fail(`k-${i}`, "SERVER");
    }
    assert.equal(breakers.entries.size, MAX_MODEL_BREAKER_ENTRIES);
    assert.equal(breakers.entries.has("k-0"), false);
    assert.equal(breakers.entries.has(`k-${MAX_MODEL_BREAKER_ENTRIES + 4}`), true);
  });

  it("ChisaModelRouter.bind selects healthy fallback when primary cools and validates candidates", () => {
    let now = 5_000_000;
    const router = new ChisaModelRouter({});
    router.breakers = new ModelBreakers(() => now);

    assert.throws(
      () => router.bind("bad", { primary: { provider: "chisabot", model: "x" } }, "r0"),
      /concrete provider and model/,
    );

    // Cool the primary model
    router.breakers.fail("openai\u0000gpt-5", "RATE_LIMIT");
    router.bind(
      "route-1",
      {
        primary: { provider: "openai", model: "gpt-5" },
        fallbacks: [
          { provider: "anthropic", model: "claude-sonnet" },
          { provider: "google", model: "gemini-pro" },
        ],
      },
      "run-1",
    );

    const bound = router.route("route-1");
    assert.equal(bound.index, 1);
    assert.equal(bound.candidates[bound.index].model, "claude-sonnet");
    assert.equal(bound.skipped.length, 1);
    assert.equal(bound.skipped[0].code, "MODEL_COOLING");

    // Once primary cools down, bind selects primary and arms half-open probe
    now += 60_000;
    router.bind(
      "route-2",
      {
        primary: { provider: "openai", model: "gpt-5" },
        fallbacks: [{ provider: "anthropic", model: "claude-sonnet" }],
      },
      "run-2",
    );
    const probed = router.route("route-2");
    assert.equal(probed.index, 0);
    // Second concurrent bind sees primary probing and fails over to fallback
    router.bind(
      "route-3",
      {
        primary: { provider: "openai", model: "gpt-5" },
        fallbacks: [{ provider: "anthropic", model: "claude-sonnet" }],
      },
      "run-3",
    );
    assert.equal(router.route("route-3").index, 1);
  });

  it("fast-check property: ModelBreakers never exceeds maxEntries or maxMs cooldown", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 4, max: 32 }),
        fc.array(
          fc.record({
            op: fc.constantFrom("fail", "probe", "ok", "tick"),
            key: fc.integer({ min: 0, max: 40 }),
            dt: fc.integer({ min: 1_000, max: 400_000 }),
          }),
          { minLength: 1, maxLength: 80 },
        ),
        (maxEntries, ops) => {
          let now = 10_000;
          const breakers = new ModelBreakers(() => now, maxEntries);
          for (const step of ops) {
            const key = `m-${step.key}`;
            if (step.op === "tick") {
              now += step.dt;
            } else if (step.op === "fail") {
              breakers.fail(key, "SERVER");
              const entry = breakers.entries.get(key);
              assert.ok(entry);
              assert.ok(entry.openUntil - now <= breakers.maxMs);
            } else if (step.op === "probe") {
              breakers.probe(key);
            } else {
              breakers.ok(key);
              assert.equal(breakers.entries.has(key), false);
            }
            assert.ok(breakers.entries.size <= maxEntries);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

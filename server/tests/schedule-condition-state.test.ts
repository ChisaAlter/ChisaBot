import { describe, expect, test } from "bun:test";
import {
  evaluateConditionOutcome,
  formatConditionSkipResult,
  normalizeConditionBaseline,
  normalizeConditionMode,
  normalizeCooldownMs,
  parseConditionProbe,
  resetConditionState,
  revertConditionFire,
  SCHEDULE_BASELINE_MAX_LEN,
  type ScheduleConditionState,
} from "../../shared/schedules";

function baseState(
  patch: Partial<ScheduleConditionState> = {},
): ScheduleConditionState {
  return {
    conditionPrompt: "当构建失败时通知我",
    conditionMode: "becomes_met",
    cooldownMs: 0,
    baselineValue: null,
    lastMet: null,
    lastFiredAt: null,
    lastSkipReason: null,
    ...patch,
  };
}

describe("parseConditionProbe", () => {
  test("parses plain JSON, fenced JSON, and embedded JSON objects", () => {
    expect(parseConditionProbe('{"met":true,"value":"build #12","evidence":"failed"}')).toEqual({
      met: true,
      value: "build #12",
      evidence: "failed",
    });
    expect(
      parseConditionProbe(
        '检查完成：\n```json\n{"met":false,"value":null,"evidence":"green"}\n```',
      ),
    ).toEqual({ met: false, value: null, evidence: "green" });
    expect(
      parseConditionProbe('结果如下 {"met":true,"value":42} 请查收'),
    ).toEqual({ met: true, value: "42", evidence: null });
  });

  test("rejects malformed or non-boolean met payloads", () => {
    expect(parseConditionProbe("")).toBeNull();
    expect(parseConditionProbe("没有 JSON")).toBeNull();
    expect(parseConditionProbe('{"met":"yes"}')).toBeNull();
    expect(parseConditionProbe('{"value":"x"}')).toBeNull();
  });

  test("normalizes and truncates baseline values", () => {
    const long = "x".repeat(SCHEDULE_BASELINE_MAX_LEN + 20);
    const parsed = parseConditionProbe(JSON.stringify({ met: true, value: long }));
    expect(parsed?.value?.length).toBe(SCHEDULE_BASELINE_MAX_LEN);
    expect(parsed?.value?.endsWith("…")).toBe(true);
    expect(normalizeConditionBaseline("   ")).toBeNull();
    expect(normalizeConditionBaseline(undefined)).toBeNull();
  });
});

describe("evaluateConditionOutcome", () => {
  test("not met keeps the baseline and records not_met", () => {
    const outcome = evaluateConditionOutcome(
      baseState({ baselineValue: "old" }),
      { met: false, value: "new", evidence: "still green" },
      1_000,
    );
    expect(outcome.shouldFire).toBe(false);
    expect(outcome.skipReason).toBe("not_met");
    expect(outcome.nextState.lastMet).toBe(false);
    expect(outcome.nextState.baselineValue).toBe("new");
    expect(outcome.nextState.lastFiredAt).toBeNull();
    expect(outcome.nextState.lastSkipReason).toBe("not_met");
  });

  test("becomes_met fires only on the false/unknown → true edge", () => {
    const first = evaluateConditionOutcome(
      baseState(),
      { met: true, value: "build #1", evidence: "failed" },
      1_000,
    );
    expect(first.shouldFire).toBe(true);
    expect(first.skipReason).toBeNull();
    expect(first.nextState.lastMet).toBe(true);
    expect(first.nextState.lastFiredAt).toBe(1_000);
    expect(first.nextState.baselineValue).toBe("build #1");

    const repeated = evaluateConditionOutcome(
      first.nextState,
      { met: true, value: "build #2", evidence: "still failed" },
      2_000,
    );
    expect(repeated.shouldFire).toBe(false);
    expect(repeated.skipReason).toBe("already_met");
    expect(repeated.nextState.lastFiredAt).toBe(1_000);
    expect(repeated.nextState.baselineValue).toBe("build #2");

    const cleared = evaluateConditionOutcome(
      repeated.nextState,
      { met: false, value: "build #3", evidence: "green" },
      3_000,
    );
    expect(cleared.shouldFire).toBe(false);
    expect(cleared.nextState.lastMet).toBe(false);

    const reFired = evaluateConditionOutcome(
      cleared.nextState,
      { met: true, value: "build #4", evidence: "failed again" },
      4_000,
    );
    expect(reFired.shouldFire).toBe(true);
    expect(reFired.nextState.lastFiredAt).toBe(4_000);
  });

  test("each_time_met fires on every met probe", () => {
    const first = evaluateConditionOutcome(
      baseState({ conditionMode: "each_time_met" }),
      { met: true, value: "1", evidence: null },
      1_000,
    );
    expect(first.shouldFire).toBe(true);
    const second = evaluateConditionOutcome(
      first.nextState,
      { met: true, value: "2", evidence: null },
      2_000,
    );
    expect(second.shouldFire).toBe(true);
    expect(second.nextState.lastFiredAt).toBe(2_000);
  });

  test("cooldown blocks firing without advancing baseline or lastMet", () => {
    const fired = evaluateConditionOutcome(
      baseState({ conditionMode: "each_time_met", cooldownMs: 60_000 }),
      { met: true, value: "v1", evidence: null },
      1_000,
    );
    expect(fired.shouldFire).toBe(true);

    const blocked = evaluateConditionOutcome(
      fired.nextState,
      { met: true, value: "v2", evidence: null },
      30_000,
    );
    expect(blocked.shouldFire).toBe(false);
    expect(blocked.skipReason).toBe("cooldown");
    expect(blocked.nextState.baselineValue).toBe("v1");
    expect(blocked.nextState.lastMet).toBe(true);
    expect(blocked.nextState.lastFiredAt).toBe(1_000);

    const afterCooldown = evaluateConditionOutcome(
      blocked.nextState,
      { met: true, value: "v3", evidence: null },
      61_000,
    );
    expect(afterCooldown.shouldFire).toBe(true);
    expect(afterCooldown.nextState.lastFiredAt).toBe(61_000);
    expect(afterCooldown.nextState.baselineValue).toBe("v3");
  });

  test("normalizes invalid modes and cooldowns", () => {
    expect(normalizeConditionMode("each_time_met")).toBe("each_time_met");
    expect(normalizeConditionMode("bogus")).toBe("becomes_met");
    expect(normalizeCooldownMs(5_000)).toBe(5_000);
    expect(normalizeCooldownMs(-1)).toBe(0);
    expect(normalizeCooldownMs(Number.NaN)).toBe(0);
  });
});

describe("condition state rollback and reset", () => {
  test("revertConditionFire restores the previous baseline, edge, and fire time", () => {
    const prev = baseState({
      baselineValue: "old",
      lastMet: false,
      lastFiredAt: 500,
      lastSkipReason: "not_met",
    });
    const fired = evaluateConditionOutcome(
      prev,
      { met: true, value: "new", evidence: "failed" },
      1_000,
    ).nextState;
    const reverted = revertConditionFire(prev, fired);
    expect(reverted.baselineValue).toBe("old");
    expect(reverted.lastMet).toBe(false);
    expect(reverted.lastFiredAt).toBe(500);
    expect(reverted.lastSkipReason).toBe("not_met");
  });

  test("resetConditionState clears history and applies rule patches", () => {
    const reset = resetConditionState(
      baseState({
        baselineValue: "old",
        lastMet: true,
        lastFiredAt: 1_000,
        lastSkipReason: "already_met",
      }),
      { conditionMode: "each_time_met", cooldownMs: 30_000 },
    );
    expect(reset.conditionMode).toBe("each_time_met");
    expect(reset.cooldownMs).toBe(30_000);
    expect(reset.baselineValue).toBeNull();
    expect(reset.lastMet).toBeNull();
    expect(reset.lastFiredAt).toBeNull();
    expect(reset.lastSkipReason).toBeNull();
  });

  test("formatConditionSkipResult includes reason, observed value, and evidence", () => {
    const text = formatConditionSkipResult({
      skipReason: "cooldown",
      observedValue: "build #7",
      evidence: "failed 10s ago",
    });
    expect(text).toContain("处于冷却期内");
    expect(text).toContain("build #7");
    expect(text).toContain("failed 10s ago");
  });
});

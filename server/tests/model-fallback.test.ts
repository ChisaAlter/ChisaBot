import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearModelPlanUnavailable,
  clearModelRefusalHold,
  cooldownMs,
  coolingDown,
  type FallbackUse,
  fallbackCandidates,
  fallbackLanguageModel,
  fallbackNotice,
  fallbackReason,
  isModelPlanUnavailable,
  isModelRefusalError,
  isModelRefusalHeld,
  isModelRefusalHoldIndefinite,
  isQuotaError,
  isSubscriptionError,
  markModelPlanUnavailable,
  REFUSAL_HOLD_MS,
  resetModelCooldowns,
  withFallbackListener,
} from "../src/agents/model-fallback";

type MockModel = {
  modelId: string;
  doGenerate: (options: unknown) => Promise<unknown>;
  doStream: (
    options: unknown,
  ) => Promise<{ stream: ReadableStream<{ type?: string; delta?: string }> }>;
};

function makeStream(
  chunks: Array<{ type?: string; delta?: string }>,
  options?: { errorAfter?: Error; hangAfter?: boolean },
): ReadableStream<{ type?: string; delta?: string }> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        const chunk = chunks[index];
        index += 1;
        if (chunk !== undefined) controller.enqueue(chunk);
        return;
      }
      if (options?.errorAfter) {
        controller.error(options.errorAfter);
        return;
      }
      if (options?.hangAfter) {
        return;
      }
      controller.close();
    },
  });
}

async function drainStream(
  stream: ReadableStream<{ type?: string; delta?: string }>,
): Promise<Array<{ type?: string; delta?: string }>> {
  const reader = stream.getReader();
  const out: Array<{ type?: string; delta?: string }> = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  return out;
}

describe("model-fallback", () => {
  beforeEach(() => {
    resetModelCooldowns();
  });

  afterEach(() => {
    resetModelCooldowns();
  });

  test("classifies quota, subscription, unavailable, and rejected errors accurately", () => {
    const quota429 = Object.assign(new Error("Rate limit exceeded"), {
      statusCode: 429,
    });
    expect(isQuotaError(quota429)).toBe(true);
    expect(isSubscriptionError(quota429)).toBe(false);
    expect(fallbackReason(quota429)).toBe("quota");

    const sub403 = Object.assign(
      new Error("Your plan does not include this model"),
      { statusCode: 403 },
    );
    expect(isSubscriptionError(sub403)).toBe(true);
    expect(isQuotaError(sub403)).toBe(false);

    const err503 = Object.assign(new Error("Service temporarily unavailable"), {
      statusCode: 503,
    });
    expect(fallbackReason(err503)).toBe("unavailable");

    const err400 = Object.assign(new Error("Invalid parameter: messages"), {
      statusCode: 400,
    });
    expect(fallbackReason(err400)).toBe("rejected");

    const timedCooldown = cooldownMs(
      new Error("Daily free limit reached. Try again in 2h 30m"),
    );
    expect(timedCooldown).toBe((2 * 60 + 30) * 60_000);
  });

  test("switches to fallback on quota error, cools down primary, and skips primary while cooled", async () => {
    let clock = 1_000_000;
    let primaryCalls = 0;
    let backupCalls = 0;
    let primaryMode: "quota" | "ok" = "quota";
    let backupMode: "ok" | "fail" = "ok";

    const primary: MockModel = {
      modelId: "prov/primary",
      doGenerate: async () => {
        primaryCalls += 1;
        if (primaryMode === "quota") {
          throw Object.assign(new Error("Daily limit reached"), {
            statusCode: 429,
          });
        }
        return { text: "from-primary" };
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "ok" }]),
      }),
    };
    const backup: MockModel = {
      modelId: "prov/backup",
      doGenerate: async () => {
        backupCalls += 1;
        if (backupMode === "fail") {
          throw Object.assign(new Error("503 overloaded"), { statusCode: 503 });
        }
        return { text: "from-backup" };
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "backup" }]),
      }),
    };

    const uses: FallbackUse[] = [];
    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => ["prov/backup"],
      build: (id) => (id === "prov/backup" ? backup : null),
      now: () => clock,
      firstOutputMs: 0,
      log: () => {},
    });

    // Call 1: primary fails with 429 -> falls back to backup, primary enters cooldown
    const res1 = await withFallbackListener(
      (use) => uses.push(use),
      () => wrapped.doGenerate({ prompt: [] }),
    );
    expect(res1).toEqual({ text: "from-backup" });
    expect(primaryCalls).toBe(1);
    expect(backupCalls).toBe(1);
    expect(coolingDown("prov/primary", clock)).toBe(true);
    expect(uses).toEqual([
      { from: "prov/primary", to: "prov/backup", reason: "quota" },
    ]);

    // Call 2: primary is still cooling down -> skipped straight to backup
    clock += 5_000;
    const res2 = await wrapped.doGenerate({ prompt: [] });
    expect(res2).toEqual({ text: "from-backup" });
    expect(primaryCalls).toBe(1);
    expect(backupCalls).toBe(2);

    // Call 3: backup fails while primary is still cooling -> no probe of primary during cooldown
    primaryMode = "ok";
    backupMode = "fail";
    const res3 = await wrapped
      .doGenerate({ prompt: [] })
      .catch((error: unknown) => error);
    expect(res3).toBeInstanceOf(Error);
    expect((res3 as Error).message).toContain("fallback model call failed:");
    expect(primaryCalls).toBe(1);
  });

  test("failover hysteresis: primary is not probed during cooldown even when backups fail, and recovers after cooldown expires", async () => {
    const { FallbackExhaustedError } = await import(
      "../src/agents/model-fallback"
    );
    let clock = 10_000_000;
    let primaryCalls = 0;
    let backupCalls = 0;
    let primaryMode: "quota" | "ok" = "quota";
    let backupMode: "ok" | "fail" = "ok";
    const cooldowns: number[] = [];

    const primary: MockModel = {
      modelId: "prov/primary",
      doGenerate: async () => {
        primaryCalls += 1;
        if (primaryMode === "quota") {
          throw Object.assign(new Error("Daily limit reached"), {
            statusCode: 429,
          });
        }
        return { text: "from-primary" };
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "primary" }]),
      }),
    };
    const backup: MockModel = {
      modelId: "prov/backup",
      doGenerate: async () => {
        backupCalls += 1;
        if (backupMode === "fail") {
          throw Object.assign(new Error("503 overloaded"), { statusCode: 503 });
        }
        return { text: "from-backup" };
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "backup" }]),
      }),
    };

    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => ["prov/backup"],
      build: () => backup,
      now: () => clock,
      firstOutputMs: 0,
      log: (entry) => {
        if (
          entry.event === "primary-quota" &&
          typeof entry.cooldownSeconds === "number"
        ) {
          cooldowns.push(entry.cooldownSeconds);
        }
      },
    });

    // t0: primary hits quota -> backup takes over, primary cools for 10 minutes.
    expect(await wrapped.doGenerate({ prompt: [] })).toEqual({
      text: "from-backup",
    });
    expect(primaryCalls).toBe(1);
    expect(cooldowns).toEqual([600]);

    // Within cooldown: backup answers every turn, primary is never touched.
    clock += 60_000;
    expect(await wrapped.doGenerate({ prompt: [] })).toEqual({
      text: "from-backup",
    });
    clock += 8 * 60_000;
    expect(await wrapped.doGenerate({ prompt: [] })).toEqual({
      text: "from-backup",
    });
    expect(primaryCalls).toBe(1);

    // Backup fails while primary is still cooling: repeated turns must not probe primary.
    backupMode = "fail";
    clock += 30_000; // 9m30s
    const fail1 = await wrapped
      .doGenerate({ prompt: [] })
      .catch((error: unknown) => error);
    expect(fail1).toBeInstanceOf(FallbackExhaustedError);
    expect(primaryCalls).toBe(1);
    clock += 10_000; // 9m40s
    const fail2 = await wrapped
      .doGenerate({ prompt: [] })
      .catch((error: unknown) => error);
    expect(fail2).toBeInstanceOf(FallbackExhaustedError);
    expect(primaryCalls).toBe(1);

    // Cooldown expires: primary is tried again and recovers.
    primaryMode = "ok";
    clock += 30_000; // 10m10s
    expect(await wrapped.doGenerate({ prompt: [] })).toEqual({
      text: "from-primary",
    });
    expect(primaryCalls).toBe(2);

    // Recovery clears the failure streak: the next quota failure starts at 10 minutes again.
    primaryMode = "quota";
    backupMode = "ok";
    clock += 60_000;
    expect(await wrapped.doGenerate({ prompt: [] })).toEqual({
      text: "from-backup",
    });
    expect(primaryCalls).toBe(3);
    expect(cooldowns).toEqual([600, 600]);
    expect(backupCalls).toBeGreaterThan(0);
  });

  test("consecutive primary failures escalate cooldown without jitter and fallback success does not reset the streak", async () => {
    let clock = 20_000_000;
    let primaryCalls = 0;
    let backupCalls = 0;
    const cooldowns: number[] = [];

    const primary: MockModel = {
      modelId: "prov/primary",
      doGenerate: async () => {
        primaryCalls += 1;
        throw Object.assign(new Error("Daily limit reached"), {
          statusCode: 429,
        });
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "primary" }]),
      }),
    };
    const backup: MockModel = {
      modelId: "prov/backup",
      doGenerate: async () => {
        backupCalls += 1;
        return { text: "from-backup" };
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "backup" }]),
      }),
    };

    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => ["prov/backup"],
      build: () => backup,
      now: () => clock,
      firstOutputMs: 0,
      log: (entry) => {
        if (
          entry.event === "primary-quota" &&
          typeof entry.cooldownSeconds === "number"
        ) {
          cooldowns.push(entry.cooldownSeconds);
        }
      },
    });

    // Failure 1: 10 minutes.
    await wrapped.doGenerate({ prompt: [] });
    expect(cooldowns).toEqual([600]);

    // 9m59s later still cooling: skipped, no primary call.
    clock += 599_000;
    await wrapped.doGenerate({ prompt: [] });
    expect(primaryCalls).toBe(1);

    // Cooldown expires; primary fails again -> 20 minutes (streak kept across fallback success).
    clock += 2_000;
    await wrapped.doGenerate({ prompt: [] });
    expect(primaryCalls).toBe(2);
    expect(cooldowns).toEqual([600, 1200]);

    // 19 minutes later still cooling: skipped, no primary call.
    clock += 19 * 60_000;
    await wrapped.doGenerate({ prompt: [] });
    expect(primaryCalls).toBe(2);

    // Cooldown expires; primary fails again -> 40 minutes.
    clock += 2 * 60_000;
    await wrapped.doGenerate({ prompt: [] });
    expect(primaryCalls).toBe(3);
    expect(cooldowns).toEqual([600, 1200, 2400]);
    expect(backupCalls).toBe(5);
  });

  test("firstOutputMs switches stalled stream before first content, but propagates mid-stream failure without cooling primary", async () => {
    const clock = 2_000_000;
    let backupStreamCalls = 0;

    const stalledPrimary: MockModel = {
      modelId: "prov/stalled",
      doGenerate: async () => ({ text: "unused" }),
      doStream: async () => ({
        // Emits only transport metadata, never text-delta / tool-call
        stream: makeStream(
          [{ type: "stream-start" }, { type: "response-metadata" }],
          { hangAfter: true },
        ),
      }),
    };
    const fastBackup: MockModel = {
      modelId: "prov/fast",
      doGenerate: async () => ({ text: "unused" }),
      doStream: async () => {
        backupStreamCalls += 1;
        return {
          stream: makeStream([
            { type: "stream-start" },
            { type: "text-delta", delta: "rescued" },
          ]),
        };
      },
    };

    const wrappedStalled = fallbackLanguageModel(
      stalledPrimary,
      stalledPrimary.modelId,
      {
      candidates: async () => ["prov/fast"],
      build: () => fastBackup,
      now: () => clock,
      firstOutputMs: 60,
      log: () => {},
    });

    const out = await wrappedStalled.doStream({ prompt: [] });
    const parts = await drainStream(out.stream);
    expect(parts.some((p) => p.delta === "rescued")).toBe(true);
    expect(backupStreamCalls).toBe(1);
    expect(coolingDown("prov/stalled", clock)).toBe(true);

    // Mid-stream failure AFTER first text-delta must propagate and NOT cool primary or call backup
    resetModelCooldowns();
    backupStreamCalls = 0;
    const midFailPrimary: MockModel = {
      modelId: "prov/midfail",
      doGenerate: async () => ({ text: "unused" }),
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "half answer" }], {
          errorAfter: new Error("TCP reset mid-stream"),
        }),
      }),
    };
    const wrappedMid = fallbackLanguageModel(
      midFailPrimary,
      midFailPrimary.modelId,
      {
      candidates: async () => ["prov/fast"],
      build: () => fastBackup,
      now: () => clock,
      firstOutputMs: 200,
      log: () => {},
    });

    const midRes = await wrappedMid.doStream({ prompt: [] });
    await expect(drainStream(midRes.stream)).rejects.toThrow(
      /TCP reset mid-stream/,
    );
    expect(backupStreamCalls).toBe(0);
    expect(coolingDown("prov/midfail", clock)).toBe(false);
  });

  test("handles rejected (400) via sanitize-and-retry on primary before falling back, and strips file parts when unsupported", async () => {
    let primaryAttempts = 0;
    const seenOptions: unknown[] = [];

    const primary: MockModel = {
      modelId: "prov/strict",
      doGenerate: async (opts) => {
        primaryAttempts += 1;
        seenOptions.push(opts);
        if (primaryAttempts === 1) {
          throw Object.assign(new Error("Invalid input payload"), {
            statusCode: 400,
          });
        }
        return { text: "sanitized-ok" };
      },
      doStream: async () => ({ stream: makeStream([]) }),
    };

    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => ["prov/backup"],
      build: () => primary,
      firstOutputMs: 0,
      supportsFiles: () => false,
      sanitize: (opts) => ({
        ...(opts as Record<string, unknown>),
        sanitized: true,
      }),
      log: () => {},
    });

    const promptWithFile = {
      prompt: [
        {
          role: "user",
          content: [
            { type: "text", text: "read this" },
            {
              type: "file",
              data: new TextEncoder().encode("hello file"),
              mediaType: "text/plain",
              filename: "note.txt",
            },
          ],
        },
      ],
    };

    const res = await wrapped.doGenerate(promptWithFile);
    expect(res).toEqual({ text: "sanitized-ok" });
    expect(primaryAttempts).toBe(2);
    expect(coolingDown("prov/strict")).toBe(false);

    // First attempt already converted file part to text since supportsFiles returned false
    const firstSent = seenOptions[0] as {
      prompt: Array<{ content: Array<{ type: string }> }>;
    };
    expect(
      firstSent.prompt[0]?.content.some((part) => part.type === "file"),
    ).toBe(false);
    // Second attempt received sanitized payload
    expect((seenOptions[1] as { sanitized?: boolean }).sanitized).toBe(true);
  });

  test("marks plan-unavailable on subscription error without falling back for primary", async () => {
    const clock = 5_000_000;
    let backupCalled = false;
    const primary: MockModel = {
      modelId: "prov/pro-only",
      doGenerate: async () => {
        throw Object.assign(
          new Error("Upgrade your plan to access this model"),
          { statusCode: 403 },
        );
      },
      doStream: async () => ({ stream: makeStream([]) }),
    };
    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => ["prov/backup"],
      build: () => {
        backupCalled = true;
        return primary;
      },
      now: () => clock,
      firstOutputMs: 0,
      log: () => {},
    });

    await expect(wrapped.doGenerate({ prompt: [] })).rejects.toThrow(
      /Upgrade your plan/,
    );
    expect(backupCalled).toBe(false);
    expect(isModelPlanUnavailable("prov/pro-only", clock)).toBe(true);
    clearModelPlanUnavailable("prov/pro-only");
    expect(isModelPlanUnavailable("prov/pro-only", clock)).toBe(false);
  });

  test("withFallbackListener isolates concurrent async runs via AsyncLocalStorage", async () => {
    const eventsA: FallbackUse[] = [];
    const eventsB: FallbackUse[] = [];

    const makeWrapped = (name: string, delayMs: number) => {
      const primary: MockModel = {
        modelId: `prov/${name}-p`,
        doGenerate: async () => {
          await new Promise((r) => setTimeout(r, delayMs));
          throw Object.assign(new Error("429"), { statusCode: 429 });
        },
        doStream: async () => ({ stream: makeStream([]) }),
      };
      const backup: MockModel = {
        modelId: `prov/${name}-b`,
        doGenerate: async () => ({ text: name }),
        doStream: async () => ({ stream: makeStream([]) }),
      };
      return fallbackLanguageModel(primary, primary.modelId, {
        candidates: async () => [`prov/${name}-b`],
        build: () => backup,
        firstOutputMs: 0,
        log: () => {},
      });
    };

    const mA = makeWrapped("a", 30);
    const mB = makeWrapped("b", 10);

    await Promise.all([
      withFallbackListener(
        (u) => eventsA.push(u),
        () => mA.doGenerate({}),
      ),
      withFallbackListener(
        (u) => eventsB.push(u),
        () => mB.doGenerate({}),
      ),
    ]);

    expect(eventsA).toEqual([
      { from: "prov/a-p", to: "prov/a-b", reason: "quota" },
    ]);
    expect(eventsB).toEqual([
      { from: "prov/b-p", to: "prov/b-b", reason: "quota" },
    ]);
  });

  test("fallbackCandidates respects priority, off switch, tool filtering, full vs stale catalog, and plan-unavailable", async () => {
    // 1. Admin configured wins over env and filters retired / tool-less models against fresh full catalog
    const picker1 = fallbackCandidates(
      async () => ({
        models: [
          { id: "p/ok", supportsTools: true },
          { id: "p/notools", supportsTools: false },
        ],
      }),
      { CHISABOT_MODEL_FALLBACKS: "off" },
      async () => ["p/main", "p/ok", "p/retired", "p/notools"],
    );
    expect(await picker1("p/main")).toEqual(["p/ok"]);

    // 2. Stale catalog preserves explicit candidates
    const pickerStale = fallbackCandidates(
      async () => ({ models: [{ id: "p/other" }], stale: true }),
      { CHISABOT_MODEL_FALLBACKS: "p/env-1, p/env-2" },
    );
    expect(await pickerStale("p/main")).toEqual(["p/env-1", "p/env-2"]);

    // 3. Env "off" disables auto-pick when no admin config
    const pickerOff = fallbackCandidates(
      async () => ({ models: [{ id: "p/a" }, { id: "p/b" }] }),
      { CHISABOT_MODEL_FALLBACKS: "off" },
    );
    expect(await pickerOff("p/main")).toEqual([]);

    // 4. Same-prefix auto-pick caps at 3, excludes supportsTools: false and plan-unavailable
    markModelPlanUnavailable("p/plan-locked");
    const pickerAuto = fallbackCandidates(
      async () => ({
        models: [
          { id: "p/main", supportsTools: true },
          { id: "p/plan-locked", supportsTools: true },
          { id: "p/no-tools", supportsTools: false },
          { id: "other/x", supportsTools: true },
          { id: "p/c1", supportsTools: true },
          { id: "p/c2", supportsTools: true },
          { id: "p/c3", supportsTools: true },
          { id: "p/c4", supportsTools: true },
        ],
      }),
      {},
    );
    expect(await pickerAuto("p/main")).toEqual(["p/c1", "p/c2", "p/c3"]);

    // 5. fallbackNotice extracts short model segment
    expect(
      fallbackNotice({ to: "clinepass/cline-free/step-5", reason: "quota" }),
    ).toBe("主模型额度用完，已改用 step-5");
    expect(
      fallbackNotice({ to: "prov/b", reason: "unavailable" }),
    ).toBe("主模型暂时不可用，已改用 b");
    expect(
      fallbackNotice({ to: "prov/c", reason: "rejected" }),
    ).toBe("请求被主模型拒绝，已改用 c");
    expect(
      fallbackNotice({ to: "prov/d", reason: "refused" }),
    ).toBe("服务商拒绝了这个模型，已改用 d");
  });

  test("classifies provider model refusals separately from request rejections", () => {
    const notFound = Object.assign(
      new Error("404 model_not_found: The model `prov/gone` does not exist"),
      { statusCode: 404 },
    );
    expect(isModelRefusalError(notFound)).toBe(true);
    expect(fallbackReason(notFound)).toBe("refused");

    const notSupported = Object.assign(
      new Error("model not supported for this endpoint"),
      { statusCode: 400 },
    );
    expect(fallbackReason(notSupported)).toBe("refused");

    const denied = Object.assign(new Error("model access denied"), {
      statusCode: 403,
    });
    expect(fallbackReason(denied)).toBe("refused");

    const genericNotFound = Object.assign(new Error("Not Found"), {
      statusCode: 404,
    });
    expect(isModelRefusalError(genericNotFound)).toBe(false);
    expect(fallbackReason(genericNotFound)).toBeNull();

    const badRequest = Object.assign(
      new Error("Invalid parameter: messages"),
      { statusCode: 400 },
    );
    expect(fallbackReason(badRequest)).toBe("rejected");

    const quota = Object.assign(new Error("Rate limit exceeded"), {
      statusCode: 429,
    });
    expect(fallbackReason(quota)).toBe("quota");
  });

  test("holds a refused primary for 10 minutes, then indefinitely after a second refusal, until reset or manual selection", async () => {
    let clock = 1_000_000;
    let primaryCalls = 0;
    let primaryMode: "refuse" | "ok" = "refuse";
    const logs: Array<Record<string, unknown>> = [];

    const primary: MockModel = {
      modelId: "prov/refused-primary",
      doGenerate: async () => {
        primaryCalls += 1;
        if (primaryMode === "refuse") {
          throw Object.assign(
            new Error("404 model_not_found: The model does not exist"),
            { statusCode: 404 },
          );
        }
        return { text: "from-primary" };
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "ok" }]),
      }),
    };
    const backup: MockModel = {
      modelId: "prov/refused-backup",
      doGenerate: async () => ({ text: "from-backup" }),
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "backup" }]),
      }),
    };

    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => [backup.modelId],
      build: () => backup,
      now: () => clock,
      firstOutputMs: 0,
      log: (entry) => logs.push(entry),
    });

    // First refusal: 10 minute hold, fall back to backup.
    expect(await wrapped.doGenerate({})).toEqual({ text: "from-backup" });
    expect(primaryCalls).toBe(1);
    expect(coolingDown(primary.modelId, clock)).toBe(true);
    expect(isModelRefusalHeld(primary.modelId, clock)).toBe(true);
    expect(isModelRefusalHoldIndefinite(primary.modelId)).toBe(false);
    const firstRefusal = logs.find((entry) => entry.event === "primary-refused");
    expect(firstRefusal?.cooldownSeconds).toBe(
      Math.round(REFUSAL_HOLD_MS / 1000),
    );
    expect(firstRefusal?.refusalHold).toBe("timed");
    expect(firstRefusal?.consecutiveRefusals).toBe(1);

    // Still inside the hold: primary is skipped without being called.
    clock += REFUSAL_HOLD_MS - 1_000;
    expect(await wrapped.doGenerate({})).toEqual({ text: "from-backup" });
    expect(primaryCalls).toBe(1);

    // Hold expired: primary is probed again and refused a second time -> indefinite hold.
    clock += 2_000;
    expect(await wrapped.doGenerate({})).toEqual({ text: "from-backup" });
    expect(primaryCalls).toBe(2);
    expect(isModelRefusalHoldIndefinite(primary.modelId)).toBe(true);
    const secondRefusal = logs
      .filter((entry) => entry.event === "primary-refused")
      .at(-1);
    expect(secondRefusal?.cooldownSeconds).toBeNull();
    expect(secondRefusal?.refusalHold).toBe("indefinite");
    expect(secondRefusal?.consecutiveRefusals).toBe(2);

    // Far past any timed hold: primary stays skipped.
    clock += 365 * 24 * 3600_000;
    expect(await wrapped.doGenerate({})).toEqual({ text: "from-backup" });
    expect(primaryCalls).toBe(2);

    // Manual selection clears the hold and tries the model at once.
    primaryMode = "ok";
    clearModelRefusalHold(primary.modelId);
    expect(isModelRefusalHeld(primary.modelId, clock)).toBe(false);
    expect(await wrapped.doGenerate({})).toEqual({ text: "from-primary" });
    expect(primaryCalls).toBe(3);
    expect(coolingDown(primary.modelId, clock)).toBe(false);
  });

  test("a successful primary turn clears the refusal streak so a later refusal starts at 10 minutes again", async () => {
    let clock = 5_000_000;
    let primaryMode: "refuse" | "ok" = "refuse";
    let primaryCalls = 0;
    const primary: MockModel = {
      modelId: "prov/refusal-streak",
      doGenerate: async () => {
        primaryCalls += 1;
        if (primaryMode === "refuse") {
          throw Object.assign(new Error("model not available"), {
            statusCode: 404,
          });
        }
        return { text: "ok" };
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "ok" }]),
      }),
    };
    const backup: MockModel = {
      modelId: "prov/refusal-streak-backup",
      doGenerate: async () => ({ text: "backup" }),
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "backup" }]),
      }),
    };
    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => [backup.modelId],
      build: () => backup,
      now: () => clock,
      firstOutputMs: 0,
      log: () => {},
    });

    await wrapped.doGenerate({});
    expect(isModelRefusalHoldIndefinite(primary.modelId)).toBe(false);

    // Hold expires, primary succeeds -> refusal state cleared.
    clock += REFUSAL_HOLD_MS + 1_000;
    primaryMode = "ok";
    expect(await wrapped.doGenerate({})).toEqual({ text: "ok" });
    expect(isModelRefusalHeld(primary.modelId, clock)).toBe(false);

    // A later refusal is a fresh first refusal, not an indefinite hold.
    primaryMode = "refuse";
    expect(await wrapped.doGenerate({})).toEqual({ text: "backup" });
    expect(isModelRefusalHoldIndefinite(primary.modelId)).toBe(false);
    expect(coolingDown(primary.modelId, clock)).toBe(true);
    expect(primaryCalls).toBe(3);
  });

  test("concurrent refusals during the first hold keep the 10 minute hold instead of escalating", async () => {
    let clock = 9_000_000;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let primaryCalls = 0;
    const primary: MockModel = {
      modelId: "prov/concurrent-refused",
      doGenerate: async () => {
        primaryCalls += 1;
        await gate;
        throw Object.assign(new Error("model_not_found"), { statusCode: 404 });
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "ok" }]),
      }),
    };
    const backup: MockModel = {
      modelId: "prov/concurrent-backup",
      doGenerate: async () => ({ text: "backup" }),
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "backup" }]),
      }),
    };
    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => [backup.modelId],
      build: () => backup,
      now: () => clock,
      firstOutputMs: 0,
      log: () => {},
    });

    const first = wrapped.doGenerate({});
    const second = wrapped.doGenerate({});
    await Promise.resolve();
    await Promise.resolve();
    release?.();
    expect(await Promise.all([first, second])).toEqual([
      { text: "backup" },
      { text: "backup" },
    ]);
    expect(primaryCalls).toBe(2);
    expect(isModelRefusalHeld(primary.modelId, clock)).toBe(true);
    expect(isModelRefusalHoldIndefinite(primary.modelId)).toBe(false);

    // After the 10 minute hold, primary is probed again.
    clock += REFUSAL_HOLD_MS + 1_000;
    expect(coolingDown(primary.modelId, clock)).toBe(false);
  });
});

describe("fallback exhaustion visibility and quota backoff (R3-2.2 / R3-2.3)", () => {
  beforeEach(() => {
    resetModelCooldowns();
  });
  afterEach(() => {
    resetModelCooldowns();
  });

  test("exhaustion error names why no backup took over, per candidate", async () => {
    const { FallbackExhaustedError } = await import(
      "../src/agents/model-fallback"
    );
    const primary: MockModel = {
      modelId: "prov/primary",
      doGenerate: async () => {
        throw Object.assign(new Error("Daily limit reached"), {
          statusCode: 429,
        });
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "x" }]),
      }),
    };
    const backupQuota: MockModel = {
      modelId: "prov/backup-quota",
      doGenerate: async () => {
        throw Object.assign(new Error("insufficient balance"), {
          statusCode: 402,
        });
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "x" }]),
      }),
    };
    const backupBroken: MockModel = {
      modelId: "prov/backup-broken",
      doGenerate: async () => {
        throw new Error("weird transport error");
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "x" }]),
      }),
    };
    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => ["prov/backup-quota", "prov/backup-broken"],
      build: (id) =>
        id === "prov/backup-quota"
          ? backupQuota
          : id === "prov/backup-broken"
            ? backupBroken
            : null,
      firstOutputMs: 0,
      log: () => {},
    });
    const failure = await wrapped
      .doGenerate({ prompt: [] })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FallbackExhaustedError);
    const exhausted = failure as InstanceType<typeof FallbackExhaustedError>;
    expect(exhausted.code).toBe("fallback_exhausted");
    expect(exhausted.message).toContain("fallback model call failed:");
    expect(exhausted.message).toContain("backup-quota");
    expect(exhausted.skipped).toEqual([
      { model: "prov/backup-quota", reason: "quota" },
      { model: "prov/backup-broken", reason: "broken" },
    ]);
    expect(exhausted.cause).toBeInstanceOf(Error);
    // 原始错误的内文（可能含敏感细节）不被吞掉：仍能在 cause 上拿到，message 只带摘要。
    expect((exhausted.cause as Error).message).toContain("Daily limit");
  });

  test("exhaustion error with no configured candidates says so plainly", async () => {
    const { FallbackExhaustedError } = await import(
      "../src/agents/model-fallback"
    );
    const primary: MockModel = {
      modelId: "prov/solo",
      doGenerate: async () => {
        throw Object.assign(new Error("quota"), { statusCode: 429 });
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "x" }]),
      }),
    };
    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => [],
      build: () => null,
      firstOutputMs: 0,
      log: () => {},
    });
    const failure = await wrapped
      .doGenerate({ prompt: [] })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FallbackExhaustedError);
    expect((failure as Error).message).toContain("没有配置备用模型");
  });

  test("a candidate already in cooldown is reported with its cooldown reason", async () => {
    const { FallbackExhaustedError } = await import(
      "../src/agents/model-fallback"
    );
    let clock = 5_000_000;
    let backupCalls = 0;
    const quota = () =>
      Object.assign(new Error("Daily limit reached"), { statusCode: 429 });
    const primary: MockModel = {
      modelId: "prov/p",
      doGenerate: async () => {
        throw quota();
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "x" }]),
      }),
    };
    const backup: MockModel = {
      modelId: "prov/b",
      doGenerate: async () => {
        backupCalls += 1;
        throw Object.assign(new Error("503 overloaded"), { statusCode: 503 });
      },
      doStream: async () => ({
        stream: makeStream([{ type: "text-delta", delta: "x" }]),
      }),
    };
    const wrapped = fallbackLanguageModel(primary, primary.modelId, {
      candidates: async () => ["prov/b"],
      build: () => backup,
      now: () => clock,
      firstOutputMs: 0,
      log: () => {},
    });
    // first call: backup tried, fails 503 → unavailable cooldown
    await wrapped.doGenerate({ prompt: [] }).catch(() => {});
    expect(backupCalls).toBe(1);
    // second call within cooldown: backup is skipped without a new call, and the
    // exhaustion error explains it as service-unavailable cooldown, not a fresh failure.
    clock += 5_000;
    const failure = await wrapped
      .doGenerate({ prompt: [] })
      .catch((error: unknown) => error);
    expect(backupCalls).toBe(1);
    expect(failure).toBeInstanceOf(FallbackExhaustedError);
    const exhausted = failure as InstanceType<typeof FallbackExhaustedError>;
    expect(exhausted.skipped).toEqual([{ model: "prov/b", reason: "unavailable" }]);
  });

  test("quota cooldown escalates per consecutive failure when reset time is unknown", async () => {
    const { quotaBackoffMs } = await import("../src/agents/model-fallback");
    const err = Object.assign(new Error("Daily free limit reached"), {
      statusCode: 429,
    });
    const first = quotaBackoffMs(err, 1);
    const second = quotaBackoffMs(err, 2);
    const third = quotaBackoffMs(err, 3);
    expect(first).toBe(10 * 60_000);
    expect(second).toBe(20 * 60_000);
    expect(third).toBe(40 * 60_000);
    // 封顶 24h
    expect(quotaBackoffMs(err, 20)).toBeLessThanOrEqual(24 * 3600_000);
    // 429 without quota wording: 1 分钟起步同样翻倍
    const bare = Object.assign(new Error("rate limited"), { statusCode: 429 });
    expect(quotaBackoffMs(bare, 1)).toBe(60_000);
    expect(quotaBackoffMs(bare, 3)).toBe(4 * 60_000);
  });

  test("provider-stated reset time wins over the escalating backoff", async () => {
    const { quotaBackoffMs } = await import("../src/agents/model-fallback");
    const hinted = Object.assign(
      new Error("Daily free limit reached. Try again in 2h 30m"),
      { statusCode: 429 },
    );
    expect(quotaBackoffMs(hinted, 1)).toBe((2 * 60 + 30) * 60_000);
    expect(quotaBackoffMs(hinted, 5)).toBe((2 * 60 + 30) * 60_000);
    const headered = Object.assign(new Error("rate limited"), {
      statusCode: 429,
      responseHeaders: { "retry-after": "90" },
    });
    expect(quotaBackoffMs(headered, 4)).toBe(90_000);
  });
});

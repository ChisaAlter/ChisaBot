import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearModelPlanUnavailable,
  cooldownMs,
  coolingDown,
  type FallbackUse,
  fallbackCandidates,
  fallbackLanguageModel,
  fallbackNotice,
  fallbackReason,
  isModelPlanUnavailable,
  isQuotaError,
  isSubscriptionError,
  markModelPlanUnavailable,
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

  test("switches to fallback on quota error, cools down primary, skips primary while cooled, and retries primary if all backups fail", async () => {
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

    // Call 3: backup fails while primary was skipped -> falls back to probing primary
    primaryMode = "ok";
    backupMode = "fail";
    const res3 = await wrapped.doGenerate({ prompt: [] });
    expect(res3).toEqual({ text: "from-primary" });
    expect(primaryCalls).toBe(2);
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
  });
});

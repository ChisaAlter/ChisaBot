import { describe, expect, test } from "bun:test";
import { defaultAdaptiveRoutingPolicy } from "../../shared/model-routing";
import { createAdaptiveRouter } from "../src/agents/adaptive-router";
import { createComposerAiSuggester } from "../src/composer/ai-suggestions";
import { meterLanguageModel } from "../src/context-usage";
import { createMidTurnTriageClassifier } from "../src/conversations/mid-turn-triage";
import { createModelCallMeter } from "../src/quotas/model-call-meter";
import { createModelCompleter } from "../src/routing/model";

const reservation = (userId: string, model: string) => ({
  userId,
  day: "2026-01-01",
  model,
  inputTokens: 1,
  outputTokens: 1,
});

describe("PERF-04 ModelCallMeter", () => {
  test("admits with resolved admin flag, records quota + usage breakdown, releases reservations", async () => {
    const events: unknown[][] = [];
    const meter = createModelCallMeter({
      quota: {
        admit: async (input) => {
          events.push(["admit", input]);
          return reservation(input.userId, input.model);
        },
        recordUsage: async (input) => {
          events.push(["recordUsage", input]);
        },
      },
      usageBreakdown: {
        record: async (input) => {
          events.push(["usage", input]);
          return null;
        },
      },
      resolveIsAdmin: async () => true,
      now: () => 1_700_000_000_000,
    });
    const context = {
      userId: "user-1",
      kind: "classifier" as const,
      scenario: "triage",
      model: "triage-model",
      requestChars: 400,
      maxOutputTokens: 160,
    };
    const reserved = await meter.admit(context);
    expect(events[0]).toEqual([
      "admit",
      {
        userId: "user-1",
        isAdmin: true,
        model: "triage-model",
        requestChars: 400,
        maxOutputTokens: 160,
        now: 1_700_000_000_000,
      },
    ]);
    await meter.record(
      context,
      {
        inputTokens: 120,
        outputTokens: 30,
        reasoningTokens: 4,
        status: "ok",
        durationMs: 55,
      },
      reserved,
    );
    expect(events[1]).toEqual([
      "recordUsage",
      {
        userId: "user-1",
        model: "triage-model",
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 0,
        requests: 1,
        now: 1_700_000_000_000,
        reservation: reserved,
      },
    ]);
    expect(events[2]).toEqual([
      "usage",
      {
        ownerUserId: "user-1",
        kind: "classifier",
        modelId: "triage-model",
        effort: "default",
        inputTokens: 120,
        outputTokens: 30,
        reasoningTokens: 4,
        createdAt: 1_700_000_000_000,
        scenario: "triage",
        status: "ok",
        durationMs: 55,
      },
    ]);
    await meter.release(context, reserved);
    expect(events[3]).toEqual([
      "recordUsage",
      {
        userId: "user-1",
        model: "triage-model",
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
        now: 1_700_000_000_000,
        reservation: reserved,
      },
    ]);
  });

  test("skips quota when no user is known", async () => {
    let admitted = 0;
    const meter = createModelCallMeter({
      quota: {
        admit: async () => {
          admitted += 1;
          return null;
        },
        recordUsage: async () => {},
      },
    });
    expect(await meter.admit({ kind: "suggestions", model: "m" })).toBeNull();
    expect(admitted).toBe(0);
  });
});

describe("PERF-04 createModelCompleter metering", () => {
  const originalFetch = globalThis.fetch;

  test("admits before the call and records provider usage on success", async () => {
    const events: unknown[][] = [];
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "hello back" } }],
          usage: { prompt_tokens: 12, completion_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    try {
      const completer = createModelCompleter({
        model: {
          provider: "openai",
          defaultModel: "gpt-test",
          baseUrl: "https://example.test/v1",
          useApiKey: true,
        },
        resolveApiKey: async () => "test-key",
        meter: {
          admit: async (context) => {
            events.push(["admit", context]);
            return reservation(context.userId ?? "", context.model ?? "");
          },
          record: async (context, usage, reserved) => {
            events.push(["record", context, usage, reserved]);
          },
          release: async () => {
            events.push(["release"]);
          },
        },
        kind: "suggestions",
      });
      const text = await completer("hi", undefined, {
        userId: "user-1",
        kind: "completion",
      });
      expect(text).toBe("hello back");
      expect(events[0]?.[0]).toBe("admit");
      expect(events[0]?.[1]).toMatchObject({
        userId: "user-1",
        kind: "completion",
        model: "gpt-test",
        requestChars: 2,
      });
      expect(events[1]?.[0]).toBe("record");
      expect(events[1]?.[2]).toMatchObject({
        inputTokens: 12,
        outputTokens: 3,
        status: "ok",
      });
      expect(events.some((event) => event[0] === "release")).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("records an error usage row on HTTP failure", async () => {
    const events: unknown[][] = [];
    globalThis.fetch = (async () =>
      new Response("nope", { status: 500 })) as unknown as typeof fetch;
    try {
      const completer = createModelCompleter({
        model: {
          provider: "openai",
          defaultModel: "gpt-test",
          baseUrl: "https://example.test/v1",
          useApiKey: true,
        },
        resolveApiKey: async () => "test-key",
        meter: {
          admit: async () => reservation("user-1", "gpt-test"),
          record: async (_context, usage) => {
            events.push(["record", usage]);
          },
          release: async () => {
            events.push(["release"]);
          },
        },
      });
      await expect(
        completer("hi", undefined, { userId: "user-1" }),
      ).rejects.toThrow("router model answered 500");
      expect(events[0]?.[0]).toBe("record");
      expect(events[0]?.[1]).toMatchObject({
        status: "error",
        errorKind: "http_500",
      });
      expect(events.some((event) => event[0] === "release")).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("releases the reservation when the provider call throws", async () => {
    const events: unknown[][] = [];
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    try {
      const completer = createModelCompleter({
        model: {
          provider: "openai",
          defaultModel: "gpt-test",
          baseUrl: "https://example.test/v1",
          useApiKey: true,
        },
        resolveApiKey: async () => "test-key",
        meter: {
          admit: async () => reservation("user-1", "gpt-test"),
          record: async () => {
            events.push(["record"]);
          },
          release: async () => {
            events.push(["release"]);
          },
        },
      });
      await expect(
        completer("hi", undefined, { userId: "user-1" }),
      ).rejects.toThrow("network down");
      expect(events).toEqual([["release"]]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("quota rejection prevents the provider request", async () => {
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const completer = createModelCompleter({
        model: {
          provider: "openai",
          defaultModel: "gpt-test",
          baseUrl: "https://example.test/v1",
          useApiKey: true,
        },
        resolveApiKey: async () => "test-key",
        meter: {
          admit: async () => {
            throw new Error("quota exceeded");
          },
          record: async () => {},
          release: async () => {},
        },
      });
      await expect(
        completer("hi", undefined, { userId: "user-1" }),
      ).rejects.toThrow("quota exceeded");
      expect(fetched).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("PERF-04 builtin kernel meterLanguageModel", () => {
  test("admits, records stream usage on finish, and releases on cancel", async () => {
    const events: unknown[][] = [];
    const meter = {
      admit: async (context: { userId?: string; model?: string }) => {
        events.push(["admit", context]);
        return reservation(context.userId ?? "", context.model ?? "");
      },
      record: async (_context: unknown, usage: unknown) => {
        events.push(["record", usage]);
      },
      release: async () => {
        events.push(["release"]);
      },
    };
    const model = {
      modelId: "builtin-model",
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", text: "hi" });
            controller.enqueue({
              type: "finish",
              usage: { inputTokens: 10, outputTokens: 5 },
            });
            controller.close();
          },
        }),
      }),
    };
    const wrapped = meterLanguageModel(model, {
      meter,
      context: { userId: "user-1", kind: "chat", agentId: "bot-1" },
    });
    const result = await (
      wrapped as unknown as {
        doStream: (options: unknown) => Promise<{ stream: ReadableStream }>;
      }
    ).doStream({});
    const reader = result.stream.getReader();
    while (!(await reader.read()).done) {}
    expect(events[0]).toEqual([
      "admit",
      { userId: "user-1", kind: "chat", agentId: "bot-1", model: "builtin-model" },
    ]);
    expect(events[1]?.[0]).toBe("record");
    expect(events[1]?.[1]).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      status: "ok",
    });

    events.length = 0;
    const pending = meterLanguageModel(
      {
        modelId: "builtin-model",
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-delta", text: "partial" });
            },
          }),
        }),
      },
      { meter, context: { userId: "user-1", kind: "chat" } },
    );
    const pendingResult = await (
      pending as unknown as {
        doStream: (options: unknown) => Promise<{ stream: ReadableStream }>;
      }
    ).doStream({});
    const pendingReader = pendingResult.stream.getReader();
    await pendingReader.read();
    await pendingReader.cancel();
    expect(events).toEqual([["admit", expect.any(Object)], ["release"]]);
  });
});

describe("PERF-04 auxiliary callers pass owner context", () => {
  test("mid-turn triage classifier forwards ownerUserId as classifier context", async () => {
    let seen: unknown;
    const classifier = createMidTurnTriageClassifier({
      complete: async (_prompt, _signal, context) => {
        seen = context;
        return JSON.stringify({ status: "revision", confidence: 0.9 });
      },
    });
    const result = await classifier(
      {
        text: "改一下",
        phase: "model_streaming",
        ownerUserId: "user-1",
      },
      new AbortController().signal,
    );
    expect(result?.status).toBe("revision");
    expect(seen).toEqual({
      userId: "user-1",
      kind: "classifier",
      scenario: "triage",
    });
  });

  test("composer suggestions forward owner and usage kind", async () => {
    let seen: unknown;
    const suggester = createComposerAiSuggester({
      completer: async (_prompt, _signal, context) => {
        seen = context;
        return "建议一";
      },
      rateLimitMs: 0,
      cacheTtlMs: 0,
    });
    const result = await suggester.suggest("user-1", "bot-1", [
      { role: "user", text: "你好" },
    ]);
    expect(result.suggestions).toEqual(["建议一"]);
    expect(seen).toEqual({ userId: "user-1", kind: "suggestions" });
  });

  test("adaptive router classifier goes through the meter", async () => {
    const events: unknown[][] = [];
    const router = createAdaptiveRouter({
      getPolicy: () => ({
        ...defaultAdaptiveRoutingPolicy("fallback-model"),
        mode: "adaptive",
        classifierMode: "model",
        classifierModel: "classifier-model",
      }),
      classifyWithModel: async () => ({
        difficulty: "reasoning",
        effort: "medium",
        confidence: 0.9,
        model: "classifier-model",
        usage: {
          model: "classifier-model",
          inputTokens: 7,
          outputTokens: 2,
          reasoningTokens: 0,
        },
      }),
      meter: {
        admit: async (context) => {
          events.push(["admit", context]);
          return reservation(context.userId ?? "", context.model ?? "");
        },
        record: async (_context, usage) => {
          events.push(["record", usage]);
        },
        release: async () => {
          events.push(["release"]);
        },
      },
    });
    const decision = await router.decideRoute({
      messages: [{ role: "user", content: "hello" }],
      fallbackModel: "fallback-model",
      ownerUserId: "user-1",
      recordLog: false,
    });
    expect(decision.source).toBe("classifier");
    expect(events[0]?.[0]).toBe("admit");
    expect(events[0]?.[1]).toMatchObject({
      userId: "user-1",
      kind: "classifier",
      scenario: "adaptive-router",
      model: "classifier-model",
    });
    expect(events[1]?.[0]).toBe("record");
    expect(events[1]?.[1]).toMatchObject({
      inputTokens: 7,
      outputTokens: 2,
      status: "ok",
    });
  });
});

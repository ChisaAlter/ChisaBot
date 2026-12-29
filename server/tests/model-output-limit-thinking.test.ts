import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  outputLimitLanguageModel,
  outputLimitWithThinking,
  setModelOutputLimitResolver,
  thinkingBudgetForEffort,
} from "../src/agents/model-capabilities";
import { connectionLanguageModel } from "../src/conversation-runtime";
import { withThreadTurnOverride } from "../src/conversations/thread-turn-override";

const realFetch = globalThis.fetch;

describe("thinking budget counts toward output limit (OpenBot #43655)", () => {
  beforeEach(() => {
    setModelOutputLimitResolver(async () => undefined);
  });

  afterEach(() => {
    setModelOutputLimitResolver(async () => undefined);
    globalThis.fetch = realFetch;
  });

  test("thinkingBudgetForEffort maps Anthropic effort levels to budgets and leaves other providers at 0", () => {
    expect(
      thinkingBudgetForEffort("medium", "anthropic", "clinepass/mimo-v2.6-flash"),
    ).toBe(6144);
    expect(
      thinkingBudgetForEffort("high", "anthropic", "clinepass/mimo-v2.6-flash"),
    ).toBe(12288);
    expect(
      thinkingBudgetForEffort("none", "anthropic", "clinepass/mimo-v2.6-flash"),
    ).toBe(0);
    expect(
      thinkingBudgetForEffort(
        "default",
        "anthropic",
        "clinepass/mimo-v2.6-flash",
      ),
    ).toBe(0);
    expect(thinkingBudgetForEffort("medium", "openai", "gpt-5")).toBe(0);
    expect(
      thinkingBudgetForEffort("medium", "openai", "deepseek/deepseek-reasoner"),
    ).toBe(0);
  });

  test("outputLimitWithThinking adds the thinking budget to the visible output limit", () => {
    expect(
      outputLimitWithThinking(
        8192,
        "medium",
        "anthropic",
        "clinepass/mimo-v2.6-flash",
      ),
    ).toBe(8192 + 6144);
    // Medium effort's 6144 budget exceeds a 4096 default ceiling; counting it keeps
    // max_tokens above budget_tokens instead of returning 400 every turn.
    expect(
      outputLimitWithThinking(
        4096,
        "medium",
        "anthropic",
        "clinepass/mimo-v2.6-flash",
      ),
    ).toBe(4096 + 6144);
    expect(
      outputLimitWithThinking(
        8192,
        "none",
        "anthropic",
        "clinepass/mimo-v2.6-flash",
      ),
    ).toBe(8192);
    expect(outputLimitWithThinking(8192, "medium", "openai", "gpt-5")).toBe(
      8192,
    );
    expect(
      outputLimitWithThinking(
        undefined,
        "medium",
        "anthropic",
        "clinepass/mimo-v2.6-flash",
      ),
    ).toBeUndefined();
  });

  test("outputLimitLanguageModel raises maxOutputTokens by the active thinking budget", async () => {
    setModelOutputLimitResolver(async (id) =>
      id === "clinepass/mimo-v2.6-flash" ? 8192 : undefined,
    );
    const calls: Array<Record<string, unknown>> = [];
    const model = {
      doGenerate: async (options: Record<string, unknown>) => {
        calls.push(options);
        return { text: "ok" };
      },
      doStream: async (options: Record<string, unknown>) => {
        calls.push(options);
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
        };
      },
    };
    const wrapped = outputLimitLanguageModel(
      model,
      "clinepass/mimo-v2.6-flash",
    );

    await withThreadTurnOverride({ reasoningEffort: "medium" }, () =>
      wrapped.doGenerate({ prompt: [] }),
    );
    expect(calls[0]?.maxOutputTokens).toBe(8192 + 6144);

    await withThreadTurnOverride({ reasoningEffort: "default" }, () =>
      wrapped.doGenerate({ prompt: [] }),
    );
    expect(calls[1]?.maxOutputTokens).toBe(8192);

    await withThreadTurnOverride({ reasoningEffort: "none" }, () =>
      wrapped.doGenerate({ prompt: [] }),
    );
    expect(calls[2]?.maxOutputTokens).toBe(8192);

    // Caller-provided maxOutputTokens is never overwritten.
    await withThreadTurnOverride({ reasoningEffort: "medium" }, () =>
      wrapped.doGenerate({ prompt: [], maxOutputTokens: 2048 }),
    );
    expect(calls[3]?.maxOutputTokens).toBe(2048);
  });

  test("claude models keep the SDK ceiling without thinking and add the budget when a catalog limit exists", async () => {
    setModelOutputLimitResolver(async (id) =>
      id === "claude-sonnet-4-5" ? 32000 : undefined,
    );
    const calls: Array<Record<string, unknown>> = [];
    const model = {
      doGenerate: async (options: Record<string, unknown>) => {
        calls.push(options);
        return { text: "ok" };
      },
    };
    const wrapped = outputLimitLanguageModel(model, "claude-sonnet-4-5");

    await withThreadTurnOverride({ reasoningEffort: "default" }, () =>
      wrapped.doGenerate({ prompt: [] }),
    );
    expect(calls[0]?.maxOutputTokens).toBeUndefined();

    await withThreadTurnOverride({ reasoningEffort: "medium" }, () =>
      wrapped.doGenerate({ prompt: [] }),
    );
    expect(calls[1]?.maxOutputTokens).toBe(32000 + 6144);
  });

  test("connectionLanguageModel sends max_tokens including the medium thinking budget so budget_tokens stays below max_tokens", async () => {
    setModelOutputLimitResolver(async () => 8192);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: "msg-1",
          type: "message",
          role: "assistant",
          model: "clinepass/mimo-v2.6-flash",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const model = connectionLanguageModel(
      {
        provider: "anthropic",
        defaultModel: "clinepass/mimo-v2.6-flash",
        baseUrl: "https://gateway.chisabot.example",
      },
      "sk-test",
    );
    await withThreadTurnOverride({ reasoningEffort: "medium" }, () =>
      model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 6144,
    });
    expect(bodies[0]?.max_tokens).toBe(8192 + 6144);
    expect(Number(bodies[0]?.max_tokens)).toBeGreaterThan(6144);
  });
});

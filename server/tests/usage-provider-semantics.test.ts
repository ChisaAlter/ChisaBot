import { describe, expect, test } from "bun:test";
import { readStepUsage } from "../src/context-usage";
import { createModelConnectionProxy } from "../src/conversations/model-connection-proxy";
import { readCompleterUsage } from "../src/routing/model";

/**
 * Provider token-counting semantics, pinned one provider at a time (OpenBot #41821 family).
 *
 * The rule each branch encodes:
 * - Anthropic `input_tokens` EXCLUDES cache reads/writes → logical input = input + cache_read + cache_creation.
 * - OpenAI `prompt_tokens` INCLUDES cached tokens → logical input = prompt_tokens (never subtract cache reads).
 * - AI SDK v5 `inputTokens.total` INCLUDES cache reads → logical input = total.
 */

describe("readCompleterUsage — per-provider semantics", () => {
  test("Anthropic: logical input sums uncached + cache read + cache write once", () => {
    const usage = readCompleterUsage(
      {
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 100,
          output_tokens: 50,
        },
      },
      true,
    );
    expect(usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      reasoningTokens: 0,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
    });
  });

  test("OpenAI: prompt_tokens already includes cached tokens and cache reads are not subtracted", () => {
    const usage = readCompleterUsage(
      {
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 800 },
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      },
      false,
    );
    expect(usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      reasoningTokens: 20,
      cacheReadTokens: 800,
    });
  });

  test("a provider omitting cache detail keeps the plain prompt count", () => {
    const usage = readCompleterUsage(
      { usage: { prompt_tokens: 400, completion_tokens: 10 } },
      false,
    );
    expect(usage).toEqual({
      inputTokens: 400,
      outputTokens: 10,
      reasoningTokens: 0,
    });
    expect("cacheReadTokens" in (usage ?? {})).toBe(false);
  });

  test("a response without usage returns null instead of guessing", () => {
    expect(readCompleterUsage({ choices: [] }, false)).toBeNull();
  });
});

describe("readStepUsage — AI SDK shape does not double count or subtract cache reads", () => {
  test("V5 object shape: total includes cacheRead and is used as-is", () => {
    const step = readStepUsage({
      inputTokens: { total: 1000, noCache: 100, cacheRead: 800, cacheWrite: 100 },
      outputTokens: { total: 60 },
    });
    expect(step).toEqual({
      inputTokens: 1000,
      outputTokens: 60,
      cachedInputTokens: 800,
      cacheWriteTokens: 100,
    });
  });

  test("legacy flat numbers still work", () => {
    const step = readStepUsage({
      inputTokens: 500,
      outputTokens: 40,
      cachedInputTokens: 300,
    });
    expect(step).toEqual({
      inputTokens: 500,
      outputTokens: 40,
      cachedInputTokens: 300,
    });
  });
});

describe("model connection proxy finalize — per-provider totals", () => {
  async function drain(response: Response): Promise<void> {
    await response.text().catch(() => {});
  }

  test("OpenAI stream: cached prompt tokens count once in inputTokens and are reported as cacheReadTokens", async () => {
    const entry = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: null as number | null | undefined,
    };
    const frames = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":800}}}\n\n',
      "data: [DONE]\n\n",
    ];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      let index = 0;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const frame = frames[index++];
          if (!frame) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(frame));
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      const abort = new AbortController();
      const proxy = createModelConnectionProxy(
        { provider: "openai", baseUrl: "https://api.example.test/v1", apiKey: "test-key" },
        ["gpt-4o"],
        [],
        abort.signal,
        {
          ownerUserId: "u-sem",
          onUsageBreakdown: (breakdown) => {
            entry.inputTokens = breakdown.inputTokens;
            entry.outputTokens = breakdown.outputTokens;
            entry.cacheReadTokens = breakdown.cacheReadTokens;
          },
        },
      );
      const response = await proxy(
        {
          model: "gpt-4o",
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        },
        abort.signal,
      );
      await drain(response);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(entry.inputTokens).toBe(1000);
      expect(entry.outputTokens).toBe(50);
      expect(entry.cacheReadTokens).toBe(800);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

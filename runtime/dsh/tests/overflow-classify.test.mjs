import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChisaModelRouter } from "../src/model-router.mjs";
import { isCombinedInputOutputOverflow } from "../src/overflow-classify.mjs";

describe("runtime/dsh isCombinedInputOutputOverflow", () => {
  const positive = [
    // Anthropic combined-sum phrasing, gateway-forwarded without the word "context".
    "Input tokens plus max_tokens exceed the combined input and output tokens limit of 128000",
    "input length and max_tokens exceed context limit: 200000",
    "input length and max_tokens exceed context window limit: 140000 + 65536 > 200000",
    "400: combined input and output tokens limit exceeded",
    "Input length and max_completion tokens exceed the combined input and output tokens limit",
    "This model accepts at most 1048576 combined input and output tokens",
    "max_tokens and input length together exceed the model limit",
    "prompt tokens + completion tokens overflow the combined input and output tokens cap",
    "Input tokens and max_tokens exceed the model's context window.",
  ];
  const negative = [
    // Standalone output-parameter configuration errors: compaction cannot repair these.
    "max_tokens must be at most 4096",
    "invalid value for max_tokens",
    "max_output_tokens is invalid",
    "unsupported value for max_completion_tokens",
    // Rate, quota, and time-period limits are never per-request context overflows.
    "rate limit exceeded: 50000 tokens per minute",
    "quota exceeded for this billing period",
    "",
    "some unrelated error",
  ];
  it("recognizes combined input+output overflow phrasing", () => {
    for (const text of positive) {
      assert.equal(isCombinedInputOutputOverflow(text), true, text);
    }
  });
  it("rejects output-config errors, rate/quota limits, and unrelated text", () => {
    for (const text of negative) {
      assert.equal(isCombinedInputOutputOverflow(text), false, text);
    }
  });
});

const finishError = (code, message) => ({
  type: "finish",
  reason: { kind: "error", failure: { code, message } },
});

function harness({ streamImpl }) {
  const streamed = [];
  const ctx = {
    llm: {
      prepareCall: async () => ({
        config: {},
        stream: streamImpl,
      }),
    },
    sessions: { get: () => undefined },
  };
  const router = new ChisaModelRouter(ctx);
  router.bind(
    "route-overflow",
    { primary: { provider: "acme", model: "m-1" } },
    "run-1",
  );
  return { router, streamed };
}

async function drain(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

describe("runtime/dsh ChisaModelRouter overflow reclassification", () => {
  it("upgrades in-band combined input+output 400s to CONTEXT_WINDOW_EXCEEDED", async () => {
    const { router } = harness({
      streamImpl: async function* () {
        yield finishError(
          "INVALID_REQUEST",
          "Input tokens plus max_tokens exceed the combined input and output tokens limit of 128000",
        );
      },
    });
    const prepared = await router.prepareCall("chisabot", "route-overflow");
    const chunks = await drain(
      prepared.stream({ messages: [], signal: new AbortController().signal }),
    );
    const finish = chunks.find((chunk) => chunk.type === "finish");
    assert.equal(finish.reason.kind, "error");
    assert.equal(finish.reason.failure.code, "CONTEXT_WINDOW_EXCEEDED");
  });

  it("upgrades thrown combined input+output 400s before retry policy sees them", async () => {
    const { LlmError } = await import("@deepseek-ai/dsh-llm");
    const { router } = harness({
      streamImpl: async function* () {
        yield { type: "text-delta", text: "" };
        throw new LlmError(
          "400: combined input and output tokens limit exceeded",
          "INVALID_REQUEST",
        );
      },
    });
    const prepared = await router.prepareCall("chisabot", "route-overflow");
    await assert.rejects(
      drain(
        prepared.stream({ messages: [], signal: new AbortController().signal }),
      ),
      (error) => {
        assert.equal(error.code, "CONTEXT_WINDOW_EXCEEDED");
        return true;
      },
    );
  });

  it("keeps standalone output-parameter errors on their original code", async () => {
    const { router } = harness({
      streamImpl: async function* () {
        yield finishError("INVALID_REQUEST", "max_tokens must be at most 4096");
      },
    });
    const prepared = await router.prepareCall("chisabot", "route-overflow");
    const chunks = await drain(
      prepared.stream({ messages: [], signal: new AbortController().signal }),
    );
    const finish = chunks.find((chunk) => chunk.type === "finish");
    assert.equal(finish.reason.failure.code, "INVALID_REQUEST");
  });

  it("passes options.sessionId through to the provider dispatch unmodified", async () => {
    let observed;
    const { router } = harness({
      streamImpl: async function* (options) {
        observed = options.sessionId;
        yield { type: "finish", reason: { kind: "stop" } };
      },
    });
    const prepared = await router.prepareCall("chisabot", "route-overflow");
    await drain(
      prepared.stream({
        messages: [],
        sessionId: "session-contract-abc123",
        signal: new AbortController().signal,
      }),
    );
    assert.equal(observed, "session-contract-abc123");
  });
});

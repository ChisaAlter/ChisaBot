import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import type { MiddlewareHandler } from "hono";
import { Observable } from "rxjs";
import {
  fallbackLanguageModel,
  resetModelCooldowns,
  StreamIdleTimeout,
} from "../src/agents/model-fallback";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import {
  aggregateSessionSpend,
  meterLanguageModel,
  meterRun,
  readingFromRunFinished,
  readStepUsage,
} from "../src/context-usage";
import {
  AnthropicStreamTruncatedError,
  applyAnthropicCacheControl,
  createModelConnectionProxy,
  MAX_ANTHROPIC_CACHE_BREAKPOINTS,
  type ModelProxyUsageBreakdownReporter,
  ModelStreamIdleTimeoutError,
} from "../src/conversations/model-connection-proxy";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createPgliteDatabase, type PgliteDatabaseHandle } from "../src/db/pglite-client";
import { buildUsageAnalytics, buildUsageCsv } from "../src/quotas/usage-analytics";
import {
  createMemoryUsageBreakdownStorage,
  createPgUsageBreakdownStorage,
  createUsageBreakdownService,
} from "../src/quotas/usage-breakdown";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ADMIN_ACTOR: AuthenticatedActor = {
  id: "user-wave1",
  email: "wave1@example.com",
  name: "Wave1 Admin",
  role: "admin",
};

function requireActor(
  actor: AuthenticatedActor,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", actor);
    await next();
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      clearTimeout(timer);
      resolve();
    }, ms);
  });
}

function countAllCacheControls(payload: Record<string, unknown>): number {
  let count = 0;
  if (payload.cache_control && typeof payload.cache_control === "object") {
    count += 1;
  }
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (tool && typeof tool === "object" && "cache_control" in tool && tool.cache_control) {
        count += 1;
      }
    }
  }
  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (block && typeof block === "object" && "cache_control" in block && block.cache_control) {
        count += 1;
      }
    }
  }
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      if (!msg || typeof msg !== "object") continue;
      const rec = msg as Record<string, unknown>;
      if (rec.cache_control) count += 1;
      if (Array.isArray(rec.content)) {
        for (const block of rec.content) {
          if (block && typeof block === "object" && "cache_control" in block && block.cache_control) {
            count += 1;
          }
        }
      }
    }
  }
  return count;
}

async function readAllText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
}

describe("Wave 1 — Anthropic Prompt Cache auto-breakpoints", () => {
  test("immutably injects ephemeral cache_control on tools tail, system tail, and penultimate message prefix without mutating input", () => {
    const originalRequest = {
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      system: "You are a helpful engineering assistant.",
      tools: [
        { name: "read_file", input_schema: { type: "object", properties: {} } },
        { name: "mcp_github_search", input_schema: { type: "object", properties: {} } },
      ],
      messages: [
        { role: "user", content: "Explain prompt caching." },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Prompt caching reuses KV prefixes." },
            { type: "thinking", thinking: "signed internal thought", signature: "sig-1" },
          ],
        },
        { role: "user", content: "Show me an example." },
      ],
    };
    const snapshotBefore = structuredClone(originalRequest);

    const transformed = applyAnthropicCacheControl(originalRequest);

    // 1. Original input object is 100% untouched
    expect(originalRequest).toEqual(snapshotBefore);
    expect(transformed).not.toBe(originalRequest);

    // 2. Total breakpoints strictly <= 4 (here: tools tail + builtin/mcp boundary + system + penultimate message = 4)
    expect(countAllCacheControls(transformed)).toBeLessThanOrEqual(
      MAX_ANTHROPIC_CACHE_BREAKPOINTS,
    );
    expect(countAllCacheControls(transformed)).toBe(4);

    // 3. System string upgraded to text block with cache_control
    expect(transformed.system).toEqual([
      {
        type: "text",
        text: "You are a helpful engineering assistant.",
        cache_control: { type: "ephemeral" },
      },
    ]);

    // 4. Tools tail (and builtin/mcp_ boundary) marked
    const tools = transformed.tools as Array<Record<string, unknown>>;
    expect(tools[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(tools[1]?.cache_control).toEqual({ type: "ephemeral" });

    // 5. Penultimate message marked on its last cacheable block (skipping thinking block!), latest user message untouched
    const msgs = transformed.messages as Array<Record<string, unknown>>;
    const asstContent = msgs[1]?.content as Array<Record<string, unknown>>;
    expect(asstContent[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(asstContent[1]?.cache_control).toBeUndefined();
    expect(msgs[2]).toEqual({ role: "user", content: "Show me an example." });
  });

  test("preserves caller-provided cache_control markers and strictly caps total breakpoints at <= 4", () => {
    const customMarker = { type: "ephemeral", ttl: "1h" };
    const preMarked = {
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      system: [
        { type: "text", text: " Core instructions", cache_control: customMarker },
        { type: "text", text: " Project rules" },
      ],
      tools: [
        {
          name: "tool_a",
          input_schema: { type: "object" },
          cache_control: customMarker,
        },
        { name: "tool_b", input_schema: { type: "object" } },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Turn 1", cache_control: customMarker },
          ],
        },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Turn 2" },
      ],
    };

    // Already has 3 explicit cache_control markers -> at most 1 more may be added (total = 4)
    const out3 = applyAnthropicCacheControl(preMarked);
    expect(countAllCacheControls(out3)).toBe(4);
    expect(
      (out3.system as Array<Record<string, unknown>>)[0]?.cache_control,
    ).toEqual(customMarker);
    expect(
      (out3.tools as Array<Record<string, unknown>>)[0]?.cache_control,
    ).toEqual(customMarker);
    const firstMsgContent = (
      out3.messages as Array<Record<string, unknown>>
    )[0]?.content as Array<Record<string, unknown>> | undefined;
    expect(firstMsgContent?.[0]?.cache_control).toEqual(customMarker);
    // Remaining 1 slot goes to tools tail
    expect(
      (out3.tools as Array<Record<string, unknown>>)[1]?.cache_control,
    ).toEqual({ type: "ephemeral" });

    // When 4 explicit breakpoints already exist, returns body untouched
    const out4 = applyAnthropicCacheControl(out3);
    expect(out4).toBe(out3);
    expect(countAllCacheControls(out4)).toBe(4);
  });

  test("injects cache_control only for Anthropic provider and never for OpenAI protocol", async () => {
    const seenPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        seenPayloads.push({ url: new URL(req.url).pathname, body });
        if (req.url.endsWith("/messages")) {
          return Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 20, output_tokens: 5 },
          });
        }
        return Response.json({
          id: "chatcmpl_1",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 20, completion_tokens: 5 },
        });
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.port}/v1`;
      const abort = new AbortController();

      const anthropicProxy = createModelConnectionProxy(
        { provider: "anthropic", baseUrl, apiKey: "sk-ant-test" },
        ["claude-sonnet-4-6"],
        ["search"],
        abort.signal,
      );
      const openaiProxy = createModelConnectionProxy(
        { provider: "openai", baseUrl, apiKey: "sk-oai-test" },
        ["gpt-4o"],
        ["search"],
        abort.signal,
      );

      const antInput = {
        model: "claude-sonnet-4-6",
        system: "System prompt",
        tools: [{ name: "search", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: "First" },
          { role: "assistant", content: "First reply" },
          { role: "user", content: "Second" },
        ],
      };
      const antRes = await anthropicProxy(antInput, abort.signal);
      expect(antRes.status).toBe(200);

      const oaiInput = {
        model: "gpt-4o",
        tools: [
          {
            type: "function",
            function: { name: "search", parameters: { type: "object" } },
          },
        ],
        messages: [
          { role: "system", content: "System prompt" },
          { role: "user", content: "First" },
          { role: "assistant", content: "First reply" },
          { role: "user", content: "Second" },
        ],
      };
      const oaiRes = await openaiProxy(oaiInput, abort.signal);
      expect(oaiRes.status).toBe(200);

      expect(seenPayloads).toHaveLength(2);
      expect(seenPayloads[0]?.url).toBe("/v1/messages");
      expect(countAllCacheControls(seenPayloads[0]?.body ?? {})).toBe(3);

      expect(seenPayloads[1]?.url).toBe("/v1/chat/completions");
      expect(countAllCacheControls(seenPayloads[1]?.body ?? {})).toBe(0);
      expect(seenPayloads[1]?.body).toEqual(oaiInput);
    } finally {
      server.stop(true);
    }
  });
});

describe("Wave 1 — Per-chunk stream idle timeout & Anthropic stop_reason integrity", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetModelCooldowns();
  });

  test("aborts stalled stream with retryable ModelStreamIdleTimeoutError and records timeout error breakdown", async () => {
    let upstreamSignalAborted = false;
    const breakdowns: Parameters<ModelProxyUsageBreakdownReporter>[0][] = [];

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          upstreamSignalAborted = true;
        },
        { once: true },
      );
      let sentFirst = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(
              encoder.encode(
                'data: {"type":"message_start","message":{"usage":{"input_tokens":40,"output_tokens":0}}}\n\n',
              ),
            );
            return;
          }
          // Hang indefinitely to trigger per-chunk idle timeout
          return new Promise<void>(() => {});
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    const runAbort = new AbortController();
    const proxy = createModelConnectionProxy(
      {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant",
      },
      ["claude-sonnet-4-6"],
      [],
      runAbort.signal,
      {
        streamIdleTimeoutMs: 45,
        ownerUserId: "u-timeout",
        onUsageBreakdown: (entry) => {
          breakdowns.push(entry);
        },
      },
    );

    const response = await proxy(
      {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      },
      runAbort.signal,
    );

    let caught: unknown;
    try {
      await readAllText(response);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ModelStreamIdleTimeoutError);
    expect((caught as ModelStreamIdleTimeoutError).retryable).toBe(true);
    expect((caught as ModelStreamIdleTimeoutError).errorKind).toBe("timeout");
    expect(upstreamSignalAborted).toBe(true);
    expect(breakdowns).toHaveLength(1);
    expect(breakdowns[0]?.status).toBe("error");
    expect(breakdowns[0]?.errorKind).toBe("timeout");
  });

  test("resets per-chunk idle timer on every valid chunk so long active streams complete cleanly and reports cache/TTFT/generation telemetry", async () => {
    let fakeNow = 10_000;
    const breakdowns: Parameters<ModelProxyUsageBreakdownReporter>[0][] = [];

    const sseFrames = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok","type":"message","role":"assistant","stop_reason":null,"usage":{"input_tokens":100,"cache_read_input_tokens":800,"cache_creation_input_tokens":100,"output_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"world!"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":60}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];

    globalThis.fetch = (async () => {
      let index = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (index >= sseFrames.length) {
            fakeNow += 50;
            controller.close();
            return;
          }
          // 22ms per chunk × 5 chunks = 110ms total (> 60ms idle timeout), proving per-chunk reset
          await sleepMs(22);
          fakeNow += 200;
          const frame = sseFrames[index] ?? "";
          index += 1;
          controller.enqueue(encoder.encode(frame));
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    const runAbort = new AbortController();
    const proxy = createModelConnectionProxy(
      {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant",
      },
      ["claude-sonnet-4-6"],
      [],
      runAbort.signal,
      {
        now: () => fakeNow,
        streamIdleTimeoutMs: 65,
        ownerUserId: "u-stream-ok",
        onUsageBreakdown: (entry) => {
          breakdowns.push(entry);
        },
      },
    );

    const response = await proxy(
      {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "stream test" }],
      },
      runAbort.signal,
    );
    const fullSse = await readAllText(response);
    expect(fullSse).toContain('"text":"world!"');
    expect(breakdowns).toHaveLength(1);
    // Logical input = 100 uncached + 800 cache_read + 100 cache_write = 1000
    expect(breakdowns[0]?.status).toBe("ok");
    expect(breakdowns[0]?.inputTokens).toBe(1000);
    expect(breakdowns[0]?.outputTokens).toBe(60);
    expect(breakdowns[0]?.cacheReadTokens).toBe(800);
    expect(breakdowns[0]?.cacheWriteTokens).toBe(100);
    // Request started at 10_000; frame 0 (message_start) at 10_200; frame 1 (first text_delta) at 10_400 => ttftMs = 400
    // Finalized at 11_050 => generationMs = 11_050 - 10_400 = 650
    expect(breakdowns[0]?.ttftMs).toBe(400);
    expect(breakdowns[0]?.generationMs).toBe(650);
  });

  test("rejects truncated Anthropic SSE streams missing stop_reason or message_stop instead of settling as ok", async () => {
    const scenarios = [
      {
        name: "truncated mid-content before message_delta and message_stop",
        frames: [
          'data: {"type":"message_start","message":{"stop_reason":null,"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial..."}}\n\n',
        ],
      },
      {
        name: "message_stop received without valid stop_reason",
        frames: [
          'data: {"type":"message_start","message":{"stop_reason":null,"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"no stop reason"}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ],
      },
      {
        name: "stop_reason received in message_delta but connection closed before message_stop",
        frames: [
          'data: {"type":"message_start","message":{"stop_reason":null,"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
        ],
      },
    ];

    for (const scenario of scenarios) {
      const breakdowns: Parameters<ModelProxyUsageBreakdownReporter>[0][] = [];
      globalThis.fetch = (async () => {
        let index = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (index >= scenario.frames.length) {
              controller.close();
              return;
            }
            const frame = scenario.frames[index] ?? "";
            index += 1;
            controller.enqueue(encoder.encode(frame));
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch;

      const runAbort = new AbortController();
      const proxy = createModelConnectionProxy(
        {
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com/v1",
          apiKey: "sk-ant",
        },
        ["claude-sonnet-4-6"],
        [],
        runAbort.signal,
        {
          ownerUserId: "u-trunc",
          onUsageBreakdown: (entry) => {
            breakdowns.push(entry);
          },
        },
      );

      const response = await proxy(
        {
          model: "claude-sonnet-4-6",
          stream: true,
          messages: [{ role: "user", content: scenario.name }],
        },
        runAbort.signal,
      );

      let caught: unknown;
      try {
        await readAllText(response);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AnthropicStreamTruncatedError);
      expect(breakdowns).toHaveLength(1);
      expect(breakdowns[0]?.status).toBe("error");
      expect(breakdowns[0]?.errorKind).toBe("incomplete_stream");
    }
  });

  test("model-fallback synchronizes per-chunk streamIdleMs after first output and cleans up timers", async () => {
    const midStallModel = {
      modelId: "prov/mid-stall",
      doGenerate: async (_options?: unknown) => ({ text: "unused" }),
      doStream: async (_options?: unknown) => {
        let sentFirst = false;
        return {
          stream: new ReadableStream<{ type?: string; delta?: string }>({
            pull(controller) {
              if (!sentFirst) {
                sentFirst = true;
                controller.enqueue({ type: "text-delta", delta: "first" });
                return;
              }
              return new Promise<void>(() => {});
            },
          }),
        };
      },
    };

    const wrappedStall = fallbackLanguageModel(
      midStallModel,
      midStallModel.modelId,
      {
        candidates: async () => ["prov/backup"],
        build: () => null,
        firstOutputMs: 200,
        streamIdleMs: 40,
        log: () => {},
      },
    );

    const { stream } = await wrappedStall.doStream({});
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.value?.delta).toBe("first");
    await expect(reader.read()).rejects.toBeInstanceOf(StreamIdleTimeout);

    // Active multi-chunk stream where total time > streamIdleMs succeeds cleanly
    const activeModel = {
      modelId: "prov/active",
      doGenerate: async (_options?: unknown) => ({ text: "unused" }),
      doStream: async (_options?: unknown) => {
        let count = 0;
        return {
          stream: new ReadableStream<{ type?: string; delta?: string }>({
            async pull(controller) {
              if (count >= 4) {
                controller.close();
                return;
              }
              await sleepMs(20);
              count += 1;
              controller.enqueue({ type: "text-delta", delta: `p${count}` });
            },
          }),
        };
      },
    };

    const wrappedActive = fallbackLanguageModel(
      activeModel,
      activeModel.modelId,
      {
        candidates: async () => [],
        build: () => null,
        firstOutputMs: 0,
        streamIdleMs: 55,
        log: () => {},
      },
    );

    const activeRes = await wrappedActive.doStream({});
    const activeReader = activeRes.stream.getReader();
    const collected: string[] = [];
    while (true) {
      const { value, done } = await activeReader.read();
      if (done) break;
      if (value?.delta) collected.push(value.delta);
    }
    expect(collected).toEqual(["p1", "p2", "p3", "p4"]);
  });
});

describe("Wave 1 — Usage ledger DDL migration, NULL backward compat, observed cache hit rate & TTFT/generation metrics", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory");
  });

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  test("ensureAllRuntimeTables migrates legacy chisabot_usage_events table, preserves legacy NULL rows, and computes observed cache hit rate + TTFT/throughput", async () => {
    if (!handle) throw new Error("PGlite handle not initialized");
    const sql = handle.db.$client;

    // 1. Simulate pre-Wave1 legacy table WITHOUT cache_read_tokens / cache_write_tokens / ttft_ms / generation_ms
    await sql.unsafe(`
      CREATE TABLE chisabot_usage_events (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        kind text NOT NULL DEFAULT 'chat',
        model_id text NOT NULL,
        effort text NOT NULL DEFAULT 'default',
        input_tokens bigint NOT NULL DEFAULT 0,
        output_tokens bigint NOT NULL DEFAULT 0,
        reasoning_tokens bigint NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        provider text NOT NULL DEFAULT '',
        agent_id text NOT NULL DEFAULT '',
        scenario text NOT NULL DEFAULT '',
        duration_ms bigint NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'ok',
        error_kind text NOT NULL DEFAULT ''
      );
    `);

    const fixedNowMs = Date.parse("2026-08-20T12:00:00.000Z");
    await sql.unsafe(
      `INSERT INTO chisabot_usage_events (
         id, owner_user_id, kind, model_id, effort,
         input_tokens, output_tokens, reasoning_tokens, created_at,
         provider, agent_id, scenario, duration_ms, status, error_kind
       ) VALUES ($1, $2, 'chat', 'gpt-4o', 'default', 4000, 200, 0, $3, 'openai', 'bot-1', 'chat', 600, 'ok', '')`,
      ["legacy-row-1", ADMIN_ACTOR.id, "2026-08-18T10:00:00.000Z"],
    );

    // 2. Run ensureAllRuntimeTables twice (idempotency check) to apply ALTER TABLE ADD COLUMN IF NOT EXISTS
    await ensureAllRuntimeTables(sql);
    await ensureAllRuntimeTables(sql);

    const pgStorage = createPgUsageBreakdownStorage(handle.db, {
      now: () => fixedNowMs,
    });
    const memStorage = createMemoryUsageBreakdownStorage({
      now: () => fixedNowMs,
    });

    // Seed identical legacy NULL equivalent row in memory storage
    await memStorage.insertEvent({
      ownerUserId: ADMIN_ACTOR.id,
      kind: "chat",
      modelId: "gpt-4o",
      inputTokens: 4000,
      outputTokens: 200,
      durationMs: 600,
      createdAt: Date.parse("2026-08-18T10:00:00.000Z"),
      provider: "openai",
      agentId: "bot-1",
      scenario: "chat",
    });

    const newFixtures = [
      // Anthropic cold cache write: cacheReadTokens = 0 (explicitly observed 0!), cacheWriteTokens = 900
      {
        ownerUserId: ADMIN_ACTOR.id,
        kind: "chat" as const,
        modelId: "claude-sonnet-4-20250514",
        provider: "anthropic",
        agentId: "bot-1",
        scenario: "chat",
        inputTokens: 1000,
        outputTokens: 100,
        durationMs: 1120,
        cacheReadTokens: 0,
        cacheWriteTokens: 900,
        ttftMs: 120,
        generationMs: 1000,
        createdAt: Date.parse("2026-08-19T10:00:00.000Z"),
      },
      // Anthropic warm cache read: cacheReadTokens = 900, cacheWriteTokens = 0
      {
        ownerUserId: ADMIN_ACTOR.id,
        kind: "chat" as const,
        modelId: "claude-sonnet-4-20250514",
        provider: "anthropic",
        agentId: "bot-1",
        scenario: "chat",
        inputTokens: 1000,
        outputTokens: 200,
        durationMs: 2280,
        cacheReadTokens: 900,
        cacheWriteTokens: 0,
        ttftMs: 280,
        generationMs: 2000,
        createdAt: Date.parse("2026-08-19T11:00:00.000Z"),
      },
      // Non-caching local model: cacheReadTokens = null, cacheWriteTokens = null (5000 tokens must NOT dilute hit rate!)
      {
        ownerUserId: ADMIN_ACTOR.id,
        kind: "chat" as const,
        modelId: "local-llama3",
        provider: "openai",
        agentId: "bot-2",
        scenario: "chat",
        inputTokens: 5000,
        outputTokens: 300,
        durationMs: 900,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        ttftMs: 300,
        generationMs: null,
        createdAt: Date.parse("2026-08-20T09:00:00.000Z"),
      },
    ];

    for (const item of newFixtures) {
      await pgStorage.insertEvent(item);
      await memStorage.insertEvent(item);
    }

    // 3. Verify PG and Memory storage parity on listEventsSince & legacy NULL handling
    const sinceIso = "2026-08-01T00:00:00.000Z";
    const pgEvents = await pgStorage.listEventsSince(ADMIN_ACTOR.id, sinceIso);
    const memEvents = await memStorage.listEventsSince(ADMIN_ACTOR.id, sinceIso);
    expect(pgEvents).toHaveLength(4);
    expect(memEvents).toHaveLength(4);

    const legacyFromPg = pgEvents.find((e) => e.id === "legacy-row-1");
    expect(legacyFromPg?.cacheReadTokens).toBeNull();
    expect(legacyFromPg?.cacheWriteTokens).toBeNull();
    expect(legacyFromPg?.ttftMs).toBeNull();
    expect(legacyFromPg?.generationMs).toBeNull();

    // Verify SQL aggregateSince pushdown computes observed input denominator accurately
    const sqlAgg = await pgStorage.aggregateSince?.(
      ADMIN_ACTOR.id,
      sinceIso,
      "UTC",
      "2026-08-18",
      "2026-08-20",
    );
    expect(sqlAgg).toBeDefined();
    const anthropicAgg = sqlAgg?.find(
      (r) => r.modelId === "claude-sonnet-4-20250514",
    );
    expect(anthropicAgg?.inputTokens).toBe(2000);
    expect(anthropicAgg?.cacheReadTokens).toBe(900);
    expect(anthropicAgg?.cacheWriteTokens).toBe(900);
    expect(anthropicAgg?.cacheReadObservedInputTokens).toBe(2000);
    expect(anthropicAgg?.timedRequests).toBe(2);
    expect(anthropicAgg?.measuredOutputTokens).toBe(300);

    // 4. Verify observed denominator cache hit rate & TTFT / throughput in buildUsageAnalytics
    for (const events of [pgEvents, memEvents]) {
      const report = buildUsageAnalytics(events);
      // Total input preserves all 4 events: 4000 + 1000 + 1000 + 5000 = 11_000
      expect(report.summary.inputTokens).toBe(11_000);
      expect(report.cache?.totalInputTokens).toBe(11_000);
      // Only the 2 Anthropic calls reported cacheReadTokens (0 and 900): observed denominator = 1000 + 1000 = 2000!
      expect(report.cache?.observedRequests).toBe(2);
      expect(report.cache?.cacheReadObservedInputTokens).toBe(2000);
      expect(report.cache?.cacheUnobservedInputTokens).toBe(9000);
      expect(report.cache?.cacheReadTokens).toBe(900);
      expect(report.cache?.cacheWriteTokens).toBe(900);
      // Hit rate = 900 / 2000 = 0.45 (NOT 900 / 11000 = 0.0818!)
      expect(report.cache?.cacheHitRate).toBeCloseTo(0.45, 6);
      expect(report.cache?.cacheWriteRate).toBeCloseTo(0.45, 6);

      // TTFT samples: [120, 280, 300] => avg = 233, p50 = 280
      expect(report.streaming?.ttft).toEqual({
        avgMs: 233,
        p50Ms: 280,
        p95Ms: 300,
        maxMs: 300,
        samples: 3,
      });
      // Generation throughput: only events with generationMs > 0 ([1000ms/100tok, 2000ms/200tok]) => 300 tok / 3.0s = 100 tok/s
      expect(report.streaming?.generation).toEqual({
        totalGenerationMs: 3000,
        avgGenerationMs: 1500,
        p50GenerationMs: 2000,
        measuredOutputTokens: 300,
        outputTokensPerSec: 100,
        samples: 2,
      });

      // Per-provider bucket check: openai bucket has 0 observed cache requests -> cacheHitRate is null
      const openaiBucket = report.byProvider.find((b) => b.key === "openai");
      expect(openaiBucket?.inputTokens).toBe(9000);
      expect(openaiBucket?.cacheReadObservedInputTokens).toBe(0);
      expect(openaiBucket?.cacheHitRate).toBeNull();

      const anthropicBucket = report.byProvider.find(
        (b) => b.key === "anthropic",
      );
      expect(anthropicBucket?.cacheHitRate).toBeCloseTo(0.45, 6);
      expect(anthropicBucket?.outputTokensPerSec).toBe(100);
    }

    // 5. Verify HTTP routes (/extended, /detail, /export.csv) & metadata-only CSV invariant
    const service = createUsageBreakdownService(pgStorage, {
      now: () => fixedNowMs,
    });
    const app = service.routes(requireActor(ADMIN_ACTOR));

    const extRes = await app.request("/extended?days=30");
    expect(extRes.status).toBe(200);
    const extJson = (await extRes.json()) as {
      analytics: ReturnType<typeof buildUsageAnalytics>;
    };
    expect(extJson.analytics.cache?.cacheHitRate).toBeCloseTo(0.45, 6);
    expect(extJson.analytics.streaming?.generation.outputTokensPerSec).toBe(100);

    const csv = buildUsageCsv(pgEvents);
    const headerLine = csv.split("\r\n")[0] ?? "";
    expect(headerLine).toContain(
      "cache_read_tokens,cache_write_tokens,ttft_ms,generation_ms",
    );
    expect(headerLine).not.toContain("prompt");
    expect(headerLine).not.toContain("content");
    expect(headerLine).not.toContain("messages");
  });

  test("context-usage captures cacheRead/cacheWrite + streaming TTFT/generationMs and aggregates observed session cacheHitRate", async () => {
    expect(
      readStepUsage({
        inputTokens: { total: 1200, cacheRead: 900, cacheWrite: 100 },
        outputTokens: { total: 150 },
      }),
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 150,
      cachedInputTokens: 900,
      cacheWriteTokens: 100,
    });

    let clock = 5000;
    const mockModel = meterLanguageModel(
      {
        modelId: "claude-sonnet-4-6",
        async doStream() {
          const chunks = [
            { type: "stream-start" },
            { type: "text-delta", delta: "Hi" },
            {
              type: "finish",
              usage: {
                inputTokens: { total: 1000, cacheRead: 750, cacheWrite: 50 },
                outputTokens: { total: 80 },
              },
            },
          ];
          let idx = 0;
          return {
            stream: new ReadableStream({
              async pull(controller) {
                await Promise.resolve();
                if (idx >= chunks.length) {
                  controller.close();
                  return;
                }
                const item = chunks[idx];
                idx += 1;
                if (item?.type === "text-delta") clock += 140;
                if (item?.type === "finish") clock += 400;
                controller.enqueue(item);
              },
            }),
          };
        },
      },
      { now: () => clock },
    );

    const emitted: BaseEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      meterRun(
        () =>
          new Observable<BaseEvent>((subscriber) => {
            void (async () => {
              const res = await mockModel.doStream();
              const reader = res.stream.getReader();
              while (true) {
                const { done } = await reader.read();
                if (done) break;
              }
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: "t-1",
                runId: "r-1",
              } as BaseEvent);
              subscriber.complete();
            })().catch((err) => subscriber.error(err));
          }),
      ).subscribe({
        next: (ev) => emitted.push(ev),
        error: reject,
        complete: resolve,
      });
    });

    const finishedEvent = emitted[0] as unknown as Record<string, unknown>;
    const reading = readingFromRunFinished({
      event: finishedEvent,
      created_at: "2026-08-20T12:00:00.000Z",
    });
    expect(reading).toMatchObject({
      tokens: 1080,
      inputTokens: 1000,
      outputTokens: 80,
      cachedInputTokens: 750,
      cacheWriteTokens: 50,
      ttftMs: 140,
      generationMs: 400,
      model: "claude-sonnet-4-6",
      source: "measured",
    });

    // Session spend excludes non-cache turn from observed cacheHitRate denominator
    const spend = aggregateSessionSpend([
      { event: finishedEvent, created_at: "2026-08-20T12:00:00.000Z" },
      {
        created_at: "2026-08-20T11:59:00.000Z",
        event: {
          type: "RUN_FINISHED",
          metadata: {
            contextUsage: {
              model: "local-no-cache",
              inputTokens: 8000,
              outputTokens: 100,
            },
          },
        },
      },
    ]);
    expect(spend?.inputTokens).toBe(9000);
    expect(spend?.cacheReadObservedInputTokens).toBe(1000);
    expect(spend?.cacheHitRate).toBeCloseTo(0.75, 6);
    expect(spend?.avgTtftMs).toBe(140);
    expect(spend?.outputTokensPerSec).toBe(200);
  });
});

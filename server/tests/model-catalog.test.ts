import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { createPlatformAdminRoutes } from "../src/admin/platform-routes";
import type { AppVariables } from "../src/auth/guards";
import {
  createModelCatalogService,
  ModelCatalogError,
} from "../src/model-catalog";
import type {
  ModelConnectionRuntime,
  ModelSettingsService,
} from "../src/model-settings";

function mockFetch(
  handler: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return handler as unknown as typeof fetch;
}

describe("createModelCatalogService", () => {
  test("uses pooled API keys when primary apiKey is absent and falls back on 401/403", async () => {
    const seenAuthHeaders: string[] = [];
    let currentConnection: ModelConnectionRuntime = {
      provider: "openai",
      model: "grok-4.7",
      baseUrl: "https://gateway.example.com/v1",
      useApiKey: true,
      apiKey: null,
      pooledKeys: [
        { id: "k1", label: "主池", apiKey: "sk-expired" },
        { id: "k2", label: "备池", apiKey: "sk-valid" },
      ],
    };

    const catalog = createModelCatalogService({
      resolveConnection: async () => currentConnection,
      fetch: mockFetch(async (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenAuthHeaders.push(auth);
        if (auth === "Bearer sk-expired") {
          return new Response(JSON.stringify({ error: "invalid_api_key" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              { id: "grok-4.7", owned_by: "xai" },
              { id: "openai/gpt-5", owned_by: "openai" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const result = await catalog.list();
    expect(seenAuthHeaders).toEqual(["Bearer sk-expired", "Bearer sk-valid"]);
    expect(result.models.map((m) => m.id)).toEqual([
      "grok-4.7",
      "openai/gpt-5",
    ]);

    // Changing pooledKeys updates the cache key and forces a fresh request.
    currentConnection = {
      ...currentConnection,
      pooledKeys: [{ id: "k3", label: "新池", apiKey: "sk-fresh" }],
    };
    const next = await catalog.list();
    expect(seenAuthHeaders.at(-1)).toBe("Bearer sk-fresh");
    expect(next.models.map((m) => m.id)).toEqual(["grok-4.7", "openai/gpt-5"]);
  });

  test("fails over pooled API keys on 429/402 and prioritizes the healthy key on manual refresh", async () => {
    const seenAuthHeaders: string[] = [];
    let secondKeyRateLimited = false;
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://gateway.example.com/v1",
        useApiKey: true,
        apiKey: null,
        pooledKeys: [
          { id: "k1", label: "主池", apiKey: "sk-rate-limited" },
          { id: "k2", label: "备池", apiKey: "sk-quota-empty" },
          { id: "k3", label: "可用池", apiKey: "sk-healthy" },
        ],
      }),
      fetch: mockFetch(async (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenAuthHeaders.push(auth);
        if (auth === "Bearer sk-rate-limited") {
          return new Response(JSON.stringify({ error: "rate_limit_exceeded" }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        if (auth === "Bearer sk-quota-empty") {
          return new Response(JSON.stringify({ error: "insufficient_quota" }), {
            status: 402,
            headers: { "content-type": "application/json" },
          });
        }
        if (auth === "Bearer sk-healthy" && secondKeyRateLimited) {
          return new Response(JSON.stringify({ error: "rate_limit_exceeded" }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "grok-4.7", owned_by: "xai" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const first = await catalog.list();
    expect(first.models.map((m) => m.id)).toEqual(["grok-4.7"]);
    expect(seenAuthHeaders).toEqual([
      "Bearer sk-rate-limited",
      "Bearer sk-quota-empty",
      "Bearer sk-healthy",
    ]);

    // Manual refresh starts with the last healthy key rather than re-hitting the 429 key first.
    seenAuthHeaders.length = 0;
    const refreshed = await catalog.list({ refresh: true });
    expect(refreshed.models.map((m) => m.id)).toEqual(["grok-4.7"]);
    expect(seenAuthHeaders).toEqual(["Bearer sk-healthy"]);

    // If all pooled keys fail on manual refresh, all keys are tried and ModelCatalogError is thrown
    // with a safe message that never leaks secrets or upstream prose.
    seenAuthHeaders.length = 0;
    secondKeyRateLimited = true;
    let refreshErr: unknown;
    try {
      await catalog.list({ refresh: true });
    } catch (error) {
      refreshErr = error;
    }
    expect(refreshErr).toBeInstanceOf(ModelCatalogError);
    expect((refreshErr as Error).message).toContain("额度");
    expect((refreshErr as Error).message).not.toContain("sk-");
    expect((refreshErr as Error).message).not.toContain("insufficient_quota");
    expect(seenAuthHeaders).toEqual([
      "Bearer sk-healthy",
      "Bearer sk-rate-limited",
      "Bearer sk-quota-empty",
    ]);
  });

  test("follows Anthropic has_more + after_id pagination across pages", async () => {
    const requestedUrls: string[] = [];
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        baseUrl: "https://api.anthropic.com/v1",
        useApiKey: true,
        apiKey: "sk-ant-key",
      }),
      fetch: mockFetch(async (url, init) => {
        const u = String(url);
        requestedUrls.push(u);
        const headers = new Headers(init?.headers);
        expect(headers.get("x-api-key")).toBe("sk-ant-key");
        expect(headers.get("anthropic-version")).toBe("2023-06-01");

        if (!u.includes("after_id=")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "claude-sonnet-4-20250514",
                  display_name: "Claude Sonnet 4",
                },
              ],
              has_more: true,
              last_id: "claude-sonnet-4-20250514",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "claude-3-5-haiku-20241022",
                display_name: "Claude 3.5 Haiku",
              },
            ],
            has_more: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const result = await catalog.list();
    expect(requestedUrls).toEqual([
      "https://api.anthropic.com/v1/models",
      "https://api.anthropic.com/v1/models?after_id=claude-sonnet-4-20250514",
    ]);
    expect(result.models.map((m) => m.id)).toEqual([
      "claude-sonnet-4-20250514",
      "claude-3-5-haiku-20241022",
    ]);
  });

  test("retains page-1 models when after_id continuation page fails", async () => {
    const requestedUrls: string[] = [];
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        baseUrl: "https://relay.example.com/v1",
        useApiKey: true,
        apiKey: "sk-ant-relay",
      }),
      fetch: mockFetch(async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (!u.includes("after_id=")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "claude-sonnet-4-20250514",
                  display_name: "Claude Sonnet 4",
                },
              ],
              has_more: true,
              last_id: "claude-sonnet-4-20250514",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("after_id unsupported", { status: 400 });
      }),
    });

    const result = await catalog.list();
    expect(requestedUrls).toEqual([
      "https://relay.example.com/v1/models",
      "https://relay.example.com/v1/models?after_id=claude-sonnet-4-20250514",
    ]);
    expect(result.models.map((m) => m.id)).toEqual([
      "claude-sonnet-4-20250514",
    ]);
  });

  test("supports keyless local endpoints (useApiKey: false) for OpenAI and Anthropic protocols", async () => {
    const seenHeaders: Array<{
      auth: string | null;
      xApiKey: string | null;
      version: string | null;
    }> = [];
    let provider: "openai" | "anthropic" = "openai";
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider,
        model: "local-model",
        baseUrl: "http://127.0.0.1:8080/v1",
        useApiKey: false,
        apiKey: null,
      }),
      fetch: mockFetch(async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenHeaders.push({
          auth: headers.get("authorization"),
          xApiKey: headers.get("x-api-key"),
          version: headers.get("anthropic-version"),
        });
        return new Response(
          JSON.stringify({ data: [{ id: "local-model" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const openaiRes = await catalog.list();
    expect(openaiRes.models.map((m) => m.id)).toEqual(["local-model"]);

    provider = "anthropic";
    const antRes = await catalog.list();
    expect(antRes.models.map((m) => m.id)).toEqual(["local-model"]);

    expect(seenHeaders).toEqual([
      { auth: null, xApiKey: null, version: null },
      { auth: null, xApiKey: null, version: "2023-06-01" },
    ]);
  });

  test("returns stale catalog on passive read failure, throws on explicit refresh, and prevents invalidated in-flight fetch from poisoning cache", async () => {
    let phase: "initial" | "down" | "race-old" | "race-new" = "initial";
    let releaseOldFetch!: () => void;
    const oldFetchStarted = new Promise<void>((resolve) => {
      releaseOldFetch = resolve;
    });
    let allowOldFetchFinish!: () => void;
    const oldFetchGate = new Promise<void>((resolve) => {
      allowOldFetchFinish = resolve;
    });

    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://gateway.example.com/v1",
        useApiKey: true,
        apiKey: "sk-secret-value",
      }),
      fetch: mockFetch(async () => {
        if (phase === "initial") {
          return new Response(
            JSON.stringify({ data: [{ id: "grok-4.7" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (phase === "down") {
          return new Response("upstream failure sk-secret-value", {
            status: 502,
          });
        }
        if (phase === "race-old") {
          releaseOldFetch();
          await oldFetchGate;
          return new Response(
            JSON.stringify({ data: [{ id: "stale-from-old-generation" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ data: [{ id: "fresh-from-new-generation" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const initial = await catalog.list();
    expect(initial.models.map((m) => m.id)).toEqual(["grok-4.7"]);

    // Passive read falls back to stale cache after invalidation when gateway is down.
    catalog.invalidate();
    phase = "down";
    const stale = await catalog.list();
    expect(stale.stale).toBe(true);
    expect(stale.models.map((m) => m.id)).toEqual(["grok-4.7"]);

    // Explicit refresh reports safe error without leaking secrets or upstream body.
    let refreshError: unknown;
    try {
      await catalog.list({ refresh: true });
    } catch (error) {
      refreshError = error;
    }
    expect(refreshError).toBeInstanceOf(ModelCatalogError);
    expect((refreshError as Error).message).not.toContain("sk-secret-value");
    expect((refreshError as Error).message).not.toContain("upstream failure");

    // In-flight fetch invalidated mid-flight must not overwrite newer generation's cache.
    catalog.invalidate();
    phase = "race-old";
    const oldPromise = catalog.list();
    await oldFetchStarted;

    catalog.invalidate();
    phase = "race-new";
    const fresh = await catalog.list();
    expect(fresh.models.map((m) => m.id)).toEqual([
      "fresh-from-new-generation",
    ]);

    allowOldFetchFinish();
    await oldPromise;

    const cachedAfterRace = await catalog.list();
    expect(cachedAfterRace.models.map((m) => m.id)).toEqual([
      "fresh-from-new-generation",
    ]);
  });

  test("accepts has_more: true without last_id (allowPartial) instead of failing with 503", async () => {
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://relay.example.com/v1",
        useApiKey: true,
        apiKey: "sk-relay",
      }),
      fetch: mockFetch(async () => {
        return new Response(
          JSON.stringify({
            data: [{ id: "grok-4.7", owned_by: "xai" }],
            has_more: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const result = await catalog.list();
    expect(result.models.map((m) => m.id)).toEqual(["grok-4.7"]);
  });

  test("falls back to Ollama /api/tags when /v1/models returns 404 or empty list", async () => {
    const urls: string[] = [];
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "openai",
        model: "qwen3:8b",
        baseUrl: "http://127.0.0.1:11434/v1",
        useApiKey: false,
        apiKey: null,
      }),
      fetch: mockFetch(async (url) => {
        const u = String(url);
        urls.push(u);
        if (u.endsWith("/v1/models")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(
          JSON.stringify({
            models: [{ name: "qwen3:8b" }, { name: "deepseek-r1:14b" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const result = await catalog.list();
    expect(urls).toEqual([
      "http://127.0.0.1:11434/v1/models",
      "http://127.0.0.1:11434/api/tags",
    ]);
    expect(result.models).toEqual([
      { id: "qwen3:8b", label: "qwen3:8b", provider: "ollama" },
      { id: "deepseek-r1:14b", label: "deepseek-r1:14b", provider: "ollama" },
    ]);
  });

  test("aborts cleanly via AbortController timeout without dangling timers", async () => {
    const catalog = createModelCatalogService({
      timeoutMs: 30,
      resolveConnection: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://slow.example.com/v1",
        useApiKey: true,
        apiKey: "sk-slow",
      }),
      fetch: mockFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      ),
    });

    let caught: unknown;
    try {
      await catalog.list();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelCatalogError);
    expect((caught as Error).message).toContain("超时");
  });

  test("PUT /api/admin/model-settings invalidates modelCatalog cache immediately", async () => {
    let invalidated = 0;
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", { id: "u-admin", email: "a@b.c", role: "admin" });
      await next();
    };
    const modelSettings: ModelSettingsService = {
      get: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://api.example.com/v1",
        useApiKey: true,
        hasApiKey: true,
        source: "saved",
      }),
      save: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://api.example.com/v1",
        useApiKey: true,
        hasApiKey: true,
        source: "saved",
      }),
      test: async () => ({ ok: true, message: "ok", latencyMs: 1 }),
      discover: async () => ({ ok: true, models: [], latencyMs: 1 }),
      resolve: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://api.example.com/v1",
        useApiKey: true,
        apiKey: "sk-1",
      }),
    };
    const app = createPlatformAdminRoutes({
      requireUser,
      jsonWriteBodyLimit: async (_context, next) => {
        await next();
      },
      modelSettings,
      modelCatalog: {
        list: async () => ({ models: [], fetchedAt: Date.now() }),
        invalidate: () => {
          invalidated += 1;
        },
        sync: () => ({}),
        startAutoRefresh: () => () => {},
      },
    });

    const response = await app.request("/api/admin/model-settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://api.example.com/v1",
        useApiKey: true,
        apiKey: "sk-1",
      }),
    });
    expect(response.status).toBe(200);
    expect(invalidated).toBe(1);
  });

  test("returns structured configured: false empty catalog (HTTP 200 on /api/models) when API key is unset, while keeping 503 for real upstream failures", async () => {
    let fetchCalls = 0;
    let apiKey: string | null = "sk-initial";
    let upstreamStatus = 200;

    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://gateway.example.com/v1",
        useApiKey: true,
        apiKey,
      }),
      fetch: mockFetch(async () => {
        fetchCalls += 1;
        if (upstreamStatus !== 200) {
          return new Response("upstream down", { status: upstreamStatus });
        }
        return new Response(
          JSON.stringify({ data: [{ id: "grok-4.7", owned_by: "xai" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", { id: "u-1", email: "u@example.com", role: "user" });
      await next();
    };
    const app = createPlatformAdminRoutes({
      requireUser,
      jsonWriteBodyLimit: async (_c, next) => {
        await next();
      },
      modelCatalog: catalog,
    });

    // Initially configured: returns configured: true with models.
    const initialRes = await app.request("/api/models");
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as {
      configured?: boolean;
      models: Array<{ id: string }>;
    };
    expect(initialBody.configured).toBe(true);
    expect(initialBody.models.map((m) => m.id)).toEqual(["grok-4.7"]);

    // Clearing key: returns HTTP 200 configured: false without calling upstream or serving stale models.
    apiKey = null;
    fetchCalls = 0;
    const unconfiguredRes = await app.request("/api/models");
    expect(unconfiguredRes.status).toBe(200);
    const unconfiguredBody = (await unconfiguredRes.json()) as {
      configured?: boolean;
      models: unknown[];
    };
    expect(unconfiguredBody.configured).toBe(false);
    expect(unconfiguredBody.models).toEqual([]);
    expect(fetchCalls).toBe(0);

    const refreshUnconfiguredRes = await app.request("/api/models?refresh=1");
    expect(refreshUnconfiguredRes.status).toBe(200);
    expect(
      ((await refreshUnconfiguredRes.json()) as { configured?: boolean })
        .configured,
    ).toBe(false);
    expect(fetchCalls).toBe(0);

    // Restoring key with an unreachable gateway still reports HTTP 503.
    apiKey = "sk-configured";
    upstreamStatus = 502;
    const outageRes = await app.request("/api/models");
    expect(outageRes.status).toBe(503);
    expect(fetchCalls).toBe(1);
  });
});

describe("model catalog cold view read coalescing", () => {
  test("merges provider status and context-override reads into one parallel pass shared by concurrent and warm readers", async () => {
    let overrideReads = 0;
    let providerReads = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const slow = async <T>(value: T): Promise<T> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return value;
    };
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "openai",
        model: "m",
        baseUrl: "https://gateway.example.com/v1",
        useApiKey: true,
        apiKey: "sk-live",
      }),
      fetch: mockFetch(async () =>
        new Response(
          JSON.stringify({
            data: [{ id: "m", magpie_label: "M · Provider" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
      resolveProviders: async () => {
        providerReads += 1;
        return slow([
          { id: "p", name: "Provider", ready: true, enabled: true },
        ]);
      },
      resolveContextOverrides: async () => {
        overrideReads += 1;
        return slow([]);
      },
    });

    // Cold start: four resolvers read list() at once — one coalesced projection pass.
    const burst = await Promise.all(
      Array.from({ length: 4 }, () => catalog.list()),
    );
    expect(burst.every((entry) => entry.models.length === 1)).toBe(true);
    expect(overrideReads).toBe(1);
    expect(providerReads).toBe(1);
    expect(maxInFlight).toBe(2);

    // Warm reads reuse the memo instead of re-reading the projection dependencies.
    for (let i = 0; i < 4; i += 1) await catalog.list();
    expect(overrideReads).toBe(1);
    expect(providerReads).toBe(1);

    // Invalidation re-arms the read.
    catalog.invalidate();
    await catalog.list();
    expect(overrideReads).toBe(2);
    expect(providerReads).toBe(2);
  });

  test("coalescing keeps provider-driven filtering correct when providers arrive from the shared pass", async () => {
    const catalog = createModelCatalogService({
      resolveConnection: async () => ({
        provider: "openai",
        model: "m",
        baseUrl: "https://gateway.example.com/v1",
        useApiKey: true,
        apiKey: "sk-live",
      }),
      fetch: mockFetch(async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "p1/model-a", magpie_label: "A · Provider One" },
              { id: "p2/model-b", magpie_label: "B · Provider Two" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
      resolveProviders: async () => [
        { id: "p1", name: "Provider One", ready: true, enabled: true },
        { id: "p2", name: "Provider Two", ready: true, enabled: false },
      ],
      resolveContextOverrides: async () => [],
    });
    const result = await catalog.list();
    expect(result.models.map((m) => m.id)).toEqual(["p1/model-a"]);
    expect(result.providers?.map((p) => p.id)).toEqual(["p1", "p2"]);
  });
});

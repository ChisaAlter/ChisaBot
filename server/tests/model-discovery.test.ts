import { describe, expect, test } from "bun:test";
import { createPlatformAdminRoutes } from "../src/admin/platform-routes";
import { createModelKeyPool } from "../src/conversations/key-pool";
import { encryptSecret } from "../src/credentials";
import {
  createModelSettingsService,
  type ModelSettingsSnapshot,
  type ModelSettingsStore,
  ModelSettingsValidationError,
  modelPoolId,
} from "../src/model-settings";

const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function mockFetch(
  handler: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return handler as unknown as typeof fetch;
}

function createMemoryStore(
  initial: ModelSettingsSnapshot | null = null,
): ModelSettingsStore {
  let snapshot = initial;
  return {
    async read() {
      return snapshot;
    },
    async update(change) {
      snapshot = await change(snapshot);
      return snapshot;
    },
  };
}

function createService(options: {
  store?: ModelSettingsStore;
  fetch: typeof fetch;
  fallbackApiKey?: () => Promise<string | null>;
  discoverTimeoutMs?: number;
}) {
  return createModelSettingsService({
    store: options.store ?? createMemoryStore(),
    encryptionKey: ENCRYPTION_KEY,
    fallback: {
      provider: "openai",
      model: "gpt-4o",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
    },
    fallbackApiKey: options.fallbackApiKey ?? (async () => null),
    fetch: options.fetch,
    discoverTimeoutMs: options.discoverTimeoutMs,
  });
}

describe("model settings draft discovery", () => {
  test("discovers OpenAI-compatible models with Bearer auth without requiring model ID", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenRedirect = "";
    const service = createService({
      fetch: (async (url, init) => {
        seenUrl = String(url);
        const headers = new Headers(init?.headers);
        seenAuth = headers.get("authorization") ?? "";
        seenRedirect = init?.redirect ?? "";
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              { id: "deepseek-chat", owned_by: "deepseek" },
              { id: "deepseek-reasoner", owned_by: "deepseek" },
              { id: "text-embedding-3", kind: "embedding" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const result = await service.discover({
      provider: "openai",
      baseUrl: "https://api.deepseek.com",
      useApiKey: true,
      apiKey: "sk-deepseek-test",
    });

    expect(result.ok).toBe(true);
    expect(seenUrl).toBe("https://api.deepseek.com/v1/models");
    expect(seenAuth).toBe("Bearer sk-deepseek-test");
    expect(seenRedirect).toBe("error");
    expect(result.models.map((m) => m.id)).toEqual([
      "deepseek-chat",
      "deepseek-reasoner",
    ]);
  });

  test("discovers Anthropic models with x-api-key and anthropic-version headers", async () => {
    let seenUrl = "";
    let seenKey = "";
    let seenVersion = "";
    const service = createService({
      fetch: (async (url, init) => {
        seenUrl = String(url);
        const headers = new Headers(init?.headers);
        seenKey = headers.get("x-api-key") ?? "";
        seenVersion = headers.get("anthropic-version") ?? "";
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "claude-sonnet-4-20250514",
                display_name: "Claude Sonnet 4",
                type: "model",
              },
              {
                id: "claude-3-5-haiku-20241022",
                display_name: "Claude 3.5 Haiku",
                type: "model",
              },
            ],
            has_more: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const result = await service.discover({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      useApiKey: true,
      apiKey: "sk-ant-test",
    });

    expect(result.ok).toBe(true);
    expect(seenUrl).toBe("https://api.anthropic.com/v1/models");
    expect(seenKey).toBe("sk-ant-test");
    expect(seenVersion).toBe("2023-06-01");
    expect(result.models).toEqual([
      {
        id: "claude-sonnet-4-20250514",
        label: "Claude Sonnet 4",
        provider: "",
      },
      {
        id: "claude-3-5-haiku-20241022",
        label: "Claude 3.5 Haiku",
        provider: "",
      },
    ]);
  });

  test("falls back to Ollama /api/tags when /v1/models returns 404 or empty list", async () => {
    const requestedUrls: string[] = [];
    const service404 = createService({
      fetch: (async (url) => {
        requestedUrls.push(String(url));
        if (String(url).endsWith("/v1/models")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(
          JSON.stringify({
            models: [
              { name: "qwen2.5:14b", model: "qwen2.5:14b" },
              { name: "llama3.2:latest", model: "llama3.2:latest" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const res404 = await service404.discover({
      provider: "openai",
      baseUrl: "http://127.0.0.1:11434/v1",
      useApiKey: false,
    });
    expect(res404.ok).toBe(true);
    expect(requestedUrls).toEqual([
      "http://127.0.0.1:11434/v1/models",
      "http://127.0.0.1:11434/api/tags",
    ]);
    expect(res404.models.map((m) => m.id)).toEqual([
      "qwen2.5:14b",
      "llama3.2:latest",
    ]);

    const serviceEmpty = createService({
      fetch: (async (url) => {
        if (String(url).endsWith("/v1/models")) {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            models: [{ name: "deepseek-r1:8b" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const resEmpty = await serviceEmpty.discover({
      provider: "openai",
      baseUrl: "http://localhost:11434/v1",
      useApiKey: false,
    });
    expect(resEmpty.ok).toBe(true);
    expect(resEmpty.models.map((m) => m.id)).toEqual(["deepseek-r1:8b"]);
  });

  test("reuses stored encrypted API key for active endpoint and rejects reuse on changed baseUrl or protocol", async () => {
    const encrypted = await encryptSecret(ENCRYPTION_KEY, "sk-stored-secret");
    const store = createMemoryStore({
      connection: {
        provider: "openai",
        model: "deepseek-chat",
        baseUrl: "https://api.deepseek.com/v1",
        useApiKey: true,
      },
      encryptedApiKey: encrypted,
    });
    let seenAuth = "";
    const service = createService({
      store,
      fetch: (async (_url, init) => {
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const okResult = await service.discover({
      provider: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      useApiKey: true,
    });
    expect(okResult.ok).toBe(true);
    expect(seenAuth).toBe("Bearer sk-stored-secret");

    await expect(
      service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
      }),
    ).rejects.toBeInstanceOf(ModelSettingsValidationError);

    await expect(
      service.discover({
        provider: "anthropic",
        baseUrl: "https://api.deepseek.com/v1",
        useApiKey: true,
      }),
    ).rejects.toBeInstanceOf(ModelSettingsValidationError);
  });

  test("rejects invalid URLs with embedded credentials, query params, hash, or non-http scheme", async () => {
    const service = createService({
      fetch: mockFetch(async () => new Response("{}")),
    });

    for (const badUrl of [
      "ftp://example.com/v1",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com/v1?key=123",
      "https://api.openai.com/v1#frag",
      "not-a-url",
    ]) {
      await expect(
        service.discover({
          provider: "openai",
          baseUrl: badUrl,
          useApiKey: false,
        }),
      ).rejects.toBeInstanceOf(ModelSettingsValidationError);
    }
  });

  test("rejects oversized responses (> 2 MB) safely", async () => {
    const serviceHeaderCap = createService({
      fetch: mockFetch(
        async () =>
          new Response("{}", {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-length": String(3 * 1024 * 1024),
            },
          }),
      ),
    });

    const headerRes = await serviceHeaderCap.discover({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
      apiKey: "sk-test",
    });
    expect(headerRes.ok).toBe(false);
    expect(headerRes.message).toContain("2 MB");

    const hugeChunk = new Uint8Array(2 * 1024 * 1024 + 64).fill(97);
    const serviceStreamCap = createService({
      fetch: mockFetch(
        async () =>
          new Response(hugeChunk, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    });

    const streamRes = await serviceStreamCap.discover({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
      apiKey: "sk-test",
    });
    expect(streamRes.ok).toBe(false);
    expect(streamRes.message).toContain("2 MB");
  });

  test("maps 401, 404, and timeout to safe Chinese messages without leaking secrets or upstream body", async () => {
    const secret = "sk-super-secret-value-999";
    const service401 = createService({
      fetch: mockFetch(
        async () => new Response(`Invalid key: ${secret}`, { status: 401 }),
      ),
    });
    const res401 = await service401.discover({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
      apiKey: secret,
    });
    expect(res401.ok).toBe(false);
    expect(res401.message).toContain("认证失败");
    expect(res401.message).not.toContain(secret);

    const service404 = createService({
      fetch: mockFetch(
        async () =>
          new Response("upstream custom 404 body", {
            status: 404,
          }),
      ),
    });
    const res404 = await service404.discover({
      provider: "openai",
      baseUrl: "https://gateway.example.com/v1",
      useApiKey: true,
      apiKey: secret,
    });
    expect(res404.ok).toBe(false);
    expect(res404.message).toContain("/models");
    expect(res404.message).not.toContain("upstream custom 404 body");

    const serviceTimeout = createService({
      discoverTimeoutMs: 40,
      fetch: mockFetch(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      ),
    });
    const resTimeout = await serviceTimeout.discover({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
      apiKey: secret,
    });
    expect(resTimeout.ok).toBe(false);
    expect(resTimeout.message).toContain("超时");
  });

  test("POST /api/admin/model-settings/discover enforces admin auth and Cache-Control: no-store", async () => {
    const service = createService({
      fetch: mockFetch(
        async () =>
          new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    });

    let currentRole: "admin" | "user" = "user";
    const routes = createPlatformAdminRoutes({
      requireUser: async (context, next) => {
        context.set("actor", {
          id: "u1",
          email: "admin@example.com",
          name: "Admin",
          role: currentRole,
        });
        await next();
      },
      jsonWriteBodyLimit: async (_context, next) => {
        await next();
      },
      modelSettings: service,
    });

    const forbidden = await routes.request(
      "/api/admin/model-settings/discover",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openai",
          baseUrl: "https://api.deepseek.com/v1",
          useApiKey: true,
          apiKey: "sk-test",
        }),
      },
    );
    expect(forbidden.status).toBe(403);

    currentRole = "admin";
    const ok = await routes.request("/api/admin/model-settings/discover", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        baseUrl: "https://api.deepseek.com/v1",
        useApiKey: true,
        apiKey: "sk-test",
      }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const payload = (await ok.json()) as {
      ok: boolean;
      models: Array<{ id: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.models.map((m) => m.id)).toEqual(["deepseek-chat"]);
  });

  test("rejects cloud metadata and link-local URLs in discover, test, and save before invoking fetch while allowing loopback", async () => {
    const fetchedUrls: string[] = [];
    const service = createService({
      fetch: mockFetch(async (url) => {
        fetchedUrls.push(String(url));
        if (String(url).endsWith("/chat/completions")) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: "OK" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ data: [{ id: "qwen2.5:14b" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    for (const blockedUrl of [
      "http://metadata.google.internal",
      "http://169.254.169.254/latest",
      "http://169.254.169.254/v1",
      "http://100.100.100.200",
      "http://[fd00:ec2::254]",
    ]) {
      await expect(
        service.discover({
          provider: "openai",
          baseUrl: blockedUrl,
          useApiKey: false,
        }),
      ).rejects.toBeInstanceOf(ModelSettingsValidationError);

      await expect(
        service.test({
          provider: "openai",
          baseUrl: blockedUrl,
          model: "probe-model",
          useApiKey: false,
        }),
      ).rejects.toBeInstanceOf(ModelSettingsValidationError);

      await expect(
        service.save({
          provider: "openai",
          baseUrl: blockedUrl,
          model: "probe-model",
          useApiKey: false,
        }),
      ).rejects.toBeInstanceOf(ModelSettingsValidationError);
    }
    expect(fetchedUrls).toEqual([]);

    const routes = createPlatformAdminRoutes({
      requireUser: async (context, next) => {
        context.set("actor", {
          id: "u1",
          email: "admin@example.com",
          name: "Admin",
          role: "admin",
        });
        await next();
      },
      jsonWriteBodyLimit: async (_context, next) => {
        await next();
      },
      modelSettings: service,
    });

    const postJson = (path: string, body: unknown, method = "POST") =>
      routes.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const discoverRes = await postJson("/api/admin/model-settings/discover", {
      provider: "openai",
      baseUrl: "http://metadata.google.internal",
      useApiKey: false,
    });
    const testRes = await postJson("/api/admin/model-settings/test", {
      provider: "openai",
      baseUrl: "http://169.254.169.254/latest",
      model: "probe-model",
      useApiKey: false,
    });
    const saveRes = await postJson(
      "/api/admin/model-settings",
      {
        provider: "openai",
        baseUrl: "http://169.254.169.254/v1",
        model: "probe-model",
        useApiKey: false,
      },
      "PUT",
    );

    expect(discoverRes.status).toBe(400);
    expect(testRes.status).toBe(400);
    expect(saveRes.status).toBe(400);
    expect(fetchedUrls).toEqual([]);

    // Self-hosted loopback endpoint remains allowed across save, discover, and test.
    const saved = await service.save({
      provider: "openai",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:14b",
      useApiKey: false,
    });
    expect(saved.baseUrl).toBe("http://127.0.0.1:11434/v1");

    const discovered = await service.discover({
      provider: "openai",
      baseUrl: "http://127.0.0.1:11434/v1",
      useApiKey: false,
    });
    expect(discovered.ok).toBe(true);
    expect(discovered.models.map((m) => m.id)).toEqual(["qwen2.5:14b"]);

    const tested = await service.test({
      provider: "openai",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:14b",
      useApiKey: false,
    });
    expect(tested.ok).toBe(true);
    expect(fetchedUrls).toEqual([
      "http://127.0.0.1:11434/v1/models",
      "http://127.0.0.1:11434/v1/chat/completions",
    ]);
  });

  test("blocks DNS rebinding to metadata IPs via createModelProviderFetch and maps BlockedUrlError to HTTP 400", async () => {
    for (const metadataIp of [
      "169.254.169.254",
      "100.100.100.200",
      "fd00:ec2::254",
    ]) {
      const family = metadataIp.includes(":") ? 6 : 4;
      const service = createModelSettingsService({
        store: createMemoryStore(),
        encryptionKey: ENCRYPTION_KEY,
        fallback: {
          provider: "openai",
          model: "gpt-4o",
          baseUrl: "https://api.openai.com/v1",
          useApiKey: true,
        },
        fallbackApiKey: async () => null,
        resolve: async () => [{ address: metadataIp, family }],
      });

      const routes = createPlatformAdminRoutes({
        requireUser: async (context, next) => {
          context.set("actor", {
            id: "u1",
            email: "admin@example.com",
            name: "Admin",
            role: "admin",
          });
          await next();
        },
        jsonWriteBodyLimit: async (_context, next) => {
          await next();
        },
        modelSettings: service,
      });

      const discoverRes = await routes.request(
        "/api/admin/model-settings/discover",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "openai",
            baseUrl: "http://rebind.example.com/v1",
            useApiKey: false,
          }),
        },
      );
      expect(discoverRes.status).toBe(400);

      const testRes = await routes.request("/api/admin/model-settings/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openai",
          baseUrl: "http://rebind.example.com/v1",
          model: "probe-model",
          useApiKey: false,
        }),
      });
      expect(testRes.status).toBe(400);
    }
  });

  test("refuses 3xx redirects in discover and test", async () => {
    const requestedUrls: string[] = [];
    const service = createService({
      fetch: mockFetch(async (url) => {
        requestedUrls.push(String(url));
        return new Response("redirecting", {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        });
      }),
    });

    const discoverRes = await service.discover({
      provider: "openai",
      baseUrl: "https://gateway.example.com/v1",
      useApiKey: false,
    });
    expect(discoverRes.ok).toBe(false);

    const testRes = await service.test({
      provider: "openai",
      baseUrl: "https://gateway.example.com/v1",
      model: "probe-model",
      useApiKey: false,
    });
    expect(testRes.ok).toBe(false);
    expect(requestedUrls).toEqual([
      "https://gateway.example.com/v1/models",
      "https://gateway.example.com/v1/chat/completions",
    ]);
  });

  test("discover follows Anthropic after_id pagination, deduplicates, caps pages, and preserves page 1 on page 2 failure", async () => {
    const requestedUrls: string[] = [];
    const service = createService({
      fetch: mockFetch(async (url) => {
        const href = String(url);
        requestedUrls.push(href);
        if (!href.includes("after_id=")) {
          return new Response(
            JSON.stringify({
              data: [
                { id: "claude-opus-4", display_name: "Claude Opus 4" },
                { id: "claude-sonnet-4", display_name: "Claude Sonnet 4" },
              ],
              has_more: true,
              last_id: "claude-sonnet-4",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (href.includes("after_id=claude-sonnet-4")) {
          return new Response(
            JSON.stringify({
              data: [
                // Duplicate across pages must be deduplicated.
                { id: "claude-sonnet-4", display_name: "Claude Sonnet 4" },
                { id: "claude-haiku-4", display_name: "Claude Haiku 4" },
              ],
              has_more: false,
              last_id: "claude-haiku-4",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      }),
    });

    const result = await service.discover({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      useApiKey: true,
      apiKey: "sk-ant-test",
    });

    expect(result.ok).toBe(true);
    expect(requestedUrls).toEqual([
      "https://api.anthropic.com/v1/models",
      "https://api.anthropic.com/v1/models?after_id=claude-sonnet-4",
    ]);
    expect(result.models.map((m) => m.id)).toEqual([
      "claude-opus-4",
      "claude-sonnet-4",
      "claude-haiku-4",
    ]);

    // Cap at 5 pages even if upstream keeps reporting has_more: true.
    let pageCalls = 0;
    const cappedService = createService({
      fetch: mockFetch(async () => {
        pageCalls += 1;
        return new Response(
          JSON.stringify({
            data: [{ id: `claude-page-${pageCalls}` }],
            has_more: true,
            last_id: `claude-page-${pageCalls}`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });
    const capped = await cappedService.discover({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      useApiKey: true,
      apiKey: "sk-ant-test",
    });
    expect(capped.ok).toBe(true);
    expect(pageCalls).toBe(5);
    expect(capped.models.map((m) => m.id)).toEqual([
      "claude-page-1",
      "claude-page-2",
      "claude-page-3",
      "claude-page-4",
      "claude-page-5",
    ]);

    // If a relay rejects after_id on page 2, keep page 1 results without failing.
    const partialService = createService({
      fetch: mockFetch(async (url) => {
        if (String(url).includes("after_id=")) {
          return new Response("Bad Request", { status: 400 });
        }
        return new Response(
          JSON.stringify({
            data: [{ id: "claude-sonnet-4" }],
            has_more: true,
            last_id: "claude-sonnet-4",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });
    const partial = await partialService.discover({
      provider: "anthropic",
      baseUrl: "https://relay.example.com/v1",
      useApiKey: true,
      apiKey: "sk-ant-test",
    });
    expect(partial.ok).toBe(true);
    expect(partial.models.map((m) => m.id)).toEqual(["claude-sonnet-4"]);
  });

  test("test() uses max_completion_tokens for provider-prefixed GPT-5/o-series and accepts reasoning + Anthropic redacted_thinking responses", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const openaiService = createService({
      fetch: mockFetch(async (_url, init) => {
        sentPayloads.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  reasoning: "Thinking before replying OK.",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    for (const prefixedModel of [
      "openai/gpt-5",
      "openai/o3-mini",
      "openrouter/openai/o4-mini",
    ]) {
      const res = await openaiService.test({
        provider: "openai",
        baseUrl: "https://openrouter.ai/api/v1",
        model: prefixedModel,
        useApiKey: true,
        apiKey: "sk-or-test",
      });
      expect(res.ok).toBe(true);
    }
    const gpt4Res = await openaiService.test({
      provider: "openai",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openai/gpt-4o",
      useApiKey: true,
      apiKey: "sk-or-test",
    });
    expect(gpt4Res.ok).toBe(true);

    expect(sentPayloads[0]?.max_completion_tokens).toBe(128);
    expect(sentPayloads[0]?.max_tokens).toBeUndefined();
    expect(sentPayloads[1]?.max_completion_tokens).toBe(128);
    expect(sentPayloads[2]?.max_completion_tokens).toBe(128);
    expect(sentPayloads[3]?.max_tokens).toBe(32);
    expect(sentPayloads[3]?.max_completion_tokens).toBeUndefined();

    // Anthropic extended-thinking responses with redacted_thinking must succeed.
    const anthropicMixed = createService({
      fetch: mockFetch(
        async () =>
          new Response(
            JSON.stringify({
              type: "message",
              content: [
                { type: "redacted_thinking", data: "opaque-blob" },
                { type: "text", text: "OK" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    });
    const antMixedRes = await anthropicMixed.test({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-20250514",
      useApiKey: true,
      apiKey: "sk-ant-test",
    });
    expect(antMixedRes.ok).toBe(true);

    const anthropicInvalid = createService({
      fetch: mockFetch(
        async () =>
          new Response(
            JSON.stringify({
              type: "message",
              content: [{ type: "unknown_block" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    });
    const antInvalidRes = await anthropicInvalid.test({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-20250514",
      useApiKey: true,
      apiKey: "sk-ant-test",
    });
    expect(antInvalidRes.ok).toBe(false);
  });

  test("save() evicts old endpoint keys from keyPool when switching endpoints with a new key, disabling useApiKey, or leaving env fallback", async () => {
    const keyPool = createModelKeyPool();
    const store = createMemoryStore();
    const service = createModelSettingsService({
      store,
      encryptionKey: ENCRYPTION_KEY,
      fallback: {
        provider: "openai",
        model: "gpt-4o",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
      },
      fallbackApiKey: async () => "sk-env-fallback",
      fetch: mockFetch(async () => new Response("{}")),
      keyPool,
    });

    // 1. Seed keyPool from environment fallback via resolve().
    await service.resolve();
    const fallbackPid = modelPoolId({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
    });
    expect(keyPool.selectKey(fallbackPid, "t1").key?.apiKey).toBe(
      "sk-env-fallback",
    );

    // 2. Save first endpoint with a brand-new apiKey: old fallback pool must be deleted.
    await service.save({
      provider: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      useApiKey: true,
      apiKey: "sk-deepseek-1",
    });
    const deepseekPid = modelPoolId({
      provider: "openai",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(keyPool.selectKey(fallbackPid, "t1").key).toBeNull();
    expect(keyPool.selectKey(deepseekPid, "t1").key?.apiKey).toBe(
      "sk-deepseek-1",
    );

    // 3. Switch to another authenticated endpoint with a brand-new apiKey: DeepSeek pool must be deleted.
    await service.save({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-20250514",
      useApiKey: true,
      apiKey: "sk-ant-1",
    });
    const anthropicPid = modelPoolId({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
    });
    expect(keyPool.selectKey(deepseekPid, "t1").key).toBeNull();
    expect(keyPool.selectKey(anthropicPid, "t1").key?.apiKey).toBe("sk-ant-1");

    // 4. Switch to an unauthenticated local endpoint (useApiKey: false): Anthropic pool must be deleted.
    await service.save({
      provider: "openai",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:14b",
      useApiKey: false,
    });
    const ollamaPid = modelPoolId({
      provider: "openai",
      baseUrl: "http://127.0.0.1:11434/v1",
    });
    expect(keyPool.selectKey(anthropicPid, "t1").key).toBeNull();
    expect(keyPool.selectKey(ollamaPid, "t1").key).toBeNull();
  });

  test("rejects API keys with hidden characters and names the offending character and position", async () => {
    const service = createService({
      fetch: mockFetch(async () => new Response("{}")),
    });

    // 内部隐藏字符（trim 去不掉）：换行、制表符、不间断空格、零宽空格。
    const newlineKey = ["sk-live", "abc"].join("\n");
    await expect(
      service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
        apiKey: newlineKey,
      }),
    ).rejects.toThrow(/换行符（第 8 个字符）/);

    const tabKey = ["sk", "key"].join("\t");
    await expect(
      service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
        apiKey: tabKey,
      }),
    ).rejects.toThrow(/制表符（第 3 个字符）/);

    const nbspKey = ["sk-live", "abc"].join(" ");
    await expect(
      service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
        apiKey: nbspKey,
      }),
    ).rejects.toThrow(/不可见空格/);

    const zeroWidthKey = ["sk-live", "abc"].join("​");
    await expect(
      service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
        apiKey: zeroWidthKey,
      }),
    ).rejects.toThrow(/零宽字符（第 8 个字符）/);

    // 报错必须说真实原因，而不是「检查网络连接」之类的泛文案。
    try {
      await service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
        apiKey: newlineKey,
      });
      throw new Error("should have thrown");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("隐藏字符");
      expect(message).not.toContain("网络");
    }
  });

  test("rejects hidden characters inside pooled backup keys with the same explicit message", async () => {
    const service = createService({
      fetch: mockFetch(async () => new Response("{}")),
    });

    const dirtyPoolKey = ["sk-pooled", "xyz"].join("\n");
    await expect(
      service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
        pooledKeys: [{ label: "备用", apiKey: dirtyPoolKey }],
      }),
    ).rejects.toThrow(/备选 API Key 含有隐藏字符：换行符/);
  });

  test("accepts keys with leading/trailing whitespace after trimming but rejects oversized keys with a length-specific message", async () => {
    let seenAuth = "";
    const service = createService({
      fetch: (async (_url, init) => {
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const result = await service.discover({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      useApiKey: true,
      apiKey: "  sk-clean-key  ",
    });
    expect(result.ok).toBe(true);
    expect(seenAuth).toBe("Bearer sk-clean-key");

    await expect(
      service.discover({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        useApiKey: true,
        apiKey: "x".repeat(16_385),
      }),
    ).rejects.toThrow(/过长/);
  });
});

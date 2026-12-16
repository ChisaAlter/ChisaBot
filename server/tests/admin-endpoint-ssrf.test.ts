import { describe, expect, test } from "bun:test";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { MiddlewareHandler } from "hono";
import { BlockedUrlError } from "../../shared/net/guarded-fetch";
import { createSpeechService } from "../src/audio/speech-service";
import {
  parseSpeechEndpointUrl,
  SpeechSettingsValidationError,
} from "../src/audio/speech-settings";
import type { AppVariables } from "../src/auth/guards";
import { createMediaModels } from "../src/chat-files/media-models";
import {
  createMediaPoolService,
  MediaPoolError,
  parseMediaEndpointUrl,
} from "../src/chat-files/media-pool-service";
import { createChatFiles } from "../src/chat-files/service";
import type { Database } from "../src/db/client";
import { createModelProviderFetch } from "../src/net/model-provider-fetch";

const TEST_ENCRYPTION_KEY = "test-encryption-key-32-bytes-minimum-value";

const BLOCKED_METADATA_URLS = [
  "http://169.254.169.254",
  "http://169.254.169.254/latest/meta-data",
  "http://metadata.google.internal",
  "http://100.100.100.200",
  "http://[fd00:ec2::254]",
] as const;

const ALLOWED_PRIVATE_AND_PUBLIC_URLS = [
  "http://127.0.0.1:8000",
  "http://10.0.0.5:8080/v1",
  "http://192.168.1.20:11434",
  "http://[::1]:8000",
  "https://api.openai.com/v1",
] as const;

function makeActorMiddleware(
  role: "admin" | "member",
  id = role === "admin" ? "admin-1" : "member-1",
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    c.set("actor", {
      id,
      email: `${id}@example.com`,
      name: id,
      role,
    } as AppVariables["actor"]);
    await next();
  };
}

function createEmptyMockDb(): Database {
  return {
    $client: {
      unsafe: async () => [],
    },
  } as unknown as Database;
}

function createMediaPoolMockDb(): Database {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    $client: {
      unsafe: async (query: string, params: unknown[] = []) => {
        if (query.startsWith("SELECT * FROM chisabot_media_model_pool WHERE id = $1")) {
          const hit = rows.get(String(params[0]));
          return hit ? [hit] : [];
        }
        if (query.startsWith("INSERT INTO chisabot_media_model_pool")) {
          const row = {
            id: String(params[0]),
            label: String(params[1]),
            capability: String(params[2]),
            provider: String(params[3]),
            base_url: String(params[4]),
            model: String(params[5]),
            cost_hint: String(params[6]),
            style_tags: JSON.parse(String(params[7])),
            max_reference_images: Number(params[8]),
            param_schema: JSON.parse(String(params[9])),
            enabled: Boolean(params[10]),
            api_key: params[11] ?? null,
            key_hint: String(params[12] ?? ""),
            updated_at: new Date().toISOString(),
          };
          rows.set(row.id, row);
          return [];
        }
        return [];
      },
    },
  } as unknown as Database;
}

async function startHttpServer(
  handler: RequestListener,
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("admin endpoint URL validators", () => {
  test("parseSpeechEndpointUrl rejects cloud metadata hosts and accepts private/loopback", () => {
    for (const url of BLOCKED_METADATA_URLS) {
      expect(() => parseSpeechEndpointUrl(url, "ASR 接口地址")).toThrow(
        SpeechSettingsValidationError,
      );
    }
    for (const url of ALLOWED_PRIVATE_AND_PUBLIC_URLS) {
      expect(parseSpeechEndpointUrl(url, "ASR 接口地址")).toBe(
        url.replace(/\/+$/, ""),
      );
    }
  });

  test("parseMediaEndpointUrl rejects cloud metadata hosts and accepts private/loopback", () => {
    for (const url of BLOCKED_METADATA_URLS) {
      expect(() => parseMediaEndpointUrl(url)).toThrow(MediaPoolError);
    }
    for (const url of ALLOWED_PRIVATE_AND_PUBLIC_URLS) {
      expect(parseMediaEndpointUrl(url)).toBe(url.replace(/\/+$/, ""));
    }
  });
});

describe("createModelProviderFetch transport guards", () => {
  test("blocks DNS resolving to cloud metadata IPs and preserves FormData over loopback", async () => {
    for (const metadataIp of [
      "169.254.169.254",
      "100.100.100.200",
      "100.96.0.96",
      "fd00:ec2::254",
      "fd20:ce::254",
      "64:ff9b:1::169.254.169.254",
    ]) {
      const family = metadataIp.includes(":") ? 6 : 4;
      const guarded = createModelProviderFetch({
        resolve: async () => [{ address: metadataIp, family }],
      });
      await expect(
        guarded("http://rebind.example.com/v1/models", { method: "GET" }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
    }

    // Public domain resolving to TUN Fake-IP (198.18/15, fc00::/18) or Tailscale (100.64/10)
    // alongside loopback must NOT be rejected with BlockedUrlError.
    const srv = await startHttpServer((req, res) => {
      seenContentType = String(req.headers["content-type"] ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "hello" }));
      });
    });
    let seenContentType = "";
    let seenBody = "";
    try {
      const fakeIpDualStack = createModelProviderFetch({
        resolve: async () => [
          { address: "127.0.0.1", family: 4 },
          { address: "198.18.0.42", family: 4 },
          { address: "100.80.1.2", family: 4 },
          { address: "fc00::42", family: 6 },
        ],
      });
      const fakeIpRes = await fakeIpDualStack(
        `http://api.openkodo.ai:${srv.port}/v1/models`,
        { method: "GET" },
      );
      expect(fakeIpRes.status).toBe(200);
      expect(await fakeIpRes.json()).toEqual({ text: "hello" });

      const guarded = createModelProviderFetch();
      const form = new FormData();
      form.set("model", "whisper-1");
      form.set(
        "file",
        new File([new Uint8Array([1, 2, 3, 4])], "probe.wav", {
          type: "audio/wav",
        }),
      );
      const response = await guarded(
        `http://127.0.0.1:${srv.port}/audio/transcriptions`,
        {
          method: "POST",
          headers: { authorization: "Bearer test-key" },
          body: form,
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: "hello" });
      expect(seenContentType).toContain("multipart/form-data");
      expect(seenBody).toContain("whisper-1");
    } finally {
      await srv.close();
    }
  });
});

describe("speech admin routes SSRF protection", () => {
  test("POST /test-asr and /test-tts reject metadata baseUrl before transport dispatch", async () => {
    const dispatched: string[] = [];
    const speech = createSpeechService({
      getConfig: () => ({}),
      transport: async (url) => {
        dispatched.push(url);
        return new Response(JSON.stringify({ text: "ok" }), { status: 200 });
      },
    });
    const app = speech.routes(makeActorMiddleware("admin"));

    for (const url of BLOCKED_METADATA_URLS) {
      const resAsr = await app.request("/test-asr", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseUrl: url,
          model: "whisper-1",
          apiKey: "inert-key",
        }),
      });
      expect(resAsr.status).toBe(400);

      const resTts = await app.request("/test-tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openai",
          baseUrl: url,
          model: "tts-1",
          apiKey: "inert-key",
        }),
      });
      expect(resTts.status).toBe(400);
    }
    expect(dispatched).toEqual([]);
  });

  test("POST /test-asr and /test-tts map BlockedUrlError from DNS resolution to HTTP 400", async () => {
    const dnsBlockingFetch = createModelProviderFetch({
      resolve: async () => [{ address: "169.254.169.254", family: 4 }],
    });
    const speech = createSpeechService({
      getConfig: () => ({}),
      transport: (url, init) => dnsBlockingFetch(url, init),
    });
    const app = speech.routes(makeActorMiddleware("admin"));

    const resAsr = await app.request("/test-asr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: "http://rebind.example.com",
        model: "whisper-1",
        apiKey: "inert-key",
      }),
    });
    expect(resAsr.status).toBe(400);

    const resTts = await app.request("/test-tts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        baseUrl: "http://rebind.example.com",
        model: "tts-1",
        apiKey: "inert-key",
      }),
    });
    expect(resTts.status).toBe(400);
  });
});

describe("media-pool admin routes SSRF protection", () => {
  test("POST / rejects metadata URLs with HTTP 400 and allows loopback", async () => {
    const pool = createMediaPoolService(createMediaPoolMockDb(), {
      encryptionKey: TEST_ENCRYPTION_KEY,
    });
    const app = pool.routes(makeActorMiddleware("admin"));

    for (const url of BLOCKED_METADATA_URLS) {
      const res = await app.request("/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: "Bad Model",
          capability: "image-generate",
          provider: "openai",
          baseUrl: url,
          model: "gpt-image-1",
        }),
      });
      expect(res.status).toBe(400);
    }

    const okRes = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        label: "Local SD",
        capability: "image-generate",
        provider: "openai",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "sdxl",
      }),
    });
    expect(okRes.status).toBe(201);
  });
});

describe("chat-files image settings & media-models SSRF and redirect protection", () => {
  test("POST /settings/image/test rejects metadata URLs before probe, blocks 302 redirects, and allows loopback", async () => {
    const CANARY = "INERT_REDIRECT_TARGET_CANARY_918";
    let targetHits = 0;
    const targetServer = await startHttpServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(CANARY);
    });
    const redirectServer = await startHttpServer((_req, res) => {
      res.writeHead(302, {
        location: `http://127.0.0.1:${targetServer.port}/secret`,
      });
      res.end("redirecting");
    });
    const loopbackMinimax = await startHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          base_resp: { status_code: 2013, status_msg: "prompt are required" },
        }),
      );
    });
    const nonJsonServer = await startHttpServer((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`SECRET_UPSTREAM_BODY_${CANARY}`);
    });

    try {
      const chatFiles = createChatFiles(createEmptyMockDb(), {
        encryptionKey: TEST_ENCRYPTION_KEY,
        ownsBot: async () => true,
        isAdmin: async () => true,
      });
      const app = chatFiles.routes(makeActorMiddleware("admin"));

      // 1. Metadata & invalid URLs rejected with HTTP 400 before probing
      for (const badUrl of [...BLOCKED_METADATA_URLS, "not-a-url"]) {
        const res = await app.request("/settings/image/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "minimax",
            baseUrl: badUrl,
            model: "image-01",
            apiKey: "inert-key",
          }),
        });
        expect(res.status).toBe(400);
      }

      // 2. HTTP 302 redirect refused; target never contacted and canary never echoed
      const resRedirect = await app.request("/settings/image/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "minimax",
          baseUrl: `http://127.0.0.1:${redirectServer.port}`,
          model: "image-01",
          apiKey: "inert-key",
        }),
      });
      const redirectPayload = (await resRedirect.json()) as {
        ok?: boolean;
        message?: string;
        error?: string;
      };
      expect(redirectPayload.ok).not.toBe(true);
      expect(targetHits).toBe(0);
      expect(JSON.stringify(redirectPayload)).not.toContain(CANARY);

      // 3. Non-JSON upstream response does not echo raw upstream body
      const resNonJson = await app.request("/settings/image/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "minimax",
          baseUrl: `http://127.0.0.1:${nonJsonServer.port}`,
          model: "image-01",
          apiKey: "inert-key",
        }),
      });
      const nonJsonPayload = (await resNonJson.json()) as {
        ok?: boolean;
        message?: string;
      };
      expect(nonJsonPayload.ok).toBe(false);
      expect(JSON.stringify(nonJsonPayload)).not.toContain(CANARY);

      // 4. Self-hosted loopback endpoint continues to work
      const resOk = await app.request("/settings/image/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "minimax",
          baseUrl: `http://127.0.0.1:${loopbackMinimax.port}`,
          model: "image-01",
          apiKey: "inert-key",
        }),
      });
      expect(resOk.status).toBe(200);
      const okPayload = (await resOk.json()) as { ok: boolean };
      expect(okPayload.ok).toBe(true);
    } finally {
      await Promise.all([
        targetServer.close(),
        redirectServer.close(),
        loopbackMinimax.close(),
        nonJsonServer.close(),
      ]);
    }
  });

  test("media-models admin routes reject metadata URLs & DNS rebind while personal scope stays public-only", async () => {
    const dnsBlockingFetch = createModelProviderFetch({
      resolve: async () => [{ address: "169.254.169.254", family: 4 }],
    });
    const media = createMediaModels(createEmptyMockDb(), {
      encryptionKey: TEST_ENCRYPTION_KEY,
      isAdmin: async (userId) => userId === "admin-1",
    });
    const adminApp = media.routes(makeActorMiddleware("admin", "admin-1"));
    const memberApp = media.routes(makeActorMiddleware("member", "member-1"));

    // Admin save default image/vision rejects metadata URLs
    for (const url of BLOCKED_METADATA_URLS) {
      const saveImg = await adminApp.request("/default/image", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          provider: "openai",
          baseUrl: url,
          model: "gpt-image-1",
          apiKey: "inert-key",
        }),
      });
      expect(saveImg.status).toBe(400);

      const saveVis = await adminApp.request("/default/vision", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "custom",
          baseUrl: url,
          model: "gpt-4o",
          apiKey: "inert-key",
        }),
      });
      expect(saveVis.status).toBe(400);

      const probeImg = await adminApp.request("/test/image", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: "default",
          provider: "openai",
          baseUrl: url,
          model: "gpt-image-1",
          apiKey: "inert-key",
        }),
      });
      expect(probeImg.status).toBe(400);
    }

    // Non-admin personal scope STILL rejects loopback/RFC1918
    for (const privateUrl of ["http://127.0.0.1:8000", "http://10.0.0.5:8080"]) {
      const memberProbe = await memberApp.request("/test/image", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: "personal",
          provider: "openai",
          baseUrl: privateUrl,
          model: "gpt-image-1",
          apiKey: "inert-key",
        }),
      });
      expect(memberProbe.status).toBe(400);
    }

    // DNS rebinding to metadata IP in media-models test/image maps BlockedUrlError -> HTTP 400
    const mediaDns = createMediaModels(createEmptyMockDb(), {
      encryptionKey: TEST_ENCRYPTION_KEY,
      fetch: dnsBlockingFetch,
      isAdmin: async () => true,
    });
    const dnsApp = mediaDns.routes(makeActorMiddleware("admin", "admin-1"));
    const rebindRes = await dnsApp.request("/test/image", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scope: "default",
        provider: "openai",
        baseUrl: "http://rebind.example.com",
        model: "gpt-image-1",
        apiKey: "inert-key",
      }),
    });
    expect(rebindRes.status).toBe(400);
  });
});

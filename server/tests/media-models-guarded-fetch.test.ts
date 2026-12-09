import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Hono } from "hono";
import { BlockedUrlError } from "../../shared/net/guarded-fetch";
import type { AppVariables } from "../src/auth/guards";
import { createMediaModels } from "../src/chat-files/media-models";
import { createChatFiles } from "../src/chat-files/service";
import { solidPng } from "../src/chat-files/vision-provider";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";

const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const CANARY = "INTERNAL_CANARY_SECRET_98765";
const TINY_PNG = solidPng(12, 180, 90, 8);
const TINY_PNG_B64 = TINY_PNG.toString("base64");

type TestServer = {
  port: number;
  hits: () => number;
  reset: () => void;
  close: () => Promise<void>;
};

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  let count = 0;
  const server = createServer((req, res) => {
    count += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    hits: () => count,
    reset: () => {
      count = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function mountMediaRoutes(
  media: ReturnType<typeof createMediaModels>,
  actor: { id: string; role: "admin" | "user" },
) {
  const app = new Hono<{ Variables: AppVariables }>();
  const requireUser = async (
    c: Parameters<Parameters<typeof media.routes>[0]>[0],
    next: () => Promise<void>,
  ) => {
    c.set("actor", {
      id: actor.id,
      email: `${actor.id}@example.test`,
      name: actor.id,
      role: actor.role,
    });
    await next();
  };
  app.route("/api/media-models", media.routes(requireUser));
  return app;
}

describe("personal media model requests guardedFetchResponse enforcement", () => {
  let db: Database;
  let closeDb: () => Promise<void>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("blocks loopback/private probes after assertPublic bypass with 0 internal hits and clear message", async () => {
    const internal = await startServer((_req, res) => {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify({ base_resp: { status_code: 1, status_msg: CANARY } }),
        );
    });
    try {
      const media = createMediaModels(db, {
        encryptionKey: ENCRYPTION_KEY,
        isAdmin: async () => false,
        assertPublic: async () => new URL("http://93.184.216.34"),
      });
      await media.ensure();
      const app = mountMediaRoutes(media, {
        id: "user-non-admin",
        role: "user",
      });

      const imgRes = await app.request("/api/media-models/test/image", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: "personal",
          provider: "minimax",
          baseUrl: `http://127.0.0.1:${internal.port}`,
          model: "image-01",
          apiKey: "dummy-test-key-12345678",
        }),
      });
      expect(imgRes.status).toBe(400);
      const imgBody = (await imgRes.json()) as { error: string };
      expect(imgBody.error).toContain("接口地址不能用");
      expect(imgBody.error).not.toContain(CANARY);
      expect(internal.hits()).toBe(0);

      const visRes = await app.request("/api/media-models/test/vision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: "personal",
          baseUrl: `http://127.0.0.1:${internal.port}/v1`,
          model: "gpt-4o-mini",
          apiKey: "dummy-test-key-12345678",
        }),
      });
      expect(visRes.status).toBe(400);
      const visBody = (await visRes.json()) as { error: string };
      expect(visBody.error).toContain("接口地址不能用");
      expect(visBody.error).not.toContain(CANARY);
      expect(internal.hits()).toBe(0);
    } finally {
      await internal.close();
    }
  });

  test("blocks DNS rebinding to loopback on probeImage, probeVision, ask, describe, describeTransient, and makeImage", async () => {
    const internal = await startServer((_req, res) => {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ canary: CANARY }));
    });
    const rebindResolve = async () => [{ address: "127.0.0.1", family: 4 }];
    try {
      const chatFiles = createChatFiles(db, {
        encryptionKey: ENCRYPTION_KEY,
        ownsBot: async () => true,
        isAdmin: async () => false,
        assertPublic: async () => new URL("http://93.184.216.34"),
        resolve: rebindResolve,
      });
      await chatFiles.ensure();
      const userId = "user-rebind-1";

      await chatFiles.media.savePersonalVision(userId, {
        mode: "custom",
        baseUrl: `http://rebind.example.test:${internal.port}/v1`,
        model: "vision-rebind",
        apiKey: "dummy-vision-key-12345678",
      });
      await chatFiles.media.savePersonalImage(userId, {
        mode: "custom",
        provider: "openai",
        baseUrl: `http://rebind.example.test:${internal.port}/v1`,
        model: "gpt-image-1",
        apiKey: "dummy-image-key-12345678",
      });

      await expect(
        chatFiles.media.probeImage(userId, false, {
          scope: "personal",
          provider: "openai",
          baseUrl: `http://rebind.example.test:${internal.port}/v1`,
          model: "gpt-image-1",
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);

      await expect(
        chatFiles.media.probeVision(userId, false, {
          scope: "personal",
          baseUrl: `http://rebind.example.test:${internal.port}/v1`,
          model: "vision-rebind",
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);

      const app = mountMediaRoutes(chatFiles.media, {
        id: userId,
        role: "user",
      });
      const imgRouteRes = await app.request("/api/media-models/test/image", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: "personal",
          provider: "openai",
          baseUrl: `http://rebind.example.test:${internal.port}/v1`,
          model: "gpt-image-1",
        }),
      });
      expect(imgRouteRes.status).toBe(400);
      const visRouteRes = await app.request("/api/media-models/test/vision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: "personal",
          baseUrl: `http://rebind.example.test:${internal.port}/v1`,
          model: "vision-rebind",
        }),
      });
      expect(visRouteRes.status).toBe(400);

      const vision = await chatFiles.media.visionFor(userId, "bot-1");
      expect(vision.kind).toBe("model");
      if (vision.kind !== "model") throw new Error("expected model vision");
      expect(vision.guardPublic).toBe(true);

      // Even without explicit opts, config returned by visionFor is guarded.
      await expect(
        chatFiles.media.ask(
          vision.config,
          { bytes: TINY_PNG, mimeType: "image/png" },
          "what is this?",
        ),
      ).rejects.toBeInstanceOf(BlockedUrlError);

      await expect(
        chatFiles.media.describe(
          "file-rebind-1",
          { bytes: TINY_PNG, mimeType: "image/png" },
          vision.config,
          { fresh: true },
        ),
      ).rejects.toBeInstanceOf(BlockedUrlError);

      await expect(
        chatFiles.media.describeTransient(
          { bytes: TINY_PNG, mimeType: "image/png" },
          vision.config,
        ),
      ).rejects.toBeInstanceOf(BlockedUrlError);

      await expect(
        chatFiles.makeImage(userId, "bot-1", {
          prompt: "a test icon",
          aspect: "1:1",
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);

      expect(internal.hits()).toBe(0);
    } finally {
      await internal.close();
    }
  });

  test("refuses 3xx redirects on probeImage, probeVision, ask, and makeImage", async () => {
    const redirectTarget = await startServer((_req, res) => {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ canary: CANARY }));
    });
    const redirector = await startServer((_req, res) => {
      res
        .writeHead(302, {
          location: `http://127.0.0.1:${redirectTarget.port}/steal`,
        })
        .end();
    });
    try {
      const chatFiles = createChatFiles(db, {
        encryptionKey: ENCRYPTION_KEY,
        ownsBot: async () => true,
        isAdmin: async () => false,
        assertPublic: async () => new URL("http://93.184.216.34"),
        resolve: async () => [{ address: "127.0.0.1", family: 4 }],
        isBlocked: () => false,
      });
      await chatFiles.ensure();
      const userId = "user-redirect-1";
      const baseUrl = `http://public.example.test:${redirector.port}/v1`;

      await chatFiles.media.savePersonalVision(userId, {
        mode: "custom",
        baseUrl,
        model: "vision-redirect",
        apiKey: "dummy-vision-key-12345678",
      });
      await chatFiles.media.savePersonalImage(userId, {
        mode: "custom",
        provider: "openai",
        baseUrl,
        model: "gpt-image-1",
        apiKey: "dummy-image-key-12345678",
      });

      const imgProbe = await chatFiles.media.probeImage(userId, false, {
        scope: "personal",
        provider: "openai",
        baseUrl,
        model: "gpt-image-1",
      });
      expect(imgProbe.ok).toBe(false);
      expect(imgProbe.message).toContain("Redirect refused");

      const visProbe = await chatFiles.media.probeVision(userId, false, {
        scope: "personal",
        baseUrl,
        model: "vision-redirect",
      });
      expect(visProbe.ok).toBe(false);
      expect(visProbe.message).toContain("Redirect refused");

      const vision = await chatFiles.media.visionFor(userId, "bot-1");
      if (vision.kind !== "model") throw new Error("expected model vision");
      await expect(
        chatFiles.media.ask(
          vision.config,
          { bytes: TINY_PNG, mimeType: "image/png" },
          "describe",
          undefined,
          { guardPublic: vision.guardPublic },
        ),
      ).rejects.toThrow(/Redirect refused/);

      await expect(
        chatFiles.makeImage(userId, "bot-1", {
          prompt: "redirect test",
          aspect: "1:1",
        }),
      ).rejects.toThrow(/Redirect refused/);

      expect(redirector.hits()).toBeGreaterThanOrEqual(4);
      expect(redirectTarget.hits()).toBe(0);
    } finally {
      await redirector.close();
      await redirectTarget.close();
    }
  });

  test("serializes multipart FormData cleanly for personal OpenAI images/edits through guardedFetchResponse", async () => {
    let seenContentType = "";
    let seenBodyText = "";
    const server = await startServer((req, res) => {
      seenContentType = String(req.headers["content-type"] ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seenBodyText = Buffer.concat(chunks).toString("latin1");
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
      });
    });
    try {
      const chatFiles = createChatFiles(db, {
        encryptionKey: ENCRYPTION_KEY,
        ownsBot: async () => true,
        isAdmin: async () => false,
        assertPublic: async () => new URL("http://93.184.216.34"),
        resolve: async () => [{ address: "127.0.0.1", family: 4 }],
        isBlocked: () => false,
      });
      await chatFiles.ensure();
      const userId = "user-edit-1";
      const agentId = "bot-edit-1";

      await chatFiles.media.savePersonalImage(userId, {
        mode: "custom",
        provider: "openai",
        baseUrl: `http://public.example.test:${server.port}/v1`,
        model: "gpt-image-1",
        apiKey: "dummy-image-key-12345678",
      });

      const uploaded = await chatFiles.upload(userId, agentId, {
        name: "source.png",
        bytes: TINY_PNG,
      });

      const edited = await chatFiles.makeImage(userId, agentId, {
        prompt: "make it brighter",
        aspect: "1:1",
        edit: true,
        source: uploaded.id,
      });

      expect(edited.kind).toBe("edited");
      expect(server.hits()).toBe(1);
      expect(seenContentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
      expect(seenBodyText).toContain('name="model"');
      expect(seenBodyText).toContain("gpt-image-1");
      expect(seenBodyText).toContain('name="prompt"');
      expect(seenBodyText).toContain("make it brighter");
      expect(seenBodyText).toContain('name="image"');
    } finally {
      await server.close();
    }
  });

  test("preserves private-network access for admin users (canUsePrivate === true)", async () => {
    const privateServer = await startServer((req, res) => {
      if (req.url?.endsWith("/models")) {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ data: [{ id: "local-image" }] }));
        return;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
    });
    try {
      const chatFiles = createChatFiles(db, {
        encryptionKey: ENCRYPTION_KEY,
        ownsBot: async () => true,
        isAdmin: async () => true,
      });
      await chatFiles.ensure();
      const adminId = "admin-user-1";

      const probe = await chatFiles.media.probeImage(adminId, true, {
        scope: "personal",
        provider: "openai",
        baseUrl: `http://127.0.0.1:${privateServer.port}/v1`,
        model: "local-image",
        apiKey: "dummy-admin-key-12345678",
      });
      expect(probe.ok).toBe(true);
      expect(privateServer.hits()).toBe(1);

      await chatFiles.media.savePersonalImage(adminId, {
        mode: "custom",
        provider: "openai",
        baseUrl: `http://127.0.0.1:${privateServer.port}/v1`,
        model: "local-image",
        apiKey: "dummy-admin-key-12345678",
      });
      const generated = await chatFiles.makeImage(adminId, "bot-admin-1", {
        prompt: "local admin image",
        aspect: "1:1",
      });
      expect(generated.kind).toBe("generated");
      expect(privateServer.hits()).toBe(2);
    } finally {
      await privateServer.close();
    }
  });
});

import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import type { Database } from "../src/db/client";
import { createPersonalSources } from "../src/personal-sources/service";

const ENCRYPTION_KEY = "test-encryption-key-32-bytes-minimum-value";

type SqlCall = {
  query: string;
  params: unknown[];
};

function createMockPersonalSourcesApp(options?: {
  matchedToken?: string;
  ownerUserId?: string;
}) {
  const sqlCalls: SqlCall[] = [];
  const ownerUserId = options?.ownerUserId ?? "user-1";

  const mockDb = {
    $client: {
      unsafe: async (query: string, params: unknown[] = []) => {
        sqlCalls.push({ query, params });
        if (
          query.includes(
            "FROM chisabot_personal_sources WHERE inbound_webhook_token = $1",
          )
        ) {
          if (options?.matchedToken && params[0] === options.matchedToken) {
            return [{ owner_user_id: ownerUserId, weather_city: "上海" }];
          }
          return [];
        }
        return [];
      },
    },
  } as unknown as Database;

  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    c,
    next,
  ) => {
    c.set("actor", {
      id: ownerUserId,
      email: "user@example.com",
      name: "Test User",
      role: "user",
    });
    return next();
  };

  const personalSources = createPersonalSources(mockDb, {
    encryptionKey: ENCRYPTION_KEY,
  });

  const app = new Hono<{ Variables: AppVariables }>();
  app.route("/api/personal-sources", personalSources.routes(requireUser));

  return { app, sqlCalls };
}

describe("personal-sources public inbound webhook hardening", () => {
  test("rejects 2 MiB JSON payload with HTTP 413 before querying DB", async () => {
    const { app, sqlCalls } = createMockPersonalSourcesApp({
      matchedToken: "whk_inerttest00001",
    });

    const payload = JSON.stringify({ message: "A".repeat(2 * 1024 * 1024) });
    const res = await app.request(
      "/api/personal-sources/webhook/whk_inerttest00001",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        },
        body: payload,
      },
    );

    expect(res.status).toBe(413);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBeTruthy();
    expect(sqlCalls).toHaveLength(0);
  });

  test("rejects oversized chunked/streaming payload without Content-Length with HTTP 413", async () => {
    const { app, sqlCalls } = createMockPersonalSourcesApp({
      matchedToken: "whk_inerttest00001",
    });

    const chunk = new TextEncoder().encode("A".repeat(16 * 1024));
    let chunksSent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent < 10) {
          chunksSent += 1;
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
    });

    const res = await app.request(
      new Request(
        "http://localhost/api/personal-sources/webhook/whk_inerttest00001",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
          body: stream,
        },
      ),
    );

    expect(res.status).toBe(413);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBeTruthy();
    expect(chunksSent).toBeLessThan(10);
    expect(sqlCalls).toHaveLength(0);
  });

  test("rejects malformed tokens with HTTP 404 before parsing JSON or querying DB", async () => {
    const { app, sqlCalls } = createMockPersonalSourcesApp();

    for (const badToken of ["bad-token", "whk_short", "whk_bad$token123"]) {
      let bodyRead = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyRead = true;
            controller.enqueue(new TextEncoder().encode('{"message":"hi"}'));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );

      const req = new Request(
        `http://localhost/api/personal-sources/webhook/${badToken}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "16",
          },
          body: stream,
        },
      );

      const res = await app.request(req);

      expect(res.status).toBe(404);
      expect(bodyRead).toBe(false);
      expect(req.bodyUsed).toBe(false);
    }

    expect(sqlCalls).toHaveLength(0);
  });

  test("does not apply the 64 KiB webhook bodyLimit to authenticated routes after requireUser", async () => {
    const { app } = createMockPersonalSourcesApp();
    const largeIcsPayload = JSON.stringify({
      label: "Work",
      icsText: `BEGIN:VCALENDAR\n${"X-PAD:1234567890\n".repeat(5000)}END:VCALENDAR`,
    });
    expect(Buffer.byteLength(largeIcsPayload)).toBeGreaterThan(64 * 1024);

    const res = await app.request("/api/personal-sources/calendar", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(largeIcsPayload)),
      },
      body: largeIcsPayload,
    });

    expect(res.status).not.toBe(413);
  });

  test("allows small valid-format payload to reach triggerInboundWebhook (unknown token -> 404)", async () => {
    const { app, sqlCalls } = createMockPersonalSourcesApp();
    const payload = JSON.stringify({
      source: "ci",
      title: "Build",
      message: "ok",
    });

    const res = await app.request(
      "/api/personal-sources/webhook/whk_inerttest00001",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        },
        body: payload,
      },
    );

    expect(res.status).toBe(404);
    expect(sqlCalls).toHaveLength(1);
    expect(sqlCalls[0]?.query).toContain("inbound_webhook_token = $1");
    expect(sqlCalls[0]?.params).toEqual(["whk_inerttest00001"]);
  });

  test("accepts small valid-format payload for a matching token with HTTP 200", async () => {
    const { app, sqlCalls } = createMockPersonalSourcesApp({
      matchedToken: "whk_validtoken1234",
    });
    const payload = JSON.stringify({
      source: "github",
      title: "Release",
      message: "v1.0 deployed",
    });

    const res = await app.request(
      "/api/personal-sources/webhook/whk_validtoken1234",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        },
        body: payload,
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; summary: string };
    expect(body.ok).toBe(true);
    expect(body.summary).toContain("[github]");
    expect(body.summary).toContain("Release");
    expect(body.summary).toContain("v1.0 deployed");
    expect(sqlCalls.length).toBeGreaterThanOrEqual(2);
  });
});

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  createPushService,
  type PushDeviceRecord,
  type PushDeviceStore,
  sealPushCredential,
  truncateUtf8Bytes,
  unsealPushCredential,
} from "../src/delivery/push-service";
import { DeliveryRefusedError } from "../src/delivery/types";

const ENC_KEY = "push-service-test-encryption-key-32-bytes";

function createMemoryPushStore(): {
  store: PushDeviceStore;
  rows: Map<string, PushDeviceRecord>;
} {
  const rows = new Map<string, PushDeviceRecord>();
  const store: PushDeviceStore = {
    async registerDevice(input) {
      const record: PushDeviceRecord = {
        ...input,
        enabled: true,
        createdAt: new Date("2026-06-15T00:00:00.000Z"),
      };
      rows.set(record.id, record);
      return record;
    },
    async devices(owner) {
      return [...rows.values()].filter((r) => r.ownerUserId === owner);
    },
    async device(id) {
      return rows.get(id) ?? null;
    },
    async removeDevice(owner, id) {
      const existing = rows.get(id);
      if (existing?.ownerUserId === owner) {
        rows.delete(id);
      }
    },
  };
  return { store, rows };
}

function makeRequireUser(userId: string): MiddlewareHandler<{
  Variables: AppVariables;
}> {
  return async (c, next) => {
    c.set("actor", {
      id: userId,
      role: "user",
      email: `${userId}@example.com`,
      name: userId,
    });
    await next();
  };
}

describe("delivery/push-service crypto envelope and UTF-8 truncation", () => {
  test("sealPushCredential and unsealPushCredential detect tampering, wrong keys, and malformed envelopes", () => {
    const plaintext = JSON.stringify({ provider: "bark", deviceKey: "secret-key" });
    const sealed = sealPushCredential(ENC_KEY, plaintext);
    expect(sealed.startsWith("enc:v1:")).toBe(true);
    expect(sealed).not.toContain("secret-key");
    expect(unsealPushCredential(ENC_KEY, sealed)).toBe(plaintext);

    // Wrong key fails authentication tag verification
    expect(() => unsealPushCredential("wrong-key", sealed)).toThrow();

    // Missing prefix
    expect(() => unsealPushCredential(ENC_KEY, plaintext)).toThrow("前缀");

    // Truncated envelope parts
    expect(() => unsealPushCredential(ENC_KEY, "enc:v1:abc.def")).toThrow("损坏");

    // Tampered ciphertext fails GCM auth tag
    const parts = sealed.slice("enc:v1:".length).split(".");
    const tamperedData = Buffer.from(parts[2] ?? "", "base64");
    tamperedData[0] = (tamperedData[0] ?? 0) ^ 0xff;
    const tampered = `enc:v1:${parts[0]}.${parts[1]}.${tamperedData.toString("base64")}`;
    expect(() => unsealPushCredential(ENC_KEY, tampered)).toThrow();
  });

  test("truncateUtf8Bytes respects byte budget and multi-byte grapheme boundaries", () => {
    expect(truncateUtf8Bytes("hello", 10)).toBe("hello");
    expect(truncateUtf8Bytes("   ", 10)).toBe("");
    expect(truncateUtf8Bytes("abc", 0)).toBe("");
    // Budget smaller than or equal to ellipsis (3 UTF-8 bytes) returns ""
    expect(truncateUtf8Bytes("abcdef", 3)).toBe("");

    // Multi-byte CJK + emoji grapheme cluster (👨‍👩‍👧‍👦 is 25 UTF-8 bytes)
    const input = "你好世界👨‍👩‍👧‍👦测试";
    const cut = truncateUtf8Bytes(input, 16);
    expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(16);
    expect(cut.endsWith("…")).toBe(true);
    // Must not split mid-surrogate / produce replacement char
    expect(cut.includes("\uFFFD")).toBe(false);
    expect(cut).toBe("你好世界…");
  });
});

describe("delivery/push-service delivery, APNs ES256 JWT, SSRF, invalid token cleanup, and Hono routes", () => {
  test("signs verifiable ES256 APNs JWT, enforces 4096-byte payload limit, and handles FCM truncation", async () => {
    const { store } = createMemoryPushStore();
    const { privateKey, publicKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const privatePem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();

    const captured: Array<{
      url: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    const fixedNowMs = 1_750_000_000_000;

    const service = createPushService({
      store,
      encryptionKey: ENC_KEY,
      now: () => fixedNowMs,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const hdrs: Record<string, string> = {};
        if (init?.headers) {
          new Headers(init.headers).forEach((v, k) => {
            hdrs[k.toLowerCase()] = v;
          });
        }
        captured.push({
          url: String(input),
          headers: hdrs,
          body: typeof init?.body === "string" ? init.body : "",
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const apnsDevice = await service.registerDevice("u-1", {
      provider: "apns",
      deviceToken: "a".repeat(64),
      topic: "com.chisabot.ios",
      environment: "development",
      keyId: "ABC1234567",
      teamId: "TEAM987654",
      privateKey: privatePem,
    });
    const fcmDevice = await service.registerDevice("u-1", {
      provider: "fcm",
      deviceToken: "fcm-device-token-1234567890",
      fcmProjectId: "chisabot-proj",
      accessToken: "fcm-oauth-access-token",
    });
    expect(apnsDevice.provider).toBe("apns");
    expect(fcmDevice.provider).toBe("fcm");

    const hugeDeepLink = `chisabot://channel/${"x".repeat(3900)}`;
    const outcomes = await service.sendToUser("u-1", {
      id: "notif-1",
      title: "测试标题",
      body: "长正文内容".repeat(500),
      deepLink: hugeDeepLink,
      kind: "test",
    });
    expect(outcomes).toHaveLength(2);
    expect(outcomes.every((o) => o.ok)).toBe(true);

    // Verify APNs ES256 JWT signature cryptographically
    const apnsCall = captured.find((c) => c.url.includes("sandbox.push.apple.com"));
    expect(apnsCall).toBeDefined();
    expect(Buffer.byteLength(apnsCall?.body ?? "", "utf8")).toBeLessThanOrEqual(
      4096,
    );
    const authHeader = apnsCall?.headers.authorization ?? "";
    expect(authHeader.startsWith("bearer ")).toBe(true);
    const jwt = authHeader.slice("bearer ".length);
    const [hdrB64, payloadB64, sigB64] = jwt.split(".");
    expect(JSON.parse(Buffer.from(hdrB64 ?? "", "base64url").toString("utf8"))).toEqual({
      alg: "ES256",
      kid: "ABC1234567",
    });
    expect(
      JSON.parse(Buffer.from(payloadB64 ?? "", "base64url").toString("utf8")),
    ).toEqual({
      iss: "TEAM987654",
      iat: Math.floor(fixedNowMs / 1000),
    });
    const sigValid = verify(
      "sha256",
      Buffer.from(`${hdrB64}.${payloadB64}`, "utf8"),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigB64 ?? "", "base64url"),
    );
    expect(sigValid).toBe(true);

    // Verify FCM payload is also bounded <= 4096 UTF-8 bytes
    const fcmCall = captured.find((c) => c.url.includes("fcm.googleapis.com"));
    expect(fcmCall).toBeDefined();
    expect(Buffer.byteLength(fcmCall?.body ?? "", "utf8")).toBeLessThanOrEqual(
      4096,
    );
  });

  test("rejects invalid/private URLs on registration and blocks SSRF on delivery", async () => {
    const { store, rows } = createMemoryPushStore();
    const service = createPushService({
      store,
      encryptionKey: ENC_KEY,
      fetchImpl: (async () => {
        throw new Error("fetchImpl must not be called for blocked private URL");
      }) as unknown as typeof fetch,
    });

    // Reject non-HTTP(S) protocol and embedded credentials at registration
    await expect(
      service.registerDevice("u-1", {
        provider: "bark",
        serverUrl: "ftp://api.day.app",
        deviceKey: "bark-key-123456",
      }),
    ).rejects.toBeInstanceOf(DeliveryRefusedError);

    await expect(
      service.registerDevice("u-1", {
        provider: "bark",
        serverUrl: "https://user:pass@api.day.app",
        deviceKey: "bark-key-123456",
      }),
    ).rejects.toBeInstanceOf(DeliveryRefusedError);

    // Register a Bark device pointing at loopback IP; guardedFetch blocks it with BlockedUrlError
    const registered = await service.registerDevice("u-1", {
      provider: "bark",
      serverUrl: "http://127.0.0.1:8080",
      deviceKey: "bark-key-123456",
    });
    expect(rows.has(registered.id)).toBe(true);

    const outcomes = await service.sendToUser("u-1", {
      id: "notif-ssrf",
      title: "SSRF",
      body: "blocked",
      deepLink: "chisabot://channel/home",
      kind: "test",
    });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.ok).toBe(false);
    expect(outcomes[0]?.error).toContain("安全策略拦截");
  });

  test("auto-removes invalid tokens for Bark, FCM, and APNs and serves Hono push routes", async () => {
    const { store, rows } = createMemoryPushStore();
    let mode: "ok" | "invalid" = "invalid";

    const service = createPushService({
      store,
      encryptionKey: ENC_KEY,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (mode === "ok") {
          return new Response(JSON.stringify({ code: 200 }), { status: 200 });
        }
        if (url.includes("api.day.app")) {
          return new Response(
            JSON.stringify({
              code: 400,
              message: "failed to get device token",
            }),
            { status: 400 },
          );
        }
        if (url.includes("fcm.googleapis.com")) {
          return new Response(
            JSON.stringify({
              error: {
                status: "NOT_FOUND",
                details: [{ errorCode: "UNREGISTERED" }],
              },
            }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ reason: "BadDeviceToken" }), {
          status: 400,
        });
      }) as unknown as typeof fetch,
    });

    const bark = await service.registerDevice("u-1", {
      provider: "bark",
      serverUrl: "https://api.day.app",
      deviceKey: "bark-token-123456",
    });
    const fcm = await service.registerDevice("u-1", {
      provider: "fcm",
      deviceToken: "fcm-token-1234567890",
      fcmProjectId: "proj-1",
      accessToken: "fcm-access-token",
    });
    const apns = await service.registerDevice("u-1", {
      provider: "apns",
      deviceToken: "b".repeat(64),
      topic: "com.chisabot.ios",
      environment: "production",
      bearerToken: "apns-static-bearer-token-1234",
    });
    expect(rows.size).toBe(3);

    const outcomes = await service.sendToUser("u-1", {
      id: "notif-invalid",
      title: "Test",
      body: "Body",
      deepLink: "chisabot://channel/home",
      kind: "test",
    });
    expect(outcomes).toHaveLength(3);
    expect(outcomes.every((o) => !o.ok && o.invalidTokenRemoved)).toBe(true);
    expect(rows.has(bark.id)).toBe(false);
    expect(rows.has(fcm.id)).toBe(false);
    expect(rows.has(apns.id)).toBe(false);

    // Exercise Hono routes: POST /bark/parse, POST/GET/DELETE /devices, POST /devices/:id/test
    mode = "ok";
    const app = service.routes(makeRequireUser("u-route"));

    const parseRes = await app.request("/bark/parse", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        raw: "https://api.day.app/MyDeviceKey987654/Hello",
      }),
    });
    expect(parseRes.status).toBe(200);
    const parsedJson = (await parseRes.json()) as {
      endpoint: { host: string; maskedKey: string };
    };
    expect(parsedJson.endpoint.host).toBe("api.day.app");
    expect(parsedJson.endpoint.maskedKey).not.toContain("MyDeviceKey987654");

    const badParseRes = await app.request("/bark/parse", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ raw: "not-a-bark-url" }),
    });
    expect(badParseRes.status).toBe(400);

    const createRes = await app.request("/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "bark",
        serverUrl: "https://api.day.app",
        deviceKey: "route-device-key-9999",
        label: "My iPhone",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { device: { id: string } };

    const listRes = await app.request("/devices");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { devices: Array<{ id: string }> };
    expect(listed.devices).toHaveLength(1);

    const testPushRes = await app.request(
      `/devices/${created.device.id}/test`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channelId: "ch-1", agentId: "bot-1" }),
      },
    );
    expect(testPushRes.status).toBe(200);

    // Invalid deepLink channelId rejected with 400
    const badTestRes = await app.request(
      `/devices/${created.device.id}/test`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channelId: ".." }),
      },
    );
    expect(badTestRes.status).toBe(400);

    const delRes = await app.request(`/devices/${created.device.id}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(204);

    const delMissing = await app.request(`/devices/${created.device.id}`, {
      method: "DELETE",
    });
    expect(delMissing.status).toBe(404);
  });
});

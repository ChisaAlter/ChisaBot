import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import sharp from "sharp";
import type { AppVariables } from "../src/auth/guards";
import { createChatShots } from "../src/chat-shots";
import type { Database } from "../src/db/client";

type StoredShotRow = {
  id: string;
  owner_user_id: string;
  bot_id: string | null;
  url: string | null;
  mime: string;
  data: Buffer;
};

function createFakeChatShotsDb() {
  const rows = new Map<string, StoredShotRow>();
  const key = (ownerUserId: string, id: string) => `${ownerUserId}\0${id}`;

  const database = {
    $client: {
      unsafe: async (query: string, params: unknown[] = []) => {
        if (
          query.startsWith("CREATE TABLE") ||
          query.startsWith("CREATE INDEX")
        ) {
          return [];
        }
        if (query.includes("INSERT INTO chisabot_chat_shots")) {
          const [id, ownerUserId, botId, url, mime, data] = params as [
            string,
            string,
            string | null,
            string | null,
            string,
            Buffer,
          ];
          rows.set(key(ownerUserId, id), {
            id,
            owner_user_id: ownerUserId,
            bot_id: botId,
            url,
            mime,
            data: Buffer.from(data),
          });
          return [];
        }
        if (query.startsWith("SELECT mime, url FROM chisabot_chat_shots")) {
          const [ownerUserId, id] = params as [string, string];
          const found = rows.get(key(ownerUserId, id));
          return found ? [{ mime: found.mime, url: found.url }] : [];
        }
        if (
          query.startsWith("SELECT mime, data, url FROM chisabot_chat_shots")
        ) {
          const [ownerUserId, id] = params as [string, string];
          const found = rows.get(key(ownerUserId, id));
          return found
            ? [{ mime: found.mime, data: found.data, url: found.url }]
            : [];
        }
        if (query.includes("DELETE FROM chisabot_chat_shots")) {
          return [];
        }
        return [];
      },
    },
  } as unknown as Database;

  return { database, rows };
}

function actorMiddleware(
  actorId: string,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@test.local`,
      name: actorId,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };
}

async function makeLargeCompressiblePng(): Promise<Buffer> {
  const width = 1280;
  const height = 800;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      const r = Math.floor(128 + 120 * Math.sin(x * 0.031 + y * 0.017));
      const g = Math.floor(128 + 120 * Math.cos(x * 0.023 - y * 0.029));
      const b = ((x * 7 + y * 13) & 31) + 120;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

describe("chat-shots routes", () => {
  test("GET /:id?meta=1 returns 200 exists without 404 noise while raw GET /:id preserves 404 and owner isolation", async () => {
    const { database } = createFakeChatShotsDb();
    const shots = await createChatShots(database);
    const appA = shots.routes(actorMiddleware("user-a"));
    const appB = shots.routes(actorMiddleware("user-b"));

    const missingMeta = await appA.request(
      "http://shots.test/shot-missing?meta=1",
    );
    expect(missingMeta.status).toBe(200);
    expect(await missingMeta.json()).toEqual({ exists: false });

    const invalidMeta = await appA.request(
      "http://shots.test/bad..id!%20?meta=1",
    );
    expect(invalidMeta.status).toBe(200);
    expect(await invalidMeta.json()).toEqual({ exists: false });

    const missingRaw = await appA.request("http://shots.test/shot-missing");
    expect(missingRaw.status).toBe(404);

    const smallPng = await sharp({
      create: {
        width: 80,
        height: 50,
        channels: 3,
        background: { r: 24, g: 120, b: 200 },
      },
    })
      .png()
      .toBuffer();

    const putRes = await appA.request("http://shots.test/shot-small", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dataUrl: `data:image/png;base64,${smallPng.toString("base64")}`,
        botId: "bot-1",
        url: "https://example.com/dashboard",
      }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({
      ok: true,
      id: "shot-small",
      persisted: true,
    });

    const hitMeta = await appA.request("http://shots.test/shot-small?meta=1");
    expect(hitMeta.status).toBe(200);
    expect(await hitMeta.json()).toEqual({
      exists: true,
      mime: "image/png",
      url: "https://example.com/dashboard",
    });

    const hitRaw = await appA.request("http://shots.test/shot-small");
    expect(hitRaw.status).toBe(200);
    expect(hitRaw.headers.get("content-type")).toBe("image/png");
    expect(hitRaw.headers.get("x-shot-url")).toBe(
      "https://example.com/dashboard",
    );

    // 跨用户隔离：B 探测同一 id 仍为 exists: false / 404
    const otherMeta = await appB.request("http://shots.test/shot-small?meta=1");
    expect(otherMeta.status).toBe(200);
    expect(await otherMeta.json()).toEqual({ exists: false });
    expect((await appB.request("http://shots.test/shot-small")).status).toBe(
      404,
    );
  });

  test("PUT /:id automatically compresses oversized valid PNG (>400KB) into JPEG while rejecting >8MB or corrupt payloads", async () => {
    const { database, rows } = createFakeChatShotsDb();
    const shots = await createChatShots(database);
    const app = shots.routes(actorMiddleware("user-a"));

    const bigPng = await makeLargeCompressiblePng();
    expect(bigPng.length).toBeGreaterThan(400 * 1024);
    expect(bigPng.length).toBeLessThan(8 * 1024 * 1024);

    const res = await app.request("http://shots.test/shot-big", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dataUrl: `data:image/png;base64,${bigPng.toString("base64")}`,
        botId: "bot-1",
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      id: "shot-big",
      persisted: true,
    });
    const stored = rows.get("user-a\0shot-big");
    expect(stored?.mime).toBe("image/jpeg");
    expect(stored?.data.length).toBeLessThanOrEqual(400 * 1024);

    // 不可解析的大体积垃圾负载仍被 413 拒绝
    const garbage = Buffer.alloc(450 * 1024, 0xaa).toString("base64");
    const badRes = await app.request("http://shots.test/shot-garbage", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dataUrl: `data:image/png;base64,${garbage}`,
      }),
    });
    expect(badRes.status).toBe(413);

    // 超过 8MB 上限直接返回 413
    const huge = Buffer.alloc(8 * 1024 * 1024 + 16, 0x41).toString("base64");
    const hugeRes = await app.request("http://shots.test/shot-huge", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        dataUrl: `data:image/png;base64,${huge}`,
      }),
    });
    expect(hugeRes.status).toBe(413);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import { createChannelAttachmentRoutes } from "../src/channels/attachments";
import { createChatFiles } from "../src/chat-files/service";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { channelMemberships, channels, users } from "../src/db/schema";

const ACTOR: AuthenticatedActor = {
  id: "user-quota",
  email: "quota@example.com",
  name: "Quota User",
  role: "user",
};

const requireActor: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  context.set("actor", ACTOR);
  await next();
};

describe("PERF-09 per-user storage quotas", () => {
  let db: Database;
  let closeDb: () => Promise<void>;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    closeDb = handle.close;
    await ensureAllRuntimeTables(db.$client);
    await db.insert(users).values({
      id: ACTOR.id,
      email: ACTOR.email,
      name: ACTOR.name,
    });
    await db.insert(channels).values({
      id: "channel-quota",
      name: "Quota Channel",
      description: "",
    });
    await db.insert(channelMemberships).values({
      channelId: "channel-quota",
      userId: ACTOR.id,
    });
  }, 30_000);

  afterAll(async () => {
    await closeDb?.();
  });

  test("chat files reject uploads beyond the per-user byte quota", async () => {
    const chatFiles = createChatFiles(db, {
      encryptionKey: "test-key",
      ownsBot: async () => true,
      userQuotaBytes: 100,
    });
    await chatFiles.ensure();
    await chatFiles.upload(ACTOR.id, "bot-quota", {
      name: "first.txt",
      bytes: Buffer.alloc(60, "a"),
    });
    await expect(
      chatFiles.upload(ACTOR.id, "bot-quota", {
        name: "second.txt",
        bytes: Buffer.alloc(60, "b"),
      }),
    ).rejects.toThrow("聊天文件存储空间不足");
  });

  test("channel attachments reject uploads beyond the per-user byte quota", async () => {
    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/channels",
      createChannelAttachmentRoutes(db, requireActor, {
        userQuotaBytes: 100,
      }),
    );
    const upload = (name: string, bytes: Buffer) => {
      const form = new FormData();
      form.set(
        "file",
        new File([new Uint8Array(bytes)], name, { type: "text/plain" }),
      );
      return app.request("http://local/api/channels/channel-quota/attachments", {
        method: "POST",
        body: form,
      });
    };
    const first = await upload("first.txt", Buffer.alloc(60, "a"));
    expect(first.status).toBe(201);
    const second = await upload("second.txt", Buffer.alloc(60, "b"));
    expect(second.status).toBe(413);
    const body = (await second.json()) as { error?: string };
    expect(body.error).toContain("attachment storage limit");
  });
});

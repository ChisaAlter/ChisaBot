import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { encryptSecret } from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createImService,
  isOwnerIdentity,
  isOwnerImSender,
} from "../src/im/service";
import type { AdapterContext, ImInbound, ImReply } from "../src/im/types";

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");

function makeInbound(overrides: Partial<ImInbound> = {}): ImInbound {
  return {
    messageId: `msg-${Math.random().toString(36).slice(2, 10)}`,
    chatType: "private",
    chatId: "u-owner",
    userId: "u-owner",
    text: "hello",
    mentioned: true,
    reply: {},
    ...overrides,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("im/service owner identity helpers", () => {
  test("isOwnerIdentity prioritizes config.ownerUserId, trims IDs, and falls back to owner_users", () => {
    expect(
      isOwnerIdentity(
        { config: { ownerUserId: "  owner-1  " }, owner_users: ["legacy-1"] },
        " owner-1 ",
      ),
    ).toBe(true);
    // When config.ownerUserId is set, legacy owner_users does not grant owner status.
    expect(
      isOwnerIdentity(
        { config: { ownerUserId: "owner-1" }, owner_users: ["legacy-1"] },
        "legacy-1",
      ),
    ).toBe(false);
    // Fallback to trimmed owner_users when config.ownerUserId is absent/blank.
    expect(
      isOwnerIdentity(
        { config: { ownerUserId: "   " }, owner_users: [" owner-2 "] },
        "owner-2",
      ),
    ).toBe(true);
    // Blank sender or empty owners always fails closed.
    expect(isOwnerIdentity({ config: {}, owner_users: [] }, "")).toBe(false);
    expect(
      isOwnerIdentity({ config: { ownerUserId: "owner-1" }, owner_users: [] }, "   "),
    ).toBe(false);
  });

  test("isOwnerImSender requires private chat and fails closed on groups or null inbound", () => {
    const row = {
      config: { ownerUserId: "owner-1" },
      owner_users: ["owner-1"],
      allow_users: ["guest-1"],
    };
    expect(
      isOwnerImSender(row, { chatType: "private", userId: "owner-1" }),
    ).toBe(true);
    expect(
      isOwnerImSender(row, { chatType: "group", userId: "owner-1" }),
    ).toBe(false);
    expect(
      isOwnerImSender(row, { chatType: "private", userId: "guest-1" }),
    ).toBe(false);
    expect(isOwnerImSender(row, null)).toBe(false);
  });
});

describe("im/service ingress authorization, takeover, approvals, and OneBot reverse route", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  }, 15_000);

  async function resetImTables() {
    if (!handle) throw new Error("PGlite not initialized");
    const sql = handle.db.$client;
    for (const table of [
      "chisabot_im_outbox",
      "chisabot_im_inbox",
      "chisabot_im_chats",
      "chisabot_im_connections",
    ]) {
      await sql.unsafe(`/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM ${table}`).catch(() => {});
    }
  }

  test("enforces fail-closed empty allowlists with 10m private cooldown and silent group drop", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const runs: string[] = [];
    const contexts = new Map<string, AdapterContext>();

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      runTurn: async (input) => {
        runs.push(input.instruction);
        return { replyText: "ok" };
      },
      adapterFactory: (platform, ctx) => {
        contexts.set(ctx.connectionId, ctx);
        return {
          platform,
          markdown: false,
          maxChunk: 4000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: "test-bot" });
          },
          stop: async () => {},
          send: async (reply) => {
            sent.push(reply);
            return { messageIds: [`sent-${sent.length}`] };
          },
        };
      },
    });

    try {
      await service.ensure();
      await resetImTables();
      const secrets = await encryptSecret(
        TEST_ENCRYPTION_KEY,
        JSON.stringify({ token: "t" }),
      );
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES ('im_empty01', 'u-1', 'telegram', 'Empty', 'bot-1', true, '{}'::jsonb, $1, '[]'::jsonb, '[]'::jsonb)`,
        [secrets],
      );
      await service.startAll();
      const ctx = contexts.get("im_empty01");
      expect(ctx).toBeDefined();

      // 1. Private message on empty allowlist -> fail-closed with one bind hint
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-priv-1",
          chatType: "private",
          chatId: "stranger-1",
          userId: "stranger-1",
          text: "hi",
        }),
      );
      expect(runs).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("还没绑定主人");

      // 2. Second private message within 10-minute cooldown -> silent drop
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-priv-2",
          chatType: "private",
          chatId: "stranger-1",
          userId: "stranger-1",
          text: "hi again",
        }),
      );
      expect(runs).toEqual([]);
      expect(sent).toHaveLength(1);

      // 3. Group message on empty allowlist -> strictly silent drop (never replies in group)
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-grp-1",
          chatType: "group",
          chatId: "grp-1",
          userId: "stranger-2",
          text: "ping",
          mentioned: true,
        }),
      );
      expect(runs).toEqual([]);
      expect(sent).toHaveLength(1);

      // 4. /id command still works for anyone to retrieve sender ID
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-id-1",
          chatType: "private",
          chatId: "stranger-2",
          userId: "stranger-2",
          text: "/id",
        }),
      );
      expect(sent).toHaveLength(2);
      expect(sent[1]?.text).toContain("stranger-2");
    } finally {
      await service.stopAll();
    }
  });

  test("restricts /takeover and /release to owners and approvals to private owner chats only", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const runs: string[] = [];
    const approvalCalls: Array<{
      ownerUserId: string;
      threadId: string | null;
      decision: "approve" | "deny";
    }> = [];
    const contexts = new Map<string, AdapterContext>();

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-owner-1",
      resolveApproval: async (ownerUserId, threadId, decision) => {
        approvalCalls.push({ ownerUserId, threadId, decision });
        return { title: "Send Email", target: "alice@example.com" };
      },
      runTurn: async (input) => {
        runs.push(input.instruction);
        return { replyText: `echo:${input.instruction}` };
      },
      adapterFactory: (platform, ctx) => {
        contexts.set(ctx.connectionId, ctx);
        return {
          platform,
          markdown: false,
          maxChunk: 4000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: "test-bot" });
          },
          stop: async () => {},
          send: async (reply) => {
            sent.push(reply);
            return { messageIds: [`sent-${sent.length}`] };
          },
        };
      },
    });

    try {
      await service.ensure();
      await resetImTables();
      const secrets = await encryptSecret(
        TEST_ENCRYPTION_KEY,
        JSON.stringify({ token: "t" }),
      );
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES ('im_auth01', 'u-owner-db', 'telegram', 'Auth', 'bot-1', true, '{"ownerUserId":"owner-im"}'::jsonb, $1, '["guest-im"]'::jsonb, '["owner-im"]'::jsonb)`,
        [secrets],
      );
      await service.startAll();
      const ctx = contexts.get("im_auth01");
      expect(ctx).toBeDefined();

      // 1. Allowlisted non-owner cannot run /takeover or /release
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-guest-takeover",
          chatType: "private",
          chatId: "guest-im",
          userId: "guest-im",
          text: "/takeover",
        }),
      );
      expect(sent.at(-1)?.text).toContain("只有连接号主");

      await ctx?.onMessage(
        makeInbound({
          messageId: "m-guest-release",
          chatType: "private",
          chatId: "guest-im",
          userId: "guest-im",
          text: "/release",
        }),
      );
      expect(sent.at(-1)?.text).toContain("只有连接号主");

      // 2. Owner can /takeover, suppressing subsequent messages until /release
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-owner-takeover",
          chatType: "private",
          chatId: "owner-im",
          userId: "owner-im",
          text: "/takeover",
        }),
      );
      expect(sent.at(-1)?.text).toContain("已进入人工接管模式");

      await ctx?.onMessage(
        makeInbound({
          messageId: "m-while-taken-over",
          chatType: "private",
          chatId: "owner-im",
          userId: "owner-im",
          text: "should be ignored",
        }),
      );
      expect(runs).toEqual([]);

      await ctx?.onMessage(
        makeInbound({
          messageId: "m-owner-release",
          chatType: "private",
          chatId: "owner-im",
          userId: "owner-im",
          text: "/release",
        }),
      );
      expect(sent.at(-1)?.text).toContain("已解除人工接管模式");

      // 3. Approval in group chat (even by owner) is refused and never invokes resolveApproval
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-grp-approve",
          chatType: "group",
          chatId: "grp-1",
          userId: "owner-im",
          text: "允许",
          mentioned: true,
        }),
      );
      expect(approvalCalls).toHaveLength(0);
      expect(sent.at(-1)?.text).toContain("私聊");

      // 4. Approval in private chat by non-owner (allowlisted guest) is refused
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-guest-approve",
          chatType: "private",
          chatId: "guest-im",
          userId: "guest-im",
          text: "允许",
        }),
      );
      expect(approvalCalls).toHaveLength(0);
      expect(sent.at(-1)?.text).toContain("只有这个连接的主人");

      // 5. Approval in private chat by owner succeeds and invokes resolveApproval
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-owner-approve",
          chatType: "private",
          chatId: "owner-im",
          userId: "owner-im",
          text: "允许",
        }),
      );
      expect(approvalCalls).toHaveLength(1);
      expect(approvalCalls[0]).toEqual({
        ownerUserId: "u-owner-db",
        threadId: "th-owner-1",
        decision: "approve",
      });
      expect(sent.at(-1)?.text).toContain("已批准");

      // 6. Normal owner message executes turn after release
      await ctx?.onMessage(
        makeInbound({
          messageId: "m-owner-turn",
          chatType: "private",
          chatId: "owner-im",
          userId: "owner-im",
          text: "run normal turn",
        }),
      );
      await waitFor(() => runs.some((t) => t.includes("run normal turn")));
      await waitFor(() =>
        sent.some((reply) => reply.text.includes("run normal turn")),
      );
    } finally {
      await service.stopAll();
    }
  });

  test("Hono /onebot/:id validates IDs, enabled/reverse state, constant-time tokens, Upgrade header, and 20-failure 429 lockout", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      runTurn: async () => ({ replyText: "ok" }),
    });

    try {
      await service.ensure();
      await resetImTables();

      const validSecret = await encryptSecret(
        TEST_ENCRYPTION_KEY,
        JSON.stringify({ accessToken: "secret-onebot-token-123" }),
      );
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES
           ('im_obrev1', 'u-1', 'onebot', 'Rev', 'bot-1', true, '{"mode":"reverse"}'::jsonb, $1, '[]'::jsonb, '[]'::jsonb),
           ('im_obdis1', 'u-1', 'onebot', 'Dis', 'bot-1', false, '{"mode":"reverse"}'::jsonb, $1, '[]'::jsonb, '[]'::jsonb),
           ('im_obfwd1', 'u-1', 'onebot', 'Fwd', 'bot-1', true, '{"mode":"forward","url":"wss://example.com"}'::jsonb, $1, '[]'::jsonb, '[]'::jsonb)`,
        [validSecret],
      );

      const noopRequireUser: MiddlewareHandler<{
        Variables: AppVariables;
      }> = async (_c, next) => next();
      const app = service.routes(noopRequireUser);

      // Invalid connection ID format -> 401
      const badIdRes = await app.request("/onebot/invalid-id-$$$", {
        headers: {
          "x-real-ip": "198.51.100.1",
          authorization: "Bearer secret-onebot-token-123",
        },
      });
      expect(badIdRes.status).toBe(401);

      // Disabled reverse connection -> 401
      const disabledRes = await app.request("/onebot/im_obdis1", {
        headers: {
          "x-real-ip": "198.51.100.2",
          authorization: "Bearer secret-onebot-token-123",
        },
      });
      expect(disabledRes.status).toBe(401);

      // Forward-mode (non-reverse) connection -> 401
      const forwardRes = await app.request("/onebot/im_obfwd1", {
        headers: {
          "x-real-ip": "198.51.100.3",
          authorization: "Bearer secret-onebot-token-123",
        },
      });
      expect(forwardRes.status).toBe(401);

      // Wrong token (same length and different length) -> 401
      const wrongLenRes = await app.request("/onebot/im_obrev1", {
        headers: {
          "x-real-ip": "198.51.100.4",
          authorization: "Bearer short",
        },
      });
      expect(wrongLenRes.status).toBe(401);

      const wrongSameLenRes = await app.request("/onebot/im_obrev1", {
        headers: {
          "x-real-ip": "198.51.100.5",
          authorization: "Bearer secret-onebot-token-999",
        },
      });
      expect(wrongSameLenRes.status).toBe(401);

      // Valid Bearer token without Upgrade: websocket -> 400
      const bearerOkNoUpgrade = await app.request("/onebot/im_obrev1", {
        headers: {
          "x-real-ip": "198.51.100.6",
          authorization: "Bearer secret-onebot-token-123",
        },
      });
      expect(bearerOkNoUpgrade.status).toBe(400);

      // Query-string access_token is rejected by default (tokens must not land in proxy logs)
      const queryRejected = await app.request(
        "/onebot/im_obrev1?access_token=secret-onebot-token-123",
        {
          headers: { "x-real-ip": "198.51.100.7" },
        },
      );
      expect(queryRejected.status).toBe(401);

      // Explicit opt-in restores the legacy query-token behavior
      const previousQueryToken = process.env.CHISABOT_IM_ALLOW_QUERY_TOKEN;
      process.env.CHISABOT_IM_ALLOW_QUERY_TOKEN = "1";
      try {
        const queryOkNoUpgrade = await app.request(
          "/onebot/im_obrev1?access_token=secret-onebot-token-123",
          {
            headers: { "x-real-ip": "198.51.100.8" },
          },
        );
        expect(queryOkNoUpgrade.status).toBe(400);
      } finally {
        if (previousQueryToken === undefined) {
          delete process.env.CHISABOT_IM_ALLOW_QUERY_TOKEN;
        } else {
          process.env.CHISABOT_IM_ALLOW_QUERY_TOKEN = previousQueryToken;
        }
      }

      // 20 auth failures from the same gatewayClientIp lock out the 21st request with 429
      const attackerIp = "203.0.113.77";
      for (let i = 0; i < 20; i++) {
        const res = await app.request("/onebot/im_obrev1", {
          headers: {
            "x-real-ip": attackerIp,
            authorization: "Bearer wrong-token",
          },
        });
        expect(res.status).toBe(401);
      }
      // 21st request from same IP is locked out with 429 even with valid token
      const lockedOut = await app.request("/onebot/im_obrev1", {
        headers: {
          "x-real-ip": attackerIp,
          authorization: "Bearer secret-onebot-token-123",
        },
      });
      expect(lockedOut.status).toBe(429);

      // Different IP is unaffected by attackerIp's lockout
      const otherIp = await app.request("/onebot/im_obrev1", {
        headers: {
          "x-real-ip": "203.0.113.88",
          authorization: "Bearer secret-onebot-token-123",
        },
      });
      expect(otherIp.status).toBe(400);
    } finally {
      await service.stopAll();
    }
  });
});

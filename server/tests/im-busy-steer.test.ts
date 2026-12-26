import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { encryptSecret } from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { createImService } from "../src/im/service";
import type { AdapterContext, ImInbound, ImReply } from "../src/im/types";

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 13).toString("base64");
const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");

function makeInbound(overrides: Partial<ImInbound> = {}): ImInbound {
  return {
    messageId: `msg-${Math.random().toString(36).slice(2, 10)}`,
    chatType: "private",
    chatId: "owner-im",
    userId: "owner-im",
    text: "hello",
    mentioned: true,
    reply: {},
    ...overrides,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeAdapterFactory(
  contexts: Map<string, AdapterContext>,
  sent: ImReply[],
) {
  return (platform: never, ctx: AdapterContext) => {
    contexts.set(ctx.connectionId, ctx);
    return {
      platform,
      markdown: false,
      maxChunk: 4000,
      start: async () => {
        ctx.setStatus({ state: "connected", account: "test-bot" });
      },
      stop: async () => {},
      send: async (reply: ImReply) => {
        sent.push(reply);
        return { messageIds: [`sent-${sent.length}`] };
      },
    };
  };
}

describe("im/service busy steering, /queue, /status and truncation notices (DS-Bot #4524)", () => {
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
      await sql.unsafe(`DELETE FROM ${table}`).catch(() => {});
    }
  }

  async function seedConnection(id: string) {
    if (!handle) throw new Error("PGlite not initialized");
    const secrets = await encryptSecret(
      TEST_ENCRYPTION_KEY,
      JSON.stringify({ token: "t" }),
    );
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
       VALUES ($1, 'u-owner-db', 'telegram', 'Steer', 'bot-1', true, '{"ownerUserId":"owner-im"}'::jsonb, $2, '[]'::jsonb, '["owner-im"]'::jsonb)`,
      [id, secrets],
    );
  }

  test("busy thread steers a plain message into the active turn instead of queueing a new one", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const runs: string[] = [];
    const steered: Array<{
      threadId: string;
      messageId: string;
      content: string;
      queue?: boolean;
      ownerUserId: string;
    }> = [];
    const contexts = new Map<string, AdapterContext>();

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-steer-1",
      threadBusy: async (threadId) => threadId === "th-steer-1",
      steerBusyThread: async (threadId, input) => {
        steered.push({ threadId, ...input });
        return true;
      },
      countQueued: async () => 0,
      runTurn: async (input) => {
        runs.push(input.instruction);
        return { replyText: "ok" };
      },
      adapterFactory: makeAdapterFactory(contexts, sent) as never,
    });

    try {
      await service.ensure();
      await resetImTables();
      await seedConnection("im_steer01");
      await service.startAll();
      const ctx = contexts.get("im_steer01");
      expect(ctx).toBeDefined();

      // Thread is busy: a plain message is steered, never starting a new turn.
      await ctx?.onMessage(
        makeInbound({ messageId: "m-steer-1", text: "顺便把报告也发我" }),
      );
      expect(steered).toHaveLength(1);
      expect(steered[0]?.threadId).toBe("th-steer-1");
      expect(steered[0]?.ownerUserId).toBe("u-owner-db");
      expect(steered[0]?.queue).toBe(false);
      expect(steered[0]?.content).toContain("顺便把报告也发我");
      expect(runs).toEqual([]);
      // Steered messages need no ack reply (the active turn's answer covers them).
      expect(sent).toEqual([]);
    } finally {
      await service.stopAll();
    }
  });

  test("/queue prefix delivers the message in queue mode with an ack, stripping the prefix", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const steered: Array<{ content: string; queue?: boolean }> = [];
    const contexts = new Map<string, AdapterContext>();

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-steer-1",
      threadBusy: async () => true,
      steerBusyThread: async (_threadId, input) => {
        steered.push(input);
        return true;
      },
      countQueued: async () => 0,
      runTurn: async () => ({ replyText: "ok" }),
      adapterFactory: makeAdapterFactory(contexts, sent) as never,
    });

    try {
      await service.ensure();
      await resetImTables();
      await seedConnection("im_steer02");
      await service.startAll();
      const ctx = contexts.get("im_steer02");

      await ctx?.onMessage(
        makeInbound({
          messageId: "m-queue-1",
          text: "/queue 等下帮我汇总今天的邮件",
        }),
      );
      expect(steered).toHaveLength(1);
      expect(steered[0]?.queue).toBe(true);
      // The /queue prefix itself is stripped before reaching the agent.
      expect(steered[0]?.content).toContain("等下帮我汇总今天的邮件");
      expect(steered[0]?.content).not.toContain("/queue");
      expect(sent.some((reply) => reply.text.includes("已排队"))).toBe(true);

      // Chinese alias works the same way.
      await ctx?.onMessage(
        makeInbound({ messageId: "m-queue-2", text: "/排队 再发一次" }),
      );
      expect(steered).toHaveLength(2);
      expect(steered[1]?.content).toContain("再发一次");
    } finally {
      await service.stopAll();
    }
  });

  test("idle thread falls back to a normal new turn even with steering wired", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const runs: string[] = [];
    const steered: unknown[] = [];
    const contexts = new Map<string, AdapterContext>();

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-idle-1",
      threadBusy: async () => false,
      steerBusyThread: async () => {
        steered.push(null);
        return true;
      },
      countQueued: async () => 0,
      runTurn: async (input) => {
        runs.push(input.instruction);
        return { replyText: "fresh answer" };
      },
      adapterFactory: makeAdapterFactory(contexts, sent) as never,
    });

    try {
      await service.ensure();
      await resetImTables();
      await seedConnection("im_steer03");
      await service.startAll();
      const ctx = contexts.get("im_steer03");

      await ctx?.onMessage(
        makeInbound({ messageId: "m-idle-1", text: "新的问题" }),
      );
      expect(steered).toEqual([]);
      await waitFor(() => runs.some((text) => text.includes("新的问题")));
    } finally {
      await service.stopAll();
    }
  });

  test("steer refusal falls back to the classic serial queue path", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const runs: string[] = [];
    const contexts = new Map<string, AdapterContext>();

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-race-1",
      threadBusy: async () => true,
      // Turn ended between the busy check and the steer attempt.
      steerBusyThread: async () => false,
      countQueued: async () => 0,
      runTurn: async (input) => {
        runs.push(input.instruction);
        return { replyText: "ok" };
      },
      adapterFactory: makeAdapterFactory(contexts, sent) as never,
    });

    try {
      await service.ensure();
      await resetImTables();
      await seedConnection("im_steer04");
      await service.startAll();
      const ctx = contexts.get("im_steer04");

      await ctx?.onMessage(
        makeInbound({ messageId: "m-race-1", text: "刚刚那条还算数吗" }),
      );
      await waitFor(() => runs.some((text) => text.includes("刚刚那条还算数吗")));
    } finally {
      await service.stopAll();
    }
  });

  test("/status reports busy state and queued count; /help lists the new commands", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const contexts = new Map<string, AdapterContext>();
    let busy = true;
    let queued = 2;

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-status-1",
      threadBusy: async () => busy,
      steerBusyThread: async () => true,
      countQueued: async () => queued,
      runTurn: async () => ({ replyText: "ok" }),
      adapterFactory: makeAdapterFactory(contexts, sent) as never,
    });

    try {
      await service.ensure();
      await resetImTables();
      await seedConnection("im_steer05");
      await service.startAll();
      const ctx = contexts.get("im_steer05");

      await ctx?.onMessage(
        makeInbound({ messageId: "m-status-1", text: "/status" }),
      );
      const busyReply = sent.at(-1)?.text ?? "";
      expect(busyReply).toContain("正在处理");
      expect(busyReply).toContain("2 条");

      busy = false;
      queued = 0;
      await ctx?.onMessage(
        makeInbound({ messageId: "m-status-2", text: "/status" }),
      );
      const idleReply = sent.at(-1)?.text ?? "";
      expect(idleReply).toContain("没有正在处理的回合");
      expect(idleReply).not.toContain("排队待处理");

      await ctx?.onMessage(
        makeInbound({ messageId: "m-help-1", text: "/help" }),
      );
      const help = sent.at(-1)?.text ?? "";
      expect(help).toContain("/new");
      expect(help).toContain("/status");
      expect(help).toContain("/queue");
      expect(help).toContain("/takeover");
    } finally {
      await service.stopAll();
    }
  });

  test("a timeout-stopped turn is reported as truncated, a plain failure as an error", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const sent: ImReply[] = [];
    const contexts = new Map<string, AdapterContext>();
    let failure = "The routine's turn was stopped after 600s.";

    const service = createImService({
      database: handle.db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-fail-1",
      runTurn: async () => {
        throw new Error(failure);
      },
      adapterFactory: makeAdapterFactory(contexts, sent) as never,
    });

    try {
      await service.ensure();
      await resetImTables();
      await seedConnection("im_steer06");
      await service.startAll();
      const ctx = contexts.get("im_steer06");

      await ctx?.onMessage(
        makeInbound({ messageId: "m-trunc-1", text: "跑一个长任务" }),
      );
      await waitFor(() =>
        sent.some((reply) => reply.text.includes("被截断")),
      );
      const truncReply = sent.find((reply) => reply.text.includes("被截断"));
      expect(truncReply?.text).toContain("可能不完整");

      failure = "model exploded";
      await ctx?.onMessage(
        makeInbound({ messageId: "m-err-1", text: "再来一次" }),
      );
      await waitFor(() =>
        sent.some((reply) => reply.text.includes("没能回答")),
      );
      const errReply = sent.find((reply) => reply.text.includes("没能回答"));
      expect(errReply?.text).toContain("model exploded");
      expect(errReply?.text).not.toContain("被截断");
    } finally {
      await service.stopAll();
    }
  });
});

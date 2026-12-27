import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { encryptSecret } from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { DiscordAdapter } from "../src/im/adapters/discord";
import { FeishuAdapter } from "../src/im/adapters/feishu";
import { QqOfficialAdapter } from "../src/im/adapters/qq-official";
import { SlackAdapter } from "../src/im/adapters/slack";
import { TelegramAdapter } from "../src/im/adapters/telegram";
import { WecomBotAdapter } from "../src/im/adapters/wecom-bot";
import {
  createImService,
  resolveImInboundTurnContext,
} from "../src/im/service";
import { createImStreamCoordinator } from "../src/im/stream";
import type {
  AdapterContext,
  FetchLike,
  ImAdapter,
  ImDeliveryReceipt,
  ImInbound,
  ImReply,
  ImStreamSession,
  WsLike,
} from "../src/im/types";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

function makeAdapterContext(
  overrides: Partial<AdapterContext> = {},
): AdapterContext {
  return {
    connectionId: "im_test01",
    config: {},
    secrets: {},
    log: () => {},
    setStatus: () => {},
    onMessage: () => {},
    fetch: (async () => {
      throw new Error("unexpected fetch");
    }) as FetchLike,
    ws: () => {
      throw new Error("unexpected ws");
    },
    ...overrides,
  };
}

function makeInbound(overrides: Partial<ImInbound> = {}): ImInbound {
  return {
    messageId: "msg-1",
    chatType: "private",
    chatId: "chat-1",
    userId: "u-im-1",
    text: "请帮我分析一下",
    mentioned: true,
    reply: {},
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("ImStreamCoordinator unit behavior", () => {
  test("throttles updates by minIntervalMs and minDeltaChars and flushes trailing text", async () => {
    const updates: string[] = [];
    const finishes: ImReply[] = [];
    let fakeNow = 1000;

    const adapter: ImAdapter = {
      platform: "telegram",
      maxChunk: 4000,
      markdown: false,
      start: async () => {},
      stop: async () => {},
      send: async () => undefined,
      beginStream: async () => ({
        update: async (text) => {
          updates.push(text);
        },
        finish: async (reply) => {
          finishes.push(reply);
          return { messageIds: ["tg-1"] };
        },
        abort: async () => {},
      }),
    };

    const inbound = makeInbound();
    const coordinator = createImStreamCoordinator({
      adapter,
      inbound,
      turnContext: resolveImInboundTurnContext({
        connectionId: "im_test01",
        platform: "telegram",
        inbound,
        isOwnerPrivate: true,
      }),
      throttle: { minIntervalMs: 60, minDeltaChars: 10 },
      now: () => fakeNow,
    });

    // First safe text flushes immediately
    coordinator.onText("Hello");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(updates).toEqual(["Hello"]);

    // Too soon and too small delta -> scheduled trailing flush, not immediate
    fakeNow = 1020;
    coordinator.onText("Hello!");
    expect(updates).toEqual(["Hello"]);

    // Wait for trailing flush timer to fire
    fakeNow = 1090;
    await waitFor(() => updates.length === 2);
    expect(updates).toEqual(["Hello", "Hello!"]);

    // Interval & delta both satisfied -> immediate flush
    fakeNow = 1200;
    coordinator.onText("Hello! This is a much longer update.");
    await waitFor(() => updates.length === 3);
    expect(updates[2]).toBe("Hello! This is a much longer update.");

    const finalReply: ImReply = {
      inbound,
      text: "Hello! This is a much longer update. Done.",
      chunks: ["Hello! This is a much longer update. Done."],
    };
    const outcome = await coordinator.finalize(finalReply);
    expect(outcome).toEqual({
      delivered: true,
      receipt: { messageIds: ["tg-1"] },
    });
    expect(finishes).toHaveLength(1);
  });

  test("suppresses silent control token prefixes in group turns via canFlushStreamingPrefix", async () => {
    let beginCount = 0;
    const adapter: ImAdapter = {
      platform: "discord",
      maxChunk: 2000,
      markdown: true,
      start: async () => {},
      stop: async () => {},
      send: async () => undefined,
      beginStream: async () => {
        beginCount++;
        return {
          update: async () => {},
          finish: async () => ({ messageIds: ["d-1"] }),
          abort: async () => {},
        };
      },
    };

    const inbound = makeInbound({ chatType: "group", mentioned: true });
    const coordinator = createImStreamCoordinator({
      adapter,
      inbound,
      turnContext: resolveImInboundTurnContext({
        connectionId: "im_test01",
        platform: "discord",
        inbound,
        isOwnerPrivate: false,
      }),
    });

    coordinator.onText("[");
    coordinator.onText("[PA");
    coordinator.onText("[PASS]");
    coordinator.onText("NO_REPLY");
    coordinator.onText("HEARTBEAT_OK");
    coordinator.onText("⟦chisabot:silent⟧");
    coordinator.onText("无事不打扰");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(beginCount).toBe(0);
    expect(coordinator.isActive()).toBe(false);
    await coordinator.abort("silent");
  });

  test("falls back cleanly when update throws mid-turn without aborting caller", async () => {
    let updateCalls = 0;
    let abortReason: string | undefined;
    const warnings: string[] = [];

    const adapter: ImAdapter = {
      platform: "slack",
      maxChunk: 3800,
      markdown: true,
      start: async () => {},
      stop: async () => {},
      send: async () => undefined,
      beginStream: async () => ({
        update: async () => {
          updateCalls++;
          if (updateCalls === 2) {
            throw new Error("HTTP 429 rate limited");
          }
        },
        finish: async () => ({ messageIds: ["should-not-run"] }),
        abort: async (reason) => {
          abortReason = reason;
        },
      }),
    };

    const inbound = makeInbound();
    const coordinator = createImStreamCoordinator({
      adapter,
      inbound,
      turnContext: resolveImInboundTurnContext({
        connectionId: "im_test01",
        platform: "slack",
        inbound,
        isOwnerPrivate: true,
      }),
      throttle: { minIntervalMs: 0, minDeltaChars: 1 },
      onWarn: (msg) => warnings.push(msg),
    });

    coordinator.onText("first chunk");
    await waitFor(() => updateCalls === 1);

    coordinator.onText("first chunk + second chunk");
    await waitFor(() => updateCalls === 2 && abortReason === "update_failed");

    expect(coordinator.isActive()).toBe(false);
    expect(warnings.some((w) => w.includes("429"))).toBe(true);

    // Subsequent onText is ignored
    coordinator.onText("first chunk + second chunk + third");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateCalls).toBe(2);

    const finalized = await coordinator.finalize({
      inbound,
      text: "final",
      chunks: ["final"],
    });
    expect(finalized).toEqual({ delivered: false });
  });
});

describe("Streaming & working feedback across platform adapters", () => {
  test("WecomBotAdapter streams incremental finish:false frames, closes with finish:true, and splits overflow via active send", async () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    const fakeSocket: WsLike = {
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) {
        const frame = JSON.parse(String(data)) as Record<string, unknown>;
        sentFrames.push(frame);
        const reqId = (frame.headers as Record<string, unknown>)?.req_id;
        // Echo immediate success ACK
        setTimeout(() => {
          fakeSocket.onmessage?.({
            data: JSON.stringify({
              headers: { req_id: reqId },
              errcode: 0,
              errmsg: "ok",
              body:
                frame.cmd === "aibot_send_msg"
                  ? { msgid: "wecom-extra-1" }
                  : {},
            }),
          });
        }, 0);
      },
      close() {},
    };

    const adapter = new WecomBotAdapter(
      makeAdapterContext({
        config: { botId: "bot-123" },
        secrets: { secret: "sec-123" },
      }),
    );
    // Attach socket directly via protected field for unit testing
    (adapter as unknown as { socket: WsLike }).socket = fakeSocket;
    fakeSocket.onmessage = (event) => {
      void (
        adapter as unknown as { handle: (text: string) => Promise<void> }
      ).handle(String(event.data));
    };

    const inbound = makeInbound({
      reply: {
        reqId: "req-1",
        streamId: "stream-1",
        chatid: "chat-wecom",
      },
    });

    const session = await adapter.beginStream(inbound);
    expect(session).not.toBeNull();
    await session?.update("部分回答…");
    await session?.update("部分回答…继续补充");
    const receipt = await session?.finish({
      inbound,
      text: "第一段\n第二段",
      chunks: ["第一段", "第二段"],
    });

    expect(receipt).toEqual({ messageIds: ["stream-1", "wecom-extra-1"] });
    const streamFrames = sentFrames.filter(
      (f) => f.cmd === "aibot_respond_msg",
    );
    expect(streamFrames).toHaveLength(3);
    expect(
      (
        streamFrames[0]?.body as
          | { stream?: { id: string; finish: boolean; content: string } }
          | undefined
      )?.stream,
    ).toEqual({ id: "stream-1", finish: false, content: "部分回答…" });
    expect(
      (
        streamFrames[1]?.body as
          | { stream?: { id: string; finish: boolean; content: string } }
          | undefined
      )?.stream,
    ).toEqual({
      id: "stream-1",
      finish: false,
      content: "部分回答…继续补充",
    });
    expect(
      (
        streamFrames[2]?.body as
          | { stream?: { id: string; finish: boolean; content: string } }
          | undefined
      )?.stream,
    ).toEqual({ id: "stream-1", finish: true, content: "第一段" });

    const activeFrames = sentFrames.filter((f) => f.cmd === "aibot_send_msg");
    expect(activeFrames).toHaveLength(1);
    expect(
      (
        activeFrames[0]?.body as
          | { markdown?: { content: string } }
          | undefined
      )?.markdown?.content,
    ).toBe("第二段");
  });

  test("TelegramAdapter posts draft, edits in place, ignores not-modified, and splits overflow chunks", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let nextId = 100;
    const adapter = new TelegramAdapter(
      makeAdapterContext({
        secrets: { token: "tg-token" },
        fetch: async (input, init) => {
          const method = input.split("/").pop() ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          calls.push({ method, body });
          if (method === "sendMessage") {
            return jsonResponse({
              ok: true,
              result: { message_id: ++nextId },
            });
          }
          if (method === "editMessageText") {
            return jsonResponse({ ok: true, result: true });
          }
          return jsonResponse({ ok: true, result: true });
        },
      }),
    );
    // Mark adapter running so call() does not reject with "连接已停止"
    (adapter as unknown as { stopped: boolean }).stopped = false;

    const inbound = makeInbound({
      chatId: "999",
      reply: { messageId: 42 },
    });
    const session = await adapter.beginStream(inbound);
    await session.update("draft 1");
    await session.update("draft 2");
    const receipt = await session.finish({
      inbound,
      text: "final chunk 1\nfinal chunk 2",
      chunks: ["final chunk 1", "final chunk 2"],
    });

    expect(receipt).toEqual({ messageIds: ["101", "102"] });
    expect(calls.map((c) => c.method)).toEqual([
      "sendMessage",
      "editMessageText",
      "editMessageText",
      "sendMessage",
    ]);
    expect(calls[0]?.body.text).toBe("draft 1");
    expect(calls[1]?.body.message_id).toBe("101");
    expect(calls[1]?.body.text).toBe("draft 2");
    expect(calls[2]?.body.text).toBe("final chunk 1");
    expect(calls[3]?.body.text).toBe("final chunk 2");
  });

  test("DiscordAdapter posts draft, edits via PATCH, and sends overflow chunks with receipt", async () => {
    const calls: Array<{
      method: string;
      url: string;
      body: Record<string, unknown>;
    }> = [];
    let nextId = 200;
    const adapter = new DiscordAdapter(
      makeAdapterContext({
        config: { __apiBase: "https://discord.test/api/v10" },
        secrets: { botToken: "dc-token" },
        fetch: async (input, init) => {
          const method = init?.method ?? "GET";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          calls.push({ method, url: input, body });
          if (method === "POST") {
            return jsonResponse({ id: `dc-${++nextId}` });
          }
          return jsonResponse({ id: "dc-201" });
        },
      }),
    );

    const inbound = makeInbound({
      chatId: "chan-1",
      reply: { channelId: "chan-1", messageId: "orig-1" },
    });
    const session = await adapter.beginStream(inbound);
    expect(session).not.toBeNull();
    await session?.update("step 1");
    await session?.update("step 2");
    const receipt = await session?.finish({
      inbound,
      text: "chunk A\nchunk B",
      chunks: ["chunk A", "chunk B"],
    });

    expect(receipt).toEqual({ messageIds: ["dc-201", "dc-202"] });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://discord.test/api/v10/channels/chan-1/messages",
      "PATCH https://discord.test/api/v10/channels/chan-1/messages/dc-201",
      "PATCH https://discord.test/api/v10/channels/chan-1/messages/dc-201",
      "POST https://discord.test/api/v10/channels/chan-1/messages",
    ]);
    expect(calls[2]?.body.content).toBe("chunk A");
    expect(calls[3]?.body.content).toBe("chunk B");
  });

  test("SlackAdapter deduplicates working reactions, streams via chat.update, splits overflow, and cleans up reaction", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let msgSeq = 0;
    const adapter = new SlackAdapter(
      makeAdapterContext({
        config: { __apiBase: "https://slack.test/api" },
        secrets: { botToken: "xoxb-test", appToken: "xapp-test" },
        fetch: async (input, init) => {
          const method = input.split("/").pop() ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          calls.push({ method, body });
          if (method === "chat.postMessage") {
            return jsonResponse({
              ok: true,
              channel: "C123",
              ts: `1700000.${++msgSeq}`,
            });
          }
          return jsonResponse({ ok: true, ts: body.ts ?? "1700000.1" });
        },
      }),
    );

    const inbound = makeInbound({
      messageId: "C123:1699999.1",
      chatId: "C123",
      reply: { channel: "C123", ts: "1699999.1", threadTs: "1699999.1" },
    });

    // Repeated typing calls only add reaction once
    await adapter.typing(inbound);
    await adapter.typing(inbound);
    expect(calls.filter((c) => c.method === "reactions.add")).toHaveLength(1);

    const session = await adapter.beginStream(inbound);
    expect(session).not.toBeNull();
    await session?.update("hello");
    await session?.update("hello slack");
    const receipt = await session?.finish({
      inbound,
      text: "part 1\npart 2",
      chunks: ["part 1", "part 2"],
    });

    expect(receipt).toEqual({ messageIds: ["1700000.1", "1700000.2"] });
    await waitFor(
      () => calls.filter((c) => c.method === "reactions.remove").length === 1,
    );
    expect(calls.map((c) => c.method)).toEqual([
      "reactions.add",
      "chat.postMessage",
      "chat.update",
      "chat.update",
      "chat.postMessage",
      "reactions.remove",
    ]);
  });

  test("FeishuAdapter deduplicates Typing reaction, streams via PUT edit, splits overflow, and cleans up reaction", async () => {
    const calls: Array<{
      method: string;
      url: string;
      body: Record<string, unknown> | null;
    }> = [];
    let msgSeq = 0;
    const adapter = new FeishuAdapter(
      makeAdapterContext({
        config: { __apiBase: "https://feishu.test", appId: "cli_test" },
        secrets: { appSecret: "sec_test" },
        fetch: async (input, init) => {
          const method = init?.method ?? "GET";
          const body = init?.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : null;
          calls.push({ method, url: input, body });
          if (input.includes("/tenant_access_token/internal")) {
            return jsonResponse({
              code: 0,
              tenant_access_token: "t-token",
              expire: 7200,
            });
          }
          if (input.endsWith("/reactions")) {
            return jsonResponse({
              code: 0,
              data: { reaction_id: "react-1" },
            });
          }
          if (input.endsWith("/reply")) {
            return jsonResponse({
              code: 0,
              data: { message_id: `om_${++msgSeq}` },
            });
          }
          return jsonResponse({ code: 0, data: {} });
        },
      }),
    );

    const inbound = makeInbound({
      messageId: "om_inbound",
      reply: { messageId: "om_inbound", chatId: "oc_1" },
    });

    await adapter.typing(inbound);
    await adapter.typing(inbound);
    expect(
      calls.filter(
        (c) => c.method === "POST" && c.url.endsWith("/reactions"),
      ),
    ).toHaveLength(1);

    const session = await adapter.beginStream(inbound);
    await session.update("飞书草稿 1");
    await session.update("飞书草稿 2");
    const receipt = await session.finish({
      inbound,
      text: "第一段\n第二段",
      chunks: ["第一段", "第二段"],
    });

    expect(receipt).toEqual({ messageIds: ["om_1", "om_2"] });
    await waitFor(
      () =>
        calls.filter(
          (c) =>
            c.method === "DELETE" && c.url.includes("/reactions/react-1"),
        ).length === 1,
    );
    expect(
      calls.filter(
        (c) => c.method === "PUT" && c.url.endsWith("/messages/om_1"),
      ),
    ).toHaveLength(2);
    expect(
      calls.filter((c) => c.method === "POST" && c.url.endsWith("/reply")),
    ).toHaveLength(2);
  });

  test("QqOfficialAdapter increments msg_seq across delayed working notice and final reply", async () => {
    const seqs: number[] = [];
    const adapter = new QqOfficialAdapter(
      makeAdapterContext({
        config: {
          __apiBase: "https://qq.test",
          __tokenUrl: "https://qq.test/token",
          appId: "app-1",
        },
        secrets: { appSecret: "sec-1" },
        fetch: async (input, init) => {
          if (input.endsWith("/token")) {
            return jsonResponse({ access_token: "qq-tok", expires_in: 7200 });
          }
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            msg_seq?: number;
          };
          if (typeof body.msg_seq === "number") seqs.push(body.msg_seq);
          return jsonResponse({ id: `qq-msg-${seqs.length}` });
        },
      }),
    );

    const inbound = makeInbound({
      chatId: "user-openid",
      reply: { kind: "c2c", msgId: "qq-in-1" },
    });

    await adapter.send({
      inbound,
      text: "正在处理中，请稍候…",
      chunks: ["正在处理中，请稍候…"],
    });
    const receipt = await adapter.send({
      inbound,
      text: "第一段\n第二段",
      chunks: ["第一段", "第二段"],
    });

    expect(seqs).toEqual([1, 2, 3]);
    expect(receipt).toEqual({ messageIds: ["qq-msg-2", "qq-msg-3"] });
  });
});

describe("IM service end-to-end streaming, outbox reconciliation, and delayed working notices", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-im-stream-"));
    handle = await createPgliteDatabase(
      toPgliteUrl(join(tempRoot, "pgdata")),
      { migrationsDir: MIGRATIONS_DIR },
    );
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  }, 15_000);

  test("reconciles finalized stream in chisabot_im_outbox without duplicate send or recovery resend", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const updates: string[] = [];
    const finishes: ImReply[] = [];
    const fallbackSends: ImReply[] = [];
    const bound: { ctx: AdapterContext | null } = { ctx: null };

    const imService = createImService({
      database: db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-stream-1",
      streamThrottle: { minIntervalMs: 0, minDeltaChars: 1 },
      adapterFactory: (platform, ctx) => {
        bound.ctx = ctx;
        return {
          platform,
          markdown: true,
          maxChunk: 4000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: "stream-bot" });
          },
          stop: async () => {},
          send: async (reply) => {
            fallbackSends.push(reply);
            return { messageIds: ["fallback-1"] };
          },
          beginStream: async (): Promise<ImStreamSession> => ({
            update: async (text) => {
              updates.push(text);
            },
            finish: async (reply): Promise<ImDeliveryReceipt> => {
              finishes.push(reply);
              return { messageIds: ["stream-msg-1"] };
            },
            abort: async () => {},
          }),
        };
      },
      runTurn: async (input) => {
        input.onText?.("正在分析");
        await new Promise((resolve) => setTimeout(resolve, 15));
        input.onText?.("正在分析，马上给出结论");
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { replyText: "最终完整结论" };
      },
    });
    try {
      await imService.ensure();

      const encrypted = await encryptSecret(
        TEST_ENCRYPTION_KEY,
        JSON.stringify({ token: "t" }),
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES ('im_stream01', 'u-owner', 'telegram', 'TG', 'bot-1', true, '{}'::jsonb, $1, '["u-im-1"]'::jsonb, '["u-im-1"]'::jsonb)`,
        [encrypted],
      );
      await imService.startAll();

      bound.ctx?.onMessage(makeInbound({ messageId: "m-stream-1" }));
      await waitFor(() => finishes.length === 1);

      expect(updates).toEqual(["正在分析", "正在分析，马上给出结论"]);
      expect(finishes[0]?.text).toBe("最终完整结论");
      expect(fallbackSends).toHaveLength(0);

      // Verify durable outbox record is marked sent with stream receipt
      const outboxRows = await db.$client.unsafe<
        Array<{
          id: string;
          state: string;
          text: string;
          receipt: ImDeliveryReceipt | null;
        }>
      >(
        "SELECT id, state, text, receipt FROM chisabot_im_outbox WHERE connection_id='im_stream01'",
      );
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.state).toBe("sent");
      expect(outboxRows[0]?.text).toBe("最终完整结论");
      expect(outboxRows[0]?.receipt).toEqual({
        messageIds: ["stream-msg-1"],
      });

      const inboxRows = await db.$client.unsafe<Array<{ state: string }>>(
        "SELECT state FROM chisabot_im_inbox WHERE connection_id='im_stream01'",
      );
      expect(inboxRows[0]?.state).toBe("staged");

      // Re-running delivery recovery must NOT duplicate the final reply
      await imService.recoverDeliveries();
      expect(fallbackSends).toHaveLength(0);
    } finally {
      await imService.stopAll();
    }
  });

  test("falls back to queueReply send when stream update throws mid-turn", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const fallbackSends: ImReply[] = [];
    const bound: { ctx: AdapterContext | null } = { ctx: null };
    let updateAttempts = 0;

    const imService = createImService({
      database: db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-fallback-1",
      streamThrottle: { minIntervalMs: 0, minDeltaChars: 1 },
      adapterFactory: (platform, ctx) => {
        if (ctx.connectionId === "im_fb01") bound.ctx = ctx;
        return {
          platform,
          markdown: true,
          maxChunk: 4000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: "fb-bot" });
          },
          stop: async () => {},
          send: async (reply) => {
            if (ctx.connectionId === "im_fb01") fallbackSends.push(reply);
            return { messageIds: ["fb-msg-1"] };
          },
          beginStream: async () => ({
            update: async () => {
              updateAttempts++;
              throw new Error("rate limit 429");
            },
            finish: async () => {
              throw new Error("finish should not be called after update error");
            },
            abort: async () => {},
          }),
        };
      },
      runTurn: async (input) => {
        input.onText?.("partial text");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { replyText: "完整最终回复" };
      },
    });
    try {
      await imService.ensure();

      const encrypted = await encryptSecret(
        TEST_ENCRYPTION_KEY,
        JSON.stringify({ token: "t" }),
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES ('im_fb01', 'u-owner', 'discord', 'DC', 'bot-1', true, '{}'::jsonb, $1, '["u-im-1"]'::jsonb, '["u-im-1"]'::jsonb)`,
        [encrypted],
      );
      await imService.startAll();

      bound.ctx?.onMessage(makeInbound({ messageId: "m-fb-1" }));
      await waitFor(() => fallbackSends.length === 1);

      expect(updateAttempts).toBe(1);
      expect(fallbackSends[0]?.text).toBe("完整最终回复");

      const outboxRows = await db.$client.unsafe<
        Array<{ state: string; receipt: ImDeliveryReceipt | null }>
      >(
        "SELECT state, receipt FROM chisabot_im_outbox WHERE connection_id='im_fb01'",
      );
      expect(outboxRows[0]?.state).toBe("sent");
      expect(outboxRows[0]?.receipt).toEqual({ messageIds: ["fb-msg-1"] });
    } finally {
      await imService.stopAll();
    }
  });

  test("updates active draft in place on approval suspension and leaves no orphaned draft on silent group turn", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const updates: string[] = [];
    const finishes: string[] = [];
    const bound: { ctx: AdapterContext | null } = { ctx: null };
    let mode: "approval" | "silent" = "approval";

    class FakeSuspension extends Error {
      waiting = { kind: "approval", approvalId: "ap-1" };
    }

    const imService = createImService({
      database: db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-edge-1",
      streamThrottle: { minIntervalMs: 0, minDeltaChars: 1 },
      isSuspension: (err) => err instanceof FakeSuspension,
      approvalSummary: async () => "工具：执行部署脚本",
      adapterFactory: (platform, ctx) => {
        if (ctx.connectionId === "im_edge01") bound.ctx = ctx;
        return {
          platform,
          markdown: true,
          maxChunk: 4000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: "edge-bot" });
          },
          stop: async () => {},
          send: async () => undefined,
          beginStream: async () => ({
            update: async (text) => {
              updates.push(text);
            },
            finish: async (reply) => {
              finishes.push(reply.text);
              return { messageIds: ["draft-1"] };
            },
            abort: async () => {},
          }),
        };
      },
      runTurn: async (input) => {
        if (mode === "approval") {
          input.onText?.("我来帮你准备部署…");
          await new Promise((resolve) => setTimeout(resolve, 15));
          throw new FakeSuspension("needs approval");
        }
        input.onText?.("[PA");
        await new Promise((resolve) => setTimeout(resolve, 10));
        input.onText?.("[PASS]");
        return { replyText: "[PASS]" };
      },
    });
    try {
      await imService.ensure();

      const encrypted = await encryptSecret(
        TEST_ENCRYPTION_KEY,
        JSON.stringify({ token: "t" }),
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES ('im_edge01', 'u-owner', 'slack', 'SL', 'bot-1', true, '{}'::jsonb, $1, '["u-im-1"]'::jsonb, '["u-im-1"]'::jsonb)`,
        [encrypted],
      );
      await imService.startAll();

      // 1) Approval suspension updates active draft with approval notice
      bound.ctx?.onMessage(makeInbound({ messageId: "m-ap-1" }));
      await waitFor(() => finishes.length === 1);
      expect(updates).toEqual(["我来帮你准备部署…"]);
      expect(finishes[0]).toContain("这一步需要确认后才能继续");
      expect(finishes[0]).toContain("工具：执行部署脚本");

      // 2) Silent group turn emits zero stream updates and zero finishes
      mode = "silent";
      bound.ctx?.onMessage(
        makeInbound({
          messageId: "m-silent-1",
          chatType: "group",
          chatId: "grp-1",
          mentioned: true,
        }),
      );
      await waitFor(async () => {
        const rows = await db.$client.unsafe<Array<{ state: string }>>(
          "SELECT state FROM chisabot_im_inbox WHERE connection_id='im_edge01' AND inbound->>'messageId' = 'm-silent-1'",
        );
        return rows[0]?.state === "staged";
      });
      expect(updates).toHaveLength(1);
      expect(finishes).toHaveLength(1);
    } finally {
      await imService.stopAll();
    }
  });

  test("sends single delayed working notice on DingTalk/QQ/OneBot for slow turns and skips on fast turns or typing-capable Weixin", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const sentByPlatform = new Map<string, string[]>();
    const typingByPlatform = new Map<string, number>();
    const contexts = new Map<string, AdapterContext>();
    let turnDelayMs = 600;

    const imService = createImService({
      database: db,
      encryptionKey: TEST_ENCRYPTION_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async (_o, agentId) => `th-${agentId}`,
      workingNoticeDelayMs: 250,
      adapterFactory: (platform, ctx) => {
        if (ctx.connectionId.startsWith("im_wn_")) {
          contexts.set(platform, ctx);
          sentByPlatform.set(platform, []);
          typingByPlatform.set(platform, 0);
        }
        const base: ImAdapter = {
          platform,
          markdown: platform === "dingtalk",
          maxChunk: 2000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: `${platform}-bot` });
          },
          stop: async () => {},
          send: async (reply) => {
            if (ctx.connectionId.startsWith("im_wn_")) {
              sentByPlatform.get(platform)?.push(reply.text);
            }
            return { messageIds: [`${platform}-1`] };
          },
        };
        if (platform === "weixin") {
          base.typing = async () => {
            if (ctx.connectionId.startsWith("im_wn_")) {
              typingByPlatform.set(
                platform,
                (typingByPlatform.get(platform) ?? 0) + 1,
              );
            }
          };
        }
        return base;
      },
      runTurn: async () => {
        await new Promise((resolve) => setTimeout(resolve, turnDelayMs));
        return { replyText: "完成" };
      },
    });
    try {
      await imService.ensure();

      const encrypted = await encryptSecret(
        TEST_ENCRYPTION_KEY,
        JSON.stringify({ token: "t" }),
      );
      for (const platform of ["dingtalk", "qq_official", "onebot", "weixin"]) {
        const id = `im_wn_${platform.replace(/_/g, "")}`;
        await db.$client.unsafe(
          `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
           VALUES ($1, 'u-owner', $2, $2, 'bot-1', true, '{}'::jsonb, $3, '["u-im-1"]'::jsonb, '["u-im-1"]'::jsonb)`,
          [id, platform, encrypted],
        );
      }
      await imService.startAll();

      // Slow turn: DingTalk, QQ Official, OneBot each get 1 delayed notice + 1 final reply; Weixin gets typing + 1 final reply
      for (const platform of ["dingtalk", "qq_official", "onebot", "weixin"]) {
        contexts.get(platform)?.onMessage(
          makeInbound({ messageId: `slow-${platform}` }),
        );
      }
      await waitFor(
        () =>
          (sentByPlatform.get("dingtalk")?.length ?? 0) === 2 &&
          (sentByPlatform.get("qq_official")?.length ?? 0) === 2 &&
          (sentByPlatform.get("onebot")?.length ?? 0) === 2 &&
          (sentByPlatform.get("weixin")?.length ?? 0) === 1,
      );

      for (const platform of ["dingtalk", "qq_official", "onebot"]) {
        expect(sentByPlatform.get(platform)).toEqual([
          "正在处理中，请稍候…",
          "完成",
        ]);
      }
      expect(sentByPlatform.get("weixin")).toEqual(["完成"]);
      expect(typingByPlatform.get("weixin") ?? 0).toBeGreaterThanOrEqual(1);

      // Fast turn (finishes well inside the 250ms notice delay): no delayed notice sent
      turnDelayMs = 0;
      sentByPlatform.set("dingtalk", []);
      contexts
        .get("dingtalk")
        ?.onMessage(makeInbound({ messageId: "fast-dingtalk" }));
      await waitFor(() => (sentByPlatform.get("dingtalk")?.length ?? 0) === 1);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(sentByPlatform.get("dingtalk")).toEqual(["完成"]);
    } finally {
      await imService.stopAll();
    }
  });
});

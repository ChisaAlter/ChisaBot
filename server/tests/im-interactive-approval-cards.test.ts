import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { ApprovalRecord } from "../src/approvals/types";
import { encryptSecret } from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  buildDiscordApprovalComponents,
  DiscordAdapter,
  parseDiscordInteraction,
} from "../src/im/adapters/discord";
import {
  buildFeishuApprovalCardPayload,
  FeishuAdapter,
  parseFeishuCardAction,
} from "../src/im/adapters/feishu";
import {
  buildSlackApprovalBlocks,
  parseSlackInteractive,
  SlackAdapter,
} from "../src/im/adapters/slack";
import {
  buildTelegramApprovalMarkup,
  parseTelegramCallbackQuery,
  TelegramAdapter,
} from "../src/im/adapters/telegram";
import {
  buildApprovalCard,
  DISCORD_CUSTOM_ID_MAX_CHARS,
  decodeApprovalCallback,
  encodeApprovalCallback,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
} from "../src/im/approval-card";
import { createImDelivery } from "../src/im/delivery";
import { decodeFrame, encodeFrame } from "../src/im/feishu-proto";
import { createAdapter } from "../src/im/registry";
import { createImService } from "../src/im/service";
import type {
  AdapterContext,
  ImActionOutcome,
  ImInbound,
  ImInboundAction,
  ImReply,
  WsLike,
} from "../src/im/types";
import { resolveThreadApproval } from "../src/runtime/automation-services";

const TEST_KEY = Buffer.alloc(32, 7).toString("base64");

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");
let handle: PgliteDatabaseHandle | null = null;

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });
}, 30_000);

afterAll(async () => {
  await handle?.close();
  handle = null;
});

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

function createFakeWs(): WsLike & {
  sent: (string | Uint8Array)[];
  triggerOpen: () => void;
  triggerMessage: (data: unknown) => void;
  triggerClose: () => void;
} {
  const sent: (string | Uint8Array)[] = [];
  const ws: WsLike & {
    sent: (string | Uint8Array)[];
    triggerOpen: () => void;
    triggerMessage: (data: unknown) => void;
    triggerClose: () => void;
  } = {
    readyState: 1,
    sent,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      sent.push(
        typeof data === "string"
          ? data
          : data instanceof Uint8Array
            ? data
            : new Uint8Array(data),
      );
    },
    close() {
      ws.readyState = 3;
      ws.onclose?.({ code: 1000, reason: "closed" });
    },
    triggerOpen() {
      ws.readyState = 1;
      ws.onopen?.({});
    },
    triggerMessage(data) {
      ws.onmessage?.({ data });
    },
    triggerClose() {
      ws.readyState = 3;
      ws.onclose?.({ code: 1000, reason: "closed" });
    },
  };
  return ws;
}

describe("approval callback encoding and resolveThreadApproval scoping", () => {
  test("compact callback encoding stays within Telegram 64B and Discord 100-char limits", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const approveCb = encodeApprovalCallback("approve", uuid);
    const denyCb = encodeApprovalCallback("deny", uuid);
    expect(Buffer.byteLength(approveCb, "utf8")).toBeLessThanOrEqual(
      TELEGRAM_CALLBACK_DATA_MAX_BYTES,
    );
    expect(denyCb.length).toBeLessThanOrEqual(DISCORD_CUSTOM_ID_MAX_CHARS);
    expect(decodeApprovalCallback(approveCb)).toEqual({
      decision: "approve",
      approvalId: uuid,
    });
    expect(decodeApprovalCallback(denyCb)).toEqual({
      decision: "deny",
      approvalId: uuid,
    });
    expect(decodeApprovalCallback("unknown:foo")).toBeNull();
    expect(decodeApprovalCallback("ca:a:")).toBeNull();
  });

  test("resolveThreadApproval resolves exact approvalId, isolates threads, stays idempotent, and handles projected list rows", async () => {
    const records = new Map<string, ApprovalRecord>([
      [
        "ap-1",
        {
          id: "ap-1",
          ownerUserId: "u-1",
          status: "pending",
          action: {
            actorId: "u-1",
            botId: "b-1",
            toolRef: "shell.exec",
            effect: "write",
            scope: "host",
            args: {},
            target: "deploy.sh",
            runId: "r-1",
            threadId: "th-1",
            toolCallId: "tc-1",
            actionDigest: "d-1",
          },
        } as ApprovalRecord,
      ],
      [
        "ap-2",
        {
          id: "ap-2",
          ownerUserId: "u-1",
          status: "pending",
          action: {
            actorId: "u-1",
            botId: "b-1",
            toolRef: "mail.send",
            effect: "write",
            scope: "external",
            args: {},
            target: "ops@example.com",
            runId: "r-2",
            threadId: "th-1",
            toolCallId: "tc-2",
            actionDigest: "d-2",
            policy: {
              behaviour: "hand_off",
              source: "safety",
              reason: "sensitive",
            },
          },
        } as ApprovalRecord,
      ],
      [
        "ap-other",
        {
          id: "ap-other",
          ownerUserId: "u-1",
          status: "pending",
          action: {
            actorId: "u-1",
            botId: "b-1",
            toolRef: "db.drop",
            effect: "write",
            scope: "db",
            args: {},
            runId: "r-3",
            threadId: "th-other",
            toolCallId: "tc-3",
            actionDigest: "d-3",
          },
        } as ApprovalRecord,
      ],
    ]);

    const decidedCalls: { id: string; decision: string }[] = [];
    const deps = {
      confirmations: {
        list: async () => [],
        decide: async () => {
          throw new Error("no confirmations");
        },
      },
      approvalService: {
        store: {
          // Simulate PR #852 SQL projection stripping action.continuation while keeping action.threadId
          list: async () =>
            [...records.values()].map((r) => ({
              ...r,
              action: { ...r.action, continuation: undefined },
            })),
          get: async (_owner: string, id: string) => {
            const rec = records.get(id);
            if (!rec) throw new Error("not found");
            return rec;
          },
        },
        decide: (async (_owner: string, id: string, decision: string) => {
          const rec = records.get(id);
          if (rec?.status !== "pending") {
            throw new Error("already decided");
          }
          rec.status = decision === "deny" ? "denied" : "approved";
          decidedCalls.push({ id, decision });
          return rec;
        }) as unknown as Parameters<
          typeof resolveThreadApproval
        >[0]["approvalService"]["decide"],
      },
    };

    // 1. Cross-thread approvalId is rejected
    expect(
      await resolveThreadApproval(deps, "u-1", "th-1", "approve", "ap-other"),
    ).toBeNull();
    expect(records.get("ap-other")?.status).toBe("pending");

    // 2. Exact approvalId resolves only ap-2 (hand_off -> handled), leaving ap-1 pending
    const res2 = await resolveThreadApproval(
      deps,
      "u-1",
      "th-1",
      "approve",
      "ap-2",
    );
    expect(res2).toEqual({ title: "mail.send", target: "ops@example.com" });
    expect(records.get("ap-2")?.status).toBe("approved");
    expect(records.get("ap-1")?.status).toBe("pending");
    expect(decidedCalls).toEqual([{ id: "ap-2", decision: "handled" }]);

    // 3. Replaying ap-2 returns null without duplicate execution
    expect(
      await resolveThreadApproval(deps, "u-1", "th-1", "approve", "ap-2"),
    ).toBeNull();
    expect(decidedCalls).toHaveLength(1);

    // 4. Omitting approvalId resolves remaining pending item in thread (works even without continuation)
    const res1 = await resolveThreadApproval(deps, "u-1", "th-1", "deny");
    expect(res1).toEqual({ title: "shell.exec", target: "deploy.sh" });
    expect(records.get("ap-1")?.status).toBe("denied");
    expect(decidedCalls).toEqual([
      { id: "ap-2", decision: "handled" },
      { id: "ap-1", decision: "deny" },
    ]);
  });
});

describe("chisabot_im_outbox persists approvalCard across retries and ImService enforces owner auth", () => {
  test("delivery.stage persists approval_card and restores reply.approvalCard on retry", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const delivery = createImDelivery(handle.db);
    await delivery.ensure();

    const card = buildApprovalCard({
      approvalId: "ap-retry-1",
      threadId: "th-retry-1",
      summary: "工具：发布版本",
    });
    const inbound: ImInbound = {
      messageId: "m-1",
      chatType: "private",
      chatId: "u-owner-im",
      userId: "u-owner-im",
      text: "帮我发布",
      mentioned: true,
      reply: { messageId: 10 },
    };

    await delivery.stage({
      id: "out-card-retry-1",
      connection_id: "im_conn_retry",
      owner_user_id: "u-owner",
      agent_id: "bot-1",
      thread_id: "th-retry-1",
      inbound,
      text: "需要确认",
      chunks: ["需要确认"],
      approval_card: card,
    });

    const received: ImReply[] = [];
    let attempt = 0;
    const send = async (reply: ImReply) => {
      attempt += 1;
      received.push(reply);
      if (attempt === 1) throw new Error("transient network error");
      return { messageIds: ["msg-sent-1"] };
    };

    const firstOutcome = await delivery.dispatch(
      "out-card-retry-1",
      async () => ({ send }),
    );
    expect(firstOutcome).toBe("outcome_unknown");

    // Re-queue for retry (simulating recovery)
    await handle.db.$client.unsafe(
      "UPDATE chisabot_im_outbox SET state='queued' WHERE id='out-card-retry-1'",
    );
    const secondOutcome = await delivery.dispatch(
      "out-card-retry-1",
      async () => ({ send }),
    );
    expect(secondOutcome).toBe("sent");
    expect(received).toHaveLength(2);
    expect(received[1]?.approvalCard).toEqual(card);
  });

  test("ImService attaches approvalCard only for private owner, validates onAction owner/private auth, and handles replay idempotently", async () => {
    if (!handle) throw new Error("PGlite handle unavailable");
    const db = handle.db;
    const sentReplies: ImReply[] = [];
    let boundCtx: AdapterContext | null = null;
    const resolvedLog: {
      owner: string;
      threadId: string | null;
      decision: string;
      approvalId?: string;
    }[] = [];
    const pendingSet = new Set(["ap-live-1"]);

    class FakeSuspension extends Error {
      waiting = { kind: "approval", approvalId: "ap-live-1" };
    }

    const imService = createImService({
      database: db,
      encryptionKey: TEST_KEY,
      botAvailable: async () => true,
      resolveBotConversation: async () => "th-owner-1",
      isSuspension: (e) => e instanceof FakeSuspension,
      approvalSummary: async () => "工具：执行部署脚本",
      resolveApproval: async (owner, threadId, decision, approvalId) => {
        resolvedLog.push({ owner, threadId, decision, approvalId });
        const targetId = approvalId ?? "ap-live-1";
        if (!pendingSet.has(targetId)) return null;
        pendingSet.delete(targetId);
        return { title: "deploy_script", target: "prod" };
      },
      adapterFactory: (platform, ctx) => {
        if (ctx.connectionId === "im_card01") boundCtx = ctx;
        return {
          platform,
          markdown: false,
          maxChunk: 4000,
          start: async () => {
            ctx.setStatus({ state: "connected", account: "@cardbot" });
          },
          stop: async () => {},
          send: async (reply) => {
            sentReplies.push(reply);
            return { messageIds: [`sent-${sentReplies.length}`] };
          },
        };
      },
      runTurn: async () => {
        throw new FakeSuspension("needs approval");
      },
    });

    try {
      await imService.ensure();
      const encrypted = await encryptSecret(
        TEST_KEY,
        JSON.stringify({ token: "tg-token" }),
      );
      await db.$client.unsafe(
        `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, owner_users)
         VALUES ('im_card01', 'u-owner', 'telegram', 'TG', 'bot-1', true, '{}'::jsonb, $1, '["u-owner-im","u-guest-im"]'::jsonb, '["u-owner-im"]'::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [encrypted],
      );
      await imService.startAll();
      if (!boundCtx) throw new Error("adapter ctx not bound");
      const ctx = boundCtx as AdapterContext;

      // 1. Group message suspension NEVER attaches approvalCard or summary
      ctx.onMessage({
        messageId: "grp-msg-1",
        chatType: "group",
        chatId: "grp-1",
        userId: "u-owner-im",
        text: "发布一下",
        mentioned: true,
        reply: { messageId: 1 },
      });
      await waitFor(() =>
        sentReplies.some((r) => r.inbound.messageId === "grp-msg-1"),
      );
      const groupReply = sentReplies.find(
        (r) => r.inbound.messageId === "grp-msg-1",
      );
      expect(groupReply).toBeDefined();
      expect(groupReply?.approvalCard).toBeUndefined();
      expect(groupReply?.text).not.toContain("执行部署脚本");

      // 2. Private non-owner suspension NEVER attaches approvalCard
      ctx.onMessage({
        messageId: "guest-msg-1",
        chatType: "private",
        chatId: "u-guest-im",
        userId: "u-guest-im",
        text: "发布一下",
        mentioned: true,
        reply: { messageId: 2 },
      });
      await waitFor(() =>
        sentReplies.some((r) => r.inbound.messageId === "guest-msg-1"),
      );
      const guestReply = sentReplies.find(
        (r) => r.inbound.messageId === "guest-msg-1",
      );
      expect(guestReply).toBeDefined();
      expect(guestReply?.approvalCard).toBeUndefined();

      // 3. Private owner suspension attaches approvalCard with exact approvalId & summary
      ctx.onMessage({
        messageId: "owner-msg-1",
        chatType: "private",
        chatId: "u-owner-im",
        userId: "u-owner-im",
        text: "发布一下",
        mentioned: true,
        reply: { messageId: 3 },
      });
      await waitFor(() =>
        sentReplies.some((r) => r.inbound.messageId === "owner-msg-1"),
      );
      const ownerReply = sentReplies.find(
        (r) => r.inbound.messageId === "owner-msg-1",
      );
      expect(ownerReply?.approvalCard).toMatchObject({
        approvalId: "ap-live-1",
        threadId: "th-owner-1",
        summary: "工具：执行部署脚本",
        approve: { decision: "approve", label: "允许" },
        deny: { decision: "deny", label: "拒绝" },
      });

      // 4. Group click or non-owner click via onAction is rejected without calling resolveApproval
      if (!ctx.onAction) throw new Error("onAction not registered");
      const rejectedGroup = await ctx.onAction({
        actionId: "act-grp",
        approvalId: "ap-live-1",
        decision: "approve",
        chatType: "group",
        chatId: "grp-1",
        userId: "u-owner-im",
        reply: {},
      });
      expect(rejectedGroup.status).toBe("rejected");

      const rejectedGuest = await ctx.onAction({
        actionId: "act-guest",
        approvalId: "ap-live-1",
        decision: "approve",
        chatType: "private",
        chatId: "u-guest-im",
        userId: "u-guest-im",
        reply: {},
      });
      expect(rejectedGuest.status).toBe("rejected");
      expect(resolvedLog).toHaveLength(0);

      // 5. Private owner click resolves exact approvalId
      const ok = await ctx.onAction({
        actionId: "act-owner-1",
        approvalId: "ap-live-1",
        decision: "approve",
        chatType: "private",
        chatId: "u-owner-im",
        userId: "u-owner-im",
        reply: {},
      });
      expect(ok.status).toBe("resolved");
      expect(ok.decision).toBe("approve");
      expect(ok.notice).toContain("已批准");
      expect(resolvedLog).toEqual([
        {
          owner: "u-owner",
          threadId: "th-owner-1",
          decision: "approve",
          approvalId: "ap-live-1",
        },
      ]);

      // 6. Replaying same click returns already_resolved without re-executing
      const replay = await ctx.onAction({
        actionId: "act-owner-2",
        approvalId: "ap-live-1",
        decision: "approve",
        chatType: "private",
        chatId: "u-owner-im",
        userId: "u-owner-im",
        reply: {},
      });
      expect(replay.status).toBe("already_resolved");
    } finally {
      await imService.stopAll();
    }
  });
});

describe("native interactive approval cards on Telegram, Feishu, Slack, Discord and plain-text fallback", () => {
  const sampleCard = buildApprovalCard({
    approvalId: "ap-card-42",
    threadId: "th-42",
    summary: "工具：执行部署脚本",
  });

  test("TelegramAdapter sends inline_keyboard, polls callback_query, answers and removes buttons on resolve", async () => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const actions: ImInboundAction[] = [];
    let pollCount = 0;

    const adapter = new TelegramAdapter({
      connectionId: "tg-1",
      config: { apiBase: "https://tg.test" },
      secrets: { token: "tok" },
      log: () => {},
      setStatus: () => {},
      onMessage: () => {},
      onAction: async (action): Promise<ImActionOutcome> => {
        actions.push(action);
        if (action.userId !== "1001") {
          return { status: "rejected", notice: "只有主人可以审批。" };
        }
        return {
          status: "resolved",
          decision: action.decision,
          notice: "✅ 已批准「deploy」，正在继续执行。",
        };
      },
      fetch: async (url, init) => {
        const method = url.split("/").pop() ?? "";
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        calls.push({ method, body });
        if (method === "getMe") {
          return Response.json({
            ok: true,
            result: { id: 99, username: "chisabot" },
          });
        }
        if (method === "getUpdates") {
          pollCount += 1;
          if (pollCount === 1) {
            return Response.json({
              ok: true,
              result: [
                {
                  update_id: 1,
                  callback_query: {
                    id: "cq-non-owner",
                    from: { id: 2002, is_bot: false, first_name: "Guest" },
                    data: encodeApprovalCallback("approve", "ap-card-42"),
                    message: {
                      message_id: 55,
                      chat: { id: 1001, type: "private" },
                      text: "⚠️ 需要确认",
                    },
                  },
                },
                {
                  update_id: 2,
                  callback_query: {
                    id: "cq-owner",
                    from: { id: 1001, is_bot: false, first_name: "Owner" },
                    data: encodeApprovalCallback("approve", "ap-card-42"),
                    message: {
                      message_id: 55,
                      chat: { id: 1001, type: "private" },
                      text: "⚠️ 需要确认",
                    },
                  },
                },
              ],
            });
          }
          await new Promise((r) => setTimeout(r, 200));
          return Response.json({ ok: true, result: [] });
        }
        return Response.json({ ok: true, result: { message_id: 55 } });
      },
      ws: () => createFakeWs(),
      sleep: async () => {},
    });

    // Start adapter so polling & send are active
    await adapter.start();
    await waitFor(() => actions.length === 2);

    // Send with approvalCard attaches inline_keyboard
    await adapter.send({
      inbound: {
        messageId: "1001:10",
        chatType: "private",
        chatId: "1001",
        userId: "1001",
        text: "go",
        mentioned: true,
        reply: { messageId: 10 },
      },
      text: "⚠️ 需要确认",
      chunks: ["⚠️ 需要确认"],
      approvalCard: sampleCard,
    });
    await adapter.stop();

    const sendCall = calls.find((c) => c.method === "sendMessage");
    expect(sendCall?.body.reply_markup).toEqual(
      buildTelegramApprovalMarkup(sampleCard),
    );

    const getUpdatesCall = calls.find((c) => c.method === "getUpdates");
    expect(getUpdatesCall?.body.allowed_updates).toEqual([
      "message",
      "callback_query",
    ]);
    expect(actions).toHaveLength(2);
    expect(actions[1]?.approvalId).toBe("ap-card-42");

    // Non-owner rejection answered with show_alert=true and did NOT remove buttons;
    // Owner resolution answered and removed buttons via editMessageText with empty inline_keyboard.
    const answers = calls.filter((c) => c.method === "answerCallbackQuery");
    expect(answers).toHaveLength(2);
    expect(answers[0]?.body.show_alert).toBe(true);
    expect(answers[1]?.body.show_alert).toBe(false);

    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]?.body.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(edits[0]?.body.text)).toContain("已批准");

    // Direct parser unit check
    expect(parseTelegramCallbackQuery({ update_id: 9 })).toBeNull();
  });

  test("FeishuAdapter sends interactive card, handles WS card.action.trigger, and returns disabled card update", async () => {
    const fetchCalls: { url: string; body: Record<string, unknown> }[] = [];
    const ws = createFakeWs();
    const actions: ImInboundAction[] = [];

    const adapter = new FeishuAdapter({
      connectionId: "fs-1",
      config: { __apiBase: "https://feishu.test", appId: "cli_1" },
      secrets: { appSecret: "sec_1" },
      log: () => {},
      setStatus: () => {},
      onMessage: () => {},
      onAction: async (action) => {
        actions.push(action);
        return {
          status: "resolved",
          decision: action.decision,
          notice: "🚫 已拒绝「deploy」，该操作已取消。",
        };
      },
      fetch: async (url, init) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        fetchCalls.push({ url, body });
        if (url.includes("tenant_access_token")) {
          return Response.json({
            code: 0,
            tenant_access_token: "t-token",
            expire: 7200,
          });
        }
        if (url.includes("/bot/v3/info")) {
          return Response.json({
            code: 0,
            bot: { open_id: "ou_bot", app_name: "Chisa" },
          });
        }
        if (url.includes("/callback/ws/endpoint")) {
          return Response.json({
            code: 0,
            data: {
              URL: "wss://feishu.test/ws?service_id=1",
              ClientConfig: { PingInterval: 120 },
            },
          });
        }
        return Response.json({
          code: 0,
          data: { message_id: "om_card_1" },
        });
      },
      ws: () => ws,
      sleep: async () => {},
    });

    await adapter.send({
      inbound: {
        messageId: "om_in_1",
        chatType: "private",
        chatId: "ou_owner",
        userId: "ou_owner",
        text: "run",
        mentioned: true,
        reply: { messageId: "om_in_1", chatId: "oc_1" },
      },
      text: "⚠️ 需要确认",
      chunks: ["⚠️ 需要确认"],
      approvalCard: sampleCard,
    });

    const replyCall = fetchCalls.find((c) => c.url.includes("/reply"));
    expect(replyCall?.body.msg_type).toBe("interactive");
    const sentCard = JSON.parse(String(replyCall?.body.content));
    expect(sentCard).toEqual(
      buildFeishuApprovalCardPayload(sampleCard, "⚠️ 需要确认"),
    );

    // Start WS and push card.action.trigger frame
    await adapter.start();
    await waitFor(() => ws.onmessage !== null);
    ws.triggerOpen();

    const triggerPayload = {
      header: { event_type: "card.action.trigger", event_id: "ev-card-1" },
      event: {
        operator: { open_id: "ou_owner" },
        context: { open_message_id: "om_card_1", open_chat_id: "oc_1" },
        action: {
          value: {
            cb: encodeApprovalCallback("deny", "ap-card-42"),
            approvalId: "ap-card-42",
            decision: "deny",
          },
        },
      },
    };
    ws.triggerMessage(
      encodeFrame({
        SeqID: 1n,
        LogID: 1n,
        service: 1,
        method: 1,
        headers: [
          { key: "type", value: "card" },
          { key: "message_id", value: "f-1" },
        ],
        payload: new TextEncoder().encode(JSON.stringify(triggerPayload)),
      }),
    );
    await waitFor(() => actions.length === 1);
    await adapter.stop();

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      approvalId: "ap-card-42",
      decision: "deny",
      chatType: "private",
      userId: "ou_owner",
    });

    const ackBytes = ws.sent.find((item) => item instanceof Uint8Array);
    expect(ackBytes).toBeDefined();
    const ackFrame = decodeFrame(ackBytes as Uint8Array);
    const ackJson = JSON.parse(new TextDecoder().decode(ackFrame.payload));
    expect(ackJson.code).toBe(200);
    const cardResp = JSON.parse(
      Buffer.from(String(ackJson.data), "base64").toString("utf8"),
    );
    expect(cardResp.toast.content).toContain("已拒绝");
    expect(cardResp.card.type).toBe("raw");
    expect(cardResp.card.data.elements[1].actions[0].disabled).toBe(true);

    expect(parseFeishuCardAction({ header: {}, event: {} })).toBeNull();
  });

  test("SlackAdapter sends Block Kit actions, acks Socket Mode interactive frame, and calls chat.update", async () => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const ws = createFakeWs();
    const actions: ImInboundAction[] = [];

    const adapter = new SlackAdapter({
      connectionId: "sl-1",
      config: { __apiBase: "https://slack.test/api" },
      secrets: { botToken: "xoxb-1", appToken: "xapp-1" },
      log: () => {},
      setStatus: () => {},
      onMessage: () => {},
      onAction: async (action) => {
        actions.push(action);
        return {
          status: "resolved",
          decision: action.decision,
          notice: "✅ 已批准「deploy」，正在继续执行。",
        };
      },
      fetch: async (url, init) => {
        const method = url.split("/").pop() ?? "";
        const body =
          init?.body && String(init.body).startsWith("{")
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};
        calls.push({ method, body });
        if (method === "auth.test") {
          return Response.json({
            ok: true,
            user_id: "U_BOT",
            bot_id: "B_BOT",
            user: "chisabot",
          });
        }
        if (method === "apps.connections.open") {
          return Response.json({ ok: true, url: "wss://slack.test/socket" });
        }
        return Response.json({ ok: true, ts: "1700.1", channel: "D123" });
      },
      ws: () => ws,
      sleep: async () => {},
    });

    await adapter.send({
      inbound: {
        messageId: "D123:1700.0",
        chatType: "private",
        chatId: "U_OWNER",
        userId: "U_OWNER",
        text: "deploy",
        mentioned: true,
        reply: { channel: "D123", ts: "1700.0" },
      },
      text: "⚠️ 需要确认",
      chunks: ["⚠️ 需要确认"],
      approvalCard: sampleCard,
    });
    const postCall = calls.find((c) => c.method === "chat.postMessage");
    expect(postCall?.body.blocks).toEqual(
      buildSlackApprovalBlocks(sampleCard, "⚠️ 需要确认"),
    );

    await adapter.start();
    await waitFor(() => ws.onmessage !== null);
    ws.triggerOpen();
    ws.triggerMessage(
      JSON.stringify({
        envelope_id: "env-42",
        type: "interactive",
        payload: {
          type: "block_actions",
          trigger_id: "trig-1",
          user: { id: "U_OWNER", username: "owner" },
          channel: { id: "D123", is_im: true },
          message: { ts: "1700.1", text: "⚠️ 需要确认" },
          actions: [
            {
              action_id: "chisabot_approval_approve",
              value: encodeApprovalCallback("approve", "ap-card-42"),
            },
          ],
        },
      }),
    );
    await waitFor(
      () =>
        actions.length === 1 &&
        calls.some((c) => c.method === "chat.update"),
    );
    await adapter.stop();

    expect(ws.sent).toContain(JSON.stringify({ envelope_id: "env-42" }));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      approvalId: "ap-card-42",
      decision: "approve",
      chatType: "private",
      chatId: "U_OWNER",
      userId: "U_OWNER",
    });

    const updateCall = calls.find((c) => c.method === "chat.update");
    expect(updateCall).toBeDefined();
    expect(updateCall?.body.channel).toBe("D123");
    expect(updateCall?.body.ts).toBe("1700.1");
    const updatedBlocks = (updateCall?.body.blocks ?? []) as { type: string }[];
    expect(updatedBlocks.some((b) => b.type === "actions")).toBe(false);
    expect(updatedBlocks.some((b) => b.type === "context")).toBe(true);

    expect(parseSlackInteractive({ type: "other" })).toBeNull();
  });

  test("DiscordAdapter sends components, handles INTERACTION_CREATE, and responds with UPDATE_MESSAGE disabling buttons", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const ws = createFakeWs();
    const actions: ImInboundAction[] = [];

    const adapter = new DiscordAdapter({
      connectionId: "dc-1",
      config: {
        __apiBase: "https://discord.test/api/v10",
        gatewayUrl: "wss://discord.test/gw",
      },
      secrets: { botToken: "dc-tok" },
      log: () => {},
      setStatus: () => {},
      onMessage: () => {},
      onAction: async (action) => {
        actions.push(action);
        if (action.chatType !== "private") {
          return { status: "rejected", notice: "只能私聊审批。" };
        }
        return {
          status: "resolved",
          decision: action.decision,
          notice: "✅ 已批准「deploy」，正在继续执行。",
        };
      },
      fetch: async (url, init) => {
        const body =
          init?.body && typeof init.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        calls.push({ url, body });
        return Response.json({ id: "msg-dc-1" });
      },
      ws: () => ws,
      sleep: async () => {},
    });

    await adapter.send({
      inbound: {
        messageId: "m-dc-in",
        chatType: "private",
        chatId: "user-dc-1",
        userId: "user-dc-1",
        text: "deploy",
        mentioned: true,
        reply: { channelId: "dm-ch-1", messageId: "m-dc-in" },
      },
      text: "⚠️ 需要确认",
      chunks: ["⚠️ 需要确认"],
      approvalCard: sampleCard,
    });
    const postCall = calls.find((c) => c.url.includes("/channels/dm-ch-1/messages"));
    expect(postCall?.body.components).toEqual(
      buildDiscordApprovalComponents(sampleCard),
    );

    await adapter.start();
    await waitFor(() => ws.onmessage !== null);
    ws.triggerOpen();
    ws.triggerMessage(
      JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
    );
    ws.triggerMessage(
      JSON.stringify({
        op: 0,
        t: "INTERACTION_CREATE",
        s: 2,
        d: {
          id: "int-1",
          token: "tok-1",
          type: 3,
          channel_id: "dm-ch-1",
          user: { id: "user-dc-1", username: "owner" },
          message: { id: "msg-dc-1", content: "⚠️ 需要确认" },
          data: {
            component_type: 2,
            custom_id: encodeApprovalCallback("approve", "ap-card-42"),
          },
        },
      }),
    );
    ws.triggerMessage(
      JSON.stringify({
        op: 0,
        t: "INTERACTION_CREATE",
        s: 3,
        d: {
          id: "int-grp",
          token: "tok-grp",
          type: 3,
          guild_id: "g-1",
          channel_id: "ch-grp",
          member: { user: { id: "user-dc-1", username: "owner" } },
          message: { id: "msg-dc-2", content: "⚠️ 需要确认" },
          data: {
            component_type: 2,
            custom_id: encodeApprovalCallback("approve", "ap-card-42"),
          },
        },
      }),
    );
    await waitFor(
      () =>
        actions.length === 2 &&
        calls.some((c) => c.url.includes("/interactions/int-grp/tok-grp/callback")),
    );
    await adapter.stop();

    expect(actions).toHaveLength(2);
    const cbOwner = calls.find((c) =>
      c.url.includes("/interactions/int-1/tok-1/callback"),
    );
    expect(cbOwner?.body.type).toBe(7);
    const cbData = cbOwner?.body.data as {
      content: string;
      components: { components: { disabled?: boolean }[] }[];
    };
    expect(cbData.content).toContain("已批准");
    expect(cbData.components[0]?.components.every((b) => b.disabled === true)).toBe(
      true,
    );

    const cbGroup = calls.find((c) =>
      c.url.includes("/interactions/int-grp/tok-grp/callback"),
    );
    expect(cbGroup).toBeDefined();
    expect(cbGroup?.body.type).toBe(4);
    expect((cbGroup?.body.data as { flags?: number } | undefined)?.flags).toBe(
      64,
    );

    expect(parseDiscordInteraction({ type: 2 })).toBeNull();
  });

  test("non-interactive adapters ignore approvalCard and deliver plain-text fallback cleanly", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const dingtalk = createAdapter("dingtalk", {
      connectionId: "dt-1",
      config: { clientId: "cid" },
      secrets: { clientSecret: "csec" },
      log: () => {},
      setStatus: () => {},
      onMessage: () => {},
      fetch: async (_url, init) => {
        if (init?.body) {
          sentBodies.push(
            JSON.parse(String(init.body)) as Record<string, unknown>,
          );
        }
        return Response.json({ errcode: 0 });
      },
      ws: () => createFakeWs(),
    });

    await dingtalk.send({
      inbound: {
        messageId: "dt-m-1",
        chatType: "private",
        chatId: "u-dt-1",
        userId: "u-dt-1",
        text: "deploy",
        mentioned: true,
        reply: { sessionWebhook: "https://oapi.dingtalk.test/robot/send" },
      },
      text: "⚠️ 这一步需要确认后才能继续：请直接回复「允许」或「拒绝」处理。",
      chunks: [
        "⚠️ 这一步需要确认后才能继续：请直接回复「允许」或「拒绝」处理。",
      ],
      approvalCard: sampleCard,
    });

    expect(sentBodies).toHaveLength(1);
    expect(JSON.stringify(sentBodies[0])).toContain("允许");
  });
});

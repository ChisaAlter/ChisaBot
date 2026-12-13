import { describe, expect, test } from "bun:test";
import { LoopAdapter } from "../src/im/adapters/base";
import { parseDingtalkMessage } from "../src/im/adapters/dingtalk";
import { parseDiscordMessage } from "../src/im/adapters/discord";
import { parseFeishuMessage } from "../src/im/adapters/feishu";
import { parseCqString, parseOneBotEvent } from "../src/im/adapters/onebot";
import { parseQqEvent } from "../src/im/adapters/qq-official";
import { parseSlackEvent } from "../src/im/adapters/slack";
import { parseTelegramUpdate } from "../src/im/adapters/telegram";
import { parseWecomMessage } from "../src/im/adapters/wecom-bot";
import { parseWeixinMessage } from "../src/im/adapters/weixin";
import type {
  AdapterContext,
  FetchLike,
  ImDeliveryReceipt,
  ImInbound,
  ImReply,
} from "../src/im/types";

class HarnessLoopAdapter extends LoopAdapter {
  readonly platform = "telegram" as const;
  readonly maxChunk = 4000;
  readonly markdown = false;

  setRunning(running: boolean) {
    this.stopped = !running;
  }

  triggerEmit(
    message: ImInbound,
    options?: { throwOnError?: boolean },
  ): Promise<boolean> {
    return this.emit(message, options);
  }

  protected async runOnce(): Promise<void> {}

  async send(_reply: ImReply): Promise<ImDeliveryReceipt | undefined> {
    return undefined;
  }
}

function makeCtx(overrides: Partial<AdapterContext> = {}): AdapterContext {
  return {
    connectionId: "im_test",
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

function makeMsg(id: string): ImInbound {
  return {
    messageId: id,
    chatType: "private",
    chatId: "u-1",
    userId: "u-1",
    text: `body-${id}`,
    mentioned: true,
    reply: {},
  };
}

describe("im/adapters/base LoopAdapter.emit deduplication and error recovery", () => {
  test("short-circuits when stopped, coalesces concurrent inFlight, suppresses seen duplicates, and evicts past 500 entries", async () => {
    const received: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const adapter = new HarnessLoopAdapter(
      makeCtx({
        onMessage: async (msg) => {
          received.push(msg.messageId);
          if (msg.messageId === "dup-1") {
            await firstGate;
          }
        },
      }),
    );

    // Stopped by default -> short-circuits false without invoking onMessage
    expect(await adapter.triggerEmit(makeMsg("stopped-msg"))).toBe(false);
    expect(received).toEqual([]);

    adapter.setRunning(true);

    // Concurrent deliveries of the same messageId coalesce into one onMessage invocation
    const p1 = adapter.triggerEmit(makeMsg("dup-1"));
    const p2 = adapter.triggerEmit(makeMsg("dup-1"));
    releaseFirst();
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(received).toEqual(["dup-1"]);

    // Subsequent delivery hits seen cache -> returns true without re-running onMessage
    expect(await adapter.triggerEmit(makeMsg("dup-1"))).toBe(true);
    expect(received).toEqual(["dup-1"]);

    // Fill cache past 500 entries so oldest entries ("dup-1") are evicted down to 400
    for (let i = 0; i < 505; i++) {
      expect(await adapter.triggerEmit(makeMsg(`fill-${i}`))).toBe(true);
    }
    const countBeforeReemit = received.length;
    expect(await adapter.triggerEmit(makeMsg("dup-1"))).toBe(true);
    expect(received.length).toBe(countBeforeReemit + 1);
  });

  test("recovers from handler errors when throwOnError is false or true without poisoning seen cache", async () => {
    let shouldFail = true;
    let calls = 0;
    const warnings: string[] = [];

    const adapter = new HarnessLoopAdapter(
      makeCtx({
        log: (level, text) => {
          if (level === "warn") warnings.push(text);
        },
        onMessage: async () => {
          calls++;
          if (shouldFail) throw new Error("transient failure");
        },
      }),
    );
    adapter.setRunning(true);

    // throwOnError=false catches, logs warning, returns false
    expect(await adapter.triggerEmit(makeMsg("err-1"))).toBe(false);
    expect(warnings.some((w) => w.includes("transient failure"))).toBe(true);

    // throwOnError=true rejects with the underlying error
    await expect(
      adapter.triggerEmit(makeMsg("err-2"), { throwOnError: true }),
    ).rejects.toThrow("transient failure");

    // Because failed deliveries are removed from inFlight and not added to seen, retries succeed
    shouldFail = false;
    expect(await adapter.triggerEmit(makeMsg("err-1"))).toBe(true);
    expect(await adapter.triggerEmit(makeMsg("err-2"))).toBe(true);
    expect(calls).toBe(4);
  });
});

describe("im/adapters inbound parser matrix (all 9 platforms)", () => {
  test("parseDingtalkMessage handles text, richText, media, group/private, and malformed inputs", () => {
    expect(parseDingtalkMessage(null)).toBeNull();
    expect(parseDingtalkMessage({})).toBeNull();

    const priv = parseDingtalkMessage({
      msgId: "dt-1",
      conversationType: "1",
      senderStaffId: "staff-1",
      senderNick: "Alice",
      msgtype: "text",
      text: { content: "  hello dingtalk  " },
      sessionWebhook: "https://oapi.dingtalk.com/hook",
    });
    expect(priv).toMatchObject({
      messageId: "dt-1",
      chatType: "private",
      chatId: "staff-1",
      userId: "staff-1",
      userName: "Alice",
      text: "hello dingtalk",
      mentioned: true,
    });

    const grp = parseDingtalkMessage({
      msgId: "dt-2",
      conversationType: "2",
      conversationId: "cid-1",
      senderId: "u-2",
      msgtype: "richText",
      isInAtList: false,
      content: { richText: [{ text: "part1 " }, { text: "part2" }] },
    });
    expect(grp).toMatchObject({
      chatType: "group",
      chatId: "cid-1",
      text: "part1 part2",
      mentioned: false,
    });

    const pic = parseDingtalkMessage({
      msgId: "dt-3",
      conversationType: "1",
      senderId: "u-3",
      msgtype: "picture",
    });
    expect(pic?.attachments).toEqual([{ kind: "image" }]);
  });

  test("parseDiscordMessage filters bots/webhooks/self and strips guild bot mentions", () => {
    expect(parseDiscordMessage(null, "bot-1")).toBeNull();
    expect(
      parseDiscordMessage(
        { id: "1", channel_id: "c1", author: { id: "u1", bot: true } },
        "bot-1",
      ),
    ).toBeNull();
    expect(
      parseDiscordMessage(
        { id: "2", channel_id: "c1", author: { id: "bot-1" } },
        "bot-1",
      ),
    ).toBeNull();
    expect(
      parseDiscordMessage(
        {
          id: "3",
          channel_id: "c1",
          webhook_id: "wh-1",
          author: { id: "u1" },
        },
        "bot-1",
      ),
    ).toBeNull();

    const guild = parseDiscordMessage(
      {
        id: "dc-10",
        channel_id: "ch-1",
        guild_id: "g-1",
        content: "<@!bot-1> summarize this",
        author: { id: "u-1", username: "bob", global_name: "Bob" },
        mentions: [{ id: "bot-1" }],
        attachments: [
          {
            id: "a1",
            url: "https://cdn.discordapp.com/pic.png",
            content_type: "image/png",
            filename: "pic.png",
          },
        ],
      },
      "bot-1",
    );
    expect(guild).toMatchObject({
      messageId: "dc-10",
      chatType: "group",
      chatId: "ch-1",
      userId: "u-1",
      userName: "Bob",
      text: "summarize this",
      mentioned: true,
    });
    expect(guild?.attachments?.[0]?.kind).toBe("image");

    const dm = parseDiscordMessage(
      {
        id: "dc-11",
        channel_id: "dm-1",
        content: "private ping",
        author: { id: "u-2", username: "carol" },
      },
      "bot-1",
    );
    expect(dm).toMatchObject({
      chatType: "private",
      chatId: "u-2",
      mentioned: true,
    });
  });

  test("parseFeishuMessage parses text/post/media, strips bot mention keys, and ignores non-user senders", () => {
    expect(parseFeishuMessage(null, "ou_bot")).toBeNull();
    expect(
      parseFeishuMessage(
        {
          sender: { sender_type: "app" },
          message: { message_id: "m1" },
        },
        "ou_bot",
      ),
    ).toBeNull();

    const grp = parseFeishuMessage(
      {
        sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
        message: {
          message_id: "fs-1",
          chat_type: "group",
          chat_id: "oc_grp1",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 @_user_2 check status" }),
          mentions: [
            { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" },
            { key: "@_user_2", id: { open_id: "ou_other" }, name: "Tom" },
          ],
        },
      },
      "ou_bot",
    );
    expect(grp).toMatchObject({
      messageId: "fs-1",
      chatType: "group",
      chatId: "oc_grp1",
      userId: "ou_u1",
      text: "@Tom check status",
      mentioned: true,
    });

    const post = parseFeishuMessage(
      {
        sender: { sender_type: "user", sender_id: { open_id: "ou_u2" } },
        message: {
          message_id: "fs-2",
          chat_type: "p2p",
          chat_id: "oc_p2p",
          message_type: "post",
          content: JSON.stringify({
            title: "Report",
            content: [[{ tag: "text", text: "line one" }]],
          }),
        },
      },
      "ou_bot",
    );
    expect(post?.text).toBe("Report\nline one");
    expect(post?.chatType).toBe("private");
  });

  test("parseCqString and parseOneBotEvent unescape CQ codes, detect @self, and skip self/message_sent", () => {
    const segs = parseCqString(
      "hi&#44;[CQ:at,qq=999][CQ:image,url=https://img.test/a.png?x=1&amp;y=2]&#91;ok&#93;",
    );
    expect(segs).toEqual([
      { type: "text", data: { text: "hi," } },
      { type: "at", data: { qq: "999" } },
      { type: "image", data: { url: "https://img.test/a.png?x=1&y=2" } },
      { type: "text", data: { text: "[ok]" } },
    ]);

    expect(parseOneBotEvent(null, "999")).toBeNull();
    expect(
      parseOneBotEvent(
        { post_type: "message_sent", user_id: "123", self_id: "999" },
        "999",
      ),
    ).toBeNull();
    expect(
      parseOneBotEvent(
        { post_type: "message", user_id: "999", self_id: "999" },
        "999",
      ),
    ).toBeNull();

    const parsed = parseOneBotEvent(
      {
        post_type: "message",
        message_type: "group",
        message_id: 42,
        group_id: 7001,
        user_id: 1001,
        self_id: 999,
        sender: { card: "GroupNick" },
        message: "[CQ:at,qq=999] hello [CQ:face,id=1][CQ:record]",
      },
      "999",
    );
    expect(parsed).toMatchObject({
      messageId: "42",
      chatType: "group",
      chatId: "7001",
      userId: "1001",
      userName: "GroupNick",
      text: "hello [表情]",
      mentioned: true,
      attachments: [{ kind: "voice" }],
    });
  });

  test("parseQqEvent maps C2C, GROUP_AT, AT_MESSAGE, DIRECT_MESSAGE and returns null on unknown types", () => {
    expect(parseQqEvent("READY", {})).toBeNull();

    expect(
      parseQqEvent("C2C_MESSAGE_CREATE", {
        id: "qq-1",
        content: "  hi qq  ",
        author: { user_openid: "open-u1" },
        attachments: [
          { content_type: "image/jpeg", url: "https://qq.test/1.jpg" },
        ],
      }),
    ).toMatchObject({
      messageId: "qq-1",
      chatType: "private",
      chatId: "open-u1",
      userId: "open-u1",
      text: "hi qq",
      attachments: [{ kind: "image", url: "https://qq.test/1.jpg" }],
    });

    expect(
      parseQqEvent("GROUP_AT_MESSAGE_CREATE", {
        id: "qq-2",
        group_openid: "open-g1",
        content: "group ask",
        author: { member_openid: "open-m1" },
      }),
    ).toMatchObject({
      chatType: "group",
      chatId: "open-g1",
      userId: "open-m1",
    });

    expect(
      parseQqEvent("AT_MESSAGE_CREATE", {
        id: "qq-3",
        channel_id: "ch-9",
        content: "<@!12345> channel ask",
        author: { id: "u-9", username: "nine" },
      }),
    ).toMatchObject({
      chatType: "group",
      chatId: "ch-9",
      text: "channel ask",
    });

    expect(
      parseQqEvent("DIRECT_MESSAGE_CREATE", {
        id: "qq-4",
        guild_id: "guild-7",
        content: "dm ask",
        author: { id: "u-7" },
      }),
    ).toMatchObject({
      chatType: "private",
      chatId: "dms:guild-7",
    });
  });

  test("parseSlackEvent filters bots/subtypes/self, detects IM vs channel mention, and strips <@BOT>", () => {
    expect(parseSlackEvent(null, "U_BOT")).toBeNull();
    expect(
      parseSlackEvent(
        { type: "message", bot_id: "B1", user: "U1", channel: "C1" },
        "U_BOT",
      ),
    ).toBeNull();
    expect(
      parseSlackEvent(
        { type: "message", subtype: "message_changed", user: "U1", channel: "C1" },
        "U_BOT",
      ),
    ).toBeNull();
    expect(
      parseSlackEvent(
        { type: "message", user: "U_BOT", channel: "D1", text: "self" },
        "U_BOT",
      ),
    ).toBeNull();

    const mention = parseSlackEvent(
      {
        type: "app_mention",
        user: "U_ALICE",
        channel: "C_ENG",
        ts: "1700.001",
        thread_ts: "1700.000",
        text: "<@U_BOT|chisa> deploy check",
        files: [{ mimetype: "application/pdf", name: "spec.pdf" }],
      },
      "U_BOT",
    );
    expect(mention).toMatchObject({
      messageId: "C_ENG:1700.001",
      chatType: "group",
      chatId: "C_ENG",
      userId: "U_ALICE",
      text: "deploy check",
      mentioned: true,
      reply: {
        channel: "C_ENG",
        threadTs: "1700.000",
        threadKey: "1700.000",
        ts: "1700.001",
      },
    });
    expect(mention?.attachments?.[0]?.kind).toBe("file");

    const dm = parseSlackEvent(
      {
        type: "message",
        channel_type: "im",
        user: "U_ALICE",
        channel: "D_123",
        ts: "1700.002",
        text: "hello dm",
      },
      "U_BOT",
    );
    expect(dm).toMatchObject({
      chatType: "private",
      chatId: "U_ALICE",
      mentioned: true,
    });
  });

  test("parseTelegramUpdate handles @username mention stripping, reply-to-bot, media, and bot filtering", () => {
    const me = { id: 777, username: "ChisaBot" };
    expect(parseTelegramUpdate(null, me)).toBeNull();
    expect(
      parseTelegramUpdate(
        {
          message: {
            message_id: 1,
            chat: { id: 10, type: "private" },
            from: { id: 20, is_bot: true },
          },
        },
        me,
      ),
    ).toBeNull();

    const grp = parseTelegramUpdate(
      {
        message: {
          message_id: 55,
          chat: { id: -1001, type: "supergroup" },
          from: { id: 42, first_name: "Ada", last_name: "Lovelace" },
          text: "@chisabot   build report",
          photo: [{}],
        },
      },
      me,
    );
    expect(grp).toMatchObject({
      messageId: "-1001:55",
      chatType: "group",
      chatId: "-1001",
      userId: "42",
      userName: "Ada Lovelace",
      text: "build report",
      mentioned: true,
      attachments: [{ kind: "image" }],
    });

    const replyToBot = parseTelegramUpdate(
      {
        message: {
          message_id: 56,
          chat: { id: -1001, type: "group" },
          from: { id: 43, username: "linus" },
          caption: "attached doc",
          document: {},
          reply_to_message: { from: { id: 777 } },
        },
      },
      me,
    );
    expect(replyToBot).toMatchObject({
      text: "attached doc",
      mentioned: true,
      attachments: [{ kind: "file" }],
    });
  });

  test("parseWecomMessage parses text, mixed items, voice, and strips leading @mention in groups", () => {
    expect(parseWecomMessage(null)).toBeNull();
    expect(parseWecomMessage({})).toBeNull();

    const mixed = parseWecomMessage({
      msgid: "wc-1",
      chattype: "group",
      chatid: "wr-1",
      from: { userid: "zhangsan" },
      msgtype: "mixed",
      mixed: {
        msg_item: [
          { msgtype: "text", text: { content: "@ChisaBot 请查看截图" } },
          { msgtype: "image", image: { url: "https://wecom.test/img.png" } },
        ],
      },
    });
    expect(mixed).toMatchObject({
      messageId: "wc-1",
      chatType: "group",
      chatId: "wr-1",
      userId: "zhangsan",
      text: "请查看截图",
      mentioned: true,
      attachments: [{ kind: "image", url: "https://wecom.test/img.png" }],
    });

    const voice = parseWecomMessage({
      msgid: "wc-2",
      chattype: "single",
      from: { userid: "lisi" },
      msgtype: "voice",
      voice: { content: "语音转文字" },
    });
    expect(voice).toMatchObject({
      chatType: "private",
      chatId: "lisi",
      text: "语音转文字",
    });
  });

  test("parseWeixinMessage rejects non-user or group messages and combines quoted text with attachments", () => {
    expect(parseWeixinMessage(null)).toBeNull();
    expect(parseWeixinMessage({ message_type: 2, from_user_id: "wx-1" })).toBeNull();
    expect(
      parseWeixinMessage({
        message_type: 1,
        group_id: "g-1",
        from_user_id: "wx-1",
      }),
    ).toBeNull();

    const parsed = parseWeixinMessage({
      message_type: 1,
      message_id: "wx-m1",
      from_user_id: "wx-u1",
      context_token: "ctx-tok",
      item_list: [
        {
          type: 1,
          text_item: { text: "同意" },
          ref_msg: { message_item: { text_item: { text: "原消息" } } },
        },
        { type: 2 },
        { type: 3, voice_item: {} },
      ],
    });
    expect(parsed).toMatchObject({
      messageId: "wx-m1",
      chatType: "private",
      chatId: "wx-u1",
      userId: "wx-u1",
      text: "「原消息」\n同意",
      reply: { contextToken: "ctx-tok" },
      attachments: [{ kind: "image" }, { kind: "voice" }],
    });
  });
});

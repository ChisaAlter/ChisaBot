import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { DingtalkAdapter } from "../src/im/adapters/dingtalk";
import { DiscordAdapter } from "../src/im/adapters/discord";
import { FeishuAdapter } from "../src/im/adapters/feishu";
import { OneBotAdapter } from "../src/im/adapters/onebot";
import { QqOfficialAdapter } from "../src/im/adapters/qq-official";
import { SlackAdapter } from "../src/im/adapters/slack";
import { TelegramAdapter } from "../src/im/adapters/telegram";
import { WecomBotAdapter } from "../src/im/adapters/wecom-bot";
import { WeixinAdapter } from "../src/im/adapters/weixin";
import type {
  AdapterContext,
  FetchLike,
  ImInbound,
  ImReply,
  WsLike,
} from "../src/im/types";
import {
  detectPlatformWindowExpired,
  ImWindowExpiredError,
  isImWindowExpiredError,
} from "../src/im/window-expiry";

function makeContext(overrides: Partial<AdapterContext> = {}): AdapterContext {
  return {
    connectionId: "im_win_test",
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
    sleep: async () => {},
    ...overrides,
  };
}

function makeInbound(overrides: Partial<ImInbound> = {}): ImInbound {
  return {
    messageId: "msg-1",
    chatType: "private",
    chatId: "chat-1",
    userId: "user-1",
    text: "hi",
    mentioned: true,
    reply: {},
    ...overrides,
  };
}

function makeReply(inbound: ImInbound, chunks: string[] = ["hello"]): ImReply {
  return {
    inbound,
    text: chunks.join("\n"),
    chunks,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFakeWs(onSend: (raw: string, ws: WsLike) => void): {
  ws: WsLike;
  open: () => void;
} {
  const ws: WsLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const text =
        typeof data === "string"
          ? data
          : new TextDecoder().decode(
              data instanceof Uint8Array ? data : new Uint8Array(data),
            );
      onSend(text, ws);
    },
    close(code = 1000, reason = "") {
      ws.readyState = 3;
      ws.onclose?.({ code, reason });
    },
  };
  return {
    ws,
    open: () => {
      ws.readyState = 1;
      ws.onopen?.({});
    },
  };
}

async function expectWindowExpired(
  promise: Promise<unknown>,
): Promise<ImWindowExpiredError> {
  try {
    await promise;
  } catch (error) {
    expect(isImWindowExpiredError(error)).toBe(true);
    expect(error).toBeInstanceOf(ImWindowExpiredError);
    return error as ImWindowExpiredError;
  }
  throw new Error("Expected promise to reject with ImWindowExpiredError");
}

async function expectPlainError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(isImWindowExpiredError(error)).toBe(false);
    return error as Error;
  }
  throw new Error("Expected promise to reject with plain Error");
}

describe("window-expiry classifier", () => {
  test("isImWindowExpiredError identifies ImWindowExpiredError and rejects other values", () => {
    expect(isImWindowExpiredError(new ImWindowExpiredError("expired"))).toBe(
      true,
    );
    const renamed = new Error("custom");
    renamed.name = "ImWindowExpiredError";
    expect(isImWindowExpiredError(renamed)).toBe(true);

    expect(isImWindowExpiredError(new Error("plain"))).toBe(false);
    expect(isImWindowExpiredError({ name: "ImWindowExpiredError" })).toBe(
      false,
    );
    expect(isImWindowExpiredError(null)).toBe(false);
    expect(isImWindowExpiredError(undefined)).toBe(false);
    expect(isImWindowExpiredError("ImWindowExpiredError")).toBe(false);
  });

  test("detectPlatformWindowExpired matches every code in WINDOW_EXPIRED_CODES", () => {
    const codes = [
      "40034",
      "45015",
      "45047",
      "304023",
      "304024",
      "304045",
      "50007",
    ];
    for (const code of codes) {
      expect(detectPlatformWindowExpired("weixin", 200, code)).toBe(true);
      expect(
        detectPlatformWindowExpired("qq_official", 400, `{"code":${code}}`),
      ).toBe(true);
      expect(
        detectPlatformWindowExpired("discord", 403, `code=${code}, err`),
      ).toBe(true);
    }
  });

  test("detectPlatformWindowExpired matches every pattern in WINDOW_EXPIRED_TEXT_RE", () => {
    const samples = [
      "window_expired",
      "window expired",
      "window-expired",
      "outside 24h",
      "outside the 48 hours",
      "outside 48 hour",
      "exceeded 24h",
      "exceeded 48 hours",
      "context_token has expired",
      "msg_id expired",
      "msgid is expired",
      "passive reply window expired",
      "Forbidden: bot was blocked by the user",
      "Cannot send messages to this user",
      "response time out of limit",
      "out of response count limit",
      "当前回复窗口已过期",
      "超出24小时",
      "超出 48 小时限制",
      "被动回复已过期",
      "会话已过期",
      "会话窗口已关闭",
    ];
    for (const sample of samples) {
      expect(detectPlatformWindowExpired("generic", 200, sample)).toBe(true);
    }
  });

  test("detectPlatformWindowExpired handles Telegram HTTP 403 blocked/deactivated/kicked/forbidden cases", () => {
    for (const word of ["blocked", "deactivated", "kicked", "FORBIDDEN"]) {
      expect(
        detectPlatformWindowExpired("telegram", 403, `Error: ${word}`),
      ).toBe(true);
    }
    // Non-telegram 403 with only "forbidden" must not trigger telegram rule
    expect(detectPlatformWindowExpired("feishu", 403, "forbidden")).toBe(false);
    // Telegram 400 with "forbidden" must not trigger 403 rule
    expect(detectPlatformWindowExpired("telegram", 400, "forbidden")).toBe(
      false,
    );
    // Telegram 409 polling conflict must never classify as window expired
    expect(
      detectPlatformWindowExpired(
        "telegram",
        409,
        "Conflict: terminated by other getUpdates request",
      ),
    ).toBe(false);
  });

  test("detectPlatformWindowExpired rejects empty strings and transient errors", () => {
    expect(detectPlatformWindowExpired("weixin", 200, "")).toBe(false);
    expect(detectPlatformWindowExpired("weixin", 403, "   ")).toBe(false);
    expect(
      detectPlatformWindowExpired("weixin", 200, "-14 session expired"),
    ).toBe(false);
    expect(detectPlatformWindowExpired("discord", 502, "502 Bad Gateway")).toBe(
      false,
    );
    expect(
      detectPlatformWindowExpired("feishu", 429, "rate limit exceeded"),
    ).toBe(false);
    expect(detectPlatformWindowExpired("slack", 500, "internal_error")).toBe(
      false,
    );
  });

  test("fast-check property: embedded WINDOW_EXPIRED_CODES always match and clean transient strings never match", () => {
    const codeArb = fc.constantFrom(
      "40034",
      "45015",
      "45047",
      "304023",
      "304024",
      "304045",
      "50007",
    );
    const delimArb = fc.constantFrom(" ", ":", "=", '"', "'");
    const safeWordArb = fc.stringMatching(/^[a-z]{1,8}$/);

    fc.assert(
      fc.property(
        safeWordArb,
        delimArb,
        codeArb,
        delimArb,
        safeWordArb,
        (prefix, d1, code, d2, suffix) => {
          expect(
            detectPlatformWindowExpired(
              "generic",
              200,
              `${prefix}${d1}${code}${d2}${suffix}`,
            ),
          ).toBe(true);
        },
      ),
      { numRuns: 50 },
    );

    const transientCodeArb = fc.constantFrom(
      "10001",
      "500",
      "502",
      "503",
      "429",
      "-14",
      "409",
    );
    const transientMsgArb = fc.constantFrom(
      "internal server error",
      "bad gateway",
      "service unavailable",
      "too many requests",
      "request timeout",
      "invalid token",
    );
    const platformArb = fc.constantFrom(
      "dingtalk",
      "feishu",
      "onebot",
      "qq_official",
      "telegram",
      "wecom_bot",
      "weixin",
      "discord",
      "slack",
    );

    fc.assert(
      fc.property(
        platformArb,
        fc.constantFrom(200, 400, 401, 409, 429, 500, 502, 503),
        transientCodeArb,
        transientMsgArb,
        (platform, status, code, msg) => {
          expect(
            detectPlatformWindowExpired(platform, status, `${code} ${msg}`),
          ).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("IM adapters window expiry classification (all 9 platforms)", () => {
  test("DingtalkAdapter throws ImWindowExpiredError on both non-2xx and 2xx window-expiry responses, and plain Error otherwise", async () => {
    const inbound = makeInbound({
      reply: {
        sessionWebhook: "https://oapi.dingtalk.test/robot/sendBySession",
      },
    });

    // Non-2xx HTTP error body with expired window text
    const non2xxAdapter = new DingtalkAdapter(
      makeContext({
        fetch: async () =>
          jsonResponse(
            { errcode: 40034, errmsg: "session window_expired" },
            400,
          ),
      }),
    );
    const err1 = await expectWindowExpired(
      non2xxAdapter.send(makeReply(inbound)),
    );
    expect(err1.platform).toBe("dingtalk");

    // 2xx HTTP response with JSON errcode
    const ok2xxAdapter = new DingtalkAdapter(
      makeContext({
        fetch: async () =>
          jsonResponse({
            errcode: 45015,
            errmsg: "response time out of limit",
          }),
      }),
    );
    await expectWindowExpired(ok2xxAdapter.send(makeReply(inbound)));

    // Generic failure
    const genericAdapter = new DingtalkAdapter(
      makeContext({
        fetch: async () =>
          jsonResponse({ errcode: 310000, errmsg: "transient error" }, 502),
      }),
    );
    await expectPlainError(genericAdapter.send(makeReply(inbound)));
  });

  test("FeishuAdapter throws ImWindowExpiredError on both non-2xx and 2xx responses without text fallback, and plain Error otherwise", async () => {
    const inbound = makeInbound({
      messageId: "om_1",
      reply: { messageId: "om_1" },
    });

    // Non-2xx HTTP response with window expired message
    let non2xxReplyCalls = 0;
    const non2xxAdapter = new FeishuAdapter(
      makeContext({
        config: { __apiBase: "https://feishu.test", appId: "cli_1" },
        secrets: { appSecret: "sec_1" },
        fetch: async (input) => {
          if (input.includes("/tenant_access_token/internal")) {
            return jsonResponse({
              code: 0,
              tenant_access_token: "tok",
              expire: 7200,
            });
          }
          non2xxReplyCalls++;
          return jsonResponse({ code: 230002, msg: "回复窗口已过期" }, 400);
        },
      }),
    );
    const err1 = await expectWindowExpired(
      non2xxAdapter.send(makeReply(inbound)),
    );
    expect(err1.platform).toBe("feishu");
    // Must NOT fall back to plain text reply when window expired
    expect(non2xxReplyCalls).toBe(1);

    // 2xx HTTP response with window expired JSON code
    const ok2xxAdapter = new FeishuAdapter(
      makeContext({
        config: { __apiBase: "https://feishu.test", appId: "cli_1" },
        secrets: { appSecret: "sec_1" },
        fetch: async (input) => {
          if (input.includes("/tenant_access_token/internal")) {
            return jsonResponse({
              code: 0,
              tenant_access_token: "tok",
              expire: 7200,
            });
          }
          return jsonResponse({ code: 45015, msg: "window_expired" }, 200);
        },
      }),
    );
    await expectWindowExpired(ok2xxAdapter.send(makeReply(inbound)));

    // Generic error
    const genericAdapter = new FeishuAdapter(
      makeContext({
        config: { __apiBase: "https://feishu.test", appId: "cli_1" },
        secrets: { appSecret: "sec_1" },
        fetch: async (input) => {
          if (input.includes("/tenant_access_token/internal")) {
            return jsonResponse({
              code: 0,
              tenant_access_token: "tok",
              expire: 7200,
            });
          }
          return jsonResponse({ code: 99991663, msg: "rate limit" }, 500);
        },
      }),
    );
    await expectPlainError(genericAdapter.send(makeReply(inbound)));
  });

  test("OneBotAdapter throws ImWindowExpiredError on window-expiry WS action failure and plain Error otherwise", async () => {
    const inbound = makeInbound({ chatType: "private", chatId: "123456" });

    let nextActionReply: Record<string, unknown> = {
      status: "failed",
      retcode: 45015,
      wording: "cannot send messages to this user",
    };

    const fake = createFakeWs((raw, ws) => {
      const frame = JSON.parse(raw) as { action?: string; echo?: string };
      if (frame.action === "get_login_info") {
        ws.onmessage?.({
          data: JSON.stringify({
            status: "ok",
            retcode: 0,
            echo: frame.echo,
            data: { user_id: 999, nickname: "Bot" },
          }),
        });
        return;
      }
      ws.onmessage?.({
        data: JSON.stringify({ ...nextActionReply, echo: frame.echo }),
      });
    });

    const adapter = new OneBotAdapter(
      makeContext({
        config: { mode: "reverse" },
      }),
    );
    await adapter.start();
    expect(adapter.attach(fake.ws)).toBe(true);

    try {
      const err = await expectWindowExpired(adapter.send(makeReply(inbound)));
      expect(err.platform).toBe("onebot");

      nextActionReply = {
        status: "failed",
        retcode: 100,
        wording: "network timeout",
      };
      await expectPlainError(adapter.send(makeReply(inbound)));
    } finally {
      await adapter.stop();
    }
  });

  test("QqOfficialAdapter throws ImWindowExpiredError without URL-strip retry and plain Error otherwise", async () => {
    const inbound = makeInbound({
      chatId: "openid-1",
      reply: { kind: "c2c", msgId: "qq-msg-1" },
    });

    let postCalls = 0;
    const expiredAdapter = new QqOfficialAdapter(
      makeContext({
        config: {
          __apiBase: "https://qq.test",
          __tokenUrl: "https://qq.test/token",
          appId: "app-1",
        },
        secrets: { appSecret: "sec-1" },
        fetch: async (input) => {
          if (input.endsWith("/token")) {
            return jsonResponse({ access_token: "qq-tok", expires_in: 7200 });
          }
          postCalls++;
          return jsonResponse({ code: 304023, message: "msg_id expired" }, 400);
        },
      }),
    );

    const err = await expectWindowExpired(
      expiredAdapter.send(
        makeReply(inbound, ["check https://example.com for details"]),
      ),
    );
    expect(err.platform).toBe("qq_official");
    // Must not retry with URL stripped on ImWindowExpiredError
    expect(postCalls).toBe(1);

    const genericAdapter = new QqOfficialAdapter(
      makeContext({
        config: {
          __apiBase: "https://qq.test",
          __tokenUrl: "https://qq.test/token",
          appId: "app-1",
        },
        secrets: { appSecret: "sec-1" },
        fetch: async (input) => {
          if (input.endsWith("/token")) {
            return jsonResponse({ access_token: "qq-tok", expires_in: 7200 });
          }
          return jsonResponse({ code: 11281, message: "internal error" }, 500);
        },
      }),
    );
    await expectPlainError(genericAdapter.send(makeReply(inbound)));
  });

  test("TelegramAdapter throws ImWindowExpiredError on 403 blocked/deactivated and preserves plain Error on 409 conflict and transient faults", async () => {
    const inbound = makeInbound({ chatId: "998877", reply: { messageId: 10 } });

    const runWithResponse = async (
      sendResponse: () => Response,
      fn: (adapter: TelegramAdapter) => Promise<void>,
    ) => {
      const adapter = new TelegramAdapter(
        makeContext({
          config: { apiBase: "https://tg.test" },
          secrets: { token: "123:abc" },
          fetch: async (input, init) => {
            if (input.endsWith("/getMe")) {
              return jsonResponse({
                ok: true,
                result: { id: 1, username: "testbot" },
              });
            }
            if (input.endsWith("/getUpdates")) {
              return await new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener("abort", () => {
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                });
              });
            }
            return sendResponse();
          },
        }),
      );
      await adapter.start();
      try {
        await fn(adapter);
      } finally {
        await adapter.stop();
      }
    };

    await runWithResponse(
      () =>
        jsonResponse(
          {
            ok: false,
            error_code: 403,
            description: "Forbidden: bot was blocked by the user",
          },
          403,
        ),
      async (adapter) => {
        const err = await expectWindowExpired(adapter.send(makeReply(inbound)));
        expect(err.platform).toBe("telegram");
      },
    );

    // 409 conflict must NEVER be classified as ImWindowExpiredError
    await runWithResponse(
      () =>
        jsonResponse(
          {
            ok: false,
            error_code: 409,
            description: "Conflict: terminated by other getUpdates request",
          },
          409,
        ),
      async (adapter) => {
        const conflictErr = await expectPlainError(
          adapter.send(makeReply(inbound)),
        );
        expect(conflictErr.message).toContain("另一个程序");
      },
    );

    // Generic 502 error
    await runWithResponse(
      () =>
        jsonResponse(
          { ok: false, error_code: 502, description: "Bad Gateway" },
          502,
        ),
      async (adapter) => {
        await expectPlainError(adapter.send(makeReply(inbound)));
      },
    );
  });

  test("WecomBotAdapter throws ImWindowExpiredError on window-expiry WS ack and plain Error otherwise", async () => {
    const inbound = makeInbound({
      chatId: "wecom-chat-1",
      reply: { chatid: "wecom-chat-1" },
    });

    let nextSendAck: Record<string, unknown> = {
      errcode: 45015,
      errmsg: "response time out of limit",
    };

    const fake = createFakeWs((raw, ws) => {
      const frame = JSON.parse(raw) as {
        cmd?: string;
        headers?: { req_id?: string };
      };
      const reqId = frame.headers?.req_id;
      if (frame.cmd === "aibot_subscribe") {
        ws.onmessage?.({
          data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }),
        });
        return;
      }
      if (frame.cmd === "aibot_send_msg") {
        ws.onmessage?.({
          data: JSON.stringify({
            headers: { req_id: reqId },
            ...nextSendAck,
          }),
        });
      }
    });

    const adapter = new WecomBotAdapter(
      makeContext({
        config: { botId: "bot-12345678" },
        secrets: { secret: "sec-1" },
        ws: () => {
          queueMicrotask(() => fake.open());
          return fake.ws;
        },
      }),
    );

    const runPromise = adapter.start();
    await new Promise((r) => setTimeout(r, 15));

    try {
      const err = await expectWindowExpired(adapter.send(makeReply(inbound)));
      expect(err.platform).toBe("wecom_bot");

      nextSendAck = { errcode: 50001, errmsg: "temporary server error" };
      await expectPlainError(adapter.send(makeReply(inbound)));
    } finally {
      await adapter.stop();
      await runPromise.catch(() => {});
    }
  });

  test("WeixinAdapter throws ImWindowExpiredError on non-2xx and 2xx window-expiry responses while preserving SESSION_EXPIRED (-14) as plain Error", async () => {
    const inbound = makeInbound({
      chatId: "wx-user-1",
      reply: { contextToken: "ctx-tok-1" },
    });

    const runWithResponse = async (
      sendResponse: () => Response,
      fn: (adapter: WeixinAdapter) => Promise<void>,
    ) => {
      const adapter = new WeixinAdapter(
        makeContext({
          config: { baseUrl: "https://wx.test" },
          secrets: { token: "wx-tok" },
          fetch: async (input, init) => {
            if (input.includes("/getupdates")) {
              return await new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener("abort", () => {
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                });
              });
            }
            return sendResponse();
          },
        }),
      );
      await adapter.start();
      try {
        await fn(adapter);
      } finally {
        await adapter.stop();
      }
    };

    // Non-2xx HTTP response with window expired error
    await runWithResponse(
      () =>
        jsonResponse({ errcode: 45015, errmsg: "context_token expired" }, 400),
      async (adapter) => {
        const err1 = await expectWindowExpired(
          adapter.send(makeReply(inbound)),
        );
        expect(err1.platform).toBe("weixin");
      },
    );

    // 2xx HTTP response with JSON errcode 45047
    await runWithResponse(
      () =>
        jsonResponse({ errcode: 45047, errmsg: "out of response count limit" }),
      async (adapter) => {
        await expectWindowExpired(adapter.send(makeReply(inbound)));
      },
    );

    // SESSION_EXPIRED = -14 must NOT be masked as ImWindowExpiredError
    await runWithResponse(
      () => jsonResponse({ errcode: -14, errmsg: "session expired" }),
      async (adapter) => {
        const authErr = await expectPlainError(
          adapter.send(makeReply(inbound)),
        );
        expect(authErr.message).toContain("扫码授权");
      },
    );

    // Generic 502 error
    await runWithResponse(
      () => jsonResponse({ errcode: 500, errmsg: "upstream failure" }, 502),
      async (adapter) => {
        await expectPlainError(adapter.send(makeReply(inbound)));
      },
    );
  });

  test("DiscordAdapter throws ImWindowExpiredError on code 50007 and plain Error on generic failures", async () => {
    const inbound = makeInbound({
      chatId: "dc-ch-1",
      reply: { channelId: "dc-ch-1" },
    });

    const expiredAdapter = new DiscordAdapter(
      makeContext({
        config: { __apiBase: "https://discord.test" },
        secrets: { botToken: "dc-tok" },
        fetch: async () =>
          jsonResponse(
            { code: 50007, message: "Cannot send messages to this user" },
            403,
          ),
      }),
    );
    const err = await expectWindowExpired(
      expiredAdapter.send(makeReply(inbound)),
    );
    expect(err.platform).toBe("discord");

    const genericAdapter = new DiscordAdapter(
      makeContext({
        config: { __apiBase: "https://discord.test" },
        secrets: { botToken: "dc-tok" },
        fetch: async () =>
          jsonResponse({ code: 0, message: "Internal Server Error" }, 500),
      }),
    );
    await expectPlainError(genericAdapter.send(makeReply(inbound)));
  });

  test("SlackAdapter throws ImWindowExpiredError on terminal channel/DM errors and plain Error otherwise", async () => {
    const inbound = makeInbound({
      chatId: "C123",
      reply: { channel: "C123", ts: "1700000.1" },
    });

    const expiredAdapter = new SlackAdapter(
      makeContext({
        config: { __apiBase: "https://slack.test/api" },
        secrets: { botToken: "xoxb-test", appToken: "xapp-test" },
        fetch: async () =>
          jsonResponse({ ok: false, error: "channel_is_archived" }),
      }),
    );
    const err = await expectWindowExpired(
      expiredAdapter.send(makeReply(inbound)),
    );
    expect(err.platform).toBe("slack");

    const genericAdapter = new SlackAdapter(
      makeContext({
        config: { __apiBase: "https://slack.test/api" },
        secrets: { botToken: "xoxb-test", appToken: "xapp-test" },
        fetch: async () =>
          jsonResponse({ ok: false, error: "rate_limited" }, 429),
      }),
    );
    await expectPlainError(genericAdapter.send(makeReply(inbound)));
  });
});

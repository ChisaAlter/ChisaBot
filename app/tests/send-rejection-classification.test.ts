import { afterEach, describe, expect, test } from "bun:test";
import {
  ConversationSession,
  resetStreamingActiveForTest,
} from "../src/lib/chat/session-client";
import {
  isConnectionDrop,
  readSendRejection,
  SendDeliveryUnknownError,
  SendRejectedError,
} from "../src/lib/conversations/connection-drop";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  resetStreamingActiveForTest();
});

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("send admission rejection classification", () => {
  test("a 503 with the server's JSON error is a definitive rejection, not a connection drop", async () => {
    const response = jsonResponse(503, {
      error: "服务正在更新，请稍后重试。已接收的消息会保留。",
    });
    const rejection = await readSendRejection(response);
    expect(rejection).toBeInstanceOf(SendRejectedError);
    expect(rejection?.message).toBe(
      "消息没有被接收：服务正在更新，请稍后重试。已接收的消息会保留。",
    );
    expect(rejection?.status).toBe(503);
    expect(rejection?.retryable).toBe(true);
  });

  test("the server's own sentence is carried verbatim (quiesce wording)", async () => {
    const response = jsonResponse(503, {
      error: "服务正在静默排空准备升级，暂不接收新回合，请稍后重试。",
    });
    const rejection = await readSendRejection(response);
    expect(rejection?.message).toBe(
      "消息没有被接收：服务正在静默排空准备升级，暂不接收新回合，请稍后重试。",
    );
  });

  test("a structured server error code is preserved for support detail", async () => {
    const response = jsonResponse(503, {
      error: "这个账号的执行环境正在准备，请稍后重试。",
      code: "core_dsh_unavailable",
    });
    const rejection = await readSendRejection(response);
    expect(rejection?.serverCode).toBe("core_dsh_unavailable");
  });

  test("a 429 concurrency refusal is a rejection and is retryable", async () => {
    const response = jsonResponse(429, {
      error: "并发回合数已达上限，请等待当前回答完成。",
      code: "turn_concurrency_limit",
    });
    const rejection = await readSendRejection(response);
    expect(rejection).toBeInstanceOf(SendRejectedError);
    expect(rejection?.retryable).toBe(true);
  });

  test("a 400/409 refusal is a rejection but not retryable", async () => {
    const response = jsonResponse(409, { error: "这轮已被编辑，不能继续。" });
    const rejection = await readSendRejection(response);
    expect(rejection).toBeInstanceOf(SendRejectedError);
    expect(rejection?.retryable).toBe(false);
    expect(rejection?.status).toBe(409);
  });

  test("an edge-served HTML error page is NOT a rejection: delivery stays unknown", async () => {
    const response = new Response(
      "<!doctype html><html><body>Updating…</body></html>",
      { status: 503, headers: { "content-type": "text/html" } },
    );
    const rejection = await readSendRejection(response);
    expect(rejection).toBeNull();
  });

  test("an empty or malformed JSON error body is NOT a rejection", async () => {
    const noErrorField = await readSendRejection(jsonResponse(503, {}));
    expect(noErrorField).toBeNull();
    const blankError = await readSendRejection(jsonResponse(503, { error: "  " }));
    expect(blankError).toBeNull();
    const notJson = await readSendRejection(
      new Response("not json at all", {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(notJson).toBeNull();
  });

  test("a SendRejectedError is never classified as a connection drop", () => {
    const rejection = new SendRejectedError("服务正在更新，请稍后重试。", {
      status: 503,
      retryable: true,
    });
    expect(isConnectionDrop(rejection)).toBe(false);
  });

  test("a bare HTTP 5xx transport error still classifies as a connection drop", () => {
    expect(isConnectionDrop(new Error("HTTP 503"))).toBe(true);
    expect(isConnectionDrop(new Error("HTTP 502"))).toBe(true);
  });

  test("delivery-unknown stays distinct from rejection", () => {
    const unknown = new SendDeliveryUnknownError();
    expect(unknown).toBeInstanceOf(SendDeliveryUnknownError);
    expect(unknown).not.toBeInstanceOf(SendRejectedError);
    expect(unknown.message).toContain("尚未确认");
  });
});

describe("ConversationSession admission refusal end-to-end", () => {
  test("a 503 JSON refusal throws SendRejectedError and never polls GET /commands/<id>", async () => {
    const threadId = "thread-quiesce-refusal";
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      calls.push(url);
      return new Response(
        JSON.stringify({
          error: "服务正在静默排空准备升级，暂不接收新回合，请稍后重试。",
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const session = new ConversationSession("bot-x", threadId, "bot-x");
    session.setMessages([{ id: "cmd-q1", role: "user", content: "hi" } as never]);
    let caught: unknown;
    try {
      await session.runAgent({ runId: "run-q1" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SendRejectedError);
    expect((caught as SendRejectedError).message).toBe(
      "消息没有被接收：服务正在静默排空准备升级，暂不接收新回合，请稍后重试。",
    );
    expect((caught as SendRejectedError).retryable).toBe(true);
    // Exactly one request: the admission POST. No receipt lookup for a command the server refused.
    expect(calls).toEqual([
      `/api/conversations/${encodeURIComponent(threadId)}/commands`,
    ]);
  });

  test("a 503 HTML edge page is NOT a rejection: delivery stays unknown via the receipt lookup", async () => {
    const threadId = "thread-edge-refusal";
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      calls.push(url);
      if (url.endsWith("/commands")) {
        return new Response("<html><body>Updating…</body></html>", {
          status: 503,
          headers: { "content-type": "text/html" },
        });
      }
      // Receipt lookup: nothing was admitted.
      return new Response(JSON.stringify({ error: "Command not found." }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const session = new ConversationSession("bot-x", threadId, "bot-x");
    session.setMessages([{ id: "cmd-e1", role: "user", content: "hi" } as never]);
    let caught: unknown;
    try {
      await session.runAgent({ runId: "run-e1" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SendDeliveryUnknownError);
    expect(caught).not.toBeInstanceOf(SendRejectedError);
    expect(calls.some((url) => url.includes("/commands/cmd-e1"))).toBe(true);
  });

  test("a 429 JSON concurrency refusal throws SendRejectedError without a receipt lookup", async () => {
    const threadId = "thread-concurrency-refusal";
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      calls.push(url);
      return new Response(
        JSON.stringify({
          error: "并发回合数已达上限，请等待当前回答完成。",
          code: "turn_concurrency_limit",
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const session = new ConversationSession("bot-x", threadId, "bot-x");
    session.setMessages([{ id: "cmd-c1", role: "user", content: "hi" } as never]);
    let caught: unknown;
    try {
      await session.runAgent({ runId: "run-c1" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SendRejectedError);
    expect((caught as SendRejectedError).serverCode).toBe(
      "turn_concurrency_limit",
    );
    expect(calls).toHaveLength(1);
  });
});

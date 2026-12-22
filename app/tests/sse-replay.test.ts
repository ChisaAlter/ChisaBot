import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
import {
  ConversationSession,
  resetStreamingActiveForTest,
} from "../src/lib/chat/session-client";
import { parseSseBlock, SseEventDeduper } from "../src/lib/chat/sse-stream";
import { isConnectionDrop } from "../src/lib/conversations/connection-drop";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  resetStreamingActiveForTest();
});

function sse(id: number, event: Record<string, unknown>): string {
  return `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
}

function sseResponse(
  chunks: readonly string[],
  headers: Record<string, string> = {},
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe("client SSE parser and dedupe", () => {
  test("parseSseBlock parses id, data, comments, and multi-line payloads", () => {
    expect(
      parseSseBlock(
        'id: 7\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"hi"}',
      ),
    ).toEqual({
      id: "7",
      data: '{"type":"TEXT_MESSAGE_CONTENT","delta":"hi"}',
    });
    expect(parseSseBlock(": keepalive")).toEqual({
      data: "",
      comment: true,
    });
    expect(parseSseBlock("data: line-1\ndata: line-2")).toEqual({
      data: "line-1\nline-2",
    });
    expect(parseSseBlock("id: 9\r\ndata: ok\r\n")).toEqual({
      id: "9",
      data: "ok",
    });
    expect(parseSseBlock("")).toBeNull();
  });

  test("SseEventDeduper applies each id at most once and keeps the highest cursor", () => {
    const deduper = new SseEventDeduper();
    expect(deduper.accept("1")).toBe(true);
    expect(deduper.accept("2")).toBe(true);
    expect(deduper.accept("2")).toBe(false);
    expect(deduper.accept("1")).toBe(false);
    expect(deduper.accept("3")).toBe(true);
    expect(deduper.lastEventId).toBe("3");
    expect(deduper.accept(undefined)).toBe(true);
    expect(deduper.lastEventId).toBe("3");

    const opaque = new SseEventDeduper();
    expect(opaque.accept("alpha")).toBe(true);
    expect(opaque.accept("alpha")).toBe(false);
    expect(opaque.accept("beta")).toBe(true);
    expect(opaque.lastEventId).toBe("beta");
  });
});

describe("ConversationSession SSE reconnect", () => {
  test("reconnects with Last-Event-ID and dedupes replayed events", async () => {
    const threadId = "thread-sse-reconnect";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = requestUrl(input);
      calls.push({ url, init });
      if (calls.length === 1) {
        return sseResponse(
          [
            sse(1, {
              type: "RUN_STARTED",
              threadId,
              runId: "run-1",
            }) +
              sse(2, {
                type: "CUSTOM",
                name: "chisabot.admission",
                value: { commandId: "cmd-1", runId: "run-1" },
              }) +
              sse(3, {
                type: "TEXT_MESSAGE_START",
                messageId: "m-1",
                role: "assistant",
              }),
            sse(4, {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: "m-1",
              delta: "Hello ",
            }),
          ],
          {
            "x-chisabot-command-id": "cmd-1",
            "x-chisabot-run-id": "run-1",
          },
        );
      }
      if (calls.length === 2) {
        return sseResponse([
          sse(4, {
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "m-1",
            delta: "Hello ",
          }) +
            sse(5, {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: "m-1",
              delta: "world",
            }),
          sse(6, {
            type: "TEXT_MESSAGE_END",
            messageId: "m-1",
          }) +
            sse(7, {
              type: "RUN_FINISHED",
              threadId,
              runId: "run-1",
            }),
        ]);
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;

    const session = new ConversationSession("bot-sse", threadId, "bot-sse");
    session.setMessages([
      { id: "cmd-1", role: "user", content: "hi" } as never,
    ]);
    const events: BaseEvent[] = [];
    await session.runAgent(
      { runId: "run-1" },
      {
        onEvent: ({ event }) => {
          events.push(event);
        },
      },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(
      `/api/conversations/${encodeURIComponent(threadId)}/commands`,
    );
    expect(calls[1]?.url).toBe(
      `/api/conversations/${encodeURIComponent(threadId)}/events?lastEventId=4`,
    );
    const reconnectHeaders = new Headers(calls[1]?.init?.headers);
    expect(reconnectHeaders.get("last-event-id")).toBe("4");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      commandId: "cmd-1",
    });

    const deltas = events
      .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
      .map((event) => (event as { delta?: string }).delta);
    expect(deltas).toEqual(["Hello ", "world"]);
    expect(
      events.filter((event) => event.type === "RUN_FINISHED"),
    ).toHaveLength(1);
    const assistant = session.messages.find(
      (message) => message.role === "assistant",
    );
    expect(assistant?.content).toBe("Hello world");
  });

  test("surfaces resync_required as a connection-drop error for snapshot recovery", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const threadId = "thread-sse-resync";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return sseResponse(
          [
            sse(1, {
              type: "RUN_STARTED",
              threadId,
              runId: "run-resync",
            }) +
              sse(2, {
                type: "CUSTOM",
                name: "chisabot.admission",
                value: { commandId: "cmd-resync", runId: "run-resync" },
              }),
          ],
          {
            "x-chisabot-command-id": "cmd-resync",
            "x-chisabot-run-id": "run-resync",
          },
        );
      }
      return sseResponse([
        `data: ${JSON.stringify({
          type: "CUSTOM",
          name: "chisabot.resync_required",
          value: { reason: "expired" },
        })}\n\n`,
      ]);
    }) as unknown as typeof fetch;

    const session = new ConversationSession("bot-sse", threadId, "bot-sse");
    session.setMessages([
      { id: "cmd-resync", role: "user", content: "hi" } as never,
    ]);
    let caught: unknown;
    try {
      await session.runAgent({ runId: "run-resync" });
    } catch (error) {
      caught = error;
    } finally {
      errorSpy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("premature close");
    expect((caught as Error).message).toContain("resync required");
    expect(isConnectionDrop(caught)).toBe(true);
  });
});

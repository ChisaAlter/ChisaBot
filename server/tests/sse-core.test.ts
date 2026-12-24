import { describe, expect, test } from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
import { Subject } from "rxjs";
import {
  createReplaySseResponse,
  createSseResponse,
  SseReplayHub,
  sseEvent,
  sseHeaders,
} from "../src/lib/sse";

const decoder = new TextDecoder();

async function readAll(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

describe("shared SSE helpers", () => {
  test("sseHeaders sets the unbuffered event-stream contract and allows overrides", () => {
    expect(sseHeaders()).toEqual({
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    });
    expect(sseHeaders({ "x-chisabot-long-action": "1" })).toMatchObject({
      "content-type": "text/event-stream",
      "x-chisabot-long-action": "1",
    });
  });

  test("sseEvent formats ids, event names and multiline data", () => {
    expect(sseEvent("hello")).toBe("data: hello\n\n");
    expect(sseEvent("a\nb", { id: 7, event: "step" })).toBe(
      "id: 7\nevent: step\ndata: a\ndata: b\n\n",
    );
  });

  test("createSseResponse writes frames, closes, and runs cleanup once", async () => {
    let closes = 0;
    let cancels = 0;
    const response = createSseResponse({
      heartbeatMs: 0,
      onClose: () => {
        closes += 1;
      },
      onCancel: () => {
        cancels += 1;
      },
      start(stream) {
        stream.send("one", { id: 1, event: "step" });
        stream.comment("note");
        stream.send("two");
        stream.close();
      },
    });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe(
      "no-cache, no-transform",
    );
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(await readAll(response)).toBe(
      "id: 1\nevent: step\ndata: one\n\n: note\n\ndata: two\n\n",
    );
    expect(closes).toBe(1);
    expect(cancels).toBe(0);
  });

  test("createSseResponse sends heartbeats and stops them when the client cancels", async () => {
    let cancels = 0;
    let closes = 0;
    const response = createSseResponse({
      heartbeatMs: 5,
      heartbeatText: ": ping\n\n",
      onCancel: () => {
        cancels += 1;
      },
      onClose: () => {
        closes += 1;
      },
      start() {
        /* keep the stream open until the client cancels */
      },
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("expected body");
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe(": ping\n\n");
    await reader.cancel("done");
    expect(cancels).toBe(1);
    expect(closes).toBe(1);
    await Bun.sleep(20);
    expect(cancels).toBe(1);
  });

  test("createSseResponse closes and cancels when the request signal aborts", async () => {
    const abort = new AbortController();
    let cancelReason: unknown;
    let closes = 0;
    const response = createSseResponse({
      signal: abort.signal,
      heartbeatMs: 0,
      onCancel: (reason) => {
        cancelReason = reason;
      },
      onClose: () => {
        closes += 1;
      },
      start(stream) {
        stream.send("ready");
      },
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("expected body");
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("data: ready\n\n");
    abort.abort("gone");
    const next = await reader.read();
    expect(next.done).toBe(true);
    expect(cancelReason).toBe("gone");
    expect(closes).toBe(1);
  });

  test("createReplaySseResponse replays events after Last-Event-ID", async () => {
    const source = new Subject<BaseEvent>();
    const hub = new SseReplayHub({
      key: "test",
      ownerId: "owner",
      threadId: "thread",
      source,
      retainAfterLastSubscriber: false,
    });
    source.next({ type: "TEXT_MESSAGE_START", messageId: "m1" } as BaseEvent);
    source.next({
      type: "TEXT_MESSAGE_CONTENT",
      messageId: "m1",
      delta: "hi",
    } as BaseEvent);
    const response = createReplaySseResponse({ hub, lastEventId: 1 });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("expected body");
    const { value } = await reader.read();
    const text = decoder.decode(value);
    expect(text).toContain("id: 2");
    expect(text).toContain("TEXT_MESSAGE_CONTENT");
    await reader.cancel();
    hub.dispose("evicted");
  });
});

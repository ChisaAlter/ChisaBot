import { describe, expect, test } from "bun:test";
import { createCompanionApi } from "../src/background/companion-api";
import { initializeBackgroundRuntime } from "../src/background/index";
import { AUTH_KEY } from "../src/background/storage";
import type { ChromeApi, ChromePort, ChromeTab } from "../src/types/chrome";
import type {
  CompanionAuthRecord,
  PanelPushMessage,
} from "../src/types/protocol";
import { type FetchHandler, fetchStub } from "./fetch-stub";

const AUTH: CompanionAuthRecord = {
  serverUrl: "https://chisabot.example.com",
  deviceToken: "cbd_test_token",
  deviceId: "dev-1",
  deviceName: "Chrome Dev",
  enrolledAt: "2026-01-01T00:00:00Z",
};

function createSseResponse(
  chunks: string[],
  options: { holdOpen?: boolean; headers?: Record<string, string> } = {},
) {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (!options.holdOpen) {
        controller.close();
      }
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      ...(options.headers ?? {}),
    },
  });
  return {
    response,
    push(chunk: string) {
      controllerRef?.enqueue(encoder.encode(chunk));
    },
    close() {
      try {
        controllerRef?.close();
      } catch {
        // already closed
      }
    },
    error(err: Error) {
      try {
        controllerRef?.error(err);
      } catch {
        // already closed
      }
    },
  };
}

function createMockEvent<T extends (...args: never[]) => void>() {
  const listeners = new Set<T>();
  return {
    addListener(cb: T) {
      listeners.add(cb);
    },
    removeListener(cb: T) {
      listeners.delete(cb);
    },
    hasListener(cb: T) {
      return listeners.has(cb);
    },
    emit(...args: Parameters<T>) {
      for (const cb of [...listeners]) {
        Reflect.apply(cb, undefined, args);
      }
    },
  };
}

function createBackgroundTestHarness(fetchImpl: FetchHandler) {
  const storageMap = new Map<string, unknown>([[AUTH_KEY, AUTH]]);
  const activeTab: ChromeTab = {
    id: 1,
    windowId: 1,
    index: 0,
    groupId: -1,
    url: "https://example.com",
    title: "Example",
    active: true,
  };
  const onConnect = createMockEvent<(port: ChromePort) => void>();
  const onMessage =
    createMockEvent<
      (
        msg: unknown,
        sender: { tab?: ChromeTab },
        sendResponse: (res?: unknown) => void,
      ) => boolean | undefined
    >();
  const onInstalled = createMockEvent<(details: { reason: string }) => void>();
  const onActionClicked = createMockEvent<(tab: ChromeTab) => void>();
  const onDetach = createMockEvent<(source: { tabId?: number }) => void>();
  const onTabRemoved = createMockEvent<(tabId: number) => void>();
  const onTabUpdated = createMockEvent<(tabId: number) => void>();
  const onTabActivated = createMockEvent<(info: { tabId: number }) => void>();

  const chromeApi = {
    runtime: {
      id: "chisabot-test-ext",
      getManifest: () => ({ version: "0.1.220" }),
      onInstalled,
      onConnect,
      onMessage,
      sendMessage: async () => ({ ok: true }),
    },
    storage: {
      local: {
        async get(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (storageMap.has(k)) out[k] = storageMap.get(k);
          }
          return out;
        },
        async set(items: Record<string, unknown>) {
          for (const [k, v] of Object.entries(items)) {
            storageMap.set(k, v);
          }
        },
        async remove(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) storageMap.delete(k);
        },
      },
    },
    action: { onClicked: onActionClicked },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    tabs: {
      query: async () => [activeTab],
      get: async () => activeTab,
      create: async () => activeTab,
      update: async () => activeTab,
      sendMessage: async () => ({}),
      captureVisibleTab: async () => "data:image/jpeg;base64,AA==",
      onRemoved: onTabRemoved,
      onUpdated: onTabUpdated,
      onActivated: onTabActivated,
      onCreated: createMockEvent<() => void>(),
    },
    tabGroups: {
      update: async () => ({ id: 1 }),
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onDetach,
    },
    scripting: {
      executeScript: async () => [],
    },
    webNavigation: {
      onCommitted: createMockEvent<() => void>(),
      onCreatedNavigationTarget: createMockEvent<() => void>(),
    },
  } as unknown as ChromeApi;

  class DummyWebSocket {
    static OPEN = 1;
    readyState = 3;
    addEventListener() {}
    close() {}
    send() {}
  }

  const runtime = initializeBackgroundRuntime({
    chromeApi,
    fetchImpl: fetchStub(fetchImpl),
    createWebSocket: () =>
      new DummyWebSocket() as unknown as globalThis.WebSocket,
  });

  const pushedMessages: PanelPushMessage[] = [];
  const disconnectEvent = createMockEvent<() => void>();
  const port: ChromePort = {
    name: "sidepanel",
    postMessage(msg: unknown) {
      pushedMessages.push(msg as PanelPushMessage);
    },
    disconnect() {
      disconnectEvent.emit();
    },
    onMessage: createMockEvent<(msg: unknown) => void>(),
    onDisconnect: disconnectEvent,
  };
  onConnect.emit(port);

  async function sendRpc<T = { ok: boolean; error?: string }>(
    msg: unknown,
  ): Promise<T> {
    await runtime.readyPromise;
    return await new Promise<T>((resolve) => {
      onMessage.emit(msg, {}, (res) => resolve(res as T));
    });
  }

  return { sendRpc, pushedMessages, runtime };
}

describe("companion-api two-phase send acceptance", () => {
  test("openMessageStream and sendMessageStream throw explicit errors on /send 401, 503, and network errors", async () => {
    const api401 = createCompanionApi({
      fetchImpl: fetchStub(
        async () => new Response("Unauthorized", { status: 401 }),
      ),
    });
    await expect(
      api401.openMessageStream(AUTH, {
        botId: "bot-1",
        text: "hi",
        attached: false,
        attachedTab: null,
      }),
    ).rejects.toThrow("设备令牌已失效或已被撤销");

    const api503 = createCompanionApi({
      fetchImpl: fetchStub(
        async () =>
          new Response(JSON.stringify({ error: "服务暂时不可用（503）" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    });
    await expect(
      api503.openMessageStream(AUTH, {
        botId: "bot-1",
        text: "hi",
        attached: false,
        attachedTab: null,
      }),
    ).rejects.toThrow("服务暂时不可用（503）");

    const apiOffline = createCompanionApi({
      fetchImpl: fetchStub(async () => {
        throw new TypeError("Failed to fetch");
      }),
    });
    await expect(
      apiOffline.sendMessageStream(
        AUTH,
        {
          botId: "bot-1",
          text: "hi",
          attached: false,
          attachedTab: null,
        },
        () => {},
      ),
    ).rejects.toThrow("Failed to fetch");
  });

  test("sendMessageStream throws an explicit error when /events returns a non-OK HTTP status", async () => {
    const api = createCompanionApi({
      fetchImpl: fetchStub(async (input) => {
        const url = String(input);
        if (url.endsWith("/companion/send")) {
          return new Response(
            JSON.stringify({ threadId: "t-1", commandId: "cmd-1" }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ error: "事件流通道建立失败" }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }),
    });

    await expect(
      api.sendMessageStream(
        AUTH,
        {
          botId: "bot-1",
          text: "hello",
          attached: false,
          attachedTab: null,
        },
        () => {},
      ),
    ).rejects.toThrow("事件流通道建立失败");
  });

  test("openMessageStream resolves HTTP acceptance before SSE stream finishes consuming", async () => {
    const sse = createSseResponse(
      [
        `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", delta: "A" })}\n\n`,
      ],
      { holdOpen: true },
    );
    const api = createCompanionApi({
      fetchImpl: fetchStub(async () => sse.response),
    });

    const accepted = await api.openMessageStream(AUTH, {
      botId: "bot-1",
      threadId: "t-1",
      text: "hello",
      attached: false,
      attachedTab: null,
    });

    const received: Array<Record<string, unknown>> = [];
    const consumePromise = accepted.consume((ev) => received.push(ev));
    sse.push(`data: ${JSON.stringify({ type: "RUN_FINISHED" })}\n\n`);
    sse.close();
    await consumePromise;

    expect(received.map((e) => e.type)).toEqual([
      "TEXT_MESSAGE_CONTENT",
      "RUN_FINISHED",
    ]);
  });
});

describe("background PANEL_SEND_MESSAGE two-phase acceptance and terminal stream guard", () => {
  test("returns { ok: false, error } on /send 503 and /events 500 without broadcasting RUN_ERROR", async () => {
    const harness503 = createBackgroundTestHarness(async () => {
      return new Response("", { status: 503 });
    });

    const res503 = await harness503.sendRpc({
      type: "PANEL_SEND_MESSAGE",
      botId: "bot-1",
      text: "测试消息",
    });
    expect(res503.ok).toBe(false);
    expect(res503.error).toContain("503");
    expect(
      harness503.pushedMessages.filter((m) => m.type === "CHAT_STREAM_EVENT"),
    ).toHaveLength(0);

    const harnessEventsErr = createBackgroundTestHarness(async (input) => {
      if (String(input).endsWith("/companion/send")) {
        return new Response(JSON.stringify({ threadId: "t-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("", { status: 500 });
    });

    const resEventsErr = await harnessEventsErr.sendRpc({
      type: "PANEL_SEND_MESSAGE",
      botId: "bot-1",
      text: "测试消息",
    });
    expect(resEventsErr.ok).toBe(false);
    expect(resEventsErr.error).toContain("500");
    expect(
      harnessEventsErr.pushedMessages.filter(
        (m) => m.type === "CHAT_STREAM_EVENT",
      ),
    ).toHaveLength(0);
  });

  test("an acknowledged JSON send survives an unavailable events endpoint without inviting a resend", async () => {
    const harness = createBackgroundTestHarness(async (input) =>
      String(input).endsWith("/companion/send")
        ? Response.json({accepted:true, threadId:"t-1", runId:"r1", commandId:"c1"}, { status:202 })
        : new Response("", { status:503 })
    );
    const response = await harness.sendRpc({ type:"PANEL_SEND_MESSAGE", botId:"bot-1",channelId:"t-1",text:"仅发送一次" });
    expect(response.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.pushedMessages).toContainEqual(expect.objectContaining({
      type:"CHAT_STREAM_EVENT",channelId:"t-1",runId:"r1",
      event:expect.objectContaining({type:"RUN_ERROR",interrupted:true}),
    }));
  });

  test("returns { ok: true } immediately after acceptance while stream stays open, and broadcasts fallback RUN_ERROR on EOF without terminal event", async () => {
    const sse = createSseResponse(
      [
        `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "部分内容" })}\n\n`,
      ],
      { holdOpen: true },
    );

    const harness = createBackgroundTestHarness(async () => sse.response);

    // Must resolve before sse.close() is called
    const res = await harness.sendRpc({
      type: "PANEL_SEND_MESSAGE",
      botId: "bot-1",
      channelId: "t-1",
      text: "开始任务",
    });
    expect(res.ok).toBe(true);

    // Close stream without RUN_FINISHED or RUN_ERROR
    sse.close();
    await new Promise((r) => setTimeout(r, 20));

    const streamEvents = harness.pushedMessages
      .filter((m) => m.type === "CHAT_STREAM_EVENT")
      .map((m) => m.event);
    expect(streamEvents.some((e) => e.type === "TEXT_MESSAGE_CONTENT")).toBe(
      true,
    );
    expect(streamEvents.some((e) => e.type === "RUN_ERROR")).toBe(true);
  });

  test("does NOT broadcast fallback RUN_ERROR when stream emits RUN_FINISHED normally", async () => {
    const sse = createSseResponse([
      `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "完成" })}\n\n`,
      `data: ${JSON.stringify({ type: "RUN_FINISHED" })}\n\n`,
    ]);

    const harness = createBackgroundTestHarness(async () => sse.response);
    const res = await harness.sendRpc({
      type: "PANEL_SEND_MESSAGE",
      botId: "bot-1",
      channelId: "t-1",
      text: "你好",
    });
    expect(res.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 20));
    const streamEvents = harness.pushedMessages
      .filter((m) => m.type === "CHAT_STREAM_EVENT")
      .map((m) => m.event);
    expect(streamEvents.filter((e) => e.type === "RUN_FINISHED")).toHaveLength(
      1,
    );
    expect(streamEvents.filter((e) => e.type === "RUN_ERROR")).toHaveLength(0);
  });

  test("different threads keep independent streams and late stops never select a newer stream", async () => {
    const a = createSseResponse([], { holdOpen: true, headers: { "x-chisabot-run-id": "run-a" } });
    const b = createSseResponse([], { holdOpen: true, headers: { "x-chisabot-run-id": "run-b" } });
    const stops: unknown[] = [];
    const harness = createBackgroundTestHarness(async (url, init) => {
      const input = JSON.parse(String(init?.body));
      if (String(url).endsWith("/companion/stop")) {
        stops.push(input);
        return Response.json({ ok: true, stopped: true });
      }
      return input.threadId === "one" ? a.response : b.response;
    });
    const send = (channelId: string) => harness.sendRpc({
      type: "PANEL_SEND_MESSAGE", channelId, botId: "assistant", text: channelId, streamId: channelId,
    });
    expect((await send("one")).ok).toBe(true);
    expect((await send("two")).ok).toBe(true);
    await harness.sendRpc({ type: "PANEL_STOP_RUN", channelId: "one", botId: "assistant", streamId: "older" });
    expect(stops).toHaveLength(0);
    await harness.sendRpc({ type: "PANEL_STOP_RUN", channelId: "one", botId: "assistant", streamId: "one" });
    expect(stops).toEqual([{ threadId: "one", runId: "run-a", detach: false }]);
    b.push('data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"b","delta":"still here"}\n\n');
    b.push('data: {"type":"RUN_FINISHED"}\n\n');
    b.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.pushedMessages).toContainEqual({
      type: "CHAT_STREAM_EVENT", channelId: "two", streamId: "two", runId: "run-b",
      event: { type: "TEXT_MESSAGE_CONTENT", messageId: "b", delta: "still here" },
    });
  });

  test("PANEL_STOP_RUN abort does NOT produce a false RUN_ERROR bubble", async () => {
    const sse = createSseResponse(
      [
        `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "处理中" })}\n\n`,
      ],
      { holdOpen: true },
    );

    const harness = createBackgroundTestHarness(async (input) => {
      if (String(input).endsWith("/companion/stop")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return sse.response;
    });

    const res = await harness.sendRpc({
      type: "PANEL_SEND_MESSAGE",
      botId: "bot-1",
      channelId: "t-1",
      text: "长任务",
    });
    expect(res.ok).toBe(true);

    const stopRes = await harness.sendRpc({
      type: "PANEL_STOP_RUN",
      botId: "bot-1",
      channelId: "t-1",
    });
    expect(stopRes.ok).toBe(true);

    sse.close();
    await new Promise((r) => setTimeout(r, 20));

    const errorEvents = harness.pushedMessages
      .filter((m) => m.type === "CHAT_STREAM_EVENT")
      .map((m) => m.event)
      .filter((e) => e.type === "RUN_ERROR");
    expect(errorEvents).toHaveLength(0);
  });
});

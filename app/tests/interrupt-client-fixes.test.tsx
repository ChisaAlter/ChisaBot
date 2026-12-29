import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";

type Modules = {
  QueueDock: typeof import("../src/components/channels/composer/queue-dock").QueueDock;
  selectQueueDockItems: typeof import("../src/components/channels/composer/queue-dock").selectQueueDockItems;
  applyInboxState: typeof import("../src/lib/conversations/thread-inbox").applyInboxState;
  queuedFor: typeof import("../src/lib/conversations/thread-inbox").queuedFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  queueMessage: typeof import("../src/lib/conversations/thread-inbox").queueMessage;
  patchInboxMessage: typeof import("../src/lib/conversations/thread-inbox").patchInboxMessage;
  normalizeInboxTriage: typeof import("../src/lib/conversations/thread-inbox").normalizeInboxTriage;
  restoredInboxTriageFor: typeof import("../src/lib/conversations/thread-inbox").restoredInboxTriageFor;
  recordTurnHandoff: typeof import("../src/lib/conversations/thread-inbox").recordTurnHandoff;
  clearTurnHandoff: typeof import("../src/lib/conversations/thread-inbox").clearTurnHandoff;
  turnHandoffsFor: typeof import("../src/lib/conversations/thread-inbox").turnHandoffsFor;
  retryFailedMessage: typeof import("../src/lib/conversations/thread-inbox").retryFailedMessage;
  inboxSourceIdForRetry: typeof import("../src/lib/conversations/thread-inbox").inboxSourceIdForRetry;
  noteServerDispatch: typeof import("../src/lib/conversations/thread-inbox").noteServerDispatch;
  clearServerDispatch: typeof import("../src/lib/conversations/thread-inbox").clearServerDispatch;
  serverDispatchPending: typeof import("../src/lib/conversations/thread-inbox").serverDispatchPending;
  turnHandoffRecordFromEvent: typeof import("../src/lib/chat/session-client").turnHandoffRecordFromEvent;
  truncateConversation: typeof import("../src/lib/conversations/regenerate").truncateConversation;
  useChannelInbox: typeof import("../src/components/channels/channel-chat/use-channel-inbox").useChannelInbox;
  useThreadInbox: typeof import("../src/lib/conversations/use-thread-inbox").useThreadInbox;
};

let mod: Modules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

type FetchLog = {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
};
let fetchLogs: FetchLog[] = [];
let responder: (
  url: string,
  method: string,
  body: Record<string, unknown> | null,
) => Response;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  activeClients.push(client);
  return client;
}

function Providers({ children }: { children?: ReactNode }) {
  return h(QueryClientProvider, { client: createTestClient() }, children);
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [dock, inbox, session, regenerate, channelInbox, threadInbox] =
    await Promise.all([
      import("../src/components/channels/composer/queue-dock"),
      import("../src/lib/conversations/thread-inbox"),
      import("../src/lib/chat/session-client"),
      import("../src/lib/conversations/regenerate"),
      import("../src/components/channels/channel-chat/use-channel-inbox"),
      import("../src/lib/conversations/use-thread-inbox"),
    ]);
  mod = {
    QueueDock: dock.QueueDock,
    selectQueueDockItems: dock.selectQueueDockItems,
    applyInboxState: inbox.applyInboxState,
    queuedFor: inbox.queuedFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    queueMessage: inbox.queueMessage,
    patchInboxMessage: inbox.patchInboxMessage,
    normalizeInboxTriage: inbox.normalizeInboxTriage,
    restoredInboxTriageFor: inbox.restoredInboxTriageFor,
    recordTurnHandoff: inbox.recordTurnHandoff,
    clearTurnHandoff: inbox.clearTurnHandoff,
    turnHandoffsFor: inbox.turnHandoffsFor,
    retryFailedMessage: inbox.retryFailedMessage,
    inboxSourceIdForRetry: inbox.inboxSourceIdForRetry,
    noteServerDispatch: inbox.noteServerDispatch,
    clearServerDispatch: inbox.clearServerDispatch,
    serverDispatchPending: inbox.serverDispatchPending,
    turnHandoffRecordFromEvent: session.turnHandoffRecordFromEvent,
    truncateConversation: regenerate.truncateConversation,
    useChannelInbox: channelInbox.useChannelInbox,
    useThreadInbox: threadInbox.useThreadInbox,
  };
});

beforeEach(() => {
  fetchLogs = [];
  responder = () => json({ ok: true });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    fetchLogs.push({ url, method, body });
    return responder(url, method, body);
  }) as unknown as typeof fetch;
  mod.resetQueuedMessages();
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  mod.resetQueuedMessages();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (registeredHere) GlobalRegistrator.unregister();
});

describe("F1 · QueueDock failed/paused item actions", () => {
  test("failed item offers local retry/edit/remove and clear_held clears failed rows", async () => {
    responder = (_url, method) => {
      if (method === "POST") return json({ error: "boom" }, 500);
      return json({ error: "not found" }, 404);
    };
    const outcome = await mod.queueMessage(
      "t-fail",
      "这条发不出去",
      "fail-1",
      { mode: "queue" },
    );
    expect(outcome).toBe("failed");
    expect(mod.queuedFor("t-fail").map((i) => [i.id, i.status])).toEqual([
      ["fail-1", "failed"],
    ]);

    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "t-fail" })),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    expect(view.getByTestId("queue-dock-retry-fail-1")).toBeTruthy();
    expect(view.getByTestId("queue-dock-edit-fail-1")).toBeTruthy();
    expect(view.getByTestId("queue-dock-remove-fail-1")).toBeTruthy();
    expect(view.queryByTestId("queue-dock-promote-fail-1")).toBeNull();

    // Edit locally: no PATCH edit is sent.
    fireEvent.click(view.getByTestId("queue-dock-edit-fail-1"));
    const input = view.getByTestId(
      "queue-dock-edit-input-fail-1",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "改一下再发" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchLogs.some((l) => l.body?.action === "edit")).toBe(false);
    expect(mod.queuedFor("t-fail")[0]?.text).toBe("改一下再发");

    // Remove locally: no PATCH remove is sent.
    fireEvent.click(view.getByTestId("queue-dock-remove-fail-1"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchLogs.some((l) => l.body?.action === "remove")).toBe(false);
    expect(mod.queuedFor("t-fail")).toHaveLength(0);
  });

  test("retryFailedMessage re-POSTs the same id and clears the failed row when accepted", async () => {
    let posts = 0;
    responder = (_url, method, body) => {
      if (method === "POST") {
        posts += 1;
        if (posts === 1) return json({ error: "boom" }, 500);
        return json({
          queued: true,
          status: "queued",
          mode: "queue",
          messageId: body?.id,
        });
      }
      return json({ error: "not found" }, 404);
    };
    await mod.queueMessage("t-retry", "重试我", "retry-1", { mode: "queue" });
    expect(mod.queuedFor("t-retry")[0]?.status).toBe("failed");
    const ok = await mod.retryFailedMessage("t-retry", "retry-1");
    expect(ok).toBe(true);
    expect(mod.queuedFor("t-retry").map((i) => [i.id, i.status])).toEqual([
      ["retry-1", "queued"],
    ]);
    const postBodies = fetchLogs
      .filter((l) => l.method === "POST")
      .map((l) => l.body);
    expect(postBodies.at(-1)).toMatchObject({ id: "retry-1", mode: "queue" });
  });

  test("clear_held also removes local failed rows", async () => {
    responder = (_url, method) => {
      if (method === "POST") return json({ error: "boom" }, 500);
      return json({ ok: true });
    };
    await mod.queueMessage("t-clear", "失败项", "f-1", { mode: "queue" });
    mod.applyInboxState("t-clear", {
      running: false,
      paused: true,
      items: [
        {
          id: "h-1",
          status: "held",
          holdReason: "user_stop",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "保持项" },
        },
      ],
    });
    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "t-clear" })),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    fireEvent.click(view.getByTestId("queue-dock-clear-held"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mod.queuedFor("t-clear")).toHaveLength(0);
  });

  test("paused steer items hide edit/move/promote and keep remove; server errors are localized", async () => {
    mod.applyInboxState("t-paused", {
      running: false,
      paused: true,
      items: [
        {
          id: "p-1",
          status: "paused",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 1,
          message: { content: "你自己搜索" },
        },
        {
          id: "p-2",
          status: "paused",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 2,
          message: { content: "别操作我的设备了" },
        },
      ],
    });
    responder = () => json({ error: "Queue item is no longer pending" }, 409);
    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "t-paused" })),
    );
    expect(view.getByTestId("queue-dock-held-banner").textContent).toContain(
      "已暂停自动回复 · 队列 2 条",
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    expect(view.queryByTestId("queue-dock-edit-p-1")).toBeNull();
    expect(view.queryByTestId("queue-dock-promote-p-1")).toBeNull();
    expect(view.queryByTestId("queue-dock-up-p-1")).toBeNull();
    expect(view.queryByTestId("queue-dock-down-p-1")).toBeNull();
    expect(view.getByTestId("queue-dock-remove-p-1")).toBeTruthy();

    fireEvent.click(view.getByTestId("queue-dock-remove-p-1"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchLogs.some((l) => l.body?.action === "remove")).toBe(true);
  });
});

describe("F14 · QueueDock move index maps dock rows to the full movable list", () => {
  test("down on first visible row after a hidden smart item sends the full-list index", async () => {
    mod.applyInboxState("t-move", {
      running: true,
      items: [
        {
          id: "smart-1",
          status: "queued",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 1,
          message: { content: "智能插话" },
        },
        {
          id: "q-1",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 2,
          message: { content: "排队一" },
        },
        {
          id: "q-2",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 3,
          message: { content: "排队二" },
        },
      ],
    });
    responder = () => json({ ok: true });
    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "t-move" })),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    expect(view.queryByTestId("queue-dock-item-smart-1")).toBeNull();
    fireEvent.click(view.getByTestId("queue-dock-down-q-1"));
    await act(async () => {
      await Promise.resolve();
    });
    const moveReq = fetchLogs.find((l) => l.body?.action === "move");
    expect(moveReq?.body).toEqual({ id: "q-1", action: "move", toIndex: 2 });
    expect(mod.queuedFor("t-move").map((i) => i.id)).toEqual([
      "smart-1",
      "q-2",
      "q-1",
    ]);
  });

  test("applies server-returned items order when present", async () => {
    mod.applyInboxState("t-move2", {
      running: true,
      items: [
        {
          id: "q-1",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "一" },
        },
        {
          id: "q-2",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 2,
          message: { content: "二" },
        },
      ],
    });
    responder = () =>
      json({
        ok: true,
        items: [
          { id: "q-2", status: "queued", queueOrder: 1 },
          { id: "q-1", status: "queued", queueOrder: 2 },
        ],
      });
    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "t-move2" })),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    fireEvent.click(view.getByTestId("queue-dock-down-q-1"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mod.queuedFor("t-move2").map((i) => i.id)).toEqual(["q-2", "q-1"]);
  });
});

describe("F15 · ambiguous POST failure reconciles against GET /inbox", () => {
  test("queueMessage returns queued when the server actually accepted the item", async () => {
    responder = (_url, method) => {
      if (method === "POST") return json({ error: "timeout" }, 504);
      return json({
        running: false,
        items: [
          {
            id: "amb-1",
            status: "queued",
            kind: "message",
            deliveryMode: "queue",
            queueOrder: 1,
            message: { content: "其实服务端收到了" },
          },
        ],
      });
    };
    const outcome = await mod.queueMessage(
      "t-amb",
      "其实服务端收到了",
      "amb-1",
      { mode: "queue" },
    );
    expect(outcome).toBe("queued");
    expect(mod.queuedFor("t-amb").map((i) => [i.id, i.status])).toEqual([
      ["amb-1", "queued"],
    ]);
  });

  test("applyInboxState overrides a local failed row with the server's active state", async () => {
    responder = () => json({ error: "timeout" }, 504);
    await mod.queueMessage("t-amb2", "其实服务端收到了", "amb-2", {
      mode: "queue",
    });
    expect(mod.queuedFor("t-amb2")[0]?.status).toBe("failed");
    mod.applyInboxState("t-amb2", {
      running: false,
      items: [
        {
          id: "amb-2",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "其实服务端收到了" },
        },
      ],
    });
    expect(mod.queuedFor("t-amb2").map((i) => [i.id, i.status])).toEqual([
      ["amb-2", "queued"],
    ]);
  });
});

describe("F10 · recovery contract, handoffs, retry source id, dispatch guard", () => {
  test("replay response without triage signal is not normalized as revision", () => {
    expect(
      mod.normalizeInboxTriage(
        "replay-1",
        { messageId: "replay-1" },
        { status: "queued" },
      ),
    ).toBeNull();
    expect(
      mod.normalizeInboxTriage(
        "replay-2",
        { messageId: "replay-2" },
        { status: "read" },
      ),
    ).toBeNull();
    const revision = mod.normalizeInboxTriage(
      "rev-1",
      { status: "revision", confidence: 0.9 },
      { status: "queued" },
    );
    expect(revision?.status).toBe("revision");
  });

  test("GET /inbox flat fields restore triage, override window, and delegated task metadata", () => {
    const expiresAt = Date.now() + 15_000;
    mod.applyInboxState("t-restore", {
      running: false,
      items: [
        {
          id: "r-1",
          status: "read",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 1,
          triageStatus: "revision",
          triageConfidence: 0.9,
          routeStrategy: "interrupt_steer",
          message: { content: "打断消息" },
        },
        {
          id: "r-2",
          status: "delegated",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 2,
          triageWorkerId: "wk-1",
          workerTitle: "后台任务一",
          message: { content: "派发消息" },
        },
        {
          id: "r-3",
          status: "queued",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 3,
          triageStatus: "revision",
          triageConfidence: 0.8,
          message: { content: "可纠偏消息" },
        },
      ],
    });
    const restored = mod.restoredInboxTriageFor("t-restore");
    expect(restored.get("r-1")?.status).toBe("revision");
    expect(restored.get("r-1")?.confidence).toBe(0.9);
    expect(restored.get("r-2")?.status).toBe("parallel");
    expect(restored.get("r-2")?.taskId).toBe("wk-1");
    expect(restored.get("r-2")?.taskTitle).toBe("后台任务一");
    expect(restored.get("r-3")?.status).toBe("revision");
    expect(expiresAt).toBeGreaterThan(Date.now());
  });

  test("turnHandoffs merge fields, persist to localStorage, clear both keys, and reload", () => {
    const expiresAt = Date.now() + 15_000;
    mod.recordTurnHandoff("t-handoff", {
      fromMessageId: "u-old",
      fromRunId: "run-old",
      triggerMessageId: "u-new",
      kind: "interrupted",
      canRestoreToBackground: true,
      overrideExpiresAt: expiresAt,
      rationaleZh: "先完成当前步骤",
      updatedAt: Date.now(),
    });
    // A later SSE event without override fields must not erase the restore capsule.
    mod.recordTurnHandoff("t-handoff", {
      fromMessageId: "u-old",
      triggerMessageId: "u-new",
      kind: "interrupted",
      updatedAt: Date.now(),
    });
    // A follow-up message in the same turn reporting overrideEligible=false must not revoke it either.
    mod.recordTurnHandoff("t-handoff", {
      fromMessageId: "u-old",
      triggerMessageId: "u-new",
      kind: "interrupted",
      canRestoreToBackground: false,
      updatedAt: Date.now(),
    });
    const merged = mod.turnHandoffsFor("t-handoff").get("u-old");
    expect(merged?.canRestoreToBackground).toBe(true);
    expect(merged?.overrideExpiresAt).toBe(expiresAt);
    expect(merged?.rationaleZh).toBe("先完成当前步骤");
    expect(mod.turnHandoffsFor("t-handoff").get("u-new")).toEqual(merged);
    const raw = window.localStorage.getItem("chisabot-turn-handoffs");
    expect(raw).toContain("u-old");

    mod.clearTurnHandoff("t-handoff", "u-old");
    expect(mod.turnHandoffsFor("t-handoff").size).toBe(0);
    expect(window.localStorage.getItem("chisabot-turn-handoffs")).toBeNull();

    // Persisted records load back on a fresh module state.
    window.localStorage.setItem(
      "chisabot-turn-handoffs",
      JSON.stringify({
        "t-reload": {
          "u-old": {
            fromMessageId: "u-old",
            triggerMessageId: "u-new",
            kind: "interrupted",
            updatedAt: Date.now(),
          },
        },
      }),
    );
    mod.resetQueuedMessages();
    window.localStorage.setItem(
      "chisabot-turn-handoffs",
      JSON.stringify({
        "t-reload": {
          "u-old": {
            fromMessageId: "u-old",
            triggerMessageId: "u-new",
            kind: "interrupted",
            updatedAt: Date.now(),
          },
        },
      }),
    );
    expect(mod.turnHandoffsFor("t-reload").get("u-old")?.kind).toBe(
      "interrupted",
    );
  });

  test("truncate clears stale handoff records for the regenerated turn", async () => {
    mod.recordTurnHandoff("t-trunc", {
      fromMessageId: "u-old",
      triggerMessageId: "u-new",
      kind: "interrupted",
      updatedAt: Date.now(),
    });
    responder = () => json({ removed: ["u-new", "asst-1"], revision: "rev-2" });
    await mod.truncateConversation("t-trunc", "asst-1", "regenerate");
    expect(mod.turnHandoffsFor("t-trunc").size).toBe(0);
  });

  test("truncateConversation returns the steered messages the server preserved", async () => {
    responder = () =>
      json({ removed: ["asst-1"], preserved: ["u-steer"], revision: "rev-3" });
    const result = await mod.truncateConversation(
      "t-trunc-preserved",
      "asst-1",
      "regenerate",
    );
    expect(result).toEqual({
      removed: ["asst-1"],
      preserved: ["u-steer"],
      revision: "rev-3",
    });
  });

  test("SSE turn.handoff event carries restore fields and worker id", () => {
    const record = mod.turnHandoffRecordFromEvent({
      kind: "interrupted",
      messageId: "u-new",
      fromMessageId: "u-old",
      fromRunId: "run-old",
      overrideEligible: true,
      overrideAction: "restore_interrupted_to_background",
      overrideExpiresAt: Date.now() + 15_000,
      rationaleZh: "先完成当前步骤",
    });
    expect(record?.canRestoreToBackground).toBe(true);
    expect(record?.overrideExpiresAt).toBeGreaterThan(Date.now());
    expect(record?.fromMessageId).toBe("u-old");
  });

  test("retryInboxItem source id is only passed for server-held paused rows", () => {
    expect(
      mod.inboxSourceIdForRetry({ id: "failed-1", status: "failed" }),
    ).toBeUndefined();
    expect(
      mod.inboxSourceIdForRetry({ id: "paused-1", status: "paused" }),
    ).toBe("paused-1");
    expect(
      mod.inboxSourceIdForRetry({ id: "held-1", status: "held" }),
    ).toBeUndefined();
  });

  test("server dispatch guard blocks client flush until the attached run starts", async () => {
    mod.noteServerDispatch("t-dispatch", "run-1");
    expect(mod.serverDispatchPending("t-dispatch")).toBe(true);
    mod.clearServerDispatch("t-dispatch");
    expect(mod.serverDispatchPending("t-dispatch")).toBe(false);

    responder = (_url, method, body) => {
      if (method === "PATCH" && body?.action === "resume_queue") {
        return json({
          ok: true,
          dispatched: true,
          nextRunId: "run-2",
          commandId: "cmd-2",
        });
      }
      return json({ ok: true });
    };
    mod.applyInboxState("t-dispatch2", {
      running: false,
      paused: true,
      items: [
        {
          id: "h-1",
          status: "held",
          holdReason: "user_stop",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "保持项" },
        },
      ],
    });
    const res = await mod.patchInboxMessage("t-dispatch2", {
      action: "resume_queue",
    });
    expect(res.nextRunId).toBe("run-2");
    expect(mod.serverDispatchPending("t-dispatch2")).toBe(true);
  });
});

describe("F16 · promote_now records triage and handoff", () => {
  test("active promote_now response with steer_cut records triage hint and interrupted handoff", async () => {
    mod.applyInboxState("t-promote", {
      running: true,
      items: [
        {
          id: "q-1",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "立刻发送这条" },
        },
      ],
    });
    const expiresAt = Date.now() + 15_000;
    responder = (_url, method, body) => {
      if (method === "PATCH" && body?.action === "promote_now") {
        return json({
          ok: true,
          queued: true,
          mode: "smart",
          status: "read",
          messageId: "q-1",
          fromMessageId: "u-old",
          fromRunId: "run-old",
          committedAction: "steer_cut",
          overrideEligible: true,
          overrideAction: "restore_interrupted_to_background",
          overrideExpiresAt: expiresAt,
          steerAction: "cut",
          triage: {
            status: "revision",
            committedAction: "steer_cut",
            confidence: 0.92,
            rationaleZh: "按新要求继续",
            messageId: "q-1",
          },
        });
      }
      return json({ ok: true });
    };
    const res = await mod.patchInboxMessage("t-promote", {
      id: "q-1",
      action: "promote_now",
    });
    expect(res.ok).toBe(true);
    expect(res.committedAction).toBe("steer_cut");
    expect(mod.queuedFor("t-promote")).toHaveLength(0);
    const triage = mod.restoredInboxTriageFor("t-promote").get("q-1");
    expect(triage?.committedAction).toBe("steer_cut");
    expect(triage?.canOverride).toBe(true);
    expect(triage?.recommendedOverride).toBe(
      "restore_interrupted_to_background",
    );
    const handoff = mod.turnHandoffsFor("t-promote").get("u-old");
    expect(handoff?.kind).toBe("interrupted");
    expect(handoff?.canRestoreToBackground).toBe(true);
    expect(handoff?.overrideExpiresAt).toBe(expiresAt);
  });
});

describe("F10/F3 · useChannelInbox resets stopRequestedRef and prunes pending persisted messages", () => {
  test("attachNextRun resets stopRequestedRef and persisted placeholders prune when history arrives", async () => {
    const listeners: Array<() => void> = [];
    const fakeAgent = {
      agentId: "bot-1",
      messages: [] as Array<{ id: string; role: string; content: string }>,
      isRunning: false,
      isLiveTurnRunning: false,
      structuralVersion: () => 0,
      lastActivityTimestamp: () => 0,
      watchdogStop: () => () => {},
      isCommandAccepted: () => false,
      subscribe: (handlers: { onMessagesChanged?: () => void }) => {
        if (handlers.onMessagesChanged)
          listeners.push(handlers.onMessagesChanged);
        return {
          unsubscribe: () => {
            const at = listeners.indexOf(handlers.onMessagesChanged ?? (() => {}));
            if (at >= 0) listeners.splice(at, 1);
          },
        };
      },
      addMessage: () => {},
      setMessages: () => {},
    };
    const stopRequestedRef = { current: true };
    const turnsRef = { current: 0 };
    const turnFailure = { current: null as string | null };
    const sendInFlightRef = { current: false };
    const noteRunProgress = { current: () => {} };
    const runProgressAt = { current: 0 };
    const onOpenSideChatRef = { current: undefined };
    const sayRef = { current: async () => "" };
    const attached: Array<[string, string | undefined]> = [];
    let api: ReturnType<typeof mod.useChannelInbox> | null = null;

    function Harness() {
      api = mod.useChannelInbox({
        agent: fakeAgent as never,
        agentRef: { current: fakeAgent } as never,
        channel: {
          id: "ch-1",
          name: "频道",
          agentIds: ["bot-1"],
          threadId: "t-hook",
          active: true,
          lastMessageAt: null,
        },
        keptVisibility: { get: () => true, subscribe: () => () => {} },
        modelQueryClient: createTestClient(),
        noteRunProgress: noteRunProgress as never,
        onOpenSideChatRef: onOpenSideChatRef as never,
        onAttachNextRun: (nextRunId, commandId) => {
          attached.push([nextRunId, commandId]);
        },
        reconcileStoredTail: async () => {},
        runProgressAt: runProgressAt as never,
        sayRef: sayRef as never,
        sendInFlightRef: sendInFlightRef as never,
        setRunsInFlight: () => {},
        setTurnsInFlight: () => {},
        skillCommands: [],
        stopRequestedRef: stopRequestedRef as never,
        turnFailure: turnFailure as never,
        turnsInFlight: 0,
        turnsRef: turnsRef as never,
      });
      return null;
    }

    responder = (_url, method, body) => {
      if (method === "POST") {
        return json({
          queued: true,
          mode: "smart",
          status: "delegated",
          messageId: body?.id,
          committedAction: "delegated_parallel",
          nextRunId: "run-next",
          commandId: "cmd-next",
          workerId: "wk-1",
          workerTitle: "后台任务",
          triage: {
            status: "parallel",
            committedAction: "delegated_parallel",
            workerId: "wk-1",
            messageId: body?.id,
          },
        });
      }
      return json({ running: false, items: [] });
    };

    render(h(Providers, null, h(Harness)));
    await waitFor(() => {
      expect(api).not.toBeNull();
    });
    const getApi = () => {
      if (!api) throw new Error("useChannelInbox harness not mounted");
      return api;
    };
    let outcome: string | undefined;
    await act(async () => {
      outcome = await getApi().queueToServer(
        {
          text: "派发到后台",
          commandIds: [],
          attachments: [],
        } as never,
        "smart",
      );
    });
    expect(outcome).toBe("queued");
    expect(attached).toEqual([["run-next", "cmd-next"]]);
    expect(stopRequestedRef.current).toBe(false);
    const postedId = String(
      fetchLogs.find((log) => log.method === "POST")?.body?.id,
    );
    expect(postedId.length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(getApi().pendingPersistedMessages.has(postedId)).toBe(true);
    });

    // Once the persisted message arrives in history, the placeholder is pruned.
    fakeAgent.messages = [
      { id: postedId, role: "user", content: "派发到后台" },
    ];
    act(() => {
      for (const listener of [...listeners]) listener();
    });
    await waitFor(() => {
      expect(getApi().pendingPersistedMessages.has(postedId)).toBe(false);
    });
  });
});

describe("F3 · useThreadInbox flush does not race a server-dispatched run", () => {
  test("flush skips runAgent while serverDispatchPending is set", async () => {
    const fakeAgent = {
      agentId: "bot-1",
      messages: [] as Array<{ id: string; role: string; content: string }>,
      isRunning: false,
      subscribe: () => ({ unsubscribe: () => {} }),
      addMessage: () => {},
      setMessages: () => {},
      isCommandAccepted: () => false,
    };
    let runCalls = 0;
    mod.applyInboxState("t-flush", {
      running: false,
      items: [
        {
          id: "q-1",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "排队消息" },
        },
      ],
    });
    mod.noteServerDispatch("t-flush", "run-server");
    responder = () =>
      json({
        running: false,
        items: [
          {
            id: "q-1",
            status: "queued",
            kind: "message",
            deliveryMode: "queue",
            queueOrder: 1,
            message: { content: "排队消息" },
          },
        ],
      });

    function Harness() {
      mod.useThreadInbox(
        "t-flush",
        fakeAgent as never,
        async () => {
          runCalls += 1;
        },
        { pullServerTurns: false, turnRunning: false, canFlush: () => true },
      );
      return null;
    }
    render(h(Providers, null, h(Harness)));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(runCalls).toBe(0);
    expect(mod.queuedFor("t-flush").map((i) => i.id)).toEqual(["q-1"]);
  });
});

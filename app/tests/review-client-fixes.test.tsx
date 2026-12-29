import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";

type Modules = {
  QueueDock: typeof import("../src/components/channels/composer/queue-dock").QueueDock;
  selectQueueDockItems: typeof import("../src/components/channels/composer/queue-dock").selectQueueDockItems;
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  PendingQuestion: typeof import("../src/components/approvals/pending-question").PendingQuestion;
  Toaster: typeof import("../src/components/ui/toast").Toaster;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
  applyInboxState: typeof import("../src/lib/conversations/thread-inbox").applyInboxState;
  queuedFor: typeof import("../src/lib/conversations/thread-inbox").queuedFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  queueMessage: typeof import("../src/lib/conversations/thread-inbox").queueMessage;
  patchInboxMessage: typeof import("../src/lib/conversations/thread-inbox").patchInboxMessage;
  restoredInboxTriageFor: typeof import("../src/lib/conversations/thread-inbox").restoredInboxTriageFor;
  turnHandoffsFor: typeof import("../src/lib/conversations/thread-inbox").turnHandoffsFor;
  inboxSourceIdForRetry: typeof import("../src/lib/conversations/thread-inbox").inboxSourceIdForRetry;
  noteServerDispatch: typeof import("../src/lib/conversations/thread-inbox").noteServerDispatch;
  clearServerDispatch: typeof import("../src/lib/conversations/thread-inbox").clearServerDispatch;
  serverDispatchPending: typeof import("../src/lib/conversations/thread-inbox").serverDispatchPending;
  subscribeQueued: typeof import("../src/lib/conversations/thread-inbox").subscribeQueued;
  turnHandoffRecordFromEvent: typeof import("../src/lib/chat/session-client").turnHandoffRecordFromEvent;
  useChannelStopResend: typeof import("../src/components/channels/channel-chat/use-channel-stop-resend").useChannelStopResend;
  useChannelSayFail: typeof import("../src/components/channels/channel-chat/use-channel-say-fail").useChannelSayFail;
  useChannelInbox: typeof import("../src/components/channels/channel-chat/use-channel-inbox").useChannelInbox;
  useChannelView: typeof import("../src/components/channels/channel-chat/use-channel-view").useChannelView;
  useThreadInbox: typeof import("../src/lib/conversations/use-thread-inbox").useThreadInbox;
  retrySavedDecision: typeof import("../src/components/channels/composer/composer-helpers").retrySavedDecision;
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
  return h(
    QueryClientProvider,
    { client: createTestClient() },
    h(mod.TooltipProvider, null, children),
  );
}

function userMsg(id: string, content: string): Message {
  return { id, role: "user", content } as Message;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [
    dock,
    transcript,
    pending,
    toast,
    tooltip,
    inbox,
    session,
    stopResend,
    sayFail,
    channelInbox,
    channelView,
    threadInbox,
    composerHelpers,
  ] = await Promise.all([
    import("../src/components/channels/composer/queue-dock"),
    import("../src/components/channels/chat-transcript"),
    import("../src/components/approvals/pending-question"),
    import("../src/components/ui/toast"),
    import("../src/components/ui/tooltip"),
    import("../src/lib/conversations/thread-inbox"),
    import("../src/lib/chat/session-client"),
    import("../src/components/channels/channel-chat/use-channel-stop-resend"),
    import("../src/components/channels/channel-chat/use-channel-say-fail"),
    import("../src/components/channels/channel-chat/use-channel-inbox"),
    import("../src/components/channels/channel-chat/use-channel-view"),
    import("../src/lib/conversations/use-thread-inbox"),
    import("../src/components/channels/composer/composer-helpers"),
  ]);
  mod = {
    QueueDock: dock.QueueDock,
    selectQueueDockItems: dock.selectQueueDockItems,
    ChatTranscript: transcript.ChatTranscript,
    PendingQuestion: pending.PendingQuestion,
    Toaster: toast.Toaster,
    TooltipProvider: tooltip.TooltipProvider,
    applyInboxState: inbox.applyInboxState,
    queuedFor: inbox.queuedFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    queueMessage: inbox.queueMessage,
    patchInboxMessage: inbox.patchInboxMessage,
    restoredInboxTriageFor: inbox.restoredInboxTriageFor,
    turnHandoffsFor: inbox.turnHandoffsFor,
    inboxSourceIdForRetry: inbox.inboxSourceIdForRetry,
    noteServerDispatch: inbox.noteServerDispatch,
    clearServerDispatch: inbox.clearServerDispatch,
    serverDispatchPending: inbox.serverDispatchPending,
    subscribeQueued: inbox.subscribeQueued,
    turnHandoffRecordFromEvent: session.turnHandoffRecordFromEvent,
    useChannelStopResend: stopResend.useChannelStopResend,
    useChannelSayFail: sayFail.useChannelSayFail,
    useChannelInbox: channelInbox.useChannelInbox,
    useChannelView: channelView.useChannelView,
    useThreadInbox: threadInbox.useThreadInbox,
    retrySavedDecision: composerHelpers.retrySavedDecision,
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

describe("HOME-397 P1-1 · safe_boundary_steer is not an interrupted handoff", () => {
  test("POST safe_boundary_steer keeps the turn running and records no interrupted handoff", async () => {
    responder = () =>
      json({
        queued: true,
        mode: "smart",
        status: "queued",
        messageId: "m-1",
        fromMessageId: "u-old",
        fromRunId: "run-old",
        committedAction: "safe_boundary_steer",
        overrideEligible: false,
        steerAction: "queued",
        triage: {
          status: "revision",
          committedAction: "safe_boundary_steer",
          safeBoundaryRequired: true,
          messageId: "m-1",
        },
      });
    const outcome = await mod.queueMessage("t-sbs", "改用中文写", "m-1", {
      mode: "smart",
    });
    expect(outcome).toBe("queued");
    expect(mod.turnHandoffsFor("t-sbs").size).toBe(0);
  });

  test("promote_now safe_boundary_steer records no interrupted handoff", async () => {
    mod.applyInboxState("t-sbs-promote", {
      running: true,
      items: [
        {
          id: "q-1",
          status: "queued",
          kind: "message",
          deliveryMode: "smart",
          queueOrder: 1,
          message: { content: "改用中文写" },
        },
      ],
    });
    responder = (_url, method) => {
      if (method === "PATCH")
        return json({
          ok: true,
          messageId: "q-1",
          committedAction: "safe_boundary_steer",
          triage: {
            status: "revision",
            committedAction: "safe_boundary_steer",
            safeBoundaryRequired: true,
            messageId: "q-1",
          },
        });
      return json({ running: true, items: [] });
    };
    const res = await mod.patchInboxMessage("t-sbs-promote", {
      id: "q-1",
      action: "promote_now",
    });
    expect(res.ok).toBe(true);
    expect(mod.turnHandoffsFor("t-sbs-promote").size).toBe(0);
    const triage = mod.restoredInboxTriageFor("t-sbs-promote").get("q-1");
    expect(triage?.safeBoundaryRequired).toBe(true);
  });
});

describe("HOME-397 P1-2 · stopRequestedRef lifecycle", () => {
  function stopHarness(options: {
    stopResponse: () => Response;
    setThreadLive?: (value: React.SetStateAction<boolean>) => void;
  }) {
    const handle = {
      current: () => true,
      send: async () => {
        const response = options.stopResponse();
        if (!response.ok) throw new Error("network");
        return { stopped: true };
      },
      detach: () => {},
    };
    const agent = {
      messages: [{ id: "u-1", role: "user", content: "hi" }],
      isRunning: true,
      captureStop: () => handle,
    };
    const agentRef = { current: agent };
    const turnsRef = { current: 1 };
    const stopRequestedRef = { current: false };
    const awaitingReply = { current: true };
    const resendingRef = { current: false };
    const turnFailure = { current: null };
    const syncControl = {
      current: {
        yieldForSend: async () => {},
        idleJoinInFlight: () => false,
      },
    };
    const sayRef = { current: async () => "ok" };
    const modelQueryClient = createTestClient();
    const view = renderHook(() =>
      mod.useChannelStopResend({
        agentRef: agentRef as never,
        awaitingReply,
        channel: {
          id: "ch-1",
          name: "bot",
          agentIds: ["a"],
          threadId: "th-1",
          active: true,
          lastMessageAt: null,
        },
        modelQueryClient,
        resendingRef,
        runtimeAgentId: "a",
        sayRef: sayRef as never,
        setRunError: () => {},
        ...(options.setThreadLive
          ? { setThreadLive: options.setThreadLive }
          : {}),
        stopRequestedRef,
        syncControl: syncControl as never,
        turnFailure,
        turnsRef,
      }),
    );
    return { view, agent, turnsRef, stopRequestedRef };
  }

  test("failed stop resets stopRequestedRef and reports false", async () => {
    let live = true;
    const { view, stopRequestedRef } = stopHarness({
      stopResponse: () => json({ stopped: false }, 500),
      setThreadLive: (value) => {
        live = typeof value === "function" ? value(live) : value;
      },
    });
    let accepted: boolean | undefined;
    await act(async () => {
      accepted = await view.result.current.stopTask();
    });
    expect(accepted).toBe(false);
    expect(stopRequestedRef.current).toBe(false);
    expect(live).toBe(false);
    view.unmount();
  });

  test("accepted stop keeps the guard while waiting for idle, then resets it", async () => {
    const { view, agent, turnsRef, stopRequestedRef } = stopHarness({
      stopResponse: () => json({ stopped: true }),
    });
    let pending: Promise<boolean> | undefined;
    act(() => {
      pending = view.result.current.stopTask();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(stopRequestedRef.current).toBe(true);
    agent.isRunning = false;
    turnsRef.current = 0;
    let accepted: boolean | undefined;
    await act(async () => {
      accepted = await pending;
    });
    expect(accepted).toBe(true);
    expect(stopRequestedRef.current).toBe(false);
    view.unmount();
  });

  test("onRunStartedEvent and onRunFinalized reset stopRequestedRef", () => {
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const agent = {
      subscribe: (next: Record<string, (arg?: unknown) => void>) => {
        Object.assign(handlers, next);
        return { unsubscribe: () => {} };
      },
      messages: [],
      setMessages: () => {},
    };
    const queryClient = createTestClient();
    const setRunError = () => {};
    const view = renderHook(() =>
      mod.useChannelSayFail({
        agent: agent as never,
        agentRef: { current: agent } as never,
        assistantMessagesBeforeRun: { current: new Set() },
        awaitingReply: { current: true },
        channel: {
          id: "ch-1",
          name: "bot",
          agentIds: ["a"],
          threadId: "th-1",
          active: true,
          lastMessageAt: null,
        },
        connectionDropped: { current: false },
        deliver: async () => "ok",
        joinGateSettledRef: { current: true },
        lastReportedReply: { current: null },
        modelQueryClient: queryClient,
        noteRunProgress: { current: () => {} },
        reconcileStoredTail: async () => {},
        reportRef: { current: () => {} },
        runEventSeenRef: { current: false },
        runtimeAgentId: "a",
        sendInFlightRef: { current: false },
        setRunError,
        setTurnsInFlight: () => {},
        syncControl: {
          current: {
            idleJoinInFlight: () => false,
            yieldForSend: async () => {},
            suspend: () => () => {},
          },
        } as never,
        turnFailure: { current: null },
        turnsRef: { current: 0 },
      }),
    );
    const hook = view.result.current;
    hook.stopRequestedRef.current = true;
    act(() => handlers.onRunStartedEvent?.({ event: { runId: "run-1" } }));
    expect(hook.stopRequestedRef.current).toBe(false);
    hook.stopRequestedRef.current = true;
    act(() => handlers.onRunFinalized?.({ event: { runId: "run-1" } }));
    expect(hook.stopRequestedRef.current).toBe(false);
    view.unmount();
  });

  test("a real RUN_ERROR after a swallowed cancelled error is reported", () => {
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const agent = {
      subscribe: (next: Record<string, (arg?: unknown) => void>) => {
        Object.assign(handlers, next);
        return { unsubscribe: () => {} };
      },
      messages: [],
      setMessages: () => {},
    };
    const errors: Array<string | null> = [];
    const awaitingReply = { current: true };
    const view = renderHook(() =>
      mod.useChannelSayFail({
        agent: agent as never,
        agentRef: { current: agent } as never,
        assistantMessagesBeforeRun: { current: new Set() },
        awaitingReply,
        channel: {
          id: "ch-1",
          name: "bot",
          agentIds: ["a"],
          threadId: "th-1",
          active: true,
          lastMessageAt: null,
        },
        connectionDropped: { current: false },
        deliver: async () => "ok",
        joinGateSettledRef: { current: true },
        lastReportedReply: { current: null },
        modelQueryClient: createTestClient(),
        noteRunProgress: { current: () => {} },
        reconcileStoredTail: async () => {},
        reportRef: { current: () => {} },
        runEventSeenRef: { current: false },
        runtimeAgentId: "a",
        sendInFlightRef: { current: false },
        setRunError: (value) =>
          errors.push(typeof value === "function" ? value(null) : value),
        setTurnsInFlight: () => {},
        syncControl: {
          current: {
            idleJoinInFlight: () => false,
            yieldForSend: async () => {},
            suspend: () => () => {},
          },
        } as never,
        turnFailure: { current: null },
        turnsRef: { current: 0 },
      }),
    );
    const hook = view.result.current;
    hook.stopRequestedRef.current = true;
    act(() => handlers.onRunErrorEvent?.({ event: { message: "cancelled" } }));
    expect(hook.stopRequestedRef.current).toBe(false);
    expect(errors).toEqual([]);
    awaitingReply.current = true;
    act(() => handlers.onRunErrorEvent?.({ event: { message: "boom" } }));
    expect(errors.length).toBe(1);
    view.unmount();
  });
});

describe("HOME-397 P1-3 · GET /inbox restore fields", () => {
  test("restores override capsule, expiry, worker title and safeBoundaryRequired", () => {
    const expiresAt = Date.now() + 15_000;
    mod.applyInboxState("t-restore", {
      running: true,
      items: [
        {
          id: "d-1",
          status: "delegated",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 1,
          triageStatus: "parallel",
          triageConfidence: 0.9,
          triageWorkerId: "wk-1",
          workerTitle: "后台任务",
          overrideEligible: true,
          overrideAction: "restore_interrupted_to_background",
          overrideExpiresAt: expiresAt,
          message: { content: "派发" },
        },
        {
          id: "s-1",
          status: "read",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 2,
          triageStatus: "revision",
          triageConfidence: 0.9,
          safeBoundaryRequired: true,
          message: { content: "安全边界" },
        },
      ],
    });
    const restored = mod.restoredInboxTriageFor("t-restore");
    const delegated = restored.get("d-1");
    expect(delegated?.canOverride).toBe(true);
    expect(delegated?.overrideAction).toBe("restore_interrupted_to_background");
    expect(delegated?.overrideExpiresAt).toBe(expiresAt);
    expect(delegated?.taskTitle).toBe("后台任务");
    const boundary = restored.get("s-1");
    expect(boundary?.safeBoundaryRequired).toBe(true);
    expect(boundary?.reason).toContain("等待当前操作完成后");
  });

  test("emits when only safeBoundaryRequired changes", () => {
    let emits = 0;
    const off = mod.subscribeQueued(() => {
      emits += 1;
    });
    const base = {
      id: "s-1",
      status: "read",
      kind: "message",
      deliveryMode: "steer" as const,
      queueOrder: 1,
      triageStatus: "revision",
      message: { content: "安全边界" },
    };
    mod.applyInboxState("t-emit", {
      running: true,
      items: [{ ...base, safeBoundaryRequired: true }],
    });
    const before = emits;
    mod.applyInboxState("t-emit", {
      running: true,
      items: [{ ...base, safeBoundaryRequired: false }],
    });
    expect(emits).toBeGreaterThan(before);
    expect(
      mod.restoredInboxTriageFor("t-emit").get("s-1")?.safeBoundaryRequired,
    ).toBe(false);
    off();
  });
});

describe("HOME-397 P1-4 · SSE handoff restore fields", () => {
  test("reads top-level and nested triage restore fields", () => {
    const expiresAt = Date.now() + 15_000;
    const top = mod.turnHandoffRecordFromEvent({
      kind: "interrupted",
      messageId: "u-new",
      fromMessageId: "u-old",
      fromRunId: "run-old",
      overrideEligible: true,
      overrideAction: "restore_interrupted_to_background",
      overrideExpiresAt: expiresAt,
      workerId: "wk-1",
      workerTitle: "后台任务",
      rationaleZh: "先完成当前步骤",
    });
    expect(top?.canRestoreToBackground).toBe(true);
    expect(top?.overrideExpiresAt).toBe(expiresAt);
    expect(top?.workerId).toBe("wk-1");
    expect(top?.workerTitle).toBe("后台任务");

    const nested = mod.turnHandoffRecordFromEvent({
      kind: "interrupted",
      messageId: "u-new",
      fromMessageId: "u-old",
      triage: {
        overrideEligible: true,
        overrideAction: "restore_interrupted_to_background",
        overrideExpiresAt: expiresAt,
        workerId: "wk-2",
        workerTitle: "后台任务二",
        rationaleZh: "嵌套字段",
      },
    });
    expect(nested?.canRestoreToBackground).toBe(true);
    expect(nested?.overrideExpiresAt).toBe(expiresAt);
    expect(nested?.workerId).toBe("wk-2");
    expect(nested?.workerTitle).toBe("后台任务二");
    expect(nested?.rationaleZh).toBe("嵌套字段");
  });

  test("leaves restore fields absent when the payload has none, so the inbox fallback can fill them", () => {
    const record = mod.turnHandoffRecordFromEvent({
      kind: "interrupted",
      messageId: "u-new",
      fromMessageId: "u-old",
      triage: { rationaleZh: "先完成当前步骤" },
    });
    expect(record).not.toBeNull();
    expect(record && "canRestoreToBackground" in record).toBe(false);
    expect(record && "overrideExpiresAt" in record).toBe(false);
  });

  test("ignores safe_boundary_steer handoff events", () => {
    expect(
      mod.turnHandoffRecordFromEvent({
        kind: "interrupted",
        messageId: "u-new",
        committedAction: "safe_boundary_steer",
      }),
    ).toBeNull();
    expect(
      mod.turnHandoffRecordFromEvent({
        kind: "interrupted",
        messageId: "u-new",
        triage: { committedAction: "safe_boundary_steer" },
      }),
    ).toBeNull();
  });
});

describe("HOME-397 P1-5 · QueueDock move matches server movable set", () => {
  test("paused row before held rows sends the server index", async () => {
    mod.applyInboxState("t-move-paused", {
      running: true,
      paused: true,
      items: [
        {
          id: "p-1",
          status: "paused",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 1,
          message: { content: "暂停" },
        },
        {
          id: "h-1",
          status: "held",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 2,
          holdReason: "user_stop",
          message: { content: "保持一" },
        },
        {
          id: "h-2",
          status: "held",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 3,
          holdReason: "user_stop",
          message: { content: "保持二" },
        },
      ],
    });
    responder = () => json({ ok: true });
    const items = mod.queuedFor("t-move-paused");
    const view = render(
      h(
        Providers,
        null,
        h(mod.QueueDock, { threadId: "t-move-paused", items }),
      ),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    fireEvent.click(view.getByTestId("queue-dock-down-h-1"));
    await act(async () => {
      await Promise.resolve();
    });
    const moveReq = fetchLogs.find((log) => log.body?.action === "move");
    expect(moveReq?.body).toEqual({ id: "h-1", action: "move", toIndex: 2 });
  });

  test("hidden worker_result row still counts in the server move index", async () => {
    mod.applyInboxState("t-move-wr", {
      running: true,
      items: [
        {
          id: "wr-1",
          status: "queued",
          kind: "worker_result",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "⟦chisabot:worker⟧ result" },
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
    const items = mod.queuedFor("t-move-wr");
    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "t-move-wr", items })),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    fireEvent.click(view.getByTestId("queue-dock-down-q-1"));
    await act(async () => {
      await Promise.resolve();
    });
    const moveReq = fetchLogs.find((log) => log.body?.action === "move");
    expect(moveReq?.body).toEqual({ id: "q-1", action: "move", toIndex: 2 });
  });
});

describe("HOME-395 Bug 4 · stopped turn does not keep a live bubble", () => {
  test("ChatTranscript suppresses the live bubble when the last user turn is stopped and idle", () => {
    const view = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: false,
          threadLive: true,
          messages: [userMsg("u-1", "帮我跑一下")],
          stoppedTurns: new Set(["u-1"]),
        }),
      ),
    );
    expect(view.queryByTestId("transcript-live-bubble")).toBeNull();
    expect(view.getByTestId("turn-no-answer").textContent).toContain("已停止");
  });

  test("ChatTranscript still shows the live bubble for a live turn that was not stopped", () => {
    const view = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: true,
          threadLive: true,
          messages: [userMsg("u-1", "帮我跑一下")],
        }),
      ),
    );
    expect(view.getByTestId("transcript-live-bubble")).toBeTruthy();
  });
});

describe("HOME-395 Bug 6 · PendingQuestion busy guard and dismiss failure", () => {
  test("structured answer while busy keeps the card and input and reports the busy error", async () => {
    const client = createTestClient();
    const questions = [
      {
        id: "q-structured",
        botId: "bot-1",
        threadId: "th-1",
        channelId: "ch-1",
        question: "填一下颜色",
        fields: [{ id: "color", type: "text", label: "颜色", required: true }],
        createdAt: "2026-12-23T00:00:00.000Z",
      },
    ];
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions,
    });
    responder = (url) => {
      if (url.includes("/api/approvals"))
        return json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions,
        });
      if (url.includes("/api/agents")) return json({ agents: [] });
      return json({ ok: true });
    };
    let answers = 0;
    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-1",
          busy: true,
          onAnswer: async () => {
            answers += 1;
          },
        }),
        h(mod.Toaster, null),
      ),
    );
    const input = view.container.querySelector("input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "蓝色" } });
    expect(input.value).toBe("蓝色");
    fireEvent.submit(view.getByTestId("user-form-fields"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("机器人仍在处理另一个请求");
    });
    expect(answers).toBe(0);
    expect(input.value).toBe("蓝色");
    expect(view.queryByTestId("pending-question-card")).not.toBeNull();
  });

  test("dismiss failure after a sent answer is reported and the card is hidden locally", async () => {
    const client = createTestClient();
    const questions = [
      {
        id: "q-dismiss",
        botId: "bot-1",
        threadId: "th-1",
        channelId: "ch-1",
        question: "要选哪个方案？",
        createdAt: "2026-12-23T00:00:00.000Z",
      },
    ];
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions,
    });
    responder = (url) => {
      if (url.includes("/api/approvals/questions/q-dismiss/dismiss"))
        return json({ error: "dismiss failed" }, 500);
      if (url.includes("/api/approvals"))
        return json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions,
        });
      if (url.includes("/api/agents")) return json({ agents: [] });
      return json({ ok: true });
    };
    let answers = 0;
    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-1",
          onAnswer: async () => {
            answers += 1;
          },
        }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "我选方案甲" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(answers).toBe(1);
    });
    await waitFor(() => {
      expect(document.body.textContent).toContain("服务暂时不可用");
    });
    await waitFor(() => {
      expect(view.queryByTestId("pending-question-card")).toBeNull();
    });
  });
});

describe("HOME-395 Bug 1 · paused thread sends keep smart mode instead of queueing", () => {
  test("queueToServer keeps smart mode while paused instead of forcing queue", async () => {
    const fakeAgent = {
      agentId: "bot-1",
      messages: [] as Array<{ id: string; role: string; content: string }>,
      isRunning: false,
      isLiveTurnRunning: false,
      structuralVersion: () => 0,
      lastActivityTimestamp: () => 0,
      watchdogStop: () => () => {},
      isCommandAccepted: () => false,
      subscribe: () => ({ unsubscribe: () => {} }),
      addMessage: () => {},
      setMessages: () => {},
    };
    mod.applyInboxState("t-paused-send", {
      running: true,
      paused: true,
      items: [],
    });
    let api: ReturnType<typeof mod.useChannelInbox> | null = null;
    function Harness() {
      api = mod.useChannelInbox({
        agent: fakeAgent as never,
        agentRef: { current: fakeAgent } as never,
        channel: {
          id: "ch-1",
          name: "频道",
          agentIds: ["bot-1"],
          threadId: "t-paused-send",
          active: true,
          lastMessageAt: null,
        },
        keptVisibility: { get: () => true, subscribe: () => () => {} },
        modelQueryClient: createTestClient(),
        noteRunProgress: { current: () => {} } as never,
        onOpenSideChatRef: { current: undefined } as never,
        reconcileStoredTail: async () => {},
        runProgressAt: { current: 0 } as never,
        sayRef: { current: async () => "" } as never,
        sendInFlightRef: { current: false } as never,
        setRunsInFlight: () => {},
        setTurnsInFlight: () => {},
        skillCommands: [],
        stopRequestedRef: { current: false } as never,
        turnFailure: { current: null } as never,
        turnsInFlight: 0,
        turnsRef: { current: 0 } as never,
      });
      return null;
    }
    responder = (_url, method, body) => {
      if (method === "POST")
        return json({
          queued: true,
          mode: "smart",
          status: "queued",
          messageId: body?.id,
        });
      return json({ running: true, paused: true, items: [] });
    };
    render(h(Providers, null, h(Harness)));
    await waitFor(() => {
      expect(api).not.toBeNull();
    });
    let outcome: string | undefined;
    await act(async () => {
      outcome = await api?.queueToServer(
        { text: "暂停时发送", commandIds: [], attachments: [] } as never,
        "smart",
      );
    });
    expect(outcome).toBe("queued");
    const post = fetchLogs.find((log) => log.method === "POST");
    expect(post?.body?.mode).toBe("smart");
    const item = mod.queuedFor("t-paused-send")[0];
    expect(item?.status).toBe("queued");
    expect(item?.deliveryMode).toBe("smart");
  });

  test("askFromComponent sends directly when paused and idle instead of queueing", async () => {
    const fakeAgent = {
      agentId: "bot-1",
      messages: [] as Array<{ id: string; role: string; content: string }>,
      isRunning: false,
      isLiveTurnRunning: false,
      structuralVersion: () => 0,
      lastActivityTimestamp: () => 0,
      watchdogStop: () => () => {},
      isCommandAccepted: () => false,
      subscribe: () => ({ unsubscribe: () => {} }),
      addMessage: () => {},
      setMessages: () => {},
    };
    mod.applyInboxState("t-paused-direct", {
      running: false,
      paused: true,
      items: [],
    });
    const said: string[] = [];
    let api: ReturnType<typeof mod.useChannelInbox> | null = null;
    function Harness() {
      api = mod.useChannelInbox({
        agent: fakeAgent as never,
        agentRef: { current: fakeAgent } as never,
        channel: {
          id: "ch-1",
          name: "频道",
          agentIds: ["bot-1"],
          threadId: "t-paused-direct",
          active: true,
          lastMessageAt: null,
        },
        keptVisibility: { get: () => true, subscribe: () => () => {} },
        modelQueryClient: createTestClient(),
        noteRunProgress: { current: () => {} } as never,
        onOpenSideChatRef: { current: undefined } as never,
        reconcileStoredTail: async () => {},
        runProgressAt: { current: 0 } as never,
        sayRef: {
          current: async (text: string) => {
            said.push(text);
            return "";
          },
        } as never,
        sendInFlightRef: { current: false } as never,
        setRunsInFlight: () => {},
        setTurnsInFlight: () => {},
        skillCommands: [],
        stopRequestedRef: { current: false } as never,
        turnFailure: { current: null } as never,
        turnsInFlight: 0,
        turnsRef: { current: 0 } as never,
      });
      return null;
    }
    responder = (_url, method) =>
      method === "POST"
        ? json({ queued: true, mode: "queue", status: "held", messageId: "x" })
        : json({ running: false, paused: true, items: [] });
    render(h(Providers, null, h(Harness)));
    await waitFor(() => {
      expect(api).not.toBeNull();
    });
    await act(async () => {
      api?.askFromComponent("现在再看看");
    });
    expect(said).toEqual(["现在再看看"]);
    expect(fetchLogs.some((log) => log.method === "POST")).toBe(false);
  });

  test("paused thread keeps the row held when an older server answers queued:false", async () => {
    mod.applyInboxState("t-paused-old-server", {
      running: false,
      paused: true,
      items: [],
    });
    responder = (_url, method) => {
      if (method === "POST") return json({ queued: false });
      return json({ running: false, paused: true, items: [] });
    };
    const outcome = await mod.queueMessage(
      "t-paused-old-server",
      "暂停时发送",
      "p-old",
      { mode: "queue" },
    );
    expect(outcome).toBe("queued");
    const item = mod.queuedFor("t-paused-old-server")[0];
    expect(item?.status).toBe("held");
    expect(item?.deliveryMode).toBe("queue");
    expect(item?.holdReason).toBe("user_stop");
  });
});

describe("HOME-395 Bug 2 · idle queued items stay visible and do not fake an unanswered turn", () => {
  test("QueueDock shows a queued steer item when the thread is idle", () => {
    mod.applyInboxState("t-idle-queued", {
      running: false,
      items: [
        {
          id: "q-steer",
          status: "queued",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 1,
          message: { content: "空闲排队" },
        },
      ],
    });
    const items = mod.queuedFor("t-idle-queued");
    expect(
      mod
        .selectQueueDockItems(items, { includeQueued: true })
        .map((item) => item.id),
    ).toEqual(["q-steer"]);
    const view = render(
      h(
        Providers,
        null,
        h(mod.QueueDock, { threadId: "t-idle-queued", items }),
      ),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    expect(view.container.textContent).toContain("空闲排队");
  });

  test("ChatTranscript does not show an unanswered error while the inbox has queued items", () => {
    const view = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: false,
          messages: [userMsg("u-1", "在吗")],
          hasQueuedInbox: true,
        }),
      ),
    );
    expect(view.queryByTestId("transcript-error-bubble")).toBeNull();
  });

  test("useThreadInbox flushes a newly queued local item even without a retry", async () => {
    const fakeAgent = {
      agentId: "bot-1",
      messages: [] as Array<{ id: string; role: string; content: string }>,
      isRunning: false,
      subscribe: () => ({ unsubscribe: () => {} }),
      addMessage: (message: { id: string; role: string; content: string }) => {
        fakeAgent.messages.push(message);
      },
      setMessages: () => {},
      isCommandAccepted: () => false,
    };
    let runCalls = 0;
    responder = (_url, method, body) => {
      if (method === "POST")
        return json({
          queued: true,
          mode: "queue",
          status: "queued",
          messageId: body?.id,
        });
      return json({ running: false, items: [] });
    };
    function Harness() {
      mod.useThreadInbox(
        "t-flush-queued",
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
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await act(async () => {
      await mod.queueMessage("t-flush-queued", "排队消息", "q-own", {
        mode: "queue",
      });
    });
    await waitFor(
      () => {
        expect(runCalls).toBe(1);
      },
      { timeout: 3000 },
    );
  });
});

describe("HOME-397 P2 · retry, dispatch, clear_held, stopping and triage cleanup", () => {
  test("inboxSourceIdForRetry only returns paused ids", () => {
    expect(
      mod.inboxSourceIdForRetry({ id: "paused-1", status: "paused" }),
    ).toBe("paused-1");
    expect(
      mod.inboxSourceIdForRetry({ id: "held-1", status: "held" }),
    ).toBeUndefined();
    expect(
      mod.inboxSourceIdForRetry({ id: "failed-1", status: "failed" }),
    ).toBeUndefined();
  });

  test("clear_held removes only server clearedItems and restores the queue", async () => {
    mod.applyInboxState("t-clear", {
      running: true,
      paused: true,
      items: [
        {
          id: "h-1",
          status: "held",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          holdReason: "user_stop",
          message: { content: "保持一" },
        },
        {
          id: "h-2",
          status: "held",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 2,
          holdReason: "user_stop",
          message: { content: "保持二" },
        },
        {
          id: "q-1",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 3,
          message: { content: "排队" },
        },
      ],
    });
    responder = (_url, method) => {
      if (method === "PATCH")
        return json({ ok: true, clearedItems: [{ id: "h-1" }] });
      return json({
        running: true,
        paused: false,
        items: [
          {
            id: "h-2",
            status: "held",
            kind: "message",
            deliveryMode: "queue",
            queueOrder: 1,
            holdReason: "user_stop",
            message: { content: "保持二" },
          },
          {
            id: "q-1",
            status: "queued",
            kind: "message",
            deliveryMode: "queue",
            queueOrder: 2,
            message: { content: "排队" },
          },
        ],
      });
    };
    const res = await mod.patchInboxMessage("t-clear", {
      action: "clear_held",
    });
    expect(res.ok).toBe(true);
    expect(mod.queuedFor("t-clear").map((item) => item.id)).toEqual([
      "h-2",
      "q-1",
    ]);
    expect(fetchLogs.some((log) => log.method === "GET")).toBe(true);
  });

  test("stopping timeout keeps the row as failed instead of treating it as sent", async () => {
    responder = () =>
      json({ queued: false, stopping: true, messageId: "stop-1" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const outcome = await mod.queueMessage(
      "t-stop-timeout",
      "还在停止",
      "stop-1",
      {
        mode: "queue",
        signal: controller.signal,
      },
    );
    expect(outcome).toBe("failed");
    const item = mod.queuedFor("t-stop-timeout")[0];
    expect(item?.status).toBe("failed");
    expect(item?.error).toContain("上一轮仍在停止中");
  });

  test("server dispatch guard only clears for the matching run id", () => {
    mod.noteServerDispatch("t-dispatch", "run-1");
    mod.clearServerDispatch("t-dispatch", "run-old");
    expect(mod.serverDispatchPending("t-dispatch")).toBe(true);
    mod.clearServerDispatch("t-dispatch", "run-1");
    expect(mod.serverDispatchPending("t-dispatch")).toBe(false);
  });

  test("paused row with holdReason stays paused, not held", () => {
    mod.applyInboxState("t-paused-row", {
      running: true,
      paused: true,
      items: [
        {
          id: "p-1",
          status: "paused",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          holdReason: "user_stop",
          message: { content: "暂停" },
        },
      ],
    });
    expect(mod.queuedFor("t-paused-row")[0]?.status).toBe("paused");
  });

  test("QueueDock can collapse while held rows exist", () => {
    mod.applyInboxState("t-collapse", {
      running: true,
      paused: true,
      items: [
        {
          id: "h-1",
          status: "held",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          holdReason: "user_stop",
          message: { content: "保持一" },
        },
        {
          id: "h-2",
          status: "held",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 2,
          holdReason: "user_stop",
          message: { content: "保持二" },
        },
      ],
    });
    const items = mod.queuedFor("t-collapse");
    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "t-collapse", items })),
    );
    const dock = view.getByTestId("queue-dock");
    expect(dock.getAttribute("data-open")).toBe("false");
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    expect(dock.getAttribute("data-open")).toBe("true");
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    expect(dock.getAttribute("data-open")).toBe("false");
  });

  test("retryUnanswered skips a paused held supplement and targets the previous user turn", async () => {
    mod.applyInboxState("t-retry-target", {
      running: true,
      paused: true,
      items: [
        {
          id: "u-held",
          status: "paused",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "补充" },
        },
      ],
    });
    const agent = {
      messages: [userMsg("u-1", "原来的问题"), userMsg("u-held", "补充")],
      isRunning: false,
      setMessages: (next: Message[]) => {
        agent.messages = next;
      },
      captureStop: () => ({
        current: () => false,
        send: async () => ({ stopped: true }),
        detach: () => {},
      }),
    };
    const said: string[] = [];
    responder = (_url, method) => {
      if (method === "POST")
        return json({ removed: ["u-1"], revision: "rev-1" });
      return json({ running: false, items: [] });
    };
    const view = renderHook(() =>
      mod.useChannelStopResend({
        agentRef: { current: agent } as never,
        awaitingReply: { current: false },
        channel: {
          id: "ch-1",
          name: "bot",
          agentIds: ["a"],
          threadId: "t-retry-target",
          active: true,
          lastMessageAt: null,
        },
        modelQueryClient: createTestClient(),
        resendingRef: { current: false } as never,
        runtimeAgentId: "a",
        sayRef: {
          current: async (text: string) => {
            said.push(text);
            return "ok";
          },
        } as never,
        setRunError: () => {},
        stopRequestedRef: { current: false },
        syncControl: {
          current: {
            yieldForSend: async () => {},
            idleJoinInFlight: () => false,
          },
        } as never,
        turnFailure: { current: null },
        turnsRef: { current: 0 },
      }),
    );
    await act(async () => {
      await view.result.current.retryUnanswered();
    });
    const truncate = fetchLogs.find((log) => log.url.includes("/truncate"));
    expect(truncate?.body?.fromMessageId).toBe("u-1");
    expect(said).toEqual(["原来的问题"]);
    view.unmount();
  });

  test("regenerate keeps a steered message that the server preserved with the retried turn", async () => {
    const agent = {
      messages: [
        userMsg("u-1", "第一问"),
        { id: "a-1", role: "assistant", content: "第一答" } as Message,
        userMsg("u-steer", "插话"),
        { id: "a-2", role: "assistant", content: "第二答" } as Message,
      ],
      isRunning: false,
      setMessages: (next: Message[]) => {
        agent.messages = next;
      },
      captureStop: () => ({
        current: () => false,
        send: async () => ({ stopped: true }),
        detach: () => {},
      }),
    };
    const said: unknown[][] = [];
    responder = (_url, method) => {
      if (method === "POST")
        return json({
          removed: ["a-1", "a-2"],
          preserved: ["u-steer"],
          revision: "rev-keep",
        });
      return json({ running: false, items: [] });
    };
    const view = renderHook(() =>
      mod.useChannelStopResend({
        agentRef: { current: agent } as never,
        awaitingReply: { current: false },
        channel: {
          id: "ch-1",
          name: "bot",
          agentIds: ["a"],
          threadId: "t-regenerate-keep",
          active: true,
          lastMessageAt: null,
        },
        modelQueryClient: createTestClient(),
        resendingRef: { current: false } as never,
        runtimeAgentId: "a",
        sayRef: {
          current: async (...args: unknown[]) => {
            said.push(args);
            return "ok";
          },
        } as never,
        setRunError: () => {},
        stopRequestedRef: { current: false },
        syncControl: {
          current: {
            yieldForSend: async () => {},
            idleJoinInFlight: () => false,
          },
        } as never,
        turnFailure: { current: null },
        turnsRef: { current: 0 },
      }),
    );
    await act(async () => {
      await view.result.current.regenerate("a-1");
    });
    const truncate = fetchLogs.find((log) => log.url.includes("/truncate"));
    expect(truncate?.body).toMatchObject({
      fromMessageId: "a-1",
      mode: "regenerate",
    });
    expect(agent.messages.map((message) => message.id)).toEqual([
      "u-1",
      "u-steer",
    ]);
    expect(said).toHaveLength(1);
    expect(said[0]?.[0]).toBe("第一问");
    expect(said[0]?.[6]).toEqual({ parentId: "u-1", revision: "rev-keep" });
    view.unmount();
  });

  test("chisabot-send-paused forwards resolved skill instructions", async () => {
    mod.applyInboxState("t-skill", {
      running: true,
      paused: true,
      items: [
        {
          id: "p-skill",
          status: "paused",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: {
            content: "按技能做",
            metadata: { chisabotInbox: { skillIds: ["skill-1"] } },
          },
        },
      ],
    });
    const agent = {
      subscribe: () => ({ unsubscribe: () => {} }),
      messages: [],
      setMessages: () => {},
    };
    const view = renderHook(() =>
      mod.useChannelSayFail({
        agent: agent as never,
        agentRef: { current: agent } as never,
        assistantMessagesBeforeRun: { current: new Set() },
        awaitingReply: { current: false },
        channel: {
          id: "ch-1",
          name: "bot",
          agentIds: ["a"],
          threadId: "t-skill",
          active: true,
          lastMessageAt: null,
        },
        connectionDropped: { current: false },
        deliver: async () => "ok",
        joinGateSettledRef: { current: true },
        lastReportedReply: { current: null },
        modelQueryClient: createTestClient(),
        noteRunProgress: { current: () => {} },
        reconcileStoredTail: async () => {},
        reportRef: { current: () => {} },
        runEventSeenRef: { current: false },
        runtimeAgentId: "a",
        sendInFlightRef: { current: false },
        setRunError: () => {},
        setTurnsInFlight: () => {},
        skillCommands: [{ id: "skill-1", prompt: "按技能做" }],
        syncControl: {
          current: {
            idleJoinInFlight: () => false,
            yieldForSend: async () => {},
            suspend: () => () => {},
          },
        } as never,
        turnFailure: { current: null },
        turnsRef: { current: 0 },
      }),
    );
    const calls: unknown[][] = [];
    view.result.current.sayRef.current = (async (...args: unknown[]) => {
      calls.push(args);
      return "ok";
    }) as never;
    let accepted: (() => Promise<unknown>) | undefined;
    act(() => {
      window.dispatchEvent(
        new CustomEvent("chisabot-send-paused", {
          detail: {
            threadId: "t-skill",
            id: "p-skill",
            accept: (run: () => Promise<unknown>) => {
              accepted = run;
            },
          },
        }),
      );
    });
    expect(accepted).toBeTypeOf("function");
    await act(async () => {
      await accepted?.();
    });
    expect(calls[0]?.[0]).toBe("按技能做");
    expect(calls[0]?.[1]).toEqual(["按技能做"]);
    expect(calls[0]?.[4]).toBe("p-skill");
    view.unmount();
  });

  test("withdrawInboxItem clears pending persisted and raw triage entries", async () => {
    const fakeAgent = {
      agentId: "bot-1",
      messages: [] as Array<{ id: string; role: string; content: string }>,
      isRunning: false,
      isLiveTurnRunning: false,
      structuralVersion: () => 0,
      lastActivityTimestamp: () => 0,
      watchdogStop: () => () => {},
      isCommandAccepted: () => false,
      subscribe: () => ({ unsubscribe: () => {} }),
      addMessage: () => {},
      setMessages: () => {},
    };
    let api: ReturnType<typeof mod.useChannelInbox> | null = null;
    function Harness() {
      api = mod.useChannelInbox({
        agent: fakeAgent as never,
        agentRef: { current: fakeAgent } as never,
        channel: {
          id: "ch-1",
          name: "频道",
          agentIds: ["bot-1"],
          threadId: "t-withdraw",
          active: true,
          lastMessageAt: null,
        },
        keptVisibility: { get: () => true, subscribe: () => () => {} },
        modelQueryClient: createTestClient(),
        noteRunProgress: { current: () => {} } as never,
        onOpenSideChatRef: { current: undefined } as never,
        reconcileStoredTail: async () => {},
        runProgressAt: { current: 0 } as never,
        sayRef: { current: async () => "" } as never,
        sendInFlightRef: { current: false } as never,
        setRunsInFlight: () => {},
        setTurnsInFlight: () => {},
        skillCommands: [],
        stopRequestedRef: { current: false } as never,
        turnFailure: { current: null } as never,
        turnsInFlight: 0,
        turnsRef: { current: 0 } as never,
      });
      return null;
    }
    responder = (_url, method, body) => {
      if (method === "POST")
        return json({
          queued: true,
          mode: "smart",
          status: "queued",
          messageId: body?.id,
          committedAction: "queued",
          triage: {
            status: "revision",
            committedAction: "queued",
            messageId: body?.id,
          },
        });
      if (method === "PATCH") return json({ ok: true, withdrawn: true });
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
    await act(async () => {
      await getApi().queueToServer(
        { text: "撤回我", commandIds: [], attachments: [] } as never,
        "smart",
      );
    });
    const id = mod.queuedFor("t-withdraw")[0]?.id;
    expect(id).toBeTruthy();
    expect(getApi().rawTriageByMessageId.has(id ?? "")).toBe(true);
    act(() => {
      getApi().withdrawInboxItem(id ?? "");
    });
    expect(getApi().rawTriageByMessageId.has(id ?? "")).toBe(false);
    expect(getApi().pendingPersistedMessages.has(id ?? "")).toBe(false);
  });

  test("retrySavedDecision clears an unconfirmed queue submission but keeps command receipts", () => {
    const saved = {
      id: "k-1",
      attachment: { id: "att-1" },
      submission: { threadId: "t-1" },
    };
    const cleared = mod.retrySavedDecision(saved, false);
    expect(cleared.status).toBe("restore");
    if (cleared.status === "restore") {
      expect(cleared.clearedSubmission).toBe(true);
      expect("submission" in cleared.saved).toBe(false);
      expect(cleared.saved.attachment).toEqual(saved.attachment);
    }
    const accepted = mod.retrySavedDecision(saved, true);
    expect(accepted.status).toBe("accepted");
    const receipt = {
      id: "k-2",
      attachment: { id: "att-2" },
      submission: { threadId: "t-1", commandId: "cmd-1" },
    };
    const kept = mod.retrySavedDecision(receipt, false);
    expect(kept.status).toBe("restore");
    if (kept.status === "restore") {
      expect(kept.clearedSubmission).toBe(false);
      expect(kept.saved).toBe(receipt);
    }
  });

  test("demoteCurrentTurn falls back to say when the server answers send", async () => {
    const fakeAgent = {
      agentId: "bot-1",
      messages: [] as Array<{ id: string; role: string; content: string }>,
      isRunning: false,
      isLiveTurnRunning: false,
      structuralVersion: () => 0,
      lastActivityTimestamp: () => 0,
      watchdogStop: () => () => {},
      isCommandAccepted: () => false,
      subscribe: () => ({ unsubscribe: () => {} }),
      addMessage: () => {},
      setMessages: () => {},
    };
    const said: string[] = [];
    let api: ReturnType<typeof mod.useChannelInbox> | null = null;
    function Harness() {
      api = mod.useChannelInbox({
        agent: fakeAgent as never,
        agentRef: { current: fakeAgent } as never,
        channel: {
          id: "ch-1",
          name: "频道",
          agentIds: ["bot-1"],
          threadId: "t-demote",
          active: true,
          lastMessageAt: null,
        },
        keptVisibility: { get: () => true, subscribe: () => () => {} },
        modelQueryClient: createTestClient(),
        noteRunProgress: { current: () => {} } as never,
        onOpenSideChatRef: { current: undefined } as never,
        reconcileStoredTail: async () => {},
        runProgressAt: { current: 0 } as never,
        sayRef: {
          current: async (text: string) => {
            said.push(text);
            return "ok";
          },
        } as never,
        sendInFlightRef: { current: false } as never,
        setRunsInFlight: () => {},
        setTurnsInFlight: () => {},
        skillCommands: [],
        stopRequestedRef: { current: false } as never,
        turnFailure: { current: null } as never,
        turnsInFlight: 0,
        turnsRef: { current: 0 } as never,
      });
      return null;
    }
    responder = (_url, method) => {
      if (method === "POST") return json({ queued: false, status: "read" });
      return json({ running: false, items: [] });
    };
    render(h(Providers, null, h(Harness)));
    await waitFor(() => {
      expect(api).not.toBeNull();
    });
    await act(async () => {
      await api?.demoteCurrentTurn();
    });
    expect(said).toEqual(["把当前任务转入后台继续"]);
  });
});

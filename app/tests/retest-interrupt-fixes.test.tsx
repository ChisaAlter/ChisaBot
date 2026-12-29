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
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  PendingQuestion: typeof import("../src/components/approvals/pending-question").PendingQuestion;
  QueueDock: typeof import("../src/components/channels/composer/queue-dock").QueueDock;
  Toaster: typeof import("../src/components/ui/toast").Toaster;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
  applyInboxState: typeof import("../src/lib/conversations/thread-inbox").applyInboxState;
  queuedFor: typeof import("../src/lib/conversations/thread-inbox").queuedFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  restoredInboxTriageFor: typeof import("../src/lib/conversations/thread-inbox").restoredInboxTriageFor;
  turnHandoffsFor: typeof import("../src/lib/conversations/thread-inbox").turnHandoffsFor;
  rememberOwnMessage: typeof import("../src/lib/conversations/thread-inbox").rememberOwnMessage;
  reconcilePausedHold: typeof import("../src/lib/conversations/thread-inbox").reconcilePausedHold;
  unpauseThread: typeof import("../src/lib/conversations/thread-inbox").unpauseThread;
  isPausedHoldAdmissionError: typeof import("../src/lib/conversations/stopped-turn").isPausedHoldAdmissionError;
  useChannelControls: typeof import("../src/components/channels/channel-chat/use-channel-controls").useChannelControls;
  useChannelSayFail: typeof import("../src/components/channels/channel-chat/use-channel-say-fail").useChannelSayFail;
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

function Providers({
  children,
  client,
}: {
  children?: ReactNode;
  client?: QueryClient;
}) {
  return h(
    QueryClientProvider,
    { client: client ?? createTestClient() },
    h(mod.TooltipProvider, null, children),
  );
}

function userMsg(id: string, content: string): Message {
  return { id, role: "user", content } as Message;
}

function assistantMsg(id: string, content: string): Message {
  return { id, role: "assistant", content } as Message;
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
    transcript,
    pending,
    dock,
    toast,
    tooltip,
    inbox,
    stoppedTurn,
    controls,
    sayFail,
  ] = await Promise.all([
    import("../src/components/channels/chat-transcript"),
    import("../src/components/approvals/pending-question"),
    import("../src/components/channels/composer/queue-dock"),
    import("../src/components/ui/toast"),
    import("../src/components/ui/tooltip"),
    import("../src/lib/conversations/thread-inbox"),
    import("../src/lib/conversations/stopped-turn"),
    import("../src/components/channels/channel-chat/use-channel-controls"),
    import("../src/components/channels/channel-chat/use-channel-say-fail"),
  ]);
  mod = {
    ChatTranscript: transcript.ChatTranscript,
    PendingQuestion: pending.PendingQuestion,
    QueueDock: dock.QueueDock,
    Toaster: toast.Toaster,
    TooltipProvider: tooltip.TooltipProvider,
    applyInboxState: inbox.applyInboxState,
    queuedFor: inbox.queuedFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    restoredInboxTriageFor: inbox.restoredInboxTriageFor,
    turnHandoffsFor: inbox.turnHandoffsFor,
    rememberOwnMessage: inbox.rememberOwnMessage,
    reconcilePausedHold: inbox.reconcilePausedHold,
    unpauseThread: inbox.unpauseThread,
    isPausedHoldAdmissionError: stoppedTurn.isPausedHoldAdmissionError,
    useChannelControls: controls.useChannelControls,
    useChannelSayFail: sayFail.useChannelSayFail,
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

describe("HOME-395 retest Bug A · handoff restore after reload/reconnect", () => {
  test("unexpired localStorage handoff restores the restore pill after reload", () => {
    const expiresAt = Date.now() + 15_000;
    window.localStorage.setItem(
      "chisabot-turn-handoffs",
      JSON.stringify({
        "t-a1": {
          "u-old": {
            fromMessageId: "u-old",
            triggerMessageId: "u-new",
            kind: "interrupted",
            canRestoreToBackground: true,
            overrideExpiresAt: expiresAt,
            updatedAt: Date.now(),
          },
          "u-new": {
            fromMessageId: "u-old",
            triggerMessageId: "u-new",
            kind: "interrupted",
            canRestoreToBackground: true,
            overrideExpiresAt: expiresAt,
            updatedAt: Date.now(),
          },
        },
      }),
    );
    const handoffs = mod.turnHandoffsFor("t-a1");
    expect(handoffs.get("u-old")?.canRestoreToBackground).toBe(true);
    const view = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-old", "原任务"),
            assistantMsg("a-old", "正在处理"),
            userMsg("u-new", "改成新要求"),
            assistantMsg("a-new", "好的"),
          ],
          turnHandoffs: handoffs,
          onTriageOverride: () => {},
        }),
      ),
    );
    expect(view.getByTestId("turn-interrupted-marker").textContent).toContain(
      "已由下方新消息打断",
    );
    expect(view.getByTestId("turn-restore-bg-pill").textContent).toContain(
      "改放后台继续",
    );
  });

  test("GET /inbox restores answered interrupted triage and handoff pill without localStorage", () => {
    const expiresAt = Date.now() + 15_000;
    mod.applyInboxState("t-a2", {
      running: false,
      paused: true,
      items: [
        {
          id: "u-new",
          status: "answered",
          kind: "message",
          deliveryMode: "steer",
          queueOrder: 1,
          routeStrategy: "interrupt_steer",
          triageStatus: "revision",
          overrideEligible: true,
          overrideAction: "restore_interrupted_to_background",
          overrideExpiresAt: expiresAt,
          message: { content: "改成新要求" },
        },
      ],
    });
    const triage = mod.restoredInboxTriageFor("t-a2").get("u-new");
    expect(triage?.status).toBe("revision");
    expect(triage?.canOverride).toBe(true);
    expect(triage?.overrideAction).toBe("restore_interrupted_to_background");
    const handoff = mod.turnHandoffsFor("t-a2").get("u-new");
    expect(handoff?.kind).toBe("interrupted");
    expect(handoff?.canRestoreToBackground).toBe(true);
    expect(handoff?.overrideExpiresAt).toBe(expiresAt);

    const view = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-old", "原任务"),
            assistantMsg("a-old", "正在处理"),
            userMsg("u-new", "改成新要求"),
          ],
          turnHandoffs: mod.turnHandoffsFor("t-a2"),
          onTriageOverride: () => {},
        }),
      ),
    );
    expect(view.getByTestId("turn-restore-bg-pill").textContent).toContain(
      "改放后台继续",
    );
  });

  test("duplicate persisted handoff keys merge into one canonical record on load", () => {
    const expiresAt = Date.now() + 15_000;
    window.localStorage.setItem(
      "chisabot-turn-handoffs",
      JSON.stringify({
        "t-a3": {
          "u-old": {
            fromMessageId: "u-old",
            triggerMessageId: "u-new",
            kind: "interrupted",
            canRestoreToBackground: true,
            overrideExpiresAt: expiresAt,
            updatedAt: Date.now(),
          },
          "u-new": {
            fromMessageId: "u-old",
            triggerMessageId: "u-new",
            kind: "interrupted",
            canRestoreToBackground: false,
            updatedAt: Date.now(),
          },
        },
      }),
    );
    const handoffs = mod.turnHandoffsFor("t-a3");
    expect(handoffs.get("u-old")).toBe(handoffs.get("u-new"));
    expect(handoffs.get("u-new")?.canRestoreToBackground).toBe(true);
    expect(handoffs.get("u-new")?.overrideExpiresAt).toBe(expiresAt);
  });
});

describe("HOME-395 retest Bug B · answering a pending question while paused", () => {
  test("unpauses the thread before sending the answer and dismisses the card", async () => {
    const client = createTestClient();
    const questions = [
      {
        id: "q-paused",
        botId: "bot-1",
        threadId: "th-1",
        channelId: "ch-1",
        question: "你最喜欢的颜色是什么？",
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
    mod.applyInboxState("th-1", { running: false, paused: true, items: [] });
    const order: string[] = [];
    responder = (url, method, body) => {
      if (url.includes("/inbox") && method === "PATCH") {
        order.push(`patch:${String(body?.action)}`);
        return json({ ok: true, items: [] });
      }
      if (url.includes("/api/approvals/questions/q-paused/dismiss")) {
        order.push("dismiss");
        return json({ ok: true });
      }
      if (url.includes("/api/approvals")) {
        return json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions,
        });
      }
      if (url.includes("/api/agents")) return json({ agents: [] });
      return json({ ok: true });
    };
    const view = renderHook(
      () =>
        mod.useChannelControls({
          activity: { onActivity: () => () => {}, kick: () => {} },
          agent: {
            subscribe: () => ({ unsubscribe: () => {} }),
            messages: [],
            threadId: "th-1",
            isRunning: false,
          } as never,
          agentProfiles: [],
          agentRef: { current: {} } as never,
          canResend: true,
          channel: {
            id: "ch-1",
            name: "bot",
            agentIds: ["a"],
            threadId: "th-1",
            active: true,
            lastMessageAt: null,
          },
          chatBusy: false,
          coreNotReady: false,
          editAndResend: async () => {},
          heldView: { messages: [], stops: new Set() },
          historyNotice: null,
          isReady: true,
          needsSetup: false,
          regenerate: async () => {},
          restoring: false,
          retryHistoryRead: async () => true,
          runBoundedAgentTurn: async () => ({}) as never,
          runtimeAgentId: "a",
          say: async (text) => {
            order.push(`say:${text}`);
            return "ok";
          },
          selectBranchAction: async () => {},
          setRunError: () => {},
          setRunsInFlight: () => {},
          threadLive: false,
          turnFailure: { current: null },
          withdraw: async () => {},
        }),
      {
        wrapper: ({ children }) =>
          h(Providers, { client }, children as ReactNode),
      },
    );
    const noticeView = render(
      h(
        Providers,
        { client },
        view.result.current.notice,
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await noticeView.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "蓝色" } });
    fireEvent.click(noticeView.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(order).toContain("say:蓝色");
    });
    expect(order.indexOf("patch:unpause")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("patch:unpause")).toBeLessThan(
      order.indexOf("say:蓝色"),
    );
    expect(order).toContain("dismiss");
  });

  test("keeps the card and does not send when unpausing fails", async () => {
    const client = createTestClient();
    const questions = [
      {
        id: "q-paused-fail",
        botId: "bot-1",
        threadId: "th-1",
        channelId: "ch-1",
        question: "你最喜欢的颜色是什么？",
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
    mod.applyInboxState("th-1", { running: false, paused: true, items: [] });
    let said = 0;
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "PATCH")
        return json({ error: "boom" }, 500);
      if (url.includes("/api/approvals")) {
        return json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions,
        });
      }
      if (url.includes("/api/agents")) return json({ agents: [] });
      return json({ ok: true });
    };
    const view = renderHook(
      () =>
        mod.useChannelControls({
          activity: { onActivity: () => () => {}, kick: () => {} },
          agent: {
            subscribe: () => ({ unsubscribe: () => {} }),
            messages: [],
            threadId: "th-1",
            isRunning: false,
          } as never,
          agentProfiles: [],
          agentRef: { current: {} } as never,
          canResend: true,
          channel: {
            id: "ch-1",
            name: "bot",
            agentIds: ["a"],
            threadId: "th-1",
            active: true,
            lastMessageAt: null,
          },
          chatBusy: false,
          coreNotReady: false,
          editAndResend: async () => {},
          heldView: { messages: [], stops: new Set() },
          historyNotice: null,
          isReady: true,
          needsSetup: false,
          regenerate: async () => {},
          restoring: false,
          retryHistoryRead: async () => true,
          runBoundedAgentTurn: async () => ({}) as never,
          runtimeAgentId: "a",
          say: async () => {
            said += 1;
            return "ok";
          },
          selectBranchAction: async () => {},
          setRunError: () => {},
          setRunsInFlight: () => {},
          threadLive: false,
          turnFailure: { current: null },
          withdraw: async () => {},
        }),
      {
        wrapper: ({ children }) =>
          h(Providers, { client }, children as ReactNode),
      },
    );
    const noticeView = render(
      h(
        Providers,
        { client },
        view.result.current.notice,
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await noticeView.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "蓝色" } });
    fireEvent.click(noticeView.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("队列仍处于暂停状态");
    });
    expect(said).toBe(0);
    expect(noticeView.queryByTestId("pending-question-card")).not.toBeNull();
  });
});

describe("HOME-395 retest Bug C · held steer ownership", () => {
  test("a held steer item created by this device is not marked remote", () => {
    mod.rememberOwnMessage("m-own");
    mod.applyInboxState("t-c1", {
      running: false,
      paused: true,
      items: [
        {
          id: "m-own",
          status: "held",
          kind: "message",
          deliveryMode: "steer",
          holdReason: "user_stop",
          queueOrder: 1,
          message: { content: "蓝色" },
        },
      ],
    });
    const item = mod.queuedFor("t-c1").find((entry) => entry.id === "m-own");
    expect(item?.status).toBe("held");
    expect(item?.remote).toBeUndefined();
    const view = render(
      h(
        Providers,
        null,
        h(mod.QueueDock, { threadId: "t-c1", items: mod.queuedFor("t-c1") }),
      ),
    );
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    expect(view.getByTestId("queue-dock-item-m-own").textContent).not.toContain(
      "其他设备",
    );
  });

  test("reconcilePausedHold marks the sent message as own and reports a calm hold", async () => {
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "GET") {
        return json({
          running: false,
          paused: true,
          items: [
            {
              id: "m-race",
              status: "held",
              kind: "message",
              deliveryMode: "steer",
              holdReason: "user_stop",
              queueOrder: 1,
              message: { content: "竞态消息" },
            },
          ],
        });
      }
      return json({ ok: true });
    };
    const held = await mod.reconcilePausedHold("t-c2", "m-race");
    expect(held).toBe(true);
    const item = mod.queuedFor("t-c2").find((entry) => entry.id === "m-race");
    expect(item?.remote).toBeUndefined();
  });
});

describe("HOME-395 retest Bug D · calm paused/stopped admission instead of error card", () => {
  test("recognizes ADMISSION_FAILED and paused-hold messages", () => {
    expect(
      mod.isPausedHoldAdmissionError({
        code: "ADMISSION_FAILED",
        message: "消息已保存，但执行未能开始。",
      }),
    ).toBe(true);
    expect(
      mod.isPausedHoldAdmissionError(
        new Error("队列已暂停，消息已加入待继续队列。"),
      ),
    ).toBe(true);
    expect(
      mod.isPausedHoldAdmissionError(new Error("模型密钥无效")),
    ).toBe(false);
  });

  test("suppresses the error card when ADMISSION_FAILED lands in a paused hold", async () => {
    mod.applyInboxState("th-1", {
      running: false,
      paused: true,
      items: [
        {
          id: "m-1",
          status: "held",
          kind: "message",
          deliveryMode: "steer",
          holdReason: "user_stop",
          queueOrder: 1,
          message: { content: "竞态消息" },
        },
      ],
    });
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "GET") {
        return json({
          running: false,
          paused: true,
          items: [
            {
              id: "m-1",
              status: "held",
              kind: "message",
              deliveryMode: "steer",
              holdReason: "user_stop",
              queueOrder: 1,
              message: { content: "竞态消息" },
            },
          ],
        });
      }
      return json({ ok: true });
    };
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const agent = {
      subscribe: (next: Record<string, (arg?: unknown) => void>) => {
        Object.assign(handlers, next);
        return { unsubscribe: () => {} };
      },
      messages: [userMsg("m-1", "竞态消息")],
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
    act(() => {
      handlers.onRunErrorEvent?.({
        event: {
          code: "ADMISSION_FAILED",
          message: "消息已保存，但执行未能开始。",
        },
      });
    });
    await waitFor(() => {
      expect(fetchLogs.some((log) => log.url.includes("/inbox"))).toBe(true);
    });
    await waitFor(() => {
      expect(awaitingReply.current).toBe(false);
    });
    expect(errors).toEqual([]);
    view.unmount();
  });

  test("still reports ADMISSION_FAILED when the thread is not paused or held", async () => {
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "GET") {
        return json({ running: false, paused: false, items: [] });
      }
      return json({ ok: true });
    };
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const agent = {
      subscribe: (next: Record<string, (arg?: unknown) => void>) => {
        Object.assign(handlers, next);
        return { unsubscribe: () => {} };
      },
      messages: [userMsg("m-2", "普通消息")],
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
    act(() => {
      handlers.onRunErrorEvent?.({
        event: {
          code: "ADMISSION_FAILED",
          message: "消息已保存，但执行未能开始。",
        },
      });
    });
    await waitFor(() => {
      expect(errors).toContain("消息已保存，但执行未能开始。");
    });
    view.unmount();
  });
});

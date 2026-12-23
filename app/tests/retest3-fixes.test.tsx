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
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createElement as h } from "react";

type Modules = {
  PENDING_QUEUE_STORAGE_KEY: typeof import("../src/lib/conversations/thread-inbox").PENDING_QUEUE_STORAGE_KEY;
  applyInboxState: typeof import("../src/lib/conversations/thread-inbox").applyInboxState;
  hydrateQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").hydrateQueuedMessages;
  queuedFor: typeof import("../src/lib/conversations/thread-inbox").queuedFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  restoreQueue: typeof import("../src/lib/conversations/thread-inbox").restoreQueue;
  queueMessage: typeof import("../src/lib/conversations/thread-inbox").queueMessage;
  useChannelInbox: typeof import("../src/components/channels/channel-chat/use-channel-inbox").useChannelInbox;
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
) => Response | Promise<Response>;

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

function storedQueues(): Record<
  string,
  Array<{ id: string; status: string; text: string; [key: string]: unknown }>
> {
  const raw = window.localStorage.getItem(mod.PENDING_QUEUE_STORAGE_KEY);
  return raw ? JSON.parse(raw) : {};
}

function simulateReload() {
  mod.resetQueuedMessages({ clearPersistedPending: false });
  mod.hydrateQueuedMessages();
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [inbox, channelInbox] = await Promise.all([
    import("../src/lib/conversations/thread-inbox"),
    import("../src/components/channels/channel-chat/use-channel-inbox"),
  ]);
  mod = {
    PENDING_QUEUE_STORAGE_KEY: inbox.PENDING_QUEUE_STORAGE_KEY,
    applyInboxState: inbox.applyInboxState,
    hydrateQueuedMessages: inbox.hydrateQueuedMessages,
    queuedFor: inbox.queuedFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    restoreQueue: inbox.restoreQueue,
    queueMessage: inbox.queueMessage,
    useChannelInbox: channelInbox.useChannelInbox,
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
    return await responder(url, method, body);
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

describe("HOME-395 final retest 2 · Bug E durable local pending queue", () => {
  test("busy send retries queued:false until the server run is active instead of falling back to send", async () => {
    let posts = 0;
    responder = (url, method) => {
      if (method === "POST" && url.includes("/inbox")) {
        posts += 1;
        if (posts === 1) return json({ queued: false });
        return json({
          queued: true,
          mode: "queue",
          status: "held",
          messageId: "race-r1",
          holdReason: "user_stop",
        });
      }
      return json({ running: true, paused: false, items: [] });
    };
    const outcome = await mod.queueMessage(
      "t-race",
      "队列R1：请用一句话介绍西瓜。",
      "race-r1",
      { mode: "queue", awaitActiveMs: 400, parkWhenInactive: true },
    );
    expect(outcome).toBe("queued");
    expect(posts).toBe(2);
    const item = mod.queuedFor("t-race").find((row) => row.id === "race-r1");
    expect(item?.status).toBe("held");
    expect(item?.deliveryMode).toBe("queue");
    expect(mod.queuedFor("t-race")).toHaveLength(1);
  });

  test("an inactive busy send stays parked as a persisted queued row instead of vanishing on reload", async () => {
    let posts = 0;
    responder = (url, method) => {
      if (method === "POST" && url.includes("/inbox")) {
        posts += 1;
        return json({ queued: false });
      }
      return json({ running: false, paused: false, items: [] });
    };
    const outcome = await mod.queueMessage(
      "t-park",
      "队列R1：请用一句话介绍西瓜。",
      "park-r1",
      { mode: "queue", awaitActiveMs: 0, parkWhenInactive: true },
    );
    expect(outcome).toBe("queued");
    expect(posts).toBe(1);
    const item = mod.queuedFor("t-park").find((row) => row.id === "park-r1");
    expect(item?.status).toBe("queued");
    expect(item?.deliveryMode).toBe("queue");
    const persisted = storedQueues()["t-park"] ?? [];
    expect(persisted.map((row) => [row.id, row.status])).toEqual([
      ["park-r1", "queued"],
    ]);
  });

  test("without parkWhenInactive the legacy send fallback still clears the local row", async () => {
    responder = () => json({ queued: false });
    const outcome = await mod.queueMessage(
      "t-legacy",
      "空闲时回落正常发送",
      "legacy-1",
      { mode: "queue", awaitActiveMs: 0 },
    );
    expect(outcome).toBe("send");
    expect(mod.queuedFor("t-legacy")).toHaveLength(0);
    expect(storedQueues()["t-legacy"]).toBeUndefined();
  });

  test("a persisted sending row resumes with the same id after reload and does not duplicate admin rows", async () => {
    const threadId = "t-reload";
    window.localStorage.setItem(
      mod.PENDING_QUEUE_STORAGE_KEY,
      JSON.stringify({
        [threadId]: [
          {
            id: "pending-r1",
            text: "队列R1：请用一句话介绍西瓜。",
            status: "sending",
            deliveryMode: "queue",
            queueOrder: 1,
            at: Date.now(),
          },
        ],
      }),
    );
    let serverHasR1 = false;
    const heldR2 = {
      id: "held-r2",
      status: "held",
      kind: "message",
      deliveryMode: "queue",
      queueOrder: 2,
      holdReason: "user_stop",
      message: { content: "队列R2：请用一句话介绍草莓。" },
    };
    const heldR1 = {
      id: "pending-r1",
      status: "held",
      kind: "message",
      deliveryMode: "queue",
      queueOrder: 1,
      holdReason: "user_stop",
      message: { content: "队列R1：请用一句话介绍西瓜。" },
    };
    responder = (url, method, body) => {
      if (method === "POST" && url.includes("/inbox")) {
        serverHasR1 = true;
        return json({
          queued: true,
          mode: "queue",
          status: "held",
          messageId: body?.id,
          holdReason: "user_stop",
          queueOrder: 1,
        });
      }
      if (method === "GET" && url.includes("/inbox")) {
        return json({
          running: false,
          paused: true,
          items: serverHasR1 ? [heldR1, heldR2] : [heldR2],
        });
      }
      return json({ ok: true });
    };

    await mod.restoreQueue(threadId);
    await waitFor(() => {
      expect(
        mod
          .queuedFor(threadId)
          .find((row) => row.id === "pending-r1")?.status,
      ).toBe("held");
    });
    const postsAfterResume = fetchLogs.filter(
      (log) => log.method === "POST" && log.url.includes("/inbox"),
    );
    expect(postsAfterResume).toHaveLength(1);
    expect(postsAfterResume[0]?.body?.id).toBe("pending-r1");
    expect(postsAfterResume[0]?.body?.mode).toBe("queue");
    expect(mod.queuedFor(threadId).map((row) => row.id)).toEqual([
      "pending-r1",
      "held-r2",
    ]);
    expect(
      storedQueues()[threadId]?.find((row) => row.id === "pending-r1")?.status,
    ).toBe("held");

    simulateReload();
    await mod.restoreQueue(threadId);
    await waitFor(() => {
      expect(mod.queuedFor(threadId)).toHaveLength(2);
    });
    expect(mod.queuedFor(threadId).map((row) => row.id)).toEqual([
      "pending-r1",
      "held-r2",
    ]);
    expect(
      fetchLogs.filter(
        (log) => log.method === "POST" && log.url.includes("/inbox"),
      ),
    ).toHaveLength(1);
  });

  test("a stopped-winddown row parked as sending is persisted with mode and message content", async () => {
    const deferred: { resolve?: (response: Response) => void } = {};
    responder = (url, method) => {
      if (method === "POST" && url.includes("/inbox")) {
        return new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        });
      }
      return json({ ok: true });
    };
    const pending = mod.queueMessage(
      "t-winddown",
      {
        message: {
          id: "wind-r1",
          role: "user",
          content: "队列R1：请用一句话介绍西瓜。",
        },
        skillIds: ["skill-1"],
      },
      "wind-r1",
      { mode: "queue" },
    );
    await waitFor(() => {
      expect(deferred.resolve).toBeDefined();
    });
    const persisted = storedQueues()["t-winddown"] ?? [];
    expect(persisted.map((row) => [row.id, row.status, row.deliveryMode])).toEqual(
      [["wind-r1", "sending", "queue"]],
    );
    expect(
      (persisted[0]?.message as { content?: string } | undefined)?.content,
    ).toBe("队列R1：请用一句话介绍西瓜。");
    expect(persisted[0]?.skillIds).toEqual(["skill-1"]);
    deferred.resolve?.(
      json({
        queued: true,
        mode: "queue",
        status: "held",
        messageId: "wind-r1",
      }),
    );
    await pending;
  });
});

describe("HOME-395 final retest 2 · smart busy send reaches triage once the run is active", () => {
  test("useChannelInbox retries the inactive smart POST and keeps the triage response", async () => {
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
    let posts = 0;
    responder = (url, method, body) => {
      if (method === "POST" && url.includes("/inbox")) {
        posts += 1;
        if (posts === 1) return json({ queued: false });
        return json({
          queued: true,
          mode: "smart",
          status: "held",
          messageId: body?.id,
          committedAction: "steer_cut",
          steerAction: "cut",
          overrideEligible: true,
          overrideAction: "restore_interrupted_to_background",
          overrideExpiresAt: Date.now() + 15_000,
          triage: {
            status: "revision",
            action: "interrupt_steer",
            committedAction: "steer_cut",
            messageId: body?.id,
            confidence: 0.92,
          },
        });
      }
      return json({ running: true, paused: false, items: [] });
    };
    let api: ReturnType<typeof mod.useChannelInbox> | null = null;
    function Harness() {
      api = mod.useChannelInbox({
        agent: fakeAgent as never,
        agentRef: { current: fakeAgent } as never,
        channel: {
          id: "ch-smart",
          name: "频道",
          agentIds: ["bot-1"],
          threadId: "t-smart-race",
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
        turnsInFlight: 1,
        turnsRef: { current: 1 } as never,
      });
      return null;
    }
    render(
      h(QueryClientProvider, { client: createTestClient() }, h(Harness)),
    );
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
        { text: "请写一段约 1500 字的中文短文，主题是冬天的森林。", commandIds: [], attachments: [] } as never,
        "smart",
      );
    });
    expect(outcome).toBe("queued");
    expect(posts).toBe(2);
    const item = mod.queuedFor("t-smart-race")[0];
    expect(item?.status).toBe("held");
    expect(item?.deliveryMode).toBe("smart");
    const triage = getApi().rawTriageByMessageId.get(item?.id ?? "");
    expect(triage?.committedAction).toBe("steer_cut");
    expect(triage?.canOverride).toBe(true);
  });
});

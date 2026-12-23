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
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createElement as h } from "react";

type Modules = {
  PendingQuestion: typeof import("../src/components/approvals/pending-question").PendingQuestion;
  Toaster: typeof import("../src/components/ui/toast").Toaster;
  applyInboxState: typeof import("../src/lib/conversations/thread-inbox").applyInboxState;
  queuedFor: typeof import("../src/lib/conversations/thread-inbox").queuedFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  queueMessage: typeof import("../src/lib/conversations/thread-inbox").queueMessage;
  inboxPausedFor: typeof import("../src/lib/conversations/thread-inbox").inboxPausedFor;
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

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [pending, toast, inbox] = await Promise.all([
    import("../src/components/approvals/pending-question"),
    import("../src/components/ui/toast"),
    import("../src/lib/conversations/thread-inbox"),
  ]);
  mod = {
    PendingQuestion: pending.PendingQuestion,
    Toaster: toast.Toaster,
    applyInboxState: inbox.applyInboxState,
    queuedFor: inbox.queuedFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    queueMessage: inbox.queueMessage,
    inboxPausedFor: inbox.inboxPausedFor,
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

describe("HOME-395 final retest · Bug B paused question answers", () => {
  test("structured answer unpauses the paused thread before POSTing the answer", async () => {
    const client = createTestClient();
    const question = {
      id: "q-structured-paused",
      botId: "bot-1",
      threadId: "th-b-structured",
      channelId: "ch-b",
      question: "你最喜欢的颜色是什么？",
      why: "想听你本人说一句，不靠猜。",
      fields: [
        { id: "color", type: "text", label: "最喜欢的颜色", required: true },
      ],
      createdAt: "2026-12-23T00:00:00.000Z",
    };
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions: [question],
    });
    mod.applyInboxState("th-b-structured", {
      running: false,
      paused: true,
      items: [],
    });
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "PATCH")
        return json({ ok: true, items: [] });
      if (url.includes("/api/approvals/questions/q-structured-paused/respond"))
        return json({ id: "q-structured-paused", queued: true });
      if (url.includes("/api/approvals"))
        return json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions: [question],
        });
      if (url.includes("/api/agents")) return json({ agents: [] });
      return json({ ok: true });
    };
    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-b",
          busy: false,
        }),
        h(mod.Toaster, null),
      ),
    );
    const input = view.container.querySelector("input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "蓝色" } });
    fireEvent.submit(view.getByTestId("user-form-fields"));
    await waitFor(() => {
      expect(
        fetchLogs.some((log) =>
          log.url.includes(
            "/api/approvals/questions/q-structured-paused/respond",
          ),
        ),
      ).toBe(true);
    });
    const patchAt = fetchLogs.findIndex(
      (log) =>
        log.method === "PATCH" &&
        log.url.includes("/conversations/threads/th-b-structured/inbox"),
    );
    const respondAt = fetchLogs.findIndex((log) =>
      log.url.includes("/api/approvals/questions/q-structured-paused/respond"),
    );
    expect(patchAt).toBeGreaterThanOrEqual(0);
    expect(respondAt).toBeGreaterThan(patchAt);
    expect(fetchLogs[patchAt]?.body).toEqual({ action: "unpause" });
    expect(fetchLogs[respondAt]?.body).toEqual({
      response: "",
      answers: { color: "蓝色" },
    });
    expect(mod.inboxPausedFor("th-b-structured")).toBe(false);
  });

  test("free-text answer unpauses the paused thread before calling onAnswer", async () => {
    const client = createTestClient();
    const question = {
      id: "q-text-paused",
      botId: "bot-1",
      threadId: "th-b-text",
      channelId: "ch-b",
      question: "你最喜欢的颜色是什么？",
      createdAt: "2026-12-23T00:00:00.000Z",
    };
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions: [question],
    });
    mod.applyInboxState("th-b-text", {
      running: false,
      paused: true,
      items: [],
    });
    let logsAtAnswer = -1;
    let answered = "";
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "PATCH")
        return json({ ok: true, items: [] });
      if (url.includes("/api/approvals/questions/q-text-paused/dismiss"))
        return json({ id: "q-text-paused", dismissed: true });
      if (url.includes("/api/approvals"))
        return json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions: [question],
        });
      if (url.includes("/api/agents")) return json({ agents: [] });
      return json({ ok: true });
    };
    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-b",
          busy: false,
          onAnswer: async (response: string) => {
            logsAtAnswer = fetchLogs.length;
            answered = response;
          },
        }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "蓝色" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(answered).toBe("蓝色");
    });
    const patchAt = fetchLogs.findIndex(
      (log) =>
        log.method === "PATCH" &&
        log.url.includes("/conversations/threads/th-b-text/inbox"),
    );
    expect(patchAt).toBeGreaterThanOrEqual(0);
    expect(logsAtAnswer).toBeGreaterThan(patchAt);
    expect(fetchLogs[patchAt]?.body).toEqual({ action: "unpause" });
    expect(mod.inboxPausedFor("th-b-text")).toBe(false);
  });

  test("a failed unpause keeps the card closed answer path from sending and preserves paused state", async () => {
    const client = createTestClient();
    const question = {
      id: "q-text-unpause-fail",
      botId: "bot-1",
      threadId: "th-b-fail",
      channelId: "ch-b",
      question: "你最喜欢的颜色是什么？",
      createdAt: "2026-12-23T00:00:00.000Z",
    };
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions: [question],
    });
    mod.applyInboxState("th-b-fail", {
      running: false,
      paused: true,
      items: [],
    });
    let answered = 0;
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "PATCH")
        return json({ error: "boom" }, 500);
      if (url.includes("/api/approvals"))
        return json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions: [question],
        });
      if (url.includes("/api/agents")) return json({ agents: [] });
      return json({ ok: true });
    };
    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-b",
          busy: false,
          onAnswer: async () => {
            answered += 1;
          },
        }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "蓝色" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("队列仍处于暂停状态");
    });
    expect(answered).toBe(0);
    expect(mod.inboxPausedFor("th-b-fail")).toBe(true);
    expect(view.queryByTestId("pending-question-card")).not.toBeNull();
  });
});

describe("HOME-395 final retest · Bug E durable queued message during stop", () => {
  test("a message answered while stopping is kept as a held queue item instead of being lost", async () => {
    let posts = 0;
    responder = (url, method) => {
      if (url.includes("/inbox") && method === "POST") {
        posts += 1;
        if (posts === 1) {
          return json({
            queued: true,
            stopping: true,
            status: "held",
            mode: "queue",
            messageId: "stop-persist-1",
            holdReason: "user_stop",
          });
        }
        return json({
          queued: true,
          status: "held",
          mode: "queue",
          messageId: "stop-persist-1",
        });
      }
      return json({ ok: true });
    };
    const outcome = await mod.queueMessage(
      "t-stop-persist",
      "还在停止时发的消息",
      "stop-persist-1",
      { mode: "queue" },
    );
    expect(outcome).toBe("queued");
    expect(posts).toBe(2);
    const item = mod
      .queuedFor("t-stop-persist")
      .find((entry) => entry.id === "stop-persist-1");
    expect(item?.status).toBe("held");
    expect(item?.deliveryMode).toBe("queue");
  });
});

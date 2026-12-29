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
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";

type Modules = {
  QueueDock: typeof import("../src/components/channels/composer/queue-dock").QueueDock;
  selectQueueDockItems: typeof import("../src/components/channels/composer/queue-dock").selectQueueDockItems;
  holdReasonLabel: typeof import("../src/components/channels/composer/queue-dock").holdReasonLabel;
  ComposerActionButton: typeof import("../src/components/channels/composer/composer-action-button").ComposerActionButton;
  useComposerActionSections: typeof import("../src/components/channels/composer/use-composer-action-sections").useComposerActionSections;
  applyInboxState: typeof import("../src/lib/conversations/thread-inbox").applyInboxState;
  queuedFor: typeof import("../src/lib/conversations/thread-inbox").queuedFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  setBusySendMode: typeof import("../src/lib/chat/busy-send-mode").setBusySendMode;
  resetBusySendModeForTest: typeof import("../src/lib/chat/busy-send-mode").resetBusySendModeForTest;
  resolveBusySubmitMode: typeof import("../src/components/channels/composer/submission-policy").resolveBusySubmitMode;
  busyComposerPlaceholder: typeof import("../src/components/channels/composer/submission-policy").busyComposerPlaceholder;
  receiveComposerInputs: typeof import("../src/lib/chat/quote-event").receiveComposerInputs;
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
let nextPatchResponse: Record<string, unknown> = { ok: true, withdrawn: true };

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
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

  const [dock, actionBtn, actionSections, inbox, busyMode, policy, quoteEvent] =
    await Promise.all([
      import("../src/components/channels/composer/queue-dock"),
      import("../src/components/channels/composer/composer-action-button"),
      import("../src/components/channels/composer/use-composer-action-sections"),
      import("../src/lib/conversations/thread-inbox"),
      import("../src/lib/chat/busy-send-mode"),
      import("../src/components/channels/composer/submission-policy"),
      import("../src/lib/chat/quote-event"),
    ]);

  mod = {
    QueueDock: dock.QueueDock,
    selectQueueDockItems: dock.selectQueueDockItems,
    holdReasonLabel: dock.holdReasonLabel,
    ComposerActionButton: actionBtn.ComposerActionButton,
    useComposerActionSections: actionSections.useComposerActionSections,
    applyInboxState: inbox.applyInboxState,
    queuedFor: inbox.queuedFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    setBusySendMode: busyMode.setBusySendMode,
    resetBusySendModeForTest: busyMode.resetBusySendModeForTest,
    resolveBusySubmitMode: policy.resolveBusySubmitMode,
    busyComposerPlaceholder: policy.busyComposerPlaceholder,
    receiveComposerInputs: quoteEvent.receiveComposerInputs,
  };
});

beforeEach(() => {
  fetchLogs = [];
  nextPatchResponse = { ok: true, withdrawn: true };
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
    return new Response(JSON.stringify(nextPatchResponse), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  mod.resetQueuedMessages();
  mod.resetBusySendModeForTest();
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  mod.resetQueuedMessages();
  mod.resetBusySendModeForTest();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (registeredHere) GlobalRegistrator.unregister();
});

describe("QueueDock", () => {
  test("returns null when empty and shows a light queued hint that expands to edit/promote for 1 queued item", async () => {
    const emptyView = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "thread-1" })),
    );
    expect(emptyView.queryByTestId("queue-dock")).toBeNull();
    emptyView.unmount();

    mod.applyInboxState("thread-1", {
      running: true,
      items: [
        {
          id: "q-1",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "等下帮我把单测补全" },
        },
      ],
    });

    const attached: Array<[string, string | undefined]> = [];
    nextPatchResponse = {
      ok: true,
      dispatched: true,
      nextRunId: "run-promoted-1",
      commandId: "cmd-promoted-1",
    };

    const view = render(
      h(
        Providers,
        null,
        h(mod.QueueDock, {
          threadId: "thread-1",
          onAttachNextRun: (nextRunId, commandId) => {
            attached.push([nextRunId, commandId]);
          },
        }),
      ),
    );

    expect(view.getByTestId("queue-dock")).toBeTruthy();
    const toggle = view.getByTestId("queue-dock-toggle");
    expect(toggle.textContent).toContain("已排队，稍后发送");
    expect(view.queryByTestId("queue-dock-item-q-1")).toBeNull();
    fireEvent.click(toggle);
    expect(view.getByTestId("queue-dock-item-q-1").textContent).toContain(
      "等下帮我把单测补全",
    );

    // Inline edit + Enter saves via PATCH { action: "edit" }
    fireEvent.click(view.getByTestId("queue-dock-edit-q-1"));
    const input = view.getByTestId("queue-dock-edit-input-q-1") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "等下顺便跑一下 lint" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });

    const editReq = fetchLogs.find((log) => log.body?.action === "edit");
    expect(editReq?.method).toBe("PATCH");
    expect(editReq?.body).toEqual({
      id: "q-1",
      action: "edit",
      text: "等下顺便跑一下 lint",
    });

    // Click 立刻发送 -> PATCH { action: "promote_now" } + attachNextRun
    fireEvent.click(view.getByTestId("queue-dock-promote-q-1"));
    await act(async () => {
      await Promise.resolve();
    });

    const promoteReq = fetchLogs.find(
      (log) => log.body?.action === "promote_now",
    );
    expect(promoteReq?.body).toEqual({ id: "q-1", action: "promote_now" });
    expect(attached).toEqual([["run-promoted-1", "cmd-promoted-1"]]);
  });

  test("renders collapsible multi-row list for 2+ items supporting reorder and remove", async () => {
    mod.applyInboxState("thread-2", {
      running: true,
      items: [
        {
          id: "q-a",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "第一条排队消息" },
        },
        {
          id: "q-b",
          status: "queued",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 2,
          message: { content: "第二条排队消息" },
        },
      ],
    });

    const view = render(
      h(Providers, null, h(mod.QueueDock, { threadId: "thread-2" })),
    );

    const toggle = view.getByTestId("queue-dock-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("已排队 2 条，稍后发送");
    expect(view.queryByTestId("queue-dock-item-q-a")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(view.getByTestId("queue-dock-item-q-a")).toBeTruthy();
    expect(view.getByTestId("queue-dock-item-q-b")).toBeTruthy();

    // Move second item up -> toIndex: 0
    fireEvent.click(view.getByTestId("queue-dock-up-q-b"));
    await act(async () => {
      await Promise.resolve();
    });

    const moveReq = fetchLogs.find((log) => log.body?.action === "move");
    expect(moveReq?.body).toEqual({ id: "q-b", action: "move", toIndex: 0 });
    expect(mod.queuedFor("thread-2").map((item) => item.id)).toEqual([
      "q-b",
      "q-a",
    ]);

    // Remove first item
    fireEvent.click(view.getByTestId("queue-dock-remove-q-b"));
    await act(async () => {
      await Promise.resolve();
    });
    const removeReq = fetchLogs.find((log) => log.body?.action === "remove");
    expect(removeReq?.body).toEqual({ id: "q-b", action: "remove" });
    expect(mod.queuedFor("thread-2").map((item) => item.id)).toEqual(["q-a"]);
  });

  test("renders calm held banner with hold_reason and wires resume_queue / clear_held cleanly", async () => {
    mod.applyInboxState("thread-held", {
      running: false,
      paused: true,
      items: [
        {
          id: "q-held-1",
          status: "held",
          holdReason: "user_stop",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "停止后保留的待发消息" },
        },
      ],
    });

    const attached: string[] = [];
    nextPatchResponse = { ok: true, dispatched: true, nextRunId: "run-resumed-1" };

    const view = render(
      h(
        Providers,
        null,
        h(mod.QueueDock, {
          threadId: "thread-held",
          onAttachNextRun: (id) => attached.push(id),
        }),
      ),
    );

    const banner = view.getByTestId("queue-dock-held-banner");
    expect(banner.textContent).toContain("已暂停自动回复 · 队列 1 条");
    expect(mod.holdReasonLabel("run_error")).toContain("上一轮未完成");

    fireEvent.click(view.getByTestId("queue-dock-resume"));
    await act(async () => {
      await Promise.resolve();
    });

    const resumeReq = fetchLogs.find(
      (log) => log.body?.action === "resume_queue",
    );
    expect(resumeReq?.body).toEqual({ action: "resume_queue" });
    expect(attached).toEqual(["run-resumed-1"]);

    // Re-seed held item and verify clear_held
    mod.applyInboxState("thread-held", {
      running: false,
      paused: true,
      items: [
        {
          id: "q-held-2",
          status: "held",
          holdReason: "run_error",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "出错后保留的消息" },
        },
      ],
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      view.getByTestId("queue-dock-held-banner").textContent,
    ).toContain("已暂停自动回复 · 队列 1 条");
    fireEvent.click(view.getByTestId("queue-dock-toggle"));
    fireEvent.click(view.getByTestId("queue-dock-clear-held"));
    await act(async () => {
      await Promise.resolve();
    });
    const clearReq = fetchLogs.find((log) => log.body?.action === "clear_held");
    expect(clearReq?.body).toEqual({ action: "clear_held" });
    expect(mod.queuedFor("thread-held")).toHaveLength(0);
  });

  test("paused banner keeps a compact single-line summary with the queue count", () => {
    mod.applyInboxState("thread-held-count", {
      running: false,
      paused: true,
      items: [
        {
          id: "q-count-1",
          status: "held",
          holdReason: "run_error",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 1,
          message: { content: "第一条" },
        },
        {
          id: "q-count-2",
          status: "held",
          holdReason: "run_error",
          kind: "message",
          deliveryMode: "queue",
          queueOrder: 2,
          message: { content: "第二条" },
        },
      ],
    });
    const view = render(
      h(
        Providers,
        null,
        h(mod.QueueDock, { threadId: "thread-held-count" }),
      ),
    );
    const banner = view.getByTestId("queue-dock-held-banner");
    expect(banner.textContent).toContain("已暂停自动回复 · 队列 2 条");
    expect(banner.textContent).not.toContain("已停止当前回复");
  });

  test("preserves unsaved inline edit to composer draft if the row is claimed mid-edit", async () => {
    const prevPath = window.location.pathname;
    window.history.pushState({}, "", "/channel/ch-race");
    const prefills: string[] = [];
    const sub = mod.receiveComposerInputs({
      targetPath: "/channel/ch-race",
      active: () => true,
      consume: (input) => {
        if (input.kind === "prefill") prefills.push(input.text);
      },
    });
    try {
      mod.applyInboxState("thread-race", {
        running: true,
        items: [
          {
            id: "q-race",
            status: "queued",
            kind: "message",
            deliveryMode: "queue",
            message: { content: "原始排队内容" },
          },
        ],
      });

      const view = render(
        h(Providers, null, h(mod.QueueDock, { threadId: "thread-race" })),
      );
      fireEvent.click(view.getByTestId("queue-dock-toggle"));
      fireEvent.click(view.getByTestId("queue-dock-edit-q-race"));
      const input = view.getByTestId(
        "queue-dock-edit-input-q-race",
      ) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "尚未保存的补充修改" } });

      // Simulate server claiming the row before user pressed Enter
      act(() => {
        mod.applyInboxState("thread-race", { running: true, items: [] });
      });

      expect(prefills).toEqual(["尚未保存的补充修改"]);
    } finally {
      sub.dispose();
      window.history.pushState({}, "", prevPath || "/");
    }
  });

  test("selectQueueDockItems excludes live smart items and keeps queue/held/failed items", () => {
    const selected = mod.selectQueueDockItems([
      { id: "smart-1", text: "立刻打断", status: "sending", deliveryMode: "smart", at: 1 },
      { id: "queue-1", text: "排队一", status: "queued", deliveryMode: "queue", at: 2 },
      { id: "held-1", text: "暂停一", status: "held", deliveryMode: "queue", at: 3 },
      { id: "worker-1", text: "后台汇报", status: "queued", kind: "worker_result", at: 4 },
    ]);
    expect(selected.map((item) => item.id)).toEqual(["queue-1", "held-1"]);
  });

  test("ComposerActionButton renders distinct queue-insert vs direct-insert states", () => {
    const queueView = render(
      h(mod.ComposerActionButton, {
        actionClassName: "glass-composer-send",
        canSend: true,
        preventFocusLoss: () => {},
        sendLabel: "加入待发队列",
        sendTitle: "加入队列 (Enter) · ⌘↵ 直接插话",
        state: "queue-insert",
      }),
    );
    const btn = queueView.getByTestId("composer-send");
    expect(btn.getAttribute("data-action-state")).toBe("queue-insert");
    expect(btn.getAttribute("aria-label")).toBe("加入待发队列");
    expect(btn.getAttribute("title")).toContain("⌘↵");
    queueView.unmount();

    const smartView = render(
      h(mod.ComposerActionButton, {
        actionClassName: "glass-composer-send",
        canSend: true,
        preventFocusLoss: () => {},
        sendLabel: "立即发送（智能打断或转后台）",
        sendTitle: "直接发送 (Enter) · ⌘↵ 改为排队",
        state: "direct-insert",
      }),
    );
    expect(
      smartView.getByTestId("composer-send").getAttribute("data-action-state"),
    ).toBe("direct-insert");
  });
});

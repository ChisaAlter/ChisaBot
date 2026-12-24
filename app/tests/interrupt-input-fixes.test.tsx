import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { createElement as h, type ReactNode, useRef } from "react";

type Mods = {
  PendingQuestion: typeof import("../src/components/approvals/pending-question").PendingQuestion;
  Composer: typeof import("../src/components/channels/composer").Composer;
  StatusCheckOverlayRow: typeof import("../src/components/channels/transcript/transcript-rows").StatusCheckOverlayRow;
  useComposerFileRestore: typeof import("../src/components/channels/composer/use-composer-file-restore").useComposerFileRestore;
  useChannelStopResend: typeof import("../src/components/channels/channel-chat/use-channel-stop-resend").useChannelStopResend;
  useChannelControls: typeof import("../src/components/channels/channel-chat/use-channel-controls").useChannelControls;
  queueMessage: typeof import("../src/lib/conversations/thread-inbox").queueMessage;
  queuedFor: typeof import("../src/lib/conversations/thread-inbox").queuedFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  draftFilesRejected: typeof import("../src/lib/chat/ui-memory").draftFilesRejected;
  listenDraftFileSubmissions: typeof import("../src/lib/chat/ui-memory").listenDraftFileSubmissions;
  listenDraftFilesRejected: typeof import("../src/lib/chat/ui-memory").listenDraftFilesRejected;
  resetUiMemory: typeof import("../src/lib/chat/ui-memory").resetUiMemory;
  flushUiMemory: typeof import("../src/lib/chat/ui-memory").flushUiMemory;
  threadUi: typeof import("../src/lib/chat/ui-memory").threadUi;
  setDraftFileAccount: typeof import("../src/lib/chat/ui-memory").setDraftFileAccount;
  clearComposerInputs: typeof import("../src/lib/chat/quote-event").clearComposerInputs;
  resetBusySendModeForTest: typeof import("../src/lib/chat/busy-send-mode").resetBusySendModeForTest;
  resetToastsForTest: typeof import("../src/components/ui/toast").resetToastsForTest;
  Toaster: typeof import("../src/components/ui/toast").Toaster;
  SendDeliveryUnknownError: typeof import("../src/lib/conversations/connection-drop").SendDeliveryUnknownError;
  shouldStopOnGlobalEscape: typeof import("../src/lib/conversations/held-supplements").shouldStopOnGlobalEscape;
  useHotkey: typeof import("../src/lib/hotkeys/use-hotkey").useHotkey;
};

let mod: Mods;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
let fetchLogs: Array<{
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}> = [];
let fetchResponder: (
  url: string,
  method: string,
  body: Record<string, unknown> | null,
) => Response | Promise<Response> = () => Response.json({ ok: true });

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
    children,
  );
}

beforeAll(async () => {
  const [
    pq,
    composer,
    rows,
    fileRestore,
    stopResend,
    controls,
    inbox,
    uiMemory,
    quoteEvent,
    busyMode,
    toast,
    drop,
    held,
    hotkey,
  ] = await Promise.all([
    import("../src/components/approvals/pending-question"),
    import("../src/components/channels/composer"),
    import("../src/components/channels/transcript/transcript-rows"),
    import("../src/components/channels/composer/use-composer-file-restore"),
    import("../src/components/channels/channel-chat/use-channel-stop-resend"),
    import("../src/components/channels/channel-chat/use-channel-controls"),
    import("../src/lib/conversations/thread-inbox"),
    import("../src/lib/chat/ui-memory"),
    import("../src/lib/chat/quote-event"),
    import("../src/lib/chat/busy-send-mode"),
    import("../src/components/ui/toast"),
    import("../src/lib/conversations/connection-drop"),
    import("../src/lib/conversations/held-supplements"),
    import("../src/lib/hotkeys/use-hotkey"),
  ]);
  mod = {
    PendingQuestion: pq.PendingQuestion,
    Composer: composer.Composer,
    StatusCheckOverlayRow: rows.StatusCheckOverlayRow,
    useComposerFileRestore: fileRestore.useComposerFileRestore,
    useChannelStopResend: stopResend.useChannelStopResend,
    useChannelControls: controls.useChannelControls,
    queueMessage: inbox.queueMessage,
    queuedFor: inbox.queuedFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    draftFilesRejected: uiMemory.draftFilesRejected,
    listenDraftFileSubmissions: uiMemory.listenDraftFileSubmissions,
    listenDraftFilesRejected: uiMemory.listenDraftFilesRejected,
    resetUiMemory: uiMemory.resetUiMemory,
    flushUiMemory: uiMemory.flushUiMemory,
    threadUi: uiMemory.threadUi,
    setDraftFileAccount: uiMemory.setDraftFileAccount,
    clearComposerInputs: quoteEvent.clearComposerInputs,
    resetBusySendModeForTest: busyMode.resetBusySendModeForTest,
    resetToastsForTest: toast.resetToastsForTest,
    Toaster: toast.Toaster,
    SendDeliveryUnknownError: drop.SendDeliveryUnknownError,
    shouldStopOnGlobalEscape: held.shouldStopOnGlobalEscape,
    useHotkey: hotkey.useHotkey,
  };
});

beforeEach(() => {
  fetchLogs = [];
  fetchResponder = () => Response.json({ ok: true });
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
    return fetchResponder(url, method, body);
  }) as unknown as typeof fetch;
  mod.resetQueuedMessages();
  mod.resetToastsForTest();
  mod.clearComposerInputs();
  mod.resetUiMemory();
  mod.setDraftFileAccount("acc-input");
  mod.resetBusySendModeForTest();
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  mod.resetQueuedMessages();
  mod.resetToastsForTest();
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("F11 PendingQuestion answer ordering", () => {
  test("keeps the card and typed answer when onAnswer rejects, and never dismisses first", async () => {
    const client = createTestClient();
    let questions = [
      {
        id: "q-1",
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
    fetchResponder = (url) => {
      if (url.includes("/api/approvals/questions/q-1/dismiss")) {
        questions = [];
        return Response.json({ ok: true });
      }
      if (url.includes("/api/approvals")) {
        return Response.json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions,
        });
      }
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      return Response.json({ ok: true });
    };
    const events: string[] = [];
    const view = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-1",
          onAnswer: async () => {
            events.push("onAnswer");
            throw new Error("机器人仍在处理另一个请求。请等待或先停止该任务。");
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
      expect(events).toEqual(["onAnswer"]);
    });
    await waitFor(() => {
      expect(document.body.textContent).toContain("机器人仍在处理另一个请求");
    });
    expect(fetchLogs.some((l) => l.url.includes("/dismiss"))).toBe(false);
    expect(textarea.value).toBe("我选方案甲");
    expect(view.queryByTestId("pending-question-card")).not.toBeNull();
  });

  test("dismisses only after onAnswer resolves and clears the textarea on success", async () => {
    const client = createTestClient();
    let questions = [
      {
        id: "q-2",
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
    const events: string[] = [];
    fetchResponder = (url) => {
      if (url.includes("/api/approvals/questions/q-2/dismiss")) {
        events.push("dismiss");
        questions = [];
        return Response.json({ ok: true });
      }
      if (url.includes("/api/approvals")) {
        return Response.json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions,
        });
      }
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      return Response.json({ ok: true });
    };
    const view = render(
      h(
        Providers,
        { client },
        h(mod.PendingQuestion, {
          channelId: "ch-1",
          onAnswer: async () => {
            events.push("onAnswer");
          },
        }),
        h(mod.Toaster, null),
      ),
    );
    const textarea = (await view.findByLabelText(
      "你的回答",
    )) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "我选方案乙" } });
    fireEvent.click(view.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(events).toEqual(["onAnswer", "dismiss"]);
    });
    await waitFor(() => {
      expect(textarea.value).toBe("");
    });
    await waitFor(() => {
      expect(view.queryByTestId("pending-question-card")).toBeNull();
    });
  });

  test("refuses to answer while the thread is live (external run) and keeps the card", async () => {
    const client = createTestClient();
    const questions = [
      {
        id: "q-3",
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
    fetchResponder = (url) => {
      if (url.includes("/api/approvals")) {
        return Response.json({
          enabled: true,
          requests: [],
          rules: [],
          teamRules: [],
          questions,
        });
      }
      if (url.includes("/api/agents")) return Response.json({ agents: [] });
      return Response.json({ ok: true });
    };
    let said = 0;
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
          threadLive: true,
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
    fireEvent.change(textarea, { target: { value: "我选方案丙" } });
    fireEvent.click(noticeView.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(document.body.textContent).toContain("机器人仍在处理另一个请求");
    });
    expect(said).toBe(0);
    expect(textarea.value).toBe("我选方案丙");
    expect(noticeView.queryByTestId("pending-question-card")).not.toBeNull();
  });
});

describe("F12 attachment submission and uncertain draft recovery", () => {
  test("queueMessage clears the submission marker on a definite HTTP failure", async () => {
    const submissions: Array<{ ids: readonly string[]; submission: unknown }> =
      [];
    const rejected: string[][] = [];
    const offSub = mod.listenDraftFileSubmissions(async (ids, submission) => {
      submissions.push({ ids, submission });
    });
    const offRej = mod.listenDraftFilesRejected((ids) => {
      rejected.push([...ids]);
    });
    fetchResponder = () => Response.json({ error: "boom" }, { status: 500 });
    try {
      const outcome = await mod.queueMessage(
        "thread-fail",
        {
          message: {
            id: "m-1",
            role: "user",
            content: [
              { type: "text", text: "带图的消息" },
              { type: "image", metadata: { attachmentId: "att-1" } },
            ],
          } as never,
        },
        "m-1",
        { mode: "queue" },
      );
      expect(outcome).toBe("failed");
      expect(submissions.map((s) => s.ids)).toEqual([["att-1"]]);
      expect(rejected).toEqual([["att-1"]]);
      expect(mod.queuedFor("thread-fail")[0]?.status).toBe("failed");
    } finally {
      offSub();
      offRej();
    }
  });

  test("queueMessage keeps the submission marker when delivery is uncertain (network error)", async () => {
    const rejected: string[][] = [];
    const offRej = mod.listenDraftFilesRejected((ids) => {
      rejected.push([...ids]);
    });
    fetchResponder = () => {
      throw new TypeError("network down");
    };
    try {
      const outcome = await mod.queueMessage(
        "thread-uncertain",
        {
          message: {
            id: "m-2",
            role: "user",
            content: [
              { type: "text", text: "不确定的消息" },
              { type: "image", metadata: { attachmentId: "att-2" } },
            ],
          } as never,
        },
        "m-2",
        { mode: "queue" },
      );
      expect(outcome).toBe("failed");
      expect(rejected).toEqual([]);
    } finally {
      offRej();
    }
  });

  test("draftFilesRejected clears the persisted submission marker on the matching file draft", async () => {
    const fileDraft = {
      current: new Map([
        [
          "k-1",
          {
            id: "k-1",
            file: new File(["x"], "a.png", { type: "image/png" }),
            attachment: {
              id: "k-1",
              kind: "image",
              name: "a.png",
              status: "ready",
              metadata: { attachmentId: "att-1" },
            },
            submission: { threadId: "thread-1" },
          },
        ],
      ]),
    } as never;
    let persisted = 0;
    function Harness() {
      const acceptedDuringRestore = useRef(new Set<string>());
      const accountIdRef = useRef<string | null>("acc-input");
      const fileDraftReadKey = useRef<string | null>("draft-1");
      const lastSeenDraftKey = useRef<string | undefined>("draft-1");
      const removedDuringRestore = useRef(new Set<string>());
      const restoringFiles = useRef(false);
      const stagedCount = useRef(0);
      const uploadedChatFiles = useRef(new Set<string>());
      const uploadedRows = useRef(new Set<string>());
      const stageFilesRef = useRef(async () => {});
      mod.useComposerFileRestore({
        acceptedDuringRestore,
        accountId: "acc-input",
        accountIdRef,
        attachments: [],
        canAttach: true,
        conversationScope: null,
        draftKey: "draft-1",
        ensurePreviewUrl: () => {},
        fileDraft,
        fileDraftReadKey,
        lastSeenDraftKey,
        persistFileDraft: async () => {
          persisted += 1;
        },
        removedDuringRestore,
        reportFileStorageError: () => {},
        restoreAttachments: () => {},
        restoringFiles,
        revokeAllPreviewUrls: () => {},
        revokePreviewUrl: () => {},
        saveFileDraft: () => {},
        setFailedUploads: () => {},
        stageFilesRef,
        stagedCount,
        uploadIdentity: {
          assign: () => "k-1",
          keyOfFile: () => "k-1",
          forget: () => {},
          bind: () => {},
          keyOf: () => "k-1",
          restore: () => {},
        },
        uploadedChatFiles,
        uploadedRows,
      });
      return null;
    }
    render(h(Harness, null));
    act(() => {
      mod.draftFilesRejected([
        { type: "image", metadata: { attachmentId: "att-1" } },
      ]);
    });
    await waitFor(() => {
      expect(
        (
          fileDraft as { current: Map<string, { submission?: unknown }> }
        ).current.get("k-1")?.submission,
      ).toBeUndefined();
    });
    expect(persisted).toBeGreaterThan(0);
  });

  test("uncertain send failure persists the restored text as a draft and survives remount", async () => {
    const typeInto = (editor: HTMLElement, text: string) => {
      act(() => {
        editor.textContent = text;
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        fireEvent.input(editor);
      });
    };
    const view = render(
      h(
        Providers,
        null,
        h(mod.Composer, {
          compact: true,
          conversation: true,
          draftKey: "ch-uncertain",
          onSubmit: async () => {
            throw new mod.SendDeliveryUnknownError("消息是否送达尚未确认");
          },
        }),
      ),
    );
    const editor = view.container.querySelector<HTMLElement>(
      '[contenteditable="true"]',
    ) as HTMLElement;
    typeInto(editor, "不确定是否发出的消息");
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => {
      expect(editor.textContent).toContain("不确定是否发出的消息");
    });
    act(() => {
      mod.flushUiMemory();
    });
    expect(mod.threadUi("ch-uncertain")?.draft).toBeDefined();
    view.unmount();
    const remount = render(
      h(
        Providers,
        null,
        h(mod.Composer, {
          compact: true,
          conversation: true,
          draftKey: "ch-uncertain",
          onSubmit: async () => {},
        }),
      ),
    );
    const editor2 = remount.container.querySelector<HTMLElement>(
      '[contenteditable="true"]',
    ) as HTMLElement;
    await waitFor(() => {
      expect(editor2.textContent ?? "").toContain("不确定是否发出的消息");
    });
  });
});

describe("F13 stop-and-retry waits for the stop to finish", () => {
  test("stopTask resolves only after the stop request is accepted and the turn is idle", async () => {
    const handle = {
      current: () => true,
      send: async () => ({ stopped: true }),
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
    fetchResponder = (url) => {
      if (url.endsWith("/unlock")) return Response.json({ stopped: true });
      if (url.endsWith("/stopped"))
        return Response.json({ userMessageIds: [] });
      if (url.endsWith("/sent-at")) return Response.json({});
      return Response.json({ running: false, items: [] });
    };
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
        stopRequestedRef,
        syncControl: syncControl as never,
        turnFailure,
        turnsRef,
      }),
    );
    let resolved = false;
    let pending: Promise<void> | undefined;
    act(() => {
      pending = view.result.current.stopTask().then(() => {
        resolved = true;
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(stopRequestedRef.current).toBe(true);
    expect(resolved).toBe(false);
    agent.isRunning = false;
    turnsRef.current = 0;
    await act(async () => {
      await pending;
    });
    expect(resolved).toBe(true);
    view.unmount();
  });

  test("stalled overlay shows a busy label while stop-and-retry is waiting", async () => {
    const gate = Promise.withResolvers<void>();
    let clicks = 0;
    const view = render(
      h(mod.StatusCheckOverlayRow, {
        overlay: {
          id: "o-1",
          text: "你卡住了？",
          snapshot: {
            phase: "model_streaming",
            suspectedStall: true,
            msSinceLastEvent: 60_000,
            elapsedMs: 60_000,
            activeTools: [],
          },
        } as never,
        onStopAndRetryStalled: () => {
          clicks += 1;
          return gate.promise;
        },
      }),
    );
    const button = view.getByTestId(
      "status-overlay-stop-retry",
    ) as HTMLButtonElement;
    fireEvent.click(button);
    expect(clicks).toBe(1);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain("停止中");
    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    await waitFor(() => {
      expect(button.disabled).toBe(false);
    });
  });
});

describe("F18 global Esc stop guard", () => {
  test("allows Esc on a plain target, but not from editable fields, handled events, or open overlays", () => {
    const plain = document.createElement("div");
    document.body.appendChild(plain);
    const input = document.createElement("input");
    document.body.appendChild(input);
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    document.body.appendChild(editable);
    const eventOn = (target: EventTarget, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      target.dispatchEvent(event);
      return event;
    };
    try {
      expect(
        mod.shouldStopOnGlobalEscape(eventOn(plain), { running: true }),
      ).toBe(true);
      expect(
        mod.shouldStopOnGlobalEscape(eventOn(input), { running: true }),
      ).toBe(false);
      expect(
        mod.shouldStopOnGlobalEscape(eventOn(editable), { running: true }),
      ).toBe(false);
      expect(
        mod.shouldStopOnGlobalEscape(eventOn(plain), { running: false }),
      ).toBe(false);
      expect(
        mod.shouldStopOnGlobalEscape(eventOn(plain), {
          running: true,
          stopping: true,
        }),
      ).toBe(false);
      const handled = eventOn(plain);
      handled.preventDefault();
      expect(mod.shouldStopOnGlobalEscape(handled, { running: true })).toBe(
        false,
      );
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      document.body.appendChild(dialog);
      expect(
        mod.shouldStopOnGlobalEscape(eventOn(plain), { running: true }),
      ).toBe(false);
      dialog.remove();
    } finally {
      plain.remove();
      input.remove();
      editable.remove();
    }
  });

  test("useHotkey passes the keyboard event so handlers can respect defaultPrevented", () => {
    let calls = 0;
    function Harness() {
      mod.useHotkey("stop-generation", (event) => {
        if (event.defaultPrevented) return false;
        calls += 1;
      });
      return null;
    }
    render(h(Harness, null));
    const plain = document.createElement("div");
    document.body.appendChild(plain);
    try {
      plain.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(calls).toBe(1);
      const handled = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      handled.preventDefault();
      plain.dispatchEvent(handled);
      expect(calls).toBe(1);
    } finally {
      plain.remove();
    }
  });
});

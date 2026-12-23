import {
  afterAll,
  afterEach,
  beforeAll,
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
  waitFor,
} from "@testing-library/react";
import { Fragment, createElement as h, useRef, useState } from "react";
import type { ChannelShareSummaryResponse } from "../../shared/channel-export";
import type { QueuedMessage } from "../src/lib/conversations/thread-inbox";
import { installHappyDomInspectGuards } from "./preload-dom";

type ExportDialogMod =
  typeof import("../src/components/channels/export-share-dialog");
type ExportApiMod = typeof import("../src/lib/channels/export-api");
type ActiveBotMod = typeof import("../src/lib/conversations/active-bot");
type KeptVisibleMod = typeof import("../src/lib/kept-visible");
type SessionClientMod = typeof import("../src/lib/chat/session-client");
type StartMod = typeof import("../src/lib/channels/start");
type SeedFlushMod =
  typeof import("../src/components/channels/channel-chat/use-channel-seed-flush");
type ChannelInboxMod =
  typeof import("../src/components/channels/channel-chat/use-channel-inbox");
type ChannelRunStateMod =
  typeof import("../src/components/channels/channel-chat/use-channel-run-state");
type ChannelSayFailMod =
  typeof import("../src/components/channels/channel-chat/use-channel-say-fail");
type CoreAdmissionMod = typeof import("../src/lib/agent-core/core-admission");
type ThreadInboxMod = typeof import("../src/lib/conversations/thread-inbox");
type ReplyQuoteMod = typeof import("../src/components/chat/reply-quote");
type ChatTranscriptMod =
  typeof import("../src/components/channels/chat-transcript");
type SideChatMod =
  typeof import("../src/components/channels/side-chat-drawer");
type MessageActionsMod =
  typeof import("../src/components/chat/message-actions");
type RegenerateMod = typeof import("../src/lib/conversations/regenerate");
type ToastMod = typeof import("../src/components/ui/toast");

let exportDialogMod: ExportDialogMod;
let exportApiMod: ExportApiMod;
let activeBotMod: ActiveBotMod;
let keptVisibleMod: KeptVisibleMod;
let sessionClientMod: SessionClientMod;
let startMod: StartMod;
let seedFlushMod: SeedFlushMod;
let channelInboxMod: ChannelInboxMod;
let channelRunStateMod: ChannelRunStateMod;
let channelSayFailMod: ChannelSayFailMod;
let coreAdmissionMod: CoreAdmissionMod;
let threadInboxMod: ThreadInboxMod;
let replyQuoteMod: ReplyQuoteMod;
let chatTranscriptMod: ChatTranscriptMod;
let sideChatMod: SideChatMod;
let messageActionsMod: MessageActionsMod;
let regenerateMod: RegenerateMod;
let toastMod: ToastMod;

let registeredHere = false;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  installHappyDomInspectGuards();
  [
    exportDialogMod,
    exportApiMod,
    activeBotMod,
    keptVisibleMod,
    sessionClientMod,
    startMod,
    seedFlushMod,
    channelInboxMod,
    channelRunStateMod,
    channelSayFailMod,
    coreAdmissionMod,
    threadInboxMod,
    replyQuoteMod,
    chatTranscriptMod,
    sideChatMod,
    messageActionsMod,
    regenerateMod,
    toastMod,
  ] = await Promise.all([
    import("../src/components/channels/export-share-dialog"),
    import("../src/lib/channels/export-api"),
    import("../src/lib/conversations/active-bot"),
    import("../src/lib/kept-visible"),
    import("../src/lib/chat/session-client"),
    import("../src/lib/channels/start"),
    import("../src/components/channels/channel-chat/use-channel-seed-flush"),
    import("../src/components/channels/channel-chat/use-channel-inbox"),
    import("../src/components/channels/channel-chat/use-channel-run-state"),
    import("../src/components/channels/channel-chat/use-channel-say-fail"),
    import("../src/lib/agent-core/core-admission"),
    import("../src/lib/conversations/thread-inbox"),
    import("../src/components/chat/reply-quote"),
    import("../src/components/channels/chat-transcript"),
    import("../src/components/channels/side-chat-drawer"),
    import("../src/components/chat/message-actions"),
    import("../src/lib/conversations/regenerate"),
    import("../src/components/ui/toast"),
  ]);
}, 20_000);

afterEach(() => {
  globalThis.fetch = originalFetch;
  toastMod?.resetToastsForTest();
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  toastMod?.resetToastsForTest();
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 30_000 },
      mutations: { retry: false },
    },
  });
}

describe("Chat Core & ExportShareDialog wave-1 bugfixes", () => {
  test("P0 #3 & P1 #40: ExportShareDialog always re-scans on reopen, gates create while refetching, and prefers summary.messageCount over stale isEmpty", async () => {
    const queryClient = createTestQueryClient();
    const opts = exportApiMod.channelShareSummaryQueryOptions("ch-secret");
    expect(opts.staleTime).toBe(0);
    expect(opts.refetchOnMount).toBe("always");

    let fetchCount = 0;
    let resolveSecondFetch: ((res: Response) => void) | null = null;
    const seenSignals: Array<AbortSignal | undefined> = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/channels/ch-secret/shares")) {
        fetchCount += 1;
        seenSignals.push(init?.signal ?? undefined);
        if (fetchCount === 1) {
          const clean: ChannelShareSummaryResponse = {
            title: "密钥检查会话",
            botName: "Chisa",
            messageCount: 2,
            secretFindings: [],
            shares: [],
          };
          return Promise.resolve(
            new Response(JSON.stringify(clean), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return new Promise<Response>((resolve) => {
          resolveSecondFetch = resolve;
        });
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    }) as unknown as typeof fetch;

    const renderDialog = (open: boolean, isEmpty: boolean) =>
      h(
        QueryClientProvider,
        { client: queryClient },
        h(exportDialogMod.ExportShareDialog, {
          channelId: "ch-secret",
          channelTitle: "密钥检查会话",
          isEmpty,
          open,
          onOpenChange: () => {},
        }),
      );

    // Open with stale isEmpty=true while server reports messageCount=2 (P1 #40)
    const view = render(renderDialog(true, true));
    await waitFor(() => {
      expect(view.getByText("当前会话 · 密钥检查会话（2 条消息）")).toBeTruthy();
    });
    fireEvent.click(view.getByTestId("export-share-tab-share"));
    expect(view.getByTestId("share-privacy-callout")).toBeTruthy();
    expect(
      (view.getByTestId("create-share-link-btn") as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);

    // Close dialog, paste a secret in chat, reopen within 30s (P0 #3)
    view.rerender(renderDialog(false, false));
    view.rerender(renderDialog(true, false));

    await waitFor(() => {
      expect(fetchCount).toBe(2);
    });
    // Must gate share creation while the fresh scan is in flight instead of showing stale green
    expect(view.getByTestId("share-privacy-loading")).toBeTruthy();
    expect(view.queryByTestId("share-privacy-callout")).toBeNull();
    expect(
      (view.getByTestId("create-share-link-btn") as HTMLButtonElement).disabled,
    ).toBe(true);

    const leaked: ChannelShareSummaryResponse = {
      title: "密钥检查会话",
      botName: "Chisa",
      messageCount: 3,
      secretFindings: [{ rule: "api_key", label: "API Key", count: 1 }],
      shares: [],
    };
    await act(async () => {
      resolveSecondFetch?.(
        new Response(JSON.stringify(leaked), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    await waitFor(() => {
      expect(view.getByTestId("share-secret-warning").textContent).toContain(
        "API Key ×1",
      );
    });
  });

  test("P1 #5: useActiveBot follows KeepAlive visibility (A -> B -> A) and out-of-order TTL eviction never clobbers active bot", async () => {
    const visA = keptVisibleMod.createKeptVisibility(true);
    const visB = keptVisibleMod.createKeptVisibility(false);
    const visC = keptVisibleMod.createKeptVisibility(false);

    function BotSurface({
      botId,
      visibility,
    }: {
      botId: string;
      visibility: ReturnType<typeof keptVisibleMod.createKeptVisibility>;
    }) {
      return h(
        keptVisibleMod.KeptVisibilityContext,
        { value: visibility },
        h(function Inner() {
          activeBotMod.useActiveBot(botId);
          return null;
        }),
      );
    }

    const holderBox: { current: { current: string } | null } = {
      current: null,
    };
    function Observer() {
      const declared = activeBotMod.useDeclaredBotId();
      holderBox.current = activeBotMod.useActiveBotHolder();
      return h("div", { "data-testid": "declared-bot" }, declared ?? "none");
    }

    function Harness({ mountA }: { mountA: boolean }) {
      return h(
        activeBotMod.ActiveBotProvider,
        null,
        h(Observer),
        mountA ? h(BotSurface, { botId: "bot-A", visibility: visA }) : null,
        h(BotSurface, { botId: "bot-B", visibility: visB }),
        h(BotSurface, { botId: "bot-C", visibility: visC }),
      );
    }

    const view = render(h(Harness, { mountA: true }));
    await waitFor(() => {
      expect(view.getByTestId("declared-bot").textContent).toBe("bot-A");
    });
    expect(holderBox.current?.current).toBe("bot-A");

    // Switch A -> B
    await act(async () => {
      visA.set(false);
      visB.set(true);
    });
    expect(view.getByTestId("declared-bot").textContent).toBe("bot-B");
    expect(holderBox.current?.current).toBe("bot-B");

    // Switch B -> A (already mounted in KeepAlive)
    await act(async () => {
      visB.set(false);
      visA.set(true);
    });
    expect(view.getByTestId("declared-bot").textContent).toBe("bot-A");
    expect(holderBox.current?.current).toBe("bot-A");

    // Switch A -> C, then evict (unmount) hidden A: must NOT clobber C
    await act(async () => {
      visA.set(false);
      visC.set(true);
    });
    expect(view.getByTestId("declared-bot").textContent).toBe("bot-C");
    view.rerender(h(Harness, { mountA: false }));
    expect(view.getByTestId("declared-bot").textContent).toBe("bot-C");
    expect(holderBox.current?.current).toBe("bot-C");
  });

  test("P1 #6: detachActiveRun finishes text/reasoning/tool-args and setMessages syncs liveTextChannel without freezing on partial text", async () => {
    const threadId = "th-live-sync-test";
    const session = new sessionClientMod.ConversationSession(
      "bot-1",
      threadId,
      "bot-1",
    );

    sessionClientMod.setLiveMessageText(threadId, "m-1", "Hello");
    sessionClientMod.setLiveReasoningText(threadId, "r-1", "Thinking...");
    sessionClientMod.setLiveToolCallArgs(threadId, "tc-1", '{"a":');

    await session.detachActiveRun();

    let liveText: { text: string; streaming: boolean } | undefined;
    let liveReasoning: { text: string; streaming: boolean } | undefined;
    let liveToolArgs: { text: string; streaming: boolean } | undefined;

    function Reader({ fallback }: { fallback: string }) {
      liveText = sessionClientMod.useLiveMessageText(threadId, "m-1", fallback);
      liveReasoning = sessionClientMod.useLiveReasoningText(
        threadId,
        "r-1",
        "Thinking...",
      );
      liveToolArgs = sessionClientMod.useLiveToolCallArgs(
        threadId,
        "tc-1",
        '{"a":',
      );
      return h("div", { "data-testid": "live-text" }, liveText.text);
    }

    const view = render(h(Reader, { fallback: "Hello, full answer" }));
    expect(liveReasoning?.streaming).toBe(false);
    expect(liveToolArgs?.streaming).toBe(false);

    // Authoritative recovery via setMessages must update settled liveTextChannel entry
    await act(async () => {
      session.setMessages([
        { id: "m-1", role: "assistant", content: "Hello, full answer" },
        { id: "r-1", role: "reasoning", content: "Thinking done." } as Message,
        {
          id: "a-tool",
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tc-1",
              type: "function",
              function: { name: "read", arguments: '{"a":1}' },
            },
          ],
        } as Message,
      ]);
    });

    expect(view.getByTestId("live-text").textContent).toBe(
      "Hello, full answer",
    );
    expect(liveText?.streaming).toBe(false);
    expect(liveReasoning?.text).toBe("Thinking done.");
    expect(liveToolArgs?.text).toBe('{"a":1}');
  });

  test("P1 #7: stop during waitForBotCoreSave in say() resets stopRequestedRef and throws 已停止发送。", async () => {
    const queryClient = createTestQueryClient();
    const saveRelease: { fn: (() => void) | null } = { fn: null };
    const savePromise = new Promise<void>((resolve) => {
      saveRelease.fn = resolve;
    });
    void coreAdmissionMod.trackBotCoreSave(
      queryClient,
      "bot-stop",
      savePromise,
    );

    let exposed: ReturnType<typeof channelSayFailMod.useChannelSayFail> | null =
      null;
    const deliverCalled = { count: 0 };

    function Harness() {
      const session = new sessionClientMod.ConversationSession(
        "bot-stop",
        "th-stop",
        "bot-stop",
      );
      const agentRef = useRef(session);
      const assistantMessagesBeforeRun = useRef<Set<string>>(new Set());
      const awaitingReply = useRef(false);
      const connectionDropped = useRef(false);
      const joinGateSettledRef = useRef(true);
      const lastReportedReply = useRef<string | null>(null);
      const noteRunProgress = useRef(() => {});
      const reportRef = useRef(() => {});
      const runEventSeenRef = useRef(false);
      const sendInFlightRef = useRef(false);
      const turnFailure = useRef<string | null>(null);
      const turnsRef = useRef(0);
      const syncControl = useRef({
        idleJoinInFlight: () => false,
        yieldForSend: async () => {},
        suspend: () => () => {},
      });
      exposed = channelSayFailMod.useChannelSayFail({
        agent: agentRef.current,
        agentRef,
        assistantMessagesBeforeRun,
        awaitingReply,
        channel: {
          id: "ch-stop",
          name: "Stop test",
          agentIds: ["bot-stop"],
          threadId: "th-stop",
          active: true,
          lastMessageAt: null,
        },
        connectionDropped,
        deliver: async () => {
          deliverCalled.count += 1;
          return "ok";
        },
        joinGateSettledRef,
        lastReportedReply,
        modelQueryClient: queryClient,
        noteRunProgress,
        reconcileStoredTail: async () => {},
        reportRef,
        runEventSeenRef,
        runtimeAgentId: "bot-stop",
        sendInFlightRef,
        setRunError: () => {},
        setTurnsInFlight: () => {},
        syncControl,
        turnFailure,
        turnsRef,
      });
      return null;
    }

    render(h(Harness));
    if (!exposed) throw new Error("expected useChannelSayFail hook result");
    const hook = exposed as ReturnType<
      typeof channelSayFailMod.useChannelSayFail
    >;
    const sayPromise = hook.say("important message");
    hook.stopRequestedRef.current = true;
    saveRelease.fn?.();

    await expect(sayPromise).rejects.toThrow("已停止发送。");
    expect(hook.stopRequestedRef.current).toBe(false);
    expect(deliverCalled.count).toBe(0);
  });

  test("P1 #8: stashed /skill instructions from /channel/new are forwarded by useChannelSeedFlush", async () => {
    const queryClient = createTestQueryClient();
    startMod.stashFirstMessageSkillInstructions("ch-new-skill", [
      "Use concise bullet points",
    ]);

    const sayCalls: Array<{ text: string; skills?: string[] }> = [];

    function Harness() {
      const seedRef = useRef<Message | null>({
        id: "seed-1",
        role: "user",
        content: "Summarize today",
      });
      const sayRef = useRef(
        async (text: string, skillInstructions?: string[]) => {
          sayCalls.push({ text, skills: skillInstructions });
          return "done";
        },
      );
      const turnFailure = useRef<string | null>(null);
      seedFlushMod.useChannelSeedFlush({
        channelId: "ch-new-skill",
        modelQueryClient: queryClient,
        runtimeAgentId: "bot-1",
        sayRef,
        seedRef,
        setRunError: () => {},
        setSeedSending: () => {},
        turnFailure,
      });
      return null;
    }

    render(h(Harness));
    await waitFor(() => {
      expect(sayCalls.length).toBe(1);
    });
    expect(sayCalls[0]).toEqual({
      text: "Summarize today",
      skills: ["Use concise bullet points"],
    });
    expect(startMod.takeFirstMessageSkillInstructions("ch-new-skill")).toEqual(
      [],
    );
  });

  test("P1 #9: retryInboxItem preserves attachments, captionless messages, and skills, and restores failed item if say() rejects", async () => {
    const queryClient = createTestQueryClient();
    const threadId = "th-inbox-retry";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes(`/api/conversations/threads/${threadId}/inbox`)) {
        return new Response(JSON.stringify({ queued: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const sayCalls: Array<{
      text: string;
      skills?: string[];
      contentOverride?: Message["content"];
      inboxSourceId?: string;
    }> = [];
    let shouldFailSay = false;
    let retryFn: ((item: QueuedMessage) => void) | null = null;

    function Harness() {
      const session = new sessionClientMod.ConversationSession(
        "bot-1",
        threadId,
        "bot-1",
      );
      const agentRef = useRef(session);
      const noteRunProgress = useRef(() => {});
      const onOpenSideChatRef = useRef(undefined);
      const runProgressAt = useRef(0);
      const sayRef = useRef(
        async (
          text: string,
          skillInstructions?: string[],
          _attachments?: unknown[],
          contentOverride?: Message["content"],
          inboxSourceId?: string,
        ) => {
          sayCalls.push({
            text,
            skills: skillInstructions,
            contentOverride,
            inboxSourceId,
          });
          if (shouldFailSay) throw new Error("网络断开");
          return "ok";
        },
      );
      const sendInFlightRef = useRef(false);
      const stopRequestedRef = useRef(false);
      const turnFailure = useRef<string | null>(null);
      const turnsRef = useRef(0);
      const inbox = channelInboxMod.useChannelInbox({
        agent: agentRef.current,
        agentRef,
        channel: {
          id: "ch-inbox",
          name: "Inbox",
          agentIds: ["bot-1"],
          threadId,
          active: true,
          lastMessageAt: null,
        },
        keptVisibility: keptVisibleMod.createKeptVisibility(true),
        modelQueryClient: queryClient,
        noteRunProgress,
        onOpenSideChatRef,
        reconcileStoredTail: async () => {},
        runProgressAt,
        sayRef,
        sendInFlightRef,
        setRunsInFlight: () => {},
        setTurnsInFlight: () => {},
        skillCommands: [
          {
            id: "skill-1",
            name: "ocr",
            description: "OCR",
            prompt: "Extract text from image",
          },
        ],
        stopRequestedRef,
        turnFailure,
        turnsInFlight: 0,
        turnsRef,
      });
      retryFn = inbox.retryInboxItem;
      return null;
    }

    render(h(QueryClientProvider, { client: queryClient }, h(Harness)));
    const attachmentParts = [
      {
        type: "image" as const,
        source: {
          type: "url" as const,
          value: "/api/files/1",
          mimeType: "image/png",
        },
      },
    ];
    const item: QueuedMessage = {
      id: "msg-img-only",
      text: "",
      skillIds: ["skill-1"],
      status: "failed",
      at: Date.now(),
      message: {
        id: "msg-img-only",
        role: "user",
        content: attachmentParts,
      },
    };

    await act(async () => {
      retryFn?.(item);
    });
    await waitFor(() => {
      expect(sayCalls.length).toBe(1);
    });
    expect(sayCalls[0]).toEqual({
      text: "",
      skills: ["Extract text from image"],
      contentOverride: attachmentParts,
      // Local failed rows have no server inbox row; passing their id as inboxSourceId
      // makes the server's resumeOne reject with 409.
      inboxSourceId: undefined,
    });

    // When say() rejects, item must be restored to failed queue with the error reason
    shouldFailSay = true;
    await act(async () => {
      retryFn?.(item);
    });
    await waitFor(() => {
      const queued = threadInboxMod.queuedFor(threadId);
      expect(queued.some((q) => q.id === "msg-img-only" && q.status === "failed" && q.error === "网络断开")).toBe(true);
    });
  });

  test("P1 #10: jumpToQuotedMessage scopes to [data-channel-visible] and ChatTranscript calls onLoadMessageWindow for unloaded targets", async () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div data-channel-id="ch-hidden">
        <div data-testid="chat-transcript">
          <div data-message-id="m-shared">hidden channel copy</div>
        </div>
      </div>
      <div data-channel-id="ch-visible" data-channel-visible="">
        <div data-testid="chat-transcript">
          <div data-message-id="m-other">visible channel message</div>
        </div>
      </div>
    `;
    document.body.appendChild(container);
    try {
      // Must NOT match hidden KeepAlive channel's DOM node
      expect(replyQuoteMod.jumpToQuotedMessage("m-shared")).toBe(false);
      expect(replyQuoteMod.jumpToQuotedMessage("m-other")).toBe(true);
    } finally {
      container.remove();
    }

    const loadedIds: string[] = [];
    const onLoadMessageWindow = async (id: string) => {
      loadedIds.push(id);
      return false;
    };

    const messages: Message[] = [
      {
        id: "m-reply",
        role: "assistant",
        content: "Replying to an older message",
        metadata: {
          replyToMessageId: "m-unloaded-old",
          replyToExcerpt: "Older unloaded text",
        },
      } as Message,
    ];

    const view = render(
      h(
        QueryClientProvider,
        { client: createTestQueryClient() },
        h(chatTranscriptMod.ChatTranscript, {
          messages,
          onLoadMessageWindow,
        }),
      ),
    );

    const quoteBtn = view.getByRole("button", {
      name: /定位到原消息|Older unloaded text/,
    });
    fireEvent.click(quoteBtn);

    await waitFor(() => {
      expect(loadedIds).toEqual(["m-unloaded-old"]);
    });
  });

  test("P1 #11: SideChatDrawer guards in-flight steer callbacks across parentThreadId switches and resets consumedQuestionKeyRef", async () => {
    const queryClient = createTestQueryClient();
    let resolveSteerA: ((res: Response) => void) | null = null;
    const createdForParents: string[] = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/side-threads/") && method === "GET") {
        const id = url.split("/api/side-threads/")[1]?.split("?")[0] ?? "st-1";
        return Promise.resolve(
          new Response(
            JSON.stringify({
              thread: {
                id,
                parentThreadId: createdForParents.at(-1) ?? "parent-A",
                anchorMessageId: null,
                agentId: "bot-1",
                title: "Same question",
                messageCount: 0,
                contextDigest: "",
                messages: [],
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (url.includes("/api/side-threads") && method === "GET") {
        return Promise.resolve(
          new Response(JSON.stringify({ threads: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url.includes("/api/side-threads") && method === "POST") {
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as { parentThreadId?: string })
            : {};
        if (body.parentThreadId) createdForParents.push(body.parentThreadId);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              thread: {
                id: `st-${createdForParents.length}`,
                parentThreadId: body.parentThreadId ?? "",
                anchorMessageId: null,
                agentId: "bot-1",
                title: "Same question",
                messageCount: 0,
                contextDigest: "",
                messages: [],
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (url.includes("/inbox") && method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveSteerA = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;

    const steerSentCalls: string[] = [];
    const renderDrawer = (
      parentThreadId: string,
      pendingInitialQuestion: string | null = null,
    ) =>
      h(
        QueryClientProvider,
        { client: queryClient },
        h(
          Fragment,
          null,
          h(sideChatMod.SideChatDrawer, {
            parentThreadId,
            isMainRunning: true,
            open: true,
            onOpenChange: () => {},
            pendingInitialQuestion,
            onSteerSent: (_result, text) => steerSentCalls.push(text),
          }),
          h(toastMod.Toaster),
        ),
      );

    const view = render(renderDrawer("parent-A", "Same question"));
    await waitFor(() => {
      expect(createdForParents).toEqual(["parent-A"]);
    });

    // Start steer on parent-A
    const steerInput = view.getByLabelText("插入补充指令") as HTMLTextAreaElement;
    fireEvent.change(steerInput, { target: { value: "Steer for A" } });
    fireEvent.keyDown(steerInput, { key: "Enter" });

    // Switch to parent-B with the SAME pendingInitialQuestion string while steer A is in flight
    view.rerender(renderDrawer("parent-B", "Same question"));

    await waitFor(() => {
      expect(createdForParents).toEqual(["parent-A", "parent-B"]);
    });

    const steerInputB = view.getByLabelText(
      "插入补充指令",
    ) as HTMLTextAreaElement;
    fireEvent.change(steerInputB, { target: { value: "Draft on B" } });

    // Now resolve steer A: must NOT overwrite B's feedback or clear B's draft or invoke onSteerSent
    await act(async () => {
      resolveSteerA?.(
        new Response(JSON.stringify({ queued: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    await act(async () => {});

    expect(steerInputB.value).toBe("Draft on B");
    expect(steerSentCalls).toEqual([]);
  });

  test("P2 #53: reconcileLandedSend aborts cleanly on unmount without further polling", async () => {
    const queryClient = createTestQueryClient();
    let reads = 0;
    let resolveFirstRead: ((res: Response) => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/messages")) {
        reads += 1;
        return new Promise<Response>((resolve) => {
          resolveFirstRead = resolve;
        });
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as unknown as typeof fetch;

    let runState: ReturnType<
      typeof channelRunStateMod.useChannelRunState
    > | null = null;
    let gaveUp = false;

    function Harness() {
      const session = new sessionClientMod.ConversationSession(
        "bot-1",
        "th-reconcile",
        "bot-1",
      );
      const agentRef = useRef(session);
      runState = channelRunStateMod.useChannelRunState({
        agentRef,
        channel: {
          id: "ch-rec",
          name: "Rec",
          agentIds: ["bot-1"],
          threadId: "th-reconcile",
          active: true,
          lastMessageAt: null,
        },
        runtimeAgentId: "bot-1",
      });
      return null;
    }

    const view = render(
      h(QueryClientProvider, { client: queryClient }, h(Harness)),
    );
    if (!runState) throw new Error("expected useChannelRunState hook result");
    const state = runState as ReturnType<
      typeof channelRunStateMod.useChannelRunState
    >;
    state.turnFailure.current = "timeout";
    state.reconcileLandedSend("u-1", "timeout", "hello", false, () => {
      gaveUp = true;
    });

    await waitFor(() => {
      expect(reads).toBe(1);
    });

    // Unmount while the first read is in flight
    view.unmount();
    await act(async () => {
      resolveFirstRead?.(
        new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    await act(async () => {});

    expect(reads).toBe(1);
    expect(gaveUp).toBe(false);
  });

  test("P2 #54: MessageEditor ignores Escape while edit send is pending", async () => {
    let resolveEdit: (() => void) | null = null;
    let closedCount = 0;

    function Harness() {
      const [open, setOpen] = useState(true);
      return h(
        regenerateMod.MessageActionsContext,
        {
          value: {
            canAct: true,
            edit: () =>
              new Promise<void>((resolve) => {
                resolveEdit = resolve;
              }),
            regenerate: async () => {},
            withdraw: async () => {},
          },
        },
        open
          ? h(messageActionsMod.MessageEditor, {
              initial: "original text",
              messageId: "m-edit",
              onClose: () => {
                closedCount += 1;
                setOpen(false);
              },
            })
          : h("div", { "data-testid": "closed" }, "closed"),
      );
    }

    const view = render(h(Harness));
    const textarea = view.getByLabelText("编辑消息") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "edited text" } });

    // Submit edit -> pending
    fireEvent.click(view.getByTestId("msg-editor-send"));
    // Press Escape while pending -> must NOT close
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(closedCount).toBe(0);
    expect(view.queryByTestId("msg-editor")).not.toBeNull();

    // Finish pending edit -> closes once from edit completion
    await act(async () => {
      resolveEdit?.();
    });
    await waitFor(() => {
      expect(closedCount).toBe(1);
    });
  });
});

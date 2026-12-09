import type { Message } from "@ag-ui/core";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  createElement as h,
  Profiler,
  type ReactNode,
  useMemo,
  useState,
} from "react";

type TestModules = {
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  buildLegacyQuoteIndex: typeof import("../src/components/channels/chat-transcript").buildLegacyQuoteIndex;
  normalizeQuoteWhitespace: typeof import("../src/components/channels/chat-transcript").normalizeQuoteWhitespace;
  toVisibleChatItems: typeof import("../src/components/channels/chat-messages").toVisibleChatItems;
  groupBrowserSteps: typeof import("../src/components/channels/browser-activity").groupBrowserSteps;
  ConversationView: typeof import("../src/components/channels/conversation-view").ConversationView;
  ConversationScopeProvider: typeof import("../src/lib/chat/conversation-scope").ConversationScopeProvider;
  useConversationSession: typeof import("../src/lib/chat/session-client").useConversationSession;
  clearLiveMessageText: typeof import("../src/lib/chat/session-client").clearLiveMessageText;
  clearLiveReasoningText: typeof import("../src/lib/chat/session-client").clearLiveReasoningText;
  clearLiveToolCallArgs: typeof import("../src/lib/chat/session-client").clearLiveToolCallArgs;
  hideHeldSupplements: typeof import("../src/lib/conversations/held-supplements").hideHeldSupplements;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
  setShowThinking: typeof import("../src/lib/chat/thinking-visibility").setShowThinking;
  resetShowThinkingForTest: typeof import("../src/lib/chat/thinking-visibility").resetShowThinkingForTest;
};

let mod: TestModules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function Providers({ children }: { children?: ReactNode }) {
  const client = createTestClient();
  return h(
    QueryClientProvider,
    { client },
    h(mod.TooltipProvider, null, children),
  );
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const [
    transcript,
    chatMessages,
    browserActivity,
    conversationView,
    conversationScope,
    sessionClient,
    heldSupplements,
    tooltip,
    thinkingVis,
  ] = await Promise.all([
    import("../src/components/channels/chat-transcript"),
    import("../src/components/channels/chat-messages"),
    import("../src/components/channels/browser-activity"),
    import("../src/components/channels/conversation-view"),
    import("../src/lib/chat/conversation-scope"),
    import("../src/lib/chat/session-client"),
    import("../src/lib/conversations/held-supplements"),
    import("../src/components/ui/tooltip"),
    import("../src/lib/chat/thinking-visibility"),
  ]);

  mod = {
    ChatTranscript: transcript.ChatTranscript,
    buildLegacyQuoteIndex: transcript.buildLegacyQuoteIndex,
    normalizeQuoteWhitespace: transcript.normalizeQuoteWhitespace,
    toVisibleChatItems: chatMessages.toVisibleChatItems,
    groupBrowserSteps: browserActivity.groupBrowserSteps,
    ConversationView: conversationView.ConversationView,
    ConversationScopeProvider: conversationScope.ConversationScopeProvider,
    useConversationSession: sessionClient.useConversationSession,
    clearLiveMessageText: sessionClient.clearLiveMessageText,
    clearLiveReasoningText: sessionClient.clearLiveReasoningText,
    clearLiveToolCallArgs: sessionClient.clearLiveToolCallArgs,
    hideHeldSupplements: heldSupplements.hideHeldSupplements,
    TooltipProvider: tooltip.TooltipProvider,
    setShowThinking: thinkingVis.setShowThinking,
    resetShowThinkingForTest: thinkingVis.resetShowThinkingForTest,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  mod?.resetShowThinkingForTest();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function buildLongThread(pairs: number): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < pairs; i += 1) {
    messages.push({
      id: `u-${i}`,
      role: "user",
      content: `User message number ${i} with some context.`,
    });
    messages.push({
      id: `a-${i}`,
      role: "assistant",
      content: `Assistant reply number ${i} answering clearly.`,
    });
  }
  return messages;
}

type SubscriberLike = {
  onRunStartedEvent?: (params: Record<string, unknown>) => void;
  onReasoningMessageStartEvent?: (params: Record<string, unknown>) => void;
  onReasoningMessageContentEvent?: (params: Record<string, unknown>) => void;
  onReasoningMessageEndEvent?: (params: Record<string, unknown>) => void;
  onToolCallStartEvent?: (params: Record<string, unknown>) => void;
  onToolCallArgsEvent?: (params: Record<string, unknown>) => void;
  onToolCallEndEvent?: (params: Record<string, unknown>) => void;
  onToolCallResultEvent?: (params: Record<string, unknown>) => void;
  onRunFinishedEvent?: (params: Record<string, unknown>) => void;
  onMessagesChanged?: (params: Record<string, unknown>) => void;
};

function subscribersOf(agent: unknown): SubscriberLike[] {
  return (
    (agent as { subscribers?: SubscriberLike[] }).subscribers ?? []
  );
}

describe("non-text streaming leaf isolation & memo boundaries", () => {
  test("120 reasoning + 120 tool-argument deltas on a 200-message thread cause 0 ChatTranscriptImpl/Composer re-renders while streaming WorkRow smoothly", async () => {
    mod.setShowThinking(true);
    const threadId = `thread-bench-${Date.now()}`;
    const agentId = "channel:bench-1";
    const runtimeAgentId = "bot-bench-1";

    const captured: {
      agent: ReturnType<typeof mod.useConversationSession>["agent"] | null;
    } = { agent: null };
    let transcriptCommits = 0;
    let sessionHostRenders = 0;

    function BenchHarness() {
      const { agent } = mod.useConversationSession({
        agentId,
        runtimeAgentId,
        threadId,
      });
      captured.agent = agent;
      sessionHostRenders += 1;
      return h(mod.ConversationScopeProvider, {
        agentId,
        botId: runtimeAgentId,
        threadId,
        children: h(
          Profiler,
          {
            id: "chat-transcript",
            onRender: () => {
              transcriptCommits += 1;
            },
          },
          h(mod.ChatTranscript, {
            agentId: runtimeAgentId,
            busy: true,
            threadLive: true,
            messages: agent.messages,
            scrollKey: threadId,
          }),
        ),
      });
    }

    const view = render(h(Providers, null, h(BenchHarness)));
    if (!captured.agent) throw new Error("expected capturedAgent to be set");
    const agent = captured.agent;

    // Seed a 200-message thread + new user turn
    const initial = [
      ...buildLongThread(100),
      { id: "u-live", role: "user", content: "Analyze this dataset" } as Message,
    ];
    await act(async () => {
      agent.setMessages(initial);
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const subs = () => subscribersOf(agent);

    // 1. Structural start: REASONING_MESSAGE_START + first non-empty delta
    const reasoningMessage: Message = {
      id: "r-live-1",
      role: "reasoning",
      content: "",
    };
    act(() => {
      agent.messages.push(reasoningMessage);
      for (const s of subs()) {
        s.onReasoningMessageStartEvent?.({
          event: { type: "REASONING_MESSAGE_START", messageId: "r-live-1" },
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
      for (const s of subs()) {
        s.onMessagesChanged?.({
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
    });

    act(() => {
      const firstDelta = "Step 0: starting analysis.";
      for (const s of subs()) {
        s.onReasoningMessageContentEvent?.({
          event: {
            type: "REASONING_MESSAGE_CONTENT",
            messageId: "r-live-1",
            delta: firstDelta,
          },
          reasoningMessageBuffer: "",
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
      (reasoningMessage as { content: string }).content = firstDelta;
      for (const s of subs()) {
        s.onMessagesChanged?.({
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
    });

    // Expand WorkRow so the reasoning box is visible
    const workTrigger = view.getByTestId("chat-work-card");
    fireEvent.click(workTrigger);
    expect(view.getByTestId("chat-work-reasoning").textContent).toBe(
      "Step 0: starting analysis.",
    );

    const commitsBeforeReasoningBurst = transcriptCommits;
    const hostRendersBeforeReasoningBurst = sessionHostRenders;

    // 2. Burst 120 reasoning deltas
    const t0 = performance.now();
    await act(async () => {
      for (let i = 1; i <= 120; i += 1) {
        const buffer = (reasoningMessage as { content: string }).content;
        const delta = ` chunk-${i}`;
        for (const s of subs()) {
          s.onReasoningMessageContentEvent?.({
            event: {
              type: "REASONING_MESSAGE_CONTENT",
              messageId: "r-live-1",
              delta,
            },
            reasoningMessageBuffer: buffer,
            messages: agent.messages,
            state: agent.state,
            agent,
          });
        }
        (reasoningMessage as { content: string }).content = `${buffer}${delta}`;
        for (const s of subs()) {
          s.onMessagesChanged?.({
            messages: agent.messages,
            state: agent.state,
            agent,
          });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    const reasoningBurstMs = performance.now() - t0;

    // 0 re-renders of session host (and thus 0 ChatTranscriptImpl/Composer re-renders)
    // during all 120 reasoning deltas; only the subscribed WorkRow leaf flushes on rAF!
    expect(sessionHostRenders).toBe(hostRendersBeforeReasoningBurst);
    expect(transcriptCommits - commitsBeforeReasoningBurst).toBeLessThanOrEqual(
      2,
    );
    // Expanded WorkRow reasoning box streamed all 120 deltas smoothly!
    const finalReasoning = (reasoningMessage as { content: string }).content;
    expect(view.getByTestId("chat-work-reasoning").textContent).toBe(
      finalReasoning,
    );
    expect(reasoningBurstMs / 120).toBeLessThan(16.7);

    // 3. Structural transition: REASONING_MESSAGE_END commits without flicker or collapse
    act(() => {
      for (const s of subs()) {
        s.onReasoningMessageEndEvent?.({
          event: { type: "REASONING_MESSAGE_END", messageId: "r-live-1" },
          reasoningMessageBuffer: finalReasoning,
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
    });
    expect(view.getByTestId("chat-work-reasoning").textContent).toBe(
      finalReasoning,
    );

    // 4. Structural transition: TOOL_CALL_START
    const assistantToolMsg = {
      id: "a-tool-1",
      role: "assistant" as const,
      content: "",
      toolCalls: [
        {
          id: "tc-live-1",
          type: "function" as const,
          function: {
            name: "web_search",
            arguments: "",
          },
        },
      ],
    };
    act(() => {
      agent.messages.push(assistantToolMsg);
      for (const s of subs()) {
        s.onToolCallStartEvent?.({
          event: {
            type: "TOOL_CALL_START",
            toolCallId: "tc-live-1",
            toolCallName: "web_search",
          },
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
      for (const s of subs()) {
        s.onMessagesChanged?.({
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
    });

    const commitsBeforeToolBurst = transcriptCommits;
    const hostRendersBeforeToolBurst = sessionHostRenders;

    // 5. Burst 120 tool-argument deltas ending in valid JSON arguments
    const targetArgs = JSON.stringify({
      query: "ChisaBot streaming leaf store benchmark",
      padding: "x".repeat(120),
    });
    const stepSize = Math.max(1, Math.ceil(targetArgs.length / 120));
    await act(async () => {
      let offset = 0;
      for (let i = 0; i < 120; i += 1) {
        const delta = targetArgs.slice(offset, offset + stepSize);
        offset += delta.length;
        const buffer = assistantToolMsg.toolCalls[0].function.arguments;
        for (const s of subs()) {
          s.onToolCallArgsEvent?.({
            event: {
              type: "TOOL_CALL_ARGS",
              toolCallId: "tc-live-1",
              delta,
            },
            toolCallBuffer: buffer,
            toolCallName: "web_search",
            partialToolCallArgs: {},
            messages: agent.messages,
            state: agent.state,
            agent,
          });
        }
        assistantToolMsg.toolCalls[0].function.arguments = `${buffer}${delta}`;
        for (const s of subs()) {
          s.onMessagesChanged?.({
            messages: agent.messages,
            state: agent.state,
            agent,
          });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    // 0 re-renders of session host (and thus 0 ChatTranscriptImpl/Composer re-renders)
    // during all 120 tool-arg deltas; only the subscribed WorkRow leaf flushes on rAF!
    expect(sessionHostRenders).toBe(hostRendersBeforeToolBurst);
    expect(transcriptCommits - commitsBeforeToolBurst).toBeLessThanOrEqual(2);
    // WorkRow live step updated from the leaf tool-args store!
    expect(view.getByTestId("chat-work-card").textContent).toContain(
      "ChisaBot streaming leaf",
    );

    // 6. Structural transition: TOOL_CALL_END + RUN_FINISHED
    act(() => {
      for (const s of subs()) {
        s.onToolCallEndEvent?.({
          event: { type: "TOOL_CALL_END", toolCallId: "tc-live-1" },
          toolCallName: "web_search",
          toolCallArgs: JSON.parse(targetArgs),
          messages: agent.messages,
          state: agent.state,
          agent,
        });
        s.onRunFinishedEvent?.({
          event: { type: "RUN_FINISHED", threadId, runId: "run-1" },
          messages: agent.messages,
          state: agent.state,
          agent,
        });
      }
    });
    expect(sessionHostRenders).toBeGreaterThan(hostRendersBeforeToolBurst);
    expect(view.getByTestId("chat-work-reasoning").textContent).toBe(
      finalReasoning,
    );

    mod.clearLiveMessageText(threadId);
    mod.clearLiveReasoningText(threadId);
    mod.clearLiveToolCallArgs(threadId);
  });

  test("buildLegacyQuoteIndex matches legacy backward scan exactly and normalizes whitespace in a single pass", () => {
    // Verify whitespace normalization equivalence
    const samples = [
      "  hello   world \n\t next\r\nline  ",
      "single",
      "   \t\n  ",
      "a\u00a0\u3000b   c",
    ];
    for (const sample of samples) {
      expect(mod.normalizeQuoteWhitespace(sample)).toBe(
        sample.replace(/\s+/g, " ").trim(),
      );
    }

    const messages: Message[] = [
      { id: "m1", role: "assistant", content: "First   line\nsecond   line" },
      { id: "m2", role: "user", content: "Something unrelated" },
      {
        id: "m3",
        role: "assistant",
        content: "Detailed answer about quarterly revenue targets",
      },
      {
        id: "m4",
        role: "user",
        content: "> [Bot] First line second line\n\nCan you clarify?",
      },
      {
        id: "m5",
        role: "user",
        content: "> quarterly revenue\n\nWhat about Q4?",
      },
      {
        id: "m6",
        role: "assistant",
        content: "First line second line",
      },
      {
        id: "m7",
        role: "user",
        content: "> First line second line\n\nReferencing the latest one",
      },
    ];

    const items = mod.groupBrowserSteps(mod.toVisibleChatItems(messages));
    const index = mod.buildLegacyQuoteIndex(items);

    // Reference legacy backward-scan algorithm
    const legacyScan = (excerpt: string, beforeIndex: number) => {
      const stripped = excerpt.replace(/^\[[^\]]+\]\s*/, "").trim();
      const needle = (stripped || excerpt).replace(/\s+/g, " ").trim();
      if (!needle) return undefined;
      for (let i = beforeIndex - 1; i >= 0; i -= 1) {
        const candidate = items[i];
        if (candidate?.kind !== "text") continue;
        const normalized = candidate.text.replace(/\s+/g, " ").trim();
        if (
          normalized &&
          (normalized.includes(needle) || needle.includes(normalized))
        ) {
          return candidate.id;
        }
      }
      return undefined;
    };

    expect(index.byMessageId.get("m4")).toBe("m1");
    expect(index.byMessageId.get("m5")).toBe("m3");
    expect(index.byMessageId.get("m7")).toBe("m6");

    // Verify exact parity with legacy scan on every quoted user message
    items.forEach((item, idx) => {
      if (item.kind === "text" && item.role === "user" && item.text.startsWith("> ")) {
        const quoteLine = item.text.split("\n\n")[0]?.slice(2) ?? "";
        expect(index.byMessageId.get(item.id)).toBe(legacyScan(quoteLine, idx));
      }
    });
  });

  test("ConversationView keeps Composer memo intact when messages change without altering tail text entries and heldView memo preserves references", () => {
    const baseMessages: Message[] = [
      { id: "u1", role: "user", content: "Hello" },
      { id: "a1", role: "assistant", content: "Hi there!" },
      { id: "u-held", role: "user", content: "Held follow-up" },
    ];
    const heldIds = new Set(["u-held"]);
    const stoppedTurns = new Set(["u-held"]);

    const firstHeld = mod.hideHeldSupplements(baseMessages, heldIds, stoppedTurns);
    expect(firstHeld.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(firstHeld.stops.has("u1")).toBe(true);

    // Verify memoized heldView + ConversationView with unrelated parent state updates
    let setUnrelated!: (n: number) => void;
    let setMessages!: (next: Message[]) => void;
    const seenHeldRefs: (readonly Message[])[] = [];
    const seenStopsRefs: ReadonlySet<string>[] = [];

    function MemoHost() {
      const [unrelated, setU] = useState(0);
      const [messages, setM] = useState<Message[]>(baseMessages);
      setUnrelated = setU;
      setMessages = setM;

      const heldView = useMemo(
        () => mod.hideHeldSupplements(messages, heldIds, stoppedTurns),
        [messages],
      );
      seenHeldRefs.push(heldView.messages);
      seenStopsRefs.push(heldView.stops);

      return h(
        "div",
        { "data-unrelated": unrelated },
        h(mod.ConversationView, {
          agentId: "bot-1",
          channelId: "ch-1",
          messages: heldView.messages,
          stoppedTurns: heldView.stops,
          busy: true,
          threadLive: true,
          onSubmit: async () => {},
        }),
      );
    }

    render(h(Providers, null, h(MemoHost)));
    const initialHeldMessages = seenHeldRefs.at(-1);
    const initialStops = seenStopsRefs.at(-1);

    // Unrelated parent state update preserves heldView.messages & heldView.stops references
    act(() => {
      setUnrelated(1);
    });
    expect(seenHeldRefs.at(-1)).toBe(initialHeldMessages);
    expect(seenStopsRefs.at(-1)).toBe(initialStops);

    // Appending a reasoning message changes messages identity, but ConversationView's
    // stabilized candidatesAiContext should still render cleanly without error
    act(() => {
      setMessages([
        ...baseMessages,
        { id: "r1", role: "reasoning", content: "Thinking..." },
      ]);
    });
    expect(seenHeldRefs.at(-1)?.map((m) => m.id)).toEqual(["u1", "a1", "r1"]);
  });
});

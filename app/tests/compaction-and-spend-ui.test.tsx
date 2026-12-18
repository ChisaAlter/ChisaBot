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
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";

type TestMods = {
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  COMPACTION_ACTIVITY_TYPE: typeof import("../src/components/channels/chat-transcript").COMPACTION_ACTIVITY_TYPE;
  ContextMeter: typeof import("../src/components/agents/context-meter").ContextMeter;
  WorkerCard: typeof import("../src/components/chat/worker-card").WorkerCard;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
  ConversationScopeProvider: typeof import("../src/lib/chat/conversation-scope").ConversationScopeProvider;
  formatUsdCost: typeof import("../src/lib/conversations/thread-context").formatUsdCost;
  threadContextKeys: typeof import("../src/lib/conversations/thread-context").threadContextKeys;
  modelSelectionKeys: typeof import("../src/lib/model-selection/queries").modelSelectionKeys;
  workerKeys: typeof import("../src/lib/conversations/workers").workerKeys;
};

let mods: TestMods;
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

function Providers({
  client,
  children,
}: {
  client?: QueryClient;
  children?: ReactNode;
}) {
  const qc = client ?? createTestClient();
  return h(
    QueryClientProvider,
    { client: qc },
    h(mods.TooltipProvider, null, children),
  );
}

beforeAll(async () => {
  if (!globalThis.window || !globalThis.document) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
  const [
    transcript,
    contextMeter,
    workerCard,
    tooltip,
    threadContext,
    modelSelection,
    workersMod,
    scopeMod,
  ] = await Promise.all([
    import("../src/components/channels/chat-transcript"),
    import("../src/components/agents/context-meter"),
    import("../src/components/chat/worker-card"),
    import("../src/components/ui/tooltip"),
    import("../src/lib/conversations/thread-context"),
    import("../src/lib/model-selection/queries"),
    import("../src/lib/conversations/workers"),
    import("../src/lib/chat/conversation-scope"),
  ]);
  mods = {
    ChatTranscript: transcript.ChatTranscript,
    COMPACTION_ACTIVITY_TYPE: transcript.COMPACTION_ACTIVITY_TYPE,
    ContextMeter: contextMeter.ContextMeter,
    WorkerCard: workerCard.WorkerCard,
    TooltipProvider: tooltip.TooltipProvider,
    ConversationScopeProvider: scopeMod.ConversationScopeProvider,
    formatUsdCost: threadContext.formatUsdCost,
    threadContextKeys: threadContext.threadContextKeys,
    modelSelectionKeys: modelSelection.modelSelectionKeys,
    workerKeys: workersMod.workerKeys,
  };
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 25));
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

describe("compaction notice pill, ContextMeter session spend, and WorkerCard usage", () => {
  test("动态复用聊天投影，工具结果原位更新，切换话题后隔离后台回合", async () => {
    const { ActivityOutlet, ActivityOutletProvider } = await import(
      "@/components/panels/activity-outlet"
    );
    const client = createTestClient();
    globalThis.fetch = (async () =>
      Response.json({ requests: [], items: [] })) as unknown as typeof fetch;
    const pending: Message[] = [
      { role: "user", id: "u1", content: "查阅工作区" },
      {
        id: "a1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "write1",
            type: "function",
            function: {
              name: "computer_write_file",
              arguments: JSON.stringify({
                path: "note.md",
                content: "private draft",
              }),
            },
          },
        ],
      },
    ];
    const done: Message[] = [
      ...pending,
      {
        id: "t1",
        role: "tool",
        toolCallId: "write1",
        content: "private result",
      },
      { id: "a2", role: "assistant", content: "写好了。" },
    ];
    const tree = (messages: Message[], botId: string, channelId: string) => (
      <Providers client={client}>
        <ActivityOutletProvider>
          <mods.ConversationScopeProvider
            agentId="channel-agent"
            botId="a"
            threadId="thread"
          >
            <mods.ChatTranscript
              agentId="a"
              busy={messages === pending}
              channelId="channel"
              messages={messages}
            />
          </mods.ConversationScopeProvider>
          <ActivityOutlet botId={botId} channelId={channelId} drawer={false} />
        </ActivityOutletProvider>
      </Providers>
    );
    const view = render(tree(pending, "a", "channel"));
    const log = view.getByLabelText("当前话题动态");
    expect(log.textContent).toContain("note.md");
    expect(log.textContent).not.toContain("private draft");
    expect(log.querySelector('[data-status="running"]')).toBeTruthy();
    const row = log.querySelector("details");
    if (!row) throw new Error("缺少动态行");
    row.open = true;
    view.rerender(tree(done, "a", "channel"));
    expect(log.querySelectorAll('[data-status="done"]').length).toBe(1);
    expect(log.querySelector("details")?.open).toBe(true);
    expect(log.textContent).toContain("预览文件");
    expect(log.textContent).not.toContain("private result");
    view.rerender(tree(done, "a", "other"));
    expect(view.queryByLabelText("当前话题动态")).toBeNull();
    view.rerender(tree(done, "b", "channel"));
    expect(view.queryByLabelText("当前话题动态")).toBeNull();
    view.rerender(tree(done, "a", "channel"));
    expect(view.getByLabelText("当前话题动态").textContent).toContain(
      "note.md",
    );
  });

  test("formatUsdCost formats priced amounts and marks unpriced models unavailable", () => {
    expect(mods.formatUsdCost(null)).toBe("费用不可用");
    expect(mods.formatUsdCost(undefined)).toBe("费用不可用");
    expect(mods.formatUsdCost(0)).toBe("$0.00");
    expect(mods.formatUsdCost(0.00005)).toBe("<$0.0001");
    expect(mods.formatUsdCost(0.0042)).toBe("$0.0042");
    expect(mods.formatUsdCost(0.125)).toBe("$0.125");
    expect(mods.formatUsdCost(3.64)).toBe("$3.64");
  });

  test("ChatTranscript renders centered non-interactive compaction notice pill", async () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "总结这份报告" },
      {
        id: "sess-1:compaction:5",
        role: "activity",
        activityType: mods.COMPACTION_ACTIVITY_TYPE,
        content: {
          id: "sess-1:compaction:5",
          seq: 5,
          at: "2026-12-13T10:00:00.000Z",
          beforeTokens: 48_000,
          afterTokens: 12_000,
          savedTokens: 36_000,
        },
      },
      { id: "a1", role: "assistant", content: "已完成报告总结。" },
    ];
    const view = render(
      h(
        Providers,
        null,
        h(mods.ChatTranscript, {
          agentId: "agent-1",
          messages,
        }),
      ),
    );
    await waitFor(() => {
      const pill = view.getByTestId("compaction-notice-pill");
      expect(pill.textContent).toContain("上下文已自动压缩");
      expect(pill.textContent).toContain("释放 36k tok");
      // 非交互：不包含 button 或链接
      expect(pill.querySelector("button")).toBeNull();
      expect(pill.querySelector("a")).toBeNull();
    });
  });

  test("ContextMeter popover displays cumulative tokens, estimated USD cost, and recent turns", async () => {
    const qc = createTestClient();
    qc.setQueryData(mods.modelSelectionKeys.agent("agent-1"), {
      available: true,
      model: "openai/gpt-4o",
    });
    qc.setQueryData(mods.modelSelectionKeys.catalog, {
      models: [{ id: "openai/gpt-4o", contextWindow: 128_000 }],
    });
    qc.setQueryData(mods.threadContextKeys.thread("agent-1", "thread-1"), {
      available: true,
      reading: {
        tokens: 16_000,
        inputTokens: 15_000,
        outputTokens: 1_000,
        model: "openai/gpt-4o",
        source: "measured",
        session: {
          turns: 3,
          inputTokens: 45_000,
          outputTokens: 5_000,
          totalTokens: 50_000,
          costUsd: 0.1625,
          hasUnpricedTurns: false,
          recentTurns: [
            {
              at: "2026-12-13T10:02:00.000Z",
              inputTokens: 15_000,
              outputTokens: 1_000,
              tokens: 16_000,
              model: "openai/gpt-4o",
              costUsd: 0.0475,
            },
            {
              at: "2026-12-13T10:01:00.000Z",
              inputTokens: 10_000,
              outputTokens: 2_000,
              tokens: 12_000,
              model: "custom/local-model",
              costUsd: null,
            },
          ],
        },
      },
    });

    const view = render(
      h(
        Providers,
        { client: qc },
        h(mods.ContextMeter, {
          agentId: "agent-1",
          running: false,
          threadId: "thread-1",
        }),
      ),
    );
    const trigger = view.getByRole("button");
    fireEvent.click(trigger);

    await waitFor(() => {
      const tokensNode = document.body.querySelector(
        '[data-testid="context-session-tokens"]',
      );
      const costNode = document.body.querySelector(
        '[data-testid="context-session-cost"]',
      );
      const recentNode = document.body.querySelector(
        '[data-testid="context-recent-turns"]',
      );
      expect(tokensNode?.textContent).toContain("50k tokens");
      expect(tokensNode?.textContent).toContain("3 轮");
      expect(costNode?.textContent).toContain("$0.163");
      expect(recentNode?.textContent).toContain("gpt-4o");
      expect(recentNode?.textContent).toContain("费用不可用");
    });
  });

  test("WorkerCard shows token and cost metadata inside expanded WorkerCardBody", async () => {
    const qc = createTestClient();
    qc.setQueryData(mods.workerKeys.thread("t-1"), [
      {
        id: "w-1",
        title: "检索文档",
        parentThreadId: "t-1",
        agentId: "agent-1",
        status: "done",
        step: null,
        plan: [],
        summary: "已完成检索",
        error: null,
        resultMessageId: null,
        createdAt: "2026-12-13T10:00:00.000Z",
        startedAt: "2026-12-13T10:00:01.000Z",
        finishedAt: "2026-12-13T10:00:08.000Z",
        usage: {
          inputTokens: 10_000,
          outputTokens: 2_000,
          totalTokens: 12_000,
          model: "gpt-4o-mini",
          costUsd: 0.0027,
        },
      },
    ]);

    const view = render(
      <Providers client={qc}>
        <mods.ConversationScopeProvider agentId="agent-1" threadId="t-1">
          <mods.WorkerCard workerId="w-1" />
        </mods.ConversationScopeProvider>
      </Providers>,
    );

    const toggle = view.getByRole("button");
    fireEvent.click(toggle);

    await waitFor(() => {
      const usage = view.getByTestId("worker-usage");
      expect(usage.textContent).toContain("12k tokens");
      expect(usage.textContent).toContain("$0.0027");
    });
  });
});

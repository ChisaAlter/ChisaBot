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
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  deriveBotLiveTelemetry,
  publishBotActivity,
  publishBotTelemetry,
  recordCompletedBotTelemetry,
  registerBotRetryHandler,
  registerBotStopHandler,
  resolveIslandSummary,
} from "@/lib/agents/bot-activity";
import { publishBotChat } from "@/lib/agents/bot-chat-context";
import { agentKeys } from "@/lib/agents/queries";
import type { ApprovalInboxData } from "@/lib/approvals";
import { channelKeys } from "@/lib/channels/queries";
import { confirmKeys } from "@/lib/confirmations";
import { workerKeys } from "@/lib/conversations/workers";
import { mergePendingActionItems } from "@/lib/pending-actions";
import type { ConfirmRequestView } from "../../shared/confirmations";

let GlassShell: typeof import("@/components/layout/glass-shell").GlassShell;
let TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;

const EMPTY_APPROVALS: ApprovalInboxData = {
  enabled: true,
  requests: [],
  rules: [],
  teamRules: [],
  questions: [],
};

const TEST_AGENTS = [
  {
    id: "bot-xingling",
    name: "星灵",
    title: "主力助手",
    roleDescription: "",
    avatarSeed: "xingling",
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: false,
    hasCallbackToken: false,
    hidden: false,
    pinned: true,
    systemOwned: false,
    canManage: true,
    mine: true,
  },
  {
    id: "bot-zhimeng",
    name: "织梦",
    title: "协作伙伴",
    roleDescription: "",
    avatarSeed: "zhimeng",
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: false,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: true,
    mine: true,
  },
];

function createTestQueryClient(options?: {
  approvals?: ApprovalInboxData;
  confirms?: ConfirmRequestView[];
}) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  qc.setQueryData(["approvals"], options?.approvals ?? EMPTY_APPROVALS);
  qc.setQueryData(confirmKeys.recent, options?.confirms ?? []);
  qc.setQueryData(agentKeys.list(false), TEST_AGENTS);
  qc.setQueryData(channelKeys.list(), {
    pages: [
      {
        channels: [
          {
            id: "ch-xingling",
            name: "默认会话",
            summary: "灵动岛交互优化",
            agentIds: ["bot-xingling"],
            threadId: "thread-xingling",
            active: true,
            lastMessageAt: "2026-12-10T00:00:00.000Z",
            lastMessage: null,
            lastMessageAgentId: null,
            createdAt: "2026-12-10T00:00:00.000Z",
            pinned: false,
            lastReadAt: null,
          },
        ],
        nextCursor: null,
      },
    ],
    pageParams: [""],
  });
  qc.setQueryData(workerKeys.owner, []);
  return qc;
}

function installViewport(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: 900,
  });
  window.matchMedia = ((query: string) => {
    let matches = false;
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (maxMatch) matches = width <= Number(maxMatch[1]);
    else if (minMatch) matches = width >= Number(minMatch[1]);
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  }) as typeof window.matchMedia;
}

let activeQueryClients: QueryClient[] = [];
let cleanups: (() => void)[] = [];
let registeredHere = false;
let savedFetch: typeof globalThis.fetch | null = null;

async function renderIslandShell(qc: QueryClient, width = 1280) {
  installViewport(width);
  activeQueryClients.push(qc);
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => (
      <GlassShell scope="app" sidebar={<aside data-testid="test-sidebar" />}>
        <div data-testid="test-stage-content">{"对话正文"}</div>
      </GlassShell>
    ),
  });
  const approvalsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/approvals",
    component: () => <div data-testid="approvals-page">{"待处理"}</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, approvalsRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { ...view, router };
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
  const [glassShellMod, tooltipMod] = await Promise.all([
    import("@/components/layout/glass-shell"),
    import("@/components/ui/tooltip"),
  ]);
  GlassShell = glassShellMod.GlassShell;
  TooltipProvider = tooltipMod.TooltipProvider;
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

beforeEach(() => {
  activeQueryClients = [];
  cleanups = [];
  installViewport(1280);
  savedFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  for (const botId of ["bot-xingling", "bot-zhimeng"]) {
    publishBotActivity(botId, null);
    publishBotTelemetry(botId, null);
    recordCompletedBotTelemetry(botId, null);
  }
  cleanup();
  for (const qc of activeQueryClients) qc.clear();
  activeQueryClients = [];
  if (savedFetch) {
    globalThis.fetch = savedFetch;
    savedFetch = null;
  }
});

describe("灵动岛 v7 高维文案与遥测引擎", () => {
  test("deriveBotLiveTelemetry 按意图与工具大类升维，绝不泄漏裸路径或 URL", () => {
    const thinkingMsgs: Message[] = [
      {
        id: "u-1",
        role: "user",
        content: "（你在处理上一条消息的过程中，用户补充说）请帮我排查 /etc/secret/config.json 报错并对比官网说明",
      },
    ];
    const tThink = deriveBotLiveTelemetry({
      messages: thinkingMsgs,
      busy: true,
    });
    expect(tThink.phase).toBe("thinking");
    expect(tThink.toolCategory).toBeNull();
    expect(tThink.turnPromptExcerpt).toContain("请帮我排查");

    const fileWorkingMsgs: Message[] = [
      ...thinkingMsgs,
      {
        id: "a-1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc-1",
            type: "function",
            function: {
              name: "computer_write_file",
              arguments: JSON.stringify({
                path: "C:/AI/ChisaBot/app/src/components/layout/working-crew-strip.tsx",
              }),
            },
          },
        ],
      },
    ];
    const tFiles = deriveBotLiveTelemetry({
      messages: fileWorkingMsgs,
      busy: true,
    });
    expect(tFiles.phase).toBe("working");
    expect(tFiles.toolCategory).toBe("files");
    expect(tFiles.recentSteps).toEqual(["读写并核查文件"]);
    expect(tFiles.recentSteps.join(" ")).not.toContain("working-crew-strip.tsx");

    const multiMsgs: Message[] = [
      ...fileWorkingMsgs,
      {
        id: "tr-1",
        role: "tool",
        toolCallId: "tc-1",
        content: "ok",
      },
      {
        id: "a-2",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc-2",
            type: "function",
            function: {
              name: "web_search",
              arguments: JSON.stringify({ query: "linear status pill" }),
            },
          },
          {
            id: "tc-3",
            type: "function",
            function: {
              name: "computer_read_file",
              arguments: JSON.stringify({ path: "README.md" }),
            },
          },
        ],
      },
    ];
    const tMulti = deriveBotLiveTelemetry({ messages: multiMsgs, busy: true });
    expect(tMulti.phase).toBe("working");
    expect(tMulti.toolCategory).toBe("multi");
    expect(tMulti.recentSteps.join(" ")).not.toContain("linear status pill");

    const streamingAfterTools: Message[] = [
      ...multiMsgs,
      { id: "tr-2", role: "tool", toolCallId: "tc-2", content: "found" },
      { id: "tr-3", role: "tool", toolCallId: "tc-3", content: "read" },
      {
        id: "a-3",
        role: "assistant",
        content: "已核对完成，下面为你整理结论：",
      },
    ];
    const tStream = deriveBotLiveTelemetry({
      messages: streamingAfterTools,
      busy: true,
    });
    expect(tStream.phase).toBe("streaming");
    expect(tStream.hadTools).toBe(true);
    expect(tStream.doneLabel).toBeTruthy();

    const tError = deriveBotLiveTelemetry({
      messages: thinkingMsgs,
      busy: false,
      runError: "Model request timed out after 30s",
    });
    expect(tError.interruptedKind).toBe("error");
    expect(tError.errorTitle).toBe("模型响应超时");
    expect(tError.retryable).toBe(true);

    const tStopped = deriveBotLiveTelemetry({
      messages: fileWorkingMsgs,
      busy: false,
      stopping: true,
    });
    expect(tStopped.interruptedKind).toBe("stopped");
  });

  test("resolveIslandSummary 为所有状态返回紧凑高维短句与展开完整意图", () => {
    expect(
      resolveIslandSummary({ kind: "idle", topicTitle: "灵动岛重构" }),
    ).toEqual({
      compactLine: "",
      expandedLine: "当前话题：灵动岛重构 · 在线待命",
    });

    expect(resolveIslandSummary({ kind: "thinking" }).compactLine).toBe(
      "正在梳理思路作答",
    );
    expect(
      resolveIslandSummary({
        kind: "streaming",
        telemetry: deriveBotLiveTelemetry({
          messages: [
            { id: "u", role: "user", content: "总结" },
            { id: "a", role: "assistant", content: "你好" },
          ],
          busy: true,
        }),
      }).compactLine,
    ).toBe("正在整理回复内容");

    expect(
      resolveIslandSummary({
        kind: "working",
        telemetry: deriveBotLiveTelemetry({
          messages: [
            { id: "u", role: "user", content: "查网页" },
            {
              id: "a",
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "web_search", arguments: "{}" },
                },
              ],
            },
          ],
          busy: true,
        }),
      }).compactLine,
    ).toBe("正在查阅外部资料");

    expect(
      resolveIslandSummary({
        kind: "parallel",
        activeWorkerCount: 2,
        extraBusyCrewCount: 1,
      }).compactLine,
    ).toBe("2 个并行任务运行中");

    expect(
      resolveIslandSummary({
        kind: "attention",
        topAttention: { kind: "confirm", categoryLabel: "操作你的电脑" },
      }).compactLine,
    ).toBe("等你确认：操作你的电脑");

    expect(resolveIslandSummary({
      kind: "attention",
      topAttention: { kind: "request", handOff: true, target: "签署文件" },
    })).toEqual({compactLine: "需要你亲自完成", expandedLine: "请亲自完成：签署文件"});

    expect(
      resolveIslandSummary({
        kind: "done",
        telemetry: deriveBotLiveTelemetry({
          messages: [
            { id: "u", role: "user", content: "查文件" },
            {
              id: "a",
              role: "assistant",
              content: "好了",
              toolCalls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "computer_read_file", arguments: "{}" },
                },
              ],
            },
            { id: "t1", role: "tool", toolCallId: "c1", content: "done" },
          ],
          busy: false,
        }),
      }).compactLine,
    ).toBe("已核查并完成答复");

    expect(
      resolveIslandSummary({ kind: "interrupted" }).compactLine,
    ).toBe("已停止本轮回答");

    expect(
      resolveIslandSummary({
        kind: "error",
        telemetry: deriveBotLiveTelemetry({
          messages: [{ id: "u", role: "user", content: "hi" }],
          busy: false,
          runError: "timeout",
        }),
      }),
    ).toEqual({
      compactLine: "本轮未完成",
      expandedLine: "可能是网络或服务商繁忙，稍后重试或切换模型。",
    });
  });
});

describe("WorkingCrewStrip v7 组件行为验证", () => {
  test("空闲 single(32px结构) ↔ 工作中 dual(双层高维短句)，且 +N 仅在第二行呈现", async () => {
    cleanups.push(
      publishBotChat({
        agentId: "bot-xingling",
        fallbackName: "星灵",
        settingsOpen: false,
        computerOpen: false,
        needsYou: false,
        freshTopic: false,
        canSettings: true,
        canComputer: false,
        canNewTopic: true,
        toggleSettings: () => {},
        toggleComputer: () => {},
        newTopic: () => {},
      }),
    );

    const qc = createTestQueryClient();
    const view = await renderIslandShell(qc);

    const strip = view.getByTestId("working-crew-strip");
    const shell = view.getByTestId("living-island-shell");
    const compactBtn = view.getByTestId("working-crew-chip-bot-xingling");

    // 1. 空闲态：strict single 布局
    expect(shell.getAttribute("data-layout")).toBe("single");
    expect(shell.getAttribute("data-state")).toBe("idle");
    expect(shell.getAttribute("data-edge-mode")).toBe("none");
    expect(compactBtn.querySelector(".dyn-primary-row")?.textContent).toContain(
      "星灵",
    );
    expect(compactBtn.querySelector(".dyn-status-row")).toBeNull();
    expect(compactBtn.querySelector(".dyn-avatar-dot")).not.toBeNull();

    // 2. 切入工具执行：切为 dual 双层并呈高维短句（屏蔽底层文件路径）
    act(() => {
      cleanups.push(publishBotActivity("bot-xingling", "working"));
      cleanups.push(
        publishBotTelemetry(
          "bot-xingling",
          deriveBotLiveTelemetry({
            messages: [
              { id: "u-1", role: "user", content: "检查灵动岛布局代码" },
              {
                id: "a-1",
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: {
                      name: "computer_read_file",
                      arguments: JSON.stringify({
                        path: "app/src/components/layout/working-crew-strip.tsx",
                      }),
                    },
                  },
                ],
              },
            ],
            busy: true,
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(shell.getAttribute("data-layout")).toBe("dual");
      expect(shell.getAttribute("data-state")).toBe("working");
      expect(shell.getAttribute("data-edge-mode")).toBe("flow");
    });
    expect(compactBtn.querySelector(".dyn-status-row")?.textContent).toContain(
      "正在操作电脑文件",
    );
    expect(compactBtn.textContent).not.toContain("working-crew-strip.tsx");
    expect(strip.getAttribute("data-island-state")).toBe("working");

    // 3. 加入多伙伴并行：+1 徽标（working-crew-more）严格落在第二行 .dyn-status-row，第一行零破坏
    act(() => {
      cleanups.push(publishBotActivity("bot-zhimeng", "thinking"));
      qc.setQueryData(workerKeys.owner, [
        {
          id: "w-1",
          title: "样式巡检",
          parentThreadId: "thread-xingling",
          agentId: "bot-xingling",
          status: "running",
          step: "核对 tokens",
          plan: [],
          summary: null,
          error: null,
          resultMessageId: null,
          createdAt: "2026-12-10T00:00:01.000Z",
          startedAt: "2026-12-10T00:00:01.000Z",
          finishedAt: null,
        },
        {
          id: "w-2",
          title: "文案对比",
          parentThreadId: "thread-xingling",
          agentId: "bot-xingling",
          status: "running",
          step: "梳理阶段词",
          plan: [],
          summary: null,
          error: null,
          resultMessageId: null,
          createdAt: "2026-12-10T00:00:02.000Z",
          startedAt: "2026-12-10T00:00:02.000Z",
          finishedAt: null,
        },
      ]);
    });

    await waitFor(() => {
      expect(shell.getAttribute("data-state")).toBe("parallel");
      expect(view.getByTestId("working-crew-more").textContent).toBe("+1");
    });

    const primaryRow = compactBtn.querySelector(".dyn-primary-row");
    const statusRow = compactBtn.querySelector(".dyn-status-row");
    expect(
      primaryRow?.querySelector('[data-testid="working-crew-more"]'),
    ).toBeNull();
    expect(
      statusRow?.querySelector('[data-testid="working-crew-more"]'),
    ).not.toBeNull();
    expect(statusRow?.textContent).toContain("2 个并行任务运行中");
  });

  test("单任务展开仅出两段轻量停，多任务展开呈现 GlassTabs 与滑动安全停", async () => {
    let stopCount = 0;
    cleanups.push(
      registerBotStopHandler("bot-xingling", () => {
        stopCount += 1;
      }),
    );
    cleanups.push(publishBotActivity("bot-xingling", "working"));
    cleanups.push(
      publishBotTelemetry(
        "bot-xingling",
        deriveBotLiveTelemetry({
          messages: [
            { id: "u-1", role: "user", content: "核查官网改动" },
            {
              id: "a-1",
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: "tc-1",
                  type: "function",
                  function: {
                    name: "web_search",
                    arguments: JSON.stringify({ query: "ui spec" }),
                  },
                },
              ],
            },
          ],
          busy: true,
        }),
      ),
    );

    const qc = createTestQueryClient();
    const view = await renderIslandShell(qc);

    fireEvent.click(view.getByTestId("working-crew-chip-bot-xingling"));
    await waitFor(() => {
      expect(
        view.getByTestId("living-island-shell").getAttribute("data-expanded"),
      ).toBe("true");
    });

    // 单任务：有轻量停止，无红滑块
    const singleStopBtn = view.getByTestId("living-island-stop-single");
    expect(singleStopBtn.textContent).toBe("停止任务");
    expect(view.queryByTestId("living-island-stop")).toBeNull();

    // 第一下仅进入二次确认，第二下才触发停止并收起
    fireEvent.click(singleStopBtn);
    expect(singleStopBtn.getAttribute("data-armed")).toBe("true");
    expect(singleStopBtn.textContent).toBe("确认停止？");
    expect(stopCount).toBe(0);

    fireEvent.click(singleStopBtn);
    expect(stopCount).toBe(1);
    await waitFor(() => {
      expect(
        view.getByTestId("living-island-shell").getAttribute("data-expanded"),
      ).toBe("false");
    });

    // 切为多任务并行后重新展开：出现 GlassTabs 伙伴切轨与 GlassSlideToConfirm 批量滑块
    act(() => {
      cleanups.push(publishBotActivity("bot-zhimeng", "thinking"));
      qc.setQueryData(workerKeys.owner, [
        {
          id: "w-a",
          title: "任务 A",
          parentThreadId: "thread-xingling",
          agentId: "bot-xingling",
          status: "running",
          step: "执行中",
          plan: [],
          summary: null,
          error: null,
          resultMessageId: null,
          createdAt: "2026-12-10T00:00:01.000Z",
          startedAt: "2026-12-10T00:00:01.000Z",
          finishedAt: null,
        },
        {
          id: "w-b",
          title: "任务 B",
          parentThreadId: "thread-xingling",
          agentId: "bot-xingling",
          status: "running",
          step: "排队中",
          plan: [],
          summary: null,
          error: null,
          resultMessageId: null,
          createdAt: "2026-12-10T00:00:02.000Z",
          startedAt: "2026-12-10T00:00:02.000Z",
          finishedAt: null,
        },
      ]);
    });

    fireEvent.click(view.getByTestId("working-crew-chip-bot-xingling"));
    await waitFor(() => {
      expect(view.getByTestId("living-island-crew-rail")).toBeTruthy();
      expect(view.getByTestId("living-island-stop")).toBeTruthy();
    });
    expect(view.queryByTestId("living-island-stop-single")).toBeNull();
  });

  test("三源合一待审批队列翻页与批准/确认决策交互闭环", async () => {
    const approvals: ApprovalInboxData = {
      enabled: true,
      requests: [
        {
          id: "req-1",
          status: "pending",
          createdAt: "2026-12-10T00:03:00.000Z",
          originTaskTitle: "代码构建巡检",
          action: {
            botId: "bot-xingling",
            toolRef: "shell.exec",
            effect: "exec",
            scope: "workspace",
            threadId: "thread-1",
            args: { command: "bun run check" },
            target: "bun run check",
          },
        },
      ],
      rules: [],
      teamRules: [],
      questions: [
        {
          id: "q-1",
          botId: "bot-zhimeng",
          threadId: "thread-2",
          question: "需要补充哪组主题截图？",
          originTaskTitle: "设计验收",
          createdAt: "2026-12-10T00:01:00.000Z",
        },
      ],
    };
    const confirms: ConfirmRequestView[] = [
      {
        id: "cf-1",
        agentId: "bot-xingling",
        threadId: "thread-1",
        toolCallId: "tc-cf",
        category: "device",
        tool: "computer_run_command",
        title: "运行本地验证",
        target: "node verify.mjs",
        details: [{ label: "环境", value: "隔离工作区" }],
        status: "pending",
        originTaskTitle: "实机核验",
        decidedVia: null,
        createdAt: "2026-12-10T00:02:00.000Z",
        decidedAt: null,
        expiresAt: "2026-12-10T01:00:00.000Z",
      },
    ];

    expect(mergePendingActionItems(approvals, confirms).map((i) => i.key)).toEqual([
      "request:req-1",
      "confirm:cf-1",
      "question:q-1",
    ]);

    let serverApprovals: ApprovalInboxData = structuredClone(approvals);
    let serverConfirms: ConfirmRequestView[] = structuredClone(confirms);
    const postedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST") {
        postedUrls.push(url);
        if (url.includes("/api/confirmations/requests/cf-1")) {
          serverConfirms = serverConfirms.map((c) =>
            c.id === "cf-1" ? { ...c, status: "approved" } : c,
          );
        }
        if (url.includes("/api/approvals/req-1/decision")) {
          serverApprovals = {
            ...serverApprovals,
            requests: serverApprovals.requests.map((r) =>
              r.id === "req-1" ? { ...r, status: "approved" } : r,
            ),
          };
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/approvals")) {
        return new Response(JSON.stringify(serverApprovals), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/confirmations/requests")) {
        return new Response(
          JSON.stringify({ requests: serverConfirms, nextCursor: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      cleanups.push(publishBotActivity("bot-xingling", "working"));
      const qc = createTestQueryClient({
        approvals: serverApprovals,
        confirms: serverConfirms,
      });
      const view = await renderIslandShell(qc);

      // 运行中叠加待确认计数角标
      expect(view.getByTestId("living-island-badge").textContent).toContain("3");

      // 点开展开查看第 3 层三源队列并翻页
      fireEvent.click(view.getByTestId("working-crew-chip-bot-xingling"));
      const bar = view.getByTestId("living-island-approval-bar");
      expect(bar.textContent).toContain("1/3");
      expect(bar.textContent).toContain("bun run check");
      expect(view.getByTestId("living-island-allow-always")).toBeTruthy();

      // 翻到第 2 项（confirm 卡片）
      fireEvent.click(view.getByTestId("living-island-approval-next"));
      await waitFor(() => {
        expect(bar.textContent).toContain("2/3");
      });
      expect(bar.textContent).toContain("操作你的电脑");
      expect(bar.textContent).toContain("node verify.mjs");
      expect(bar.textContent).toContain("运行本地验证");
      expect(bar.textContent).toContain("隔离工作区");

      // 先预览第 3 项（question）再退回第 2 项 confirm 并执行批准，验证真实 3 -> 2 递减
      fireEvent.click(view.getByTestId("living-island-approval-next"));
      await waitFor(() => {
        expect(bar.textContent).toContain("3/3");
        expect(bar.textContent).toContain("需要补充哪组主题截图");
      });

      fireEvent.click(view.getByTestId("living-island-approval-prev"));
      await waitFor(() => {
        expect(bar.textContent).toContain("2/3");
      });
      fireEvent.click(view.getByTestId("living-island-approve"));
      await waitFor(() => {
        expect(postedUrls.some((u) => u.includes("/api/confirmations/requests/cf-1"))).toBe(
          true,
        );
        expect(view.getByTestId("living-island-badge").textContent).toContain("2");
      });

      // 回到第 1 项 request 执行 allow_once，验证 2 -> 1 递减
      fireEvent.click(view.getByTestId("living-island-approval-prev"));
      await waitFor(() => {
        expect(bar.textContent).toContain("1/2");
      });
      fireEvent.click(view.getByTestId("living-island-approve"));
      await waitFor(() => {
        expect(postedUrls.some((u) => u.includes("/api/approvals/req-1/decision"))).toBe(
          true,
        );
        expect(view.getByTestId("living-island-badge").textContent).toContain("1");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("done 态悬停冻结不闪退，移出 400ms 缓冲后归位；error 态常驻支持重试", async () => {
    const origDateNow = Date.now;
    const origSetTimeout = window.setTimeout;
    const origClearTimeout = window.clearTimeout;
    let clockOffsetMs = 0;
    let nextTimerId = 100_000;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();

    Date.now = () => origDateNow() + clockOffsetMs;
    window.setTimeout = ((fn: TimerHandler, delay = 0, ...args: unknown[]) => {
      const ms = Number(delay) || 0;
      if (ms < 200 || typeof fn !== "function") {
        return origSetTimeout(fn, delay, ...args);
      }
      const id = ++nextTimerId;
      timers.set(id, {
        fireAt: Date.now() + ms,
        fn: () => (fn as (...a: unknown[]) => void)(...args),
      });
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => {
      if (typeof id === "number" && timers.has(id)) {
        timers.delete(id);
        return;
      }
      origClearTimeout(id);
    }) as typeof window.clearTimeout;

    const advanceTime = (ms: number) => {
      clockOffsetMs += ms;
      const now = Date.now();
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.fireAt <= now) {
          timers.delete(id);
          entry.fn();
        }
      }
    };

    try {
      let retryCalls = 0;
      cleanups.push(
        publishBotChat({
          agentId: "bot-xingling",
          fallbackName: "星灵",
          settingsOpen: false,
          computerOpen: false,
          needsYou: false,
          freshTopic: false,
          canSettings: true,
          canComputer: false,
          canNewTopic: true,
          toggleSettings: () => {},
          toggleComputer: () => {},
          newTopic: () => {},
        }),
      );
      cleanups.push(
        registerBotRetryHandler("bot-xingling", () => {
          retryCalls += 1;
        }),
      );

      const stopActivity = publishBotActivity("bot-xingling", "working");
      const telemetryDone = deriveBotLiveTelemetry({
        messages: [
          { id: "u", role: "user", content: "核验代码" },
          {
            id: "a",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "t1",
                type: "function",
                function: { name: "computer_read_file", arguments: "{}" },
              },
            ],
          },
          { id: "r1", role: "tool", toolCallId: "t1", content: "ok" },
        ],
        busy: true,
      });
      const stopTelemetry = publishBotTelemetry("bot-xingling", telemetryDone);

      const qc = createTestQueryClient();
      const view = await renderIslandShell(qc);
      const strip = view.getByTestId("working-crew-strip");
      const shell = view.getByTestId("living-island-shell");

      // 正常结束进入 done（触发翠绿扫光）
      act(() => {
        recordCompletedBotTelemetry("bot-xingling", {
          ...telemetryDone,
          phase: "streaming",
          hadTools: true,
        });
        stopTelemetry();
        stopActivity();
      });

      await waitFor(() => {
        expect(shell.getAttribute("data-state")).toBe("done");
      });
      expect(shell.classList.contains("is-done-sweep")).toBe(true);
      expect(shell.textContent).toContain("已核查并完成答复");

      // 鼠标悬停：冻结 3000ms 倒计时，即使推进 5000ms 也不闪退回 idle
      act(() => {
        fireEvent.mouseEnter(strip);
      });
      act(() => {
        advanceTime(5000);
      });
      expect(shell.getAttribute("data-state")).toBe("done");

      // 鼠标移出：保留 400ms 缓冲，前 300ms 仍在，满 400ms 后归位 idle
      act(() => {
        fireEvent.mouseLeave(strip);
      });
      act(() => {
        advanceTime(300);
      });
      expect(shell.getAttribute("data-state")).toBe("done");

      act(() => {
        advanceTime(150);
      });
      await waitFor(() => {
        expect(shell.getAttribute("data-state")).toBe("idle");
      });

      act(() => {
        cleanups.push(
          publishBotTelemetry(
            "bot-xingling",
            deriveBotLiveTelemetry({
              messages: [],
              busy: false,
              runError: "model credential is not configured",
            }),
          ),
        );
      });
      expect(shell.getAttribute("data-state")).toBe("idle");

      // 模拟运行出错常驻：推进 10 秒仍保持 error，点开可立即重试
      act(() => {
        cleanups.push(
          publishBotTelemetry(
            "bot-xingling",
            deriveBotLiveTelemetry({
              messages: [{ id: "u", role: "user", content: "重试任务" }],
              busy: false,
              runError: "timeout",
            }),
          ),
        );
      });
      await waitFor(() => {
        expect(shell.getAttribute("data-state")).toBe("error");
      });
      act(() => {
        advanceTime(10_000);
      });
      expect(shell.getAttribute("data-state")).toBe("error");
      expect(shell.getAttribute("data-edge-mode")).toBe("none");
      expect(shell.textContent).not.toContain("中断：");
      const errorChip = view.getByTestId("working-crew-chip-bot-xingling");
      expect(errorChip.querySelector(".dyn-activity")).toBeNull();
      expect(errorChip.querySelector(".dyn-error-ico")).not.toBeNull();

      fireEvent.click(errorChip);
      const heroBadge = view.container.querySelector(".dyn-hero-badge");
      expect(heroBadge?.classList.contains("danger")).toBe(false);
      expect(
        view.container.querySelector(".dyn-outcome-card")?.getAttribute("data-outcome"),
      ).toBe("error");
      fireEvent.click(view.getByTestId("living-island-retry"));
      expect(retryCalls).toBe(1);
    } finally {
      Date.now = origDateNow;
      window.setTimeout = origSetTimeout;
      window.clearTimeout = origClearTimeout;
    }
  });

  test("IslandElapsedTimer 叶子计时器仅在展开态每秒独立刷新，收起态零定时器且 tick 零回流", async () => {
    const origDateNow = Date.now;
    const origSetInterval = window.setInterval;
    const origClearInterval = window.clearInterval;
    const origGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;

    let clockOffsetMs = 0;
    let nextIntervalId = 200_000;
    const activeIntervals = new Map<number, { ms: number; fn: () => void }>();
    let rectCallsDuringTicks = 0;
    let trackingRectCalls = false;

    Date.now = () => origDateNow() + clockOffsetMs;
    window.setInterval = ((fn: TimerHandler, delay = 0, ...args: unknown[]) => {
      const ms = Number(delay) || 0;
      if (ms === 1000 && typeof fn === "function") {
        const id = ++nextIntervalId;
        activeIntervals.set(id, {
          ms,
          fn: () => (fn as (...a: unknown[]) => void)(...args),
        });
        return id;
      }
      return origSetInterval(fn, delay, ...args);
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => {
      if (typeof id === "number" && activeIntervals.has(id)) {
        activeIntervals.delete(id);
        return;
      }
      origClearInterval(id);
    }) as typeof window.clearInterval;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (trackingRectCalls) rectCallsDuringTicks += 1;
      return origGetBoundingClientRect.call(this);
    };

    try {
      const stopActivity = publishBotActivity("bot-xingling", "working");
      cleanups.push(stopActivity);
      const stopTelemetry = publishBotTelemetry("bot-xingling", {
        ...deriveBotLiveTelemetry({
          messages: [{ id: "u", role: "user", content: "持续分析" }],
          busy: true,
        }),
        startedAt: Date.now() - 1000,
      });
      cleanups.push(stopTelemetry);

      const qc = createTestQueryClient();
      const view = await renderIslandShell(qc);
      const shell = view.getByTestId("living-island-shell");

      // 收起态不挂载计时器叶子，不注册 1000ms 定时器
      expect(view.queryByTestId("living-island-elapsed")).toBeNull();
      expect(activeIntervals.size).toBe(0);

      // 展开后挂载 IslandElapsedTimer，注册 1 个 1000ms 定时器
      fireEvent.click(view.getByTestId("working-crew-chip-bot-xingling"));
      const elapsedEl = await waitFor(() =>
        view.getByTestId("living-island-elapsed"),
      );
      expect(elapsedEl.textContent).toBe("1 秒");
      expect(activeIntervals.size).toBe(1);

      // 推进 2 次 1s tick：仅更新计时器文本，零布局测量回流，零内联宽高写入
      trackingRectCalls = true;
      act(() => {
        clockOffsetMs += 1000;
        for (const entry of activeIntervals.values()) entry.fn();
      });
      expect(elapsedEl.textContent).toBe("2 秒");

      act(() => {
        clockOffsetMs += 1000;
        for (const entry of activeIntervals.values()) entry.fn();
      });
      trackingRectCalls = false;

      expect(elapsedEl.textContent).toBe("3 秒");
      expect(rectCallsDuringTicks).toBe(0);
      expect(shell.style.width).toBe("");
      expect(shell.style.height).toBe("");

      // 收起后立即清理定时器并卸载计时器叶子
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => {
        expect(view.queryByTestId("living-island-elapsed")).toBeNull();
      });
      expect(activeIntervals.size).toBe(0);
    } finally {
      Date.now = origDateNow;
      window.setInterval = origSetInterval;
      window.clearInterval = origClearInterval;
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
    }
  });
});

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { firstValueFrom, toArray } from "rxjs";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import {
  abortAllSessions,
  ConversationSession,
  injectThreadOverrideForwardedProps,
} from "@/lib/chat/session-client";
import {
  adoptNewTopicReasoningOverride,
  clearThreadReasoningOverride,
  EMPTY_THREAD_REASONING_OVERRIDE,
  getThreadReasoningOverride,
  newTopicThreadKey,
  resetAllThreadReasoningOverridesForTest,
  setThreadReasoningAccount,
  setThreadReasoningOverride,
  subscribeThreadReasoningOverride,
} from "@/lib/chat/thread-reasoning-overrides";
import { modelSelectionKeys } from "@/lib/model-selection/queries";
import type {
  AgentModelState,
  ModelCatalog,
} from "../../shared/model-selection";

let ModelPicker: typeof import("@/components/agents/model-picker").ModelPicker;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

const SAMPLE_CATALOG: ModelCatalog = {
  models: [
    { id: "grok-4.7", label: "grok-4.7", provider: "" },
    {
      id: "openai/gpt-5",
      label: "GPT-5",
      provider: "openai",
      providerName: "OpenAI",
    },
    {
      id: "anthropic/claude-sonnet-4",
      label: "Claude Sonnet 4",
      provider: "anthropic",
      providerName: "Anthropic",
    },
  ],
  fetchedAt: Date.now(),
  source: "gateway",
};

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const mod = await import("@/components/agents/model-picker");
  ModelPicker = mod.ModelPicker;
});

beforeEach(() => {
  resetAllThreadReasoningOverridesForTest();
  abortAllSessions();
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  abortAllSessions();
  resetAllThreadReasoningOverridesForTest();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = realFetch;
  await act(async () => {});
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function createClient(userId = "u-1", role: "admin" | "user" = "admin") {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), {
    id: userId,
    email: `${userId}@chisabot.local`,
    name: "测试用户",
    role,
    onboarding: null,
  });
  activeClients.push(client);
  return client;
}

function seedAgentModel(
  client: QueryClient,
  override: Partial<AgentModelState> = {},
) {
  const state: AgentModelState = {
    agentId: "bot-1",
    model: "grok-4.7",
    overrideModel: null,
    defaultModel: "grok-4.7",
    available: true,
    canManage: true,
    ...override,
  };
  client.setQueryData(modelSelectionKeys.agent(state.agentId), state);
  client.setQueryData(modelSelectionKeys.catalog, SAMPLE_CATALOG);
  return state;
}

async function renderAtPath(
  client: QueryClient,
  node: ReactNode,
  initialPath = "/channel/ch-1",
) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => <>{node}</>,
  });
  const newChannelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/new",
    component: () => <>{node}</>,
  });
  const modelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/models",
    component: () => <div data-testid="admin-models-page">{"模型设置页"}</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      channelRoute,
      newChannelRoute,
      modelsRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  await router.load();
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("单会话思考深度轨道与 Bot 默认模型选择", () => {
  test("thread-reasoning-overrides 按账号与 threadId 严格隔离，快照引用稳定零抖动", () => {
    setThreadReasoningAccount("account-alpha");

    let alphaThreadANotifications = 0;
    const unsubA = subscribeThreadReasoningOverride("thread-a", () => {
      alphaThreadANotifications += 1;
    });

    expect(getThreadReasoningOverride("thread-a")).toBe(
      EMPTY_THREAD_REASONING_OVERRIDE,
    );

    const written = setThreadReasoningOverride("thread-a", "high");
    expect(written).toEqual({ reasoningEffort: "high" });
    expect(alphaThreadANotifications).toBe(1);

    // 相同值重复写入与重复读取均保持同一引用，确保 useSyncExternalStore 零抖动
    const readAgain = getThreadReasoningOverride("thread-a");
    expect(readAgain).toBe(written);
    setThreadReasoningOverride("thread-a", "high");
    expect(alphaThreadANotifications).toBe(1);

    // 修改另一个会话绝不惊动 thread-a 的订阅者
    setThreadReasoningOverride("thread-b", "low");
    expect(alphaThreadANotifications).toBe(1);

    // 切换账号后严格隔离，读不到 account-alpha 的覆盖
    setThreadReasoningAccount("account-beta");
    expect(getThreadReasoningOverride("thread-a")).toBe(
      EMPTY_THREAD_REASONING_OVERRIDE,
    );
    setThreadReasoningOverride("thread-a", "none");

    // 切回 account-alpha 数据完好无损
    setThreadReasoningAccount("account-alpha");
    expect(getThreadReasoningOverride("thread-a")).toEqual({
      reasoningEffort: "high",
    });

    // 存储中只保留思考深度，不再写入任何模型覆盖字段
    const storedValues = Array.from(
      { length: window.localStorage.length },
      (_, index) =>
        window.localStorage.getItem(window.localStorage.key(index) ?? "") ?? "",
    ).join("");
    expect(storedValues).toContain("reasoningEffort");
    expect(storedValues).not.toContain("modelId");

    // 全量清除后回到 EMPTY_THREAD_REASONING_OVERRIDE
    clearThreadReasoningOverride("thread-a");
    expect(getThreadReasoningOverride("thread-a")).toBe(
      EMPTY_THREAD_REASONING_OVERRIDE,
    );

    unsubA();
  });

  test("聊天框内切换思考深度档位并在触发胶囊右侧实时展示紧凑刻度微标", async () => {
    const client = createClient("u-1", "admin");
    seedAgentModel(client);

    const view = await renderAtPath(
      client,
      <ConversationScopeProvider
        agentId="bot-1"
        botId="bot-1"
        threadId="thread-thinking-1"
      >
        <ModelPicker agentId="bot-1" />
      </ConversationScopeProvider>,
    );

    const pill = view.getByRole("combobox", { name: "模型选择" });
    expect(view.queryByTestId("model-pill-thinking-badge")).toBeNull();

    fireEvent.click(pill);

    await waitFor(() => {
      expect(
        document.querySelector(
          "[data-testid='model-popover-thinking-section']",
        ),
      ).not.toBeNull();
    });
    expect(
      document.querySelector("[data-testid='model-scope-tabs']"),
    ).toBeNull();
    expect(
      document.querySelector("[data-testid='model-scope-thread']"),
    ).toBeNull();
    expect(
      document.querySelector("[data-testid='model-scope-bot-default']"),
    ).toBeNull();
    expect(
      document.querySelector("[data-testid='model-popover-context']")
        ?.textContent,
    ).toContain("选择后保存为此机器人的默认模型");

    const highRadio = document.querySelector<HTMLButtonElement>(
      "[data-testid='thinking-effort-high']",
    );
    expect(highRadio).not.toBeNull();
    if (highRadio) fireEvent.click(highRadio);

    await waitFor(() => {
      const badge = view.getByTestId("model-pill-thinking-badge");
      expect(badge.getAttribute("data-effort")).toBe("high");
      expect(badge.textContent).toContain("高");
      expect(
        document.querySelector("[data-testid='thinking-effort-active-label']")
          ?.textContent,
      ).toBe("深度思考");
    });

    // 支持键盘方向键在思考深度刻度轨上循环切换（high -> default -> none）
    const group = document.querySelector<HTMLElement>(
      "[role='radiogroup'][aria-label='本次对话思考深度']",
    );
    expect(group).not.toBeNull();
    if (group) {
      fireEvent.keyDown(group, { key: "ArrowRight" });
    }
    await waitFor(() => {
      expect(view.queryByTestId("model-pill-thinking-badge")).toBeNull();
    });

    if (group) {
      fireEvent.keyDown(group, { key: "ArrowRight" });
    }
    await waitFor(() => {
      const badge = view.getByTestId("model-pill-thinking-badge");
      expect(badge.getAttribute("data-effort")).toBe("none");
      expect(badge.textContent).toContain("极快");
    });
  });

  test("选择模型直接保存为机器人默认，无作用域切换或临时模型；思考深度仍按会话独立保存", async () => {
    const client = createClient("u-1", "admin");
    let serverBotState = seedAgentModel(client);
    const putBodies: string[] = [];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/agents/bot-1/model")) {
        if (init?.method === "PUT") {
          const raw = String(init.body ?? "");
          putBodies.push(raw);
          const parsed = JSON.parse(raw) as { model: string | null };
          serverBotState = {
            ...serverBotState,
            model: parsed.model ?? "grok-4.7",
            overrideModel: parsed.model,
          };
        }
        return new Response(JSON.stringify(serverBotState), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/models")) {
        return new Response(JSON.stringify(SAMPLE_CATALOG), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = await renderAtPath(
      client,
      <div>
        <div data-testid="topic-current">
          <ConversationScopeProvider
            agentId="bot-1"
            botId="bot-1"
            threadId="thread-topic-1"
          >
            <ModelPicker agentId="bot-1" />
          </ConversationScopeProvider>
        </div>
        <div data-testid="topic-other">
          <ConversationScopeProvider
            agentId="bot-1"
            botId="bot-1"
            threadId="thread-topic-2"
          >
            <ModelPicker agentId="bot-1" />
          </ConversationScopeProvider>
        </div>
      </div>,
    );

    const currentContainer = view.getByTestId("topic-current");
    const otherContainer = view.getByTestId("topic-other");
    const currentPill =
      currentContainer.querySelector<HTMLButtonElement>("[role='combobox']");
    expect(currentPill).not.toBeNull();
    if (currentPill) fireEvent.click(currentPill);

    await waitFor(() => {
      expect(
        document.querySelector(
          "[data-testid='model-popover-thinking-section']",
        ),
      ).not.toBeNull();
    });
    expect(
      document.querySelector("[data-testid='model-scope-tabs']"),
    ).toBeNull();
    expect(
      document.querySelector("[data-testid='model-pill-thread-scope-badge']"),
    ).toBeNull();

    // 思考深度仍按本次对话保存，选择模型直接发出 PUT 保存为机器人全局默认
    const mediumBtn = document.querySelector<HTMLButtonElement>(
      "[data-testid='thinking-effort-medium']",
    );
    if (mediumBtn) fireEvent.click(mediumBtn);

    const gptItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("GPT-5"));
    expect(gptItem).not.toBeUndefined();
    if (gptItem) fireEvent.click(gptItem);

    await waitFor(() => {
      expect(putBodies).toEqual([JSON.stringify({ model: "openai/gpt-5" })]);
      expect(currentContainer.textContent).toContain("GPT-5");
      expect(currentContainer.textContent).not.toContain("本对话");
      expect(currentContainer.textContent).toContain("中");
      expect(otherContainer.textContent).toContain("GPT-5");
      expect(otherContainer.textContent).not.toContain("中");
    });

    // 重新打开弹层：思考深度仍在底部可用，可一键恢复部署默认模型
    const reopenedPill =
      currentContainer.querySelector<HTMLButtonElement>("[role='combobox']");
    if (reopenedPill) fireEvent.click(reopenedPill);
    await waitFor(() => {
      expect(
        Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            ".model-popover-footer button",
          ),
        ).some((el) => el.textContent?.includes("恢复部署默认")),
      ).toBe(true);
    });
    const resetButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        ".model-popover-footer button",
      ),
    ).find((el) => el.textContent?.includes("恢复部署默认"));
    if (resetButton) fireEvent.click(resetButton);

    await waitFor(() => {
      expect(putBodies).toEqual([
        JSON.stringify({ model: "openai/gpt-5" }),
        JSON.stringify({ model: null }),
      ]);
      expect(currentContainer.textContent).toContain("grok-4.7");
      expect(otherContainer.textContent).toContain("grok-4.7");
      expect(currentContainer.textContent).toContain("中");
      expect(otherContainer.textContent).not.toContain("中");
    });
  });

  test("/channel/new 新话题按 new:<agentId> 暂存思考深度并在建会话首轮 run 时自动沿用、只转发 reasoningEffort", async () => {
    const client = createClient("u-1", "user");
    // 非拥有者（canManage: false）在新话题页可调整本次对话思考深度，但模型只读并说明原因
    seedAgentModel(client, { canManage: false });
    const putBodies: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (init?.method === "PUT") putBodies.push(String(input));
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = await renderAtPath(
      client,
      <ModelPicker agentId="bot-1" />,
      "/channel/new",
    );

    const pill = view.getByRole("combobox", {
      name: "模型选择",
    }) as HTMLButtonElement;
    expect(pill.disabled).toBe(false);
    fireEvent.click(pill);

    await waitFor(() => {
      expect(
        document.querySelector(
          "[data-testid='model-popover-thinking-section']",
        ),
      ).not.toBeNull();
      expect(
        document.querySelector("[data-testid='model-popover-context']")
          ?.textContent,
      ).toContain("只有此机器人的拥有者或管理员可以更改模型");
    });

    const highBtn = document.querySelector<HTMLButtonElement>(
      "[data-testid='thinking-effort-high']",
    );
    if (highBtn) fireEvent.click(highBtn);

    const gptItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("GPT-5"));
    expect(gptItem).not.toBeUndefined();
    if (gptItem) fireEvent.click(gptItem);
    await act(async () => {
      await Promise.resolve();
    });
    expect(putBodies).toEqual([]);

    // 验证只按 new:bot-1 暂存思考深度
    expect(
      getThreadReasoningOverride(newTopicThreadKey("bot-1"), "u-1"),
    ).toEqual({
      reasoningEffort: "high",
    });

    // 已有历史 assistant 回复的老会话绝不误偷走 new:bot-1 暂存覆盖
    const oldTurnInput = injectThreadOverrideForwardedProps(
      {
        threadId: "thread-existing-history",
        runId: "run-old",
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
        messages: [
          { id: "m-1", role: "user", content: "上次的问题" },
          { id: "m-2", role: "assistant", content: "上次的回答" },
          { id: "m-3", role: "user", content: "继续追问" },
        ],
      },
      "bot-1",
    );
    expect(oldTurnInput.forwardedProps).toEqual({});
    expect(
      getThreadReasoningOverride(newTopicThreadKey("bot-1"), "u-1"),
    ).toEqual({
      reasoningEffort: "high",
    });

    // 新建会话发起首轮 ConversationSession.run 时自动认领 new:bot-1 并注入 forwardedProps.chisabotThreadOverride
    const capturedCommandBodies: Array<{
      agentId: string;
      input: {
        threadId: string;
        forwardedProps?: Record<string, unknown>;
      };
    }> = [];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/conversations/thread-created-1/commands")) {
        capturedCommandBodies.push(JSON.parse(String(init?.body ?? "{}")));
        const ssePayload = [
          `data: ${JSON.stringify({ type: "RUN_STARTED", threadId: "thread-created-1", runId: "run-new-1" })}\n\n`,
          `data: ${JSON.stringify({ type: "RUN_FINISHED", threadId: "thread-created-1", runId: "run-new-1" })}\n\n`,
        ].join("");
        return new Response(ssePayload, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-chisabot-command-id": "msg-first-1",
            "x-chisabot-run-id": "run-new-1",
          },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const session = new ConversationSession(
      "bot-1",
      "thread-created-1",
      "bot-1",
    );
    let events: BaseEvent[] = [];
    await act(async () => {
      events = await firstValueFrom(
        session
          .run({
            threadId: "thread-created-1",
            runId: "run-new-1",
            state: {},
            tools: [],
            context: [],
            forwardedProps: { existingTrace: "trace-1" },
            messages: [{ id: "msg-first-1", role: "user", content: "你好！" }],
          })
          .pipe(toArray()),
      );
    });

    expect(events.some((e) => e.type === "RUN_FINISHED")).toBe(true);
    expect(capturedCommandBodies.length).toBe(1);
    expect(capturedCommandBodies[0]?.input.forwardedProps).toEqual({
      existingTrace: "trace-1",
      chisabotThreadOverride: {
        reasoningEffort: "high",
      },
    });
    // new:bot-1 已被原子认领至 thread-created-1
    expect(getThreadReasoningOverride(newTopicThreadKey("bot-1"), "u-1")).toBe(
      EMPTY_THREAD_REASONING_OVERRIDE,
    );
    expect(getThreadReasoningOverride("thread-created-1", "u-1")).toEqual({
      reasoningEffort: "high",
    });

    // 清除覆盖后不再注入 chisabotThreadOverride
    clearThreadReasoningOverride("thread-created-1", "u-1");
    const cleaned = injectThreadOverrideForwardedProps({
      threadId: "thread-created-1",
      runId: "run-2",
      state: {},
      tools: [],
      context: [],
      forwardedProps: { keepMe: true },
      messages: [
        { id: "msg-first-1", role: "user", content: "你好！" },
        { id: "msg-reply-1", role: "assistant", content: "你好" },
        { id: "msg-second-1", role: "user", content: "下一句" },
      ],
    });
    expect(cleaned.forwardedProps).toEqual({ keepMe: true });

    // 验证草稿会话显式调用 adoptNewTopicReasoningOverride 的幂等性
    setThreadReasoningOverride(newTopicThreadKey("bot-2"), "low", "u-1");
    expect(
      adoptNewTopicReasoningOverride("bot-2", "thread-draft-2", "u-1"),
    ).toEqual({ reasoningEffort: "low" });
  });

  test("/channel/new 新话题页选择模型同样保存为机器人默认", async () => {
    const client = createClient("u-1", "admin");
    let serverBotState = seedAgentModel(client);
    const putBodies: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/agents/bot-1/model")) {
        if (init?.method === "PUT") {
          const raw = String(init.body ?? "");
          putBodies.push(raw);
          const parsed = JSON.parse(raw) as { model: string | null };
          serverBotState = {
            ...serverBotState,
            model: parsed.model ?? "grok-4.7",
            overrideModel: parsed.model,
          };
        }
        return new Response(JSON.stringify(serverBotState), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/models")) {
        return new Response(JSON.stringify(SAMPLE_CATALOG), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = await renderAtPath(
      client,
      <ModelPicker agentId="bot-1" />,
      "/channel/new",
    );
    fireEvent.click(view.getByRole("combobox", { name: "模型选择" }));
    await waitFor(() => {
      expect(
        document.querySelector(
          "[data-testid='model-popover-thinking-section']",
        ),
      ).not.toBeNull();
    });
    const mediumBtn = document.querySelector<HTMLButtonElement>(
      "[data-testid='thinking-effort-medium']",
    );
    if (mediumBtn) fireEvent.click(mediumBtn);
    const claudeItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("Claude Sonnet 4"));
    expect(claudeItem).not.toBeUndefined();
    if (claudeItem) fireEvent.click(claudeItem);

    await waitFor(() => {
      expect(putBodies).toEqual([
        JSON.stringify({ model: "anthropic/claude-sonnet-4" }),
      ]);
      expect(
        view.getByRole("combobox", { name: "模型选择" }).textContent,
      ).toContain("Claude Sonnet 4");
      expect(
        getThreadReasoningOverride(newTopicThreadKey("bot-1"), "u-1"),
      ).toEqual({ reasoningEffort: "medium" });
    });
  });
});

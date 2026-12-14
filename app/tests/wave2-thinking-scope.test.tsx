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
  adoptNewTopicThreadOverride,
  clearThreadModelOverride,
  EMPTY_THREAD_MODEL_OVERRIDE,
  getThreadModelOverride,
  newTopicThreadKey,
  resetAllThreadModelOverridesForTest,
  setThreadModelOverride,
  setThreadOverrideAccount,
  subscribeThreadModelOverride,
} from "@/lib/chat/thread-model-overrides";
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
  resetAllThreadModelOverridesForTest();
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
  resetAllThreadModelOverridesForTest();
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

describe("Wave 2 · 单会话思考深度轨道与模型切换作用域清晰化", () => {
  test("thread-model-overrides 按账号与 threadId 严格隔离，快照引用稳定零抖动", () => {
    setThreadOverrideAccount("account-alpha");

    let alphaThreadANotifications = 0;
    const unsubA = subscribeThreadModelOverride("thread-a", () => {
      alphaThreadANotifications += 1;
    });

    expect(getThreadModelOverride("thread-a")).toBe(
      EMPTY_THREAD_MODEL_OVERRIDE,
    );

    const written = setThreadModelOverride("thread-a", {
      reasoningEffort: "high",
      modelId: "openai/gpt-5",
    });
    expect(written).toEqual({
      reasoningEffort: "high",
      modelId: "openai/gpt-5",
    });
    expect(alphaThreadANotifications).toBe(1);

    // 相同值重复写入与重复读取均保持同一引用，确保 useSyncExternalStore 零抖动
    const readAgain = getThreadModelOverride("thread-a");
    expect(readAgain).toBe(written);
    setThreadModelOverride("thread-a", {
      reasoningEffort: "high",
      modelId: "openai/gpt-5",
    });
    expect(alphaThreadANotifications).toBe(1);

    // 修改另一个会话绝不惊动 thread-a 的订阅者
    setThreadModelOverride("thread-b", { reasoningEffort: "low" });
    expect(alphaThreadANotifications).toBe(1);

    // 切换账号后严格隔离，读不到 account-alpha 的覆盖
    setThreadOverrideAccount("account-beta");
    expect(getThreadModelOverride("thread-a")).toBe(
      EMPTY_THREAD_MODEL_OVERRIDE,
    );
    setThreadModelOverride("thread-a", {
      reasoningEffort: "none",
      modelId: "anthropic/claude-sonnet-4",
    });

    // 切回 account-alpha 数据完好无损
    setThreadOverrideAccount("account-alpha");
    expect(getThreadModelOverride("thread-a")).toEqual({
      reasoningEffort: "high",
      modelId: "openai/gpt-5",
    });

    // 仅清除临时模型时保留思考深度；全量清除后回到 EMPTY_THREAD_MODEL_OVERRIDE
    clearThreadModelOverride("thread-a", { keepReasoningEffort: true });
    expect(getThreadModelOverride("thread-a")).toEqual({
      reasoningEffort: "high",
    });
    clearThreadModelOverride("thread-a");
    expect(getThreadModelOverride("thread-a")).toBe(
      EMPTY_THREAD_MODEL_OVERRIDE,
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

  test("模型切换作用域清晰区分「仅本次对话」与「设为机器人默认」，互不污染且支持一键恢复默认", async () => {
    const client = createClient("u-1", "admin");
    let serverBotState = seedAgentModel(client);
    const putBodies: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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
    const currentPill = currentContainer.querySelector<HTMLButtonElement>(
      "[role='combobox']",
    );
    expect(currentPill).not.toBeNull();
    if (currentPill) fireEvent.click(currentPill);

    await waitFor(() => {
      expect(
        document.querySelector("[data-testid='model-scope-thread']"),
      ).not.toBeNull();
    });

    // 先开启中等思考深度，再在默认的「仅本次对话」作用域下选择 GPT-5
    const mediumBtn = document.querySelector<HTMLButtonElement>(
      "[data-testid='thinking-effort-medium']",
    );
    if (mediumBtn) fireEvent.click(mediumBtn);

    const gptItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("GPT-5"));
    expect(gptItem).not.toBeUndefined();
    if (gptItem) fireEvent.click(gptItem);

    // 「仅本次对话」绝不发送 PUT 修改机器人全局默认，且另一话题保持 grok-4.7
    await waitFor(() => {
      expect(putBodies).toEqual([]);
      expect(currentContainer.textContent).toContain("GPT-5");
      expect(currentContainer.textContent).toContain("本对话");
      expect(currentContainer.textContent).toContain("中");
      expect(otherContainer.textContent).toContain("grok-4.7");
      expect(otherContainer.textContent).not.toContain("GPT-5");
    });

    // 点击胶囊右侧的一键「恢复默认」入口：恢复机器人默认模型 grok-4.7，同时保留思考深度「中」
    const resetBtn = currentContainer.querySelector<HTMLButtonElement>(
      "[data-testid='model-pill-reset-thread-model']",
    );
    expect(resetBtn).not.toBeNull();
    if (resetBtn) fireEvent.click(resetBtn);

    await waitFor(() => {
      expect(currentContainer.textContent).toContain("grok-4.7");
      expect(currentContainer.textContent).not.toContain("本对话");
      expect(currentContainer.textContent).toContain("中");
      expect(
        currentContainer.querySelector(
          "[data-testid='model-pill-reset-thread-model']",
        ),
      ).toBeNull();
    });

    // 重新打开弹层，切换到「设为机器人默认」并选择 Claude Sonnet 4：发出 PUT 更新全局默认模型
    const reopenedPill = currentContainer.querySelector<HTMLButtonElement>(
      "[role='combobox']",
    );
    if (reopenedPill) fireEvent.click(reopenedPill);

    await waitFor(() => {
      expect(
        document.querySelector("[data-testid='model-scope-bot-default']"),
      ).not.toBeNull();
    });
    const botDefaultTab = document.querySelector<HTMLButtonElement>(
      "[data-testid='model-scope-bot-default']",
    );
    if (botDefaultTab) fireEvent.click(botDefaultTab);

    const claudeItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("Claude Sonnet 4"));
    expect(claudeItem).not.toBeUndefined();
    if (claudeItem) fireEvent.click(claudeItem);

    await waitFor(() => {
      expect(putBodies).toEqual([
        JSON.stringify({ model: "anthropic/claude-sonnet-4" }),
      ]);
      expect(currentContainer.textContent).toContain("Claude Sonnet 4");
      expect(otherContainer.textContent).toContain("Claude Sonnet 4");
    });
  });

  test("/channel/new 新话题按 new:<agentId> 暂存并在建会话首轮 run 时自动沿用、向 session-client forwardedProps 注入 chisabotThreadOverride", async () => {
    const client = createClient("u-1", "user");
    // 非拥有者（canManage: false）在新话题/会话中同样可使用本次对话思考深度与临时模型，且「设为机器人默认」被锁定禁用
    seedAgentModel(client, { canManage: false });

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
      const botDefaultScopeBtn = document.querySelector<HTMLButtonElement>(
        "[data-testid='model-scope-bot-default']",
      );
      expect(botDefaultScopeBtn).not.toBeNull();
      expect(botDefaultScopeBtn?.disabled).toBe(true);
    });

    const highBtn = document.querySelector<HTMLButtonElement>(
      "[data-testid='thinking-effort-high']",
    );
    if (highBtn) fireEvent.click(highBtn);

    const gptItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("GPT-5"));
    if (gptItem) fireEvent.click(gptItem);

    // 验证已按 new:bot-1 暂存
    expect(getThreadModelOverride(newTopicThreadKey("bot-1"), "u-1")).toEqual({
      reasoningEffort: "high",
      modelId: "openai/gpt-5",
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
    expect(getThreadModelOverride(newTopicThreadKey("bot-1"), "u-1")).toEqual({
      reasoningEffort: "high",
      modelId: "openai/gpt-5",
    });

    // 新建会话发起首轮 ConversationSession.run 时自动认领 new:bot-1 并注入 forwardedProps.chisabotThreadOverride
    const capturedCommandBodies: Array<{
      agentId: string;
      input: {
        threadId: string;
        forwardedProps?: Record<string, unknown>;
      };
    }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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

    const session = new ConversationSession("bot-1", "thread-created-1", "bot-1");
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
        model: "openai/gpt-5",
      },
    });
    // new:bot-1 已被原子认领至 thread-created-1
    expect(getThreadModelOverride(newTopicThreadKey("bot-1"), "u-1")).toBe(
      EMPTY_THREAD_MODEL_OVERRIDE,
    );
    expect(getThreadModelOverride("thread-created-1", "u-1")).toEqual({
      reasoningEffort: "high",
      modelId: "openai/gpt-5",
    });

    // 清除覆盖后不再注入 chisabotThreadOverride
    clearThreadModelOverride("thread-created-1", { accountId: "u-1" });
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

    // 验证草稿会话显式调用 adoptNewTopicThreadOverride 的幂等性
    setThreadModelOverride(
      newTopicThreadKey("bot-2"),
      { reasoningEffort: "low" },
      "u-1",
    );
    expect(adoptNewTopicThreadOverride("bot-2", "thread-draft-2", "u-1")).toEqual(
      { reasoningEffort: "low" },
    );
  });
});

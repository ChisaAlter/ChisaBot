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
import type { GlobalCoreSummary as GlobalCoreSummaryComponent } from "@/components/agent-providers/global-core-summary";
import type {
  BotCoreReadinessAlert as BotCoreReadinessAlertComponent,
  BotCoreSelector as BotCoreSelectorComponent,
} from "@/components/agents/bot-core-selector";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import {
  agentCoreKeys,
  type BotCoreEngineStateView,
  type GlobalAgentCoreSettingsView,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";

let BotCoreReadinessAlert: typeof BotCoreReadinessAlertComponent;
let BotCoreSelector: typeof BotCoreSelectorComponent;
let GlobalCoreSummary: typeof GlobalCoreSummaryComponent;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [selectorMod, summaryMod] = await Promise.all([
    import("@/components/agents/bot-core-selector"),
    import("@/components/agent-providers/global-core-summary"),
  ]);
  BotCoreReadinessAlert = selectorMod.BotCoreReadinessAlert;
  BotCoreSelector = selectorMod.BotCoreSelector;
  GlobalCoreSummary = summaryMod.GlobalCoreSummary;
});

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  resetToastsForTest();
  globalThis.fetch = realFetch;
});

async function openSelectOptions(trigger: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => {
    fireEvent.click(trigger);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function selectOption(option: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.pointerMove(option);
    fireEvent.mouseMove(option);
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function makeNativeDsh(
  over: Partial<UnifiedEngineCatalogItem> = {},
): UnifiedEngineCatalogItem {
  return {
    target: "dsh",
    canonicalId: "native:dsh",
    kind: "native",
    driver: "dsh",
    name: "DSH 执行内核",
    description: "持久化会话内核",
    enabled: true,
    allowAsCore: true,
    allowAsSubagent: true,
    exposeAsTool: false,
    toolName: "agent_dsh",
    isDefaultCore: false,
    boundBotCount: 1,
    modelMode: "chisabot_catalog",
    readiness: {
      status: "standby",
      ready: true,
      message: "DSH 就绪（首次执行时按需启动）",
    },
    ...over,
  };
}

function makeNativeBuiltin(
  over: Partial<UnifiedEngineCatalogItem> = {},
): UnifiedEngineCatalogItem {
  return {
    target: "builtin",
    canonicalId: "native:builtin",
    kind: "native",
    driver: "classic",
    name: "ChisaBot 内置",
    description: "轻量无常驻对话循环",
    enabled: true,
    allowAsCore: true,
    allowAsSubagent: false,
    exposeAsTool: false,
    toolName: null,
    isDefaultCore: true,
    boundBotCount: 2,
    modelMode: "chisabot_catalog",
    readiness: {
      status: "ready",
      ready: true,
      message: "ChisaBot 内置循环始终就绪",
    },
    ...over,
  };
}

function makeExternalClaude(
  over: Partial<UnifiedEngineCatalogItem> = {},
): UnifiedEngineCatalogItem {
  return {
    target: "instance:claude-1",
    canonicalId: "instance:claude-1",
    kind: "instance",
    driver: "claude",
    name: "Claude Code",
    description: "外部 Claude CLI",
    instanceId: "claude-1",
    slug: "claude-1",
    environmentId: "dev-1",
    environmentName: "本地工作站",
    environmentOnline: true,
    enabled: true,
    allowAsCore: true,
    allowAsSubagent: true,
    exposeAsTool: true,
    toolName: "agent_claude_1",
    isDefaultCore: false,
    boundBotCount: 0,
    modelMode: "provider_managed",
    providerModelLabel: "claude-sonnet-4",
    readiness: { status: "ready", ready: true, message: "已就绪" },
    ...over,
  };
}

function makeBotCoreState(
  over: Partial<BotCoreEngineStateView> = {},
): BotCoreEngineStateView {
  const builtin = makeNativeBuiltin();
  const dsh = makeNativeDsh();
  return {
    agentId: "bot-1",
    available: true,
    canManageBot: true,
    canSetPersonalOverride: true,
    configuredTarget: "default",
    resolvedSource: "boot_default",
    effectiveTarget: "builtin",
    effectiveName: "ChisaBot 内置",
    effectiveDriver: "classic",
    modelMode: "chisabot_catalog",
    providerModelLabel: null,
    workspaceRoot: null,
    canProbeDsh: true,
    profileOverride: null,
    readiness: builtin.readiness,
    options: [dsh, builtin],
    ...over,
  };
}

async function renderInRouter(
  node: ReactNode,
  options?: {
    coreState?: BotCoreEngineStateView;
    user?: AuthenticatedUser | null;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  activeClients.push(queryClient);

  const user: AuthenticatedUser | null =
    options?.user !== undefined
      ? options.user
      : {
          id: "u-admin",
          email: "admin@example.com",
          role: "admin",
          onboarding: null,
        };
  queryClient.setQueryData(authKeys.currentUser(), user);
  if (options?.coreState) {
    queryClient.setQueryData(
      agentCoreKeys.bot(options.coreState.agentId),
      options.coreState,
    );
  }

  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{node}</>,
  });
  const providersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/agent-providers",
    component: () => <div data-testid="providers-page">Providers</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, providersRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { ...view, queryClient, router };
}

describe("BotCoreReadinessAlert DSH 恢复动作", () => {
  test("管理员/桌面本机模式展示「重新探测并启动 DSH」并触发探活接口", async () => {
    let probeCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.includes("/api/settings/agent-core/dsh/probe") &&
        init?.method === "POST"
      ) {
        probeCalls += 1;
        return new Response(
          JSON.stringify({
            dshHealth: {
              status: "ready",
              nodeVersion: "v24.10.0",
              nodeSupported: true,
              runtimeEntryFound: true,
              running: true,
              version: "0.2.2",
              checkedAt: new Date().toISOString(),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const dshDown = makeNativeDsh({
      isDefaultCore: true,
      readiness: {
        status: "unavailable",
        ready: false,
        code: "core_dsh_unavailable",
        message: "DSH 执行内核暂不可用。",
        action: "probe_dsh",
      },
    });
    const state = makeBotCoreState({
      effectiveTarget: "dsh",
      effectiveName: "DSH 执行内核",
      effectiveDriver: "dsh",
      canProbeDsh: true,
      readiness: dshDown.readiness,
      options: [dshDown, makeNativeBuiltin({ isDefaultCore: false })],
    });

    const { getByTestId, findByText } = await renderInRouter(
      <>
        <BotCoreReadinessAlert agentId={state.agentId} />
        <Toaster />
      </>,
      { coreState: state },
    );

    const probeBtn = await waitFor(() => getByTestId("bot-core-probe-dsh"));
    expect(probeBtn.textContent).toContain("重新探测并启动 DSH");
    fireEvent.click(probeBtn);

    await waitFor(() => {
      expect(probeCalls).toBe(1);
    });
    await findByText("DSH 探活成功（0.2.2）");
  });

  test("无探活权限的普通成员仅看到只读提示而不渲染探活按钮", async () => {
    const dshDown = makeNativeDsh({
      isDefaultCore: true,
      readiness: {
        status: "unavailable",
        ready: false,
        code: "core_dsh_unavailable",
        message: "DSH 执行内核暂不可用。",
        action: "probe_dsh",
      },
    });
    const state = makeBotCoreState({
      effectiveTarget: "dsh",
      effectiveName: "DSH 执行内核",
      effectiveDriver: "dsh",
      canProbeDsh: false,
      readiness: dshDown.readiness,
      options: [dshDown, makeNativeBuiltin({ isDefaultCore: false })],
    });

    const { getByTestId, queryByTestId } = await renderInRouter(
      <BotCoreReadinessAlert agentId={state.agentId} />,
      {
        coreState: state,
        user: {
          id: "u-member",
          email: "member@example.com",
          role: "user",
          onboarding: null,
        },
      },
    );

    expect(queryByTestId("bot-core-probe-dsh")).toBeNull();
    expect(getByTestId("bot-core-dsh-readonly").textContent).toContain(
      "仅管理员或桌面本地模式可主动探测并启动 DSH 运行时",
    );
  });
});

describe("BotCoreSelector 收敛重复原生选项", () => {
  test("DSH 对话始终显示当前模型，合并后的单行工具栏与模型切换互不影响", async () => {
    const { Composer } = await import("@/components/channels/composer");
    const { ComposerWorkspace } = await import("@/components/agents/bot-core-selector");
    const { ModelPicker } = await import("@/components/agents/model-picker");
    const { ConversationScopeProvider } = await import("@/lib/chat/conversation-scope");
    const state = makeBotCoreState({
      effectiveTarget: "dsh",
      effectiveName: "DSH",
      effectiveDriver: "dsh",
    });
    const threadId = "thread-composer-model";
    const writes: string[] = [];
    let agentModelState = {
      agentId: state.agentId,
      available: true,
      canManage: true,
      model: "test/fast",
      defaultModel: "test/fast",
      overrideModel: null as string | null,
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/models")) {
        return Response.json({
          models: [
            { id: "test/fast", label: "Fast", provider: "test" },
            { id: "test/pro", label: "Pro", provider: "test" },
          ],
          fetchedAt: Date.now(),
        });
      }
      if (url.endsWith("/api/agents/bot-1/model")) {
        if (init?.method === "PUT") {
          writes.push(url);
          const parsed = JSON.parse(String(init.body ?? "{}")) as {
            model: string | null;
          };
          agentModelState = {
            ...agentModelState,
            model: parsed.model ?? "test/fast",
            overrideModel: parsed.model,
          };
        }
        return Response.json(agentModelState);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;
    const view = await renderInRouter(
      <ConversationScopeProvider agentId="channel:1" botId={state.agentId} threadId={threadId}>
        <Composer
          agentName="助手"
          compact
          conversation
          draftKey="new:bot-1"
          modelControl={<ModelPicker agentId={state.agentId} />}
          onAttachWithoutChannel={() => {}}
          workspaceControl={<ComposerWorkspace agentId={state.agentId} disabled={false} />}
        />
      </ConversationScopeProvider>,
      { coreState: state },
    );
    try {
      const picker = await view.findByRole("combobox", { name: "模型选择" });
      expect(picker.textContent).toContain("Fast");
      expect(view.queryByText("DSH")).toBeNull();
      expect(view.queryByText("工作区")).toBeNull();
      expect(view.getByRole("button", { name: "附加文件" })).toBeDefined();
      // 独立的「工具」行已并入底部工具栏：不再有展开/收起工具开关，聚光按钮与模型选择同排常显
      const spotlight = view.getByTestId("composer-spotlight-btn");
      const toolbar = spotlight.closest(".glass-composer-toolbar");
      expect(toolbar).not.toBeNull();
      expect(toolbar?.querySelector(".chat-composer-tools")).toBeNull();
      expect(view.queryByRole("button", { name: "展开工具" })).toBeNull();
      expect(view.queryByRole("button", { name: "收起工具" })).toBeNull();
      expect(view.getByRole("combobox", { name: "模型选择" })).toBe(picker);
      fireEvent.click(picker);
      fireEvent.click(await view.findByText("Pro"));
      await waitFor(() => {
        expect(view.getByRole("combobox", { name: "模型选择" }).textContent).toContain("Pro");
      });
      expect(writes.length).toBe(1);
      expect(writes[0]?.endsWith("/api/agents/bot-1/model")).toBe(true);
    } finally {
      view.unmount();
    }
  });

  test("切换已授权工作区保留个人核心和只读权限", async () => {
    const { ComposerWorkspace } = await import("@/components/agents/bot-core-selector");
    const state = makeBotCoreState({
      effectiveTarget: "instance:claude-1",
      effectiveName: "Claude Code",
      canConfigureWorkspace: true,
      workspaceEnvironmentId: "server",
      profileOverride: "readonly",
      workspaceRoot: "/work/docs",
      options: [makeExternalClaude()],
    });
    const requests: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/environments/server/settings")) {
        return Response.json({ effectiveRoots: ["/work/docs", "/work/app"] });
      }
      if (init?.method === "PUT") requests.push(JSON.parse(String(init.body)));
      return Response.json({ ...state, workspaceRoot: "/work/app" });
    }) as unknown as typeof fetch;
    const view = await renderInRouter(
      <ComposerWorkspace agentId={state.agentId} disabled={false} />,
      { coreState: state },
    );
    fireEvent.click(view.getByText("docs"));
    await selectOption(await view.findByText("/work/app"));
    await waitFor(() => {
      expect(requests).toEqual([{
        scope: "personal",
        target: "instance:claude-1",
        workspaceRoot: "/work/app",
        profileOverride: "readonly",
      }]);
      expect(view.getByText("app")).toBeDefined();
    });
  });

  test("未配置外部智能体时展示单一 ChisaBot 内置摘要，并把底层循环收入高级折叠区", async () => {
    const putPayloads: unknown[] = [];
    const state = makeBotCoreState();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/agents/bot-1/core") && init?.method === "PUT") {
        const parsed = JSON.parse(String(init.body ?? "{}"));
        putPayloads.push(parsed);
        return new Response(
          JSON.stringify({
            ...state,
            configuredTarget: parsed.target,
            effectiveTarget: parsed.target === "dsh" ? "dsh" : "builtin",
            effectiveName:
              parsed.target === "dsh" ? "DSH 执行内核" : "ChisaBot 内置",
            effectiveDriver: parsed.target === "dsh" ? "dsh" : "classic",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByTestId, queryByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    // 不渲染把 3 个近似内置项并列在一起的 Select 下拉
    expect(queryByTestId("bot-core-select-trigger")).toBeNull();
    const summary = getByTestId("bot-core-native-summary");
    expect(summary.textContent).toContain("ChisaBot 内置");
    expect(getByTestId("bot-core-add-external").getAttribute("href")).toBe(
      "/settings/agent-providers",
    );

    // 底层运行循环默认收起，展开后可显式切到 DSH
    const toggle = getByTestId("bot-core-advanced-runtime-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const panel = getByTestId("bot-core-advanced-runtime-panel");
    const dshButton = panel.querySelector<HTMLButtonElement>(
      '[data-core-target="dsh"]',
    );
    expect(dshButton).not.toBeNull();
    if (dshButton) fireEvent.click(dshButton);

    await waitFor(() => {
      expect(putPayloads).toEqual([{ target: "dsh" }]);
    });
  });

  test("无外部提供方但显式覆盖了非默认原生循环时提供「恢复默认」按钮", async () => {
    const putPayloads: unknown[] = [];
    const dsh = makeNativeDsh();
    const builtin = makeNativeBuiltin();
    const state = makeBotCoreState({
      configuredTarget: "dsh",
      resolvedSource: "bot_default",
      effectiveTarget: "dsh",
      effectiveName: "DSH 执行内核",
      effectiveDriver: "dsh",
      readiness: dsh.readiness,
      options: [dsh, builtin],
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/agents/bot-1/core") && init?.method === "PUT") {
        putPayloads.push(JSON.parse(String(init.body ?? "{}")));
        return new Response(JSON.stringify(makeBotCoreState()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    const resetBtn = getByTestId("bot-core-reset-default");
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(putPayloads).toEqual([{ target: "default" }]);
    });
  });

  test("指向已删除外部提供方且无其他外部实例时展示失效名称并允许一键恢复默认", async () => {
    const putPayloads: unknown[] = [];
    const state = makeBotCoreState({
      configuredTarget: "instance:deleted-1",
      resolvedSource: "user_bot_override",
      effectiveTarget: "instance:deleted-1",
      effectiveName: "已失效的智能体实例",
      effectiveDriver: "custom",
      modelMode: "provider_managed",
      readiness: {
        status: "unavailable",
        ready: false,
        code: "core_instance_missing",
        message: "绑定的智能体实例已被删除或当前账号无权访问，请重新选择核心引擎。",
        action: "open_provider_settings",
      },
      options: [makeNativeDsh(), makeNativeBuiltin()],
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/agents/bot-1/core") && init?.method === "PUT") {
        putPayloads.push(JSON.parse(String(init.body ?? "{}")));
        return new Response(JSON.stringify(makeBotCoreState()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { container, getByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    const summary = getByTestId("bot-core-native-summary");
    expect(summary.textContent).toContain("已失效的智能体实例");
    expect(summary.textContent).not.toContain("ChisaBot 内置");
    expect(container.textContent).not.toContain("当前使用 ChisaBot 内置执行引擎");

    const resetBtn = getByTestId("bot-core-reset-default");
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(putPayloads).toEqual([{ target: "default" }]);
    });
  });

  test("存在已启用外部提供方且全局默认是内置时，主下拉只含「跟随全局默认」与外部提供方，不再重复列出 DSH/内置", async () => {
    const claude = makeExternalClaude();
    const state = makeBotCoreState({
      options: [makeNativeDsh(), makeNativeBuiltin(), claude],
    });

    const { getByTestId, queryByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    expect(queryByTestId("bot-core-native-summary")).toBeNull();
    const trigger = getByTestId("bot-core-select-trigger");
    expect(trigger.textContent).toContain("跟随全局默认（ChisaBot 内置）");
    const options = (await openSelectOptions(trigger)).map(
      (el) => el.textContent ?? "",
    );

    expect(options.length).toBe(2);
    expect(options[0]).toContain("跟随全局默认（ChisaBot 内置）");
    expect(options[1]).toContain("Claude Code");
    expect(options.some((text) => text.includes("DSH 执行内核"))).toBe(false);
  });

  test("全局默认是外部提供方且 Bot 固定为 DSH 时，主下拉仅呈现单一「ChisaBot 内置」，底层循环仍收在高级折叠区", async () => {
    const claude = makeExternalClaude({ isDefaultCore: true });
    const dsh = makeNativeDsh({ isDefaultCore: false });
    const builtin = makeNativeBuiltin({ isDefaultCore: false });
    const state = makeBotCoreState({
      configuredTarget: "dsh",
      resolvedSource: "bot_default",
      effectiveTarget: "dsh",
      effectiveName: "DSH 执行内核",
      effectiveDriver: "dsh",
      readiness: dsh.readiness,
      options: [dsh, builtin, claude],
    });

    const { getByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    const trigger = getByTestId("bot-core-select-trigger");
    expect(trigger.textContent).toContain("ChisaBot 内置");
    const options = (await openSelectOptions(trigger)).map(
      (el) => el.textContent ?? "",
    );

    expect(options.length).toBe(3);
    expect(options[0]).toContain("跟随全局默认（Claude Code）");
    expect(options[1]).toContain("ChisaBot 内置");
    expect(options[2]).toContain("Claude Code");
    expect(options.some((text) => text.includes("DSH 执行内核"))).toBe(false);

    // 底层运行循环仍通过高级折叠区切换
    const toggle = getByTestId("bot-core-advanced-runtime-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("DSH 执行内核");
  });

  test("全局默认是内置且存在外部提供方、Bot 固定为 DSH 时，主下拉也不额外暴露 DSH 项", async () => {
    const claude = makeExternalClaude({ isDefaultCore: false });
    const dsh = makeNativeDsh({ isDefaultCore: false });
    const builtin = makeNativeBuiltin({ isDefaultCore: true });
    const state = makeBotCoreState({
      configuredTarget: "dsh",
      resolvedSource: "bot_default",
      effectiveTarget: "dsh",
      effectiveName: "DSH 执行内核",
      effectiveDriver: "dsh",
      readiness: dsh.readiness,
      options: [dsh, builtin, claude],
    });

    const { getByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    const trigger = getByTestId("bot-core-select-trigger");
    expect(trigger.textContent).toContain("ChisaBot 内置");
    const options = (await openSelectOptions(trigger)).map(
      (el) => el.textContent ?? "",
    );

    expect(options.length).toBe(2);
    expect(options[0]).toContain("跟随全局默认（ChisaBot 内置）");
    expect(options[1]).toContain("Claude Code");
    expect(options.some((text) => text.includes("DSH 执行内核"))).toBe(false);
  });

  test("存在其他外部提供方但 Bot 指向已删除外部实例时，展示失效名称并可从主下拉直接切回默认", async () => {
    const putPayloads: unknown[] = [];
    const claude = makeExternalClaude({ isDefaultCore: false });
    const state = makeBotCoreState({
      configuredTarget: "instance:deleted-1",
      resolvedSource: "user_bot_override",
      effectiveTarget: "instance:deleted-1",
      effectiveName: "已失效的智能体实例",
      effectiveDriver: "custom",
      modelMode: "provider_managed",
      readiness: {
        status: "unavailable",
        ready: false,
        code: "core_instance_missing",
        message: "绑定的智能体实例已被删除，请重新选择核心引擎。",
        action: "open_provider_settings",
      },
      options: [makeNativeDsh(), makeNativeBuiltin(), claude],
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/agents/bot-1/core") && init?.method === "PUT") {
        putPayloads.push(JSON.parse(String(init.body ?? "{}")));
        return new Response(JSON.stringify(makeBotCoreState()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByTestId, queryByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    expect(queryByTestId("bot-core-advanced-runtime-toggle")).toBeNull();
    const trigger = getByTestId("bot-core-select-trigger");
    expect(trigger.textContent).toContain("已失效的智能体实例");

    const optionEls = await openSelectOptions(trigger);
    expect(optionEls.map((el) => el.textContent ?? "")).toHaveLength(2);
    expect(optionEls[0]?.textContent).toContain("跟随全局默认（ChisaBot 内置）");
    expect(optionEls[1]?.textContent).toContain("Claude Code");

    expect(optionEls[0]).toBeDefined();
    if (optionEls[0]) await selectOption(optionEls[0]);

    await waitFor(() => {
      expect(putPayloads).toEqual([{ target: "default" }]);
    });
  });

  test("全局默认是外部且 DSH 不可用时，主下拉单一「ChisaBot 内置」指向就绪 builtin 并可一键切回", async () => {
    const putPayloads: unknown[] = [];
    const claude = makeExternalClaude({ isDefaultCore: true });
    const dshDown = makeNativeDsh({
      isDefaultCore: false,
      readiness: {
        status: "unavailable",
        ready: false,
        code: "core_dsh_unavailable",
        message: "DSH 不可用",
        action: "probe_dsh",
      },
    });
    const builtin = makeNativeBuiltin({ isDefaultCore: false });
    const state = makeBotCoreState({
      configuredTarget: "default",
      resolvedSource: "deployment_default",
      effectiveTarget: "instance:claude-1",
      effectiveName: "Claude Code",
      effectiveDriver: "claude",
      modelMode: "provider_managed",
      readiness: claude.readiness,
      options: [dshDown, builtin, claude],
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/agents/bot-1/core") && init?.method === "PUT") {
        putPayloads.push(JSON.parse(String(init.body ?? "{}")));
        return new Response(
          JSON.stringify(
            makeBotCoreState({
              configuredTarget: "builtin",
              effectiveTarget: "builtin",
              effectiveName: "ChisaBot 内置",
              effectiveDriver: "classic",
              options: [dshDown, builtin, claude],
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByTestId } = await renderInRouter(
      <BotCoreSelector agentId={state.agentId} showAlert={false} />,
      { coreState: state },
    );

    const trigger = getByTestId("bot-core-select-trigger");
    const optionEls = await openSelectOptions(trigger);
    expect(optionEls.length).toBe(3);
    expect(optionEls[1]?.textContent).toContain("ChisaBot 内置");
    expect(optionEls[1]?.textContent).toContain("就绪");

    expect(optionEls[1]).toBeDefined();
    if (optionEls[1]) await selectOption(optionEls[1]);

    await waitFor(() => {
      expect(putPayloads).toEqual([{ target: "builtin" }]);
    });
  });
});

describe("GlobalCoreSummary 收敛原生卡片与文案", () => {
  test("同时存在 DSH 与 ChisaBot 内置时主网格只展示 1 张原生卡片并把双循环收进高级折叠区", async () => {
    const selectedTargets: string[] = [];
    const data: GlobalAgentCoreSettingsView = {
      defaultCore: "builtin",
      personalDefaultCore: null,
      deploymentDefaultCore: "builtin",
      failurePolicy: "fail_closed",
      canManageDeployment: true,
      desktopLocal: true,
      dshHealth: {
        status: "standby",
        nodeVersion: null,
        nodeSupported: true,
        runtimeEntryFound: true,
        running: false,
        checkedAt: null,
      },
      dshSubagent: {
        enabled: true,
        exposeAsTool: false,
        description: "DSH",
        maxDepth: 2,
      },
      engines: [
        makeNativeDsh({ boundBotCount: 1 }),
        makeNativeBuiltin({ boundBotCount: 2 }),
        makeExternalClaude({ boundBotCount: 3 }),
      ],
    };

    const { container, getByTestId } = await renderInRouter(
      <GlobalCoreSummary
        data={data}
        isError={false}
        isPending={false}
        isSwitching={false}
        onInspectEngine={() => {}}
        onRetry={() => {}}
        onSelectDefaultCore={(engine) => selectedTargets.push(engine.target)}
        switchingTarget={null}
      />,
    );

    // 不再提及聊天输入框热切
    expect(container.textContent).not.toContain("聊天输入框");

    // 顶层核心卡片只有 2 张：1 张统一原生内置 + 1 张 Claude Code
    const topCards = [...container.querySelectorAll("[data-core-target]")];
    expect(topCards.length).toBe(2);
    expect(topCards[0]?.textContent).toContain("ChisaBot 内置");
    expect(topCards[0]?.textContent).toContain("3 个 Bot");
    expect(topCards[1]?.textContent).toContain("Claude Code");

    // 展开高级折叠区后可以切换到 DSH 执行内核
    const toggle = getByTestId("global-core-native-runtime-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const panel = getByTestId("global-core-native-runtime-panel");
    const dshLoopBtn = panel.querySelector<HTMLButtonElement>(
      '[data-native-loop-target="dsh"]',
    );
    expect(dshLoopBtn).not.toBeNull();
    if (dshLoopBtn) fireEvent.click(dshLoopBtn);
    expect(selectedTargets).toEqual(["dsh"]);
  });

  test("全局默认为外部提供方且部署默认 DSH 不可用时，合并内置卡片优先选就绪的 builtin 以便一键切回内置", async () => {
    const selectedTargets: string[] = [];
    const data: GlobalAgentCoreSettingsView = {
      defaultCore: "instance:claude-1",
      personalDefaultCore: "instance:claude-1",
      deploymentDefaultCore: "dsh",
      failurePolicy: "fail_closed",
      canManageDeployment: true,
      desktopLocal: true,
      dshHealth: {
        status: "unavailable",
        nodeVersion: "v20.0.0",
        nodeSupported: false,
        runtimeEntryFound: true,
        running: false,
        checkedAt: null,
        error: "需要 Node >= 24.9.0",
      },
      dshSubagent: {
        enabled: true,
        exposeAsTool: false,
        description: "DSH",
        maxDepth: 2,
      },
      engines: [
        makeNativeDsh({
          isDefaultCore: false,
          readiness: {
            status: "unavailable",
            ready: false,
            code: "core_dsh_unavailable",
            message: "DSH 执行内核暂不可用",
            action: "probe_dsh",
          },
        }),
        makeNativeBuiltin({ isDefaultCore: false }),
        makeExternalClaude({ isDefaultCore: true, boundBotCount: 1 }),
      ],
    };

    const { container } = await renderInRouter(
      <GlobalCoreSummary
        data={data}
        isError={false}
        isPending={false}
        isSwitching={false}
        onInspectEngine={() => {}}
        onRetry={() => {}}
        onSelectDefaultCore={(engine) => selectedTargets.push(engine.target)}
        switchingTarget={null}
      />,
    );

    const nativeCard = container.querySelector<HTMLButtonElement>(
      '[data-core-target="builtin"]',
    );
    expect(nativeCard).not.toBeNull();
    expect(nativeCard?.textContent).toContain("ChisaBot 内置");
    expect(nativeCard?.textContent).toContain("设为默认");
    if (nativeCard) fireEvent.click(nativeCard);
    expect(selectedTargets).toEqual(["builtin"]);
  });
});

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
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { BotCorePill as BotCorePillComponent } from "@/components/agents/bot-core-pill";
import {
  agentCoreKeys,
  type BotCoreEngineStateView,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { agentKeys } from "@/lib/agents/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { localAgentKeys } from "@/lib/local-agents/keys";

let BotCorePill: typeof BotCorePillComponent;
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
  const mod = await import("@/components/agents/bot-core-pill");
  BotCorePill = mod.BotCorePill;
});

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function makeOption(
  over: Partial<UnifiedEngineCatalogItem> = {},
): UnifiedEngineCatalogItem {
  return {
    target: "dsh",
    canonicalId: "native:dsh",
    kind: "native",
    driver: "dsh",
    name: "DSH 执行内核",
    description: "本机运行时",
    enabled: true,
    allowAsCore: true,
    allowAsSubagent: true,
    exposeAsTool: false,
    toolName: null,
    isDefaultCore: true,
    boundBotCount: 1,
    modelMode: "chisabot_catalog",
    readiness: {
      status: "unavailable",
      ready: false,
      code: "core_dsh_unavailable",
      message: "DSH 执行内核当前不可用，请重新探测以启动本机运行时。",
      action: "probe_dsh",
    },
    ...over,
  };
}

function makeCoreState(
  over: Partial<BotCoreEngineStateView> = {},
): BotCoreEngineStateView {
  const dshOption = makeOption();
  const classicOption = makeOption({
    target: "builtin",
    canonicalId: "native:builtin",
    driver: "classic",
    name: "Classic 内置引擎",
    description: "始终可用",
    isDefaultCore: false,
    readiness: { status: "ready", ready: true, message: "已就绪" },
  });
  return {
    agentId: "bot-1",
    available: true,
    canManageBot: true,
    canSetPersonalOverride: true,
    configuredTarget: "default",
    resolvedSource: "deployment_default",
    effectiveTarget: "dsh",
    effectiveName: "DSH 执行内核",
    effectiveDriver: "dsh",
    modelMode: "chisabot_catalog",
    providerModelLabel: null,
    workspaceRoot: null,
    canProbeDsh: true,
    profileOverride: null,
    readiness: dshOption.readiness,
    options: [dshOption, classicOption],
    ...over,
  };
}

function renderBotCorePill(
  state: BotCoreEngineStateView,
  user: AuthenticatedUser | null = {
    id: "u-admin",
    role: "admin",
  } as AuthenticatedUser,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  activeClients.push(queryClient);

  queryClient.setQueryData(authKeys.currentUser(), user);
  queryClient.setQueryData(agentCoreKeys.bot(state.agentId), state);
  queryClient.setQueryData(agentKeys.detail(state.agentId), {
    id: state.agentId,
    name: "Chisa",
    builtIn: true,
    endpoint: null,
  });
  queryClient.setQueryData(localAgentKeys.botGrant(state.agentId), {
    grant: { mode: "none", instanceIds: [] },
    instances: [],
  });

  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <BotCorePill agentId={state.agentId} />,
  });
  const providersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/agent-providers",
    component: () => <div data-testid="providers-page">Providers</div>,
  });
  const botRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/bots/$agentId",
    component: () => <div>Bot</div>,
  });
  const routeTree = rootRoute.addChildren([
    indexRoute,
    providersRoute,
    botRoute,
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { ...view, queryClient, router };
}

describe("BotCorePill inline recovery actions", () => {
  test("renders inline DSH probe button, disables while pending, and posts to dsh/probe", async () => {
    let probeCalls = 0;
    let resolveProbe: ((resp: Response) => void) | undefined;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/settings/agent-core/dsh/probe")) {
        expect(init?.method).toBe("POST");
        probeCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveProbe = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify(makeCoreState()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;

    const { getByTestId } = renderBotCorePill(makeCoreState({ canProbeDsh: true }));

    const pill = await waitFor(() => getByTestId("bot-core-pill"));
    fireEvent.click(pill);

    const probeBtn = await waitFor(() => getByTestId("bot-core-pill-probe-dsh"));
    expect(probeBtn.textContent).toContain("重新探测并启动 DSH");
    expect((probeBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(probeBtn);
    await waitFor(() => {
      expect((probeBtn as HTMLButtonElement).disabled).toBe(true);
      expect(probeBtn.textContent).toContain("正在探测 DSH…");
    });

    // Duplicate click while pending must not issue a second request
    fireEvent.click(probeBtn);
    expect(probeCalls).toBe(1);

    resolveProbe?.(
      new Response(
        JSON.stringify({
          dshHealth: {
            status: "ready",
            nodeVersion: "v24.9.0",
            nodeSupported: true,
            runtimeEntryFound: true,
            running: true,
            version: "1.2.3",
            checkedAt: "2026-12-10T00:00:00.000Z",
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    await waitFor(() => {
      expect((probeBtn as HTMLButtonElement).disabled).toBe(false);
    });
  });

  test("renders read-only notice when canProbeDsh is false", async () => {
    const { getByTestId, queryByTestId } = renderBotCorePill(
      makeCoreState({ canProbeDsh: false }),
      { id: "u-member", role: "user" } as AuthenticatedUser,
    );

    const pill = await waitFor(() => getByTestId("bot-core-pill"));
    fireEvent.click(pill);

    const notice = await waitFor(() => getByTestId("bot-core-pill-dsh-readonly"));
    expect(notice.textContent).toContain("仅管理员或桌面本机模式");
    expect(queryByTestId("bot-core-pill-probe-dsh")).toBeNull();
  });

  test("renders status recheck button and provider settings link for core_offline", async () => {
    let coreGetCalls = 0;
    const offlineState = makeCoreState({
      effectiveTarget: "instance:codex-1",
      effectiveName: "Codex Local",
      effectiveDriver: "codex",
      readiness: {
        status: "offline",
        ready: false,
        code: "core_offline",
        message: "运行环境「Office PC」当前离线或不可用。",
        action: "open_provider_settings",
      },
    });
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/agents/bot-1/core")) {
        coreGetCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify(offlineState), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;

    const { getByTestId } = renderBotCorePill(offlineState);

    const pill = await waitFor(() => getByTestId("bot-core-pill"));
    fireEvent.click(pill);

    const recheckBtn = await waitFor(() =>
      getByTestId("bot-core-pill-recheck-status"),
    );
    const settingsLink = getByTestId("bot-core-pill-open-settings");
    expect(recheckBtn.textContent).toContain("重新检测状态");
    expect(settingsLink.textContent).toContain("前往提供方设置");
    expect(settingsLink.getAttribute("href")).toBe("/settings/agent-providers");

    fireEvent.click(recheckBtn);
    await waitFor(() => {
      expect(coreGetCalls).toBeGreaterThanOrEqual(1);
    });
  });
});

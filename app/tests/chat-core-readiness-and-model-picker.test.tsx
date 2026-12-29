import { afterEach, describe, expect, test } from "bun:test";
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
import { BotCoreReadinessAlert } from "@/components/agents/bot-core-selector";
import { ModelPicker } from "@/components/agents/model-picker";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  agentCoreKeys,
  type BotCoreEngineStateView,
  broadcastAgentCoreChange,
} from "@/lib/agent-core/queries";
import {
  chatCoreBlockedMessage,
  isChatCoreBlocked,
  shouldCheckCatalogModelMissing,
  useChatBotCoreReadiness,
} from "@/lib/agent-core/use-chat-core";
import { agentKeys } from "@/lib/agents/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { modelSelectionKeys } from "@/lib/model-selection/queries";

const activeClients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), {
    id: "u-1",
    email: "admin@chisabot.local",
    name: "管理员",
    role: "admin",
    onboarding: null,
  });
  activeClients.push(client);
  return client;
}

async function renderWithRouter(client: QueryClient, node: ReactNode) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{node}</>,
  });
  const providersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/agent-providers",
    component: () => <div data-testid="agent-providers-page">{"提供方设置"}</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, providersRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function makeCoreState(
  overrides: Partial<BotCoreEngineStateView> = {},
): BotCoreEngineStateView {
  return {
    available: true,
    agentId: "bot-1",
    canManageBot: true,
    canSetPersonalOverride: true,
    configuredTarget: "instance:codex-1",
    resolvedSource: "bot_default",
    effectiveTarget: "instance:codex-1",
    effectiveName: "Codex 本地核心",
    effectiveDriver: "codex",
    modelMode: "provider_managed",
    providerModelLabel: "o3-mini",
    workspaceRoot: null,
    profileOverride: null,
    readiness: {
      status: "ready",
      ready: true,
      message: "",
    },
    workspaceEnvironmentId: "server",
    canConfigureWorkspace: true,
    canProbeDsh: true,
    options: [],
    ...overrides,
  };
}

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

describe("use-chat-core pure guards", () => {
  test("blocks only when core is available and explicitly unready; skips catalog missing check in provider_managed mode", () => {
    expect(isChatCoreBlocked(undefined)).toBe(false);
    expect(isChatCoreBlocked(makeCoreState({ available: false }))).toBe(false);
    expect(
      isChatCoreBlocked(
        makeCoreState({
          readiness: {
            status: "ready",
            ready: true,
            message: "",
          },
        }),
      ),
    ).toBe(false);

    const unready = makeCoreState({
      readiness: {
        status: "degraded",
        ready: false,
        code: "core_workspace_required",
        message: "尚未授权工作区目录",
        action: "configure_workspace",
      },
    });
    expect(isChatCoreBlocked(unready)).toBe(true);
    expect(chatCoreBlockedMessage(unready)).toContain("Codex 本地核心");

    expect(
      shouldCheckCatalogModelMissing({
        kind: "provider_managed",
        effectiveName: "Codex 本地核心",
        providerModelLabel: "o3-mini",
      }),
    ).toBe(false);
    expect(shouldCheckCatalogModelMissing({ kind: "loading" })).toBe(false);
    expect(shouldCheckCatalogModelMissing({ kind: "error" })).toBe(false);
    expect(shouldCheckCatalogModelMissing({ kind: "chisabot_catalog" })).toBe(
      true,
    );
  });
});

describe("ModelPicker provider_managed pill", () => {
  test("renders compact provider-managed link pill to /settings/agent-providers instead of built-in catalog picker", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      const client = createClient();
      client.setQueryData(modelSelectionKeys.agent("bot-1"), {
        agentId: "bot-1",
        model: "missing-model",
        overrideModel: null,
        defaultModel: "missing-model",
        available: true,
        canManage: true,
      });
      client.setQueryData(modelSelectionKeys.catalog, {
        models: [{ id: "gpt-5", label: "GPT-5", provider: "openai" }],
        providers: [],
      });
      client.setQueryData(agentKeys.list(), [
        {
          id: "bot-1",
          name: "Codex 助手",
          builtIn: false,
          endpoint: null,
          coreEngine: {
            effectiveTarget: "instance:codex-1",
            effectiveName: "Codex 本地核心",
            effectiveDriver: "codex",
            modelMode: "provider_managed",
            readinessStatus: "ready",
          },
        },
      ]);
      client.setQueryData(agentCoreKeys.bot("bot-1"), makeCoreState());

      const view = await renderWithRouter(client, <ModelPicker agentId="bot-1" />);
      const pill = view.getByTestId("model-picker-provider-managed");
      expect(pill.tagName).toBe("A");
      expect(pill.getAttribute("href")).toBe("/settings/agent-providers");
      expect(pill.textContent).toContain("o3-mini");
      expect(pill.getAttribute("title")).toBeNull();
      fireEvent.pointerEnter(pill, { pointerType: "mouse" });
      fireEvent.mouseEnter(pill);
      fireEvent.mouseMove(pill);
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="tooltip-content"]')?.textContent,
        ).toContain("Codex 本地核心");
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("useChatBotCoreReadiness with BotCoreReadinessAlert", () => {
  test("renders readiness alert when core is unready and unblocks when BroadcastChannel recovery updates core cache", async () => {
    const originalFetch = globalThis.fetch;
    let readyNow = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/agents/bot-1/core")) {
        return new Response(
          JSON.stringify(
            makeCoreState({
              readiness: readyNow
                ? {
                    status: "ready",
                    ready: true,
                    message: "",
                  }
                : {
                    status: "degraded",
                    ready: false,
                    code: "core_workspace_required",
                    message: "请先授权工作区",
                    action: "configure_workspace",
                  },
            }),
          ),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    function Harness() {
      const { coreNotReady, modelMode } = useChatBotCoreReadiness("bot-1", {
        builtIn: false,
        endpoint: null,
      });
      return (
        <div>
          <span data-testid="send-blocked">{String(coreNotReady)}</span>
          <span data-testid="model-mode">{modelMode.kind}</span>
          {coreNotReady ? <BotCoreReadinessAlert agentId="bot-1" /> : null}
        </div>
      );
    }

    try {
      const client = createClient();
      const view = await renderWithRouter(client, <Harness />);
      await waitFor(() => {
        expect(view.getByTestId("send-blocked").textContent).toBe("true");
        expect(view.getByTestId("model-mode").textContent).toBe(
          "provider_managed",
        );
        expect(view.getByTestId("bot-core-readiness-alert")).toBeTruthy();
        expect(view.getByTestId("bot-core-authorize-workspace")).toBeTruthy();
      });

      readyNow = true;
      await act(async () => {
        broadcastAgentCoreChange("bot", "bot-1");
        await client.invalidateQueries({
          queryKey: agentCoreKeys.bot("bot-1"),
        });
      });

      await waitFor(() => {
        expect(view.getByTestId("send-blocked").textContent).toBe("false");
        expect(view.queryByTestId("bot-core-readiness-alert")).toBeNull();
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

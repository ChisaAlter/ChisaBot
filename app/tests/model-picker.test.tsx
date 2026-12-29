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
import { TooltipProvider } from "@/components/ui/tooltip";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { modelSelectionKeys } from "@/lib/model-selection/queries";
import { saveModelSettingsMutationOptions } from "@/lib/model-settings/mutations";
import type {
  AgentModelState,
  ModelCatalog,
} from "../../shared/model-selection";

let BotModelSelector: typeof import("@/components/agents/bot-model-selector").BotModelSelector;
let ModelPicker: typeof import("@/components/agents/model-picker").ModelPicker;
let ModelPickerOpenRequestContext: typeof import("@/components/agents/model-picker").ModelPickerOpenRequestContext;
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
  const [mod, selectorMod] = await Promise.all([
    import("@/components/agents/model-picker"),
    import("@/components/agents/bot-model-selector"),
  ]);
  ModelPicker = mod.ModelPicker;
  ModelPickerOpenRequestContext = mod.ModelPickerOpenRequestContext;
  BotModelSelector = selectorMod.BotModelSelector;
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
    await Promise.resolve();
  });
  cleanup();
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

function createClient(role: "admin" | "user" = "admin") {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), {
    id: "u-1",
    email: "user@chisabot.local",
    name: "测试用户",
    role,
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
  const modelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/models",
    component: () => <div data-testid="admin-models-page">{"模型设置页"}</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, modelsRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider delay={0}>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

async function expectPillTooltip(pill: HTMLElement, expected: string) {
  expect(pill.getAttribute("title")).toBeNull();
  fireEvent.pointerEnter(pill, { pointerType: "mouse" });
  fireEvent.mouseEnter(pill);
  fireEvent.mouseMove(pill);
  await waitFor(() => {
    expect(
      document.querySelector('[data-slot="tooltip-content"]')?.textContent,
    ).toContain(expected);
  });
  fireEvent.mouseLeave(pill);
  fireEvent.pointerLeave(pill, { pointerType: "mouse" });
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
  return state;
}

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

describe("ModelPicker", () => {
  test("opens popover on click and saves selected model via PUT", async () => {
    const client = createClient("admin");
    let currentState: AgentModelState = seedAgentModel(client);
    client.setQueryData(modelSelectionKeys.catalog, SAMPLE_CATALOG);

    const putBodies: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/agents/bot-1/model")) {
        if (init?.method === "PUT") {
          const raw = String(init.body ?? "");
          putBodies.push(raw);
          const parsed = JSON.parse(raw) as { model: string | null };
          currentState = {
            agentId: "bot-1",
            model: parsed.model ?? "grok-4.7",
            overrideModel: parsed.model,
            defaultModel: "grok-4.7",
            available: true,
            canManage: true,
          };
        }
        return new Response(JSON.stringify(currentState), {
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

    const view = await renderWithRouter(
      client,
      <ModelPicker agentId="bot-1" />,
    );
    const pill = view.getByRole("combobox", {
      name: "模型选择",
    }) as HTMLButtonElement;
    expect(pill.disabled).toBe(false);

    fireEvent.click(pill);

    await waitFor(() => {
      expect(document.querySelector(".model-popover")).not.toBeNull();
    });

    const items = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    );
    const gptItem = items.find((el) => el.textContent?.includes("GPT-5"));
    expect(gptItem).not.toBeUndefined();
    if (gptItem) fireEvent.click(gptItem);

    await waitFor(() => {
      expect(putBodies).toEqual([JSON.stringify({ model: "openai/gpt-5" })]);
      expect(view.getByRole("combobox", { name: "模型选择" }).textContent).toContain(
        "GPT-5",
      );
    });
  });

  test("shows the full model name in the Tooltip primitive instead of a native title", async () => {
    const client = createClient("admin");
    seedAgentModel(client, {
      model: "deepseek/deepseek-v4.1-flash-1214-ads-preview",
      defaultModel: "deepseek/deepseek-v4.1-flash-1214-ads-preview",
    });
    client.setQueryData(modelSelectionKeys.catalog, SAMPLE_CATALOG);

    const view = await renderWithRouter(
      client,
      <ModelPicker agentId="bot-1" />,
    );
    const pill = view.getByRole("combobox", { name: "模型选择" });
    expect(pill.textContent).toContain("deepseek-v4.1-flash-1214-ads-preview");
    await expectPillTooltip(
      pill,
      "当前模型 · deepseek/deepseek-v4.1-flash-1214-ads-preview",
    );
  });

  test("does not deadlock when /api/models returns 503; clicking opens alert, auto-refetches, and allows manual refresh recovery", async () => {
    const client = createClient("admin");
    let currentState: AgentModelState = seedAgentModel(client);

    let catalogShouldSucceed = false;
    let catalogHits = 0;
    const putBodies: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        catalogHits += 1;
        if (!catalogShouldSucceed) {
          return new Response(
            JSON.stringify({
              error: "模型列表暂时无法获取，请检查模型接口配置后重试。",
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(SAMPLE_CATALOG), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/agents/bot-1/model")) {
        if (init?.method === "PUT") {
          const raw = String(init.body ?? "");
          putBodies.push(raw);
          const parsed = JSON.parse(raw) as { model: string | null };
          currentState = {
            agentId: "bot-1",
            model: parsed.model ?? "grok-4.7",
            overrideModel: parsed.model,
            defaultModel: "grok-4.7",
            available: true,
            canManage: true,
          };
        }
        return new Response(JSON.stringify(currentState), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = await renderWithRouter(
      client,
      <ModelPicker agentId="bot-1" />,
    );

    // Wait for initial /api/models 503 to settle.
    await waitFor(() => {
      const pill = view.getByRole("combobox", {
        name: "模型选择",
      }) as HTMLButtonElement;
      expect(pill.className).toContain("model-pill-warn");
      expect(pill.disabled).toBe(false);
    });
    await expectPillTooltip(
      view.getByRole("combobox", { name: "模型选择" }),
      "模型列表暂时无法获取",
    );

    const hitsBeforeClick = catalogHits;
    const pill = view.getByRole("combobox", { name: "模型选择" });
    fireEvent.click(pill);

    // Opening while errored triggers exactly one automatic refetch AND shows inline alert + admin link.
    await waitFor(() => {
      expect(catalogHits).toBe(hitsBeforeClick + 1);
      const alert = document.querySelector(".model-popover [role='alert']");
      expect(alert?.textContent).toContain("模型列表暂时无法获取");
      const settingsLink = document.querySelector<HTMLAnchorElement>(
        ".model-popover a[href='/admin/models']",
      );
      expect(settingsLink).not.toBeNull();
    });
    // Staying open after refetch error must not loop.
    expect(catalogHits).toBe(hitsBeforeClick + 1);

    // Once upstream recovers, clicking 刷新 populates the list inside the open popover.
    catalogShouldSucceed = true;
    const refreshBtn = document.querySelector<HTMLButtonElement>(
      ".model-popover-refresh",
    );
    expect(refreshBtn).not.toBeNull();
    if (refreshBtn) fireEvent.click(refreshBtn);

    await waitFor(() => {
      const items = Array.from(
        document.querySelectorAll<HTMLElement>(".model-popover-item"),
      );
      expect(items.some((el) => el.textContent?.includes("GPT-5"))).toBe(true);
      expect(document.querySelector(".model-popover [role='alert']")).toBeNull();
    });

    const gptItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("GPT-5"));
    if (gptItem) fireEvent.click(gptItem);

    await waitFor(() => {
      expect(putBodies).toEqual([JSON.stringify({ model: "openai/gpt-5" })]);
    });
  });

  test("allows resetting an override model back to deployment default even when /api/models fails", async () => {
    const client = createClient("admin");
    seedAgentModel(client, {
      model: "legacy/custom-model",
      overrideModel: "legacy/custom-model",
      defaultModel: "grok-4.7",
    });

    const putBodies: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        return new Response(JSON.stringify({ error: "网关暂不可用" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/agents/bot-1/model") && init?.method === "PUT") {
        const raw = String(init.body ?? "");
        putBodies.push(raw);
        return new Response(
          JSON.stringify({
            agentId: "bot-1",
            model: "grok-4.7",
            overrideModel: null,
            defaultModel: "grok-4.7",
            available: true,
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = await renderWithRouter(
      client,
      <ModelPicker agentId="bot-1" />,
    );

    await waitFor(() => {
      expect(
        view.getByRole("combobox", { name: "模型选择" }).className,
      ).toContain("model-pill-warn");
    });

    fireEvent.click(view.getByRole("combobox", { name: "模型选择" }));

    await waitFor(() => {
      const resetButton = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          ".model-popover-footer button",
        ),
      ).find((el) => el.textContent?.includes("恢复部署默认"));
      expect(resetButton).not.toBeUndefined();
      expect(document.querySelector(".model-popover-item")).toBeNull();
    });

    const resetButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".model-popover-footer button"),
    ).find((el) => el.textContent?.includes("恢复部署默认"));
    if (resetButton) fireEvent.click(resetButton);

    await waitFor(() => {
      expect(putBodies).toEqual([JSON.stringify({ model: null })]);
    });
  });

  test("opens popover on ModelPickerOpenRequestContext even when catalog failed", async () => {
    const client = createClient("admin");
    seedAgentModel(client);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/models")) {
        return new Response(JSON.stringify({ error: "目录加载失败" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    let consumed = 0;
    await renderWithRouter(
      client,
      <ModelPickerOpenRequestContext
        value={{
          requestId: 1,
          consume: () => {
            consumed += 1;
          },
        }}
      >
        <ModelPicker agentId="bot-1" />
      </ModelPickerOpenRequestContext>,
    );

    await waitFor(() => {
      expect(consumed).toBe(1);
      expect(document.querySelector(".model-popover")).not.toBeNull();
      expect(
        document.querySelector(".model-popover [role='alert']")?.textContent,
      ).toContain("目录加载失败");
    });
    await act(async () => {
      await Promise.resolve();
    });
  });

  test("opens read-only popover with permission reason when canManage is false", async () => {
    const client = createClient("user");
    seedAgentModel(client, { canManage: false });
    client.setQueryData(modelSelectionKeys.catalog, SAMPLE_CATALOG);
    const putBodies: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") putBodies.push(String(input));
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = await renderWithRouter(
      client,
      <ModelPicker agentId="bot-1" />,
    );
    const pill = view.getByRole("combobox", {
      name: "模型选择",
    }) as HTMLButtonElement;
    expect(pill.disabled).toBe(false);
    await expectPillTooltip(pill, "只有此机器人的拥有者或管理员可以更改模型");

    fireEvent.click(pill);
    await waitFor(() => {
      expect(
        document.querySelector("[data-testid='model-popover-context']")
          ?.textContent,
      ).toContain("只有此机器人的拥有者或管理员可以更改模型");
    });
    const gptItem = Array.from(
      document.querySelectorAll<HTMLElement>(".model-popover-item"),
    ).find((el) => el.textContent?.includes("GPT-5"));
    expect(gptItem).not.toBeUndefined();
    if (gptItem) {
      expect(
        gptItem.getAttribute("aria-disabled") === "true" ||
          gptItem.hasAttribute("data-disabled"),
      ).toBe(true);
      fireEvent.click(gptItem);
    }
    await act(async () => {
      await Promise.resolve();
    });
    expect(putBodies).toEqual([]);
  });

  test("saveModelSettingsMutationOptions invalidates model-selection catalog and agent queries", async () => {
    const client = createClient("admin");
    const invalidatedKeys: unknown[] = [];
    const origInvalidate = client.invalidateQueries.bind(client);
    client.invalidateQueries = ((
      filters?: Parameters<QueryClient["invalidateQueries"]>[0],
    ) => {
      invalidatedKeys.push(filters?.queryKey);
      return origInvalidate(filters);
    }) as typeof client.invalidateQueries;

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          config: {
            provider: "openai",
            model: "grok-4.7",
            baseUrl: "https://api.example.com/v1",
            useApiKey: true,
            hasApiKey: true,
            source: "saved",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const opts = saveModelSettingsMutationOptions(client);
    const saved = await opts.mutationFn?.(
      {
        provider: "openai",
        model: "grok-4.7",
        baseUrl: "https://api.example.com/v1",
        useApiKey: true,
        apiKey: "sk-new",
      },
      {} as never,
    );
    if (saved) {
      await opts.onSuccess?.(saved, {} as never, undefined as never, {} as never);
    }

    expect(invalidatedKeys).toContainEqual(modelSelectionKeys.catalog);
    expect(invalidatedKeys).toContainEqual(modelSelectionKeys.agents);
  });

  test("clears stale refresh error after subsequent catalog refetch even when server fetchedAt lags browser clock", async () => {
    const client = createClient("admin");
    seedAgentModel(client);
    client.setQueryData(modelSelectionKeys.catalog, SAMPLE_CATALOG);

    let failRefresh = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        if (failRefresh) {
          return new Response(
            JSON.stringify({ error: "网关临时抖动，刷新失败" }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        // Server clock intentionally 1 hour behind browser clock.
        return new Response(
          JSON.stringify({
            ...SAMPLE_CATALOG,
            fetchedAt: Date.now() - 3_600_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          agentId: "bot-1",
          model: "grok-4.7",
          overrideModel: null,
          defaultModel: "grok-4.7",
          available: true,
          canManage: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const view = await renderWithRouter(
      client,
      <ModelPicker agentId="bot-1" />,
    );
    fireEvent.click(view.getByRole("combobox", { name: "模型选择" }));

    await waitFor(() => {
      expect(document.querySelector(".model-popover-refresh")).not.toBeNull();
    });

    const refreshBtn = document.querySelector<HTMLButtonElement>(
      ".model-popover-refresh",
    );
    if (refreshBtn) fireEvent.click(refreshBtn);

    await waitFor(() => {
      const alert = document.querySelector(".model-popover [role='alert']");
      expect(alert?.textContent).toContain("网关临时抖动，刷新失败");
    });

    // Subsequent catalog query refetch succeeds despite server fetchedAt lagging browser clock.
    failRefresh = false;
    await act(async () => {
      await client.refetchQueries({ queryKey: modelSelectionKeys.catalog });
    });

    await waitFor(() => {
      expect(document.querySelector(".model-popover [role='alert']")).toBeNull();
    });
  });

  test("hides /admin/models link for non-admins on catalog error and shows empty-catalog guidance cleanly", async () => {
    const client = createClient("user");
    seedAgentModel(client, { canManage: true });

    let mode: "error" | "empty" = "error";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/models")) {
        if (mode === "error") {
          return new Response(JSON.stringify({ error: "目录加载失败" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            models: [],
            fetchedAt: Date.now(),
            source: "gateway",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          agentId: "bot-1",
          model: "grok-4.7",
          overrideModel: null,
          defaultModel: "grok-4.7",
          available: true,
          canManage: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const view = await renderWithRouter(
      client,
      <ModelPicker agentId="bot-1" />,
    );

    await waitFor(() => {
      expect(
        view.getByRole("combobox", { name: "模型选择" }).className,
      ).toContain("model-pill-warn");
    });

    fireEvent.click(view.getByRole("combobox", { name: "模型选择" }));

    await waitFor(() => {
      const alert = document.querySelector(".model-popover [role='alert']");
      expect(alert?.textContent).toContain("目录加载失败");
      expect(
        document.querySelector(".model-popover a[href='/admin/models']"),
      ).toBeNull();
    });

    // When catalog succeeds with 0 models, show empty-catalog status hint without admin link.
    mode = "empty";
    await act(async () => {
      await client.refetchQueries({ queryKey: modelSelectionKeys.catalog });
    });

    await waitFor(() => {
      const status = document.querySelector(".model-popover [role='status']");
      expect(status?.textContent).toContain("当前模型列表为空");
      expect(
        document.querySelector(".model-popover a[href='/admin/models']"),
      ).toBeNull();
      expect(document.querySelector(".model-popover [role='alert']")).toBeNull();
    });
  });
});

describe("BotModelSelector", () => {
  test("refetches catalog on open when errored without looping, shows /admin/models link for admins, and clears stale refresh.error after refetch succeeds", async () => {
    const client = createClient("admin");
    seedAgentModel(client);

    let mode: "fail" | "ok" = "fail";
    let catalogHits = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        catalogHits += 1;
        if (mode === "fail") {
          return new Response(
            JSON.stringify({ error: "模型目录暂不可用，请检查配置。" }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ...SAMPLE_CATALOG,
            fetchedAt: Date.now() - 3_600_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          agentId: "bot-1",
          model: "grok-4.7",
          overrideModel: null,
          defaultModel: "grok-4.7",
          available: true,
          canManage: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const view = await renderWithRouter(
      client,
      <BotModelSelector agentId="bot-1" />,
    );

    // Wait for initial catalog error + admin link to appear.
    await waitFor(() => {
      const alerts = Array.from(document.querySelectorAll("[role='alert']"));
      expect(
        alerts.some((el) => el.textContent?.includes("模型目录暂不可用")),
      ).toBe(true);
      expect(
        document.querySelector<HTMLAnchorElement>("a[href='/admin/models']"),
      ).not.toBeNull();
    });

    // Opening combobox while errored automatically triggers exactly one catalog refetch and shows admin link inside popup.
    const hitsBeforeOpen = catalogHits;
    const trigger = view.getByRole("combobox", { name: "模型选择" });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(catalogHits).toBe(hitsBeforeOpen + 1);
      const popupLinks = Array.from(
        document.querySelectorAll<HTMLAnchorElement>(
          "[data-slot='combobox-content'] a[href='/admin/models']",
        ),
      );
      expect(popupLinks.length).toBeGreaterThan(0);
    });

    // Trigger a manual refresh failure, then let subsequent catalog refetch succeed.
    const refreshBtn = view.getByRole("button", { name: "刷新模型列表" });
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(catalogHits).toBe(hitsBeforeOpen + 2);
    });

    mode = "ok";
    await act(async () => {
      await client.refetchQueries({ queryKey: modelSelectionKeys.catalog });
    });

    await waitFor(() => {
      expect(document.querySelectorAll("[role='alert']").length).toBe(0);
    });
  });

  test("hides /admin/models link for non-admins and allows resetting override back to default when catalog fails", async () => {
    const client = createClient("user");
    seedAgentModel(client, {
      model: "legacy/custom-model",
      overrideModel: "legacy/custom-model",
      defaultModel: "grok-4.7",
      canManage: true,
    });

    const putBodies: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        return new Response(JSON.stringify({ error: "网关暂不可用" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/agents/bot-1/model") && init?.method === "PUT") {
        const raw = String(init.body ?? "");
        putBodies.push(raw);
        return new Response(
          JSON.stringify({
            agentId: "bot-1",
            model: "grok-4.7",
            overrideModel: null,
            defaultModel: "grok-4.7",
            available: true,
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = await renderWithRouter(
      client,
      <BotModelSelector agentId="bot-1" />,
    );

    await waitFor(() => {
      expect(document.querySelector("[role='alert']")?.textContent).toContain(
        "网关暂不可用",
      );
      expect(document.querySelector("a[href='/admin/models']")).toBeNull();
    });

    fireEvent.click(view.getByRole("combobox", { name: "模型选择" }));

    await waitFor(() => {
      const items = Array.from(
        document.querySelectorAll<HTMLElement>("[data-slot='combobox-item']"),
      );
      expect(items.some((el) => el.textContent?.includes("部署默认"))).toBe(
        true,
      );
      expect(document.querySelector("a[href='/admin/models']")).toBeNull();
    });

    const inheritItem = Array.from(
      document.querySelectorAll<HTMLElement>("[data-slot='combobox-item']"),
    ).find((el) => el.textContent?.includes("部署默认"));
    expect(inheritItem).not.toBeUndefined();
    if (inheritItem) fireEvent.click(inheritItem);

    await waitFor(() => {
      expect(putBodies).toEqual([JSON.stringify({ model: null })]);
    });
  });

  test("does not show catalog alerts or /admin/models link for external bots, and hides /admin/models link when showing save error", async () => {
    const externalClient = createClient("admin");
    seedAgentModel(externalClient, {
      available: false,
      canManage: false,
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/models")) {
        return new Response(JSON.stringify({ error: "网关不可用" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const extView = await renderWithRouter(
      externalClient,
      <BotModelSelector agentId="bot-1" />,
    );

    await waitFor(() => {
      expect(extView.getByRole("combobox", { name: "模型选择" }).textContent).toContain(
        "外部机器人",
      );
      expect(
        externalClient.getQueryState(modelSelectionKeys.catalog)?.status,
      ).toBe("error");
    });
    expect(document.querySelectorAll("[role='alert']").length).toBe(0);
    expect(document.querySelector("a[href='/admin/models']")).toBeNull();

    cleanup();
    externalClient.clear();

    // When save fails while catalog is also errored, inlineError shows save.error without /admin/models link.
    const saveErrClient = createClient("admin");
    seedAgentModel(saveErrClient, {
      model: "legacy/custom-model",
      overrideModel: "legacy/custom-model",
      defaultModel: "grok-4.7",
      available: true,
      canManage: true,
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        return new Response(JSON.stringify({ error: "网关不可用" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/agents/bot-1/model") && init?.method === "PUT") {
        return new Response(JSON.stringify({ error: "保存失败，请稍后重试。" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const saveView = await renderWithRouter(
      saveErrClient,
      <BotModelSelector agentId="bot-1" />,
    );

    await waitFor(() => {
      expect(document.querySelector("a[href='/admin/models']")).not.toBeNull();
    });

    fireEvent.click(saveView.getByRole("combobox", { name: "模型选择" }));
    await waitFor(() => {
      const items = Array.from(
        document.querySelectorAll<HTMLElement>("[data-slot='combobox-item']"),
      );
      expect(items.some((el) => el.textContent?.includes("部署默认"))).toBe(
        true,
      );
    });
    const inheritItem = Array.from(
      document.querySelectorAll<HTMLElement>("[data-slot='combobox-item']"),
    ).find((el) => el.textContent?.includes("部署默认"));
    if (inheritItem) fireEvent.click(inheritItem);

    await waitFor(() => {
      const alerts = Array.from(document.querySelectorAll("[role='alert']"));
      expect(
        alerts.some((el) => el.textContent?.includes("保存失败，请稍后重试。")),
      ).toBe(true);
      expect(document.querySelector("a[href='/admin/models']")).toBeNull();
    });
  });

  test("handles 200 configured: false catalog without 503 warning, false missing badge, or alert noise", async () => {
    const adminClient = createClient("admin");
    seedAgentModel(adminClient);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/models")) {
        return new Response(
          JSON.stringify({
            configured: false,
            models: [],
            fetchedAt: Date.now(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const adminView = await renderWithRouter(
      adminClient,
      <ModelPicker agentId="bot-1" />,
    );

    const pill = adminView.getByRole("combobox", {
      name: "模型选择",
    }) as HTMLButtonElement;
    await waitFor(() => {
      expect(pill.className).not.toContain("model-pill-warn");
      expect(pill.textContent).not.toContain("已失效");
    });

    fireEvent.click(pill);
    await waitFor(() => {
      const statusBanner = document.querySelector(
        ".model-popover [role='status']",
      );
      expect(statusBanner?.textContent).toContain("尚未配置模型密钥");
      expect(
        document.querySelector(".model-popover a[href='/admin/models']"),
      ).not.toBeNull();
      expect(document.querySelector(".model-popover [role='alert']")).toBeNull();
    });

    cleanup();
    adminClient.clear();

    const userClient = createClient("user");
    seedAgentModel(userClient);
    const userView = await renderWithRouter(
      userClient,
      <ModelPicker agentId="bot-1" />,
    );
    fireEvent.click(userView.getByRole("combobox", { name: "模型选择" }));
    await waitFor(() => {
      const statusBanner = document.querySelector(
        ".model-popover [role='status']",
      );
      expect(statusBanner?.textContent).toContain("管理员尚未配置模型密钥");
      expect(
        document.querySelector(".model-popover a[href='/admin/models']"),
      ).toBeNull();
    });
  });
});

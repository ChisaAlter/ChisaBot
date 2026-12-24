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
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";
import type {
  AgentModelState,
  ModelCatalog,
} from "../../shared/model-selection";
import { ApiTokensSection } from "../src/components/settings/api-tokens-section";
import {
  NotificationPreferencesSection,
  PushDevicesSection,
} from "../src/components/settings/notification-settings";
import { PersonalSourcesSection } from "../src/components/settings/personal-sources";
import { WebhooksPanel } from "../src/components/settings/webhooks-panel";
import { SidebarProvider, SidebarTrigger } from "../src/components/ui/sidebar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { type AuthenticatedUser, authKeys } from "../src/lib/auth/keys";
import { resetLocaleForTests, setLocale, t } from "../src/lib/i18n";
import { modelSelectionKeys } from "../src/lib/model-selection/queries";
import {
  settingsItemTitle,
  settingsPageTitle,
} from "../src/lib/settings/i18n";
import { SETTINGS_PAGES } from "../src/lib/settings/registry";

type TranscriptModule = typeof import("../src/components/channels/chat-transcript");
type MemoryRouteModule = typeof import("../src/routes/_authed/settings/memory");
type ModelPickerModule = typeof import("../src/components/agents/model-picker");

let transcript: TranscriptModule;
let memoryRoute: MemoryRouteModule;
let modelPickerModule: ModelPickerModule;
let registeredHere = false;
const realFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function makeClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function Providers({
  children,
  client,
}: {
  children?: ReactNode;
  client?: QueryClient;
}) {
  const queryClient = client ?? makeClient();
  return h(
    QueryClientProvider,
    { client: queryClient },
    h(TooltipProvider, null, children),
  );
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function installMockFetch(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const path = new URL(url, "http://localhost").pathname;
    if (path === "/api/me") {
      return jsonResponse({
        user: {
          id: "u1",
          email: "u1@example.com",
          name: "Tester",
          role: "admin",
          onboarding: null,
        },
      });
    }
    if (path === "/api/memory-notes") {
      return jsonResponse({ notes: [], bots: [] });
    }
    if (path === "/api/memory-notes/review") {
      return jsonResponse({
        config: { enabled: false, idleMinutes: 30 },
        last: null,
      });
    }
    if (path === "/api/agents") {
      return jsonResponse({ agents: [] });
    }
    if (path === "/api/settings/api-tokens") {
      return jsonResponse({ enabled: false, tokens: [] });
    }
    if (path === "/api/settings/preferences") {
      return jsonResponse({});
    }
    if (path === "/api/push/devices") {
      return jsonResponse([]);
    }
    if (path === "/api/push/config") {
      return jsonResponse({ unifiedPushEnabled: false, contentFree: true });
    }
    if (path === "/api/webhooks") {
      return jsonResponse({ rules: [], quota: { used: 0, limit: 5 } });
    }
    if (path === "/api/webhooks/runs") {
      return jsonResponse({ runs: [], counts: {} });
    }
    if (path === "/api/personal-sources") {
      return jsonResponse({
        calendar: null,
        email: null,
        notifyWebhook: null,
        inboundWebhook: null,
        deliveries: [],
        weatherCity: null,
      });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [transcript, memoryRoute, modelPickerModule] = await Promise.all([
    import("../src/components/channels/chat-transcript"),
    import("../src/routes/_authed/settings/memory"),
    import("../src/components/agents/model-picker"),
  ]);
}, 20_000);

beforeEach(() => {
  resetLocaleForTests("zh-CN");
  installMockFetch();
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  resetLocaleForTests("zh-CN");
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function renderMemoryPage() {
  const MemoryPage = memoryRoute.Route.options.component;
  const rootRoute = createRootRoute({
    component: () =>
      h(QueryClientProvider, { client: makeClient() }, h(Outlet)),
  });
  const authedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_authed",
  });
  const memorySettingsRoute = createRoute({
    getParentRoute: () => authedRoute,
    path: "/settings/memory",
    component: MemoryPage,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      authedRoute.addChildren([memorySettingsRoute]),
    ]),
    history: createMemoryHistory({ initialEntries: ["/settings/memory"] }),
  });
  return render(h(RouterProvider, { router }));
}

describe("Wave 3 settings pages i18n", () => {
  test("settings registry translates Wave 3 page and item titles", () => {
    const apiTokens = SETTINGS_PAGES.find((page) => page.id === "api-tokens");
    const memory = SETTINGS_PAGES.find((page) => page.id === "memory");
    const notifications = SETTINGS_PAGES.find(
      (page) => page.id === "notifications",
    );
    expect(apiTokens && memory && notifications).toBeTruthy();
    if (!apiTokens || !memory || !notifications) return;

    const apiTokensItem = apiTokens.items[0];
    const memoryItem = memory.items[0];
    const notificationsItem = notifications.items[0];
    expect(apiTokensItem && memoryItem && notificationsItem).toBeTruthy();
    if (!apiTokensItem || !memoryItem || !notificationsItem) return;

    expect(settingsPageTitle(apiTokens, "en")).toBe("External API");
    expect(settingsPageTitle(apiTokens, "zh-CN")).toBe("外部 API");
    expect(settingsItemTitle("api-tokens", apiTokensItem, "en")).toBe(
      "API tokens",
    );
    expect(settingsItemTitle("memory", memoryItem, "en")).toBe(
      "Bots that use memory",
    );
    expect(settingsItemTitle("notifications", notificationsItem, "en")).toBe(
      "Notification preferences and sounds",
    );
  });

  test("memory page renders English copy and keeps Chinese by default", async () => {
    setLocale("en");
    const view = renderMemoryPage();
    await waitFor(() => {
      expect(view.getByTestId("memory-more-btn")).toBeTruthy();
    });
    expect(view.container.textContent).toContain("Automatic memory review");
    expect(view.container.textContent).toContain("Tidy & restore");
    expect(view.getByPlaceholderText("Search memories")).toBeTruthy();
    expect(view.container.textContent).not.toContain("自动记忆复盘");
    expect(view.container.textContent).not.toContain("搜索记忆");
    cleanup();

    setLocale("zh-CN");
    const zh = renderMemoryPage();
    await waitFor(() => {
      expect(zh.getByTestId("memory-more-btn")).toBeTruthy();
    });
    expect(zh.container.textContent).toContain("自动记忆复盘");
    expect(zh.getByPlaceholderText("搜索记忆")).toBeTruthy();
  });

  test("API tokens, notifications, webhooks and personal sources render English", async () => {
    setLocale("en");

    const tokens = render(h(Providers, null, h(ApiTokensSection)));
    await waitFor(() => {
      expect(tokens.container.textContent).toContain("External API is disabled");
    });
    expect(tokens.container.textContent).toContain("API tokens");
    expect(tokens.container.textContent).toContain("New token");
    expect(tokens.container.textContent).not.toContain("外部 API 未启用");
    tokens.unmount();

    const prefs = render(h(Providers, null, h(NotificationPreferencesSection)));
    await waitFor(() => {
      expect(prefs.container.textContent).toContain("Desktop notifications");
    });
    expect(prefs.container.textContent).toContain("Notification frequency");
    expect(prefs.container.textContent).toContain("Reply sound");
    expect(prefs.container.textContent).not.toContain("系统弹窗通知");
    prefs.unmount();

    const push = render(h(Providers, null, h(PushDevicesSection)));
    await waitFor(() => {
      expect(push.container.textContent).toContain("Mobile push devices");
    });
    expect(push.container.textContent).toContain("Add push device");
    expect(push.container.textContent).not.toContain("移动端推送设备");
    push.unmount();

    const webhooks = render(h(Providers, null, h(WebhooksPanel)));
    await waitFor(() => {
      expect(webhooks.container.textContent).toContain("Inbound webhooks");
    });
    expect(webhooks.container.textContent).toContain("New webhook");
    expect(webhooks.container.textContent).not.toContain("入站 Webhook");
    webhooks.unmount();

    const sources = render(h(Providers, null, h(PersonalSourcesSection)));
    await waitFor(() => {
      expect(sources.container.textContent).toContain(
        "Calendar, inbox, and morning brief",
      );
    });
    expect(sources.container.textContent).toContain("Connect calendar");
    expect(sources.container.textContent).not.toContain(
      "日程、收件箱与每日晨报",
    );
    sources.unmount();
  });
});

describe("chat residual i18n and live locale switching", () => {
  test("aria labels and follow-up strings translate", () => {
    setLocale("en");
    expect(t("sidebar.toggle")).toBe("Toggle sidebar");
    expect(t("panelRail.title")).toBe("Activity & panels");
    expect(t("panelRail.resizeAria")).toBe("Drag to resize the panel rail");
    expect(t("modelPicker.aria")).toBe("Model picker");
    expect(t("bubbles.followup")).toBe("Follow up");
    expect(t("bubbles.followupAria", { title: "Docs" })).toBe(
      "Follow up on Docs",
    );
    expect(t("filePreview.askAria", { name: "a.ts" })).toBe(
      "Ask about a.ts in chat",
    );
    setLocale("zh-CN");
    expect(t("sidebar.toggle")).toBe("切换侧边栏");
    expect(t("panelRail.title")).toBe("动态与面板");
    expect(t("modelPicker.aria")).toBe("模型选择");
    expect(t("bubbles.followupAria", { title: "Docs" })).toBe("追问 Docs");
  });

  test("work step counts use singular for one step", () => {
    setLocale("en");
    expect(t("work.done.steps", { count: 1 })).toBe("Took 1 step");
    expect(t("work.done.steps", { count: 2 })).toBe("Took 2 steps");
    expect(t("work.done.failed", { count: 1 })).toBe("1 step failed");
    expect(t("work.done.searches", { count: 1 })).toBe("Searched 1 time");
    setLocale("zh-CN");
    expect(t("work.done.steps", { count: 1 })).toBe("做了 1 步");
  });

  test("sidebar trigger and model picker expose English aria labels", async () => {
    setLocale("en");
    const sidebar = render(
      h(SidebarProvider, null, h(SidebarTrigger)),
    );
    expect(sidebar.container.textContent).toContain("Toggle sidebar");
    sidebar.unmount();

    const client = makeClient();
    client.setQueryData<AuthenticatedUser>(authKeys.currentUser(), {
      id: "u-1",
      email: "user@chisabot.local",
      name: "Tester",
      role: "admin",
      onboarding: null,
    });
    const state: AgentModelState = {
      agentId: "bot-1",
      model: "grok-4.7",
      overrideModel: null,
      defaultModel: "grok-4.7",
      available: true,
      canManage: true,
    };
    const catalog: ModelCatalog = {
      models: [{ id: "grok-4.7", label: "grok-4.7", provider: "" }],
      fetchedAt: Date.now(),
      source: "gateway",
    };
    client.setQueryData(modelSelectionKeys.agent("bot-1"), state);
    client.setQueryData(modelSelectionKeys.catalog, catalog);
    const rootRoute = createRootRoute({ component: () => h(Outlet) });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => h(modelPickerModule.ModelPicker, { agentId: "bot-1" }),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const picker = render(
      h(
        QueryClientProvider,
        { client },
        h(TooltipProvider, null, h(RouterProvider, { router })),
      ),
    );
    await waitFor(() => {
      expect(
        picker.getByRole("combobox", { name: "Model picker" }),
      ).toBeTruthy();
    });
  });

  test("reply quote label and timestamp update immediately on locale switch", async () => {
    setLocale("zh-CN");
    const createdAt = new Date().toISOString();
    const view = render(
      h(
        Providers,
        null,
        h(transcript.TranscriptMessage, {
          createdAt,
          delay: 0,
          messageId: "m-bot",
          replyToId: "m-user",
          replyToText: "quoted text",
          role: "assistant",
          showTimestamp: true,
          text: "reply body",
        }),
      ),
    );
    expect(view.container.textContent).toContain("回复");
    expect(view.container.textContent).toContain("刚刚");
    expect(
      view.getByRole("button", { name: "跳转到回复：quoted text" }),
    ).toBeTruthy();

    act(() => {
      setLocale("en");
    });
    expect(view.container.textContent).toContain("Reply");
    expect(view.container.textContent).toContain("just now");
    expect(
      view.getByRole("button", { name: "Jump to Reply: quoted text" }),
    ).toBeTruthy();
  });
});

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
import { createElement as h } from "react";
import type { AgentProfile } from "../src/lib/agents/queries";

type PanelRailModule = typeof import("../src/components/panels/panel-rail");
type VoiceTriggerModule =
  typeof import("../src/components/voice/voice-call-trigger");
type I18nModule = typeof import("../src/lib/i18n");

let panelRailMod: PanelRailModule;
let voiceTriggerMod: VoiceTriggerModule;
let i18n: I18nModule;
let registeredHere = false;
const realFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function makeAgent(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    title: "测试助手",
    roleDescription: "",
    avatarSeed: id,
    visibility: "private",
    endpoint: null,
    builtIn: true,
    hasAuth: false,
    hasCallbackToken: false,
    hidden: false,
    pinned: false,
    systemOwned: false,
    canManage: true,
    canDelete: true,
    mine: true,
  };
}

function makeQueryClient(): QueryClient {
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

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [panelRailMod, voiceTriggerMod, i18n] = await Promise.all([
    import("../src/components/panels/panel-rail"),
    import("../src/components/voice/voice-call-trigger"),
    import("../src/lib/i18n"),
  ]);
});

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: 1440,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: 900,
  });
  window.matchMedia = ((query: string) => {
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    const matches = minMatch ? 1440 >= Number(minMatch[1]) : false;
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
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/api/activity?")) {
      return Response.json({ steps: [], nextCursor: null, retentionDays: 90 });
    }
    if (url.includes("/api/workers")) return Response.json({ workers: [] });
    if (url.includes("/api/workflows")) {
      return Response.json({ presets: [], mine: [], runs: [] });
    }
    if (url.includes("/api/confirmations")) {
      return Response.json({ requests: [], nextCursor: null });
    }
    if (url.includes("/api/tasks")) {
      return Response.json({
        counts: {},
        tasks: [],
        outbox: [],
        decisionCounts: { pending: 0 },
      });
    }
    if (url.includes("/api/live-panels")) return Response.json({ items: [] });
    if (url.includes("/api/agents")) return Response.json([]);
    if (url.includes("/api/me")) {
      return Response.json({
        user: {
          id: "u1",
          email: "u1@example.com",
          name: "Tester",
          role: "admin",
          onboarding: null,
        },
      });
    }
    if (url.includes("/api/settings/preferences")) {
      return Response.json({ preferences: { mainBotId: "bot-a" } });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  globalThis.fetch = realFetch;
  i18n?.resetLocaleForTests("zh-CN");
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("voice call trigger i18n", () => {
  test("renders English labels in en and Chinese labels in zh-CN", async () => {
    const client = makeQueryClient();
    client.setQueryData(["voice", "status"], {
      ready: true,
      asrReady: true,
      ttsReady: true,
      activeCalls: 0,
      maxCalls: 2,
    });
    i18n.setLocale("en");
    const view = render(
      h(
        QueryClientProvider,
        { client },
        h(voiceTriggerMod.VoiceCallTriggerButton, { onOpen: () => {} }),
      ),
    );
    const button = await view.findByTestId("voice-call-trigger");
    expect(button.textContent).toContain("Voice call");
    expect(button.getAttribute("aria-label")).toBe("Start a live voice call");
    expect(button.getAttribute("title")).toContain("two-way live voice call");

    act(() => {
      i18n.setLocale("zh-CN");
    });
    await waitFor(() => {
      expect(button.textContent).toContain("语音通话");
    });
    expect(button.getAttribute("aria-label")).toBe("发起实时语音通话");
    expect(button.getAttribute("title")).toContain("双向实时语音通话");
  });
});

describe("panel rail i18n", () => {
  async function renderRail() {
    const client = makeQueryClient();
    client.setQueryData(
      ["agents", "list", { hidden: false }],
      [makeAgent("bot-a", "小A")],
    );
    client.setQueryData(["live-panels", "bot-a"], []);
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => h(panelRailMod.PanelRail),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/?agent=bot-a"] }),
    });
    await router.load();
    return render(
      h(QueryClientProvider, { client }, h(RouterProvider, { router })),
    );
  }

  test("tabs, aria labels and add-panel menu translate with the locale", async () => {
    i18n.setLocale("en");
    const view = await renderRail();
    const activityTab = await view.findByTestId("rail-tab-activity");
    const panelsTab = view.getByTestId("rail-tab-panels");
    expect(activityTab.textContent).toContain("Activity");
    expect(panelsTab.textContent).toContain("Panels");
    expect(view.getByRole("radiogroup").getAttribute("aria-label")).toBe(
      "Right rail content",
    );
    expect(
      view.getByRole("button", { name: "Collapse workspace" }),
    ).toBeTruthy();

    fireEvent.click(panelsTab);
    const addButton = await view.findByTestId("rail-add-panel-btn");
    expect(addButton.getAttribute("aria-label")).toBe("New panel");
    fireEvent.click(addButton);
    expect(
      await view.findByText("Pick a template to fill the chat box"),
    ).toBeTruthy();
    expect(view.getByText("☀️ Morning brief board")).toBeTruthy();
    expect(view.getByText("✍️ Custom panel request…")).toBeTruthy();

    act(() => {
      i18n.setLocale("zh-CN");
    });
    await waitFor(() => {
      expect(activityTab.textContent).toContain("动态");
    });
    expect(panelsTab.textContent).toContain("面板");
    expect(view.getByRole("radiogroup").getAttribute("aria-label")).toBe(
      "右栏内容",
    );
    expect(view.getByRole("button", { name: "收起工作台" })).toBeTruthy();
    expect(view.getByText("选择模板，填入聊天框")).toBeTruthy();
    expect(view.getByText("☀️ 今日晨报看板")).toBeTruthy();
  });

  test("panel presets follow the active locale", () => {
    i18n.setLocale("en");
    const english = panelRailMod.panelPresetBatch(0, 3, i18n.t);
    expect(english[0]?.label).toBe("☀️ Morning brief board");
    expect(english[0]?.prompt).toContain("morning brief");
    i18n.setLocale("zh-CN");
    const chinese = panelRailMod.panelPresetBatch(0, 3, i18n.t);
    expect(chinese[0]?.label).toBe("☀️ 今日晨报看板");
    expect(chinese[0]?.prompt).toContain("今日晨报与待办概览");
  });
});

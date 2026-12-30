import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { useContext } from "react";
import { ModelPickerOpenRequestContext } from "@/components/agents/model-picker";
import { Composer } from "@/components/channels/composer";
import { COMPOSER_NARROW_KEY } from "@/components/channels/composer/composer-helpers";
import { splitUserQuote } from "@/components/channels/transcript/memory-pills";
import { ReplyQuote } from "@/components/chat/reply-quote";
import { WorkingCrewStrip } from "@/components/layout/working-crew-strip";
import {
  ActivityOutlet,
  ActivityOutletProvider,
} from "@/components/panels/activity-outlet";
import { ChatActivity } from "@/components/panels/chat-activity";
import { LivePanelList } from "@/components/panels/live-panels";
import {
  type LivePanel,
  livePanelKeys,
} from "@/components/panels/live-panels-query";
import { PanelRail } from "@/components/panels/panel-rail";
import {
  forgetRememberedPreviews,
  previewClient,
} from "@/components/rich-previews/link-preview-query";
import { MessageRichPreviews } from "@/components/rich-previews/rich-previews";
import { resetToastsForTest } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { publishBotActivity } from "@/lib/agents/bot-activity";
import { agentKeys } from "@/lib/agents/queries";
import { authKeys } from "@/lib/auth/keys";
import { channelListQueryOptions } from "@/lib/channels/queries";
import {
  clearComposerInputs,
  formatComposerQuotesForPrompt,
  tryOpenActiveModelPicker,
} from "@/lib/chat/quote-event";
import { resetUiMemory } from "@/lib/chat/ui-memory";
import { resolveCrossWindowNavigation } from "@/lib/desktop-window";
import {
  PANEL_RAIL_STORAGE_KEY,
  pinnedPanelFor,
  setPanelRailOpen,
  setPinnedPanel,
  setRailSection,
} from "@/lib/panels/rail-open";

const realFetch = globalThis.fetch;
const originalHref = window.location.href;
const activeClients: QueryClient[] = [];

function makeQueryClient() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: { retry: false },
    },
  });
  activeClients.push(qc);
  return qc;
}

beforeEach(() => {
  resetToastsForTest();
  resetUiMemory();
  clearComposerInputs();
  window.localStorage.removeItem(COMPOSER_NARROW_KEY);
  window.localStorage.removeItem(PANEL_RAIL_STORAGE_KEY);
});

afterEach(() => {
  cleanup();
  resetToastsForTest();
  globalThis.fetch = realFetch;
  window.history.replaceState(null, "", originalHref);
  window.localStorage.removeItem(COMPOSER_NARROW_KEY);
  window.localStorage.removeItem(PANEL_RAIL_STORAGE_KEY);
  for (const qc of activeClients.splice(0)) qc.clear();
  previewClient.clear();
  forgetRememberedPreviews();
  window.sessionStorage.clear();
  publishBotActivity("bot-island-d2", null);
  resetUiMemory();
  clearComposerInputs();
});

describe("resolveCrossWindowNavigation", () => {
  test("routes by window role and exempts auth paths", () => {
    // Workspace window
    expect(resolveCrossWindowNavigation(false, "/settings")).toBe("settings");
    expect(resolveCrossWindowNavigation(false, "/settings/devices")).toBe(
      "settings",
    );
    expect(resolveCrossWindowNavigation(false, "/admin/models")).toBe(
      "settings",
    );
    expect(resolveCrossWindowNavigation(false, "/")).toBeNull();
    expect(resolveCrossWindowNavigation(false, "/channel/ch-1")).toBeNull();
    expect(resolveCrossWindowNavigation(false, "/onboarding")).toBeNull();
    expect(resolveCrossWindowNavigation(false, "/sign")).toBeNull();
    expect(resolveCrossWindowNavigation(false, "/sign-in/req-1")).toBeNull();
    expect(resolveCrossWindowNavigation(false, "/login")).toBeNull();

    // Settings window
    expect(resolveCrossWindowNavigation(true, "/settings")).toBeNull();
    expect(resolveCrossWindowNavigation(true, "/settings/skills")).toBeNull();
    expect(resolveCrossWindowNavigation(true, "/admin/accounts")).toBeNull();
    expect(resolveCrossWindowNavigation(true, "/sign")).toBeNull();
    expect(resolveCrossWindowNavigation(true, "/login")).toBeNull();
    expect(resolveCrossWindowNavigation(true, "/sign-in/req-1")).toBe(
      "workspace",
    );
    expect(resolveCrossWindowNavigation(true, "/")).toBe("workspace");
    expect(resolveCrossWindowNavigation(true, "/channel/ch-1")).toBe(
      "workspace",
    );
    expect(resolveCrossWindowNavigation(true, "/tasks")).toBe("workspace");
    expect(resolveCrossWindowNavigation(true, "/onboarding")).toBe("workspace");
  });
});

describe("Narrow pill composer model-picker recovery", () => {
  test("exits narrow pill mode and delivers open request when tryOpenActiveModelPicker fires", async () => {
    window.localStorage.setItem(COMPOSER_NARROW_KEY, "1");
    window.history.replaceState(null, "", "/channel/ch-pill-1");
    globalThis.fetch = (async () =>
      Response.json({ items: [] })) as unknown as typeof fetch;

    const openRequests: number[] = [];
    function ProbeModelControl() {
      const req = useContext(ModelPickerOpenRequestContext);
      if (req.requestId > 0 && !openRequests.includes(req.requestId)) {
        openRequests.push(req.requestId);
      }
      return (
        <button
          data-open-request={req.requestId}
          data-testid="probe-model-pill"
          type="button"
        >
          模型
        </button>
      );
    }

    const qc = makeQueryClient();
    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <Composer
            channelId="ch-pill-1"
            compact
            conversation
            draftKey="ch-pill-1"
            modelControl={<ProbeModelControl />}
            onSubmit={async () => {}}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const form = view.container.querySelector<HTMLElement>(".glass-composer");
    expect(form?.dataset.shape).toBe("pill");
    expect(view.queryByTestId("probe-model-pill")).toBeNull();

    await act(async () => {
      tryOpenActiveModelPicker();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(form?.dataset.shape).toBe("card");
      expect(
        Number(view.getByTestId("probe-model-pill").dataset.openRequest),
      ).toBeGreaterThan(0);
    });
    expect(window.localStorage.getItem(COMPOSER_NARROW_KEY)).toBe("0");
    expect(openRequests.length).toBeGreaterThan(0);
  });
});

describe("ChatActivity invalid createdAt guard", () => {
  test("renders actions without throwing when createdAt is malformed", () => {
    const view = render(
      <ActivityOutletProvider>
        <ActivityOutlet botId="bot-a" channelId="ch-a" drawer={false} />
        <ChatActivity
          awaitingPerson={false}
          botId="bot-a"
          channelId="ch-a"
          live={false}
          onJump={() => {}}
          turns={[
            {
              key: "u-1",
              title: "查资料",
              live: false,
              stopped: false,
              answered: true,
              calls: [
                {
                  id: "call-1",
                  name: "web_search",
                  arguments: JSON.stringify({ query: "chisabot" }),
                  createdAt: "not-a-valid-date",
                  done: true,
                  failed: false,
                },
              ],
            },
          ]}
          waitingCalls={new Set()}
        />
      </ActivityOutletProvider>,
    );

    expect(view.container.querySelector(".rail-action")).toBeTruthy();
    expect(view.container.querySelector("time")).toBeNull();
  });
});

describe("Stale pinned server LivePanel cleanup", () => {
  function samplePanel(overrides?: Partial<LivePanel>): LivePanel {
    return {
      id: "panel-srv-1",
      botId: "bot-pin",
      title: "监控面板",
      status: "ready",
      spec: null,
      sources: [],
      instruction: "查看状态",
      refreshMinutes: null,
      dataSources: [],
      error: null,
      refreshedAt: null,
      nextRefreshAt: null,
      refreshing: false,
      canUndoEdit: false,
      createdAt: "2026-12-18T00:00:00.000Z",
      ...overrides,
    };
  }

  test("deleting a pinned server LivePanel clears pinnedPanelId", async () => {
    const qc = makeQueryClient();
    const panel = samplePanel();
    qc.setQueryData(livePanelKeys.list(panel.botId), [panel]);
    setPinnedPanel(panel.botId, panel.id);

    globalThis.fetch = (async () =>
      Response.json({ ok: true, items: [] })) as unknown as typeof fetch;

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <LivePanelList active botId={panel.botId} pinnedOnly />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const menuTrigger = await view.findByRole("button", {
      name: "「监控面板」的更多操作",
    });
    fireEvent.click(menuTrigger);
    const deleteItem = await view.findByRole("menuitem", { name: "删除面板" });
    await act(async () => {
      fireEvent.click(deleteItem);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(pinnedPanelFor(panel.botId)).toBeNull();
    });
  });

  test("PanelRail clears a stale pinned server panel ID when server list confirms it no longer exists", async () => {
    const qc = makeQueryClient();
    const botId = "bot-stale-pin";
    qc.setQueryData(authKeys.currentUser(), { id: "u1", name: "User" });
    qc.setQueryData(agentKeys.list(false), [
      { id: botId, name: "助手", builtIn: true },
    ]);
    setPanelRailOpen(true);
    setRailSection(botId, "activity");
    setPinnedPanel(botId, "deleted-server-panel");

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/api/live-panels")) {
        return Response.json({ items: [] });
      }
      return Response.json({ items: [], requests: [], preferences: {} });
    }) as unknown as typeof fetch;

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const route = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <PanelRail />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([route]),
      history: createMemoryHistory({ initialEntries: [`/?agent=${botId}`] }),
    });
    await router.load();

    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(pinnedPanelFor(botId)).toBeNull();
    });
  });

  test("BUG-D2: WorkingCrewStrip syncs data-island-active on .a-monolith while active and clears when idle", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(agentKeys.list(), [
      { id: "bot-island-d2", name: "助手", avatarSeed: "seed-d2" },
    ]);
    qc.setQueryData(channelListQueryOptions().queryKey, {
      pages: [{ channels: [], nextCursor: null }],
      pageParams: [undefined],
    });
    qc.setQueryData(["approvals", "list"], []);
    qc.setQueryData(["confirmations", "list"], []);
    qc.setQueryData(["workers", "owner"], []);
    globalThis.fetch = (async () =>
      Response.json({
        channels: [],
        nextCursor: null,
        items: [],
        requests: [],
        workers: [],
      })) as unknown as typeof fetch;

    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={qc}>
          <div className="a-monolith" data-has-workbench="true" data-testid="test-monolith">
            <WorkingCrewStrip mode="alert-only" />
            <section data-testid="workspace-setup-banner">
              {"设置你的显示名称和头像。"}
            </section>
          </div>
        </QueryClientProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const view = render(<RouterProvider router={router} />);
    const monolith = await view.findByTestId("test-monolith");
    expect(monolith.dataset.islandActive).toBeUndefined();

    act(() => {
      publishBotActivity("bot-island-d2", "working");
    });
    await waitFor(() => {
      expect(monolith.dataset.islandActive).toBe("true");
    });

    act(() => {
      publishBotActivity("bot-island-d2", null);
    });
    await waitFor(() => {
      expect(monolith.dataset.islandActive).toBeUndefined();
    });
  });

  test("折叠后重新展开实时面板，保留行式读数、来源和刷新频率", async () => {
    const qc = makeQueryClient();
    const panel = samplePanel({
      botId: "bot-registration",
      title: "报名情况",
      spec: JSON.stringify({
        root: "card",
        elements: {
          card: { type: "Card", props: { title: "报名情况" }, children: ["rows"] },
          rows: {
            type: "KeyValue",
            props: {
              items: [
                { label: "已报名", value: "42 人" },
                { label: "剩余座位", value: "8 个" },
              ],
            },
          },
        },
      }),
      sources: [{ name: "报名表", url: "" }],
      refreshMinutes: 30,
    });
    qc.setQueryData(livePanelKeys.list(panel.botId), [panel]);
    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <LivePanelList botId={panel.botId} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    const title = view.getByRole("button", { name: "报名情况" });
    expect(view.getAllByText("报名情况")).toHaveLength(1);
    expect(view.getByText("42 人")).toBeTruthy();
    fireEvent.click(title);
    expect(title.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(view.queryByText("42 人")).toBeNull());
    fireEvent.click(title);
    expect(title.getAttribute("aria-expanded")).toBe("true");
    expect(await view.findByText("8 个")).toBeTruthy();
    expect(view.getByText("报名表")).toBeTruthy();
    expect(view.getByText("每 30 分钟")).toBeTruthy();
  });

  test("BUG-D3: LivePanelList footer exposes full source attribution text and title tooltip", () => {
    const qc = makeQueryClient();
    const botId = "bot-live-foot";
    const panel = samplePanel({
      id: "panel-health-1",
      botId,
      title: "今日系统健康",
      spec: JSON.stringify({
        root: "c",
        elements: { c: { type: "Text", props: { text: "ok" } } },
      }),
      sources: [{ name: "本地健康探针", url: "" }],
      refreshMinutes: null,
      refreshedAt: new Date(Date.now() - 120_000).toISOString(),
      nextRefreshAt: null,
    });
    qc.setQueryData(livePanelKeys.list(botId), [panel]);

    const view = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <LivePanelList botId={botId} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const sources = view.getByTestId("live-panel-sources");
    const srcEl = sources.querySelector<HTMLElement>(".live-panel-src");
    expect(srcEl?.textContent).toBe("本地健康探针");
    expect(srcEl?.getAttribute("title")).toBe("本地健康探针");
  });

  test("R5: bare GitHub URL renders an immediately clickable link card while /api/link-preview is pending and upgrades on resolve", async () => {
    const deferred = Promise.withResolvers<Response>();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/link-preview")) return deferred.promise;
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const view = render(
      <MessageRichPreviews
        align="start"
        streaming={false}
        text={"项目地址：\nhttps://github.com/ChisaAlter/ChisaBot"}
      />,
    );

    const loadingLink = view.getByTestId("link-card");
    expect(loadingLink.tagName).toBe("A");
    expect(loadingLink.getAttribute("href")).toBe(
      "https://github.com/ChisaAlter/ChisaBot",
    );
    expect(loadingLink.hasAttribute("data-loading")).toBe(true);

    await act(async () => {
      deferred.resolve(
        Response.json({
          preview: {
            url: "https://github.com/ChisaAlter/ChisaBot",
            finalUrl: "https://github.com/ChisaAlter/ChisaBot",
            title: "ChisaAlter/ChisaBot",
            siteName: "GitHub",
            domain: "github.com",
            description: "Personal AI assistant",
            image: null,
            imageKind: "none",
            imagePending: false,
            favicon: null,
          },
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      const settledLink = view.getByTestId("link-card");
      expect(settledLink.hasAttribute("data-loading")).toBe(false);
      expect(settledLink.textContent).toContain("ChisaAlter/ChisaBot");
    });
  });

  test("T5: formatted composer quote reply parses via splitUserQuote into ReplyQuote pill (data-testid='reply-quote', not blockquote)", () => {
    const promptPrefix = formatComposerQuotesForPrompt([
      {
        text: "上一段回复的核心结论",
        source: "机器人回复",
        messageId: "msg-prev-1",
      },
    ]);
    const parsed = splitUserQuote(`${promptPrefix}请展开说明第二点`);
    expect(parsed.quote).toBe("上一段回复的核心结论");
    expect(parsed.body).toBe("请展开说明第二点");

    const view = render(
      <ReplyQuote
        excerpt={parsed.quote ?? ""}
        label="引用"
        targetMessageId="msg-prev-1"
      />,
    );
    const pill = view.getByTestId("reply-quote");
    expect(pill.className).toContain("reply-quote-pill");
    expect(pill.textContent).toContain("上一段回复的核心结论");
    expect(view.container.querySelector("blockquote")).toBeNull();
  });
});

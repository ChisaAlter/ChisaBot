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
import { resolveComposerPlaceholder } from "@/components/channels/composer/composer";
import { PortalPromptArea } from "@/components/channels/composer/portal-prompt-area";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { publishBotChat } from "@/lib/agents/bot-chat-context";
import { agentKeys } from "@/lib/agents/queries";
import { approvalInboxOptions } from "@/lib/approvals";
import { authKeys } from "@/lib/auth/keys";
import { channelKeys } from "@/lib/channels/queries";
import { recentConfirmationsQueryOptions } from "@/lib/confirmations";
import type { DesktopWindowBridge } from "@/lib/desktop-window";
import { NARROW_QUERY } from "@/lib/device";

// Loaded in beforeAll after GlobalRegistrator.register() so @base-ui/react detects browser DOM on import.
type UiModules = {
  GlassShell: typeof import("@/components/layout/glass-shell").GlassShell;
  SectionRail: typeof import("@/components/layout/section-rail").SectionRail;
  computeIslandPlacement: typeof import("@/components/layout/working-crew-strip").computeIslandPlacement;
  EXPANDED_MAX_WIDTH: typeof import("@/components/layout/working-crew-strip").EXPANDED_MAX_WIDTH;
  TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
};

let ui: UiModules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;
let realMatchMedia: typeof window.matchMedia | undefined;
let narrowViewport = false;
const narrowListeners = new Set<() => void>();

function setNarrowViewport(next: boolean) {
  narrowViewport = next;
  for (const listener of [...narrowListeners]) {
    listener();
  }
}

function createSeededClient() {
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
  client.setQueryData(authKeys.currentUser(), {
    id: "u-test",
    name: "测试用户",
    email: "test@example.com",
    image: null,
    role: "user" as const,
    onboarding: null,
  });
  client.setQueryData(agentKeys.list(), [
    {
      id: "bot-star",
      name: "星灵",
      title: "主对话助手",
      avatarSeed: "bot-star",
      hidden: false,
      pinned: false,
      canManage: true,
    },
  ]);
  client.setQueryData(channelKeys.list(), {
    pages: [
      {
        channels: [
          {
            id: "ch-1",
            name: "对话 1",
            agentIds: ["bot-star"],
            busy: false,
            unread: 0,
            updatedAt: "2026-12-08T00:00:00Z",
          },
        ],
        hasMore: false,
      },
    ],
    pageParams: [undefined],
  });
  client.setQueryData(approvalInboxOptions({ poll: false }).queryKey, {
    enabled: true,
    requests: [],
    questions: [],
    rules: [],
    teamRules: [],
  });
  client.setQueryData(
    recentConfirmationsQueryOptions({ poll: false }).queryKey,
    [],
  );
  client.setQueryData(["settings", "preferences", "u-test"], {
    brandAccent: "Chisa",
    brandRest: "Bot",
  });
  client.setQueryData(["workers", "owner"], []);
  return client;
}

function createMockBotChat() {
  return {
    agentId: "bot-star",
    fallbackName: "星灵",
    settingsOpen: false,
    computerOpen: false,
    needsYou: false,
    freshTopic: false,
    canSettings: true,
    canComputer: false,
    canNewTopic: true,
    canHistory: false,
    openHistory: () => {},
    toggleSettings: () => {},
    toggleComputer: () => {},
    newTopic: () => {},
  };
}

function createMockDesktopBridge(): DesktopWindowBridge {
  return {
    platform: "win32",
    minimize: () => {},
    toggleMaximize: () => {},
    close: () => {},
    isMaximized: async () => false,
    onMaximizedChange: () => () => {},
    toggleCompact: () => {},
    isCompact: async () => true,
    onCompactChange: () => () => {},
    onStateChange: () => () => {},
  };
}

async function renderWithRouter(node: ReactNode, initialPath = "/") {
  const client = createSeededClient();
  const { TooltipProvider } = ui;
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <TaskCenterProvider>
            <TooltipProvider delay={0}>
              <Outlet />
            </TooltipProvider>
          </TaskCenterProvider>
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{node}</>,
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => <>{node}</>,
  });
  const routeTree = rootRoute.addChildren([indexRoute, settingsRoute]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
  });
  await act(async () => {});
  if (!view) throw new Error("renderWithRouter failed to mount");
  return view;
}

describe("portrait-mode UI & narrow pill composer", () => {
  beforeAll(async () => {
    if (
      typeof window === "undefined" ||
      typeof globalThis.getComputedStyle !== "function"
    ) {
      GlobalRegistrator.register({ url: "http://localhost/" });
      registeredHere = true;
    }
    realMatchMedia = window.matchMedia?.bind(window);
    window.matchMedia = ((query: string) => {
      const isNarrow = query === NARROW_QUERY;
      return {
        get matches() {
          return isNarrow ? narrowViewport : false;
        },
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: (
          _type: string,
          listener: EventListenerOrEventListenerObject,
        ) => {
          if (isNarrow && typeof listener === "function") {
            narrowListeners.add(listener as () => void);
          }
        },
        removeEventListener: (
          _type: string,
          listener: EventListenerOrEventListenerObject,
        ) => {
          if (isNarrow && typeof listener === "function") {
            narrowListeners.delete(listener as () => void);
          }
        },
        dispatchEvent: () => false,
      } as MediaQueryList;
    }) as typeof window.matchMedia;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const [glassShellMod, sectionRailMod, islandMod, tooltipMod] =
      await Promise.all([
        import("@/components/layout/glass-shell"),
        import("@/components/layout/section-rail"),
        import("@/components/layout/working-crew-strip"),
        import("@/components/ui/tooltip"),
      ]);

    ui = {
      GlassShell: glassShellMod.GlassShell,
      SectionRail: sectionRailMod.SectionRail,
      computeIslandPlacement: islandMod.computeIslandPlacement,
      EXPANDED_MAX_WIDTH: islandMod.EXPANDED_MAX_WIDTH,
      TooltipProvider: tooltipMod.TooltipProvider,
    };
  });

  beforeEach(() => {
    setNarrowViewport(false);
    delete window.chisabotWindow;
    document.documentElement.removeAttribute("data-phone");
    document.documentElement.removeAttribute("data-desktop");
  });

  afterEach(async () => {
    cleanup();
    await act(async () => {});
    delete window.chisabotWindow;
    for (const client of activeClients.splice(0)) {
      client.clear();
    }
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (realMatchMedia) {
      window.matchMedia = realMatchMedia;
    }
    narrowListeners.clear();
    await act(async () => {});
    if (registeredHere) {
      await GlobalRegistrator.unregister();
      registeredHere = false;
    }
  });

  describe("Requirement 1: portrait/narrow pill composer placeholder & alignment", () => {
    test("resolveComposerPlaceholder returns concise streaming placeholder in portrait mode and full hint on wide desktop", () => {
      expect(
        resolveComposerPlaceholder({
          composing: false,
          isBusy: true,
          canQueue: true,
          disabled: false,
          compact: true,
          portrait: true,
        }),
      ).toBe("可直接输入插话…");

      expect(
        resolveComposerPlaceholder({
          composing: false,
          isBusy: true,
          canQueue: true,
          disabled: false,
          compact: true,
          portrait: false,
        }),
      ).toBe("正在回复，可直接输入插话…（Esc 停止）");

      expect(
        resolveComposerPlaceholder({
          composing: false,
          isBusy: false,
          canQueue: false,
          disabled: false,
          compact: true,
          portrait: true,
        }),
      ).toBe("输入消息…");

      expect(
        resolveComposerPlaceholder({
          composing: false,
          isBusy: false,
          canQueue: false,
          disabled: false,
          compact: false,
          portrait: false,
        }),
      ).toBe("有什么想让 BOT 帮你做的？用 @ 指定 BOT");

      expect(
        resolveComposerPlaceholder({
          composing: true,
          isBusy: true,
          canQueue: true,
          disabled: false,
          compact: true,
          portrait: true,
        }),
      ).toBe("");
    });

    test("PortalPromptArea renders horizontally bounded .prompt-area-placeholder when empty and hides it when text is entered", () => {
      const { container, rerender } = render(
        <PortalPromptArea
          onChange={() => {}}
          placeholder="可直接输入插话…"
          value={[]}
        />,
      );

      const placeholder = container.querySelector<HTMLElement>(
        ".prompt-area-placeholder",
      );
      expect(placeholder).not.toBeNull();
      expect(placeholder?.textContent).toBe("可直接输入插话…");
      expect(placeholder?.className).toContain("inset-x-0");
      expect(placeholder?.className).toContain("top-0");
      expect(placeholder?.parentElement?.className).toContain("min-w-0");

      rerender(
        <PortalPromptArea
          onChange={() => {}}
          placeholder="可直接输入插话…"
          value={[{ type: "text", text: "你好" }]}
        />,
      );
      expect(container.querySelector(".prompt-area-placeholder")).toBeNull();
    });
  });

  describe("Requirement 2: Dynamic Island placement math & portrait collision avoidance", () => {
    test("420px PC portrait compact window places pill inside safe middle slot without overlapping start/end controls", () => {
      const { computeIslandPlacement } = ui;
      const normal = computeIslandPlacement({
        monolithWidth: 420,
        stageLeft: 0,
        stageWidth: 420,
        expanded: false,
        portrait: true,
        startRight: 72,
        endLeft: 260,
        naturalCompactWidth: 110,
      });
      expect(normal.maxCompactWidth).toBe(172);
      expect(normal.targetWidth).toBe(110);
      expect(normal.centerX - normal.targetWidth / 2).toBeGreaterThanOrEqual(80);
      expect(normal.centerX + normal.targetWidth / 2).toBeLessThanOrEqual(252);

      // Extremely long bot name clamps to slot width so it never collides.
      const overflow = computeIslandPlacement({
        monolithWidth: 420,
        stageLeft: 0,
        stageWidth: 420,
        expanded: false,
        portrait: true,
        startRight: 72,
        endLeft: 260,
        naturalCompactWidth: 260,
      });
      expect(overflow.targetWidth).toBe(172);
      expect(overflow.centerX - overflow.targetWidth / 2).toBe(80);
      expect(overflow.centerX + overflow.targetWidth / 2).toBe(252);

      // Expanded card centers in full portrait viewport with 12px side margins.
      const expanded = computeIslandPlacement({
        monolithWidth: 420,
        stageLeft: 0,
        stageWidth: 420,
        expanded: true,
        portrait: true,
        startRight: 72,
        endLeft: 260,
        naturalCompactWidth: 110,
      });
      expect(expanded.centerX).toBe(210);
      expect(expanded.targetWidth).toBe(396);
      expect(expanded.maxCompactWidth).toBeNull();
    });

    test("375px phone and 600px portrait keep pill dead-center when clearance permits", () => {
      const { computeIslandPlacement } = ui;
      const phone = computeIslandPlacement({
        monolithWidth: 375,
        stageLeft: 0,
        stageWidth: 375,
        expanded: false,
        portrait: true,
        startRight: 72,
        endLeft: 335,
        naturalCompactWidth: 100,
      });
      expect(phone.centerX).toBe(187.5);
      expect(phone.targetWidth).toBe(100);

      const mediumPortrait = computeIslandPlacement({
        monolithWidth: 600,
        stageLeft: 0,
        stageWidth: 600,
        expanded: false,
        portrait: true,
        startRight: 72,
        endLeft: 440,
        naturalCompactWidth: 116,
      });
      expect(mediumPortrait.centerX).toBe(300);
      expect(mediumPortrait.targetWidth).toBe(116);
    });

    test("landscape desktop keeps Dynamic Island centered on .a-stage without compact clamping", () => {
      const { computeIslandPlacement, EXPANDED_MAX_WIDTH } = ui;
      const desktop = computeIslandPlacement({
        monolithWidth: 1280,
        stageLeft: 248,
        stageWidth: 1032,
        expanded: false,
        portrait: false,
        naturalCompactWidth: 180,
      });
      expect(desktop.centerX).toBe(248 + 1032 / 2);
      expect(desktop.targetWidth).toBe(180);
      expect(desktop.maxCompactWidth).toBeNull();

      const desktopExpanded = computeIslandPlacement({
        monolithWidth: 1280,
        stageLeft: 248,
        stageWidth: 1032,
        expanded: true,
        portrait: false,
        naturalCompactWidth: 180,
      });
      expect(desktopExpanded.targetWidth).toBe(EXPANDED_MAX_WIDTH);
      expect(desktopExpanded.centerX).toBe(248 + 1032 / 2);
    });
  });

  describe("Requirements 2, 3 & 4: portrait GlassShell integrates UI, keeps Dynamic Island, and hides ChisaBot brand", () => {
    test("portrait PC mode marks monolith/topbar as portrait, integrates controls, renders usable Dynamic Island, and hides BrandMark", async () => {
      const { GlassShell } = ui;
      setNarrowViewport(true);
      window.chisabotWindow = createMockDesktopBridge();
      const unpublish = publishBotChat(createMockBotChat());

      try {
        const view = await renderWithRouter(
          <GlassShell scope="app" sidebar={null}>
            <div data-testid="chat-body">{"hello"}</div>
          </GlassShell>,
        );

        await waitFor(() => {
          expect(view.getByTestId("workspace-monolith")).not.toBeNull();
          expect(view.getByTestId("working-crew-strip")).not.toBeNull();
        });

        const monolith = view.getByTestId("workspace-monolith");
        expect(monolith.dataset.portrait).toBe("true");

        const topbar = monolith.querySelector<HTMLElement>(".a-topbar");
        expect(topbar?.dataset.portrait).toBe("true");

        // Requirement 3: integrated portrait controls (menu + search on start; workbench + window controls on end)
        const controls = view.getByTestId("portrait-integrated-controls");
        const start = controls.querySelector(".glass-topbar-start");
        const end = controls.querySelector(".glass-topbar-end");
        expect(
          start?.querySelector('button[aria-label="打开机器人列表"]'),
        ).not.toBeNull();
        expect(
          start?.querySelector('button[aria-label="搜索会话"]'),
        ).not.toBeNull();
        expect(
          end?.querySelector('[data-testid="topbar-rail-toggle"]'),
        ).not.toBeNull();
        expect(end?.querySelector(".win-ctrls")).not.toBeNull();

        // Requirement 4: no ChisaBot avatar or product name in portrait mode
        expect(monolith.querySelector(".brand-mark-btn")).toBeNull();
        expect(monolith.querySelector(".brand-avatar")).toBeNull();
        expect(monolith.querySelector(".brand-mark")).toBeNull();
        expect(monolith.textContent).not.toContain("ChisaBot");

        // Requirement 2: Dynamic Island stays visible and interactive in portrait mode
        const island = view.getByTestId("working-crew-strip");
        const shell = view.getByTestId("living-island-shell");
        const stage = monolith.querySelector<HTMLElement>(".a-stage");
        expect(island.dataset.portrait).toBe("true");
        const compactBtn = view.getByTestId("working-crew-chip-bot-star");
        expect(compactBtn.textContent).toContain("星灵");

        // Verify live DOM layout sync clamps pill inside safe slot on 420px portrait PC window
        const mockRect = (left: number, width: number) =>
          ({
            left,
            right: left + width,
            top: 0,
            bottom: 48,
            width,
            height: 48,
            x: left,
            y: 0,
            toJSON: () => {},
          }) as DOMRect;
        monolith.getBoundingClientRect = () => mockRect(0, 420);
        if (stage) stage.getBoundingClientRect = () => mockRect(0, 420);
        if (start) {
          (start as HTMLElement).getBoundingClientRect = () => mockRect(10, 62);
        }
        if (end) {
          (end as HTMLElement).getBoundingClientRect = () => mockRect(260, 150);
        }
        Object.defineProperty(compactBtn, "scrollWidth", {
          configurable: true,
          value: 108,
        });

        await act(async () => {
          window.dispatchEvent(new Event("resize"));
        });

        const appliedLeft = Number.parseFloat(island.style.left);
        const appliedWidth = Number.parseFloat(shell.style.width);
        expect(appliedWidth).toBe(110);
        expect(appliedLeft - appliedWidth / 2).toBeGreaterThanOrEqual(80);
        expect(appliedLeft + appliedWidth / 2).toBeLessThanOrEqual(252);
        expect(island.style.getPropertyValue("--island-max-w")).toBe("172px");

        await act(async () => {
          fireEvent.click(compactBtn);
        });
        expect(island.dataset.expanded).toBe("true");
        expect(Number.parseFloat(island.style.left)).toBe(210);
        expect(Number.parseFloat(shell.style.width)).toBe(396);

        const collapseBtn = view.getByTestId("living-island-collapse");
        await act(async () => {
          fireEvent.click(collapseBtn);
        });
        expect(island.dataset.expanded).toBe("false");
      } finally {
        await act(async () => {
          unpublish();
        });
      }
    });

    test("landscape mode preserves BrandMark, normal monolith shell, and Dynamic Island", async () => {
      const { GlassShell } = ui;
      setNarrowViewport(false);
      const unpublish = publishBotChat(createMockBotChat());

      try {
        const view = await renderWithRouter(
          <GlassShell scope="app" sidebar={null}>
            <div>{"chat"}</div>
          </GlassShell>,
        );

        await waitFor(() => {
          expect(view.getByTestId("workspace-monolith")).not.toBeNull();
          expect(view.getByTestId("working-crew-strip")).not.toBeNull();
        });

        const monolith = view.getByTestId("workspace-monolith");
        expect(monolith.dataset.portrait).toBeUndefined();
        expect(
          monolith.querySelector(".a-top-brand-slot .brand-mark-btn"),
        ).not.toBeNull();
        expect(monolith.querySelector(".brand-avatar")).not.toBeNull();
        expect(monolith.querySelector(".brand-mark")?.textContent).toBe(
          "ChisaBot",
        );
        expect(
          view.getByTestId("working-crew-strip").dataset.portrait,
        ).toBeUndefined();
      } finally {
        await act(async () => {
          unpublish();
        });
      }
    });

    test("SectionRail in portrait mode hides BrandMark and keeps title row + RosterToggle in drawer body", async () => {
      const { GlassShell, SectionRail } = ui;
      setNarrowViewport(true);
      const view = await renderWithRouter(
        <GlassShell
          scope="settings"
          sidebar={
            <SectionRail
              ariaLabel="设置导航"
              collapsible="none"
              groups={[
                {
                  items: [
                    {
                      href: "/settings",
                      title: "通用",
                      icon: () => null,
                    },
                  ],
                },
              ]}
              title="偏好设置"
            />
          }
        >
          <div>{"settings"}</div>
        </GlassShell>,
        "/settings",
      );

      await waitFor(() => {
        expect(view.getByTestId("workspace-monolith")).not.toBeNull();
      });

      const nav = view.getByRole("navigation", { name: "设置导航" });
      expect(nav.dataset.surface).toBe("panel");
      expect(nav.querySelector(".side-brand-head")).toBeNull();
      expect(nav.querySelector(".brand-mark-btn")).toBeNull();
      expect(nav.querySelector(".brand-avatar")).toBeNull();
      expect(nav.querySelector(".brand-mark")).toBeNull();
      expect(nav.querySelector(".rail-title.rail-title-row")).not.toBeNull();
      expect(nav.textContent).toContain("偏好设置");
      expect(nav.querySelector('button[aria-label="收起设置分区"]')).not.toBeNull();
    });

    test("switching dynamically between landscape and portrait keeps Dynamic Island mounted and toggles brand visibility", async () => {
      const { GlassShell } = ui;
      setNarrowViewport(false);
      const unpublish = publishBotChat(createMockBotChat());

      try {
        const view = await renderWithRouter(
          <GlassShell scope="app" sidebar={null}>
            <div>{"chat"}</div>
          </GlassShell>,
        );

        await waitFor(() => {
          expect(view.getByTestId("working-crew-strip")).not.toBeNull();
        });
        const monolith = view.getByTestId("workspace-monolith");
        expect(monolith.dataset.portrait).toBeUndefined();
        expect(monolith.querySelector(".brand-mark-btn")).not.toBeNull();

        await act(async () => {
          setNarrowViewport(true);
        });
        expect(monolith.dataset.portrait).toBe("true");
        expect(monolith.querySelector(".brand-mark-btn")).toBeNull();
        expect(view.getByTestId("working-crew-strip").dataset.portrait).toBe(
          "true",
        );

        await act(async () => {
          setNarrowViewport(false);
        });
        expect(monolith.dataset.portrait).toBeUndefined();
        expect(monolith.querySelector(".brand-mark-btn")).not.toBeNull();
        expect(
          view.getByTestId("working-crew-strip").dataset.portrait,
        ).toBeUndefined();
      } finally {
        await act(async () => {
          unpublish();
        });
      }
    });
  });
});

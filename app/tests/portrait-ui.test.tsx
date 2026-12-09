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
import type { ReactNode } from "react";
import { PortalPromptArea } from "@/components/channels/composer/portal-prompt-area";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { agentKeys } from "@/lib/agents/queries";
import { approvalInboxOptions } from "@/lib/approvals";
import { authKeys } from "@/lib/auth/keys";
import { channelKeys } from "@/lib/channels/queries";
import { recentConfirmationsQueryOptions } from "@/lib/confirmations";
import { NARROW_QUERY } from "@/lib/device";

// Loaded in beforeAll after GlobalRegistrator.register() so @base-ui/react detects browser DOM on import.
type UiModules = {
  GlassShell: typeof import("@/components/layout/glass-shell").GlassShell;
  SectionRail: typeof import("@/components/layout/section-rail").SectionRail;
  TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
};

let ui: UiModules;
let resolveComposerPlaceholder: typeof import("@/components/channels/composer/composer").resolveComposerPlaceholder;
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

    const [composerMod, glassShellMod, sectionRailMod, tooltipMod] =
      await Promise.all([
        import("@/components/channels/composer/composer"),
        import("@/components/layout/glass-shell"),
        import("@/components/layout/section-rail"),
        import("@/components/ui/tooltip"),
      ]);

    resolveComposerPlaceholder = composerMod.resolveComposerPlaceholder;
    ui = {
      GlassShell: glassShellMod.GlassShell,
      SectionRail: sectionRailMod.SectionRail,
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

  describe("Requirement 4: SectionRail in portrait mode hides BrandMark and keeps title row + RosterToggle in drawer body", () => {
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
      expect(
        nav.querySelector('button[aria-label="收起设置分区"]'),
      ).not.toBeNull();
    });
  });
});

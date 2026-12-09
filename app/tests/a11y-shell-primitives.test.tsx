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
import { IconSettings } from "@tabler/icons-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  HeadContent,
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
import { RouteAnnouncer } from "@/components/layout/route-announcer";
import {
  MAIN_CONTENT_ID,
  SkipToMainLink,
} from "@/components/layout/skip-to-main-link";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { authKeys } from "@/lib/auth/keys";
import { APP_TITLE, formatPageTitle, pageHead } from "@/lib/page-title";

type UiModules = {
  GlassShell: typeof import("@/components/layout/glass-shell").GlassShell;
  PageShell: typeof import("@/components/layout/page-shell").PageShell;
  RosterToggle: typeof import("@/components/layout/roster-toggle").RosterToggle;
  SectionRail: typeof import("@/components/layout/section-rail").SectionRail;
  SidebarShell: typeof import("@/components/layout/sidebar-shell").SidebarShell;
  TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
  rosterIdForScope: typeof import("@/components/layout/glass-topbar").rosterIdForScope;
};

let ui: UiModules;
let registeredHere = false;
let realMatchMedia: typeof window.matchMedia | undefined;
let realInnerWidthDescriptor: PropertyDescriptor | undefined;
const activeClients: QueryClient[] = [];

function installDesktopViewport(width = 1280) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = ((query: string) => {
    let matches = false;
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (maxMatch) {
      matches = width <= Number(maxMatch[1]);
    } else if (minMatch) {
      matches = width >= Number(minMatch[1]);
    }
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
}

function createSeededClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), {
    id: "u1",
    name: "测试用户",
    email: "test@example.com",
    role: "admin",
    onboarding: null,
  });
  activeClients.push(client);
  return client;
}

function renderWithRouter(
  initialPath: string,
  renderChild: () => ReactNode,
  routes?: {
    homeHead?: () => { meta: Array<{ title: string }> };
    settingsHead?: () => { meta: Array<{ title: string }> };
  },
) {
  const client = createSeededClient();
  const rootRoute = createRootRoute({
    head: () => pageHead(),
    component: () => (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <ui.TooltipProvider>
            <TaskCenterProvider>
              <HeadContent />
              <RouteAnnouncer />
              <Outlet />
            </TaskCenterProvider>
          </ui.TooltipProvider>
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    head: routes?.homeHead ?? (() => pageHead("对话")),
    component: () => <>{renderChild()}</>,
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    head: routes?.settingsHead ?? (() => pageHead("通用设置")),
    component: () => <>{renderChild()}</>,
  });
  const routeTree = rootRoute.addChildren([homeRoute, settingsRoute]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  const utils = render(<RouterProvider router={router} />);
  return { ...utils, router };
}

beforeAll(async () => {
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredHere = true;
  }
  realMatchMedia = window.matchMedia?.bind(window);
  realInnerWidthDescriptor = Object.getOwnPropertyDescriptor(
    window,
    "innerWidth",
  );
  installDesktopViewport();
  const [
    glassShellMod,
    pageShellMod,
    rosterToggleMod,
    sectionRailMod,
    sidebarShellMod,
    tooltipMod,
    topBarMod,
  ] = await Promise.all([
    import("@/components/layout/glass-shell"),
    import("@/components/layout/page-shell"),
    import("@/components/layout/roster-toggle"),
    import("@/components/layout/section-rail"),
    import("@/components/layout/sidebar-shell"),
    import("@/components/ui/tooltip"),
    import("@/components/layout/glass-topbar"),
  ]);
  ui = {
    GlassShell: glassShellMod.GlassShell,
    PageShell: pageShellMod.PageShell,
    RosterToggle: rosterToggleMod.RosterToggle,
    SectionRail: sectionRailMod.SectionRail,
    SidebarShell: sidebarShellMod.SidebarShell,
    TooltipProvider: tooltipMod.TooltipProvider,
    rosterIdForScope: topBarMod.rosterIdForScope,
  };
});

beforeEach(() => {
  installDesktopViewport();
  document.documentElement.removeAttribute("data-phone");
  document.documentElement.removeAttribute("data-desktop");
});

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

afterAll(() => {
  if (realMatchMedia) {
    window.matchMedia = realMatchMedia;
  }
  if (realInnerWidthDescriptor) {
    Object.defineProperty(window, "innerWidth", realInnerWidthDescriptor);
  }
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

describe("page-title helpers", () => {
  test("formats route titles as '<Page Name> · ChisaBot' and falls back to ChisaBot", () => {
    expect(formatPageTitle("通用设置")).toBe("通用设置 · ChisaBot");
    expect(formatPageTitle("  机器人  ")).toBe("机器人 · ChisaBot");
    expect(formatPageTitle("")).toBe(APP_TITLE);
    expect(formatPageTitle(undefined)).toBe(APP_TITLE);
    expect(pageHead("管理后台")).toEqual({
      meta: [{ title: "管理后台 · ChisaBot" }],
    });
  });
});

describe("RouteAnnouncer & declarative head() titles", () => {
  test("updates document.title on load and announces title changes on client navigation", async () => {
    const { getByTestId, router } = renderWithRouter("/", () => (
      <main id={MAIN_CONTENT_ID} tabIndex={-1}>
        <h1>内容</h1>
      </main>
    ));

    await waitFor(() => {
      expect(document.title).toBe("对话 · ChisaBot");
    });

    const announcer = getByTestId("route-announcer");
    expect(announcer.getAttribute("aria-live")).toBe("polite");
    expect(announcer.textContent).toBe("");

    await act(async () => {
      await router.navigate({ to: "/settings" });
    });

    await waitFor(() => {
      expect(document.title).toBe("通用设置 · ChisaBot");
      expect(announcer.textContent).toBe("通用设置 · ChisaBot");
    });
  });
});

describe("SkipToMainLink & GlassShell landmark", () => {
  test("renders SkipToMainLink as first focusable element inside MonolithFrame and focuses main on click", async () => {
    const { getByTestId } = renderWithRouter("/", () => (
      <ui.GlassShell scope="app" sidebar={<aside>侧栏</aside>}>
        <h1>对话</h1>
      </ui.GlassShell>
    ));

    await waitFor(() => {
      expect(getByTestId("workspace-monolith")).toBeTruthy();
    });

    const monolith = getByTestId("workspace-monolith");
    const skipLink = getByTestId("skip-to-main-link");
    expect(skipLink.textContent).toBe("跳至主内容");
    expect(skipLink.getAttribute("href")).toBe(`#${MAIN_CONTENT_ID}`);
    expect(skipLink.className).toContain("sr-only");
    expect(skipLink.className).toContain("focus:not-sr-only");

    // Must be the very first focusable element inside the workspace monolith.
    const firstFocusable = monolith.querySelector(
      'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    expect(firstFocusable).toBe(skipLink);

    const main = monolith.querySelector("main");
    expect(main).toBeTruthy();
    expect(main?.id).toBe(MAIN_CONTENT_ID);
    expect(main?.getAttribute("tabindex")).toBe("-1");

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(main);
  });

  test("standalone SkipToMainLink moves focus to custom targetId", () => {
    const { getByTestId } = render(
      <div>
        <SkipToMainLink targetId="custom-main" />
        <main id="custom-main" tabIndex={-1}>
          主区
        </main>
      </div>,
    );
    const link = getByTestId("skip-to-main-link");
    const main = document.getElementById("custom-main");
    expect(main).toBeTruthy();
    fireEvent.click(link);
    expect(document.activeElement).toBe(main);
  });
});

describe("PageShell asMain prop", () => {
  test("renders <main id='main-content' tabIndex={-1}> when asMain is true and <div> by default", async () => {
    const first = renderWithRouter("/settings", () => (
      <ui.PageShell asMain title="登录授权">
        <p>表单</p>
      </ui.PageShell>
    ));
    await waitFor(() => {
      const shell = first.container.querySelector('[data-slot="page-shell"]');
      expect(shell?.tagName).toBe("MAIN");
      expect(shell?.id).toBe(MAIN_CONTENT_ID);
      expect(shell?.getAttribute("tabindex")).toBe("-1");
    });
    first.unmount();

    const second = renderWithRouter("/settings", () => (
      <ui.PageShell title="通用设置">
        <p>设置项</p>
      </ui.PageShell>
    ));
    await waitFor(() => {
      const shell = second.container.querySelector('[data-slot="page-shell"]');
      expect(shell?.tagName).toBe("DIV");
    });
  });
});

describe("rosterIdForScope & duplicate-ID prevention", () => {
  test("returns unique roster IDs per shell scope", () => {
    expect(ui.rosterIdForScope("app")).toBe("chisabot-roster-app");
    expect(ui.rosterIdForScope("settings")).toBe("chisabot-roster-settings");
    expect(ui.rosterIdForScope("admin")).toBe("chisabot-roster-admin");
  });

  test("parked app roster alongside settings SectionRail has zero duplicate IDs and valid aria-controls", async () => {
    const { container } = renderWithRouter("/settings", () => (
      <ui.SidebarShell width="248px">
        {/* Simulated parked LeftRail keeping its app-scoped roster ID */}
        <div hidden id={ui.rosterIdForScope("app")} />
        <ui.SectionRail
          ariaLabel="设置分区"
          groups={[
            {
              items: [
                {
                  title: "通用",
                  icon: IconSettings,
                  linkOptions: { to: "/settings" },
                },
              ],
            },
          ]}
          title="偏好设置"
        />
        <ui.RosterToggle scope="settings" />
      </ui.SidebarShell>
    ));

    await waitFor(() => {
      expect(
        container.querySelector(`#${ui.rosterIdForScope("settings")}`),
      ).toBeTruthy();
    });

    const ids = Array.from(container.querySelectorAll("[id]")).map(
      (el) => el.id,
    );
    const duplicates = ids.filter((id, idx) => ids.indexOf(id) !== idx);
    expect(duplicates).toEqual([]);

    const toggle = container.querySelector(
      `button[aria-controls="${ui.rosterIdForScope("settings")}"]`,
    );
    expect(toggle).toBeTruthy();
  });
});

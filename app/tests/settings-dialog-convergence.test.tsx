import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type AnyRoute,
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
import type * as React from "react";

type Mods = {
  SettingsSidebar: typeof import("@/components/settings/settings-sidebar").SettingsSidebar;
  SidebarProvider: typeof import("@/components/ui/sidebar").SidebarProvider;
  useSidebar: typeof import("@/components/ui/sidebar").useSidebar;
  TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
  ConfirmHost: typeof import("@/components/ui/confirm").ConfirmHost;
  resetLiveAnnouncerForTest: typeof import("@/components/ui/live-announcer").resetLiveAnnouncerForTest;
  SkillsRoute: typeof import("@/routes/_authed/settings/skills").Route;
  VaultSection: typeof import("@/components/settings/vault-section").VaultSection;
  authKeys: typeof import("@/lib/auth/keys").authKeys;
  deploymentKeys: typeof import("@/lib/deployment/queries").deploymentKeys;
  NARROW_QUERY: typeof import("@/lib/device").NARROW_QUERY;
};

let mods: Mods;
const originalFetch = globalThis.fetch;
const realMatchMedia = window.matchMedia?.bind(window);
let narrowViewport = false;
const narrowListeners = new Set<() => void>();
const activeClients: QueryClient[] = [];

function setNarrowViewport(next: boolean) {
  narrowViewport = next;
  for (const listener of [...narrowListeners]) listener();
}

function makeClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  client.setQueryData(mods.authKeys.currentUser(), {
    id: "s3-admin",
    name: "管理员",
    email: "admin@example.test",
    image: null,
    role: "admin",
    permissions: [],
    onboarding: { step: 0, completedAt: "2026-01-01T00:00:00.000Z" },
  });
  client.setQueryData(mods.deploymentKeys.capabilities(), {
    deploymentMode: "server",
    generativeUi: true,
    extras: [],
    accountsUi: true,
  });
  activeClients.push(client);
  return client;
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function renderAuthed(
  client: QueryClient,
  initialEntry: string,
  buildChildren: (authed: AnyRoute) => AnyRoute[],
) {
  const { TooltipProvider, ConfirmHost } = mods;
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <TooltipProvider delay={0}>
          <Outlet />
          <ConfirmHost />
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const authedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "/_authed",
    component: () => <Outlet />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      authedRoute.addChildren(buildChildren(authedRoute)),
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  const view = render(<RouterProvider router={router} />);
  return { view, router };
}

function DrawerOpener() {
  const { toggleSidebar } = mods.useSidebar();
  return (
    <button data-testid="s3-open-drawer" onClick={toggleSidebar} type="button">
      {"打开抽屉"}
    </button>
  );
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
  }
  window.matchMedia = ((query: string) => {
    const isNarrow =
      query === mods?.NARROW_QUERY || query === "(max-width: 767px)";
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

  const [
    sidebarMod,
    uiSidebarMod,
    tooltipMod,
    confirmMod,
    liveMod,
    skillsMod,
    vaultMod,
    authKeyMod,
    deployMod,
    deviceMod,
  ] = await Promise.all([
    import("@/components/settings/settings-sidebar"),
    import("@/components/ui/sidebar"),
    import("@/components/ui/tooltip"),
    import("@/components/ui/confirm"),
    import("@/components/ui/live-announcer"),
    import("@/routes/_authed/settings/skills"),
    import("@/components/settings/vault-section"),
    import("@/lib/auth/keys"),
    import("@/lib/deployment/queries"),
    import("@/lib/device"),
  ]);
  mods = {
    SettingsSidebar: sidebarMod.SettingsSidebar,
    SidebarProvider: uiSidebarMod.SidebarProvider,
    useSidebar: uiSidebarMod.useSidebar,
    TooltipProvider: tooltipMod.TooltipProvider,
    ConfirmHost: confirmMod.ConfirmHost,
    resetLiveAnnouncerForTest: liveMod.resetLiveAnnouncerForTest,
    SkillsRoute: skillsMod.Route,
    VaultSection: vaultMod.VaultSection,
    authKeys: authKeyMod.authKeys,
    deploymentKeys: deployMod.deploymentKeys,
    NARROW_QUERY: deviceMod.NARROW_QUERY,
  };
}, 30_000);

afterEach(async () => {
  cleanup();
  mods.resetLiveAnnouncerForTest();
  globalThis.fetch = originalFetch;
  narrowListeners.clear();
  setNarrowViewport(false);
  await act(async () => {});
  for (const client of activeClients.splice(0)) client.clear();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (realMatchMedia) window.matchMedia = realMatchMedia;
  await act(async () => {});
});

describe("S3 设置导航扁平化与窄窗抽屉宽度收口", () => {
  test("桌面设置左栏为 0 层折叠直列，全部设置分区入口直接可达且高亮当前项", async () => {
    setNarrowViewport(false);
    globalThis.fetch = (async () => jsonResponse({})) as unknown as typeof fetch;
    const client = makeClient();
    const { view } = renderAuthed(client, "/settings/skills", (authed) => [
      createRoute({
        getParentRoute: () => authed,
        path: "/settings/$section",
        component: () => (
          <mods.SidebarProvider>
            <mods.SettingsSidebar />
          </mods.SidebarProvider>
        ),
      }),
    ]);

    const nav = await view.findByRole("navigation", { name: "设置分区" });
    expect(nav.querySelectorAll(".rail-sec-toggle").length).toBe(0);
    expect(nav.querySelectorAll("button[aria-expanded]").length).toBe(0);

    const links = [...nav.querySelectorAll("a.nav-row")];
    expect(links.length).toBeGreaterThanOrEqual(30);
    for (const link of links) {
      expect(link.getAttribute("href")?.length).toBeGreaterThan(1);
      expect(link.closest("[inert]")).toBeNull();
      const title = link.querySelector(".nav-row-t");
      expect(title?.textContent?.trim().length).toBeGreaterThan(0);
    }
    const current = links.find(
      (l) => l.getAttribute("href") === "/settings/skills",
    );
    expect(current?.getAttribute("aria-current")).toBe("page");
    expect(current?.className).toContain("is-on");
  });

  test("窄窗设置抽屉宽度 --sidebar-width 为 min(85vw, 320px)，点击分区后自动收起抽屉并导航", async () => {
    setNarrowViewport(true);
    globalThis.fetch = (async () => jsonResponse({})) as unknown as typeof fetch;
    const client = makeClient();
    const { view } = renderAuthed(client, "/settings", (authed) => [
      createRoute({
        getParentRoute: () => authed,
        path: "/settings",
        component: () => (
          <mods.SidebarProvider>
            <DrawerOpener />
            <mods.SettingsSidebar />
          </mods.SidebarProvider>
        ),
      }),
      createRoute({
        getParentRoute: () => authed,
        path: "/settings/$section",
        component: () => <div>{"分区已打开"}</div>,
      }),
    ]);

    fireEvent.click(await view.findByTestId("s3-open-drawer"));
    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="sidebar"][data-mobile="true"]'),
      ).not.toBeNull();
    });
    const drawer = document.querySelector(
      '[data-slot="sidebar"][data-mobile="true"]',
    ) as HTMLElement;
    expect(drawer.style.getPropertyValue("--sidebar-width")).toBe(
      "min(85vw, 320px)",
    );
    expect(drawer.className).toContain("settings-section-rail");
    expect(drawer.querySelectorAll(".rail-sec-toggle").length).toBe(0);
    for (const label of ["常规", "外观", "记忆", "技能", "权限与审批"]) {
      expect(
        view.getAllByText(label, { selector: ".nav-row-t" }).length,
      ).toBeGreaterThan(0);
    }

    const target = drawer.querySelector(
      'a.nav-row[href="/settings/approvals"]',
    ) as HTMLAnchorElement;
    expect(target).not.toBeNull();
    fireEvent.click(target);
    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="sidebar"][data-mobile="true"]'),
      ).toBeNull();
      expect(view.getByText("分区已打开")).toBeTruthy();
    });
  });
});

describe("S3 新建技能弹窗与密钥弹窗表单断点/标签收口", () => {
  test("SkillDialog 单一 Tailwind 断点 grid-cols-1 sm:grid-cols-2 + min-w-0，标签不换行且长提示移入 FieldDescription", async () => {
    setNarrowViewport(false);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/chisa-skills") && !url.includes("/revisions")) {
        return jsonResponse({ skills: [], items: [], hub: [] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const client = makeClient();
    const SkillsComp = mods.SkillsRoute.options
      .component as () => React.JSX.Element;
    const { view } = renderAuthed(client, "/settings/skills", (authed) => [
      createRoute({
        getParentRoute: () => authed,
        path: "/settings/skills",
        component: SkillsComp,
      }),
    ]);

    fireEvent.click(await view.findByTestId("skill-new-btn"));
    const titleInput = (await view.findByLabelText(/标题/)) as HTMLInputElement;
    const slugInput = view.getByLabelText(/名字/) as HTMLInputElement;

    const firstGrid = titleInput.closest(".grid");
    const secondGrid = (
      view.getByLabelText(/依赖工具/) as HTMLInputElement
    ).closest(".grid");
    for (const grid of [firstGrid, secondGrid]) {
      expect(grid?.className).toContain("grid-cols-1");
      expect(grid?.className).toContain("sm:grid-cols-2");
      expect(grid?.className).toContain("min-w-0");
    }

    const titleLabel = document.querySelector('label[for="skill-title"]');
    const slugLabel = document.querySelector('label[for="skill-slug"]');
    expect(titleLabel?.className).toContain("whitespace-nowrap");
    expect(slugLabel?.className).toContain("whitespace-nowrap");
    expect(titleLabel?.querySelector("[data-label-text]")?.textContent).toBe(
      "标题",
    );
    expect(slugLabel?.querySelector("[data-label-text]")?.textContent).toBe(
      "名字",
    );
    expect(slugLabel?.textContent).not.toContain("小写字母、数字、连字符");
    const slugField = slugInput.closest('[data-slot="field"]');
    expect(
      slugField?.querySelector('[data-slot="field-description"]')?.textContent,
    ).toContain("小写字母、数字、连字符");

    fireEvent.change(titleInput, { target: { value: "写周报" } });
    expect((slugInput as HTMLInputElement).value.length).toBeGreaterThan(3);
    fireEvent.change(slugInput, { target: { value: "-bad-" } });
    await waitFor(() => {
      expect(
        slugField?.querySelector('[data-slot="field-description"]')
          ?.textContent,
      ).toContain("首尾不能是连字符");
    });
    fireEvent.change(slugInput, { target: { value: "my-weekly" } });
    await waitFor(() => {
      expect(
        slugField?.querySelector('[data-slot="field-description"]')
          ?.textContent,
      ).not.toContain("首尾不能是连字符");
    });
  });

  test("Vault SecretDialog 「名称」「引用名」两字标签 nowrap 且输入框可通过标签访问", async () => {
    setNarrowViewport(false);
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/vault") && method === "GET") {
        return jsonResponse({ secrets: [] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const client = makeClient();
    const { view } = renderAuthed(client, "/settings/vault", (authed) => [
      createRoute({
        getParentRoute: () => authed,
        path: "/settings/vault",
        component: () => <mods.VaultSection />,
      }),
    ]);

    const addButtons = await view.findAllByRole("button", { name: "添加密钥" });
    fireEvent.click(addButtons[0]);
    const labelInput = (await view.findByLabelText(/名称/)) as HTMLInputElement;
    const nameInput = view.getByLabelText(/引用名/) as HTMLInputElement;

    const labelLabel = document.querySelector('label[for="vault-label"]');
    const nameLabel = document.querySelector('label[for="vault-name"]');
    expect(labelLabel?.className).toContain("whitespace-nowrap");
    expect(nameLabel?.className).toContain("whitespace-nowrap");
    expect(labelLabel?.querySelector("[data-label-text]")?.textContent).toBe(
      "名称",
    );
    expect(nameLabel?.querySelector("[data-label-text]")?.textContent).toBe(
      "引用名",
    );
    expect(nameLabel?.textContent).not.toContain("小写字母");

    fireEvent.change(labelInput, { target: { value: "OpenAI 生产密钥" } });
    fireEvent.change(nameInput, { target: { value: "OpenAI Key" } });
    expect(labelInput.value).toBe("OpenAI 生产密钥");
    expect(nameInput.value).toBe("openai_key");
  });
});

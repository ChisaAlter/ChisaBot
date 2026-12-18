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
import { authKeys } from "@/lib/auth/keys";
import { githubKeys } from "@/lib/github";
import { pluginKeys } from "@/lib/plugins/queries";
import { navGroups, type SettingsViewer } from "@/lib/settings/registry";
import { searchSettings } from "@/lib/settings/search";

const STANDARD_VIEWER: SettingsViewer = {
  admin: false,
  extras: [],
  accountsUi: true,
};

const ADMIN_VIEWER: SettingsViewer = {
  admin: true,
  extras: [],
  accountsUi: true,
};

type LoadedModules = {
  AppearancePreferences: typeof import("@/components/settings/appearance-preferences").AppearancePreferences;
  AdminRoute: typeof import("@/routes/_authed/admin/route").Route;
  ConnectedAccountsRoute: typeof import("@/routes/_authed/settings/connected-accounts/index").Route;
  ThemeProvider: typeof import("@/components/theme-provider").ThemeProvider;
  Toaster: typeof import("@/components/ui/toast").Toaster;
  resetToastsForTest: typeof import("@/components/ui/toast").resetToastsForTest;
  normalizeNotificationsTab: typeof import("@/routes/_authed/settings/notifications").normalizeNotificationsTab;
  notificationsTabFromHash: typeof import("@/routes/_authed/settings/notifications").notificationsTabFromHash;
};

let mods: LoadedModules;
let registeredHere = false;
const realFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const [
    appearanceMod,
    adminRouteMod,
    connectedAccountsMod,
    themeMod,
    toastMod,
    notificationsMod,
  ] = await Promise.all([
    import("@/components/settings/appearance-preferences"),
    import("@/routes/_authed/admin/route"),
    import("@/routes/_authed/settings/connected-accounts/index"),
    import("@/components/theme-provider"),
    import("@/components/ui/toast"),
    import("@/routes/_authed/settings/notifications"),
  ]);
  mods = {
    AppearancePreferences: appearanceMod.AppearancePreferences,
    AdminRoute: adminRouteMod.Route,
    ConnectedAccountsRoute: connectedAccountsMod.Route,
    ThemeProvider: themeMod.ThemeProvider,
    Toaster: toastMod.Toaster,
    resetToastsForTest: toastMod.resetToastsForTest,
    normalizeNotificationsTab: notificationsMod.normalizeNotificationsTab,
    notificationsTabFromHash: notificationsMod.notificationsTabFromHash,
  };
});

afterEach(async () => {
  cleanup();
  mods?.resetToastsForTest();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  await act(async () => {});
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("SETTINGS_PAGES and searchSettings consolidation", () => {
  test("indexes /settings/notifications right after connected-accounts in connections group", () => {
    const groups = navGroups(STANDARD_VIEWER);
    const connections = groups.find((g) => g.group.id === "connections");
    expect(connections).toBeDefined();
    const ids = connections?.pages.map((p) => p.id) ?? [];
    const accountsIdx = ids.indexOf("connected-accounts");
    const notificationsIdx = ids.indexOf("notifications");
    expect(accountsIdx).toBeGreaterThanOrEqual(0);
    expect(notificationsIdx).toBe(accountsIdx + 1);
  });

  test("returns valid hits for optics tuning, security audit, notifications, and webhooks", () => {
    const opticsHits = searchSettings("光学微调", STANDARD_VIEWER);
    expect(
      opticsHits.some(
        (hit) => hit.id === "general.optics" && hit.page.to === "/settings",
      ),
    ).toBe(true);

    const auditHits = searchSettings("安全自检", STANDARD_VIEWER);
    expect(
      auditHits.some(
        (hit) =>
          hit.id === "devices.security-audit" &&
          hit.page.to === "/settings/devices",
      ),
    ).toBe(true);

    const notifyHits = searchSettings("通知", STANDARD_VIEWER);
    expect(
      notifyHits.some((hit) => hit.page.to === "/settings/notifications"),
    ).toBe(true);

    const webhookHits = searchSettings("webhook", STANDARD_VIEWER);
    expect(
      webhookHits.some(
        (hit) =>
          hit.id === "notifications.webhooks" &&
          hit.page.to === "/settings/notifications",
      ),
    ).toBe(true);
    expect(
      webhookHits.some((hit) => hit.page.to === "/settings/schedules"),
    ).toBe(false);
  });

  test("returns /admin/skills hits for admins only", () => {
    const adminHits = searchSettings("共享技能", ADMIN_VIEWER);
    expect(adminHits.some((hit) => hit.page.to === "/admin/skills")).toBe(true);

    const userHits = searchSettings("共享技能", STANDARD_VIEWER);
    expect(userHits.some((hit) => hit.page.to === "/admin/skills")).toBe(false);
  });
});

describe("notifications hub tab helpers", () => {
  test("handles encoded links and falls back on incomplete or unknown anchors", async () => {
    const { resolveTabTarget } = await import("@/lib/settings/tab-hash");
    const { generalSectionForHash } = await import("@/lib/settings/registry");
    expect(mods.notificationsTabFromHash("#find%3Dnotifications%2Ewebhooks")).toBe("webhooks");
    expect(mods.notificationsTabFromHash("#find=notifications.%E0%")).toBeNull();
    expect(generalSectionForHash("#find%3Dgeneral%2Etheme").id).toBe("appearance");
    expect(generalSectionForHash("#%E0%").id).toBe("general");
    expect(resolveTabTarget("#find=general.constructor", {})).toBeNull();
  });

  test("maps legacy and new section anchors to matching tabs", () => {
    expect(mods.normalizeNotificationsTab("channels")).toBe("channels");
    expect(mods.normalizeNotificationsTab("webhooks")).toBe("webhooks");
    expect(mods.normalizeNotificationsTab("unknown")).toBe("preferences");

    expect(
      mods.notificationsTabFromHash("#find=notifications.preferences"),
    ).toBe("preferences");
    expect(mods.notificationsTabFromHash("#find=general.notifications")).toBe(
      "preferences",
    );
    expect(
      mods.notificationsTabFromHash("#find=notifications.push-devices"),
    ).toBe("channels");
    expect(
      mods.notificationsTabFromHash("#find=notifications.push-webhooks"),
    ).toBe("channels");
    expect(
      mods.notificationsTabFromHash("#find=connected-accounts.notify-webhook"),
    ).toBe("channels");
    expect(mods.notificationsTabFromHash("#find=notifications.webhooks")).toBe(
      "webhooks",
    );
    expect(mods.notificationsTabFromHash("#find=schedules.webhooks")).toBe(
      "webhooks",
    );
  });
});

describe("AppearancePreferences optics disclosure", () => {
  test("keeps optics tuning collapsed by default and provides a standard reset button when expanded", async () => {
    const { getByTestId, queryByTestId } = render(
      <mods.ThemeProvider>
        <mods.AppearancePreferences />
        <mods.Toaster />
      </mods.ThemeProvider>,
    );

    const toggle = getByTestId("optics-tuning-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryByTestId("optics-tuning-card")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(getByTestId("optics-tuning-card")).toBeTruthy();

    const resetBtn = getByTestId("optics-reset-btn");
    expect(resetBtn.tagName).toBe("BUTTON");
    fireEvent.click(resetBtn);

    await waitFor(() => {
      expect(document.body.textContent).toContain("已恢复默认流畅光学参数");
    });
  });
});

describe("admin route redirect toast", () => {
  test("emits an access notice toast before redirecting non-admin users", async () => {
    const queryClient = new QueryClient();
    activeClients.push(queryClient);
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "u-1",
      email: "user@example.com",
      name: "Standard User",
      role: "user",
    });

    const { container } = render(<mods.Toaster />);
    const beforeLoad = mods.AdminRoute.options.beforeLoad;
    expect(beforeLoad).toBeDefined();

    let thrown: unknown = null;
    try {
      await beforeLoad?.({
        context: { queryClient },
      } as never);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeTruthy();
    await waitFor(() => {
      expect(container.textContent).toContain("需要管理员权限才能访问该页面");
    });
  });

  test("allows admin users through without toast or redirect", async () => {
    const queryClient = new QueryClient();
    activeClients.push(queryClient);
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "a-1",
      email: "admin@example.com",
      name: "Admin User",
      role: "admin",
    });

    const { container } = render(<mods.Toaster />);
    const beforeLoad = mods.AdminRoute.options.beforeLoad;
    await expect(
      beforeLoad?.({
        context: { queryClient },
      } as never),
    ).resolves.toBeUndefined();
    expect(container.textContent).not.toContain("需要管理员权限");
  });
});

describe("connected-accounts role-gating for /admin/plugins links", () => {
  async function renderConnectedAccounts(role: "admin" | "user") {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    activeClients.push(queryClient);
    queryClient.setQueryData(authKeys.currentUser(), {
      id: role === "admin" ? "a-1" : "u-1",
      email: `${role}@example.com`,
      name: role,
      role,
    });
    queryClient.setQueryData(pluginKeys.page(), {
      servers: [
        {
          id: "parallel-search",
          title: "Parallel Search",
          summary: "网页搜索连接器",
          provenance: "catalogue",
        },
      ],
      catalogue: [
        {
          key: "parallel-search",
          title: "Parallel Search",
          summary: "网页搜索连接器",
          auth: "shared-token",
        },
        {
          key: "notion",
          title: "Notion",
          summary: "Notion 知识库连接器",
          auth: "shared-token",
        },
      ],
      skills: [],
    });
    queryClient.setQueryData(pluginKeys.connections(), { connections: [] });
    queryClient.setQueryData(["personal-sources"], {
      calendar: null,
      email: null,
      notifyWebhook: null,
      inboundWebhook: null,
      deliveries: [],
      weatherCity: null,
    });
    queryClient.setQueryData(githubKeys.all, null);
    queryClient.setQueryData(["saved-logins"], []);
    queryClient.setQueryData(["vault"], []);

    const rootRoute = createRootRoute({
      component: () => <Outlet />,
    });
    const caRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/connected-accounts",
      validateSearch: mods.ConnectedAccountsRoute.options.validateSearch,
      component: mods.ConnectedAccountsRoute.options.component,
    });
    const adminPluginsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/admin/plugins",
      component: () => <div>Admin Plugins</div>,
    });
    const adminPluginDetailRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/admin/plugins/$key",
      component: () => <div>Admin Plugin Detail</div>,
    });

    const routeTree = rootRoute.addChildren([
      caRoute,
      adminPluginsRoute,
      adminPluginDetailRoute,
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({
        initialEntries: ["/settings/connected-accounts?tab=connections"],
      }),
    });

    const rendered = render(
      <QueryClientProvider client={queryClient}>
        <mods.ThemeProvider>
          <RouterProvider router={router} />
        </mods.ThemeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await router.load();
    });

    return rendered;
  }

  test("hides /admin/plugins links and renders read-only connector status for non-admin users", async () => {
    const { container, queryByTestId, getByTestId } =
      await renderConnectedAccounts("user");

    await waitFor(() => {
      expect(getByTestId("enabled-connector-parallel-search")).toBeTruthy();
    });

    expect(queryByTestId("manage-plugins-admin-link")).toBeNull();
    expect(getByTestId("plugins-admin-managed-note")).toBeTruthy();
    expect(queryByTestId("explore-connector-notion")).toBeNull();
    expect(
      container.querySelectorAll('a[href*="/admin/plugins"]').length,
    ).toBe(0);
  });

  test("retains /admin/plugins management and detail links for admin users", async () => {
    const { container, getByTestId } = await renderConnectedAccounts("admin");

    await waitFor(() => {
      expect(getByTestId("manage-plugins-admin-link")).toBeTruthy();
    });

    expect(getByTestId("enabled-connector-parallel-search")).toBeTruthy();
    expect(getByTestId("explore-connector-notion")).toBeTruthy();
    expect(
      container.querySelectorAll('a[href*="/admin/plugins"]').length,
    ).toBeGreaterThanOrEqual(3);
  });
});

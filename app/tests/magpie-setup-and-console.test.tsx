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
import { deploymentKeys } from "@/lib/deployment/queries";
import { MAGPIE_CONSOLE_PATH } from "@/lib/magpie";
import { navGroups, type SettingsViewer } from "@/lib/settings/registry";
import { systemUpdateKeys } from "@/lib/system-update";
import type { MagpieOverview } from "../../shared/model-selection";
import type { SystemUpdateOverview } from "../../shared/system-update";

type LoadedModules = {
  MagpieConsoleRoute: typeof import("@/routes/_authed/admin/magpie/console").Route;
  MAGPIE_CONSOLE_LOAD_TIMEOUT_MS: typeof import("@/routes/_authed/admin/magpie/console").MAGPIE_CONSOLE_LOAD_TIMEOUT_MS;
  MagpieRoute: typeof import("@/routes/_authed/admin/magpie/index").Route;
  GatewayUpdateSection: typeof import("@/components/magpie/gateway-update-section").GatewayUpdateSection;
  magpiePageDescription: typeof import("@/routes/_authed/admin/magpie/index").magpiePageDescription;
  magpieInstallView: typeof import("@/components/magpie/magpie-install").magpieInstallView;
  MagpieInstallCard: typeof import("@/components/magpie/magpie-install").MagpieInstallCard;
  MagpieIsolationWarning: typeof import("@/components/magpie/magpie-install").MagpieIsolationWarning;
  MagpieNextSteps: typeof import("@/components/magpie/magpie-install").MagpieNextSteps;
  isolationWarning: typeof import("@/components/magpie/magpie-install").isolationWarning;
};

let mods: LoadedModules;
let registeredHere = false;
const realFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function makeSystemUpdate(
  overrides: Partial<SystemUpdateOverview> = {},
): SystemUpdateOverview {
  return {
    updaterOnline: true,
    configured: true,
    updaterVersion: 4,
    updaterOutdated: false,
    warnings: [],
    running: { version: "0.1.0", buildId: "test" },
    behind: 0,
    commits: [],
    depsChanged: false,
    estimates: {},
    externalBusy: false,
    job: null,
    pending: [],
    history: [],
    ...overrides,
  };
}

function makeMagpieOverview(
  overrides: Partial<MagpieOverview> = {},
): MagpieOverview {
  return {
    configured: true,
    managementAvailable: true,
    managementPath: MAGPIE_CONSOLE_PATH,
    reachable: true,
    version: "1.2.3",
    gatewayOn: true,
    checkedAt: Date.now(),
    providers: [],
    connection: {
      viaMagpie: true,
      protocol: "openai",
      baseUrl: "http://magpie:3425/v1",
      defaultModel: "gpt-4o",
      source: "saved",
    },
    catalog: {
      fetchedAt: Date.now(),
      count: 10,
      source: "magpie",
      autoRefreshMinutes: 15,
    },
    ...overrides,
  };
}

async function renderInRouter(
  element: React.ReactNode,
  queryClient: QueryClient,
  initialPath = "/admin/magpie",
) {
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const magpieRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/magpie",
    component: () => <>{element}</>,
  });
  const consoleRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/magpie/console",
    component: () => <>{element}</>,
  });
  const modelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/models",
    component: () => <div>Models</div>,
  });
  const sysUpdateRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/system-update",
    component: () => <div>System Update</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      magpieRoute,
      consoleRoute,
      modelsRoute,
      sysUpdateRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  await act(async () => {
    await router.load();
  });

  return view;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [consoleMod, indexMod, gatewayUpdateMod, installMod] =
    await Promise.all([
      import("@/routes/_authed/admin/magpie/console"),
      import("@/routes/_authed/admin/magpie/index"),
      import("@/components/magpie/gateway-update-section"),
      import("@/components/magpie/magpie-install"),
    ]);
  mods = {
    MagpieConsoleRoute: consoleMod.Route,
    MAGPIE_CONSOLE_LOAD_TIMEOUT_MS: consoleMod.MAGPIE_CONSOLE_LOAD_TIMEOUT_MS,
    MagpieRoute: indexMod.Route,
    GatewayUpdateSection: gatewayUpdateMod.GatewayUpdateSection,
    magpiePageDescription: indexMod.magpiePageDescription,
    magpieInstallView: installMod.magpieInstallView,
    MagpieInstallCard: installMod.MagpieInstallCard,
    MagpieIsolationWarning: installMod.MagpieIsolationWarning,
    MagpieNextSteps: installMod.MagpieNextSteps,
    isolationWarning: installMod.isolationWarning,
  };
});

afterEach(async () => {
  cleanup();
  globalThis.fetch = realFetch;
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

describe("magpieInstallView offline precedence", () => {
  test("returns offline when updaterOnline is false and installable is undefined", () => {
    const view = mods.magpieInstallView(
      { configured: false },
      makeSystemUpdate({
        updaterOnline: false,
        updaterOutdated: false,
        magpie: undefined,
      }),
    );
    expect(view).toEqual({ kind: "offline" });
  });

  test("returns offline even when updaterOutdated is true if updaterOnline is false", () => {
    const view = mods.magpieInstallView(
      { configured: false },
      makeSystemUpdate({
        updaterOnline: false,
        updaterOutdated: true,
        magpie: { installed: false, updateAvailable: false },
      }),
    );
    expect(view).toEqual({ kind: "offline" });
  });

  test("returns outdated when updaterOnline is true and installable is undefined", () => {
    const view = mods.magpieInstallView(
      { configured: false },
      makeSystemUpdate({
        updaterOnline: true,
        updaterOutdated: false,
        magpie: { installed: false, updateAvailable: false },
      }),
    );
    expect(view).toEqual({ kind: "outdated" });
  });
});

describe("MagpieConsolePage error handling and iframe fallback", () => {
  test("renders ErrorCard with working retry and never shows unconfigured state on query failure", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "gateway timeout" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(makeMagpieOverview()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(queryClient);

    const ConsolePage = mods.MagpieConsoleRoute.options.component;
    expect(ConsolePage).toBeDefined();
    if (!ConsolePage) return;

    const { getByRole, container } = await renderInRouter(
      <ConsolePage />,
      queryClient,
      "/admin/magpie/console",
    );

    await waitFor(() => {
      expect(getByRole("alert")).toBeTruthy();
    });

    expect(container.textContent).not.toContain("Magpie 管理未配置");
    const retryBtn = getByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(calls).toBe(2);
      expect(container.querySelector("iframe")).toBeTruthy();
    });
  });

  test("shows EmptyState only when query succeeds and managementAvailable is false", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify(makeMagpieOverview({ managementAvailable: false })),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(queryClient);

    const ConsolePage = mods.MagpieConsoleRoute.options.component;
    expect(ConsolePage).toBeDefined();
    if (!ConsolePage) return;

    const { container } = await renderInRouter(
      <ConsolePage />,
      queryClient,
      "/admin/magpie/console",
    );

    await waitFor(() => {
      expect(container.textContent).toContain("Magpie 管理未配置");
    });
  });

  test("shows error fallback with reload and new-tab controls on iframe error and 15s timeout", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(makeMagpieOverview()), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const capturedTimeouts: Array<{ cb: () => void; ms: number }> = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let fakeId = 1000;
    globalThis.setTimeout = ((cb: TimerHandler, ms?: number) => {
      if (ms === mods.MAGPIE_CONSOLE_LOAD_TIMEOUT_MS && typeof cb === "function") {
        capturedTimeouts.push({ cb: cb as () => void, ms });
        fakeId += 1;
        return fakeId as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(cb, ms);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      if (typeof id === "number" && id > 1000) return;
      realClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      activeClients.push(queryClient);

      const ConsolePage = mods.MagpieConsoleRoute.options.component;
      expect(ConsolePage).toBeDefined();
      if (!ConsolePage) return;

      const { container } = await renderInRouter(
        <ConsolePage />,
        queryClient,
        "/admin/magpie/console",
      );

      await waitFor(() => {
        expect(container.querySelector('[data-slot="page-shell"]')).toBeTruthy();
        expect(container.querySelector("iframe")).toBeTruthy();
        expect(capturedTimeouts.length).toBeGreaterThanOrEqual(1);
      });

      // Trigger 15s timeout
      act(() => {
        capturedTimeouts.at(-1)?.cb();
      });

      await waitFor(() => {
        expect(container.textContent).toContain("Magpie 控制台载入超时");
      });

      const fallback = container.querySelector(".magpie-frame-fallback");
      expect(fallback).toBeTruthy();
      expect(
        fallback?.querySelector(`a[href="${MAGPIE_CONSOLE_PATH}"][target="_blank"]`),
      ).toBeTruthy();

      const reloadButton = fallback?.querySelector("button");
      expect(reloadButton?.textContent).toContain("重新载入");
      if (reloadButton) fireEvent.click(reloadButton);

      await waitFor(() => {
        expect(container.querySelector(".magpie-frame-fallback")).toBeNull();
      });

      // Trigger iframe onError
      const iframe = container.querySelector("iframe");
      expect(iframe).toBeTruthy();
      if (iframe) fireEvent.error(iframe);

      await waitFor(() => {
        expect(container.textContent).toContain("Magpie 控制台载入失败");
      });
      const errorFallback = container.querySelector(".magpie-frame-fallback");
      expect(
        errorFallback?.querySelector(`a[href="${MAGPIE_CONSOLE_PATH}"][target="_blank"]`),
      ).toBeTruthy();
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });
});

describe("GatewayUpdateSection retry targeting", () => {
  test("retries requestSystemUpdate('magpie') when run('magpie') fails", async () => {
    const requestedActions: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const match = /\/api\/admin\/system-update\/(check|magpie)$/u.exec(url);
      if (match && init?.method === "POST") {
        requestedActions.push(match[1] ?? "");
        if (requestedActions.length === 1) {
          return new Response(JSON.stringify({ error: "更新队列忙碌" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ id: "job-1", overview: makeSystemUpdate() }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify(makeSystemUpdate()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(queryClient);
    queryClient.setQueryData(
      systemUpdateKeys.overview,
      makeSystemUpdate({
        magpie: { installed: true, updateAvailable: true, installable: true },
      }),
    );

    const { getByRole } = await renderInRouter(
      <mods.GatewayUpdateSection magpieVersion="1.0.0" />,
      queryClient,
    );

    fireEvent.click(getByRole("button", { name: "更新到最新版" }));

    await waitFor(() => {
      expect(getByRole("alert")).toBeTruthy();
    });
    expect(requestedActions).toEqual(["magpie"]);

    fireEvent.click(getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(requestedActions).toEqual(["magpie", "magpie"]);
    });
  });
});

describe("MagpiePage header copy, plain-language copy, collapsible commands, and CopyButton", () => {
  test("magpiePageDescription reflects unconfigured, viaMagpie, and other-endpoint states", () => {
    const unconfigured = mods.magpiePageDescription(
      makeMagpieOverview({ configured: false, connection: null }),
    );
    const viaMagpie = mods.magpiePageDescription(
      makeMagpieOverview({
        configured: true,
        connection: {
          viaMagpie: true,
          protocol: "openai",
          baseUrl: "http://magpie:3425/v1",
          defaultModel: "gpt-4o",
          source: "saved",
        },
      }),
    );
    const otherEndpoint = mods.magpiePageDescription(
      makeMagpieOverview({
        configured: true,
        connection: {
          viaMagpie: false,
          protocol: "openai",
          baseUrl: "https://api.openai.com/v1",
          defaultModel: "gpt-4o",
          source: "saved",
        },
      }),
    );

    expect(unconfigured).not.toContain("所有机器人的模型都经由");
    expect(otherEndpoint).not.toContain("所有机器人的模型都经由");
    expect(otherEndpoint).toContain("其他接口");
    expect(viaMagpie).toContain("经由自托管的 Magpie 网关");
    expect(new Set([unconfigured, viaMagpie, otherEndpoint]).size).toBe(3);
  });

  test("primary copy has no raw repo paths or env var names and hides host commands inside collapsible CopyButton blocks", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(queryClient);

    // Offline install card
    const offlineView = await renderInRouter(
      <mods.MagpieInstallCard view={{ kind: "offline" }} />,
      queryClient,
    );
    const offlineInitialText = offlineView.container.textContent ?? "";
    expect(offlineInitialText).not.toContain("systemctl status chisabot-updater");
    expect(offlineInitialText).not.toContain("docs/");
    expect(offlineInitialText).not.toContain("MAGPIE_ADMIN_URL");

    const offlineToggle = offlineView.getByRole("button", {
      name: "运维排查命令",
    });
    expect(offlineToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(offlineToggle);
    expect(offlineToggle.getAttribute("aria-expanded")).toBe("true");
    expect(offlineView.container.textContent).toContain(
      "systemctl status chisabot-updater",
    );
    expect(offlineView.getByRole("button", { name: "复制" })).toBeTruthy();

    cleanup();

    // External install card
    const externalView = await renderInRouter(
      <mods.MagpieInstallCard view={{ kind: "external" }} />,
      queryClient,
    );
    const externalText = externalView.container.textContent ?? "";
    expect(externalText).not.toContain("docs/magpie.md");
    expect(externalText).not.toContain("MAGPIE_ADMIN_URL");

    cleanup();

    // Isolation warning
    for (const kind of ["no-iptables", "failed", "skipped"] as const) {
      const warn = mods.isolationWarning(kind) ?? "";
      expect(warn).not.toContain("docs/ops/trust-boundary.md");
      expect(warn).not.toContain("isolate-sidecar-app.sh");
    }

    const isoView = await renderInRouter(
      <mods.MagpieIsolationWarning isolation="no-iptables" />,
      queryClient,
    );
    expect(isoView.container.textContent).not.toContain(
      "isolate-sidecar-app.sh --apply",
    );
    const isoToggle = isoView.getByRole("button", { name: "运维修复命令" });
    fireEvent.click(isoToggle);
    expect(isoView.container.textContent).toContain(
      "isolate-sidecar-app.sh --apply",
    );
    expect(isoView.getByRole("button", { name: "复制" })).toBeTruthy();

    cleanup();

    // MagpieNextSteps CopyButton for http://magpie:3425/v1
    let copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedText = text;
        },
      },
    });
    const nextView = await renderInRouter(
      <mods.MagpieNextSteps providers={1} />,
      queryClient,
    );
    const copyBtn = nextView.getByRole("button", {
      name: "复制 Magpie 接口地址",
    });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copiedText).toBe("http://magpie:3425/v1");
    });

    cleanup();

    // MagpiePage console unavailable row has no env var names
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/magpie")) {
        return new Response(
          JSON.stringify(makeMagpieOverview({ managementAvailable: false })),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(makeSystemUpdate()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const OverviewPage = mods.MagpieRoute.options.component;
    expect(OverviewPage).toBeDefined();
    if (!OverviewPage) return;

    const pageView = await renderInRouter(
      <OverviewPage />,
      queryClient,
      "/admin/magpie",
    );
    await waitFor(() => {
      expect(pageView.container.textContent).toContain("Magpie 控制台");
    });
    expect(pageView.container.textContent).not.toContain("MAGPIE_ADMIN_URL");
    expect(pageView.container.textContent).not.toContain("MAGPIE_WEB_KEY_FILE");
  });
});

describe("MagpiePage desktop-local mode", () => {
  test("renders the local-mode notice instead of VPS install instructions in desktop-local mode", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes("/api/admin/magpie")) {
        return new Response(
          JSON.stringify(
            makeMagpieOverview({
              configured: false,
              managementAvailable: false,
              reachable: false,
              version: undefined,
              gatewayOn: false,
              connection: {
                viaMagpie: false,
                protocol: "openai",
                baseUrl: "https://api.openai.com/v1",
                defaultModel: "grok-4.7",
                source: "saved",
              },
              catalog: { autoRefreshMinutes: 15 },
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/capabilities")) {
        return new Response(
          JSON.stringify({
            deploymentMode: "desktop-local",
            extras: [],
            generativeUi: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(makeSystemUpdate()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(queryClient);
    queryClient.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "desktop-local",
      extras: [],
      generativeUi: false,
    });

    const OverviewPage = mods.MagpieRoute.options.component;
    expect(OverviewPage).toBeDefined();
    if (!OverviewPage) return;

    const view = await renderInRouter(
      <OverviewPage />,
      queryClient,
      "/admin/magpie",
    );

    await waitFor(() => {
      expect(view.getByTestId("magpie-local-notice")).toBeTruthy();
    });
    const text = view.container.textContent ?? "";
    expect(text).toContain("Magpie 仅适用于云端 VPS 部署");
    expect(text).toContain(
      "本地模式下模型请求直接发往「模型设置」里配置的接口；Magpie 网关仅在云端 VPS 部署中可用。",
    );
    expect(text).not.toContain("install-updater.sh");
    expect(text).not.toContain("这台服务器还没有 Magpie");
    expect(view.container.querySelector('a[href="/settings/connection"]')).not.toBeNull();
    expect(
      requestedUrls.some((url) => url.includes("/api/admin/system-update")),
    ).toBe(false);
  });

  test("uses local-aware unconfigured header copy only when desktopLocal is true", () => {
    const unconfigured = makeMagpieOverview({
      configured: false,
      connection: null,
    });

    expect(mods.magpiePageDescription(unconfigured, true)).toBe(
      "本地模式下模型请求直接发往「模型设置」里配置的接口；Magpie 网关仅在云端 VPS 部署中可用。",
    );
    expect(mods.magpiePageDescription(unconfigured, false)).toContain(
      "自托管的 Magpie 模型网关",
    );
  });
});

describe("settings sidebar navigation includes Magpie for admins", () => {
  test("displays Magpie 网关 under models group for admins only", () => {
    const adminViewer: SettingsViewer = {
      admin: true,
      extras: [],
      accountsUi: true,
    };
    const standardViewer: SettingsViewer = {
      admin: false,
      extras: [],
      accountsUi: true,
    };

    const adminModels = navGroups(adminViewer).find(
      (g) => g.group.id === "models",
    );
    expect(
      adminModels?.pages.some(
        (page) =>
          page.id === "magpie" &&
          page.title === "Magpie 网关" &&
          page.to === "/admin/magpie",
      ),
    ).toBe(true);

    const standardModels = navGroups(standardViewer).find(
      (g) => g.group.id === "models",
    );
    expect(
      standardModels?.pages.some((page) => page.id === "magpie"),
    ).toBe(false);
  });
});

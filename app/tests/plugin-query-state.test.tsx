import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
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
  type RouteComponent,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { ClientError } from "@/lib/client";

type PluginQueryStateModule =
  typeof import("@/components/plugins/plugin-query-state");
type PluginsIndexModule = typeof import("@/routes/_authed/admin/plugins/index");
type PluginsDirectoryModule =
  typeof import("@/routes/_authed/admin/plugins/directory");
type PluginsComposioModule =
  typeof import("@/routes/_authed/admin/plugins/composio");
type PluginDetailModule = typeof import("@/routes/_authed/admin/plugins/$key");
type PluginBotGrantModule =
  typeof import("@/routes/_authed/admin/plugins/$key_.bots.$agentId");
type PluginToolGrantModule =
  typeof import("@/routes/_authed/admin/plugins/$key_.tools.$tool");

let PluginQueryState: PluginQueryStateModule["PluginQueryState"];
let PluginsIndexRoute: PluginsIndexModule["Route"];
let PluginsDirectoryRoute: PluginsDirectoryModule["Route"];
let PluginsComposioRoute: PluginsComposioModule["Route"];
let PluginDetailRoute: PluginDetailModule["Route"];
let PluginBotGrantRoute: PluginBotGrantModule["Route"];
let PluginToolGrantRoute: PluginToolGrantModule["Route"];
let registeredHere = false;

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
    },
  });
}

function renderPluginRoute(
  path: string,
  initialEntry: string,
  component: RouteComponent,
  routeId?: string,
) {
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const authedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_authed",
    component: () => <Outlet />,
  });
  const targetRoute = createRoute({
    getParentRoute: () => authedRoute,
    path,
    component,
  });
  if (routeId) {
    targetRoute.update({ id: routeId } as never);
  }
  const router = createRouter({
    routeTree: rootRoute.addChildren([authedRoute.addChildren([targetRoute])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  const qc = makeQueryClient();
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
}

const SAMPLE_PLUGINS_PAGE = {
  servers: [
    {
      id: "google-drive",
      title: "Google Drive",
      summary: "搜索并读取云端文档。",
      url: "https://mcp.example.com/drive",
      provenance: "curated",
      hasCredential: true,
      dynamicClient: false,
      autoGrantAll: false,
      lastError: null,
      withdrawn: [],
      tools: [
        {
          ref: "mcp:google-drive:search_files",
          name: "search_files",
          description: "搜索云端文件",
          effect: "read",
          destructive: false,
          grantedTo: ["bot-1"],
        },
      ],
    },
  ],
  catalogue: [
    {
      key: "google-drive",
      title: "Google Drive",
      summary: "搜索并读取云端文档。",
      auth: "user-oauth",
      perInstance: false,
      docsUrl: "https://developers.google.com/drive",
    },
  ],
  skills: [],
  botsMayCallBack: true,
};

const SAMPLE_AGENTS = [
  {
    id: "bot-1",
    name: "测试机器人",
    hasCallbackToken: true,
  },
];

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [
    queryStateMod,
    indexMod,
    directoryMod,
    composioMod,
    detailMod,
    botGrantMod,
    toolGrantMod,
  ] = await Promise.all([
    import("@/components/plugins/plugin-query-state"),
    import("@/routes/_authed/admin/plugins/index"),
    import("@/routes/_authed/admin/plugins/directory"),
    import("@/routes/_authed/admin/plugins/composio"),
    import("@/routes/_authed/admin/plugins/$key"),
    import("@/routes/_authed/admin/plugins/$key_.bots.$agentId"),
    import("@/routes/_authed/admin/plugins/$key_.tools.$tool"),
  ]);

  PluginQueryState = queryStateMod.PluginQueryState;
  PluginsIndexRoute = indexMod.Route;
  PluginsDirectoryRoute = directoryMod.Route;
  PluginsComposioRoute = composioMod.Route;
  PluginDetailRoute = detailMod.Route;
  PluginBotGrantRoute = botGrantMod.Route;
  PluginToolGrantRoute = toolGrantMod.Route;
}, 20_000);

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("PluginQueryState", () => {
  test("renders PageSkeleton while pending", () => {
    const { getByRole } = render(
      <PluginQueryState
        error={null}
        fallbackDescription="插件无法加载。"
        hasData={false}
        isPending
        onRetry={() => {}}
        title="插件读取失败"
      >
        <div>{"content"}</div>
      </PluginQueryState>,
    );

    const status = getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
  });

  test("renders ErrorCard with plain summary, foldable COMPOSIO_API_KEY detail, and retry action", () => {
    const onRetry = mock(() => {});
    const { getByRole } = render(
      <PluginQueryState
        error={new ClientError("COMPOSIO_API_KEY is not configured", 503)}
        fallbackDescription="无法读取 Composio 的应用目录。"
        hasData={false}
        isPending={false}
        onRetry={onRetry}
        title="Composio 目录读取失败"
      >
        <div>{"content"}</div>
      </PluginQueryState>,
    );

    const alert = getByRole("alert");
    expect(alert.textContent).toContain("Composio 目录读取失败");
    expect(alert.textContent).toContain("服务暂时不可用，请稍后重试。");

    const detailsToggle = getByRole("button", { name: "查看详情" });
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(detailsToggle);
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(alert.textContent).toContain("COMPOSIO_API_KEY");

    fireEvent.click(getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test("shows retrying label and prevents duplicate calls while isFetching", () => {
    const onRetry = mock(() => {});
    const { getByRole } = render(
      <PluginQueryState
        error={new Error("network error")}
        fallbackDescription="插件无法加载。"
        hasData={false}
        isFetching
        isPending={false}
        onRetry={onRetry}
        title="插件读取失败"
      />,
    );

    const btn = getByRole("button", { name: "重试中…" });
    fireEvent.click(btn);
    expect(onRetry).toHaveBeenCalledTimes(0);
  });
});

describe("Admin plugin routes query states", () => {
  test("index route shows PageSkeleton while pending, ErrorCard on 500, and recovers on retry", async () => {
    let pluginsCalls = 0;
    let resolveFirst: ((res: Response) => void) | undefined;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins/connections")) {
        return jsonResponse({ connections: [] });
      }
      if (url.includes("/api/plugins")) {
        pluginsCalls += 1;
        if (pluginsCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return jsonResponse(SAMPLE_PLUGINS_PAGE);
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginsIndexRoute.options.component as RouteComponent;
    const { getByRole, findByRole, findByText } = renderPluginRoute(
      "/admin/plugins/",
      "/admin/plugins",
      Component,
    );

    const status = await findByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");

    resolveFirst?.(jsonResponse({ error: "Internal Server Error" }, 500));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("插件读取失败");
    expect(alert.textContent).toContain("服务暂时不可用，请稍后重试。");

    fireEvent.click(getByRole("button", { name: "重试" }));

    expect(await findByText("Google Drive")).toBeTruthy();
    expect(pluginsCalls).toBe(2);
  });

  test("directory route preserves search input across error and recovers on retry", async () => {
    let directoryCalls = 0;
    let resolveFirst: ((res: Response) => void) | undefined;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins/directory")) {
        directoryCalls += 1;
        if (directoryCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return jsonResponse({
          entries: [
            {
              key: "amap",
              title: "高德地图",
              vendor: "高德",
              summary: "路线规划与地理编码",
              category: "maps-travel",
              official: true,
              docsUrl: "https://lbs.amap.com",
              connect: { kind: "remote", url: "https://mcp.amap.com/sse" },
            },
          ],
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginsDirectoryRoute.options.component as RouteComponent;
    const { getByLabelText, getByRole, findByRole, findByText } =
      renderPluginRoute(
        "/admin/plugins/directory",
        "/admin/plugins/directory",
        Component,
      );

    const status = await findByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");

    const searchInput = getByLabelText("搜索国内服务") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "高德" } });
    expect(searchInput.value).toBe("高德");

    resolveFirst?.(jsonResponse({ error: "Directory unavailable" }, 502));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("国内应用目录读取失败");
    expect((getByLabelText("搜索国内服务") as HTMLInputElement).value).toBe(
      "高德",
    );

    fireEvent.click(getByRole("button", { name: "重试" }));

    expect(await findByText("高德地图")).toBeTruthy();
    expect((getByLabelText("搜索国内服务") as HTMLInputElement).value).toBe(
      "高德",
    );
    expect(directoryCalls).toBe(2);
  });

  test("composio route shows COMPOSIO_API_KEY in foldable detail, preserves search, and retries inline", async () => {
    let composioCalls = 0;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins/composio/apps")) {
        composioCalls += 1;
        if (composioCalls === 1) {
          return jsonResponse(
            { error: "COMPOSIO_API_KEY is missing on this deployment" },
            503,
          );
        }
        return jsonResponse({
          apps: [
            {
              slug: "slack",
              name: "Slack",
              description: "Team messaging",
              logo: null,
              actionCount: 12,
              enabled: false,
            },
          ],
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginsComposioRoute.options.component as RouteComponent;
    const { getByLabelText, getByRole, findByRole, findByText } =
      renderPluginRoute(
        "/admin/plugins/composio",
        "/admin/plugins/composio",
        Component,
      );

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("Composio 目录读取失败");

    const searchInput = getByLabelText(
      "搜索 Composio 应用",
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Slack" } });

    const detailsToggle = getByRole("button", { name: "查看详情" });
    fireEvent.click(detailsToggle);
    expect(alert.textContent).toContain("COMPOSIO_API_KEY");

    fireEvent.click(getByRole("button", { name: "重试" }));

    expect(await findByText("Slack")).toBeTruthy();
    expect(
      (getByLabelText("搜索 Composio 应用") as HTMLInputElement).value,
    ).toBe("Slack");
  });

  test("composio route renders friendly unconfigured empty state with COMPOSIO_API_KEY guidance when configured is false", async () => {
    let composioCalls = 0;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins/composio/apps")) {
        composioCalls += 1;
        return jsonResponse({ configured: false, apps: [] });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginsComposioRoute.options.component as RouteComponent;
    const { findByText, queryByLabelText, queryByRole } = renderPluginRoute(
      "/admin/plugins/composio",
      "/admin/plugins/composio",
      Component,
    );

    expect(await findByText("此部署尚未配置 Composio")).toBeTruthy();
    expect(await findByText(/COMPOSIO_API_KEY/)).toBeTruthy();
    expect(queryByRole("alert")).toBeNull();
    expect(queryByRole("status")).toBeNull();
    expect(queryByLabelText("搜索 Composio 应用")).toBeNull();
    expect(composioCalls).toBe(1);
  });

  test("detail route ($key) shows PageSkeleton while pending, ErrorCard on 500 without false not-found, and recovers", async () => {
    let pluginsCalls = 0;
    let resolveFirst: ((res: Response) => void) | undefined;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins/connections")) {
        return jsonResponse({ connections: [] });
      }
      if (url.includes("/api/plugins")) {
        pluginsCalls += 1;
        if (pluginsCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return jsonResponse(SAMPLE_PLUGINS_PAGE);
      }
      if (url.includes("/api/agents")) {
        return jsonResponse({ agents: SAMPLE_AGENTS });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginDetailRoute.options.component as RouteComponent;
    const { container, getByRole, findByRole, findByText } = renderPluginRoute(
      "/admin/plugins/$key",
      "/admin/plugins/google-drive",
      Component,
    );

    const status = await findByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");

    resolveFirst?.(jsonResponse({ error: "Database offline" }, 500));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("插件读取失败");
    expect(container.textContent).not.toContain("未找到插件");

    fireEvent.click(getByRole("button", { name: "重试" }));

    expect(await findByText("为此部署启用")).toBeTruthy();
    expect(pluginsCalls).toBe(2);
  });

  test("detail route ($key) scopes /api/plugins/connections failure to ConnectionStateUnreadable with inline retry", async () => {
    let connectionCalls = 0;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins/connections")) {
        connectionCalls += 1;
        if (connectionCalls === 1) {
          return jsonResponse({ error: "Connections backend down" }, 500);
        }
        return jsonResponse({
          connections: [{ serverId: "google-drive" }],
        });
      }
      if (url.includes("/api/plugins")) {
        return jsonResponse(SAMPLE_PLUGINS_PAGE);
      }
      if (url.includes("/api/agents")) {
        return jsonResponse({ agents: SAMPLE_AGENTS });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginDetailRoute.options.component as RouteComponent;
    const { container, getByRole, findAllByRole, findByText } =
      renderPluginRoute(
        "/admin/plugins/$key",
        "/admin/plugins/google-drive",
        Component,
      );

    expect(await findByText("为此部署启用")).toBeTruthy();
    const alerts = await findAllByRole("alert");
    const connectionAlert = alerts.find((el) =>
      el.textContent?.includes("账户连接状态暂时无法读取，请稍后重试。"),
    );
    expect(connectionAlert).toBeTruthy();
    expect(container.textContent).not.toContain("重新加载页面");

    const retryBtn = getByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(container.textContent).toContain("已连接");
    });
    expect(connectionCalls).toBe(2);
  });

  test("bot grant route ($key_.bots.$agentId) renders PageSkeleton while pending and ErrorCard on 500 without false not-found", async () => {
    let pluginsCalls = 0;
    let resolveFirst: ((res: Response) => void) | undefined;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins")) {
        pluginsCalls += 1;
        if (pluginsCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return jsonResponse(SAMPLE_PLUGINS_PAGE);
      }
      if (url.includes("/api/agents")) {
        return jsonResponse({ agents: SAMPLE_AGENTS });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginBotGrantRoute.options.component as RouteComponent;
    const { container, getByRole, findByRole, findByText } = renderPluginRoute(
      "/admin/plugins/$key/bots/$agentId",
      "/admin/plugins/google-drive/bots/bot-1",
      Component,
      "/admin/plugins/$key_/bots/$agentId",
    );

    const status = await findByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");

    resolveFirst?.(jsonResponse({ error: "Plugins failed" }, 500));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("插件读取失败");
    expect(container.textContent).not.toContain("未找到机器人");
    expect(container.textContent).not.toContain("未找到插件");

    fireEvent.click(getByRole("button", { name: "重试" }));

    expect(await findByText("search_files")).toBeTruthy();
    expect(pluginsCalls).toBe(2);
  });

  test("tool grant route ($key_.tools.$tool) renders PageSkeleton while pending and ErrorCard on 500 without false not-found", async () => {
    let pluginsCalls = 0;
    let resolveFirst: ((res: Response) => void) | undefined;

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins")) {
        pluginsCalls += 1;
        if (pluginsCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return jsonResponse(SAMPLE_PLUGINS_PAGE);
      }
      if (url.includes("/api/agents")) {
        return jsonResponse({ agents: SAMPLE_AGENTS });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const Component = PluginToolGrantRoute.options.component as RouteComponent;
    const { container, getByRole, findByRole, findByText } = renderPluginRoute(
      "/admin/plugins/$key/tools/$tool",
      "/admin/plugins/google-drive/tools/search_files",
      Component,
      "/admin/plugins/$key_/tools/$tool",
    );

    const status = await findByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");

    resolveFirst?.(jsonResponse({ error: "Plugins failed" }, 500));

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("插件读取失败");
    expect(container.textContent).not.toContain("此连接器未以该名称公布工具");

    fireEvent.click(getByRole("button", { name: "重试" }));

    expect(await findByText("它做什么")).toBeTruthy();
    expect(pluginsCalls).toBe(2);
  });
});

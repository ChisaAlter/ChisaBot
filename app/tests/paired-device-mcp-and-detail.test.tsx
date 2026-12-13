import { afterEach, describe, expect, test } from "bun:test";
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
import { McpEnhancementsCard } from "@/components/settings/app-packages-panel";
import { CustomMcpDialog } from "@/components/settings/custom-mcp-dialog";
import {
  connectionKindFor,
  Route as PluginDetailRoute,
  parseDeviceMcpMetadata,
} from "@/routes/_authed/admin/plugins/$key";
import { Route as PluginsIndexRoute } from "@/routes/_authed/admin/plugins/index";

const activeClients: QueryClient[] = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  globalThis.fetch = originalFetch;
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

const STDIO_JSON = JSON.stringify({
  mcpServers: {
    fs: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      env: { API_SECRET: "local-only-secret" },
    },
  },
});

async function renderWithRouter(
  component: () => React.JSX.Element,
  client: QueryClient,
  initialEntry = "/",
) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const authedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "/_authed",
    component: () => <Outlet />,
  });
  const indexRoute = createRoute({
    getParentRoute: () => authedRoute,
    path: "/",
    component,
  });
  const devicesRoute = createRoute({
    getParentRoute: () => authedRoute,
    path: "/settings/devices",
    component: () => <div>{"设备页"}</div>,
  });
  const pluginDetailRoute = createRoute({
    getParentRoute: () => authedRoute,
    path: "/admin/plugins/$key",
    component:
      initialEntry.startsWith("/admin/plugins/")
        ? component
        : () => <div>{"详情"}</div>,
  });
  const pluginsListRoute = createRoute({
    getParentRoute: () => authedRoute,
    path: "/admin/plugins",
    component:
      initialEntry === "/admin/plugins" ? component : () => <div>{"列表"}</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      authedRoute.addChildren([
        indexRoute,
        devicesRoute,
        pluginDetailRoute,
        pluginsListRoute,
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  await router.load();
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("CustomMcpDialog paired device validation and env note", () => {
  test("disables stdio registration with /settings/devices link when zero paired PCs exist, and shows key-only env note", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ devices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    const view = await renderWithRouter(
      () => (
        <CustomMcpDialog
          onOpenChange={() => undefined}
          open
          queryClient={client}
        />
      ),
      client,
    );

    const jsonTab = await waitFor(() =>
      view.getByRole("tab", { name: /JSON/ }),
    );
    fireEvent.click(jsonTab);

    const textarea = await waitFor(() =>
      view.getByTestId("custom-mcp-json-input"),
    );
    fireEvent.change(textarea, { target: { value: STDIO_JSON } });

    await waitFor(() => {
      expect(view.getByTestId("custom-mcp-stdio-no-devices")).toBeTruthy();
    });

    const registerBtn = view.getByTestId(
      "register-stdio-fs",
    ) as HTMLButtonElement;
    expect(registerBtn.disabled).toBe(true);
    expect(
      view.getByTestId("custom-mcp-stdio-go-devices").getAttribute("href"),
    ).toBe("/settings/devices");
    expect(view.getByTestId("custom-mcp-stdio-env-note-fs").textContent).toContain(
      "不会上传到服务器",
    );
  });

  test("shows inline retry alert and keeps stdio registration disabled when devicesQuery fails", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "设备服务暂不可用" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    const view = await renderWithRouter(
      () => (
        <CustomMcpDialog
          onOpenChange={() => undefined}
          open
          queryClient={client}
        />
      ),
      client,
    );

    const jsonTab = await waitFor(() =>
      view.getByRole("tab", { name: /JSON/ }),
    );
    fireEvent.click(jsonTab);

    const textarea = await waitFor(() =>
      view.getByTestId("custom-mcp-json-input"),
    );
    fireEvent.change(textarea, { target: { value: STDIO_JSON } });

    await waitFor(() => {
      expect(view.getByTestId("custom-mcp-stdio-devices-error")).toBeTruthy();
    });
    expect(view.getByTestId("custom-mcp-stdio-devices-retry")).toBeTruthy();
    expect(
      (view.getByTestId("register-stdio-fs") as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("Device provenance plugin detail view and error resilience", () => {
  test("connectionKindFor returns device and parseDeviceMcpMetadata extracts bound device and command", () => {
    expect(
      connectionKindFor(
        {
          id: "local-fs",
          title: "Filesystem",
          logo: null,
          vendor: "device:dev-mac-1",
          url: "device://dev-mac-1/npx%20-y%20fs",
          summary: "",
          docsUrl: "",
          provenance: "device",
          hasCredential: false,
          toolsRefreshedAt: null,
          lastError: null,
          addedBy: "admin@example.com",
          dynamicClient: false,
          authScheme: null,
          tools: [],
          withdrawn: [],
        },
        undefined,
      ),
    ).toBe("device");

    expect(
      parseDeviceMcpMetadata({
        vendor: "device:dev-mac-1",
        url: "device://dev-mac-1/npx%20-y%20fs",
      }),
    ).toEqual({
      deviceId: "dev-mac-1",
      source: "npx -y fs",
    });
  });

  test("renders local PC connection card and hides Bearer form, Refresh Tools, and McpEnhancementsCard for device provenance", async () => {
    const DetailComponent = PluginDetailRoute.options.component;
    if (!DetailComponent) throw new Error("Missing PluginDetailRoute component");

    let enhancementRequests = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/enhancements")) {
        enhancementRequests += 1;
      }
      if (url.includes("/api/plugins/connections")) {
        return new Response(JSON.stringify({ connections: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/plugins")) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                id: "local-fs",
                title: "本地文件",
                logo: null,
                vendor: "device:dev-mac-1",
                url: "device://dev-mac-1/npx%20-y%20fs",
                summary: "",
                docsUrl: "",
                provenance: "device",
                hasCredential: false,
                toolsRefreshedAt: null,
                lastError: null,
                addedBy: "admin@example.com",
                dynamicClient: false,
                authScheme: null,
                tools: [],
                withdrawn: [],
              },
            ],
            catalogue: [],
            skills: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/devices")) {
        return new Response(
          JSON.stringify({
            devices: [
              {
                id: "dev-mac-1",
                name: "Mac Studio",
                platform: "darwin",
                online: true,
                revoked: false,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/agents")) {
        return new Response(JSON.stringify({ agents: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    const view = await renderWithRouter(
      DetailComponent as () => React.JSX.Element,
      client,
      "/admin/plugins/local-fs",
    );

    await waitFor(() => {
      expect(view.getByTestId("device-mcp-connection-card")).toBeTruthy();
    });

    expect(view.getByTestId("device-mcp-connection-card").textContent).toContain(
      "Mac Studio",
    );
    expect(view.getByTestId("device-mcp-connection-card").textContent).toContain(
      "npx -y fs",
    );
    expect(view.queryByText("访问令牌")).toBeNull();
    expect(view.queryByRole("button", { name: "刷新工具" })).toBeNull();
    expect(view.queryByText("远程扩展高级设置与可用性保护")).toBeNull();
    expect(enhancementRequests).toBe(0);
    expect(view.getByText(/同步本地 MCP 工具/)).toBeTruthy();
  });

  test("McpEnhancementsCard renders inline retry error card when enhancementQuery fails", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "读取高级设置失败" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    const view = render(
      <QueryClientProvider client={client}>
        <McpEnhancementsCard serverId="remote-kb" toolNames={["search"]} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain(
        "远程扩展高级设置读取失败",
      );
    });
    expect(view.getByTestId("mcp-enhancements-retry")).toBeTruthy();
  });

  test("plugins list flags unreadable connection status instead of 未连接 when connections query fails", async () => {
    const ListComponent = PluginsIndexRoute.options.component;
    if (!ListComponent) throw new Error("Missing PluginsIndexRoute component");

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/plugins/connections")) {
        return new Response(JSON.stringify({ error: "连接状态接口失败" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/plugins")) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                id: "google-drive",
                title: "Google Drive",
                logo: null,
                vendor: "google",
                url: "https://drive.example.com/mcp",
                summary: "",
                docsUrl: "",
                provenance: "first-party",
                hasCredential: false,
                toolsRefreshedAt: null,
                lastError: null,
                addedBy: "admin@example.com",
                dynamicClient: false,
                authScheme: null,
                tools: [],
                withdrawn: [],
              },
            ],
            catalogue: [
              {
                key: "google-drive",
                title: "Google Drive",
                summary: "Drive",
                docsUrl: "",
                auth: "user-oauth",
              },
            ],
            skills: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    activeClients.push(client);

    const view = await renderWithRouter(
      ListComponent as () => React.JSX.Element,
      client,
      "/admin/plugins",
    );

    await waitFor(() => {
      expect(view.getByTestId("plugins-connections-error")).toBeTruthy();
    });
    const rowText = view.getByTestId("plugin-google-drive").textContent ?? "";
    expect(rowText).toContain("连接状态读取失败");
    expect(rowText).not.toContain("未连接");
  });
});

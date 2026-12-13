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
import type { McpServerEnhancementView } from "../../shared/app-packages";

type Modules = {
  McpEnhancementsCard: typeof import("@/components/settings/app-packages-panel").McpEnhancementsCard;
  ConfirmHost: typeof import("@/components/ui/confirm").ConfirmHost;
  TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
  ToolDetailRoute: typeof import("@/routes/_authed/admin/plugins/$key_.tools.$tool").Route;
  appPackagesKeys: typeof import("@/lib/app-packages").appPackagesKeys;
  pluginKeys: typeof import("@/lib/plugins/queries").pluginKeys;
  agentKeys: typeof import("@/lib/agents/queries").agentKeys;
};

let mods: Modules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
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

  const [
    appPackagesPanel,
    confirmMod,
    tooltipMod,
    toolRouteMod,
    appPackagesLib,
    pluginQueries,
    agentQueries,
  ] = await Promise.all([
    import("@/components/settings/app-packages-panel"),
    import("@/components/ui/confirm"),
    import("@/components/ui/tooltip"),
    import("@/routes/_authed/admin/plugins/$key_.tools.$tool"),
    import("@/lib/app-packages"),
    import("@/lib/plugins/queries"),
    import("@/lib/agents/queries"),
  ]);

  mods = {
    McpEnhancementsCard: appPackagesPanel.McpEnhancementsCard,
    ConfirmHost: confirmMod.ConfirmHost,
    TooltipProvider: tooltipMod.TooltipProvider,
    ToolDetailRoute: toolRouteMod.Route,
    appPackagesKeys: appPackagesLib.appPackagesKeys,
    pluginKeys: pluginQueries.pluginKeys,
    agentKeys: agentQueries.agentKeys,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function renderToolDetailPage(
  client: QueryClient,
  path: string,
) {
  const Component = mods.ToolDetailRoute.options.component as () => React.JSX.Element;
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const authedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "/_authed",
    component: () => <Outlet />,
  });
  const toolRoute = createRoute({
    getParentRoute: () => authedRoute,
    path: "/admin/plugins/$key/tools/$tool",
    component: Component,
  }).update({
    id: "/admin/plugins/$key_/tools/$tool",
    path: "/admin/plugins/$key/tools/$tool",
  } as never);
  const routeTree = rootRoute.addChildren([
    authedRoute.addChildren([toolRoute]),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });

  return render(
    <QueryClientProvider client={client}>
      <mods.TooltipProvider>
        <RouterProvider router={router} />
        <mods.ConfirmHost />
      </mods.TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("Plugin tool detail schema inspector & inline tester", () => {
  test("displays inputSchema parameters, toggles raw JSON Schema, and runs read-only test call", async () => {
    const client = createTestClient();
    client.setQueryData(mods.agentKeys.list(false), []);
    client.setQueryData(mods.agentKeys.list(true), []);
    client.setQueryData(mods.pluginKeys.page(), {
      botsMayCallBack: true,
      servers: [
        {
          id: "acme-mcp",
          title: "Acme MCP",
          vendor: "custom",
          url: "https://mcp.acme.example",
          summary: "",
          docsUrl: "",
          provenance: "custom",
          hasCredential: true,
          toolsRefreshedAt: "2026-12-13T00:00:00.000Z",
          lastError: null,
          addedBy: "admin@example.com",
          dynamicClient: false,
          authScheme: null,
          tools: [
            {
              serverId: "acme-mcp",
              name: "search_docs",
              description: "检索知识库文档",
              inputSchema: {
                type: "object",
                properties: {
                  query: { type: "string", description: "检索关键词" },
                  limit: { type: "integer", description: "返回条数上限" },
                },
                required: ["query"],
              },
              ref: "acme-mcp/search_docs",
              effect: "read",
              destructive: false,
              grantedTo: [],
            },
          ],
          withdrawnGrants: [],
        },
      ],
      skills: [],
      catalogue: [],
    });

    const postBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        postBodies.push({
          url,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            latencyMs: 42,
            isError: false,
            text: "命中 2 篇文档",
            content: [{ type: "text", text: "命中 2 篇文档" }],
            images: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = renderToolDetailPage(
      client,
      "/admin/plugins/acme-mcp/tools/search_docs",
    );

    const table = await view.findByTestId("tool-schema-table");
    expect(table.textContent).toContain("query");
    expect(table.textContent).toContain("string");
    expect(table.textContent).toContain("必填");
    expect(table.textContent).toContain("检索关键词");
    expect(table.textContent).toContain("limit");
    expect(table.textContent).toContain("可选");

    // Toggle raw schema
    expect(view.queryByTestId("tool-raw-schema")).toBeNull();
    act(() => {
      fireEvent.click(view.getByTestId("tool-raw-schema-toggle"));
    });
    expect(view.getByTestId("tool-raw-schema").textContent).toContain(
      '"required"',
    );

    // Edit args and run test
    const argsInput = view.getByTestId("tool-test-args") as HTMLTextAreaElement;
    expect(argsInput.value).toContain('"query"');
    act(() => {
      fireEvent.change(argsInput, {
        target: { value: '{"query":"MCP","limit":5}' },
      });
    });
    act(() => {
      fireEvent.click(view.getByTestId("tool-test-run"));
    });

    await waitFor(() => {
      expect(view.getByTestId("tool-test-result").textContent).toContain(
        "命中 2 篇文档",
      );
    });
    expect(view.getByTestId("tool-test-latency").textContent).toBe("42 ms");
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]?.url).toContain(
      "/api/plugins/servers/acme-mcp/tools/search_docs/test",
    );
    expect(postBodies[0]?.body).toEqual({ args: { query: "MCP", limit: 5 } });
  });

  test("requires confirmation dialog before running a write/destructive tool test", async () => {
    const client = createTestClient();
    client.setQueryData(mods.agentKeys.list(false), []);
    client.setQueryData(mods.agentKeys.list(true), []);
    client.setQueryData(mods.pluginKeys.page(), {
      botsMayCallBack: true,
      servers: [
        {
          id: "acme-mcp",
          title: "Acme MCP",
          vendor: "custom",
          url: "https://mcp.acme.example",
          summary: "",
          docsUrl: "",
          provenance: "custom",
          hasCredential: true,
          toolsRefreshedAt: "2026-12-13T00:00:00.000Z",
          lastError: null,
          addedBy: "admin@example.com",
          dynamicClient: false,
          authScheme: null,
          tools: [
            {
              serverId: "acme-mcp",
              name: "delete_record",
              description: "删除远端记录",
              inputSchema: { type: "object", properties: {} },
              ref: "acme-mcp/delete_record",
              effect: "write",
              destructive: true,
              grantedTo: [],
            },
          ],
          withdrawnGrants: [],
        },
      ],
      skills: [],
      catalogue: [],
    });

    let postCount = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        postCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            latencyMs: 18,
            isError: false,
            text: "已删除",
            content: [{ type: "text", text: "已删除" }],
            images: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const view = renderToolDetailPage(
      client,
      "/admin/plugins/acme-mcp/tools/delete_record",
    );

    await view.findByTestId("tool-test-write-warning");
    act(() => {
      fireEvent.click(view.getByTestId("tool-test-run"));
    });

    // Must not call API before confirmation
    expect(postCount).toBe(0);
    const confirmBtn = await view.findByRole("button", { name: "确认运行测试" });
    act(() => {
      fireEvent.click(confirmBtn);
    });

    await waitFor(() => {
      expect(postCount).toBe(1);
      expect(view.getByTestId("tool-test-result").textContent).toContain(
        "已删除",
      );
    });
  });
});

describe("McpEnhancementsCard custom OAuth2 controls & refresh error banner", () => {
  test("displays OAuth2 refresh error banner, saves patch.oauth, and clears with oauth: null", async () => {
    const client = createTestClient();
    const initialView: McpServerEnhancementView = {
      serverId: "remote-oauth",
      transport: "streamable-http",
      customInstructions: "",
      disabledTools: [],
      customHeaderKeys: [],
      oauth: {
        authorizationUrl: "https://auth.example.com/authorize",
        tokenUrl: "https://auth.example.com/token",
        scopes: ["read"],
        clientId: "cid-1",
        hasClientSecret: true,
        hasToken: true,
        expiresAt: "2026-01-01T00:00:00.000Z",
        lastRefreshError: "OAuth2 令牌刷新失败（HTTP 401），请更新凭据或重新授权。",
        lastRefreshErrorAt: "2026-12-13T10:00:00.000Z",
      },
      lastGood: null,
      updatedAt: "2026-12-13T10:00:00.000Z",
      updatedBy: "admin@example.com",
    };
    client.setQueryData(
      mods.appPackagesKeys.mcpEnhancement("remote-oauth"),
      initialView,
    );

    const putPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        putPayloads.push(body);
        const nextView: McpServerEnhancementView =
          body.oauth === null
            ? { ...initialView, oauth: null }
            : {
                ...initialView,
                oauth: {
                  authorizationUrl: String(
                    (body.oauth as Record<string, unknown>).authorizationUrl,
                  ),
                  tokenUrl: String(
                    (body.oauth as Record<string, unknown>).tokenUrl,
                  ),
                  scopes: (body.oauth as { scopes: string[] }).scopes,
                  clientId: String(
                    (body.oauth as Record<string, unknown>).clientId,
                  ),
                  hasClientSecret: true,
                  hasToken: true,
                  expiresAt: "2027-01-01T00:00:00.000Z",
                  lastRefreshError: null,
                  lastRefreshErrorAt: null,
                },
              };
        return new Response(JSON.stringify({ enhancement: nextView }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ enhancement: initialView }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      <QueryClientProvider client={client}>
        <mods.TooltipProvider>
          <mods.McpEnhancementsCard serverId="remote-oauth" toolNames={[]} />
        </mods.TooltipProvider>
      </QueryClientProvider>,
    );

    expect(view.getByTestId("mcp-oauth-token-status").textContent).toContain(
      "已配置令牌",
    );
    expect(view.getByTestId("mcp-oauth-refresh-error").textContent).toContain(
      "HTTP 401",
    );

    // Update scopes and access token, then save
    act(() => {
      fireEvent.change(view.getByTestId("mcp-oauth-scopes"), {
        target: { value: "read write" },
      });
      fireEvent.change(view.getByTestId("mcp-oauth-access-token"), {
        target: { value: "new-token-abc" },
      });
    });
    act(() => {
      fireEvent.click(view.getByTestId("mcp-oauth-save"));
    });

    await waitFor(() => {
      expect(putPayloads).toHaveLength(1);
    });
    expect(putPayloads[0]?.oauth).toMatchObject({
      authorizationUrl: "https://auth.example.com/authorize",
      tokenUrl: "https://auth.example.com/token",
      scopes: ["read", "write"],
      clientId: "cid-1",
      accessToken: "new-token-abc",
    });
    await waitFor(() => {
      expect(view.queryByTestId("mcp-oauth-refresh-error")).toBeNull();
    });

    // Clear OAuth2 config
    act(() => {
      fireEvent.click(view.getByTestId("mcp-oauth-clear"));
    });
    await waitFor(() => {
      expect(putPayloads).toHaveLength(2);
    });
    expect(putPayloads[1]).toEqual({ oauth: null });
  });
});

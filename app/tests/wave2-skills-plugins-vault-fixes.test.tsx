import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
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
import { MotionGlobalConfig } from "motion/react";
import { useState } from "react";
import type { PluginServer, PluginsPage } from "@/lib/plugins/queries";

type Mods = {
  ConfirmHost: typeof import("@/components/ui/confirm").ConfirmHost;
  Toaster: typeof import("@/components/ui/toast").Toaster;
  TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
  resetLiveAnnouncerForTest: typeof import("@/components/ui/live-announcer").resetLiveAnnouncerForTest;
  SkillVersionsPanel: typeof import("@/components/skills/skill-versions-panel").SkillVersionsPanel;
  SkillsRoute: typeof import("@/routes/_authed/settings/skills").Route;
  BrokeredAccountRow: typeof import("@/components/plugins/brokered-account-row").BrokeredAccountRow;
  useBrokeredAccount: typeof import("@/components/plugins/brokered-account-row").useBrokeredAccount;
  ConnectedAccountDetailRoute: typeof import("@/routes/_authed/settings/connected-accounts/$key").Route;
  PluginsIndexRoute: typeof import("@/routes/_authed/admin/plugins/index").Route;
  PluginDetailRoute: typeof import("@/routes/_authed/admin/plugins/$key").Route;
  BotGrantRoute: typeof import("@/routes/_authed/admin/plugins/$key_.bots.$agentId").Route;
  ToolDetailRoute: typeof import("@/routes/_authed/admin/plugins/$key_.tools.$tool").Route;
  WebhooksPanel: typeof import("@/components/settings/webhooks-panel").WebhooksPanel;
  VaultSection: typeof import("@/components/settings/vault-section").VaultSection;
  saveSkillMutationOptions: typeof import("@/lib/plugins/mutations").saveSkillMutationOptions;
  removeSkillMutationOptions: typeof import("@/lib/plugins/mutations").removeSkillMutationOptions;
  parseMcpServersJson: typeof import("@/lib/plugins/mcp-json-import").parseMcpServersJson;
  chisaSkillKeys: typeof import("@/lib/chisa-skills").chisaSkillKeys;
  pluginKeys: typeof import("@/lib/plugins/queries").pluginKeys;
  agentKeys: typeof import("@/lib/agents/queries").agentKeys;
};

let mods: Mods;
let registeredHere = false;
const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  activeClients.push(client);
  return client;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function asFetch(
  fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return fn as unknown as typeof fetch;
}

function makePluginsData(overrides?: Partial<PluginsPage>): PluginsPage {
  return {
    servers: [],
    catalogue: [],
    skills: [],
    composioConfigured: true,
    redirectUri: "https://bot.example.com/api/plugins/oauth/callback",
    botsMayCallBack: true,
    ...overrides,
  };
}

function makeServer(overrides?: Partial<PluginServer>): PluginServer {
  return {
    id: "google-drive",
    title: "Google Drive",
    vendor: "Google",
    url: "https://mcp.google.example.com",
    summary: "读取文档",
    docsUrl: "",
    provenance: "first-party",
    hasCredential: true,
    toolsRefreshedAt: "2026-04-01T00:00:00.000Z",
    lastError: null,
    addedBy: "admin",
    dynamicClient: false,
    authScheme: null,
    autoGrantAll: false,
    tools: [
      {
        serverId: "google-drive",
        name: "tool_a",
        description: "Tool A",
        inputSchema: { type: "object", properties: {} },
        ref: "google-drive/tool_a",
        effect: "read",
        destructive: false,
        grantedTo: [],
      },
      {
        serverId: "google-drive",
        name: "tool_b",
        description: "Tool B",
        inputSchema: { type: "object", properties: {} },
        ref: "google-drive/tool_b",
        effect: "read",
        destructive: false,
        grantedTo: [],
      },
    ],
    withdrawn: [],
    ...overrides,
  };
}

beforeAll(async () => {
  MotionGlobalConfig.skipAnimations = true;
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [
    confirmMod,
    toastMod,
    tooltipMod,
    liveAnnouncerMod,
    skillVersionsMod,
    skillsRouteMod,
    brokeredMod,
    connectedDetailMod,
    pluginsIndexMod,
    pluginDetailMod,
    botGrantMod,
    toolDetailMod,
    webhooksMod,
    vaultMod,
    pluginMutationsMod,
    mcpJsonMod,
    chisaSkillsMod,
    pluginQueriesMod,
    agentQueriesMod,
  ] = await Promise.all([
    import("@/components/ui/confirm"),
    import("@/components/ui/toast"),
    import("@/components/ui/tooltip"),
    import("@/components/ui/live-announcer"),
    import("@/components/skills/skill-versions-panel"),
    import("@/routes/_authed/settings/skills"),
    import("@/components/plugins/brokered-account-row"),
    import("@/routes/_authed/settings/connected-accounts/$key"),
    import("@/routes/_authed/admin/plugins/index"),
    import("@/routes/_authed/admin/plugins/$key"),
    import("@/routes/_authed/admin/plugins/$key_.bots.$agentId"),
    import("@/routes/_authed/admin/plugins/$key_.tools.$tool"),
    import("@/components/settings/webhooks-panel"),
    import("@/components/settings/vault-section"),
    import("@/lib/plugins/mutations"),
    import("@/lib/plugins/mcp-json-import"),
    import("@/lib/chisa-skills"),
    import("@/lib/plugins/queries"),
    import("@/lib/agents/queries"),
  ]);

  mods = {
    ConfirmHost: confirmMod.ConfirmHost,
    Toaster: toastMod.Toaster,
    TooltipProvider: tooltipMod.TooltipProvider,
    resetLiveAnnouncerForTest: liveAnnouncerMod.resetLiveAnnouncerForTest,
    SkillVersionsPanel: skillVersionsMod.SkillVersionsPanel,
    SkillsRoute: skillsRouteMod.Route,
    BrokeredAccountRow: brokeredMod.BrokeredAccountRow,
    useBrokeredAccount: brokeredMod.useBrokeredAccount,
    ConnectedAccountDetailRoute: connectedDetailMod.Route,
    PluginsIndexRoute: pluginsIndexMod.Route,
    PluginDetailRoute: pluginDetailMod.Route,
    BotGrantRoute: botGrantMod.Route,
    ToolDetailRoute: toolDetailMod.Route,
    WebhooksPanel: webhooksMod.WebhooksPanel,
    VaultSection: vaultMod.VaultSection,
    saveSkillMutationOptions: pluginMutationsMod.saveSkillMutationOptions,
    removeSkillMutationOptions: pluginMutationsMod.removeSkillMutationOptions,
    parseMcpServersJson: mcpJsonMod.parseMcpServersJson,
    chisaSkillKeys: chisaSkillsMod.chisaSkillKeys,
    pluginKeys: pluginQueriesMod.pluginKeys,
    agentKeys: agentQueriesMod.agentKeys,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  mods.resetLiveAnnouncerForTest();
  globalThis.fetch = originalFetch;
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

function isSwitchDisabled(el: HTMLElement): boolean {
  return (
    el.hasAttribute("data-disabled") ||
    el.getAttribute("aria-disabled") === "true" ||
    Boolean((el as HTMLButtonElement).disabled)
  );
}

function createAuthedRouterShell(
  client: QueryClient,
  initialEntry: string,
  buildChildren: (authed: AnyRoute) => AnyRoute[],
) {
  const { ConfirmHost, Toaster, TooltipProvider } = mods;
  const rootRoute = createRootRoute({
    component: () => (
      <TooltipProvider>
        <Outlet />
        <ConfirmHost />
        <Toaster />
      </TooltipProvider>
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
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...view, router };
}

describe("Wave 2 — Skills, Plugins, Connected Accounts, Vault & Webhooks fixes", () => {
  test("P1 #24: SkillVersionsPanel renders error/retry for filesQuery.isError and disables add while pending or errored", async () => {
    const client = createTestClient();
    const pendingFiles = deferred<Response>();
    let filesAttempt = 0;
    let putCalled = false;

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      if (url.includes("/revisions")) {
        return jsonResponse({ revisions: [], currentRevisionId: null });
      }
      if (url.includes("/files")) {
        if (init?.method === "PUT") {
          putCalled = true;
          return jsonResponse({ ok: true });
        }
        filesAttempt += 1;
        if (filesAttempt === 1) {
          return pendingFiles.promise;
        }
        return jsonResponse({
          files: [
            {
              path: "templates/keep.md",
              content: "keep me",
              bytes: 7,
              sha256: "abcdef1234567890",
            },
          ],
        });
      }
      return jsonResponse({});
    });

    const view = render(
      <QueryClientProvider client={client}>
        <mods.SkillVersionsPanel readOnly={false} skillSlug="weekly-report" />
      </QueryClientProvider>,
    );

    const pathInput = view.getByTestId("skill-aux-file-path-input");
    fireEvent.change(pathInput, { target: { value: "templates/new.md" } });
    const saveBtn = view.getByTestId(
      "skill-aux-file-save-btn",
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    // Reject first attempt -> error/retry shown, save remains disabled
    await act(async () => {
      pendingFiles.resolve(jsonResponse({ error: "db down" }, 500));
    });

    await waitFor(() => {
      expect(view.getByTestId("skill-aux-files-error")).toBeTruthy();
    });
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(saveBtn);
    expect(putCalled).toBe(false);

    // Retry recovers existing files and enables save
    fireEvent.click(view.getByTestId("skill-aux-files-retry"));
    await waitFor(() => {
      expect(view.getByText("templates/keep.md")).toBeTruthy();
    });
    expect(saveBtn.disabled).toBe(false);
  });

  test("P1 #25 & #26 & P2 #61: /settings/skills undo keeps requiresTools, SkillDialog.save invalidates hub+plugins, and new slug can be cleared cleanly", async () => {
    const client = createTestClient();
    const invalidateSpy = spyOn(client, "invalidateQueries");
    const putBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/me") {
        return jsonResponse({
          user: { id: "u1", email: "a@b.com", role: "admin" },
        });
      }
      if (url === "/api/chisa-skills/hub") {
        return jsonResponse({ hub: [] });
      }
      if (url === "/api/chisa-skills" && method === "GET") {
        return jsonResponse({
          skills: [
            {
              slug: "report-bot",
              title: "周报助手",
              summary: "写周报",
              instructions: "第一步",
              mine: true,
              requiresTools: ["web_search", "email_send"],
            },
          ],
        });
      }
      if (url.startsWith("/api/chisa-skills/") && method === "DELETE") {
        return jsonResponse({ ok: true });
      }
      if (url.startsWith("/api/chisa-skills/") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        putBodies.push({ url, body });
        return jsonResponse({
          skill: {
            slug: url.split("/").pop() ?? "custom",
            title: String(body.title ?? ""),
            summary: String(body.summary ?? ""),
            instructions: String(body.instructions ?? ""),
            mine: true,
            requiresTools: (body.requiresTools as string[] | undefined) ?? [],
          },
        });
      }
      return jsonResponse({});
    });

    const SkillsComp = mods.SkillsRoute.options.component as () => React.JSX.Element;
    const view = createAuthedRouterShell(client, "/settings/skills", (authed) => [
      createRoute({
        getParentRoute: () => authed,
        path: "/settings/skills",
        component: SkillsComp,
      }),
      createRoute({
        getParentRoute: () => authed,
        path: "/admin/skills",
        component: () => <div>Admin Skills</div>,
      }),
    ]);

    await waitFor(() => {
      expect(view.getByText("周报助手")).toBeTruthy();
    });

    // P2 #61: New skill slug can be cleared cleanly once title is filled
    fireEvent.click(view.getByTestId("skill-new-btn"));
    const titleInput = (await view.findByPlaceholderText(
      "如「写周报」",
    )) as HTMLInputElement;
    const slugInput = view.getByPlaceholderText(
      "weekly-report",
    ) as HTMLInputElement;

    fireEvent.change(titleInput, { target: { value: "写周报" } });
    expect(slugInput.value).toMatch(/^skill-/);

    fireEvent.change(slugInput, { target: { value: "" } });
    expect(slugInput.value).toBe("");

    fireEvent.change(slugInput, { target: { value: "my-weekly" } });
    expect(slugInput.value).toBe("my-weekly");

    // P1 #26: SkillDialog.save invalidates chisaSkillKeys.all, hub, and pluginKeys.all
    const instructionsInput = view.getByLabelText(/方法说明/);
    fireEvent.change(instructionsInput, { target: { value: "按步骤写周报" } });
    invalidateSpy.mockClear();
    fireEvent.click(view.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(putBodies.some((item) => item.url.endsWith("/my-weekly"))).toBe(
        true,
      );
    });
    const invalidatedKeys = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { queryKey?: readonly unknown[] })?.queryKey,
    );
    expect(invalidatedKeys).toContainEqual(mods.chisaSkillKeys.all);
    expect(invalidatedKeys).toContainEqual(mods.chisaSkillKeys.hub);
    expect(invalidatedKeys).toContainEqual(mods.pluginKeys.all);

    // Close dialog to test P1 #25 Undo
    fireEvent.click(view.getByRole("button", { name: "取消" }));

    // Open dropdown menu -> click 删除… -> confirm -> click Undo
    const moreBtn = view.getByLabelText("「周报助手」的更多操作");
    fireEvent.click(moreBtn);
    const deleteMenuItem = await view.findByText("删除…");
    fireEvent.click(deleteMenuItem);
    const confirmDelete = await view.findByRole("button", { name: "删除" });
    fireEvent.click(confirmDelete);

    const undoBtn = await view.findByRole("button", { name: "撤销" });
    fireEvent.click(undoBtn);

    await waitFor(() => {
      const undoPut = putBodies.find((item) =>
        item.url.endsWith("/report-bot"),
      );
      expect(undoPut).toBeDefined();
      expect(undoPut?.body.requiresTools).toEqual(["web_search", "email_send"]);
    });
  });

  test("P1 #26: plugin skill mutations invalidate chisaSkillKeys.all and hub alongside pluginKeys.all", async () => {
    const client = createTestClient();
    const invalidateSpy = spyOn(client, "invalidateQueries");
    globalThis.fetch = asFetch(async () => jsonResponse({ ok: true }));

    const saveOpts = mods.saveSkillMutationOptions(client);
    await saveOpts.mutationFn?.(
      { slug: "s1", title: "S1", instructions: "Do it" },
      {} as never,
    );
    await saveOpts.onSettled?.(
      undefined,
      null,
      { slug: "s1", title: "S1", instructions: "Do it" },
      undefined,
      {} as never,
    );

    const saveKeys = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { queryKey?: readonly unknown[] })?.queryKey,
    );
    expect(saveKeys).toContainEqual(mods.pluginKeys.all);
    expect(saveKeys).toContainEqual(mods.chisaSkillKeys.all);
    expect(saveKeys).toContainEqual(mods.chisaSkillKeys.hub);

    invalidateSpy.mockClear();
    const removeOpts = mods.removeSkillMutationOptions(client);
    await removeOpts.mutationFn?.("s1", {} as never);
    await removeOpts.onSettled?.(undefined, null, "s1", undefined, {} as never);

    const removeKeys = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { queryKey?: readonly unknown[] })?.queryKey,
    );
    expect(removeKeys).toContainEqual(mods.pluginKeys.all);
    expect(removeKeys).toContainEqual(mods.chisaSkillKeys.all);
    expect(removeKeys).toContainEqual(mods.chisaSkillKeys.hub);
  });

  test("P1 #27 & #28: useBrokeredAccount resets submission on recheck and resets published/mutations on serverId change", async () => {
    const client = createTestClient();
    let appAProbe: string | null = null;

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/connection/confirm")) {
        return jsonResponse({ connected: false });
      }
      if (url.endsWith("/app-a/connection/recheck")) {
        appAProbe = "APP_A_PING";
        return jsonResponse({ error: "invalid key" }, 400);
      }
      if (url.endsWith("/app-a/connect")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.values) {
          return jsonResponse({
            connected: true,
            verified: false,
            probe: null,
          });
        }
        return jsonResponse({
          fields: [
            {
              name: "api_key_a",
              label: "App A Key",
              help: "Enter A key",
              required: true,
              secret: true,
            },
          ],
        });
      }
      return jsonResponse({});
    });

    function Harness({
      serverId,
      recorded,
      checkable,
      probe,
    }: {
      serverId: string;
      recorded: boolean;
      checkable: boolean;
      probe: string | null | undefined;
    }) {
      const [notice, setNotice] = useState<string | null>(null);
      const account = mods.useBrokeredAccount({
        serverId,
        brokered: true,
        configured: true,
        recorded,
        verified: false,
        verifiedAt: null,
        probe,
        checkable,
        authScheme: "API_KEY",
        returnTo: "settings",
        report: setNotice,
      });
      return (
        <div>
          <div data-testid="notice">{notice ?? ""}</div>
          <div data-testid="fields-count">{account.fields?.length ?? 0}</div>
          <button
            data-testid="req-fields"
            onClick={() => account.requestFields()}
            type="button"
          >
            req
          </button>
          <button
            data-testid="submit-fields"
            onClick={() => account.submitFields({ api_key_a: "secret-123" })}
            type="button"
          >
            submit
          </button>
          <mods.BrokeredAccountRow
            account={account}
            connectedDescription="connected"
            disconnectedDescription="disconnected"
            title={serverId === "app-a" ? "App A" : "App B"}
          />
        </div>
      );
    }

    const view = render(
      <QueryClientProvider client={client}>
        <Harness
          checkable={false}
          probe={undefined}
          recorded={false}
          serverId="app-a"
        />
      </QueryClientProvider>,
    );

    // Fetch fields for app-a and submit key (returns probe: null)
    fireEvent.click(view.getByTestId("req-fields"));
    await waitFor(() => {
      expect(view.getByTestId("fields-count").textContent).toBe("1");
    });

    fireEvent.click(view.getByTestId("submit-fields"));
    await waitFor(() => {
      expect(view.getByTestId("fields-count").textContent).toBe("1");
    });

    // Simulate connections query updating to connected + checkable: true, then click 重新检查
    view.rerender(
      <QueryClientProvider client={client}>
        <Harness
          checkable={true}
          probe={appAProbe}
          recorded={true}
          serverId="app-a"
        />
      </QueryClientProvider>,
    );

    fireEvent.click(view.getByRole("button", { name: "重新检查" }));
    await waitFor(() => {
      expect((view.getByTestId("notice").textContent ?? "").length).toBeGreaterThan(
        0,
      );
    });

    // Simulate refetched connections carrying probe: "APP_A_PING", verified: false
    view.rerender(
      <QueryClientProvider client={client}>
        <Harness
          checkable={true}
          probe={appAProbe}
          recorded={true}
          serverId="app-a"
        />
      </QueryClientProvider>,
    );

    // P1 #27: stale submission.data.probe === null must NOT hide the failed-check warning
    expect(view.container.textContent).toContain(
      "使用你的密钥验证 App A 时未通过",
    );

    // P1 #28: switching serverId without unmounting must clear published fields immediately
    view.rerender(
      <QueryClientProvider client={client}>
        <Harness
          checkable={false}
          probe={undefined}
          recorded={false}
          serverId="app-b"
        />
      </QueryClientProvider>,
    );
    expect(view.getByTestId("fields-count").textContent).toBe("0");
  });

  test("P1 #28: /settings/connected-accounts/$key resets page notice when navigating between connectors", async () => {
    const client = createTestClient();
    globalThis.fetch = asFetch(async (input) => {
      const url = String(input);
      if (url === "/api/me") {
        return jsonResponse({
          user: { id: "u1", email: "a@b.com", role: "member" },
        });
      }
      if (url === "/api/plugins") {
        return jsonResponse(
          makePluginsData({
            catalogue: [
              {
                key: "google-drive",
                title: "Google Drive",
                vendor: "Google",
                summary: "Drive",
                docsUrl: "",
                auth: "user-oauth",
                perInstance: false,
              },
              {
                key: "notion",
                title: "Notion",
                vendor: "Notion",
                summary: "Notion",
                docsUrl: "",
                auth: "user-oauth",
                perInstance: false,
              },
            ],
            servers: [
              makeServer({ id: "google-drive", title: "Google Drive" }),
              makeServer({ id: "notion", title: "Notion" }),
            ],
          }),
        );
      }
      if (url === "/api/plugins/connections") {
        return jsonResponse({ connections: [] });
      }
      if (url.includes("/google-drive/connect")) {
        return jsonResponse({ error: "drive connect failed" }, 400);
      }
      return jsonResponse({});
    });

    const Comp = mods.ConnectedAccountDetailRoute.options
      .component as () => React.JSX.Element;
    const { router, ...view } = createAuthedRouterShell(
      client,
      "/settings/connected-accounts/google-drive",
      (authed) => [
        createRoute({
          getParentRoute: () => authed,
          path: "/settings/connected-accounts/$key",
          component: Comp,
        }),
        createRoute({
          getParentRoute: () => authed,
          path: "/settings/connected-accounts",
          component: () => <div>List</div>,
        }),
      ],
    );

    const connectBtn = await view.findByRole("button", { name: /连接/ });
    fireEvent.click(connectBtn);
    const notice = await view.findByText("drive connect failed");
    expect(notice.getAttribute("role")).toBe("alert");

    await act(async () => {
      await router.navigate({
        to: "/settings/connected-accounts/$key",
        params: { key: "notion" },
      });
    });

    await waitFor(() => {
      expect(view.queryByText("drive connect failed")).toBeNull();
    });
  });

  test("P1 #29 & #30: /admin/plugins/$key clears OAuth client on cancel, never auto-registers on re-enable, and keeps Bulk Grant Dialog locked with inline error", async () => {
    const client = createTestClient();
    let serverEnabled = true;
    let oauthClientPosts = 0;
    let grantCalls = 0;
    const firstGrant = deferred<Response>();

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/plugins") {
        return jsonResponse(
          makePluginsData({
            catalogue: [
              {
                key: "google-drive",
                title: "Google Drive",
                vendor: "Google",
                summary: "Drive",
                docsUrl: "",
                auth: "user-oauth",
                perInstance: false,
              },
            ],
            servers: serverEnabled
              ? [makeServer({ id: "google-drive", hasCredential: false })]
              : [],
          }),
        );
      }
      if (url === "/api/plugins/connections") {
        return jsonResponse({ connections: [] });
      }
      if (url.startsWith("/api/agents")) {
        return jsonResponse({
          agents: [{ id: "bot-1", name: "Bot One", hasCallbackToken: true }],
        });
      }
      if (url.startsWith("/api/app-packages")) {
        return jsonResponse({ enhancement: null, packages: [] });
      }
      if (url === "/api/plugins/servers/google-drive" && method === "DELETE") {
        serverEnabled = false;
        return jsonResponse({ ok: true });
      }
      if (url === "/api/plugins/servers" && method === "POST") {
        serverEnabled = true;
        return jsonResponse({ ok: true });
      }
      if (
        url === "/api/plugins/servers/google-drive/oauth-client" &&
        method === "POST"
      ) {
        oauthClientPosts += 1;
        return jsonResponse({ ok: true });
      }
      if (url === "/api/plugins/grants" && method === "POST") {
        grantCalls += 1;
        if (grantCalls === 1) return firstGrant.promise;
        return jsonResponse({ error: "第二条授权被策略拒绝" }, 403);
      }
      return jsonResponse({});
    });

    const Comp = mods.PluginDetailRoute.options
      .component as () => React.JSX.Element;
    const view = createAuthedRouterShell(
      client,
      "/admin/plugins/google-drive",
      (authed) => [
        createRoute({
          getParentRoute: () => authed,
          path: "/admin/plugins/$key",
          component: Comp,
        }),
        createRoute({
          getParentRoute: () => authed,
          path: "/admin/plugins",
          component: () => <div>Index</div>,
        }),
      ],
    );

    // P1 #29: Open OAuth client dialog, type credentials, cancel, reopen -> must be empty
    const clientRow = await view.findByRole("button", { name: /OAuth 客户端/ });
    fireEvent.click(clientRow);

    const clientIdInput = (await view.findByLabelText(
      "客户端 ID",
    )) as HTMLInputElement;
    const clientSecretInput = view.getByLabelText(
      "客户端密钥",
    ) as HTMLInputElement;
    fireEvent.change(clientIdInput, { target: { value: "abandoned-id" } });
    fireEvent.change(clientSecretInput, {
      target: { value: "abandoned-secret" },
    });

    fireEvent.click(view.getByRole("button", { name: "取消" }));

    // Reopen -> must be cleared
    fireEvent.click(view.getByRole("button", { name: /OAuth 客户端/ }));
    expect(
      ((await view.findByLabelText("客户端 ID")) as HTMLInputElement).value,
    ).toBe("");
    expect(
      (view.getByLabelText("客户端密钥") as HTMLInputElement).value,
    ).toBe("");
    fireEvent.click(view.getByRole("button", { name: "取消" }));

    // Toggle OFF then ON -> must NOT auto-submit abandoned OAuth client
    const enableSwitch = view.getByRole("switch", {
      name: /为此部署启用/,
    });
    fireEvent.click(enableSwitch);
    const confirmRemove = await view.findByRole("button", {
      name: "关闭并移除",
    });
    fireEvent.click(confirmRemove);

    await waitFor(() => {
      expect(enableSwitch.getAttribute("aria-checked")).toBe("false");
    });

    fireEvent.click(enableSwitch);
    await waitFor(() => {
      expect(enableSwitch.getAttribute("aria-checked")).toBe("true");
    });
    expect(oauthClientPosts).toBe(0);

    // P1 #30: Bulk Grant Dialog locks Cancel while granting and shows inline error on mid-batch failure
    const openGrantBtn = await view.findByRole("button", { name: "授权工具…" });
    fireEvent.click(openGrantBtn);

    fireEvent.click(await view.findByRole("checkbox", { name: "Bot One" }));
    fireEvent.click(view.getByRole("checkbox", { name: "tool_a" }));
    fireEvent.click(view.getByRole("checkbox", { name: "tool_b" }));

    const grantBtn = view.getByRole("button", { name: "授权" });
    fireEvent.click(grantBtn);

    await waitFor(() => {
      const cancelBtn = view.getByRole("button", {
        name: "取消",
      }) as HTMLButtonElement;
      expect(cancelBtn.disabled).toBe(true);
    });

    await act(async () => {
      firstGrant.resolve(jsonResponse({ ok: true }));
    });

    await waitFor(() => {
      const inlineError = view.getByTestId("plugin-grant-dialog-error");
      expect(inlineError.textContent).toContain("第二条授权被策略拒绝");
    });
  });

  test("P1 #31: concurrent single-row grant toggles stay disabled independently on bot and tool grant screens", async () => {
    const client = createTestClient();
    const pendingByKey = new Map<string, ReturnType<typeof deferred<Response>>>();

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/plugins") {
        return jsonResponse(
          makePluginsData({
            servers: [makeServer({ id: "google-drive" })],
          }),
        );
      }
      if (url.startsWith("/api/agents")) {
        return jsonResponse({
          agents: [
            { id: "bot-1", name: "Bot One", hasCallbackToken: true },
            { id: "bot-2", name: "Bot Two", hasCallbackToken: true },
          ],
        });
      }
      if (url === "/api/plugins/grants" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          ref: string;
          agentId: string;
        };
        const d = deferred<Response>();
        pendingByKey.set(`${body.agentId}:${body.ref}`, d);
        return d.promise;
      }
      return jsonResponse({});
    });

    // 1) $key_.bots.$agentId
    const BotComp = mods.BotGrantRoute.options
      .component as () => React.JSX.Element;
    const botView = createAuthedRouterShell(
      client,
      "/admin/plugins/google-drive/bots/bot-1",
      (authed) => [
        createRoute({
          getParentRoute: () => authed,
          path: "/admin/plugins/$key/bots/$agentId",
          component: BotComp,
        }).update({
          id: "/admin/plugins/$key_/bots/$agentId",
          path: "/admin/plugins/$key/bots/$agentId",
        } as never),
      ],
    );

    const switchA = (await botView.findByRole("switch", {
      name: /tool_a/,
    })) as HTMLElement;
    const switchB = botView.getByRole("switch", {
      name: /tool_b/,
    }) as HTMLElement;

    fireEvent.click(switchA);
    fireEvent.click(switchB);

    await waitFor(() => {
      expect(isSwitchDisabled(switchA)).toBe(true);
      expect(isSwitchDisabled(switchB)).toBe(true);
    });

    await act(async () => {
      pendingByKey.get("bot-1:google-drive/tool_a")?.resolve(jsonResponse({ ok: true }));
    });
    await waitFor(() => {
      expect(isSwitchDisabled(switchA)).toBe(false);
      expect(isSwitchDisabled(switchB)).toBe(true);
    });
    await act(async () => {
      pendingByKey.get("bot-1:google-drive/tool_b")?.resolve(jsonResponse({ ok: true }));
    });

    cleanup();
    pendingByKey.clear();

    // 2) $key_.tools.$tool
    const ToolComp = mods.ToolDetailRoute.options
      .component as () => React.JSX.Element;
    const toolView = createAuthedRouterShell(
      client,
      "/admin/plugins/google-drive/tools/tool_a",
      (authed) => [
        createRoute({
          getParentRoute: () => authed,
          path: "/admin/plugins/$key/tools/$tool",
          component: ToolComp,
        }).update({
          id: "/admin/plugins/$key_/tools/$tool",
          path: "/admin/plugins/$key/tools/$tool",
        } as never),
      ],
    );

    const bot1Switch = await toolView.findByRole("switch", {
      name: /Bot One/,
    });
    const bot2Switch = toolView.getByRole("switch", {
      name: /Bot Two/,
    });

    fireEvent.click(bot1Switch);
    fireEvent.click(bot2Switch);

    await waitFor(() => {
      expect(isSwitchDisabled(bot1Switch)).toBe(true);
      expect(isSwitchDisabled(bot2Switch)).toBe(true);
    });

    await act(async () => {
      pendingByKey.get("bot-1:google-drive/tool_a")?.resolve(jsonResponse({ ok: true }));
    });
    await waitFor(() => {
      expect(isSwitchDisabled(bot1Switch)).toBe(false);
      expect(isSwitchDisabled(bot2Switch)).toBe(true);
    });
    await act(async () => {
      pendingByKey.get("bot-2:google-drive/tool_a")?.resolve(jsonResponse({ ok: true }));
    });
  });

  test("P1 #32: parseMcpServersJson normalizes fallback candidates in order for non-ASCII keys", () => {
    const chineseKey = mods.parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          高德地图: {
            url: "https://mcp.amap.com/sse",
          },
        },
      }),
    );
    expect(chineseKey.ok).toBe(true);
    if (chineseKey.ok) {
      expect(chineseKey.entries[0]?.id).toBe("mcp");
      expect(chineseKey.entries[0]?.title).toBe("高德地图");
    }

    const nonAsciiIdWithAsciiFallback = mods.parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          "amap-service": {
            id: "高德",
            url: "https://mcp.amap.com/sse",
          },
        },
      }),
    );
    expect(nonAsciiIdWithAsciiFallback.ok).toBe(true);
    if (nonAsciiIdWithAsciiFallback.ok) {
      expect(nonAsciiIdWithAsciiFallback.entries[0]?.id).toBe("amap-service");
    }
  });

  test("P2 #62: WebhooksPanel tracks busy state per row with Set<string>", async () => {
    const client = createTestClient();
    const pendingToggle = new Map<string, ReturnType<typeof deferred<Response>>>();

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/webhooks" && method === "GET") {
        return jsonResponse({
          rules: [
            {
              id: "wh-1",
              title: "规则一",
              kind: "webhook",
              agentId: "bot-1",
              instruction: "处理一",
              enabled: true,
              hasSecret: true,
              ingressPath: "/api/webhooks/in/wh-1",
              eventTypes: [],
            },
            {
              id: "wh-2",
              title: "规则二",
              kind: "webhook",
              agentId: "bot-1",
              instruction: "处理二",
              enabled: true,
              hasSecret: true,
              ingressPath: "/api/webhooks/in/wh-2",
              eventTypes: [],
            },
          ],
          quota: { used: 2, limit: 20 },
        });
      }
      if (url.startsWith("/api/webhooks/runs")) {
        return jsonResponse({
          runs: [],
          counts: {
            queued: 0,
            running: 0,
            completed: 0,
            failed: 0,
            interrupted: 0,
            cancelled: 0,
            skipped: 0,
          },
        });
      }
      if (url.startsWith("/api/agents")) {
        return jsonResponse({
          agents: [{ id: "bot-1", name: "Bot One" }],
        });
      }
      if (url.includes("/api/webhooks/wh-") && method === "PATCH") {
        const id = url.split("/api/webhooks/")[1]?.split("/")[0] ?? "";
        const d = deferred<Response>();
        pendingToggle.set(id, d);
        return d.promise;
      }
      return jsonResponse({});
    });

    const view = render(
      <QueryClientProvider client={client}>
        <mods.TooltipProvider>
          <mods.WebhooksPanel />
          <mods.ConfirmHost />
          <mods.Toaster />
        </mods.TooltipProvider>
      </QueryClientProvider>,
    );

    const switch1 = await view.findByRole("switch", { name: "停用「规则一」" });
    const switch2 = view.getByRole("switch", { name: "停用「规则二」" });

    fireEvent.click(switch1);
    fireEvent.click(switch2);

    await waitFor(() => {
      expect(isSwitchDisabled(switch1)).toBe(true);
      expect(isSwitchDisabled(switch2)).toBe(true);
    });

    await act(async () => {
      pendingToggle.get("wh-1")?.resolve(
        jsonResponse({
          rule: { id: "wh-1", enabled: false },
          cancelledRuns: 0,
        }),
      );
    });
    await waitFor(() => {
      expect(isSwitchDisabled(switch1)).toBe(false);
      expect(isSwitchDisabled(switch2)).toBe(true);
    });
    await act(async () => {
      pendingToggle.get("wh-2")?.resolve(
        jsonResponse({
          rule: { id: "wh-2", enabled: false },
          cancelledRuns: 0,
        }),
      );
    });
  });

  test("P2 #63 & #64: VaultSection SecretDialog cleans 600ms timer, disables Cancel while pending, and tracks concurrent deletes in a Set", async () => {
    const client = createTestClient();
    const saveDeferred = deferred<Response>();
    const deleteDeferreds = new Map<
      string,
      ReturnType<typeof deferred<Response>>
    >();
    let currentSecrets = [
      {
        id: "sec-a",
        name: "key_a",
        label: "密钥 A",
        domains: ["api.a.com"],
        hint: "1111",
        lastUsedAt: null,
        managedBy: null,
      },
      {
        id: "sec-b",
        name: "key_b",
        label: "密钥 B",
        domains: ["api.b.com"],
        hint: "2222",
        lastUsedAt: null,
        managedBy: null,
      },
    ];

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/vault" && method === "GET") {
        return jsonResponse({ secrets: currentSecrets });
      }
      if (url === "/api/vault" && method === "POST") {
        return saveDeferred.promise;
      }
      if (url.startsWith("/api/vault/") && method === "DELETE") {
        const id = url.split("/api/vault/")[1] ?? "";
        const d = deferred<Response>();
        deleteDeferreds.set(id, d);
        return d.promise;
      }
      return jsonResponse({});
    });

    const view = createAuthedRouterShell(client, "/settings/vault", (authed) => [
      createRoute({
        getParentRoute: () => authed,
        path: "/settings/vault",
        component: () => <mods.VaultSection />,
      }),
    ]);

    await waitFor(() => {
      expect(view.getByText("密钥 A")).toBeTruthy();
      expect(view.getByText("密钥 B")).toBeTruthy();
    });

    // P2 #63: Open SecretDialog, submit -> Cancel disabled while pending
    fireEvent.click(view.getByRole("button", { name: "添加密钥" }));
    fireEvent.change(await view.findByLabelText(/名称/), {
      target: { value: "新密钥" },
    });
    fireEvent.change(view.getByLabelText(/引用名/), {
      target: { value: "new_key" },
    });
    fireEvent.change(view.getByLabelText("只允许发往"), {
      target: { value: "api.example.com" },
    });
    fireEvent.change(view.getByLabelText(/值/), {
      target: { value: "sk-secret-value" },
    });

    fireEvent.click(view.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const cancelBtn = view.getByRole("button", {
        name: "取消",
      }) as HTMLButtonElement;
      expect(cancelBtn.disabled).toBe(true);
    });

    // Resolve save, wait for MIN_PENDING_MS so Cancel re-enables before 600ms auto-close,
    // manually close and immediately reopen -> newly opened dialog must survive past 600ms!
    await act(async () => {
      saveDeferred.resolve(jsonResponse({ ok: true }));
    });
    await waitFor(() => {
      const cancelBtn = view.getByRole("button", {
        name: "取消",
      }) as HTMLButtonElement;
      expect(cancelBtn.disabled).toBe(false);
    });
    fireEvent.click(view.getByRole("button", { name: "取消" }));
    fireEvent.click(view.getByRole("button", { name: "添加密钥" }));
    await new Promise((r) => setTimeout(r, 700));
    expect(view.getByLabelText(/名称/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "取消" }));

    // P2 #64: Concurrent deletes keep both hidden and don't resurrect each other
    fireEvent.click(view.getByLabelText("「密钥 A」的更多操作"));
    fireEvent.click(await view.findByText("删除…"));
    fireEvent.click(await view.findByRole("button", { name: "删除" }));

    await waitFor(() => {
      expect(view.queryByText("密钥 A")).toBeNull();
    });

    fireEvent.click(view.getByLabelText("「密钥 B」的更多操作"));
    fireEvent.click(await view.findByText("删除…"));
    fireEvent.click(await view.findByRole("button", { name: "删除" }));

    await waitFor(() => {
      expect(view.queryByText("密钥 A")).toBeNull();
      expect(view.queryByText("密钥 B")).toBeNull();
    });

    // Resolve A only -> B must remain hidden while B's delete is still in flight
    currentSecrets = currentSecrets.filter((s) => s.id !== "sec-a");
    await act(async () => {
      deleteDeferreds.get("sec-a")?.resolve(jsonResponse({ ok: true }));
    });
    await waitFor(() => {
      expect(view.queryByText("密钥 A")).toBeNull();
      expect(view.queryByText("密钥 B")).toBeNull();
    });

    currentSecrets = [];
    await act(async () => {
      deleteDeferreds.get("sec-b")?.resolve(jsonResponse({ ok: true }));
    });
  });

  test("P2 #65: $key_.tools.$tool guards stale in-flight testTool completion and clears error banner across tools", async () => {
    const client = createTestClient();
    const testADeferred = deferred<Response>();

    globalThis.fetch = asFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/plugins") {
        return jsonResponse(
          makePluginsData({
            servers: [makeServer({ id: "google-drive" })],
          }),
        );
      }
      if (url.startsWith("/api/agents")) {
        return jsonResponse({
          agents: [{ id: "bot-1", name: "Bot One", hasCallbackToken: true }],
        });
      }
      if (url === "/api/plugins/grants" && method === "POST") {
        return jsonResponse({ error: "Tool A 授权失败" }, 403);
      }
      if (url.includes("/tools/tool_a/test") && method === "POST") {
        return testADeferred.promise;
      }
      return jsonResponse({});
    });

    const Comp = mods.ToolDetailRoute.options
      .component as () => React.JSX.Element;
    const { router, ...view } = createAuthedRouterShell(
      client,
      "/admin/plugins/google-drive/tools/tool_a",
      (authed) => [
        createRoute({
          getParentRoute: () => authed,
          path: "/admin/plugins/$key/tools/$tool",
          component: Comp,
        }).update({
          id: "/admin/plugins/$key_/tools/$tool",
          path: "/admin/plugins/$key/tools/$tool",
        } as never),
      ],
    );

    // Trigger grant error banner + in-flight test on tool_a
    const grantSwitch = await view.findByRole("switch", { name: /Bot One/ });
    fireEvent.click(grantSwitch);
    await waitFor(() => {
      expect(view.getByText("Tool A 授权失败")).toBeTruthy();
    });

    fireEvent.click(view.getByTestId("tool-test-run"));

    // Navigate to tool_b while tool_a test is still in flight
    await act(async () => {
      await router.navigate({
        to: "/admin/plugins/$key/tools/$tool",
        params: { key: "google-drive", tool: "tool_b" },
      });
    });

    await waitFor(() => {
      expect(view.queryByText("Tool A 授权失败")).toBeNull();
    });
    expect(
      (view.getByTestId("tool-test-run") as HTMLButtonElement).disabled,
    ).toBe(false);

    // Now resolve tool_a's stale test call -> tool_b must NOT render tool_a's result
    await act(async () => {
      testADeferred.resolve(
        jsonResponse({
          ok: true,
          latencyMs: 42,
          text: "STALE_TOOL_A_OUTPUT",
          images: [],
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(view.queryByTestId("tool-test-result")).toBeNull();
    expect(view.container.textContent).not.toContain("STALE_TOOL_A_OUTPUT");
  });

  test("P2 #66: /admin/plugins does not flash 未连接 for user-oauth servers while connections query is pending", async () => {
    const client = createTestClient();
    const pendingConnections = deferred<Response>();

    globalThis.fetch = asFetch(async (input) => {
      const url = String(input);
      if (url === "/api/plugins") {
        return jsonResponse(
          makePluginsData({
            catalogue: [
              {
                key: "google-drive",
                title: "Google Drive",
                vendor: "Google",
                summary: "Drive",
                docsUrl: "",
                auth: "user-oauth",
                perInstance: false,
              },
            ],
            servers: [makeServer({ id: "google-drive" })],
          }),
        );
      }
      if (url === "/api/plugins/connections") {
        return pendingConnections.promise;
      }
      if (url.startsWith("/api/app-packages")) {
        return jsonResponse({ packages: [] });
      }
      return jsonResponse({});
    });

    const Comp = mods.PluginsIndexRoute.options
      .component as () => React.JSX.Element;
    const view = createAuthedRouterShell(client, "/admin/plugins", (authed) => [
      createRoute({
        getParentRoute: () => authed,
        path: "/admin/plugins/",
        component: Comp,
      }),
      createRoute({
        getParentRoute: () => authed,
        path: "/admin/plugins/$key",
        component: () => <div>Detail</div>,
      }),
    ]);

    const row = await view.findByTestId("plugin-google-drive");
    expect(row.textContent).toContain("读取中…");
    expect(row.textContent).not.toContain("未连接");

    await act(async () => {
      pendingConnections.resolve(
        jsonResponse({
          connections: [
            {
              serverId: "google-drive",
              connectedAt: "2026-04-01T00:00:00.000Z",
              scope: "drive.readonly",
            },
          ],
        }),
      );
    });

    await waitFor(() => {
      expect(row.textContent).toContain("2 个工具");
      expect(row.textContent).not.toContain("读取中…");
    });
  });
});

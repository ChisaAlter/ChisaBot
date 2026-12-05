import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
import { PcEnvironmentPill } from "@/components/layout/account-menu";
import { UpdatesScreen } from "@/components/system-update/updates-screen";
import { resetToastsForTest } from "@/components/ui/toast";
import { authKeys } from "@/lib/auth/keys";
import {
  type DeploymentCapabilities,
  deploymentKeys,
} from "@/lib/deployment/queries";
import type {
  LocalMigrationProgressEvent,
  LocalMigrationResult,
  LocalMigrationSelection,
  LocalMigrationSummary,
  PcBridge,
  PcEnvironmentProfile,
  PcLocalState,
} from "@/lib/pc-bridge";
import { ComputersPage } from "@/routes/_authed/admin/computers";
import { SystemUpdatePage } from "@/routes/_authed/admin/system-update";
import { OnboardingPage } from "@/routes/_authed/onboarding";
import { ConnectionSettingsPage } from "@/routes/_authed/settings/connection";
import { settleReactWork } from "./settle-react-work";

let server: Server;
let serverPort = 0;

let lastModelTestBody: Record<string, unknown> | null = null;
let lastModelSaveBody: Record<string, unknown> | null = null;
let serverDeploymentMode: "desktop-local" | "server" = "server";
const requestedPaths: string[] = [];

function basePcState(overrides: Partial<PcLocalState> = {}): PcLocalState {
  return {
    version: "0.2.0",
    platform: "linux",
    hostname: "dev-workstation",
    serverUrl: "http://127.0.0.1:18431",
    deviceId: "dev-local-1",
    agentState: "online",
    statusText: "在线",
    tokenProtected: true,
    localPaused: false,
    forceLocalApproval: false,
    autoStart: false,
    startHidden: false,
    ...overrides,
  };
}

function createBridgeMock(opts: {
  state: PcLocalState;
  profiles?: PcEnvironmentProfile[];
  activeProfileId?: string;
  summary?: LocalMigrationSummary;
  onSwitch?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onDelete?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onOpenLauncher?: (mode?: "choose" | "cloud" | "vps") => Promise<boolean>;
  onOpenVpsWizard?: (opts?: { fromLocal?: boolean }) => Promise<boolean>;
  onOpenLocalDataDir?: () => Promise<boolean>;
  onRunMigration?: (
    input: { targetProfileId: string; selection: LocalMigrationSelection },
    emit: (ev: LocalMigrationProgressEvent) => void,
  ) => Promise<LocalMigrationResult>;
}): {
  bridge: PcBridge;
  emitChange: () => void;
  setState: (next: PcLocalState) => void;
} {
  let currentState = opts.state;
  const changeListeners = new Set<() => void>();
  const migrationListeners = new Set<
    (ev: LocalMigrationProgressEvent) => void
  >();

  const emitProgress = (ev: LocalMigrationProgressEvent) => {
    for (const listener of migrationListeners) listener(ev);
  };

  const bridge: PcBridge = {
    state: async () => currentState,
    setLocal: async () => currentState,
    pickFolders: async () => [],
    logout: async () => true,
    onChange: (cb) => {
      changeListeners.add(cb);
      return () => {
        changeListeners.delete(cb);
      };
    },
    listProfiles: async () => ({
      activeProfileId:
        opts.activeProfileId ?? currentState.activeProfileId ?? "",
      profiles: opts.profiles ?? [],
    }),
    switchProfile: async (profileId) =>
      opts.onSwitch ? opts.onSwitch(profileId) : { ok: true },
    deleteProfile: async (profileId) =>
      opts.onDelete ? opts.onDelete(profileId) : { ok: true },
    openLauncher: async (mode) =>
      opts.onOpenLauncher ? opts.onOpenLauncher(mode) : true,
    openVpsWizard: async (wizardOpts) =>
      opts.onOpenVpsWizard ? opts.onOpenVpsWizard(wizardOpts) : true,
    openLocalDataDir: async () =>
      opts.onOpenLocalDataDir ? opts.onOpenLocalDataDir() : true,
    migrationSummary: async () =>
      opts.summary ?? {
        bots: [],
        modelConfigured: false,
        pooledKeyCount: 0,
        hasUserInstructions: false,
      },
    runMigration: async (input) =>
      opts.onRunMigration
        ? opts.onRunMigration(input, emitProgress)
        : {
            ok: true,
            migratedModel: input.selection.migrateModel,
            migratedInstructions: input.selection.migrateInstructions,
            bots: input.selection.bots.map((b) => ({
              botId: b.botId,
              ok: true,
              importedBotId: `cloud-${b.botId}`,
            })),
            errors: [],
          },
    onMigrationProgress: (cb) => {
      migrationListeners.add(cb);
      return () => {
        migrationListeners.delete(cb);
      };
    },
  };

  return {
    bridge,
    emitChange: () => {
      for (const listener of changeListeners) listener();
    },
    setState: (next) => {
      currentState = next;
    },
  };
}

async function renderInRouter(
  node: ReactNode,
  opts: {
    initialPath?: string;
    capabilities?: DeploymentCapabilities;
    adminUser?: boolean;
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (opts.capabilities) {
    queryClient.setQueryData(deploymentKeys.capabilities(), opts.capabilities);
  }
  if (opts.adminUser) {
    queryClient.setQueryData(authKeys.currentUser(), {
      id: "local-admin",
      email: "local@chisabot.local",
      name: "本机管理员",
      role: "admin",
      onboarding: null,
    });
  }
  const initialPath = opts.initialPath ?? "/settings/connection";

  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div>{"home-page"}</div>,
  });
  const connectionRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/connection",
    component: () =>
      initialPath === "/settings/connection" ? (
        node
      ) : (
        <div>{"connection-route"}</div>
      ),
  });
  const devicesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/devices",
    component: () => <div>{"devices-route"}</div>,
  });
  const updatesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/updates",
    component: () =>
      initialPath === "/settings/updates" ? node : <div>{"updates-route"}</div>,
  });
  const computersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/computers",
    component: () =>
      initialPath === "/admin/computers" ? (
        node
      ) : (
        <div>{"computers-route"}</div>
      ),
  });
  const systemUpdateRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/system-update",
    component: () =>
      initialPath === "/admin/system-update" ? (
        node
      ) : (
        <div>{"system-update-route"}</div>
      ),
  });
  const onboardingRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/onboarding",
    component: () =>
      initialPath === "/onboarding" ? node : <div>{"onboarding-route"}</div>,
  });
  const pillRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/pill-host",
    component: () => node,
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([
      homeRoute,
      connectionRoute,
      devicesRoute,
      updatesRoute,
      computersRoute,
      systemUpdateRoute,
      onboardingRoute,
      pillRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  await router.load();
  const view = render(<RouterProvider router={router} />);
  return { router, queryClient, ...view };
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    requestedPaths.push(urlPath);
    let jsonBody: Record<string, unknown> | null = null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      jsonBody = rawBody
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : null;
    }

    const send = (status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
      });
      res.end(body);
    };

    if (urlPath === "/api/capabilities") {
      send(200, {
        deploymentMode: serverDeploymentMode,
        computerAvailable: serverDeploymentMode === "server",
        updaterAvailable: serverDeploymentMode === "server",
        generativeUi: true,
        extras: [],
      });
      return;
    }
    if (urlPath === "/api/admin/model-settings/test" && req.method === "POST") {
      lastModelTestBody = jsonBody;
      send(200, { ok: true, message: "连接正常", latencyMs: 128 });
      return;
    }
    if (urlPath === "/api/admin/model-settings" && req.method === "PUT") {
      lastModelSaveBody = jsonBody;
      send(200, {
        config: {
          provider: jsonBody?.provider ?? "openai",
          model: jsonBody?.model ?? "gpt-4o",
          baseUrl: jsonBody?.baseUrl ?? "https://api.openai.com/v1",
          useApiKey: jsonBody?.useApiKey ?? true,
          hasApiKey: Boolean(jsonBody?.apiKey),
          source: "saved",
        },
      });
      return;
    }
    if (urlPath === "/api/agents") {
      send(200, { agents: [] });
      return;
    }
    if (urlPath === "/api/version") {
      send(200, { version: "0.2.0", buildId: "local-1" });
      return;
    }
    send(200, { ok: true });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      serverPort = (server.address() as AddressInfo).port;
      resolve();
    });
  });
  GlobalRegistrator.register({ url: `http://127.0.0.1:${serverPort}/` });
});

afterEach(async () => {
  cleanup();
  await settleReactWork();
  resetToastsForTest();
  delete (window as { chisabotPC?: PcBridge }).chisabotPC;
  lastModelTestBody = null;
  lastModelSaveBody = null;
  serverDeploymentMode = "server";
  requestedPaths.length = 0;
});

afterAll(async () => {
  await settleReactWork();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await GlobalRegistrator.unregister();
});

describe("ConnectionSettingsPage (/settings/connection)", () => {
  test("renders Local Mode details, opens data dir, launcher, and VPS wizard with fromLocal=true", async () => {
    let openedDataDir = 0;
    let launcherMode: string | undefined;
    let wizardOpts: { fromLocal?: boolean } | undefined;

    const { bridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "local",
        deploymentKind: "local",
        profileName: "本机桌面环境",
        localServer: {
          status: "ready",
          port: 18431,
          dataDir: "/home/alice/.config/chisabot/local-data",
          diskBytes: 15_728_640,
        },
      }),
      profiles: [
        {
          id: "local",
          kind: "local",
          name: "本机桌面环境",
          isActive: true,
        },
      ],
      onOpenLocalDataDir: async () => {
        openedDataDir += 1;
        return true;
      },
      onOpenLauncher: async (mode) => {
        launcherMode = mode;
        return true;
      },
      onOpenVpsWizard: async (opts) => {
        wizardOpts = opts;
        return true;
      },
    });
    window.chisabotPC = bridge;

    const view = await renderInRouter(<ConnectionSettingsPage />, {
      capabilities: {
        deploymentMode: "desktop-local",
        computerAvailable: false,
        updaterAvailable: false,
        generativeUi: true,
        extras: [],
      },
    });

    await waitFor(() => {
      expect(view.getAllByText("本地模式").length).toBeGreaterThan(0);
    });
    expect(view.getAllByText("本机桌面环境").length).toBeGreaterThan(0);
    expect(view.getByText(/127\.0\.0\.1:18431/)).toBeTruthy();
    expect(
      view.getByText(/\/home\/alice\/\.config\/chisabot\/local-data/),
    ).toBeTruthy();
    expect(view.getByText(/15\.0 MB/)).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "打开数据目录" }));
    fireEvent.click(view.getByRole("button", { name: "连接已有服务器" }));
    fireEvent.click(view.getByRole("button", { name: "一键部署新 VPS" }));

    await waitFor(() => {
      expect(openedDataDir).toBe(1);
      expect(launcherMode).toBe("cloud");
      expect(wizardOpts).toEqual({ fromLocal: true });
    });

    // Local profile cannot be deleted
    expect(view.queryByRole("button", { name: /删除/ })).toBeNull();
  });

  test("renders Cloud HTTPS view with server URL and openVpsWizard(fromLocal=false)", async () => {
    let wizardOpts: { fromLocal?: boolean } | undefined;
    const { bridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "vps:prod",
        deploymentKind: "cloud-https",
        profileName: "东京生产服",
        serverUrl: "https://bot.example.com",
      }),
      profiles: [
        { id: "local", kind: "local", name: "本地模式", isActive: false },
        {
          id: "vps:prod",
          kind: "cloud-https",
          name: "东京生产服",
          serverUrl: "https://bot.example.com",
          username: "alice",
          isActive: true,
        },
      ],
      onOpenVpsWizard: async (opts) => {
        wizardOpts = opts;
        return true;
      },
    });
    window.chisabotPC = bridge;

    const view = await renderInRouter(<ConnectionSettingsPage />);

    await waitFor(() => {
      expect(view.getAllByText("云端 VPS · HTTPS").length).toBeGreaterThan(0);
    });
    expect(view.getAllByText("东京生产服").length).toBeGreaterThan(0);
    expect(view.getByText(/https:\/\/bot\.example\.com/)).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "一键部署新 VPS" }));
    await waitFor(() => {
      expect(wizardOpts).toEqual({ fromLocal: false });
    });
  });

  test("renders Cloud SSH Tunnel view with tunnel state and local forwarding port", async () => {
    const { bridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "vps:ssh-sg",
        deploymentKind: "cloud-ssh",
        profileName: "新加坡纯 IP 服务器",
        sshTunnel: {
          state: "connected",
          host: "203.0.113.10",
          localPort: 19432,
        },
      }),
      profiles: [
        { id: "local", kind: "local", name: "本地模式", isActive: false },
        {
          id: "vps:ssh-sg",
          kind: "cloud-ssh",
          name: "新加坡纯 IP 服务器",
          sshHost: "203.0.113.10",
          sshPort: 2222,
          sshUsername: "ubuntu",
          isActive: true,
        },
      ],
    });
    window.chisabotPC = bridge;

    const view = await renderInRouter(<ConnectionSettingsPage />);

    await waitFor(() => {
      expect(view.getAllByText("云端 VPS · SSH 隧道").length).toBeGreaterThan(
        0,
      );
      expect(view.getByText(/ubuntu@203\.0\.113\.10:2222/)).toBeTruthy();
    });
    expect(view.getAllByText("已连接").length).toBeGreaterThan(0);
    expect(view.getAllByText(/203\.0\.113\.10/).length).toBeGreaterThan(0);
    expect(view.getAllByText(/19432/).length).toBeGreaterThan(0);
  });

  test("switches profiles and deletes inactive cloud profile via confirmation dialog", async () => {
    const switched: string[] = [];
    const deleted: string[] = [];
    let profiles: PcEnvironmentProfile[] = [
      { id: "local", kind: "local", name: "本地模式", isActive: true },
      {
        id: "vps:staging",
        kind: "cloud-https",
        name: "测试 VPS",
        serverUrl: "https://staging.example.com",
        isActive: false,
      },
    ];

    const { bridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "local",
        deploymentKind: "local",
        profileName: "本地模式",
        localServer: { status: "ready", port: 18431 },
      }),
      profiles,
      onSwitch: async (id) => {
        switched.push(id);
        return { ok: true };
      },
      onDelete: async (id) => {
        deleted.push(id);
        profiles = profiles.filter((p) => p.id !== id);
        return { ok: true };
      },
    });
    bridge.listProfiles = async () => ({
      activeProfileId: "local",
      profiles,
    });
    window.chisabotPC = bridge;

    const view = await renderInRouter(<ConnectionSettingsPage />);

    await waitFor(() => {
      expect(view.getByTestId("env-profile-vps:staging")).toBeTruthy();
    });

    // Switch to staging VPS
    fireEvent.click(view.getByRole("button", { name: "切换" }));
    await waitFor(() => {
      expect(switched).toEqual(["vps:staging"]);
      expect(
        (
          view.getByRole("button", {
            name: "删除 测试 VPS",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });

    // Delete inactive cloud profile
    fireEvent.click(view.getByRole("button", { name: "删除 测试 VPS" }));
    await waitFor(() => {
      expect(view.getByText("删除运行环境「测试 VPS」？")).toBeTruthy();
    });
    fireEvent.click(view.getByTestId("env-delete-confirm"));
    await waitFor(() => {
      expect(deleted).toEqual(["vps:staging"]);
      expect(view.queryByTestId("env-profile-vps:staging") === null).toBe(true);
    });
  });

  test("opens migration dialog, loads summary, adjusts selections, streams progress, and renders result", async () => {
    let capturedRun: {
      targetProfileId: string;
      selection: LocalMigrationSelection;
    } | null = null;

    const { bridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "local",
        deploymentKind: "local",
        profileName: "本地模式",
        localServer: { status: "ready", port: 18431 },
      }),
      profiles: [
        { id: "local", kind: "local", name: "本地模式", isActive: true },
        {
          id: "vps:cloud-1",
          kind: "cloud-ssh",
          name: "我的云端主机",
          sshHost: "198.51.100.20",
          isActive: false,
        },
      ],
      summary: {
        bots: [
          {
            id: "bot-alpha",
            name: "研发助手",
            title: "全栈工程师",
            skillCount: 3,
            memoryCount: 12,
            scheduleCount: 2,
          },
          {
            id: "bot-beta",
            name: "日程管家",
            skillCount: 1,
            memoryCount: 4,
            scheduleCount: 1,
          },
        ],
        modelConfigured: true,
        modelProvider: "openai",
        modelName: "gpt-4o",
        pooledKeyCount: 2,
        hasUserInstructions: true,
      },
      onRunMigration: async (input, emit) => {
        capturedRun = input;
        emit({
          phase: "model",
          label: "迁移主模型配置",
          status: "running",
          completed: 0,
          total: 2,
        });
        emit({
          phase: "model",
          label: "迁移主模型配置",
          status: "done",
          completed: 1,
          total: 2,
        });
        emit({
          phase: "bot",
          itemId: "bot-alpha",
          label: "迁移机器人：研发助手",
          status: "done",
          completed: 2,
          total: 2,
        });
        return {
          ok: true,
          migratedModel: input.selection.migrateModel,
          migratedInstructions: input.selection.migrateInstructions,
          bots: input.selection.bots.map((b) => ({
            botId: b.botId,
            ok: true,
            importedBotId: `cloud-${b.botId}`,
          })),
          errors: [],
        };
      },
    });
    window.chisabotPC = bridge;

    const view = await renderInRouter(<ConnectionSettingsPage />);

    await waitFor(() => {
      expect(
        view.getByRole("button", { name: "迁移本地配置与机器人到云端…" }),
      ).toBeTruthy();
    });

    fireEvent.click(
      view.getByRole("button", { name: "迁移本地配置与机器人到云端…" }),
    );

    await waitFor(() => {
      expect(view.getByTestId("local-migration-dialog")).toBeTruthy();
      expect(view.getByText("研发助手")).toBeTruthy();
      expect(view.getByText("日程管家")).toBeTruthy();
    });

    // Clear note about native confirmation for API keys
    expect(view.getByText(/弹出本机确认窗口/)).toBeTruthy();

    // Uncheck bot-beta and user instructions
    fireEvent.click(view.getByTestId("migration-opt-instructions"));
    fireEvent.click(view.getByTestId("migration-opt-bot-bot-beta"));

    await act(async () => {
      fireEvent.click(view.getByTestId("migration-run-button"));
    });

    await waitFor(() => {
      expect(capturedRun).toEqual({
        targetProfileId: "vps:cloud-1",
        selection: {
          migrateModel: true,
          migrateInstructions: false,
          bots: [{ botId: "bot-alpha", name: "研发助手" }],
        },
      });
      expect(view.getByTestId("migration-progress-list")).toBeTruthy();
      expect(view.getByText("迁移机器人：研发助手")).toBeTruthy();
      expect(view.getByTestId("migration-result-summary")).toBeTruthy();
      expect(view.getByText("迁移已完成")).toBeTruthy();
    });
  });

  test("refreshes profiles on bridge.onChange even when activeProfileId stays local", async () => {
    let profiles: PcEnvironmentProfile[] = [
      { id: "local", kind: "local", name: "本地模式", isActive: true },
    ];
    const { bridge, emitChange } = createBridgeMock({
      state: basePcState({
        activeProfileId: "local",
        deploymentKind: "local",
        profileName: "本地模式",
        localServer: { status: "ready", port: 18431 },
      }),
      profiles,
    });
    bridge.listProfiles = async () => ({
      activeProfileId: "local",
      profiles,
    });
    window.chisabotPC = bridge;

    const view = await renderInRouter(<ConnectionSettingsPage />);
    await waitFor(() => {
      expect(view.getByTestId("env-profile-local")).toBeTruthy();
    });
    expect(view.queryByText("本地数据迁移到云端")).toBeNull();

    profiles = [
      ...profiles,
      {
        id: "vps:new-cloud",
        kind: "cloud-ssh",
        name: "刚部署的云端 VPS",
        sshHost: "198.51.100.88",
        isActive: false,
      },
    ];
    await act(async () => {
      emitChange();
    });

    await waitFor(() => {
      expect(view.getByTestId("env-profile-vps:new-cloud")).toBeTruthy();
      expect(view.getByText("本地数据迁移到云端")).toBeTruthy();
    });
  });

  test("renders deduplicated partial failure error without raw bot UUID duplication", async () => {
    const { bridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "local",
        deploymentKind: "local",
        profileName: "本地模式",
        localServer: { status: "ready", port: 18431 },
      }),
      profiles: [
        { id: "local", kind: "local", name: "本地模式", isActive: true },
        {
          id: "vps:cloud-1",
          kind: "cloud-https",
          name: "云端服",
          serverUrl: "https://cloud.example.com",
          isActive: false,
        },
      ],
      summary: {
        bots: [
          {
            id: "bot-uuid-999",
            name: "研发助手",
            skillCount: 1,
            memoryCount: 3,
            scheduleCount: 0,
          },
        ],
        modelConfigured: false,
        pooledKeyCount: 0,
        hasUserInstructions: false,
      },
      onRunMigration: async () => ({
        ok: false,
        migratedModel: false,
        migratedInstructions: false,
        bots: [{ botId: "bot-uuid-999", ok: false, error: "远端超时" }],
        errors: ["机器人「研发助手」迁移失败：远端超时"],
      }),
    });
    window.chisabotPC = bridge;

    const view = await renderInRouter(<ConnectionSettingsPage />);
    await waitFor(() => {
      expect(
        view.getByRole("button", { name: "迁移本地配置与机器人到云端…" }),
      ).toBeTruthy();
    });
    fireEvent.click(
      view.getByRole("button", { name: "迁移本地配置与机器人到云端…" }),
    );
    await waitFor(() => {
      expect(view.getByText(/另有 3 条私有记忆，默认不迁移/)).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(view.getByTestId("migration-run-button"));
    });
    await waitFor(() => {
      const alert = view.getByRole("alert");
      expect(alert.textContent).toContain(
        "机器人「研发助手」迁移失败：远端超时",
      );
      expect(alert.textContent).not.toContain("bot-uuid-999");
    });
  });

  test("renders graceful browser fallback when window.chisabotPC is absent", async () => {
    const view = await renderInRouter(<ConnectionSettingsPage />, {
      capabilities: {
        deploymentMode: "server",
        computerAvailable: true,
        updaterAvailable: true,
        generativeUi: true,
        extras: [],
      },
    });

    await waitFor(() => {
      expect(view.getByText("云端服务器（网页端）")).toBeTruthy();
    });
    expect(view.getByText("下载 ChisaBot 桌面客户端")).toBeTruthy();
    expect(view.queryByText("运行环境列表")).toBeNull();
    expect(view.queryByText("本地数据迁移到云端")).toBeNull();
  });
});

describe("PcEnvironmentPill in sidebar footer", () => {
  test("renders compact pill linking to /settings/connection only when deploymentKind is present", async () => {
    const browserView = await renderInRouter(<PcEnvironmentPill />, {
      initialPath: "/pill-host",
    });
    expect(browserView.queryByTestId("pc-env-pill")).toBeNull();
    cleanup();

    const { bridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "local",
        deploymentKind: "local",
        profileName: "本机桌面环境",
      }),
    });
    window.chisabotPC = bridge;

    const localView = await renderInRouter(<PcEnvironmentPill />, {
      initialPath: "/pill-host",
    });
    await waitFor(() => {
      const pill = localView.getByTestId("pc-env-pill");
      expect(pill.textContent).toContain("本地模式");
      expect(pill.getAttribute("href")).toBe("/settings/connection");
    });
    cleanup();

    const { bridge: sshBridge } = createBridgeMock({
      state: basePcState({
        activeProfileId: "vps:tokyo",
        deploymentKind: "cloud-ssh",
        profileName: "东京 SSH 节点",
        sshTunnel: {
          state: "connected",
          host: "203.0.113.5",
          localPort: 19431,
        },
      }),
    });
    window.chisabotPC = sshBridge;

    const sshView = await renderInRouter(<PcEnvironmentPill />, {
      initialPath: "/pill-host",
    });
    await waitFor(() => {
      const pill = sshView.getByTestId("pc-env-pill");
      expect(pill.textContent).toContain("东京 SSH 节点");
      expect(pill.getAttribute("href")).toBe("/settings/connection");
    });
  });
});

describe("Desktop-local onboarding & cloud-only admin notices", () => {
  test("admin/computers, admin/system-update, and settings/updates show desktop-local notices without firing cloud admin queries", async () => {
    serverDeploymentMode = "desktop-local";

    // Render without pre-seeded capabilities to verify pending-frame gating fires ZERO /api/admin/computers requests
    const computersView = await renderInRouter(<ComputersPage />, {
      initialPath: "/admin/computers",
      adminUser: true,
    });
    await waitFor(() => {
      expect(computersView.getByTestId("computers-local-notice")).toBeTruthy();
    });
    expect(
      computersView
        .getByRole("button", { name: "部署到 VPS" })
        .getAttribute("href"),
    ).toBe("/settings/connection");
    expect(requestedPaths).not.toContain("/api/admin/computers");
    cleanup();

    // Render /settings/updates (Settings sidebar target) as admin without pre-seeded capabilities
    requestedPaths.length = 0;
    const settingsUpdatesView = await renderInRouter(<UpdatesScreen />, {
      initialPath: "/settings/updates",
      adminUser: true,
    });
    await waitFor(() => {
      expect(
        settingsUpdatesView.getByTestId("system-update-local-notice"),
      ).toBeTruthy();
    });
    expect(
      settingsUpdatesView
        .getByRole("button", { name: "部署到 VPS" })
        .getAttribute("href"),
    ).toBe("/settings/connection");
    expect(settingsUpdatesView.getByText("端侧诊断日志")).toBeTruthy();
    expect(
      settingsUpdatesView.queryByRole("button", { name: "检查服务端更新" }),
    ).toBeNull();
    expect(requestedPaths).not.toContain("/api/admin/system-update");
    cleanup();

    // Legacy /admin/system-update shares the same UpdatesScreen guard
    requestedPaths.length = 0;
    const updateView = await renderInRouter(<SystemUpdatePage />, {
      initialPath: "/admin/system-update",
      adminUser: true,
    });
    await waitFor(() => {
      expect(updateView.getByTestId("system-update-local-notice")).toBeTruthy();
    });
    expect(requestedPaths).not.toContain("/api/admin/system-update");
  });

  test("onboarding adapts Step 2 copy and adds first-model setup step in desktop-local mode", async () => {
    serverDeploymentMode = "desktop-local";
    const view = await renderInRouter(<OnboardingPage />, {
      initialPath: "/onboarding",
      capabilities: {
        deploymentMode: "desktop-local",
        computerAvailable: false,
        updaterAvailable: false,
        generativeUi: true,
        extras: [],
      },
    });

    // Step 0 -> Step 1
    fireEvent.click(view.getByRole("button", { name: "继续" }));
    await waitFor(() => {
      expect(view.getByText("助手已连接你的本机电脑")).toBeTruthy();
    });

    // Step 1 -> Step 2 (first model setup)
    fireEvent.click(view.getByRole("button", { name: "继续" }));
    await waitFor(() => {
      expect(view.getByText("配置你的第一个模型")).toBeTruthy();
    });

    // Switch to Ollama preset (no API key required) and test connection
    fireEvent.click(view.getByTestId("onboarding-preset-ollama"));
    fireEvent.click(view.getByRole("button", { name: "测试连接" }));

    await waitFor(() => {
      expect(lastModelTestBody).toMatchObject({
        provider: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen2.5:14b",
        useApiKey: false,
      });
      expect(
        view.getByTestId("onboarding-model-feedback").textContent,
      ).toContain("连接正常");
    });

    // Save & continue -> advances to Roster step
    fireEvent.click(view.getByRole("button", { name: "保存并继续" }));
    await waitFor(() => {
      expect(lastModelSaveBody).toMatchObject({
        provider: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen2.5:14b",
        useApiKey: false,
      });
      expect(view.getByText("从各种代理中选择或创建自己的")).toBeTruthy();
    });
  });

  test("onboarding supports skipping model setup in desktop-local mode and keeps server copy in server mode", async () => {
    serverDeploymentMode = "desktop-local";
    const localView = await renderInRouter(<OnboardingPage />, {
      initialPath: "/onboarding",
      capabilities: {
        deploymentMode: "desktop-local",
        computerAvailable: false,
        updaterAvailable: false,
        generativeUi: true,
        extras: [],
      },
    });

    fireEvent.click(localView.getByRole("button", { name: "继续" }));
    await waitFor(() => {
      expect(localView.getByText("助手已连接你的本机电脑")).toBeTruthy();
    });
    fireEvent.click(localView.getByRole("button", { name: "继续" }));
    await waitFor(() => {
      expect(localView.getByText("配置你的第一个模型")).toBeTruthy();
    });
    fireEvent.click(
      localView.getByRole("button", { name: "稍后在设置中配置" }),
    );
    await waitFor(() => {
      expect(localView.getByText("从各种代理中选择或创建自己的")).toBeTruthy();
    });
    expect(lastModelSaveBody).toBeNull();
    cleanup();

    serverDeploymentMode = "server";
    const serverView = await renderInRouter(<OnboardingPage />, {
      initialPath: "/onboarding",
      capabilities: {
        deploymentMode: "server",
        computerAvailable: true,
        updaterAvailable: true,
        generativeUi: true,
        extras: [],
      },
    });
    fireEvent.click(serverView.getByRole("button", { name: "继续" }));
    await waitFor(() => {
      expect(serverView.getByText("每个机器人都有自己的计算机")).toBeTruthy();
    });
    fireEvent.click(serverView.getByRole("button", { name: "继续" }));
    await waitFor(() => {
      expect(serverView.getByText("从各种代理中选择或创建自己的")).toBeTruthy();
    });
  });
});

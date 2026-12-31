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
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import type { GlobalAgentCoreSettingsView } from "@/lib/agent-core/queries";
import { mdCache } from "@/lib/chat/md-cache";
import {
  cachedTranscript,
  rememberTranscript,
} from "@/lib/conversations/transcript-cache";
import { deploymentKeys } from "@/lib/deployment/queries";
import { resetEnvironmentClientState } from "@/lib/deployment/reset-environment-state";
import {
  formatRuntimeEndpointHost,
  resolveRuntimeMode,
} from "@/lib/deployment/runtime-mode";
import type { DesktopWindowBridge } from "@/lib/desktop-window";
import type {
  PcBridge,
  PcEnvironmentProfile,
  PcLocalState,
} from "@/lib/pc-bridge";
import {
  mergeWithLocalFallbackProfile,
  shouldShowLocalMigrationSection,
} from "@/routes/_authed/settings/connection";

let GlassTopBar: typeof import("@/components/layout/glass-topbar").GlassTopBar;
let ChatWindowControls: typeof import("@/components/layout/glass-topbar").ChatWindowControls;
let AccountMenu: typeof import("@/components/layout/account-menu").AccountMenu;
let SidebarRuntimeModeBar: typeof import("@/components/layout/runtime-mode-indicator").SidebarRuntimeModeBar;
let SidebarProvider: typeof import("@/components/ui/sidebar").SidebarProvider;
let ThemeProvider: typeof import("@/components/theme-provider").ThemeProvider;
let TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
let ConnectionSettingsPage: ComponentType;
let GlobalCoreSummary: typeof import("@/components/agent-providers/global-core-summary").GlobalCoreSummary;
let ClientUpdateSection: typeof import("@/components/settings/client-update-section").ClientUpdateSection;

let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function makePcState(overrides: Partial<PcLocalState> = {}): PcLocalState {
  return {
    version: "0.1.219",
    platform: "win32",
    hostname: "dev-pc",
    serverUrl: "https://ayase.cn:8443",
    deviceId: "dev-1",
    agentState: "online",
    statusText: "已连接",
    tokenProtected: true,
    localPaused: false,
    forceLocalApproval: false,
    autoStart: false,
    startHidden: false,
    activeProfileId: "vps:default",
    deploymentKind: "cloud-https",
    profileName: "ayase.cn:8443",
    ...overrides,
  };
}

function makePcBridge(options: {
  state: PcLocalState;
  profiles?: PcEnvironmentProfile[];
  onSwitch?: (profileId: string) => Promise<{ ok: boolean; error?: string }>;
  onOpenLauncher?: (mode?: "choose" | "cloud" | "vps") => Promise<boolean>;
}): PcBridge {
  const listeners = new Set<() => void>();
  return {
    state: async () => options.state,
    setLocal: async () => options.state,
    pickFolders: async () => [],
    logout: async () => true,
    listProfiles: async () => ({
      activeProfileId: options.state.activeProfileId ?? "",
      profiles: options.profiles ?? [],
    }),
    switchProfile:
      options.onSwitch ?? (async () => ({ ok: true })),
    openLauncher:
      options.onOpenLauncher ?? (async () => true),
    openVpsWizard: async () => true,
    openLocalDataDir: async () => true,
    onChange: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

function makeDesktopWindowBridge(
  platform = "win32",
  compact = false,
): DesktopWindowBridge {
  return {
    platform,
    minimize: () => {},
    toggleMaximize: () => {},
    close: () => {},
    isMaximized: async () => false,
    onMaximizedChange: () => () => {},
    toggleCompact: () => {},
    isCompact: async () => compact,
    onCompactChange: () => () => {},
    onStateChange: () => () => {},
  };
}

function createTestClient(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  activeClients.push(qc);
  return qc;
}

async function renderWithRouter(
  element: ReactNode,
  options: {
    queryClient: QueryClient;
    initialPath?: string;
  },
) {
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{element}</>,
  });
  const connectionRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/connection",
    component: () => <div data-testid="connection-route-target">connection</div>,
  });
  const devicesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/devices",
    component: () => <div>devices</div>,
  });
  const routeTree = rootRoute.addChildren([
    indexRoute,
    connectionRoute,
    devicesRoute,
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [options.initialPath ?? "/"],
    }),
  });
  await router.load();
  const view = render(
    <QueryClientProvider client={options.queryClient}>
      <ThemeProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { ...view, router };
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
    topbarMod,
    accountMod,
    indicatorMod,
    sidebarMod,
    themeMod,
    tooltipMod,
    connectionMod,
    coreSummaryMod,
    clientUpdateMod,
  ] = await Promise.all([
    import("@/components/layout/glass-topbar"),
    import("@/components/layout/account-menu"),
    import("@/components/layout/runtime-mode-indicator"),
    import("@/components/ui/sidebar"),
    import("@/components/theme-provider"),
    import("@/components/ui/tooltip"),
    import("@/routes/_authed/settings/connection"),
    import("@/components/agent-providers/global-core-summary"),
    import("@/components/settings/client-update-section"),
  ]);
  GlassTopBar = topbarMod.GlassTopBar;
  ChatWindowControls = topbarMod.ChatWindowControls;
  AccountMenu = accountMod.AccountMenu;
  SidebarRuntimeModeBar = indicatorMod.SidebarRuntimeModeBar;
  SidebarProvider = sidebarMod.SidebarProvider;
  ThemeProvider = themeMod.ThemeProvider;
  TooltipProvider = tooltipMod.TooltipProvider;
  ConnectionSettingsPage = connectionMod.Route.options
    .component as ComponentType;
  GlobalCoreSummary = coreSummaryMod.GlobalCoreSummary;
  ClientUpdateSection = clientUpdateMod.ClientUpdateSection;
});

beforeEach(() => {
  delete window.chisabotPC;
  delete (window as { chisabotWindow?: DesktopWindowBridge }).chisabotWindow;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  delete window.chisabotPC;
  delete (window as { chisabotWindow?: DesktopWindowBridge }).chisabotWindow;
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("resolveRuntimeMode 纯逻辑", () => {
  test("区分桌面本地模式、云端 HTTPS、云端 SSH 与模式冲突", () => {
    expect(formatRuntimeEndpointHost("https://ayase.cn:8443/chat")).toBe(
      "ayase.cn:8443",
    );

    const local = resolveRuntimeMode({
      hasPcBridge: true,
      pcLocal: makePcState({
        deploymentKind: "local",
        activeProfileId: "local",
        serverUrl: "http://127.0.0.1:18431",
        localServer: { status: "ready", port: 18431 },
      }),
      capabilities: {
        deploymentMode: "desktop-local",
        generativeUi: true,
        extras: [],
      },
    });
    expect(local.kind).toBe("local");
    expect(local.isLocal).toBe(true);
    expect(local.visible).toBe(true);
    expect(local.shortLabel).toBe("本地");
    expect(local.sidebarLabel).toBe("本地模式");
    expect(local.tinyLabel).toBe("本地");
    expect(local.tooltip).toContain("本地模式 · 本机数据与服务");

    const cloud = resolveRuntimeMode({
      hasPcBridge: true,
      pcLocal: makePcState({
        deploymentKind: "cloud-https",
        serverUrl: "https://ayase.cn:8443",
      }),
      capabilities: {
        deploymentMode: "server",
        generativeUi: true,
        extras: [],
      },
    });
    expect(cloud.kind).toBe("cloud-https");
    expect(cloud.isCloud).toBe(true);
    expect(cloud.visible).toBe(true);
    expect(cloud.shortLabel).toBe("云端");
    expect(cloud.sidebarLabel).toBe("云端 · ayase.cn:8443");
    expect(cloud.tinyLabel).toBe("ayase.cn:8443");
    expect(cloud.tooltip).toContain("https://ayase.cn:8443");

    const ssh = resolveRuntimeMode({
      hasPcBridge: true,
      pcLocal: makePcState({
        deploymentKind: "cloud-ssh",
        sshTunnel: { state: "connected", host: "vps.example", localPort: 19000 },
      }),
      capabilities: {
        deploymentMode: "server",
        generativeUi: true,
        extras: [],
      },
    });
    expect(ssh.kind).toBe("cloud-ssh");
    expect(ssh.shortLabel).toBe("云端");
    expect(ssh.sidebarLabel).toBe("云端 · vps.example");
    expect(ssh.tinyLabel).toBe("SSH · vps.example");

    const mismatch = resolveRuntimeMode({
      hasPcBridge: true,
      pcLocal: makePcState({
        deploymentKind: "local",
        serverUrl: "https://ayase.cn:8443",
      }),
      capabilities: {
        deploymentMode: "server",
        generativeUi: true,
        extras: [],
      },
    });
    expect(mismatch.kind).toBe("mismatch");
    expect(mismatch.isMismatch).toBe(true);
    expect(mismatch.isLocal).toBe(false);
    expect(mismatch.visible).toBe(true);
    expect(mismatch.shortLabel).toBe("模式异常");
    expect(mismatch.mismatchDetail).toContain("本地模式");
    expect(mismatch.mismatchDetail).toContain("云端服务端");

    // 纯网页连云端不强占顶栏；浏览器直连本地嵌入式服务端则显示「本地」
    const webCloud = resolveRuntimeMode({
      hasPcBridge: false,
      pcLocal: null,
      capabilities: {
        deploymentMode: "server",
        generativeUi: true,
        extras: [],
      },
    });
    expect(webCloud.visible).toBe(false);

    const webLocal = resolveRuntimeMode({
      hasPcBridge: false,
      pcLocal: null,
      capabilities: {
        deploymentMode: "desktop-local",
        generativeUi: true,
        extras: [],
      },
    });
    expect(webLocal.visible).toBe(true);
    expect(webLocal.shortLabel).toBe("本地");
  });
});

describe("顶栏、侧边栏与账号菜单运行环境收口（方案 A）", () => {
  test("正常云端与本地态下顶栏和侧栏上方均不显示常驻模式条（零噪点）", async () => {
    window.chisabotWindow = makeDesktopWindowBridge("win32");
    window.chisabotPC = makePcBridge({
      state: makePcState({
        deploymentKind: "cloud-https",
        serverUrl: "https://ayase.cn:8443",
      }),
    });
    const qc = createTestClient();
    qc.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "server",
      generativeUi: true,
      extras: [],
    });

    const view = await renderWithRouter(
      <SidebarProvider>
        <GlassTopBar scope="app" />
        <ChatWindowControls />
        <SidebarRuntimeModeBar />
      </SidebarProvider>,
      { queryClient: qc },
    );

    await waitFor(() => {
      expect(view.queryByTestId("topbar-runtime-mode")).toBeNull();
      expect(view.queryByTestId("sidebar-runtime-mode")).toBeNull();
    });
    expect(view.container.querySelector(".shell-chat-topbar")).toBeNull();
    const topbar = view.container.querySelector(".chat-window-controls");
    expect(topbar).not.toBeNull();
    expect(topbar?.querySelector(".glass-topbar-start")).toBeNull();
  });

  test("模式冲突时顶栏与侧栏均主动显示「模式异常」告警态并直达 /settings/connection", async () => {
    window.chisabotWindow = makeDesktopWindowBridge("win32");
    window.chisabotPC = makePcBridge({
      state: makePcState({
        deploymentKind: "local",
        activeProfileId: "local",
      }),
    });
    const qc = createTestClient();
    qc.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "server",
      generativeUi: true,
      extras: [],
    });

    const view = await renderWithRouter(
      <SidebarProvider>
        <GlassTopBar scope="app" />
        <ChatWindowControls />
        <SidebarRuntimeModeBar />
      </SidebarProvider>,
      { queryClient: qc },
    );

    expect(view.container.querySelector(".shell-chat-topbar")).toBeNull();
    const topBadge = await view.findByTestId("topbar-runtime-mode");
    expect(topBadge.textContent).toBe("模式异常");
    expect(topBadge.getAttribute("data-runtime-mode")).toBe("mismatch");
    const endCluster = view.container.querySelector(".glass-topbar-end");
    expect(endCluster?.contains(topBadge)).toBe(true);

    const sideBar = await view.findByTestId("sidebar-runtime-mode");
    expect(sideBar.textContent).toContain("运行模式异常");
    expect(sideBar.getAttribute("data-runtime-mode")).toBe("mismatch");
    expect(sideBar.closest(".side-env-wrap")).not.toBeNull();
    expect(sideBar.getAttribute("aria-label")).toContain("运行模式异常");
    expect(sideBar.getAttribute("title")).toBeTruthy();

    fireEvent.click(sideBar);
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe("/settings/connection");
    });
  });

  test("竖屏小窗（Windows compact）仅在模式冲突时于左安全区显示紧凑告警胶囊", async () => {
    const prevInnerWidth = window.innerWidth;
    const prevMatchMedia = window.matchMedia;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 410,
    });
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width: 767px"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;

    try {
      window.chisabotWindow = makeDesktopWindowBridge("win32", true);
      window.chisabotPC = makePcBridge({
        state: makePcState({
          deploymentKind: "local",
          activeProfileId: "local",
          serverUrl: "https://ayase.cn:8443",
        }),
      });
      const qc = createTestClient();
      qc.setQueryData(deploymentKeys.capabilities(), {
        deploymentMode: "server",
        generativeUi: true,
        extras: [],
      });

      const view = await renderWithRouter(
        <SidebarProvider>
          <GlassTopBar scope="app" />
        </SidebarProvider>,
        { queryClient: qc },
      );

      const badge = await view.findByTestId("topbar-runtime-mode");
      expect(badge.textContent).toBe("模式异常");
      expect(badge.getAttribute("data-runtime-mode")).toBe("mismatch");
      expect(badge.classList.contains("is-compact")).toBe(true);
      const startCluster = view.container.querySelector(".glass-topbar-start");
      expect(startCluster?.contains(badge)).toBe(true);
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: prevInnerWidth,
      });
      window.matchMedia = prevMatchMedia;
    }
  });

  test("AccountMenu 去冗长副标题改为静默环境微标，并在弹出菜单内支持内嵌切换运行环境", async () => {
    const switchedIds: string[] = [];
    window.chisabotPC = makePcBridge({
      state: makePcState({
        deploymentKind: "local",
        activeProfileId: "local",
        serverUrl: "http://127.0.0.1:18431",
        localServer: { status: "ready", port: 18431 },
      }),
      profiles: [
        {
          id: "local",
          kind: "local",
          name: "本地模式",
          isActive: true,
        },
        {
          id: "vps:default",
          kind: "cloud-https",
          name: "ayase.cn:8443",
          serverUrl: "https://ayase.cn:8443",
          isActive: false,
        },
      ],
      onSwitch: async (id) => {
        switchedIds.push(id);
        return { ok: true };
      },
    });
    const qc = createTestClient();
    qc.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "desktop-local",
      generativeUi: true,
      extras: [],
    });
    qc.setQueryData(["stale-key"], { v: 1 });

    const view = await renderWithRouter(
      <SidebarProvider>
        <AccountMenu />
      </SidebarProvider>,
      { queryClient: qc },
    );

    const envSub = await view.findByTestId("account-env-sub");
    expect(envSub.textContent).toBe("本地");
    expect(view.container.textContent).not.toContain("设置 · 任务中心 · 外观");

    // 打开账号菜单 → 进入内嵌「运行环境」子面板 → 点击云端配置完成切换与清缓存
    const trigger = await view.findByRole("button", { name: "本地" });
    fireEvent.click(trigger);

    const envTrigger = await view.findByTestId("account-runtime-env-trigger");
    expect(envTrigger.textContent).toContain("运行环境");
    expect(envTrigger.textContent).toContain("本地");
    fireEvent.click(envTrigger);

    const cloudOption = await view.findByTestId("account-env-option-vps:default");
    expect(await view.findByTestId("account-env-back")).toBeTruthy();
    fireEvent.click(cloudOption);

    await waitFor(() => {
      expect(switchedIds).toEqual(["vps:default"]);
    });
    expect(qc.getQueryData(["stale-key"])).toBeUndefined();
  });
});

describe("连接设置页兜底入口、迁移门控与切环境缓存清理", () => {
  test("纯辅助函数：缺失 local profile 时自动兜底，纯云端不显示本地迁移区", () => {
    const cloudOnly: PcEnvironmentProfile[] = [
      {
        id: "vps:default",
        kind: "cloud-https",
        name: "ayase.cn:8443",
        serverUrl: "https://ayase.cn:8443",
        isActive: true,
      },
    ];
    const merged = mergeWithLocalFallbackProfile(cloudOnly, "cloud-https", true);
    expect(merged.map((p) => p.id)).toEqual(["local", "vps:default"]);
    expect(merged[0]?.isActive).toBe(false);

    expect(
      shouldShowLocalMigrationSection({
        hasBridge: true,
        cloudProfilesCount: 1,
        deploymentKind: "cloud-https",
        profiles: cloudOnly,
      }),
    ).toBe(false);

    expect(
      shouldShowLocalMigrationSection({
        hasBridge: true,
        cloudProfilesCount: 1,
        deploymentKind: "local",
        profiles: cloudOnly,
      }),
    ).toBe(true);
  });

  test("ConnectionSettingsPage 在无 local profile 时仍提供本地模式切换、打开 choose 启动器并清理缓存", async () => {
    const switchedIds: string[] = [];
    const launcherModes: Array<string | undefined> = [];
    const cloudOnly: PcEnvironmentProfile[] = [
      {
        id: "vps:default",
        kind: "cloud-https",
        name: "ayase.cn:8443",
        serverUrl: "https://ayase.cn:8443",
        isActive: true,
      },
    ];
    window.chisabotPC = makePcBridge({
      state: makePcState({
        deploymentKind: "cloud-https",
        activeProfileId: "vps:default",
      }),
      profiles: cloudOnly,
      onSwitch: async (id) => {
        switchedIds.push(id);
        return { ok: true };
      },
      onOpenLauncher: async (mode) => {
        launcherModes.push(mode);
        return true;
      },
    });

    const qc = createTestClient();
    qc.setQueryData(deploymentKeys.capabilities(), {
      deploymentMode: "server",
      generativeUi: true,
      extras: [],
    });
    qc.setQueryData(["stale-cloud-key"], { secret: "old" });
    rememberTranscript("thread-cloud-1", [
      { id: "m1", role: "user", content: "云端旧消息" },
    ]);
    mdCache.set("k1", { type: "root", children: [] }, 4);

    const view = await renderWithRouter(<ConnectionSettingsPage />, {
      queryClient: qc,
    });

    const localRow = await view.findByTestId("env-profile-local");
    expect(localRow.textContent).toContain("本地模式");
    // 纯云端未启用过本地模式，不应渲染误导性的「迁移到云端」
    expect(view.queryByText("迁移到云端")).toBeNull();

    // 「选择 / 添加环境」调用 openLauncher("choose")
    const launcherBtn = await view.findByTestId("connection-open-launcher");
    fireEvent.click(launcherBtn);
    await waitFor(() => {
      expect(launcherModes).toEqual(["choose"]);
    });

    // 点击兜底本地模式行的「切换」按钮，触发 switchProfile("local") 并清理前端缓存
    const switchBtn = localRow.querySelector("button");
    expect(switchBtn).not.toBeNull();
    if (switchBtn) fireEvent.click(switchBtn);

    await waitFor(() => {
      expect(switchedIds).toEqual(["local"]);
    });
    expect(qc.getQueryData(["stale-cloud-key"])).toBeUndefined();
    expect(cachedTranscript("thread-cloud-1")).toBeNull();
    expect(mdCache.size).toBe(0);
  });

  test("resetEnvironmentClientState 独立调用可清空全部注册缓存", () => {
    const qc = createTestClient();
    qc.setQueryData(["foo"], "bar");
    rememberTranscript("t-1", [{ id: "m1", role: "user", content: "hi" }]);
    mdCache.set("k2", { type: "root", children: [] }, 2);

    resetEnvironmentClientState(qc);

    expect(qc.getQueryData(["foo"])).toBeUndefined();
    expect(cachedTranscript("t-1")).toBeNull();
    expect(mdCache.size).toBe(0);
  });
});

describe("消除云端模式下的本地混淆文案", () => {
  test("GlobalCoreSummary 按 desktopLocal 区分「服务端运行时」与「本机运行时」", async () => {
    const qc = createTestClient();
    const baseData: Omit<GlobalAgentCoreSettingsView, "desktopLocal"> = {
      defaultCore: "dsh",
      deploymentDefaultCore: "dsh",
      personalDefaultCore: null,
      failurePolicy: "fail_closed",
      canManageDeployment: true,
      dshHealth: {
        status: "ready",
        nodeVersion: "24.22.0",
        nodeSupported: true,
        runtimeEntryFound: true,
        running: true,
        version: "1.0.0",
        checkedAt: null,
      },
      dshSubagent: {
        enabled: true,
        exposeAsTool: false,
        description: "DSH",
        maxDepth: 2,
      },
      engines: [
        {
          target: "dsh",
          canonicalId: "native:dsh",
          kind: "native",
          driver: "dsh",
          name: "DSH 执行内核",
          description: "DSH",
          enabled: true,
          allowAsCore: true,
          allowAsSubagent: true,
          exposeAsTool: false,
          toolName: null,
          isDefaultCore: true,
          boundBotCount: 1,
          modelMode: "chisabot_catalog",
          readiness: { status: "ready", ready: true, message: "已就绪" },
        },
      ],
    };

    const cloudView = await renderWithRouter(
      <GlobalCoreSummary
        data={{ ...baseData, desktopLocal: false }}
        isError={false}
        isPending={false}
        isSwitching={false}
        onInspectEngine={() => {}}
        onRetry={() => {}}
        onSelectDefaultCore={() => {}}
        switchingTarget={null}
      />,
      { queryClient: qc },
    );
    expect(cloudView.container.textContent).toContain("服务端运行时");
    expect(cloudView.container.textContent).not.toContain("本机运行时");
    cloudView.unmount();

    const localView = await renderWithRouter(
      <GlobalCoreSummary
        data={{ ...baseData, desktopLocal: true }}
        isError={false}
        isPending={false}
        isSwitching={false}
        onInspectEngine={() => {}}
        onRetry={() => {}}
        onSelectDefaultCore={() => {}}
        switchingTarget={null}
      />,
      { queryClient: qc },
    );
    expect(localView.container.textContent).toContain("本机运行时");
  });

  test("ClientUpdateSection 对 webUi.mode === local 明确说明仅前端静态资源", async () => {
    window.chisabotPC = makePcBridge({
      state: makePcState({
        webUi: {
          hasLocalBundle: true,
          mode: "local",
          bundledVersion: "0.1.219",
          serverVersion: "0.1.219",
        },
      }),
    });
    const qc = createTestClient();
    const view = await renderWithRouter(<ClientUpdateSection />, {
      queryClient: qc,
    });

    await waitFor(() => {
      expect(view.container.textContent).toContain(
        "内置界面资源（仅本地前端包，数据与对话仍连接当前运行环境）",
      );
    });
    expect(view.container.textContent).not.toContain("本地内置前端");
  });
});

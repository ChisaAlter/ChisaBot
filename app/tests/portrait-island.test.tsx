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
import type { ReactNode } from "react";
import { DesktopStrip } from "@/components/layout/desktop-strip";
import type { ShellScope } from "@/components/layout/roster-scope";
import { WindowControls } from "@/components/layout/window-controls";
import { publishBotChat } from "@/lib/agents/bot-chat-context";
import { agentKeys } from "@/lib/agents/queries";
import type { ApprovalInboxData } from "@/lib/approvals";
import { channelKeys } from "@/lib/channels/queries";
import { confirmKeys } from "@/lib/confirmations";
import { workerKeys } from "@/lib/conversations/workers";
import type { DesktopWindowBridge } from "@/lib/desktop-window";
import { setPanelSheetOpen } from "@/lib/panels/rail-open";
import { takeSidebarSearchFocus } from "@/lib/sidebar-search";

// Loaded in beforeAll after GlobalRegistrator.register() so @base-ui/utils evaluates
// useIsoLayoutEffect with a browser document present rather than caching noop.
let GlassShell: typeof import("@/components/layout/glass-shell").GlassShell;
let GlassTopBar: typeof import("@/components/layout/glass-topbar").GlassTopBar;
let ChatWindowControls: typeof import("@/components/layout/glass-topbar").ChatWindowControls;
let resetToggleTipKeyboardForTest: typeof import("@/components/layout/toggle-tip").resetToggleTipKeyboardForTest;
let WorkingCrewStrip: typeof import("@/components/layout/working-crew-strip").WorkingCrewStrip;
let computePortraitIslandCenter: typeof import("@/components/layout/working-crew-strip").computePortraitIslandCenter;
let computePortraitMaxCompactWidth: typeof import("@/components/layout/working-crew-strip").computePortraitMaxCompactWidth;
let resolvePortraitIslandMinGap: typeof import("@/components/layout/working-crew-strip").resolvePortraitIslandMinGap;
let PORTRAIT_EXPANDED_MARGIN_PX: typeof import("@/components/layout/working-crew-strip").PORTRAIT_EXPANDED_MARGIN_PX;
let PORTRAIT_EXPANDED_MAX_WIDTH: typeof import("@/components/layout/working-crew-strip").PORTRAIT_EXPANDED_MAX_WIDTH;
let PORTRAIT_ISLAND_MIN_GAP_PX: typeof import("@/components/layout/working-crew-strip").PORTRAIT_ISLAND_MIN_GAP_PX;
let PORTRAIT_ISLAND_NARROW_MIN_GAP_PX: typeof import("@/components/layout/working-crew-strip").PORTRAIT_ISLAND_NARROW_MIN_GAP_PX;
let SidebarProvider: typeof import("@/components/ui/sidebar").SidebarProvider;
let TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;

const EMPTY_APPROVALS: ApprovalInboxData = {
  enabled: true,
  requests: [],
  rules: [],
  teamRules: [],
  questions: [],
};

const PENDING_APPROVALS: ApprovalInboxData = {
  enabled: true,
  requests: [
    {
      id: "req-1",
      status: "pending",
      createdAt: "2026-12-08T10:00:00.000Z",
      action: {
        botId: "bot-xingling",
        toolRef: "shell.exec",
        effect: "exec",
        scope: "workspace",
        threadId: "thread-1",
        args: { command: "git status" },
        target: "git status",
      },
    },
  ],
  rules: [],
  teamRules: [],
  questions: [],
};

type FakeBridgeHarness = {
  bridge: DesktopWindowBridge;
  calls: {
    minimize: number;
    toggleMaximize: number;
    close: number;
    toggleCompact: number;
  };
  emitState: (state: { maximized?: boolean; compact?: boolean }) => void;
};

function createFakeBridge(options?: {
  platform?: string;
  compact?: boolean;
  maximized?: boolean;
  supportCompact?: boolean;
}): FakeBridgeHarness {
  const platform = options?.platform ?? "win32";
  const supportCompact = options?.supportCompact ?? true;
  let compactNow = options?.compact ?? true;
  let maximizedNow = options?.maximized ?? false;
  const stateListeners = new Set<
    (state: { maximized?: boolean; compact?: boolean }) => void
  >();
  const calls = {
    minimize: 0,
    toggleMaximize: 0,
    close: 0,
    toggleCompact: 0,
  };

  const bridge: DesktopWindowBridge = {
    platform,
    minimize: () => {
      calls.minimize += 1;
    },
    toggleMaximize: () => {
      calls.toggleMaximize += 1;
    },
    close: () => {
      calls.close += 1;
    },
    isMaximized: async () => maximizedNow,
    onMaximizedChange: () => () => {},
    ...(supportCompact
      ? {
          toggleCompact: () => {
            calls.toggleCompact += 1;
          },
          isCompact: async () => compactNow,
          onCompactChange: () => () => {},
        }
      : {}),
    onStateChange: (cb) => {
      stateListeners.add(cb);
      return () => {
        stateListeners.delete(cb);
      };
    },
  };

  return {
    bridge,
    calls,
    emitState: (next) => {
      if (typeof next.maximized === "boolean") maximizedNow = next.maximized;
      if (typeof next.compact === "boolean") compactNow = next.compact;
      for (const listener of stateListeners) listener(next);
    },
  };
}

function createTestQueryClient(approvals: ApprovalInboxData = EMPTY_APPROVALS) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  qc.setQueryData(["approvals"], approvals);
  qc.setQueryData(confirmKeys.recent, []);
  qc.setQueryData(agentKeys.list(false), [
    {
      id: "bot-xingling",
      name: "星灵",
      title: "主力助手",
      roleDescription: "",
      avatarSeed: "xingling",
      visibility: "private",
      endpoint: null,
      builtIn: true,
      hasAuth: false,
      hasCallbackToken: false,
      hidden: false,
      pinned: true,
      systemOwned: false,
      canManage: true,
      mine: true,
    },
  ]);
  qc.setQueryData(channelKeys.list(), {
    pages: [{ channels: [], nextCursor: null }],
    pageParams: [""],
  });
  qc.setQueryData(workerKeys.owner, []);
  return qc;
}

function installViewport(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "outerWidth", {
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

async function renderWithAppProviders(
  node: ReactNode,
  options?: {
    queryClient?: QueryClient;
    initialPath?: string;
  },
) {
  const queryClient = options?.queryClient ?? createTestQueryClient();
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <>{node}</>,
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => <>{node}</>,
  });
  const routeTree = rootRoute.addChildren([indexRoute, settingsRoute]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [options?.initialPath ?? "/"],
    }),
  });
  await router.load();
  const result = render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  // 冲刷 bridge.isMaximized / isCompact 等首帧异步微任务，避免测试期未包裹 act 的状态更新警告
  await act(async () => {
    await Promise.resolve();
  });
  return { ...result, queryClient, router };
}

let activeQueryClients: QueryClient[] = [];
let botChatCleanups: (() => void)[] = [];
let registeredHere = false;
let originalInnerWidthDesc: PropertyDescriptor | undefined;
let originalOuterWidthDesc: PropertyDescriptor | undefined;
let originalInnerWidth = 1024;
let originalOuterWidth = 1024;
let originalMatchMedia: typeof window.matchMedia | undefined;

function restoreViewport() {
  if (typeof window === "undefined") return;
  if (originalInnerWidthDesc) {
    Object.defineProperty(window, "innerWidth", originalInnerWidthDesc);
  } else {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: originalInnerWidth,
    });
  }
  if (originalOuterWidthDesc) {
    Object.defineProperty(window, "outerWidth", originalOuterWidthDesc);
  } else {
    Object.defineProperty(window, "outerWidth", {
      configurable: true,
      writable: true,
      value: originalOuterWidth,
    });
  }
  if (originalMatchMedia) {
    window.matchMedia = originalMatchMedia;
  }
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
  originalInnerWidthDesc = Object.getOwnPropertyDescriptor(
    window,
    "innerWidth",
  );
  originalOuterWidthDesc = Object.getOwnPropertyDescriptor(
    window,
    "outerWidth",
  );
  originalInnerWidth = window.innerWidth;
  originalOuterWidth = window.outerWidth;
  originalMatchMedia = window.matchMedia;
  const [glassShellMod, glassTopBarMod, crewStripMod, sidebarMod, tooltipMod] =
    await Promise.all([
      import("@/components/layout/glass-shell"),
      import("@/components/layout/glass-topbar"),
      import("@/components/layout/working-crew-strip"),
      import("@/components/ui/sidebar"),
      import("@/components/ui/tooltip"),
    ]);
  GlassShell = glassShellMod.GlassShell;
  GlassTopBar = glassTopBarMod.GlassTopBar;
  ChatWindowControls = glassTopBarMod.ChatWindowControls;
  resetToggleTipKeyboardForTest = (await import("@/components/layout/toggle-tip")).resetToggleTipKeyboardForTest;
  WorkingCrewStrip = crewStripMod.WorkingCrewStrip;
  computePortraitIslandCenter = crewStripMod.computePortraitIslandCenter;
  computePortraitMaxCompactWidth = crewStripMod.computePortraitMaxCompactWidth;
  resolvePortraitIslandMinGap = crewStripMod.resolvePortraitIslandMinGap;
  PORTRAIT_EXPANDED_MARGIN_PX = crewStripMod.PORTRAIT_EXPANDED_MARGIN_PX;
  PORTRAIT_EXPANDED_MAX_WIDTH = crewStripMod.PORTRAIT_EXPANDED_MAX_WIDTH;
  PORTRAIT_ISLAND_MIN_GAP_PX = crewStripMod.PORTRAIT_ISLAND_MIN_GAP_PX;
  PORTRAIT_ISLAND_NARROW_MIN_GAP_PX =
    crewStripMod.PORTRAIT_ISLAND_NARROW_MIN_GAP_PX;
  SidebarProvider = sidebarMod.SidebarProvider;
  TooltipProvider = tooltipMod.TooltipProvider;
});

afterAll(async () => {
  restoreViewport();
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

beforeEach(() => {
  activeQueryClients = [];
  botChatCleanups = [];
  installViewport(420);
  document.documentElement.removeAttribute("data-phone");
  document.documentElement.removeAttribute("data-desktop");
  document.documentElement.removeAttribute("data-compact");
  document.documentElement.removeAttribute("data-maximized");
  document.documentElement.removeAttribute("data-resizing");
  delete window.chisabotWindow;
  setPanelSheetOpen(false);
  takeSidebarSearchFocus();
  resetToggleTipKeyboardForTest();
});

afterEach(() => {
  cleanup();
  for (const clear of botChatCleanups) clear();
  for (const qc of activeQueryClients) qc.clear();
  setPanelSheetOpen(false);
  takeSidebarSearchFocus();
  delete window.chisabotWindow;
  document.documentElement.removeAttribute("data-phone");
  document.documentElement.removeAttribute("data-desktop");
  document.documentElement.removeAttribute("data-compact");
  document.documentElement.removeAttribute("data-maximized");
  document.documentElement.removeAttribute("data-resizing");
  restoreViewport();
});

describe("computePortraitIslandCenter 竖屏防碰撞居中与拖拽热区算法", () => {
  test("常规竖屏宽度（420 / 390 / 380 / 360px）左 [≡][◨] + 右 4 窗控下，空闲胶囊严格居中于 50% 且保留拖拽热区", () => {
    for (const width of [420, 390, 380, 360]) {
      const minGap = resolvePortraitIslandMinGap(width);
      expect(minGap).toBe(
        width < 380
          ? PORTRAIT_ISLAND_NARROW_MIN_GAP_PX
          : PORTRAIT_ISLAND_MIN_GAP_PX,
      );
      const leftOccupiedRight = width <= 379 ? 68 : 72;
      const rightOccupiedLeft = width - (width <= 379 ? 113 : 123);
      const center = computePortraitIslandCenter({
        containerWidth: width,
        leftOccupiedRight,
        rightOccupiedLeft,
        islandWidth: 84,
      });
      expect(center).toBe(width / 2);
      expect(center - 42 - leftOccupiedRight).toBeGreaterThanOrEqual(minGap);
      expect(rightOccupiedLeft - (center + 42)).toBeGreaterThanOrEqual(minGap);
    }
  });

  test("窄宽长活动胶囊触及右侧安全边界时按 18px 拖拽安全距平滑左夹紧", () => {
    const center = computePortraitIslandCenter({
      containerWidth: 420,
      leftOccupiedRight: 72,
      rightOccupiedLeft: 297,
      islandWidth: 164,
    });
    // 右侧上限 = 297 - 18 - 82 = 197 < 210，应精确夹紧到 197
    expect(center).toBe(197);
    expect(297 - (center + 82)).toBe(PORTRAIT_ISLAND_MIN_GAP_PX);
    expect(center - 82 - 72).toBeGreaterThanOrEqual(PORTRAIT_ISLAND_MIN_GAP_PX);
  });

  test("macOS 左红绿灯 + ≡ 占位偏宽时按安全距向右夹紧", () => {
    const center = computePortraitIslandCenter({
      containerWidth: 380,
      leftOccupiedRight: 110,
      rightOccupiedLeft: 312,
      islandWidth: 150,
    });
    // 左侧下限 = 110 + 18 + 75 = 203 > 190
    expect(center).toBe(203);
    expect(center - 75 - 110).toBe(PORTRAIT_ISLAND_MIN_GAP_PX);
    expect(312 - (center + 75)).toBeGreaterThanOrEqual(
      PORTRAIT_ISLAND_MIN_GAP_PX,
    );
  });

  test("可用净空小于最小间距+胶囊宽度时回退到左右净空中点，不越界", () => {
    const center = computePortraitIslandCenter({
      containerWidth: 320,
      leftOccupiedRight: 68,
      rightOccupiedLeft: 207,
      islandWidth: 150,
    });
    expect(center).toBe((68 + 207) / 2);
  });
});

describe("WindowControls 宽屏与竖屏严格同构对称窗控", () => {
  test("Windows/Linux 始终保留全部 4 枚窗控按钮，切窗文案与快捷键随 compact 状态切换", () => {
    const { bridge, calls } = createFakeBridge({
      platform: "win32",
      compact: false,
      maximized: false,
    });
    const view = render(
      <WindowControls bridge={bridge} compact={false} maximized={false} />,
    );
    const group = view.getByRole("group", { name: "窗口" });
    expect(group.getAttribute("data-count")).toBe("4");

    const compactBtn = view.getByTestId("window-compact-toggle");
    expect(compactBtn.getAttribute("aria-label")).toBe("切换竖屏小窗");
    expect(compactBtn.getAttribute("aria-pressed")).toBe("false");
    expect(compactBtn.getAttribute("title")).toBe(
      "切换竖屏小窗（Ctrl+Shift+M）",
    );

    fireEvent.click(compactBtn);
    fireEvent.click(view.getByRole("button", { name: "最小化" }));
    fireEvent.click(view.getByRole("button", { name: "最大化" }));
    fireEvent.click(view.getByRole("button", { name: "关闭" }));

    expect(calls).toEqual({
      minimize: 1,
      toggleMaximize: 1,
      close: 1,
      toggleCompact: 1,
    });

    view.rerender(
      <WindowControls bridge={bridge} compact maximized={false} />,
    );
    const wideBtn = view.getByTestId("window-compact-toggle");
    expect(wideBtn.getAttribute("aria-label")).toBe("切回宽屏窗口");
    expect(wideBtn.getAttribute("aria-pressed")).toBe("true");
    expect(wideBtn.getAttribute("title")).toBe("切回宽屏窗口（Ctrl+Shift+M）");
  });

  test("macOS 支持小窗时常驻 1 枚切窗键并使用 ⌘⇧M，不支持小窗时整组不渲染", () => {
    const { bridge, calls } = createFakeBridge({
      platform: "darwin",
      compact: true,
      maximized: false,
    });
    const view = render(
      <WindowControls bridge={bridge} compact maximized={false} />,
    );
    const group = view.getByRole("group", { name: "窗口" });
    expect(group.getAttribute("data-count")).toBe("1");
    const compactBtn = view.getByTestId("window-compact-toggle");
    expect(compactBtn.getAttribute("aria-label")).toBe("切回宽屏窗口");
    expect(compactBtn.getAttribute("title")).toBe("切回宽屏窗口（⌘⇧M）");
    expect(view.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(view.queryByRole("button", { name: "最大化" })).toBeNull();
    expect(view.queryByRole("button", { name: "关闭" })).toBeNull();

    fireEvent.click(compactBtn);
    expect(calls.toggleCompact).toBe(1);

    const legacy = createFakeBridge({
      platform: "darwin",
      supportCompact: false,
    });
    view.rerender(
      <WindowControls bridge={legacy.bridge} compact={false} maximized={false} />,
    );
    expect(view.container.firstChild).toBeNull();
  });
});

describe("GlassTopBar 竖屏三段对称架构（左应用 · 中灵动岛 · 右同构窗控）", () => {
  test("macOS 桌面聊天不渲染普通流顶栏，工作台开关固定在右上角浮层动作组", async () => {
    installViewport(1280);
    window.chisabotWindow = createFakeBridge({ platform: "darwin" }).bridge;
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);
    const view = await renderWithAppProviders(
      <SidebarProvider>
        <GlassTopBar scope="app" workbenchAvailable />
        <ChatWindowControls workbenchAvailable />
      </SidebarProvider>,
      { queryClient: qc },
    );
    expect(view.container.querySelector(".shell-chat-topbar")).toBeNull();
    const header = view.container.querySelector(".chat-window-controls");
    expect(header).not.toBeNull();
    expect(header?.classList.contains("is-portrait-overlay")).toBe(false);
    const endCluster = header?.querySelector(".glass-topbar-end");
    expect(endCluster?.contains(view.getByTestId("topbar-rail-toggle"))).toBe(
      true,
    );
    expect(header?.querySelector(".glass-topbar-start")).toBeNull();
    expect(document.body.hasAttribute("data-has-topbar")).toBe(true);
    view.unmount();
    expect(document.body.hasAttribute("data-has-topbar")).toBe(false);
  });

  test("Windows 桌面竖屏：左仅 [≡]，工作台开关固定在右侧动作组，右完整 4 键同构窗控", async () => {
    const { bridge, calls, emitState } = createFakeBridge({
      platform: "win32",
      compact: true,
      maximized: false,
    });
    window.chisabotWindow = bridge;
    const qc = createTestQueryClient(PENDING_APPROVALS);
    activeQueryClients.push(qc);

    const view = await renderWithAppProviders(
      <SidebarProvider>
        <GlassTopBar scope="app" />
      </SidebarProvider>,
      { queryClient: qc },
    );

    const header = view.container.querySelector("header");
    expect(header).not.toBeNull();
    expect(header?.classList.contains("is-portrait-overlay")).toBe(true);
    expect(header?.getAttribute("data-winctrls")).toBe("4");

    const startCluster = header?.querySelector(".glass-topbar-start");
    expect(startCluster?.children.length).toBe(1);
    expect(view.getByTestId("mobile-drawer-toggle")).toBeDefined();
    expect(startCluster?.querySelector(".portrait-pending-dot")).not.toBeNull();
    const workbenchBtn = view.getByTestId("topbar-rail-toggle");
    const endClusterForToggle = header?.querySelector(".glass-topbar-end");
    expect(endClusterForToggle?.contains(workbenchBtn)).toBe(true);
    expect(startCluster?.contains(workbenchBtn)).toBe(false);
    expect(workbenchBtn.getAttribute("aria-label")).toBe("打开工作台");
    expect(workbenchBtn.getAttribute("aria-expanded")).toBe("false");
    expect(view.getByTestId("topbar-rail-pending-dot")).toBeDefined();
    expect(header?.textContent).not.toContain("ChisaBot");

    // 彻底无 ⋯ 溢出菜单
    expect(view.queryByTestId("portrait-more-toggle")).toBeNull();
    expect(view.queryByTestId("portrait-more-menu")).toBeNull();
    expect(view.queryByTestId("mobile-search-toggle")).toBeNull();

    // 同步 compact=true 后，右区直接常驻完整 4 键（切回宽屏 / 最小化 / 最大化 / 关闭）
    act(() => {
      emitState({ compact: true, maximized: false });
    });
    const endCluster = header?.querySelector(".glass-topbar-end");
    const winGroup = view.getByRole("group", { name: "窗口" });
    expect(endCluster?.contains(winGroup)).toBe(true);
    expect(winGroup.getAttribute("data-count")).toBe("4");

    const compactBtn = view.getByTestId("window-compact-toggle");
    expect(compactBtn.getAttribute("aria-label")).toBe("切回宽屏窗口");
    expect(view.getByRole("button", { name: "最小化" })).toBeDefined();
    expect(view.getByRole("button", { name: "最大化" })).toBeDefined();
    expect(view.getByRole("button", { name: "关闭" })).toBeDefined();

    // 点击工作台按钮一键开关抽屉，展开后琥珀点自动隐藏
    fireEvent.click(workbenchBtn);
    expect(workbenchBtn.getAttribute("aria-expanded")).toBe("true");
    expect(workbenchBtn.getAttribute("aria-label")).toBe("关闭工作台");
    expect(view.queryByTestId("topbar-rail-pending-dot")).toBeNull();

    // 点击切回宽屏键直达 bridge.toggleCompact（无需二级菜单）
    fireEvent.click(compactBtn);
    expect(calls.toggleCompact).toBe(1);

    // 双击按钮不触发最大化，双击顶栏空白处触发最大化
    fireEvent.doubleClick(workbenchBtn);
    expect(calls.toggleMaximize).toBe(0);
    if (header) fireEvent.doubleClick(header);
    expect(calls.toggleMaximize).toBe(1);
  });

  test("Windows 竖屏非 app scope（设置页）：左区仅 ≡（不显示工作台），右区仍完整 4 窗控", async () => {
    const { bridge } = createFakeBridge({
      platform: "win32",
      compact: true,
      maximized: false,
    });
    window.chisabotWindow = bridge;
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);

    const view = await renderWithAppProviders(
      <SidebarProvider>
        <GlassTopBar scope="settings" />
      </SidebarProvider>,
      { queryClient: qc, initialPath: "/settings" },
    );

    const header = view.container.querySelector("header");
    expect(header?.getAttribute("data-winctrls")).toBe("4");
    expect(header?.querySelector(".glass-topbar-start")?.children.length).toBe(
      1,
    );
    expect(view.queryByTestId("topbar-rail-toggle")).toBeNull();
    expect(view.getByTestId("window-compact-toggle")).toBeDefined();
    expect(view.getByRole("group", { name: "窗口" }).getAttribute("data-count")).toBe(
      "4",
    );
  });

  test("macOS 桌面竖屏：左仅 ≡（让位系统红绿灯），右 [◨ 工作台] + 1 键切回宽屏（⌘⇧M），无 ⋯ 菜单", async () => {
    const { bridge, calls, emitState } = createFakeBridge({
      platform: "darwin",
      compact: true,
      maximized: false,
    });
    window.chisabotWindow = bridge;
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);

    const view = await renderWithAppProviders(
      <SidebarProvider>
        <GlassTopBar scope="app" />
      </SidebarProvider>,
      { queryClient: qc },
    );

    act(() => {
      emitState({ compact: true, maximized: false });
    });

    const header = view.container.querySelector("header");
    expect(header?.getAttribute("data-winctrls")).toBe("1");
    const startCluster = header?.querySelector(".glass-topbar-start");
    const endCluster = header?.querySelector(".glass-topbar-end");
    expect(startCluster?.children.length).toBe(1);
    expect(endCluster?.contains(view.getByTestId("topbar-rail-toggle"))).toBe(
      true,
    );
    const compactBtn = view.getByTestId("window-compact-toggle");
    expect(endCluster?.contains(compactBtn)).toBe(true);
    expect(compactBtn.getAttribute("aria-label")).toBe("切回宽屏窗口");
    expect(compactBtn.getAttribute("title")).toBe("切回宽屏窗口（⌘⇧M）");
    expect(view.queryByTestId("portrait-more-toggle")).toBeNull();

    fireEvent.click(compactBtn);
    expect(calls.toggleCompact).toBe(1);
  });

  test("开/关抽屉零跳变：GlassTopBar 与 DesktopStrip 渲染完全同构的窗口控制键", async () => {
    const { bridge, emitState } = createFakeBridge({
      platform: "win32",
      compact: true,
      maximized: false,
    });
    window.chisabotWindow = bridge;
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);

    const view = await renderWithAppProviders(
      <SidebarProvider>
        <DesktopStrip />
        <GlassTopBar scope="app" />
      </SidebarProvider>,
      { queryClient: qc },
    );

    act(() => {
      emitState({ compact: true, maximized: false });
    });

    const topbarGroup = view.container.querySelector(".a-topbar .win-ctrls");
    const stripGroup = view.container.querySelector(".desk-strip .win-ctrls");
    expect(topbarGroup).not.toBeNull();
    expect(stripGroup).not.toBeNull();
    // 抽屉打开时顶栏窗控隐藏、由 desk-strip 接管；它必须高于 z-sheet 遮罩才能点到。
    expect(
      view.container.querySelector(".desk-strip")?.classList.contains("z-desk-strip"),
    ).toBe(true);
    expect(topbarGroup?.getAttribute("data-count")).toBe("4");
    expect(stripGroup?.getAttribute("data-count")).toBe("4");

    const labelsOf = (el: Element | null) =>
      Array.from(el?.querySelectorAll("button") ?? []).map((btn) =>
        btn.getAttribute("aria-label"),
      );
    expect(labelsOf(topbarGroup)).toEqual(labelsOf(stripGroup));
    expect(labelsOf(topbarGroup)).toEqual([
      "切回宽屏窗口",
      "最小化",
      "最大化",
      "关闭",
    ]);
  });

  test("641–767px 边界（Electron 已脱离 compact 但前端仍处竖屏布局）：切窗键常驻且文案自洽", async () => {
    installViewport(700);
    const { bridge, calls, emitState } = createFakeBridge({
      platform: "win32",
      compact: false,
      maximized: false,
    });
    window.chisabotWindow = bridge;
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);

    const view = await renderWithAppProviders(
      <SidebarProvider>
        <GlassTopBar scope="app" />
      </SidebarProvider>,
      { queryClient: qc },
    );

    act(() => {
      emitState({ compact: false, maximized: false });
    });

    const header = view.container.querySelector("header");
    expect(header?.classList.contains("is-portrait-overlay")).toBe(true);
    expect(header?.getAttribute("data-winctrls")).toBe("4");
    const compactBtn = view.getByTestId("window-compact-toggle");
    expect(compactBtn.getAttribute("aria-label")).toBe("切换竖屏小窗");
    expect(compactBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(compactBtn);
    expect(calls.toggleCompact).toBe(1);
  });

  test("Web / 手机端（无桌面 bridge）：左侧 ≡，右侧直出搜索 + 工作台按钮，无 ⋯ 与窗控", async () => {
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);

    const view = await renderWithAppProviders(
      <SidebarProvider>
        <GlassTopBar scope="app" />
      </SidebarProvider>,
      { queryClient: qc },
    );

    const header = view.container.querySelector("header");
    expect(header?.classList.contains("is-portrait-overlay")).toBe(true);
    expect(header?.getAttribute("data-winctrls")).toBeNull();
    expect(view.getByTestId("mobile-drawer-toggle")).toBeDefined();
    expect(view.getByTestId("mobile-search-toggle")).toBeDefined();
    expect(view.getByTestId("topbar-rail-toggle")).toBeDefined();
    expect(view.queryByTestId("portrait-more-toggle")).toBeNull();
    expect(view.queryByRole("group", { name: "窗口" })).toBeNull();
  });
});

describe("GlassShell + WorkingCrewStrip 竖屏灵动岛挂载与形变", () => {
  test("桌面收起整列 Bot，保留右栏，展开按钮和搜索快捷键都可以恢复列表", async () => {
    const { LeftRail } = await import("@/components/layout/left-rail");
    const { ThemeProvider } = await import("@/components/theme-provider");
    const { SIDEBAR_STORAGE_KEY } = await import("@/lib/sidebar");
    installViewport(1280);
    window.chisabotWindow = createFakeBridge({ platform: "darwin", compact: false }).bridge;
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);
    const previous = localStorage.getItem(SIDEBAR_STORAGE_KEY);
    const originalSocket = globalThis.WebSocket;
    const originalFetch = globalThis.fetch;
    globalThis.WebSocket = class {
      close() {}
    } as unknown as typeof WebSocket;
    globalThis.fetch = (async () => Response.json({}, { status: 503 })) as unknown as typeof fetch;
    localStorage.setItem(SIDEBAR_STORAGE_KEY, "expanded");
    try {
      const view = await renderWithAppProviders(
        <ThemeProvider>
          <GlassShell scope="app" sidebar={<LeftRail />} right={<aside>动态与面板</aside>}>
            <div>聊天记录</div>
          </GlassShell>
        </ThemeProvider>,
        { queryClient: qc },
      );
      const shell = view.getByTestId("workspace-monolith");
      const roster = await view.findByTestId("left-rail");
      const close = view.getByRole("button", { name: "收起机器人列表" });
      fireEvent.click(close);
      const reopen = view.getByRole("button", { name: "展开机器人列表" });
      expect(reopen.closest("main")).not.toBeNull();
      expect(reopen.classList.contains("stage-roster-toggle")).toBe(true);
      expect(shell.querySelector(".shell-chat-topbar")).toBeNull();
      expect(
        view.container.querySelector(".left-rail-shell")?.getAttribute("data-surface"),
      ).toBe("panel");
      expect(
        view.container.querySelector(".shell-stage-card")?.getAttribute("data-surface"),
      ).toBe("panel");
      expect(
        view.container.querySelector(".shell-right-card")?.getAttribute("data-surface"),
      ).toBe("panel");
      expect(roster.closest("[inert]")).not.toBeNull();
      expect(roster.closest('[data-collapsible="offcanvas"]')).not.toBeNull();
      expect(view.getByText("动态与面板")).toBeDefined();
      expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("collapsed");
      fireEvent.click(reopen);
      expect(roster.closest("[inert]")).toBeNull();
      expect(shell.dataset.sideCollapsed).toBeUndefined();
      fireEvent.keyDown(window, { key: "b", code: "KeyB", metaKey: true });
      expect(shell.dataset.sideCollapsed).toBe("true");
      fireEvent.keyDown(window, { key: "k", code: "KeyK", metaKey: true });
      await waitFor(() => {
        expect(document.activeElement).toBe(view.getByRole("combobox", { name: "搜索会话" }));
      });
      expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("expanded");
    } finally {
      cleanup();
      globalThis.WebSocket = originalSocket;
      globalThis.fetch = originalFetch;
      if (previous === null) localStorage.removeItem(SIDEBAR_STORAGE_KEY);
      else localStorage.setItem(SIDEBAR_STORAGE_KEY, previous);
    }
  });

  function renderShell(scope: ShellScope, viewportWidth = 390) {
    installViewport(viewportWidth);
    const qc = createTestQueryClient();
    activeQueryClients.push(qc);
    return renderWithAppProviders(
      <GlassShell scope={scope} sidebar={<aside data-testid="test-sidebar" />}>
        <div data-testid="test-stage-content">{"对话内容"}</div>
      </GlassShell>,
      { queryClient: qc, initialPath: scope === "settings" ? "/settings" : "/" },
    );
  }

  test("scope='app' 竖屏下 .a-monolith 标记 data-mobile='true' 且挂载可展开/收起的灵动岛", async () => {
    const unpublish = publishBotChat({
      agentId: "bot-xingling",
      fallbackName: "星灵",
      settingsOpen: false,
      computerOpen: false,
      needsYou: false,
      freshTopic: true,
      canSettings: true,
      canComputer: false,
      canNewTopic: true,
      toggleSettings: () => {},
      toggleComputer: () => {},
      newTopic: () => {},
    });
    botChatCleanups.push(unpublish);

    const view = await renderShell("app", 390);
    const monolith = view.getByTestId("workspace-monolith");
    expect(monolith.getAttribute("data-mobile")).toBe("true");

    // 灵动岛挂载于竖屏顶层且初始为 idle 收起态
    const strip = view.getByTestId("working-crew-strip");
    const shell = view.getByTestId("living-island-shell");
    expect(strip.getAttribute("data-island-state")).toBe("idle");
    expect(strip.getAttribute("data-expanded")).toBe("false");
    expect(shell.getAttribute("data-state")).toBe("idle");

    const compactBtn = view.getByTestId("working-crew-chip-bot-xingling");
    expect(compactBtn.textContent).toContain("星灵");

    // 点击紧缩胶囊展开：纯 CSS 展开卡渲染，不写入 shell 内联宽度，水平居中于 50%
    fireEvent.click(compactBtn);
    await waitFor(() => {
      expect(strip.getAttribute("data-expanded")).toBe("true");
      expect(shell.getAttribute("data-expanded")).toBe("true");
    });

    const expectedW = Math.min(
      PORTRAIT_EXPANDED_MAX_WIDTH,
      390 - PORTRAIT_EXPANDED_MARGIN_PX,
    );
    expect(expectedW).toBe(366);
    expect(shell.style.width).toBe("");
    expect(shell.style.height).toBe("");
    expect(strip.style.left).toBe("50%");
    expect(strip.style.getPropertyValue("--island-center-x")).toBe("50%");

    const expandedView = view.getByTestId("living-island-expanded");
    expect(expandedView.getAttribute("aria-hidden")).toBeNull();
    expect(expandedView.textContent).toContain("星灵");
    expect(expandedView.textContent).toContain("在线待命");

    // Esc 键收起灵动岛
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(strip.getAttribute("data-expanded")).toBe("false");
    });
  });

  test("idleBot.name 从长 UUID 异步回填为短名时零内联宽高回流，且 ResizeObserver 不自观察灵动岛节点", async () => {
    const longBotId = "0194f1c2-8a7b-7e12-b3d4-998877665544";
    const unpublish = publishBotChat({
      agentId: longBotId,
      settingsOpen: false,
      computerOpen: false,
      needsYou: false,
      freshTopic: true,
      canSettings: true,
      canComputer: false,
      canNewTopic: true,
      toggleSettings: () => {},
      toggleComputer: () => {},
      newTopic: () => {},
    });
    botChatCleanups.push(unpublish);

    const prevResizeObserver = globalThis.ResizeObserver;
    const prevRaf = window.requestAnimationFrame;
    const prevCancelRaf = window.cancelAnimationFrame;
    const prevGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;
    const observedCallbacks = new Map<Element, ResizeObserverCallback>();
    const pendingRafs = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;

    class FakeResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observedCallbacks.set(target, this.cb);
      }
      unobserve(target: Element) {
        observedCallbacks.delete(target);
      }
      disconnect() {
        for (const [el, fn] of [...observedCallbacks.entries()]) {
          if (fn === this.cb) observedCallbacks.delete(el);
        }
      }
    }
    globalThis.ResizeObserver =
      FakeResizeObserver as unknown as typeof ResizeObserver;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      pendingRafs.set(id, cb);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      pendingRafs.delete(id);
    }) as typeof window.cancelAnimationFrame;

    const flushRaf = () => {
      const callbacks = [...pendingRafs.values()];
      pendingRafs.clear();
      for (const cb of callbacks) cb(performance.now());
    };

    let currentViewportW = 420;
    const makeRect = (left: number, width: number): DOMRect =>
      ({
        left,
        right: left + width,
        top: 0,
        bottom: 44,
        width,
        height: 44,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains("a-monolith")) {
        return makeRect(0, currentViewportW);
      }
      if (this.classList.contains("glass-topbar-start")) {
        return makeRect(10, 62);
      }
      if (this.classList.contains("glass-topbar-end")) {
        return makeRect(currentViewportW - 123, 115);
      }
      if (this.classList.contains("dyn-compact-shell")) {
        return makeRect(0, 112);
      }
      return prevGetBoundingClientRect.call(this);
    };

    try {
      installViewport(currentViewportW);
      const qc = createTestQueryClient();
      // 模拟冷加载：首次挂载时 agents 列表尚未返回，名称先回退为长 UUID
      qc.setQueryData(agentKeys.list(false), []);
      activeQueryClients.push(qc);

      const view = await renderWithAppProviders(
        <GlassShell scope="app" sidebar={<aside data-testid="test-sidebar" />}>
          <div data-testid="test-stage-content">{"对话内容"}</div>
        </GlassShell>,
        { queryClient: qc },
      );

      const monolith = view.getByTestId("workspace-monolith");
      const strip = view.getByTestId("working-crew-strip");
      const shell = view.getByTestId("living-island-shell");
      const compactBtn = view.getByTestId(`working-crew-chip-${longBotId}`);
      expect(compactBtn.textContent).toContain(longBotId);
      // 零内联宽高写入：尺寸完全交给 CSS fit-content + --island-compact-max-w
      expect(shell.style.width).toBe("");
      expect(shell.style.height).toBe("");
      expect(compactBtn.style.width).toBe("");
      expect(strip.style.getPropertyValue("--island-compact-max-w")).toBe(
        "189px",
      );

      // ResizeObserver 仅观察外框与顶栏左右槽，绝不观察灵动岛自身或按钮（彻底打破反馈环）
      expect(observedCallbacks.has(monolith)).toBe(true);
      expect(observedCallbacks.has(shell)).toBe(false);
      expect(observedCallbacks.has(compactBtn)).toBe(false);

      // 模拟 /api/agents 异步返回真实短名「星灵」，文案更新且仍无内联宽高写入
      act(() => {
        qc.setQueryData(agentKeys.list(false), [
          {
            id: longBotId,
            name: "星灵",
            title: "主力助手",
            roleDescription: "",
            avatarSeed: "xingling",
            visibility: "private",
            endpoint: null,
            builtIn: true,
            hasAuth: false,
            hasCallbackToken: false,
            hidden: false,
            pinned: true,
            systemOwned: false,
            canManage: true,
            mine: true,
          },
        ]);
      });

      await waitFor(() => {
        expect(compactBtn.textContent).toContain("星灵");
      });
      expect(shell.style.width).toBe("");
      expect(compactBtn.style.width).toBe("");

      // 外框尺寸变化经单一 rAF 合帧 ResizeObserver 更新 --island-compact-max-w
      currentViewportW = 500;
      const monolithCb = observedCallbacks.get(monolith);
      expect(monolithCb).toBeDefined();
      monolithCb?.(
        [{ target: monolith } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      flushRaf();
      expect(strip.style.getPropertyValue("--island-compact-max-w")).toBe(
        "269px",
      );
      expect(shell.style.width).toBe("");
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
      window.requestAnimationFrame = prevRaf;
      window.cancelAnimationFrame = prevCancelRaf;
      HTMLElement.prototype.getBoundingClientRect = prevGetBoundingClientRect;
    }
  });

  test("380px 竖屏左 [≡][◨] + 右 4 窗控下，超长名 + 并行任务通过 --island-compact-max-w 严格夹紧在拖拽安全距内且拉宽后自动恢复", async () => {
    const { bridge } = createFakeBridge({
      platform: "win32",
      compact: true,
      maximized: false,
    });
    window.chisabotWindow = bridge;

    let currentViewportW = 380;
    const leftOccupiedRight = 72; // 10px + [≡ 30] + 2 + [◨ 30]
    const rightWidthFromEdge = 123; // 4×28 + 3×1 + 8px 右留白
    const compactNaturalW = 285;

    const prevGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;

    const makeRect = (left: number, width: number): DOMRect =>
      ({
        left,
        right: left + width,
        top: 0,
        bottom: 44,
        width,
        height: 44,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains("a-monolith")) {
        return makeRect(0, currentViewportW);
      }
      if (this.classList.contains("glass-topbar-start")) {
        return makeRect(10, leftOccupiedRight - 10);
      }
      if (this.classList.contains("glass-topbar-end")) {
        const rightLeft = currentViewportW - rightWidthFromEdge;
        return makeRect(rightLeft, rightWidthFromEdge - 8);
      }
      if (this.classList.contains("dyn-compact-shell")) {
        // 模拟 CSS width: fit-content; max-width: var(--island-compact-max-w)
        const nav = this.closest<HTMLElement>(".working-crew-strip");
        const cssMaxW = Number.parseFloat(
          nav?.style.getPropertyValue("--island-compact-max-w") || "",
        );
        const clamped =
          Number.isFinite(cssMaxW) && cssMaxW > 0
            ? Math.min(compactNaturalW, cssMaxW)
            : compactNaturalW;
        return makeRect(0, clamped);
      }
      return prevGetBoundingClientRect.call(this);
    };

    try {
      installViewport(currentViewportW);
      const qc = createTestQueryClient();
      qc.setQueryData(agentKeys.list(false), [
        {
          id: "bot-long",
          name: "超级长名字的工程协作智能体",
          title: "并行工程师",
          roleDescription: "",
          avatarSeed: "long",
          visibility: "private",
          endpoint: null,
          builtIn: true,
          hasAuth: false,
          hasCallbackToken: false,
          hidden: false,
          pinned: true,
          systemOwned: false,
          canManage: true,
          mine: true,
        },
        {
          id: "bot-helper",
          name: "核验员",
          title: "辅助伙伴",
          roleDescription: "",
          avatarSeed: "helper",
          visibility: "private",
          endpoint: null,
          builtIn: true,
          hasAuth: false,
          hasCallbackToken: false,
          hidden: false,
          pinned: false,
          systemOwned: false,
          canManage: true,
          mine: true,
        },
      ]);
      qc.setQueryData(workerKeys.owner, [
        {
          id: "w-1",
          title: "子任务 1",
          parentThreadId: "t-1",
          agentId: "bot-long",
          status: "running",
          step: "分析代码",
          plan: [],
          summary: null,
          error: null,
          resultMessageId: null,
          createdAt: "2026-12-08T10:00:00.000Z",
          startedAt: "2026-12-08T10:00:00.000Z",
          finishedAt: null,
        },
        {
          id: "w-2",
          title: "子任务 2",
          parentThreadId: "t-1",
          agentId: "bot-long",
          status: "running",
          step: "执行校验",
          plan: [],
          summary: null,
          error: null,
          resultMessageId: null,
          createdAt: "2026-12-08T10:00:01.000Z",
          startedAt: "2026-12-08T10:00:01.000Z",
          finishedAt: null,
        },
        {
          id: "w-3",
          title: "核验任务",
          parentThreadId: "t-2",
          agentId: "bot-helper",
          status: "running",
          step: "巡检",
          plan: [],
          summary: null,
          error: null,
          resultMessageId: null,
          createdAt: "2026-12-08T10:00:02.000Z",
          startedAt: "2026-12-08T10:00:02.000Z",
          finishedAt: null,
        },
      ]);
      activeQueryClients.push(qc);

      const view = await renderWithAppProviders(
        <GlassShell scope="app" sidebar={<aside data-testid="test-sidebar" />}>
          <div data-testid="test-stage-content">{"对话内容"}</div>
        </GlassShell>,
        { queryClient: qc },
      );

      const strip = view.getByTestId("working-crew-strip");
      const shell = view.getByTestId("living-island-shell");
      const compactBtn = view.getByTestId("working-crew-chip-bot-long");
      expect(compactBtn.textContent).toContain("超级长名字的工程协作智能体");
      expect(compactBtn.textContent).toContain("2 个并行任务运行中");
      expect(view.getByTestId("working-crew-more").textContent).toBe("+1");

      const rightOccupiedLeft380 = currentViewportW - rightWidthFromEdge; // 257
      const maxCompactW380 = computePortraitMaxCompactWidth({
        leftOccupiedRight,
        rightOccupiedLeft: rightOccupiedLeft380,
        containerWidth: currentViewportW,
      });
      expect(maxCompactW380).toBe(149);
      expect(shell.style.width).toBe("");
      expect(strip.style.getPropertyValue("--island-compact-max-w")).toBe(
        "149px",
      );

      const effectiveW380 = Math.min(compactNaturalW, maxCompactW380);
      const renderedCenter380 = Number.parseFloat(strip.style.left);
      // 严格断言渲染后左右边界零侵入，各自保留 ≥ 18px 可拖拽安全热区
      expect(renderedCenter380 - effectiveW380 / 2).toBeGreaterThanOrEqual(
        leftOccupiedRight + PORTRAIT_ISLAND_MIN_GAP_PX,
      );
      expect(renderedCenter380 + effectiveW380 / 2).toBeLessThanOrEqual(
        rightOccupiedLeft380 - PORTRAIT_ISLAND_MIN_GAP_PX,
      );

      // 窗口拉宽至 540px 后，--island-compact-max-w 放宽至 309px，自然宽度 285px 仍保留拖拽安全距
      currentViewportW = 540;
      installViewport(currentViewportW);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      const rightOccupiedLeft540 = currentViewportW - rightWidthFromEdge; // 417
      const maxCompactW540 = 309;
      expect(strip.style.getPropertyValue("--island-compact-max-w")).toBe(
        `${maxCompactW540}px`,
      );
      expect(shell.style.width).toBe("");
      const effectiveW540 = Math.min(compactNaturalW, maxCompactW540);
      const renderedCenter540 = Number.parseFloat(strip.style.left);
      expect(renderedCenter540 - effectiveW540 / 2).toBeGreaterThanOrEqual(
        leftOccupiedRight + PORTRAIT_ISLAND_MIN_GAP_PX,
      );
      expect(renderedCenter540 + effectiveW540 / 2).toBeLessThanOrEqual(
        rightOccupiedLeft540 - PORTRAIT_ISLAND_MIN_GAP_PX,
      );
    } finally {
      HTMLElement.prototype.getBoundingClientRect = prevGetBoundingClientRect;
    }
  });

  test("scope='settings' 竖屏不挂载常驻灵动岛，仅保留融入顶带与 data-mobile='true'", async () => {
    const view = await renderShell("settings", 420);
    const monolith = view.getByTestId("workspace-monolith");
    expect(monolith.getAttribute("data-mobile")).toBe("true");
    expect(view.queryByTestId("working-crew-strip")).toBeNull();
  });

  test("WorkingCrewStrip mode='alert-only'：空闲时返回 null，有待审批或运行态时按 alert-only 浮现并可展开", async () => {
    const unpublish = publishBotChat({
      agentId: "bot-xingling",
      settingsOpen: false,
      computerOpen: false,
      needsYou: false,
      freshTopic: true,
      canSettings: true,
      canComputer: false,
      canNewTopic: true,
      toggleSettings: () => {},
      toggleComputer: () => {},
      newTopic: () => {},
    });
    botChatCleanups.push(unpublish);

    // 1. 空闲态（即使已发布当前对话伙伴）在 alert-only 模式下不渲染
    const idleQc = createTestQueryClient(EMPTY_APPROVALS);
    activeQueryClients.push(idleQc);
    const idleView = await renderWithAppProviders(
      <div className="a-monolith" data-mobile="false">
        <div className="a-stage" />
        <WorkingCrewStrip mode="alert-only" />
      </div>,
      { queryClient: idleQc },
    );
    expect(idleView.queryByTestId("working-crew-strip")).toBeNull();
    cleanup();

    // 2. 存在待审批项时立即浮现，带 data-mode="alert-only" 且可点击展开
    const alertQc = createTestQueryClient(PENDING_APPROVALS);
    activeQueryClients.push(alertQc);
    const alertView = await renderWithAppProviders(
      <div className="a-monolith" data-mobile="false">
        <div className="a-stage" />
        <WorkingCrewStrip mode="alert-only" />
      </div>,
      { queryClient: alertQc },
    );
    const strip = alertView.getByTestId("working-crew-strip");
    expect(strip.getAttribute("data-mode")).toBe("alert-only");
    expect(strip.getAttribute("data-island-state")).toBe("attention");

    const trigger = alertView.getByTestId("working-crew-chip-bot-xingling");
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(strip.getAttribute("data-expanded")).toBe("true");
    });
    expect(alertView.getByTestId("living-island-approval-bar")).toBeTruthy();
  });
});

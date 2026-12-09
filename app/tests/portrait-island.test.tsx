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
import type { ShellScope } from "@/components/layout/glass-topbar";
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
let PORTRAIT_MORE_MENU_ID: typeof import("@/components/layout/glass-topbar").PORTRAIT_MORE_MENU_ID;
let resetToggleTipKeyboardForTest: typeof import("@/components/layout/glass-topbar").resetToggleTipKeyboardForTest;
let computePortraitIslandCenter: typeof import("@/components/layout/working-crew-strip").computePortraitIslandCenter;
let computePortraitMaxCompactWidth: typeof import("@/components/layout/working-crew-strip").computePortraitMaxCompactWidth;
let PORTRAIT_EXPANDED_MARGIN_PX: typeof import("@/components/layout/working-crew-strip").PORTRAIT_EXPANDED_MARGIN_PX;
let PORTRAIT_EXPANDED_MAX_WIDTH: typeof import("@/components/layout/working-crew-strip").PORTRAIT_EXPANDED_MAX_WIDTH;
let PORTRAIT_ISLAND_MIN_GAP_PX: typeof import("@/components/layout/working-crew-strip").PORTRAIT_ISLAND_MIN_GAP_PX;
let SidebarProvider: typeof import("@/components/ui/sidebar").SidebarProvider;
let useOptionalSidebar: typeof import("@/components/ui/sidebar").useOptionalSidebar;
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

function SidebarMobileStateProbe() {
  const sidebar = useOptionalSidebar();
  return (
    <output data-testid="sidebar-mobile-open">
      {sidebar?.openMobile ? "open" : "closed"}
    </output>
  );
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

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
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
  PORTRAIT_MORE_MENU_ID = glassTopBarMod.PORTRAIT_MORE_MENU_ID;
  resetToggleTipKeyboardForTest = glassTopBarMod.resetToggleTipKeyboardForTest;
  computePortraitIslandCenter = crewStripMod.computePortraitIslandCenter;
  computePortraitMaxCompactWidth = crewStripMod.computePortraitMaxCompactWidth;
  PORTRAIT_EXPANDED_MARGIN_PX = crewStripMod.PORTRAIT_EXPANDED_MARGIN_PX;
  PORTRAIT_EXPANDED_MAX_WIDTH = crewStripMod.PORTRAIT_EXPANDED_MAX_WIDTH;
  PORTRAIT_ISLAND_MIN_GAP_PX = crewStripMod.PORTRAIT_ISLAND_MIN_GAP_PX;
  SidebarProvider = sidebarMod.SidebarProvider;
  useOptionalSidebar = sidebarMod.useOptionalSidebar;
  TooltipProvider = tooltipMod.TooltipProvider;
});

afterAll(async () => {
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
});

describe("computePortraitIslandCenter 竖屏防碰撞居中算法", () => {
  test("方案 B 常规竖屏宽度（420 / 390 / 380 / 360px）空闲胶囊严格居中于 50%", () => {
    for (const width of [420, 390, 380, 360]) {
      const leftOccupiedRight = width <= 379 ? 38 : 42;
      const rightOccupiedLeft = width - (width <= 379 ? 94 : 102);
      const center = computePortraitIslandCenter({
        containerWidth: width,
        leftOccupiedRight,
        rightOccupiedLeft,
        islandWidth: 108,
      });
      expect(center).toBe(width / 2);
      expect(center - 54 - leftOccupiedRight).toBeGreaterThanOrEqual(
        PORTRAIT_ISLAND_MIN_GAP_PX,
      );
      expect(rightOccupiedLeft - (center + 54)).toBeGreaterThanOrEqual(
        PORTRAIT_ISLAND_MIN_GAP_PX,
      );
    }
  });

  test("窄宽长活动胶囊触及右侧安全边界时按 10px 最小间距平滑左夹紧", () => {
    const center = computePortraitIslandCenter({
      containerWidth: 360,
      leftOccupiedRight: 38,
      rightOccupiedLeft: 266,
      islandWidth: 176,
    });
    // 右侧上限 = 266 - 10 - 88 = 168 < 180，应精确夹紧到 168
    expect(center).toBe(168);
    expect(266 - (center + 88)).toBe(PORTRAIT_ISLAND_MIN_GAP_PX);
    expect(center - 88 - 38).toBeGreaterThanOrEqual(PORTRAIT_ISLAND_MIN_GAP_PX);
  });

  test("macOS 左上红绿灯区占位偏宽时按 10px 最小间距向右夹紧", () => {
    const center = computePortraitIslandCenter({
      containerWidth: 360,
      leftOccupiedRight: 114,
      rightOccupiedLeft: 320,
      islandWidth: 170,
    });
    // 左侧下限 = 114 + 10 + 85 = 209 > 180
    expect(center).toBe(209);
    expect(center - 85 - 114).toBe(PORTRAIT_ISLAND_MIN_GAP_PX);
  });

  test("可用净空小于最小间距+胶囊宽度时回退到左右净空中点，不越界", () => {
    const center = computePortraitIslandCenter({
      containerWidth: 320,
      leftOccupiedRight: 42,
      rightOccupiedLeft: 218,
      islandWidth: 190,
    });
    expect(center).toBe((42 + 218) / 2);
  });
});

describe("WindowControls 宽屏与竖屏方案 B 精简窗控", () => {
  test("宽屏默认模式（portraitMinimal=false）保留全部 4 枚窗控按钮", () => {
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
    expect(group.getAttribute("data-portrait-minimal")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "小窗模式" }));
    fireEvent.click(view.getByRole("button", { name: "最小化" }));
    fireEvent.click(view.getByRole("button", { name: "最大化" }));
    fireEvent.click(view.getByRole("button", { name: "关闭" }));

    expect(calls).toEqual({
      minimize: 1,
      toggleMaximize: 1,
      close: 1,
      toggleCompact: 1,
    });
  });

  test("竖屏方案 B（portraitMinimal=true）Windows/Linux 仅渲染最小化与关闭 2 键", () => {
    const { bridge, calls } = createFakeBridge({
      platform: "win32",
      compact: true,
      maximized: false,
    });
    const view = render(
      <WindowControls
        bridge={bridge}
        compact
        maximized={false}
        portraitMinimal
      />,
    );
    const group = view.getByRole("group", { name: "窗口" });
    expect(group.getAttribute("data-count")).toBe("2");
    expect(group.getAttribute("data-portrait-minimal")).toBe("true");
    expect(view.queryByRole("button", { name: "小窗模式" })).toBeNull();
    expect(view.queryByRole("button", { name: "恢复窗口" })).toBeNull();
    expect(view.queryByRole("button", { name: "最大化" })).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "最小化" }));
    fireEvent.click(view.getByRole("button", { name: "关闭" }));
    expect(calls.minimize).toBe(1);
    expect(calls.close).toBe(1);
  });

  test("竖屏方案 B（portraitMinimal=true）macOS 不渲染自定义窗控", () => {
    const { bridge } = createFakeBridge({
      platform: "darwin",
      compact: true,
      maximized: false,
    });
    const view = render(
      <WindowControls
        bridge={bridge}
        compact
        maximized={false}
        portraitMinimal
      />,
    );
    expect(view.container.firstChild).toBeNull();
  });
});

describe("GlassTopBar 竖屏方案 B 融入顶带与 ⋯ 玻璃菜单", () => {
  test("Windows 桌面竖屏：左仅 ≡（无品牌字标）、右 ⋯ + 2 窗控、菜单全项与键盘/外部关闭完整", async () => {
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
        <SidebarMobileStateProbe />
      </SidebarProvider>,
      { queryClient: qc },
    );

    const header = view.container.querySelector("header");
    expect(header).not.toBeNull();
    expect(header?.classList.contains("is-portrait-overlay")).toBe(true);
    expect(header?.getAttribute("data-winctrls")).toBe("2");

    // 左侧仅有 ≡ 按钮，无冗余 ChisaBot BrandMark
    const startCluster = header?.querySelector(".glass-topbar-start");
    expect(startCluster?.children.length).toBe(1);
    expect(view.getByTestId("mobile-drawer-toggle")).toBeDefined();
    expect(header?.textContent).not.toContain("ChisaBot");
    expect(startCluster?.querySelector(".portrait-pending-dot")).not.toBeNull();

    // 右侧为 ⋯ + 2 枚窗控（最小化 / 关闭）
    const moreBtn = view.getByTestId("portrait-more-toggle");
    expect(moreBtn.getAttribute("aria-controls")).toBe(PORTRAIT_MORE_MENU_ID);
    expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
    expect(view.getByTestId("portrait-more-pending-dot")).toBeDefined();
    expect(view.getByRole("button", { name: "最小化" })).toBeDefined();
    expect(view.getByRole("button", { name: "关闭" })).toBeDefined();
    expect(view.queryByTestId("mobile-search-toggle")).toBeNull();
    expect(view.queryByTestId("topbar-rail-toggle")).toBeNull();

    // 双击顶带空白区触发最大化，但双击 ⋯ 按钮不触发最大化
    fireEvent.doubleClick(moreBtn);
    expect(calls.toggleMaximize).toBe(0);
    if (header) fireEvent.doubleClick(header);
    expect(calls.toggleMaximize).toBe(1);

    // 同步桥的 compact=true 状态，确保文案为「切回宽屏窗口」
    act(() => {
      emitState({ compact: true, maximized: false });
    });

    // 打开 ⋯ 菜单
    fireEvent.click(moreBtn);
    const menu = view.getByTestId("portrait-more-menu");
    expect(menu.getAttribute("role")).toBe("menu");
    expect(menu.getAttribute("data-surface")).toBe("elevated");
    expect(moreBtn.getAttribute("aria-expanded")).toBe("true");
    expect(view.getByTestId("portrait-more-search").textContent).toContain(
      "搜索伙伴与会话",
    );
    expect(view.getByTestId("portrait-more-workbench").textContent).toContain(
      "打开实时工作台",
    );
    expect(view.getByTestId("portrait-more-pending-badge").textContent).toBe(
      "1",
    );
    expect(view.getByTestId("portrait-more-compact").textContent).toContain(
      "切回宽屏窗口",
    );
    expect(view.getByTestId("portrait-more-maximize").textContent).toContain(
      "最大化 / 还原",
    );

    // 1) 点击工作台：切换抽屉状态并关闭菜单，琥珀点隐藏
    fireEvent.click(view.getByTestId("portrait-more-workbench"));
    expect(view.queryByTestId("portrait-more-menu")).toBeNull();
    expect(view.queryByTestId("portrait-more-pending-dot")).toBeNull();

    // 再次打开确认文案变为「关闭工作台」
    fireEvent.click(moreBtn);
    expect(view.getByTestId("portrait-more-workbench").textContent).toContain(
      "关闭工作台",
    );

    // 2) Esc 关闭菜单并将焦点归还触发按钮
    fireEvent.keyDown(document, { key: "Escape" });
    expect(view.queryByTestId("portrait-more-menu")).toBeNull();
    expect(document.activeElement).toBe(moreBtn);

    // 3) 点击菜单外部 pointerdown 关闭菜单
    fireEvent.click(moreBtn);
    expect(view.getByTestId("portrait-more-menu")).toBeDefined();
    fireEvent.pointerDown(document.body);
    expect(view.queryByTestId("portrait-more-menu")).toBeNull();

    // 4) 点击搜索：打开移动抽屉并标记搜索框聚焦请求
    fireEvent.click(moreBtn);
    fireEvent.click(view.getByTestId("portrait-more-search"));
    expect(view.getByTestId("sidebar-mobile-open").textContent).toBe("open");
    expect(takeSidebarSearchFocus()).toBe(true);

    // 5) 点击切回宽屏窗口与最大化/还原分别调用 bridge
    fireEvent.click(moreBtn);
    fireEvent.click(view.getByTestId("portrait-more-compact"));
    expect(calls.toggleCompact).toBe(1);

    fireEvent.click(moreBtn);
    fireEvent.click(view.getByTestId("portrait-more-maximize"));
    expect(calls.toggleMaximize).toBe(2);
  });

  test("macOS 桌面竖屏：data-winctrls=0，无自定义窗控，⋯ 菜单隐藏最大化并显示 ⌘ 快捷键", async () => {
    const { bridge } = createFakeBridge({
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

    const header = view.container.querySelector("header");
    expect(header?.getAttribute("data-winctrls")).toBe("0");
    expect(view.queryByRole("group", { name: "窗口" })).toBeNull();

    fireEvent.click(view.getByTestId("portrait-more-toggle"));
    expect(view.getByTestId("portrait-more-search").textContent).toContain(
      "⌘K",
    );
    expect(view.getByTestId("portrait-more-compact").textContent).toContain(
      "⌘⇧M",
    );
    expect(view.queryByTestId("portrait-more-maximize")).toBeNull();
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

    // 点击紧缩胶囊展开：宽度按 min(392, 390 - 24) = 366px 夹紧，水平居中于 50%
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
    expect(shell.style.width).toBe(`${expectedW}px`);
    expect(strip.style.left).toBe("50%");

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

  test("idleBot.name 从长 UUID 异步回填为短名后，.dyn-shell 宽度自动收敛且响应紧缩内容 ResizeObserver", async () => {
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
    const observedCallbacks = new Map<Element, ResizeObserverCallback>();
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

    const prevScrollWidthDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollWidth",
    );
    let fontLoadedExtraWidth = 0;
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains("dyn-compact-view")) {
          const text = this.textContent?.trim() ?? "";
          return (text.length > 8 ? 148 : 81) + fontLoadedExtraWidth;
        }
        return 0;
      },
    });

    try {
      installViewport(420);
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

      const shell = view.getByTestId("living-island-shell");
      const compactBtn = view.getByTestId(`working-crew-chip-${longBotId}`);
      expect(compactBtn.textContent).toContain(longBotId);
      expect(shell.style.width).toBe("150px");

      // 模拟 /api/agents 异步返回真实短名「星灵」，不需任何手动点击即自动收敛宽度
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
        expect(shell.style.width).toBe("83px");
      });

      // 模拟字体异步加载引起紧缩按钮 ResizeObserver 尺寸变化，胶囊宽度同步跟随
      const compactCallback = observedCallbacks.get(compactBtn);
      expect(compactCallback).toBeDefined();
      fontLoadedExtraWidth = 5;
      compactCallback?.(
        [{ target: compactBtn } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(shell.style.width).toBe("88px");
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
      if (prevScrollWidthDesc) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollWidth",
          prevScrollWidthDesc,
        );
      } else {
        delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
      }
    }
  });

  test("380px 竖屏超长名 +「2 个并行任务运行中」严格夹紧在净宽上限内，左右零侵入且加宽后自动恢复", async () => {
    const { bridge } = createFakeBridge({
      platform: "win32",
      compact: true,
      maximized: false,
    });
    window.chisabotWindow = bridge;

    let currentViewportW = 380;
    const leftOccupiedRight = 40;
    const rightWidthFromEdge = 97; // 380px 下右侧 ⋯ — × 占 x=283..380

    const prevGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;
    const prevScrollWidthDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollWidth",
    );

    const makeRect = (left: number, width: number): DOMRect =>
      ({
        left,
        right: left + width,
        top: 0,
        bottom: 48,
        width,
        height: 48,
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
      if (this.classList.contains("dyn-shell")) {
        const styledW = Number.parseFloat(this.style.width || "0");
        return makeRect(0, Number.isFinite(styledW) ? styledW : 0);
      }
      return prevGetBoundingClientRect.call(this);
    };

    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains("dyn-compact-view")) {
          // 实测 380px 下长名 +「2 个并行任务运行中」+ 波形 + +1 徽标自然宽度 ~283px
          return 283;
        }
        return 0;
      },
    });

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

      const rightOccupiedLeft380 = currentViewportW - rightWidthFromEdge; // 283
      const maxCompactW380 = computePortraitMaxCompactWidth({
        leftOccupiedRight,
        rightOccupiedLeft: rightOccupiedLeft380,
      });
      expect(maxCompactW380).toBe(223);

      const renderedW380 = Number.parseFloat(shell.style.width);
      const renderedCenter380 = Number.parseFloat(strip.style.left);
      expect(renderedW380).toBeLessThanOrEqual(maxCompactW380);
      expect(renderedW380).toBe(223);
      expect(shell.style.maxWidth).toBe("223px");
      // 严格断言渲染后左右边界零侵入两侧控件安全距（minGap = 10px）
      expect(renderedCenter380 - renderedW380 / 2).toBeGreaterThanOrEqual(
        leftOccupiedRight + PORTRAIT_ISLAND_MIN_GAP_PX,
      );
      expect(renderedCenter380 + renderedW380 / 2).toBeLessThanOrEqual(
        rightOccupiedLeft380 - PORTRAIT_ISLAND_MIN_GAP_PX,
      );

      // 窗口拉宽至 460px 后，净宽增至 303px，胶囊自动放宽回完整自然宽度 285px 且仍零侵入
      currentViewportW = 460;
      installViewport(currentViewportW);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      const rightOccupiedLeft460 = currentViewportW - rightWidthFromEdge; // 363
      const renderedW460 = Number.parseFloat(shell.style.width);
      const renderedCenter460 = Number.parseFloat(strip.style.left);
      expect(renderedW460).toBe(285);
      expect(shell.style.maxWidth).toBe("303px");
      expect(renderedCenter460 - renderedW460 / 2).toBeGreaterThanOrEqual(
        leftOccupiedRight + PORTRAIT_ISLAND_MIN_GAP_PX,
      );
      expect(renderedCenter460 + renderedW460 / 2).toBeLessThanOrEqual(
        rightOccupiedLeft460 - PORTRAIT_ISLAND_MIN_GAP_PX,
      );
    } finally {
      HTMLElement.prototype.getBoundingClientRect = prevGetBoundingClientRect;
      if (prevScrollWidthDesc) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollWidth",
          prevScrollWidthDesc,
        );
      } else {
        delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
      }
    }
  });

  test("scope='settings' 竖屏不挂载灵动岛，仅保留融入顶带与 data-mobile='true'", async () => {
    const view = await renderShell("settings", 420);
    const monolith = view.getByTestId("workspace-monolith");
    expect(monolith.getAttribute("data-mobile")).toBe("true");
    expect(view.queryByTestId("working-crew-strip")).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import {
  ChatWindowControls,
  GlassTopBar,
  initialsOf,
} from "@/components/layout/glass-topbar";
import {
  LEFT_RAIL_DEFAULT_PX,
  parseShellWidths,
  RIGHT_RAIL_DEFAULT_PX,
  readShellWidths,
  SHELL_WIDTHS_STORAGE_KEY,
  ShellSplit,
  writeShellWidths,
} from "@/components/layout/shell-split";
import { PanelRail } from "@/components/panels/panel-rail";
import { ThemeProvider } from "@/components/theme-provider";
import { SidebarProvider, useOptionalSidebar } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  openPanelSheet,
  setPanelRailOpen,
  setPanelSheetOpen,
} from "@/lib/panels/rail-open";
import { SIDEBAR_STORAGE_KEY } from "@/lib/sidebar";

const realFetch = globalThis.fetch;
const prevInnerWidth = window.innerWidth;

function installMedia(match: (query: string) => boolean) {
  window.matchMedia = ((query: string) => ({
    matches: match(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function setWidth(width: number, phone = false) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  if (phone) document.documentElement.setAttribute("data-phone", "");
  else document.documentElement.removeAttribute("data-phone");
  installMedia((query) => {
    if (query.includes("max-width: 767px")) return width <= 767;
    if (query.includes("min-width: 900px")) return width >= 900;
    return false;
  });
}

function fakeDesktopBridge(platform: string, compact = false) {
  return {
    platform,
    minimize() {},
    toggleMaximize() {},
    close() {},
    isMaximized: () => Promise.resolve(false),
    onMaximizedChange: () => () => {},
    toggleCompact() {},
    isCompact: () => Promise.resolve(compact),
    onCompactChange: () => () => {},
    onStateChange: () => () => {},
  };
}

function renderWithProviders(ui: ReactNode, initialPath = "/channel/ch-1") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => ui,
  });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => ui,
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => ui,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, channelRoute, settingsRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  qc.setQueryData(["live-panels", "bot-a"], []);
  qc.setQueryData(["auth", "current-user"], {
    id: "u1",
    name: "测试用户",
    email: "dev@example.com",
  });
  return render(
    <QueryClientProvider client={qc}>
      <ThemeProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

function ToggleProbe() {
  const sidebar = useOptionalSidebar();
  return sidebar?.isMobile ? (
    <GlassTopBar scope="app" workbenchAvailable />
  ) : (
    <ChatWindowControls workbenchAvailable />
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setPanelSheetOpen(false);
  setPanelRailOpen(true);
  document.documentElement.removeAttribute("data-phone");
  delete window.chisabotWindow;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/agents")) {
      return Response.json([
        { id: "bot-a", name: "小A", title: null, hidden: false },
      ]);
    }
    return Response.json({});
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  setPanelSheetOpen(false);
  setPanelRailOpen(true);
  globalThis.fetch = realFetch;
  delete window.chisabotWindow;
  document.documentElement.removeAttribute("data-phone");
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: prevInnerWidth,
  });
  installMedia(() => false);
});

describe("侧栏宽度持久化 schema 校验与 fail-safe", () => {
  test("合法 JSON 读写往返且按数值各自校验", () => {
    writeShellWidths({ left: 300, right: 360 });
    expect(readShellWidths()).toEqual({ left: 300, right: 360 });
    writeShellWidths({ left: 220, right: 520 });
    expect(readShellWidths()).toEqual({ left: 220, right: 520 });
    writeShellWidths({ left: 380, right: 280 });
    expect(readShellWidths()).toEqual({ left: 380, right: 280 });
  });

  test("越界、非有限数、错误类型与损坏 JSON 逐项回落默认宽", () => {
    const def = {
      left: LEFT_RAIL_DEFAULT_PX,
      right: RIGHT_RAIL_DEFAULT_PX,
    };
    expect(parseShellWidths(null)).toEqual(def);
    expect(parseShellWidths("")).toEqual(def);
    expect(parseShellWidths("{broken")).toEqual(def);
    expect(parseShellWidths("null")).toEqual(def);
    expect(parseShellWidths("[300,360]")).toEqual(def);
    expect(parseShellWidths('"300"')).toEqual(def);
    expect(parseShellWidths(JSON.stringify({ left: 219, right: 521 }))).toEqual(
      def,
    );
    expect(parseShellWidths(JSON.stringify({ left: 381, right: 279 }))).toEqual(
      def,
    );
    expect(parseShellWidths(JSON.stringify({ left: -5, right: 0 }))).toEqual(
      def,
    );
    expect(
      parseShellWidths(JSON.stringify({ left: "300", right: "360" })),
    ).toEqual(def);
    expect(
      parseShellWidths(JSON.stringify({ left: null, right: true })),
    ).toEqual(def);
    expect(
      parseShellWidths(JSON.stringify({ left: 219.5, right: 300 })),
    ).toEqual({
      left: LEFT_RAIL_DEFAULT_PX,
      right: 300,
    });
    expect(parseShellWidths(JSON.stringify({ left: 290 }))).toEqual({
      left: 290,
      right: RIGHT_RAIL_DEFAULT_PX,
    });
    // 小数在合法区间内四舍五入取整
    expect(
      parseShellWidths(JSON.stringify({ left: 260.4, right: 311.6 })),
    ).toEqual({
      left: 260,
      right: 312,
    });
  });

  test("localStorage 读取/写入抛 SecurityError 时不崩溃且回落默认宽", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    try {
      expect(readShellWidths()).toEqual({
        left: LEFT_RAIL_DEFAULT_PX,
        right: RIGHT_RAIL_DEFAULT_PX,
      });
      expect(() => writeShellWidths({ left: 300, right: 400 })).not.toThrow();
    } finally {
      if (original) Object.defineProperty(window, "localStorage", original);
    }
    expect(localStorage.getItem(SHELL_WIDTHS_STORAGE_KEY)).toBeNull();
  });
});

describe("GlassTopBar 工作台开关固定右侧槽位", () => {
  for (const scenario of [
    { name: "宽屏 Web 右栏开", width: 1440, platform: null, mobile: false },
    {
      name: "中宽 800px（右栏抽屉模式）Web",
      width: 800,
      platform: null,
      mobile: false,
    },
    { name: "窄窗 640 Web", width: 640, platform: null, mobile: true },
    { name: "窄窗 639 Web", width: 639, platform: null, mobile: true },
    { name: "手机 390 Web", width: 390, platform: null, mobile: true },
    {
      name: "Windows 桌面宽屏右栏开",
      width: 1280,
      platform: "win32",
      mobile: false,
    },
    {
      name: "Windows 桌面窄窗小窗",
      width: 480,
      platform: "win32",
      mobile: true,
    },
    {
      name: "macOS 桌面窄窗小窗",
      width: 480,
      platform: "darwin",
      mobile: true,
    },
  ]) {
    test(`${scenario.name}：开关唯一且位于 .glass-topbar-end 而非左上`, async () => {
      setWidth(scenario.width);
      if (scenario.platform) {
        window.chisabotWindow = fakeDesktopBridge(
          scenario.platform,
          scenario.mobile,
        );
      }
      const view = renderWithProviders(
        <SidebarProvider open onOpenChange={() => {}}>
          <ToggleProbe />
        </SidebarProvider>,
      );
      await view.findByTestId("topbar-rail-toggle");
      const buttons = view.queryAllByTestId("topbar-rail-toggle");
      expect(buttons.length).toBe(1);
      expect(view.queryByTestId("stage-rail-toggle")).toBeNull();
      const btn = buttons[0] as HTMLElement;
      expect(btn.closest(".glass-topbar-end")).not.toBeNull();
      expect(btn.closest(".glass-topbar-start")).toBeNull();
      expect(btn.getAttribute("aria-label")).toMatch(/工作台$/);
      // 开启/关闭两个方向 aria-expanded 都保持在右侧槽位不消失
      const beforeExpanded = btn.getAttribute("aria-expanded");
      fireEvent.click(btn);
      await waitFor(() => {
        const next = view.getByTestId("topbar-rail-toggle");
        expect(next.closest(".glass-topbar-end")).not.toBeNull();
        expect(next.getAttribute("aria-expanded")).toBe(
          beforeExpanded === "true" ? "false" : "true",
        );
      });
      view.unmount();
    });
  }

  test("右栏不可用路由（workbenchAvailable=false）窄窗不渲染悬空开关", async () => {
    setWidth(640);
    const view = renderWithProviders(
      <SidebarProvider open onOpenChange={() => {}}>
        <GlassTopBar scope="app" workbenchAvailable={false} />
      </SidebarProvider>,
    );
    await view.findByTestId("mobile-drawer-toggle");
    expect(view.queryByTestId("topbar-rail-toggle")).toBeNull();
  });

  test("左栏收起时桌面聊天不渲染普通流顶栏，展开入口交给舞台左上角", async () => {
    setWidth(1280);
    localStorage.setItem(SIDEBAR_STORAGE_KEY, "collapsed");
    const view = renderWithProviders(
      <SidebarProvider open={false} onOpenChange={() => {}}>
        <div
          className="a-monolith side-collapsed"
          data-has-workbench="true"
          data-scope="app"
        >
          <main className="glass-main a-stage">
            <ChatWindowControls workbenchAvailable />
          </main>
        </div>
      </SidebarProvider>,
    );
    await view.findByTestId("topbar-rail-toggle");
    expect(view.container.querySelector(".shell-chat-topbar")).toBeNull();
    expect(view.queryByRole("button", { name: "展开机器人列表" })).toBeNull();
  });
});

describe("ChatWindowControls 桌面右上浮层", () => {
  test("桌面 bridge 下浮层同时渲染工作台开关与窗口控制，双击空白处最大化", async () => {
    setWidth(1280);
    let maximized = 0;
    const bridge = fakeDesktopBridge("win32", false);
    bridge.toggleMaximize = () => {
      maximized += 1;
    };
    window.chisabotWindow = bridge;
    const view = renderWithProviders(
      <SidebarProvider open onOpenChange={() => {}}>
        <ChatWindowControls workbenchAvailable />
      </SidebarProvider>,
    );
    await view.findByTestId("topbar-rail-toggle");
    const overlay = view.container.querySelector(".chat-window-controls");
    expect(overlay).not.toBeNull();
    expect(overlay?.querySelector(".win-ctrls")).not.toBeNull();
    expect(
      overlay?.querySelector('[data-testid="topbar-rail-toggle"]'),
    ).not.toBeNull();
    const toggle = view.getByTestId("topbar-rail-toggle");
    fireEvent.doubleClick(toggle);
    expect(maximized).toBe(0);
    if (overlay) fireEvent.doubleClick(overlay);
    expect(maximized).toBe(1);
  });
});

describe("PanelRail 右栏外壳收口（无自研拖拽条/内联 256 宽）", () => {
  test("宽屏右栏不写死内联宽度且不再渲染旧 .glass-rail-handle", async () => {
    setWidth(1280);
    setPanelRailOpen(true);
    renderWithProviders(<PanelRail />, "/?agent=bot-a");
    await waitFor(() => {
      expect(document.querySelector("#chisabot-panel-rail")).not.toBeNull();
    });
    const rail = document.querySelector("#chisabot-panel-rail") as HTMLElement;
    expect(rail.style.width).toBe("");
    expect(rail.querySelector(".glass-rail-handle")).toBeNull();
    await waitFor(() => {
      expect(
        rail.querySelector('[data-testid="panel-rail-close"]'),
      ).not.toBeNull();
    });
  });

  test("窄窗 640 Sheet 抽屉无内联宽度覆盖、右上角关闭键可关、Esc 可关", async () => {
    setWidth(640);
    const view = renderWithProviders(<PanelRail />, "/?agent=bot-a");
    act(() => openPanelSheet("user"));
    const sheet = await waitFor(() => {
      const el = document.querySelector(
        "#chisabot-panel-sheet",
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(sheet.style.width).toBe("");
    expect(sheet.classList.contains("lg-surface")).toBe(false);
    expect(sheet.getAttribute("data-side")).toBe("right");
    const closeBtn = await view.findByTestId("panel-sheet-close");
    const aria = closeBtn.getAttribute("aria-label") || "";
    expect(aria).toMatch(/[一-龥]/);
    expect(closeBtn.querySelector("svg")).not.toBeNull();

    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(document.querySelector("#chisabot-panel-sheet")).toBeNull();
    });

    act(() => openPanelSheet("user"));
    await waitFor(() => {
      expect(document.querySelector("#chisabot-panel-sheet")).not.toBeNull();
    });
    fireEvent.keyDown(document, { key: "Escape", code: "Escape", keyCode: 27 });
    await waitFor(() => {
      expect(document.querySelector("#chisabot-panel-sheet")).toBeNull();
    });
  });
});

describe("ShellSplit 分栏结构", () => {
  test("三栏 Panel 与两条 separator 角色语义正确，收起态禁用对应把手", () => {
    const view = render(
      <ShellSplit
        leftCollapsed={false}
        mobile={false}
        right={<div>右栏内容</div>}
        rightCollapsed={false}
        scope="app"
        sidebar={<div>左栏内容</div>}
      >
        <div>主区内容</div>
      </ShellSplit>,
    );
    expect(view.container.querySelectorAll("[data-separator]")).toHaveLength(2);
    const leftSep = view.getByTestId("left-rail-resize-handle");
    const rightSep = view.getByTestId("right-rail-resize-handle");
    expect(leftSep.getAttribute("role")).toBe("separator");
    expect(leftSep.getAttribute("aria-orientation")).toBe("vertical");
    expect(leftSep.getAttribute("aria-disabled")).toBeNull();
    expect(rightSep.getAttribute("aria-disabled")).toBeNull();
    expect(view.getByTestId("shell-stage-panel").textContent).toContain(
      "主区内容",
    );
    expect(view.getByTestId("shell-right-panel").textContent).toContain(
      "右栏内容",
    );
    const stageCard = view.container.querySelector(".shell-stage-card");
    expect(stageCard?.getAttribute("data-surface")).toBe("panel");
    const stageContent = view.container.querySelector(".shell-stage-content");
    expect(stageContent?.textContent).toContain("主区内容");
    expect(stageCard?.contains(stageContent)).toBe(false);
    const rightCard = view.container.querySelector(".shell-right-card");
    expect(rightCard?.getAttribute("data-surface")).toBe("panel");
    expect(rightCard?.textContent).toContain("右栏内容");

    view.rerender(
      <ShellSplit
        leftCollapsed
        mobile={false}
        right={<div>右栏内容</div>}
        rightCollapsed
        scope="app"
        sidebar={<div>左栏内容</div>}
      >
        <div>主区内容</div>
      </ShellSplit>,
    );
    expect(leftSep.getAttribute("aria-disabled")).toBe("true");
    expect(rightSep.getAttribute("aria-disabled")).toBe("true");
    expect(leftSep.getAttribute("data-separator")).toBe("disabled");
    expect(rightSep.getAttribute("data-separator")).toBe("disabled");
  });

  test("跨 scope 隐藏右栏时内容不重挂，舞台/右栏卡片退出材质并保留稳定包裹层", () => {
    const view = render(
      <ShellSplit
        leftCollapsed={false}
        mobile={false}
        right={<div className="probe-right">右栏内容</div>}
        rightCollapsed={false}
        scope="app"
        sidebar={<div>左栏内容</div>}
      >
        <div className="probe-stage">主区内容</div>
      </ShellSplit>,
    );
    const rightProbe = view.container.querySelector(".probe-right");
    const stageProbe = view.container.querySelector(".probe-stage");
    const stageContent = view.container.querySelector(".shell-stage-content");
    expect(rightProbe).not.toBeNull();
    expect(stageProbe).not.toBeNull();
    expect(stageContent?.contains(stageProbe)).toBe(true);

    view.rerender(
      <ShellSplit
        leftCollapsed={false}
        mobile={false}
        right={<div className="probe-right">右栏内容</div>}
        rightCollapsed
        rightHidden
        scope="settings"
        sidebar={<div>左栏内容</div>}
      >
        <div className="probe-stage">主区内容</div>
      </ShellSplit>,
    );
    expect(view.container.querySelector(".probe-right")).toBe(rightProbe);
    expect(view.container.querySelector(".probe-stage")).toBe(stageProbe);
    expect(view.container.querySelector(".shell-stage-content")).toBe(
      stageContent,
    );
    const stageCard = view.container.querySelector(".shell-stage-card");
    expect(stageCard?.hasAttribute("hidden")).toBe(true);
    expect(stageCard?.getAttribute("data-surface")).toBeNull();
    expect(
      view.container
        .querySelector(".shell-right-card")
        ?.getAttribute("data-surface"),
    ).toBeNull();
    const rightCardAfter = view.container.querySelector(".shell-right-card");
    expect(rightCardAfter?.classList.contains("hidden")).toBe(true);
    expect(rightCardAfter?.getAttribute("data-right-hidden")).toBe("true");
    expect(
      view.container
        .querySelector(".shell-right-panel")
        ?.classList.contains("hidden"),
    ).toBe(true);
  });

  test("initialsOf 对 emoji 开头名字不产生孤立代理对", () => {
    expect(initialsOf("🤖 Chisa", undefined)).toBe("🤖C");
    expect(initialsOf("小北", undefined)).toBe("小");
    expect(initialsOf(null, "🤖bot@example.com")).toBe("🤖B");
  });
});

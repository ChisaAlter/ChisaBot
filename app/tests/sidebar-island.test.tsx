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
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import {
  isSidebarPeekOpen,
  reduceSidebarPeek,
  SidebarIsland,
  type SidebarPeekState,
} from "@/components/layout/sidebar-island";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { authKeys } from "@/lib/auth/keys";
import { settleReactWork } from "./settle-react-work";

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;
const activeClients: QueryClient[] = [];

class StubWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly readyState = StubWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {}
}

function mustQuery<T extends Element>(root: ParentNode, selector: string): T {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`Missing element matching ${selector}`);
  return found;
}

function createSeededClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
  activeClients.push(client);
  client.setQueryData(authKeys.currentUser(), {
    id: "u1",
    email: "test@example.com",
    name: "测试用户",
    role: "admin",
  });
  return client;
}

function IslandHarness() {
  const [childMenuFlag, setChildMenuFlag] = useState(false);
  return (
    <div>
      <SidebarProvider defaultOpen={false}>
        <SidebarIsland
          actions={
            <button aria-label="快捷动作" type="button">
              {"+"}
            </button>
          }
          ariaLabel="机器人"
          peekContent={({ closePeek, onChildMenuOpenChange }) => (
            <div>
              <button
                data-testid="peek-select-item"
                onClick={closePeek}
                type="button"
              >
                {"选择机器人"}
              </button>
              <button
                data-testid="peek-toggle-child-menu"
                onClick={() => {
                  const next = !childMenuFlag;
                  setChildMenuFlag(next);
                  onChildMenuOpenChange(next);
                }}
                type="button"
              >
                {childMenuFlag ? "关闭子菜单" : "打开子菜单"}
              </button>
            </div>
          )}
          peekTitle="切换机器人"
          peekTriggerContent={
            <span className="glass-mini-peek-name">{"千纱"}</span>
          }
          scope="app"
        />
      </SidebarProvider>
      <div data-testid="outside-area">{"外部区域"}</div>
      <div data-slot="dropdown-menu-content" data-testid="portal-menu">
        {"弹层内容"}
      </div>
    </div>
  );
}

async function renderHarness() {
  const client = createSeededClient();
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <TaskCenterProvider>
            <IslandHarness />
            <Outlet />
          </TaskCenterProvider>
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
  });
  await settleReactWork();
  if (!view) throw new Error("Render failed");
  return view;
}

async function waitMs(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  await settleReactWork();
}

beforeAll(() => {
  GlobalRegistrator.register({
    url: "http://localhost/",
    width: 1440,
    height: 900,
  });
  globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;
});

beforeEach(() => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        user: { id: "u1", email: "test@example.com", name: "测试用户" },
        preferences: {},
      }),
    { preconnect() {} },
  ) as typeof fetch;
  window.localStorage.clear();
});

afterEach(async () => {
  cleanup();
  await settleReactWork();
  for (const client of activeClients.splice(0)) client.clear();
  window.localStorage.clear();
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  globalThis.WebSocket = realWebSocket;
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

describe("SidebarIsland 状态机与交互回归", () => {
  test("reduceSidebarPeek 穷举状态转移", () => {
    const states: SidebarPeekState[] = ["closed", "hover-open", "pinned-open"];
    expect(states.map(isSidebarPeekOpen)).toEqual([false, true, true]);

    expect(reduceSidebarPeek("closed", { type: "POINTER_ENTER" })).toBe(
      "hover-open",
    );
    expect(reduceSidebarPeek("hover-open", { type: "POINTER_ENTER" })).toBe(
      "hover-open",
    );
    expect(reduceSidebarPeek("pinned-open", { type: "POINTER_ENTER" })).toBe(
      "pinned-open",
    );

    expect(
      reduceSidebarPeek("hover-open", {
        type: "POINTER_LEAVE_TIMEOUT",
        childMenuOpen: false,
      }),
    ).toBe("closed");
    expect(
      reduceSidebarPeek("hover-open", {
        type: "POINTER_LEAVE_TIMEOUT",
        childMenuOpen: true,
      }),
    ).toBe("pinned-open");
    expect(
      reduceSidebarPeek("pinned-open", {
        type: "POINTER_LEAVE_TIMEOUT",
        childMenuOpen: false,
      }),
    ).toBe("pinned-open");
    expect(
      reduceSidebarPeek("closed", {
        type: "POINTER_LEAVE_TIMEOUT",
        childMenuOpen: false,
      }),
    ).toBe("closed");

    expect(reduceSidebarPeek("closed", { type: "TOGGLE_CLICK" })).toBe(
      "pinned-open",
    );
    expect(reduceSidebarPeek("hover-open", { type: "TOGGLE_CLICK" })).toBe(
      "pinned-open",
    );
    expect(reduceSidebarPeek("pinned-open", { type: "TOGGLE_CLICK" })).toBe(
      "closed",
    );

    for (const state of states) {
      expect(reduceSidebarPeek(state, { type: "DISMISS" })).toBe("closed");
    }
  });

  test("鼠标悬停打开、移入抽屉保持、移出超时收起，触控悬停不触发", async () => {
    const view = await renderHarness();
    const nav = mustQuery<HTMLElement>(view.container, "nav.glass-mini");
    const trigger = mustQuery<HTMLButtonElement>(
      view.container,
      '[data-testid="sidebar-island-peek-trigger"]',
    );
    const peek = mustQuery<HTMLElement>(view.container, ".glass-mini-peek");

    expect(nav.getAttribute("data-peek-state")).toBe("closed");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(peek.hasAttribute("inert")).toBe(true);
    expect(
      peek.querySelector('[data-testid="sidebar-account-dock"]'),
    ).not.toBeNull();

    await act(async () => {
      fireEvent.pointerEnter(trigger, { pointerType: "touch" });
    });
    expect(nav.getAttribute("data-peek-state")).toBe("closed");

    await act(async () => {
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    });
    expect(nav.getAttribute("data-peek-state")).toBe("hover-open");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(peek.getAttribute("data-open")).toBe("true");
    expect(peek.hasAttribute("inert")).toBe(false);

    await act(async () => {
      fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
      fireEvent.pointerEnter(peek, { pointerType: "mouse" });
    });
    await waitMs(190);
    expect(nav.getAttribute("data-peek-state")).toBe("hover-open");

    await act(async () => {
      fireEvent.pointerLeave(peek, { pointerType: "mouse" });
    });
    await waitMs(190);
    expect(nav.getAttribute("data-peek-state")).toBe("closed");
    expect(peek.hasAttribute("inert")).toBe(true);
  });

  test("点击钉住 / 解钉，子菜单打开期间离开自动升格为 pinned-open", async () => {
    const view = await renderHarness();
    const nav = mustQuery<HTMLElement>(view.container, "nav.glass-mini");
    const trigger = mustQuery<HTMLButtonElement>(
      view.container,
      '[data-testid="sidebar-island-peek-trigger"]',
    );
    const toggleChild = mustQuery<HTMLButtonElement>(
      view.container,
      '[data-testid="peek-toggle-child-menu"]',
    );

    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");
    await act(async () => {
      fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    });
    await waitMs(190);
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");

    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(nav.getAttribute("data-peek-state")).toBe("closed");

    await act(async () => {
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      fireEvent.click(toggleChild);
      fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    });
    await waitMs(190);
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");

    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");

    await act(async () => {
      fireEvent.click(toggleChild);
    });
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(nav.getAttribute("data-peek-state")).toBe("closed");
  });

  test("外部 pointerdown、普通 Escape 与选中项收起；Portal 弹层及输入法 Escape 不误关闭", async () => {
    const view = await renderHarness();
    const nav = mustQuery<HTMLElement>(view.container, "nav.glass-mini");
    const trigger = mustQuery<HTMLButtonElement>(
      view.container,
      '[data-testid="sidebar-island-peek-trigger"]',
    );
    const outside = mustQuery<HTMLElement>(
      view.container,
      '[data-testid="outside-area"]',
    );
    const portalMenu = mustQuery<HTMLElement>(
      view.container,
      '[data-testid="portal-menu"]',
    );
    const selectItem = mustQuery<HTMLButtonElement>(
      view.container,
      '[data-testid="peek-select-item"]',
    );

    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");

    await act(async () => {
      fireEvent.pointerDown(portalMenu, { pointerType: "mouse" });
    });
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");

    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    });
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");

    await act(async () => {
      fireEvent.pointerDown(outside, { pointerType: "mouse" });
    });
    expect(nav.getAttribute("data-peek-state")).toBe("closed");

    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(nav.getAttribute("data-peek-state")).toBe("pinned-open");
    await act(async () => {
      fireEvent.click(selectItem);
    });
    expect(nav.getAttribute("data-peek-state")).toBe("closed");
  });
});

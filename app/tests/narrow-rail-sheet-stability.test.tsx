import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { PanelRail } from "@/components/panels/panel-rail";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { agentKeys } from "@/lib/agents/queries";
import { confirmationPageQueryOptions } from "@/lib/confirmations";
import { workerKeys } from "@/lib/conversations/workers";
import { KeptVisibleContext } from "@/lib/kept-visible";
import { setPanelRailOpen, setPanelSheetOpen } from "@/lib/panels/rail-open";
import { beginResizing, initResizeState } from "@/lib/resize-state";
import {
  taskCenterKeys,
  taskCenterSnapshotOptions,
} from "@/lib/task-center-api";
import { workflowKeys, workflowLibraryQueryOptions } from "@/lib/workflows";
import { settleReactWork } from "./settle-react-work";

/**
 * v6 全断点统一工作台抽屉开关（顶栏 ◨）：
 * 窄窗（< 1280px）不再挂载右侧突出悬浮把手 .rail-tab.is-narrow，也不再置位 body[data-has-narrow-rail]，
 * 从而消除底部输入框左偏约 35px 与右侧卡片重叠；抽屉开关由顶栏 ◨（setPanelSheetOpen）统一触发，
 * 打开时仅挂载 #chisabot-panel-sheet 并置位 body[data-has-sheet] 供顶栏同步桌面窗口控制区。
 */

let wideMatches = false;
const mqlListeners = new Set<() => void>();
const realFetch = globalThis.fetch;
let realMatchMedia: typeof window.matchMedia | undefined;

function setWideViewport(wide: boolean) {
  wideMatches = wide;
  for (const listener of mqlListeners) listener();
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query.includes("1280px") ? wideMatches : false;
    },
    media: query,
    onchange: null,
    addListener(cb: () => void) {
      mqlListeners.add(cb);
    },
    removeListener(cb: () => void) {
      mqlListeners.delete(cb);
    },
    addEventListener(_type: string, cb: EventListenerOrEventListenerObject) {
      if (typeof cb === "function") mqlListeners.add(cb as () => void);
    },
    removeEventListener(_type: string, cb: EventListenerOrEventListenerObject) {
      if (typeof cb === "function") mqlListeners.delete(cb as () => void);
    },
    dispatchEvent() {
      return false;
    },
  })) as typeof window.matchMedia;
});

afterEach(async () => {
  setPanelSheetOpen(false);
  setPanelRailOpen(true);
  wideMatches = false;
  mqlListeners.clear();
  initResizeState()();
  cleanup();
  await settleReactWork();
  document.body.removeAttribute("data-has-narrow-rail");
  window.localStorage.removeItem("chisabot-panel-rail-width");
  window.localStorage.removeItem("chisabot-panel-rail");
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  if (realMatchMedia) window.matchMedia = realMatchMedia;
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

function createTestClient() {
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
  client.setQueryData(agentKeys.list(), [{ id: "bot-1", name: "千纱" }]);
  client.setQueryData(["live-panels", "bot-1"], []);
  client.setQueryData(taskCenterKeys.snapshot, {
    running: true,
    concurrency: 2,
    counts: {
      inbox: 0,
      queued: 0,
      planning: 0,
      running: 0,
      waiting_dependencies: 0,
      waiting_approval: 0,
      paused: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
    },
    tasks: [],
    outbox: [],
    sources: [],
  });
  client.setQueryData(workflowKeys.library, {
    presets: [],
    mine: [],
    runs: [],
  });
  return client;
}

describe("窄窗面板抽屉与右栏轮询门控", () => {
  test("窄窗由顶栏统一开关抽屉：全程零 .rail-tab.is-narrow 且不置位 body[data-has-narrow-rail]，打开抽屉时挂起 data-has-sheet", async () => {
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({
          user: { id: "u1", email: "test@example.com", name: "测试" },
          preferences: {},
          items: [],
          presets: [],
          mine: [],
          runs: [],
        }),
      { preconnect() {} },
    ) as typeof fetch;

    wideMatches = false;
    const queryClient = createTestClient();
    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={queryClient}>
          <TaskCenterProvider>
            <PanelRail />
          </TaskCenterProvider>
        </QueryClientProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<RouterProvider router={router} />);
    });
    await settleReactWork();

    // 1. 窄窗初始挂载：无突出把手 .rail-tab.is-narrow，不置位 body[data-has-narrow-rail]
    expect(document.body.hasAttribute("data-has-narrow-rail")).toBe(false);
    expect(view?.container.querySelector(".rail-tab.is-narrow")).toBeNull();
    expect(document.body.hasAttribute("data-has-sheet")).toBe(false);

    // 2. 通过统一入口（顶栏工作台钮 setPanelSheetOpen(true)）打开抽屉：关闭键出现且挂起 body[data-has-sheet]
    await act(async () => {
      setPanelSheetOpen(true);
    });
    await settleReactWork();
    expect(view?.container.querySelector(".rail-tab.is-narrow")).toBeNull();
    expect(
      document.querySelector('[data-testid="panel-sheet-close"]'),
    ).not.toBeNull();
    expect(document.body.hasAttribute("data-has-narrow-rail")).toBe(false);
    expect(document.body.hasAttribute("data-has-sheet")).toBe(true);

    // 3. 关闭抽屉：移除 body[data-has-sheet]，依旧不挂载 .rail-tab.is-narrow 或 data-has-narrow-rail
    await act(async () => {
      setPanelSheetOpen(false);
    });
    await settleReactWork();
    expect(view?.container.querySelector(".rail-tab.is-narrow")).toBeNull();
    expect(document.body.hasAttribute("data-has-narrow-rail")).toBe(false);
    expect(document.body.hasAttribute("data-has-sheet")).toBe(false);

    // 4. 窗口拉宽至 >= 1280px 再缩回并卸载：全程保持干净状态
    await act(async () => {
      setWideViewport(true);
    });
    await settleReactWork();
    expect(document.body.hasAttribute("data-has-narrow-rail")).toBe(false);

    await act(async () => {
      setWideViewport(false);
    });
    await settleReactWork();
    expect(document.body.hasAttribute("data-has-narrow-rail")).toBe(false);

    await act(async () => {
      view?.unmount();
    });
    await settleReactWork();
    expect(document.body.hasAttribute("data-has-narrow-rail")).toBe(false);
    expect(document.body.hasAttribute("data-has-sheet")).toBe(false);
  });

  test("任务快照与工作流库查询在 poll=false 时暂停后台轮询，默认按活跃/空闲自适应节奏", () => {
    const activeSnapshot = taskCenterSnapshotOptions();
    const pausedSnapshot = taskCenterSnapshotOptions({ poll: false });
    expect(typeof activeSnapshot.refetchInterval).toBe("function");
    const snapInterval = activeSnapshot.refetchInterval as (q: {
      state: {
        data?: {
          counts?: Record<string, number>;
          decisionCounts?: { pending: number };
        };
      };
    }) => number | false;
    expect(snapInterval({ state: { data: { counts: { running: 1 } } } })).toBe(
      5_000,
    );
    expect(snapInterval({ state: { data: { counts: { running: 0 } } } })).toBe(
      60_000,
    );
    expect(activeSnapshot.refetchIntervalInBackground).toBe(false);
    expect(pausedSnapshot.refetchInterval).toBe(false);
    expect(pausedSnapshot.refetchIntervalInBackground).toBe(false);

    const activeWf = workflowLibraryQueryOptions();
    const pausedWf = workflowLibraryQueryOptions({ poll: false });
    expect(activeWf.refetchIntervalInBackground).toBe(false);
    expect(pausedWf.refetchIntervalInBackground).toBe(false);
    const activeFn = activeWf.refetchInterval as (q: {
      state: {
        status: string;
        data: { runs: { status: string }[] } | undefined;
        errorUpdateCount: number;
      };
    }) => number | false;
    const pausedFn = pausedWf.refetchInterval as (q: {
      state: {
        status: string;
        data: { runs: { status: string }[] } | undefined;
        errorUpdateCount: number;
      };
    }) => number | false;
    const runningState = {
      state: {
        status: "success",
        data: { runs: [{ status: "running" }] },
        errorUpdateCount: 0,
      },
    };
    const errorState = {
      state: { status: "error", data: undefined, errorUpdateCount: 1 },
    };
    expect(activeFn(runningState)).toBe(3_000);
    expect(activeFn(errorState)).toBe(5_000);
    expect(pausedFn(runningState)).toBe(false);
    expect(pausedFn(errorState)).toBe(false);

    const activeConfirm = confirmationPageQueryOptions({ view: "actionable" });
    const pausedConfirm = confirmationPageQueryOptions({
      view: "actionable",
      poll: false,
    });
    expect(pausedConfirm.queryKey).toEqual(activeConfirm.queryKey);
    expect(pausedConfirm.refetchInterval).toBe(false);
    expect(pausedConfirm.refetchIntervalInBackground).toBe(false);
    const activeConfirmFn = activeConfirm.refetchInterval as (q: {
      state: { data?: { requests?: unknown[] } };
    }) => number | false;
    expect(activeConfirmFn({ state: { data: undefined } })).toBe(false);
    expect(activeConfirmFn({ state: { data: {} } })).toBe(false);
  });

  test("宽窗展开态仅显示顶栏收起键而不显示右缘「面板」把手，收起后显示把手且切换过程走纯 GPU 动效标记", async () => {
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({
          user: { id: "u1", email: "test@example.com", name: "测试" },
          preferences: {},
          items: [],
          presets: [],
          mine: [],
          runs: [],
        }),
      { preconnect() {} },
    ) as typeof fetch;

    // 模拟历史版本保存的过窄 300px 宽度，验证会被平滑提升到 >= 320px，防止三标签挤掉收起键
    window.localStorage.setItem("chisabot-panel-rail-width", "300");
    wideMatches = true;
    setPanelRailOpen(true);

    const queryClient = createTestClient();
    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={queryClient}>
          <TaskCenterProvider>
            <PanelRail />
          </TaskCenterProvider>
        </QueryClientProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<RouterProvider router={router} />);
    });
    await settleReactWork();

    // 展开态：不渲染 .rail-tab 把手，顶栏操作区包含收起键，宽度已抬升到 320px
    expect(view?.container.querySelector(".rail-tab")).toBeNull();
    const rail = view?.container.querySelector<HTMLElement>(
      "#chisabot-panel-rail",
    );
    expect(rail?.getAttribute("data-state")).toBe("expanded");
    expect(rail?.style.width).toBe("320px");
    const closeBtn = view?.container.querySelector<HTMLButtonElement>(
      '.rail-head .rail-head-actions [data-testid="panel-rail-close"]',
    );
    expect(closeBtn).not.toBeNull();

    // 点击收起键：切入 closing 动效；方案 A 桌面宽窗由顶栏工作台钮控制开合，不再挂突出右边缘 .rail-tab
    await act(async () => {
      if (closeBtn) fireEvent.click(closeBtn);
    });
    expect(rail?.getAttribute("data-state")).toBe("collapsed");
    expect(rail?.getAttribute("data-rail-motion")).toBe("closing");
    expect(view?.container.querySelector(".rail-tab")).toBeNull();

    // 重新展开右栏：立即进入 opening 动效
    await act(async () => {
      setPanelRailOpen(true);
    });
    expect(view?.container.querySelector(".rail-tab")).toBeNull();
    expect(rail?.getAttribute("data-state")).toBe("expanded");
    expect(rail?.getAttribute("data-rail-motion")).toBe("opening");
  });

  test("CSS 守卫：.rail-tab 禁止 both 锁态，.rail-tabs 弹性等分防裁切，.glass-rail 零 width/padding 逐帧重排且接入 glass-hold", () => {
    const stylesCss = readFileSync(
      join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    const materialsCss = readFileSync(
      join(import.meta.dir, "../src/styles/materials.css"),
      "utf8",
    );

    // 1. .rail-tab 仅用 backwards（禁止 both/forwards 级联锁死 opacity）
    expect(stylesCss).toContain(
      "animation: rail-tab-in var(--dur-2) var(--ease-out) 120ms backwards;",
    );
    expect(stylesCss).not.toContain(
      "animation: rail-tab-in var(--dur-2) var(--ease-out) 120ms both;",
    );

    // 2. 顶栏操作区 flex: none 贴右，三标签网格可弹性收缩且滑块等分
    expect(stylesCss).toMatch(
      /\.rail-head-actions\s*\{[^}]*margin-left:\s*auto;\s*flex:\s*none;/,
    );
    expect(stylesCss).toContain("width: calc((100% - 6px) / 3);");

    // 3. .glass-rail 不再对 width / padding 做逐帧布局过渡
    const glassRailRule = stylesCss.match(/\.glass-rail\s*\{([^}]*)\}/);
    expect(glassRailRule?.[1]).not.toMatch(
      /transition\s*:[^;]*(?:width|padding)/,
    );

    // 4. 宽窗展开期接入 glass-hold，收起态与关闭期剥离模糊
    expect(materialsCss).toContain(
      '.glass-rail[data-rail-motion="opening"] > .rail-card',
    );
    expect(materialsCss).toContain(
      '.glass-rail:is(.is-collapsed, [data-rail-motion="closing"]) > .rail-card',
    );

    // 5. materials.css 消费预合成色标（零逐气泡实时 color-mix 求值），且 html[data-resizing] 抑制跨断点并发入场动画
    expect(materialsCss).not.toContain("color-mix(");
    expect(stylesCss).toMatch(
      /html\[data-resizing\]\s*:is\([\s\S]*?\.rail-tab[\s\S]*?\.ch-content-enter[\s\S]*?\)\s*\{\s*animation:\s*none;/,
    );

    // 6. 宽窗右栏收起（closing）必须锚定 --glass-top 且 height: auto（禁止 top: 0 撞入顶栏并拉高）。
    // 安装提示在 CB-156 后只住主列普通流，不再参与右栏垂直定位；这里防止重新接回死掉的 body 属性旁路。
    const closingRailRule = stylesCss.match(
      /\.glass-rail\[data-rail-motion="closing"\]\s*\{([^}]*)\}/,
    );
    expect(closingRailRule?.[1]).toContain("top: var(--glass-top);");
    expect(closingRailRule?.[1]).toContain("height: auto;");
    expect(closingRailRule?.[1]).not.toMatch(/\btop:\s*0\s*;/);
    expect(stylesCss).not.toContain(
      'body[data-install-hint="open"] .glass-rail',
    );

    // 7. html[data-resizing] 抑制侧栏、壁纸与面板过渡/动画（防小窗↔大窗跨断点并发重排）
    expect(stylesCss).toMatch(
      /html\[data-resizing\]\s*:is\([\s\S]*?\[data-slot="sidebar-gap"\][\s\S]*?\[data-slot="sidebar-container"\][\s\S]*?\.chisabot-wallpaper-img[\s\S]*?\.live-panel[\s\S]*?\)\s*\{\s*transition:\s*none;/,
    );
  });

  test("小窗切回大窗（缩放期）跨断点首帧先画右栏玻璃壳，下一帧 rAF 渐进挂载重内容；非缩放期首帧同步挂载", async () => {
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({
          user: { id: "u1", email: "test@example.com", name: "测试" },
          preferences: {},
          items: [],
          presets: [],
          mine: [],
          runs: [],
        }),
      { preconnect() {} },
    ) as typeof fetch;

    const realRaf = window.requestAnimationFrame;
    const realCancelRaf = window.cancelAnimationFrame;
    let rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      if (id > 0 && id <= rafQueue.length) {
        rafQueue[id - 1] = () => {};
      }
    }) as typeof window.cancelAnimationFrame;

    try {
      wideMatches = false;
      setPanelRailOpen(true);

      const queryClient = createTestClient();
      const rootRoute = createRootRoute({
        component: () => (
          <QueryClientProvider client={queryClient}>
            <TaskCenterProvider>
              <PanelRail />
            </TaskCenterProvider>
          </QueryClientProvider>
        ),
      });
      const router = createRouter({
        routeTree: rootRoute,
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });

      let view: ReturnType<typeof render> | undefined;
      await act(async () => {
        view = render(<RouterProvider router={router} />);
      });
      await settleReactWork();

      // 1. 缩放期窄→宽：首帧右栏壳体立现，重型 PanelRailBody 暂缓 1 帧
      await act(async () => {
        beginResizing(220);
        setWideViewport(true);
      });
      expect(
        view?.container.querySelector("#chisabot-panel-rail"),
      ).not.toBeNull();
      expect(
        view?.container.querySelector('[data-testid="panel-rail-close"]'),
      ).toBeNull();

      // 下一帧 rAF 后立即挂载完整内容
      await act(async () => {
        const pending = rafQueue;
        rafQueue = [];
        for (const cb of pending) cb(performance.now());
      });
      await settleReactWork();
      expect(
        view?.container.querySelector('[data-testid="panel-rail-close"]'),
      ).not.toBeNull();

      // 2. 复位到窄窗并结束缩放期，非缩放期窄→宽首帧同步挂载完整内容
      initResizeState()();
      await act(async () => {
        setWideViewport(false);
      });
      await settleReactWork();
      await act(async () => {
        setWideViewport(true);
      });
      expect(
        view?.container.querySelector('[data-testid="panel-rail-close"]'),
      ).not.toBeNull();
    } finally {
      window.requestAnimationFrame = realRaf;
      window.cancelAnimationFrame = realCancelRaf;
    }
  });

  test("宽窗收起态及隐藏态（KeptVisibleContext=false）均不触发 4 路摘要查询的后台轮询，展开后不挂载 .rail-tab", async () => {
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/workers")) return Response.json({ workers: [] });
        if (url.includes("/api/confirmations/requests")) {
          return Response.json({ requests: [], nextCursor: null });
        }
        return Response.json({
          user: { id: "u1", email: "test@example.com", name: "测试" },
          preferences: {},
          items: [],
          presets: [],
          mine: [],
          runs: [],
        });
      },
      { preconnect() {} },
    ) as typeof fetch;

    wideMatches = true;
    setPanelRailOpen(false);

    const queryClient = createTestClient();
    queryClient.setQueryData(workerKeys.owner, [
      {
        id: "w-active",
        title: "运行中任务",
        parentThreadId: "t-1",
        agentId: "bot-1",
        status: "running",
        step: "处理中",
        plan: [],
        summary: null,
        error: null,
        resultMessageId: null,
        createdAt: "2026-12-03T10:00:00.000Z",
        startedAt: "2026-12-03T10:00:00.000Z",
        finishedAt: null,
      },
    ]);
    queryClient.setQueryData(
      confirmationPageQueryOptions({ view: "actionable", poll: false }).queryKey,
      {
        requests: [
          {
            id: "req-active",
            agentId: "bot-1",
            threadId: "t-1",
            toolCallId: null,
            category: "message",
            tool: "send_mail",
            title: "待确认请求",
            target: null,
            details: [],
            status: "pending",
            decidedVia: null,
            createdAt: "2026-12-03T10:00:00.000Z",
            decidedAt: null,
            expiresAt: "2026-12-03T11:00:00.000Z",
          },
        ],
        nextCursor: null,
      },
    );

    const rootRoute = createRootRoute({
      component: () => <PanelRail />,
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const renderTree = (visible: boolean) => (
      <QueryClientProvider client={queryClient}>
        <KeptVisibleContext.Provider value={visible}>
          <TaskCenterProvider>
            <RouterProvider router={router} />
          </TaskCenterProvider>
        </KeptVisibleContext.Provider>
      </QueryClientProvider>
    );

    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(renderTree(true));
    });
    await settleReactWork();

    const assertAllSummaryQueriesPaused = () => {
      const queries = queryClient
        .getQueryCache()
        .getAll()
        .filter((q) => {
          const head = q.queryKey[0];
          return (
            head === taskCenterKeys.snapshot[0] ||
            head === workflowKeys.library[0] ||
            head === workerKeys.owner[0] ||
            head === "confirmations"
          );
        });
      expect(queries.length).toBeGreaterThanOrEqual(4);
      for (const query of queries) {
        for (const observer of query.observers) {
          const interval = observer.options.refetchInterval;
          const resolved =
            typeof interval === "function"
              ? interval(query as never)
              : interval;
          expect(resolved).toBe(false);
        }
      }
    };

    // 1. 宽窗收起态（可见）不渲染突出 .rail-tab 且绝不启动 4 路查询后台轮询
    expect(view?.container.querySelector(".rail-tab")).toBeNull();
    assertAllSummaryQueriesPaused();

    // 2. 即使展开标识设为 true 但处于 KeptVisibleContext = false（隐藏在设置页等），同样绝不轮询
    await act(async () => {
      setPanelRailOpen(true);
      view?.rerender(renderTree(false));
    });
    await settleReactWork();
    expect(view?.container.querySelector(".rail-tab")).toBeNull();
    assertAllSummaryQueriesPaused();
  });
});

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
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
import { WindowControls } from "@/components/layout/window-controls";
import { WorkingCrewStrip } from "@/components/layout/working-crew-strip";
import { workerKeys } from "@/lib/conversations/workers";
import { ThemeProvider } from "@/components/theme-provider";
import {
  publishBotActivity,
  registerBotStopHandler,
} from "@/lib/agents/bot-activity";
import { publishBotChat } from "@/lib/agents/bot-chat-context";
import { agentKeys } from "@/lib/agents/queries";
import { approvalInboxOptions } from "@/lib/approvals";
import { channelKeys, type ChannelPage } from "@/lib/channels/queries";
import { recentConfirmationsQueryOptions } from "@/lib/confirmations";
import type { DesktopWindowBridge } from "@/lib/desktop-window";
import { settleReactWork } from "./settle-react-work";

const realFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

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
  client.setQueryData(agentKeys.list(), [
    {
      id: "bot-a",
      name: "星灵",
      title: "主对话助手",
      avatarSeed: "bot-a",
      hidden: false,
      pinned: false,
      canManage: true,
    },
    {
      id: "bot-b",
      name: "DSH 验收",
      title: "部署验证",
      avatarSeed: "bot-b",
      hidden: false,
      pinned: false,
      canManage: true,
    },
    {
      id: "bot-c",
      name: "工程师",
      title: "全栈开发",
      avatarSeed: "bot-c",
      hidden: false,
      pinned: false,
      canManage: true,
    },
    {
      id: "bot-d",
      name: "审阅官",
      title: "代码审查",
      avatarSeed: "bot-d",
      hidden: false,
      pinned: false,
      canManage: true,
    },
  ]);
  client.setQueryData<{ pages: ChannelPage[]; pageParams: string[] }>(
    channelKeys.list(),
    {
      pages: [
        {
          channels: [
            {
              id: "ch-a",
              name: "主对话",
              agentIds: ["bot-a"],
              threadId: "t-a",
              active: true,
              lastMessageAt: "2026-12-05T00:00:00Z",
              summary: "主对话",
              lastMessage: "你好",
              lastMessageAgentId: "bot-a",
              createdAt: "2026-12-05T00:00:00Z",
              pinned: false,
              lastReadAt: "2026-12-05T00:00:00Z",
              busy: false,
            },
          ],
          nextCursor: null,
        },
      ],
      pageParams: [""],
    },
  );
  client.setQueryData(approvalInboxOptions().queryKey, {
    enabled: true,
    requests: [],
    rules: [],
    teamRules: [],
    questions: [],
  });
  client.setQueryData(recentConfirmationsQueryOptions().queryKey, []);
  return client;
}

async function renderWithRouter(node: ReactNode, queryClient: QueryClient) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          {node}
          <Outlet />
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div />,
  });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => <div />,
  });
  const newChannelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/new",
    component: () => <div />,
  });
  const approvalsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/approvals",
    component: () => <div />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      indexRoute,
      channelRoute,
      newChannelRoute,
      approvalsRoute,
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
  });
  await settleReactWork();
  return view;
}

beforeAll(() => {
  GlobalRegistrator.register({
    url: "http://localhost/",
    width: 1440,
    height: 900,
  });
});

beforeEach(() => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        items: [],
        channels: [],
        requests: [],
        questions: [],
      }),
    { preconnect() {} },
  ) as typeof fetch;
});

afterEach(async () => {
  cleanup();
  await settleReactWork();
  for (const client of activeClients.splice(0)) client.clear();
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

describe("方案 A · 连体窗格与原地变形顶部灵动岛回归", () => {
  test("WindowControls 走 data-surface=\"bare\"，完全透明无角托框", () => {
    const bridge: DesktopWindowBridge = {
      platform: "win32",
      minimize: () => {},
      toggleMaximize: () => {},
      close: () => {},
      isMaximized: async () => false,
      onMaximizedChange: () => () => {},
      isCompact: async () => false,
      toggleCompact: () => {},
      onCompactChange: () => () => {},
    };
    const view = render(
      <WindowControls bridge={bridge} maximized={false} />,
    );
    const group = view.getByRole("group", { name: "窗口" });
    expect(group.dataset.surface).toBe("bare");
    expect(group.className).toContain("win-ctrls");
  });

  test("灵动岛在无当前对话、无忙碌 Bot 且无待确认时返回 null；打开对话后呈现 30px 静音胶囊并支持同一容器原地展开/Esc/外部点击收起", async () => {
    const client = createSeededClient();
    const view = await renderWithRouter(<WorkingCrewStrip />, client);
    expect(view?.queryByTestId("working-crew-strip")).toBeNull();

    let clearChat: (() => void) | undefined;
    await act(async () => {
      clearChat = publishBotChat({
        agentId: "bot-a",
        settingsOpen: false,
        computerOpen: false,
        needsYou: false,
        freshTopic: false,
        canSettings: true,
        canComputer: true,
        canNewTopic: true,
        toggleSettings: () => {},
        toggleComputer: () => {},
        newTopic: () => {},
      });
    });

    try {
      const strip = await waitFor(() =>
        view?.getByTestId("working-crew-strip"),
      );
      const shell = view?.getByTestId("living-island-shell");
      expect(strip?.dataset.islandState).toBe("idle");
      expect(shell?.dataset.expanded).toBe("false");
      expect(strip?.textContent).toContain("星灵");
      // 严禁下拉箭头、脱离弹出菜单或右侧多余分身圆泡
      expect(view?.queryByTestId("living-island-expand")).toBeNull();
      expect(view?.queryByTestId("living-island-popover")).toBeNull();
      expect(strip?.querySelector(".living-island-split")).toBeNull();

      const compactBtn = view?.getByTestId("working-crew-chip-bot-a");
      expect(compactBtn).toBeTruthy();
      await act(async () => {
        if (compactBtn) fireEvent.click(compactBtn);
      });

      const expandedView = await waitFor(() =>
        view?.getByTestId("living-island-expanded"),
      );
      expect(shell?.dataset.expanded).toBe("true");
      expect(expandedView?.getAttribute("aria-hidden")).toBeNull();
      expect(expandedView?.textContent).toContain("在线待命");
      expect(expandedView?.textContent).toContain("就绪");
      expect(view?.getByTestId("living-island-idle-actions")).toBeTruthy();
      expect(view?.getByTestId("living-island-enter-chat")).toBeTruthy();
      expect(view?.getByTestId("living-island-new-topic")).toBeTruthy();
      // 严禁把模型/权限等输入栏设置塞进顶部灵动岛
      expect(expandedView?.querySelector(".model-popover")).toBeNull();
      expect(expandedView?.querySelector(".perm-popover")).toBeNull();
      expect(expandedView?.textContent).not.toContain("推理深度");

      // 按 Escape 原地收起
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
      });
      await waitFor(() => {
        expect(shell?.dataset.expanded).toBe("false");
      });

      // 点外部 pointerdown 原地收起
      await act(async () => {
        if (compactBtn) fireEvent.click(compactBtn);
      });
      expect(shell?.dataset.expanded).toBe("true");
      await act(async () => {
        fireEvent.pointerDown(document.body);
      });
      await waitFor(() => {
        expect(shell?.dataset.expanded).toBe("false");
      });
    } finally {
      clearChat?.();
    }
  });

  test("多 Bot 并行时仅单胶囊内嵌 +N 计数（零右侧分身泡），原地展开显示横向伙伴轨与真实停止钮；正常完成欢呼，中断跳过欢呼", async () => {
    const client = createSeededClient();
    const disposers: Array<() => void> = [];
    let stoppedPrimary = false;

    try {
      const view = await renderWithRouter(<WorkingCrewStrip />, client);

      await act(async () => {
        disposers.push(
          registerBotStopHandler("bot-a", () => {
            stoppedPrimary = true;
          }),
        );
        disposers.push(publishBotActivity("bot-a", "working"));
        disposers.push(publishBotActivity("bot-b", "thinking"));
        disposers.push(publishBotActivity("bot-c", "working"));
        disposers.push(publishBotActivity("bot-d", "thinking"));
      });

      const strip = await waitFor(() =>
        view?.getByTestId("working-crew-strip"),
      );
      const shell = view?.getByTestId("living-island-shell");
      expect(strip?.dataset.islandState).toBe("live");
      // 单一居中胶囊：只有主聚焦紧凑入口 + 内嵌 +3，右侧绝无其他 Bot 圆泡
      expect(view?.queryByTestId("working-crew-chip-bot-a")).not.toBeNull();
      expect(view?.queryByTestId("working-crew-chip-bot-b")).toBeNull();
      expect(view?.queryByTestId("working-crew-chip-bot-c")).toBeNull();
      expect(view?.queryByTestId("working-crew-chip-bot-d")).toBeNull();
      expect(strip?.querySelector(".living-island-split")).toBeNull();
      expect(view?.getByTestId("working-crew-more").textContent).toBe("+3");

      // 点击单胶囊原地展开：展示 Vaso 玻璃卡 + GlassTabs 伙伴透镜 + GlassSlideToConfirm 防误触停止轨
      await act(async () => {
        if (view) fireEvent.click(view.getByTestId("working-crew-chip-bot-a"));
      });
      expect(shell?.dataset.expanded).toBe("true");
      const crewRail = view?.getByTestId("living-island-crew-rail");
      expect(crewRail?.querySelector(".lg-lens")).not.toBeNull();
      expect(crewRail?.querySelectorAll(".dyn-crew-chip").length).toBe(4);
      const tabD = view?.getByTestId("living-island-crew-chip-bot-d");
      expect(tabD).not.toBeNull();
      await act(async () => {
        if (tabD) fireEvent.click(tabD);
      });
      expect(view?.getByTestId("living-island-expanded").textContent).toContain(
        "审阅官",
      );

      const stopWrap = view?.getByTestId("living-island-stop");
      const track = stopWrap?.querySelector<HTMLElement>("[data-slide-confirm]");
      const slider = stopWrap?.querySelector<HTMLButtonElement>('[role="slider"]');
      expect(track).not.toBeNull();
      expect(slider).not.toBeNull();
      expect(stopWrap?.textContent).toContain("滑动停止全部后台任务");
      if (track) {
        Object.defineProperty(track, "clientWidth", {
          value: 360,
          configurable: true,
        });
      }
      // 防误触：单按 Enter 不直接触发高危停止，须通过 ArrowRight 连续步进到阈值
      await act(async () => {
        if (slider) fireEvent.keyDown(slider, { key: "Enter" });
      });
      expect(stoppedPrimary).toBe(false);
      await act(async () => {
        if (slider) {
          for (let i = 0; i < 5; i += 1) {
            fireEvent.keyDown(slider, { key: "ArrowRight" });
          }
        }
      });
      await waitFor(() => {
        expect(stoppedPrimary).toBe(true);
        expect(shell?.dataset.expanded).toBe("false");
      });

      // 停掉后 3 个，只留 bot-a（索引 1）；再正常结束 bot-a → 短暂进入 done 欢呼完成态
      while (disposers.length > 2) {
        const stop = disposers.pop();
        await act(async () => {
          stop?.();
        });
      }
      const stopLast = disposers.pop();
      await act(async () => {
        stopLast?.();
      });

      await waitFor(() => {
        expect(strip?.dataset.islandState).toBe("done");
        expect(strip?.textContent).toContain("已完成");
      });

      // 中断结束（interrupted）不触发欢呼完成态
      let stopWorking: (() => void) | undefined;
      await act(async () => {
        stopWorking = publishBotActivity("bot-b", "working");
      });
      await waitFor(() => {
        expect(strip?.dataset.islandState).toBe("live");
      });
      await act(async () => {
        stopWorking?.();
        disposers.push(publishBotActivity("bot-b", "interrupted"));
      });
      await waitFor(() => {
        expect(view?.queryByTestId("working-crew-strip")).toBeNull();
      });
    } finally {
      for (const stop of disposers) stop();
    }
  });

  test("同一 Bot 运行 2 个及以上活跃后台并行任务时，灵动岛摘要显示「N 个并行任务运行中」", async () => {
    const client = createSeededClient();
    client.setQueryData(workerKeys.owner, [
      {
        id: "w-1",
        title: "检查服务器监控",
        parentThreadId: "thread-1",
        agentId: "bot-a",
        status: "running",
        step: "读取告警日志",
        plan: [],
        summary: null,
        error: null,
        resultMessageId: null,
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
      {
        id: "w-2",
        title: "整理周报数据",
        parentThreadId: "thread-1",
        agentId: "bot-a",
        status: "running",
        step: "汇总提交记录",
        plan: [],
        summary: null,
        error: null,
        resultMessageId: null,
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    ]);

    const view = await renderWithRouter(<WorkingCrewStrip />, client);
    await waitFor(() => {
      const chip = view?.getByTestId("working-crew-chip-bot-a");
      expect(chip).not.toBeNull();
      expect(chip?.textContent).toContain("2 个并行任务运行中");
    });
  });

  test("CSS 静态契约：v9.3 连续 L 形外框几何令牌、14px 圆角舞台、58px 微轨、透明 .win-ctrls 与去虚线 .rail-empty", () => {
    const tokensCss = readFileSync(
      path.join(import.meta.dir, "../src/styles/tokens.css"),
      "utf8",
    );
    const stylesCss = readFileSync(
      path.join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    // v9.3 连续 L 形霜白外框 + 14px 内圆角舞台 + B 方案 58px 水晶微轨
    expect(tokensCss).toContain("--bezel-pad: 0px;");
    expect(tokensCss).toContain("--shell-radius: 0px;");
    expect(tokensCss).toContain("--topbar-h: 48px;");
    expect(tokensCss).toContain("--side-w: 248px;");
    expect(tokensCss).toContain("--side-mini-w: 58px;");
    expect(tokensCss).toContain("--rail-w: 356px;");
    expect(tokensCss).toContain("--stage-radius: 14px;");
    expect(tokensCss).toContain("--island-expanded-w: 420px;");
    expect(tokensCss).toContain("--chrome-bg: #f5f5f7;");
    expect(tokensCss).toContain("--stage-bg: #ffffff;");
    expect(stylesCss).not.toContain(".living-island-split");
    expect(stylesCss).not.toContain(".living-island-popover");
    expect(stylesCss).toMatch(
      /\.a-monolith\s+\.glass-topbar\.a-topbar\s*\{[^}]*border-bottom:\s*0;/,
    );
    expect(stylesCss).toMatch(
      /\.a-top-brand-slot\s*\{[^}]*border-right:\s*0;/,
    );
    expect(stylesCss).toContain("border-top-left-radius: var(--stage-radius, 14px);");

    const winCtrlsRule =
      stylesCss.match(/\.win-ctrls\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(winCtrlsRule).toContain("background: transparent;");
    expect(winCtrlsRule).toContain("border: 0;");
    expect(winCtrlsRule).not.toContain("border-radius: 0 0 0 14px");

    const railEmptyRule =
      stylesCss.match(/\.rail-empty\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(railEmptyRule).toContain("border: 1px solid var(--line);");
    expect(railEmptyRule).not.toContain("dashed");
  });
});

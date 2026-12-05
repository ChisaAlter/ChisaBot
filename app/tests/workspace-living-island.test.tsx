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
import { ThemeProvider } from "@/components/theme-provider";
import { publishBotActivity } from "@/lib/agents/bot-activity";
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

describe("方案 B 工作区重设计：透明窗控、灵动伙伴岛与工作台细节回归", () => {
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

  test("灵动伙伴岛在无当前对话、无忙碌 Bot 且无待确认时返回 null；打开对话后呈现陪伴态与悬浮详情卡且不含输入设置", async () => {
    const client = createSeededClient();
    const view = await renderWithRouter(<WorkingCrewStrip />, client);
    expect(view?.queryByTestId("working-crew-strip")).toBeNull();

    let toggledComputer = false;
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
        toggleComputer: () => {
          toggledComputer = true;
        },
        newTopic: () => {},
      });
    });

    try {
      const strip = await waitFor(() =>
        view?.getByTestId("working-crew-strip"),
      );
      expect(strip?.dataset.islandState).toBe("idle");
      expect(strip?.textContent).toContain("星灵");
      expect(strip?.textContent).toContain("在线陪伴");

      const expandBtn = view?.getByTestId("living-island-expand");
      expect(expandBtn).toBeTruthy();
      await act(async () => {
        if (expandBtn) fireEvent.click(expandBtn);
      });

      const popover = await waitFor(() =>
        view?.getByTestId("living-island-popover"),
      );
      expect(popover?.dataset.surface).toBe("elevated");
      expect(popover?.textContent).toContain("随时待命");
      // 严禁把模型/权限等输入栏设置塞进顶部灵动岛
      expect(popover?.querySelector(".model-popover")).toBeNull();
      expect(popover?.querySelector(".perm-popover")).toBeNull();
      expect(popover?.textContent).not.toContain("推理深度");

      const compBtn = popover?.querySelector(".living-island-pill-act");
      expect(compBtn).not.toBeNull();
      await act(async () => {
        if (compBtn) fireEvent.click(compBtn);
      });
      expect(toggledComputer).toBe(true);
      await waitFor(() => {
        expect(view?.queryByTestId("living-island-popover")).toBeNull();
      });

      // 重新打开后按 Escape 收起
      await act(async () => {
        if (expandBtn) fireEvent.click(expandBtn);
      });
      expect(view?.queryByTestId("living-island-popover")).not.toBeNull();
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
      });
      await waitFor(() => {
        expect(view?.queryByTestId("living-island-popover")).toBeNull();
      });

      // 点外部 pointerdown 收起
      await act(async () => {
        if (expandBtn) fireEvent.click(expandBtn);
      });
      expect(view?.queryByTestId("living-island-popover")).not.toBeNull();
      await act(async () => {
        fireEvent.pointerDown(document.body);
      });
      await waitFor(() => {
        expect(view?.queryByTestId("living-island-popover")).toBeNull();
      });
    } finally {
      clearChat?.();
    }
  });

  test("多 Bot 并行时展示主聚焦 + 分身气泡与 +N 溢出，正常完成后短暂展示欢呼完成态，中断停止则跳过欢呼", async () => {
    const client = createSeededClient();
    const disposers: Array<() => void> = [];

    try {
      const view = await renderWithRouter(<WorkingCrewStrip />, client);

      await act(async () => {
        disposers.push(publishBotActivity("bot-a", "working"));
        disposers.push(publishBotActivity("bot-b", "thinking"));
        disposers.push(publishBotActivity("bot-c", "working"));
        disposers.push(publishBotActivity("bot-d", "thinking"));
      });

      const strip = await waitFor(() =>
        view?.getByTestId("working-crew-strip"),
      );
      expect(strip?.dataset.islandState).toBe("live");
      expect(view?.queryByTestId("working-crew-chip-bot-a")).not.toBeNull();
      expect(view?.queryByTestId("working-crew-chip-bot-b")).not.toBeNull();
      expect(view?.queryByTestId("working-crew-chip-bot-c")).not.toBeNull();
      expect(view?.queryByTestId("working-crew-chip-bot-d")).toBeNull();
      expect(view?.getByTestId("working-crew-more").textContent).toContain(
        "+1",
      );

      // 点 +1 打开完整 4 伙伴清单
      await act(async () => {
        if (view) fireEvent.click(view.getByTestId("working-crew-more"));
      });
      const popover = await waitFor(() =>
        view?.getByTestId("living-island-popover"),
      );
      expect(popover?.textContent).toContain("4 位活跃");
      expect(popover?.textContent).toContain("审阅官");

      // 停掉后 3 个，只留 bot-a；再正常结束 bot-a → 短暂进入 done 欢呼完成态
      while (disposers.length > 1) {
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

  test("CSS 静态契约：48px 顶栏中轴、透明 .win-ctrls 与去虚线 .rail-empty", () => {
    const stylesCss = readFileSync(
      path.join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    expect(stylesCss).toContain(".glass-shell { --glass-top: 48px; }");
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

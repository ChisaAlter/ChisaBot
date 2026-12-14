import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
} from "@tanstack/react-query";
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
import userEvent from "@testing-library/user-event";
import { Channel } from "@/components/app-sidebar/channel";
import { resetToastsForTest, Toaster } from "@/components/ui/toast";
import { resetDeletedGuardForTests } from "@/lib/agents/deleted-guard";
import { agentKeys } from "@/lib/agents/queries";
import {
  filterOptimisticDeletedChannels,
  findLinkedSchedulesForChannel,
  OPTIMISTIC_UNDO_DURATION_MS,
  pickFallbackChannelAfterDelete,
  resetOptimisticDeletesForTest,
  setOptimisticUndoDurationForTest,
  setSidebarChannelOrderSnapshot,
  useOptimisticDeletedChannelIds,
} from "@/lib/channels/optimistic-delete";
import {
  type ChannelPage,
  type ChannelSummary,
  channelKeys,
  channelListQueryOptions,
} from "@/lib/channels/queries";
import { scheduleKeys } from "@/lib/schedules";
import { Route as SchedulesRoute } from "@/routes/_authed/settings/schedules";
import type { ScheduleView } from "../../shared/schedules";
import { installHappyDomInspectGuards } from "./preload-dom";

const realFetch = globalThis.fetch;

type RecordedRequest = {
  method: string;
  url: string;
  keepalive: boolean;
};

function makeChannel(
  id: string,
  overrides: Partial<ChannelSummary> = {},
): ChannelSummary {
  const lastMessageAt =
    overrides.lastMessageAt !== undefined
      ? overrides.lastMessageAt
      : "2026-12-14T10:00:00.000Z";
  return {
    id,
    name: overrides.name ?? `会话 ${id}`,
    agentIds: overrides.agentIds ?? ["bot-1"],
    threadId: overrides.threadId ?? `thread_${id}`,
    active: overrides.active ?? true,
    lastMessageAt,
    summary: overrides.summary ?? `话题 ${id}`,
    lastMessage: overrides.lastMessage ?? `最近消息 ${id}`,
    lastMessageAgentId:
      overrides.lastMessageAgentId !== undefined
        ? overrides.lastMessageAgentId
        : "bot-1",
    createdAt: overrides.createdAt ?? "2026-12-14T09:00:00.000Z",
    pinned: overrides.pinned ?? false,
    lastReadAt:
      overrides.lastReadAt !== undefined ? overrides.lastReadAt : lastMessageAt,
    ...(overrides.busy !== undefined ? { busy: overrides.busy } : {}),
  };
}

function makeSchedule(
  id: string,
  overrides: Partial<ScheduleView> = {},
): ScheduleView {
  return {
    id,
    agentId: overrides.agentId ?? "bot-1",
    threadId: overrides.threadId ?? "thread_ch-1",
    source: overrides.source ?? "web",
    title: overrides.title ?? `定时任务 ${id}`,
    instruction: overrides.instruction ?? "汇总进展",
    kind: overrides.kind ?? "cron",
    cron: overrides.cron ?? "0 9 * * *",
    runAt: overrides.runAt ?? null,
    timezone: overrides.timezone ?? "Asia/Shanghai",
    status: overrides.status ?? "active",
    nextRunAt: overrides.nextRunAt ?? "2026-12-15T01:00:00.000Z",
    lastRunAt: overrides.lastRunAt ?? null,
    lastStatus: overrides.lastStatus ?? null,
    lastResult: overrides.lastResult ?? null,
    runCount: overrides.runCount ?? 0,
    createdAt: overrides.createdAt ?? "2026-12-10T00:00:00.000Z",
    schedule: overrides.schedule ?? "每天 09:00",
    running: overrides.running ?? false,
    ...(overrides.threadDeleted !== undefined
      ? { threadDeleted: overrides.threadDeleted }
      : {}),
  };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        retryOnMount: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

function seedChannelsCache(
  queryClient: QueryClient,
  channels: ChannelSummary[],
): void {
  const data: InfiniteData<ChannelPage> = {
    pages: [{ channels, nextCursor: null }],
    pageParams: [""],
  };
  queryClient.setQueryData(channelKeys.list(), data);
}

function readCachedChannelIds(queryClient: QueryClient): string[] {
  const cache = queryClient.getQueryData<InfiniteData<ChannelPage>>(
    channelKeys.list(),
  );
  return cache ? cache.pages.flatMap((p) => p.channels.map((c) => c.id)) : [];
}

async function renderChannelRosterHarness(options: {
  queryClient: QueryClient;
  channels: ChannelSummary[];
  initialPath: string;
}) {
  const { queryClient, channels, initialPath } = options;
  seedChannelsCache(queryClient, channels);

  function RosterShell() {
    const listQuery = useInfiniteQuery(channelListQueryOptions());
    const hiddenIds = useOptimisticDeletedChannelIds();
    const visibleRows =
      filterOptimisticDeletedChannels(listQuery.data, hiddenIds) ?? [];
    return (
      <div>
        <div data-testid="test-sidebar-roster">
          {visibleRows.map((ch) => (
            <Channel
              busy={ch.busy ?? false}
              channelId={ch.id}
              emphasis="thread"
              key={ch.id}
              lastMessage={ch.lastMessage ?? undefined}
              lastMessageAt={ch.lastMessageAt ?? undefined}
              name={ch.name}
              participantIds={ch.agentIds}
              pinned={ch.pinned}
              summary={ch.summary ?? undefined}
              threadId={ch.threadId}
              unread={false}
            />
          ))}
        </div>
        <Outlet />
        <Toaster />
      </div>
    );
  }

  const rootRoute = createRootRoute({ component: RosterShell });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="route-home">Home</div>,
  });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => <div data-testid="route-channel">Active Channel</div>,
  });
  const newChannelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/new",
    validateSearch: (search: Record<string, unknown>) => ({
      ...(typeof search.agent === "string" ? { agent: search.agent } : {}),
    }),
    component: () => <div data-testid="route-channel-new">New Topic</div>,
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([
      homeRoute,
      channelRoute,
      newChannelRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  await router.load();

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { view, router };
}

function findContextDeleteMenuItem(): HTMLElement {
  const items = Array.from(
    document.querySelectorAll<HTMLElement>('[data-slot="context-menu-item"]'),
  );
  const hit = items.find((el) => el.textContent?.includes("删除会话"));
  if (!hit) {
    throw new Error("ContextMenu delete item not found");
  }
  return hit;
}

beforeAll(() => {
  installHappyDomInspectGuards();
});

beforeEach(() => {
  resetOptimisticDeletesForTest();
  resetToastsForTest();
  resetDeletedGuardForTests();
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ schedules: [], agents: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(async () => {
  await act(async () => {
    resetOptimisticDeletesForTest();
    resetToastsForTest();
    resetDeletedGuardForTests();
  });
  cleanup();
  globalThis.fetch = realFetch;
  await act(async () => {});
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("1. 普通会话 8 秒乐观删除、撤销恢复、到期提交、失败回滚与关页 keepalive", () => {
  test("默认 Undo 窗口为 8000ms；无关联日程时零模态弹窗阻塞，乐观隐藏后点击撤销无损恢复原置顶与排序位置", async () => {
    expect(OPTIMISTIC_UNDO_DURATION_MS).toBe(8000);

    const requests: RecordedRequest[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({
        method: (init?.method ?? "GET").toUpperCase(),
        url,
        keepalive: Boolean(init?.keepalive),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(scheduleKeys.all, []);

    const chPinned1 = makeChannel("ch-pin-1", {
      summary: "置顶话题甲",
      pinned: true,
      lastMessageAt: "2026-12-14T12:00:00.000Z",
    });
    const chPinned2 = makeChannel("ch-pin-2", {
      summary: "置顶话题乙",
      pinned: true,
      lastMessageAt: "2026-12-14T11:00:00.000Z",
    });
    const chNormal = makeChannel("ch-norm-1", {
      summary: "日常对话丙",
      pinned: false,
      lastMessageAt: "2026-12-14T10:00:00.000Z",
    });

    const { view } = await renderChannelRosterHarness({
      queryClient,
      channels: [chPinned1, chPinned2, chNormal],
      initialPath: "/channel/ch-norm-1",
    });

    try {
      // 1. 右键删除置顶话题乙（非当前激活会话）
      fireEvent.contextMenu(view.getByText("置顶话题乙"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());

      // 零模态确认弹窗阻塞，行立即隐藏，且弹出「已删除对话」+「撤销」Toast
      expect(
        document.querySelector(
          '[data-testid="channel-linked-schedules-dialog"]',
        ),
      ).toBeNull();
      expect(view.queryByText("置顶话题乙")).toBeNull();
      expect(readCachedChannelIds(queryClient)).toEqual([
        "ch-pin-1",
        "ch-norm-1",
      ]);
      expect(document.querySelector(".glass-toast")?.textContent).toContain(
        "已删除对话",
      );
      expect(requests.filter((r) => r.method === "DELETE").length).toBe(0);

      // 2. 连续再删置顶话题甲，验证多条会话连续乐观删除与乱序独立 Undo 恢复原位
      fireEvent.contextMenu(view.getByText("置顶话题甲"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());
      expect(view.queryByText("置顶话题甲")).toBeNull();
      expect(readCachedChannelIds(queryClient)).toEqual(["ch-norm-1"]);

      const undoButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>(".glass-toast-action"),
      );
      expect(undoButtons.length).toBe(2);

      // 先点击第 1 条 Toast 的「撤销」（恢复置顶话题乙），再点击第 2 条 Toast 的「撤销」（恢复置顶话题甲）
      const firstUndo = undoButtons[0];
      const secondUndo = undoButtons[1];
      if (!firstUndo || !secondUndo) {
        throw new Error("Expected two undo buttons");
      }
      fireEvent.click(firstUndo);
      expect(view.queryByText("置顶话题乙")).not.toBeNull();
      expect(readCachedChannelIds(queryClient)).toEqual([
        "ch-pin-2",
        "ch-norm-1",
      ]);

      fireEvent.click(secondUndo);
      expect(view.queryByText("置顶话题甲")).not.toBeNull();
      // 原置顶状态与相对排序 [ch-pin-1, ch-pin-2, ch-norm-1] 完整无损恢复
      expect(readCachedChannelIds(queryClient)).toEqual([
        "ch-pin-1",
        "ch-pin-2",
        "ch-norm-1",
      ]);
      const restoredFirst = queryClient.getQueryData<InfiniteData<ChannelPage>>(
        channelKeys.list(),
      )?.pages[0]?.channels[0];
      expect(restoredFirst?.pinned).toBe(true);
      expect(requests.filter((r) => r.method === "DELETE").length).toBe(0);
    } finally {
      queryClient.clear();
    }
  });

  test("倒计时到期触发真实 DELETE API；若后端返回错误则自动回滚显示并 toast.error 提示原因", async () => {
    setOptimisticUndoDurationForTest(70);

    let shouldFailDelete = false;
    const deletedOnServer = new Set<string>();
    const deleteCalls: string[] = [];

    const ch1 = makeChannel("ch-ok", { summary: "待删成功会话" });
    const ch2 = makeChannel("ch-fail", { summary: "受保护部署会话" });
    const ch3 = makeChannel("ch-stay", { summary: "常驻会话" });

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "DELETE" && url.includes("/api/channels/")) {
        const id = decodeURIComponent(url.split("/api/channels/")[1] ?? "");
        deleteCalls.push(id);
        if (shouldFailDelete) {
          return new Response(JSON.stringify({ error: "部署包会话不可删除" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        deletedOnServer.add(id);
        return new Response(null, { status: 204 });
      }

      if (method === "GET" && url.includes("/api/channels")) {
        const remaining = [ch1, ch2, ch3].filter(
          (c) => !deletedOnServer.has(c.id),
        );
        return new Response(
          JSON.stringify({ channels: remaining, nextCursor: null }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      return new Response(JSON.stringify({ schedules: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(scheduleKeys.all, []);

    const { view } = await renderChannelRosterHarness({
      queryClient,
      channels: [ch1, ch2, ch3],
      initialPath: "/channel/ch-stay",
    });

    try {
      // 1. 删除 ch-ok，不点撤销，等待到期触发真实 DELETE API
      fireEvent.contextMenu(view.getByText("待删成功会话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());
      expect(view.queryByText("待删成功会话")).toBeNull();

      await waitFor(
        () => {
          expect(deleteCalls).toEqual(["ch-ok"]);
        },
        { timeout: 1500 },
      );
      expect(view.queryByText("待删成功会话")).toBeNull();
      expect(readCachedChannelIds(queryClient)).toEqual(["ch-fail", "ch-stay"]);

      // 2. 删除 ch-fail，后端返回 409 错误，验证自动回滚显示并弹出 toast.error 原因
      shouldFailDelete = true;
      fireEvent.contextMenu(view.getByText("受保护部署会话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());
      expect(view.queryByText("受保护部署会话")).toBeNull();

      await waitFor(
        () => {
          expect(deleteCalls).toEqual(["ch-ok", "ch-fail"]);
          expect(view.queryByText("受保护部署会话")).not.toBeNull();
        },
        { timeout: 1500 },
      );

      await waitFor(() => {
        const alertToast = document.querySelector(
          '.glass-toast[data-kind="error"][role="alert"]',
        );
        expect(alertToast).not.toBeNull();
        expect(alertToast?.textContent).toContain("部署包会话不可删除");
      });
      expect(readCachedChannelIds(queryClient)).toContain("ch-fail");
    } finally {
      queryClient.clear();
    }
  });

  test("页面 pagehide 时对仍处于倒计时待提交的会话删除执行 keepalive flush 防关页漏删", async () => {
    const requests: RecordedRequest[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({
        method: (init?.method ?? "GET").toUpperCase(),
        url,
        keepalive: Boolean(init?.keepalive),
      });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(scheduleKeys.all, []);
    const ch1 = makeChannel("ch-unload", { summary: "关页待提交会话" });
    const ch2 = makeChannel("ch-other", { summary: "保留会话" });

    const { view } = await renderChannelRosterHarness({
      queryClient,
      channels: [ch1, ch2],
      initialPath: "/channel/ch-other",
    });

    try {
      fireEvent.contextMenu(view.getByText("关页待提交会话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());
      expect(requests.filter((r) => r.method === "DELETE").length).toBe(0);

      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });

      const deleteReqs = requests.filter((r) => r.method === "DELETE");
      expect(deleteReqs.length).toBe(1);
      expect(deleteReqs[0]?.url).toContain("/api/channels/ch-unload");
      expect(deleteReqs[0]?.keepalive).toBe(true);
    } finally {
      queryClient.clear();
    }
  });

  test("鼠标悬停 Toast 暂停倒计时期间不抢跑触发 DELETE，且在 DELETE 与列表刷新之间零闪回", async () => {
    setOptimisticUndoDurationForTest(120);

    const deleteCalls: string[] = [];
    let releaseRefetch: (() => void) | null = null;
    const chHover = makeChannel("ch-hover", { summary: "悬停暂停保护会话" });
    const chFlash = makeChannel("ch-flash", { summary: "防闪回验证会话" });
    const chBase = makeChannel("ch-base", { summary: "基准会话" });
    const deletedServer = new Set<string>();

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "DELETE" && url.includes("/api/channels/")) {
        const id = decodeURIComponent(url.split("/api/channels/")[1] ?? "");
        deleteCalls.push(id);
        deletedServer.add(id);
        return new Response(null, { status: 204 });
      }

      if (method === "GET" && url.includes("/api/channels")) {
        if (deletedServer.has("ch-flash") && !releaseRefetch) {
          await new Promise<void>((resolve) => {
            releaseRefetch = resolve;
          });
        }
        const remaining = [chHover, chFlash, chBase].filter(
          (c) => !deletedServer.has(c.id),
        );
        return new Response(
          JSON.stringify({ channels: remaining, nextCursor: null }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      return new Response(JSON.stringify({ schedules: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(scheduleKeys.all, []);

    const { view } = await renderChannelRosterHarness({
      queryClient,
      channels: [chHover, chFlash, chBase],
      initialPath: "/channel/ch-base",
    });

    try {
      // 1. 删除 chHover 后立即悬停 Toast，超过 120ms 预算仍不抢跑发 DELETE，点撤销可成功恢复
      fireEvent.contextMenu(view.getByText("悬停暂停保护会话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());

      const toastEl = document.querySelector<HTMLElement>(".glass-toast");
      if (!toastEl) throw new Error("Expected toast element");
      act(() => {
        fireEvent.pointerEnter(toastEl, { pointerType: "mouse" });
      });
      expect(toastEl.getAttribute("data-paused")).toBe("true");

      await act(async () => {
        await new Promise((r) => setTimeout(r, 200));
      });
      expect(deleteCalls).toEqual([]);

      const undoBtn = toastEl.querySelector<HTMLButtonElement>(
        ".glass-toast-action",
      );
      if (!undoBtn) throw new Error("Expected undo button while paused");
      fireEvent.click(undoBtn);
      expect(view.queryByText("悬停暂停保护会话")).not.toBeNull();
      expect(deleteCalls).toEqual([]);

      // 2. 删除 chFlash，验证 DELETE 返回后、列表 refetch 尚未落定期间始终零闪回
      act(() => {
        resetToastsForTest();
      });
      fireEvent.contextMenu(view.getByText("防闪回验证会话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());
      expect(view.queryByText("防闪回验证会话")).toBeNull();

      await waitFor(
        () => {
          expect(deleteCalls).toEqual(["ch-flash"]);
          expect(releaseRefetch).not.toBeNull();
        },
        { timeout: 1500 },
      );
      // 此时 DELETE 已完成、invalidateQueries 的 GET 仍在途中，列表绝不闪回
      expect(view.queryByText("防闪回验证会话")).toBeNull();

      const resumeFetch: () => void = releaseRefetch ?? (() => {});
      act(() => {
        resumeFetch();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(view.queryByText("防闪回验证会话")).toBeNull();
    } finally {
      queryClient.clear();
    }
  });
});

describe("2. 关联定时任务删前保护拦截", () => {
  test("绑定了启用/暂停定时任务的会话删前弹出规范 Dialog 列出受影响任务名，确认后才进入删除流程", async () => {
    const chBound = makeChannel("ch-bound", {
      summary: "每日运营汇总对话",
      threadId: "thread_ops_daily",
    });
    const chFree = makeChannel("ch-free", {
      summary: "其他闲聊",
      threadId: "thread_free",
    });

    const schedules: ScheduleView[] = [
      makeSchedule("sch-active", {
        threadId: "thread_ops_daily",
        title: "早安日报自动推送",
        status: "active",
        schedule: "每天 09:00",
      }),
      makeSchedule("sch-paused", {
        threadId: "thread_ops_daily",
        title: "周五复盘提醒",
        status: "paused",
        schedule: "每周五 18:00",
      }),
      makeSchedule("sch-ended", {
        threadId: "thread_ops_daily",
        title: "去年已完成的一次性提醒",
        status: "done",
      }),
    ];

    expect(
      findLinkedSchedulesForChannel(schedules, {
        channelId: "ch-bound",
        threadId: "thread_ops_daily",
      }).map((s) => s.title),
    ).toEqual(["早安日报自动推送", "周五复盘提醒"]);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ schedules }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const queryClient = createTestQueryClient();
    // 故意不预先写入 scheduleKeys.all，同时验证按需拉取 /api/schedules 拦截能力
    const { view } = await renderChannelRosterHarness({
      queryClient,
      channels: [chBound, chFree],
      initialPath: "/channel/ch-free",
    });

    try {
      fireEvent.contextMenu(view.getByText("每日运营汇总对话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());

      // 弹出规范 Dialog，列出受影响的两个定时任务名称，且不包含已结束的提醒
      await waitFor(() => {
        const dialog = document.querySelector(
          '[data-testid="channel-linked-schedules-dialog"]',
        );
        expect(dialog).not.toBeNull();
        expect(dialog?.textContent).toContain("早安日报自动推送");
        expect(dialog?.textContent).toContain("周五复盘提醒");
        expect(dialog?.textContent).not.toContain("去年已完成的一次性提醒");
      });
      // 会话在确认前未被隐藏，也未弹出撤销 Toast
      expect(view.queryByText("每日运营汇总对话")).not.toBeNull();
      expect(document.querySelector(".glass-toast")).toBeNull();

      // 点击「取消」保留会话
      const cancelBtn = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-testid="channel-linked-schedules-dialog"] button',
        ),
      ).find((btn) => btn.textContent?.includes("取消"));
      if (!cancelBtn) {
        throw new Error("Expected cancel button in linked schedules dialog");
      }
      fireEvent.click(cancelBtn);

      await waitFor(() => {
        expect(
          document.querySelector(
            '[data-testid="channel-linked-schedules-dialog"]',
          ),
        ).toBeNull();
      });
      expect(view.queryByText("每日运营汇总对话")).not.toBeNull();

      // 再次点击删除并在弹窗中点击「确认删除」，进入乐观隐藏与 8 秒 Undo Toast 流程
      fireEvent.contextMenu(view.getByText("每日运营汇总对话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());

      const confirmLinkedDeleteBtn = await waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>(
          '[data-testid="confirm-delete-linked-channel"]',
        );
        if (!btn) {
          throw new Error("Confirm delete button not ready");
        }
        return btn;
      });
      fireEvent.click(confirmLinkedDeleteBtn);

      await waitFor(() => {
        expect(view.queryByText("每日运营汇总对话")).toBeNull();
      });
      expect(document.querySelector(".glass-toast")?.textContent).toContain(
        "已删除对话",
      );
    } finally {
      queryClient.clear();
    }
  });
});

describe("3. 删除当前激活会话时的智能焦点回退路由", () => {
  test("pickFallbackChannelAfterDelete 按「同机器人待关注/相邻活跃 → 侧栏相邻活跃 → /channel/new?agent=<botId> → /」顺序回退", () => {
    const bot2Newest = makeChannel("ch-bot2-top", {
      agentIds: ["bot-2"],
      lastMessageAt: "2026-12-14T15:00:00.000Z",
    });
    const bot1Current = makeChannel("ch-bot1-cur", {
      agentIds: ["bot-1"],
      lastMessageAt: "2026-12-14T14:00:00.000Z",
    });
    const bot1Older = makeChannel("ch-bot1-old", {
      agentIds: ["bot-1"],
      lastMessageAt: "2026-12-14T12:00:00.000Z",
    });
    const bot1Unread = makeChannel("ch-bot1-unread", {
      agentIds: ["bot-1"],
      lastMessageAt: "2026-12-14T11:00:00.000Z",
      lastMessageAgentId: "bot-1",
      lastReadAt: "2026-12-14T10:00:00.000Z",
    });

    // (a) 同机器人存在未读待关注会话时优先切往该待关注会话
    expect(
      pickFallbackChannelAfterDelete({
        deletedChannelId: "ch-bot1-cur",
        channels: [bot2Newest, bot1Current, bot1Older, bot1Unread],
        orderedBotIds: ["bot-2", "bot-1"],
      }),
    ).toEqual({
      to: "/channel/$channelId",
      params: { channelId: "ch-bot1-unread" },
    });

    // (b) 同机器人无未读差异时，优先切往同一机器人的相邻活跃会话（绝不跳到 bot-2 或粗暴回 /）
    expect(
      pickFallbackChannelAfterDelete({
        deletedChannelId: "ch-bot1-cur",
        channels: [bot2Newest, bot1Current, bot1Older],
        orderedBotIds: ["bot-2", "bot-1"],
      }),
    ).toEqual({
      to: "/channel/$channelId",
      params: { channelId: "ch-bot1-old" },
    });

    // (c) 同机器人已无其他会话时，切往侧栏相邻机器人的活跃会话
    expect(
      pickFallbackChannelAfterDelete({
        deletedChannelId: "ch-bot1-cur",
        channels: [bot2Newest, bot1Current],
        orderedBotIds: ["bot-1", "bot-2"],
      }),
    ).toEqual({
      to: "/channel/$channelId",
      params: { channelId: "ch-bot2-top" },
    });

    // (d) 全部会话删空但当前机器人仍在时，回退至新建同机器人话题 /channel/new?agent=bot-1
    expect(
      pickFallbackChannelAfterDelete({
        deletedChannelId: "ch-bot1-cur",
        channels: [bot1Current],
        orderedBotIds: ["bot-1"],
        knownBotIds: new Set(["bot-1"]),
      }),
    ).toEqual({
      to: "/channel/new",
      search: { agent: "bot-1" },
    });

    // (e) 机器人已删除且无任何活跃会话时兜底回 /
    expect(
      pickFallbackChannelAfterDelete({
        deletedChannelId: "ch-orphan",
        channels: [
          makeChannel("ch-orphan", { agentIds: ["bot-gone"], active: false }),
        ],
        knownBotIds: new Set(["bot-1"]),
      }),
    ).toEqual({ to: "/" });
  });

  test("在真实路由中删除当前正在查看的会话时，平滑导航至同一机器人的相邻会话而非回 /", async () => {
    const chBot2 = makeChannel("ch-bot2-1", {
      agentIds: ["bot-2"],
      summary: "二号机器人会话",
      lastMessageAt: "2026-12-14T15:00:00.000Z",
    });
    const chBot1Active = makeChannel("ch-bot1-a", {
      agentIds: ["bot-1"],
      summary: "一号当前打开会话",
      lastMessageAt: "2026-12-14T14:00:00.000Z",
    });
    const chBot1Sibling = makeChannel("ch-bot1-b", {
      agentIds: ["bot-1"],
      summary: "一号相邻历史会话",
      lastMessageAt: "2026-12-14T13:00:00.000Z",
    });

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(scheduleKeys.all, []);
    setSidebarChannelOrderSnapshot({
      orderedBotIds: ["bot-2", "bot-1"],
      orderedChannels: [chBot2, chBot1Active, chBot1Sibling],
      knownBotIds: new Set(["bot-1", "bot-2"]),
    });

    const { view, router } = await renderChannelRosterHarness({
      queryClient,
      channels: [chBot2, chBot1Active, chBot1Sibling],
      initialPath: "/channel/ch-bot1-a",
    });

    try {
      expect(router.state.location.pathname).toBe("/channel/ch-bot1-a");

      fireEvent.contextMenu(view.getByText("一号当前打开会话"));
      await waitFor(() => {
        expect(
          document.querySelector('[data-slot="context-menu-content"]'),
        ).not.toBeNull();
      });
      fireEvent.click(findContextDeleteMenuItem());

      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/channel/ch-bot1-b");
      });
      expect(view.queryByText("一号当前打开会话")).toBeNull();
      expect(view.queryByText("一号相邻历史会话")).not.toBeNull();
    } finally {
      queryClient.clear();
    }
  });
});

describe("4. 定时任务页（settings/schedules）8 秒乐观隐藏、toast.undo 撤销恢复与失败回滚", () => {
  test("点击删除即刻零弹窗乐观隐藏并弹出 toast.undo，点撤销无损恢复原位；超时发真实 DELETE 请求，失败自动回滚报错", async () => {
    const user = userEvent.setup();
    const SchedulesComponent = SchedulesRoute.options.component;
    if (!SchedulesComponent) {
      throw new Error("SchedulesRoute component must be defined");
    }

    const s1 = makeSchedule("sch-1", {
      title: "晨间资讯简报",
      agentId: "bot-1",
      schedule: "每天 08:30",
    });
    const s2 = makeSchedule("sch-2", {
      title: "晚间待办清点",
      agentId: "bot-1",
      schedule: "每天 20:00",
    });

    let failScheduleDelete = false;
    const deletedScheduleIds = new Set<string>();
    const scheduleDeleteCalls: string[] = [];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "DELETE" && url.includes("/api/schedules/")) {
        const id = decodeURIComponent(url.split("/api/schedules/")[1] ?? "");
        scheduleDeleteCalls.push(id);
        if (failScheduleDelete) {
          return new Response(
            JSON.stringify({ error: "任务正在锁定执行，暂时无法删除" }),
            {
              status: 409,
              headers: { "content-type": "application/json" },
            },
          );
        }
        deletedScheduleIds.add(id);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (method === "GET" && url.endsWith("/api/schedules")) {
        const remaining = [s1, s2].filter((s) => !deletedScheduleIds.has(s.id));
        return new Response(JSON.stringify({ schedules: remaining }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ agents: [], instances: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(scheduleKeys.all, [s1, s2]);
    queryClient.setQueryData(agentKeys.list(false), [
      { id: "bot-1", name: "小千助手", hidden: false },
    ]);
    queryClient.setQueryData(agentKeys.list(true), []);

    const rootRoute = createRootRoute({
      component: () => (
        <>
          <Outlet />
          <Toaster />
        </>
      ),
    });
    const schedulesRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/schedules",
      component: SchedulesComponent,
    });
    const notificationsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/notifications",
      component: () => <div>Notifications</div>,
    });

    const router = createRouter({
      routeTree: rootRoute.addChildren([schedulesRoute, notificationsRoute]),
      history: createMemoryHistory({ initialEntries: ["/settings/schedules"] }),
    });
    await router.load();

    const view = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    try {
      expect(view.queryByText("晨间资讯简报")).not.toBeNull();
      expect(view.queryByText("晚间待办清点")).not.toBeNull();

      // 1. 打开「晨间资讯简报」更多菜单并点击「删除」——零弹窗乐观隐藏 + 8s Undo Toast
      await user.click(
        view.getByRole("button", { name: "「晨间资讯简报」的更多操作" }),
      );
      const deleteMenuItem1 = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-testid="schedule-delete-sch-1"]',
        );
        if (!el) throw new Error("Schedule delete item 1 not mounted");
        return el;
      });
      await user.click(deleteMenuItem1);

      expect(view.queryByText("晨间资讯简报")).toBeNull();
      expect(scheduleDeleteCalls.length).toBe(0);
      const undoToast = document.querySelector(".glass-toast");
      expect(undoToast?.textContent).toContain("晨间资讯简报");

      // 点击「撤销」无损恢复原位（仍在「晚间待办清点」上方）
      const undoBtn = document.querySelector<HTMLButtonElement>(
        ".glass-toast-action",
      );
      if (!undoBtn) {
        throw new Error("Expected schedule undo button");
      }
      expect(undoBtn.textContent).toBe("撤销");
      fireEvent.click(undoBtn);

      expect(view.queryByText("晨间资讯简报")).not.toBeNull();
      const rowTitlesAfterUndo = Array.from(
        view.container.querySelectorAll('[data-testid="schedule-row"]'),
      ).map((row) => row.textContent ?? "");
      expect(rowTitlesAfterUndo[0]).toContain("晨间资讯简报");
      expect(rowTitlesAfterUndo[1]).toContain("晚间待办清点");
      expect(scheduleDeleteCalls.length).toBe(0);

      // 2. 缩短测试窗口，验证到期真正发出 DELETE /api/schedules/sch-1
      act(() => {
        resetToastsForTest();
      });
      setOptimisticUndoDurationForTest(70);

      await user.click(
        view.getByRole("button", { name: "「晨间资讯简报」的更多操作" }),
      );
      const deleteMenuItem2 = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-testid="schedule-delete-sch-1"]',
        );
        if (!el) throw new Error("Schedule delete item 2 not mounted");
        return el;
      });
      await user.click(deleteMenuItem2);
      expect(view.queryByText("晨间资讯简报")).toBeNull();

      await waitFor(
        () => {
          expect(scheduleDeleteCalls).toEqual(["sch-1"]);
        },
        { timeout: 1500 },
      );
      expect(view.queryByText("晨间资讯简报")).toBeNull();

      // 3. 删除「晚间待办清点」时后端报错，自动回滚显示并弹出 toast.error
      failScheduleDelete = true;
      await user.click(
        view.getByRole("button", { name: "「晚间待办清点」的更多操作" }),
      );
      const deleteMenuItem3 = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-testid="schedule-delete-sch-2"]',
        );
        if (!el) throw new Error("Schedule delete item 3 not mounted");
        return el;
      });
      await user.click(deleteMenuItem3);
      expect(view.queryByText("晚间待办清点")).toBeNull();

      await waitFor(
        () => {
          expect(scheduleDeleteCalls).toEqual(["sch-1", "sch-2"]);
          expect(view.queryByText("晚间待办清点")).not.toBeNull();
        },
        { timeout: 1500 },
      );

      await waitFor(() => {
        const errToast = document.querySelector(
          '.glass-toast[data-kind="error"][role="alert"]',
        );
        expect(errToast).not.toBeNull();
        expect(errToast?.textContent).toContain(
          "任务正在锁定执行，暂时无法删除",
        );
      });
    } finally {
      queryClient.clear();
    }
  });
});

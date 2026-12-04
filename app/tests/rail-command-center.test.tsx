import {
  afterAll,
  afterEach,
  beforeAll,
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
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  TasksRailCard,
  useRailTasksSummary,
} from "@/components/panels/tasks-rail-card";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { agentKeys } from "@/lib/agents/queries";
import { confirmationPageQueryOptions } from "@/lib/confirmations";
import { type WorkerView, workerKeys } from "@/lib/conversations/workers";
import { taskCenterKeys } from "@/lib/task-center-api";
import { workflowKeys } from "@/lib/workflows";
import type { ConfirmRequestView } from "../../shared/confirmations";
import type { TaskCenterSnapshot } from "../../shared/task-center";
import { settleReactWork } from "./settle-react-work";

const realFetch = globalThis.fetch;
const trackedClients: QueryClient[] = [];

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});

afterEach(async () => {
  cleanup();
  for (const client of trackedClients.splice(0)) client.clear();
  await settleReactWork();
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

function emptySnapshot(): TaskCenterSnapshot {
  return {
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
  };
}

function makeWorker(over: Partial<WorkerView> = {}): WorkerView {
  return {
    id: "w-1",
    title: "整理季度数据",
    parentThreadId: "thread-parent-1",
    agentId: "bot-1",
    status: "waiting",
    step: "等待确认外部发送",
    plan: [],
    summary: null,
    error: null,
    resultMessageId: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    startedAt: "2026-12-03T10:00:05.000Z",
    finishedAt: null,
    ...over,
  };
}

function makeConfirmation(
  over: Partial<ConfirmRequestView> = {},
): ConfirmRequestView {
  return {
    id: "req-1",
    agentId: "bot-1",
    threadId: "worker-w-1",
    toolCallId: null,
    category: "message",
    tool: "send_mail",
    title: "发送周报邮件",
    target: "team@example.com",
    details: [],
    status: "pending",
    workerId: "w-1",
    decidedVia: null,
    createdAt: "2026-12-03T10:01:00.000Z",
    decidedAt: null,
    expiresAt: "2026-12-03T11:01:00.000Z",
    ...over,
  };
}

function createStaticClient() {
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
  trackedClients.push(client);
  return client;
}

function seedBaseQueries(
  queryClient: QueryClient,
  opts: {
    workers?: WorkerView[];
    confirmations?: ConfirmRequestView[];
  } = {},
) {
  queryClient.setQueryData(taskCenterKeys.snapshot, emptySnapshot());
  queryClient.setQueryData(workflowKeys.library, {
    presets: [],
    mine: [],
    runs: [],
  });
  queryClient.setQueryData(agentKeys.list(), [{ id: "bot-1", name: "千纱" }]);
  queryClient.setQueryData(workerKeys.owner, opts.workers ?? []);
  queryClient.setQueryData(
    confirmationPageQueryOptions({ view: "actionable", poll: false }).queryKey,
    { requests: opts.confirmations ?? [], nextCursor: null },
  );
}

async function renderCommandCenter(
  queryClient: QueryClient,
  navigatedTo: string[] = [],
) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <TaskCenterProvider>
          <TasksRailCard />
        </TaskCenterProvider>
      </QueryClientProvider>
    ),
  });
  const channelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/channel/$channelId",
    component: () => {
      navigatedTo.push("channel");
      return null;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([channelRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
  });
  await settleReactWork();
  return view;
}

describe("右栏「任务」指挥中心与后台任务收敛", () => {
  test("waiting 后台任务不渲染嵌套 <button> 且无 React 嵌套按钮错误，点「去确认 →」仅平滑锚点滚动不打开对话", async () => {
    const errors: string[] = [];
    const prevError = console.error;
    const scrollCalls: Array<{ id: string; options: unknown }> = [];
    const prevScrollIntoView = HTMLElement.prototype.scrollIntoView;
    let openThreadCalls = 0;

    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => String(a)).join(" "));
    };
    HTMLElement.prototype.scrollIntoView = function scrollStub(
      options?: boolean | ScrollIntoViewOptions,
    ) {
      scrollCalls.push({ id: this.id, options });
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/channels/open-thread")) {
        openThreadCalls += 1;
        return Response.json({
          channel: { id: "ch-1", agentId: "bot-1", threadId: "thread-parent-1" },
        });
      }
      return Response.json({});
    }) as typeof fetch;

    try {
      const queryClient = createStaticClient();
      seedBaseQueries(queryClient, {
        workers: [makeWorker({ status: "waiting" })],
        confirmations: [makeConfirmation({ status: "pending" })],
      });

      const view = await renderCommandCenter(queryClient);
      const rail = view.getByTestId("tasks-rail-card");

      expect(rail.querySelectorAll("button button")).toHaveLength(0);
      expect(
        errors.some((line) => line.includes("cannot be a descendant of")),
      ).toBe(false);

      const goConfirmBtn = view.getByRole("button", { name: "去确认 →" });
      fireEvent.click(goConfirmBtn);

      expect(openThreadCalls).toBe(0);
      expect(scrollCalls).toHaveLength(1);
      expect(scrollCalls[0]?.id).toBe("rail-pending-confirmations");
    } finally {
      console.error = prevError;
      HTMLElement.prototype.scrollIntoView = prevScrollIntoView;
    }
  });

  test("useRailTasksSummary 对关联同个 worker 的 waiting 与 pending 确认去重计数，仅计算 pending 审批与未归属活跃 worker", () => {
    const queryClient = createStaticClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    // Case A: waiting worker + 关联 pending confirmation => approvalCount=1, badgeCount=1 (不重复记成 2)
    seedBaseQueries(queryClient, {
      workers: [makeWorker({ id: "w-1", status: "waiting" })],
      confirmations: [
        makeConfirmation({ id: "c-1", workerId: "w-1", status: "pending" }),
      ],
    });
    const first = renderHook(() => useRailTasksSummary(false), { wrapper });
    expect(first.result.current.approvalCount).toBe(1);
    expect(first.result.current.badgeCount).toBe(1);
    first.unmount();

    // Case B: 只有 running worker、无 pending confirmation => approvalCount=0, badgeCount=1
    seedBaseQueries(queryClient, {
      workers: [makeWorker({ id: "w-2", status: "running" })],
      confirmations: [],
    });
    const second = renderHook(() => useRailTasksSummary(false), { wrapper });
    expect(second.result.current.approvalCount).toBe(0);
    expect(second.result.current.badgeCount).toBe(1);
    second.unmount();

    // Case C: 仅有已批准续跑中的确认请求（非 pending）且无活跃 worker => approvalCount=0, badgeCount=0
    seedBaseQueries(queryClient, {
      workers: [],
      confirmations: [
        makeConfirmation({
          id: "c-2",
          status: "approved",
          workerId: undefined,
          continuation: { state: "running", retryable: false },
        }),
      ],
    });
    const third = renderHook(() => useRailTasksSummary(false), { wrapper });
    expect(third.result.current.approvalCount).toBe(0);
    expect(third.result.current.badgeCount).toBe(0);
    third.unmount();
  });

  test("后台任务确认续跑不可重试失败时，点击「查看对话」跳回 worker.parentThreadId 而非 worker-<id>", async () => {
    const openedPayloads: Array<{ agentId?: string; threadId?: string }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.includes("/api/channels/open-thread")) {
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as { agentId?: string; threadId?: string })
            : {};
        openedPayloads.push(body);
        return Response.json({
          channel: {
            id: "ch-parent-9",
            agentId: "bot-1",
            threadId: "thread-parent-9",
          },
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const queryClient = createStaticClient();
    seedBaseQueries(queryClient, {
      workers: [
        makeWorker({
          id: "w-9",
          parentThreadId: "thread-parent-9",
          status: "failed",
        }),
      ],
      confirmations: [
        makeConfirmation({
          id: "req-9",
          workerId: "w-9",
          threadId: "worker-w-9",
          status: "approved",
          continuation: {
            state: "failed",
            retryable: false,
            error: "执行超时",
          },
        }),
      ],
    });

    const view = await renderCommandCenter(queryClient);
    expect(view.container.textContent).toContain("确认跟进中");

    const openBtn = view.getByRole("button", { name: "查看对话" });
    await act(async () => {
      fireEvent.click(openBtn);
    });
    await settleReactWork();

    expect(openedPayloads).toEqual([
      { agentId: "bot-1", threadId: "thread-parent-9" },
    ]);
  });

  test("仅有 24 小时内 recentWorkers 且无活跃或近期 task-center 任务时，显示轻量提示而非完整空态", async () => {
    const queryClient = createStaticClient();
    seedBaseQueries(queryClient, {
      workers: [
        makeWorker({
          id: "w-done",
          status: "done",
          title: "已完成的日志梳理",
          finishedAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      ],
      confirmations: [],
    });

    const view = await renderCommandCenter(queryClient);
    const rail = view.getByTestId("tasks-rail-card");
    expect(rail.querySelector(".task-rail-idle-hint")?.textContent).toContain(
      "现在没有进行中的任务",
    );
    expect(rail.querySelector(".task-rail-empty")).toBeNull();
    expect(rail.textContent).toContain("已完成的日志梳理");
  });

  test("/api/workers 返回 500 时展示错误横幅并支持点击重试恢复", async () => {
    let workersFail = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/workers")) {
        if (workersFail) {
          return Response.json({ error: "boom" }, { status: 500 });
        }
        return Response.json({ workers: [] });
      }
      if (url.includes("/api/confirmations/requests")) {
        return Response.json({ requests: [], nextCursor: null });
      }
      if (url.endsWith("/api/task-center")) {
        return Response.json(emptySnapshot());
      }
      if (url.endsWith("/api/workflows")) {
        return Response.json({ presets: [], mine: [], runs: [] });
      }
      if (url.endsWith("/api/agents")) {
        return Response.json({ agents: [] });
      }
      return Response.json({});
    }) as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
        },
      },
    });
    trackedClients.push(queryClient);
    const view = await renderCommandCenter(queryClient);
    const rail = view.getByTestId("tasks-rail-card");

    await waitFor(() => {
      expect(rail.querySelector(".task-rail-notice")?.textContent).toContain(
        "后台任务暂时无法刷新",
      );
    });
    expect(rail.querySelector(".task-rail-empty")).toBeNull();

    workersFail = false;
    const retryBtn = rail.querySelector<HTMLButtonElement>(
      '.task-rail-notice [data-slot="button"]',
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      if (retryBtn) fireEvent.click(retryBtn);
    });
    await settleReactWork();

    await waitFor(() => {
      expect(rail.querySelector(".task-rail-notice")).toBeNull();
    });
    expect(rail.querySelector(".task-rail-empty")).not.toBeNull();
  }, 15_000);

  test("confirmationPageQueryOptions 出错时 5 秒自动恢复重试，poll=false 严格关闭", () => {
    const active = confirmationPageQueryOptions({ view: "actionable" });
    const paused = confirmationPageQueryOptions({
      view: "actionable",
      poll: false,
    });
    const errorState = {
      state: { status: "error", data: undefined, errorUpdateCount: 1 },
    };
    const interval = active.refetchInterval as (q: typeof errorState) =>
      | number
      | false;
    expect(interval(errorState)).toBe(5_000);
    expect(paused.refetchInterval).toBe(false);
  });
});

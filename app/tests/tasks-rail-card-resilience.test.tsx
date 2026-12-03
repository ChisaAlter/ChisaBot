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
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  type RailTasksSummary,
  RailTasksSummaryContext,
} from "@/components/panels/rail-tasks-summary";
import {
  TasksRailCard,
  useRailTasksSummary,
} from "@/components/panels/tasks-rail-card";
import { TaskCenterProvider } from "@/components/task-center/task-center-provider";
import { agentKeys } from "@/lib/agents/queries";
import { confirmationPageQueryOptions } from "@/lib/confirmations";
import { workerKeys } from "@/lib/conversations/workers";
import { taskCenterKeys } from "@/lib/task-center-api";
import { workflowKeys } from "@/lib/workflows";
import { settleReactWork } from "./settle-react-work";

const trackedClients: QueryClient[] = [];

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});
afterEach(async () => {
  cleanup();
  for (const client of trackedClients.splice(0)) client.clear();
  await settleReactWork();
});

function createQueryStub<T>(opts: {
  data?: T;
  isPending: boolean;
}): RailTasksSummary["snapshot"] {
  return {
    data: opts.data,
    isPending: opts.isPending,
    isError: false,
    errorUpdateCount: 0,
    refetch: async () => ({}),
  } as unknown as RailTasksSummary["snapshot"];
}

function makeSummary(opts: {
  workersPending?: boolean;
  confirmationsPending?: boolean;
}): RailTasksSummary {
  const emptySnap = {
    running: true,
    concurrency: 2,
    counts: {},
    tasks: [],
    outbox: [],
    sources: [],
  };
  return {
    snapshot: createQueryStub({ data: emptySnap, isPending: false }),
    workflows: createQueryStub({
      data: { presets: [], mine: [], runs: [] },
      isPending: false,
    }),
    workersQuery: createQueryStub({
      data: opts.workersPending ? undefined : [],
      isPending: Boolean(opts.workersPending),
    }),
    confirmationsQuery: createQueryStub({
      data: opts.confirmationsPending
        ? undefined
        : { requests: [], nextCursor: null },
      isPending: Boolean(opts.confirmationsPending),
    }),
    pendingDecisions: [],
    activeTasks: [],
    activeRuns: [],
    workers: [],
    activeWorkers: [],
    confirmRequests: [],
    pendingConfirmRequests: [],
    approvalCount: 0,
    activeCount: 0,
    badgeCount: 0,
  } as unknown as RailTasksSummary;
}

describe("tasks-rail-card 空值与缺失字段防护", () => {
  test("task-center 与 workflows 返回空对象 {} 时不抛 TypeError，安全回落 0 计数", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    trackedClients.push(queryClient);
    queryClient.setQueryData(taskCenterKeys.snapshot, {} as never);
    queryClient.setQueryData(workflowKeys.library, {} as never);
    queryClient.setQueryData(workerKeys.owner, []);
    queryClient.setQueryData(
      confirmationPageQueryOptions({ view: "actionable" }).queryKey,
      { requests: [], nextCursor: null },
    );

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useRailTasksSummary(false), {
      wrapper,
    });

    expect(result.current.pendingDecisions).toEqual([]);
    expect(result.current.activeTasks).toEqual([]);
    expect(result.current.activeRuns).toEqual([]);
    expect(result.current.approvalCount).toBe(0);
    expect(result.current.activeCount).toBe(0);
  });

  test("snapshot 与 workflows 先落空、但 workers 或 confirmations 仍在首屏加载时显示骨架屏而非空态闪现", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: Number.POSITIVE_INFINITY,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
        },
      },
    });
    trackedClients.push(queryClient);
    queryClient.setQueryData(agentKeys.list(), []);

    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={queryClient}>
          <TaskCenterProvider>
            <TasksRailCard />
          </TaskCenterProvider>
        </QueryClientProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    const renderWithSummary = (summary: RailTasksSummary) => (
      <RailTasksSummaryContext.Provider value={summary}>
        <RouterProvider router={router} />
      </RailTasksSummaryContext.Provider>
    );

    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(
        renderWithSummary(
          makeSummary({ workersPending: true, confirmationsPending: false }),
        ),
      );
    });
    await settleReactWork();

    // 状态 1：workers 仍在首屏 pending -> 仅展示骨架屏，严禁提前闪空态
    expect(Boolean(view?.container.querySelector(".task-rail-loading"))).toBe(
      true,
    );
    expect(Boolean(view?.container.querySelector(".task-rail-empty"))).toBe(
      false,
    );

    // 状态 2：workers 落空，confirmations 仍在 pending -> 依然保持骨架屏
    await act(async () => {
      view?.rerender(
        renderWithSummary(
          makeSummary({ workersPending: false, confirmationsPending: true }),
        ),
      );
    });
    await settleReactWork();
    expect(Boolean(view?.container.querySelector(".task-rail-loading"))).toBe(
      true,
    );
    expect(Boolean(view?.container.querySelector(".task-rail-empty"))).toBe(
      false,
    );

    // 状态 3：4 路均完成且全部为空 -> 骨架屏退出，正常展示空态
    await act(async () => {
      view?.rerender(
        renderWithSummary(
          makeSummary({ workersPending: false, confirmationsPending: false }),
        ),
      );
    });
    await settleReactWork();
    expect(Boolean(view?.container.querySelector(".task-rail-loading"))).toBe(
      false,
    );
    expect(Boolean(view?.container.querySelector(".task-rail-empty"))).toBe(
      true,
    );
  });
});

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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { agentKeys } from "@/lib/agents/queries";
import { approvalInboxOptions } from "@/lib/approvals";
import { authKeys } from "@/lib/auth/keys";
import {
  confirmationPageQueryOptions,
  recentConfirmationsQueryOptions,
} from "@/lib/confirmations";
import { countPendingActions } from "@/lib/pending-actions";
import { taskCenterKeys } from "@/lib/task-center-api";
import type { TaskCenterDecision } from "../../shared/task-center";

let TaskCenter: typeof import("@/components/task-center/task-center").TaskCenter;
let SourceSettings: typeof import("@/components/task-center/source-settings").SourceSettings;
let PendingInbox: typeof import("@/components/approvals/inbox").PendingInbox;
let TasksRoute: typeof import("@/routes/_authed/_app/tasks").Route;
let usePendingActionsData: typeof import("@/lib/pending-actions").usePendingActionsData;
let usePendingActionCount: typeof import("@/lib/pending-actions").usePendingActionCount;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (typeof document === "undefined") {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [tcMod, sourceMod, inboxMod, routeMod, pendingMod] = await Promise.all([
    import("@/components/task-center/task-center"),
    import("@/components/task-center/source-settings"),
    import("@/components/approvals/inbox"),
    import("@/routes/_authed/_app/tasks"),
    import("@/lib/pending-actions"),
  ]);
  TaskCenter = tcMod.TaskCenter;
  SourceSettings = sourceMod.SourceSettings;
  PendingInbox = inboxMod.PendingInbox;
  TasksRoute = routeMod.Route;
  usePendingActionsData = pendingMod.usePendingActionsData;
  usePendingActionCount = pendingMod.usePendingActionCount;
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  globalThis.fetch = realFetch;
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function createClient() {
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
  return client;
}

async function renderInRouter(
  node: ReactNode,
  client: QueryClient,
  initialPath = "/tasks",
) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const tasksRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/tasks",
    component: () => <>{node}</>,
  });
  const approvalsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/approvals",
    component: () => <>{node}</>,
  });
  const settingsTasksRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/tasks",
    component: () =>
      initialPath.startsWith("/settings/tasks") ? (
        node
      ) : (
        <div data-testid="settings-tasks-dest">任务设置页</div>
      ),
  });
  const settingsApprovalsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/approvals",
    component: () => <div data-testid="settings-approvals-dest">权限与审批</div>,
  });
  const routeTree = rootRoute.addChildren([
    tasksRoute,
    approvalsRoute,
    settingsTasksRoute,
    settingsApprovalsRoute,
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
    await router.load();
  });
  if (!view) throw new Error("render failed");
  return { view, router };
}

describe("countPendingActions", () => {
  test("includes pending chat confirms, upstream requests, bot questions, and Task Center decisionCounts.pending", () => {
    const count = countPendingActions(
      {
        requests: [{ status: "pending" }, { status: "approved" }],
        questions: [{ id: "q1" }, { id: "q2" }],
      },
      [{ status: "pending" }, { status: "confirmed" }],
      { decisionCounts: { pending: 3 } },
    );
    expect(count).toBe(1 + 2 + 1 + 3);
  });

  test("falls back to counting pending items in taskSnapshot.outbox when decisionCounts is absent", () => {
    const count = countPendingActions(
      { requests: [], questions: [] },
      [],
      {
        outbox: [
          { status: "pending" },
          { status: "approved" },
          { status: "pending" },
        ],
      },
    );
    expect(count).toBe(2);
  });

  test("usePendingActionsData and usePendingActionCount stay strictly single-source with taskSnapshot.decisionCounts.pending", () => {
    const client = createClient();
    client.setQueryData(approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        {
          id: "req-sync",
          status: "pending",
          createdAt: "2026-12-09T01:00:00.000Z",
          action: {
            botId: "bot-1",
            toolRef: "computer_run",
            effect: "write",
            scope: "host",
            threadId: "th-1",
            args: { cmd: "ls" },
            target: null,
            policy: {
              behaviour: "ask",
              source: "default",
              reason: "需要确认执行命令",
            },
          },
        },
      ],
      questions: [
        {
          id: "q-sync",
          botId: "bot-1",
          threadId: "th-1",
          question: "需要确认分支名吗？",
          createdAt: "2026-12-09T01:01:00.000Z",
        },
      ],
      rules: [],
      teamRules: [],
    });
    client.setQueryData(recentConfirmationsQueryOptions().queryKey, []);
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
      decisionCounts: { pending: 2, resolved: 0 },
      tasks: [],
      outbox: [],
      sources: [],
    });

    function Probe() {
      const data = usePendingActionsData();
      const count = usePendingActionCount();
      return (
        <div>
          <span data-testid="shared-total">{data.totalCount}</span>
          <span data-testid="shared-badge">{count}</span>
          <span data-testid="shared-items">{data.items.length}</span>
          <span data-testid="shared-dec-pending">
            {data.taskSnapshot?.decisionCounts?.pending ?? 0}
          </span>
        </div>
      );
    }

    const view = render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(view.getByTestId("shared-total").textContent).toBe("4");
    expect(view.getByTestId("shared-badge").textContent).toBe("4");
    expect(view.getByTestId("shared-items").textContent).toBe("2");
    expect(view.getByTestId("shared-dec-pending").textContent).toBe("2");
  });
});

describe("legacy /tasks deep-link redirects", () => {
  test("redirects /tasks?view=outbox to /approvals", () => {
    const validate = TasksRoute.options.validateSearch as (
      input: Record<string, unknown>,
    ) => { view?: string };
    const search = validate({ view: "outbox" });
    expect(search.view).toBe("outbox");
    let caught: unknown;
    try {
      TasksRoute.options.beforeLoad?.({ search } as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect((caught as { options?: { to?: string } }).options?.to).toBe(
      "/approvals",
    );
  });

  test("redirects /tasks?view=sources|context|capabilities to /settings/tasks with matching tab", () => {
    const validate = TasksRoute.options.validateSearch as (
      input: Record<string, unknown>,
    ) => { view?: string };
    for (const legacyTab of ["sources", "context", "capabilities"] as const) {
      const search = validate({ view: legacyTab });
      expect(search.view).toBe(legacyTab);
      let caught: unknown;
      try {
        TasksRoute.options.beforeLoad?.({ search } as never);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const opts = (
        caught as { options?: { to?: string; search?: { tab?: string } } }
      ).options;
      expect(opts?.to).toBe("/settings/tasks");
      expect(opts?.search?.tab).toBe(legacyTab);
    }
  });
});

async function openSelectOptions(trigger: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => {
    fireEvent.click(trigger);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  const listId = trigger.getAttribute("aria-controls");
  const root =
    (listId ? document.getElementById(listId) : null) ??
    document.querySelector<HTMLElement>(
      '[data-slot="select-content"][data-open]',
    ) ??
    document;
  return [...root.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function selectOption(option: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.pointerMove(option);
    fireEvent.mouseMove(option);
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe("TaskCenter full-page workspace", () => {
  beforeEach(() => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ watchItems: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
  });

  test("renders exactly 4 execution tabs for admins, a header link to /settings/tasks, and no DialogContent wrapper", async () => {
    const client = createClient();
    client.setQueryData(authKeys.currentUser(), {
      id: "u-admin",
      email: "admin@example.com",
      role: "admin",
      onboarding: null,
    });
    client.setQueryData(taskCenterKeys.snapshot, {
      running: true,
      concurrency: 3,
      counts: {
        inbox: 2,
        queued: 1,
        planning: 0,
        running: 1,
        waiting_dependencies: 0,
        waiting_approval: 0,
        paused: 0,
        succeeded: 4,
        failed: 0,
        cancelled: 0,
      },
      decisionCounts: { pending: 1, resolved: 0 },
      tasks: [],
      outbox: [],
      sources: [],
    });
    client.setQueryData(taskCenterKeys.tasks({ view: "inbox" }), {
      pages: [{ tasks: [], total: 0, hasMore: false, nextOffset: null }],
      pageParams: [0],
    });
    client.setQueryData(taskCenterKeys.watchItems, { watchItems: [] });

    const { view } = await renderInRouter(
      <TaskCenter onNavigate={() => undefined} view="inbox" />,
      client,
      "/tasks",
    );

    const tablist = view.getByRole("tablist", { name: "任务中心分区" });
    const tabButtons = tablist.querySelectorAll('[role="tab"]');
    expect(tabButtons.length).toBe(4);
    expect(
      [...tabButtons].map(
        (btn) => btn.querySelector("[data-tab-label]")?.textContent,
      ),
    ).toEqual(["收件箱", "看板", "进行中", "历史"]);

    const settingsLink = view.getByRole("link", { name: "任务设置" });
    expect(settingsLink.getAttribute("href")).toContain("/settings/tasks");
    expect(view.container.querySelector('[data-slot="dialog-content"]')).toBeNull();
  });

  test("non-admin user hides board tab, falls back from view=board, and never requests /roots or /boards", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/api/task-center/capabilities")) {
        return new Response(JSON.stringify({ capabilities: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          watchItems: [],
          suppressions: [],
          budget: null,
          triageLog: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = createClient();
    client.setQueryData(authKeys.currentUser(), {
      id: "u-member",
      email: "member@example.com",
      role: "user",
      onboarding: null,
    });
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
      decisionCounts: { pending: 0, resolved: 0 },
      tasks: [],
      outbox: [],
      sources: [],
    });
    client.setQueryData(taskCenterKeys.tasks({ view: "inbox" }), {
      pages: [{ tasks: [], total: 0, hasMore: false, nextOffset: null }],
      pageParams: [0],
    });
    client.setQueryData(taskCenterKeys.watchItems, { watchItems: [] });
    client.setQueryData(agentKeys.list(), []);
    client.setQueryData(taskCenterKeys.capabilities, { capabilities: [] });
    client.setQueryData(taskCenterKeys.suppressions, { suppressions: [] });
    client.setQueryData(taskCenterKeys.budget, {
      budget: null,
      triageLog: [],
    });

    const tcView = await renderInRouter(
      <TaskCenter onNavigate={() => undefined} view="board" />,
      client,
      "/tasks?view=board",
    );
    const tablist = tcView.view.getByRole("tablist", { name: "任务中心分区" });
    const tabLabels = [...tablist.querySelectorAll('[role="tab"]')].map(
      (btn) => btn.querySelector("[data-tab-label]")?.textContent,
    );
    expect(tabLabels).toEqual(["收件箱", "进行中", "历史"]);
    expect(tcView.view.queryByText("个人任务看板")).toBeNull();
    expect(
      requestedUrls.some((url) => url.includes("/api/task-center/boards")),
    ).toBe(false);
    tcView.view.unmount();

    const srcView = await renderInRouter(
      <SourceSettings onChanged={() => undefined} sources={[]} />,
      client,
      "/settings/tasks?tab=sources",
    );
    expect(srcView.view.queryByRole("region", { name: "授权目录" })).toBeNull();
    expect(
      requestedUrls.some((url) => url.includes("/api/task-center/roots")),
    ).toBe(false);

    fireEvent.click(srcView.view.getByRole("button", { name: "添加来源" }));
    const kindTrigger = srcView.view.getByRole("combobox", {
      name: "来源类型",
    });
    expect(kindTrigger.textContent).not.toContain("本地仓库");
    const kindOptions = await openSelectOptions(kindTrigger);
    expect(kindOptions.map((opt) => opt.textContent?.trim())).not.toContain(
      "本地仓库",
    );
    const docsOption = kindOptions.find(
      (opt) => opt.textContent?.trim() === "文档",
    );
    expect(docsOption).toBeTruthy();
    if (!docsOption) throw new Error("Missing 文档 option");
    await selectOption(docsOption);

    const docModeTrigger = srcView.view.getByRole("combobox", {
      name: "文档位置",
    });
    expect(docModeTrigger.textContent).toContain("ChisaBot 页面");
    const docModeOptions = await openSelectOptions(docModeTrigger);
    expect(docModeOptions.map((opt) => opt.textContent?.trim())).toEqual([
      "ChisaBot 页面",
    ]);
  });

  test("admin user in SourceSettings renders host roots section and repository option without defaulting new source to repository", async () => {
    const client = createClient();
    client.setQueryData(authKeys.currentUser(), {
      id: "u-admin",
      email: "admin@example.com",
      role: "admin",
      onboarding: null,
    });
    client.setQueryData(taskCenterKeys.roots, { roots: ["/srv/docs"] });
    client.setQueryData(agentKeys.list(), []);
    client.setQueryData(taskCenterKeys.capabilities, { capabilities: [] });
    client.setQueryData(taskCenterKeys.suppressions, { suppressions: [] });
    client.setQueryData(taskCenterKeys.budget, {
      budget: null,
      triageLog: [],
    });

    const { view } = await renderInRouter(
      <SourceSettings onChanged={() => undefined} sources={[]} />,
      client,
      "/settings/tasks?tab=sources",
    );

    expect(view.getByRole("region", { name: "授权目录" })).toBeTruthy();
    expect(view.getByText("/srv/docs")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "添加来源" }));
    const kindTrigger = view.getByRole("combobox", { name: "来源类型" });
    expect(kindTrigger.textContent).not.toContain("本地仓库");
    const kindOptions = await openSelectOptions(kindTrigger);
    expect(kindOptions.map((opt) => opt.textContent?.trim())).toContain(
      "本地仓库",
    );
  });
});

describe("PendingInbox unified /approvals queue", () => {
  test("displays chat confirms, upstream hand-offs, bot questions, and Task Center outbox decisions with working approve/reject actions", async () => {
    const decidedCalls: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/confirmations/requests")) {
        return new Response(
          JSON.stringify({
            requests: [
              {
                id: "conf-1",
                agentId: "bot-1",
                channelId: "ch-1",
                category: "message",
                action: "发送测试通知",
                summary: "将向测试群发送通知",
                status: "pending",
                createdAt: "2026-12-09T01:00:00.000Z",
              },
            ],
            nextCursor: null,
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (url.includes("/api/task-center/outbox/") && url.endsWith("/decide")) {
        decidedCalls.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(JSON.stringify({ decision: { id: "dec-1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ outbox: [], total: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const pendingDecision: TaskCenterDecision = {
      id: "dec-1",
      taskId: "task-42",
      ownerUserId: "u-1",
      taskVersion: 1,
      status: "pending",
      summary: "需要你确认是否发送周报邮件",
      proposedAction: {
        title: "发送 Q4 客户反馈周报",
        description: "向产品与运营团队发送本周汇总邮件",
        executor: "assistant",
        risk: "external",
      },
      createdAt: "2026-12-09T01:00:00.000Z",
      decidedAt: null,
      notificationError: null,
    };
    const resolvedDecision: TaskCenterDecision = {
      id: "dec-0",
      taskId: "task-10",
      ownerUserId: "u-1",
      taskVersion: 1,
      status: "approved",
      summary: "已确认归档旧分支",
      proposedAction: {
        title: "归档旧分支",
        description: "清理合并后的分支",
        executor: "assistant",
        risk: "internal",
      },
      createdAt: "2026-12-08T01:00:00.000Z",
      decidedAt: "2026-12-08T02:00:00.000Z",
      notificationError: null,
    };

    const client = createClient();
    client.setQueryData(agentKeys.list(), [
      {
        id: "bot-1",
        name: "星灵",
        title: "主助手",
        avatarSeed: "bot-1",
        hidden: false,
        pinned: false,
        canManage: true,
      },
    ]);
    client.setQueryData(approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        {
          id: "req-1",
          status: "pending",
          createdAt: "2026-12-09T01:00:00.000Z",
          action: {
            botId: "bot-1",
            toolRef: "computer_run",
            effect: "write",
            scope: "host",
            threadId: "th-1",
            args: { cmd: "ls" },
            target: null,
            policy: {
              behaviour: "ask",
              source: "default",
              reason: "需要确认执行命令",
            },
          },
        },
      ],
      questions: [
        {
          id: "q-1",
          botId: "bot-1",
          threadId: "th-1",
          question: "需要同步到飞书文档吗？",
          createdAt: "2026-12-09T01:00:00.000Z",
        },
      ],
      rules: [],
      teamRules: [],
    });
    client.setQueryData(
      confirmationPageQueryOptions({
        view: "actionable",
        cursor: undefined,
        limit: 50,
      }).queryKey,
      {
        requests: [
          {
            id: "conf-1",
            agentId: "bot-1",
            threadId: "th-1",
            toolCallId: null,
            category: "message",
            tool: "send_message",
            title: "发送测试通知",
            target: "测试群",
            details: [{ label: "内容", value: "将向测试群发送通知" }],
            status: "pending",
            createdAt: "2026-12-09T01:00:00.000Z",
            decidedAt: null,
            decidedVia: null,
            expiresAt: "2026-12-09T02:00:00.000Z",
          },
        ],
        nextCursor: null,
      },
    );
    client.setQueryData(taskCenterKeys.decisions("pending"), {
      pages: [{ outbox: [pendingDecision], total: 1 }],
      pageParams: [0],
    });
    client.setQueryData(taskCenterKeys.decisions("resolved"), {
      pages: [{ outbox: [resolvedDecision], total: 1 }],
      pageParams: [0],
    });

    const { view } = await renderInRouter(<PendingInbox />, client, "/approvals");

    await waitFor(() => {
      expect(view.getByText("待跟进的确认 · 1")).toBeTruthy();
    });
    expect(view.getByText("要你处理 · 1")).toBeTruthy();
    expect(view.getByText("在等你回答 · 1")).toBeTruthy();
    expect(view.getByText("任务中心待确认 · 1")).toBeTruthy();
    expect(view.getByText("发送 Q4 客户反馈周报")).toBeTruthy();
    expect(view.getByText("已处理的决定（1）")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "批准并继续" }));
    await waitFor(() => {
      expect(decidedCalls.length).toBe(1);
    });
    expect(decidedCalls[0]?.url).toContain("/api/task-center/outbox/dec-1/decide");
    expect(decidedCalls[0]?.body).toEqual({ approved: true });
  });
});

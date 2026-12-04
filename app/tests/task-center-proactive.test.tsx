import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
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
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { SourceSettings } from "@/components/task-center/source-settings";
import { TaskCenter } from "@/components/task-center/task-center";
import { TaskDetail } from "@/components/task-center/task-detail";
import { WatchItemsSection } from "@/components/task-center/watch-items-section";
import {
  TASK_STATUSES,
  type TaskCenterDecision,
  type TaskCenterSnapshot,
  type TaskCenterTask,
} from "../../shared/task-center";
import type {
  TaskProactiveBudgetStatus,
  TaskSuppression,
  TaskTriageAuditEntry,
  TaskWatchItem,
} from "../../shared/task-center-proactive";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(async () => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  globalThis.fetch = originalFetch;
  await settleReactWork();
});
afterAll(async () => {
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

const inboxTask: TaskCenterTask = {
  id: "task-inbox-1",
  ownerUserId: "owner",
  agentId: null,
  title: "排查构建缓存失效",
  description: "检查缓存命中率",
  category: "development",
  level: 2,
  assessment: "待确认",
  risk: "read",
  status: "inbox",
  executor: "bot",
  workspace: null,
  sourceId: "src-1",
  sourceRef: "github:org/repo:42",
  sourceUrl: null,
  parentId: null,
  dependencies: [],
  planPrepared: false,
  priority: 50,
  attempts: 0,
  maxAttempts: 3,
  timeoutSeconds: 900,
  summary: null,
  artifacts: [],
  usage: {},
  error: null,
  createdAt: "2026-12-04T02:00:00.000Z",
  updatedAt: "2026-12-04T02:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  nextAttemptAt: "2026-12-04T02:00:00.000Z",
  leaseExpiresAt: null,
  version: 1,
};

const pendingDecision: TaskCenterDecision = {
  id: "dec-1",
  taskId: inboxTask.id,
  ownerUserId: "owner",
  taskVersion: 1,
  summary: "需要确认对外通知",
  proposedAction: {
    title: "发送周报邮件",
    description: "发往项目邮件组",
    executor: "bot",
    risk: "external",
  },
  status: "pending",
  createdAt: "2026-12-04T02:00:00.000Z",
  decidedAt: null,
  notificationError: null,
};

const snapshot: TaskCenterSnapshot = {
  tasks: [inboxTask],
  outbox: [pendingDecision],
  sources: [],
  running: true,
  concurrency: 2,
  counts: Object.fromEntries(
    TASK_STATUSES.map((s) => [s, s === "inbox" ? 1 : 0]),
  ) as TaskCenterSnapshot["counts"],
  decisionCounts: { pending: 1, approved: 0, rejected: 0, superseded: 0 },
};

const initialBudget: TaskProactiveBudgetStatus = {
  policy: {
    triageEnabled: true,
    maxTriageCallsPerDay: 40,
    maxTokensPerDay: 120_000,
    maxSurfacedPerDay: 12,
  },
  usage: {
    dayKey: "2026-12-04",
    triageCalls: 3,
    tokensUsed: 2400,
    surfacedCount: 1,
    silentDrops: 5,
    suppressedHits: 2,
  },
  remainingTriageCalls: 37,
  remainingTokens: 117_600,
  remainingSurfaced: 11,
};

const initialSuppressions: TaskSuppression[] = [
  {
    id: "sup-1",
    ownerUserId: "owner",
    scopeKind: "topic",
    scopeKey: "development:排查构建缓存失效",
    label: "排查构建缓存失效",
    action: "muted",
    reason: "已手动接手",
    untilAt: null,
    hitCount: 2,
    createdAt: "2026-12-04T01:00:00.000Z",
    updatedAt: "2026-12-04T02:00:00.000Z",
  },
];

const initialLogs: TaskTriageAuditEntry[] = [
  {
    id: "log-1",
    ownerUserId: "owner",
    sourceId: "src-1",
    sourceRef: "item:noise",
    title: "早安问候",
    topicKey: "other:greeting",
    decision: "silent_drop",
    reason: "无后续动作价值",
    confidence: 0.94,
    tokensUsed: 180,
    suppressionId: null,
    untilAt: null,
    createdAt: "2026-12-04T02:10:00.000Z",
  },
];

function renderWithQuery(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    ),
  });
  const route = createRoute({ getParentRoute: () => root, path: "/tasks" });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ["/tasks"] }),
  });
  return render(<RouterProvider router={router} />);
}

test("Inbox TaskDetail renders disposition actions and submits mute dismiss", async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === `/api/task-center/tasks/${inboxTask.id}`) {
        return Response.json({ task: inboxTask, events: [], children: [] });
      }
      if (url.pathname === `/api/task-center/tasks/${inboxTask.id}/dismiss`) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: url.pathname, body });
        return Response.json({
          task: { ...inboxTask, status: "cancelled" },
          suppression: initialSuppressions[0],
        });
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const ui = renderWithQuery(
    <TaskDetail
      id={inboxTask.id}
      allTasks={[inboxTask]}
      onClose={() => {}}
      onSelect={() => {}}
    />,
  );

  await waitFor(() =>
    expect(ui.getByRole("button", { name: "不再关注" })).toBeTruthy(),
  );
  expect(ui.getByRole("button", { name: "已解决" })).toBeTruthy();
  expect(ui.getByRole("button", { name: "延后 7 天" })).toBeTruthy();

  await act(async () =>
    fireEvent.click(ui.getByRole("button", { name: "不再关注" })),
  );
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toEqual({
    path: `/api/task-center/tasks/${inboxTask.id}/dismiss`,
    body: { action: "muted", scopeKind: "topic" },
  });

  await act(async () =>
    fireEvent.click(ui.getByRole("button", { name: "已解决" })),
  );
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toEqual({
    path: `/api/task-center/tasks/${inboxTask.id}/dismiss`,
    body: { action: "resolved" },
  });

  await act(async () =>
    fireEvent.click(ui.getByRole("button", { name: "延后 7 天" })),
  );
  await waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2]).toEqual({
    path: `/api/task-center/tasks/${inboxTask.id}/dismiss`,
    body: { action: "snoozed", snoozeDays: 7 },
  });
});

test("Outbox Decision supports reject and mute topic in one click", async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/task-center") return Response.json(snapshot);
      if (url.pathname === "/api/task-center/outbox") {
        const list =
          url.searchParams.get("status") === "pending" ? [pendingDecision] : [];
        return Response.json({
          outbox: list,
          total: list.length,
          nextOffset: null,
        });
      }
      if (
        url.pathname === `/api/task-center/outbox/${pendingDecision.id}/decide`
      ) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: url.pathname, body });
        return Response.json({
          decision: { ...pendingDecision, status: "rejected" },
        });
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const ui = renderWithQuery(
    <TaskCenter view="outbox" onNavigate={() => {}} />,
  );
  await waitFor(() =>
    expect(ui.getByRole("button", { name: "拒绝并屏蔽此类" })).toBeTruthy(),
  );

  await act(async () =>
    fireEvent.click(ui.getByRole("button", { name: "拒绝并屏蔽此类" })),
  );
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toEqual({
    path: `/api/task-center/outbox/${pendingDecision.id}/decide`,
    body: {
      approved: false,
      suppress: { action: "muted", scopeKind: "topic" },
    },
  });
});

test("SourceSettings renders proactive budget, suppressions, triage log and supports unmute + budget save", async () => {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  let suppressions = [...initialSuppressions];
  let budget = initialBudget;

  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/api/task-center/roots") {
        return Response.json({ roots: [] });
      }
      if (url.pathname === "/api/task-center/capabilities") {
        return Response.json({ capabilities: [] });
      }
      if (url.pathname === "/api/agents") {
        return Response.json({ agents: [] });
      }
      if (url.pathname === "/api/task-center/budget" && method === "GET") {
        return Response.json({ budget, triageLog: initialLogs });
      }
      if (url.pathname === "/api/task-center/budget" && method === "PUT") {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ method, path: url.pathname, body });
        budget = {
          ...budget,
          policy: { ...budget.policy, ...body },
        };
        return Response.json({ budget });
      }
      if (url.pathname === "/api/task-center/watch-items" && method === "GET") {
        return Response.json({ watchItems: [] });
      }
      if (
        url.pathname === "/api/task-center/suppressions" &&
        method === "GET"
      ) {
        return Response.json({ suppressions });
      }
      if (
        url.pathname === "/api/task-center/suppressions/sup-1" &&
        method === "DELETE"
      ) {
        calls.push({ method, path: url.pathname, body: null });
        suppressions = [];
        return Response.json({ suppressions });
      }
      throw new Error(`Unexpected fetch ${method} ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const ui = renderWithQuery(
    <SourceSettings sources={[]} onChanged={() => {}} />,
  );

  await waitFor(() => expect(ui.getByText("3 / 40")).toBeTruthy());
  expect(ui.getByText("2400 / 120000")).toBeTruthy();
  expect(ui.getByText("1 / 12")).toBeTruthy();
  expect(ui.getByText("排查构建缓存失效")).toBeTruthy();

  await act(async () =>
    fireEvent.click(ui.getByRole("button", { name: /查看近期研判与静默记录/ })),
  );
  await waitFor(() => expect(ui.getByText("早安问候")).toBeTruthy());
  expect(ui.getByText("已静默")).toBeTruthy();

  await act(async () =>
    fireEvent.click(ui.getByRole("button", { name: "恢复关注" })),
  );
  await waitFor(() =>
    expect(
      calls.some(
        (c) =>
          c.method === "DELETE" &&
          c.path === "/api/task-center/suppressions/sup-1",
      ),
    ).toBe(true),
  );

  // 清空数字输入框时允许暂存空串、重输并提交
  const user = userEvent.setup({ document: ui.baseElement.ownerDocument });
  const surfacedInput = ui.getByLabelText(
    "每日主动入箱上限",
  ) as HTMLInputElement;
  await user.tripleClick(surfacedInput);
  await user.keyboard("{Backspace}");
  expect(surfacedInput.value).toBe("");
  await user.type(surfacedInput, "25");
  expect(surfacedInput.value).toBe("25");

  const triageSwitch = ui.getByRole("switch", { name: /启用机会研判/ });
  await user.click(triageSwitch);
  expect(triageSwitch.getAttribute("aria-checked")).toBe("false");

  await user.click(ui.getByRole("button", { name: "保存预算" }));
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1),
  );
  expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
    triageEnabled: false,
    maxTriageCallsPerDay: 40,
    maxTokensPerDay: 120_000,
    maxSurfacedPerDay: 25,
  });
});

function makeWatchItem(overrides: Partial<TaskWatchItem> = {}): TaskWatchItem {
  return {
    id: "watch-1",
    ownerUserId: "owner",
    sourceId: "src-1",
    sourceRef: "github:org/repo:101",
    title: "跟进上游依赖升级 PR",
    topicKey: "development:跟进上游依赖升级 pr",
    reason: "等待 CI 通过与维护者回复",
    status: "watching",
    checkCount: 2,
    nextCheckAt: "2026-12-05T08:00:00.000Z",
    lastCheckedAt: "2026-12-04T08:00:00.000Z",
    promotedTaskId: null,
    createdAt: "2026-12-03T08:00:00.000Z",
    updatedAt: "2026-12-04T08:00:00.000Z",
    ...overrides,
  };
}

test("SourceSettings renders WatchItemsSection above suppressions and supports create, promote, resolve and dismiss+suppress", async () => {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  let suppressions: TaskSuppression[] = [...initialSuppressions];
  let watchItems: TaskWatchItem[] = [
    makeWatchItem({
      id: "watch-1",
      title: "跟进上游依赖升级 PR",
      reason: "等待维护者审查结论",
      checkCount: 3,
      nextCheckAt: "2026-12-05T09:30:00.000Z",
    }),
    makeWatchItem({
      id: "watch-2",
      title: "关注测试环境磁盘告警",
      reason: "暂观察是否持续增长",
      checkCount: 1,
      nextCheckAt: null,
    }),
    makeWatchItem({
      id: "watch-3",
      title: "留意设计稿评审更新",
      reason: "尚未定稿",
      checkCount: 2,
      nextCheckAt: null,
    }),
  ];
  let createdSeq = 0;

  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/api/task-center/roots") {
        return Response.json({ roots: [] });
      }
      if (url.pathname === "/api/task-center/capabilities") {
        return Response.json({ capabilities: [] });
      }
      if (url.pathname === "/api/agents") {
        return Response.json({ agents: [] });
      }
      if (url.pathname === "/api/task-center/budget" && method === "GET") {
        return Response.json({ budget: initialBudget, triageLog: initialLogs });
      }
      if (
        url.pathname === "/api/task-center/suppressions" &&
        method === "GET"
      ) {
        return Response.json({ suppressions });
      }
      if (url.pathname === "/api/task-center/watch-items" && method === "GET") {
        return Response.json({ watchItems });
      }
      if (
        url.pathname === "/api/task-center/watch-items" &&
        method === "POST"
      ) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ method, path: url.pathname, body });
        createdSeq += 1;
        const created = makeWatchItem({
          id: `watch-created-${createdSeq}`,
          sourceId: null,
          sourceRef: null,
          title: body.title,
          reason: body.reason,
          checkCount: 1,
          nextCheckAt: null,
        });
        watchItems = [created, ...watchItems];
        return Response.json({ watchItem: created }, { status: 201 });
      }
      const promoteMatch =
        /^\/api\/task-center\/watch-items\/([^/]+)\/promote$/.exec(
          url.pathname,
        );
      if (promoteMatch && method === "POST") {
        const id = decodeURIComponent(promoteMatch[1] ?? "");
        calls.push({ method, path: url.pathname, body: null });
        const target = watchItems.find((item) => item.id === id);
        watchItems = watchItems.filter((item) => item.id !== id);
        return Response.json({
          watchItem: {
            ...target,
            status: "promoted",
            promotedTaskId: "task-promoted-1",
          },
          task: {
            ...inboxTask,
            id: "task-promoted-1",
            title: target?.title ?? "promoted",
          },
        });
      }
      const resolveMatch =
        /^\/api\/task-center\/watch-items\/([^/]+)\/resolve$/.exec(
          url.pathname,
        );
      if (resolveMatch && method === "POST") {
        const id = decodeURIComponent(resolveMatch[1] ?? "");
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ method, path: url.pathname, body });
        const target = watchItems.find((item) => item.id === id);
        watchItems = watchItems.filter((item) => item.id !== id);
        let newSuppression: TaskSuppression | null = null;
        if (body?.suppress && target) {
          newSuppression = {
            id: `sup-from-${id}`,
            ownerUserId: "owner",
            scopeKind: "topic",
            scopeKey: target.topicKey,
            label: target.title,
            action: "muted",
            reason: body.reason ?? null,
            untilAt: null,
            hitCount: 0,
            createdAt: "2026-12-04T03:00:00.000Z",
            updatedAt: "2026-12-04T03:00:00.000Z",
          };
          suppressions = [newSuppression, ...suppressions];
        }
        return Response.json({
          watchItem: { ...target, status: body?.outcome ?? "resolved" },
          suppression: newSuppression,
        });
      }
      throw new Error(`Unexpected fetch ${method} ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const ui = renderWithQuery(
    <SourceSettings sources={[]} onChanged={() => {}} />,
  );

  await waitFor(() => expect(ui.getByText("跟进上游依赖升级 PR")).toBeTruthy());
  expect(ui.getByText(/等待维护者审查结论/)).toBeTruthy();
  expect(ui.getByText(/已核实 3 次/)).toBeTruthy();
  expect(ui.getByText(/关注测试环境磁盘告警/)).toBeTruthy();
  expect(ui.getByText("已核实 1 次 · 待下次巡检核实")).toBeTruthy();

  // 暂缓观察项必须位于「已静音与反馈规则」上方
  const watchHeading = ui.getByRole("heading", { name: /暂缓观察项/ });
  const suppressHeading = ui.getByRole("heading", { name: "已静音与反馈规则" });
  expect(
    Boolean(
      watchHeading.compareDocumentPosition(suppressHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBe(true);

  // 1) 行内展开手动添加关注项（使用 userEvent 避免 Happy-DOM 受控输入异常）
  const user = userEvent.setup({ document: ui.baseElement.ownerDocument });
  await user.click(ui.getByRole("button", { name: "添加关注项" }));
  const titleInput = ui.getByLabelText("关注标题") as HTMLInputElement;
  const reasonInput = ui.getByLabelText("观察依据") as HTMLTextAreaElement;
  await user.type(titleInput, "追踪节点内存泄漏");
  await user.type(reasonInput, "等待压测 24 小时后复查 RSS");
  await user.click(ui.getByRole("button", { name: "保存关注项" }));

  await waitFor(() =>
    expect(
      calls.some(
        (c) => c.method === "POST" && c.path === "/api/task-center/watch-items",
      ),
    ).toBe(true),
  );
  expect(
    calls.find((c) => c.path === "/api/task-center/watch-items")?.body,
  ).toEqual({
    title: "追踪节点内存泄漏",
    reason: "等待压测 24 小时后复查 RSS",
  });
  await waitFor(() => expect(ui.getByText("追踪节点内存泄漏")).toBeTruthy());

  // 2) 转入 Inbox
  const promoteButtons = ui.getAllByRole("button", { name: "转入 Inbox" });
  await user.click(promoteButtons[0]!);
  await waitFor(() =>
    expect(calls.some((c) => c.path.endsWith("/promote"))).toBe(true),
  );
  await waitFor(() => expect(ui.queryByText("追踪节点内存泄漏")).toBeNull());

  // 3) 标记已解决
  const resolveButtons = ui.getAllByRole("button", { name: "已解决" });
  await user.click(resolveButtons[0]!);
  await waitFor(() =>
    expect(
      calls.some(
        (c) => c.path === "/api/task-center/watch-items/watch-1/resolve",
      ),
    ).toBe(true),
  );
  expect(
    calls.find((c) => c.path === "/api/task-center/watch-items/watch-1/resolve")
      ?.body,
  ).toEqual({ outcome: "resolved" });
  await waitFor(() => expect(ui.queryByText("跟进上游依赖升级 PR")).toBeNull());

  // 4) 不再关注（resolve + suppress: true）并刷新屏蔽规则列表
  const dismissButtons = ui.getAllByRole("button", { name: "不再关注" });
  await user.click(dismissButtons[0]!);
  await waitFor(() =>
    expect(
      calls.some(
        (c) => c.path === "/api/task-center/watch-items/watch-2/resolve",
      ),
    ).toBe(true),
  );
  expect(
    calls.find((c) => c.path === "/api/task-center/watch-items/watch-2/resolve")
      ?.body,
  ).toEqual({ outcome: "dismissed", suppress: true });
  await waitFor(() => {
    expect(ui.queryByText(/暂观察是否持续增长/)).toBeNull();
    expect(ui.getByText("关注测试环境磁盘告警")).toBeTruthy();
  });
});

test("TaskCenter Inbox view renders collapsible watch summary strip, limits preview to 3 items, promotes and navigates to sources", async () => {
  const navigated: string[] = [];
  const calls: Array<{ method: string; path: string }> = [];
  let inboxTasks: TaskCenterTask[] = [inboxTask];
  let watchItems: TaskWatchItem[] = [
    makeWatchItem({
      id: "w-1",
      title: "观察项一",
      reason: "原因一",
      checkCount: 1,
    }),
    makeWatchItem({
      id: "w-2",
      title: "观察项二",
      reason: "原因二",
      checkCount: 2,
    }),
    makeWatchItem({
      id: "w-3",
      title: "观察项三",
      reason: "原因三",
      checkCount: 3,
    }),
    makeWatchItem({
      id: "w-4",
      title: "观察项四",
      reason: "原因四",
      checkCount: 4,
    }),
  ];

  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/api/task-center" && method === "GET") {
        return Response.json({
          ...snapshot,
          tasks: inboxTasks,
          counts: { ...snapshot.counts, inbox: inboxTasks.length },
        });
      }
      if (url.pathname === "/api/task-center/tasks" && method === "GET") {
        return Response.json({
          tasks: inboxTasks,
          total: inboxTasks.length,
          nextOffset: null,
        });
      }
      if (url.pathname === "/api/task-center/watch-items" && method === "GET") {
        return Response.json({ watchItems });
      }
      if (
        url.pathname === "/api/task-center/watch-items/w-1/promote" &&
        method === "POST"
      ) {
        calls.push({ method, path: url.pathname });
        watchItems = watchItems.filter((item) => item.id !== "w-1");
        const promoted: TaskCenterTask = {
          ...inboxTask,
          id: "task-promoted-w1",
          title: "观察项一",
          description: "由关注项转入",
        };
        inboxTasks = [promoted, ...inboxTasks];
        return Response.json({
          watchItem: makeWatchItem({
            id: "w-1",
            status: "promoted",
            promotedTaskId: promoted.id,
          }),
          task: promoted,
        });
      }
      throw new Error(`Unexpected fetch ${method} ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const ui = renderWithQuery(
    <TaskCenter
      view="inbox"
      onNavigate={(nextView) => navigated.push(nextView)}
    />,
  );

  await waitFor(() =>
    expect(ui.getByRole("button", { name: "暂缓观察（4）" })).toBeTruthy(),
  );
  // 仅展示前 3 条，第 4 条不直接展开
  expect(ui.getByText("观察项一")).toBeTruthy();
  expect(ui.getByText("观察项二")).toBeTruthy();
  expect(ui.getByText("观察项三")).toBeTruthy();
  expect(ui.queryByText("观察项四")).toBeNull();
  expect(
    ui.getByText("另有 1 条暂缓观察事项，可在来源设置页查看全部。"),
  ).toBeTruthy();

  const user = userEvent.setup({ document: ui.baseElement.ownerDocument });
  const toggleBtn = ui.getByRole("button", { name: "暂缓观察（4）" });
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
  await user.click(toggleBtn);
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
  expect(ui.queryAllByRole("button", { name: "转入 Inbox" })).toHaveLength(0);

  await user.click(toggleBtn);
  expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

  // 一键转入 Inbox
  const promoteBtns = ui.getAllByRole("button", { name: "转入 Inbox" });
  expect(promoteBtns).toHaveLength(3);
  await user.click(promoteBtns[0]!);
  await waitFor(() =>
    expect(calls).toEqual([
      { method: "POST", path: "/api/task-center/watch-items/w-1/promote" },
    ]),
  );
  await waitFor(() =>
    expect(ui.getByRole("button", { name: "暂缓观察（3）" })).toBeTruthy(),
  );
  expect(ui.getByText("观察项四")).toBeTruthy();
  expect(ui.queryByText(/另有 .* 条暂缓观察事项/)).toBeNull();

  // 跳转来源设置页管理
  await user.click(ui.getByRole("button", { name: "前往来源设置管理" }));
  expect(navigated).toEqual(["sources"]);
});

test("TaskCenter Inbox view degrades gracefully when watch-items endpoint returns 404, and WatchItemsSection works standalone", async () => {
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/task-center") return Response.json(snapshot);
      if (url.pathname === "/api/task-center/tasks") {
        return Response.json({
          tasks: [inboxTask],
          total: 1,
          nextOffset: null,
        });
      }
      if (url.pathname === "/api/task-center/watch-items") {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const inboxUi = renderWithQuery(
    <TaskCenter view="inbox" onNavigate={() => {}} />,
  );
  await waitFor(() =>
    expect(inboxUi.getByText("排查构建缓存失效")).toBeTruthy(),
  );
  expect(inboxUi.queryByRole("button", { name: /暂缓观察/ })).toBeNull();
  expect(inboxUi.queryByRole("alert")).toBeNull();

  cleanup();
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/task-center/watch-items") {
        return Response.json({ watchItems: [] });
      }
      throw new Error(`Unexpected fetch ${url.pathname}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const standaloneUi = renderWithQuery(<WatchItemsSection />);
  await waitFor(() =>
    expect(standaloneUi.getByText(/暂无暂缓观察项/)).toBeTruthy(),
  );
});

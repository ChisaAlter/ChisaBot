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

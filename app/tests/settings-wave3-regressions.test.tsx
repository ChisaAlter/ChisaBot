import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PromptWorkbench } from "@/components/settings/prompt-workbench";
import { ScenarioRoutingPanel } from "@/components/settings/scenario-routing-panel";
import { UsageAnalyticsCard } from "@/components/settings/usage-analytics-card";
import { ConfirmHost } from "@/components/ui/confirm";
import { authKeys } from "@/lib/auth/keys";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const clients: QueryClient[] = [];

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients.splice(0)) client.clear();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  await settleReactWork();
});
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

function createClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  return client;
}

test("UsageAnalyticsCard 支持自定义日期导出 CSV 且明细报错时显示 ErrorCard 重试", async () => {
  const requests: string[] = [];
  let detailCalls = 0;
  URL.createObjectURL = () => "blob:mock-csv";
  URL.revokeObjectURL = () => {};

  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/me") {
        return Response.json({
          user: {
            id: "u-admin",
            email: "admin@example.test",
            name: "Admin",
            role: "admin",
            onboarding: null,
          },
        });
      }
      if (url.startsWith("/api/usage/extended")) {
        return Response.json({
          analytics: {
            summary: {
              requests: 2,
              errors: 0,
              failureRate: 0,
              inputTokens: 1000,
              outputTokens: 500,
              reasoningTokens: 0,
              costUsd: 0.01,
              costCoverage: 1,
              latency: {
                avgMs: 180,
                samples: 2,
                p50Ms: 120,
                p95Ms: 240,
                maxMs: 240,
              },
            },
            byProvider: [],
            byAgent: [],
            byScenario: [],
            byModel: [],
            byKind: [],
          },
          window: {
            days: 30,
            sinceIso: "2026-11-01T00:00:00.000Z",
            eventCount: 2,
            truncated: false,
          },
        });
      }
      if (url.startsWith("/api/usage/export.csv")) {
        return new Response("id,model\n1,gpt-4o\n", { status: 200 });
      }
      if (url.startsWith("/api/usage/detail")) {
        detailCalls += 1;
        if (detailCalls === 1) {
          return Response.json({ error: "明细查询超时" }, { status: 503 });
        }
        return Response.json({ events: [], hasMore: false });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const client = createClient();
  client.setQueryData(authKeys.currentUser(), {
    id: "u-admin",
    email: "admin@example.test",
    name: "Admin",
    role: "admin",
    onboarding: null,
  });

  const view = render(
    <QueryClientProvider client={client}>
      <UsageAnalyticsCard />
    </QueryClientProvider>,
  );

  await view.findByTestId("usage-analytics-card");
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  fireEvent.click(view.getByRole("tab", { name: "自定义日期" }));
  await user.type(view.getByLabelText("起始日期"), "2026-11-01");
  await user.type(view.getByLabelText("截止日期"), "2026-11-15");

  await waitFor(() =>
    expect(
      requests.some((u) =>
        u.includes("/api/usage/extended?since=2026-11-01&until=2026-11-15"),
      ),
    ).toBe(true),
  );

  fireEvent.click(view.getByRole("button", { name: "导出 CSV" }));
  await waitFor(() =>
    expect(
      requests.some((u) =>
        u.includes("/api/usage/export.csv?since=2026-11-01&until=2026-11-15"),
      ),
    ).toBe(true),
  );

  fireEvent.click(view.getByTestId("usage-detail-open"));
  await view.findByText("请求明细读取失败");
  expect(view.queryByText("窗口内没有用量事件。") === null).toBe(true);

  fireEvent.click(view.getByRole("button", { name: "重试" }));
  await view.findByText("窗口内没有用量事件。");
});

test("ScenarioRoutingPanel 行点击打开弹窗且日志筛选正常渲染", async () => {
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url === "/api/admin/scenario-routing") {
        return Response.json({
          version: 1,
          scenarios: {},
          updatedAt: null,
        });
      }
      if (url.startsWith("/api/admin/scenario-routing/logs")) {
        return Response.json({ items: [], total: 0 });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const client = createClient();
  const view = render(
    <QueryClientProvider client={client}>
      <ScenarioRoutingPanel />
    </QueryClientProvider>,
  );

  const row = await view.findByTestId("scenario-row-chat");
  expect(row.tagName).toBe("BUTTON");
  expect(view.queryByTestId("scenario-editor-dialog") === null).toBe(true);

  fireEvent.click(row);
  await view.findByTestId("scenario-editor-dialog");
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.type(view.getByLabelText(/主模型 ID/), "deepseek-chat");
  fireEvent.click(view.getByRole("button", { name: "完成" }));
  await waitFor(() =>
    expect(view.queryByTestId("scenario-editor-dialog") === null).toBe(true),
  );
  expect(view.getByTestId("scenario-row-chat").textContent).toContain(
    "deepseek-chat",
  );
});

test("PromptWorkbench 存在未保存草稿时切换角色触发确认框，取消保留草稿、确认则切换", async () => {
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url === "/api/admin/prompts") {
        return Response.json({
          roles: [
            {
              role: "parent",
              label: "主助手",
              modified: false,
              revision: 1,
              updatedAt: null,
            },
            {
              role: "subagent",
              label: "子代理",
              modified: false,
              revision: 1,
              updatedAt: null,
            },
          ],
        });
      }
      if (url === "/api/admin/prompts/parent") {
        return Response.json({
          prompt: {
            role: "parent",
            label: "主助手",
            content: "parent-origin",
            original: "parent-origin",
            originalDigest: "abc123def456",
            modified: false,
            revision: 1,
            updatedAt: null,
            previous: null,
            revisions: [],
            assembly: null,
            toolset: null,
          },
        });
      }
      if (url === "/api/admin/prompts/subagent") {
        return Response.json({
          prompt: {
            role: "subagent",
            label: "子代理",
            content: "subagent-origin",
            original: "subagent-origin",
            originalDigest: "xyz789000111",
            modified: false,
            revision: 1,
            updatedAt: null,
            previous: null,
            revisions: [],
            assembly: null,
            toolset: null,
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const client = createClient();
  const view = render(
    <QueryClientProvider client={client}>
      <ConfirmHost />
      <PromptWorkbench />
    </QueryClientProvider>,
  );

  const textarea = (await view.findByLabelText(/编辑草稿/)) as HTMLTextAreaElement;
  const user = userEvent.setup({ document: view.baseElement.ownerDocument });
  await user.clear(textarea);
  await user.type(textarea, "unsaved prompt draft");

  fireEvent.click(view.getByTestId("prompt-role-subagent"));
  await view.findByText("放弃当前角色的未保存草稿？");

  fireEvent.click(view.getByRole("button", { name: "取消" }));
  await waitFor(() =>
    expect(view.queryByText("放弃当前角色的未保存草稿？") === null).toBe(true),
  );
  expect((view.getByLabelText(/编辑草稿/) as HTMLTextAreaElement).value).toBe(
    "unsaved prompt draft",
  );

  fireEvent.click(view.getByTestId("prompt-role-subagent"));
  await view.findByText("放弃当前角色的未保存草稿？");
  fireEvent.click(view.getByRole("button", { name: "放弃并切换" }));

  await waitFor(() =>
    expect(
      (view.getByLabelText(/编辑草稿/) as HTMLTextAreaElement).value,
    ).toBe("subagent-origin"),
  );
});

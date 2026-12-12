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
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import { confirmationPageQueryOptions } from "@/lib/confirmations";
import { taskCenterKeys } from "@/lib/task-center-api";
import type { ConfirmRequestView } from "../../shared/confirmations";

let PendingInbox: typeof import("@/components/approvals/inbox").PendingInbox;
let InlineApproval: typeof import("@/components/approvals/inline-approval").InlineApproval;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (typeof document === "undefined") {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [inboxMod, inlineMod] = await Promise.all([
    import("@/components/approvals/inbox"),
    import("@/components/approvals/inline-approval"),
  ]);
  PendingInbox = inboxMod.PendingInbox;
  InlineApproval = inlineMod.InlineApproval;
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

async function renderInRouter(node: ReactNode, client: QueryClient) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const approvalsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/approvals",
    component: () => <>{node}</>,
  });
  const settingsApprovalsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/approvals",
    component: () => <div>权限与审批</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([approvalsRoute, settingsApprovalsRoute]),
    history: createMemoryHistory({ initialEntries: ["/approvals"] }),
  });
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
    await router.load();
  });
  if (!view) throw new Error("render failed");
  return view;
}

function makeConfirm(
  overrides: Partial<ConfirmRequestView>,
): ConfirmRequestView {
  return {
    id: "cf-1",
    agentId: "bot-1",
    threadId: "th-1",
    toolCallId: null,
    category: "message",
    tool: "send_email",
    title: "发送邮件给产品团队",
    target: "product@example.com",
    details: [],
    status: "pending",
    decidedVia: null,
    createdAt: "2026-12-10T03:00:00.000Z",
    decidedAt: null,
    expiresAt: "2026-12-10T04:00:00.000Z",
    ...overrides,
  };
}

describe("InlineApproval session allow action", () => {
  test("bot mutations show the actual pending decision instead of a running-only tool line", async () => {
    const { BotFactoryTool } = await import("@/lib/conversations/bot-factory-tool");
    const { ToolRendererProvider, useRenderToolCall } = await import("@/lib/chat/renderers");
    const client = createClient();
    const names = ["create_bot", "update_bot", "delete_bot", "disable_bot"];
    client.setQueryData(approvalInboxOptions().queryKey, {
      enabled: true,
      requests: names.map((name) => ({
        id: `req-${name}`,
        status: "pending",
        createdAt: "2026-12-10T03:00:00.000Z",
        action: {
          botId: "bot-1", toolCallId: name, threadId: "th-1",
          toolRef: `bot/${name}`, scope: "小舟", effect: "write", args: {},
          target: { bot: "小舟", prompt: "只核对日程", model: "部署模型" },
        },
      })),
      questions: [], rules: [], teamRules: [],
    });
    function Calls() {
      const draw = useRenderToolCall();
      return names.map((name) => draw({
        toolCall: { type: "function", id: name, function: { name, arguments: "{}" } },
      }));
    }
    const view = await renderInRouter(
      <ConversationScopeProvider threadId="th-1" agentId="bot-1">
        <ToolRendererProvider>
          <BotFactoryTool />
          <Calls />
        </ToolRendererProvider>
      </ConversationScopeProvider>,
      client,
    );
    expect(await view.findAllByTestId("upstream-approval-card")).toHaveLength(4);
    expect(view.getAllByText("需要你确认 · 管理机器人")).toHaveLength(3);
    expect(view.getByText("需要你确认 · 删除")).toBeTruthy();
    expect(view.getAllByText("只核对日程")).toHaveLength(2);
    expect(view.getByText(/不可撤销；私有对话/)).toBeTruthy();
    expect(view.queryByTestId("bot-factory-card")).toBeNull();
  });

  test("shows 本次对话允许 for eligible requests and submits allow_session, hides for hand_off", async () => {
    const calls: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (new URL(url, "http://localhost").pathname === "/api/approvals") {
        return new Response(
          JSON.stringify({
            enabled: true,
            requests: [],
            rules: [],
            teamRules: [],
            questions: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ id: "req-1", status: "approved" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = createClient();
    client.setQueryData(approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        {
          id: "other-thread",
          status: "pending",
          createdAt: "2026-12-10T04:00:00.000Z",
          action: {
            botId: "bot-1",
            toolRef: "computer_write_file",
            effect: "write",
            scope: "/other",
            threadId: "th-2",
            toolCallId: "tc-eligible",
            args: {},
            target: "不属于本对话的文件",
          },
        },
        {
          id: "req-1",
          status: "pending",
          createdAt: "2026-12-10T03:00:00.000Z",
          action: {
            botId: "bot-1",
            toolRef: "computer_write_file",
            effect: "write",
            scope: "/workspace/app.yaml",
            threadId: "th-1",
            toolCallId: "tc-eligible",
            args: { path: "/workspace/app.yaml" },
            target: null,
            policy: {
              behaviour: "ask",
              source: "default",
              reason: "You asked to review changes before they happen.",
            },
          },
        },
        {
          id: "req-handoff",
          status: "pending",
          createdAt: "2026-12-10T03:00:00.000Z",
          action: {
            botId: "bot-1",
            toolRef: "browser_click",
            effect: "write",
            scope: "login.example.com",
            threadId: "th-1",
            toolCallId: "tc-handoff",
            args: {},
            target: null,
            policy: {
              behaviour: "hand_off",
              source: "safety",
              reason: "Changing a password is always done by the person.",
            },
          },
        },
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });

    const view = render(
      <QueryClientProvider client={client}>
        <ConversationScopeProvider threadId="th-1" agentId="bot-1">
          <InlineApproval fallback={null} toolCallId="tc-eligible" />
          <InlineApproval fallback={null} toolCallId="tc-handoff" />
        </ConversationScopeProvider>
      </QueryClientProvider>,
    );

    expect(view.queryByText("不属于本对话的文件")).toBeNull();
    const sessionButtons = view.getAllByTestId("confirm-allow-session");
    expect(sessionButtons.length).toBe(1);
    fireEvent.click(sessionButtons[0]);

    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.url.includes("/api/approvals/req-1/decision") &&
            (call.body as { decision?: string })?.decision === "allow_session",
        ),
      ).toBe(true);
    });
  });
});

describe("PendingInbox multi-select and bulk action bar", () => {
  test("excludes locked purchase rows and hand_off cards from select-all and sends batch requests", async () => {
    const calls: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url.includes("/api/confirmations/requests/bulk")) {
        const ids = (body as { ids: string[] }).ids;
        return new Response(
          JSON.stringify({
            results: ids.map((id) => ({ id, ok: true, status: "approved" })),
            succeeded: ids.length,
            failed: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/approvals/bulk-decision")) {
        const ids = (body as { ids: string[] }).ids;
        return new Response(
          JSON.stringify({
            results: ids.map((id) => ({ id, ok: true, status: "approved" })),
            succeeded: ids.length,
            failed: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/task-center/decisions")) {
        return new Response(
          JSON.stringify({
            outbox: [],
            total: 0,
            hasMore: false,
            nextOffset: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (new URL(url, "http://localhost").pathname === "/api/approvals") {
        return new Response(
          JSON.stringify({
            enabled: true,
            requests: [],
            rules: [],
            teamRules: [],
            questions: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ requests: [], outbox: [], nextCursor: null }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    const client = createClient();
    client.setQueryData(agentKeys.list(), [{ id: "bot-1", name: "ChisaBot" }]);
    client.setQueryData(
      confirmationPageQueryOptions({ view: "actionable" }).queryKey,
      {
        requests: [
          makeConfirm({
            id: "cf-1",
            category: "message",
            title: "发送邮件给产品团队",
          }),
          makeConfirm({
            id: "cf-2",
            category: "device",
            title: "修改配置文件 app.yaml",
          }),
          makeConfirm({
            id: "cf-pay",
            category: "purchase",
            title: "支付订单",
            target: "同一商户",
            details: [{ label: "金额", value: "¥199" }],
          }),
          makeConfirm({
            id: "cf-pay-2",
            category: "purchase",
            title: "支付订单",
            target: "同一商户",
            details: [{ label: "金额", value: "¥19.90" }],
          }),
        ],
        nextCursor: null,
      },
    );
    client.setQueryData(approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        {
          id: "ap-1",
          status: "pending",
          createdAt: "2026-12-10T03:00:00.000Z",
          action: {
            botId: "bot-1",
            toolRef: "computer_write_file",
            effect: "write",
            scope: "/workspace/chisabot/config/app.yaml",
            threadId: "th-1",
            args: { path: "/workspace/chisabot/config/app.yaml" },
            target: null,
            policy: {
              behaviour: "ask",
              source: "default",
              reason: "需要写入本地工作区文件",
            },
          },
        },
        {
          id: "ap-handoff",
          status: "pending",
          createdAt: "2026-12-10T03:01:00.000Z",
          action: {
            botId: "bot-1",
            toolRef: "browser_click",
            effect: "write",
            scope: "oauth.example.com",
            threadId: "th-1",
            args: {},
            target: null,
            policy: {
              behaviour: "hand_off",
              source: "safety",
              reason: "第三方服务授权登录需要你亲自完成",
            },
          },
        },
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });
    client.setQueryData(taskCenterKeys.decisions("pending"), {
      pages: [{ outbox: [], total: 0, hasMore: false, nextOffset: null }],
      pageParams: [0],
    });
    client.setQueryData(taskCenterKeys.decisions("resolved"), {
      pages: [{ outbox: [], total: 0, hasMore: false, nextOffset: null }],
      pageParams: [0],
    });

    const view = await renderInRouter(<PendingInbox />, client);

    // Locked payment checkbox is disabled and shows lock badge
    const payCheckbox = view.getByTestId("confirm-select-cf-pay");
    expect(view.getByText("¥199")).toBeTruthy();
    expect(view.getByText("¥19.90")).toBeTruthy();
    expect(view.getByTestId("confirm-select-cf-pay-2").hasAttribute("data-disabled")).toBe(true);
    expect(payCheckbox.hasAttribute("data-disabled")).toBe(true);
    expect(view.getByTestId("confirm-locked-badge-cf-pay").textContent).toContain(
      "付款购买一律先问你",
    );

    // Hand-off card has no selection checkbox and no session-allow button
    expect(view.queryByTestId("approval-select-ap-handoff")).toBeNull();
    expect(view.queryByTestId("approval-allow-session-ap-handoff")).toBeNull();
    expect(view.getByTestId("approval-allow-session-ap-1")).toBeTruthy();

    // Bulk action bar is hidden before any selection
    expect(view.queryByTestId("bulk-action-bar")).toBeNull();

    // Select all in both sections -> 2 eligible confirms + 1 eligible upstream approval = 3
    fireEvent.click(view.getByTestId("select-all-confirms"));
    fireEvent.click(view.getByTestId("select-all-approvals"));

    expect(view.getByTestId("bulk-action-bar")).toBeTruthy();
    expect(view.getByTestId("bulk-selected-count").textContent).toBe("已选 3 项");

    // Click "本次对话允许" in sticky bar
    fireEvent.click(view.getByTestId("bulk-session-btn"));

    await waitFor(() => {
      const confirmBulk = calls.find((c) =>
        c.url.includes("/api/confirmations/requests/bulk"),
      );
      const approvalBulk = calls.find((c) =>
        c.url.includes("/api/approvals/bulk-decision"),
      );
      expect(confirmBulk?.body).toEqual({
        ids: ["cf-1", "cf-2"],
        decision: "approve",
      });
      expect(approvalBulk?.body).toEqual({
        ids: ["ap-1"],
        decision: "allow_session",
      });
    });
  });
});

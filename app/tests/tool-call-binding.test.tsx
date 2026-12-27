/**
 * 重复 tool_call id 的卡片状态绑定行为测试（DS-Bot #4806/#4787 同族）。
 *
 * 某些模型每次调用都发同一个 `call_0`；等待用户输入的表单（审批 / 确认 / handoff）若只按原始
 * call id 绑定，会出现两张表合并、串台、错位，或后来那张从聊天消失。契约：
 *  1. 同 id 不同工具的两个调用各自只显示自己的审批/确认卡，不在另一行重复出现；
 *  2. 分别点「允许」和「拒绝」只提交到各自请求 id，参数/结果互不串台，绝不因 id 相同自动放行；
 *  3. 已决定/已完成的同 id 调用不抢走仍在等待的那张卡（卡片不消失、不错位）；
 *  4. 纯配对工具名/参数/序号、结果配对、handoff 与结果修复按出现次序。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import type { ConfirmRequestView } from "../../shared/confirmations";

type Modules = {
  ToolCallBindingsProvider: typeof import("../src/lib/chat/tool-call-binding").ToolCallBindingsProvider;
  buildToolCallBindings: typeof import("../src/lib/chat/tool-call-binding").buildToolCallBindings;
  assignToolCallRequests: typeof import("../src/lib/chat/tool-call-binding").assignToolCallRequests;
  InlineApproval: typeof import("../src/components/approvals/inline-approval").InlineApproval;
  PendingApprovals: typeof import("../src/components/approvals/inline-approval").PendingApprovals;
  ToolCallConfirmCards: typeof import("../src/components/chat/confirm-card").ToolCallConfirmCards;
  ConversationScopeProvider: typeof import("../src/lib/chat/conversation-scope").ConversationScopeProvider;
  approvalInboxOptions: typeof import("../src/lib/approvals").approvalInboxOptions;
  confirmKeys: typeof import("../src/lib/confirmations").confirmKeys;
  replyAfterToolCall: typeof import("../src/lib/conversations/conversation").replyAfterToolCall;
  openToolCallPending: typeof import("../src/components/channels/channel-chat/chat-helpers").openToolCallPending;
  repairUnansweredToolCalls: typeof import("../src/lib/conversations/repair-history").repairUnansweredToolCalls;
  findPendingTool: typeof import("../src/lib/conversations/handoff-resume").findPendingTool;
  activityOf: typeof import("../src/lib/agents/bot-activity").activityOf;
  ToolRendererProvider: typeof import("../src/lib/chat/renderers").ToolRendererProvider;
  useRenderToolCall: typeof import("../src/lib/chat/renderers").useRenderToolCall;
  ComputerTools: typeof import("../src/lib/conversations/computer-tools").ComputerTools;
};

let m: Modules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [
    binding,
    inline,
    confirm,
    scope,
    approvals,
    confirmations,
    conversation,
    chatHelpers,
    repair,
    handoff,
    activity,
    renderers,
    computerTools,
  ] = await Promise.all([
    import("../src/lib/chat/tool-call-binding"),
    import("../src/components/approvals/inline-approval"),
    import("../src/components/chat/confirm-card"),
    import("../src/lib/chat/conversation-scope"),
    import("../src/lib/approvals"),
    import("../src/lib/confirmations"),
    import("../src/lib/conversations/conversation"),
    import("../src/components/channels/channel-chat/chat-helpers"),
    import("../src/lib/conversations/repair-history"),
    import("../src/lib/conversations/handoff-resume"),
    import("../src/lib/agents/bot-activity"),
    import("../src/lib/chat/renderers"),
    import("../src/lib/conversations/computer-tools"),
  ]);
  m = {
    ToolCallBindingsProvider: binding.ToolCallBindingsProvider,
    buildToolCallBindings: binding.buildToolCallBindings,
    assignToolCallRequests: binding.assignToolCallRequests,
    InlineApproval: inline.InlineApproval,
    PendingApprovals: inline.PendingApprovals,
    ToolCallConfirmCards: confirm.ToolCallConfirmCards,
    ConversationScopeProvider: scope.ConversationScopeProvider,
    approvalInboxOptions: approvals.approvalInboxOptions,
    confirmKeys: confirmations.confirmKeys,
    replyAfterToolCall: conversation.replyAfterToolCall,
    openToolCallPending: chatHelpers.openToolCallPending,
    repairUnansweredToolCalls: repair.repairUnansweredToolCalls,
    findPendingTool: handoff.findPendingTool,
    activityOf: activity.activityOf,
    ToolRendererProvider: renderers.ToolRendererProvider,
    useRenderToolCall: renderers.useRenderToolCall,
    ComputerTools: computerTools.ComputerTools,
  };
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  globalThis.fetch = realFetch;
  while (activeClients.length > 0) activeClients.pop()?.clear();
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

function toolItem(
  id: string,
  callId: string,
  name: string,
  args: string,
  result?: string,
) {
  return {
    kind: "tool" as const,
    id,
    toolCall: {
      id: callId,
      type: "function" as const,
      function: { name, arguments: args },
    },
    ...(result !== undefined ? { result } : {}),
  };
}

function approvalRequest(input: {
  id: string;
  toolCallId: string;
  toolRef: string;
  args: Record<string, unknown>;
  target: string;
  createdAt: string;
  status?: string;
}) {
  return {
    id: input.id,
    status: input.status ?? "pending",
    createdAt: input.createdAt,
    action: {
      botId: "bot-1",
      threadId: "th-1",
      toolCallId: input.toolCallId,
      toolRef: input.toolRef,
      effect: "write",
      scope: input.target,
      args: input.args,
      target: { summary: input.target },
      policy: {
        behaviour: "ask" as const,
        source: "default",
        reason: "需要你的确认",
      },
    },
  };
}

function makeConfirm(
  overrides: Partial<ConfirmRequestView>,
): ConfirmRequestView {
  return {
    id: "cf-1",
    agentId: "bot-1",
    threadId: "th-1",
    toolCallId: null,
    category: "device",
    tool: "computer_write_file",
    title: "修改文件",
    target: "目标",
    details: [],
    status: "pending",
    decidedVia: null,
    createdAt: "2026-12-10T03:00:00.000Z",
    decidedAt: null,
    expiresAt: "2026-12-10T04:00:00.000Z",
    ...overrides,
  };
}

describe("tool call binding pairing (pure)", () => {
  test("同 id 不同工具按工具名配对，不因 createdAt 顺序串台", () => {
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", '{"path":"/a"}'),
      toolItem(
        "call_0#2",
        "call_0",
        "computer_run_command",
        '{"command":"echo"}',
      ),
    ]);
    const assigned = m.assignToolCallRequests(bindings.all, [
      {
        id: "req-run",
        toolCallId: "call_0",
        toolName: "computer_run_command",
        status: "pending",
        createdAt: "2026-12-10T03:00:00.000Z",
      },
      {
        id: "req-write",
        toolCallId: "call_0",
        toolName: "computer_write_file",
        status: "pending",
        createdAt: "2026-12-10T03:01:00.000Z",
      },
    ]);
    expect(assigned.byRequestId.get("req-run")).toBe("call_0#2");
    expect(assigned.byRequestId.get("req-write")).toBe("call_0");
    expect(assigned.byCallKey.get("call_0")).toHaveLength(1);
    expect(assigned.byCallKey.get("call_0#2")).toHaveLength(1);
  });

  test("同 id 同工具用参数消歧；参数也相同按出现次序一对一", () => {
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", '{"path":"/a"}'),
      toolItem("call_0#2", "call_0", "computer_write_file", '{"path":"/b"}'),
    ]);
    const byArgs = m.assignToolCallRequests(bindings.all, [
      {
        id: "req-b",
        toolCallId: "call_0",
        toolName: "computer_write_file",
        args: { path: "/b" },
        status: "pending",
        createdAt: "2026-12-10T03:00:00.000Z",
      },
      {
        id: "req-a",
        toolCallId: "call_0",
        toolName: "computer_write_file",
        args: { path: "/a" },
        status: "pending",
        createdAt: "2026-12-10T03:01:00.000Z",
      },
    ]);
    expect(byArgs.byRequestId.get("req-a")).toBe("call_0");
    expect(byArgs.byRequestId.get("req-b")).toBe("call_0#2");

    const identical = m.assignToolCallRequests(bindings.all, [
      {
        id: "req-1",
        toolCallId: "call_0",
        toolName: "computer_write_file",
        args: { path: "/same" },
        status: "pending",
        createdAt: "2026-12-10T03:00:00.000Z",
      },
      {
        id: "req-2",
        toolCallId: "call_0",
        toolName: "computer_write_file",
        args: { path: "/same" },
        status: "pending",
        createdAt: "2026-12-10T03:01:00.000Z",
      },
    ]);
    expect(identical.byRequestId.get("req-1")).toBe("call_0");
    expect(identical.byRequestId.get("req-2")).toBe("call_0#2");
  });

  test("只有第二个同 id 调用有请求时只挂在第二行（不退回纯 id 误挂第一行）", () => {
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "web_search", '{"query":"甲"}'),
      toolItem(
        "call_0#2",
        "call_0",
        "computer_run_command",
        '{"command":"ls"}',
      ),
    ]);
    const assigned = m.assignToolCallRequests(bindings.all, [
      {
        id: "req-run",
        toolCallId: "call_0",
        toolName: "computer_run_command",
        status: "pending",
        createdAt: "2026-12-10T03:00:00.000Z",
      },
    ]);
    expect(assigned.byCallKey.get("call_0")).toBeUndefined();
    expect(assigned.byCallKey.get("call_0#2")?.map((r) => r.id)).toEqual([
      "req-run",
    ]);
  });

  test("等待中的请求优先未完成那一行；已决定的优先已完成那一行", () => {
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", "{}", "已有结果"),
      toolItem("call_0#2", "call_0", "computer_write_file", "{}"),
    ]);
    const pending = m.assignToolCallRequests(bindings.all, [
      {
        id: "req-pending",
        toolCallId: "call_0",
        toolName: "computer_write_file",
        status: "pending",
        createdAt: "2026-12-10T03:00:00.000Z",
      },
    ]);
    expect(pending.byRequestId.get("req-pending")).toBe("call_0#2");
    const settled = m.assignToolCallRequests(bindings.all, [
      {
        id: "req-done",
        toolCallId: "call_0",
        toolName: "computer_write_file",
        status: "approved",
        createdAt: "2026-12-10T03:00:00.000Z",
      },
    ]);
    expect(settled.byRequestId.get("req-done")).toBe("call_0");
  });

  test("工具名规范化：bot/ 前缀与 mcp__server__tool 都能匹配模型函数名", () => {
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "create_bot", "{}"),
      toolItem("call_0#2", "call_0", "mcp__mail__send_email", "{}"),
    ]);
    const assigned = m.assignToolCallRequests(bindings.all, [
      {
        id: "req-bot",
        toolCallId: "call_0",
        toolName: "bot/create_bot",
        status: "pending",
        createdAt: "2026-12-10T03:00:00.000Z",
      },
      {
        id: "req-mail",
        toolCallId: "call_0",
        toolName: "mail/send_email",
        status: "pending",
        createdAt: "2026-12-10T03:01:00.000Z",
      },
    ]);
    expect(assigned.byRequestId.get("req-bot")).toBe("call_0");
    expect(assigned.byRequestId.get("req-mail")).toBe("call_0#2");
  });

  test("buildToolCallBindings 展开 browser 分组并保留唯一行键和序号", () => {
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_navigate", '{"url":"https://a"}'),
      {
        kind: "browser",
        id: "call_0#2",
        steps: [
          toolItem("call_0#2", "call_0", "computer_click", '{"ref":"e1"}'),
          toolItem("call_0#3", "call_0", "computer_click", '{"ref":"e2"}'),
        ],
      },
    ]);
    expect(bindings.all.map((c) => c.key)).toEqual([
      "call_0",
      "call_0#2",
      "call_0#3",
    ]);
    expect(bindings.all.map((c) => c.ordinal)).toEqual([0, 1, 2]);
  });
});

describe("重复 call_0 的审批/确认卡片不合并、不串台", () => {
  test("同 id 不同工具两个审批：分别允许/拒绝只提交各自请求 id", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const seededRequests = [
      approvalRequest({
        id: "ap-write",
        toolCallId: "call_0",
        toolRef: "computer_write_file",
        args: { path: "/a" },
        target: "目标甲文件",
        createdAt: "2026-12-10T03:00:00.000Z",
      }),
      approvalRequest({
        id: "ap-run",
        toolCallId: "call_0",
        toolRef: "computer_run_command",
        args: { command: "echo 乙" },
        target: "目标乙命令",
        createdAt: "2026-12-10T03:01:00.000Z",
      }),
    ];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (!init?.method || init.method === "GET") {
        return new Response(
          JSON.stringify({
            enabled: true,
            requests: seededRequests,
            rules: [],
            teamRules: [],
            questions: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ id: "ok", status: "approved" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = createClient();
    client.setQueryData(m.approvalInboxOptions().queryKey, {
      enabled: true,
      requests: seededRequests,
      rules: [],
      teamRules: [],
      questions: [],
    });
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", '{"path":"/a"}'),
      toolItem(
        "call_0#2",
        "call_0",
        "computer_run_command",
        '{"command":"echo 乙"}',
      ),
    ]);

    const view = render(
      <QueryClientProvider client={client}>
        <m.ConversationScopeProvider agentId="bot-1" threadId="th-1">
          <m.ToolCallBindingsProvider value={bindings}>
            <div data-testid="row-write">
              <m.InlineApproval
                callKey="call_0"
                fallback={null}
                toolCallId="call_0"
              />
            </div>
            <div data-testid="row-run">
              <m.InlineApproval
                callKey="call_0#2"
                fallback={null}
                toolCallId="call_0"
              />
            </div>
          </m.ToolCallBindingsProvider>
        </m.ConversationScopeProvider>
      </QueryClientProvider>,
    );

    const writeRow = view.getByTestId("row-write");
    const runRow = view.getByTestId("row-run");
    const writeCard = await within(writeRow).findByTestId(
      "upstream-approval-card",
    );
    const runCard = await within(runRow).findByTestId("upstream-approval-card");
    expect(
      within(writeRow).getAllByTestId("upstream-approval-card"),
    ).toHaveLength(1);
    expect(
      within(runRow).getAllByTestId("upstream-approval-card"),
    ).toHaveLength(1);
    expect(writeCard.textContent).toContain("目标甲文件");
    expect(writeCard.textContent).not.toContain("目标乙命令");
    expect(runCard.textContent).toContain("目标乙命令");
    expect(runCard.textContent).not.toContain("目标甲文件");

    await act(async () => {
      fireEvent.click(within(writeCard).getByTestId("confirm-approve"));
      fireEvent.click(within(runCard).getByTestId("confirm-deny"));
    });
    await waitForCalls(
      () =>
        calls.filter((call) => call.url.includes("/api/approvals/")).length >=
        2,
    );
    const decisions = calls.filter((call) =>
      call.url.includes("/api/approvals/"),
    );
    const writeDecision = decisions.find((call) =>
      call.url.includes("/api/approvals/ap-write/decision"),
    );
    const runDecision = decisions.find((call) =>
      call.url.includes("/api/approvals/ap-run/decision"),
    );
    expect(writeDecision?.body).toEqual({ decision: "allow_once" });
    expect(runDecision?.body).toEqual({ decision: "deny" });
    // 绝不因为 id 相同而给另一个请求自动提交决定
    expect(
      decisions.filter((call) => call.url.includes("/api/approvals/ap-write/")),
    ).toHaveLength(1);
    expect(
      decisions.filter((call) => call.url.includes("/api/approvals/ap-run/")),
    ).toHaveLength(1);
    expect(calls.some((call) => call.url.includes("/bulk"))).toBe(false);
    await act(async () => {});
  });

  test("只剩第二张审批请求时只挂在第二行，第一行不出现也不抢卡", async () => {
    const client = createClient();
    client.setQueryData(m.approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        approvalRequest({
          id: "ap-run",
          toolCallId: "call_0",
          toolRef: "computer_run_command",
          args: { command: "echo 乙" },
          target: "目标乙命令",
          createdAt: "2026-12-10T03:01:00.000Z",
        }),
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", '{"path":"/a"}'),
      toolItem(
        "call_0#2",
        "call_0",
        "computer_run_command",
        '{"command":"echo 乙"}',
      ),
    ]);
    const view = render(
      <QueryClientProvider client={client}>
        <m.ConversationScopeProvider agentId="bot-1" threadId="th-1">
          <m.ToolCallBindingsProvider value={bindings}>
            <div data-testid="row-write">
              <m.InlineApproval
                callKey="call_0"
                fallback={<span>第一行</span>}
                toolCallId="call_0"
              />
            </div>
            <div data-testid="row-run">
              <m.InlineApproval
                callKey="call_0#2"
                fallback={<span>第二行</span>}
                toolCallId="call_0"
              />
            </div>
          </m.ToolCallBindingsProvider>
        </m.ConversationScopeProvider>
      </QueryClientProvider>,
    );
    expect(
      await within(view.getByTestId("row-run")).findByTestId(
        "upstream-approval-card",
      ),
    ).toBeTruthy();
    expect(
      within(view.getByTestId("row-write")).queryByTestId(
        "upstream-approval-card",
      ),
    ).toBeNull();
    expect(
      within(view.getByTestId("row-write")).getByText("第一行"),
    ).toBeTruthy();
  });

  test("同工具同 id：前一次已有结果、后一次还在等时，卡片留在等待的那一行", async () => {
    const client = createClient();
    client.setQueryData(m.approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        approvalRequest({
          id: "ap-2",
          toolCallId: "call_0",
          toolRef: "computer_write_file",
          args: {},
          target: "第二次写入",
          createdAt: "2026-12-10T03:01:00.000Z",
        }),
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", "{}", "已经完成"),
      toolItem("call_0#2", "call_0", "computer_write_file", "{}"),
    ]);
    const view = render(
      <QueryClientProvider client={client}>
        <m.ConversationScopeProvider agentId="bot-1" threadId="th-1">
          <m.ToolCallBindingsProvider value={bindings}>
            <div data-testid="row-first">
              <m.InlineApproval
                callKey="call_0"
                fallback={<span>第一行</span>}
                toolCallId="call_0"
              />
            </div>
            <div data-testid="row-second">
              <m.InlineApproval
                callKey="call_0#2"
                fallback={<span>第二行</span>}
                toolCallId="call_0"
              />
            </div>
          </m.ToolCallBindingsProvider>
        </m.ConversationScopeProvider>
      </QueryClientProvider>,
    );
    expect(
      await within(view.getByTestId("row-second")).findByTestId(
        "upstream-approval-card",
      ),
    ).toBeTruthy();
    expect(
      within(view.getByTestId("row-first")).queryByTestId(
        "upstream-approval-card",
      ),
    ).toBeNull();
  });

  test("PendingApprovals 同 id 两个不同工具步骤各画一张，key/卡片不重复", async () => {
    const client = createClient();
    client.setQueryData(m.approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        approvalRequest({
          id: "ap-click",
          toolCallId: "call_0",
          toolRef: "computer_click",
          args: { ref: "e1" },
          target: "点击甲按钮",
          createdAt: "2026-12-10T03:00:00.000Z",
        }),
        approvalRequest({
          id: "ap-type",
          toolCallId: "call_0",
          toolRef: "computer_type",
          args: { ref: "e2", text: "hi" },
          target: "填写乙输入框",
          createdAt: "2026-12-10T03:01:00.000Z",
        }),
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_click", '{"ref":"e1"}'),
      toolItem("call_0#2", "call_0", "computer_type", '{"ref":"e2"}'),
    ]);
    const view = render(
      <QueryClientProvider client={client}>
        <m.ConversationScopeProvider agentId="bot-1" threadId="th-1">
          <m.ToolCallBindingsProvider value={bindings}>
            <m.PendingApprovals
              toolCalls={[
                { callKey: "call_0", toolCallId: "call_0" },
                { callKey: "call_0#2", toolCallId: "call_0" },
              ]}
            />
          </m.ToolCallBindingsProvider>
        </m.ConversationScopeProvider>
      </QueryClientProvider>,
    );
    const cards = await view.findAllByTestId("upstream-approval-card");
    expect(cards).toHaveLength(2);
    expect(cards.map((card) => card.textContent).join("\n")).toContain(
      "点击甲按钮",
    );
    expect(cards.map((card) => card.textContent).join("\n")).toContain(
      "填写乙输入框",
    );
  });

  test("经 useRenderToolCall 按行身份渲染同 id 不同工具：各自拿到 raw id + callKey，卡片各归各行", async () => {
    const client = createClient();
    client.setQueryData(m.approvalInboxOptions().queryKey, {
      enabled: true,
      requests: [
        approvalRequest({
          id: "ap-write-real",
          toolCallId: "call_0",
          toolRef: "computer_write_file",
          args: { path: "/a" },
          target: "真实甲文件",
          createdAt: "2026-12-10T03:00:00.000Z",
        }),
        approvalRequest({
          id: "ap-run-real",
          toolCallId: "call_0",
          toolRef: "computer_run_command",
          args: { command: "echo 乙" },
          target: "真实乙命令",
          createdAt: "2026-12-10T03:01:00.000Z",
        }),
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", '{"path":"/a"}'),
      toolItem(
        "call_0#2",
        "call_0",
        "computer_run_command",
        '{"command":"echo 乙"}',
      ),
    ]);
    function TwoCalls() {
      const draw = m.useRenderToolCall();
      return (
        <>
          <div data-testid="draw-write">
            {draw({
              toolCall: {
                type: "function",
                id: "call_0",
                function: {
                  name: "computer_write_file",
                  arguments: '{"path":"/a"}',
                },
              },
            })}
          </div>
          <div data-testid="draw-run">
            {draw({
              toolCall: {
                type: "function",
                id: "call_0#2",
                function: {
                  name: "computer_run_command",
                  arguments: '{"command":"echo 乙"}',
                },
              },
            })}
          </div>
        </>
      );
    }
    const view = render(
      <QueryClientProvider client={client}>
        <m.ConversationScopeProvider agentId="bot-1" threadId="th-1">
          <m.ToolCallBindingsProvider value={bindings}>
            <m.ToolRendererProvider>
              <m.ComputerTools />
              <TwoCalls />
            </m.ToolRendererProvider>
          </m.ToolCallBindingsProvider>
        </m.ConversationScopeProvider>
      </QueryClientProvider>,
    );
    const writeCard = await within(view.getByTestId("draw-write")).findByTestId(
      "upstream-approval-card",
    );
    const runCard = await within(view.getByTestId("draw-run")).findByTestId(
      "upstream-approval-card",
    );
    expect(writeCard.textContent).toContain("真实甲文件");
    expect(writeCard.textContent).not.toContain("真实乙命令");
    expect(runCard.textContent).toContain("真实乙命令");
    expect(runCard.textContent).not.toContain("真实甲文件");
  });

  test("同 id 不同工具的确认卡各归各行，分别确认/取消只提交各自请求", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const seededConfirmations = [
      makeConfirm({
        id: "cf-write",
        toolCallId: "call_0",
        tool: "computer_write_file",
        title: "写入甲文件",
        target: "甲文件",
        createdAt: "2026-12-10T03:00:00.000Z",
      }),
      makeConfirm({
        id: "cf-run",
        toolCallId: "call_0",
        tool: "computer_run_command",
        title: "运行乙命令",
        target: "乙命令",
        createdAt: "2026-12-10T03:01:00.000Z",
      }),
    ];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      calls.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.includes("/api/confirmations/requests") && !init?.method) {
        return new Response(
          JSON.stringify({
            requests: seededConfirmations,
            nextCursor: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(makeConfirm({ id: "ok" })), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = createClient();
    client.setQueryData(m.confirmKeys.thread("th-1"), seededConfirmations);
    const bindings = m.buildToolCallBindings([
      toolItem("call_0", "call_0", "computer_write_file", '{"path":"/甲"}'),
      toolItem(
        "call_0#2",
        "call_0",
        "computer_run_command",
        '{"command":"乙"}',
      ),
    ]);
    const view = render(
      <QueryClientProvider client={client}>
        <m.ConversationScopeProvider agentId="bot-1" threadId="th-1">
          <m.ToolCallBindingsProvider value={bindings}>
            <div data-testid="row-write">
              <m.ToolCallConfirmCards
                answered={false}
                callKey="call_0"
                recent
                toolCallId="call_0"
                toolName="computer_write_file"
              />
            </div>
            <div data-testid="row-run">
              <m.ToolCallConfirmCards
                answered={false}
                callKey="call_0#2"
                recent
                toolCallId="call_0"
                toolName="computer_run_command"
              />
            </div>
          </m.ToolCallBindingsProvider>
        </m.ConversationScopeProvider>
      </QueryClientProvider>,
    );
    const writeRow = view.getByTestId("row-write");
    const runRow = view.getByTestId("row-run");
    const writeCard = await within(writeRow).findByTestId("confirm-card");
    const runCard = await within(runRow).findByTestId("confirm-card");
    expect(within(writeRow).getAllByTestId("confirm-card")).toHaveLength(1);
    expect(within(runRow).getAllByTestId("confirm-card")).toHaveLength(1);
    expect(writeCard.textContent).toContain("写入甲文件");
    expect(writeCard.textContent).not.toContain("运行乙命令");
    expect(runCard.textContent).toContain("运行乙命令");
    expect(runCard.textContent).not.toContain("写入甲文件");

    await act(async () => {
      fireEvent.click(within(writeCard).getByTestId("confirm-approve"));
      fireEvent.click(within(runCard).getByTestId("confirm-deny"));
    });
    await waitForCalls(
      () =>
        calls.filter((call) =>
          call.url.includes("/api/confirmations/requests/"),
        ).length >= 2,
    );
    const confirmDecisions = calls.filter((call) =>
      call.url.includes("/api/confirmations/requests/"),
    );
    expect(
      confirmDecisions.find((call) =>
        call.url.includes("/api/confirmations/requests/cf-write"),
      )?.body,
    ).toEqual({ decision: "approve" });
    expect(
      confirmDecisions.find((call) =>
        call.url.includes("/api/confirmations/requests/cf-run"),
      )?.body,
    ).toEqual({ decision: "deny" });
    await act(async () => {});
  });
});

async function waitForCalls(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for fetch calls");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function assistantCalls(
  id: string,
  calls: { id: string; name: string; args?: string }[],
): Message {
  return {
    id,
    role: "assistant",
    content: "",
    toolCalls: calls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.args ?? "{}" },
    })),
  } as Message;
}

function toolResult(id: string, toolCallId: string, content: string): Message {
  return { id, role: "tool", toolCallId, content } as unknown as Message;
}

describe("重复 call_id 的结果配对与派生 UI 状态", () => {
  test("replyAfterToolCall 按调用序号各认自己后面那句用户回复", () => {
    const messages = [
      assistantCalls("a1", [{ id: "call_0", name: "render_ui" }]),
      toolResult("r1", "call_0", "第一张卡"),
      { id: "u1", role: "user", content: "我选了甲" },
      assistantCalls("a2", [{ id: "call_0", name: "render_ui" }]),
      toolResult("r2", "call_0", "第二张卡"),
      { id: "u2", role: "user", content: "我选了乙" },
    ] as unknown as Message[];
    expect(m.replyAfterToolCall(messages, "call_0", 0)).toBe("我选了甲");
    expect(m.replyAfterToolCall(messages, "call_0", 1)).toBe("我选了乙");
  });

  test("openToolCallPending 同 id 两个调用只回了一个结果仍算有在飞调用", () => {
    const oneDone = [
      assistantCalls("a1", [
        { id: "call_0", name: "web_search" },
        { id: "call_0", name: "web_search" },
      ]),
      toolResult("r1", "call_0", "结果一"),
    ] as unknown as Message[];
    expect(m.openToolCallPending(oneDone)).toBe(true);
    const bothDone = [
      ...oneDone,
      toolResult("r2", "call_0", "结果二"),
    ] as unknown as Message[];
    expect(m.openToolCallPending(bothDone)).toBe(false);
  });

  test("activityOf 同 id 一次完成一次未完成时仍报 working", () => {
    const messages = [
      { id: "u1", role: "user", content: "跑两个" },
      assistantCalls("a1", [
        { id: "call_0", name: "computer_run_command" },
        { id: "call_0", name: "computer_run_command" },
      ]),
      toolResult("r1", "call_0", "done"),
    ] as unknown as Message[];
    expect(m.activityOf(messages, true)).toBe("working");
  });

  test("repairUnansweredToolCalls 保留同 id 两个调用各自的结果，不丢第二个", () => {
    const messages = [
      assistantCalls("a1", [
        {
          id: "call_0",
          name: "computer_navigate",
          args: '{"url":"https://a"}',
        },
        {
          id: "call_0",
          name: "computer_navigate",
          args: '{"url":"https://b"}',
        },
      ]),
      toolResult("r1", "call_0", "页面甲"),
      toolResult("r2", "call_0", "页面乙"),
    ] as unknown as Message[];
    const repaired = m.repairUnansweredToolCalls(messages, () => "new");
    expect(repaired).toBe(messages);
    expect(repaired.filter((message) => message.role === "tool")).toHaveLength(
      2,
    );
  });

  test("repairUnansweredToolCalls 同 id 只回一个结果时给另一次调用补占位结果", () => {
    const messages = [
      assistantCalls("a1", [
        { id: "call_0", name: "computer_navigate" },
        { id: "call_0", name: "computer_navigate" },
      ]),
      toolResult("r1", "call_0", "页面甲"),
    ] as unknown as Message[];
    const repaired = m.repairUnansweredToolCalls(messages, () => "placeholder");
    const tools = repaired.filter((message) => message.role === "tool");
    expect(tools).toHaveLength(2);
    expect((tools[1] as { toolCallId?: string }).toolCallId).toBe("call_0");
  });

  test("findPendingTool 第一个同 id 调用已回答、第二个未答时仍找得到待恢复的调用", () => {
    const messages = [
      assistantCalls("a1", [{ id: "call_0", name: "computer_navigate" }]),
      toolResult("r1", "call_0", JSON.stringify({ ok: true })),
      assistantCalls("a2", [{ id: "call_0", name: "computer_navigate" }]),
    ] as unknown as Message[];
    const pending = m.findPendingTool([...messages], {
      requestId: "req-1",
      toolCallId: "call_0",
    });
    expect(pending?.function.name).toBe("computer_navigate");
    expect(pending?.id).toBe("call_0");
  });
});

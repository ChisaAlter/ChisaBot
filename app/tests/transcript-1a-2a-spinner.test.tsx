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
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  toVisibleChatItems,
  visibleReasoningText,
} from "@/components/channels/chat-messages";
import {
  ChatTranscript,
  compactTurns,
  unansweredTurn,
} from "@/components/channels/chat-transcript";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import { PausedCapsule, StatusCapsule } from "@/components/chat/status-capsule";
import { WorkRow } from "@/components/chat/work-card";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import {
  clearLiveMessageText,
  setLiveMessageText,
} from "@/lib/chat/session-client";
import { setToolActivityVisible } from "@/lib/chat/tool-activity";
import { confirmKeys } from "@/lib/confirmations";
import type { ConfirmRequestView } from "../../shared/confirmations";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3000/" });
  }
});

afterEach(() => {
  cleanup();
  setToolActivityVisible(false);
  clearLiveMessageText("th-live");
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

function wrapTranscript(
  node: ReactNode,
  options?: { threadId?: string; client?: QueryClient },
) {
  const client =
    options?.client ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const scoped = options?.threadId ? (
    <ConversationScopeProvider agentId="bot-1" threadId={options.threadId}>
      {node}
    </ConversationScopeProvider>
  ) : (
    node
  );
  return <QueryClientProvider client={client}>{scoped}</QueryClientProvider>;
}

describe("1A：助手全列宽统一文档流与单回合唯一操作栏", () => {
  test("多段落、列表、表格、代码块统一渲染为一个全列宽 chat-doc-flow 文档块，不再出现 chat-bubble-fit", () => {
    const md = [
      "先给结论：这套架构可以落地。",
      "",
      "- 第一项",
      "- 第二项",
      "- 第三项",
      "",
      "| 列 A | 列 B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");
    const view = render(<BotBubbles text={md} />);
    const bubbles = view.container.querySelectorAll('[data-slot="bubble"]');
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]?.className).toContain("chat-doc-flow");
    expect(bubbles[0]?.className).toContain("w-full");
    expect(bubbles[0]?.className).not.toContain("chat-bubble-fit");
    expect(
      bubbles[0]
        ?.querySelector('[data-slot="bubble-content"]')
        ?.getAttribute("data-surface"),
    ).toBe("bubble");
  });

  test("同一助手回合内多段正文仅在最后一段渲染唯一操作栏", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "帮我检查并总结" },
      { id: "a1", role: "assistant", content: "先看第一部分。" },
      { id: "a2", role: "assistant", content: "最后是总结结论。" },
    ];
    const view = render(
      wrapTranscript(
        <ChatTranscript messages={messages} scrollKey="t-1a-actions" />,
      ),
    );
    const assistantActionBars = view.container.querySelectorAll(
      '.chat-msg-actions:not([data-align="end"])',
    );
    expect(assistantActionBars).toHaveLength(1);
  });
});

describe("2A：单回合唯一思考与执行过程槽位（Live 与 History 同构）", () => {
  test("visibleReasoningText 安全剥离 <signature> 与流式半截 <sig 前缀，空/纯加密不挂载", () => {
    expect(
      visibleReasoningText("先核对配置<signature>abc</signature>再改"),
    ).toBe("先核对配置再改");
    expect(visibleReasoningText("先核对配置<signature>half-open")).toBe(
      "先核对配置",
    );
    expect(visibleReasoningText("先核对配置<sig")).toBe("先核对配置");
    expect(visibleReasoningText("<sig")).toBe("");
    expect(visibleReasoningText("<signature>only-encrypted</signature>")).toBe(
      "",
    );
    expect(
      toVisibleChatItems([
        { id: "r-empty", role: "reasoning", content: "<sig" },
        { id: "r-ok", role: "reasoning", content: "定位根因中" },
      ]),
    ).toEqual([{ kind: "reasoning", id: "r-ok", text: "定位根因中" }]);
  });

  test("同 Turn 多步 reasoning + 工具调用聚合成唯一可折叠槽位，结束后平滑转为摘要行且不撤回消失", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "分析仓库性能" },
      { id: "r1", role: "reasoning", content: "第一步先看配置" },
      {
        id: "a-tool",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc1",
            type: "function",
            function: {
              name: "device_read_file",
              arguments: '{"path":"a.ts"}',
            },
          },
          {
            id: "tc2",
            type: "function",
            function: {
              name: "device_read_file",
              arguments: '{"path":"b.ts"}',
            },
          },
        ],
      },
      { id: "tr1", role: "tool", toolCallId: "tc1", content: '{"ok":true}' },
      { id: "tr2", role: "tool", toolCallId: "tc2", content: '{"ok":true}' },
      { id: "r2", role: "reasoning", content: "第二步归纳瓶颈" },
      { id: "a-final", role: "assistant", content: "分析完成，共两处瓶颈。" },
    ];

    const liveView = render(
      wrapTranscript(
        <ChatTranscript busy messages={messages} scrollKey="t-2a-slot" />,
      ),
    );
    expect(
      liveView.container.querySelectorAll('[data-testid="chat-work-card"]'),
    ).toHaveLength(1);
    // 底部状态槽不重复画第二个转圈
    expect(
      liveView.container.querySelector(".chat-status-slot .rs-spinner"),
    ).toBeNull();

    // 用户在运行中展开过程区
    fireEvent.click(liveView.getByTestId("chat-work-card"));
    const liveReasoning = liveView.getByTestId("chat-work-reasoning");
    expect(liveReasoning.textContent).toContain("第一步先看配置");
    expect(liveReasoning.textContent).toContain("第二步归纳瓶颈");
    expect(liveView.getByTestId("chat-work-steps").className).toContain(
      "max-h-80",
    );

    // 回合结束并已产出回答：保留单一默认折叠 TurnTimeline（chat-work-done），并与页脚「过程」按钮双向联动（零重复抽屉）
    liveView.rerender(
      wrapTranscript(
        <ChatTranscript
          busy={false}
          messages={messages}
          scrollKey="t-2a-slot"
        />,
      ),
    );
    expect(liveView.queryByTestId("chat-work-card")).toBeNull();
    const liveDoneTrigger = liveView.getByTestId("chat-work-done");
    expect(liveView.queryByTestId("chat-turn-process-panel")).toBeNull();
    expect(liveView.container.querySelector("[data-folded]")).toBeNull();
    // 运行中手动点开的状态无缝延续到 done 态（受控联动）
    const liveToggle = liveView.getByTestId("chat-turn-process-toggle");
    expect(liveToggle.textContent).toContain("过程");
    expect(liveDoneTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(liveToggle.getAttribute("aria-expanded")).toBe("true");
    const liveSteps = liveView.getByTestId("chat-work-steps");
    expect(liveSteps.textContent).toContain("第一步先看配置");
    expect(liveSteps.textContent).toContain("第二步归纳瓶颈");
    expect(
      liveSteps.querySelectorAll(".chat-work-steps-list li").length,
    ).toBeGreaterThanOrEqual(1);
    // 点击页脚「过程」按钮同步收起同一时间线
    fireEvent.click(liveToggle);
    expect(liveDoneTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(liveToggle.getAttribute("aria-expanded")).toBe("false");
    liveView.unmount();

    // 刷新历史态：使用未展开过的新 turnKey 默认折叠，点击页脚「过程」按钮双向展开同一 TurnTimeline
    const historyMessages: Message[] = messages.map((m) => ({
      ...m,
      id: `hist-${m.id}`,
      ...(m.role === "assistant" && "toolCalls" in m && m.toolCalls
        ? {
            toolCalls: m.toolCalls.map((tc) => ({
              ...tc,
              id: `hist-${tc.id}`,
            })),
          }
        : {}),
      ...(m.role === "tool" && "toolCallId" in m
        ? { toolCallId: `hist-${m.toolCallId}` }
        : {}),
    })) as Message[];
    const historyView = render(
      wrapTranscript(
        <ChatTranscript
          busy={false}
          messages={historyMessages}
          scrollKey="t-2a-slot-reload"
        />,
      ),
    );
    const historyDone = historyView.getByTestId("chat-work-done");
    expect(historyDone.getAttribute("aria-expanded")).toBe("false");
    expect(historyView.queryByTestId("chat-work-steps")).toBeNull();
    expect(historyView.queryByTestId("chat-turn-process-panel")).toBeNull();
    const historyToggle = historyView.getByTestId("chat-turn-process-toggle");
    expect(historyToggle.textContent).toContain("过程");
    fireEvent.click(historyToggle);
    expect(historyDone.getAttribute("aria-expanded")).toBe("true");
    expect(historyView.getByTestId("chat-work-steps").textContent).toContain(
      "第一步先看配置",
    );
  });

  test("纯思考回合（无工具步）：结束后展示「已思考」并可点开查看完整推理", () => {
    const view = render(
      <WorkRow
        calls={[]}
        live={false}
        reasoning="先比较两种方案的复杂度。"
        turnKey="t-2a-pure-reasoning"
      />,
    );
    const btn = view.getByTestId("chat-work-done");
    expect(btn.textContent).toContain("已思考");
    fireEvent.click(btn);
    expect(view.getByTestId("chat-work-reasoning").textContent).toBe(
      "先比较两种方案的复杂度。",
    );
  });
});

describe("转圈根治：假转圈、跨会话审批污染、幽灵回闪与插话误报", () => {
  test("PausedCapsule 订阅流式增量：正常流式吐字满 900ms 内持续更新时绝不弹出假「思考中」", async () => {
    const threadId = "th-live";
    setLiveMessageText(threadId, "m-stream", "首字");
    const view = render(
      <ConversationScopeProvider agentId="bot-1" threadId={threadId}>
        <PausedCapsule
          messageId="m-stream"
          since={Date.now() - 2_000}
          threadId={threadId}
          watch="首字"
        />
      </ConversationScopeProvider>,
    );

    // 连续在 900ms 内推进流式 delta，模拟真实流式吐字
    for (let step = 1; step <= 3; step += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        setLiveMessageText(threadId, "m-stream", `首字${"续".repeat(step)}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(view.queryByTestId("transcript-pause-capsule") === null).toBe(
        true,
      );
    }

    // 真正停顿超过 900ms（无新 delta）：必须可靠弹出停顿胶囊，不会因墙钟截断进入永久死区
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 980));
    });
    expect(view.queryByTestId("transcript-pause-capsule") !== null).toBe(true);
  });

  test("全局审批严格按 threadId 过滤，且当前会话等待审批展示静态非旋转「等待你确认」", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const toolTurn: Message[] = [
      { id: "u1", role: "user", content: "执行脚本" },
      {
        id: "a1",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc-approval",
            type: "function",
            function: {
              name: "device_run_shell",
              arguments: '{"command":"ls"}',
            },
          },
        ],
      },
    ];

    // 场景 1：仅其他线程存在 pending 审批 → 当前闲置线程绝不亮等待/转圈
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [
        {
          id: "req-other",
          status: "pending",
          createdAt: new Date().toISOString(),
          action: {
            botId: "bot-other",
            toolRef: "device_run_shell",
            effect: "exec",
            scope: "host",
            threadId: "thread-OTHER",
            toolCallId: "tc-other",
            args: {},
            target: {},
          },
        },
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });
    const otherView = render(
      wrapTranscript(
        <ChatTranscript messages={toolTurn} scrollKey="t-approval-other" />,
        { threadId: "thread-CURRENT", client },
      ),
    );
    expect(otherView.queryByTestId("transcript-awaiting-approval")).toBeNull();
    expect(otherView.container.querySelector(".rs-spinner")).toBeNull();
    otherView.unmount();

    // 场景 2：当前线程存在 pending 审批 → 静态「等待你确认」，不旋转 CapsuleSpinner
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [
        {
          id: "req-cur",
          status: "pending",
          createdAt: new Date().toISOString(),
          action: {
            botId: "bot-1",
            toolRef: "device_run_shell",
            effect: "exec",
            scope: "host",
            threadId: "thread-CURRENT",
            toolCallId: "tc-approval",
            args: {},
            target: {},
          },
        },
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });
    const curView = render(
      wrapTranscript(
        <ChatTranscript messages={toolTurn} scrollKey="t-approval-cur" />,
        { threadId: "thread-CURRENT", client },
      ),
    );
    const waiting = curView.getByTestId("transcript-awaiting-approval");
    expect(waiting.textContent).toContain("等待你确认");
    expect(waiting.getAttribute("data-state")).toBe("waiting");
    expect(waiting.querySelector(".rs-spinner")).toBeNull();
    expect(waiting.querySelector(".rs-waiting-dot")).not.toBeNull();
    expect(curView.container.querySelector(".rs-spinner")).toBeNull();
  });

  test("StatusCapsule waiting 态为静态提示，不渲染转圈也不计时", () => {
    const view = render(
      <StatusCapsule
        label="等待你确认"
        since={Date.now() - 10_000}
        variant="waiting"
      />,
    );
    const capsule = view.getByTestId("status-capsule");
    expect(capsule.getAttribute("data-state")).toBe("waiting");
    expect(capsule.querySelector(".rs-spinner")).toBeNull();
    expect(capsule.querySelector(".rs-waiting-dot")).not.toBeNull();
    expect(capsule.querySelector(".rs-capsule-time")?.textContent).toBe("");
  });

  test("StatusSlotExitGhost：流式正文结束后不再原地回闪 150ms 幽灵「思考中」", async () => {
    const u1: Message = { id: "u1", role: "user", content: "你好" };
    const a1: Message = { id: "a1", role: "assistant", content: "你好呀！" };
    const view = render(
      wrapTranscript(
        <ChatTranscript busy messages={[u1]} scrollKey="t-ghost-fix" />,
      ),
    );
    expect(view.queryByTestId("transcript-thinking") !== null).toBe(true);

    // 正文开始流式输出，等待首字前「思考中」的 150ms 退场结束
    view.rerender(
      wrapTranscript(
        <ChatTranscript busy messages={[u1, a1]} scrollKey="t-ghost-fix" />,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(
      view.container.querySelector(
        '.chat-status-slot [data-leaving="true"]',
      ) === null,
    ).toBe(true);

    // 回合结束后：绝不再回闪 150ms 幽灵「思考中」
    view.rerender(
      wrapTranscript(
        <ChatTranscript
          busy={false}
          messages={[u1, a1]}
          scrollKey="t-ghost-fix"
        />,
      ),
    );
    expect(
      view.container.querySelector(
        '.chat-status-slot [data-leaving="true"]',
      ) === null,
    ).toBe(true);
  });

  test("waitingOnFirstToken 覆盖隐藏分隔符（---）与 activity 尾项，不留状态槽盲区", () => {
    const blankTail: Message[] = [
      { id: "u1", role: "user", content: "写一段说明" },
      { id: "a-sep", role: "assistant", content: "---" },
    ];
    const view = render(
      wrapTranscript(
        <ChatTranscript busy messages={blankTail} scrollKey="t-blank-tail" />,
      ),
    );
    expect(view.queryByTestId("transcript-thinking")).not.toBeNull();
  });

  test("compactTurns：旧轮被用户中途插话承接（无失败工具）时不误挂「这一轮没有回答」", () => {
    type Item = Parameters<typeof compactTurns>[0][number];
    const items: Item[] = [
      { kind: "text", id: "u1", role: "user", text: "查一下文档" },
      {
        kind: "tool",
        id: "t1",
        toolCall: {
          id: "t1",
          type: "function",
          function: { name: "web_search", arguments: '{"query":"docs"}' },
        },
        result: '{"ok":true}',
      },
      { kind: "text", id: "u2", role: "user", text: "顺便也看下英文版" },
      { kind: "text", id: "a2", role: "assistant", text: "中英文都查好了。" },
    ];
    const compact = compactTurns(items, false, new Set());
    expect(compact.noAnswerAfter.size).toBe(0);
  });

  test("云端浏览器填入密码触发「这一步要你亲自完成」与「等待你确认」时，绝不并发渲染「这一轮没有回答」和「重试」", async () => {
    const threadId = "thread-BROWSER-HANDOFF";
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 60_000,
        },
      },
    });
    const browserPasswordTurn: Message[] = [
      { id: "u-pw", role: "user", content: "登录管理后台并填入密码" },
      {
        id: "a-nav",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc-nav",
            type: "function",
            function: {
              name: "computer_navigate",
              arguments: '{"url":"https://console.example.com/login"}',
            },
          },
        ],
      },
      {
        id: "tr-nav",
        role: "tool",
        toolCallId: "tc-nav",
        content:
          '{"ok":true,"url":"https://console.example.com/login","title":"登录"}',
      },
      {
        id: "a-pw",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc-pw",
            type: "function",
            function: {
              name: "computer_type",
              arguments: '{"field":"Password","text":"[redacted]"}',
            },
          },
        ],
      },
    ];

    client.setQueryData(confirmKeys.thread(threadId), []);
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [
        {
          id: "req-pw-handoff",
          status: "pending",
          createdAt: new Date().toISOString(),
          action: {
            botId: "bot-1",
            toolRef: "computer_type",
            effect: "type",
            scope: "https://console.example.com/login",
            threadId,
            toolCallId: "tc-pw",
            args: { field: "Password" },
            target: { kind: "password" },
            policy: {
              behaviour: "hand_off",
              source: "builtin",
              reason: "改密码、验证码等登录凭据要你亲自完成",
            },
          },
        },
      ],
      rules: [],
      teamRules: [],
      questions: [],
    });

    const retryCalls: number[] = [];
    const view = render(
      wrapTranscript(
        <ChatTranscript
          busy={false}
          messages={browserPasswordTurn}
          onRetryUnanswered={() => {
            retryCalls.push(1);
          }}
          scrollKey="t-browser-handoff"
        />,
        { threadId, client },
      ),
    );

    expect(view.container.textContent).toContain("这一步要你亲自完成");
    expect(view.container.textContent).toContain(
      "改密码、验证码等登录凭据要你亲自完成",
    );
    const waiting = view.getByTestId("transcript-awaiting-approval");
    expect(waiting.textContent).toContain("等待你确认");
    expect(view.queryByTestId("turn-no-answer")).toBeNull();
    expect(view.container.textContent).not.toContain("这一轮没有回答");
    expect(
      Array.from(view.container.querySelectorAll("button")).some((btn) =>
        btn.textContent?.includes("重试"),
      ),
    ).toBe(false);
    expect(retryCalls).toHaveLength(0);
    view.unmount();

    // 仅存在挂起的 LooseConfirmCards 确认请求（未带 toolCallId，且无工具步骤）同样不得出现「这一轮没有回答」。
    const confirmOnlyClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const pendingConfirm: ConfirmRequestView = {
      id: "cf-pending",
      threadId,
      agentId: "bot-1",
      toolCallId: null,
      category: "message",
      tool: "send_email",
      title: "发送确认邮件",
      target: "ops@example.com",
      details: [{ label: "收件人", value: "ops@example.com" }],
      status: "pending",
      decidedVia: null,
      createdAt: new Date().toISOString(),
      decidedAt: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    confirmOnlyClient.setQueryData(confirmKeys.thread(threadId), [
      pendingConfirm,
    ]);
    confirmOnlyClient.setQueryData(confirmKeys.prefs, {
      prefs: [],
      rules: [],
    });
    const looseView = render(
      wrapTranscript(
        <ChatTranscript
          busy={false}
          messages={[
            { id: "u-loose", role: "user", content: "发一封确认邮件" },
          ]}
          onRetryUnanswered={() => {}}
          scrollKey="t-loose-confirm"
        />,
        { threadId, client: confirmOnlyClient },
      ),
    );
    expect(looseView.getByTestId("transcript-awaiting-approval")).toBeTruthy();
    expect(looseView.queryByTestId("turn-no-answer")).toBeNull();
    expect(looseView.container.textContent).not.toContain("这一轮没有回答");
    looseView.unmount();

    // 确认状态仍在拉取中（busy=false, isLoading=true）时不提前闪出「这一轮没有回答」。
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      new Promise<Response>(() => {})) as unknown as typeof fetch;
    try {
      const loadingClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const loadingView = render(
        wrapTranscript(
          <ChatTranscript
            busy={false}
            messages={browserPasswordTurn}
            onRetryUnanswered={() => {}}
            scrollKey="t-loading-confirm"
          />,
          { threadId, client: loadingClient },
        ),
      );
      expect(loadingView.queryByTestId("turn-no-answer")).toBeNull();
      loadingView.unmount();
    } finally {
      globalThis.fetch = origFetch;
    }

    // 对照回归：没有挂起确认且浏览器调用已报错退出无正文时，仍正常显示「这一轮没有回答」。
    const failedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    failedClient.setQueryData(confirmKeys.thread(threadId), []);
    failedClient.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions: [],
    });
    const failedBrowserTurn: Message[] = [
      { id: "u-fail", role: "user", content: "打开后台" },
      {
        id: "a-fail",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc-fail",
            type: "function",
            function: {
              name: "computer_navigate",
              arguments: '{"url":"https://console.example.com/login"}',
            },
          },
        ],
      },
      {
        id: "tr-fail",
        role: "tool",
        toolCallId: "tc-fail",
        content: '{"error":"页面超时"}',
      },
    ];
    const failedView = render(
      wrapTranscript(
        <ChatTranscript
          busy={false}
          messages={failedBrowserTurn}
          onRetryUnanswered={() => {}}
          scrollKey="t-browser-failed"
        />,
        { threadId, client: failedClient },
      ),
    );
    expect(failedView.getByTestId("turn-no-answer")).toBeTruthy();
    failedView.unmount();

    // 纯函数回归：unansweredTurn 与 compactTurns（含 yielded_to_human 伴侣态）
    expect(
      unansweredTurn(
        [{ kind: "text", id: "u-only", role: "user", text: "继续" }],
        false,
        undefined,
        0,
        true,
      ),
    ).toBeNull();

    type Item = Parameters<typeof compactTurns>[0][number];
    const yieldedBrowserItems: Item[] = [
      { kind: "text", id: "u-y", role: "user", text: "帮我操作页面" },
      {
        kind: "browser",
        id: "b-y",
        steps: [
          {
            kind: "tool",
            id: "tc-yield",
            toolCall: {
              id: "tc-yield",
              type: "function",
              function: {
                name: "browser_click",
                arguments: '{"selector":"#submit"}',
              },
            },
            result: JSON.stringify({
              ok: false,
              state: "yielded_to_human",
              reason: "请亲自点击提交按钮",
            }),
          },
        ],
      },
    ];
    expect(
      compactTurns(yieldedBrowserItems, false, new Set()).noAnswerAfter.size,
    ).toBe(0);
  });
});

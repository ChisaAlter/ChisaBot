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
import { createElement as h, type ReactNode } from "react";

type UiModules = {
  BotBubbles: typeof import("../src/components/chat/bot-bubbles").BotBubbles;
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  ConversationView: typeof import("../src/components/channels/conversation-view").ConversationView;
  ShowThinkingPreference: typeof import("../src/components/settings/show-thinking-preference").ShowThinkingPreference;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
  SHOW_THINKING_STORAGE_KEY: typeof import("../src/lib/chat/thinking-visibility").SHOW_THINKING_STORAGE_KEY;
  getShowThinking: typeof import("../src/lib/chat/thinking-visibility").getShowThinking;
  setShowThinking: typeof import("../src/lib/chat/thinking-visibility").setShowThinking;
  resetShowThinkingForTest: typeof import("../src/lib/chat/thinking-visibility").resetShowThinkingForTest;
  WAITING_COPY_POOL: typeof import("../src/lib/chat/waiting-copy").WAITING_COPY_POOL;
  WAITING_COPY_ROTATE_MS: typeof import("../src/lib/chat/waiting-copy").WAITING_COPY_ROTATE_MS;
};

let ui: UiModules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function Providers({ children }: { children?: ReactNode }) {
  const client = createTestClient();
  return h(
    QueryClientProvider,
    { client },
    h(ui.TooltipProvider, null, children),
  );
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const [
    botBubbles,
    transcript,
    conversation,
    pref,
    tooltip,
    thinkingVis,
    waitingCopy,
  ] = await Promise.all([
    import("../src/components/chat/bot-bubbles"),
    import("../src/components/channels/chat-transcript"),
    import("../src/components/channels/conversation-view"),
    import("../src/components/settings/show-thinking-preference"),
    import("../src/components/ui/tooltip"),
    import("../src/lib/chat/thinking-visibility"),
    import("../src/lib/chat/waiting-copy"),
  ]);

  ui = {
    BotBubbles: botBubbles.BotBubbles,
    ChatTranscript: transcript.ChatTranscript,
    ConversationView: conversation.ConversationView,
    ShowThinkingPreference: pref.ShowThinkingPreference,
    TooltipProvider: tooltip.TooltipProvider,
    SHOW_THINKING_STORAGE_KEY: thinkingVis.SHOW_THINKING_STORAGE_KEY,
    getShowThinking: thinkingVis.getShowThinking,
    setShowThinking: thinkingVis.setShowThinking,
    resetShowThinkingForTest: thinkingVis.resetShowThinkingForTest,
    WAITING_COPY_POOL: waitingCopy.WAITING_COPY_POOL,
    WAITING_COPY_ROTATE_MS: waitingCopy.WAITING_COPY_ROTATE_MS,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  ui?.resetShowThinkingForTest();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

function userMsg(id: string, content: string): Message {
  return {
    id,
    role: "user",
    content,
  };
}

function reasoningMsg(id: string, content: string): Message {
  return {
    id,
    role: "reasoning",
    content,
  };
}

function assistantMsg(
  id: string,
  content: string,
  toolCalls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>,
): Message {
  return {
    id,
    role: "assistant",
    content,
    ...(toolCalls ? { toolCalls } : {}),
  };
}

describe("showThinking preference & settings toggle", () => {
  test("defaults to false, persists to localStorage, and updates immediately via ShowThinkingPreference", () => {
    expect(ui.getShowThinking()).toBe(false);

    const view = render(h(Providers, null, h(ui.ShowThinkingPreference)));
    const toggle = view.getByTestId("show-thinking-switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    expect(ui.getShowThinking()).toBe(true);
    expect(window.localStorage.getItem(ui.SHOW_THINKING_STORAGE_KEY)).toBe("1");
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    expect(ui.getShowThinking()).toBe(false);
    expect(window.localStorage.getItem(ui.SHOW_THINKING_STORAGE_KEY)).toBe("0");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
});

describe("unified AI bubble & zero floating thinking/status elements", () => {
  test("showThinking=false (default): waiting & pure thinking render playful default copy + 3 dots inside the AI bubble, never '思考中' or blank dots", () => {
    for (const copy of ui.WAITING_COPY_POOL) {
      expect(copy.trim().length).toBeGreaterThan(0);
      expect(copy).not.toContain("思考中");
      expect(copy).not.toContain("已思考");
      expect(copy).not.toMatch(/[.…]$/u);
    }

    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: true,
          messages: [userMsg("u-1", "帮我看看今天安排")],
        }),
      ),
    );

    const liveBubble = view.getByTestId("transcript-live-bubble");
    const dots = view.getByTestId("transcript-waiting-dots");
    expect(liveBubble.contains(dots)).toBe(true);
    expect(dots.querySelectorAll(".chat-wait-dot")).toHaveLength(3);
    const waitLabel = dots.querySelector(".chat-wait-label")?.textContent?.trim();
    expect(waitLabel).toBeTruthy();
    expect(ui.WAITING_COPY_POOL as readonly string[]).toContain(waitLabel ?? "");
    expect(view.container.textContent).not.toContain("思考中");
    expect(view.container.querySelector(".chat-status-slot")).toBeNull();
    expect(view.container.querySelector(".rs-capsule")).toBeNull();
    expect(view.queryByTestId("chat-work-live")).toBeNull();

    // 模型已输出内部思考但正文尚未到达时，默认关闭下保持同一趣味等待文案且不泄露思考文案或秒表。
    view.rerender(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: true,
          messages: [
            userMsg("u-1", "帮我看看今天安排"),
            reasoningMsg("r-1", "内部草稿：先整理上午会议再看下午任务"),
          ],
        }),
      ),
    );

    const stillWaiting = view.getByTestId("transcript-waiting-dots");
    expect(stillWaiting).not.toBeNull();
    expect(stillWaiting.querySelector(".chat-wait-label")?.textContent?.trim()).toBe(
      waitLabel,
    );
    expect(view.container.textContent).not.toContain("思考中");
    expect(view.container.textContent).not.toContain("内部草稿");
    expect(view.queryByTestId("chat-work-live")).toBeNull();

    // 正文开始吐字并完成后：等待气泡消失，同一气泡直接显示正文，无「已思考」过程头、无底部「思考」按钮。
    view.rerender(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-1", "帮我看看今天安排"),
            reasoningMsg("r-1", "内部草稿：先整理上午会议再看下午任务"),
            assistantMsg(
              "a-1",
              "今天上午十点有产品评审，下午三点同步进度。",
            ),
          ],
        }),
      ),
    );

    expect(view.queryByTestId("transcript-waiting-dots")).toBeNull();
    expect(view.queryByTestId("transcript-live-bubble")).toBeNull();
    expect(view.queryByTestId("chat-work-done")).toBeNull();
    expect(view.queryByTestId("chat-turn-process-toggle")).toBeNull();
    expect(view.container.textContent).toContain(
      "今天上午十点有产品评审，下午三点同步进度。",
    );
    expect(view.container.textContent).not.toContain("已思考");
    expect(view.container.textContent).not.toContain("内部草稿");
  });

  test("waiting bubble prefers explicit connectionLabel and rotates playful copy after WAITING_COPY_ROTATE_MS", () => {
    const origSetInterval = window.setInterval;
    const origClearInterval = window.clearInterval;
    const capturedCallbacks: Array<() => void> = [];
    window.setInterval = ((handler: TimerHandler, timeout?: number) => {
      if (timeout === ui.WAITING_COPY_ROTATE_MS && typeof handler === "function") {
        capturedCallbacks.push(handler as () => void);
      }
      return 1001 as unknown as number;
    }) as typeof window.setInterval;
    window.clearInterval = (() => {}) as typeof window.clearInterval;

    try {
      const view = render(
        h(
          Providers,
          null,
          h(ui.ChatTranscript, {
            busy: true,
            messages: [userMsg("u-rot-1", "等一下")],
          }),
        ),
      );

      const firstLabel = view
        .getByTestId("transcript-waiting-dots")
        .querySelector(".chat-wait-label")
        ?.textContent?.trim();
      expect(ui.WAITING_COPY_POOL as readonly string[]).toContain(firstLabel ?? "");
      expect(capturedCallbacks.length).toBeGreaterThan(0);

      // 超过 WAITING_COPY_ROTATE_MS 触发轮换，切换到另一条不同文案。
      act(() => {
        for (const cb of capturedCallbacks) cb();
      });
      const secondLabel = view
        .getByTestId("transcript-waiting-dots")
        .querySelector(".chat-wait-label")
        ?.textContent?.trim();
      expect(ui.WAITING_COPY_POOL as readonly string[]).toContain(secondLabel ?? "");
      expect(secondLabel).not.toBe(firstLabel);

      // 重连提示优先展示，不被默认文案覆盖。
      view.rerender(
        h(
          Providers,
          null,
          h(ui.ChatTranscript, {
            busy: true,
            messages: [userMsg("u-rot-1", "等一下")],
            reconnecting: true,
          }),
        ),
      );
      expect(
        view
          .getByTestId("transcript-waiting-dots")
          .querySelector(".chat-wait-label")
          ?.textContent?.trim(),
      ).toBe("正在恢复连接");
    } finally {
      window.setInterval = origSetInterval;
      window.clearInterval = origClearInterval;
    }
  });

  test("showThinking=true: renders thinking header & expandable reasoning INSIDE the AI bubble and reacts live to toggle", () => {
    const messages: Message[] = [
      userMsg("u-2", "1+1 等于几？"),
      reasoningMsg("r-2", "确认基本加法运算：1 + 1 = 2。"),
      assistantMsg("a-2", "等于 2。"),
    ];

    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages,
        }),
      ),
    );

    // 默认关闭：无过程头。
    expect(view.queryByTestId("chat-work-done")).toBeNull();

    // 设置中即时打开：无需刷新，过程头直接出现在同一个 AI 气泡内部顶部。
    act(() => {
      ui.setShowThinking(true);
    });

    const doneTrigger = view.getByTestId("chat-work-done");
    const bubbles = Array.from(
      view.container.querySelectorAll<HTMLElement>(
        '[data-slot="bubble"].chat-turn-bubble',
      ),
    );
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]?.contains(doneTrigger)).toBe(true);
    expect(bubbles[0]?.textContent).toContain("等于 2。");
    expect(view.queryByTestId("chat-turn-process-toggle")).toBeNull();

    // 点击展开后，思考正文原地展开在同一个 AI 气泡内。
    fireEvent.click(doneTrigger);
    const reasoningBox = view.getByTestId("chat-work-reasoning");
    expect(bubbles[0]?.contains(reasoningBox)).toBe(true);
    expect(reasoningBox.textContent).toContain("确认基本加法运算：1 + 1 = 2。");

    // 再次关闭：即时隐藏，恢复干净纯正文气泡。
    act(() => {
      ui.setShowThinking(false);
    });
    expect(view.queryByTestId("chat-work-done")).toBeNull();
  });

  test("an empty stopped turn does not mark the next answer as stopped", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("first", "停止这一轮"),
            userMsg("next", "读取总数"),
            assistantMsg("answer", "1492"),
          ],
          stoppedTurns: new Set(["first"]),
        }),
      ),
    );
    const answer = view.getByText("1492").closest('[data-slot="bubble"]');
    expect(answer).not.toBeNull();
    expect(answer?.textContent).not.toContain("已停止");
    expect(view.container.textContent).toContain("已停止");
  });

  test("error, stopped, and browser-tool turns stay inside AI bubbles with zero above-composer status bar", () => {
    const errView = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages: [userMsg("u-3", "帮我查一下")],
          onRetry: () => {},
          stopped: "连接暂时中断",
        }),
      ),
    );

    const errBubble = errView.getByTestId("transcript-error-bubble");
    expect(errBubble.dataset.slot).toBe("bubble");
    expect(errBubble.textContent).toContain("连接暂时中断");
    expect(
      errBubble
        .querySelector('[data-slot="bubble-content"]')
        ?.getAttribute("data-surface"),
    ).toBe("bare");
    expect(errView.container.querySelector(".chat-error-line")).not.toBeNull();
    expect(errView.container.querySelector(".chat-status-slot")).toBeNull();
    errView.unmount();

    const stoppedView = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-4", "写一段长文"),
            assistantMsg("a-4", "第一段内容"),
          ],
          stoppedTurns: new Set(["u-4"]),
        }),
      ),
    );

    const stoppedMark = stoppedView.getByTestId("turn-stopped");
    const stoppedBubble = stoppedMark.closest<HTMLElement>(
      '[data-slot="bubble"].chat-turn-bubble',
    );
    expect(stoppedBubble).not.toBeNull();
    expect(stoppedBubble?.textContent).toContain("第一段内容");
    expect(stoppedMark.textContent).toContain("已停止");
    stoppedView.unmount();

    // ConversationView 在运行浏览器工具期间绝不在输入框上方挂 BrowserStatusBar 或 StatusCapsule。
    const convView = render(
      h(
        Providers,
        null,
        h(ui.ConversationView, {
          busy: true,
          messages: [
            userMsg("u-5", "打开官网看看"),
            assistantMsg("a-5", "", [
              {
                id: "tc-browser-1",
                type: "function",
                function: {
                  name: "browser_navigate",
                  arguments: JSON.stringify({ url: "https://example.com" }),
                },
              },
            ]),
          ],
          onSubmit: () => {},
        }),
      ),
    );

    expect(convView.queryByTestId("browser-status-bar")).toBeNull();
    expect(convView.container.querySelector(".browser-status-slot")).toBeNull();
    expect(convView.container.querySelector(".chat-status-slot")).toBeNull();
    expect(convView.container.querySelector(".rs-capsule")).toBeNull();
  });

  test("tail error turn with reasoning/tools renders WorkRow exactly once inside transcript-error-bubble (no duplicate bubble)", () => {
    ui.setShowThinking(true);
    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-err-1", "帮我检索资料"),
            reasoningMsg("r-err-1", "先准备查询关键词"),
            assistantMsg("a-err-1", "", [
              {
                id: "tc-err-1",
                type: "function",
                function: {
                  name: "web_search",
                  arguments: JSON.stringify({ query: "ChisaBot" }),
                },
              },
            ]),
          ],
          onRetry: () => {},
          stopped: "上游连接超时",
        }),
      ),
    );

    const errBubble = view.getByTestId("transcript-error-bubble");
    const workButtons = view.getAllByTestId("chat-work-done");
    expect(workButtons).toHaveLength(1);
    expect(errBubble.contains(workButtons[0] ?? null)).toBe(true);
    expect(view.queryByTestId("turn-no-answer")).toBeNull();
  });

  test("tail turn answered via tool without prose keeps process bubble immediately, and standalone processHeader uses is-only", () => {
    const toolResultMsg: Message = {
      id: "tr-1",
      role: "tool",
      toolCallId: "tc-card-1",
      content: JSON.stringify({ ok: true, results: ["天气晴"] }),
    };
    const tailView = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-tool-1", "查天气"),
            assistantMsg("a-tool-1", "", [
              {
                id: "tc-card-1",
                type: "function",
                function: {
                  name: "web_search",
                  arguments: JSON.stringify({ query: "上海天气" }),
                },
              },
            ]),
            toolResultMsg,
          ],
        }),
      ),
    );

    // 尾轮仅有工具步骤无正文时，过程区立刻收敛在 AI 气泡内展示，不会等到下一轮才出现。
    const workButtons = tailView.getAllByTestId("chat-work-done");
    expect(workButtons).toHaveLength(1);
    const processBubble = workButtons[0]?.closest<HTMLElement>(
      '[data-slot="bubble"].chat-turn-bubble',
    );
    expect(processBubble).not.toBeNull();
    tailView.unmount();

    // BotBubbles 仅含 processHeader 无正文/注记时，.chat-bubble-process 带 is-only（无多余底边分隔线）。
    const standaloneView = render(
      h(
        Providers,
        null,
        h(ui.BotBubbles, {
          processHeader: h("span", { "data-testid": "only-proc" }, "已思考"),
          streaming: false,
          text: "",
        }),
      ),
    );
    const procWrap = standaloneView.container.querySelector(".chat-bubble-process");
    expect(procWrap).not.toBeNull();
    expect(procWrap?.classList.contains("is-only")).toBe(true);
  });

  test("answered committed turn with trailing paused direct-delivery item does not show unanswered error card and marks dot is-warn", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          directDeliveryByMessageId: new Map([
            [
              "u-paused-1",
              {
                status: "paused" as const,
                retryLabel: "发送这条",
                withdrawLabel: "撤回",
                onRetry: () => {},
                onWithdraw: () => {},
              },
            ],
          ]),
          messages: [
            userMsg("u-1", "你能看到目录吗"),
            assistantMsg("a-1", "能看到。"),
            userMsg("u-paused-1", "你卡住了？"),
          ],
        }),
      ),
    );

    expect(view.queryByTestId("transcript-error-bubble")).toBeNull();
    const hint = view.getByTestId("direct-delivery-hint");
    expect(hint.getAttribute("data-delivery-status")).toBe("paused");
    expect(hint.textContent).toContain("已暂停 · 等待继续发送");
    const dot = hint.querySelector(".triage-dot");
    expect(dot?.classList.contains("is-warn")).toBe(true);
    expect(dot?.className).not.toContain("bg-[var(--sem-warn)]");
  });

  test("unanswered or errored committed turn renders error bubble exactly once BEFORE trailing paused direct-delivery item", () => {
    const unansweredView = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          directDeliveryByMessageId: new Map([
            [
              "u-paused-2",
              {
                status: "paused" as const,
                retryLabel: "发送这条",
                withdrawLabel: "撤回",
                onRetry: () => {},
                onWithdraw: () => {},
              },
            ],
          ]),
          messages: [
            userMsg("u-2", "1.输入框窄条情况下，展示的太多了。"),
            userMsg("u-paused-2", "你卡住了？"),
          ],
          onRetryUnanswered: () => {},
        }),
      ),
    );

    const errBubbles = unansweredView.getAllByTestId("transcript-error-bubble");
    expect(errBubbles).toHaveLength(1);
    const hint = unansweredView.getByTestId("direct-delivery-hint");
    expect(
      Boolean(
        (errBubbles[0]?.compareDocumentPosition(hint) ?? 0) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    unansweredView.unmount();

    const stoppedView = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          directDeliveryByMessageId: new Map([
            [
              "u-paused-3",
              {
                status: "failed" as const,
                retryLabel: "重试",
                withdrawLabel: "撤回",
                onRetry: () => {},
                onWithdraw: () => {},
              },
            ],
          ]),
          messages: [
            userMsg("u-3", "帮我看看"),
            assistantMsg("a-3", "先查一下"),
            userMsg("u-paused-3", "还在跑吗？"),
          ],
          onRetry: () => {},
          stopped: "上游连接超时",
        }),
      ),
    );

    const stoppedErrBubbles = stoppedView.getAllByTestId("transcript-error-bubble");
    expect(stoppedErrBubbles).toHaveLength(1);
    const failedHint = stoppedView.getByTestId("direct-delivery-hint");
    expect(failedHint.querySelector(".triage-dot")?.classList.contains("is-danger")).toBe(
      true,
    );
    expect(
      Boolean(
        (stoppedErrBubbles[0]?.compareDocumentPosition(failedHint) ?? 0) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
  });

  test("busy streaming reply with trailing pending direct-delivery follow-up does not show waiting dots", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: true,
          directDeliveryByMessageId: new Map([
            [
              "u-pending-1",
              {
                status: "pending" as const,
                withdrawLabel: "撤回",
                onWithdraw: () => {},
              },
            ],
          ]),
          messages: [
            userMsg("u-stream-1", "分析一下"),
            assistantMsg("a-stream-1", "正在分析中，目前已经看到关键结果。"),
            userMsg("u-pending-1", "顺便看下测试"),
          ],
        }),
      ),
    );

    expect(view.queryByTestId("transcript-waiting-dots")).toBeNull();
    expect(view.queryByTestId("transcript-live-bubble")).toBeNull();
    expect(view.getByTestId("direct-delivery-hint").getAttribute("data-delivery-status")).toBe(
      "pending",
    );
  });

  test("live tool-work bubble stays compact pill while collapsed and expands to doc width on toggle", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: true,
          messages: [
            userMsg("u-pill-live", "搜一下最近文档"),
            assistantMsg("a-pill-live", "", [
              {
                id: "tc-pill-live",
                type: "function",
                function: {
                  name: "web_search",
                  arguments: JSON.stringify({ query: "ChisaBot" }),
                },
              },
            ]),
          ],
        }),
      ),
    );

    const liveBubble = view.getByTestId("transcript-live-bubble");
    expect(liveBubble.getAttribute("data-bubble-tier")).toBe("short");
    expect(liveBubble.classList.contains("chat-short-flow")).toBe(true);
    expect(liveBubble.classList.contains("chat-turn-process-pill")).toBe(true);
    expect(liveBubble.classList.contains("chat-doc-flow")).toBe(false);
    expect(liveBubble.classList.contains("w-full")).toBe(false);

    const trigger = view.getByTestId("chat-work-card");
    fireEvent.click(trigger);

    expect(liveBubble.getAttribute("data-bubble-tier")).toBe("doc");
    expect(liveBubble.classList.contains("chat-doc-flow")).toBe(true);
    expect(liveBubble.classList.contains("w-full")).toBe(true);
    expect(liveBubble.classList.contains("chat-turn-process-pill")).toBe(false);

    fireEvent.click(trigger);

    expect(liveBubble.getAttribute("data-bubble-tier")).toBe("short");
    expect(liveBubble.classList.contains("chat-short-flow")).toBe(true);
    expect(liveBubble.classList.contains("chat-turn-process-pill")).toBe(true);
    expect(liveBubble.classList.contains("chat-doc-flow")).toBe(false);
  });

  test("process-only historical AssistantNoAnswerBubble starts as compact pill and expands to doc width on toggle", () => {
    const toolResultMsg: Message = {
      id: "tr-pill-hist",
      role: "tool",
      toolCallId: "tc-pill-hist",
      content: JSON.stringify({ ok: true, results: ["文档列表"] }),
    };
    const view = render(
      h(
        Providers,
        null,
        h(ui.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-pill-hist", "查一下"),
            assistantMsg("a-pill-hist", "", [
              {
                id: "tc-pill-hist",
                type: "function",
                function: {
                  name: "web_search",
                  arguments: JSON.stringify({ query: "文档" }),
                },
              },
            ]),
            toolResultMsg,
            userMsg("u-pill-hist-next", "继续"),
            assistantMsg("a-pill-hist-next", "好的。"),
          ],
        }),
      ),
    );

    const trigger = view.getByTestId("chat-work-done");
    const bubble = trigger.closest<HTMLElement>(
      '[data-slot="bubble"].chat-turn-bubble',
    );
    expect(bubble).not.toBeNull();
    expect(bubble?.getAttribute("data-bubble-tier")).toBe("short");
    expect(bubble?.classList.contains("chat-short-flow")).toBe(true);
    expect(bubble?.classList.contains("chat-turn-process-pill")).toBe(true);
    expect(bubble?.classList.contains("chat-doc-flow")).toBe(false);

    fireEvent.click(trigger);

    expect(bubble?.getAttribute("data-bubble-tier")).toBe("doc");
    expect(bubble?.classList.contains("chat-doc-flow")).toBe(true);
    expect(bubble?.classList.contains("chat-turn-process-pill")).toBe(false);

    fireEvent.click(trigger);

    expect(bubble?.getAttribute("data-bubble-tier")).toBe("short");
    expect(bubble?.classList.contains("chat-turn-process-pill")).toBe(true);
    expect(bubble?.classList.contains("chat-doc-flow")).toBe(false);
  });
});

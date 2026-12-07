import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3000/" });
  }
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  cleanup();
  await settleReactWork();
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

const srcDir = path.join(import.meta.dir, "../src");
const readCss = (rel: string) =>
  readFileSync(path.join(srcDir, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function wrap(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

describe("聊天双轨气泡与出版级 Markdown 排版 CSS 契约（§168）", () => {
  const chatProseCss = readCss("styles/chat-prose.css");
  const perfNoBlurCss = readCss("perf-noblur.css");
  const a11yModesCss = readCss("a11y-modes.css");

  test("chat-prose.css 严守性能红线（0 !important、0 :has、0 新增 blur）并修复列表/引用/双框问题", () => {
    expect(chatProseCss).not.toContain("!important");
    expect(chatProseCss).not.toContain(":has(");
    expect(chatProseCss).not.toMatch(/backdrop-filter\s*:\s*blur\(/);
    expect(chatProseCss).not.toContain("--glass-user");

    expect(chatProseCss).toContain("list-style-position: outside;");
    expect(chatProseCss).toContain("display: block;");
    expect(chatProseCss).toContain("font-style: normal;");
    expect(chatProseCss).toContain('[data-streamdown="table-wrapper"]');
    expect(chatProseCss).toContain('[data-streamdown="code-block"]');
    expect(chatProseCss).toContain("var(--chat-user-bg)");
    expect(chatProseCss).toContain("var(--r-user-bubble, 20px)");
  });

  test("perf-noblur 与高对比模式均放行净色画布 AI 无框流，不画多余外框", () => {
    expect(perfNoBlurCss).toContain(
      'html[data-canvas="pure"]:not(#chisabot-no-blur) .glass-main .chat-doc-flow > [data-slot="bubble-content"]',
    );
    expect(a11yModesCss).toContain(
      'html:not(#chisabot-no-blur)[data-canvas="pure"] .glass-main .chat-doc-flow > [data-slot="bubble-content"]',
    );
  });

  test("Rich Markdown 渲染在 chat-doc-flow 内完整生成标题、悬挂列表、引用、行内代码、代码块与表格", () => {
    const markdown = [
      "## 架构结论",
      "",
      "先给结论：把 `tokens.css` 与 `chat-prose.css` 拆开管理最稳妥。",
      "",
      "- ⚠️ WhaleIsle 仓库已搬走，这里需要测试超长换行文本是否不会退回到圆点正下方，而是保持悬挂缩进对齐。",
      "- 第二项继续说明 `compactTurns` 的边界。",
      "",
      "> 好的中文引用应当保持端正可读，不用斜体。",
      "",
      "| 项目 | 状态 |",
      "| --- | --- |",
      "| 排版 | 通过 |",
      "",
      "```ts",
      "export const ok = true;",
      "```",
    ].join("\n");

    const view = render(<BotBubbles text={markdown} />);
    const content = view.container.querySelector(
      '.chat-doc-flow > [data-slot="bubble-content"]',
    );
    expect(content).not.toBeNull();
    expect(content?.querySelector("h2")?.textContent).toBe("架构结论");
    expect(content?.querySelector("ul")).not.toBeNull();
    expect(content?.querySelector("blockquote")).not.toBeNull();
    expect(
      content?.querySelector('[data-streamdown="table-wrapper"]'),
    ).not.toBeNull();
    expect(
      content?.querySelector('[data-streamdown="code-block"]'),
    ).not.toBeNull();
  });
});

describe("已完成有回答回合保留单一默认折叠 TurnTimeline，并与页脚操作按钮双向受控联动（零重复抽屉）", () => {
  test("纯思考有回答回合：保留默认折叠 TurnTimeline（chat-work-done），页脚「思考」按钮与时间线双向受控联动且无重复抽屉", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "唉" },
      {
        id: "r1",
        role: "reasoning",
        content: "先确认用户是在为 PR 积压还是云端卡壳发愁。",
      },
      {
        id: "a1",
        role: "assistant",
        content: "怎么了？你说一句，我就开工。",
      },
    ];

    const view = render(
      wrap(<ChatTranscript busy={false} messages={messages} scrollKey="p1" />),
    );
    const doneTrigger = view.getByTestId("chat-work-done");
    expect(doneTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByTestId("chat-work-card")).toBeNull();
    expect(view.queryByTestId("chat-work-steps")).toBeNull();
    expect(view.queryByTestId("chat-turn-process-panel")).toBeNull();

    const toggle = view.getByTestId("chat-turn-process-toggle");
    expect(toggle.textContent).toContain("思考");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(doneTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(view.queryByTestId("chat-turn-process-panel")).toBeNull();
    expect(view.getByTestId("chat-work-reasoning").textContent).toContain(
      "先确认用户是在为 PR 积压还是云端卡壳发愁。",
    );

    fireEvent.click(doneTrigger);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(doneTrigger.getAttribute("aria-expanded")).toBe("false");
  });

  test("思考加工具调用运行中保持单一 TurnTimeline，结束有回答后默认收起为 30px 摘要行并与页脚「过程」双向联动", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "查一下仓库状态" },
      { id: "r1", role: "reasoning", content: "先搜一下 PR 清单" },
      {
        id: "a-call",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc1",
            type: "function",
            function: {
              name: "web_search",
              arguments: '{"query":"WhaleIsle repo"}',
            },
          },
        ],
      },
      {
        id: "t1",
        role: "tool",
        toolCallId: "tc1",
        content: '{"results":[]}',
      },
      {
        id: "a-final",
        role: "assistant",
        content: "已经确认仓库已迁移，详情如下。",
      },
    ];

    const view = render(
      wrap(<ChatTranscript busy messages={messages} scrollKey="p2" />),
    );
    const liveCard = view.getByTestId("chat-work-card");
    expect(
      liveCard.closest('[data-row="activity"]')?.getAttribute("data-live-work"),
    ).toBe("true");
    expect(view.queryByTestId("chat-turn-process-toggle")).toBeNull();

    view.rerender(
      wrap(<ChatTranscript busy={false} messages={messages} scrollKey="p2" />),
    );
    expect(view.queryByTestId("chat-work-card")).toBeNull();
    const doneTrigger = view.getByTestId("chat-work-done");
    expect(doneTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByTestId("chat-turn-process-panel")).toBeNull();

    const toggle = view.getByTestId("chat-turn-process-toggle");
    expect(toggle.textContent).toContain("过程");
    fireEvent.click(toggle);
    expect(doneTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(view.queryByTestId("chat-turn-process-panel")).toBeNull();
    const steps = view.getByTestId("chat-work-steps");
    expect(steps.textContent).toContain("先搜一下 PR 清单");
    expect(steps.textContent).toContain("WhaleIsle repo");
  });

  test("工具失败且没有回答正文时，保留顶部 done 失败提示方便排查", () => {
    const failedTurn: Message[] = [
      { id: "u1", role: "user", content: "搜一下" },
      {
        id: "a-call",
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc1",
            type: "function",
            function: {
              name: "web_search",
              arguments: '{"query":"test"}',
            },
          },
        ],
      },
      {
        id: "t1",
        role: "tool",
        toolCallId: "tc1",
        content: '{"error":"network timeout"}',
      },
    ];

    const view = render(
      wrap(<ChatTranscript busy={false} messages={failedTurn} scrollKey="p3" />),
    );
    const doneCard = view.getByTestId("chat-work-done");
    expect(doneCard.getAttribute("data-unanswered")).toBe("");
    expect(view.queryByTestId("chat-turn-process-toggle")).toBeNull();
  });
});

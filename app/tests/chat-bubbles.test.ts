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
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h, type ReactNode, useRef } from "react";
import {
  createInitialReplyLayoutState,
  hasDocLayoutTriggers,
  planReplyBubbles,
  reduceReplyLayout,
  splitBubbles,
} from "../../shared/chat-bubbles";

type UiModules = {
  BotBubbles: typeof import("../src/components/chat/bot-bubbles").BotBubbles;
  GroupMessageRow: typeof import("../src/components/channels/group-chat-view").GroupMessageRow;
  LiveStatusBubble: typeof import("../src/components/chat/live-status-bubble").LiveStatusBubble;
  LIVE_STATUS_MIN_DWELL_MS: typeof import("../src/components/chat/live-status-bubble").LIVE_STATUS_MIN_DWELL_MS;
  ReplyGuide: typeof import("../src/components/chat/reply-guide").ReplyGuide;
  DecisionCard: typeof import("../src/components/chat/decision-card").DecisionCard;
  DecisionInsetSlot: typeof import("../src/components/chat/decision-card").DecisionInsetSlot;
  DecisionOptionGroup: typeof import("../src/components/chat/decision-card").DecisionOptionGroup;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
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

  const [botBubbles, groupView, liveStatus, replyGuide, decision, tooltip] =
    await Promise.all([
      import("../src/components/chat/bot-bubbles"),
      import("../src/components/channels/group-chat-view"),
      import("../src/components/chat/live-status-bubble"),
      import("../src/components/chat/reply-guide"),
      import("../src/components/chat/decision-card"),
      import("../src/components/ui/tooltip"),
    ]);

  ui = {
    BotBubbles: botBubbles.BotBubbles,
    GroupMessageRow: groupView.GroupMessageRow,
    LiveStatusBubble: liveStatus.LiveStatusBubble,
    LIVE_STATUS_MIN_DWELL_MS: liveStatus.LIVE_STATUS_MIN_DWELL_MS,
    ReplyGuide: replyGuide.ReplyGuide,
    DecisionCard: decision.DecisionCard,
    DecisionInsetSlot: decision.DecisionInsetSlot,
    DecisionOptionGroup: decision.DecisionOptionGroup,
    TooltipProvider: tooltip.TooltipProvider,
  };
}, 20_000);

afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  document.documentElement.removeAttribute("data-canvas");
  document.documentElement.removeAttribute("data-a11y-motion");
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

describe("shared/chat-bubbles state machine & segmentation", () => {
  test("short 1-3 beats split into fit-content bubbles with joinTop/joinBottom", () => {
    const single = splitBubbles("收到，今天我来帮你看。");
    expect(single).toHaveLength(1);
    expect(single[0]?.wide).toBe(false);
    expect(single[0]?.joinTop).toBeUndefined();
    expect(single[0]?.joinBottom).toBeUndefined();

    const threeBeats = splitBubbles(
      "早安！\n\n正在检查待办。\n\n有两件事需要先看。",
    );
    expect(threeBeats).toHaveLength(3);
    expect(threeBeats.every((s) => s.kind === "text" && !s.wide)).toBe(true);
    expect(threeBeats[0]?.joinTop).toBeUndefined();
    expect(threeBeats[0]?.joinBottom).toBe(true);
    expect(threeBeats[1]?.joinTop).toBe(true);
    expect(threeBeats[1]?.joinBottom).toBe(true);
    expect(threeBeats[2]?.joinTop).toBe(true);
    expect(threeBeats[2]?.joinBottom).toBeUndefined();
  });

  test("cards and action pills break short bubble joining without wrapping", () => {
    const text = [
      "草稿已经整理好了：",
      "",
      "```draft",
      "标题：会议通知",
      "明天上午十点开会。",
      "```",
      "",
      "你可以直接发送。",
      "",
      "[打开日程](/schedule)",
    ].join("\n");

    const segments = splitBubbles(text);
    expect(segments.map((s) => s.kind)).toEqual([
      "text",
      "draft",
      "text",
      "text",
    ]);
    expect(segments[0]?.wide).toBe(false);
    expect(segments[0]?.joinBottom).toBeUndefined();
    expect(segments[1]?.title).toBe("会议通知");
    expect(segments[2]?.wide).toBe(false);
    expect(segments[2]?.joinTop).toBeUndefined();
    expect(segments[2]?.joinBottom).toBeUndefined();
  });

  test("doc triggers promote to full-column wide doc flow and stay locked", () => {
    expect(hasDocLayoutTriggers("# 第一章\n\n正文")).toBe(true);
    expect(hasDocLayoutTriggers("看代码：\n\n```ts\nconst x = 1;\n```")).toBe(
      true,
    );
    expect(
      hasDocLayoutTriggers("| 项目 | 状态 |\n| --- | --- |\n| 任务 | 完成 |"),
    ).toBe(true);
    expect(hasDocLayoutTriggers("- 第一项\n- 第二项")).toBe(true);
    expect(hasDocLayoutTriggers("第一句：\n\n> 中间引用段落")).toBe(true);
    expect(hasDocLayoutTriggers("一\n\n二\n\n三\n\n四")).toBe(true);
    expect(hasDocLayoutTriggers("字".repeat(250))).toBe(true);

    // Leading reply quote before a single short reply remains short chat bubble.
    const quotedReply = splitBubbles("> 周五几点开会？\n\n定在下午三点。");
    expect(quotedReply).toHaveLength(1);
    expect(quotedReply[0]?.wide).toBe(false);
    expect(quotedReply[0]?.quote).toBe("周五几点开会？");

    const lockedShort = planReplyBubbles("很短的一句话", {
      lockedDocFlow: true,
    });
    expect(lockedShort.mode).toBe("doc");
    expect(lockedShort.segments[0]?.wide).toBe(true);
  });

  test("reduceReplyLayout guarantees monotonic mode promotion & width lock per viewportEpoch", () => {
    let state = createInitialReplyLayoutState();
    expect(state).toEqual({
      mode: "pending",
      lockedWidthPx: null,
      viewportEpoch: 0,
    });

    state = reduceReplyLayout(state, {
      hasVisibleText: true,
      hasDocTriggers: false,
      measuredWidthPx: 148,
    });
    expect(state).toEqual({
      mode: "bubble",
      lockedWidthPx: 148,
      viewportEpoch: 0,
    });

    // Narrower measurement in the same epoch cannot shrink lockedWidthPx.
    state = reduceReplyLayout(state, {
      hasVisibleText: true,
      hasDocTriggers: false,
      measuredWidthPx: 110,
    });
    expect(state.lockedWidthPx).toBe(148);

    // Wider measurement grows monotonically.
    state = reduceReplyLayout(state, {
      hasVisibleText: true,
      hasDocTriggers: false,
      measuredWidthPx: 264,
    });
    expect(state.lockedWidthPx).toBe(264);

    // Viewport change resets lockedWidthPx and increments epoch without downgrading mode.
    state = reduceReplyLayout(state, {
      hasVisibleText: true,
      hasDocTriggers: false,
      viewportChanged: true,
      measuredWidthPx: 190,
    });
    expect(state).toEqual({
      mode: "bubble",
      lockedWidthPx: 190,
      viewportEpoch: 1,
    });

    // Doc promotion is irreversible across subsequent non-doc or viewport events.
    state = reduceReplyLayout(state, {
      hasVisibleText: true,
      hasDocTriggers: true,
    });
    expect(state.mode).toBe("doc");
    expect(state.lockedWidthPx).toBeNull();

    state = reduceReplyLayout(state, {
      hasVisibleText: true,
      hasDocTriggers: false,
      viewportChanged: true,
      measuredWidthPx: 120,
    });
    expect(state.mode).toBe("doc");
    expect(state.viewportEpoch).toBe(2);
  });
});

describe("BotBubbles rendering tiers & cards", () => {
  test("short 2-beat chat renders fit-content bubble surface with joinTop/joinBottom", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.BotBubbles, {
          streaming: false,
          text: "先看这一句。\n\n再补充第二句。",
        }),
      ),
    );

    const bubbles = Array.from(
      view.container.querySelectorAll<HTMLElement>('[data-slot="bubble"]'),
    );
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]?.dataset.bubbleTier).toBe("short");
    expect(bubbles[0]?.dataset.joinBottom).toBe("true");
    expect(bubbles[0]?.dataset.joinTop).toBeUndefined();
    expect(bubbles[1]?.dataset.bubbleTier).toBe("short");
    expect(bubbles[1]?.dataset.joinTop).toBe("true");
    expect(bubbles[1]?.dataset.joinBottom).toBeUndefined();

    const contents = Array.from(
      view.container.querySelectorAll<HTMLElement>(
        '[data-slot="bubble-content"]',
      ),
    );
    expect(contents.every((el) => el.dataset.surface === "bubble")).toBe(true);
  });

  test("doc mode renders full-column bubble with non-bare bubble surface on pure canvas", () => {
    document.documentElement.setAttribute("data-canvas", "pure");
    const view = render(
      h(
        Providers,
        null,
        h(
          "div",
          { className: "a-monolith" },
          h(ui.BotBubbles, {
            streaming: false,
            text: "## 阶段总结\n\n正文保持在全列宽 Bot 气泡里，严禁裸铺。",
          }),
        ),
      ),
    );

    const bubble = view.container.querySelector<HTMLElement>(
      '[data-slot="bubble"]',
    );
    const content = view.container.querySelector<HTMLElement>(
      '[data-slot="bubble-content"]',
    );
    expect(bubble?.dataset.bubbleTier).toBe("doc");
    expect(bubble?.classList.contains("chat-doc-flow")).toBe(true);
    expect(content?.dataset.surface).toBe("bubble");
    expect(content?.dataset.surface).not.toBe("bare");
  });

  test("streaming promotion from bubble to doc never downgrades back to bubble", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.BotBubbles, { streaming: true, text: "先回复你一句。" }),
      ),
    );
    expect(
      view.container.querySelector<HTMLElement>(".chat-bubbles")?.dataset
        .layoutMode,
    ).toBe("bubble");

    view.rerender(
      h(
        Providers,
        null,
        h(ui.BotBubbles, { streaming: true, text: "# 详情方案\n\n正文内容。" }),
      ),
    );
    expect(
      view.container.querySelector<HTMLElement>(".chat-bubbles")?.dataset
        .layoutMode,
    ).toBe("doc");

    view.rerender(
      h(
        Providers,
        null,
        h(ui.BotBubbles, { streaming: false, text: "回到简短文本。" }),
      ),
    );
    expect(
      view.container.querySelector<HTMLElement>(".chat-bubbles")?.dataset
        .layoutMode,
    ).toBe("doc");
  });

  test("directive cards render standalone with semantic icon block and zero outer bubble wrapper", () => {
    const md = [
      "```draft",
      "标题：周报邮件",
      "本周完成了自适应气泡改造。",
      "```",
      "",
      "```doc",
      "标题：改造说明",
      "这是文档摘要内容。",
      "```",
    ].join("\n");

    const view = render(
      h(Providers, null, h(ui.BotBubbles, { streaming: false, text: md })),
    );

    const draftCard = view.getByTestId("chat-draft-card");
    const docCard = view.getByTestId("chat-doc-card");
    expect(draftCard.closest('[data-slot="bubble"]')).toBeNull();
    expect(docCard.closest('[data-slot="bubble"]')).toBeNull();
    expect(draftCard.querySelector(".chat-card-icon-draft")).not.toBeNull();
    expect(docCard.querySelector(".chat-card-icon-doc")).not.toBeNull();
  });
});

describe("GroupMessageRow embedded anti-double-bubble", () => {
  test("passes surfaceMode=embedded so inner prose stays bare inside outer bubble article", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.GroupMessageRow, {
          botIndexMap: new Map([["bot-1", 0]]),
          botNameMap: new Map([["bot-1", "Chisa"]]),
          bots: [{ id: "bot-1", name: "Chisa" }],
          isGoalDeliverable: false,
          markdownComps: {} as never,
          message: {
            id: "gm-1",
            channelId: "ch-1",
            ownerUserId: "u-1",
            threadId: "th-1",
            agentId: "bot-1",
            text: "群里一条短回复。",
            createdAt: "2026-12-09T01:00:00.000Z",
            status: "completed",
          },
          now: Date.now(),
        }),
      ),
    );

    const outerBubble = view.container.querySelector<HTMLElement>(
      'article[data-surface="bubble"]',
    );
    expect(outerBubble).not.toBeNull();

    const innerModeEl = outerBubble?.querySelector<HTMLElement>(
      ".chat-bubbles[data-surface-mode='embedded']",
    );
    expect(innerModeEl).not.toBeNull();

    const innerContent = outerBubble?.querySelector<HTMLElement>(
      '[data-slot="bubble-content"]',
    );
    expect(innerContent?.dataset.surface).toBe("bare");
    // No nested [data-surface="bubble"] inside the outer group bubble.
    expect(
      outerBubble?.querySelectorAll('[data-surface="bubble"]').length ?? 0,
    ).toBe(0);

    // Running without text renders embedded LiveStatusBubble inside outer bubble without nested frame.
    view.rerender(
      h(
        Providers,
        null,
        h(ui.GroupMessageRow, {
          botIndexMap: new Map([["bot-1", 0]]),
          botNameMap: new Map([["bot-1", "Chisa"]]),
          bots: [{ id: "bot-1", name: "Chisa" }],
          isGoalDeliverable: false,
          markdownComps: {} as never,
          message: {
            id: "gm-2",
            channelId: "ch-1",
            ownerUserId: "u-1",
            threadId: "th-1",
            agentId: "bot-1",
            text: "",
            createdAt: "2026-12-09T01:00:01.000Z",
            status: "running",
          },
          now: Date.now(),
        }),
      ),
    );
    const liveStatus = view.getByTestId("group-live-status");
    expect(
      liveStatus.querySelector<HTMLElement>('[data-slot="bubble-content"]')
        ?.dataset.surface,
    ).toBe("bare");
    expect(
      view.container.querySelectorAll('article [data-surface="bubble"]').length,
    ).toBe(0);
  });
});

describe("LiveStatusBubble behavior, dot placement & 800ms minimum dwell", () => {
  test("places 3 bouncing dots strictly after plain-Chinese label and hides raw tool names", () => {
    const view = render(
      h(
        Providers,
        null,
        h(ui.LiveStatusBubble, {
          active: true,
          label: "正在看你的问题…",
          stepCount: 2,
        }),
      ),
    );

    const bubble = view.getByTestId("live-status-bubble");
    const labelEl = bubble.querySelector<HTMLElement>(
      '[data-slot="live-status-label"]',
    );
    const dotsEl = bubble.querySelector<HTMLElement>(
      '[data-slot="live-status-dots"]',
    );
    const stepEl = bubble.querySelector<HTMLElement>(
      '[data-slot="live-status-step"]',
    );
    if (!labelEl || !dotsEl || !stepEl) {
      throw new Error("Expected live-status label, dots, and step elements");
    }

    expect(labelEl.textContent).toBe("正在看你的问题");
    expect(labelEl.textContent?.endsWith("…")).toBe(false);
    expect(dotsEl.querySelectorAll(".live-status-dot")).toHaveLength(3);
    expect(
      Boolean(
        labelEl.compareDocumentPosition(dotsEl) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(stepEl.textContent).toBe("第 2 步");

    // Step update with known tool uses describeWorkerStep; unknown tool falls back safely without leaking raw name.
    view.rerender(
      h(
        Providers,
        null,
        h(ui.LiveStatusBubble, {
          active: true,
          stepCount: 3,
          toolStep: { name: "web_search", args: { query: "天气" } },
        }),
      ),
    );
    expect(
      bubble.querySelector('[data-slot="live-status-label"]')?.textContent,
    ).toBe("正在搜索「天气」");

    view.rerender(
      h(
        Providers,
        null,
        h(ui.LiveStatusBubble, {
          active: true,
          stepCount: 4,
          toolStep: { name: "secret_internal_tool_xyz", args: {} },
        }),
      ),
    );
    const fallbackText =
      bubble.querySelector('[data-slot="live-status-label"]')?.textContent ??
      "";
    expect(fallbackText).toBe("正在处理");
    expect(fallbackText).not.toContain("secret_internal_tool_xyz");
  });

  test("enforces 800ms minimum dwell when deactivated early", async () => {
    expect(ui.LIVE_STATUS_MIN_DWELL_MS).toBe(800);
    let nowMs = 1000;
    let exited = false;
    const fakeNow = () => nowMs;

    const view = render(
      h(
        Providers,
        null,
        h(ui.LiveStatusBubble, {
          active: true,
          minDwellMs: 800,
          now: fakeNow,
          onExited: () => {
            exited = true;
          },
        }),
      ),
    );

    expect(view.queryByTestId("live-status-bubble")).not.toBeNull();

    // Turn becomes inactive after 150ms: bubble MUST stay mounted to prevent flicker.
    nowMs = 1150;
    view.rerender(
      h(
        Providers,
        null,
        h(ui.LiveStatusBubble, {
          active: false,
          minDwellMs: 800,
          now: fakeNow,
          onExited: () => {
            exited = true;
          },
        }),
      ),
    );

    expect(view.queryByTestId("live-status-bubble")).not.toBeNull();
    expect(exited).toBe(false);

    // Wait for the remaining 650ms window to finish cleanly.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 720));
    });

    await waitFor(() => {
      expect(view.queryByTestId("live-status-bubble")).toBeNull();
    });
    expect(exited).toBe(true);
  });
});

describe("ReplyGuide reading directory, keyboard, Escape focus return & fallback", () => {
  function LongReplyHarness({
    withHeadings,
    forceVisible = true,
  }: {
    withHeadings: boolean;
    forceVisible?: boolean;
  }) {
    const containerRef = useRef<HTMLDivElement>(null);
    return h(
      "div",
      { className: "chat-bubbles", ref: containerRef },
      h(ui.ReplyGuide, {
        containerRef,
        enabled: true,
        forceVisible,
      }),
      h(
        "div",
        { className: "chat-doc-flow" },
        h(
          "div",
          { "data-slot": "bubble-content" },
          withHeadings
            ? [
                h("h1", { key: "h1" }, "总览背景"),
                h("p", { key: "p1" }, "第一段详细分析内容。"),
                h("h2", { key: "h2" }, "关键指标"),
                h("p", { key: "p2" }, "第二段详细指标说明。"),
                h("h3", { key: "h3" }, "落地建议"),
                h("p", { key: "p3" }, "第三段建议内容。"),
              ]
            : [
                h(
                  "p",
                  { key: "p1" },
                  "无标题时的第一段较长说明文字用于目录兜底。",
                ),
                h(
                  "p",
                  { key: "p2" },
                  "无标题时的第二段较长说明文字用于目录兜底。",
                ),
              ],
        ),
      ),
    );
  }

  test("extracts h1-h3 headings, supports Arrow/Escape focus return, honors reduced motion, and does not hijack scroll", async () => {
    document.documentElement.setAttribute("data-a11y-motion", "reduce");
    const scrollCalls: ScrollToOptions[] = [];
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (
      this: HTMLElement,
      opts?: boolean | ScrollIntoViewOptions,
    ) {
      if (typeof opts === "object" && opts) scrollCalls.push(opts);
    };

    try {
      const view = render(
        h(Providers, null, h(LongReplyHarness, { withHeadings: true })),
      );

      // No autonomous scroll calls on initial mount.
      expect(scrollCalls).toHaveLength(0);

      const guide = view.getByTestId("reply-guide");
      const capsule = guide.querySelector<HTMLElement>(".reply-guide-capsule");
      expect(capsule?.dataset.surface).toBe("elevated");
      expect(guide.textContent).toContain("回到开头");
      const dirBtn = view.getByRole("button", { name: "目录 · 3" });

      fireEvent.click(dirBtn);
      const menu = view.getByRole("menu", { name: "回复目录" });
      expect(menu.dataset.surface).toBe("elevated");
      const items = view.getAllByRole("menuitem");
      expect(items.map((el) => el.textContent)).toEqual([
        "总览背景",
        "关键指标",
        "落地建议",
      ]);

      // ArrowDown moves focus cleanly and Escape closes + returns focus to trigger button.
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(items[1]);

      fireEvent.keyDown(menu, { key: "Escape" });
      expect(view.queryByRole("menu", { name: "回复目录" })).toBeNull();
      expect(document.activeElement).toBe(dirBtn);

      // Re-open and click an anchor -> honors reduced motion ("auto") on explicit user jump.
      fireEvent.click(dirBtn);
      const targetAnchor = view.getAllByRole("menuitem")[1];
      if (!targetAnchor) throw new Error("Missing target menuitem anchor");
      fireEvent.click(targetAnchor);
      expect(scrollCalls.length).toBeGreaterThanOrEqual(1);
      expect(scrollCalls.at(-1)?.behavior).toBe("auto");
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  test("falls back to jumpable paragraph anchors when reply has no headings", () => {
    const view = render(
      h(Providers, null, h(LongReplyHarness, { withHeadings: false })),
    );

    const dirBtn = view.getByRole("button", { name: "目录 · 2" });
    fireEvent.click(dirBtn);
    const items = view.getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.dataset.level).toBe("p");
  });
});

describe("DecisionCard & DecisionOptionGroup circular pills", () => {
  test("renders 36px semantic icon block, inset slot, circular .pq-radio indicator, and settled single row", () => {
    let picked = "";
    const view = render(
      h(
        Providers,
        null,
        h(
          ui.DecisionCard,
          {
            icon: h("span", null, "?"),
            settled: false,
            title: "选择运行方式",
          },
          h(
            ui.DecisionInsetSlot,
            null,
            h(ui.DecisionOptionGroup, {
              ariaLabel: "运行选项",
              onSelect: (v) => {
                picked = v;
              },
              options: [
                { value: "fast", label: "快速模式" },
                { value: "full", label: "完整分析" },
              ],
              selectedValues: new Set(["fast"]),
            }),
          ),
        ),
      ),
    );

    const card = view.getByTestId("decision-card");
    expect(card.dataset.surface).toBe("bubble");
    expect(card.querySelector(".decision-icon")).not.toBeNull();
    expect(card.querySelector(".decision-inset-slot")).not.toBeNull();

    const pills = card.querySelectorAll<HTMLButtonElement>(".pq-pill");
    expect(pills).toHaveLength(2);
    expect(pills[0]?.querySelector(".pq-radio")).not.toBeNull();
    expect(pills[0]?.dataset.selected).toBe("true");
    const secondPill = pills[1];
    if (!secondPill) throw new Error("Missing second option pill");
    fireEvent.click(secondPill);
    expect(picked).toBe("full");

    view.rerender(
      h(
        Providers,
        null,
        h(ui.DecisionCard, {
          icon: h("span", null, "✓"),
          settled: true,
          settledSummary: "已选择 快速模式",
          title: "选择运行方式",
        }),
      ),
    );

    const settledRow = view.getByTestId("decision-card");
    expect(settledRow.classList.contains("decision-settled-row")).toBe(true);
    expect(settledRow.dataset.settled).toBe("true");
  });
});

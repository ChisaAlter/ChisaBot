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
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { PendingQuestion } from "@/components/approvals/pending-question";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import { ConfirmRequestCard } from "@/components/chat/confirm-card";
import { DecisionCard } from "@/components/chat/decision-card";
import { ParallelTaskStrip } from "@/components/chat/parallel-task-strip";
import { ReplyQuote, jumpToQuotedMessage } from "@/components/chat/reply-quote";
import { TurnTimeline, TurnTimelineNode } from "@/components/chat/turn-timeline";
import { LinkCardStack } from "@/components/rich-previews/link-card";
import { ImagePile } from "@/components/rich-previews/rich-previews";
import { InlineMediaCard } from "@/lib/conversations/chat-file-tools";
import { SignInCard } from "@/lib/conversations/sign-in-tool";
import {
  applyInboxState,
  normalizeInboxTriage,
  queuedFor,
  restoredInboxTriageFor,
} from "@/lib/conversations/thread-inbox";
import type { ParallelTaskSummary } from "../../shared/interaction-protocol";
import { settleReactWork } from "./settle-react-work";

const originalFetch = globalThis.fetch;

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3000/" });
  }
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(async () => {
  cleanup();
  await settleReactWork();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

const srcDir = path.join(import.meta.dir, "../src");
const readSrc = (rel: string) =>
  readFileSync(path.join(srcDir, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("GalleryDeck 2–3 张卡片悬停 / 聚焦 / 方向键置顶（ImagePile & LinkCardStack）", () => {
  test("ImagePile 3 张图片悬停、键盘聚焦与左右方向键切换 is-front / is-left / is-right", () => {
    const view = render(
      <ImagePile
        images={[
          { src: "/api/attachments/img-1", name: "one.png" },
          { src: "/api/attachments/img-2", name: "two.png" },
          { src: "/api/attachments/img-3", name: "three.png" },
        ]}
      />,
    );

    const deck = view.container.querySelector(".gallery-deck.is-images");
    expect(deck).not.toBeNull();
    const cards = Array.from(
      view.container.querySelectorAll<HTMLElement>(".gallery-deck-card"),
    );
    expect(cards).toHaveLength(3);

    // 悬停第一张：第 0 张置顶 is-front，右侧两张分别 is-right / is-right is-far
    fireEvent.mouseEnter(cards[0]!);
    expect(deck?.getAttribute("data-active")).toBe("0");
    expect(cards[0]?.className).toContain("is-front");
    expect(cards[1]?.className).toContain("is-right");
    expect(cards[2]?.className).toContain("is-far");

    // 鼠标移出后平滑回归默认态
    fireEvent.mouseLeave(deck!);
    expect(deck?.getAttribute("data-active")).toBeNull();

    // 键盘聚焦第 0 张按钮，按 ArrowRight 切到第 1 张，按 ArrowLeft 回到第 0 张
    const buttons = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>(".rp-pile-card"),
    );
    expect(buttons).toHaveLength(3);
    fireEvent.focus(buttons[0]!);
    expect(deck?.getAttribute("data-active")).toBe("0");

    fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
    expect(deck?.getAttribute("data-active")).toBe("1");
    expect(cards[1]?.className).toContain("is-front");
    expect(cards[0]?.className).toContain("is-left");
    expect(cards[2]?.className).toContain("is-right");

    fireEvent.keyDown(buttons[1]!, { key: "ArrowLeft" });
    expect(deck?.getAttribute("data-active")).toBe("0");
    expect(cards[0]?.className).toContain("is-front");
  });

  test("LinkCardStack 2–3 张卡片悬停、聚焦与方向键置顶", () => {
    const view = render(
      <LinkCardStack
        items={[
          {
            url: "https://example.com/a",
            title: "文档 A",
            site: "example.com",
            image: "https://example.com/a.png",
          },
          {
            url: "https://example.com/b",
            title: "文档 B",
            site: "example.com",
            image: "https://example.com/b.png",
          },
          {
            url: "https://example.com/c",
            title: "文档 C",
            site: "example.com",
            image: "https://example.com/c.png",
          },
        ]}
      />,
    );

    const track = view.container.querySelector(".gallery-deck.is-links");
    expect(track).not.toBeNull();
    const cards = Array.from(
      view.container.querySelectorAll<HTMLElement>(".lc-item.gallery-deck-card"),
    );
    expect(cards).toHaveLength(3);

    // 悬停第 2 张置顶（经由可交互卡片元素触发指针进入）
    const links = Array.from(
      view.container.querySelectorAll<HTMLAnchorElement>("a.lc-card"),
    );
    expect(links).toHaveLength(3);
    fireEvent.mouseOver(links[2]!);
    expect(track?.getAttribute("data-active")).toBe("2");
    expect(cards[2]?.className).toContain("is-front");
    expect(cards[1]?.className).toContain("is-left");
    expect(cards[0]?.className).toContain("is-far");

    // 键盘聚焦 + ArrowRight 循环到第 0 张
    fireEvent.focus(links[2]!);
    fireEvent.keyDown(links[2]!, { key: "ArrowRight" });
    expect(track?.getAttribute("data-active")).toBe("0");
    expect(cards[0]?.className).toContain("is-front");

    // 悬停与焦点双态分离：鼠标移出容器不清除当前键盘聚焦置顶态，仅失焦后清除
    fireEvent.mouseLeave(view.getByTestId("link-cards"));
    expect(track?.getAttribute("data-active")).toBe("0");
    fireEvent.blur(view.getByTestId("link-cards"));
    expect(track?.getAttribute("data-active")).toBeNull();
  });
});

describe("ReplyQuote 无左彩条 + 滚回 is-quote-flash", () => {
  test("ReplyQuote 使用 inset 无左彩条样式，点击滚回原消息并叠加 is-quote-flash", () => {
    const timelineCss = readSrc("components/chat/turn-timeline.css");
    const pillRule = /\.reply-quote-pill\s*\{([^}]*)\}/.exec(timelineCss)?.[1] ?? "";
    expect(pillRule).toContain("border: 1px solid var(--inset-border)");
    expect(pillRule).not.toMatch(/border-left:\s*[2-9]px/);
    expect(timelineCss).toContain(".is-quote-flash");

    let scrolled = false;
    const view = render(
      <div>
        <div data-message-id="orig-1">
          <div data-slot="bubble-content">{"请先核对生产环境配置"}</div>
        </div>
        <ReplyQuote
          excerpt="请先核对生产环境配置"
          label="回复你"
          targetMessageId="orig-1"
        />
      </div>,
    );

    const targetRow = view.container.querySelector('[data-message-id="orig-1"]') as HTMLElement;
    targetRow.scrollIntoView = () => {
      scrolled = true;
    };

    const quoteBtn = view.getByTestId("reply-quote");
    expect(quoteBtn.getAttribute("data-surface")).toBe("inset");
    expect(quoteBtn.querySelector(".reply-quote-elbow")).not.toBeNull();
    fireEvent.click(quoteBtn);

    expect(scrolled).toBe(true);
    const bubbleContent = targetRow.querySelector('[data-slot="bubble-content"]');
    expect(bubbleContent?.classList.contains("is-quote-flash")).toBe(true);
    expect(jumpToQuotedMessage("missing-id")).toBe(false);
  });
});

describe("ParallelTaskStrip 展开 / 定位 / 停止", () => {
  test("默认 32px 收起，展开后支持点击原话定位与单独停止（含防连点）", async () => {
    const jumped: string[] = [];
    const stopped: string[] = [];
    let finishStop!: () => void;
    const tasks: ParallelTaskSummary[] = [
      {
        id: "task-1",
        title: "核对日志告警",
        status: "running",
        step: "正在分析最近 30 分钟错误栈",
        originMessageId: "u-log",
        originMessageExcerpt: "顺便帮我查下日志告警",
        canStop: true,
      },
      {
        id: "task-2",
        title: "整理周报草稿",
        status: "waiting",
        step: "等待确认输出格式",
        originMessageId: "u-report",
        originMessageExcerpt: "再整理一份本周周报",
        canStop: true,
      },
      {
        id: "task-done",
        title: "已完成任务不应展示",
        status: "done",
        canStop: false,
      },
    ];

    const view = render(
      <ParallelTaskStrip
        onJumpToMessage={(id) => jumped.push(id)}
        onStopTask={(id) =>
          new Promise<void>((resolve) => {
            stopped.push(id);
            finishStop = resolve;
          })
        }
        tasks={tasks}
      />,
    );

    const strip = view.getByTestId("parallel-task-strip");
    expect(strip.getAttribute("data-open")).toBe("false");
    expect(strip.textContent).toContain("2 个任务并行推进中");
    expect(view.queryByTestId("parallel-task-item-task-1")).toBeNull();

    // 展开后可见两条活跃任务，不包含已完成任务
    fireEvent.click(view.getByTestId("parallel-task-strip-toggle"));
    expect(strip.getAttribute("data-open")).toBe("true");
    expect(view.getByTestId("parallel-task-item-task-1")).toBeTruthy();
    expect(view.getByTestId("parallel-task-item-task-2")).toBeTruthy();
    expect(view.queryByTestId("parallel-task-item-task-done")).toBeNull();

    // 点击「原话」定位
    fireEvent.click(view.getByTestId("parallel-task-jump-task-1"));
    expect(jumped).toEqual(["u-log"]);

    // 点击「停止」进入禁用态，防连点重复触发
    const stopBtn = view.getByTestId(
      "parallel-task-stop-task-1",
    ) as HTMLButtonElement;
    fireEvent.click(stopBtn);
    expect(stopBtn.disabled).toBe(true);
    expect(stopBtn.textContent).toContain("停止中…");
    fireEvent.click(stopBtn);
    expect(stopped).toEqual(["task-1"]);

    await act(async () => {
      finishStop();
      await settleReactWork();
    });
    expect(stopBtn.disabled).toBe(false);
  });
});

describe("TurnTimeline 30px 恒高默认收起与按需 DOM", () => {
  test("CSS 声明 30px 恒高 Trigger；默认收起时零详情 DOM，点击展开后再挂载子节点", () => {
    const timelineCss = readSrc("components/chat/turn-timeline.css");
    expect(timelineCss).toMatch(/\.tl-header-row\s*\{[^}]*height:\s*30px/);
    expect(timelineCss).toMatch(/\.tl-trigger\s*\{[^}]*height:\s*30px/);

    const view = render(
      <TurnTimeline
        bodyTestId="tl-body-lazy"
        summary="已完成 2 步"
        triggerTestId="tl-trigger-lazy"
        turnKey="unified-lazy-1"
      >
        <TurnTimelineNode testId="tl-lazy-node" title="搜索文档">
          <div data-testid="tl-heavy-detail">{"详细日志内容"}</div>
        </TurnTimelineNode>
      </TurnTimeline>,
    );

    const trigger = view.getByTestId("tl-trigger-lazy");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByTestId("tl-heavy-detail")).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(view.getByTestId("tl-heavy-detail").textContent).toBe("详细日志内容");
    expect(view.getByTestId("tl-lazy-node").querySelector(".tl-rail-anchor")).not.toBeNull();
  });
});

describe("DecisionCard 后台来源标头 .decision-origin-row 与 PendingQuestion 多选", () => {
  test("DecisionCard 渲染无彩条 .decision-origin-row 并支持点击回跳原消息", () => {
    const jumped: string[] = [];
    const view = render(
      <DecisionCard
        onJumpOrigin={(id) => jumped.push(id)}
        originTaskTitle="检查生产监控"
        replyToExcerpt="看看内存和网卡峰值"
        replyToMessageId="u-monitor"
        title="允许读取监控面板"
        tone="warn"
      />,
    );

    const origin = view.getByTestId("decision-origin-row");
    expect(origin.className).toContain("decision-origin-row");
    expect(origin.textContent).toContain("来自后台任务");
    expect(origin.textContent).toContain("检查生产监控");
    expect(origin.textContent).toContain("看看内存和网卡峰值");

    const jumpBtn = origin.querySelector("button.decision-origin-jump") as HTMLButtonElement;
    expect(jumpBtn).not.toBeNull();
    fireEvent.click(jumpBtn);
    expect(jumped).toEqual(["u-monitor"]);
  });

  test("PendingQuestion 多选字段使用 [data-selected='true'] 与 [aria-pressed='true'] 强语义状态", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    client.setQueryData(["agents"], [{ id: "bot-1", name: "小千" }]);
    client.setQueryData(["approvals"], {
      enabled: true,
      requests: [],
      rules: [],
      teamRules: [],
      questions: [
        {
          id: "q-multi-1",
          channelId: "chan-multi",
          botId: "bot-1",
          question: "需要导出哪些报表？",
          why: "确认导出维度",
          fields: [
            {
              id: "reports",
              type: "multiselect",
              label: "报表类型",
              required: true,
              options: ["日报", "周报", "月报"],
            },
          ],
          createdAt: new Date().toISOString(),
        },
      ],
    });

    const view = render(
      <QueryClientProvider client={client}>
        <PendingQuestion channelId="chan-multi" />
      </QueryClientProvider>,
    );

    const daily = view.getByRole("button", { name: "日报" });
    const weekly = view.getByRole("button", { name: "周报" });
    expect(daily.getAttribute("data-selected")).toBeNull();
    expect(daily.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(daily);
    fireEvent.click(weekly);
    expect(daily.getAttribute("data-selected")).toBe("true");
    expect(daily.getAttribute("aria-pressed")).toBe("true");
    expect(weekly.getAttribute("data-selected")).toBe("true");
    expect(weekly.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("SignInCard 完整卡片壳、InlineMediaCard 独立 16px 卡片与语义样式护栏", () => {
  test("SignInCard 渲染完整 DecisionCard 卡片壳（而非孤立裸按钮），登录后收起为 inset 单行", () => {
    const view = render(
      <SignInCard
        outcome={{}}
        reason="需要登录后拉取账单明细"
        requestId="req-login-1"
        running
        site="https://billing.example.com"
      />,
    );

    const card = view.getByTestId("sign-in-card");
    expect(card.className).toContain("decision-card");
    expect(card.getAttribute("data-surface")).toBe("bubble");
    expect(card.textContent).toContain("登录到 https://billing.example.com");
    expect(card.textContent).toContain("打开私有登录");

    view.rerender(
      <SignInCard
        outcome={{ ok: true, signedIn: true, result: "登录会话已保存" }}
        running={false}
        site="https://billing.example.com"
      />,
    );
    const settled = view.getByTestId("sign-in-card");
    expect(settled.className).toContain("decision-settled-row");
    expect(settled.getAttribute("data-surface")).toBe("inset");
    expect(settled.textContent).toContain("已登录 https://billing.example.com");
  });

  test("InlineMediaCard 使用独立 .rp-media-card（16px 圆角而非 999px 胶囊）并支持 audio/video 播放", () => {
    const styles = readSrc("styles.css");
    const mediaRule = /\.rp-media-card\s*\{([^}]*)\}/.exec(styles)?.[1] ?? "";
    expect(mediaRule).toMatch(/border-radius:\s*16px/);
    expect(mediaRule).not.toContain("999px");

    const audioView = render(
      <InlineMediaCard
        kind="audio"
        mimeType="audio/mpeg"
        name="briefing.mp3"
        size={128_000}
        url="/api/chat-files/cf-audio-1"
      />,
    );
    const audioCard = audioView.getByTestId("audio-tool-card");
    expect(audioCard.className).toContain("rp-media-card");
    expect(audioCard.className).not.toContain("rp-file");
    expect(audioCard.getAttribute("data-surface")).toBe("control");
    expect(audioCard.querySelector("audio")?.getAttribute("src")).toBe(
      "/api/chat-files/cf-audio-1",
    );

    const videoView = render(
      <InlineMediaCard
        kind="video"
        mimeType="video/mp4"
        name="demo.mp4"
        url="/api/chat-files/cf-video-1"
      />,
    );
    const videoCard = videoView.getByTestId("video-tool-card");
    expect(videoCard.className).toContain("rp-media-card");
    expect(videoCard.querySelector("video")?.getAttribute("src")).toBe(
      "/api/chat-files/cf-video-1",
    );
  });

  test("perm-chip.is-full 具备独立语义警示色（--sem-warn / --sem-warn-soft）", () => {
    const styles = readSrc("styles.css");
    const fullRule = /\.perm-chip\.is-full\s*\{([^}]*)\}/.exec(styles)?.[1] ?? "";
    expect(fullRule).toContain("var(--sem-warn-soft)");
    expect(fullRule).toContain("var(--sem-warn)");
  });

  test("perf-noblur.css 豁免 .a-monolith 连体舞台无框流与壳体通道，不画硬框也不遗留透明块", () => {
    const perfCss = readSrc("perf-noblur.css");
    expect(perfCss).toContain(
      ".a-monolith .glass-main .chat-doc-flow > [data-slot=\"bubble-content\"]",
    );
    expect(perfCss).toContain(
      ".a-monolith:is([data-surface], .a-monolith.a-monolith)",
    );
    expect(perfCss).toContain(
      "background: var(--chrome-bg, var(--surface-solid-panel));",
    );
  });

  test("CopyMessage 使用固定 14px 图标槽 .icon-slot-14 原位切换 ✓，彻底废除 .btn-labels 4 字死白", async () => {
    const styles = readSrc("styles.css");
    expect(styles).toMatch(/\.icon-slot-14\s*\{[^}]*width:\s*14px[^}]*height:\s*14px/);

    const origClipboard = navigator.clipboard;
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copiedTexts.push(value);
        },
      },
    });

    try {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const messages: Message[] = [
        { id: "u-copy", role: "user", content: "总结一下" },
        { id: "a-copy", role: "assistant", content: "这是需要复制的正文内容。" },
      ];
      const view = render(
        <QueryClientProvider client={client}>
          <ChatTranscript busy={false} messages={messages} scrollKey="copy-1" />
        </QueryClientProvider>,
      );

      const copyBtn = view.getByRole("button", { name: "复制回答" });
      expect(copyBtn.querySelector(".icon-slot-14")).not.toBeNull();
      expect(copyBtn.querySelector(".btn-labels")).toBeNull();
      expect(copyBtn.textContent).toBe("复制");

      fireEvent.click(copyBtn);
      await waitFor(() => {
        expect(copiedTexts).toEqual(["这是需要复制的正文内容。"]);
        expect(copyBtn.className).toContain("is-copied");
        expect(copyBtn.textContent).toBe("已复制");
      });
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: origClipboard,
      });
    }
  });

  test("#3 & #6 & #7：delegated 收件箱恢复不拼装重复气泡、严格按 committedAction 展示文案且纠偏受 overrideEligible 与过期门控", () => {
    const threadId = "triage-recovery-thread";
    const futureExpiry = Date.now() + 30_000;
    const pastExpiry = Date.now() - 5_000;

    applyInboxState(threadId, {
      running: true,
      items: [
        {
          id: "msg-delegated-1",
          messageId: "msg-delegated-1",
          status: "delegated",
          kind: "message",
          workerId: "worker-parallel-1",
          workerTitle: "整理周报数据",
          triage: {
            committedAction: "delegated_parallel",
            safeBoundaryRequired: true,
            overrideEligible: true,
            overrideAction: "switch_to_revision",
            overrideExpiresAt: futureExpiry,
            workerId: "worker-parallel-1",
            workerTitle: "整理周报数据",
          },
          message: { content: "顺便帮我整理周报数据" },
        },
        {
          id: "msg-expired-override",
          status: "queued",
          kind: "message",
          triage: {
            committedAction: "safe_boundary_revision",
            overrideEligible: true,
            overrideAction: "switch_to_parallel",
            overrideExpiresAt: pastExpiry,
          },
          message: { content: "改一下配色" },
        },
      ],
    });

    // delegated 项绝不进入本地气泡队列，避免刷新后双影或主回合结束重复发送
    const queued = queuedFor(threadId);
    expect(queued.some((item) => item.id === "msg-delegated-1")).toBe(false);
    expect(queued.some((item) => item.id === "msg-expired-override")).toBe(true);

    const restored = restoredInboxTriageFor(threadId);
    const parallelInfo = restored.get("msg-delegated-1");
    expect(parallelInfo?.status).toBe("parallel");
    expect(parallelInfo?.reason).toContain("整理周报数据");
    expect(parallelInfo?.reason).not.toContain("步骤边界");
    expect(parallelInfo?.canOverride).toBe(true);
    expect(parallelInfo?.recommendedOverride).toBe("switch_to_revision");

    const expiredInfo = restored.get("msg-expired-override");
    expect(expiredInfo?.status).toBe("revision");
    expect(expiredInfo?.reason).toBe("已切入当前步骤边界 · 修订当前任务");
    expect(expiredInfo?.canOverride).toBe(false);

    // overrideEligible !== true 时，即使 lowConfidence=true 也不得展示死按钮
    const locked = normalizeInboxTriage("msg-locked", {
      committedAction: "steer_cut",
      lowConfidence: true,
      overrideEligible: false,
      suggestedOverride: "switch_to_parallel",
    });
    expect(locked?.reason).toBe("已切入当前回复 · 修订当前任务");
    expect(locked?.canOverride).toBe(false);
  });

  test("#9：ConfirmRequestCard 与 PendingQuestion 消费读取模型中的后台来源归属标头", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/approvals")) {
        return new Response(
          JSON.stringify({
            enabled: true,
            requests: [],
            rules: [],
            teamRules: [],
            questions: [
              {
                id: "q-bg-1",
                botId: "bot-1",
                threadId: "thread-bg",
                channelId: "ch-bg",
                question: "是否同步重启生产队列？",
                why: "监控告警检测到堆积",
                createdAt: new Date().toISOString(),
                originTaskId: "worker-mon-1",
                originTaskTitle: "检查服务器监控",
                replyToMessageId: "user-msg-bg-1",
                replyToExcerpt: "顺便帮我查一下服务器监控",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const confirmView = render(
        <QueryClientProvider client={client}>
          <ConfirmRequestCard
            request={{
              id: "cf-bg-1",
              agentId: "bot-1",
              threadId: "thread-bg",
              toolCallId: "tc-1",
              category: "device",
              tool: "computer_run",
              title: "执行磁盘清理脚本",
              target: "/var/log",
              details: [],
              status: "pending",
              decidedVia: null,
              createdAt: new Date().toISOString(),
              decidedAt: null,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              originTaskId: "worker-clean-1",
              originTaskTitle: "磁盘巡检",
              replyToMessageId: "user-msg-clean-1",
              replyToExcerpt: "帮我看看磁盘空间",
            }}
            threadId="thread-bg"
          />
          <PendingQuestion channelId="ch-bg" />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        const origins = confirmView.getAllByTestId("decision-origin-row");
        expect(origins.length).toBe(2);
        const joined = origins.map((el) => el.textContent ?? "").join("\n");
        expect(joined).toContain("磁盘巡检");
        expect(joined).toContain("帮我看看磁盘空间");
        expect(joined).toContain("检查服务器监控");
        expect(joined).toContain("顺便帮我查一下服务器监控");
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("#14：ReplyQuote 无目标时不渲染误导空按钮，且 jumpToQuotedMessage 严格 ID 优先", () => {
    const view = render(
      <div>
        <div data-testid="chat-transcript">
          <div data-message-id="m-dup-1">重复文本原话</div>
          <div data-message-id="m-dup-2">重复文本原话</div>
        </div>
        <ReplyQuote excerpt="找不到对应 ID 的旧引用" label="引用" />
        <ReplyQuote
          excerpt="重复文本原话"
          label="回复"
          targetMessageId="m-dup-1"
          testId="reply-quote-by-id"
        />
      </div>,
    );

    // 无 targetMessageId 且未开启受控回退时渲染静态 div，绝不渲染点击无反应的空目标按钮
    const staticQuote = view.getByTestId("reply-quote");
    expect(staticQuote.tagName).toBe("DIV");
    expect(staticQuote.className).toContain("is-static");

    // 传入精确 targetMessageId 时，即使后续存在相同文本也必须精准命中 m-dup-1
    expect(
      jumpToQuotedMessage("m-dup-1", { excerpt: "重复文本原话" }),
    ).toBe(true);
    const firstRow = view.container.querySelector('[data-message-id="m-dup-1"]');
    const secondRow = view.container.querySelector('[data-message-id="m-dup-2"]');
    expect(firstRow?.className).toContain("is-quote-flash");
    expect(secondRow?.className).not.toContain("is-quote-flash");
  });

  test("PRE_EXISTING + NIT：chat-prose.css 壁纸画布保留阅读面，且 GalleryDeck 鼠标移出不清除键盘焦点置顶态", () => {
    const chatProseCss = readFileSync(
      path.join(import.meta.dir, "../src/styles/chat-prose.css"),
      "utf8",
    );
    expect(chatProseCss).toContain(
      'html:not([data-canvas="wallpaper"]):not([data-canvas="sky"])',
    );
    expect(chatProseCss).toContain("border-radius: 18px;");
    expect(chatProseCss).toContain("padding: 16px 20px;");

    const view = render(
      <div>
        <ImagePile
          images={[
            { src: "https://example.com/a.png", name: "a.png" },
            { src: "https://example.com/b.png", name: "b.png" },
            { src: "https://example.com/c.png", name: "c.png" },
          ]}
        />
        <LinkCardStack
          items={[
            {
              url: "https://example.com/1",
              title: "链接一",
              site: "example.com",
              image: "https://example.com/1.png",
            },
            {
              url: "https://example.com/2",
              title: "链接二",
              site: "example.com",
              image: "https://example.com/2.png",
            },
            {
              url: "https://example.com/3",
              title: "链接三",
              site: "example.com",
              image: "https://example.com/3.png",
            },
          ]}
        />
      </div>,
    );

    const imgDeck = view.container.querySelector(".gallery-deck.is-images")!;
    const imgButtons = imgDeck.querySelectorAll<HTMLButtonElement>("button.rp-pile-card");
    fireEvent.focus(imgButtons[2]!);
    expect(imgDeck.getAttribute("data-active")).toBe("2");
    fireEvent.mouseLeave(imgDeck);
    // 鼠标移出后，键盘焦点仍在第 3 张卡，置顶态不得被清空
    expect(imgDeck.getAttribute("data-active")).toBe("2");

    const linkStack = view.getByTestId("link-cards");
    const linkTrack = linkStack.querySelector(".gallery-deck.is-links")!;
    const linkAnchors = linkStack.querySelectorAll<HTMLAnchorElement>("a.lc-card");
    expect(linkAnchors.length).toBe(3);
    fireEvent.focus(linkAnchors[2]!);
    expect(linkTrack.getAttribute("data-active")).toBe("2");
    fireEvent.mouseLeave(linkStack);
    expect(linkTrack.getAttribute("data-active")).toBe("2");
  });
});

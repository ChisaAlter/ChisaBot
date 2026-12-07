import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { memo, type ReactNode } from "react";
import {
  ChatTranscript,
  compactTurns,
  MessageTimestamp,
  sameAttachmentRow,
  sameTranscriptMessage,
} from "@/components/channels/chat-transcript";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import {
  formatAbsoluteTime,
  relativeClockStatus,
  resetRelativeClocksForTests,
} from "@/lib/relative-time";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3000/" });
  }
});

beforeEach(() => {
  jest.useRealTimers();
  resetRelativeClocksForTests();
});

afterEach(async () => {
  cleanup();
  jest.useRealTimers();
  resetRelativeClocksForTests();
  await settleReactWork();
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

function wrapTranscript(node: ReactNode, threadId = "th-ts") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      <ConversationScopeProvider agentId="bot-1" threadId={threadId}>
        {node}
      </ConversationScopeProvider>
    </QueryClientProvider>
  );
}

describe("MessageTimestamp leaf & shared clock isolation (CB-160)", () => {
  test("formatAbsoluteTime formats valid ISO and rejects invalid strings", () => {
    const iso = "2026-12-01T08:05:09.000Z";
    const formatted = formatAbsoluteTime(iso);
    expect(formatted.length).toBeGreaterThanOrEqual(16);
    expect(formatted).toContain("2026");
    expect(formatAbsoluteTime("")).toBe("");
    expect(formatAbsoluteTime("not-a-date")).toBe("");
  });

  test("renders relative time with local absolute title/aria-label/dateTime, and returns null when createdAt is missing or invalid", () => {
    const iso = new Date(Date.now() - 120_000).toISOString();
    const expectedAbs = formatAbsoluteTime(iso);

    const view = render(<MessageTimestamp createdAt={iso} />);
    const time = view.container.querySelector("time.chat-msg-time");
    expect(time).not.toBeNull();
    expect(time?.getAttribute("dateTime")).toBe(iso);
    expect(time?.getAttribute("title")).toBe(expectedAbs);
    expect(time?.textContent?.trim().length).toBeGreaterThan(0);

    const empty = render(<MessageTimestamp createdAt={undefined} />);
    expect(empty.container.innerHTML).toBe("");

    const bad = render(<MessageTimestamp createdAt="invalid-date" />);
    expect(bad.container.innerHTML).toBe("");
  });

  test("10 messages share a single 60s interval and clock ticks trigger 0 re-renders on outer memo rows", () => {
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const realDateNow = Date.now;
    let fakeNow = Date.parse("2026-12-01T12:05:00.000Z");
    const callbacks: Array<() => void> = [];
    let intervalCreations = 0;

    Date.now = () => fakeNow;
    globalThis.setInterval = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      if (ms === 60_000) {
        intervalCreations += 1;
        callbacks.push(() => fn());
      }
      return intervalCreations as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = (() => {}) as typeof clearInterval;

    try {
      const outerRenders = Array.from({ length: 10 }, () => 0);
      const OuterRow = memo(function OuterRow({
        index,
        createdAt,
      }: {
        index: number;
        createdAt: string;
      }) {
        outerRenders[index] = (outerRenders[index] ?? 0) + 1;
        return (
          <div data-row-index={index}>
            <MessageTimestamp createdAt={createdAt} />
          </div>
        );
      });

      const items = Array.from({ length: 10 }, (_, i) => ({
        index: i,
        createdAt: new Date(fakeNow - (i + 1) * 60_000).toISOString(),
      }));

      const view = render(
        <div>
          {items.map((item) => (
            <OuterRow
              createdAt={item.createdAt}
              index={item.index}
              key={item.index}
            />
          ))}
        </div>,
      );

      expect(intervalCreations).toBe(1);
      expect(relativeClockStatus(60_000)).toEqual({
        subscribers: 10,
        running: true,
      });
      const initialTexts = Array.from(
        view.container.querySelectorAll("time.chat-msg-time"),
      ).map((el) => el.textContent);
      expect(outerRenders).toEqual(Array.from({ length: 10 }, () => 1));

      // 推进共享 60s 时钟：10 个叶子文本同步更新，但 10 个外层 memo 行 0 次重渲染
      act(() => {
        fakeNow += 60_000;
        for (const tick of callbacks) tick();
      });

      const nextTexts = Array.from(
        view.container.querySelectorAll("time.chat-msg-time"),
      ).map((el) => el.textContent);
      expect(nextTexts).not.toEqual(initialTexts);
      expect(outerRenders).toEqual(Array.from({ length: 10 }, () => 1));

      view.unmount();
      expect(relativeClockStatus(60_000)).toEqual({
        subscribers: 0,
        running: false,
      });

      // 验证真实 ChatTranscript 10 条消息同样只共用 1 个 60s 定时器，且时钟调用点严格隔离在 MessageTimestampText 叶子组件内
      const transcriptMessages: Message[] = items.map((item) => ({
        id: `m-clock-${item.index}`,
        role: item.index % 2 === 0 ? "user" : "assistant",
        content: `消息 ${item.index}`,
        metadata: { createdAt: item.createdAt },
      })) as Message[];
      const transcriptView = render(
        wrapTranscript(
          <ChatTranscript
            messages={transcriptMessages}
            scrollKey="t-shared-clock"
          />,
        ),
      );
      expect(intervalCreations).toBe(2);
      expect(relativeClockStatus(60_000)).toEqual({
        subscribers: 10,
        running: true,
      });
      const beforeTranscriptTexts = Array.from(
        transcriptView.container.querySelectorAll("time.chat-msg-time"),
      ).map((el) => el.textContent);
      act(() => {
        fakeNow += 60_000;
        const latestTick = callbacks.at(-1);
        latestTick?.();
      });
      const afterTranscriptTexts = Array.from(
        transcriptView.container.querySelectorAll("time.chat-msg-time"),
      ).map((el) => el.textContent);
      expect(afterTranscriptTexts).not.toEqual(beforeTranscriptTexts);
      transcriptView.unmount();

      const transcriptSrc = readFileSync(
        path.join(
          import.meta.dir,
          "../src/components/channels/chat-transcript.tsx",
        ),
        "utf8",
      )
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      expect(transcriptSrc.match(/\buseRelativeNow\s*\(/g)).toHaveLength(1);
    } finally {
      Date.now = realDateNow;
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });
});

describe("memo comparators & ChatTranscript 1:1 timestamp layout (CB-160)", () => {
  test("sameTranscriptMessage and sameAttachmentRow return false when createdAt or showTimestamp changes", () => {
    const baseMsg = {
      delay: 0,
      role: "assistant" as const,
      text: "hello",
      messageId: "a1",
      createdAt: "2026-12-01T12:00:00.000Z",
      showActions: true,
      showTimestamp: true,
    };
    expect(sameTranscriptMessage(baseMsg, { ...baseMsg })).toBe(true);
    expect(
      sameTranscriptMessage(baseMsg, {
        ...baseMsg,
        createdAt: "2026-12-01T12:01:00.000Z",
      }),
    ).toBe(false);
    expect(
      sameTranscriptMessage(baseMsg, { ...baseMsg, createdAt: undefined }),
    ).toBe(false);
    expect(
      sameTranscriptMessage(baseMsg, { ...baseMsg, showTimestamp: false }),
    ).toBe(false);

    const baseAtt = {
      attachments: [
        {
          id: "u1:0",
          attachmentId: "att-1",
          url: "/api/attachments/att-1",
          modality: "document" as const,
        },
      ],
      createdAt: "2026-12-01T12:00:00.000Z",
      delay: 0,
      messageId: "u1",
      standalone: true,
    };
    expect(sameAttachmentRow(baseAtt, { ...baseAtt })).toBe(true);
    expect(
      sameAttachmentRow(baseAtt, {
        ...baseAtt,
        createdAt: "2026-12-01T12:05:00.000Z",
      }),
    ).toBe(false);
  });

  test("compactTurns footerAnchors anchors streaming assistant footer on first frame for 0px jump when streaming ends", () => {
    const tUser = "2026-12-01T12:00:00.000Z";
    const tBot = "2026-12-01T12:00:02.000Z";
    const messages: Message[] = [
      {
        id: "u1",
        role: "user",
        content: "写一段总结",
        metadata: { createdAt: tUser },
      } as Message,
      {
        id: "a1",
        role: "assistant",
        content: "正在输出第一句…",
        metadata: { createdAt: tBot },
      } as Message,
    ];

    const liveCompact = compactTurns(
      [
        {
          kind: "text",
          id: "u1",
          role: "user",
          text: "写一段总结",
          createdAt: tUser,
        },
        {
          kind: "text",
          id: "a1",
          role: "assistant",
          text: "正在输出第一句…",
          createdAt: tBot,
        },
      ],
      true,
      new Set(),
    );
    expect(liveCompact.footerAnchors.has("a1")).toBe(true);
    expect(liveCompact.endsResponse.has("a1")).toBe(false);

    const view = render(
      wrapTranscript(
        <ChatTranscript busy messages={messages} scrollKey="t-stream-anchor" />,
      ),
    );
    const botRow = view.container.querySelector('[data-message-id="a1"]');
    const liveFooter = botRow?.querySelector(
      '.chat-msg-footer[data-align="start"]',
    );
    expect(liveFooter).not.toBeNull();
    expect(
      liveFooter?.querySelector("time.chat-msg-time")?.getAttribute("dateTime"),
    ).toBe(tBot);
    expect(liveFooter?.querySelector(".chat-msg-actions")).toBeNull();

    // 流式结束：同一 .chat-msg-footer 内右侧展开操作栏，垂直高度不新增行
    view.rerender(
      wrapTranscript(
        <ChatTranscript
          busy={false}
          messages={messages}
          scrollKey="t-stream-anchor"
        />,
      ),
    );
    const doneFooter = view.container.querySelector(
      '[data-message-id="a1"] .chat-msg-footer[data-align="start"]',
    );
    expect(doneFooter).not.toBeNull();
    expect(
      doneFooter?.querySelector("time.chat-msg-time")?.getAttribute("dateTime"),
    ).toBe(tBot);
    expect(doneFooter?.querySelector(".chat-msg-actions")).not.toBeNull();
  });

  test("renders timestamps on user/assistant/standalone-attachment rows, deduplicates captioned attachments, and leaves legacy rows empty", () => {
    const t1 = "2026-12-01T10:00:00.000Z";
    const t2 = "2026-12-01T10:00:05.000Z";
    const t3 = "2026-12-01T10:01:00.000Z";
    const t4 = "2026-12-01T10:02:00.000Z";

    const messages: Message[] = [
      // 1) 图文消息：仅文字气泡下显示时间，附件行不重复显示
      {
        id: "u-captioned",
        role: "user",
        content: [
          { type: "text", text: "看这张图" },
          {
            type: "document",
            source: { type: "url", value: "/api/attachments/att-doc-1" },
            metadata: { attachmentId: "att-doc-1", filename: "spec.pdf" },
          },
        ],
        metadata: { createdAt: t1 },
      } as unknown as Message,
      // 2) 多段 1A 助手回复：仅末段挂时间戳与操作栏
      {
        id: "a-seg-1",
        role: "assistant",
        content: "第一段过程话。",
        metadata: { createdAt: t2 },
      } as Message,
      {
        id: "a-seg-2",
        role: "assistant",
        content: "最终回答结论。",
        metadata: { createdAt: t2 },
      } as Message,
      // 3) 独立纯附件消息：附件行下显示时间
      {
        id: "u-standalone-att",
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "url", value: "/api/attachments/att-doc-2" },
            metadata: { attachmentId: "att-doc-2", filename: "only.pdf" },
          },
        ],
        metadata: { createdAt: t3 },
      } as unknown as Message,
      // 4) 老消息（无 createdAt）：不渲染 <time>
      {
        id: "u-legacy",
        role: "user",
        content: "很久以前的提问",
      } as Message,
      {
        id: "a-legacy",
        role: "assistant",
        content: "很久以前的回答",
      } as Message,
      // 5) 含时间的新用户消息
      {
        id: "u-fresh",
        role: "user",
        content: "新消息",
        metadata: { createdAt: t4 },
      } as Message,
    ];

    const view = render(
      wrapTranscript(
        <ChatTranscript messages={messages} scrollKey="t-all-cases" />,
      ),
    );

    // 图文消息：附件行无时间，文字行有时间
    expect(
      view.container.querySelector(
        '[data-message-id="u-captioned:attachments"] time.chat-msg-time',
      ),
    ).toBeNull();
    expect(
      view.container
        .querySelector('[data-message-id="u-captioned"] time.chat-msg-time')
        ?.getAttribute("dateTime"),
    ).toBe(t1);

    // 多段助手回复：a-seg-1 无时间，a-seg-2 有时间
    expect(
      view.container.querySelector(
        '[data-message-id="a-seg-1"] time.chat-msg-time',
      ),
    ).toBeNull();
    expect(
      view.container
        .querySelector('[data-message-id="a-seg-2"] time.chat-msg-time')
        ?.getAttribute("dateTime"),
    ).toBe(t2);

    // 独立附件消息：附件行有时间
    expect(
      view.container
        .querySelector(
          '[data-message-id="u-standalone-att:attachments"] time.chat-msg-time',
        )
        ?.getAttribute("dateTime"),
    ).toBe(t3);

    // 无 createdAt 老消息：严格不渲染 <time>
    expect(
      view.container.querySelector(
        '[data-message-id="u-legacy"] time.chat-msg-time',
      ),
    ).toBeNull();
    expect(
      view.container.querySelector(
        '[data-message-id="a-legacy"] time.chat-msg-time',
      ),
    ).toBeNull();

    // 用户侧 footer：动作在左、时间在右
    const freshFooter = view.container.querySelector(
      '[data-message-id="u-fresh"] .chat-msg-footer[data-align="end"]',
    );
    expect(freshFooter).not.toBeNull();
    expect(freshFooter?.lastElementChild?.tagName).toBe("TIME");
  });

  test("styles.css defines .chat-msg-footer / .chat-msg-time with zero :has() and zero double top margin", () => {
    const css = readFileSync(
      path.join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.chat-msg-footer\s*\{[^}]*min-height:\s*26px;[^}]*margin-top:\s*4px;/,
    );
    expect(css).toMatch(
      /\.chat-msg-footer\s+\.chat-msg-actions\s*\{\s*margin-top:\s*0;\s*\}/,
    );
    expect(css).toMatch(
      /\.chat-msg-time\s*\{[^}]*color:\s*var\(--ink-4\);[^}]*font-variant-numeric:\s*tabular-nums;/,
    );
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { cleanup, render } from "@testing-library/react";
import { Lexer } from "marked";
import { type ComponentProps, createElement as h, memo } from "react";
import {
  resetChatProjectionCacheForTest,
  toVisibleChatItems,
  type VisibleChatItem,
} from "@/components/channels/chat-messages";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";
import { mdCache } from "@/lib/chat/md-cache";

const COMPONENTS = {};

const SENTENCE =
  "这是一段用于测试流式渲染性能的长回答，包含中文与 English words、行内代码 `const x = 1`、以及 **加粗** 片段。";

function longParagraph(length: number): string {
  let out = "";
  while (out.length < length) out += SENTENCE;
  return out.slice(0, length);
}

function codeBlock(lines: number): string {
  const body = Array.from(
    { length: lines },
    (_, i) => `  const value_${i} = compute(${i}, "chisabot");`,
  ).join("\n");
  return `\`\`\`ts\nexport function run() {\n${body}\n  return true;\n}\n\`\`\``;
}

function table(rows: number): string {
  const head = "| 指标 | 首次 | 改后 |\n| --- | --- | --- |\n";
  const body = Array.from(
    { length: rows },
    (_, i) => `| 项 ${i} | ${i * 3}ms | ${i * 2}ms |`,
  ).join("\n");
  return head + body;
}

function list(items: number): string {
  return Array.from(
    { length: items },
    (_, i) => `- 第 ${i} 条：${SENTENCE.slice(0, 70)}`,
  ).join("\n");
}

type ParseCounters = { calls: number; chars: number };
const parseCounters: ParseCounters = { calls: 0, chars: 0 };
const parseSpy = () => (tree: unknown, file?: unknown) => {
  parseCounters.calls += 1;
  const doc =
    typeof file === "string"
      ? file
      : String((file as { value?: unknown } | undefined)?.value ?? "");
  parseCounters.chars += doc.length;
  return tree;
};
const SPY_PLUGINS = [parseSpy] as unknown as NonNullable<
  ComponentProps<typeof SmoothStreamdown>["rehypePlugins"]
>;

let lexCalls = 0;
let lexChars = 0;
const originalBlockTokens = Lexer.prototype.blockTokens;

beforeEach(() => {
  try {
    localStorage.setItem("chisabot.pacedReveal", "0");
  } catch {
    // 非 DOM 环境不设置。
  }
  mdCache.clear();
  parseCounters.calls = 0;
  parseCounters.chars = 0;
  lexCalls = 0;
  lexChars = 0;
  (Lexer.prototype as unknown as {
    blockTokens: (source: string) => unknown;
  }).blockTokens = function (this: unknown, source: string) {
    lexCalls += 1;
    lexChars += source.length;
    return originalBlockTokens.call(this, source);
  };
});

afterEach(() => {
  (Lexer.prototype as unknown as {
    blockTokens: (source: string) => unknown;
  }).blockTokens = originalBlockTokens;
  cleanup();
});

type FrameMetrics = {
  parseCalls: number;
  parseChars: number;
  lexCalls: number;
  lexChars: number;
};

function streamShape(name: string, full: string, targetFrames: number) {
  cleanup();
  mdCache.clear();
  parseCounters.calls = 0;
  parseCounters.chars = 0;
  lexCalls = 0;
  lexChars = 0;
  const step = Math.ceil(full.length / targetFrames);
  const view = render(
    h(SmoothStreamdown, {
      streaming: true,
      components: COMPONENTS,
      rehypePlugins: SPY_PLUGINS,
      children: "",
    }),
  );
  const frames: FrameMetrics[] = [];
  let totalMs = 0;
  for (let end = step; end < full.length; end += step) {
    const beforeCalls = parseCounters.calls;
    const beforeChars = parseCounters.chars;
    const beforeLexCalls = lexCalls;
    const beforeLexChars = lexChars;
    const t0 = performance.now();
    view.rerender(
      h(SmoothStreamdown, {
        streaming: true,
        components: COMPONENTS,
        rehypePlugins: SPY_PLUGINS,
        children: full.slice(0, end),
      }),
    );
    totalMs += performance.now() - t0;
    frames.push({
      parseCalls: parseCounters.calls - beforeCalls,
      parseChars: parseCounters.chars - beforeChars,
      lexCalls: lexCalls - beforeLexCalls,
      lexChars: lexChars - beforeLexChars,
    });
  }
  const beforeCalls = parseCounters.calls;
  const beforeChars = parseCounters.chars;
  const beforeLexCalls = lexCalls;
  const beforeLexChars = lexChars;
  const t0 = performance.now();
  view.rerender(
    h(SmoothStreamdown, {
      streaming: true,
      components: COMPONENTS,
      rehypePlugins: SPY_PLUGINS,
      children: full,
    }),
  );
  totalMs += performance.now() - t0;
  frames.push({
    parseCalls: parseCounters.calls - beforeCalls,
    parseChars: parseCounters.chars - beforeChars,
    lexCalls: lexCalls - beforeLexCalls,
    lexChars: lexChars - beforeLexChars,
  });
  const warmup = Math.min(24, Math.floor(frames.length / 4));
  const lateFrames = frames.slice(warmup);
  const maxParseCalls = Math.max(...lateFrames.map((f) => f.parseCalls));
  const maxParseChars = Math.max(...lateFrames.map((f) => f.parseChars));
  const maxLexCalls = Math.max(...lateFrames.map((f) => f.lexCalls));
  return {
    name,
    chars: full.length,
    frames: frames.length,
    totalMs,
    parseCalls: parseCounters.calls,
    parseChars: parseCounters.chars,
    lexCalls,
    lexChars,
    maxParseCalls,
    maxParseChars,
    maxLexCalls,
  };
}

function threadMessages(count: number): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i += 1) {
    messages.push(
      i % 2 === 0
        ? {
            id: `u-${i}`,
            role: "user",
            content: `用户消息 ${i}：请分析这一轮的数据并给出结论。`,
          }
        : {
            id: `a-${i}`,
            role: "assistant",
            content: `已完成第 ${i} 条回答，包含结论与后续建议。`,
          },
    );
  }
  return messages;
}

describe("streaming render performance", () => {
  test("200-message thread keeps the other 200 VisibleChatItems reference-stable per delta", () => {
    resetChatProjectionCacheForTest();
    const messages = threadMessages(200);
    const live = { id: "live", role: "assistant", content: "流式回答 0" };
    messages.push(live);
    const first = toVisibleChatItems(messages as unknown as Message[]);
    expect(first.length).toBe(201);
    const stable = first.slice(0, 200);
    let previousLive = first[200];
    for (let step = 1; step <= 80; step += 1) {
      live.content = `流式回答片段 ${step}，持续输出中。`.repeat(2);
      const next = toVisibleChatItems(messages as unknown as Message[]);
      expect(next.length).toBe(201);
      for (let i = 0; i < 200; i += 1) {
        expect(next[i]).toBe(stable[i]);
      }
      expect(next[200]).not.toBe(previousLive);
      previousLive = next[200];
    }
    const edited = messages.map((message, index) =>
      index === 10
        ? {
            ...message,
            content: `用户消息 10 已被编辑，内容更新。`,
          }
        : message,
    );
    const afterEdit = toVisibleChatItems(edited as unknown as Message[]);
    expect(afterEdit[10]).not.toBe(stable[10]);
    expect((afterEdit[10] as { text?: string }).text).toContain("已被编辑");
    expect(afterEdit[11]).toBe(stable[11]);
  });

  test("streaming deltas only re-render the live row in a 200-row memo list", () => {
    resetChatProjectionCacheForTest();
    const messages = threadMessages(200);
    const live = { id: "live", role: "assistant", content: "流式回答 0" };
    messages.push(live);
    const renderCounts = new Map<string, number>();
    const Row = memo(function Row({ item }: { item: VisibleChatItem }) {
      renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1);
      return h(
        "div",
        { "data-id": item.id },
        item.kind === "text" ? item.text : item.kind,
      );
    });
    function List({ items }: { items: VisibleChatItem[] }) {
      return h(
        "div",
        null,
        items.map((item) => h(Row, { item, key: item.id })),
      );
    }
    const items0 = toVisibleChatItems(messages as unknown as Message[]);
    const view = render(h(List, { items: items0 }));
    expect(renderCounts.size).toBe(201);
    for (let step = 1; step <= 50; step += 1) {
      live.content = `流式回答片段 ${step}`;
      const items = toVisibleChatItems(messages as unknown as Message[]);
      view.rerender(h(List, { items }));
    }
    for (let i = 0; i < 200; i += 1) {
      const id = items0[i]?.id ?? "";
      expect(renderCounts.get(id)).toBe(1);
    }
    expect(renderCounts.get("live")).toBe(51);
  });

  test("cached projection keeps duplicate tool-call ids paired in streaming updates", () => {
    resetChatProjectionCacheForTest();
    const messages: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({
        id: `a-${i}`,
        role: "assistant",
        content: `回答 ${i}`,
        toolCalls: [
          {
            id: "call_0",
            type: "function",
            function: { name: "run", arguments: `{"i":${i}}` },
          },
        ],
      });
      messages.push({
        id: `t-${i}`,
        role: "tool",
        toolCallId: "call_0",
        content: `结果 ${i}`,
      });
    }
    const live: Record<string, unknown> = {
      id: "live",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "run", arguments: `{"i":20}` },
        },
      ],
    };
    messages.push(live);
    const initial = toVisibleChatItems(messages as unknown as Message[]);
    const liveToolId = "call_0#21";
    expect(
      initial.some((item) => item.kind === "tool" && item.id === liveToolId),
    ).toBe(true);
    const stable = initial.slice(
      0,
      initial.findIndex((item) => item.id === liveToolId),
    );
    for (let step = 1; step <= 20; step += 1) {
      live.content = `流式回答 ${step}`;
      const next = toVisibleChatItems(messages as unknown as Message[]);
      for (let i = 0; i < stable.length; i += 1) {
        expect(next[i]).toBe(stable[i]);
      }
      const liveText = next.find((item) => item.id === "live");
      expect(liveText?.kind === "text" ? liveText.text : "").toBe(
        `流式回答 ${step}`,
      );
    }
    const cached = toVisibleChatItems(messages as unknown as Message[]);
    resetChatProjectionCacheForTest();
    const fresh = toVisibleChatItems(messages as unknown as Message[]);
    expect(cached).toEqual(fresh);
  });

  test("long paragraph streaming parses O(delta) chars and never re-lexes the whole answer", () => {
    const full = longParagraph(6000);
    const metrics = streamShape("long-paragraph-6000", full, 240);
    expect(metrics.lexCalls).toBeLessThanOrEqual(20);
    expect(metrics.lexChars).toBeLessThan(full.length);
    expect(metrics.maxLexCalls).toBe(0);
    expect(metrics.maxParseCalls).toBeLessThanOrEqual(2);
    expect(metrics.maxParseChars).toBeLessThanOrEqual(400);
    expect(metrics.parseChars).toBeLessThan(full.length * metrics.frames * 0.1);
    cleanup();
    const view = render(
      h(SmoothStreamdown, { streaming: true, components: COMPONENTS, children: full }),
    );
    expect(view.container.querySelectorAll("p").length).toBe(1);
  });

  test.each([
    ["code-fence-3000", codeBlock(70), 120],
    ["table-3000", table(82), 120],
    ["list-3000", list(30), 120],
  ])("%s per-frame parse and lex work stays bounded", (_name, full, framesTarget) => {
    const metrics = streamShape(_name, full, framesTarget);
    expect(metrics.lexCalls).toBeLessThanOrEqual(20);
    expect(metrics.lexChars).toBeLessThan(full.length);
    expect(metrics.maxLexCalls).toBe(0);
    expect(metrics.maxParseCalls).toBeLessThanOrEqual(2);
    expect(metrics.maxParseChars).toBeLessThanOrEqual(400);
    expect(metrics.parseChars).toBeLessThan(full.length * metrics.frames * 0.3);
  });
});

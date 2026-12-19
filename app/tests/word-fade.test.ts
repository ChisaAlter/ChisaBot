import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createElement as h, useLayoutEffect, useState } from "react";
import {
  DisplayMath,
  SmoothStreamdown,
} from "@/components/chat/smooth-markdown";
import { KeepAliveStage, useKeptSlot } from "@/components/layout/keep-alive";
import { mdCache } from "@/lib/chat/md-cache";
import {
  createIncrementalStabilizer,
  initialReveal,
  MAX_LAG_MS,
  MIN_CPS,
  REVEAL_FRAME_MS,
  receive,
  stabilizeStreamingMarkdown,
  step,
} from "@/lib/chat/smooth-reveal";
import {
  isThreadVisible,
  resetStreamFlushForTest,
  scheduleThreadFlush,
} from "@/lib/chat/stream-flush";
import { useSmoothText } from "@/lib/chat/use-smooth-text";
import {
  CATCH_UP_SETTLE_MAX_MS,
  createPartialWordHoldback,
  PACED_REVEAL_STORAGE_KEY,
  PARTIAL_WORD_HOLDBACK_MS,
  pacedRevealPreferred,
  rehypeWordFade,
  segmentWordFadeTokens,
  settleCatchUpFades,
  splitTrailingPartialLatinWord,
  useWordFading,
  WORD_FADE_MS,
} from "@/lib/chat/word-fade";
import {
  createKeptVisibility,
  KeptVisibilityContext,
} from "@/lib/kept-visible";

const origMatchMedia = window.matchMedia;
const origRaf = globalThis.requestAnimationFrame;
const origCancelRaf = globalThis.cancelAnimationFrame;
const origPerfNow = performance.now.bind(performance);
const origResizeObserver = globalThis.ResizeObserver;
const origMutationObserver = globalThis.MutationObserver;

function mockReducedMotion(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? matches : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

function createFakeRafQueue() {
  let nextId = 1;
  let now = 0;
  const callbacks = new Map<number, FrameRequestCallback>();

  performance.now = () => now;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    callbacks.delete(id);
  }) as typeof cancelAnimationFrame;

  return {
    get now() {
      return now;
    },
    get pendingCount() {
      return callbacks.size;
    },
    advance(ms: number) {
      now += ms;
      const batch = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of batch) {
        cb(now);
      }
    },
  };
}

beforeEach(() => {
  mdCache.clear();
  resetStreamFlushForTest();
  window.localStorage.removeItem(PACED_REVEAL_STORAGE_KEY);
  mockReducedMotion(false);
});

afterEach(() => {
  cleanup();
  mdCache.clear();
  resetStreamFlushForTest();
  window.localStorage.removeItem(PACED_REVEAL_STORAGE_KEY);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: origMatchMedia,
  });
  globalThis.requestAnimationFrame = origRaf;
  globalThis.cancelAnimationFrame = origCancelRaf;
  performance.now = origPerfNow;
  globalThis.ResizeObserver = origResizeObserver;
  globalThis.MutationObserver = origMutationObserver;
});

describe("M3 · 30Hz smooth reveal & KeptVisibility gating", () => {
  test("does not bypass pacing to 0ms when smoothStreak >= 2 and enforces ~90 cps floor & 220ms cap", () => {
    expect(REVEAL_FRAME_MS).toBe(30);
    expect(MIN_CPS).toBe(90);
    expect(MAX_LAG_MS).toBe(220);

    let state = initialReveal("", 0);
    // Feed 5 small low-gap prefix deltas (would previously trigger smoothStreak >= 2 0ms passthrough).
    let acc = "";
    for (let i = 1; i <= 5; i++) {
      acc += "你好世界";
      state = receive(state, acc, i * 10);
    }
    expect(state.smoothStreak).toBeGreaterThanOrEqual(2);
    expect(state.cut).toBeLessThan(state.target.length);

    // Stepping one 30ms frame advances smoothly without jumping straight to the end.
    const afterOneFrame = step(state, 80);
    expect(afterOneFrame.cut).toBeGreaterThan(0);
    expect(afterOneFrame.cut).toBeLessThan(afterOneFrame.target.length);

    // Stepping past MAX_LAG_MS catches up completely.
    const caughtUp = step(afterOneFrame, 50 + MAX_LAG_MS + 10);
    expect(caughtUp.cut).toBe(caughtUp.target.length);
  });

  test("useSmoothText paces at ~30Hz (skips 16ms odd frames) and holds trailing Latin words for 150ms", async () => {
    const raf = createFakeRafQueue();
    let latest = "";
    function Probe({ text, enabled }: { text: string; enabled: boolean }) {
      latest = useSmoothText(text, enabled);
      return h("div", null, latest);
    }

    const { rerender } = render(h(Probe, { text: "", enabled: true }));
    rerender(h(Probe, { text: "你好世界测试流式输出效果非常顺滑", enabled: true }));
    const afterFirst = latest.length;
    expect(afterFirst).toBe(0);

    // First rAF advances immediately (lastPaint starts at 0).
    act(() => {
      raf.advance(16);
    });
    const afterFrame1 = latest.length;
    expect(afterFrame1).toBeGreaterThan(0);
    expect(afterFrame1).toBeLessThan(16);

    // 16ms later (60Hz odd frame): skipped by ~30Hz gate.
    act(() => {
      raf.advance(16);
    });
    expect(latest.length).toBe(afterFrame1);

    // 16ms later (32ms since frame 1): advances again.
    act(() => {
      raf.advance(16);
    });
    expect(latest.length).toBeGreaterThan(afterFrame1);

    // Partial Latin word holdback via useSmoothText ends immediately when streaming stops.
    const wordView = render(h(Probe, { text: "", enabled: true }));
    wordView.rerender(h(Probe, { text: "Hello wor", enabled: true }));
    act(() => {
      raf.advance(MAX_LAG_MS + 10);
    });
    // Still within 150ms holdback window since "wor" just emerged.
    expect(latest).toBe("Hello ");
    wordView.rerender(h(Probe, { text: "Hello wor", enabled: false }));
    expect(latest).toBe("Hello wor");
  });

  test("snaps cut = target.length when instant flips true while target === text (no end-of-stream truncation)", () => {
    const raf = createFakeRafQueue();
    const visibility = createKeptVisibility(true);
    let latest = "";
    function Probe({ text, enabled }: { text: string; enabled: boolean }) {
      latest = useSmoothText(text, enabled);
      return h("div", null, latest);
    }

    // 1. enabled: true -> false with exact same text before MAX_LAG_MS elapses.
    const finalMsg = "这是一段正在逐字渐入呈现的回复，FINAL_M3_STREAM_OK";
    const view1 = render(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: "", enabled: true }),
      ),
    );
    view1.rerender(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: finalMsg, enabled: true }),
      ),
    );
    act(() => {
      raf.advance(REVEAL_FRAME_MS);
    });
    expect(latest.length).toBeLessThan(finalMsg.length);
    view1.rerender(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: finalMsg, enabled: false }),
      ),
    );
    expect(latest).toBe(finalMsg);
    expect(raf.pendingCount).toBe(0);

    // 2. pacedRevealPreferred() flips false with exact same text while pending.
    const msg2 = "切回后终结标记：TAB_RETURN_OK";
    const view2 = render(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: "", enabled: true }),
      ),
    );
    view2.rerender(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: msg2, enabled: true }),
      ),
    );
    expect(latest.length).toBeLessThan(msg2.length);
    window.localStorage.setItem(PACED_REVEAL_STORAGE_KEY, "0");
    view2.rerender(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: msg2, enabled: true }),
      ),
    );
    expect(latest).toBe(msg2);
    expect(raf.pendingCount).toBe(0);
    window.localStorage.removeItem(PACED_REVEAL_STORAGE_KEY);

    // 3. KeptVisibility hide while only partial-word holdback is active (pending === false).
    const view3 = render(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: "", enabled: true }),
      ),
    );
    view3.rerender(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: "Hello wor", enabled: true }),
      ),
    );
    act(() => {
      raf.advance(MAX_LAG_MS + 10);
    });
    expect(latest).toBe("Hello ");
    act(() => {
      visibility.set(false);
    });
    expect(latest).toBe("Hello wor");
  });

  test("useSmoothText pauses rAF while KeptVisibility is hidden and snaps cut = target.length on return", () => {
    const raf = createFakeRafQueue();
    const visibility = createKeptVisibility(true);
    let latest = "";

    function Probe({ text }: { text: string }) {
      latest = useSmoothText(text, true);
      return h("div", { "data-testid": "out" }, latest);
    }

    const { rerender } = render(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: "" }),
      ),
    );

    rerender(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: "这是一段较长的流式中文回复内容用于验证暂停和立即追平" }),
      ),
    );
    // Pacing holds back backlog while visible and queues rAF.
    expect(latest.length).toBeLessThan(26);
    expect(raf.pendingCount).toBeGreaterThan(0);

    // Hiding KeptVisibility pauses rAF and snaps immediately.
    act(() => {
      visibility.set(false);
    });
    expect(latest).toBe("这是一段较长的流式中文回复内容用于验证暂停和立即追平");
    expect(raf.pendingCount).toBe(0);

    // New deltas while hidden stay instant with zero rAF scheduled.
    const longer = "这是一段较长的流式中文回复内容用于验证暂停和立即追平以及继续增长";
    rerender(
      h(
        KeptVisibilityContext,
        { value: visibility },
        h(Probe, { text: longer }),
      ),
    );
    expect(latest).toBe(longer);
    expect(raf.pendingCount).toBe(0);

    // Returning false -> true also catches up immediately with zero lag.
    act(() => {
      visibility.set(true);
    });
    expect(latest).toBe(longer);
  });

  test("prefersReducedMotion and localStorage['chisabot.pacedReveal']='0' trigger instant fallback", () => {
    window.localStorage.setItem(PACED_REVEAL_STORAGE_KEY, "0");
    expect(pacedRevealPreferred()).toBe(false);

    let shown = "";
    function Probe({ text }: { text: string }) {
      shown = useSmoothText(text, true);
      return h("span", null, shown);
    }

    const view = render(h(Probe, { text: "" }));
    view.rerender(h(Probe, { text: "Hello instant fallback!" }));
    expect(shown).toBe("Hello instant fallback!");

    window.localStorage.removeItem(PACED_REVEAL_STORAGE_KEY);
    mockReducedMotion(true);
    expect(pacedRevealPreferred()).toBe(false);

    const view2 = render(h(Probe, { text: "" }));
    view2.rerender(h(Probe, { text: "Reduced motion instant!" }));
    expect(shown).toBe("Reduced motion instant!");

    let fading = true;
    function FadeProbe() {
      fading = useWordFading(true);
      return null;
    }
    render(h(FadeProbe));
    expect(fading).toBe(false);
  });
});

describe("M3 · CJK prefix-invariant wordFade & partial-word holdback", () => {
  test("segmentWordFadeTokens keeps CJK prefix tokens identical when appending characters", () => {
    const t1 = segmentWordFadeTokens("计算");
    const t2 = segmentWordFadeTokens("计算机");
    expect(t1).toEqual(["计", "算"]);
    expect(t2).toEqual(["计", "算", "机"]);
    expect(t2.slice(0, t1.length)).toEqual(t1);

    const mixed = segmentWordFadeTokens("你好，世界！Hello world 🚀");
    expect(mixed).toEqual([
      "你",
      "好",
      "，",
      "世",
      "界",
      "！",
      "Hello",
      " ",
      "world",
      " ",
      "🚀",
    ]);
  });

  test("SmoothStreamdown preserves DOM nodes 0..1 when appending '机' to '计算'", () => {
    // Use pacedReveal instant cut? Wait: we need wordFade active while avoiding rAF lag.
    // Feed initial '计算' with streaming=true, then append '机' and let rAF advance.
    const raf = createFakeRafQueue();
    const { container, rerender } = render(
      h(SmoothStreamdown, {
        className: "chat-prose",
        streaming: true,
        children: "计算",
      }),
    );
    const beforeSpans = Array.from(
      container.querySelectorAll<HTMLElement>("[data-word-fade]"),
    );
    expect(beforeSpans.map((el) => el.textContent)).toEqual(["计", "算"]);
    expect(container.querySelector(".word-fade-content")).not.toBeNull();

    rerender(
      h(SmoothStreamdown, {
        className: "chat-prose",
        streaming: true,
        children: "计算机",
      }),
    );
    act(() => {
      raf.advance(REVEAL_FRAME_MS + 5);
    });
    const afterSpans = Array.from(
      container.querySelectorAll<HTMLElement>("[data-word-fade]"),
    );
    expect(afterSpans.map((el) => el.textContent)).toEqual(["计", "算", "机"]);
    expect(afterSpans[0]).toBe(beforeSpans[0]);
    expect(afterSpans[1]).toBe(beforeSpans[1]);
  });

  test("partial-word holdback delays trailing incomplete Latin word up to 150ms", () => {
    expect(splitTrailingPartialLatinWord("Hello wor")).toEqual({
      committed: "Hello ",
      partial: "wor",
    });
    expect(splitTrailingPartialLatinWord("Hello world ")).toEqual({
      committed: "Hello world ",
      partial: "",
    });
    expect(splitTrailingPartialLatinWord("你好")).toEqual({
      committed: "你好",
      partial: "",
    });

    const holdback = createPartialWordHoldback(PARTIAL_WORD_HOLDBACK_MS);
    expect(holdback.resolve("Hello w", 0, true)).toEqual({
      text: "Hello ",
      holdUntil: 150,
    });
    // Extending the same partial word preserves original partialSince timestamp.
    expect(holdback.resolve("Hello wor", 60, true)).toEqual({
      text: "Hello ",
      holdUntil: 150,
    });
    // Completing the word releases immediately.
    expect(holdback.resolve("Hello world ", 75, true)).toEqual({
      text: "Hello world ",
      holdUntil: null,
    });

    // Timeout releases held word at 150ms.
    expect(holdback.resolve("Hello world te", 200, true)).toEqual({
      text: "Hello world ",
      holdUntil: 350,
    });
    expect(holdback.resolve("Hello world te", 349, true).text).toBe(
      "Hello world ",
    );
    expect(holdback.resolve("Hello world te", 350, true)).toEqual({
      text: "Hello world te",
      holdUntil: null,
    });
  });

  test("rehypeWordFade excludes a, code, pre, svg, math, kbd, and .katex subtrees", () => {
    type Node = {
      type: string;
      tagName?: string;
      value?: string;
      properties?: Record<string, unknown>;
      children?: Node[];
    };
    const makeEl = (
      tagName: string,
      text: string,
      properties?: Record<string, unknown>,
    ): Node => ({
      type: "element",
      tagName,
      properties,
      children: [{ type: "text", value: text }],
    });

    const tree: Node = {
      type: "root",
      children: [
        {
          type: "element",
          tagName: "p",
          children: [
            { type: "text", value: "你好" },
            makeEl("a", "链接"),
            makeEl("code", "const x = 1"),
            makeEl("pre", "block"),
            makeEl("svg", "icon"),
            makeEl("math", "x^2"),
            makeEl("kbd", "Ctrl"),
            makeEl("span", "E=mc^2", { className: ["katex"] }),
          ],
        },
      ],
    };

    const transformer = rehypeWordFade();
    transformer(tree);

    const p = tree.children?.[0];
    expect(p?.properties?.className).toEqual(["word-fade-content"]);
    const wrapped = (p?.children ?? []).filter(
      (c) => c.type === "element" && c.properties?.dataWordFade === "",
    );
    expect(wrapped.map((c) => c.children?.[0]?.value)).toEqual(["你", "好"]);

    for (const child of p?.children ?? []) {
      if (child.tagName && child.tagName !== "span") {
        expect(child.children).toEqual([
          {
            type: "text",
            value: child.children?.[0]?.value,
          },
        ]);
      }
      if (
        child.tagName === "span" &&
        Array.isArray(child.properties?.className) &&
        child.properties.className.includes("katex")
      ) {
        expect(child.children).toEqual([{ type: "text", value: "E=mc^2" }]);
      }
    }
  });
});

describe("M3 · useWordFading linger, mdCache isolation & incremental stabilization", () => {
  test("useWordFading lingers 320ms after stream ends and removes [data-word-fade] spans afterwards", async () => {
    const { container, rerender } = render(
      h(SmoothStreamdown, {
        className: "chat-prose",
        streaming: true,
        children: "你好世界",
      }),
    );
    expect(container.querySelectorAll("[data-word-fade]").length).toBe(4);
    expect(container.querySelector(".word-fading")).not.toBeNull();

    // End streaming: spans MUST linger during the 320ms fade window.
    rerender(
      h(SmoothStreamdown, {
        className: "chat-prose",
        streaming: false,
        children: "你好世界",
      }),
    );
    expect(container.querySelectorAll("[data-word-fade]").length).toBe(4);
    expect(container.querySelector(".word-fading")).not.toBeNull();

    // After WORD_FADE_MS (320ms), spans are removed cleanly.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, WORD_FADE_MS + 60));
    });
    await waitFor(() => {
      expect(container.querySelectorAll("[data-word-fade]").length).toBe(0);
      expect(container.querySelector(".word-fading")).toBeNull();
    });
  });

  test("sealed blocks stay cached in mdCache without wordFade while tail block runs rehypeWordFade", () => {
    const doc = "第一段已经封口的内容\n\n第二段仍在流式输出";
    const { container } = render(
      h(SmoothStreamdown, {
        className: "chat-prose",
        streaming: true,
        children: doc,
      }),
    );
    const paragraphs = Array.from(container.querySelectorAll("p"));
    expect(paragraphs.length).toBe(2);
    // Block 0 (sealed) has zero word-fade spans.
    expect(paragraphs[0]?.querySelectorAll("[data-word-fade]").length).toBe(0);
    // Block 1 (unsealed tail) has word-fade spans.
    expect(
      paragraphs[1]?.querySelectorAll("[data-word-fade]").length,
    ).toBeGreaterThan(0);

    // mdCache contains sealed block 0 and does NOT contain tail block 1.
    expect(mdCache.size).toBe(1);
    const cacheKeys = (
      mdCache as unknown as { map: Map<string, unknown> }
    ).map.keys();
    const keys = [...cacheKeys];
    expect(keys[0]).toContain("第一段已经封口的内容");
    expect(keys[0]).not.toContain("第二段仍在流式输出");
  });

  test("createIncrementalStabilizer matches stabilizeStreamingMarkdown across chunk boundaries", () => {
    const inc = createIncrementalStabilizer();
    const pad = `段落一${"补充".repeat(90)}`;
    const samples = [
      `${pad}\n\n段落二`,
      `${pad}\n\n\`\`\`ts`,
      `${pad}\n\n\`\`\`ts\nconst a = 1;`,
      `${pad}\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\n| A | B |`,
      `${pad}\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\n| A | B |\n| --- |`,
      `${pad}\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\n| A | B |\n| --- | --- |`,
      `${pad}\n\n\\[\na^2 + b^2`,
      `${pad}\n\n\\[\na^2 + b^2 = c^2\n\\]`,
    ];
    for (const sample of samples) {
      expect(inc(sample, true)).toBe(stabilizeStreamingMarkdown(sample, true));
    }
    expect(inc.sealedLength()).toBeGreaterThan(0);
  });
});

describe("M3 · Scoped settleCatchUpFades, KeepAlive tab return & DisplayMath", () => {
  test("settleCatchUpFades stamps existing and catch-up nodes without observing document.body", async () => {
    const observedTargets: Node[] = [];
    const RealMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class extends RealMO {
      override observe(target: Node, options?: MutationObserverInit) {
        observedTargets.push(target);
        super.observe(target, options);
      }
    };

    const scoped = document.createElement("div");
    const prose = document.createElement("div");
    prose.className = "chat-prose word-fading";
    const existing = document.createElement("span");
    existing.setAttribute("data-word-fade", "");
    prose.appendChild(existing);
    scoped.appendChild(prose);

    const outside = document.createElement("div");
    outside.className = "chat-prose word-fading";
    const outsideSpan = document.createElement("span");
    outsideSpan.setAttribute("data-word-fade", "");
    outside.appendChild(outsideSpan);

    document.body.appendChild(scoped);
    document.body.appendChild(outside);

    try {
      // Calling with document.body/documentElement must be a no-op.
      const noop1 = settleCatchUpFades(document.body);
      const noop2 = settleCatchUpFades(document.documentElement);
      noop1();
      noop2();
      expect(observedTargets.length).toBe(0);

      const stop = settleCatchUpFades(scoped, CATCH_UP_SETTLE_MAX_MS);
      expect(observedTargets).toEqual([scoped]);
      expect(existing.hasAttribute("data-word-settled")).toBe(true);
      expect(outsideSpan.hasAttribute("data-word-settled")).toBe(false);

      // Catch-up span inserted immediately after tab return gets stamped.
      const catchUp = document.createElement("span");
      catchUp.setAttribute("data-word-fade", "");
      prose.appendChild(catchUp);
      await waitFor(() => {
        expect(catchUp.hasAttribute("data-word-settled")).toBe(true);
      });
      expect(outsideSpan.hasAttribute("data-word-settled")).toBe(false);
      stop();
    } finally {
      scoped.remove();
      outside.remove();
    }
  });

  test("KeepAliveStage tab return runs flush -> settleCatchUpFades -> chisabot:tab-return before paint", () => {
    type Addr = { id: string };
    const threadId = "thread-m3-return";
    let flushedCount = 0;
    let tabReturnEvents = 0;
    const observedTargets: Node[] = [];
    const RealMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class extends RealMO {
      override observe(target: Node, options?: MutationObserverInit) {
        observedTargets.push(target);
        super.observe(target, options);
      }
    };

    const renderTree = (address: Addr | null) =>
      h(KeepAliveStage<Addr>, {
        address,
        keyOf: (a) => a.id,
        same: (a, b) => a.id === b.id,
        renderKept: () =>
          h(
            "div",
            { className: "chat-prose word-fading" },
            h("span", { "data-word-fade": "" }, "词"),
          ),
        children: h("div", null, "settings"),
      });

    const view = render(renderTree({ id: threadId }));
    const keptEl = view.getByTestId("kept-page");
    keptEl.addEventListener("chisabot:tab-return", () => {
      tabReturnEvents += 1;
    });
    expect(isThreadVisible(threadId)).toBe(true);

    // Hide thread -> stream-flush marks thread backgrounded.
    view.rerender(renderTree(null));
    expect(isThreadVisible(threadId)).toBe(false);
    scheduleThreadFlush(threadId, () => {
      flushedCount += 1;
    });
    expect(flushedCount).toBe(0);

    // Return false -> true: drains immediately, settles fades on keptEl, fires scoped event.
    view.rerender(renderTree({ id: threadId }));
    expect(isThreadVisible(threadId)).toBe(true);
    expect(flushedCount).toBe(1);
    expect(observedTargets).toEqual([keptEl]);
    expect(
      keptEl.querySelector("[data-word-fade]")?.hasAttribute("data-word-settled"),
    ).toBe(true);
    expect(tabReturnEvents).toBe(1);

    // Unmount resets visibility cleanly back to default true.
    view.rerender(renderTree(null));
    expect(isThreadVisible(threadId)).toBe(false);
    view.unmount();
    expect(isThreadVisible(threadId)).toBe(true);
  });

  test("KeepAliveStage syncs visibility and tab-return order when slotKey differs from threadId", () => {
    const slotKey = "ch-long";
    const threadA = "thread-perf-200";
    const threadB = "thread-perf-201";
    const events: string[] = [];

    const origMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class MockMO {
      observe() {
        events.push("settleCatchUpFades");
      }
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof MutationObserver;

    try {
      function KeptChannel({ threadId }: { threadId: string }) {
        const slot = useKeptSlot();
        useLayoutEffect(() => {
          if (!slot) return;
          return slot.registerThreadId(threadId);
        }, [slot, threadId]);
        return h(
          "div",
          { className: "chat-prose word-fading" },
          h("span", { "data-word-fade": "" }, threadId),
        );
      }

      type Addr = { id: string; threadId: string };
      const renderTree = (address: Addr | null) =>
        h(KeepAliveStage<Addr>, {
          address,
          keyOf: (a) => a.id,
          same: (a, b) => a.id === b.id && a.threadId === b.threadId,
          renderKept: (kept) => h(KeptChannel, { threadId: kept.threadId }),
          children: h("div", null, "tasks"),
        });

      const view = render(renderTree({ id: slotKey, threadId: threadA }));
      const keptEl = view.getByTestId("kept-page");
      keptEl.addEventListener("chisabot:tab-return", () => {
        events.push("tab-return");
      });
      expect(isThreadVisible(slotKey)).toBe(true);
      expect(isThreadVisible(threadA)).toBe(true);

      // Hide tab: BOTH slotKey and real threadId must throttle to background.
      view.rerender(renderTree(null));
      expect(isThreadVisible(slotKey)).toBe(false);
      expect(isThreadVisible(threadA)).toBe(false);

      let flushedA = 0;
      scheduleThreadFlush(threadA, () => {
        flushedA += 1;
        events.push("flushForegroundThread");
      });
      expect(flushedA).toBe(0);

      // Return false -> true: strict order flush -> settleCatchUpFades -> chisabot:tab-return.
      events.length = 0;
      view.rerender(renderTree({ id: slotKey, threadId: threadA }));
      expect(isThreadVisible(threadA)).toBe(true);
      expect(flushedA).toBe(1);
      expect(events).toEqual([
        "flushForegroundThread",
        "settleCatchUpFades",
        "tab-return",
      ]);

      // Switch threadId inside same kept channel while hidden.
      view.rerender(renderTree({ id: slotKey, threadId: threadB }));
      expect(isThreadVisible(threadA)).toBe(true);
      expect(isThreadVisible(threadB)).toBe(true);
      view.rerender(renderTree(null));
      expect(isThreadVisible(threadB)).toBe(false);

      // Unmount restores visibility to true cleanly.
      view.unmount();
      expect(isThreadVisible(slotKey)).toBe(true);
      expect(isThreadVisible(threadB)).toBe(true);
    } finally {
      globalThis.MutationObserver = origMO;
    }
  });

  test("SmoothStreamdown detects math inside a chunk sealed in the same render pass", async () => {
    window.localStorage.setItem(PACED_REVEAL_STORAGE_KEY, "0");
    const { container, rerender } = render(
      h(SmoothStreamdown, {
        className: "chat-prose",
        streaming: true,
        children: "开场说明。",
      }),
    );
    expect(container.querySelectorAll(".katex").length).toBe(0);

    // Jump > 256 chars in one update with inline math before the \n\n seal boundary.
    const sealedWithMath = `开场说明。\n\n这里包含公式 $x^2 + 1 = 2$，以及${"补充说明".repeat(70)}。\n\n尾部纯文本。`;
    rerender(
      h(SmoothStreamdown, {
        className: "chat-prose",
        streaming: true,
        children: sealedWithMath,
      }),
    );
    await waitFor(() => {
      expect(container.querySelectorAll(".katex").length).toBe(1);
    });
  });

  test("DisplayMath update() does not rerun on unrelated sibling prose updates", () => {
    let offsetWidthReads = 0;
    let observerCount = 0;
    globalThis.ResizeObserver = class MockRO implements ResizeObserver {
      constructor() {
        observerCount += 1;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const origDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth",
    );
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains("chat-math-fit-content")) {
          offsetWidthReads += 1;
        }
        return 120;
      },
    });

    try {
      const stableFormula = h("span", { className: "katex" }, "E=mc^2");
      let setProse: ((next: string) => void) | null = null;

      function Parent() {
        const [prose, _setProse] = useState("p0");
        setProse = _setProse;
        return h(
          "div",
          null,
          h(DisplayMath, { className: "katex-display" }, stableFormula),
          h("p", null, prose),
        );
      }

      render(h(Parent));
      expect(observerCount).toBe(1);
      const readsAfterMount = offsetWidthReads;
      expect(readsAfterMount).toBeGreaterThan(0);

      for (let i = 1; i <= 5; i++) {
        act(() => {
          setProse?.(`p${i}`);
        });
      }
      expect(offsetWidthReads).toBe(readsAfterMount);
    } finally {
      if (origDescriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetWidth",
          origDescriptor,
        );
      }
    }
  });
});

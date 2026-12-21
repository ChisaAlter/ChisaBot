import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h, useRef } from "react";
import {
  FOLLOW_GLIDING_ATTR,
  REFLOW_SUPPRESS_MS,
  SettleAtEnd,
  shouldNestedScrollerGuardWheel,
  TAB_RETURN_EVENT,
} from "@/components/channels/transcript/settle-at-end";
import { MessageScrollerProvider } from "@/components/ui/message-scroller";

const originalResizeObserver = globalThis.ResizeObserver;
const originalRAF = globalThis.requestAnimationFrame;
const originalCAF = globalThis.cancelAnimationFrame;

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
  globalThis.requestAnimationFrame = originalRAF;
  globalThis.cancelAnimationFrame = originalCAF;
});

function createControlledResizeAndRaf() {
  const roCallbacks: ResizeObserverCallback[] = [];
  let nextRaf = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();

  globalThis.ResizeObserver = class MockResizeObserver {
    private cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      roCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      const idx = roCallbacks.indexOf(this.cb);
      if (idx >= 0) roCallbacks.splice(idx, 1);
    }
  } as unknown as typeof ResizeObserver;

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextRaf++;
    rafQueue.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;

  globalThis.cancelAnimationFrame = ((id: number) => {
    rafQueue.delete(id);
  }) as typeof cancelAnimationFrame;

  return {
    triggerResize() {
      for (const cb of [...roCallbacks]) {
        cb([], {} as ResizeObserver);
      }
    },
    flushRaf(now: number) {
      const pending = [...rafQueue.values()];
      rafQueue.clear();
      for (const cb of pending) cb(now);
    },
    pendingRafs: () => rafQueue.size,
  };
}

function parseTranslateY(transform: string): number {
  const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(transform);
  return match ? Number(match[1]) : 0;
}

/**
 * Mirrors CSS Overflow Level 3 semantics in Chrome:
 * positive `translateY` on `content` inflates `viewport.scrollHeight`, and
 * shrinking `scrollHeight` immediately clamps `viewport.scrollTop`.
 */
function defineChromeLikeScrollGeometry(
  el: HTMLElement,
  initial: {
    clientHeight: number;
    clientWidth?: number;
    scrollHeight: number;
    scrollTop: number;
  },
  contentForOverflow?: HTMLElement,
) {
  const state = {
    clientHeight: initial.clientHeight,
    clientWidth: initial.clientWidth ?? 800,
    baseScrollHeight: initial.scrollHeight,
    scrollTop: initial.scrollTop,
  };
  const effectiveScrollHeight = () => {
    const inflation = contentForOverflow
      ? Math.max(0, parseTranslateY(contentForOverflow.style.transform))
      : 0;
    return state.baseScrollHeight + inflation;
  };
  const clampScrollTop = () => {
    const max = Math.max(0, effectiveScrollHeight() - state.clientHeight);
    if (state.scrollTop > max) state.scrollTop = max;
    if (state.scrollTop < 0) state.scrollTop = 0;
  };

  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => state.clientHeight,
  });
  Object.defineProperty(el, "clientWidth", {
    configurable: true,
    get: () => state.clientWidth,
  });
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => effectiveScrollHeight(),
  });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => {
      clampScrollTop();
      return state.scrollTop;
    },
    set: (value: number) => {
      state.scrollTop = value;
      clampScrollTop();
    },
  });
  el.scrollTo = ((
    options?: ScrollToOptions | number,
    y?: number,
  ): void => {
    if (typeof options === "number") {
      state.scrollTop = y ?? 0;
    } else if (options && typeof options.top === "number") {
      state.scrollTop = options.top;
    }
    clampScrollTop();
  }) as typeof el.scrollTo;

  return {
    get scrollHeight() {
      return state.baseScrollHeight;
    },
    set scrollHeight(value: number) {
      state.baseScrollHeight = value;
      clampScrollTop();
    },
    get clientWidth() {
      return state.clientWidth;
    },
    set clientWidth(value: number) {
      state.clientWidth = value;
    },
    get clientHeight() {
      return state.clientHeight;
    },
    set clientHeight(value: number) {
      state.clientHeight = value;
      clampScrollTop();
    },
    get scrollTop() {
      clampScrollTop();
      return state.scrollTop;
    },
    set scrollTop(value: number) {
      state.scrollTop = value;
      clampScrollTop();
    },
    get effectiveScrollHeight() {
      return effectiveScrollHeight();
    },
  };
}

function Harness({
  onRefs,
}: {
  onRefs: (refs: {
    keptPage: HTMLDivElement | null;
    viewport: HTMLDivElement | null;
    content: HTMLDivElement | null;
    pre: HTMLPreElement | null;
  }) => void;
}) {
  const keptRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const slackRef = useRef<HTMLDivElement | null>(null);

  return h(
    MessageScrollerProvider,
    { autoScroll: false },
    h(
      "div",
      {
        "data-testid": "kept-page",
        "data-visible": "true",
        ref: (node: HTMLDivElement | null) => {
          keptRef.current = node;
          onRefs({
            keptPage: keptRef.current,
            viewport: viewportRef.current,
            content: contentRef.current,
            pre: preRef.current,
          });
        },
      },
      h(
        "div",
        { "data-slot": "message-scroller" },
        h(
          "div",
          {
            "data-slot": "message-scroller-viewport",
            ref: (node: HTMLDivElement | null) => {
              viewportRef.current = node;
              onRefs({
                keptPage: keptRef.current,
                viewport: viewportRef.current,
                content: contentRef.current,
                pre: preRef.current,
              });
            },
          },
          h(
            "div",
            {
              "data-slot": "message-scroller-content",
              ref: (node: HTMLDivElement | null) => {
                contentRef.current = node;
                onRefs({
                  keptPage: keptRef.current,
                  viewport: viewportRef.current,
                  content: contentRef.current,
                  pre: preRef.current,
                });
              },
            },
            h(
              "pre",
              {
                ref: (node: HTMLPreElement | null) => {
                  preRef.current = node;
                  onRefs({
                    keptPage: keptRef.current,
                    viewport: viewportRef.current,
                    content: contentRef.current,
                    pre: preRef.current,
                  });
                },
                style: { overflowY: "auto" },
              },
              h("code", null, "line 1\nline 2\nline 3"),
            ),
          ),
        ),
        h("div", { ref: slackRef, style: { display: "none" } }),
        h(SettleAtEnd, {
          hydrating: false,
          newestUserMessageId: "u-1",
          slack: slackRef,
          viewport: viewportRef,
        }),
      ),
    ),
  );
}

describe("SettleAtEnd follow spring, nested wheel guard, and tab return", () => {
  test("wheel-up inside a scrollable <pre> preserves pin; top-of-pre and outer wheel-up detach", () => {
    createControlledResizeAndRaf();
    const refs: {
      keptPage: HTMLDivElement | null;
      viewport: HTMLDivElement | null;
      content: HTMLDivElement | null;
      pre: HTMLPreElement | null;
    } = { keptPage: null, viewport: null, content: null, pre: null };

    render(
      h(Harness, {
        onRefs: (next) => {
          Object.assign(refs, next);
        },
      }),
    );

    const { viewport, pre } = refs;
    expect(viewport).not.toBeNull();
    expect(pre).not.toBeNull();
    if (!viewport || !pre) return;

    defineChromeLikeScrollGeometry(viewport, {
      clientHeight: 400,
      scrollHeight: 1200,
      scrollTop: 800,
    });
    const preGeom = defineChromeLikeScrollGeometry(pre, {
      clientHeight: 120,
      scrollHeight: 400,
      scrollTop: 80,
    });

    expect(viewport.getAttribute("data-cb-pinned")).toBe("true");
    expect(shouldNestedScrollerGuardWheel(pre, viewport, -60)).toBe(true);

    // Wheel-up inside scrollable <pre> with remaining scroll room keeps pin active.
    fireEvent.wheel(pre, { deltaY: -60 });
    expect(viewport.getAttribute("data-cb-pinned")).toBe("true");

    // Once <pre> hits scrollTop = 0, wheel-up chains out and detaches pin.
    preGeom.scrollTop = 0;
    expect(shouldNestedScrollerGuardWheel(pre, viewport, -60)).toBe(false);
    fireEvent.wheel(pre, { deltaY: -60 });
    expect(viewport.getAttribute("data-cb-pinned")).toBeNull();
  });

  test("outer wheel-up mid-glide hands off scrollTop with < 1px visual jump even with Chrome scrollHeight inflation", () => {
    const env = createControlledResizeAndRaf();
    const refs: {
      keptPage: HTMLDivElement | null;
      viewport: HTMLDivElement | null;
      content: HTMLDivElement | null;
      pre: HTMLPreElement | null;
    } = { keptPage: null, viewport: null, content: null, pre: null };

    render(
      h(Harness, {
        onRefs: (next) => {
          Object.assign(refs, next);
        },
      }),
    );

    const { viewport, content } = refs;
    if (!viewport || !content) return;

    const geom = defineChromeLikeScrollGeometry(
      viewport,
      {
        clientHeight: 400,
        scrollHeight: 1200,
        scrollTop: 800,
      },
      content,
    );

    // Establish initial baseline at max = 800.
    act(() => {
      env.triggerResize();
    });
    expect(content.style.transform).toBe("");

    // Streaming burst grows scrollHeight by +48px -> clamped to +32px,
    // Chrome inflates effectiveScrollHeight to 1248 + 32 = 1280, while scrollTop stays at trueMax = 848.
    geom.scrollHeight = 1248;
    act(() => {
      env.triggerResize();
    });
    expect(geom.scrollTop).toBe(848);
    expect(geom.effectiveScrollHeight).toBe(1280);
    expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBe("true");

    const beforeOffset = parseTranslateY(content.style.transform);
    expect(beforeOffset).toBe(32);
    const visualBefore = 1000 - geom.scrollTop + beforeOffset;

    // Repeated RO tick while gliding must NOT inflate scrollTop or invert offset.
    act(() => {
      env.triggerResize();
    });
    expect(geom.scrollTop).toBe(848);
    expect(parseTranslateY(content.style.transform)).toBe(32);

    // Outer wheel-up detaches mid-glide with zero double-subtraction.
    fireEvent.wheel(viewport, { deltaY: -40 });
    expect(viewport.getAttribute("data-cb-pinned")).toBeNull();
    expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBeNull();
    expect(content.style.transform).toBe("");
    const visualAfter = 1000 - geom.scrollTop;
    expect(Math.abs(visualAfter - visualBefore)).toBeLessThan(1);
    expect(env.pendingRafs()).toBe(0);
  });

  test("additive streaming with Chrome scrollHeight inflation never oscillates negative and keeps scrollTop pinned", () => {
    const env = createControlledResizeAndRaf();
    const refs: {
      keptPage: HTMLDivElement | null;
      viewport: HTMLDivElement | null;
      content: HTMLDivElement | null;
      pre: HTMLPreElement | null;
    } = { keptPage: null, viewport: null, content: null, pre: null };

    render(
      h(Harness, {
        onRefs: (next) => {
          Object.assign(refs, next);
        },
      }),
    );

    const { viewport, content } = refs;
    if (!viewport || !content) return;

    const geom = defineChromeLikeScrollGeometry(
      viewport,
      {
        clientHeight: 400,
        scrollHeight: 1200,
        scrollTop: 800,
      },
      content,
    );

    act(() => {
      env.triggerResize();
    });

    let now = performance.now();
    const seenOffsets: number[] = [];
    for (let chunk = 0; chunk < 5; chunk += 1) {
      geom.scrollHeight += 24;
      act(() => {
        env.triggerResize();
        env.triggerResize(); // extra RO tick while positive translateY is live
      });
      const offsetAfterGrowth = parseTranslateY(content.style.transform);
      seenOffsets.push(offsetAfterGrowth);
      expect(offsetAfterGrowth).toBeGreaterThanOrEqual(0);
      expect(geom.scrollTop).toBe(geom.scrollHeight - geom.clientHeight);

      now += 16.7;
      act(() => {
        env.flushRaf(now);
        env.triggerResize(); // RO tick right after transform decay
      });
      const offsetAfterTick = parseTranslateY(content.style.transform);
      seenOffsets.push(offsetAfterTick);
      expect(offsetAfterTick).toBeGreaterThanOrEqual(0);
      expect(geom.scrollTop).toBe(geom.scrollHeight - geom.clientHeight);
    }

    for (let i = 0; i < 60 && env.pendingRafs() > 0; i += 1) {
      now += 16.7;
      act(() => {
        env.flushRaf(now);
      });
      expect(parseTranslateY(content.style.transform)).toBeGreaterThanOrEqual(0);
    }

    expect(Math.min(...seenOffsets)).toBeGreaterThanOrEqual(0);
    expect(content.style.transform).toBe("");
    expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBeNull();
    expect(geom.scrollTop).toBe(geom.scrollHeight - geom.clientHeight);
  });

  test("resets lastTickAt after settle so the next burst does not snap 6 frames forward", () => {
    const env = createControlledResizeAndRaf();
    const refs: {
      keptPage: HTMLDivElement | null;
      viewport: HTMLDivElement | null;
      content: HTMLDivElement | null;
      pre: HTMLPreElement | null;
    } = { keptPage: null, viewport: null, content: null, pre: null };

    render(
      h(Harness, {
        onRefs: (next) => {
          Object.assign(refs, next);
        },
      }),
    );

    const { viewport, content } = refs;
    if (!viewport || !content) return;

    const geom = defineChromeLikeScrollGeometry(
      viewport,
      {
        clientHeight: 400,
        scrollHeight: 1200,
        scrollTop: 800,
      },
      content,
    );

    act(() => {
      env.triggerResize();
    });

    // First burst settles completely.
    geom.scrollHeight = 1220;
    act(() => {
      env.triggerResize();
    });
    let t = performance.now();
    for (let i = 0; i < 60 && env.pendingRafs() > 0; i += 1) {
      t += 16.7;
      act(() => {
        env.flushRaf(t);
      });
    }
    expect(content.style.transform).toBe("");

    // Second burst starts after > 600ms idle gap: frame 1 must NOT snap ~74% away.
    const originalNow = performance.now;
    const idleTime = t + 800;
    performance.now = () => idleTime;
    try {
      geom.scrollHeight = 1252;
      act(() => {
        env.triggerResize();
      });
      expect(parseTranslateY(content.style.transform)).toBe(32);

      act(() => {
        env.flushRaf(idleTime + 16.7);
      });
      const afterFirstFrame = parseTranslateY(content.style.transform);
      expect(afterFirstFrame).toBeGreaterThan(20);
    } finally {
      performance.now = originalNow;
    }
  });

  test("suppresses follow spring during width-change reflow window so reflow glide is never clobbered", () => {
    const env = createControlledResizeAndRaf();
    const refs: {
      keptPage: HTMLDivElement | null;
      viewport: HTMLDivElement | null;
      content: HTMLDivElement | null;
      pre: HTMLPreElement | null;
    } = { keptPage: null, viewport: null, content: null, pre: null };

    render(
      h(Harness, {
        onRefs: (next) => {
          Object.assign(refs, next);
        },
      }),
    );

    const { viewport, content } = refs;
    if (!viewport || !content) return;

    const geom = defineChromeLikeScrollGeometry(
      viewport,
      {
        clientHeight: 400,
        clientWidth: 810,
        scrollHeight: 1200,
        scrollTop: 800,
      },
      content,
    );

    const originalNow = performance.now;
    let clock = 1000;
    performance.now = () => clock;
    try {
      act(() => {
        env.triggerResize();
      });

      // Narrow viewport 810 -> 580.
      geom.clientWidth = 580;
      act(() => {
        env.triggerResize();
      });
      expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBeNull();
      expect(content.style.transform).toBe("");

      // Subsequent virtua row-height remeasure tick 16ms later inside reflow window.
      clock += 16;
      geom.scrollHeight = 1280;
      act(() => {
        env.triggerResize();
      });
      expect(geom.scrollTop).toBe(880);
      expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBeNull();
      expect(content.style.transform).toBe("");

      // Once reflow window expires, streaming resumes follow spring normally.
      clock += REFLOW_SUPPRESS_MS + 20;
      geom.scrollHeight = 1304;
      act(() => {
        env.triggerResize();
      });
      expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBe("true");
      expect(parseTranslateY(content.style.transform)).toBe(24);
    } finally {
      performance.now = originalNow;
    }
  });

  test("chisabot:tab-return snaps pinned bottom immediately with offset = 0 and cleared transform", () => {
    const env = createControlledResizeAndRaf();
    const refs: {
      keptPage: HTMLDivElement | null;
      viewport: HTMLDivElement | null;
      content: HTMLDivElement | null;
      pre: HTMLPreElement | null;
    } = { keptPage: null, viewport: null, content: null, pre: null };

    render(
      h(Harness, {
        onRefs: (next) => {
          Object.assign(refs, next);
        },
      }),
    );

    const { keptPage, viewport, content } = refs;
    if (!keptPage || !viewport || !content) return;

    const geom = defineChromeLikeScrollGeometry(
      viewport,
      {
        clientHeight: 400,
        scrollHeight: 1200,
        scrollTop: 800,
      },
      content,
    );

    act(() => {
      env.triggerResize();
    });

    geom.scrollHeight = 1230;
    act(() => {
      env.triggerResize();
    });
    expect(content.style.transform).not.toBe("");
    expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBe("true");

    // Simulate KeepAliveStage step 3 (non-bubbling event dispatched directly on kept-page box).
    act(() => {
      keptPage.dispatchEvent(
        new CustomEvent(TAB_RETURN_EVENT, { bubbles: false }),
      );
    });

    expect(content.style.transform).toBe("");
    expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBeNull();
    expect(geom.scrollTop).toBe(830);
    expect(env.pendingRafs()).toBe(0);
  });

  test("ignores Chromium integer scrollHeight rounding noise for fractional translateY at DPR=2", () => {
    const env = createControlledResizeAndRaf();
    const refs: {
      keptPage: HTMLDivElement | null;
      viewport: HTMLDivElement | null;
      content: HTMLDivElement | null;
      pre: HTMLPreElement | null;
    } = { keptPage: null, viewport: null, content: null, pre: null };

    render(
      h(Harness, {
        onRefs: (next) => {
          Object.assign(refs, next);
        },
      }),
    );

    const { viewport, content } = refs;
    if (!viewport || !content) return;

    let baseScrollHeight = 1200;
    const clientHeight = 400;
    let scrollTop = 800;
    const effectiveScrollHeight = () => {
      const inflation = Math.round(
        Math.max(0, parseTranslateY(content.style.transform)),
      );
      return baseScrollHeight + inflation;
    };
    const clamp = () => {
      const max = Math.max(0, effectiveScrollHeight() - clientHeight);
      if (scrollTop > max) scrollTop = max;
      if (scrollTop < 0) scrollTop = 0;
    };

    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(viewport, "clientWidth", {
      configurable: true,
      get: () => 800,
    });
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      get: () => effectiveScrollHeight(),
    });
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => {
        clamp();
        return scrollTop;
      },
      set: (value: number) => {
        scrollTop = value;
        clamp();
      },
    });
    viewport.scrollTo = ((
      options?: ScrollToOptions | number,
      y?: number,
    ): void => {
      if (typeof options === "number") {
        scrollTop = y ?? 0;
      } else if (options && typeof options.top === "number") {
        scrollTop = options.top;
      }
      clamp();
    }) as typeof viewport.scrollTo;

    const originalDprDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "devicePixelRatio",
    );
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      get: () => 2,
    });
    const originalNow = performance.now;
    let clock = 1000;
    performance.now = () => clock;
    try {
      act(() => {
        env.triggerResize();
      });

      // Produce a fractional 0.5px DPR=2 translateY offset (e.g. 24 -> ~14.5/19.5px on ticks).
      baseScrollHeight = 1221;
      act(() => {
        env.triggerResize();
      });
      expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBe("true");

      let now = clock;
      let sawFractional = false;
      for (let i = 0; i < 40 && env.pendingRafs() > 0; i += 1) {
        now += 16.7;
        clock = now;
        act(() => {
          env.flushRaf(now);
        });
        const before = parseTranslateY(content.style.transform);
        if (Math.abs(before - Math.round(before)) > 0.1) {
          sawFractional = true;
        }
        act(() => {
          env.triggerResize();
          env.triggerResize();
        });
        const after = parseTranslateY(content.style.transform);
        expect(after).toBeCloseTo(before, 5);
        expect(after).toBeGreaterThanOrEqual(0);
      }

      expect(sawFractional).toBe(true);
      expect(content.style.transform).toBe("");
      expect(viewport.getAttribute(FOLLOW_GLIDING_ATTR)).toBeNull();
    } finally {
      performance.now = originalNow;
      if (originalDprDescriptor) {
        Object.defineProperty(window, "devicePixelRatio", originalDprDescriptor);
      } else {
        delete (window as { devicePixelRatio?: number }).devicePixelRatio;
      }
    }
  });
});

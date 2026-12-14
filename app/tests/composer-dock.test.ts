import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";
import * as React from "react";
import {
  applyDockDrag,
  COMPOSER_INSET_REQUEST_EVENT,
  COMPOSER_INSET_SYNC_EVENT,
  clampDockRect,
  DOCK_BOTTOM_SCRIM_MAX_B,
  DOCK_MIN_B,
  DOCK_MIN_H,
  dockEntryToRect,
  dockRectToEntry,
  measureVisibleDockStartRect,
  parseDockPrefs,
  resolveDockRect,
} from "../src/components/channels/composer/dock-geometry";
import {
  COMPOSER_DOCK_STORAGE_KEY,
  readDockPrefs,
  resetDockModePref,
  resetDockPrefsCache,
  saveDockModePref,
} from "../src/components/channels/composer/dock-prefs";
import { measureViewportScrollbarGutters } from "../src/components/ui/scrollbar-gutters";

describe("composer dock geometry bottom clearance", () => {
  test("exports 16px bottom clearance and 20px bottom scrim threshold", () => {
    expect(DOCK_MIN_B).toBe(16);
    expect(DOCK_BOTTOM_SCRIM_MAX_B).toBe(20);
  });

  test("parseDockPrefs discards legacy v1, legacy v2 (704px/0px), and invalid payloads", () => {
    expect(parseDockPrefs(null)).toEqual({ v: 3 });
    expect(parseDockPrefs("not-json")).toEqual({ v: 3 });
    expect(
      parseDockPrefs(JSON.stringify({ x: 100, b: 0, w: 704, h: null })),
    ).toEqual({ v: 3 });
    expect(
      parseDockPrefs(
        JSON.stringify({
          v: 2,
          wide: { dx: 0, b: 0, w: 704, h: null },
        }),
      ),
    ).toEqual({ v: 3 });

    expect(
      parseDockPrefs(
        JSON.stringify({
          v: 3,
          wide: { dx: 0, b: 16, w: 736, h: null },
          narrow: { dx: 0, b: 24, w: 480, h: 180 },
        }),
      ),
    ).toEqual({
      v: 3,
      wide: { dx: 0, b: 16, w: 736, h: null },
      narrow: { dx: 0, b: 24, w: 480, h: 180 },
    });
  });

  test("clampDockRect enforces DOCK_MIN_B while degrading gracefully on very short panes", () => {
    const pillFromZero = clampDockRect(
      { x: 100, b: 0, w: 736, h: null },
      { w: 1000, h: 700 },
      48,
    );
    expect(pillFromZero.b).toBe(16);

    const cardFromZero = clampDockRect(
      { x: 100, b: 0, w: 736, h: 220 },
      { w: 1000, h: 700 },
      220,
    );
    expect(cardFromZero.b).toBe(16);
    expect(cardFromZero.h).toBe(220);

    const tightPane = clampDockRect(
      { x: 0, b: 0, w: 500, h: null },
      { w: 600, h: 128 },
      48,
    );
    expect(tightPane.b).toBe(8);

    const extremeTinyPane = clampDockRect(
      { x: 0, b: 0, w: 500, h: null },
      { w: 600, h: 100 },
      48,
    );
    expect(extremeTinyPane.b).toBe(0);

    const resolved = resolveDockRect(
      { v: 3, wide: { dx: 0, b: 0, w: 736, h: null } },
      { w: 1000, h: 700 },
      48,
    );
    expect(resolved?.b).toBe(16);
    expect(resolved?.w).toBe(736);

    const shortNaturalCard = clampDockRect(
      { x: 100, b: 16, w: 736, h: 101 },
      { w: 1117, h: 850 },
      101,
    );
    expect(shortNaturalCard.b).toBe(16);
    expect(shortNaturalCard.h).toBe(101);

    const corruptedTinyHeight = clampDockRect(
      { x: 100, b: 16, w: 736, h: 10 },
      { w: 1117, h: 850 },
      101,
    );
    expect(corruptedTinyHeight.b).toBe(16);
    expect(corruptedTinyHeight.h).toBe(101);
  });

  test("applyDockDrag clamps downward movement at DOCK_MIN_B for pill and card", () => {
    const pillDraggedDown = applyDockDrag(
      { x: 132, b: 24, w: 736, h: null },
      "s",
      0,
      200,
      { w: 1000, h: 700 },
      48,
    );
    expect(pillDraggedDown.b).toBe(16);
    expect(pillDraggedDown.h).toBeNull();

    const pillDraggedUp = applyDockDrag(
      { x: 132, b: 16, w: 736, h: null },
      "s",
      0,
      -120,
      { w: 1000, h: 700 },
      48,
    );
    expect(pillDraggedUp.b).toBe(136);
    expect(pillDraggedUp.b).toBeGreaterThan(DOCK_BOTTOM_SCRIM_MAX_B);

    for (const dir of ["s", "se", "sw"] as const) {
      const cardDraggedDown = applyDockDrag(
        { x: 132, b: 24, w: 736, h: 240 },
        dir,
        0,
        300,
        { w: 1000, h: 700 },
        240,
      );
      expect(cardDraggedDown.b).toBe(16);
      expect(cardDraggedDown.h).toBe(248);
    }

    const cardShrunkToMin = applyDockDrag(
      { x: 132, b: 16, w: 736, h: 200 },
      "s",
      0,
      -500,
      { w: 1000, h: 700 },
      200,
    );
    expect(cardShrunkToMin.h).toBe(DOCK_MIN_H);
    expect(cardShrunkToMin.b).toBe(96);

    // Codex R1 复现用例：约 101px 展开卡片在 b=16 起首次向下拖 10px，禁止溢出穿底（h=120, b=-3）
    const shortCardDragDown = applyDockDrag(
      { x: 190, b: 16, w: 736, h: 101 },
      "s",
      0,
      10,
      { w: 1117, h: 850 },
      101,
    );
    expect(shortCardDragDown.b).toBe(16);
    expect(shortCardDragDown.h).toBe(101);

    // 若从高位悬浮起向下大跨度拖拽，也严守 b >= DOCK_MIN_B
    const shortCardDragFromHigh = applyDockDrag(
      { x: 190, b: 150, w: 736, h: 101 },
      "s",
      0,
      200,
      { w: 1117, h: 850 },
      101,
    );
    expect(shortCardDragFromHigh.b).toBe(16);
    expect(shortCardDragFromHigh.h).toBe(235);

    // 顶边轻拖时不应反向把 101px 短卡片突变成 DOCK_MIN_H(120)
    const shortCardTopDrag = applyDockDrag(
      { x: 190, b: 16, w: 736, h: 101 },
      "n",
      0,
      4,
      { w: 1117, h: 850 },
      101,
    );
    expect(shortCardTopDrag.b).toBe(16);
    expect(shortCardTopDrag.h).toBe(101);
  });

  test("measureVisibleDockStartRect and dockEntryToRect enforce bottom gap", () => {
    const paneRect = {
      left: 248,
      top: 48,
      right: 1248,
      bottom: 748,
      width: 1000,
      height: 700,
    };
    const cardFrameRect = {
      left: 380,
      top: 631,
      right: 1116,
      bottom: 732,
      width: 736,
      height: 101,
    };
    const cardStart = measureVisibleDockStartRect(
      cardFrameRect,
      paneRect,
      false,
      true,
      null,
    );
    expect(cardStart.start).toEqual({ x: 132, b: 16, w: 736, h: 101 });
    const cardDraggedDown = applyDockDrag(
      cardStart.start,
      "s",
      0,
      10,
      { w: paneRect.width, h: paneRect.height },
      cardStart.contentH,
    );
    expect(cardDraggedDown.b).toBe(16);
    expect(cardDraggedDown.h).toBe(101);
    const flushFrameRect = {
      left: 380,
      top: 700,
      right: 1116,
      bottom: 748,
      width: 736,
      height: 48,
    };
    const measured = measureVisibleDockStartRect(
      flushFrameRect,
      paneRect,
      true,
      true,
      null,
    );
    expect(measured.start.b).toBe(16);
    expect(measured.start.w).toBe(736);
    expect(measured.start.x).toBe(132);

    const entry = dockRectToEntry(measured.start, paneRect.width);
    expect(entry.dx).toBe(0);
    expect(dockEntryToRect(entry, { w: 1000, h: 700 }, 48).b).toBe(16);
  });
});

describe("composer dock storage migration to v3", () => {
  const previousWindow = globalThis.window;
  let backing: Map<string, string>;

  beforeEach(() => {
    backing = new Map<string, string>();
    resetDockPrefsCache();
    (globalThis as { window: unknown }).window = {
      localStorage: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => {
          backing.set(key, value);
        },
        removeItem: (key: string) => {
          backing.delete(key);
        },
      },
    };
  });

  afterEach(() => {
    resetDockPrefsCache();
    (globalThis as { window: unknown }).window = previousWindow;
  });

  test("readDockPrefs removes legacy v2 cache and saves v3 prefs", () => {
    backing.set(
      COMPOSER_DOCK_STORAGE_KEY,
      JSON.stringify({ v: 2, wide: { dx: 0, b: 0, w: 704, h: null } }),
    );
    const cleaned = readDockPrefs();
    expect(cleaned).toEqual({ v: 3 });
    expect(backing.has(COMPOSER_DOCK_STORAGE_KEY)).toBe(false);

    const saved = saveDockModePref("wide", {
      dx: 0,
      b: 16,
      w: 736,
      h: null,
    });
    expect(saved.v).toBe(3);
    expect(JSON.parse(backing.get(COMPOSER_DOCK_STORAGE_KEY) ?? "{}")).toEqual(
      {
        v: 3,
        wide: { dx: 0, b: 16, w: 736, h: null },
      },
    );

    const afterReset = resetDockModePref("wide");
    expect(afterReset).toEqual({ v: 3 });
    expect(backing.has(COMPOSER_DOCK_STORAGE_KEY)).toBe(false);
  });
});

describe("measureViewportScrollbarGutters cross-browser safety", () => {
  const previousGetComputedStyle = globalThis.getComputedStyle;

  afterEach(() => {
    globalThis.getComputedStyle = previousGetComputedStyle;
  });

  test("falls back safely when CSSStyleDeclaration lacks scrollbarGutter (Safari <= 18.1)", () => {
    expect(measureViewportScrollbarGutters(null)).toEqual({ left: 0, right: 0 });

    const fakeViewport = {
      offsetWidth: 680,
      clientWidth: 660,
    } as unknown as HTMLElement;

    globalThis.getComputedStyle = (() =>
      ({
        borderLeftWidth: "0px",
        borderRightWidth: "0px",
        scrollbarGutter: undefined,
        getPropertyValue: () => "",
      }) as unknown as CSSStyleDeclaration) as typeof getComputedStyle;

    expect(measureViewportScrollbarGutters(fakeViewport)).toEqual({
      left: 0,
      right: 20,
    });
  });

  test("splits symmetric gutters via getPropertyValue('scrollbar-gutter') for both-edges", () => {
    const fakeViewport = {
      offsetWidth: 680,
      clientWidth: 660,
    } as unknown as HTMLElement;

    globalThis.getComputedStyle = (() =>
      ({
        borderLeftWidth: "0px",
        borderRightWidth: "0px",
        scrollbarGutter: undefined,
        getPropertyValue: (prop: string) =>
          prop === "scrollbar-gutter" ? "stable both-edges" : "",
      }) as unknown as CSSStyleDeclaration) as typeof getComputedStyle;

    expect(measureViewportScrollbarGutters(fakeViewport)).toEqual({
      left: 10,
      right: 10,
    });
  });
});

describe("ComposerDock MutationObserver scope & message insert isolation", () => {
  let registeredHere = false;
  let ComposerDock: typeof import("../src/components/channels/composer/dock").ComposerDock;
  let KeptVisibilityContext: typeof import("../src/lib/kept-visible").KeptVisibilityContext;
  let createKeptVisibility: typeof import("../src/lib/kept-visible").createKeptVisibility;

  beforeAll(async () => {
    if (
      typeof window === "undefined" ||
      typeof globalThis.getComputedStyle !== "function"
    ) {
      GlobalRegistrator.register({ url: "http://localhost/" });
      registeredHere = true;
    }
    const [dockMod, keptMod] = await Promise.all([
      import("../src/components/channels/composer/dock"),
      import("../src/lib/kept-visible"),
    ]);
    ComposerDock = dockMod.ComposerDock;
    KeptVisibilityContext = keptMod.KeptVisibilityContext;
    createKeptVisibility = keptMod.createKeptVisibility;
  });

  afterAll(async () => {
    await act(async () => {});
    if (registeredHere) {
      await GlobalRegistrator.unregister();
      registeredHere = false;
    }
  });

  test("inserting 50 message nodes into pane does not trigger syncInset or dock measurement", async () => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    try {
      const view = render(
        React.createElement(
          "div",
          { className: "chat-pane" },
          React.createElement(
            "div",
            { "data-slot": "message-scroller-viewport" },
            React.createElement("div", { className: "msg-list" }),
            React.createElement("div", { className: "chat-scroll-pad" }),
          ),
          React.createElement(
            ComposerDock,
            null,
            React.createElement(
              "div",
              { className: "composer-frame" },
              React.createElement("div", { className: "glass-composer" }),
            ),
          ),
        ),
      );

      await act(async () => {
        await Promise.resolve();
      });

      const pane = view.container.querySelector<HTMLElement>(".chat-pane");
      const msgList = view.container.querySelector<HTMLElement>(".msg-list");
      const composer =
        view.container.querySelector<HTMLElement>(".glass-composer");
      if (!pane || !msgList || !composer) {
        throw new Error("Expected dock DOM fixtures to be mounted");
      }

      let syncCount = 0;
      const origRect = composer.getBoundingClientRect.bind(composer);
      composer.getBoundingClientRect = () => {
        syncCount += 1;
        return origRect();
      };

      // Insert 50 message nodes into the chat message list inside pane.
      for (let i = 0; i < 50; i += 1) {
        const msg = document.createElement("div");
        msg.className = "msg-bubble";
        msg.textContent = `message-${i}`;
        msgList.appendChild(msg);
      }

      // Flush MutationObserver microtasks and any scheduled ticks.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(syncCount).toBe(0);

      // Mutating a direct child of ComposerDock still schedules syncInset.
      const box =
        view.container.querySelector<HTMLElement>(".chat-composer-box");
      if (!box) {
        throw new Error("Expected .chat-composer-box to be mounted");
      }
      const strip = document.createElement("div");
      strip.className = "parallel-task-strip";
      box.appendChild(strip);

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(syncCount).toBeGreaterThan(0);
    } finally {
      cleanup();
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });

  test("re-syncs padding-bottom and bottom-pill when lazy ChatTranscript replaces fallback .chat-scroll-pad", async () => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    const makeRect = (
      left: number,
      top: number,
      width: number,
      height: number,
    ): DOMRect =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    try {
      let showRealTranscript = false;
      const renderTree = () =>
        React.createElement(
          "div",
          { className: "chat-pane" },
          showRealTranscript
            ? React.createElement(
                "div",
                { className: "transcript-host" },
                React.createElement(
                  "div",
                  { "data-slot": "message-scroller-viewport" },
                  React.createElement(
                    "div",
                    {
                      className: "chat-scroll-pad",
                      "data-testid": "real-scroll-pad",
                    },
                    React.createElement("div", { className: "msg-list" }),
                  ),
                ),
                React.createElement("button", {
                  className: "chat-bottom-pill",
                  type: "button",
                }),
              )
            : React.createElement("div", {
                className: "chat-scroll-pad",
                "data-testid": "fallback-scroll-pad",
              }),
          React.createElement(
            ComposerDock,
            null,
            React.createElement(
              "div",
              { className: "composer-frame" },
              React.createElement("div", { className: "glass-composer" }),
            ),
          ),
        );

      const view = render(renderTree());
      const pane = view.container.querySelector<HTMLElement>(".chat-pane");
      const composer =
        view.container.querySelector<HTMLElement>(".glass-composer");
      if (!pane || !composer) {
        throw new Error("Expected pane and composer to be mounted");
      }

      let composerTop = 636;
      pane.getBoundingClientRect = () => makeRect(0, 0, 1000, 700);
      composer.getBoundingClientRect = () =>
        makeRect(132, composerTop, 736, 684 - composerTop);

      // Simulate lazyPart replacing fallback skeleton with real ChatTranscript viewport + scrollPad + bottomPill.
      showRealTranscript = true;
      view.rerender(renderTree());

      const realPad = view.getByTestId("real-scroll-pad");
      const realViewport = view.container.querySelector<HTMLElement>(
        '[data-slot="message-scroller-viewport"]',
      );
      const bottomPill =
        view.container.querySelector<HTMLElement>(".chat-bottom-pill");
      if (!realViewport || !bottomPill) {
        throw new Error("Expected real viewport and bottom pill");
      }

      let insetSyncEvents = 0;
      realViewport.addEventListener(COMPOSER_INSET_SYNC_EVENT, () => {
        insetSyncEvents += 1;
      });

      // SettleAtEnd dispatches COMPOSER_INSET_REQUEST_EVENT on mount.
      realViewport.dispatchEvent(
        new Event(COMPOSER_INSET_REQUEST_EVENT, { bubbles: true }),
      );

      expect(realPad.style.paddingBottom).toBe("calc(24px + 64px)");
      expect(realPad.style.getPropertyValue("--chat-composer-h")).toBe("64px");
      expect(realPad.style.getPropertyValue("--dock-h")).toBe("64px");
      expect(bottomPill.style.getPropertyValue("--chat-composer-h")).toBe(
        "64px",
      );
      expect(insetSyncEvents).toBe(1);

      // Message inserts inside the newly mounted transcript still do NOT trigger syncInset.
      let syncCount = 0;
      const origRect = composer.getBoundingClientRect;
      composer.getBoundingClientRect = () => {
        syncCount += 1;
        return origRect();
      };
      const msgList = realPad.querySelector<HTMLElement>(".msg-list");
      for (let i = 0; i < 50; i += 1) {
        const row = document.createElement("div");
        row.textContent = `row-${i}`;
        msgList?.appendChild(row);
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(syncCount).toBe(0);

      // Composer growing taller (e.g. multiline/attachments/strip) updates bottom padding dynamically.
      composerTop = 520;
      const box =
        view.container.querySelector<HTMLElement>(".chat-composer-box");
      const strip = document.createElement("div");
      strip.className = "parallel-task-strip";
      strip.getBoundingClientRect = () => makeRect(132, 480, 736, 36);
      box?.insertBefore(strip, box.firstChild);

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(realPad.style.paddingBottom).toBe("calc(24px + 220px)");
      expect(realPad.style.getPropertyValue("--chat-composer-h")).toBe("220px");
      expect(insetSyncEvents).toBeGreaterThanOrEqual(2);
    } finally {
      cleanup();
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });

  test("resyncs newly mounted scrollPad after KeepAliveStage transitions from hidden to visible", async () => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    const makeRect = (
      left: number,
      top: number,
      width: number,
      height: number,
    ): DOMRect =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    try {
      const visibility = createKeptVisibility(false);
      let visible = false;
      let hasTranscript = false;
      const renderTree = () =>
        React.createElement(
          KeptVisibilityContext,
          { value: visibility },
          React.createElement(
            "div",
            {
              "data-testid": "kept-page",
              "data-visible": visible ? "true" : "false",
            },
            React.createElement(
              "div",
              { className: "chat-pane" },
              hasTranscript
                ? React.createElement(
                    "div",
                    { "data-slot": "message-scroller-viewport" },
                    React.createElement("div", {
                      className: "chat-scroll-pad",
                      "data-testid": "kept-scroll-pad",
                    }),
                  )
                : null,
              React.createElement(
                ComposerDock,
                null,
                React.createElement(
                  "div",
                  { className: "composer-frame" },
                  React.createElement("div", { className: "glass-composer" }),
                ),
              ),
            ),
          ),
        );

      const view = render(renderTree());
      const pane = view.container.querySelector<HTMLElement>(".chat-pane");
      const composer =
        view.container.querySelector<HTMLElement>(".glass-composer");
      if (!pane || !composer) {
        throw new Error("Expected pane and composer to be mounted");
      }
      pane.getBoundingClientRect = () => makeRect(0, 0, 1000, 700);
      composer.getBoundingClientRect = () => makeRect(132, 624, 736, 60);

      // Transcript mounts while kept page is hidden: request is skipped while hidden.
      hasTranscript = true;
      view.rerender(renderTree());
      const scrollPad = view.getByTestId("kept-scroll-pad");
      const viewport = view.container.querySelector<HTMLElement>(
        '[data-slot="message-scroller-viewport"]',
      );
      if (!viewport) throw new Error("Expected viewport");

      let syncEvents = 0;
      viewport.addEventListener(COMPOSER_INSET_SYNC_EVENT, () => {
        syncEvents += 1;
      });
      viewport.dispatchEvent(
        new Event(COMPOSER_INSET_REQUEST_EVENT, { bubbles: true }),
      );
      expect(scrollPad.style.paddingBottom).toBe("");
      expect(syncEvents).toBe(0);

      // Switching back to visible immediately syncs bottom clearance.
      visible = true;
      view.rerender(renderTree());
      act(() => {
        visibility.set(true);
      });

      expect(scrollPad.style.paddingBottom).toBe("calc(24px + 76px)");
      expect(scrollPad.style.getPropertyValue("--chat-composer-h")).toBe(
        "76px",
      );
      expect(syncEvents).toBe(1);
    } finally {
      cleanup();
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });
});

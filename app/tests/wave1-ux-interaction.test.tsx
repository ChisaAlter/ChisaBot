import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import {
  applySettingItemReveal,
  focusFirstSettingControl,
  SettingsFind,
  SettingsSearchBox,
  useSettingsSearch,
} from "@/components/settings/settings-search";
import { ThemeProvider } from "@/components/theme-provider";
import { resetToastsForTest, Toaster, toast } from "@/components/ui/toast";
import {
  DEFAULT_TOOLTIP_DELAY,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  TruncatedTooltip,
} from "@/components/ui/tooltip";
import {
  hasKeyboardFocusIntent,
  hasTouchFocusIntent,
  installFocusModality,
} from "@/lib/focus-modality";
import { findEntry, type SettingsViewer } from "@/lib/settings/registry";
import { Route as GeneralSettingsRoute } from "@/routes/_authed/settings/index";
import { installHappyDomInspectGuards } from "./preload-dom";

const STANDARD_VIEWER: SettingsViewer = {
  admin: false,
  extras: [],
  accountsUi: true,
};

const realFetch = globalThis.fetch;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function setDocumentVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: state === "hidden",
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function mockElementBoxMetrics(
  element: HTMLElement,
  metrics: {
    scrollWidth?: number;
    clientWidth?: number;
    scrollHeight?: number;
    clientHeight?: number;
  },
) {
  for (const [key, value] of Object.entries(metrics)) {
    if (value !== undefined) {
      Object.defineProperty(element, key, {
        configurable: true,
        value,
      });
    }
  }
}

beforeAll(() => {
  installHappyDomInspectGuards();
});

afterEach(async () => {
  await act(async () => {
    resetToastsForTest();
  });
  cleanup();
  globalThis.fetch = realFetch;
  setDocumentVisibility("visible");
  delete document.documentElement.dataset.focusModality;
  delete document.documentElement.dataset.pointerType;
  await act(async () => {});
});

describe("1. focus-modality intent refinement", () => {
  test("does not switch pointer modality to keyboard on Escape", () => {
    const teardown = installFocusModality(document);
    try {
      expect(document.documentElement.dataset.focusModality).toBe("pointer");
      expect(hasKeyboardFocusIntent(document)).toBe(false);

      window.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
      expect(document.documentElement.dataset.focusModality).toBe("pointer");
      expect(hasKeyboardFocusIntent(document)).toBe(false);

      window.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }),
      );
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");
      expect(hasKeyboardFocusIntent(document)).toBe(true);
    } finally {
      teardown();
    }
  });

  test("ignores arrow/Home/End keys inside input, textarea, select, and [contenteditable] while keeping Tab", () => {
    const teardown = installFocusModality(document);
    try {
      const { getByTestId } = render(
        <div>
          <input data-testid="ed-input" type="text" />
          <textarea data-testid="ed-textarea" />
          <select data-testid="ed-select">
            <option value="a">A</option>
            <option value="b">B</option>
          </select>
          <div
            contentEditable="true"
            data-testid="ed-ce"
            suppressContentEditableWarning
          >
            <span data-testid="ed-ce-child">editable content</span>
          </div>
          <button data-testid="plain-btn" type="button">
            Action
          </button>
        </div>,
      );

      const editables = [
        getByTestId("ed-input"),
        getByTestId("ed-textarea"),
        getByTestId("ed-select"),
        getByTestId("ed-ce"),
        getByTestId("ed-ce-child"),
      ];
      const editingNavKeys = [
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
      ];

      for (const el of editables) {
        fireEvent.pointerDown(el, { pointerType: "mouse" });
        expect(document.documentElement.dataset.focusModality).toBe("pointer");

        for (const key of editingNavKeys) {
          fireEvent.keyDown(el, { key });
          expect(document.documentElement.dataset.focusModality).toBe(
            "pointer",
          );
        }

        // Tab inside any editable element must still switch to keyboard modality
        fireEvent.keyDown(el, { key: "Tab" });
        expect(document.documentElement.dataset.focusModality).toBe("keyboard");
      }

      // Arrow keys on non-editable controls still activate keyboard modality
      const plainBtn = getByTestId("plain-btn");
      fireEvent.pointerDown(plainBtn, { pointerType: "mouse" });
      expect(document.documentElement.dataset.focusModality).toBe("pointer");
      fireEvent.keyDown(plainBtn, { key: "ArrowRight" });
      expect(document.documentElement.dataset.focusModality).toBe("keyboard");
    } finally {
      teardown();
    }
  });

  test("distinguishes touch pointer from mouse pointer and preserves touch intent across compatibility mousedown", () => {
    const teardown = installFocusModality(document);
    try {
      const { getByTestId } = render(
        <button data-testid="tap-btn" type="button">
          Tap
        </button>,
      );
      const btn = getByTestId("tap-btn");

      const touchPointer = new Event("pointerdown", { bubbles: true });
      Object.defineProperty(touchPointer, "pointerType", { value: "touch" });
      btn.dispatchEvent(touchPointer);

      expect(document.documentElement.dataset.focusModality).toBe("pointer");
      expect(document.documentElement.dataset.pointerType).toBe("touch");
      expect(hasTouchFocusIntent(document)).toBe(true);

      // Synthesized compatibility mousedown right after a touch tap must not clobber touch state
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      expect(hasTouchFocusIntent(document)).toBe(true);
      expect(document.documentElement.dataset.pointerType).toBe("touch");

      // Explicit mouse pointerdown clears touch intent
      const mousePointer = new Event("pointerdown", { bubbles: true });
      Object.defineProperty(mousePointer, "pointerType", { value: "mouse" });
      btn.dispatchEvent(mousePointer);

      expect(hasTouchFocusIntent(document)).toBe(false);
      expect(document.documentElement.dataset.pointerType).toBe("mouse");
      expect(document.documentElement.dataset.focusModality).toBe("pointer");
    } finally {
      teardown();
    }
  });
});

describe("2. Tooltip 350ms anti-flash delay & TruncatedTooltip overflow guard", () => {
  test("uses 350ms default delay to prevent hover flash while honoring explicit delay overrides", async () => {
    expect(DEFAULT_TOOLTIP_DELAY).toBe(350);

    const { getByTestId, unmount } = render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger
            render={
              <button data-testid="default-delay-btn" type="button">
                Icon
              </button>
            }
          />
          <TooltipContent>默认延迟提示</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    const btn = getByTestId("default-delay-btn");
    fireEvent.pointerEnter(btn, { pointerType: "mouse" });
    fireEvent.mouseEnter(btn);
    fireEvent.mouseMove(btn);

    // Passing pointer briefly (< 350ms) does not flash the tooltip
    await act(async () => {
      await sleep(80);
    });
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();

    // Leaving before 350ms cancels opening entirely
    fireEvent.mouseLeave(btn);
    fireEvent.pointerLeave(btn, { pointerType: "mouse" });
    await act(async () => {
      await sleep(320);
    });
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();

    // Dwelling >= 350ms opens the tooltip
    fireEvent.pointerEnter(btn, { pointerType: "mouse" });
    fireEvent.mouseEnter(btn);
    fireEvent.mouseMove(btn);
    await waitFor(
      () => {
        const popup = document.querySelector('[data-slot="tooltip-content"]');
        expect(popup !== null).toBe(true);
        expect(popup?.textContent).toContain("默认延迟提示");
      },
      { timeout: 1000 },
    );

    unmount();

    // Explicit delay={0} override opens without waiting 350ms
    const overrideView = render(
      <TooltipProvider delay={0}>
        <Tooltip>
          <TooltipTrigger
            render={
              <button data-testid="zero-delay-btn" type="button">
                Instant
              </button>
            }
          />
          <TooltipContent>零延迟覆盖</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    const instantBtn = overrideView.getByTestId("zero-delay-btn");
    fireEvent.pointerEnter(instantBtn, { pointerType: "mouse" });
    fireEvent.mouseEnter(instantBtn);

    await waitFor(() => {
      const popup = document.querySelector('[data-slot="tooltip-content"]');
      expect(popup !== null).toBe(true);
      expect(popup?.textContent).toContain("零延迟覆盖");
    });
  });

  test("TruncatedTooltip activates only when scrollWidth > clientWidth or scrollHeight > clientHeight with zero wrapper jitter", async () => {
    const { getByTestId } = render(
      <TooltipProvider delay={0}>
        <div data-testid="host-row">
          <TruncatedTooltip content="未截断时不应该显示">
            <span className="truncate" data-testid="fit-label">
              短文本
            </span>
          </TruncatedTooltip>
          <TruncatedTooltip>
            <span className="truncate" data-testid="overflow-x-label">
              这是一段在窄列中被水平省略截断的超长模型连接名称
            </span>
          </TruncatedTooltip>
          <TruncatedTooltip content="多行垂直截断全文">
            <div className="line-clamp-2" data-testid="overflow-y-label">
              多行高度溢出的摘要描述
            </div>
          </TruncatedTooltip>
        </div>
      </TooltipProvider>,
    );

    const hostRow = getByTestId("host-row");
    const fitLabel = getByTestId("fit-label");
    const overflowXLabel = getByTestId("overflow-x-label");
    const overflowYLabel = getByTestId("overflow-y-label");

    // Zero layout jitter: children are mounted directly under host-row without extra wrapper elements
    expect(fitLabel.parentElement).toBe(hostRow);
    expect(overflowXLabel.parentElement).toBe(hostRow);
    expect(overflowYLabel.parentElement).toBe(hostRow);

    // 1. Non-overflowing element (scrollWidth <= clientWidth && scrollHeight <= clientHeight)
    mockElementBoxMetrics(fitLabel, {
      scrollWidth: 120,
      clientWidth: 120,
      scrollHeight: 20,
      clientHeight: 20,
    });
    fireEvent.pointerEnter(fitLabel, { pointerType: "mouse" });
    fireEvent.mouseEnter(fitLabel);
    await act(async () => {
      await sleep(40);
    });
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    fireEvent.mouseLeave(fitLabel);

    // 2. Horizontal overflow (scrollWidth > clientWidth) opens and auto-extracts textContent
    mockElementBoxMetrics(overflowXLabel, {
      scrollWidth: 320,
      clientWidth: 120,
      scrollHeight: 20,
      clientHeight: 20,
    });
    fireEvent.pointerEnter(overflowXLabel, { pointerType: "mouse" });
    fireEvent.mouseEnter(overflowXLabel);
    await waitFor(() => {
      const popup = document.querySelector('[data-slot="tooltip-content"]');
      expect(popup !== null).toBe(true);
      expect(popup?.textContent).toContain(
        "这是一段在窄列中被水平省略截断的超长模型连接名称",
      );
    });
    fireEvent.mouseLeave(overflowXLabel);
    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="tooltip-content"]'),
      ).toBeNull();
    });

    // 3. Vertical overflow (scrollHeight > clientHeight) opens with explicit content
    mockElementBoxMetrics(overflowYLabel, {
      scrollWidth: 120,
      clientWidth: 120,
      scrollHeight: 72,
      clientHeight: 36,
    });
    fireEvent.pointerEnter(overflowYLabel, { pointerType: "mouse" });
    fireEvent.mouseEnter(overflowYLabel);
    await waitFor(() => {
      const popup = document.querySelector('[data-slot="tooltip-content"]');
      expect(popup !== null).toBe(true);
      expect(popup?.textContent).toContain("多行垂直截断全文");
    });
  });
});

describe("3. Toast countdown pause & remaining-time resume on hover, focus, and visibilitychange", () => {
  test("pauses toast.undo countdown on pointer hover and resumes with remaining milliseconds after pointer leave", async () => {
    render(<Toaster />);
    let undone = false;
    let id = 0;

    act(() => {
      id = toast.undo(
        "已删除测试会话",
        () => {
          undone = true;
        },
        160,
      );
    });

    expect(toast.isOpen(id)).toBe(true);
    const toastEl = document.querySelector(".glass-toast") as HTMLElement;
    expect(toastEl !== null).toBe(true);

    // Consume ~60ms of the 160ms budget (~100ms remaining)
    await act(async () => {
      await sleep(60);
    });
    expect(toast.isOpen(id)).toBe(true);

    // Pointer enters toast -> countdown pauses
    act(() => {
      fireEvent.pointerEnter(toastEl, { pointerType: "mouse" });
    });
    expect(toastEl.getAttribute("data-paused")).toBe("true");

    // Stay hovered for 220ms (well past the original 160ms deadline)
    await act(async () => {
      await sleep(220);
    });
    expect(toast.isOpen(id)).toBe(true);

    // Pointer leaves -> resumes from ~100ms remaining (still alive right after leave, gone after ~130ms)
    act(() => {
      fireEvent.pointerLeave(toastEl, { pointerType: "mouse" });
    });
    expect(toastEl.getAttribute("data-paused")).toBeNull();

    await act(async () => {
      await sleep(30);
    });
    expect(toast.isOpen(id)).toBe(true);

    await waitFor(
      () => {
        expect(toast.isOpen(id)).toBe(false);
      },
      { timeout: 500 },
    );
    expect(undone).toBe(false);
  });

  test("keeps toast.undo clickable while paused on keyboard focus and resumes only after focus leaves the toast", async () => {
    const { getByText, getByLabelText } = render(
      <div>
        <button data-testid="outside-btn" type="button">
          外部按钮
        </button>
        <Toaster />
      </div>,
    );

    let undoCount = 0;
    let firstId = 0;
    act(() => {
      firstId = toast.undo(
        "已归档条目一",
        () => {
          undoCount += 1;
        },
        150,
      );
    });

    const undoBtn = getByText("撤销");
    const closeBtn = getByLabelText("关闭通知");

    await act(async () => {
      await sleep(50);
    });

    // Focus enters the Undo button inside the toast
    act(() => {
      undoBtn.focus();
      fireEvent.focus(undoBtn);
    });

    // Moving focus between buttons inside the same toast keeps it paused
    await act(async () => {
      await sleep(140);
    });
    expect(toast.isOpen(firstId)).toBe(true);

    act(() => {
      fireEvent.blur(undoBtn, { relatedTarget: closeBtn });
      closeBtn.focus();
      fireEvent.focus(closeBtn);
    });
    await act(async () => {
      await sleep(120);
    });
    expect(toast.isOpen(firstId)).toBe(true);

    // Clicking Undo still succeeds after waiting well beyond original duration
    act(() => {
      fireEvent.click(undoBtn);
    });
    expect(undoCount).toBe(1);
    expect(toast.isOpen(firstId)).toBe(false);

    // Second toast: verify blur to outside resumes remaining countdown
    act(() => {
      resetToastsForTest();
    });
    let secondId = 0;
    act(() => {
      secondId = toast.undo("已归档条目二", () => {}, 150);
    });
    const secondUndoBtn = getByText("撤销");
    await act(async () => {
      await sleep(60);
    });
    act(() => {
      secondUndoBtn.focus();
      fireEvent.focus(secondUndoBtn);
    });
    await act(async () => {
      await sleep(160);
    });
    expect(toast.isOpen(secondId)).toBe(true);

    const outsideBtn = document.querySelector(
      '[data-testid="outside-btn"]',
    ) as HTMLElement;
    act(() => {
      fireEvent.blur(secondUndoBtn, { relatedTarget: outsideBtn });
    });

    await waitFor(
      () => {
        expect(toast.isOpen(secondId)).toBe(false);
      },
      { timeout: 500 },
    );
  });

  test("pauses countdown when document becomes hidden and resumes remaining duration when visible again", async () => {
    render(<Toaster />);
    let id = 0;
    act(() => {
      id = toast.undo("后台保护测试", () => {}, 160);
    });

    await act(async () => {
      await sleep(60);
    });
    expect(toast.isOpen(id)).toBe(true);

    act(() => {
      setDocumentVisibility("hidden");
    });

    // While tab is in background, countdown stays frozen past 160ms
    await act(async () => {
      await sleep(220);
    });
    expect(toast.isOpen(id)).toBe(true);

    // Tab returns to foreground -> remaining ~100ms ticks down
    act(() => {
      setDocumentVisibility("visible");
    });
    await act(async () => {
      await sleep(30);
    });
    expect(toast.isOpen(id)).toBe(true);

    await waitFor(
      () => {
        expect(toast.isOpen(id)).toBe(false);
      },
      { timeout: 500 },
    );
  });
});

describe("4. Settings search IME composition guard, declarative reveal, and first-control focus handoff", () => {
  test("blocks Enter/Arrow/Escape navigation during CJK IME composition (including WebKit keyCode 229)", async () => {
    function SearchHarness() {
      const search = useSettingsSearch(STANDARD_VIEWER);
      return (
        <div>
          <SettingsSearchBox search={search} />
          <Outlet />
        </div>
      );
    }

    const rootRoute = createRootRoute({ component: SearchHarness });
    const settingsIndexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings",
      component: () => <div data-testid="settings-dest">Settings Home</div>,
    });
    const otherRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/other",
      component: () => <div data-testid="other-page">Other</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([settingsIndexRoute, otherRoute]),
      history: createMemoryHistory({ initialEntries: ["/other"] }),
    });
    await router.load();

    const { getByTestId } = render(<RouterProvider router={router} />);
    const input = getByTestId("settings-search") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "光学微调" } });
    expect(input.value).toBe("光学微调");

    // 1. Chromium IME composing Enter must NOT navigate or clear query
    const composingEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Enter",
      keyCode: 13,
    });
    act(() => {
      input.dispatchEvent(composingEnter);
    });
    expect(router.state.location.pathname).toBe("/other");
    expect(input.value).toBe("光学微调");

    // 2. WebKit post-compositionend Enter with keyCode 229 must NOT navigate
    const webkit229Enter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: false,
      key: "Enter",
      keyCode: 229,
    });
    if (webkit229Enter.keyCode !== 229) {
      Object.defineProperty(webkit229Enter, "keyCode", {
        configurable: true,
        value: 229,
      });
    }
    act(() => {
      input.dispatchEvent(webkit229Enter);
    });
    expect(router.state.location.pathname).toBe("/other");
    expect(input.value).toBe("光学微调");

    // 3. Committed non-composing Enter navigates to hit destination and clears input
    act(() => {
      fireEvent.keyDown(input, {
        isComposing: false,
        key: "Enter",
        keyCode: 13,
      });
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings");
      expect(router.state.location.hash).toContain("find=general.optics");
    });
    expect(input.value).toBe("");
  });

  test("declaratively reveals general.optics disclosure via SettingsItem.reveal without hardcoded prop and focuses first visible control", async () => {
    const opticsEntry = findEntry("general.optics");
    expect(opticsEntry?.item?.reveal).toEqual({
      disclosure: "optics-tuning-toggle",
    });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(["settings", "instructions"], "");
    const GeneralComponent = GeneralSettingsRoute.options.component;
    expect(GeneralComponent).toBeDefined();

    const rootRoute = createRootRoute({
      component: () => (
        <>
          <SettingsFind />
          <Outlet />
        </>
      ),
    });
    const settingsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings",
      component: GeneralComponent ?? (() => <AppearancePreferences />),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([settingsRoute]),
      history: createMemoryHistory({
        initialEntries: ["/settings#find=general.optics"],
      }),
    });
    await router.load();

    const { getByTestId } = render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <RouterProvider router={router} />
        </ThemeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(
        () => {
          const toggle = getByTestId("optics-tuning-toggle");
          expect(toggle.getAttribute("aria-expanded")).toBe("true");
          expect(getByTestId("optics-tuning-card")).toBeTruthy();
          const resetBtn = getByTestId("optics-reset-btn");
          expect(document.activeElement).toBe(resetBtn);
        },
        { timeout: 2000 },
      );

      const section = document.querySelector(
        '[data-setting-item~="general.optics"]',
      );
      expect(section?.hasAttribute("data-setting-found")).toBe(true);
    } finally {
      queryClient.clear();
    }
  });

  test("applySettingItemReveal switches declarative tab & disclosure, and focusFirstSettingControl passes preventScroll: true skipping hidden/disabled controls", () => {
    function TabbedDisclosureFixture() {
      const [tab, setTab] = useState<"basic" | "advanced">("basic");
      const [expanded, setExpanded] = useState(false);
      return (
        <div>
          <div role="tablist">
            <button
              aria-selected={tab === "basic"}
              data-testid="fixture-tab-basic"
              onClick={() => setTab("basic")}
              role="tab"
              type="button"
            >
              基础
            </button>
            <button
              aria-selected={tab === "advanced"}
              data-testid="fixture-tab-advanced"
              onClick={() => setTab("advanced")}
              role="tab"
              type="button"
            >
              高级
            </button>
          </div>
          {tab === "advanced" ? (
            <div data-setting-item="fixture.secret" data-testid="target-row">
              <button
                aria-expanded={expanded}
                data-testid="secret-disclosure"
                onClick={() => setExpanded((v) => !v)}
                type="button"
              >
                高级折叠项
              </button>
              {expanded ? (
                <div>
                  <input disabled type="text" value="disabled" />
                  <div hidden>
                    <button type="button">隐藏按钮</button>
                  </div>
                  <input
                    data-testid="first-visible-input"
                    defaultValue="enabled"
                    type="text"
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      );
    }

    const { getByTestId } = render(<TabbedDisclosureFixture />);

    // Step 1: declarative reveal activates the "advanced" tab
    act(() => {
      const step1 = applySettingItemReveal(document, {
        tab: "advanced",
        disclosure: "secret-disclosure",
      });
      expect(step1.triggered).toBe(true);
    });

    // Step 2: once tab content mounts, declarative reveal opens the disclosure
    let disclosureBtn: HTMLElement | null = null;
    act(() => {
      const step2 = applySettingItemReveal(document, {
        tab: "advanced",
        disclosure: "secret-disclosure",
      });
      expect(step2.triggered).toBe(true);
      disclosureBtn = step2.disclosureTrigger;
    });

    const targetRow = getByTestId("target-row");
    const firstVisibleInput = getByTestId("first-visible-input");
    let capturedFocusOptions: FocusOptions | undefined;
    const origFocus = firstVisibleInput.focus.bind(firstVisibleInput);
    firstVisibleInput.focus = (options?: FocusOptions) => {
      capturedFocusOptions = options;
      origFocus(options);
    };

    const focused = focusFirstSettingControl(targetRow, disclosureBtn);
    expect(focused).toBe(firstVisibleInput);
    expect(document.activeElement).toBe(firstVisibleInput);
    expect(capturedFocusOptions).toEqual({ preventScroll: true });
  });
});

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
import { useRef } from "react";

type HotkeysMod = typeof import("@/lib/hotkeys/hotkeys");
type UseHotkeyMod = typeof import("@/lib/hotkeys/use-hotkey");
type ShortcutsDialogMod = typeof import("@/components/settings/shortcuts-dialog");

let hotkeysMod: HotkeysMod;
let useHotkeyMod: UseHotkeyMod;
let shortcutsDialogMod: ShortcutsDialogMod;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [hotkeysMod, useHotkeyMod, shortcutsDialogMod] = await Promise.all([
    import("@/lib/hotkeys/hotkeys"),
    import("@/lib/hotkeys/use-hotkey"),
    import("@/components/settings/shortcuts-dialog"),
  ]);
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

beforeEach(() => {
  window.localStorage.clear();
  hotkeysMod.resetHotkeyOverridesForTest();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  hotkeysMod.resetHotkeyOverridesForTest();
});

function makeKeyEvent(
  key: string,
  opts: {
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    code?: string;
    isComposing?: boolean;
    keyCode?: number;
    target?: EventTarget | null;
  } = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    code: opts.code ?? "",
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: opts.altKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.isComposing !== undefined) {
    Object.defineProperty(event, "isComposing", {
      value: opts.isComposing,
      configurable: true,
    });
  }
  if (opts.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", {
      value: opts.keyCode,
      configurable: true,
    });
  }
  if (opts.target !== undefined) {
    Object.defineProperty(event, "target", {
      value: opts.target,
      configurable: true,
    });
  }
  return event;
}

describe("hotkey registry & default/custom combo matching", () => {
  test("preserves default combos and registers all daily chat shortcuts", () => {
    const { ALL_HOTKEYS, getEffectiveHotkey, getHotkey } = hotkeysMod;
    expect(getEffectiveHotkey("new-bot")).toEqual({ key: "n", shift: true });
    expect(getEffectiveHotkey("new-topic")).toEqual({ key: "t", shift: true });
    expect(getEffectiveHotkey("privacy-mask")).toEqual({
      key: "p",
      mod: true,
      shift: true,
    });
    expect(getEffectiveHotkey("find-in-chat")).toEqual({
      key: "f",
      mod: true,
    });
    expect(getEffectiveHotkey("stop-generation")).toEqual({ key: "escape" });
    expect(getEffectiveHotkey("open-cheatsheet")).toEqual({
      key: "/",
      mod: true,
    });
    expect(getEffectiveHotkey("focus-composer")).toEqual({
      key: "escape",
      shift: true,
    });
    expect(getEffectiveHotkey("copy-last-reply")).toEqual({
      key: "c",
      mod: true,
      shift: true,
    });
    expect(getHotkey("stop-generation").editable).toBe(false);
    expect(ALL_HOTKEYS.length).toBeGreaterThanOrEqual(12);
  });

  test("matches default and custom overrides and formats Esc cleanly", () => {
    const {
      formatHotkey,
      getEffectiveHotkey,
      getHotkeyOverrides,
      HOTKEY_OVERRIDES_STORAGE_KEY,
      matchesHotkey,
      resetAllHotkeyOverrides,
      resetHotkeyOverride,
      setHotkeyOverride,
    } = hotkeysMod;

    expect(formatHotkey({ key: "escape", shift: true })).toEqual([
      "Shift",
      "Esc",
    ]);

    const defaultEvt = makeKeyEvent("t", { shiftKey: true });
    expect(matchesHotkey(defaultEvt, getEffectiveHotkey("new-topic"))).toBe(
      true,
    );

    const res = setHotkeyOverride("new-topic", {
      key: "y",
      mod: true,
      shift: true,
    });
    expect(res).toEqual({ ok: true });
    expect(getEffectiveHotkey("new-topic")).toEqual({
      key: "y",
      mod: true,
      shift: true,
    });

    expect(matchesHotkey(defaultEvt, getEffectiveHotkey("new-topic"))).toBe(
      false,
    );
    expect(
      matchesHotkey(
        makeKeyEvent("y", { ctrlKey: true, shiftKey: true }),
        getEffectiveHotkey("new-topic"),
      ),
    ).toBe(true);

    // Persisted in localStorage
    const raw = window.localStorage.getItem(HOTKEY_OVERRIDES_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw ?? "{}")).toEqual({
      "new-topic": { key: "y", mod: true, shift: true },
    });

    // Resetting restores default
    resetHotkeyOverride("new-topic");
    expect(getEffectiveHotkey("new-topic")).toEqual({ key: "t", shift: true });
    expect(Object.keys(getHotkeyOverrides())).toHaveLength(0);

    // resetAllHotkeyOverrides clears multiple overrides
    expect(setHotkeyOverride("new-topic", { key: "y", shift: true })).toEqual({
      ok: true,
    });
    expect(
      setHotkeyOverride("copy-last-reply", { key: "y", mod: true, shift: true }),
    ).toEqual({ ok: true });
    expect(Object.keys(getHotkeyOverrides())).toHaveLength(2);

    resetAllHotkeyOverrides();
    expect(Object.keys(getHotkeyOverrides())).toHaveLength(0);
    expect(getEffectiveHotkey("new-topic")).toEqual({ key: "t", shift: true });
  });
});

describe("conflict detection & browser-reserved combo rejection", () => {
  test("rejects browser-reserved combos Ctrl/Cmd+N, Ctrl/Cmd+T, Ctrl/Cmd+W", () => {
    const { isBrowserReservedCombo, setHotkeyOverride } = hotkeysMod;
    for (const key of ["n", "t", "w"]) {
      expect(isBrowserReservedCombo({ key, mod: true })).toBe(true);
      const res = setHotkeyOverride("new-topic", { key, mod: true });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain("浏览器保留");
      }
    }
    expect(isBrowserReservedCombo({ key: "n", mod: true, shift: true })).toBe(
      false,
    );
  });

  test("blocks conflicting bindings against HOTKEYS and SHELL_HOTKEYS", () => {
    const { findConflictingHotkey, setHotkeyOverride } = hotkeysMod;
    const conflict1 = findConflictingHotkey(
      { key: "n", shift: true },
      "new-topic",
    );
    expect(conflict1?.id).toBe("new-bot");
    const res1 = setHotkeyOverride("new-topic", { key: "n", shift: true });
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.error).toContain("新建机器人");
    }

    const conflict2 = findConflictingHotkey(
      { key: "k", mod: true },
      "find-in-chat",
    );
    expect(conflict2?.id).toBe("search");
    const res2 = setHotkeyOverride("find-in-chat", { key: "k", mod: true });
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.error).toContain("搜索会话");
    }

    const res3 = setHotkeyOverride("stop-generation", {
      key: "x",
      mod: true,
    });
    expect(res3.ok).toBe(false);
  });
});

describe("storage failure fallback & cross-tab sync", () => {
  test("falls back gracefully in memory when localStorage throws", () => {
    const {
      getEffectiveHotkey,
      resetHotkeyOverridesForTest,
      setHotkeyOverride,
    } = hotkeysMod;
    const originalStorage = window.localStorage;
    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError: storage denied");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
      clear: () => {},
      key: () => null,
      length: 0,
    } as unknown as Storage;

    Object.defineProperty(window, "localStorage", {
      value: throwingStorage,
      configurable: true,
    });

    try {
      resetHotkeyOverridesForTest();
      expect(getEffectiveHotkey("new-topic")).toEqual({
        key: "t",
        shift: true,
      });
      const res = setHotkeyOverride("new-topic", { key: "u", shift: true });
      expect(res).toEqual({ ok: true });
      expect(getEffectiveHotkey("new-topic")).toEqual({
        key: "u",
        shift: true,
      });
    } finally {
      Object.defineProperty(window, "localStorage", {
        value: originalStorage,
        configurable: true,
      });
    }
  });

  test("syncs overrides from another tab via storage event helper", () => {
    const {
      getEffectiveHotkey,
      HOTKEY_OVERRIDES_STORAGE_KEY,
      syncHotkeyOverridesFromStorage,
    } = hotkeysMod;
    window.localStorage.setItem(
      HOTKEY_OVERRIDES_STORAGE_KEY,
      JSON.stringify({ "find-in-chat": { key: "g", mod: true, shift: true } }),
    );
    syncHotkeyOverridesFromStorage(HOTKEY_OVERRIDES_STORAGE_KEY);
    expect(getEffectiveHotkey("find-in-chat")).toEqual({
      key: "g",
      mod: true,
      shift: true,
    });
  });
});

describe("key capture, Esc cancel, IME guard, and ? suppression", () => {
  test("Esc cancels capture without saving, and Esc during IME composition is ignored", () => {
    const { handleCaptureKeyDown } = shortcutsDialogMod;
    let cancelled = 0;
    let saved = 0;
    let lastError: string | null = null;
    const callbacks = {
      onCancel: () => {
        cancelled++;
      },
      onError: (msg: string) => {
        lastError = msg;
      },
      onSaved: () => {
        saved++;
      },
    };

    handleCaptureKeyDown(
      makeKeyEvent("Escape", { isComposing: true }),
      "new-topic",
      callbacks,
    );
    expect(cancelled).toBe(0);
    expect(saved).toBe(0);

    handleCaptureKeyDown(
      makeKeyEvent("Escape", { keyCode: 229 }),
      "new-topic",
      callbacks,
    );
    expect(cancelled).toBe(0);

    const escEvent = makeKeyEvent("Escape");
    handleCaptureKeyDown(escEvent, "new-topic", callbacks);
    expect(cancelled).toBe(1);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(lastError).toBeNull();
  });

  test("capture pauses global hotkeys and rejects bare non-modifier keys", () => {
    const {
      isHotkeyCaptureActive,
      parseRecordedCombo,
      setHotkeyCaptureActive,
    } = hotkeysMod;
    expect(isHotkeyCaptureActive()).toBe(false);
    setHotkeyCaptureActive(true);
    expect(isHotkeyCaptureActive()).toBe(true);
    setHotkeyCaptureActive(false);
    expect(isHotkeyCaptureActive()).toBe(false);

    expect(parseRecordedCombo(makeKeyEvent("Shift", { shiftKey: true }))).toBe(
      null,
    );
    const bare = parseRecordedCombo(makeKeyEvent("a"));
    expect(bare && "error" in bare).toBe(true);
  });

  test("suppresses ? trigger inside editable fields and allows it outside", () => {
    const { setHotkeyCaptureActive } = hotkeysMod;
    const { isEditableTarget, shouldOpenCheatsheetOnQuestionMark } =
      useHotkeyMod;

    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editableDiv = document.createElement("div");
    editableDiv.setAttribute("contenteditable", "true");
    Object.defineProperty(editableDiv, "isContentEditable", {
      value: true,
      configurable: true,
    });
    const plainDiv = document.createElement("div");

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(editableDiv)).toBe(true);
    expect(isEditableTarget(plainDiv)).toBe(false);

    expect(
      shouldOpenCheatsheetOnQuestionMark(
        makeKeyEvent("?", { shiftKey: true, target: input }),
      ),
    ).toBe(false);
    expect(
      shouldOpenCheatsheetOnQuestionMark(
        makeKeyEvent("?", { shiftKey: true, target: textarea }),
      ),
    ).toBe(false);
    expect(
      shouldOpenCheatsheetOnQuestionMark(
        makeKeyEvent("?", { shiftKey: true, target: editableDiv }),
      ),
    ).toBe(false);
    expect(
      shouldOpenCheatsheetOnQuestionMark(
        makeKeyEvent("?", { shiftKey: true, target: plainDiv }),
      ),
    ).toBe(true);

    setHotkeyCaptureActive(true);
    expect(
      shouldOpenCheatsheetOnQuestionMark(
        makeKeyEvent("?", { shiftKey: true, target: plainDiv }),
      ),
    ).toBe(false);
    setHotkeyCaptureActive(false);
  });
});

describe("useHotkey KeepAlive hidden/inert & enabled guard", () => {
  test("does not call handler or event.preventDefault() when inside [inert] or [hidden] subtree", () => {
    const { useHotkey } = useHotkeyMod;
    let calls = 0;

    function KeepAliveChild({
      inert,
      hidden,
    }: {
      inert?: boolean;
      hidden?: boolean;
    }) {
      const boxRef = useRef<HTMLDivElement>(null);
      useHotkey(
        "focus-composer",
        () => {
          calls += 1;
        },
        {
          enabled: () => {
            const el = boxRef.current;
            return Boolean(el?.isConnected && !el.closest("[inert],[hidden]"));
          },
        },
      );
      return (
        <div hidden={hidden} inert={inert}>
          <div data-testid="kept-box" ref={boxRef} />
        </div>
      );
    }

    const view = render(<KeepAliveChild inert hidden />);

    // Hidden + inert KeepAlive state: must NOT swallow Shift+Esc.
    const hiddenEvt = makeKeyEvent("Escape", { shiftKey: true });
    window.dispatchEvent(hiddenEvt);
    expect(calls).toBe(0);
    expect(hiddenEvt.defaultPrevented).toBe(false);

    // Only [hidden] without [inert]: must still NOT swallow.
    view.rerender(<KeepAliveChild hidden />);
    const hiddenOnlyEvt = makeKeyEvent("Escape", { shiftKey: true });
    window.dispatchEvent(hiddenOnlyEvt);
    expect(calls).toBe(0);
    expect(hiddenOnlyEvt.defaultPrevented).toBe(false);

    // Visible & active: invokes handler and prevents default.
    view.rerender(<KeepAliveChild />);
    const activeEvt = makeKeyEvent("Escape", { shiftKey: true });
    window.dispatchEvent(activeEvt);
    expect(calls).toBe(1);
    expect(activeEvt.defaultPrevented).toBe(true);
  });

  test("does not call event.preventDefault() when handler returns false or enabled is false", () => {
    const { useHotkey } = useHotkeyMod;
    let calls = 0;

    function GuardHarness({
      enabled,
      skipInHandler,
    }: {
      enabled: boolean;
      skipInHandler: boolean;
    }) {
      useHotkey(
        "copy-last-reply",
        () => {
          if (skipInHandler) return false;
          calls += 1;
        },
        { enabled },
      );
      return null;
    }

    const view = render(
      <GuardHarness enabled={false} skipInHandler={false} />,
    );
    const disabledEvt = makeKeyEvent("c", { ctrlKey: true, shiftKey: true });
    window.dispatchEvent(disabledEvt);
    expect(calls).toBe(0);
    expect(disabledEvt.defaultPrevented).toBe(false);

    view.rerender(<GuardHarness enabled={true} skipInHandler={true} />);
    const skippedEvt = makeKeyEvent("c", { ctrlKey: true, shiftKey: true });
    window.dispatchEvent(skippedEvt);
    expect(calls).toBe(0);
    expect(skippedEvt.defaultPrevented).toBe(false);

    view.rerender(<GuardHarness enabled={true} skipInHandler={false} />);
    const okEvt = makeKeyEvent("c", { ctrlKey: true, shiftKey: true });
    window.dispatchEvent(okEvt);
    expect(calls).toBe(1);
    expect(okEvt.defaultPrevented).toBe(true);
  });
});

describe("settings search shortcut & unified Ctrl/Cmd+K dispatch", () => {
  test("preserves bare '/' focus shortcut and responds to requestSettingsSearchFocus without capture-hijacking Ctrl+K", async () => {
    const {
      createMemoryHistory,
      createRootRoute,
      createRoute,
      createRouter,
      Outlet,
      RouterProvider,
    } = await import("@tanstack/react-router");
    const { requestSettingsSearchFocus, useSettingsSearch } = await import(
      "@/components/settings/settings-search"
    );

    function SettingsSearchInput() {
      const { inputRef, query, setQuery } = useSettingsSearch({
        admin: false,
        extras: [],
        accountsUi: true,
      });
      return (
        <input
          aria-label="搜索设置"
          onChange={(e) => setQuery(e.target.value)}
          ref={inputRef}
          value={query}
        />
      );
    }

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: SettingsSearchInput,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const view = render(<RouterProvider router={router} />);
    await act(async () => {
      await Promise.resolve();
    });
    const input = view.getByLabelText("搜索设置") as HTMLInputElement;

    // Bare '/' focuses settings search input when not typing in an editable element.
    const slashEvt = makeKeyEvent("/");
    window.dispatchEvent(slashEvt);
    expect(document.activeElement).toBe(input);
    expect(slashEvt.defaultPrevented).toBe(true);

    // Blur and verify Ctrl+K is NOT capture-hijacked by useSettingsSearch itself.
    input.blur();
    let bubbleSawCtrlK = false;
    const bubbleListener = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey)) {
        bubbleSawCtrlK = true;
      }
    };
    window.addEventListener("keydown", bubbleListener);
    try {
      window.dispatchEvent(makeKeyEvent("k", { ctrlKey: true }));
      expect(bubbleSawCtrlK).toBe(true);
      expect(document.activeElement).not.toBe(input);
    } finally {
      window.removeEventListener("keydown", bubbleListener);
    }

    // Unified SearchHotkey calls requestSettingsSearchFocus() to focus settings search.
    act(() => {
      requestSettingsSearchFocus();
    });
    expect(document.activeElement).toBe(input);
  });
});

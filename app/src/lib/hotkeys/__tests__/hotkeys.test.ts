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
import { handleCaptureKeyDown } from "@/components/settings/shortcuts-dialog";
import {
  ALL_HOTKEYS,
  findConflictingHotkey,
  formatHotkey,
  getEffectiveHotkey,
  getHotkey,
  getHotkeyOverrides,
  HOTKEY_OVERRIDES_STORAGE_KEY,
  isBrowserReservedCombo,
  isHotkeyCaptureActive,
  matchesHotkey,
  parseRecordedCombo,
  resetAllHotkeyOverrides,
  resetHotkeyOverride,
  resetHotkeyOverridesForTest,
  setHotkeyCaptureActive,
  setHotkeyOverride,
  syncHotkeyOverridesFromStorage,
} from "@/lib/hotkeys/hotkeys";
import {
  isEditableTarget,
  shouldOpenCheatsheetOnQuestionMark,
} from "@/lib/hotkeys/use-hotkey";

let registeredHere = false;

beforeAll(() => {
  if (typeof window === "undefined") {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});

afterAll(() => {
  if (registeredHere) {
    GlobalRegistrator.unregister();
  }
});

beforeEach(() => {
  window.localStorage.clear();
  resetHotkeyOverridesForTest();
});

afterEach(() => {
  window.localStorage.clear();
  resetHotkeyOverridesForTest();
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
  });

  test("resetAllHotkeyOverrides clears multiple overrides", () => {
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
    for (const key of ["n", "t", "w"]) {
      expect(isBrowserReservedCombo({ key, mod: true })).toBe(true);
      const res = setHotkeyOverride("new-topic", { key, mod: true });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain("浏览器保留");
      }
    }
    // Adding Shift makes Ctrl+Shift+N non-reserved
    expect(isBrowserReservedCombo({ key: "n", mod: true, shift: true })).toBe(
      false,
    );
  });

  test("blocks conflicting bindings against HOTKEYS and SHELL_HOTKEYS", () => {
    // Conflict with another editable hotkey (new-bot = Shift+N)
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

    // Conflict with SHELL_HOTKEYS (search = Ctrl/Cmd+K)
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

    // Non-editable shortcut cannot be overridden
    const res3 = setHotkeyOverride("stop-generation", {
      key: "x",
      mod: true,
    });
    expect(res3.ok).toBe(false);
  });
});

describe("storage failure fallback & cross-tab sync", () => {
  test("falls back gracefully in memory when localStorage throws", () => {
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

    // IME composition Esc must be ignored
    handleCaptureKeyDown(
      makeKeyEvent("Escape", { isComposing: true }),
      "new-topic",
      callbacks,
    );
    expect(cancelled).toBe(0);
    expect(saved).toBe(0);

    // keyCode 229 (IME) must also be ignored
    handleCaptureKeyDown(
      makeKeyEvent("Escape", { keyCode: 229 }),
      "new-topic",
      callbacks,
    );
    expect(cancelled).toBe(0);

    // Normal Esc cancels recording
    const escEvent = makeKeyEvent("Escape");
    handleCaptureKeyDown(escEvent, "new-topic", callbacks);
    expect(cancelled).toBe(1);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(lastError).toBeNull();
  });

  test("capture pauses global hotkeys and rejects bare non-modifier keys", () => {
    expect(isHotkeyCaptureActive()).toBe(false);
    setHotkeyCaptureActive(true);
    expect(isHotkeyCaptureActive()).toBe(true);
    setHotkeyCaptureActive(false);
    expect(isHotkeyCaptureActive()).toBe(false);

    // Bare modifier press returns null (keeps waiting)
    expect(parseRecordedCombo(makeKeyEvent("Shift", { shiftKey: true }))).toBe(
      null,
    );
    // Bare letter without modifiers returns an error
    const bare = parseRecordedCombo(makeKeyEvent("a"));
    expect(bare && "error" in bare).toBe(true);
  });

  test("suppresses ? trigger inside editable fields and allows it outside", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editableDiv = document.createElement("div");
    editableDiv.setAttribute("contenteditable", "true");
    // happy-dom may not compute isContentEditable from attribute alone; define explicitly if needed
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

    // Also suppressed while recording a shortcut
    setHotkeyCaptureActive(true);
    expect(
      shouldOpenCheatsheetOnQuestionMark(
        makeKeyEvent("?", { shiftKey: true, target: plainDiv }),
      ),
    ).toBe(false);
    setHotkeyCaptureActive(false);
  });
});

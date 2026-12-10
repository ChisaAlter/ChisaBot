export const DEFAULT_QUICK_ASK_SHORTCUT = "CommandOrControl+Shift+Space";

export function isMacPlatform(platform?: string): boolean {
  if (typeof platform === "string" && platform) {
    return platform.toLowerCase().includes("darwin") || platform.toLowerCase().includes("mac");
  }
  if (typeof navigator !== "undefined") {
    return /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  }
  return false;
}

export function formatQuickAskAccelerator(
  accelerator: string,
  platform?: string,
): string {
  const trimmed = accelerator.trim();
  if (!trimmed) return "";
  const isMac = isMacPlatform(platform);
  return trimmed
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "commandorcontrol" || lower === "cmdorctrl") {
        return isMac ? "Cmd" : "Ctrl";
      }
      if (lower === "control" || lower === "ctrl") return "Ctrl";
      if (lower === "command" || lower === "cmd") return "Cmd";
      if (lower === "super" || lower === "meta") return isMac ? "Cmd" : "Win";
      if (lower === "alt" || lower === "option") return isMac ? "Option" : "Alt";
      return part;
    })
    .join("+");
}

const MODIFIER_ONLY_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "OS",
  "AltGraph",
]);

const CODE_TO_ACCELERATOR_KEY: Record<string, string> = {
  Space: "Space",
  Tab: "Tab",
  Enter: "Enter",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Comma: ",",
  Period: ".",
  Slash: "/",
};

function resolveMainKeyFromEvent(event: KeyboardEvent): string {
  const code = event.code || "";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (CODE_TO_ACCELERATOR_KEY[code]) return CODE_TO_ACCELERATOR_KEY[code];

  const key = event.key || "";
  if (key === " ") return "Space";
  if (/^[a-zA-Z0-9]$/.test(key)) return key.toUpperCase();
  if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase();
  return "";
}

export type RecordedQuickAskShortcut =
  | { ok: true; accelerator: string }
  | { ok: false; error: string };

/**
 * 将快捷键录制时的 KeyboardEvent 转换为 Electron accelerator 字符串。
 * 仅按下修饰键时返回 null（等待主键）。
 */
export function keyboardEventToAccelerator(
  event: KeyboardEvent,
  platform?: string,
): RecordedQuickAskShortcut | null {
  if (MODIFIER_ONLY_KEYS.has(event.key)) {
    return null;
  }

  const mainKey = resolveMainKeyFromEvent(event);
  if (!mainKey) {
    return {
      ok: false,
      error: "暂不支持该按键，请使用字母、数字、空格或功能键（F1-F24）。",
    };
  }

  const isMac = isMacPlatform(platform);
  const modifiers: string[] = [];

  if (isMac) {
    if (event.metaKey) modifiers.push("CommandOrControl");
    if (event.ctrlKey) modifiers.push("Control");
  } else {
    if (event.ctrlKey) modifiers.push("CommandOrControl");
    if (event.metaKey) modifiers.push("Super");
  }
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");

  if (modifiers.length === 0) {
    return {
      ok: false,
      error: "全局快捷键至少需要包含一个修饰键（Ctrl / Cmd / Alt / Shift）。",
    };
  }

  return {
    ok: true,
    accelerator: [...modifiers, mainKey].join("+"),
  };
}

/** 校验浏览器/窗口内 keydown 事件是否命中指定的 Electron accelerator。 */
export function matchesQuickAskAccelerator(
  event: KeyboardEvent,
  accelerator: string,
  platform?: string,
): boolean {
  const tokens = accelerator
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.length < 2) return false;

  const isMac = isMacPlatform(platform);
  let needCtrl = false;
  let needMeta = false;
  let needAlt = false;
  let needShift = false;
  let expectedKey = "";

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "commandorcontrol" || lower === "cmdorctrl") {
      if (isMac) needMeta = true;
      else needCtrl = true;
    } else if (lower === "control" || lower === "ctrl") {
      needCtrl = true;
    } else if (lower === "command" || lower === "cmd" || lower === "super" || lower === "meta") {
      needMeta = true;
    } else if (lower === "alt" || lower === "option") {
      needAlt = true;
    } else if (lower === "shift") {
      needShift = true;
    } else {
      expectedKey = token.toUpperCase();
    }
  }

  if (!expectedKey) return false;
  if (
    event.ctrlKey !== needCtrl ||
    event.metaKey !== needMeta ||
    event.altKey !== needAlt ||
    event.shiftKey !== needShift
  ) {
    return false;
  }

  const actualKey = resolveMainKeyFromEvent(event).toUpperCase();
  return actualKey === expectedKey;
}

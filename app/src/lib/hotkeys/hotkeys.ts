import { useSyncExternalStore } from "react";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";

/**
 * Every app-wide keyboard shortcut, in one place.
 *
 * One place on purpose: the binding a listener matches against and the combo the shortcuts dialog
 * shows a person are the same entry, so they cannot drift apart. Adding a shortcut is adding an
 * entry here and one `useHotkey` call where it acts; the shortcuts dialog picks it up by itself.
 *
 * Browsers reserve their own combos. Cmd/Ctrl+N — the obvious key for "new" — opens a new
 * browser window before the page ever sees the keystroke, and `preventDefault` is ignored for
 * reserved shortcuts, so no entry here can use one. Plain Shift+letter combos work everywhere,
 * at the cost that they are also just how capital letters are typed — which is why `useHotkey`
 * ignores them while focus is in anything editable.
 */

export type HotkeyCategory = "chat" | "nav" | "global";

export type HotkeyCombo = {
  /** KeyboardEvent.key, lowercase. */
  key: string;
  shift?: boolean;
  /** Cmd on macOS, Ctrl elsewhere. */
  mod?: boolean;
  alt?: boolean;
};

export type Hotkey = {
  id: string;
  /** What the shortcut does, as the shortcuts dialog says it. */
  label: string;
  description: string;
  category: HotkeyCategory;
  /** Whether the user can rebind this shortcut in the cheatsheet dialog. */
  editable: boolean;
  combo: HotkeyCombo;
};

export const HOTKEYS = [
  {
    id: "focus-composer",
    label: "聚焦输入框",
    description: "将光标快速切回消息输入框。",
    category: "chat",
    editable: true,
    combo: { key: "escape", shift: true },
  },
  {
    id: "copy-last-reply",
    label: "复制最新回复",
    description: "复制当前对话最后一条助理回复。",
    category: "chat",
    editable: true,
    combo: { key: "c", mod: true, shift: true },
  },
  {
    id: "find-in-chat",
    label: "对话内查找",
    description: "在当前会话消息中搜索关键词。",
    category: "chat",
    editable: true,
    combo: { key: "f", mod: true },
  },
  {
    id: "stop-generation",
    label: "停止生成",
    description: "中断正在输出的回复。",
    category: "chat",
    editable: false,
    combo: { key: "escape" },
  },
  {
    id: "new-topic",
    label: "新话题",
    description:
      "在当前机器人的聊天里开始新话题：清空发给它的上下文，之前的对话保留在搜索里。",
    category: "chat",
    editable: true,
    combo: { key: "t", shift: true },
  },
  {
    id: "open-cheatsheet",
    label: "快捷键列表",
    description: "打开或关闭此快捷键速查与自定义弹窗。",
    category: "global",
    editable: true,
    combo: { key: "/", mod: true },
  },
  {
    id: "new-bot",
    label: "新建机器人",
    description: "从应用任何位置新建一个机器人。",
    category: "global",
    editable: true,
    combo: { key: "n", shift: true },
  },
  {
    id: "privacy-mask",
    label: "隐私遮罩模式",
    description:
      "一键模糊屏幕中的账号、密钥提示与机器人名称，适合录屏、投屏或公共场合使用。",
    category: "global",
    editable: true,
    combo: { key: "p", mod: true, shift: true },
  },
] as const satisfies readonly Hotkey[];

export type HotkeyId = (typeof HOTKEYS)[number]["id"];

/**
 * 外壳自己处理的快捷键（顶栏搜索、左右栏开关），在这里只为了让快捷键列表完整（DESIGN-v3 §7.4）。
 * 监听在各自组件里：TopSearch（Ctrl K）、shadcn 侧边栏（Ctrl B）、PanelRailToggle（Ctrl Alt B）。
 */
export const SHELL_HOTKEYS = [
  {
    id: "spotlight",
    label: "快捷指令与随手问",
    description:
      "从任何页面唤出快捷浮窗：一键生成今日晨报、巡检动态或将内容作为引用塞入输入框。",
    category: "global",
    editable: false,
    combo: { key: " ", alt: true },
  },
  {
    id: "search",
    label: "搜索会话",
    description: "在左栏聚焦搜索对话记录；Esc 清空。",
    category: "nav",
    editable: false,
    combo: { key: "k", mod: true },
  },
  {
    id: "toggle-left",
    label: "收起 / 展开左栏",
    description: "机器人列表、设置分区、管理导航共用。",
    category: "nav",
    editable: false,
    combo: { key: "b", mod: true },
  },
  {
    id: "toggle-panels",
    label: "收起 / 展开面板栏",
    description: "只在窗口宽度 ≥ 1280 时有右侧面板栏。",
    category: "nav",
    editable: false,
    combo: { key: "b", mod: true, alt: true },
  },
] as const satisfies readonly Hotkey[];

export const ALL_HOTKEYS: readonly Hotkey[] = [...HOTKEYS, ...SHELL_HOTKEYS];

/**
 * 看图灯箱内的单字符缩放快捷键，监听在 `Lightbox` 组件内；在此登记以便设置页与速查窗完整展示并反映开关状态。
 */
export const LIGHTBOX_HOTKEYS = [
  {
    id: "lightbox-zoom-in",
    label: "查看大图：放大",
    description: "在看图灯箱中放大图片（按 + 或 =）。",
    category: "global",
    editable: false,
    combo: { key: "+" },
  },
  {
    id: "lightbox-zoom-out",
    label: "查看大图：缩小",
    description: "在看图灯箱中缩小图片。",
    category: "global",
    editable: false,
    combo: { key: "-" },
  },
  {
    id: "lightbox-zoom-reset",
    label: "查看大图：还原缩放",
    description: "在看图灯箱中恢复图片原始比例。",
    category: "global",
    editable: false,
    combo: { key: "0" },
  },
] as const satisfies readonly Hotkey[];

const FUNCTION_KEY_RE = /^f(?:[1-9]|1[0-2])$/;

const NON_CHARACTER_KEYS = new Set([
  "escape",
  "tab",
  "enter",
  "backspace",
  "delete",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
]);

/**
 * Whether a combo uses neither Ctrl/Cmd (`mod`) nor Alt and targets a printable character key
 * (including Shift+letter, excluding control/navigation/function keys such as Escape, Tab,
 * Enter, arrows, Home/End/PageUp/PageDown, Backspace/Delete, and F1–F12) covered by WCAG 2.2 SC 2.1.4.
 */
export function isCharacterOnlyCombo(combo: HotkeyCombo): boolean {
  if (combo.mod || combo.alt) return false;
  const lower = combo.key.toLowerCase();
  if (NON_CHARACTER_KEYS.has(lower) || FUNCTION_KEY_RE.test(lower)) {
    return false;
  }
  return true;
}

export function getHotkey(id: HotkeyId): Hotkey {
  const hotkey = HOTKEYS.find((candidate) => candidate.id === id);
  if (!hotkey) {
    throw new Error(`未知快捷键 "${id}"。`);
  }
  return hotkey;
}

const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * The key a keystroke names, spelled the way a combo spells it.
 *
 * `key` first, because it follows the layout: on Dvorak the letter N is not where QWERTY puts it, and
 * the key a person presses when told "N" is the one that writes an N. A layout that writes another
 * script has no such key. Shift and the N key write "Т" on Russian and "Ν" (Greek capital nu, not a
 * Latin N) on Greek, so a shortcut read from `key` alone never fired there. When `key` is a single
 * character outside ASCII, the physical key in `code` is the only N there is.
 */
export function keyOf(event: KeyboardEvent): string {
  const written = event.key.toLowerCase();
  if (written.length !== 1 || written.charCodeAt(0) < 0x80) return written;
  const physical = /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code);
  return physical?.[1]?.toLowerCase() ?? written;
}

export function normalizeCombo(combo: HotkeyCombo): HotkeyCombo {
  const normalized: HotkeyCombo = { key: combo.key.toLowerCase() };
  if (combo.mod) normalized.mod = true;
  if (combo.alt) normalized.alt = true;
  if (combo.shift) normalized.shift = true;
  return normalized;
}

export function combosEqual(a: HotkeyCombo, b: HotkeyCombo): boolean {
  return (
    a.key.toLowerCase() === b.key.toLowerCase() &&
    Boolean(a.mod) === Boolean(b.mod) &&
    Boolean(a.alt) === Boolean(b.alt) &&
    Boolean(a.shift) === Boolean(b.shift)
  );
}

/**
 * Browser-reserved combos that cannot be reliably intercepted by web pages.
 * Cmd/Ctrl+N (new window), Cmd/Ctrl+T (new tab), Cmd/Ctrl+W (close tab).
 */
const BROWSER_RESERVED_KEYS = new Set(["n", "t", "w"]);

export function isBrowserReservedCombo(combo: HotkeyCombo): boolean {
  return (
    Boolean(combo.mod) &&
    !combo.shift &&
    !combo.alt &&
    BROWSER_RESERVED_KEYS.has(combo.key.toLowerCase())
  );
}

const MODIFIER_ONLY_KEYS = new Set([
  "shift",
  "control",
  "meta",
  "alt",
  "altgraph",
  "capslock",
  "numlock",
  "scrolllock",
  "dead",
  "process",
  "unidentified",
]);

/**
 * Converts a KeyboardEvent into a recordable HotkeyCombo.
 * Returns null for bare modifier presses; returns `{ error }` when the key requires a modifier.
 */
export function parseRecordedCombo(
  event: KeyboardEvent,
): { combo: HotkeyCombo } | { error: string } | null {
  const key = keyOf(event);
  if (!key || MODIFIER_ONLY_KEYS.has(key)) return null;
  const mod = isMac ? event.metaKey : event.ctrlKey;
  const alt = event.altKey;
  const shift = event.shiftKey;
  if (!mod && !alt && !shift && !FUNCTION_KEY_RE.test(key)) {
    return { error: "请包含 Ctrl/⌘、Alt 或 Shift 修饰键。" };
  }
  return {
    combo: normalizeCombo({
      key,
      ...(mod ? { mod: true } : {}),
      ...(alt ? { alt: true } : {}),
      ...(shift ? { shift: true } : {}),
    }),
  };
}

/**
 * Whether this keystroke is this combo — exactly, not at-least.
 *
 * Every modifier is compared, including the ones the combo does not ask for: Shift+N must not
 * fire on Cmd+Shift+N, or the combo would shadow whatever that means to the browser. `mod` is
 * Cmd on a Mac and Ctrl elsewhere, and the one it is not still has to be up.
 */
export function matchesHotkey(
  event: KeyboardEvent,
  combo: HotkeyCombo,
): boolean {
  const mod = isMac ? event.metaKey : event.ctrlKey;
  const otherMod = isMac ? event.ctrlKey : event.metaKey;
  return (
    keyOf(event) === combo.key.toLowerCase() &&
    event.shiftKey === Boolean(combo.shift) &&
    mod === Boolean(combo.mod) &&
    !otherMod &&
    event.altKey === Boolean(combo.alt)
  );
}

/**
 * The combo as a person's keyboard writes it, one part per key: symbols on a Mac (["⇧", "N"]),
 * names everywhere else (["Shift", "N"]). One entry per physical key so each can be drawn as
 * its own keycap.
 */
export function formatHotkey(combo: HotkeyCombo): string[] {
  const parts: string[] = [];
  if (combo.mod) parts.push(isMac ? "⌘" : "Ctrl");
  if (combo.alt) parts.push(isMac ? "⌥" : "Alt");
  if (combo.shift) parts.push(isMac ? "⇧" : "Shift");
  const lower = combo.key.toLowerCase();
  const keyLabel =
    lower === " " || lower === "space"
      ? "Space"
      : lower === "escape" || lower === "esc"
        ? "Esc"
        : lower === "enter"
          ? "Enter"
          : lower === "backspace"
            ? "Backspace"
            : lower === "tab"
              ? "Tab"
              : combo.key.length === 1
                ? combo.key.toUpperCase()
                : combo.key.charAt(0).toUpperCase() + combo.key.slice(1);
  parts.push(keyLabel);
  return parts;
}

// ---------------------------------------------------------------------------
// Persistent user keybinding overrides (`useSyncExternalStore` + localStorage)
// ---------------------------------------------------------------------------

export const HOTKEY_OVERRIDES_STORAGE_KEY = "chisabot.hotkey-overrides";

export type HotkeyOverrideMap = Readonly<Partial<Record<HotkeyId, HotkeyCombo>>>;

const EMPTY_OVERRIDES: HotkeyOverrideMap = Object.freeze({});
const EDITABLE_IDS = new Set<string>(
  HOTKEYS.filter((h) => h.editable).map((h) => h.id),
);

let overridesState: HotkeyOverrideMap | null = null;
const overrideListeners = new Set<() => void>();

let captureActiveCount = 0;

export function isHotkeyCaptureActive(): boolean {
  return captureActiveCount > 0;
}

export function setHotkeyCaptureActive(active: boolean): void {
  captureActiveCount = active
    ? captureActiveCount + 1
    : Math.max(0, captureActiveCount - 1);
}

function isValidStoredCombo(value: unknown): value is HotkeyCombo {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.key !== "string" || candidate.key.length === 0) {
    return false;
  }
  if (
    candidate.mod !== undefined &&
    typeof candidate.mod !== "boolean"
  ) {
    return false;
  }
  if (
    candidate.alt !== undefined &&
    typeof candidate.alt !== "boolean"
  ) {
    return false;
  }
  if (
    candidate.shift !== undefined &&
    typeof candidate.shift !== "boolean"
  ) {
    return false;
  }
  return true;
}

function parseOverridesJson(raw: string | null): HotkeyOverrideMap {
  if (!raw) return EMPTY_OVERRIDES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return EMPTY_OVERRIDES;
    }
    const next: Partial<Record<HotkeyId, HotkeyCombo>> = {};
    let count = 0;
    for (const [id, rawCombo] of Object.entries(parsed)) {
      if (!EDITABLE_IDS.has(id) || !isValidStoredCombo(rawCombo)) continue;
      const normalized = normalizeCombo(rawCombo);
      if (isBrowserReservedCombo(normalized)) continue;
      const base = getHotkey(id as HotkeyId);
      if (combosEqual(normalized, base.combo)) continue;
      next[id as HotkeyId] = normalized;
      count++;
    }
    return count > 0 ? Object.freeze(next) : EMPTY_OVERRIDES;
  } catch {
    return EMPTY_OVERRIDES;
  }
}

function readOverrides(): HotkeyOverrideMap {
  if (overridesState === null) {
    overridesState = parseOverridesJson(
      readStoredPreference(HOTKEY_OVERRIDES_STORAGE_KEY),
    );
  }
  return overridesState;
}

function emitOverrides(): void {
  for (const listener of overrideListeners) listener();
}

function persistOverrides(next: HotkeyOverrideMap): void {
  overridesState = next;
  const keys = Object.keys(next);
  writeStoredPreference(
    HOTKEY_OVERRIDES_STORAGE_KEY,
    keys.length > 0 ? JSON.stringify(next) : "{}",
  );
  emitOverrides();
}

export function getHotkeyOverrides(): HotkeyOverrideMap {
  return readOverrides();
}

export function subscribeHotkeyOverrides(listener: () => void): () => void {
  overrideListeners.add(listener);
  return () => overrideListeners.delete(listener);
}

export function useHotkeyOverrides(): HotkeyOverrideMap {
  return useSyncExternalStore(
    subscribeHotkeyOverrides,
    getHotkeyOverrides,
    () => EMPTY_OVERRIDES,
  );
}

export function getEffectiveHotkey(id: HotkeyId): HotkeyCombo {
  const overrides = readOverrides();
  return overrides[id] ?? getHotkey(id).combo;
}

export function useEffectiveHotkey(id: HotkeyId): HotkeyCombo {
  const overrides = useHotkeyOverrides();
  return overrides[id] ?? getHotkey(id).combo;
}

export function findConflictingHotkey(
  combo: HotkeyCombo,
  excludeId: string,
): Hotkey | null {
  const normalized = normalizeCombo(combo);
  const overrides = readOverrides();
  for (const hotkey of ALL_HOTKEYS) {
    if (hotkey.id === excludeId) continue;
    const effective =
      (overrides as Record<string, HotkeyCombo | undefined>)[hotkey.id] ??
      hotkey.combo;
    if (combosEqual(effective, normalized)) {
      return hotkey;
    }
  }
  return null;
}

export type SetHotkeyOverrideResult =
  | { ok: true }
  | { ok: false; error: string };

export function setHotkeyOverride(
  id: HotkeyId,
  combo: HotkeyCombo,
): SetHotkeyOverrideResult {
  const base = getHotkey(id);
  if (!base.editable) {
    return { ok: false, error: "该快捷键为系统保留项，不支持修改。" };
  }
  const normalized = normalizeCombo(combo);
  if (isBrowserReservedCombo(normalized)) {
    return {
      ok: false,
      error: `${formatHotkey(normalized).join("+")} 为浏览器保留快捷键，无法绑定。`,
    };
  }
  const conflict = findConflictingHotkey(normalized, id);
  if (conflict) {
    return {
      ok: false,
      error: `与「${conflict.label}」冲突，请先修改或选择其他组合键。`,
    };
  }
  const current = readOverrides();
  if (combosEqual(normalized, base.combo)) {
    if (!(id in current)) return { ok: true };
    const next: Partial<Record<HotkeyId, HotkeyCombo>> = { ...current };
    delete next[id];
    persistOverrides(
      Object.keys(next).length > 0 ? Object.freeze(next) : EMPTY_OVERRIDES,
    );
    return { ok: true };
  }
  persistOverrides(Object.freeze({ ...current, [id]: normalized }));
  return { ok: true };
}

export function resetHotkeyOverride(id: HotkeyId): void {
  const current = readOverrides();
  if (!(id in current)) return;
  const next: Partial<Record<HotkeyId, HotkeyCombo>> = { ...current };
  delete next[id];
  persistOverrides(
    Object.keys(next).length > 0 ? Object.freeze(next) : EMPTY_OVERRIDES,
  );
}

export function resetAllHotkeyOverrides(): void {
  const current = readOverrides();
  if (Object.keys(current).length === 0) return;
  persistOverrides(EMPTY_OVERRIDES);
}

function overridesEqual(a: HotkeyOverrideMap, b: HotkeyOverrideMap): boolean {
  const aKeys = Object.keys(a) as HotkeyId[];
  const bKeys = Object.keys(b) as HotkeyId[];
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const aCombo = a[key];
    const bCombo = b[key];
    if (!aCombo || !bCombo || !combosEqual(aCombo, bCombo)) return false;
  }
  return true;
}

/** 跨标签页同步：仅在外部标签页变更 storage 时触发，避免循环写回。 */
export function syncHotkeyOverridesFromStorage(key: string | null): void {
  if (key !== null && key !== HOTKEY_OVERRIDES_STORAGE_KEY) return;
  const next = parseOverridesJson(
    readStoredPreference(HOTKEY_OVERRIDES_STORAGE_KEY),
  );
  if (overridesState !== null && overridesEqual(overridesState, next)) {
    return;
  }
  overridesState = next;
  emitOverrides();
}

export function installHotkeyOverrides(): void {
  readOverrides();
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.storageArea && event.storageArea !== window.localStorage) {
        return;
      }
      syncHotkeyOverridesFromStorage(event.key);
    });
  }
}

/** 仅供单元测试重置内存缓存、持久化覆盖项与录制态。 */
export function resetHotkeyOverridesForTest(): void {
  overridesState = null;
  captureActiveCount = 0;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(HOTKEY_OVERRIDES_STORAGE_KEY);
    }
  } catch {
    // 忽略测试环境存储受限
  }
  emitOverrides();
}

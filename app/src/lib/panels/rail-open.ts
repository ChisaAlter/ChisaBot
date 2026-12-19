import { useSyncExternalStore } from "react";
import { type BotUi, botUi, setBotUi } from "@/lib/chat/ui-memory";
import { formatHotkey, type HotkeyCombo } from "@/lib/hotkeys/hotkeys";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";

/**
 * Whether the right-hand 自定义面板 column is open, per device.
 *
 * The toggle lives in the top bar and the column lives beside the chat, so the state is a tiny
 * module store both read, persisted in the same `expanded` / `collapsed` vocabulary as the left
 * roster (`lib/sidebar.ts`). Only an exact `collapsed` starts it closed.
 */
// 旧的可选面板默认收起。动态栏首次使用时展开，此后记住用户的选择。
export const PANEL_RAIL_STORAGE_KEY = "chisabot-activity-rail";

/** Ctrl+Alt+B (⌘⌥B on a Mac) — Ctrl+B is the left roster's, so the pair reads as one family. */
export const PANEL_RAIL_HOTKEY: HotkeyCombo = { key: "b", mod: true, alt: true };
export const PANEL_RAIL_HOTKEY_LABEL = formatHotkey(PANEL_RAIL_HOTKEY).join("+");

let open = readStoredPreference(PANEL_RAIL_STORAGE_KEY) !== "collapsed";
const listeners = new Set<() => void>();
/** 右栏现在显示的是哪个机器人的（`PanelRail` 设）：展开 / 收起也按机器人记一份（DESIGN.md §88）。 */
let railBot: string | undefined;

export function setPanelRailOpen(next: boolean) {
  // 按机器人记：哪怕全局的值没变（别的机器人也是这个状态），这个机器人的选择也要记下。
  if (railBot) setBotUi(railBot, { activityRailOpen: next });
  if (next === open) return;
  open = next;
  writeStoredPreference(PANEL_RAIL_STORAGE_KEY, next ? "expanded" : "collapsed");
  for (const listener of listeners) listener();
}

/**
 * 右栏换成另一个机器人的：它记过展开 / 收起就照它的来（同一帧，不闪）；没记过就保持现在的（全局最后一次的选择）。
 * 返回这个机器人记下的宽度（没有就是 undefined）。
 */
export function showRailFor(botId: string | undefined): number | undefined {
  railBot = botId;
  const memo = botUi(botId);
  if (memo?.activityRailOpen !== undefined && memo.activityRailOpen !== open) {
    open = memo.activityRailOpen;
    writeStoredPreference(PANEL_RAIL_STORAGE_KEY, open ? "expanded" : "collapsed");
    for (const listener of listeners) listener();
  }
  return memo?.railWidth;
}

export function togglePanelRail() {
  setPanelRailOpen(!open);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePanelRailOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open,
    () => true,
  );
}

export type RailSection = NonNullable<BotUi["railSection"]>;

export function setRailSection(botId: string | undefined, section: RailSection) {
  setBotUi(botId, { railSection: section });
  for (const listener of listeners) listener();
}

export function useRailSection(botId: string | undefined): RailSection {
  return useSyncExternalStore(subscribe, () => {
    const section = botUi(botId)?.railSection;
    return section === "panels" || section === "tasks" ? section : "activity";
  }, () => "activity" as const);
}

export function pinnedPanelFor(botId: string | undefined): string | null {
  return botUi(botId)?.pinnedPanelId ?? null;
}

export function setPinnedPanel(botId: string, panelId: string | null) {
  setBotUi(botId, { pinnedPanelId: panelId });
  for (const listener of listeners) listener();
}

export function usePinnedPanel(botId: string | undefined) {
  return useSyncExternalStore(
    subscribe,
    () => pinnedPanelFor(botId),
    () => null,
  );
}

/**
 * 窄窗口改成从右边滑出的抽屉。它的开合只在本次会话里记，不持久化：
 * 窄窗口每次打开都先看聊天，顶栏按钮打开动态与面板。
 */
export const PANEL_RAIL_WIDE_QUERY = "(min-width: 900px)";
let sheetOpen = false;
const sheetListeners = new Set<() => void>();

export function setPanelSheetOpen(next: boolean) {
  if (next === sheetOpen) return;
  sheetOpen = next;
  if (!next) sheetSource = "user";
  for (const listener of sheetListeners) listener();
}

/**
 * 抽屉是怎么打开的（CB-098 状态模型）：`user` = 用户点开，压一条返回标记；`restore` = 带 `watch=true`
 * 新进入页面时恢复，不压标记。由 panel-rail 交给 useBackDismiss。
 */
export type PanelSheetOpenSource = "user" | "restore";
let sheetSource: PanelSheetOpenSource = "user";

export function panelSheetOpenSource(): PanelSheetOpenSource {
  return sheetSource;
}

/**
 * 顶栏和「查看操作记录」共用同一个抽屉入口。首次打开只压一个返回标记。
 */
export function openPanelSheet(source: PanelSheetOpenSource = "user") {
  if (sheetOpen) return;
  sheetSource = source;
  setPanelSheetOpen(true);
}

export function usePanelSheetOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      sheetListeners.add(listener);
      return () => sheetListeners.delete(listener);
    },
    () => sheetOpen,
    () => false,
  );
}

/** 从 Bot 资料打开自定义面板。 */
export function showPanels(botId = railBot) {
  setRailSection(botId, "panels");
  if (typeof window !== "undefined" && window.matchMedia(PANEL_RAIL_WIDE_QUERY).matches) {
    setPanelRailOpen(true);
  } else {
    openPanelSheet("user");
  }
}

/** 当前窗口是否放得下右侧面板栏。 */
export function useWideForRail(): boolean {
  return useSyncExternalStore(
    (listener) => {
      if (typeof window === "undefined") return () => {};
      const mql = window.matchMedia(PANEL_RAIL_WIDE_QUERY);
      mql.addEventListener("change", listener);
      return () => mql.removeEventListener("change", listener);
    },
    () => (typeof window === "undefined" ? true : window.matchMedia(PANEL_RAIL_WIDE_QUERY).matches),
    () => true,
  );
}

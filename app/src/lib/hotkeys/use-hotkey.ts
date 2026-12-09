import { useSyncExternalStore } from "react";
import { useWindowEvent } from "@/hooks";
import { getSingleKeyShortcutsEnabled } from "./hotkey-preferences";
import {
  getEffectiveHotkey,
  type HotkeyId,
  isCharacterOnlyCombo,
  isHotkeyCaptureActive,
  matchesHotkey,
} from "./hotkeys";

/**
 * Whether the keystroke belongs to whatever the person is typing into.
 *
 * A combo without a modifier is also just a character: Shift+N is how "New York" starts. A
 * shortcut that fires mid-word steals the letter and throws away the composer the person was
 * writing in, so anything editable — inputs, textareas, contenteditable transcripts — swallows
 * the event as far as un-modified hotkeys are concerned.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}

export type UseHotkeyOptions = {
  /**
   * Optional activation guard evaluated before invoking `handler` or calling `event.preventDefault()`.
   * Returning `false` prevents swallowing native shortcuts when a KeepAlive subtree is `[inert]` or `[hidden]`.
   */
  enabled?: boolean | (() => boolean);
};

/**
 * Runs `handler` when the effective (default or user-customized) combo for `id` is pressed
 * anywhere on the page. Pauses automatically while a user is recording a new shortcut binding.
 * Neither calls `handler` nor calls `event.preventDefault()` when `options.enabled` evaluates false
 * or when `handler()` explicitly returns `false`.
 */
export function useHotkey(
  id: HotkeyId,
  handler: (() => void) | (() => boolean | undefined),
  options?: UseHotkeyOptions,
) {
  useWindowEvent("keydown", (event) => {
    if (isHotkeyCaptureActive() || event.isComposing || event.keyCode === 229) {
      return;
    }
    const combo = getEffectiveHotkey(id);
    if (!matchesHotkey(event, combo)) {
      return;
    }
    if (isCharacterOnlyCombo(combo)) {
      if (!getSingleKeyShortcutsEnabled() || isEditableTarget(event.target)) {
        return;
      }
    }
    const isEnabled =
      options?.enabled === undefined
        ? true
        : typeof options.enabled === "function"
          ? options.enabled()
          : options.enabled;
    if (!isEnabled) {
      return;
    }
    if (handler() === false) {
      return;
    }
    event.preventDefault();
  });
}

// ---------------------------------------------------------------------------
// Global shortcuts cheatsheet dialog open state (follows create-bot.ts pattern)
// ---------------------------------------------------------------------------

let shortcutsOpen = false;
const dialogListeners = new Set<() => void>();

function emitDialog() {
  for (const listener of dialogListeners) listener();
}

export function openShortcutsDialog(): void {
  if (shortcutsOpen) return;
  shortcutsOpen = true;
  emitDialog();
}

export function closeShortcutsDialog(): void {
  if (!shortcutsOpen) return;
  shortcutsOpen = false;
  emitDialog();
}

export function toggleShortcutsDialog(): void {
  shortcutsOpen = !shortcutsOpen;
  emitDialog();
}

export function setShortcutsDialogOpen(next: boolean): void {
  if (shortcutsOpen === next) return;
  shortcutsOpen = next;
  emitDialog();
}

export function useShortcutsDialogOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      dialogListeners.add(listener);
      return () => dialogListeners.delete(listener);
    },
    () => shortcutsOpen,
    () => false,
  );
}

/**
 * Whether a keydown event should open the cheatsheet via the bare `?` trigger.
 * Exported for unit testing.
 */
export function shouldOpenCheatsheetOnQuestionMark(
  event: KeyboardEvent,
): boolean {
  if (isHotkeyCaptureActive() || event.isComposing || event.keyCode === 229) {
    return false;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (!getSingleKeyShortcutsEnabled()) {
    return false;
  }
  if (event.key !== "?") {
    return false;
  }
  return !isEditableTarget(event.target);
}

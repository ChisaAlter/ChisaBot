import { useSyncExternalStore } from "react";
import { useWindowEvent } from "@/hooks";
import type { HotkeyId } from "./hotkeys";
import {
  getEffectiveHotkey,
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

/**
 * Runs `handler` when the effective (default or user-customized) combo for `id` is pressed
 * anywhere on the page. Pauses automatically while a user is recording a new shortcut binding.
 */
export function useHotkey(id: HotkeyId, handler: () => void) {
  useWindowEvent("keydown", (event) => {
    if (isHotkeyCaptureActive() || event.isComposing || event.keyCode === 229) {
      return;
    }
    const combo = getEffectiveHotkey(id);
    if (!matchesHotkey(event, combo)) {
      return;
    }
    if (
      !combo.mod &&
      !combo.alt &&
      combo.key.toLowerCase() !== "escape" &&
      isEditableTarget(event.target)
    ) {
      return;
    }
    event.preventDefault();
    handler();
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
  if (event.key !== "?") {
    return false;
  }
  return !isEditableTarget(event.target);
}

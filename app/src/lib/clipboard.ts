/**
 * Single clipboard entry for the app (DESIGN.md §8/§9).
 *
 * Order inside writeClipboard/readClipboard (one pipeline, not parallel APIs):
 *   1. Desktop native bridge (`window.chisabotClipboard`, Electron main `clipboard` IPC)
 *      — immune to renderer focus / Web permission gates;
 *   2. Standard Web Clipboard API (`navigator.clipboard`) for browsers / legacy shells;
 *   3. For writes only, controlled DOM `execCommand("copy")` fallback.
 * Throws a real error when every path fails; never reports fake success.
 *
 * fallbackCopyText is adapted from Fei-Craft/DS-Bot `app/ui/src/primitives.js`
 * (`fallbackCopy`, Apache-2.0, commit c6720a193d72dcb337ec4756d743bedc050b4081).
 * Copyright 2026 Fei2411 and the DS Bot contributors.
 */

export type ClipboardBridge = {
  writeText(text: string): Promise<void>;
  readText(): Promise<string>;
};

declare global {
  interface Window {
    chisabotClipboard?: ClipboardBridge;
  }
}

function desktopBridge(): ClipboardBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.chisabotClipboard;
  return bridge && typeof bridge === "object" ? bridge : null;
}

function hasWebWrite(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.writeText === "function"
  );
}

function hasWebRead(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.readText === "function"
  );
}

export function canWriteClipboard(): boolean {
  const bridge = desktopBridge();
  if (bridge && typeof bridge.writeText === "function") return true;
  if (hasWebWrite()) return true;
  return (
    typeof document !== "undefined" &&
    !!document.body &&
    typeof document.execCommand === "function"
  );
}

export function canReadClipboard(): boolean {
  const bridge = desktopBridge();
  if (bridge && typeof bridge.readText === "function") return true;
  return hasWebRead();
}

function fallbackCopyText(text: string): boolean {
  if (
    typeof document === "undefined" ||
    !document.body ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-9999px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  const previous = document.activeElement;
  area.focus({ preventScroll: true });
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    area.remove();
    if (
      previous &&
      typeof HTMLElement !== "undefined" &&
      previous instanceof HTMLElement
    ) {
      previous.focus({ preventScroll: true });
    }
  }
  return ok;
}

export async function writeClipboard(text: string): Promise<void> {
  let lastError: unknown;
  const bridge = desktopBridge();
  if (bridge && typeof bridge.writeText === "function") {
    try {
      await bridge.writeText(text);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  if (hasWebWrite()) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  if (fallbackCopyText(text)) return;
  if (lastError instanceof Error) throw lastError;
  throw new Error("浏览器不允许访问剪贴板");
}

export async function readClipboard(): Promise<string> {
  let lastError: unknown;
  const bridge = desktopBridge();
  if (bridge && typeof bridge.readText === "function") {
    try {
      const value = await bridge.readText();
      if (typeof value === "string") return value;
      lastError = new Error("剪贴板返回了非文本内容");
    } catch (error) {
      lastError = error;
    }
  }
  if (hasWebRead()) {
    try {
      return await navigator.clipboard.readText();
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error("浏览器不允许读取剪贴板");
}

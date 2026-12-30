"use strict";

/**
 * Minimal native clipboard IPC bridge for trusted ChisaBot frames.
 *
 * Adapted from Fei-Craft/DS-Bot `app/src/main.mjs` (`IPC.copyText` handler,
 * Apache-2.0, commit c6720a193d72dcb337ec4756d743bedc050b4081):
 * sender assertion + strict string/length validation before calling Electron `clipboard`.
 * Copyright 2026 Fei2411 and the DS Bot contributors.
 *
 * Adaptations for ChisaBot:
 * - sender check is injected by `ipc-router.js` (`fromLocalUi || fromServerPage || fromSettingsPage`,
 *   which all enforce top-level frame + trusted origin/local UI directory);
 * - read counterpart added for `readClipboard()`; returns string / void directly so preload
 *   exposes the same shape as Web `navigator.clipboard` methods;
 * - max length raised from 64 KiB to 16M chars so full Markdown conversation exports still copy.
 */

const MAX_CLIPBOARD_TEXT_LENGTH = 16 * 1024 * 1024;

function assertClipboardText(text) {
  if (typeof text !== "string" || text.length > MAX_CLIPBOARD_TEXT_LENGTH) {
    throw new Error("剪贴板文本参数无效");
  }
}

function registerClipboardIpc({ ipcMain, clipboard, isTrustedSender }) {
  ipcMain.handle("clipboard:write-text", async (event, text) => {
    if (!isTrustedSender(event)) {
      throw new Error("拒绝：调用来源不是受信任的 ChisaBot 页面。");
    }
    assertClipboardText(text);
    await clipboard.writeText(text);
  });

  ipcMain.handle("clipboard:read-text", async (event) => {
    if (!isTrustedSender(event)) {
      throw new Error("拒绝：调用来源不是受信任的 ChisaBot 页面。");
    }
    const value = await clipboard.readText();
    return typeof value === "string" ? value : String(value ?? "");
  });
}

module.exports = {
  MAX_CLIPBOARD_TEXT_LENGTH,
  assertClipboardText,
  registerClipboardIpc,
};

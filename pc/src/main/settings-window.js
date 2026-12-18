"use strict";
const path = require("node:path");

const settingsPath = /^\/(?:settings|admin)(?:\/|$)/;
const workspacePath =
  /^\/(?:$|(?:bot|bots|channel|group|tasks|approvals|responsibilities|workflows|agents)(?:\/|$))/;

function localRoute(href, origin, pattern) {
  if (
    typeof href !== "string" ||
    !/^\/(?!\/)/.test(href) ||
    href.includes("\\")
  ) {
    return null;
  }
  try {
    const url = new URL(href, origin);
    return url.origin === origin && pattern.test(url.pathname) ? url : null;
  } catch {
    return null;
  }
}

function createSettingsWindow(
  ctx,
  { focusMainWindow, sessionExpired, windowBackground },
) {
  const { BrowserWindow, dialog, screen, session, shell } = ctx.electron;

  function isSettingsUrl(url) {
    return ctx.isServerUrl(url) && settingsPath.test(new URL(url).pathname);
  }

  function activeChat() {
    const chat = ctx.windows.chat;
    if (
      !chat ||
      chat.isDestroyed() ||
      ctx.chatOffline ||
      !ctx.isServerUrl(chat.webContents.getURL())
    )
      return null;
    if (
      session &&
      chat.webContents.session !== session.fromPartition(ctx.activePartition())
    )
      return null;
    return chat;
  }

  function navigate(win, url) {
    if (win.webContents.getURL() === url.href) return;
    const send = () => {
      if (win.isDestroyed() || !ctx.isServerUrl(win.webContents.getURL()))
        return;
      win.webContents.send(
        "window:navigate",
        url.pathname + url.search + url.hash,
      );
    };
    if (win.webContents.isLoadingMainFrame?.())
      win.webContents.once("did-finish-load", send);
    else send();
  }

  function openWorkspace(href) {
    const url = localRoute(href, ctx.serverOrigin(), workspacePath);
    const chat = activeChat();
    if (!url || !chat) return false;
    navigate(chat, url);
    focusMainWindow(chat);
    return true;
  }

  function openSettings(href = "/settings") {
    const origin = ctx.serverOrigin();
    const url = localRoute(href, origin, settingsPath);
    if (!url) return false;
    const chat = activeChat();
    if (!chat) return false;
    const previous = ctx.windows.settings;
    if (previous && !previous.isDestroyed()) {
      if (previous.webContents.session !== chat.webContents.session)
        return false;
      if (href !== "/settings") navigate(previous, url);
      focusMainWindow(previous);
      return true;
    }

    const bounds = chat.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    const width = Math.min(820, area.width);
    const height = Math.min(690, area.height);
    const win = new BrowserWindow({
      x: Math.max(
        area.x,
        Math.min(
          area.x + area.width - width,
          Math.round(bounds.x + (bounds.width - width) / 2),
        ),
      ),
      y: Math.max(
        area.y,
        Math.min(
          area.y + area.height - height,
          Math.round(bounds.y + (bounds.height - height) / 2),
        ),
      ),
      width,
      height,
      minWidth: Math.min(768, width),
      minHeight: Math.min(500, height),
      show: false,
      title: "设置",
      icon: ctx.WINDOW_ICON,
      autoHideMenuBar: true,
      ...(process.platform === "darwin"
        ? {
            titleBarStyle: "hiddenInset",
            trafficLightPosition: { x: 18, y: 18 },
          }
        : {}),
      backgroundColor: windowBackground(),
      webPreferences: {
        session: chat.webContents.session,
        preload: path.join(ctx.ROOT_DIR, "web-preload.js"),
        additionalArguments: [
          `--chisabot-origin=${origin}`,
          "--chisabot-settings",
        ],
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: ctx.config.peek().spellcheck !== false,
      },
    });
    ctx.windows.settings = win;
    win.setMenu(null);
    const closeWithChat = () => {
      if (!win.isDestroyed()) win.destroy();
    };
    chat.once("closed", closeWithChat);
    win.once("closed", () => {
      chat.removeListener("closed", closeWithChat);
      if (ctx.windows.settings === win) ctx.windows.settings = null;
    });
    win.once("ready-to-show", () => focusMainWindow(win));
    win.on("page-title-updated", (event) => event.preventDefault());

    const routeOutside = (target) => {
      if (ctx.isServerUrl(target)) {
        const parsed = new URL(target);
        if (/^\/(?:login|sign)\/?$/.test(parsed.pathname)) {
          setImmediate(() => {
            if (ctx.windows.settings === win && activeChat() === chat)
              sessionExpired();
          });
        } else {
          openWorkspace(parsed.pathname + parsed.search + parsed.hash);
        }
      } else if (/^https?:/i.test(target)) {
        void shell.openExternal(target);
      }
    };
    const guard = (event, target) => {
      if (isSettingsUrl(target)) return;
      event.preventDefault();
      routeOutside(target);
    };
    win.webContents.on("will-navigate", guard);
    win.webContents.on("will-redirect", guard);
    win.webContents.on("did-navigate-in-page", (_event, target, mainFrame) => {
      if (mainFrame && !isSettingsUrl(target)) routeOutside(target);
    });
    win.webContents.setWindowOpenHandler(({ url: target }) => {
      if (isSettingsUrl(target)) navigate(win, new URL(target));
      else routeOutside(target);
      return { action: "deny" };
    });
    win.webContents.on("will-prevent-unload", (event) => {
      const choice = dialog.showMessageBoxSync(win, {
        message: "放弃尚未保存的设置？",
        buttons: ["继续编辑", "放弃更改"],
        defaultId: 0,
        cancelId: 0,
      });
      if (choice === 1) event.preventDefault();
    });
    void win.loadURL(url.href).catch((error) => {
      if (win.isDestroyed() || error.code === "ERR_ABORTED") return;
      win.destroy();
      if (!chat.isDestroyed()) {
        void dialog.showMessageBox(chat, {
          message: "设置加载失败，请稍后重试。",
          type: "error",
        });
      }
    });
    return true;
  }

  return { openSettings, openWorkspace, isSettingsUrl };
}

module.exports = { createSettingsWindow };

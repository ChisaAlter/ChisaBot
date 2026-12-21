"use strict";
const path = require("node:path");

const settingsPath = /^\/(?:settings|admin)(?:\/|$)/;
const workspacePath =
  /^\/(?:$|(?:bot|bots|channel|group|tasks|approvals|responsibilities|workflows|agents|onboarding|sign-in)(?:\/|$))/;
const authPath = /^\/(?:login|sign)\/?$/;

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
  const { app, BrowserWindow, Menu, clipboard, dialog, screen, session, shell } =
    ctx.electron;
  const { desktopPrefs } = ctx.deps || {};
  const disposeByWindow = new WeakMap();
  const pendingNavByWindow = new WeakMap();

  function destroySettingsWindow() {
    const win = ctx.windows.settings;
    if (!win) return false;
    const dispose = disposeByWindow.get(win);
    if (dispose) {
      dispose();
    } else {
      if (ctx.windows.settings === win) ctx.windows.settings = null;
      if (!win.isDestroyed()) win.destroy();
    }
    return true;
  }

  function isSettingsUrl(url) {
    return ctx.isServerUrl(url) && settingsPath.test(new URL(url).pathname);
  }

  function isAuthUrl(url) {
    return ctx.isServerUrl(url) && authPath.test(new URL(url).pathname);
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

  function clearPendingNavigation(win) {
    const pending = pendingNavByWindow.get(win);
    if (!pending) return null;
    pendingNavByWindow.delete(win);
    const { wc } = pending;
    if (wc && !wc.isDestroyed?.()) {
      wc.removeListener?.("did-finish-load", pending.onFlush);
      wc.removeListener?.("did-stop-loading", pending.onFlush);
      wc.removeListener?.("did-fail-load", pending.onFailLoad);
    }
    win.removeListener?.("closed", pending.onClosed);
    return pending;
  }

  function sendNavigation(win, url) {
    if (win.isDestroyed()) return;
    const wc = win.webContents;
    if (!wc || wc.isDestroyed?.()) return;
    const currentUrl = wc.getURL();
    if (!ctx.isServerUrl(currentUrl) || currentUrl === url.href) return;
    wc.send("window:navigate", url.pathname + url.search + url.hash);
  }

  function flushPendingNavigation(win) {
    const pending = clearPendingNavigation(win);
    if (!pending) return;
    sendNavigation(win, pending.url);
  }

  function navigate(win, url) {
    if (win.isDestroyed()) {
      clearPendingNavigation(win);
      return;
    }
    const wc = win.webContents;
    if (!wc || wc.isDestroyed?.()) {
      clearPendingNavigation(win);
      return;
    }
    if (wc.getURL() === url.href) {
      clearPendingNavigation(win);
      return;
    }
    if (!wc.isLoadingMainFrame?.()) {
      clearPendingNavigation(win);
      sendNavigation(win, url);
      return;
    }
    const existing = pendingNavByWindow.get(win);
    if (existing) {
      existing.url = url;
      return;
    }
    const pending = {
      url,
      wc,
      onFlush: () => flushPendingNavigation(win),
      onFailLoad: (_event, _code, _desc, _url, isMainFrame) => {
        if (isMainFrame !== false) clearPendingNavigation(win);
      },
      onClosed: () => clearPendingNavigation(win),
    };
    pendingNavByWindow.set(win, pending);
    wc.on("did-finish-load", pending.onFlush);
    wc.on("did-stop-loading", pending.onFlush);
    wc.on("did-fail-load", pending.onFailLoad);
    win.on("closed", pending.onClosed);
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
      if (previous.webContents.session !== chat.webContents.session) {
        destroySettingsWindow();
      } else {
        if (href !== "/settings" || !isSettingsUrl(previous.webContents.getURL()))
          navigate(previous, url);
        focusMainWindow(previous);
        return true;
      }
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
      ...(ctx.deps?.windowChrome?.appWindowOptions?.(process.platform, {
        background: windowBackground(),
      }) ?? {}),
      backgroundColor: windowBackground(),
      ...(process.platform === "darwin"
        ? { trafficLightPosition: { x: 18, y: 18 } }
        : {}),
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
        v8CacheOptions: "bypassHeatCheck",
      },
    });
    ctx.windows.settings = win;
    win.setMenu(null);
    const sendMaximizedState = () => {
      if (win.isDestroyed() || win.webContents.isDestroyed?.()) return;
      win.webContents.send("window:state", {
        maximized: win.isMaximized() || win.isFullScreen(),
        compact: false,
        transitioning: false,
      });
    };
    for (const name of [
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
    ]) {
      win.on(name, sendMaximizedState);
    }
    let shown = false;
    let showFallbackTimer = null;
    let hasCommittedSettings = false;
    let abortedBeforeCommit = false;
    let disposed = false;
    let lastSettingsHref = url.pathname + url.search + url.hash;

    const clearShowTimer = () => {
      if (showFallbackTimer) {
        clearTimeout(showFallbackTimer);
        showFallbackTimer = null;
      }
    };
    const cleanup = () => {
      clearShowTimer();
      chat.removeListener("closed", closeWithChat);
      app?.removeListener?.("before-quit", onBeforeQuit);
      disposeByWindow.delete(win);
      if (ctx.windows.settings === win) ctx.windows.settings = null;
    };
    const disposeWindow = () => {
      if (disposed) return;
      disposed = true;
      cleanup();
      if (!win.isDestroyed()) win.destroy();
    };
    const closeWithChat = () => {
      disposeWindow();
    };
    const onBeforeQuit = () => {
      disposeWindow();
    };
    const revealSettingsWindow = () => {
      if (shown || win.isDestroyed()) return;
      shown = true;
      clearShowTimer();
      focusMainWindow(win);
    };
    const recordSettingsUrl = (target) => {
      if (!isSettingsUrl(target)) return;
      const parsed = new URL(target);
      hasCommittedSettings = true;
      lastSettingsHref = parsed.pathname + parsed.search + parsed.hash;
    };

    disposeByWindow.set(win, disposeWindow);
    chat.once("closed", closeWithChat);
    app?.once?.("before-quit", onBeforeQuit);
    win.on("close", (event) => {
      if (ctx.quitting || disposed) return;
      event.preventDefault();
      shown = true;
      clearShowTimer();
      if (!win.isDestroyed()) win.hide();
    });
    win.once("closed", cleanup);
    showFallbackTimer = setTimeout(revealSettingsWindow, 1500);
    showFallbackTimer.unref?.();
    win.once("ready-to-show", revealSettingsWindow);
    win.on("page-title-updated", (event) => event.preventDefault());

    if (
      typeof desktopPrefs?.buildContextMenuTemplate === "function" &&
      typeof Menu?.buildFromTemplate === "function"
    ) {
      win.webContents.on("context-menu", (_event, params) => {
        const template = desktopPrefs.buildContextMenuTemplate(params, {
          openExternal: (targetUrl) => shell.openExternal(targetUrl),
          writeClipboard: (text) => clipboard?.writeText?.(text),
          replaceMisspelling: (word) =>
            win.webContents.replaceMisspelling?.(word),
        });
        if (template.length > 0) {
          Menu.buildFromTemplate(template).popup({ window: win });
        }
      });
    }

    win.webContents.on("render-process-gone", (_event, details) => {
      const reason = details?.reason || "unknown";
      if (reason !== "clean-exit") {
        ctx.diagnosticsLog?.record?.({
          category: "system",
          level: "error",
          event: "settings_render_process_gone",
          message: `设置窗口渲染进程异常退出（${reason}）`,
          detail: { reason, exitCode: details?.exitCode },
        });
      }
      disposeWindow();
    });

    const routeOutside = (target) => {
      if (ctx.isServerUrl(target)) {
        const parsed = new URL(target);
        if (authPath.test(parsed.pathname)) {
          const wasCurrent = ctx.windows.settings === win;
          setImmediate(() => {
            if (
              wasCurrent &&
              (!ctx.windows.settings || ctx.windows.settings === win) &&
              activeChat() === chat
            ) {
              sessionExpired();
            }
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
    win.webContents.on(
      "will-redirect",
      (event, target, _isInPlace, isMainFrame) => {
        if (isMainFrame === false) return;
        if (!isSettingsUrl(target) && !hasCommittedSettings) {
          abortedBeforeCommit = true;
        }
        guard(event, target);
      },
    );
    win.webContents.on("did-finish-load", () => {
      if (win.isDestroyed()) return;
      recordSettingsUrl(win.webContents.getURL());
    });
    win.webContents.on("did-navigate", (_event, target) => {
      recordSettingsUrl(target);
    });
    win.webContents.on("did-navigate-in-page", (_event, target, mainFrame) => {
      if (!mainFrame) return;
      if (isSettingsUrl(target)) {
        recordSettingsUrl(target);
        return;
      }
      routeOutside(target);
      if (!isAuthUrl(target) && !win.isDestroyed()) {
        navigate(win, new URL(lastSettingsHref, origin));
      }
    });
    win.webContents.setWindowOpenHandler(({ url: target }) => {
      if (isSettingsUrl(target)) navigate(win, new URL(target));
      else routeOutside(target);
      return { action: "deny" };
    });
    win.webContents.on("will-prevent-unload", (event) => {
      if (ctx.quitting) {
        event.preventDefault();
        return;
      }
      const choice = dialog.showMessageBoxSync(win, {
        message: "放弃尚未保存的设置？",
        buttons: ["继续编辑", "放弃更改"],
        defaultId: 0,
        cancelId: 0,
      });
      if (choice === 1) event.preventDefault();
    });
    void win.loadURL(url.href).catch((error) => {
      if (win.isDestroyed()) return;
      if (error?.code === "ERR_ABORTED") {
        if (
          abortedBeforeCommit ||
          (!hasCommittedSettings &&
            !win.webContents.isLoadingMainFrame?.() &&
            !isSettingsUrl(win.webContents.getURL()))
        ) {
          disposeWindow();
        }
        return;
      }
      disposeWindow();
      if (!chat.isDestroyed()) {
        void dialog.showMessageBox(chat, {
          message: "设置加载失败，请稍后重试。",
          type: "error",
        });
      }
    });
    return true;
  }

  return {
    openSettings,
    openWorkspace,
    isSettingsUrl,
    destroySettingsWindow,
  };
}

module.exports = { createSettingsWindow };

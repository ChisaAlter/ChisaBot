"use strict";
/**
 * 在线更新生命周期、进度窗口与重启安装控制器。
 */
const path = require("node:path");

const CHAT_UPDATE_PROGRESS_THROTTLE_MS = 1000;
const UPDATE_REMIND_MS = 4 * 60 * 60 * 1000;
const UPDATE_REMIND_TICK_MS = 30 * 60 * 1000;

function createUpdateController(ctx) {
  const { app, BrowserWindow, Notification, nativeTheme, screen, shell } =
    ctx.electron;
  const { buildConfig, windowChrome } = ctx.deps;

  let dismissedDownloadVersion = "";
  let lastChatUpdateProgressAt = 0;
  let chatUpdateProgressTimer = null;
  let updatePromptAt = 0;
  let updateRemindTimer = null;

  function updateLogger() {
    const write =
      (level) =>
      (...args) =>
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_log",
          outcome: level,
          summary: args.map(String).join(" ").slice(0, 300),
        });
    return {
      info: () => {},
      debug: () => {},
      warn: write("warn"),
      error: write("error"),
    };
  }

  function updateWindowBackground() {
    return nativeTheme.shouldUseDarkColors ? "#111318" : "#ffffff";
  }

  function manualUpdateDownloadUrl() {
    return buildConfig.resolveManualDownloadUrl(ctx.BUILD, ctx.config.peek(), {
      feedUrl: ctx.updater?.feedUrl || "",
      publishUrl: ctx.pkg.build?.publish?.[0]?.url || "",
    });
  }

  function openManualUpdateDownload() {
    const url = manualUpdateDownloadUrl();
    if (!/^https:\/\//i.test(url)) return false;
    ctx.config.appendAudit({
      at: new Date().toISOString(),
      actor: "本机",
      operation: "update_manual_download",
      outcome: "succeeded",
      summary: `打开手动下载页 ${ctx.updater?.state.version || ""}`.trim(),
    });
    void shell.openExternal(url);
    return true;
  }

  function currentUpdatePayload() {
    if (!ctx.updater) return null;
    const st = ctx.updater.state;
    const percent =
      typeof st.percent === "number" && Number.isFinite(st.percent)
        ? Math.max(0, Math.min(100, st.percent))
        : st.status === "downloaded" || st.status === "verifying"
          ? 100
          : 0;
    return {
      status: st.status || "idle",
      version: st.version || "",
      currentVersion: ctx.pkg.version,
      percent,
      connecting: Boolean(st.connecting),
      ...(typeof st.transferred === "number" && Number.isFinite(st.transferred)
        ? { transferred: st.transferred }
        : {}),
      ...(typeof st.total === "number" && Number.isFinite(st.total)
        ? { total: st.total }
        : {}),
      ...(typeof st.bytesPerSecond === "number" &&
      Number.isFinite(st.bytesPerSecond)
        ? { bytesPerSecond: st.bytesPerSecond }
        : {}),
      fullInstall: !!ctx.updater.state.fullInstall,
      manualInstall: !!ctx.updater.state.manualInstall,
      error: st.error || "",
      downloadUrl: manualUpdateDownloadUrl(),
    };
  }

  function clearChatUpdateProgressTimer() {
    if (chatUpdateProgressTimer) {
      clearTimeout(chatUpdateProgressTimer);
      chatUpdateProgressTimer = null;
    }
  }

  function emitChatUpdateProgressNow() {
    clearChatUpdateProgressTimer();
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed()) return;
    if (typeof win.isVisible === "function" && !win.isVisible()) return;
    if (
      ctx.chatOffline ||
      !ctx.isServerUrl(win.webContents?.getURL?.() || "")
    ) {
      return;
    }
    const payload = currentUpdatePayload();
    if (!payload) return;
    lastChatUpdateProgressAt = Date.now();
    win.webContents.send("pc:update-progress", payload);
  }

  function sendChatUpdateProgress() {
    if (ctx.updater?.state?.status !== "downloading") {
      emitChatUpdateProgressNow();
      return;
    }
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed()) return;
    if (typeof win.isVisible === "function" && !win.isVisible()) return;
    const elapsed = Date.now() - lastChatUpdateProgressAt;
    if (elapsed >= CHAT_UPDATE_PROGRESS_THROTTLE_MS) {
      emitChatUpdateProgressNow();
      return;
    }
    if (!chatUpdateProgressTimer) {
      chatUpdateProgressTimer = setTimeout(
        emitChatUpdateProgressNow,
        CHAT_UPDATE_PROGRESS_THROTTLE_MS - elapsed,
      );
      chatUpdateProgressTimer.unref?.();
    }
  }

  function sendUpdateState() {
    if (ctx.updateWindow && !ctx.updateWindow.isDestroyed()) {
      ctx.updateWindow.webContents.send("update:state", currentUpdatePayload());
    }
    sendChatUpdateProgress();
  }

  function openUpdateWindow({ focus = true, allowIdle = false } = {}) {
    const status = ctx.updater?.state.status;
    if (
      !allowIdle &&
      ![
        "checking",
        "available",
        "downloading",
        "verifying",
        "downloaded",
        "error",
      ].includes(status)
    ) {
      return false;
    }
    if (ctx.updateWindow && !ctx.updateWindow.isDestroyed()) {
      if (focus && ctx.updateWindow.isMinimized()) ctx.updateWindow.restore();
      sendUpdateState();
      if (focus) {
        ctx.updateWindow.show();
        ctx.updateWindow.focus();
      } else {
        ctx.updateWindow.showInactive();
      }
      return true;
    }
    const chat =
      ctx.windows.chat && !ctx.windows.chat.isDestroyed()
        ? ctx.windows.chat
        : null;
    const chatVisible = Boolean(chat?.isVisible() && !chat.isMinimized());
    const workArea = (
      chat
        ? screen.getDisplayMatching(chat.getBounds())
        : screen.getPrimaryDisplay()
    ).workArea;
    const { computeUpdateWindowBounds } = ctx.getUpdatePlacementMod();
    const bounds = computeUpdateWindowBounds({
      chat: chat ? chat.getBounds() : null,
      chatVisible,
      workArea,
    });
    const win = new BrowserWindow({
      ...windowChrome.updateWindowOptions({
        background: updateWindowBackground(),
      }),
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      icon: ctx.WINDOW_ICON,
      show: false,
      webPreferences: {
        preload: path.join(ctx.ROOT_DIR, "preload.js"),
        contextIsolation: true,
        sandbox: true,
      },
    });
    ctx.updateWindow = win;
    win.setMenu(null);
    win.loadFile(path.join(ctx.UI, "update.html"), {
      query: windowChrome.frameQuery("dwm"),
    });
    const sendMax = () => {
      if (win && !win.isDestroyed()) {
        win.webContents.send("window:local-maximized", win.isMaximized());
      }
    };
    win.on("maximize", sendMax);
    win.on("unmaximize", sendMax);
    let updateShown = false;
    const revealUpdateWindow = () => {
      if (updateShown || win.isDestroyed()) return;
      updateShown = true;
      clearTimeout(updateShowTimer);
      if (focus) {
        win.show();
        win.focus();
      } else {
        win.showInactive();
      }
      sendUpdateState();
      sendMax();
    };
    const updateShowTimer = setTimeout(revealUpdateWindow, 1500);
    updateShowTimer.unref?.();
    win.once("ready-to-show", revealUpdateWindow);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:/i.test(url)) shell.openExternal(url);
      return { action: "deny" };
    });
    win.on("closed", () => {
      clearTimeout(updateShowTimer);
      if (
        ctx.updater?.state.status === "downloading" ||
        ctx.updater?.state.status === "verifying" ||
        (ctx.updater?.state.status === "available" &&
          ctx.updater?.state.manualInstall)
      ) {
        dismissedDownloadVersion = ctx.updater.state.version || "";
      }
      if (ctx.updateWindow === win) ctx.updateWindow = null;
    });
    return true;
  }

  function promptUpdate(version) {
    updatePromptAt = Date.now();
    const alreadyOpen =
      ctx.updateWindow &&
      !ctx.updateWindow.isDestroyed() &&
      ctx.updateWindow.isVisible();
    if (!alreadyOpen && Notification.isSupported()) {
      new Notification({
        title: "ChisaBot",
        body: `新版本 ${version || ""} 已下载，重启以安装。`,
      }).show();
    }
    openUpdateWindow({ focus: true });
  }

  function startUpdater() {
    if (ctx.updater) return ctx.updater;
    let autoUpdater = null;
    if (app.isPackaged) {
      try {
        ({ autoUpdater } = require("electron-updater"));
      } catch {
        autoUpdater = null;
      }
    }
    const { createUpdater } = ctx.getUpdaterMod();
    const updateSignature = require("../update-signature");
    const feed = buildConfig.resolveFeedDetail(ctx.BUILD, ctx.config.peek());
    let lastUpdaterTrayKey = "";
    let lastUpdaterManual = false;
    ctx.updater = createUpdater({
      autoUpdater,
      feedUrl: feed.url,
      fallbackFeed:
        feed.source === "local" ? buildConfig.resolveFeed(ctx.BUILD, {}) : "",
      currentVersion: ctx.pkg.version,
      isPackaged: app.isPackaged,
      platform: process.platform,
      execPath: process.execPath,
      productName: ctx.pkg.productName || "ChisaBot",
      shellHash: ctx.SHELL_HASH,
      clientHash: ctx.CLIENT_HASH,
      updateKeys: updateSignature.loadKeys(),
      fetchImpl: ctx.netFetch,
      getAutoUpdate: () => ctx.config.peek().autoUpdate !== false,
      logger: updateLogger(),
      onState: (nextState) => {
        sendUpdateState();
        const manualNow = Boolean(nextState?.manualInstall);
        if (
          manualNow &&
          !lastUpdaterManual &&
          nextState?.status === "available" &&
          (!ctx.updateWindow || ctx.updateWindow.isDestroyed()) &&
          dismissedDownloadVersion !== (nextState?.version || "")
        ) {
          openUpdateWindow({ focus: false });
        }
        lastUpdaterManual = manualNow;
        const nextKey = `${nextState?.status || ""}|${nextState?.version || ""}|${nextState?.fullInstall ? 1 : 0}|${manualNow ? 1 : 0}|${nextState?.error || ""}`;
        if (nextKey !== lastUpdaterTrayKey) {
          lastUpdaterTrayKey = nextKey;
          ctx.trayController.refreshTray();
        }
      },
      onAvailable: (version, meta) => {
        const isManual = Boolean(
          meta?.manualInstall || ctx.updater?.state.manualInstall,
        );
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_available",
          outcome: "succeeded",
          summary: isManual
            ? `发现新版本 ${version || ""}（需手动下载安装）`
            : `发现新版本 ${version || ""}，正在后台下载`,
        });
        if (Notification.isSupported()) {
          new Notification({
            title: "ChisaBot",
            body: isManual
              ? `发现新版本 ${version || ""}，请下载最新版本手动安装。`
              : `发现新版本 ${version || ""}，正在后台下载…`,
          }).show();
        }
        if (
          (!ctx.updateWindow || ctx.updateWindow.isDestroyed()) &&
          dismissedDownloadVersion !== (version || "")
        ) {
          openUpdateWindow({ focus: false });
        }
      },
      onDownloaded: (version) => {
        dismissedDownloadVersion = "";
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_downloaded",
          outcome: "succeeded",
          summary: `新版本 ${version || ""} 已下载`,
        });
        promptUpdate(version);
      },
      onRejected: ({ version, code, reason }) => {
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_rejected",
          outcome: "failed",
          summary:
            `新版本 ${version || ""} 签名校验失败，已拒绝安装（${code}）：${reason}`.slice(
              0,
              300,
            ),
        });
      },
    });
    ctx.updater.schedule();
    if (updateRemindTimer) clearInterval(updateRemindTimer);
    updateRemindTimer = setInterval(() => {
      if (
        ctx.updater?.state.status === "downloaded" &&
        Date.now() - updatePromptAt >= UPDATE_REMIND_MS
      ) {
        promptUpdate(ctx.updater.state.version);
      }
    }, UPDATE_REMIND_TICK_MS);
    updateRemindTimer.unref?.();
    return ctx.updater;
  }

  function ensureUpdaterStarted() {
    return ctx.updater || startUpdater();
  }

  function clearDismissedVersion() {
    dismissedDownloadVersion = "";
  }

  function stopTimersForQuit() {
    clearChatUpdateProgressTimer();
    ctx.updater?.stop?.();
    if (updateRemindTimer) {
      clearInterval(updateRemindTimer);
      updateRemindTimer = null;
    }
  }

  function installUpdateNow() {
    if (
      ctx.updater?.state.manualInstall &&
      (ctx.updater?.state.status === "available" ||
        ctx.updater?.state.status === "error")
    ) {
      const opened = openManualUpdateDownload();
      ctx.updateWindow?.close();
      return opened;
    }
    if (ctx.updater?.state.status !== "downloaded") return false;
    const how = ctx.updater.state.fullInstall ? "重新安装" : "重启并安装";
    ctx.config.appendAudit({
      at: new Date().toISOString(),
      actor: "本机",
      operation: "update_install",
      outcome: "succeeded",
      summary: `${how} ${ctx.updater.state.version || ""}`,
    });
    ctx.quitting = true;
    stopTimersForQuit();
    ctx.agent?.stop();
    void ctx.localServerManager?.stop?.().catch(() => {});
    void ctx.sshTunnelManager?.disconnect?.().catch(() => {});
    ctx.windowManager.persistActiveChatWindowBoundsNow();
    ctx.disposeResidentWinHelper();
    ctx.config?.flushSync?.();
    ctx.config?.flushAuditSync?.();
    const installTimer = setTimeout(() => ctx.updater.install(), 50);
    installTimer.unref?.();
    return true;
  }

  return {
    updateWindowBackground,
    manualUpdateDownloadUrl,
    openManualUpdateDownload,
    currentUpdatePayload,
    clearChatUpdateProgressTimer,
    sendUpdateState,
    startUpdater,
    ensureUpdaterStarted,
    promptUpdate,
    openUpdateWindow,
    installUpdateNow,
    clearDismissedVersion,
    stopTimersForQuit,
  };
}

module.exports = { createUpdateController };

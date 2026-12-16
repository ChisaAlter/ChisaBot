"use strict";
/**
 * 在线更新生命周期、进度窗口与重启安装控制器。
 */
const path = require("node:path");

const CHAT_UPDATE_PROGRESS_THROTTLE_MS = 1000;
const UPDATE_REMIND_MS = 4 * 60 * 60 * 1000;
const UPDATE_REMIND_TICK_MS = 30 * 60 * 1000;
const INSTALL_CLEANUP_TIMEOUT_MS = 5500;

/**
 * Electron `before-quit` 协调器：
 * - 兼容 macOS 签名构建的 `"hold"` 更新流程，避免 `MacUpdater` 在异步清理结束前调用 `app.quit()` 导致进程永久挂死；
 * - 若 `"hold"` 期间更新器报错，调用 `releaseQuitHold()` 立即恢复退出。
 */
function createBeforeQuitHandler(ctx, { runAsyncQuitCleanup, app } = {}) {
  const electronApp = app || ctx.electron?.app;
  let quitCleanupDone = false;
  let quitCleanupStarted = false;
  let quitHoldActive = false;
  let pendingQuitAfterCleanup = false;

  function releaseQuitHold() {
    if (!quitHoldActive) return;
    quitHoldActive = false;
    if (quitCleanupDone) {
      electronApp?.quit?.();
    } else {
      pendingQuitAfterCleanup = true;
    }
  }

  function handleBeforeQuit(event) {
    ctx.quitting = true;
    ctx.windowManager?.persistActiveChatWindowBoundsNow?.();
    if (quitCleanupDone) {
      ctx.config?.flushSync?.();
      ctx.config?.flushAuditSync?.();
      return;
    }
    if (quitCleanupStarted) {
      pendingQuitAfterCleanup = true;
      event?.preventDefault?.();
      return;
    }
    quitCleanupStarted = true;
    ctx.windowManager?.disposePrewarmedChatWindow?.();
    ctx.updateController?.stopTimersForQuit?.();
    try {
      ctx.quickAskShortcut?.dispose?.();
      ctx.electron?.globalShortcut?.unregisterAll?.();
    } catch {}
    ctx.agent?.stop?.();
    if (ctx.activeVpsDeploy) {
      try {
        ctx.activeVpsDeploy.cancel();
      } catch {}
      ctx.activeVpsDeploy = null;
    }
    ctx.disposeResidentWinHelper?.();
    const outcome = ctx.updater?.installOnQuit?.();
    if (outcome && outcome !== "hold") {
      ctx.config?.appendAudit?.({
        at: new Date().toISOString(),
        actor: "本机",
        operation: "update_install",
        outcome: "succeeded",
        summary: `${ctx.updater.state.fullInstall ? "退出时重新安装" : "退出时安装"} ${ctx.updater.state.version || ""}`,
      });
    }
    if (outcome === "hold") {
      quitHoldActive = true;
      event?.preventDefault?.();
      void Promise.resolve(runAsyncQuitCleanup(ctx)).finally(() => {
        ctx.config?.flushSync?.();
        ctx.config?.flushAuditSync?.();
        quitCleanupDone = true;
        if (pendingQuitAfterCleanup) {
          pendingQuitAfterCleanup = false;
          electronApp?.quit?.();
        }
      });
      return;
    }
    if (
      !ctx.localServerManager &&
      !ctx.sshTunnelManager &&
      !ctx.activeAgentRuntime?.runtime &&
      typeof ctx.config?.flush !== "function" &&
      typeof ctx.config?.flushAudit !== "function"
    ) {
      quitCleanupDone = true;
      ctx.config?.flushSync?.();
      ctx.config?.flushAuditSync?.();
      return;
    }
    event?.preventDefault?.();
    void Promise.resolve(runAsyncQuitCleanup(ctx)).finally(() => {
      ctx.config?.flushSync?.();
      ctx.config?.flushAuditSync?.();
      quitCleanupDone = true;
      if (!quitHoldActive || pendingQuitAfterCleanup) {
        pendingQuitAfterCleanup = false;
        electronApp?.quit?.();
      }
    });
  }

  return {
    handleBeforeQuit,
    releaseQuitHold,
    getState: () => ({
      quitCleanupDone,
      quitCleanupStarted,
      quitHoldActive,
      pendingQuitAfterCleanup,
    }),
  };
}

function createUpdateController(ctx) {
  const { app, BrowserWindow, Notification, nativeTheme, screen, shell } =
    ctx.electron;
  const { buildConfig, windowChrome } = ctx.deps;

  let dismissedDownloadVersion = "";
  let dismissedReadyVersion = null;
  let snoozedUntil = 0;
  let lastChatUpdateProgressAt = 0;
  let chatUpdateProgressTimer = null;
  let updatePromptAt = 0;
  let updateRemindTimer = null;
  let installInFlight = false;

  function getDismissedReadyVersion() {
    if (dismissedReadyVersion !== null) return dismissedReadyVersion;
    if (typeof ctx.config?.peek === "function") {
      dismissedReadyVersion = String(
        ctx.config.peek()?.dismissedUpdateVersion || "",
      ).trim();
      return dismissedReadyVersion;
    }
    return "";
  }

  function persistDismissedVersion(version) {
    const next = typeof version === "string" ? version.trim() : "";
    if (typeof ctx.config?.set === "function") {
      try {
        ctx.config.set({ dismissedUpdateVersion: next });
      } catch {
        // 忽略配置写入失败，仍保留内存态抑制。
      }
    }
  }

  function isVersionDismissed(version, now = Date.now()) {
    const target = typeof version === "string" ? version.trim() : "";
    if (!target) return false;
    if (getDismissedReadyVersion() === target) return true;
    if (dismissedDownloadVersion === target && snoozedUntil > now) return true;
    return false;
  }

  function activeDeploymentMode() {
    const kind =
      typeof ctx.config?.getActiveProfile === "function"
        ? ctx.config.getActiveProfile()?.kind
        : null;
    if (kind === "local" || kind === "cloud-ssh" || kind === "cloud-https") {
      return kind;
    }
    return "cloud-https";
  }

  function showClickableUpdateNotification(body) {
    if (!Notification || typeof Notification.isSupported !== "function") return;
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: "ChisaBot",
      body,
    });
    if (typeof notification.on === "function") {
      notification.on("click", () => {
        clearDismissedVersion();
        openUpdateWindow({ focus: true });
      });
    }
    notification.show();
  }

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
      deploymentMode: activeDeploymentMode(),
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
    if (ctx.chatOffline || !ctx.isServerUrl(win.webContents?.getURL?.() || "")) {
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
      if (!ctx.quitting) {
        const status = ctx.updater?.state.status;
        if (
          status === "downloaded" ||
          status === "downloading" ||
          status === "verifying" ||
          (status === "available" && ctx.updater?.state.manualInstall)
        ) {
          dismissCurrentVersion();
        }
      }
      if (ctx.updateWindow === win) ctx.updateWindow = null;
    });
    return true;
  }

  function promptUpdate(version) {
    const normalizedVersion = typeof version === "string" ? version.trim() : "";
    if (normalizedVersion && isVersionDismissed(normalizedVersion)) {
      return false;
    }
    updatePromptAt = Date.now();
    const alreadyOpen =
      ctx.updateWindow &&
      !ctx.updateWindow.isDestroyed() &&
      ctx.updateWindow.isVisible();
    if (alreadyOpen) {
      sendUpdateState();
      return true;
    }
    showClickableUpdateNotification(
      `新版本 ${normalizedVersion} 已下载，点击查看并重启安装。`.replace(
        /\s+/g,
        " ",
      ),
    );
    return true;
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
        if (
          ctx.quitting &&
          typeof ctx.releaseQuitHold === "function" &&
          (nextState?.status === "error" ||
            (nextState?.status === "available" && nextState?.manualInstall))
        ) {
          ctx.releaseQuitHold();
        }
        const manualNow = Boolean(nextState?.manualInstall);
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
        if (isManual && !isVersionDismissed(version)) {
          showClickableUpdateNotification(
            `发现新版本 ${version || ""}，点击下载最新版本手动安装。`,
          );
        }
      },
      onDownloaded: (version) => {
        const normalizedVersion =
          typeof version === "string" ? version.trim() : "";
        const prevDismissed = getDismissedReadyVersion();
        if (
          prevDismissed &&
          normalizedVersion &&
          prevDismissed !== normalizedVersion
        ) {
          dismissedReadyVersion = "";
          persistDismissedVersion("");
        }
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_downloaded",
          outcome: "succeeded",
          summary: `新版本 ${normalizedVersion} 已下载`,
        });
        promptUpdate(normalizedVersion);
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
      const version = ctx.updater?.state.version || "";
      if (
        ctx.updater?.state.status === "downloaded" &&
        !isVersionDismissed(version) &&
        Date.now() - updatePromptAt >= UPDATE_REMIND_MS
      ) {
        promptUpdate(version);
      }
    }, UPDATE_REMIND_TICK_MS);
    updateRemindTimer.unref?.();
    return ctx.updater;
  }

  function ensureUpdaterStarted() {
    return ctx.updater || startUpdater();
  }

  function dismissCurrentVersion({ snoozeMs = 0 } = {}) {
    const st = ctx.updater?.state;
    const version = typeof st?.version === "string" ? st.version.trim() : "";
    if (!version) return false;
    dismissedDownloadVersion = version;
    if (typeof snoozeMs === "number" && Number.isFinite(snoozeMs) && snoozeMs > 0) {
      snoozedUntil = Date.now() + snoozeMs;
      updatePromptAt = Date.now();
      return true;
    }
    snoozedUntil = 0;
    if (st.status === "downloaded" || (st.status === "available" && st.manualInstall)) {
      dismissedReadyVersion = version;
      persistDismissedVersion(version);
    }
    return true;
  }

  function clearDismissedVersion() {
    dismissedDownloadVersion = "";
    dismissedReadyVersion = "";
    snoozedUntil = 0;
    persistDismissedVersion("");
  }

  async function checkForUpdatesManual() {
    clearDismissedVersion();
    const activeUpdater = ensureUpdaterStarted();
    openUpdateWindow({ focus: true, allowIdle: true });
    if (activeUpdater && typeof activeUpdater.check === "function") {
      return activeUpdater.check();
    }
    return currentUpdatePayload();
  }

  function stopTimersForQuit() {
    clearChatUpdateProgressTimer();
    ctx.updater?.stop?.();
    if (updateRemindTimer) {
      clearInterval(updateRemindTimer);
      updateRemindTimer = null;
    }
  }

  async function installUpdateNow() {
    if (
      ctx.updater?.state.manualInstall &&
      (ctx.updater?.state.status === "available" ||
        ctx.updater?.state.status === "error")
    ) {
      const opened = openManualUpdateDownload();
      ctx.updateWindow?.close();
      return opened;
    }
    if (ctx.updater?.state.status !== "downloaded" || installInFlight) {
      return false;
    }
    installInFlight = true;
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
    const teardownTasks = [];
    if (ctx.localServerManager && typeof ctx.localServerManager.stop === "function") {
      teardownTasks.push(
        Promise.resolve()
          .then(() => ctx.localServerManager.stop())
          .catch(() => {}),
      );
    }
    if (
      ctx.sshTunnelManager &&
      typeof ctx.sshTunnelManager.disconnect === "function"
    ) {
      teardownTasks.push(
        Promise.resolve()
          .then(() => ctx.sshTunnelManager.disconnect())
          .catch(() => {}),
      );
    }
    if (teardownTasks.length > 0) {
      let teardownTimer = null;
      await Promise.race([
        Promise.allSettled(teardownTasks),
        new Promise((resolve) => {
          teardownTimer = setTimeout(resolve, INSTALL_CLEANUP_TIMEOUT_MS);
          teardownTimer.unref?.();
        }),
      ]).finally(() => {
        if (teardownTimer) clearTimeout(teardownTimer);
      });
    }
    ctx.windowManager?.persistActiveChatWindowBoundsNow?.();
    ctx.disposeResidentWinHelper?.();
    ctx.config?.flushSync?.();
    ctx.config?.flushAuditSync?.();
    const installTimer = setTimeout(() => {
      try {
        ctx.updater.install();
      } catch {
        installInFlight = false;
      }
    }, 50);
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
    dismissCurrentVersion,
    clearDismissedVersion,
    isVersionDismissed,
    checkForUpdatesManual,
    stopTimersForQuit,
  };
}

module.exports = { createUpdateController, createBeforeQuitHandler };

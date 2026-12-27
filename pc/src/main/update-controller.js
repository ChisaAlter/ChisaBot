"use strict";
/**
 * 在线更新生命周期、进度窗口与重启安装控制器。
 */
const path = require("node:path");

const CHAT_UPDATE_PROGRESS_THROTTLE_MS = 1000;
const UPDATE_REMIND_MS = 4 * 60 * 60 * 1000;
const UPDATE_REMIND_TICK_MS = 30 * 60 * 1000;
const DEFAULT_UPDATE_STOP_TIMEOUT_MS = 6000;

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

function extractHeaderEntries(inputHeaders) {
  if (!inputHeaders) return [];
  if (typeof inputHeaders.forEach === "function") {
    const out = [];
    inputHeaders.forEach((value, key) => {
      out.push([key, value]);
    });
    return out;
  }
  if (Array.isArray(inputHeaders)) return inputHeaders;
  if (typeof inputHeaders === "object") return Object.entries(inputHeaders);
  return [];
}

function toFetchHeaders(rawHeaders) {
  const out = new Headers();
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item != null) out.append(key, String(item));
      }
    } else if (value != null) {
      out.set(key, String(value));
    }
  }
  return out;
}

/**
 * Electron 的 `net.fetch` 在 `redirect: "manual"` 遇到 3xx 时会直接 reject；
 * 当主进程提供 `electron.net.request` 时，用原生 `net.request({ redirect: "manual" })`
 * 捕获每一次 3xx Location 交由 `updater.js` 做受信任域名与协议降级校验，同时保留 Chromium 系统代理能力。
 */
function electronManualNetFetch(netMod, sessionObj, input, init = {}) {
  return new Promise((resolve, reject) => {
    const method = String(init.method || "GET").toUpperCase();
    const req = netMod.request({
      url: String(input),
      method,
      redirect: "manual",
      ...(sessionObj ? { session: sessionObj } : {}),
    });
    for (const [key, value] of extractHeaderEntries(init.headers)) {
      if (value !== undefined && value !== null) {
        req.setHeader(key, String(value));
      }
    }

    let settled = false;
    const signal = init.signal;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      fn(arg);
    };
    const onAbort = () => {
      try {
        req.abort();
      } catch {}
      finish(reject, signal?.reason || new Error("更新请求已取消"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.("abort", onAbort, { once: true });
    }

    req.on("redirect", (statusCode, _method, redirectUrl, responseHeaders) => {
      const outHeaders = toFetchHeaders(responseHeaders);
      if (redirectUrl) outHeaders.set("location", String(redirectUrl));
      try {
        req.abort();
      } catch {}
      finish(
        resolve,
        new Response(null, {
          status:
            statusCode >= 300 && statusCode < 400 ? Number(statusCode) : 302,
          headers: outHeaders,
        }),
      );
    });

    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on("end", () => {
        const status = Number(res.statusCode) || 200;
        const outHeaders = toFetchHeaders(res.headers);
        const noBody =
          status === 204 ||
          status === 205 ||
          status === 304 ||
          method === "HEAD";
        finish(
          resolve,
          new Response(noBody ? null : Buffer.concat(chunks), {
            status,
            headers: outHeaders,
          }),
        );
      });
      res.on("error", (err) => finish(reject, err));
    });

    req.on("error", (err) => finish(reject, err));
    req.end();
  });
}

function createUpdateController(ctx, options = {}) {
  const {
    app,
    BrowserWindow,
    Notification,
    dialog,
    nativeTheme,
    screen,
    shell,
  } = ctx.electron;
  const { buildConfig, windowChrome } = ctx.deps;
  const rawStopTimeout =
    options?.stopTimeoutMs ??
    ctx?.updateStopTimeoutMs ??
    DEFAULT_UPDATE_STOP_TIMEOUT_MS;
  const stopTimeoutMs =
    typeof rawStopTimeout === "number" &&
    Number.isFinite(rawStopTimeout) &&
    rawStopTimeout > 0
      ? rawStopTimeout
      : DEFAULT_UPDATE_STOP_TIMEOUT_MS;
  const stopTimers = options?.timers || { setTimeout, clearTimeout };

  let dismissedDownloadVersion = "";
  let dismissedReadyVersion = null;
  let snoozedUntil = 0;
  let lastChatUpdateProgressAt = 0;
  let chatUpdateProgressTimer = null;
  let updatePromptAt = 0;
  let updateRemindTimer = null;
  let installInFlight = null;
  let rollbackInFlight = null;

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
      (...args) => {
        const summary = args.map(String).join(" ").slice(0, 300);
        ctx.logger?.[level]?.(...args);
        ctx.config?.appendAudit?.({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_log",
          outcome: level,
          summary,
        });
      };
    return {
      info: () => {},
      debug: () => {},
      warn: write("warn"),
      error: write("error"),
    };
  }

  function resolveTrustedUpdateHosts() {
    const configured = [];
    const buildHosts = ctx.BUILD?.trustedUpdateHosts;
    if (Array.isArray(buildHosts)) configured.push(...buildHosts);
    const localHosts = ctx.config?.peek?.()?.trustedUpdateHosts;
    if (Array.isArray(localHosts)) configured.push(...localHosts);
    return configured.filter(
      (item) => typeof item === "string" && item.trim().length > 0,
    );
  }

  function updateFetch(input, init = {}) {
    const netMod = ctx.electron?.net;
    if (
      init?.redirect === "manual" &&
      netMod &&
      typeof netMod.request === "function"
    ) {
      let ses = null;
      try {
        if (
          typeof ctx.electron?.session?.fromPartition === "function" &&
          typeof ctx.activePartition === "function"
        ) {
          ses = ctx.electron.session.fromPartition(ctx.activePartition());
        }
      } catch {}
      return electronManualNetFetch(netMod, ses, input, init);
    }
    const delegate =
      typeof ctx.netFetch === "function" ? ctx.netFetch : globalThis.fetch;
    return delegate(input, init);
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
    let rollback = null;
    try {
      const status =
        typeof ctx.updater.rollbackStatus === "function"
          ? ctx.updater.rollbackStatus()
          : null;
      if (status?.available) rollback = status;
    } catch {}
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
      ...(st.disabledReason ? { disabledReason: st.disabledReason } : {}),
      ...(st.disabledMessage ? { disabledMessage: st.disabledMessage } : {}),
      ...(st.macUpdateDisabled
        ? { macUpdateDisabled: st.macUpdateDisabled }
        : {}),
      deploymentMode: activeDeploymentMode(),
      error: st.error || "",
      downloadUrl: manualUpdateDownloadUrl(),
      ...(rollback ? { rollback } : {}),
    };
  }

  function clearChatUpdateProgressTimer() {
    if (chatUpdateProgressTimer) {
      clearTimeout(chatUpdateProgressTimer);
      chatUpdateProgressTimer = null;
    }
  }

  function visibleUpdateTargetWindows() {
    if (ctx.chatOffline) return [];
    const targets = [];
    for (const win of [ctx.windows.chat, ctx.windows.settings]) {
      if (!win || win.isDestroyed()) continue;
      if (typeof win.isVisible === "function" && !win.isVisible()) continue;
      if (
        typeof ctx.isServerUrl === "function" &&
        !ctx.isServerUrl(win.webContents?.getURL?.() || "")
      ) {
        continue;
      }
      targets.push(win);
    }
    return targets;
  }

  function emitChatUpdateProgressNow() {
    clearChatUpdateProgressTimer();
    const targets = visibleUpdateTargetWindows();
    if (targets.length === 0) return;
    const payload = currentUpdatePayload();
    if (!payload) return;
    lastChatUpdateProgressAt = Date.now();
    for (const win of targets) {
      win.webContents.send("pc:update-progress", payload);
    }
  }

  function sendChatUpdateProgress() {
    if (ctx.updater?.state?.status !== "downloading") {
      emitChatUpdateProgressNow();
      return;
    }
    if (visibleUpdateTargetWindows().length === 0) return;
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
    const userDataDir =
      typeof app?.getPath === "function" ? app.getPath("userData") : "";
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
      fetchImpl: updateFetch,
      trustedHosts: resolveTrustedUpdateHosts(),
      getAutoUpdate: () => ctx.config.peek().autoUpdate !== false,
      macInPlace: process.platform === "darwin",
      rollbackDir: userDataDir ? path.join(userDataDir, "update-rollback") : "",
      dataFormatMarkerPath: userDataDir
        ? path.join(userDataDir, "local-server", "pgdata", "data-format.json")
        : "",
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
          const disabledMessage = ctx.updater?.state?.disabledMessage || "";
          showClickableUpdateNotification(
            disabledMessage
              ? `发现新版本 ${version || ""}：${disabledMessage}`
              : `发现新版本 ${version || ""}，点击下载最新版本手动安装。`,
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
    if (
      typeof snoozeMs === "number" &&
      Number.isFinite(snoozeMs) &&
      snoozeMs > 0
    ) {
      snoozedUntil = Date.now() + snoozeMs;
      updatePromptAt = Date.now();
      return true;
    }
    snoozedUntil = 0;
    if (
      st.status === "downloaded" ||
      (st.status === "available" && st.manualInstall)
    ) {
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
    ctx.storageFlush?.stop?.();
    if (updateRemindTimer) {
      clearInterval(updateRemindTimer);
      updateRemindTimer = null;
    }
  }

  async function awaitServicesStopForUpdate(log) {
    const tasks = [];
    if (typeof ctx.localServerManager?.stop === "function") {
      tasks.push(
        Promise.resolve()
          .then(() => ctx.localServerManager.stop())
          .catch((error) => {
            const msg = error?.message
              ? String(error.message)
              : String(error || "未知错误");
            log.warn(`更新安装前停止内置本地服务异常，继续安装：${msg}`);
            ctx.diagnosticsLog?.record?.({
              category: "update",
              level: "warn",
              event: "update_stop_local_server_error",
              message: msg,
            });
          }),
      );
    }
    if (typeof ctx.sshTunnelManager?.disconnect === "function") {
      tasks.push(
        Promise.resolve()
          .then(() => ctx.sshTunnelManager.disconnect())
          .catch((error) => {
            const msg = error?.message
              ? String(error.message)
              : String(error || "未知错误");
            log.warn(`更新安装前断开 SSH 隧道异常，继续安装：${msg}`);
          }),
      );
    }
    if (tasks.length === 0) return { timedOut: false };

    let timer = null;
    let timedOut = false;
    const timeoutPromise = new Promise((resolve) => {
      timer = stopTimers.setTimeout(() => {
        timedOut = true;
        resolve("timeout");
      }, stopTimeoutMs);
      timer?.unref?.();
    });
    try {
      await Promise.race([Promise.all(tasks), timeoutPromise]);
    } finally {
      if (timer) stopTimers.clearTimeout(timer);
    }
    if (timedOut) {
      log.warn(
        `更新安装前等待内置本地服务退出超时（${stopTimeoutMs}ms），继续执行安装`,
      );
      ctx.diagnosticsLog?.record?.({
        category: "update",
        level: "warn",
        event: "update_stop_timeout",
        message: `Local server stop timed out after ${stopTimeoutMs}ms`,
      });
    }
    return { timedOut };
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
    if (ctx.updater?.state.status !== "downloaded") return false;
    if (installInFlight) return installInFlight;

    const log = updateLogger();
    const how = ctx.updater.state.fullInstall ? "重新安装" : "重启并安装";
    ctx.config?.appendAudit?.({
      at: new Date().toISOString(),
      actor: "本机",
      operation: "update_install",
      outcome: "succeeded",
      summary: `${how} ${ctx.updater.state.version || ""}`,
    });
    ctx.quitting = true;
    stopTimersForQuit();
    try {
      ctx.agent?.stop?.();
    } catch (error) {
      log.warn(
        `更新安装前停止设备代理异常：${error?.message ? error.message : error}`,
      );
    }
    ctx.windowManager?.persistActiveChatWindowBoundsNow?.();

    installInFlight = (async () => {
      try {
        await awaitServicesStopForUpdate(log);
        try {
          ctx.disposeResidentWinHelper?.();
        } catch {}
        ctx.config?.flushSync?.();
        ctx.config?.flushAuditSync?.();
        ctx.updater?.install?.();
        return true;
      } finally {
        installInFlight = null;
      }
    })();

    return installInFlight;
  }

  async function requestRollback() {
    if (rollbackInFlight) return rollbackInFlight;
    if (
      !ctx.updater ||
      typeof ctx.updater.rollbackStatus !== "function" ||
      typeof ctx.updater.rollback !== "function"
    ) {
      return {
        ok: false,
        code: "ERR_ROLLBACK_UNSUPPORTED",
        reason: "当前版本不支持安全回退。",
      };
    }
    const status = ctx.updater.rollbackStatus();
    if (!status?.available) {
      return {
        ok: false,
        code: status?.code || "ERR_ROLLBACK_MISSING",
        reason: status?.reason || "没有可用的回退载荷。",
      };
    }
    rollbackInFlight = (async () => {
      const currentVersion = ctx.pkg?.version || "";
      const targetVersion = status.version || "";
      const compatText = status.compatible
        ? status.currentFormat == null
          ? "数据兼容性：未发现本机数据库格式标记；回退只替换应用二进制，不会修改 userData、聊天记录、配置或数据库。"
          : `数据兼容性：当前数据格式 ${status.currentFormat}，旧版本最高可读取 ${status.targetReads}，兼容；回退只替换应用二进制，不会清空或降级覆盖 userData、聊天记录、配置或数据库。`
        : `数据兼容性：不兼容，已阻止回退。${status.reason || ""}`;
      if (!status.compatible) {
        ctx.config?.appendAudit?.({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_rollback",
          outcome: "blocked",
          summary:
            `回退到 ${targetVersion} 被阻止（${status.code || "ERR_DATA_FORMAT"}）：${status.reason || ""}`.slice(
              0,
              300,
            ),
        });
        if (typeof dialog?.showMessageBox === "function") {
          try {
            await dialog.showMessageBox({
              type: "warning",
              title: "无法回退",
              message: `无法回退到 ChisaBot ${targetVersion}`,
              detail: `${compatText}\n\n当前应用保持 ChisaBot ${currentVersion} 不变。`,
              buttons: ["知道了"],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            });
          } catch {}
        }
        return {
          ok: false,
          code: status.code || "ERR_DATA_FORMAT",
          reason: status.reason || compatText,
        };
      }
      if (typeof dialog?.showMessageBox !== "function") {
        return {
          ok: false,
          code: "ERR_ROLLBACK_CONFIRM",
          reason: "缺少确认对话框，未执行回退。",
        };
      }
      let confirmed = false;
      try {
        const answer = await dialog.showMessageBox({
          type: "question",
          title: "确认回退",
          message: `将回退到 ChisaBot ${targetVersion}（当前 ${currentVersion}）`,
          detail: `${compatText}\n\n只有点击「重启回退」才会替换应用并重启；取消或普通退出不会执行回退。`,
          buttons: ["重启回退", "取消"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        confirmed = Number(answer?.response) === 0;
      } catch {
        confirmed = false;
      }
      if (!confirmed) {
        ctx.config?.appendAudit?.({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_rollback",
          outcome: "cancelled",
          summary: `取消回退 ${targetVersion}`,
        });
        return {
          ok: false,
          cancelled: true,
          code: "ERR_ROLLBACK_CANCELLED",
          reason: "用户取消回退。",
        };
      }
      ctx.config?.appendAudit?.({
        at: new Date().toISOString(),
        actor: "本机",
        operation: "update_rollback",
        outcome: "confirmed",
        summary: `用户确认回退到 ${targetVersion}`,
      });
      const log = updateLogger();
      ctx.quitting = true;
      stopTimersForQuit();
      try {
        ctx.agent?.stop?.();
      } catch (error) {
        log.warn(
          `回退前停止设备代理异常：${error?.message ? error.message : error}`,
        );
      }
      ctx.windowManager?.persistActiveChatWindowBoundsNow?.();
      try {
        await awaitServicesStopForUpdate(log);
        try {
          ctx.disposeResidentWinHelper?.();
        } catch {}
        ctx.config?.flushSync?.();
        ctx.config?.flushAuditSync?.();
        const result = await ctx.updater.rollback({ confirmed: true });
        if (result?.ok) {
          ctx.config?.appendAudit?.({
            at: new Date().toISOString(),
            actor: "本机",
            operation: "update_rollback",
            outcome: "succeeded",
            summary: `已回退到 ${targetVersion}，仅替换应用二进制，userData/数据库未修改`,
          });
          ctx.config?.flushSync?.();
          ctx.config?.flushAuditSync?.();
          return result;
        }
        ctx.quitting = false;
        const reason = result?.reason || "回退失败";
        ctx.config?.appendAudit?.({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_rollback",
          outcome: "failed",
          summary:
            `回退到 ${targetVersion} 失败（${result?.code || "ERR"}）：${reason}`.slice(
              0,
              300,
            ),
        });
        try {
          await dialog.showMessageBox({
            type: "error",
            title: "回退失败",
            message: `未能回退到 ChisaBot ${targetVersion}`,
            detail: `${reason}\n\n当前 ChisaBot ${currentVersion} 保持完整，重新启动应用即可恢复。`,
            buttons: ["知道了"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
        } catch {}
        return result;
      } catch (error) {
        ctx.quitting = false;
        const reason = error?.message || String(error);
        ctx.config?.appendAudit?.({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "update_rollback",
          outcome: "failed",
          summary:
            `回退到 ${targetVersion} 异常（${error?.code || "ERR"}）：${reason}`.slice(
              0,
              300,
            ),
        });
        return {
          ok: false,
          code: error?.code || "ERR_ROLLBACK",
          reason,
        };
      }
    })();
    try {
      return await rollbackInFlight;
    } finally {
      rollbackInFlight = null;
    }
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
    requestRollback,
    dismissCurrentVersion,
    clearDismissedVersion,
    isVersionDismissed,
    checkForUpdatesManual,
    stopTimersForQuit,
  };
}

module.exports = {
  createUpdateController,
  createBeforeQuitHandler,
  DEFAULT_UPDATE_STOP_TIMEOUT_MS,
};

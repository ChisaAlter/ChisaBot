"use strict";
/**
 * 窗口管理、外观底色同步、离线恢复、深链投递、小窗模式与本机审批/确认弹窗队列。
 */
const path = require("node:path");
const { createSettingsWindow } = require("./settings-window");

const APPEARANCE_VALID_THEMES = new Set([
  "sky",
  "aurora",
  "porcelain",
  "deepseek",
  "claude",
  "cossui",
]);
const APPEARANCE_LEGACY_THEME_MAP = {
  sky: "sky",
  default: "sky",
  azure: "sky",
  ocean: "sky",
  aurora: "aurora",
  violet: "aurora",
  nocturne: "aurora",
  emerald: "aurora",
  porcelain: "porcelain",
  celadon: "porcelain",
  deepseek: "deepseek",
  mist: "deepseek",
  london: "deepseek",
  stardust: "deepseek",
  claude: "claude",
  amber: "claude",
  sunset: "claude",
  gold: "claude",
  sakura: "claude",
  ruby: "claude",
  cossui: "cossui",
  coss: "cossui",
  mono: "cossui",
};
const APPEARANCE_VALID_MATERIALS = new Set(["glass", "clear", "solid"]);
const APPEARANCE_VALID_CANVASES = new Set(["pure", "sky", "wallpaper"]);

/** 与 app/src/styles/tokens.css 6 套主题 × 浅/深色 --chrome-bg 同步，消除冷启动与切主题闪底。 */
const APPEARANCE_CHROME_BG = Object.freeze({
  sky: Object.freeze({ light: "#f5f5f7", dark: "#0b1120" }),
  aurora: Object.freeze({ light: "#edf7f5", dark: "#07161c" }),
  porcelain: Object.freeze({ light: "#f0f4fa", dark: "#091326" }),
  deepseek: Object.freeze({ light: "#f3f5f8", dark: "#141517" }),
  claude: Object.freeze({ light: "#f3efe6", dark: "#181714" }),
  cossui: Object.freeze({ light: "#f5f5f7", dark: "#0f0f12" }),
});

function resolveAppearanceTheme(raw) {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (APPEARANCE_VALID_THEMES.has(key)) return key;
  return APPEARANCE_LEGACY_THEME_MAP[key] || null;
}

const DEFAULT_OFFLINE_REASON = "网络断开或服务器暂时不可用，恢复后会自动重新载入。";
const OFFLINE_RETRY_BASE_MS = 15_000;
const OFFLINE_RETRY_MAX_MS = 120_000;

const CHROMIUM_LOAD_ERROR_MAP = Object.freeze({
  ERR_INTERNET_DISCONNECTED: "本机网络已断开，请检查网络连接。",
  ERR_NAME_NOT_RESOLVED: "找不到服务器地址，请检查域名或 DNS 设置。",
  ERR_CONNECTION_REFUSED: "服务器拒绝连接，请确认服务已启动或端口已开放。",
  ERR_CONNECTION_TIMED_OUT: "连接服务器超时，请检查网络或防火墙设置。",
  ERR_TIMED_OUT: "连接服务器超时，请检查网络或防火墙设置。",
  ERR_CONNECTION_RESET: "与服务器的连接被中断，请稍后重试。",
  ERR_CONNECTION_CLOSED: "服务器意外关闭了连接，请稍后重试。",
  ERR_CONNECTION_ABORTED: "连接被中止，请检查网络环境后重试。",
  ERR_CONNECTION_FAILED: "无法建立到服务器的连接，请检查网络或服务器状态。",
  ERR_ADDRESS_UNREACHABLE: "无法访问服务器地址，请检查网络或路由设置。",
  ERR_NETWORK_CHANGED: "网络环境发生变化，连接已中断。",
  ERR_NETWORK_ACCESS_DENIED: "网络访问被系统或防火墙拦截，请检查安全设置。",
  ERR_PROXY_CONNECTION_FAILED: "无法通过代理连接到服务器，请检查系统代理设置。",
  ERR_TUNNEL_CONNECTION_FAILED: "无法通过代理连接到服务器，请检查系统代理设置。",
  ERR_EMPTY_RESPONSE: "服务器未返回有效响应，请检查服务端是否正常运行。",
  ERR_TOO_MANY_REDIRECTS: "服务器重定向次数过多，请检查反向代理配置。",
  ERR_HTTP2_PROTOCOL_ERROR: "服务器通信协议异常，请稍后重试。",
  ERR_SSL_PROTOCOL_ERROR: "安全证书或 HTTPS 连接异常，请检查服务器证书或系统时间。",
  ERR_SSL_VERSION_OR_CIPHER_MISMATCH:
    "安全证书或 HTTPS 连接异常，请检查服务器证书或系统时间。",
  ERR_FAILED: "无法载入服务器页面，请检查网络或服务器状态。",
});

const CHROMIUM_LOAD_CODE_MAP = Object.freeze({
  "-2": CHROMIUM_LOAD_ERROR_MAP.ERR_FAILED,
  "-7": CHROMIUM_LOAD_ERROR_MAP.ERR_TIMED_OUT,
  "-21": CHROMIUM_LOAD_ERROR_MAP.ERR_NETWORK_CHANGED,
  "-100": CHROMIUM_LOAD_ERROR_MAP.ERR_CONNECTION_CLOSED,
  "-101": CHROMIUM_LOAD_ERROR_MAP.ERR_CONNECTION_RESET,
  "-102": CHROMIUM_LOAD_ERROR_MAP.ERR_CONNECTION_REFUSED,
  "-103": CHROMIUM_LOAD_ERROR_MAP.ERR_CONNECTION_ABORTED,
  "-104": CHROMIUM_LOAD_ERROR_MAP.ERR_CONNECTION_FAILED,
  "-105": CHROMIUM_LOAD_ERROR_MAP.ERR_NAME_NOT_RESOLVED,
  "-106": CHROMIUM_LOAD_ERROR_MAP.ERR_INTERNET_DISCONNECTED,
  "-107": CHROMIUM_LOAD_ERROR_MAP.ERR_SSL_PROTOCOL_ERROR,
  "-109": CHROMIUM_LOAD_ERROR_MAP.ERR_ADDRESS_UNREACHABLE,
  "-111": CHROMIUM_LOAD_ERROR_MAP.ERR_TUNNEL_CONNECTION_FAILED,
  "-113": CHROMIUM_LOAD_ERROR_MAP.ERR_SSL_VERSION_OR_CIPHER_MISMATCH,
  "-118": CHROMIUM_LOAD_ERROR_MAP.ERR_CONNECTION_TIMED_OUT,
  "-130": CHROMIUM_LOAD_ERROR_MAP.ERR_PROXY_CONNECTION_FAILED,
  "-138": CHROMIUM_LOAD_ERROR_MAP.ERR_NETWORK_ACCESS_DENIED,
  "-310": CHROMIUM_LOAD_ERROR_MAP.ERR_TOO_MANY_REDIRECTS,
  "-324": CHROMIUM_LOAD_ERROR_MAP.ERR_EMPTY_RESPONSE,
  "-337": CHROMIUM_LOAD_ERROR_MAP.ERR_HTTP2_PROTOCOL_ERROR,
});

const RENDER_PROCESS_GONE_MAP = Object.freeze({
  "clean-exit": "页面已关闭。",
  oom: "页面因内存不足已关闭，请点击重新连接。",
  crashed: "页面进程发生崩溃，请点击重新连接。",
  killed: "页面进程被系统终止，请点击重新连接。",
  "abnormal-exit": "页面进程异常退出，请点击重新连接。",
  "launch-failed": "页面进程启动失败，请点击重新连接。",
  "integrity-failure": "页面进程校验失败，请重新启动客户端。",
});

function formatChromiumLoadError(description, code) {
  const descKey = String(description || "")
    .trim()
    .toUpperCase();
  if (descKey) {
    if (CHROMIUM_LOAD_ERROR_MAP[descKey]) {
      return CHROMIUM_LOAD_ERROR_MAP[descKey];
    }
    if (descKey.startsWith("ERR_CERT_") || descKey.startsWith("ERR_SSL_")) {
      return CHROMIUM_LOAD_ERROR_MAP.ERR_SSL_PROTOCOL_ERROR;
    }
  }
  const numCode =
    typeof code === "number"
      ? code
      : typeof code === "string" && /^-\d+$/.test(code.trim())
        ? Number(code.trim())
        : Number.NaN;
  if (Number.isFinite(numCode)) {
    const mapped = CHROMIUM_LOAD_CODE_MAP[String(numCode)];
    if (mapped) return mapped;
    if (numCode <= -200 && numCode >= -299) {
      return CHROMIUM_LOAD_ERROR_MAP.ERR_SSL_PROTOCOL_ERROR;
    }
  }
  return "";
}

function formatRenderProcessGoneReason(reason) {
  const key = String(reason || "")
    .trim()
    .toLowerCase();
  if (key && RENDER_PROCESS_GONE_MAP[key]) {
    return RENDER_PROCESS_GONE_MAP[key];
  }
  return "页面进程意外退出，请点击重新连接。";
}

function formatOfflineReason(input) {
  if (input && typeof input === "object") {
    if (typeof input.renderGoneReason === "string") {
      return formatRenderProcessGoneReason(input.renderGoneReason);
    }
    const fromLoad = formatChromiumLoadError(input.description, input.code);
    if (fromLoad) return fromLoad;
    if (typeof input.reason === "string" && input.reason.trim()) {
      return formatOfflineReason(input.reason);
    }
    return DEFAULT_OFFLINE_REASON;
  }
  if (typeof input === "number") {
    return formatChromiumLoadError("", input) || DEFAULT_OFFLINE_REASON;
  }
  const raw = String(input || "").trim();
  if (!raw) return DEFAULT_OFFLINE_REASON;
  const fromLoad = formatChromiumLoadError(raw, raw);
  if (fromLoad) return fromLoad;
  const lower = raw.toLowerCase();
  if (RENDER_PROCESS_GONE_MAP[lower]) {
    return RENDER_PROCESS_GONE_MAP[lower];
  }
  if (/^(?:ERR_[A-Z0-9_]+|-\d+|unknown)$/i.test(raw)) {
    return DEFAULT_OFFLINE_REASON;
  }
  return raw;
}

function boundsOptionsOf(initial) {
  return {
    width: initial.width,
    height: initial.height,
    ...(Number.isFinite(initial.x) && Number.isFinite(initial.y)
      ? { x: initial.x, y: initial.y }
      : {}),
  };
}

function createWindowManager(ctx) {
  const {
    app,
    BrowserWindow,
    Menu,
    Notification,
    clipboard,
    nativeTheme,
    screen,
    session,
    shell,
    systemPreferences,
  } = ctx.electron;
  const {
    windowChrome,
    windowBounds,
    desktopPrefs,
    animateWindowBounds,
    createCompactController,
  } = ctx.deps;

  const preferences = createSettingsWindow(ctx, {
    focusMainWindow,
    sessionExpired,
    windowBackground,
  });
  let entering = null;
  let enteringEnv = null;
  let compactController = null;
  let chatRetryFailures = 0;
  let chatRetryNextAt = 0;
  let chatRetryDelayMs = OFFLINE_RETRY_BASE_MS;
  const lastSentWindowState = new WeakMap();
  const pendingShow = new WeakMap();
  const dialogWidth = new WeakMap();
  const streamingActiveByWindow = new WeakMap();
  let pendingQuickAskOpen = false;

  function setStreamingActive(active, targetWin = ctx.windows.chat) {
    if (typeof active !== "boolean") return false;
    const win = targetWin;
    if (!win || win.isDestroyed?.() || !win.webContents) {
      if (win) streamingActiveByWindow.delete(win);
      return false;
    }
    const prev = Boolean(streamingActiveByWindow.get(win));
    if (prev === active) return true;
    streamingActiveByWindow.set(win, active);
    try {
      win.webContents.setBackgroundThrottling?.(!active);
    } catch {}
    return true;
  }

  function windowBackground(appearanceOverride) {
    const appearance =
      appearanceOverride && typeof appearanceOverride === "object"
        ? appearanceOverride
        : ctx.config?.peek?.()?.appearance || {};
    const dark =
      typeof appearance.dark === "boolean"
        ? appearance.dark
        : nativeTheme.shouldUseDarkColors;
    const theme = resolveAppearanceTheme(appearance.theme) || "sky";
    const palette = APPEARANCE_CHROME_BG[theme] || APPEARANCE_CHROME_BG.sky;
    return dark ? palette.dark : palette.light;
  }

  function refreshWindowBackgrounds(appearanceOverride) {
    const bg = windowBackground(appearanceOverride);
    if (ctx.windows.settings && !ctx.windows.settings.isDestroyed()) {
      ctx.windows.settings.setBackgroundColor(bg);
    }
    if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
      ctx.windows.chat.setBackgroundColor(bg);
    }
    if (
      ctx.prewarmedChatWindow &&
      ctx.prewarmedChatWindow !== ctx.windows.chat &&
      !ctx.prewarmedChatWindow.isDestroyed()
    ) {
      ctx.prewarmedChatWindow.setBackgroundColor(bg);
    }
    if (ctx.FRAME !== "clip") {
      for (const win of [
        ctx.windows.login,
        ctx.windows.vpsWizard,
        ctx.confirmWindow,
        ctx.approvalWindow,
      ]) {
        if (win && !win.isDestroyed()) {
          win.setBackgroundColor(bg);
        }
      }
    }
    if (ctx.updateWindow && !ctx.updateWindow.isDestroyed()) {
      ctx.updateWindow.setBackgroundColor(
        ctx.updateController.updateWindowBackground(),
      );
    }
  }

  function resolveOfflineTargetName(active, serverUrl = "") {
    if (active?.kind === "local") {
      return active.name || "本机运行";
    }
    if (active?.kind === "cloud-ssh") {
      return active.name || active.ssh?.host || "SSH 隧道";
    }
    if (active?.name) return active.name;
    const cleanUrl = String(serverUrl || "").trim();
    if (cleanUrl) return cleanUrl.replace(/^https?:\/\//i, "");
    return "当前服务器";
  }

  function setOfflineInfo({
    targetName = "",
    serverUrl = "",
    reason = "",
    nextRetryAt,
    retryDelayMs,
    retrying,
    failureCount,
  } = {}) {
    const prev = ctx.lastOfflineInfo || {};
    const cleanReason = String(reason || "").trim().slice(0, 180);
    const cleanTarget = String(targetName || "").trim();
    const cleanUrl = String(serverUrl || "").trim();
    ctx.lastOfflineInfo = {
      targetName:
        cleanTarget ||
        (cleanUrl ? cleanUrl.replace(/^https?:\/\//i, "") : "") ||
        prev.targetName ||
        "当前服务器",
      serverUrl: cleanUrl,
      reason: cleanReason || "网络连接超时或服务器暂时不可用。",
      nextRetryAt:
        typeof nextRetryAt === "number"
          ? nextRetryAt
          : typeof prev.nextRetryAt === "number"
            ? prev.nextRetryAt
            : chatRetryNextAt,
      retryDelayMs:
        typeof retryDelayMs === "number"
          ? retryDelayMs
          : typeof prev.retryDelayMs === "number"
            ? prev.retryDelayMs
            : chatRetryDelayMs,
      retrying:
        typeof retrying === "boolean" ? retrying : Boolean(prev.retrying),
      failureCount:
        typeof failureCount === "number"
          ? failureCount
          : typeof prev.failureCount === "number"
            ? prev.failureCount
            : chatRetryFailures,
    };
  }

  function clearOfflineInfo() {
    ctx.lastOfflineInfo = null;
  }

  function stopChatRetryTimer({ resetBackoff = false } = {}) {
    if (ctx.chatRetryTimer) {
      clearTimeout(ctx.chatRetryTimer);
      ctx.chatRetryTimer = null;
    }
    chatRetryNextAt = 0;
    if (resetBackoff) {
      chatRetryFailures = 0;
      chatRetryDelayMs = OFFLINE_RETRY_BASE_MS;
    }
    if (ctx.lastOfflineInfo) {
      ctx.lastOfflineInfo = {
        ...ctx.lastOfflineInfo,
        nextRetryAt: 0,
        retryDelayMs: chatRetryDelayMs,
        failureCount: chatRetryFailures,
      };
    }
  }

  function computeRetryDelayMs(failures) {
    const step = Math.max(0, Math.min(6, Number(failures) || 0));
    return Math.min(OFFLINE_RETRY_MAX_MS, OFFLINE_RETRY_BASE_MS * 2 ** step);
  }

  function scheduleChatRetry(failures = chatRetryFailures) {
    stopChatRetryTimer();
    const win = ctx.windows.chat;
    if (!ctx.chatOffline || !win || win.isDestroyed()) return 0;
    chatRetryFailures = Math.max(0, Number(failures) || 0);
    chatRetryDelayMs = computeRetryDelayMs(chatRetryFailures);
    chatRetryNextAt = Date.now() + chatRetryDelayMs;
    if (ctx.lastOfflineInfo) {
      ctx.lastOfflineInfo = {
        ...ctx.lastOfflineInfo,
        nextRetryAt: chatRetryNextAt,
        retryDelayMs: chatRetryDelayMs,
        retrying: false,
        failureCount: chatRetryFailures,
      };
    }
    ctx.chatRetryTimer = setTimeout(() => {
      ctx.chatRetryTimer = null;
      chatRetryNextAt = 0;
      void retryChat({ manual: false }).catch(() => {});
    }, chatRetryDelayMs);
    ctx.chatRetryTimer.unref?.();
    return chatRetryDelayMs;
  }

  function broadcast(kind = "state") {
    for (const win of [
      ctx.windows.login,
      ctx.windows.vpsWizard,
      ctx.windows.chat,
      ctx.windows.settings,
      ctx.windows.quickAsk,
      ctx.approvalWindow,
      ctx.confirmWindow,
      ctx.updateWindow,
    ]) {
      if (!win || win.isDestroyed()) continue;
      if (
        win === ctx.windows.quickAsk &&
        typeof win.isVisible === "function" &&
        !win.isVisible()
      ) {
        continue;
      }
      win.webContents.send("state:changed", kind);
    }
  }

  function focusMainWindow(win) {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    if (typeof win.moveTop === "function") win.moveTop();
    win.focus();
  }

  function persistActiveChatWindowBoundsNow() {
    ctx.activeChatBoundsTracker?.flushNow();
  }

  function disposePrewarmedChatWindow() {
    if (ctx.prewarmedChatWindow && !ctx.prewarmedChatWindow.isDestroyed()) {
      try {
        ctx.prewarmedChatWindow.destroy();
      } catch {}
    }
    ctx.prewarmedChatWindow = null;
  }

  function cancelChatRetry() {
    ctx.chatRetry?.controller.abort();
    ctx.chatRetry = null;
  }

  function rememberWebPath(url) {
    const parsed = new URL(url);
    ctx.lastWebPath = parsed.pathname + parsed.search + parsed.hash;
  }

  function loginUrl(url) {
    try {
      return (
        ctx.isServerUrl(url) && /^\/(?:login|sign)\/?$/.test(new URL(url).pathname)
      );
    } catch {
      return false;
    }
  }

  function sendWindowState(win, { compact, maximized, transitioning = false }) {
    if (!win || win.isDestroyed()) return;
    const nextCompact = Boolean(compact);
    const nextMaximized = Boolean(maximized);
    const prev = lastSentWindowState.get(win);
    if (
      prev &&
      prev.compact === nextCompact &&
      prev.maximized === nextMaximized &&
      !transitioning
    ) {
      return;
    }
    lastSentWindowState.set(win, {
      compact: nextCompact,
      maximized: nextMaximized,
    });
    win.webContents.send("window:state", {
      compact: nextCompact,
      maximized: nextMaximized,
      transitioning: Boolean(transitioning),
    });
  }

  function compactWindows() {
    if (!compactController) {
      compactController = createCompactController({
        screen,
        onChange: (win, compact, meta) => {
          if (win.isDestroyed()) return;
          sendWindowState(win, {
            compact,
            maximized:
              typeof meta?.maximized === "boolean"
                ? meta.maximized
                : win.isMaximized() || win.isFullScreen(),
            transitioning: meta?.transitioning === true,
          });
        },
        animate: (win, target, done, meta) => {
          let reducedMotion = false;
          try {
            reducedMotion = Boolean(
              systemPreferences.getAnimationSettings?.().prefersReducedMotion,
            );
          } catch {}
          return animateWindowBounds(win, target, {
            phase: meta?.phase,
            reducedMotion,
            onDone: done,
          });
        },
      });
    }
    return compactController;
  }

  function localWindow(name, file, { query, ...options } = {}) {
    if (ctx.windows[name] && !ctx.windows[name].isDestroyed()) {
      ctx.windows[name].show();
      ctx.windows[name].focus();
      return ctx.windows[name];
    }
    const win = new BrowserWindow({
      width: 920,
      height: 720,
      minWidth: 380,
      minHeight: 520,
      show: false,
      title: "ChisaBot",
      icon: ctx.WINDOW_ICON,
      autoHideMenuBar: true,
      backgroundColor: windowBackground(),
      webPreferences: {
        preload: path.join(ctx.ROOT_DIR, "preload.js"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
      ...options,
    });
    win.setMenu(null);
    win.loadFile(path.join(ctx.UI, file), {
      query: { ...windowChrome.frameQuery(ctx.FRAME), ...(query || {}) },
    });
    let localShown = false;
    const revealLocalWindow = () => {
      if (localShown || win.isDestroyed()) return;
      localShown = true;
      clearTimeout(showFallbackTimer);
      win.show();
    };
    const showFallbackTimer = setTimeout(revealLocalWindow, 1500);
    showFallbackTimer.unref?.();
    win.once("ready-to-show", revealLocalWindow);
    win.on("unresponsive", () => {
      ctx.diagnosticsLog.record({
        category: "system",
        level: "warn",
        event: "local_window_unresponsive",
        message: `本机窗口 ${name} 无响应`,
      });
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (details?.reason !== "clean-exit") {
        ctx.diagnosticsLog.record({
          category: "system",
          level: "error",
          event: "local_render_process_gone",
          message: `本机窗口 ${name} 渲染进程异常退出（${details?.reason || "unknown"}）`,
          detail: { reason: details?.reason, exitCode: details?.exitCode },
        });
      }
    });
    win.on("closed", () => {
      clearTimeout(showFallbackTimer);
      ctx.windows[name] = null;
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: "deny" };
    });
    ctx.windows[name] = win;
    return win;
  }

  function openLogin(noticeOrOpts = "") {
    const opts =
      typeof noticeOrOpts === "string"
        ? { notice: noticeOrOpts, mode: "", error: "" }
        : noticeOrOpts && typeof noticeOrOpts === "object"
          ? noticeOrOpts
          : { notice: "", mode: "", error: "" };
    const notice = typeof opts.notice === "string" ? opts.notice : "";
    const mode = typeof opts.mode === "string" ? opts.mode : "";
    const error = typeof opts.error === "string" ? opts.error.slice(0, 180) : "";
    const serverUrl =
      typeof opts.serverUrl === "string" ? opts.serverUrl.trim().slice(0, 260) : "";
    const query = {};
    if (notice) query.notice = notice;
    if (mode) query.mode = mode;
    if (error) query.error = error;
    if (serverUrl) query.serverUrl = serverUrl;
    const existing = ctx.windows.login && !ctx.windows.login.isDestroyed();
    const win = localWindow("login", "login.html", {
      ...windowChrome.loginWindowOptions(ctx.FRAME, {
        background: windowBackground(),
        workAreaHeight: screen.getPrimaryDisplay().workArea.height,
      }),
      query: Object.keys(query).length > 0 ? query : undefined,
    });
    if (existing) {
      if (serverUrl) {
        win.webContents.send("state:changed", `server:${serverUrl}`);
      }
      if (notice) win.webContents.send("state:changed", `notice:${notice}`);
      else if (mode) win.webContents.send("state:changed", `mode:${mode}`);
    }
    return win;
  }

  function sessionExpired() {
    persistActiveChatWindowBoundsNow();
    preferences.destroySettingsWindow();
    if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
      setStreamingActive(false, ctx.windows.chat);
      ctx.windows.chat.destroy();
    }
    ctx.windows.chat = null;
    openLogin("expired");
  }

  function openVpsWizard(opts = {}) {
    const workAreaHeight = screen.getPrimaryDisplay().workArea.height;
    const height = Math.max(540, Math.min(760, Math.floor(workAreaHeight - 24)));
    const query = opts?.fromLocal ? { fromLocal: "1" } : undefined;
    const existing =
      ctx.windows.vpsWizard && !ctx.windows.vpsWizard.isDestroyed();
    const win = localWindow("vpsWizard", "vps-wizard.html", {
      ...windowChrome.chromeOptions(ctx.FRAME, {
        background: windowBackground(),
      }),
      width: 600,
      height,
      minimizable: true,
      title: "部署 ChisaBot 到云端 VPS",
      query,
    });
    if (existing) {
      win.webContents.send("state:changed", "wizard:focus");
    } else {
      let allowClose = false;
      let confirmingClose = false;
      const cancelActiveDeploy = () => {
        const active = ctx.activeVpsDeploy;
        if (!active) return;
        ctx.activeVpsDeploy = null;
        try {
          active.cancel?.();
        } catch {}
      };
      win.on("close", (event) => {
        if (allowClose || !ctx.activeVpsDeploy) return;
        event.preventDefault();
        if (confirmingClose) return;
        confirmingClose = true;
        const askAbort =
          typeof ctx.electron?.dialog?.showMessageBox === "function"
            ? ctx.electron.dialog
                .showMessageBox(win, {
                  type: "warning",
                  buttons: ["继续等待", "中止部署并关闭"],
                  defaultId: 0,
                  cancelId: 0,
                  noLink: true,
                  title: "部署仍在进行中",
                  message: "VPS 自动部署尚未完成，确定要关闭窗口吗？",
                  detail:
                    "关闭窗口将立即中止当前的 SSH 部署任务，且不会保存未完成的环境配置。",
                })
                .then((res) => res?.response === 1)
            : confirmLocal({
                title: "部署仍在进行中，确定要关闭吗？",
                description:
                  "关闭窗口将立即中止当前的 SSH 部署任务，且不会保存未完成的环境配置。",
                confirmLabel: "中止部署并关闭",
              });
        void Promise.resolve(askAbort)
          .then((shouldAbort) => {
            confirmingClose = false;
            if (!shouldAbort || win.isDestroyed()) return;
            cancelActiveDeploy();
            allowClose = true;
            win.close();
          })
          .catch(() => {
            confirmingClose = false;
          });
      });
      win.on("closed", () => {
        cancelActiveDeploy();
      });
    }
    return win;
  }

  function openOfflineLauncher({
    targetName = "",
    serverUrl = "",
    reason = "",
  } = {}) {
    const active = ctx.config?.getActiveProfile?.();
    const origin =
      serverUrl || ctx.serverOrigin() || ctx.config?.peek?.()?.serverUrl || "";
    const resolvedName =
      targetName ||
      active?.name ||
      (origin ? origin.replace(/^https?:\/\//i, "") : "") ||
      "当前服务器";
    setOfflineInfo({ targetName: resolvedName, serverUrl: origin, reason });
    return openLogin({
      mode: "choose",
      notice: "offline",
      error: ctx.lastOfflineInfo.reason,
    });
  }

  function showOffline(win, reason) {
    if (win.isDestroyed()) return;
    setStreamingActive(false, win);
    cancelChatRetry();
    stopChatRetryTimer({ resetBackoff: true });
    ctx.chatOffline = true;
    const plainReason = formatOfflineReason(reason);
    const active = ctx.config?.getActiveProfile?.();
    const origin =
      ctx.serverOrigin() || ctx.config?.peek?.()?.serverUrl || "";
    setOfflineInfo({
      targetName: resolveOfflineTargetName(active, origin),
      serverUrl: origin,
      reason: plainReason,
      retrying: false,
      failureCount: 0,
    });
    win.loadFile(path.join(ctx.UI, "offline.html"), {
      query: { error: plainReason.slice(0, 120) },
    });
    scheduleChatRetry(0);
    broadcast("offline");
  }

  function recoverOfflineChatWindow(origin, pathname) {
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed() || !ctx.chatOffline) return false;
    const resolvedOrigin = String(origin || ctx.serverOrigin() || "").trim();
    if (!resolvedOrigin) return false;
    ctx.chatOffline = false;
    stopChatRetryTimer({ resetBackoff: true });
    cancelChatRetry();
    clearOfflineInfo();
    const targetPath = pathname || ctx.lastWebPath || "/";
    if (win.__chisabotOrigin && win.__chisabotOrigin !== resolvedOrigin) {
      openChat(targetPath);
      return true;
    }
    void win.loadURL(`${resolvedOrigin}${targetPath}`);
    return true;
  }

  function retryChat({ manual = false } = {}) {
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed() || !ctx.chatOffline) {
      return Promise.resolve(true);
    }
    if (ctx.chatRetry) return ctx.chatRetry.promise;
    const envSnap = snapshotEnvironment();
    const request = {
      envSnap,
      controller: new AbortController(),
      promise: null,
    };
    ctx.chatRetry = request;
    stopChatRetryTimer();
    if (ctx.lastOfflineInfo) {
      ctx.lastOfflineInfo = {
        ...ctx.lastOfflineInfo,
        retrying: true,
        nextRetryAt: 0,
      };
      broadcast("offline");
    }
    request.promise = (async () => {
      const probeSignal = AbortSignal.any([
        request.controller.signal,
        AbortSignal.timeout(8000),
      ]);
      let recoveredOrigin = "";
      if (typeof ctx.profileOrchestrator?.recoverActiveProfile === "function") {
        const result = await ctx.profileOrchestrator.recoverActiveProfile({
          source: manual ? "manual" : "auto",
          signal: probeSignal,
          mode: "reachability",
        });
        if (!result || result.stale || !result.ok) {
          return false;
        }
        recoveredOrigin = result.origin || ctx.serverOrigin();
      } else {
        const origin = ctx.serverOrigin();
        const probe = await ctx
          .probeOrigin({ origin, mode: "reachability", signal: probeSignal })
          .catch(() => ({ reachable: false }));
        if (!probe.reachable) throw new Error("仍然连不上服务器。");
        await ctx.localWeb
          ?.probeVersion?.({
            origin,
            fetchImpl: ctx.netFetch,
            cookieHeader: await ctx.cookieHeaderFor(origin).catch(() => ""),
            timeoutMs: 2500,
          })
          .catch(() => null);
        recoveredOrigin = origin;
      }
      if (
        ctx.chatRetry !== request ||
        win.isDestroyed() ||
        ctx.windows.chat !== win ||
        !isEnvironmentStillCurrent(envSnap)
      ) {
        return false;
      }
      if (!recoveredOrigin) {
        throw new Error("仍然连不上服务器。");
      }
      ctx.chatOffline = false;
      stopChatRetryTimer({ resetBackoff: true });
      clearOfflineInfo();
      const targetPath = ctx.lastWebPath || "/";
      if (win.__chisabotOrigin && win.__chisabotOrigin !== recoveredOrigin) {
        openChat(targetPath);
      } else {
        await win.loadURL(`${recoveredOrigin}${targetPath}`);
      }
      return true;
    })()
      .catch((error) => {
        if (
          ctx.chatRetry === request &&
          !win.isDestroyed() &&
          ctx.windows.chat === win &&
          ctx.chatOffline &&
          isEnvironmentStillCurrent(envSnap)
        ) {
          const active = ctx.config?.getActiveProfile?.();
          const origin =
            ctx.serverOrigin() || ctx.config?.peek?.()?.serverUrl || "";
          const reason =
            error?.message && String(error.message).trim()
              ? String(error.message).trim()
              : "仍然连不上服务器。";
          setOfflineInfo({
            targetName: resolveOfflineTargetName(active, origin),
            serverUrl: origin,
            reason,
            retrying: false,
            failureCount: chatRetryFailures + 1,
          });
          scheduleChatRetry(chatRetryFailures + 1);
          broadcast("offline");
        }
        throw error;
      })
      .finally(() => {
        if (ctx.chatRetry === request) ctx.chatRetry = null;
      });
    return request.promise;
  }

  async function retryFromLauncher() {
    const active = ctx.config?.getActiveProfile?.();
    if (typeof ctx.profileOrchestrator?.recoverActiveProfile === "function") {
      try {
        const result = await ctx.profileOrchestrator.recoverActiveProfile({
          source: "launcher",
          mode:
            active?.kind === "local" || active?.kind === "cloud-ssh"
              ? "reachability"
              : "session",
        });
        if (result?.expired) {
          clearOfflineInfo();
          openLogin("expired");
          return { ok: false, expired: true };
        }
        if (!result?.ok) {
          throw new Error(result?.reason || "仍然连不上服务器。");
        }
        clearOfflineInfo();
        stopChatRetryTimer({ resetBackoff: true });
        if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
          ctx.windows.login.close();
        }
        openChat();
        return { ok: true };
      } catch (error) {
        const rawMsg = error?.message ? String(error.message).trim() : "";
        const reason =
          active?.kind === "cloud-ssh"
            ? rawMsg
              ? rawMsg.startsWith("SSH")
                ? rawMsg
                : `SSH 隧道连接失败：${rawMsg}`
              : "SSH 隧道连接失败，请检查网络或配置。"
            : rawMsg || "仍然连不上服务器。";
        const origin =
          ctx.serverOrigin() || ctx.config?.peek?.()?.serverUrl || "";
        setOfflineInfo({
          targetName: resolveOfflineTargetName(active, origin),
          serverUrl: origin,
          reason,
        });
        broadcast();
        throw new Error(reason);
      }
    }
    if (active?.kind === "local") {
      await ctx.profileOrchestrator.startLocalMode({ openWindow: true });
      return { ok: true };
    }
    if (active?.kind === "cloud-ssh") {
      try {
        await ctx.profileOrchestrator.activateSshProfile(active);
        clearOfflineInfo();
        if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
          ctx.windows.login.close();
        }
        openChat();
        return { ok: true };
      } catch (error) {
        const reason = error?.message
          ? `SSH 隧道连接失败：${error.message}`
          : "SSH 隧道连接失败，请检查网络或配置。";
        setOfflineInfo({
          targetName: active.name || active.ssh?.host || "SSH 隧道",
          reason,
        });
        broadcast();
        throw new Error(reason);
      }
    }
    const detail = await ctx.probeSessionDetail();
    if (detail.status === "ok") {
      clearOfflineInfo();
      if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
        ctx.windows.login.close();
      }
      openChat();
      return { ok: true };
    }
    if (detail.status === "login") {
      clearOfflineInfo();
      openLogin("expired");
      return { ok: false, expired: true };
    }
    setOfflineInfo({
      targetName:
        active?.name || ctx.serverOrigin() || ctx.config?.peek?.()?.serverUrl,
      serverUrl: ctx.serverOrigin() || ctx.config?.peek?.()?.serverUrl || "",
      reason: detail.reason,
    });
    broadcast();
    throw new Error(detail.reason || "仍然连不上服务器。");
  }

  function flushPendingDeepLink() {
    if (!ctx.pendingDeepLink) return;
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed() || ctx.chatOffline || !ctx.chatDomReady) {
      return;
    }
    if (!ctx.isServerUrl(win.webContents.getURL())) return;
    const target = ctx.pendingDeepLink;
    ctx.pendingDeepLink = null;
    win.webContents.send("pc:deep-link", {
      kind: target.kind,
      ...(target.agentId ? { agentId: target.agentId } : {}),
      ...(target.channelId ? { channelId: target.channelId } : {}),
      pathname: target.pathname,
    });
    focusMainWindow(win);
  }

  function handleDeepLinkUrl(rawUrl) {
    const target = ctx.parseDeepLinkUrl(rawUrl);
    if (!target) return false;
    ctx.pendingDeepLink = target;
    if (!app.isReady() || !ctx.config) return true;
    if (!ctx.hasConfiguredEnvironment()) {
      openLogin();
      return true;
    }
    if (
      ctx.windows.chat &&
      !ctx.windows.chat.isDestroyed() &&
      !ctx.chatOffline &&
      ctx.chatDomReady
    ) {
      flushPendingDeepLink();
      return true;
    }
    void openApp(target.pathname);
    return true;
  }

  function chatWindowTitle() {
    const activeProfile = ctx.config?.getActiveProfile?.();
    if (activeProfile?.kind === "local") {
      return "ChisaBot · 本地模式";
    }
    if (activeProfile?.kind === "cloud-ssh") {
      const host = String(
        activeProfile.ssh?.host || activeProfile.name || "",
      ).trim();
      return host ? `ChisaBot · ${host}（SSH）` : "ChisaBot · SSH 隧道";
    }
    const rawOrigin =
      ctx.serverOrigin() ||
      activeProfile?.serverUrl ||
      ctx.config?.peek?.()?.serverUrl ||
      "";
    if (rawOrigin) {
      try {
        const host = new URL(rawOrigin).host;
        if (host) return `ChisaBot · ${host}`;
      } catch {}
    }
    const name = String(activeProfile?.name || "").trim();
    return name ? `ChisaBot · ${name}` : "ChisaBot";
  }

  function snapshotEnvironment() {
    const active = ctx.config?.getActiveProfile?.();
    return {
      epoch: ctx.profileSwitchEpoch || 0,
      activeProfileId: ctx.config?.peek?.()?.activeProfileId || "",
      activeKind: active?.kind || "",
    };
  }

  function isEnvironmentStillCurrent(snap) {
    if (!snap) return true;
    const active = ctx.config?.getActiveProfile?.();
    return (
      (ctx.profileSwitchEpoch || 0) === snap.epoch &&
      (ctx.config?.peek?.()?.activeProfileId || "") === snap.activeProfileId &&
      (active?.kind || "") === snap.activeKind
    );
  }

  function openChat(pathname, options) {
    const disposeUnusedPrewarm = () => {
      if (
        options?.prewarmedWin &&
        !options.prewarmedWin.isDestroyed() &&
        options.prewarmedWin !== ctx.windows.chat
      ) {
        try {
          options.prewarmedWin.destroy();
        } catch {}
      }
    };
    const cfgSnapshot = ctx.config.peek ? ctx.config.peek() : ctx.config.get();
    const serverUrl = ctx.serverOrigin() || cfgSnapshot.serverUrl || "";
    if (!serverUrl) {
      disposeUnusedPrewarm();
      return openLogin();
    }
    let expectedOrigin = "";
    try {
      expectedOrigin = new URL(serverUrl).origin;
    } catch {
      disposeUnusedPrewarm();
      return openLogin();
    }
    const partition = ctx.activePartition();
    const expectedSession =
      typeof session?.fromPartition === "function"
        ? session.fromPartition(partition)
        : null;
    const requestedPath = pathname || ctx.pendingDeepLink?.pathname || null;
    const settingsRequested = requestedPath && preferences.isSettingsUrl(`${expectedOrigin}${requestedPath}`);
    const effectivePath = settingsRequested ? null : requestedPath;
    // 从托盘冷启动时，先让主窗口建立会话，再在同一会话中打开设置。
    const openSettingsAfterLoad = (chat) => {
      if (!settingsRequested) return;
      chat.webContents.once("did-finish-load", () => {
        if (ctx.windows.chat === chat && ctx.serverOrigin() === expectedOrigin) {
          preferences.openSettings(requestedPath);
        }
      });
    };
    const matchesActiveSession = (win) => {
      if (!win || win.isDestroyed()) return false;
      if (
        expectedSession &&
        win.webContents?.session &&
        win.webContents.session !== expectedSession
      ) {
        return false;
      }
      return true;
    };
    const matchesActiveOrigin = (win) => {
      if (!win || win.isDestroyed()) return false;
      if (win.__chisabotOrigin && win.__chisabotOrigin !== expectedOrigin) {
        return false;
      }
      if (ctx.chatOffline) return true;
      const rawUrl =
        typeof win.webContents?.getURL === "function"
          ? win.webContents.getURL()
          : "";
      if (!rawUrl) return false;
      try {
        return new URL(rawUrl).origin === expectedOrigin;
      } catch {
        return false;
      }
    };
    if (
      !options?.prewarmOnly &&
      ctx.windows.chat &&
      !ctx.windows.chat.isDestroyed()
    ) {
      if (
        matchesActiveSession(ctx.windows.chat) &&
        matchesActiveOrigin(ctx.windows.chat)
      ) {
        disposeUnusedPrewarm();
        ctx.windows.chat.setTitle?.(chatWindowTitle());
        if (settingsRequested && preferences.openSettings(requestedPath)) {
          return ctx.windows.chat;
        }
        openSettingsAfterLoad(ctx.windows.chat);
        if (ctx.chatOffline) {
          ctx.chatOffline = false;
          stopChatRetryTimer({ resetBackoff: true });
          cancelChatRetry();
          clearOfflineInfo();
          ctx.windows.chat.loadURL(
            `${expectedOrigin}${effectivePath || ctx.lastWebPath || "/"}`,
          );
        } else {
          const target = effectivePath
            ? `${expectedOrigin}${effectivePath}`
            : null;
          if (target) ctx.windows.chat.loadURL(target);
        }
        focusMainWindow(ctx.windows.chat);
        return ctx.windows.chat;
      }
      persistActiveChatWindowBoundsNow();
      preferences.destroySettingsWindow();
      try {
        setStreamingActive(false, ctx.windows.chat);
        ctx.windows.chat.destroy();
      } catch {}
      ctx.windows.chat = null;
    }
    ctx.ensureSessionConfigured(partition);
    const initialChatBounds = windowBounds.resolveInitialChatBounds(
      ctx.config.get().chatWindowBounds,
      typeof screen?.getAllDisplays === "function"
        ? screen.getAllDisplays()
        : [],
    );
    let reusablePrewarm =
      options?.prewarmedWin && !options.prewarmedWin.isDestroyed()
        ? options.prewarmedWin
        : null;
    if (
      reusablePrewarm &&
      (!matchesActiveSession(reusablePrewarm) ||
        !expectedOrigin ||
        reusablePrewarm.__chisabotOrigin !== expectedOrigin)
    ) {
      try {
        reusablePrewarm.destroy();
      } catch {}
      reusablePrewarm = null;
    }
    const nativeTitle = chatWindowTitle();
    const win =
      reusablePrewarm ||
      new BrowserWindow({
        ...boundsOptionsOf(initialChatBounds),
        minWidth: initialChatBounds.minWidth,
        minHeight: initialChatBounds.minHeight,
        show: false,
        title: nativeTitle,
        icon: ctx.WINDOW_ICON,
        autoHideMenuBar: true,
        ...(windowChrome.appWindowOptions?.(process.platform, {
          background: windowBackground(),
        }) ?? {}),
        backgroundColor: windowBackground(),
        ...(process.platform === "darwin"
          ? { trafficLightPosition: { x: 19, y: 19 } }
          : {}),
        webPreferences: {
          partition,
          preload: path.join(ctx.ROOT_DIR, "web-preload.js"),
          additionalArguments: [`--chisabot-origin=${expectedOrigin}`],
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          spellcheck: cfgSnapshot.spellcheck !== false,
          v8CacheOptions: "bypassHeatCheck",
        },
      });
    win.__chisabotOrigin = expectedOrigin;
    let boundsTracker = null;
    try {
      win.setMenu(null);
      win.setTitle?.(nativeTitle);
      if (
        reusablePrewarm &&
        typeof win.setBackgroundColor === "function"
      ) {
        win.setBackgroundColor(windowBackground());
      }
      if (options?.prewarmOnly) {
        const clearPrewarmRef = () => {
          if (ctx.prewarmedChatWindow === win) ctx.prewarmedChatWindow = null;
        };
        win.once("closed", clearPrewarmRef);
        win.webContents.once("render-process-gone", () => {
          clearPrewarmRef();
          if (!win.isDestroyed() && win !== ctx.windows.chat) {
            try {
              win.destroy();
            } catch {}
          }
        });
        return win;
      }
      boundsTracker = windowBounds.attachChatWindowBoundsTracker(win, {
        config: ctx.config,
        screen,
        isSuppressed: (w) =>
          Boolean(
            compactWindows().isCompact?.(w) ||
              compactWindows().isTransitioning?.(w),
          ),
      });
      ctx.activeChatBoundsTracker = boundsTracker;
      if (
        options?.prewarmedWin &&
        !compactWindows().isCompact?.(win) &&
        typeof win.setBounds === "function"
      ) {
        win.setMinimumSize?.(
          initialChatBounds.minWidth,
          initialChatBounds.minHeight,
        );
        win.setBounds(boundsOptionsOf(initialChatBounds));
      }
      openSettingsAfterLoad(win);
      const target = effectivePath
        ? `${ctx.serverOrigin()}${effectivePath}`
        : null;
      ctx.chatDomReady = false;
      win.webContents.on("context-menu", (_event, params) => {
        const template = desktopPrefs.buildContextMenuTemplate(params, {
          openExternal: (url) => shell.openExternal(url),
          writeClipboard: (text) => clipboard.writeText(text),
          replaceMisspelling: (word) => win.webContents.replaceMisspelling(word),
        });
        if (template.length > 0) {
          Menu.buildFromTemplate(template).popup({ window: win });
        }
      });
      let chatShown = false;
      let chatShowTimer = null;
      const revealChatWindow = () => {
        if (chatShown || win.isDestroyed()) return;
        chatShown = true;
        if (chatShowTimer) {
          clearTimeout(chatShowTimer);
          chatShowTimer = null;
        }
        if (
          initialChatBounds.maximized &&
          !compactWindows().isCompact?.(win) &&
          !win.isMaximized?.()
        ) {
          win.maximize?.();
        }
        win.show();
        boundsTracker?.markRevealed();
      };
      chatShowTimer = setTimeout(revealChatWindow, 1500);
      chatShowTimer.unref?.();
      win.once("ready-to-show", revealChatWindow);
      ctx.chatOffline = Boolean(options?.offline);
      if (ctx.chatOffline) {
        if (effectivePath) ctx.lastWebPath = effectivePath;
        showOffline(win, "连不上服务器");
      } else {
        stopChatRetryTimer({ resetBackoff: true });
        win.loadURL(target || serverUrl);
      }
      const relativeUrlOf = (rawUrl) => {
        const parsed = new URL(rawUrl);
        return parsed.pathname + parsed.search + parsed.hash;
      };
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (
          preferences.isSettingsUrl(url) &&
          preferences.openSettings(relativeUrlOf(url))
        ) {
          return { action: "deny" };
        }
        if (ctx.isServerUrl(url)) {
          return {
            action: "allow",
            overrideBrowserWindowOptions: {
              autoHideMenuBar: true,
              icon: ctx.WINDOW_ICON,
            },
          };
        }
        if (/^https?:/i.test(url)) shell.openExternal(url);
        return { action: "deny" };
      });
      win.webContents.on("will-redirect", (event, url) => {
        if (!loginUrl(url)) return;
        event.preventDefault();
        setImmediate(sessionExpired);
      });
      win.webContents.on("will-navigate", (event, url) => {
        if (
          preferences.isSettingsUrl(url) &&
          preferences.openSettings(relativeUrlOf(url))
        ) {
          event.preventDefault();
          return;
        }
        if (loginUrl(url)) {
          event.preventDefault();
          setImmediate(sessionExpired);
          return;
        }
        if (ctx.isServerUrl(url) || url.startsWith(ctx.UI_URL)) return;
        event.preventDefault();
        if (/^https?:/i.test(url)) shell.openExternal(url);
      });
      win.on?.("page-title-updated", (event) => {
        event?.preventDefault?.();
        if (!win.isDestroyed()) {
          win.setTitle?.(chatWindowTitle());
        }
      });
      win.webContents.on("did-finish-load", () => {
        if (!win.isDestroyed()) {
          win.setTitle?.(chatWindowTitle());
        }
        if (ctx.isServerUrl(win.webContents.getURL())) {
          ctx.chatDomReady = true;
          flushPendingDeepLink();
          flushPendingQuickAskPrompt();
        }
      });
      win.webContents.on("did-navigate", (_event, url) => {
        if (loginUrl(url)) return setImmediate(sessionExpired);
        if (ctx.isServerUrl(url)) {
          rememberWebPath(url);
          ctx.chatOffline = false;
          stopChatRetryTimer({ resetBackoff: true });
          cancelChatRetry();
          clearOfflineInfo();
          ctx.agent?.reconnectNow();
        }
      });
      win.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
        if (!isMainFrame) return;
        if (loginUrl(url)) return setImmediate(sessionExpired);
        if (ctx.isServerUrl(url)) rememberWebPath(url);
      });
      win.webContents.on(
        "did-fail-load",
        (_event, code, description, url, isMainFrame) => {
          if (!isMainFrame || code === -3 || !ctx.isServerUrl(url)) return;
          try {
            rememberWebPath(url);
          } catch {}
          ctx.diagnosticsLog?.record?.({
            category: "network",
            level: "warn",
            event: "chat_load_failed",
            message: `主窗口载入页面失败（${description || code}）`,
            detail: { code, description, url },
          });
          showOffline(win, { code, description });
        },
      );
      const crashTimestamps = [];
      let crashReloadTimer = null;
      win.webContents.on("render-process-gone", (_event, details) => {
        setStreamingActive(false, win);
        const reason = details?.reason || "unknown";
        if (reason !== "clean-exit") {
          ctx.diagnosticsLog?.record?.({
            category: "system",
            level: "error",
            event: "render_process_gone",
            message: `主窗口渲染进程异常退出（${reason}）`,
            detail: { reason, exitCode: details?.exitCode },
          });
          const nowMs = Date.now();
          while (
            crashTimestamps.length > 0 &&
            nowMs - crashTimestamps[0] > 60_000
          ) {
            crashTimestamps.shift();
          }
          crashTimestamps.push(nowMs);
          if (
            crashTimestamps.length <= 2 &&
            typeof win.webContents.reload === "function"
          ) {
            if (crashReloadTimer) clearTimeout(crashReloadTimer);
            crashReloadTimer = setTimeout(() => {
              crashReloadTimer = null;
              if (!win.isDestroyed()) {
                try {
                  win.webContents.reload();
                } catch {
                  showOffline(win, { renderGoneReason: reason });
                }
              }
            }, 600);
            crashReloadTimer.unref?.();
            return;
          }
        }
        showOffline(win, { renderGoneReason: reason });
      });
      win.on("unresponsive", () => {
        ctx.diagnosticsLog?.record?.({
          category: "system",
          level: "warn",
          event: "window_unresponsive",
          message: "主窗口渲染进程无响应",
        });
      });
      win.webContents.on("did-start-loading", () => {
        lastSentWindowState.delete(win);
      });
      win.webContents.on(
        "did-start-navigation",
        (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) {
            setStreamingActive(false, win);
          }
        },
      );
      compactWindows().watch(win);
      const sendMaximized = () => {
        if (win.isDestroyed()) return;
        if (compactWindows().isTransitioning(win)) return;
        sendWindowState(win, {
          compact: compactWindows().isCompact(win),
          maximized: win.isMaximized() || win.isFullScreen(),
          transitioning: false,
        });
      };
      for (const name of [
        "maximize",
        "unmaximize",
        "enter-full-screen",
        "leave-full-screen",
      ]) {
        win.on(name, sendMaximized);
      }
      win.on("focus", () => {
        if (ctx.updater) {
          void ctx.updater.nudge({
            reason: "focus",
            minGapMs: ctx.getUpdaterMod().DEFAULT_WAKE_GAP_MS,
          });
        }
      });
      win.webContents.on("before-input-event", (event, input) => {
        if (
          input.type !== "keyDown" ||
          !(input.control || input.meta) ||
          !input.shift ||
          input.alt
        ) {
          return;
        }
        if (String(input.key).toLowerCase() !== "m") return;
        event.preventDefault();
        boundsTracker?.refreshSnapshot();
        compactWindows().toggle(win);
      });
      let hidingFromFullScreen = false;
      let fullScreenHideTimer = null;
      const clearFullScreenHideTimer = () => {
        if (fullScreenHideTimer) {
          clearTimeout(fullScreenHideTimer);
          fullScreenHideTimer = null;
        }
      };
      win.on("close", (event) => {
        boundsTracker?.flushNow();
        if (!ctx.quitting) {
          event.preventDefault();
          if (
            process.platform === "darwin" &&
            typeof win.isFullScreen === "function" &&
            win.isFullScreen()
          ) {
            if (hidingFromFullScreen) return;
            hidingFromFullScreen = true;
            const finishHide = () => {
              hidingFromFullScreen = false;
              clearFullScreenHideTimer();
              win.removeListener?.("leave-full-screen", finishHide);
              if (!win.isDestroyed() && !ctx.quitting) {
                win.hide?.();
              }
            };
            win.once("leave-full-screen", finishHide);
            fullScreenHideTimer = setTimeout(finishHide, 900);
            fullScreenHideTimer.unref?.();
            win.setFullScreen?.(false);
            return;
          }
          win.hide?.();
        }
      });
      win.on("closed", () => {
        streamingActiveByWindow.delete(win);
        if (ctx.activeChatBoundsTracker === boundsTracker) {
          ctx.activeChatBoundsTracker = null;
        }
        ctx.chatDomReady = false;
        hidingFromFullScreen = false;
        clearFullScreenHideTimer();
        if (chatShowTimer) {
          clearTimeout(chatShowTimer);
          chatShowTimer = null;
        }
        if (crashReloadTimer) {
          clearTimeout(crashReloadTimer);
          crashReloadTimer = null;
        }
        ctx.windows.chat = null;
        clearInterval(ctx.chatRetryTimer);
        cancelChatRetry();
      });
      ctx.windows.chat = win;
      return win;
    } catch (error) {
      boundsTracker?.dispose();
      if (ctx.activeChatBoundsTracker === boundsTracker) {
        ctx.activeChatBoundsTracker = null;
      }
      if (win && !win.isDestroyed() && win !== ctx.windows.chat) {
        try {
          win.destroy();
        } catch {}
      }
      throw error;
    }
  }

  function openApp(pathname) {
    if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
      return openChat(pathname);
    }
    if (!ctx.hasConfiguredEnvironment()) return openLogin({ mode: "choose" });
    if (entering && enteringEnv && !isEnvironmentStillCurrent(enteringEnv)) {
      entering = null;
      enteringEnv = null;
    }
    const active = ctx.config?.getActiveProfile?.();
    if (active?.kind === "local") {
      if (!entering) {
        const envSnap = snapshotEnvironment();
        enteringEnv = envSnap;
        const currentPromise = ctx.profileOrchestrator
          .startLocalMode({ openWindow: false })
          .then(() => {
            if (!isEnvironmentStillCurrent(envSnap)) {
              return ctx.windows.chat || null;
            }
            clearOfflineInfo();
            if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
              ctx.windows.login.close();
            }
            return openChat(pathname);
          })
          .catch((error) => {
            if (!isEnvironmentStillCurrent(envSnap)) {
              return ctx.windows.chat || null;
            }
            return openOfflineLauncher({
              targetName: "本地模式",
              reason: error?.message || "内置本地服务启动失败。",
            });
          })
          .finally(() => {
            if (entering === currentPromise) {
              entering = null;
              enteringEnv = null;
            }
          });
        entering = currentPromise;
      }
      return entering;
    }
    if (active?.kind === "cloud-ssh" && !ctx.serverOrigin()) {
      if (!entering) {
        const envSnap = snapshotEnvironment();
        enteringEnv = envSnap;
        const currentPromise = ctx.profileOrchestrator
          .activateSshProfile(active)
          .then(() => {
            if (!isEnvironmentStillCurrent(envSnap)) {
              return ctx.windows.chat || null;
            }
            clearOfflineInfo();
            if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
              ctx.windows.login.close();
            }
            return openChat(pathname);
          })
          .catch((error) => {
            if (!isEnvironmentStillCurrent(envSnap)) {
              return ctx.windows.chat || null;
            }
            return openOfflineLauncher({
              targetName: active.name || active.ssh?.host || "SSH 隧道",
              reason: error?.message
                ? `SSH 隧道连接失败：${error.message}`
                : "SSH 隧道连接失败。",
            });
          })
          .finally(() => {
            if (entering === currentPromise) {
              entering = null;
              enteringEnv = null;
            }
          });
        entering = currentPromise;
      }
      return entering;
    }
    if (!entering) {
      const envSnap = snapshotEnvironment();
      enteringEnv = envSnap;
      if (!ctx.prewarmedChatWindow || ctx.prewarmedChatWindow.isDestroyed()) {
        try {
          ctx.prewarmedChatWindow = openChat(null, { prewarmOnly: true });
        } catch {
          ctx.prewarmedChatWindow = null;
        }
      }
      if (ctx.localWeb?.activeMode?.(ctx.serverOrigin()) === "local") {
        void ctx.localWeb.warmEntryAssets?.();
      }
      const currentPromise = ctx
        .probeSessionDetail()
        .then((detail) => {
          const prewarmed = ctx.prewarmedChatWindow;
          ctx.prewarmedChatWindow = null;
          if (!isEnvironmentStillCurrent(envSnap)) {
            if (prewarmed && !prewarmed.isDestroyed()) prewarmed.destroy();
            return ctx.windows.chat || null;
          }
          if (detail.status === "login") {
            clearOfflineInfo();
            if (prewarmed && !prewarmed.isDestroyed()) prewarmed.destroy();
            return openLogin("expired");
          }
          if (detail.status === "offline") {
            if (prewarmed && !prewarmed.isDestroyed()) prewarmed.destroy();
            return openOfflineLauncher({ reason: detail.reason });
          }
          clearOfflineInfo();
          if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
            ctx.windows.login.close();
          }
          return openChat(pathname, {
            offline: false,
            prewarmedWin:
              prewarmed && !prewarmed.isDestroyed() ? prewarmed : null,
          });
        })
        .finally(() => {
          if (entering === currentPromise) {
            entering = null;
            enteringEnv = null;
            disposePrewarmedChatWindow();
          }
        });
      entering = currentPromise;
    }
    return entering;
  }

  function openDeviceSettings(tab) {
    const { deviceId } = ctx.config.peek();
    const query = tab ? `?tab=${encodeURIComponent(tab)}` : "";
    return openApp(
      deviceId
        ? `/settings/devices/${encodeURIComponent(deviceId)}${query}`
        : "/settings/devices",
    );
  }

  function showAfterFit(win, show) {
    let done = false;
    let timer = null;
    const go = () => {
      if (done || win.isDestroyed()) return;
      done = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingShow.delete(win);
      show();
    };
    pendingShow.set(win, go);
    win.once("ready-to-show", () => {
      if (done || win.isDestroyed()) return;
      timer = setTimeout(go, 120);
      timer.unref?.();
    });
  }

  function isVisibleWindow(win) {
    return Boolean(
      win &&
        !win.isDestroyed() &&
        (typeof win.isVisible !== "function" || win.isVisible()),
    );
  }

  function resolveConfirmParent(requestedParent) {
    if (isVisibleWindow(requestedParent)) {
      return requestedParent;
    }
    if (
      isVisibleWindow(ctx.windows.settings) &&
      ctx.windows.settings.isFocused?.()
    ) {
      return ctx.windows.settings;
    }
    if (isVisibleWindow(ctx.windows.chat)) {
      return ctx.windows.chat;
    }
    if (isVisibleWindow(ctx.windows.settings)) {
      return ctx.windows.settings;
    }
    return undefined;
  }

  function pumpConfirm() {
    if (ctx.confirmCurrent || !ctx.confirmQueue.length) return;
    ctx.confirmCurrent = ctx.confirmQueue.shift();
    const parent = resolveConfirmParent(ctx.confirmCurrent.parent);
    const win = new BrowserWindow({
      width: 440,
      height:
        ctx.confirmCurrent.request.description &&
        ctx.confirmCurrent.request.description.length > 90
          ? 330
          : 260,
      ...windowChrome.dialogWindowOptions(ctx.FRAME, {
        background: windowBackground(),
      }),
      parent,
      modal: !!parent,
      alwaysOnTop: !parent,
      show: false,
      title: "ChisaBot · 本机确认",
      webPreferences: {
        preload: path.join(ctx.ROOT_DIR, "preload.js"),
        contextIsolation: true,
        sandbox: true,
      },
    });
    ctx.confirmWindow = win;
    win.loadFile(path.join(ctx.UI, "confirm.html"), {
      query: windowChrome.frameQuery(ctx.FRAME),
    });
    dialogWidth.set(win, 440);
    showAfterFit(win, () => {
      ctx.confirmWindow?.show();
      ctx.confirmWindow?.focus();
    });
    win.on("closed", () => {
      ctx.confirmWindow = null;
      if (ctx.confirmCurrent) {
        ctx.confirmCurrent.resolve(false);
        ctx.confirmCurrent = null;
      }
      setTimeout(pumpConfirm, 100);
    });
  }

  function confirmLocal({ title, description, confirmLabel, parent }) {
    return new Promise((resolve) => {
      ctx.confirmQueue.push({
        request: {
          id: `c${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
          title,
          description,
          confirmLabel,
        },
        parent,
        resolve,
      });
      pumpConfirm();
    });
  }

  function pumpApprovals() {
    if (ctx.currentApproval || !ctx.approvalQueue.length) return;
    ctx.currentApproval = ctx.approvalQueue.shift();
    const { workArea } = screen.getPrimaryDisplay();
    const width = ctx.currentApproval.request.diff ? 560 : 460;
    const height = ctx.currentApproval.request.diff ? 520 : 320;
    const win = new BrowserWindow({
      width,
      height,
      x: workArea.x + workArea.width - width - 16,
      y: workArea.y + workArea.height - height - 16,
      ...windowChrome.dialogWindowOptions(ctx.FRAME, {
        background: windowBackground(),
      }),
      alwaysOnTop: true,
      skipTaskbar: false,
      show: false,
      title: "ChisaBot 请求操作这台电脑",
      webPreferences: {
        preload: path.join(ctx.ROOT_DIR, "preload.js"),
        contextIsolation: true,
        sandbox: true,
      },
    });
    ctx.approvalWindow = win;
    win.setAlwaysOnTop(true, "screen-saver");
    win.loadFile(path.join(ctx.UI, "approval.html"), {
      query: windowChrome.frameQuery(ctx.FRAME),
    });
    dialogWidth.set(win, width);
    showAfterFit(win, () => {
      ctx.approvalWindow?.showInactive();
      ctx.approvalWindow?.flashFrame(true);
    });
    win.on("closed", () => {
      ctx.approvalWindow = null;
      if (ctx.currentApproval) {
        ctx.currentApproval.resolve("deny");
        ctx.currentApproval = null;
      }
      setTimeout(pumpApprovals, 150);
    });
  }

  function askApproval(request) {
    return new Promise((resolve) => {
      if (ctx.config.peek().localPaused) return resolve("deny");
      ctx.approvalQueue.push({ request, resolve });
      if (Notification.isSupported()) {
        new Notification({
          title: "ChisaBot 请求操作这台电脑",
          body: `${request.botName || "机器人"}：${request.summary}`,
        }).show();
      }
      pumpApprovals();
    });
  }

  const QUICK_ASK_WIDTH = 640;
  const QUICK_ASK_HEIGHT = 580;
  let quickAskBlurSuppressUntil = 0;

  function computeQuickAskBounds(
    width = QUICK_ASK_WIDTH,
    height = QUICK_ASK_HEIGHT,
  ) {
    let display = null;
    try {
      const point =
        typeof screen?.getCursorScreenPoint === "function"
          ? screen.getCursorScreenPoint()
          : null;
      if (point && typeof screen?.getDisplayNearestPoint === "function") {
        display = screen.getDisplayNearestPoint(point);
      } else if (typeof screen?.getPrimaryDisplay === "function") {
        display = screen.getPrimaryDisplay();
      }
    } catch {}
    const workArea = display?.workArea || {
      x: 0,
      y: 0,
      width: 1280,
      height: 800,
    };
    const w = Math.min(width, Math.max(360, workArea.width - 32));
    const h = Math.min(height, Math.max(300, workArea.height - 48));
    const x = Math.round(workArea.x + (workArea.width - w) / 2);
    const topOffset = Math.min(128, Math.max(40, Math.round(workArea.height * 0.14)));
    const rawY = workArea.y + topOffset;
    const maxY = workArea.y + Math.max(0, workArea.height - h - 16);
    const y = Math.min(Math.max(workArea.y + 16, rawY), maxY);
    return { x, y, width: w, height: h };
  }

  function positionQuickAskWindow(win) {
    if (!win || win.isDestroyed()) return;
    const bounds = computeQuickAskBounds();
    try {
      win.setBounds(bounds, false);
    } catch {}
  }

  function isQuickAskChatReady() {
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed() || ctx.chatOffline || !ctx.chatDomReady) {
      return false;
    }
    return Boolean(ctx.isServerUrl?.(win.webContents?.getURL?.()));
  }

  function quickAskUiState() {
    const shortcutStatus = ctx.quickAskShortcut?.getStatus?.() || null;
    const cfg = ctx.config?.peek ? ctx.config.peek() : {};
    const shortcut =
      shortcutStatus?.shortcut ||
      desktopPrefs.normalizeQuickAskShortcut(cfg.quickAskShortcut) ||
      desktopPrefs.DEFAULT_QUICK_ASK_SHORTCUT;
    return {
      appearance: cfg.appearance || {},
      enabled: shortcutStatus
        ? shortcutStatus.enabled
        : cfg.quickAskEnabled !== false,
      shortcut,
      shortcutLabel:
        shortcutStatus?.shortcutLabel ||
        desktopPrefs.formatQuickAskShortcutLabel(shortcut),
      chatReady: isQuickAskChatReady(),
    };
  }

  function ensureQuickAskWindow() {
    if (ctx.windows.quickAsk && !ctx.windows.quickAsk.isDestroyed()) {
      return ctx.windows.quickAsk;
    }
    const bounds = computeQuickAskBounds();
    const win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      backgroundColor: "#00000000",
      title: "ChisaBot · 随手问",
      icon: ctx.WINDOW_ICON,
      webPreferences: {
        preload: path.join(ctx.ROOT_DIR, "preload.js"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    ctx.windows.quickAsk = win;
    try {
      win.setMenu?.(null);
      win.setAlwaysOnTop?.(
        true,
        process.platform === "darwin" ? "pop-up-menu" : "floating",
      );
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    } catch {}
    win.loadFile(path.join(ctx.UI, "quick-ask.html"));
    const flushPendingQuickAskOpen = () => {
      if (win.isDestroyed() || ctx.windows.quickAsk !== win) return;
      if (!pendingQuickAskOpen) return;
      pendingQuickAskOpen = false;
      try {
        win.webContents?.send?.("quick-ask:open", quickAskUiState());
      } catch {}
    };
    win.webContents?.on?.("did-finish-load", flushPendingQuickAskOpen);
    win.webContents?.on?.("did-stop-loading", flushPendingQuickAskOpen);
    win.webContents?.on?.(
      "did-fail-load",
      (_event, _code, _description, _url, isMainFrame) => {
        if (isMainFrame !== false && ctx.windows.quickAsk === win) {
          pendingQuickAskOpen = false;
        }
      },
    );
    win.on("blur", () => {
      if (Date.now() < quickAskBlurSuppressUntil) return;
      hideQuickAsk();
    });
    win.on("close", (event) => {
      if (!ctx.quitting) {
        event.preventDefault();
        win.hide();
      }
    });
    win.on("closed", () => {
      if (ctx.windows.quickAsk === win) {
        ctx.windows.quickAsk = null;
        pendingQuickAskOpen = false;
      }
    });
    return win;
  }

  function prewarmQuickAsk() {
    try {
      ensureQuickAskWindow();
    } catch {}
  }

  function hideQuickAsk() {
    pendingQuickAskOpen = false;
    const win = ctx.windows.quickAsk;
    if (!win || win.isDestroyed()) return false;
    if (win.isVisible()) {
      win.hide();
      if (process.platform === "darwin") {
        const anyOtherVisible = [
          ctx.windows.chat,
          ctx.windows.settings,
          ctx.windows.login,
          ctx.windows.vpsWizard,
          ctx.approvalWindow,
          ctx.confirmWindow,
        ].some((w) => w && !w.isDestroyed() && w.isVisible());
        if (!anyOtherVisible) {
          try {
            app.hide?.();
          } catch {}
        }
      }
    }
    return true;
  }

  function showQuickAsk() {
    const win = ensureQuickAskWindow();
    if (!win || win.isDestroyed()) return null;
    positionQuickAskWindow(win);
    quickAskBlurSuppressUntil = Date.now() + 180;
    const state = quickAskUiState();
    if (win.webContents?.isLoadingMainFrame?.()) {
      pendingQuickAskOpen = true;
    } else {
      pendingQuickAskOpen = false;
      try {
        win.webContents?.send?.("quick-ask:open", state);
      } catch {}
    }
    win.show();
    if (typeof win.moveTop === "function") win.moveTop();
    win.focus();
    return win;
  }

  function toggleQuickAsk() {
    const win = ctx.windows.quickAsk;
    if (win && !win.isDestroyed() && win.isVisible()) {
      hideQuickAsk();
      return false;
    }
    showQuickAsk();
    return true;
  }

  function clearPendingQuickAskPrompt() {
    if (!ctx.pendingQuickAskPrompt) return false;
    ctx.pendingQuickAskPrompt = null;
    broadcast();
    return true;
  }

  function flushPendingQuickAskPrompt({ silent = false } = {}) {
    if (!ctx.pendingQuickAskPrompt) return false;
    if (!isQuickAskChatReady()) {
      return false;
    }
    const win = ctx.windows.chat;
    const payload = ctx.pendingQuickAskPrompt;
    ctx.pendingQuickAskPrompt = null;
    win.webContents.send("pc:quick-ask-prompt", payload);
    focusMainWindow(win);
    if (!silent) broadcast();
    return true;
  }

  function deliverQuickAskPrompt(payload) {
    if (!payload || typeof payload !== "object") return false;
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    const mode =
      payload.mode === "brief" || payload.mode === "quote"
        ? payload.mode
        : "prefill";
    if (!text && mode !== "brief") return false;
    const normalized = {
      text,
      mode,
      ...(typeof payload.sourceLabel === "string" && payload.sourceLabel.trim()
        ? { sourceLabel: payload.sourceLabel.trim() }
        : {}),
    };
    const hadPending = Boolean(ctx.pendingQuickAskPrompt);
    hideQuickAsk();
    ctx.pendingQuickAskPrompt = normalized;
    if (isQuickAskChatReady()) {
      if (flushPendingQuickAskPrompt({ silent: !hadPending })) return true;
    }
    broadcast();
    void openApp();
    return true;
  }

  function closeApproval(id) {
    const queued = ctx.approvalQueue.findIndex((item) => item.request.id === id);
    if (queued >= 0) ctx.approvalQueue.splice(queued, 1)[0].resolve("dismissed");
    if (ctx.currentApproval && ctx.currentApproval.request.id === id) {
      ctx.currentApproval.resolve("dismissed");
      ctx.currentApproval = null;
      ctx.approvalWindow?.close();
    }
  }

  return {
    APPEARANCE_VALID_MATERIALS,
    APPEARANCE_VALID_CANVASES,
    resolveAppearanceTheme,
    windowBackground,
    refreshWindowBackgrounds,
    setOfflineInfo,
    clearOfflineInfo,
    broadcast,
    setStreamingActive,
    focusMainWindow,
    persistActiveChatWindowBoundsNow,
    disposePrewarmedChatWindow,
    cancelChatRetry,
    sendWindowState,
    compactWindows,
    localWindow,
    openLogin,
    sessionExpired,
    openVpsWizard,
    openOfflineLauncher,
    showOffline,
    recoverOfflineChatWindow,
    retryChat,
    retryFromLauncher,
    flushPendingDeepLink,
    handleDeepLinkUrl,
    chatWindowTitle,
    ...preferences,
    openChat,
    openApp,
    openDeviceSettings,
    computeQuickAskBounds,
    quickAskUiState,
    ensureQuickAskWindow,
    prewarmQuickAsk,
    showQuickAsk,
    hideQuickAsk,
    toggleQuickAsk,
    flushPendingQuickAskPrompt,
    clearPendingQuickAskPrompt,
    deliverQuickAskPrompt,
    confirmLocal,
    askApproval,
    closeApproval,
    pendingShow,
    dialogWidth,
  };
}

module.exports = {
  APPEARANCE_VALID_MATERIALS,
  APPEARANCE_VALID_CANVASES,
  resolveAppearanceTheme,
  formatOfflineReason,
  createWindowManager,
};

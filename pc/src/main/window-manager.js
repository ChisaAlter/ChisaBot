"use strict";
/**
 * 窗口管理、外观底色同步、离线恢复、深链投递、小窗模式与本机审批/确认弹窗队列。
 */
const path = require("node:path");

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

  let entering = null;
  let compactController = null;
  const lastSentWindowState = new WeakMap();
  const pendingShow = new WeakMap();
  const dialogWidth = new WeakMap();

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

  function setOfflineInfo({ targetName = "", serverUrl = "", reason = "" } = {}) {
    const cleanReason = String(reason || "").trim().slice(0, 180);
    const cleanTarget = String(targetName || "").trim();
    const cleanUrl = String(serverUrl || "").trim();
    ctx.lastOfflineInfo = {
      targetName:
        cleanTarget ||
        (cleanUrl ? cleanUrl.replace(/^https?:\/\//i, "") : "") ||
        "当前服务器",
      serverUrl: cleanUrl,
      reason: cleanReason || "网络连接超时或服务器暂时不可用。",
    };
  }

  function clearOfflineInfo() {
    ctx.lastOfflineInfo = null;
  }

  function broadcast(kind = "state") {
    for (const win of [
      ctx.windows.login,
      ctx.windows.vpsWizard,
      ctx.windows.chat,
      ctx.windows.quickAsk,
      ctx.approvalWindow,
      ctx.confirmWindow,
      ctx.updateWindow,
    ]) {
      if (win && !win.isDestroyed()) win.webContents.send("state:changed", kind);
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
    const query = {};
    if (notice) query.notice = notice;
    if (mode) query.mode = mode;
    if (error) query.error = error;
    const existing = ctx.windows.login && !ctx.windows.login.isDestroyed();
    const win = localWindow("login", "login.html", {
      ...windowChrome.loginWindowOptions(ctx.FRAME, {
        background: windowBackground(),
        workAreaHeight: screen.getPrimaryDisplay().workArea.height,
      }),
      query: Object.keys(query).length > 0 ? query : undefined,
    });
    if (existing) {
      if (notice) win.webContents.send("state:changed", `notice:${notice}`);
      else if (mode) win.webContents.send("state:changed", `mode:${mode}`);
    }
    return win;
  }

  function sessionExpired() {
    persistActiveChatWindowBoundsNow();
    if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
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
    cancelChatRetry();
    ctx.chatOffline = true;
    win.loadFile(path.join(ctx.UI, "offline.html"), {
      query: { error: String(reason).slice(0, 80) },
    });
    clearInterval(ctx.chatRetryTimer);
    ctx.chatRetryTimer = setInterval(() => {
      void retryChat().catch(() => {});
    }, 15000);
  }

  function retryChat() {
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed() || !ctx.chatOffline) {
      return Promise.resolve(true);
    }
    if (ctx.chatRetry) return ctx.chatRetry.promise;
    const request = {
      origin: ctx.serverOrigin(),
      controller: new AbortController(),
      promise: null,
    };
    ctx.chatRetry = request;
    request.promise = (async () => {
      const signal = AbortSignal.any([
        request.controller.signal,
        AbortSignal.timeout(8000),
      ]);
      const probe = await ctx
        .probeOrigin({ origin: request.origin, mode: "reachability", signal })
        .catch(() => ({ reachable: false }));
      if (
        ctx.chatRetry !== request ||
        win.isDestroyed() ||
        ctx.windows.chat !== win ||
        request.origin !== ctx.serverOrigin()
      ) {
        return false;
      }
      if (!probe.reachable) throw new Error("仍然连不上服务器。");
      await ctx.localWeb
        .probeVersion({
          origin: request.origin,
          fetchImpl: ctx.netFetch,
          cookieHeader: await ctx
            .cookieHeaderFor(request.origin)
            .catch(() => ""),
          timeoutMs: 2500,
        })
        .catch(() => null);
      if (
        ctx.chatRetry !== request ||
        win.isDestroyed() ||
        ctx.windows.chat !== win ||
        request.origin !== ctx.serverOrigin()
      ) {
        return false;
      }
      ctx.chatOffline = false;
      clearInterval(ctx.chatRetryTimer);
      await win.loadURL(`${request.origin}${ctx.lastWebPath || "/"}`);
      return true;
    })().finally(() => {
      if (ctx.chatRetry === request) ctx.chatRetry = null;
    });
    return request.promise;
  }

  async function retryFromLauncher() {
    const active = ctx.config?.getActiveProfile?.();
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
    if (
      !options?.prewarmOnly &&
      ctx.windows.chat &&
      !ctx.windows.chat.isDestroyed()
    ) {
      disposeUnusedPrewarm();
      const effectivePath = pathname || ctx.pendingDeepLink?.pathname || null;
      const target = effectivePath
        ? `${ctx.serverOrigin()}${effectivePath}`
        : null;
      if (target && !ctx.chatOffline) ctx.windows.chat.loadURL(target);
      else if (effectivePath) ctx.lastWebPath = effectivePath;
      focusMainWindow(ctx.windows.chat);
      return ctx.windows.chat;
    }
    const partition = ctx.activePartition();
    ctx.ensureSessionConfigured(partition);
    const initialChatBounds = windowBounds.resolveInitialChatBounds(
      ctx.config.get().chatWindowBounds,
      typeof screen?.getAllDisplays === "function"
        ? screen.getAllDisplays()
        : [],
    );
    const win =
      options?.prewarmedWin && !options.prewarmedWin.isDestroyed()
        ? options.prewarmedWin
        : new BrowserWindow({
            ...boundsOptionsOf(initialChatBounds),
            minWidth: initialChatBounds.minWidth,
            minHeight: initialChatBounds.minHeight,
            show: false,
            title: "ChisaBot",
            icon: ctx.WINDOW_ICON,
            autoHideMenuBar: true,
            frame: false,
            titleBarStyle: "hiddenInset",
            thickFrame: true,
            backgroundColor: windowBackground(),
            webPreferences: {
              partition,
              preload: path.join(ctx.ROOT_DIR, "web-preload.js"),
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
              spellcheck: cfgSnapshot.spellcheck !== false,
            },
          });
    let boundsTracker = null;
    try {
      win.setMenu(null);
      if (
        options?.prewarmedWin &&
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
      const effectivePath = pathname || ctx.pendingDeepLink?.pathname || null;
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
        if (pathname) ctx.lastWebPath = pathname;
        showOffline(win, "连不上服务器");
      } else {
        win.loadURL(target || serverUrl);
      }
      win.webContents.setWindowOpenHandler(({ url }) => {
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
        if (loginUrl(url)) {
          event.preventDefault();
          setImmediate(sessionExpired);
          return;
        }
        if (ctx.isServerUrl(url) || url.startsWith(ctx.UI_URL)) return;
        event.preventDefault();
        if (/^https?:/i.test(url)) shell.openExternal(url);
      });
      win.webContents.on("did-finish-load", () => {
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
          clearInterval(ctx.chatRetryTimer);
          cancelChatRetry();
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
          showOffline(win, description || String(code));
        },
      );
      const crashTimestamps = [];
      let crashReloadTimer = null;
      win.webContents.on("render-process-gone", (_event, details) => {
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
                  showOffline(win, "页面进程意外退出");
                }
              }
            }, 600);
            crashReloadTimer.unref?.();
            return;
          }
        }
        showOffline(
          win,
          reason === "clean-exit"
            ? "页面已关闭"
            : `页面进程意外退出（${reason}）`,
        );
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
    const active = ctx.config?.getActiveProfile?.();
    if (active?.kind === "local") {
      if (!entering) {
        entering = ctx.profileOrchestrator
          .startLocalMode({ openWindow: false })
          .then(() => {
            clearOfflineInfo();
            if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
              ctx.windows.login.close();
            }
            return openChat(pathname);
          })
          .catch((error) =>
            openOfflineLauncher({
              targetName: "本地模式",
              reason: error?.message || "内置本地服务启动失败。",
            }),
          )
          .finally(() => {
            entering = null;
          });
      }
      return entering;
    }
    if (active?.kind === "cloud-ssh" && !ctx.serverOrigin()) {
      if (!entering) {
        entering = ctx.profileOrchestrator
          .activateSshProfile(active)
          .then(() => {
            clearOfflineInfo();
            if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
              ctx.windows.login.close();
            }
            return openChat(pathname);
          })
          .catch((error) =>
            openOfflineLauncher({
              targetName: active.name || active.ssh?.host || "SSH 隧道",
              reason: error?.message
                ? `SSH 隧道连接失败：${error.message}`
                : "SSH 隧道连接失败。",
            }),
          )
          .finally(() => {
            entering = null;
          });
      }
      return entering;
    }
    if (!entering) {
      if (!ctx.prewarmedChatWindow || ctx.prewarmedChatWindow.isDestroyed()) {
        try {
          ctx.prewarmedChatWindow = openChat(null, { prewarmOnly: true });
        } catch {
          ctx.prewarmedChatWindow = null;
        }
      }
      entering = ctx
        .probeSessionDetail()
        .then((detail) => {
          const prewarmed = ctx.prewarmedChatWindow;
          ctx.prewarmedChatWindow = null;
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
          entering = null;
          disposePrewarmedChatWindow();
        });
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
    const go = () => {
      if (done || win.isDestroyed()) return;
      done = true;
      pendingShow.delete(win);
      show();
    };
    pendingShow.set(win, go);
    win.once("ready-to-show", () => setTimeout(go, 400));
  }

  function pumpConfirm() {
    if (ctx.confirmCurrent || !ctx.confirmQueue.length) return;
    ctx.confirmCurrent = ctx.confirmQueue.shift();
    const parent =
      ctx.windows.chat &&
      !ctx.windows.chat.isDestroyed() &&
      ctx.windows.chat.isVisible()
        ? ctx.windows.chat
        : undefined;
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

  function confirmLocal({ title, description, confirmLabel }) {
    return new Promise((resolve) => {
      ctx.confirmQueue.push({
        request: {
          id: `c${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
          title,
          description,
          confirmLabel,
        },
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
  const QUICK_ASK_HEIGHT = 468;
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

  function readQuickAskClipboardPreview() {
    try {
      const text = String(clipboard?.readText?.() || "").trim();
      if (!text) return "";
      return text.replace(/\s+/g, " ").slice(0, 120);
    } catch {
      return "";
    }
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
      clipboardPreview: readQuickAskClipboardPreview(),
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
      if (ctx.windows.quickAsk === win) ctx.windows.quickAsk = null;
    });
    return win;
  }

  function prewarmQuickAsk() {
    try {
      ensureQuickAskWindow();
    } catch {}
  }

  function hideQuickAsk() {
    const win = ctx.windows.quickAsk;
    if (!win || win.isDestroyed()) return false;
    if (win.isVisible()) {
      win.hide();
      if (process.platform === "darwin") {
        const anyOtherVisible = [
          ctx.windows.chat,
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
    try {
      win.webContents?.send?.("quick-ask:open", state);
    } catch {}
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

  function flushPendingQuickAskPrompt() {
    if (!ctx.pendingQuickAskPrompt) return false;
    const win = ctx.windows.chat;
    if (!win || win.isDestroyed() || ctx.chatOffline || !ctx.chatDomReady) {
      return false;
    }
    if (!ctx.isServerUrl(win.webContents.getURL())) return false;
    const payload = ctx.pendingQuickAskPrompt;
    ctx.pendingQuickAskPrompt = null;
    win.webContents.send("pc:quick-ask-prompt", payload);
    focusMainWindow(win);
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
    hideQuickAsk();
    ctx.pendingQuickAskPrompt = normalized;
    if (
      ctx.windows.chat &&
      !ctx.windows.chat.isDestroyed() &&
      !ctx.chatOffline &&
      ctx.chatDomReady
    ) {
      if (flushPendingQuickAskPrompt()) return true;
    }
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
    retryChat,
    retryFromLauncher,
    flushPendingDeepLink,
    handleDeepLinkUrl,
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
  createWindowManager,
};

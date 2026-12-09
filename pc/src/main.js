"use strict";
/**
 * ChisaBot 桌面客户端（Electron 主进程装配入口）。
 *
 * 职责：
 *  1. 改名目录迁移（ChisaBot PC → ChisaBot）与单实例锁抢占；
 *  2. 读取启动前桌面偏好（硬件加速 / 时区）与语音音频开关；
 *  3. 装配 appContext 与六大内聚控制器（window-manager / tray / profile-orchestrator /
 *     update-controller / ipc-router / shell-shortcuts）；
 *  4. 驱动 app.whenReady() 冷启动路由与 before-quit 优雅退出清理。
 */
const fs = require("node:fs");
const path = require("node:path");
const electron = require("electron");
const {
  app,
  Menu,
  globalShortcut,
  nativeImage,
  nativeTheme,
  powerMonitor,
  safeStorage,
} = electron;

const { APP_USER_MODEL_ID, createAppContext } = require("./main/app-context");
const { createWindowManager } = require("./main/window-manager");
const { createTrayController } = require("./main/tray");
const { createProfileOrchestrator } = require("./main/profile-orchestrator");
const { createUpdateController } = require("./main/update-controller");
const { createShellShortcutsController } = require("./main/shell-shortcuts");
const { registerIpc } = require("./main/ipc-router");

if (process.platform === "win32") app.setAppUserModelId(APP_USER_MODEL_ID);

// Electron 45 在 requestSingleInstanceLock() 时会创建 userData 目录，迁移必须在取锁前完成。
(() => {
  try {
    const legacy = path.join(app.getPath("appData"), "ChisaBot PC");
    const current = app.getPath("userData");
    if (
      current !== legacy &&
      !fs.existsSync(current) &&
      fs.existsSync(legacy)
    ) {
      fs.renameSync(legacy, current);
    }
  } catch {}
})();

const HAS_SINGLE_INSTANCE_LOCK = app.requestSingleInstanceLock();
if (!HAS_SINGLE_INSTANCE_LOCK) app.quit();

const QUIT_CLEANUP_TIMEOUT_MS = 5500;

function resolveWindowIcon(shellRefresh, assetsDir) {
  if (process.platform === "win32") {
    const packaged = shellRefresh.findIcon({
      resourcesPath: process.resourcesPath,
    });
    if (packaged) return packaged;
    const dev = path.join(__dirname, "..", "build", "icon.ico");
    if (fs.existsSync(dev)) return dev;
  }
  return path.join(assetsDir, "icon.png");
}

function setupMacApplicationMenu(ctx) {
  if (process.platform !== "darwin") return;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: ctx.pkg.productName || "ChisaBot",
        submenu: [
          {
            role: "about",
            label: `关于 ${ctx.pkg.productName || "ChisaBot"}`,
          },
          { type: "separator" },
          { role: "hide", label: "隐藏 ChisaBot" },
          { role: "hideOthers", label: "隐藏其他" },
          { role: "unhide", label: "全部显示" },
          { type: "separator" },
          { role: "quit", label: "退出 ChisaBot" },
        ],
      },
      { label: "文件", submenu: [{ role: "close", label: "关闭窗口" }] },
      { role: "editMenu", label: "编辑" },
      {
        label: "视图",
        submenu: [{ role: "togglefullscreen", label: "切换全屏" }],
      },
      { role: "windowMenu", label: "窗口" },
    ]),
  );
  if (!app.isPackaged) {
    try {
      app.dock?.setIcon(
        nativeImage.createFromPath(path.join(ctx.ASSETS, "icon.png")),
      );
    } catch {}
  }
}

function runAsyncQuitCleanup(ctx) {
  const tasks = [];
  if (ctx.localServerManager) {
    tasks.push(
      Promise.resolve()
        .then(() => ctx.localServerManager.stop())
        .catch(() => {}),
    );
  }
  if (ctx.sshTunnelManager) {
    tasks.push(
      Promise.resolve()
        .then(() => ctx.sshTunnelManager.disconnect())
        .catch(() => {}),
    );
  }
  if (ctx.activeAgentRuntime?.runtime) {
    try {
      ctx.activeAgentRuntime.runtime.stopAll?.();
    } catch {}
    if (typeof ctx.activeAgentRuntime.runtime.cleanupSessions === "function") {
      tasks.push(
        Promise.resolve()
          .then(() => ctx.activeAgentRuntime.runtime.cleanupSessions())
          .catch(() => {}),
      );
    }
  }
  if (typeof ctx.config?.flush === "function") {
    tasks.push(
      Promise.resolve()
        .then(() => ctx.config.flush())
        .catch(() => {}),
    );
  }
  if (typeof ctx.config?.flushAudit === "function") {
    tasks.push(
      Promise.resolve()
        .then(() => ctx.config.flushAudit())
        .catch(() => {}),
    );
  }
  if (tasks.length === 0) return Promise.resolve();
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, QUIT_CLEANUP_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([Promise.allSettled(tasks), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

if (HAS_SINGLE_INSTANCE_LOCK) {
  const desktopPrefs = require("./desktop-prefs");
  const bootstrapDesktopPrefs = desktopPrefs.readBootstrapDesktopPrefs(
    app.getPath("userData"),
  );
  if (bootstrapDesktopPrefs.hardwareAcceleration === false) {
    app.disableHardwareAcceleration();
  }
  if (bootstrapDesktopPrefs.timezone) {
    process.env.TZ = bootstrapDesktopPrefs.timezone;
  }

  const voiceAudio = require("./voice-audio");
  voiceAudio.applyDesktopVoiceAudioSwitches(app.commandLine);

  const shellRefresh = require("./shell-refresh");
  const windowChrome = require("./window-chrome");
  const windowBounds = require("./window-bounds");
  const buildConfig = require("./build-config");
  const pkg = require("../package.json");
  const { createConfig } = require("./config");
  const { hasControlChar } = require("./safe-fs");
  const {
    parseProxyList,
    describeProxy,
    createProxyAgent,
    createAgentFetch,
  } = require("./agent-runtime/proxy");
  const auth = require("./agent/auth");
  const { ensureEnrolled } = require("./agent/enrollment");
  const {
    animateWindowBounds,
    createCompactController,
  } = require("./compact-window");
  const {
    createLocalWebController,
    shouldReloadForModeChange,
  } = require("./local-web");
  const { createDiagnosticsRingBuffer } = require("./diagnostics-log");

  const assetsDir = path.join(__dirname, "..", "assets");
  const build = buildConfig.load();
  const frame = windowChrome.frameMode({
    platform: process.platform,
    override: process.env.CHISABOT_WINDOW_FRAME,
  });
  const windowIcon = resolveWindowIcon(shellRefresh, assetsDir);
  const { shellHash, clientHash } = shellRefresh.loadFingerprints(
    path.join(__dirname, "shell-fingerprint.json"),
  );

  const ctx = createAppContext({
    electron,
    deps: {
      pkg,
      shellRefresh,
      windowChrome,
      windowBounds,
      desktopPrefs,
      buildConfig,
      voiceAudio,
      createConfig,
      hasControlChar,
      parseProxyList,
      describeProxy,
      createProxyAgent,
      createAgentFetch,
      auth,
      ensureEnrolled,
      animateWindowBounds,
      createCompactController,
      createDiagnosticsRingBuffer,
    },
    build,
    frame,
    windowIcon,
    shellHash,
    clientHash,
    rootDir: __dirname,
  });

  ctx.windowManager = createWindowManager(ctx);
  ctx.trayController = createTrayController(ctx);
  ctx.profileOrchestrator = createProfileOrchestrator(ctx);
  ctx.updateController = createUpdateController(ctx);
  ctx.shellShortcuts = createShellShortcutsController(ctx);

  try {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient("chisabot", process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    } else {
      app.setAsDefaultProtocolClient("chisabot");
    }
  } catch {}
  ctx.pendingDeepLink = ctx.extractDeepLinkFromArgv(process.argv);

  ctx.localWeb = createLocalWebController({
    bundleDir: path.join(__dirname, "web-bundle"),
    localVersion: pkg.version,
    getServerOrigin: () => ctx.serverOrigin(),
    asyncIndex: true,
    onModeChange: (event) => {
      const { serverVersion } = event;
      ctx.windowManager.broadcast();
      if (
        serverVersion &&
        ctx.getUpdaterMod().compareVersion(serverVersion, pkg.version) > 0
      ) {
        ctx.updateController.ensureUpdaterStarted();
        void ctx.updater?.nudge({
          version: serverVersion,
          reason: "server_version",
          minGapMs: 30_000,
        });
      }
      if (
        shouldReloadForModeChange(event, ctx.serverOrigin()) &&
        ctx.windows.chat &&
        !ctx.windows.chat.isDestroyed() &&
        !ctx.chatOffline
      ) {
        ctx.windows.chat.webContents.reload();
      }
    },
  });

  let quitCleanupDone = false;
  let quitCleanupStarted = false;
  let quitHoldActive = false;

  app.on("open-url", (event, url) => {
    event.preventDefault();
    ctx.windowManager.handleDeepLinkUrl(url);
  });
  app.on("second-instance", (_event, argv) => {
    const link = ctx.extractDeepLinkFromArgv(argv);
    if (link) {
      ctx.windowManager.handleDeepLinkUrl(link.raw);
      return;
    }
    void Promise.resolve(ctx.windowManager.openApp()).then((win) =>
      ctx.windowManager.focusMainWindow(win),
    );
  });
  app.on("activate", () => void ctx.windowManager.openApp());
  app.on("window-all-closed", () => {
    /* 常驻托盘 */
  });
  app.on("before-quit", (event) => {
    ctx.quitting = true;
    ctx.windowManager.persistActiveChatWindowBoundsNow();
    if (quitCleanupDone) {
      ctx.config?.flushSync?.();
      ctx.config?.flushAuditSync?.();
      return;
    }
    if (quitCleanupStarted) {
      event.preventDefault();
      return;
    }
    quitCleanupStarted = true;
    ctx.windowManager.disposePrewarmedChatWindow();
    ctx.updateController.stopTimersForQuit();
    try {
      globalShortcut?.unregisterAll?.();
    } catch {}
    ctx.agent?.stop();
    if (ctx.activeVpsDeploy) {
      try {
        ctx.activeVpsDeploy.cancel();
      } catch {}
      ctx.activeVpsDeploy = null;
    }
    ctx.disposeResidentWinHelper();
    const outcome = ctx.updater?.installOnQuit();
    if (outcome && outcome !== "hold") {
      ctx.config?.appendAudit({
        at: new Date().toISOString(),
        actor: "本机",
        operation: "update_install",
        outcome: "succeeded",
        summary: `${ctx.updater.state.fullInstall ? "退出时重新安装" : "退出时安装"} ${ctx.updater.state.version || ""}`,
      });
    }
    if (outcome === "hold") {
      quitHoldActive = true;
      event.preventDefault();
      void runAsyncQuitCleanup(ctx).finally(() => {
        ctx.config?.flushSync?.();
        ctx.config?.flushAuditSync?.();
        quitCleanupDone = true;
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
    event.preventDefault();
    void runAsyncQuitCleanup(ctx).finally(() => {
      ctx.config?.flushSync?.();
      ctx.config?.flushAuditSync?.();
      quitCleanupDone = true;
      if (!quitHoldActive) app.quit();
    });
  });

  app.whenReady().then(() => {
    ctx.refreshEgressPolicy();
    ctx.ensureSessionConfigured(ctx.PARTITION);
    setupMacApplicationMenu(ctx);

    const onWake = (reason) => {
      ctx.sshTunnelManager?.reconnectNow?.();
      ctx.agent?.reconnectNow();
      if (ctx.updater) {
        void ctx.updater.nudge({
          reason,
          minGapMs: ctx.getUpdaterMod().DEFAULT_WAKE_GAP_MS,
        });
      }
    };
    powerMonitor.on("resume", () => onWake("resume"));
    powerMonitor.on("unlock-screen", () => onWake("unlock"));

    const userDataDir = app.getPath("userData");
    ctx.config = createConfig({
      dir: userDataDir,
      safeStorage,
      asyncSave: true,
      initialConfig: desktopPrefs.takeBootstrapRawConfig(userDataDir),
    });
    ctx.refreshEgressPolicy();
    ctx.ensureSessionConfigured(ctx.activePartition());
    ctx.config.onChange(() => ctx.refreshEgressPolicy());

    const appearance = ctx.config.peek().appearance || {};
    nativeTheme.themeSource =
      typeof appearance.dark === "boolean"
        ? appearance.dark
          ? "dark"
          : "light"
        : "system";
    nativeTheme.on("updated", () => {
      const cur = ctx.config?.peek?.()?.appearance || {};
      if (cur.dark === null || cur.dark === undefined) {
        ctx.windowManager.refreshWindowBackgrounds(cur);
        ctx.windowManager.broadcast("appearance");
      }
    });

    registerIpc(ctx);

    try {
      globalShortcut?.register?.("Alt+Space", () => {
        void Promise.resolve(ctx.windowManager.openApp()).then((win) => {
          if (win && !win.isDestroyed()) {
            win.show();
            win.focus();
            win.webContents
              .executeJavaScript(
                'window.dispatchEvent(new CustomEvent("chisabot-spotlight"))',
              )
              .catch(() => {});
          }
        });
      });
    } catch {}

    setTimeout(() => {
      void ctx.shellShortcuts.refreshShellIfChanged().catch(() => {});
    }, 3000).unref();

    ctx.trayController.initTray();

    const initialCfg = ctx.config.peek();
    const activeProfile = ctx.config.getActiveProfile();
    const shouldOpen =
      Boolean(ctx.pendingDeepLink) || (!ctx.HIDDEN && !initialCfg.startHidden);
    if (activeProfile?.kind === "local") {
      void ctx.profileOrchestrator
        .startLocalMode({ openWindow: false })
        .then(() => {
          if (ctx.pendingDeepLink) {
            void ctx.windowManager.openApp(ctx.pendingDeepLink.pathname);
          } else if (shouldOpen) {
            ctx.windowManager.openChat();
          }
        })
        .catch((error) => {
          if (shouldOpen) {
            ctx.windowManager.openOfflineLauncher({
              targetName: "本地模式",
              reason: error?.message || "内置本地服务启动失败。",
            });
          }
        });
    } else if (activeProfile?.kind === "cloud-ssh") {
      void ctx.profileOrchestrator
        .activateSshProfile(activeProfile)
        .then(() => {
          if (ctx.pendingDeepLink) {
            void ctx.windowManager.openApp(ctx.pendingDeepLink.pathname);
          } else if (shouldOpen) {
            ctx.windowManager.openChat();
          }
        })
        .catch((error) => {
          if (shouldOpen) {
            ctx.windowManager.openOfflineLauncher({
              targetName:
                activeProfile.name || activeProfile.ssh?.host || "SSH 隧道",
              reason: error?.message
                ? `SSH 隧道连接失败：${error.message}`
                : "SSH 隧道连接失败。",
            });
          }
        });
    } else if (initialCfg.serverUrl) {
      if (ctx.config.getToken()) ctx.profileOrchestrator.startAgent();
      else void ctx.profileOrchestrator.repairDevice();
      if (ctx.pendingDeepLink) {
        void ctx.windowManager.openApp(ctx.pendingDeepLink.pathname);
      } else if (!ctx.HIDDEN && !initialCfg.startHidden) {
        void ctx.windowManager.openApp();
      }
    } else {
      ctx.windowManager.openLogin({ mode: "choose" });
    }

    setTimeout(() => {
      const startDeferred = () => {
        try {
          ctx.updateController.ensureUpdaterStarted();
        } catch {}
      };
      if (process.platform === "darwin" && app.isPackaged) {
        void ctx
          .getUpdaterMod()
          .probeStableMacSignatureAsync({ execPath: process.execPath })
          .catch(() => false)
          .finally(startDeferred);
        return;
      }
      startDeferred();
    }, 1500).unref();
  });
}

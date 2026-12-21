"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const desktopPrefs = require("../src/desktop-prefs");
const windowChrome = require("../src/window-chrome");
const { createWindowManager } = require("../src/main/window-manager");
const { registerIpc } = require("../src/main/ipc-router");
const { createProfileOrchestrator } = require("../src/main/profile-orchestrator");
const { createUpdateController } = require("../src/main/update-controller");

function createTestHarness({ loadUrlBehavior } = {}) {
  const createdWindows = [];
  const diagnostics = [];
  const openedExternal = [];
  const menuPopups = [];
  const messageBoxes = [];
  let messageBoxSyncResult = 0;
  let messageBoxSyncCalls = 0;
  let appHideCalls = 0;

  class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts || {};
      this.visible = false;
      this.focused = false;
      this.destroyed = false;
      this.bounds = {
        x: this.opts.x || 0,
        y: this.opts.y || 0,
        width: this.opts.width || 800,
        height: this.opts.height || 600,
      };
      this.contentChromeDelta = 0;
      this.showShrinkDelta = 0;
      this.contentSizeCalls = [];
      this.listeners = new Map();
      this.webListeners = new Map();
      this.windowOpenHandler = null;
      this.sent = [];
      this.loadedFile = null;
      this.loadedUrls = [];
      this.currentUrl = "";
      this.loadingMainFrame = false;
      this.replacedMisspelling = [];
      this.webContents = {
        session: this.opts.webPreferences?.session || defaultSession,
        send: (channel, payload) => this.sent.push({ channel, payload }),
        getURL: () =>
          this.currentUrl || this.loadedUrls.at(-1) || "https://chisa.example/",
        isLoadingMainFrame: () => this.loadingMainFrame,
        on: (event, fn) => {
          if (!this.webListeners.has(event)) this.webListeners.set(event, []);
          this.webListeners.get(event).push(fn);
        },
        once: (event, fn) => {
          const wrapped = (...args) => {
            this.webListeners.set(
              event,
              (this.webListeners.get(event) || []).filter((e) => e !== wrapped),
            );
            fn(...args);
          };
          this.webContents.on(event, wrapped);
        },
        emit: (event, ...args) => {
          for (const fn of [...(this.webListeners.get(event) || [])]) {
            fn(...args);
          }
        },
        setWindowOpenHandler: (fn) => {
          this.windowOpenHandler = fn;
        },
        replaceMisspelling: (word) => {
          this.replacedMisspelling.push(word);
        },
      };
      createdWindows.push(this);
    }
    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    }
    once(event, fn) {
      const wrapped = (...args) => {
        this.removeListener(event, wrapped);
        fn(...args);
      };
      this.on(event, wrapped);
    }
    removeListener(event, fn) {
      this.listeners.set(
        event,
        (this.listeners.get(event) || []).filter((entry) => entry !== fn),
      );
    }
    emit(event, ...args) {
      for (const fn of [...(this.listeners.get(event) || [])]) fn(...args);
    }
    loadFile(filePath) {
      this.loadedFile = filePath;
    }
    async loadURL(url) {
      if (typeof loadUrlBehavior === "function") {
        return loadUrlBehavior(this, url);
      }
      this.loadedUrls.push(url);
      this.currentUrl = url;
    }
    static fromWebContents(wc) {
      return createdWindows.find((win) => win.webContents === wc) || null;
    }
    getBounds() {
      return this.bounds;
    }
    getContentBounds() {
      return {
        x: this.bounds.x,
        y: this.bounds.y,
        width: this.bounds.width,
        height: Math.max(0, this.bounds.height - this.contentChromeDelta),
      };
    }
    setBounds(bounds) {
      this.bounds = { ...bounds };
    }
    setContentSize(width, height) {
      this.contentSizeCalls.push({ width, height });
      this.bounds = {
        ...this.bounds,
        width,
        height: height + this.contentChromeDelta,
      };
    }
    setMenu() {}
    setTitle() {}
    setMinimumSize() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBackgroundColor() {}
    isMaximized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    isMinimized() {
      return false;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return this.focused;
    }
    show() {
      if (!this.visible && this.showShrinkDelta > 0) {
        this.bounds = {
          ...this.bounds,
          height: Math.max(0, this.bounds.height - this.showShrinkDelta),
        };
      }
      this.visible = true;
    }
    showInactive() {
      this.show();
    }
    flashFrame() {}
    hide() {
      this.visible = false;
      this.focused = false;
    }
    focus() {
      this.focused = true;
    }
    blur() {
      this.focused = false;
    }
    moveTop() {}
    close() {
      this.destroy();
      this.emit("closed");
    }
    destroy() {
      this.destroyed = true;
    }
    isDestroyed() {
      return this.destroyed;
    }
  }

  const defaultSession = {
    clearStorageData: async () => {},
    cookies: { get: async () => [], set: async () => {}, flushStore: async () => {} },
    setSpellCheckerEnabled: () => {},
  };

  const ipcHandlers = new Map();
  const ipcListeners = new Map();
  const configState = {
    serverUrl: "https://chisa.example",
    appearance: { dark: false, theme: "sky", material: "glass", canvas: "pure" },
    spellcheck: true,
    forceLocalApproval: true,
    localPaused: false,
    autoUpdate: true,
    dismissedUpdateVersion: "",
  };
  const profiles = [
    { id: "local", kind: "local", name: "本机运行" },
    {
      id: "cloud-1",
      kind: "cloud-https",
      name: "Cloud",
      serverUrl: "https://cloud.example",
    },
  ];
  let token = "tok-123";

  const ctx = {
    electron: {
      app: {
        isReady: () => true,
        isPackaged: true,
        getPath: () => "/tmp/chisabot-test",
        hide: () => {
          appHideCalls += 1;
        },
      },
      BrowserWindow: FakeBrowserWindow,
      Menu: {
        buildFromTemplate: (template) => ({
          popup: (opts) => menuPopups.push({ template, opts }),
        }),
      },
      Notification: { isSupported: () => false },
      clipboard: {
        readText: () => "",
        writeText: () => {},
      },
      dialog: {
        showMessageBox: async (win, opts) => {
          messageBoxes.push({ win, opts });
          return { response: 0 };
        },
        showMessageBoxSync: () => {
          messageBoxSyncCalls += 1;
          return messageBoxSyncResult;
        },
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      ipcMain: {
        handle: (ch, fn) => ipcHandlers.set(ch, fn),
        on: (ch, fn) => ipcListeners.set(ch, fn),
      },
      nativeTheme: { shouldUseDarkColors: false },
      screen: {
        getDisplayMatching: () => ({
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        }),
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        }),
        getPrimaryDisplay: () => ({
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        }),
        getAllDisplays: () => [
          { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
        ],
      },
      session: {
        fromPartition: () => defaultSession,
      },
      shell: {
        openExternal: async (url) => {
          openedExternal.push(url);
        },
      },
      systemPreferences: {},
    },
    deps: {
      desktopPrefs,
      windowChrome: {
        loginWindowOptions: () => ({}),
        appWindowOptions: windowChrome.appWindowOptions,
        dialogWindowOptions: () => ({}),
        updateWindowOptions: () => ({}),
        frameQuery: () => ({}),
        fitHeight: windowChrome.fitHeight,
      },
      windowBounds: {
        resolveInitialChatBounds: () => ({
          width: 1280,
          height: 840,
          minWidth: 380,
          minHeight: 560,
          maximized: false,
          restored: false,
        }),
        attachChatWindowBoundsTracker: () => ({
          markRevealed: () => {},
          refreshSnapshot: () => {},
          flushNow: () => {},
          dispose: () => {},
        }),
      },
      animateWindowBounds: () => {},
      createCompactController: () => ({
        watch: () => {},
        isCompact: () => false,
        isTransitioning: () => false,
      }),
      auth: {
        logoutSession: async () => true,
        unenroll: async () => true,
      },
      ensureEnrolled: async () => ({ status: "enrolled", message: "ok" }),
      voiceAudio: { registerVoiceAudioIpc: () => {} },
      buildConfig: {
        resolveManualDownloadUrl: () => "https://releases.chisabot.com/latest",
        resolveFeedDetail: () => ({
          url: "https://releases.chisabot.com/mac/",
          source: "build",
        }),
        resolveFeed: () => "https://releases.chisabot.com/mac/",
      },
    },
    BUILD: {},
    FRAME: "dwm",
    ROOT_DIR: path.resolve(__dirname, "../src"),
    UI: path.resolve(__dirname, "../src/ui"),
    UI_URL: `file://${path.resolve(__dirname, "../src/ui")}`,
    WINDOW_ICON: "",
    PARTITION: "persist:chisabot",
    SHELL_HASH: "shell-v1",
    CLIENT_HASH: "client-v1",
    pkg: { version: "0.1.225", productName: "ChisaBot", build: {} },
    windows: {
      login: null,
      chat: null,
      settings: null,
      vpsWizard: null,
      quickAsk: null,
    },
    approvalQueue: [],
    approvalWindow: null,
    currentApproval: null,
    confirmQueue: [],
    confirmCurrent: null,
    confirmWindow: null,
    chatOffline: false,
    chatDomReady: true,
    pendingDeepLink: null,
    pendingQuickAskPrompt: null,
    quitting: false,
    configuredPartitions: new Set(),
    localWeb: {
      statusFor: () => ({ mode: "remote" }),
      probeVersion: async () => null,
    },
    config: {
      peek: () => configState,
      get: () => configState,
      set: (patch) => Object.assign(configState, patch),
      appendAudit: () => {},
      getActiveProfile: () => profiles[1],
      listProfiles: () => profiles,
      getToken: () => token,
      setToken: (next) => {
        token = next;
      },
      tokenProtected: () => true,
      encryptionBackend: () => "keychain",
    },
    diagnosticsLog: {
      record: (entry) => diagnostics.push(entry),
    },
    activePartition: () => "persist:chisabot",
    ensureSessionConfigured: () => defaultSession,
    hasConfiguredEnvironment: () => true,
    serverOrigin: () => "https://chisa.example",
    isServerUrl: (url) => {
      try {
        return new URL(url).origin === "https://chisa.example";
      } catch {
        return false;
      }
    },
    refreshEgressPolicy: () => {},
    cookieHeaderFor: async () => "",
    netFetch: async () => ({ ok: true }),
    loopbackFetch: async () => ({ ok: true }),
    trayController: {
      refreshTray: () => {},
      statusText: () => "在线",
      listProfilesForUi: () => ({ activeProfileId: "cloud-1", profiles }),
    },
    updateController: {
      updateWindowBackground: () => "#ffffff",
      ensureUpdaterStarted: () => null,
      openUpdateWindow: () => true,
      clearDismissedVersion: () => {},
    },
  };

  const wm = createWindowManager(ctx);
  ctx.windowManager = wm;
  const po = createProfileOrchestrator(ctx);
  ctx.profileOrchestrator = po;
  registerIpc(ctx);

  const eventFor = (win) => ({
    sender: win.webContents,
    senderFrame: { parent: null, url: win.webContents.getURL() },
  });

  return {
    ctx,
    wm,
    po,
    ipcHandlers,
    ipcListeners,
    createdWindows,
    diagnostics,
    openedExternal,
    menuPopups,
    messageBoxes,
    eventFor,
    setMessageBoxSyncResult: (val) => {
      messageBoxSyncResult = val;
    },
    getMessageBoxSyncCalls: () => messageBoxSyncCalls,
    getAppHideCalls: () => appHideCalls,
  };
}

describe("desktop settings window lifecycle, multi-window sync & modal parenting", () => {
  it("destroys zombie settings window when initial loadURL is aborted by will-redirect, and still fires sessionExpired on /login redirect", async () => {
    let mode = "workspace";
    const h = createTestHarness({
      loadUrlBehavior: async (win, url) => {
        if (mode === "workspace") {
          win.currentUrl = "";
          let prevented = false;
          win.webContents.emit(
            "will-redirect",
            {
              preventDefault: () => {
                prevented = true;
              },
            },
            "https://chisa.example/",
            false,
            true,
          );
          assert.equal(prevented, true);
          const err = new Error("ERR_ABORTED");
          err.code = "ERR_ABORTED";
          throw err;
        }
        if (mode === "login") {
          win.currentUrl = "";
          win.webContents.emit(
            "will-redirect",
            { preventDefault: () => {} },
            "https://chisa.example/login",
            false,
            true,
          );
          const err = new Error("ERR_ABORTED");
          err.code = "ERR_ABORTED";
          throw err;
        }
        win.loadedUrls.push(url);
        win.currentUrl = url;
      },
    });

    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.show();
    h.ctx.windows.chat = chat;

    // 1) Initial load redirects to workspace -> ERR_ABORTED -> must destroy zombie window
    assert.equal(h.wm.openSettings("/admin/models"), true);
    const first = h.ctx.windows.settings;
    assert.ok(first);
    await new Promise((r) => setImmediate(r));
    assert.equal(first.isDestroyed(), true);
    assert.equal(h.ctx.windows.settings, null);
    assert.equal(h.messageBoxes.length, 0);
    assert.equal(chat.sent.at(-1)?.channel, "window:navigate");
    assert.equal(chat.sent.at(-1)?.payload, "/");

    // 2) Subsequent openSettings creates a healthy fresh window
    mode = "ok";
    assert.equal(h.wm.openSettings("/settings/general"), true);
    const second = h.ctx.windows.settings;
    assert.notEqual(second, first);
    assert.equal(second.isDestroyed(), false);
    assert.equal(second.currentUrl, "https://chisa.example/settings/general");
    second.close();

    // 3) Initial load redirects to /login -> ERR_ABORTED destroys settings AND sessionExpired still triggers
    mode = "login";
    assert.equal(h.wm.openSettings("/settings/devices"), true);
    const third = h.ctx.windows.settings;
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(third.isDestroyed(), true);
    assert.equal(h.ctx.windows.settings, null);
    assert.equal(chat.isDestroyed(), true);
    assert.ok(h.ctx.windows.login);
  });

  it("reveals settings via fallback timer, cleans up on render-process-gone, ignores subframe redirects, and provides context menu", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = createTestHarness();
    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.show();
    h.ctx.windows.chat = chat;

    assert.equal(h.wm.openSettings("/settings/devices"), true);
    const settings = h.ctx.windows.settings;
    assert.equal(settings.visible, false);

    // Fallback timer reveals settings if ready-to-show never fires
    t.mock.timers.tick(1500);
    assert.equal(settings.visible, true);
    assert.equal(settings.focused, true);

    // Subframe will-redirect must be ignored
    let subframePrevented = false;
    settings.webContents.emit(
      "will-redirect",
      {
        preventDefault: () => {
          subframePrevented = true;
        },
      },
      "https://external.example/embed",
      false,
      false,
    );
    assert.equal(subframePrevented, false);
    assert.deepEqual(h.openedExternal, []);

    // Context menu handler works for copy/paste/spellcheck
    settings.webContents.emit("context-menu", {}, {
      isEditable: true,
      selectionText: "hello",
      misspelledWord: "helo",
      dictionarySuggestions: ["hello"],
      editFlags: {
        canCut: true,
        canCopy: true,
        canPaste: true,
        canSelectAll: true,
      },
    });
    assert.equal(h.menuPopups.length, 1);
    assert.equal(h.menuPopups[0].opts.window, settings);

    // render-process-gone destroys settings and records diagnostics so next openSettings creates a new one
    settings.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    assert.equal(settings.isDestroyed(), true);
    assert.equal(h.ctx.windows.settings, null);
    assert.equal(h.diagnostics.at(-1)?.event, "settings_render_process_gone");

    assert.equal(h.wm.openSettings("/settings/devices"), true);
    assert.notEqual(h.ctx.windows.settings, settings);
    t.mock.timers.reset();
  });

  it("delivers pc:update-progress to visible settings window even when chat is hidden", () => {
    const h = createTestHarness();
    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.hide();
    h.ctx.windows.chat = chat;

    const settings = new h.ctx.electron.BrowserWindow({});
    settings.currentUrl = "https://chisa.example/settings/devices";
    settings.show();
    h.ctx.windows.settings = settings;

    let capturedOnState = null;
    const fakeUpdater = {
      state: {
        status: "downloading",
        version: "0.1.226",
        percent: 42,
        transferred: 4200,
        total: 10000,
        bytesPerSecond: 1000,
      },
      schedule: () => {},
      stop: () => {},
    };
    h.ctx.getUpdaterMod = () => ({
      createUpdater: (opts) => {
        capturedOnState = opts.onState;
        return fakeUpdater;
      },
    });

    const uc = createUpdateController(h.ctx);
    uc.ensureUpdaterStarted();
    assert.equal(typeof capturedOnState, "function");

    capturedOnState(fakeUpdater.state);
    assert.equal(chat.sent.length, 0);
    assert.equal(settings.sent.length, 1);
    assert.equal(settings.sent[0].channel, "pc:update-progress");
    assert.equal(settings.sent[0].payload.percent, 42);

    // When both chat and settings are visible, both receive updates
    chat.show();
    fakeUpdater.state = { status: "downloaded", version: "0.1.226", percent: 100 };
    capturedOnState(fakeUpdater.state);
    assert.equal(chat.sent.at(-1)?.channel, "pc:update-progress");
    assert.equal(chat.sent.at(-1)?.payload.status, "downloaded");
    assert.equal(settings.sent.at(-1)?.channel, "pc:update-progress");
    assert.equal(settings.sent.at(-1)?.payload.status, "downloaded");
  });

  it("parents confirmLocal modal dialogs to settings when triggered from settings, and falls back to chat otherwise", async () => {
    const h = createTestHarness();
    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.show();
    h.ctx.windows.chat = chat;

    assert.equal(h.wm.openSettings("/settings/devices"), true);
    const settings = h.ctx.windows.settings;
    settings.show();

    // 1) pc:set disabling forceLocalApproval from settings attaches confirm modal to settings
    const setPromise = h.ipcHandlers.get("pc:set")(h.eventFor(settings), {
      forceLocalApproval: false,
    });
    assert.ok(h.ctx.confirmWindow);
    assert.equal(h.ctx.confirmWindow.opts.parent, settings);
    assert.equal(h.ctx.confirmWindow.opts.modal, true);
    h.ctx.confirmWindow.close();
    await setPromise;

    // 2) pc:logout from settings attaches confirm modal to settings
    const logoutPromise = h.ipcHandlers.get("pc:logout")(h.eventFor(settings));
    assert.ok(h.ctx.confirmWindow);
    assert.equal(h.ctx.confirmWindow.opts.parent, settings);
    assert.equal(h.ctx.confirmWindow.opts.modal, true);
    h.ctx.confirmWindow.close();
    await logoutPromise;

    // 3) Direct confirmLocal (e.g. from acceptFullAccess WS push) attaches to settings when settings is focused
    settings.focus();
    const focusedSettingsPromise = h.wm.confirmLocal({
      title: "full access",
      description: "desc",
      confirmLabel: "allow",
    });
    assert.ok(h.ctx.confirmWindow);
    assert.equal(h.ctx.confirmWindow.opts.parent, settings);
    assert.equal(h.ctx.confirmWindow.opts.modal, true);
    h.ctx.confirmWindow.close();
    await focusedSettingsPromise;

    // 4) Direct confirmLocal falls back to chat when settings is unfocused and chat is visible
    settings.blur();
    const fallbackPromise = h.wm.confirmLocal({
      title: "test",
      description: "desc",
      confirmLabel: "ok",
    });
    assert.ok(h.ctx.confirmWindow);
    assert.equal(h.ctx.confirmWindow.opts.parent, chat);
    assert.equal(h.ctx.confirmWindow.opts.modal, true);
    h.ctx.confirmWindow.close();
    await fallbackPromise;

    // 5) Direct confirmLocal falls back to visible settings when chat is hidden
    chat.hide();
    const hiddenChatPromise = h.wm.confirmLocal({
      title: "hidden chat",
      description: "desc",
      confirmLabel: "ok",
    });
    assert.ok(h.ctx.confirmWindow);
    assert.equal(h.ctx.confirmWindow.opts.parent, settings);
    assert.equal(h.ctx.confirmWindow.opts.modal, true);
    h.ctx.confirmWindow.close();
    await hiddenChatPromise;
  });

  it("supports /onboarding and /sign-in in workspacePath and restores settings URL on did-navigate-in-page escape", () => {
    const h = createTestHarness();
    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.show();
    h.ctx.windows.chat = chat;

    assert.equal(h.wm.openSettings("/settings/devices"), true);
    const settings = h.ctx.windows.settings;
    settings.webContents.emit("did-finish-load");

    const openWorkspace = h.ipcHandlers.get("window:open-workspace");
    assert.equal(openWorkspace(h.eventFor(settings), "/onboarding"), true);
    assert.equal(chat.sent.at(-1)?.payload, "/onboarding");
    assert.equal(openWorkspace(h.eventFor(settings), "/sign-in/req-1"), true);
    assert.equal(chat.sent.at(-1)?.payload, "/sign-in/req-1");

    // Simulate in-page escape to a non-settings URL inside settings window
    settings.currentUrl = "https://chisa.example/channel/42";
    settings.webContents.emit(
      "did-navigate-in-page",
      {},
      "https://chisa.example/channel/42",
      true,
    );
    assert.equal(chat.sent.at(-1)?.payload, "/channel/42");
    assert.equal(settings.sent.at(-1)?.channel, "window:navigate");
    assert.equal(settings.sent.at(-1)?.payload, "/settings/devices");
  });

  it("keeps macOS settings window visible when dismissing quick-ask while chat is hidden", () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const h = createTestHarness();
      const chat = new h.ctx.electron.BrowserWindow({});
      chat.currentUrl = "https://chisa.example/channel/1";
      chat.hide();
      h.ctx.windows.chat = chat;

      assert.equal(h.wm.openSettings("/settings"), true);
      const settings = h.ctx.windows.settings;
      settings.show();

      h.wm.showQuickAsk();
      h.wm.hideQuickAsk();
      assert.equal(h.getAppHideCalls(), 0);

      // Once settings is also hidden, dismissing quick-ask may hide the app
      settings.hide();
      h.wm.showQuickAsk();
      h.wm.hideQuickAsk();
      assert.equal(h.getAppHideCalls(), 1);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("allows settings unload without prompting during app quit, and prompts normally when not quitting", () => {
    const h = createTestHarness();
    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.show();
    h.ctx.windows.chat = chat;

    assert.equal(h.wm.openSettings("/settings/instructions"), true);
    const settings = h.ctx.windows.settings;

    // Normal close with choice 0 ("继续编辑") keeps window open
    h.setMessageBoxSyncResult(0);
    let prevented = false;
    settings.webContents.emit("will-prevent-unload", {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(h.getMessageBoxSyncCalls(), 1);
    assert.equal(prevented, false);

    // During quit (ctx.quitting === true), allow unload immediately without blocking quit
    h.ctx.quitting = true;
    settings.webContents.emit("will-prevent-unload", {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(h.getMessageBoxSyncCalls(), 1);
    assert.equal(prevented, true);
  });

  it("creates the settings window frameless with a rounded shell and broadcasts maximize state changes", () => {
    const h = createTestHarness();
    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.show();
    h.ctx.windows.chat = chat;

    assert.equal(h.wm.openSettings("/settings"), true);
    const settings = h.ctx.windows.settings;
    assert.ok(settings);
    assert.equal(settings.opts.frame, false);
    assert.equal(settings.opts.transparent, false);
    assert.equal(settings.opts.hasShadow, true);
    if (process.platform === "darwin") {
      assert.equal(settings.opts.titleBarStyle, "hiddenInset");
    } else {
      assert.equal(settings.opts.thickFrame, true);
      assert.equal(settings.opts.roundedCorners, true);
    }

    let maximized = true;
    settings.isMaximized = () => maximized;
    settings.sent.length = 0;
    settings.emit("maximize");
    assert.deepEqual(settings.sent.at(-1), {
      channel: "window:state",
      payload: { maximized: true, compact: false, transitioning: false },
    });
    maximized = false;
    settings.emit("unmaximize");
    assert.deepEqual(settings.sent.at(-1), {
      channel: "window:state",
      payload: { maximized: false, compact: false, transitioning: false },
    });
    settings.close();
  });

  it("intercepts settings URLs with explicit default ports in chat will-navigate and setWindowOpenHandler", () => {
    const h = createTestHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";

    let navPrevented = false;
    chat.webContents.emit(
      "will-navigate",
      {
        preventDefault: () => {
          navPrevented = true;
        },
      },
      "https://chisa.example:443/settings/models?open=1#find=chat",
    );
    assert.equal(navPrevented, true);
    assert.ok(h.ctx.windows.settings);
    assert.equal(
      h.ctx.windows.settings.loadedUrls.at(-1),
      "https://chisa.example/settings/models?open=1#find=chat",
    );

    const openResult = chat.windowOpenHandler({
      url: "https://chisa.example:443/settings/devices?pair=1",
    });
    assert.deepEqual(openResult, { action: "deny" });
    assert.equal(
      h.ctx.windows.settings.sent.at(-1)?.payload,
      "/settings/devices?pair=1",
    );
  });

  it("re-syncs dialog:fit content height after macOS modal sheet show() shrink and respects chrome delta", async () => {
    const { pathToFileURL } = require("node:url");
    const h = createTestHarness();
    const chat = new h.ctx.electron.BrowserWindow({});
    chat.currentUrl = "https://chisa.example/channel/1";
    chat.show();
    h.ctx.windows.chat = chat;

    // 1) confirmLocal modal sheet: simulate macOS beginSheet stripping 32px on show()
    const confirmPromise = h.wm.confirmLocal({
      title: "关闭高风险操作的本机确认？",
      description: "测试长文案弹窗高度不会裁剪底部按钮。",
      confirmLabel: "仍然关闭",
      parent: chat,
    });
    const confirmWin = h.ctx.confirmWindow;
    assert.ok(confirmWin);
    confirmWin.showShrinkDelta = 32;

    const fitHandler = h.ipcHandlers.get("dialog:fit");
    const confirmEvent = {
      sender: confirmWin.webContents,
      senderFrame: {
        parent: null,
        url: pathToFileURL(path.join(h.ctx.UI, "confirm.html")).href,
      },
    };
    assert.equal(fitHandler(confirmEvent, { height: 185 }), true);
    assert.equal(confirmWin.isVisible(), true);
    assert.equal(confirmWin.getContentBounds().height, 185);
    assert.deepEqual(confirmWin.contentSizeCalls, [{ width: 440, height: 185 }]);
    confirmWin.close();
    await confirmPromise;

    // 2) approvalWindow with non-zero outer/content chrome delta keeps bottom anchor and full content height
    const approvalPromise = h.wm.askApproval({
      id: "apr-1",
      botName: "助手",
      operation: "shell",
      summary: "ls -la",
    });
    const approvalWin = h.ctx.approvalWindow;
    assert.ok(approvalWin);
    approvalWin.contentChromeDelta = 12;
    const initialBottom = approvalWin.getBounds().y + approvalWin.getBounds().height;

    const approvalEvent = {
      sender: approvalWin.webContents,
      senderFrame: {
        parent: null,
        url: pathToFileURL(path.join(h.ctx.UI, "approval.html")).href,
      },
    };
    assert.equal(fitHandler(approvalEvent, { height: 214 }), true);
    assert.equal(approvalWin.getContentBounds().height, 214);
    assert.equal(approvalWin.getBounds().height, 226);
    assert.equal(
      approvalWin.getBounds().y + approvalWin.getBounds().height,
      initialBottom,
    );
    approvalWin.close();
    await approvalPromise;
  });
});

"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const desktopPrefs = require("../src/desktop-prefs");
const windowChrome = require("../src/window-chrome");
const {
  META_NAME,
  MANIFEST_NAME,
  createLocalWebController,
} = require("../src/local-web");
const { createWindowManager } = require("../src/main/window-manager");
const { registerIpc } = require("../src/main/ipc-router");

const tempRoots = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness() {
  const createdWindows = [];
  const appEmitter = new EventEmitter();
  const ipcHandlers = new Map();
  const ipcListeners = new Map();

  const defaultSession = {
    clearStorageData: async () => {},
    cookies: { get: async () => [], set: async () => {}, flushStore: async () => {} },
    setSpellCheckerEnabled: () => {},
  };
  const altSession = {
    clearStorageData: async () => {},
    cookies: { get: async () => [], set: async () => {}, flushStore: async () => {} },
    setSpellCheckerEnabled: () => {},
  };
  let activeSession = defaultSession;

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
      this.listeners = new Map();
      this.webListeners = new Map();
      this.sent = [];
      this.loadedFile = null;
      this.loadedUrls = [];
      this.currentUrl = "";
      this.loadingMainFrame = false;
      this.backgroundThrottlingCalls = [];
      this.hideCalls = 0;
      this.showCalls = 0;
      this.destroyCalls = 0;
      this.webContents = {
        session: this.opts.webPreferences?.session || activeSession,
        send: (channel, payload) => this.sent.push({ channel, payload }),
        getURL: () =>
          this.currentUrl || this.loadedUrls.at(-1) || "https://chisa.example/",
        isLoadingMainFrame: () => this.loadingMainFrame,
        setBackgroundThrottling: (enabled) => {
          this.backgroundThrottlingCalls.push(enabled);
        },
        on: (event, fn) => {
          if (!this.webListeners.has(event)) this.webListeners.set(event, []);
          this.webListeners.get(event).push(fn);
        },
        once: (event, fn) => {
          const wrapped = (...args) => {
            this.webContents.removeListener(event, wrapped);
            fn(...args);
          };
          this.webContents.on(event, wrapped);
        },
        removeListener: (event, fn) => {
          this.webListeners.set(
            event,
            (this.webListeners.get(event) || []).filter((entry) => entry !== fn),
          );
        },
        listenerCount: (event) => (this.webListeners.get(event) || []).length,
        emit: (event, ...args) => {
          for (const fn of [...(this.webListeners.get(event) || [])]) {
            fn(...args);
          }
        },
        setWindowOpenHandler: () => {},
        replaceMisspelling: () => {},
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
    listenerCount(event) {
      return (this.listeners.get(event) || []).length;
    }
    emit(event, ...args) {
      for (const fn of [...(this.listeners.get(event) || [])]) fn(...args);
    }
    loadFile(filePath) {
      this.loadedFile = filePath;
    }
    async loadURL(url) {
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
      return { ...this.bounds };
    }
    setBounds(bounds) {
      this.bounds = { ...bounds };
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
      this.showCalls += 1;
      this.visible = true;
    }
    showInactive() {
      this.show();
    }
    flashFrame() {}
    hide() {
      this.hideCalls += 1;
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
      if (this.destroyed) return;
      let prevented = false;
      this.emit("close", {
        preventDefault: () => {
          prevented = true;
        },
      });
      if (prevented) return;
      this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.destroyCalls += 1;
      this.emit("closed");
    }
    isDestroyed() {
      return this.destroyed;
    }
  }

  const configState = {
    serverUrl: "https://chisa.example",
    appearance: { dark: false, theme: "sky", material: "glass", canvas: "pure" },
    spellcheck: true,
    quickAskEnabled: true,
    quickAskShortcut: desktopPrefs.DEFAULT_QUICK_ASK_SHORTCUT,
  };

  const ctx = {
    electron: {
      app: Object.assign(appEmitter, {
        isReady: () => true,
        isPackaged: true,
        getPath: () => "/tmp/chisabot-test",
        hide: () => {},
      }),
      BrowserWindow: FakeBrowserWindow,
      Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
      Notification: { isSupported: () => false },
      clipboard: { readText: () => "", writeText: () => {} },
      dialog: {
        showMessageBox: async () => ({ response: 0 }),
        showMessageBoxSync: () => 0,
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
        fromPartition: () => activeSession,
      },
      shell: { openExternal: async () => {} },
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
      auth: {},
      voiceAudio: { registerVoiceAudioIpc: () => {} },
    },
    BUILD: {},
    FRAME: "dwm",
    ROOT_DIR: path.resolve(__dirname, "../src"),
    UI: path.resolve(__dirname, "../src/ui"),
    UI_URL: `file://${path.resolve(__dirname, "../src/ui")}`,
    WINDOW_ICON: "",
    PARTITION: "persist:chisabot",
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
    localWeb: {
      activeMode: () => "remote",
      statusFor: () => ({ mode: "remote" }),
      probeVersion: async () => null,
    },
    config: {
      peek: () => configState,
      get: () => configState,
      set: (patch) => Object.assign(configState, patch),
      appendAudit: () => {},
      getActiveProfile: () => ({
        id: "cloud-1",
        kind: "cloud-https",
        name: "Cloud",
        serverUrl: "https://chisa.example",
      }),
    },
    diagnosticsLog: { record: () => {} },
    activePartition: () => "persist:chisabot",
    ensureSessionConfigured: () => activeSession,
    hasConfiguredEnvironment: () => true,
    serverOrigin: () => "https://chisa.example",
    isServerUrl: (url) => {
      try {
        return new URL(url).origin === "https://chisa.example";
      } catch {
        return false;
      }
    },
    trayController: {
      refreshTray: () => {},
      listProfilesForUi: () => [],
    },
    profileOrchestrator: {
      publicState: () => ({}),
      webLocalState: () => ({}),
    },
    updateController: {
      updateWindowBackground: () => "#ffffff",
    },
  };

  const wm = createWindowManager(ctx);
  ctx.windowManager = wm;
  registerIpc(ctx);

  const eventFor = (win, urlOverride) => ({
    sender: win.webContents,
    senderFrame: {
      parent: null,
      url: urlOverride || win.webContents.getURL(),
    },
  });

  return {
    ctx,
    wm,
    appEmitter,
    ipcHandlers,
    ipcListeners,
    createdWindows,
    eventFor,
    setActiveSession: (next) => {
      activeSession = next === "alt" ? altSession : defaultSession;
    },
  };
}

describe("desktop smoothness: settings-window hide/reuse & lifecycle", () => {
  it("enables bypassHeatCheck on settings, hides on close for instant reuse, and destroys on session switch or quit", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const h = createHarness();
      const chat = h.wm.openChat();
      chat.currentUrl = "https://chisa.example/channel/1";
      assert.equal(
        chat.opts.webPreferences.v8CacheOptions,
        "bypassHeatCheck",
      );
      assert.equal(chat.opts.frame, false);
      assert.equal(chat.opts.transparent, false);
      if (process.platform === "darwin") {
        assert.equal(chat.opts.titleBarStyle, "hiddenInset");
      } else {
        assert.equal(chat.opts.thickFrame, true);
        assert.equal(chat.opts.roundedCorners, true);
        assert.equal(chat.opts.titleBarStyle, undefined);
      }

      assert.equal(h.wm.openSettings("/settings/models"), true);
      const settings = h.ctx.windows.settings;
      assert.ok(settings);
      assert.equal(
        settings.opts.webPreferences.v8CacheOptions,
        "bypassHeatCheck",
      );

      // Closing settings before quit hides instead of destroying, and suppresses fallback timer
      settings.close();
      assert.equal(settings.isDestroyed(), false);
      assert.equal(settings.isVisible(), false);
      assert.equal(settings.hideCalls, 1);
      assert.equal(h.ctx.windows.settings, settings);

      t.mock.timers.tick(2000);
      assert.equal(settings.isVisible(), false);

      // Subsequent openSettings("/settings") reuses same window instantaneously without reloading
      const loadsBefore = settings.loadedUrls.length;
      const navsBefore = settings.sent.length;
      assert.equal(h.wm.openSettings("/settings"), true);
      assert.equal(h.ctx.windows.settings, settings);
      assert.equal(settings.isVisible(), true);
      assert.equal(settings.loadedUrls.length, loadsBefore);
      assert.equal(settings.sent.length, navsBefore);

      // Navigating to a specific settings subpath reuses same window via window:navigate
      assert.equal(h.wm.openSettings("/settings/devices"), true);
      assert.equal(h.ctx.windows.settings, settings);
      assert.equal(settings.sent.at(-1)?.channel, "window:navigate");
      assert.equal(settings.sent.at(-1)?.payload, "/settings/devices");

      // Hide again, then switch profile/session -> old window is destroyed and fresh one created
      settings.close();
      assert.equal(settings.isDestroyed(), false);
      h.setActiveSession("alt");
      const newChat = new h.ctx.electron.BrowserWindow({});
      newChat.currentUrl = "https://chisa.example/channel/2";
      h.ctx.windows.chat = newChat;

      assert.equal(h.wm.openSettings("/settings/general"), true);
      const nextSettings = h.ctx.windows.settings;
      assert.equal(settings.isDestroyed(), true);
      assert.notEqual(nextSettings, settings);
      assert.equal(nextSettings.isDestroyed(), false);

      // app before-quit destroys the reused settings window
      assert.equal(h.appEmitter.listenerCount("before-quit"), 1);
      h.appEmitter.emit("before-quit");
      assert.equal(nextSettings.isDestroyed(), true);
      assert.equal(h.ctx.windows.settings, null);
      assert.equal(h.appEmitter.listenerCount("before-quit"), 0);

      // When ctx.quitting is true, close() destroys instead of hiding
      const quitChat = new h.ctx.electron.BrowserWindow({});
      quitChat.currentUrl = "https://chisa.example/channel/3";
      h.ctx.windows.chat = quitChat;
      assert.equal(h.wm.openSettings("/settings"), true);
      const quitSettings = h.ctx.windows.settings;
      h.ctx.quitting = true;
      quitSettings.close();
      assert.equal(quitSettings.isDestroyed(), true);
      assert.equal(h.ctx.windows.settings, null);
    } finally {
      t.mock.timers.reset();
    }
  });
});

describe("desktop smoothness: settings-window navigate() Electron 45 race & dedup", () => {
  function listenerSnapshot(win) {
    return {
      finish: win.webContents.listenerCount("did-finish-load"),
      stop: win.webContents.listenerCount("did-stop-loading"),
      fail: win.webContents.listenerCount("did-fail-load"),
      closed: win.listenerCount("closed"),
    };
  }

  function listenerDelta(after, baseline) {
    return {
      finish: after.finish - baseline.finish,
      stop: after.stop - baseline.stop,
      fail: after.fail - baseline.fail,
      closed: after.closed - baseline.closed,
    };
  }

  it("delivers window:navigate once across the did-finish-load -> did-stop-loading Electron 45 race", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";

    assert.equal(h.wm.openSettings("/settings/general"), true);
    const settings = h.ctx.windows.settings;
    const base = listenerSnapshot(settings);

    // Electron 45: did-finish-load fires while isLoadingMainFrame() is still true
    settings.loadingMainFrame = true;
    settings.webContents.emit("did-finish-load");
    assert.equal(h.wm.openSettings("/settings/models"), true);
    assert.equal(settings.sent.length, 0);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });

    // did-stop-loading flushes once and detaches all listeners
    settings.loadingMainFrame = false;
    settings.webContents.emit("did-stop-loading");
    assert.deepEqual(settings.sent, [
      { channel: "window:navigate", payload: "/settings/models" },
    ]);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });

    // Repeated did-stop-loading does not duplicate
    settings.webContents.emit("did-stop-loading");
    assert.equal(settings.sent.length, 1);

    // When navigate() runs BEFORE did-finish-load, did-finish-load flushes once
    // and detaches listeners so did-stop-loading does NOT double-send.
    settings.loadingMainFrame = true;
    assert.equal(h.wm.openSettings("/settings/devices"), true);
    assert.equal(settings.sent.length, 1);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });

    settings.webContents.emit("did-finish-load");
    assert.deepEqual(settings.sent, [
      { channel: "window:navigate", payload: "/settings/models" },
      { channel: "window:navigate", payload: "/settings/devices" },
    ]);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });

    settings.loadingMainFrame = false;
    settings.webContents.emit("did-stop-loading");
    assert.equal(settings.sent.length, 2);
  });

  it("deduplicates rapid navigate calls to the latest URL with zero leaked listeners", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";

    assert.equal(h.wm.openSettings("/settings/general"), true);
    const settings = h.ctx.windows.settings;
    const base = listenerSnapshot(settings);

    settings.loadingMainFrame = true;
    assert.equal(h.wm.openSettings("/settings/models"), true);
    assert.equal(h.wm.openSettings("/settings/devices?tab=usb#top"), true);
    assert.equal(settings.sent.length, 0);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });

    settings.loadingMainFrame = false;
    settings.webContents.emit("did-finish-load");
    settings.webContents.emit("did-stop-loading");
    assert.deepEqual(settings.sent, [
      { channel: "window:navigate", payload: "/settings/devices?tab=usb#top" },
    ]);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });
  });

  it("preserves pending nav on subframe did-fail-load and discards it on main-frame did-fail-load", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";

    assert.equal(h.wm.openSettings("/settings/general"), true);
    const settings = h.ctx.windows.settings;
    const base = listenerSnapshot(settings);

    // Subframe failure keeps pending nav & listeners
    settings.loadingMainFrame = true;
    assert.equal(h.wm.openSettings("/settings/models"), true);
    settings.webContents.emit(
      "did-fail-load",
      {},
      -3,
      "subframe",
      "about:blank",
      false,
    );
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });
    settings.loadingMainFrame = false;
    settings.webContents.emit("did-stop-loading");
    assert.deepEqual(settings.sent, [
      { channel: "window:navigate", payload: "/settings/models" },
    ]);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });

    // Main-frame failure discards pending nav & detaches listeners
    settings.loadingMainFrame = true;
    assert.equal(h.wm.openSettings("/settings/devices"), true);
    settings.webContents.emit(
      "did-fail-load",
      {},
      -6,
      "mainframe",
      "https://chisa.example/settings/devices",
      true,
    );
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });
    settings.loadingMainFrame = false;
    settings.webContents.emit("did-finish-load");
    settings.webContents.emit("did-stop-loading");
    assert.equal(settings.sent.length, 1);
  });

  it("cancels older pending navigation when navigating back to the current URL", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";

    assert.equal(h.wm.openSettings("/settings/general"), true);
    const settings = h.ctx.windows.settings;
    const base = listenerSnapshot(settings);

    settings.loadingMainFrame = true;
    assert.equal(h.wm.openSettings("/settings/models"), true);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });

    assert.equal(h.wm.openSettings("/settings/general"), true);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), base), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });

    settings.loadingMainFrame = false;
    settings.webContents.emit("did-finish-load");
    settings.webContents.emit("did-stop-loading");
    assert.deepEqual(settings.sent, []);
  });

  it("skips flush when current URL left server origin or already reached target, and isolates windows", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";

    assert.equal(h.wm.openSettings("/settings/general"), true);
    const settings = h.ctx.windows.settings;
    const chatBase = listenerSnapshot(chat);
    const settingsBase = listenerSnapshot(settings);

    const openWorkspace = h.ipcHandlers.get("window:open-workspace");
    chat.loadingMainFrame = true;
    settings.loadingMainFrame = true;

    assert.equal(openWorkspace(h.eventFor(settings), "/channel/2"), true);
    assert.equal(h.wm.openSettings("/settings/models"), true);
    assert.deepEqual(listenerDelta(listenerSnapshot(chat), chatBase), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), settingsBase), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });

    // Chat reaches target URL before flush -> skips send and cleans up without affecting settings
    chat.currentUrl = "https://chisa.example/channel/2";
    chat.loadingMainFrame = false;
    chat.webContents.emit("did-stop-loading");
    assert.deepEqual(chat.sent, []);
    assert.deepEqual(listenerDelta(listenerSnapshot(chat), chatBase), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), settingsBase), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });

    // Settings left server origin before flush -> skips send and cleans up
    settings.currentUrl = "https://other.example/error";
    settings.loadingMainFrame = false;
    settings.webContents.emit("did-stop-loading");
    assert.deepEqual(settings.sent, []);
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), settingsBase), {
      finish: 0,
      stop: 0,
      fail: 0,
      closed: 0,
    });
  });

  it("clears pending navigation and listeners cleanly on window close", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";
    const chatPreSettingsClosed = chat.listenerCount("closed");
    assert.equal(h.wm.openSettings("/settings/general"), true);
    const settings = h.ctx.windows.settings;
    const chatBase = listenerSnapshot(chat);
    const settingsBase = listenerSnapshot(settings);

    const openWorkspace = h.ipcHandlers.get("window:open-workspace");
    chat.loadingMainFrame = true;
    settings.loadingMainFrame = true;
    assert.equal(openWorkspace(h.eventFor(settings), "/tasks"), true);
    assert.equal(h.wm.openSettings("/settings/models"), true);
    assert.deepEqual(listenerDelta(listenerSnapshot(chat), chatBase), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });
    assert.deepEqual(listenerDelta(listenerSnapshot(settings), settingsBase), {
      finish: 1,
      stop: 1,
      fail: 1,
      closed: 1,
    });

    // Closing chat destroys both chat and settings and clears pending nav listeners on both
    chat.destroy();
    assert.deepEqual(listenerSnapshot(chat), {
      finish: chatBase.finish,
      stop: chatBase.stop,
      fail: chatBase.fail,
      closed: chatPreSettingsClosed,
    });
    assert.deepEqual(listenerSnapshot(settings), {
      finish: settingsBase.finish,
      stop: settingsBase.stop,
      fail: settingsBase.fail,
      closed: 0,
    });

    chat.webContents.emit("did-finish-load");
    chat.webContents.emit("did-stop-loading");
    settings.webContents.emit("did-finish-load");
    settings.webContents.emit("did-stop-loading");
    assert.deepEqual(chat.sent, []);
    assert.deepEqual(settings.sent, []);
  });

  it("guards navigate() and flushPendingNavigation() when webContents is destroyed before BrowserWindow", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";
    assert.equal(h.wm.openSettings("/settings/general"), true);
    const settings = h.ctx.windows.settings;
    const base = listenerSnapshot(settings);
    const originalIsDestroyed = settings.webContents.isDestroyed;
    const originalGetURL = settings.webContents.getURL;
    const originalIsLoading = settings.webContents.isLoadingMainFrame;

    // 1) Queue pending nav, then tear down webContents while win.isDestroyed() is still false
    settings.loadingMainFrame = true;
    assert.equal(h.wm.openSettings("/settings/models"), true);
    assert.equal(settings.listenerCount("closed"), base.closed + 1);

    let wcDestroyed = true;
    settings.webContents.isDestroyed = () => wcDestroyed;
    settings.webContents.getURL = () => {
      throw new TypeError("Object has been destroyed");
    };
    settings.webContents.isLoadingMainFrame = () => {
      throw new TypeError("Object has been destroyed");
    };

    assert.equal(settings.isDestroyed(), false);
    assert.doesNotThrow(() => settings.webContents.emit("did-stop-loading"));
    assert.deepEqual(settings.sent, []);
    assert.equal(settings.listenerCount("closed"), base.closed);

    // 2) Direct navigate() with already-destroyed webContents does not throw or send
    assert.doesNotThrow(() => h.wm.openSettings("/settings/devices"));
    assert.deepEqual(settings.sent, []);
    assert.equal(settings.listenerCount("closed"), base.closed);

    // 3) Direct navigate() clears stale pending nav when webContents becomes destroyed mid-load
    wcDestroyed = false;
    settings.webContents.isDestroyed = originalIsDestroyed;
    settings.webContents.getURL = originalGetURL;
    settings.webContents.isLoadingMainFrame = originalIsLoading;
    settings.loadingMainFrame = true;
    assert.equal(h.wm.openSettings("/settings/models"), true);
    assert.equal(settings.listenerCount("closed"), base.closed + 1);

    settings.webContents.isDestroyed = () => true;
    settings.webContents.getURL = () => {
      throw new TypeError("Object has been destroyed");
    };
    settings.webContents.isLoadingMainFrame = () => {
      throw new TypeError("Object has been destroyed");
    };
    assert.doesNotThrow(() => h.wm.openSettings("/settings/devices"));
    assert.deepEqual(settings.sent, []);
    assert.equal(settings.listenerCount("closed"), base.closed);
  });
});

describe("desktop smoothness: streaming backgroundThrottling & showAfterFit", () => {
  it("toggles backgroundThrottling via async pc:streaming-active with validation and lifecycle resets", () => {
    const h = createHarness();
    const chat = h.wm.openChat();
    chat.currentUrl = "https://chisa.example/channel/1";
    const handler = h.ipcHandlers.get("pc:streaming-active");
    assert.equal(typeof handler, "function");

    // Non-boolean payloads rejected safely
    assert.equal(handler(h.eventFor(chat), "true"), false);
    assert.equal(handler(h.eventFor(chat), 1), false);
    assert.deepEqual(chat.backgroundThrottlingCalls, []);

    // Settings window cannot toggle chat background throttling
    assert.equal(h.wm.openSettings("/settings"), true);
    const settings = h.ctx.windows.settings;
    assert.equal(handler(h.eventFor(settings), true), false);
    assert.deepEqual(chat.backgroundThrottlingCalls, []);

    // Valid server-page calls toggle and deduplicate
    assert.equal(handler(h.eventFor(chat), true), true);
    assert.equal(handler(h.eventFor(chat), true), true);
    assert.deepEqual(chat.backgroundThrottlingCalls, [false]);

    // Subframe / in-place SPA navigation must NOT reset throttling
    chat.webContents.emit(
      "did-start-navigation",
      {},
      "https://chisa.example/channel/2",
      true,
      true,
    );
    chat.webContents.emit(
      "did-start-navigation",
      {},
      "https://chisa.example/embed",
      false,
      false,
    );
    assert.deepEqual(chat.backgroundThrottlingCalls, [false]);

    // Real main-frame navigation resets throttling back to true
    chat.webContents.emit(
      "did-start-navigation",
      {},
      "https://chisa.example/",
      false,
      true,
    );
    assert.deepEqual(chat.backgroundThrottlingCalls, [false, true]);

    // Renderer crash resets throttling back to true
    assert.equal(handler(h.eventFor(chat), true), true);
    chat.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    assert.deepEqual(chat.backgroundThrottlingCalls, [false, true, false, true]);

    // showOffline resets throttling back to true
    assert.equal(handler(h.eventFor(chat), true), true);
    h.wm.showOffline(chat, "ERR_INTERNET_DISCONNECTED");
    assert.deepEqual(chat.backgroundThrottlingCalls, [
      false,
      true,
      false,
      true,
      false,
      true,
    ]);

    // Idle false after already reset is a no-op
    assert.equal(handler(h.eventFor(chat), false), true);
    assert.deepEqual(chat.backgroundThrottlingCalls, [
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
  });

  it("uses 120ms fallback timeout for showAfterFit", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const h = createHarness();
      const chat = h.wm.openChat();
      chat.currentUrl = "https://chisa.example/channel/1";
      chat.show();
      const promise = h.wm.confirmLocal({
        title: "测试",
        description: "desc",
        confirmLabel: "确定",
      });
      const confirmWin = h.ctx.confirmWindow;
      assert.ok(confirmWin);
      assert.equal(confirmWin.isVisible(), false);

      confirmWin.emit("ready-to-show");
      t.mock.timers.tick(119);
      assert.equal(confirmWin.isVisible(), false);
      t.mock.timers.tick(1);
      assert.equal(confirmWin.isVisible(), true);

      confirmWin.destroy();
      return promise;
    } finally {
      t.mock.timers.reset();
    }
  });
});

describe("desktop smoothness: quick-ask load queue & hidden broadcast skip", () => {
  it("queues quick-ask:open while loading main frame and skips state:changed broadcast while hidden", () => {
    const h = createHarness();
    const qaWin = h.wm.ensureQuickAskWindow();
    qaWin.loadingMainFrame = true;

    // Hotkey pressed during initial load queues quick-ask:open instead of dropping it
    h.wm.showQuickAsk();
    assert.equal(qaWin.isVisible(), true);
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "quick-ask:open").length,
      0,
    );

    // State updated before load completes -> flush delivers latest state
    h.ctx.windows.chat = new h.ctx.electron.BrowserWindow({});
    h.ctx.windows.chat.currentUrl = "https://chisa.example/channel/1";
    h.ctx.chatDomReady = true;
    qaWin.loadingMainFrame = false;
    qaWin.webContents.emit("did-finish-load");

    const openMessages = qaWin.sent.filter((m) => m.channel === "quick-ask:open");
    assert.equal(openMessages.length, 1);
    assert.equal(openMessages[0].payload.chatReady, true);

    // Broadcast delivers while visible, skips while hidden
    h.wm.broadcast("state");
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "state:changed").length,
      1,
    );

    h.wm.hideQuickAsk();
    assert.equal(qaWin.isVisible(), false);
    h.wm.broadcast("appearance");
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "state:changed").length,
      1,
    );

    // Hiding while a load is pending discards stale queued quick-ask:open
    qaWin.loadingMainFrame = true;
    h.wm.showQuickAsk();
    h.wm.hideQuickAsk();
    qaWin.loadingMainFrame = false;
    qaWin.webContents.emit("did-finish-load");
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "quick-ask:open").length,
      1,
    );

    // Electron 45 race: isLoadingMainFrame() remains true inside/after did-finish-load,
    // turning false only on did-stop-loading. Show between the two events must flush once.
    qaWin.loadingMainFrame = true;
    qaWin.webContents.emit("did-finish-load");
    h.wm.showQuickAsk();
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "quick-ask:open").length,
      1,
    );
    qaWin.loadingMainFrame = false;
    qaWin.webContents.emit("did-stop-loading");
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "quick-ask:open").length,
      2,
    );
    // Repeated did-stop-loading must not duplicate send
    qaWin.webContents.emit("did-stop-loading");
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "quick-ask:open").length,
      2,
    );

    // Subframe did-fail-load keeps queued open; main-frame did-fail-load discards it
    qaWin.loadingMainFrame = true;
    h.wm.showQuickAsk();
    qaWin.webContents.emit("did-fail-load", {}, -3, "sub", "about:blank", false);
    qaWin.loadingMainFrame = false;
    qaWin.webContents.emit("did-stop-loading");
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "quick-ask:open").length,
      3,
    );

    qaWin.loadingMainFrame = true;
    h.wm.showQuickAsk();
    qaWin.webContents.emit("did-fail-load", {}, -6, "failed", "file://", true);
    qaWin.loadingMainFrame = false;
    qaWin.webContents.emit("did-stop-loading");
    assert.equal(
      qaWin.sent.filter((m) => m.channel === "quick-ask:open").length,
      3,
    );
  });
});

describe("desktop smoothness: local-web sync fast-path & entry asset warm LRU", () => {
  it("bypasses async stat/read on remote, /api, non-GET and cross-origin requests, and warms entry assets", async () => {
    const root = makeTempDir("chisabot-localweb-smooth-");
    const bundleDir = path.join(root, "web-bundle");
    fs.mkdirSync(path.join(bundleDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(bundleDir, "index.html"),
      '<!doctype html><html><head><link rel="modulepreload" href="/assets/vendor.js"><link rel="stylesheet" href="/assets/main.css"></head><body><script type="module" src="/assets/index.js"></script></body></html>',
    );
    fs.writeFileSync(path.join(bundleDir, "assets", "vendor.js"), "export const v = 1;");
    fs.writeFileSync(path.join(bundleDir, "assets", "main.css"), "body{}");
    fs.writeFileSync(path.join(bundleDir, "assets", "index.js"), "console.log(1);");
    fs.writeFileSync(
      path.join(bundleDir, META_NAME),
      JSON.stringify({ version: "0.1.225", commit: "abc123" }),
    );
    fs.writeFileSync(
      path.join(bundleDir, MANIFEST_NAME),
      JSON.stringify([
        "/index.html",
        "/assets/vendor.js",
        "/assets/main.css",
        "/assets/index.js",
      ]),
    );

    const origin = "https://chisa.example";
    let statCalls = 0;
    const readCounts = new Map();
    const forwardedUrls = [];

    const fspImpl = {
      async stat(filePath) {
        statCalls += 1;
        return fs.promises.stat(filePath);
      },
      async readFile(filePath) {
        readCounts.set(filePath, (readCounts.get(filePath) || 0) + 1);
        return fs.promises.readFile(filePath);
      },
    };

    const ctrl = createLocalWebController({
      bundleDir,
      localVersion: "0.1.225",
      localCommit: "abc123",
      getServerOrigin: () => origin,
      fspImpl,
    });

    const handlers = new Map();
    const ses = {
      protocol: {
        handle(scheme, fn) {
          handlers.set(scheme, fn);
        },
      },
      async fetch(req) {
        forwardedUrls.push(`${req.method} ${req.url}`);
        return new Response("ok", { status: 200 });
      },
    };
    assert.equal(ctrl.installSessionProtocol(ses), true);
    const handleHttps = handlers.get("https");

    // 1) Warm entry assets via probeVersion in local mode
    await ctrl.probeVersion({
      origin,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ version: "0.1.225", commit: "abc123" }),
      }),
    });
    const warmedCount = await ctrl.warmEntryAssets();
    assert.equal(warmedCount, 4);
    assert.equal(readCounts.get(path.join(bundleDir, "index.html")), 1);
    assert.equal(readCounts.get(path.join(bundleDir, "assets", "vendor.js")), 1);
    assert.equal(readCounts.get(path.join(bundleDir, "assets", "main.css")), 1);
    assert.equal(readCounts.get(path.join(bundleDir, "assets", "index.js")), 1);

    // 2) Serving index.html and entry chunk hits LRU cache with zero additional disk reads
    const htmlRes = await handleHttps(new Request(`${origin}/`, { method: "GET" }));
    const jsRes = await handleHttps(
      new Request(`${origin}/assets/index.js`, { method: "GET" }),
    );
    assert.equal(htmlRes.status, 200);
    assert.equal(jsRes.status, 200);
    assert.equal(readCounts.get(path.join(bundleDir, "index.html")), 1);
    assert.equal(readCounts.get(path.join(bundleDir, "assets", "index.js")), 1);
    assert.equal(statCalls, 0);

    // 3) API, non-GET, cross-origin, and remote mode bypass stat/read completely
    await handleHttps(new Request(`${origin}/api/chats`, { method: "GET" }));
    await handleHttps(new Request(`${origin}/channel/1`, { method: "POST" }));
    await handleHttps(new Request("https://cdn.other.example/a.js", { method: "GET" }));
    ctrl.recordServerVersion(origin, { version: "9.0.0", commit: "newer" });
    await handleHttps(new Request(`${origin}/assets/index.js`, { method: "GET" }));

    assert.equal(statCalls, 0);
    assert.deepEqual(forwardedUrls, [
      `GET ${origin}/api/chats`,
      `POST ${origin}/channel/1`,
      "GET https://cdn.other.example/a.js",
      `GET ${origin}/assets/index.js`,
    ]);
  });
});

describe("desktop smoothness: web-preload setStreamingActive & appearance diff", () => {
  it("exposes async setStreamingActive and deduplicates identical pc:appearance payloads", async () => {
    const exposed = {};
    const invocations = [];
    const windowListeners = new Map();
    let rejectNextAppearance = false;
    let sendSyncCalls = 0;

    const attrs = {
      "data-theme": "sky",
      "data-material": "glass",
      "data-canvas": "pure",
      "data-sky": "off",
    };
    const classes = new Set();

    const fakeElectron = {
      contextBridge: {
        exposeInMainWorld(name, api) {
          exposed[name] = api;
        },
      },
      ipcRenderer: {
        sendSync() {
          sendSyncCalls += 1;
          throw new Error("sendSync must not be called");
        },
        invoke(channel, payload) {
          invocations.push({ channel, payload });
          if (channel === "pc:appearance" && rejectNextAppearance) {
            rejectNextAppearance = false;
            return Promise.reject(new Error("transient"));
          }
          return Promise.resolve(true);
        },
        send() {},
        on() {},
        removeListener() {},
      },
    };

    const fakeWindow = {
      addEventListener(event, fn) {
        if (!windowListeners.has(event)) windowListeners.set(event, []);
        windowListeners.get(event).push(fn);
      },
    };
    fakeWindow.top = fakeWindow;

    let moCallback = null;
    class FakeMutationObserver {
      constructor(cb) {
        moCallback = cb;
      }
      observe() {}
    }

    const timers = [];
    const fakeSetTimeout = (fn) => {
      timers.push(fn);
      return timers.length;
    };
    const fakeClearTimeout = () => {};

    const preloadPath = path.resolve(__dirname, "../src/web-preload.js");
    const fn = vm.runInThisContext(
      `(function(require, module, exports, process, location, window, document, MutationObserver, setTimeout, clearTimeout) {\n${fs.readFileSync(preloadPath, "utf8")}\n})`,
      { filename: preloadPath },
    );

    fn(
      (id) => (id === "electron" ? fakeElectron : require(id)),
      { exports: {} },
      {},
      {
        platform: "darwin",
        argv: ["electron", "--chisabot-origin=https://chisa.example"],
      },
      { protocol: "https:", origin: "https://chisa.example" },
      fakeWindow,
      {
        documentElement: {
          classList: { contains: (name) => classes.has(name) },
          getAttribute: (name) => attrs[name] ?? null,
        },
      },
      FakeMutationObserver,
      fakeSetTimeout,
      fakeClearTimeout,
    );

    assert.equal(sendSyncCalls, 0);
    assert.equal(typeof exposed.chisabotPC.setStreamingActive, "function");

    await exposed.chisabotPC.setStreamingActive(true);
    await exposed.chisabotPC.setStreamingActive(0);
    assert.deepEqual(invocations, [
      { channel: "pc:streaming-active", payload: true },
      { channel: "pc:streaming-active", payload: false },
    ]);

    invocations.length = 0;

    // Initial DOMContentLoaded sends appearance once
    for (const listener of windowListeners.get("DOMContentLoaded") || []) {
      listener();
    }
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].channel, "pc:appearance");
    assert.deepEqual(invocations[0].payload, {
      dark: false,
      theme: "sky",
      material: "glass",
      canvas: "pure",
      sky: false,
    });

    // Redundant MutationObserver + storage triggers do NOT re-invoke pc:appearance
    moCallback();
    timers.pop()();
    for (const listener of windowListeners.get("storage") || []) {
      listener();
    }
    timers.pop()();
    assert.equal(invocations.length, 1);

    // Changing dark mode triggers a new IPC invocation
    classes.add("dark");
    moCallback();
    timers.pop()();
    assert.equal(invocations.length, 2);
    assert.equal(invocations[1].payload.dark, true);

    // Rejected IPC resets lastAppearanceKey so identical state retries next time
    rejectNextAppearance = true;
    attrs["data-theme"] = "aurora";
    moCallback();
    timers.pop()();
    await new Promise((r) => setImmediate(r));
    assert.equal(invocations.length, 3);

    moCallback();
    timers.pop()();
    assert.equal(invocations.length, 4);
    assert.equal(invocations[3].payload.theme, "aurora");
  });
});

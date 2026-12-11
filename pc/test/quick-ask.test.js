"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const desktopPrefs = require("../src/desktop-prefs");
const {
  createCompactController,
} = require("../src/compact-window");
const {
  attachChatWindowBoundsTracker,
} = require("../src/window-bounds");
const {
  QUICK_ASK_ACTIONS,
  findQuickAskAction,
} = require("../src/ui/quick-ask-actions");
const {
  createQuickAskShortcutController,
} = require("../src/main/quick-ask-shortcut");
const { createWindowManager } = require("../src/main/window-manager");
const { registerIpc } = require("../src/main/ipc-router");

function createFakeConfig(initial = {}) {
  const data = {
    quickAskEnabled: true,
    quickAskShortcut: desktopPrefs.DEFAULT_QUICK_ASK_SHORTCUT,
    appearance: { dark: false, theme: "sky" },
    ...initial,
  };
  return {
    peek: () => ({ ...data }),
    get: () => ({ ...data }),
    set(patch) {
      Object.assign(data, patch);
    },
    appendAudit() {},
  };
}

function createFakeGlobalShortcut({ blocked = new Set() } = {}) {
  const registered = new Map();
  return {
    registered,
    register(accelerator, handler) {
      if (blocked.has(accelerator)) return false;
      registered.set(accelerator, handler);
      return true;
    },
    unregister(accelerator) {
      registered.delete(accelerator);
    },
    isRegistered(accelerator) {
      return registered.has(accelerator);
    },
  };
}

describe("desktop-prefs quick-ask shortcut helpers", () => {
  it("normalizes valid accelerators and rejects invalid or modifier-less shortcuts", () => {
    assert.equal(
      desktopPrefs.normalizeQuickAskShortcut("cmdorctrl+shift+space"),
      "CommandOrControl+Shift+Space",
    );
    assert.equal(
      desktopPrefs.normalizeQuickAskShortcut("shift+alt+k"),
      "Alt+Shift+K",
    );
    assert.equal(desktopPrefs.normalizeQuickAskShortcut("Space"), "");
    assert.equal(desktopPrefs.normalizeQuickAskShortcut("Ctrl"), "");
    assert.equal(desktopPrefs.normalizeQuickAskShortcut("Ctrl+A+B"), "");
    assert.equal(desktopPrefs.isValidQuickAskShortcut("Alt+F12"), true);
  });

  it("formats shortcut labels per platform", () => {
    assert.equal(
      desktopPrefs.formatQuickAskShortcutLabel(
        "CommandOrControl+Shift+Space",
        "win32",
      ),
      "Ctrl+Shift+Space",
    );
    assert.equal(
      desktopPrefs.formatQuickAskShortcutLabel(
        "CommandOrControl+Shift+Space",
        "darwin",
      ),
      "Cmd+Shift+Space",
    );
    assert.equal(
      desktopPrefs.formatQuickAskShortcutLabel("Alt+Space", "darwin"),
      "Option+Space",
    );
  });

  it("reads and sanitizes quickAsk prefs from config.json", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisa-qa-prefs-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "config.json"),
        JSON.stringify({
          quickAskEnabled: false,
          quickAskShortcut: "alt+shift+k",
        }),
      );
      const boot = desktopPrefs.readBootstrapDesktopPrefs(tmpDir);
      assert.equal(boot.quickAskEnabled, false);
      assert.equal(boot.quickAskShortcut, "Alt+Shift+K");

      const patched = desktopPrefs.sanitizeDesktopPrefsPatch({
        quickAskEnabled: true,
        quickAskShortcut: "invalid-key",
      });
      assert.equal(patched.quickAskEnabled, true);
      assert.equal(patched.quickAskShortcut, undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("createQuickAskShortcutController", () => {
  it("registers on startup, updates live, and disables cleanly", () => {
    let triggered = 0;
    const gs = createFakeGlobalShortcut();
    const config = createFakeConfig();
    const ctrl = createQuickAskShortcutController(
      { electron: { globalShortcut: gs }, config },
      { onTrigger: () => (triggered += 1) },
    );

    const boot = ctrl.syncFromConfig();
    assert.equal(boot.ok, true);
    assert.equal(boot.state.status, "registered");
    assert.equal(gs.isRegistered("CommandOrControl+Shift+Space"), true);

    gs.registered.get("CommandOrControl+Shift+Space")();
    assert.equal(triggered, 1);

    const updated = ctrl.applyUpdate({ shortcut: "Alt+Shift+Q" });
    assert.equal(updated.ok, true);
    assert.equal(gs.isRegistered("CommandOrControl+Shift+Space"), false);
    assert.equal(gs.isRegistered("Alt+Shift+Q"), true);
    assert.equal(config.peek().quickAskShortcut, "Alt+Shift+Q");

    const disabled = ctrl.applyUpdate({ enabled: false });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.state.status, "disabled");
    assert.equal(gs.isRegistered("Alt+Shift+Q"), false);
    assert.equal(config.peek().quickAskEnabled, false);
  });

  it("detects conflicts, restores previous valid shortcut, and preserves config", () => {
    const gs = createFakeGlobalShortcut({ blocked: new Set(["Alt+Space"]) });
    const config = createFakeConfig({
      quickAskShortcut: "CommandOrControl+Shift+Space",
    });
    const ctrl = createQuickAskShortcutController({
      electron: { globalShortcut: gs },
      config,
    });

    ctrl.syncFromConfig();
    assert.equal(gs.isRegistered("CommandOrControl+Shift+Space"), true);

    const res = ctrl.applyUpdate({ enabled: true, shortcut: "Alt+Space" });
    assert.equal(res.ok, false);
    assert.equal(res.state.conflict, true);
    assert.equal(res.state.status, "conflict");
    assert.equal(res.state.attemptedShortcut, "Alt+Space");
    assert.match(res.state.error, /已被系统或其他应用占用/);
    assert.equal(gs.isRegistered("CommandOrControl+Shift+Space"), true);
    assert.equal(config.peek().quickAskShortcut, "CommandOrControl+Shift+Space");
  });
});

describe("window-manager quick-ask window & ipc-router fromLocalUi guard", () => {
  function createMockEnv() {
    const createdWindows = [];
    class FakeBrowserWindow {
      constructor(opts) {
        this.opts = opts;
        this.visible = false;
        this.focused = false;
        this.destroyed = false;
        this.bounds = {
          x: opts.x || 0,
          y: opts.y || 0,
          width: opts.width || 640,
          height: opts.height || 468,
        };
        this.listeners = new Map();
        this.sent = [];
        this.loadedFile = null;
        this.loadedUrls = [];
        this.webContents = {
          send: (channel, payload) => this.sent.push({ channel, payload }),
          getURL: () => "https://chisa.example/",
          on: () => {},
          once: () => {},
          setWindowOpenHandler: () => {},
        };
        createdWindows.push(this);
      }
      on(event, fn) {
        if (!this.listeners.has(event)) this.listeners.set(event, []);
        this.listeners.get(event).push(fn);
      }
      once(event, fn) {
        this.on(event, fn);
      }
      emit(event, ...args) {
        for (const fn of this.listeners.get(event) || []) fn(...args);
      }
      loadFile(filePath) {
        this.loadedFile = filePath;
      }
      loadURL(url) {
        this.loadedUrls.push(url);
      }
      setMenu() {}
      setTitle() {}
      setMinimumSize() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setBounds(bounds) {
        this.bounds = { ...bounds };
      }
      destroy() {
        this.destroyed = true;
      }
      isDestroyed() {
        return this.destroyed;
      }
      isVisible() {
        return this.visible;
      }
      isMinimized() {
        return false;
      }
      show() {
        this.visible = true;
      }
      hide() {
        this.visible = false;
      }
      focus() {
        this.focused = true;
      }
      moveTop() {}
    }

    const ipcHandlers = new Map();
    const ipcListeners = new Map();
    const uiDir = path.resolve(__dirname, "../src/ui");
    let clipboardText = "TypeError: cannot read properties of undefined";
    let clipboardReads = 0;

    const ctx = {
      electron: {
        app: { isReady: () => true, hide: () => {} },
        BrowserWindow: FakeBrowserWindow,
        Menu: {},
        Notification: { isSupported: () => false },
        clipboard: {
          readText: () => {
            clipboardReads += 1;
            return clipboardText;
          },
        },
        dialog: {},
        ipcMain: {
          handle: (ch, fn) => ipcHandlers.set(ch, fn),
          on: (ch, fn) => ipcListeners.set(ch, fn),
        },
        nativeTheme: { shouldUseDarkColors: false },
        screen: {
          getCursorScreenPoint: () => ({ x: 2100, y: 300 }),
          getDisplayNearestPoint: () => ({
            workArea: { x: 1920, y: 0, width: 1920, height: 1040 },
          }),
          getAllDisplays: () => [
            { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
          ],
        },
        shell: {},
        systemPreferences: {},
      },
      deps: {
        desktopPrefs,
        windowChrome: {},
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
      ROOT_DIR: path.resolve(__dirname, "../src"),
      UI: uiDir,
      UI_URL: pathToFileURL(uiDir).href,
      WINDOW_ICON: "",
      FRAME: "native",
      quitting: false,
      config: createFakeConfig({ serverUrl: "https://chisa.example" }),
      windows: { login: null, chat: null, vpsWizard: null, quickAsk: null },
      pendingQuickAskPrompt: null,
      chatDomReady: false,
      chatOffline: false,
      activePartition: () => "persist:test",
      ensureSessionConfigured: () => {},
      serverOrigin: () => "https://chisa.example",
      isServerUrl: (url) => String(url).startsWith("https://chisa.example"),
      trayController: {
        listProfilesForUi: () => [],
        refreshTray: () => {},
      },
      profileOrchestrator: {
        publicState: () => ({}),
        webLocalState: () => ({}),
      },
      updateController: {},
    };

    const wm = createWindowManager(ctx);
    ctx.windowManager = wm;
    registerIpc(ctx);

    return {
      ctx,
      wm,
      createdWindows,
      ipcHandlers,
      ipcListeners,
      getClipboardReads: () => clipboardReads,
      setClipboard: (next) => {
        clipboardText = next;
      },
    };
  }

  it("creates secure frameless floating window on cursor display without focusing chat", () => {
    const { ctx, wm, createdWindows } = createMockEnv();
    const chatWin = new ctx.electron.BrowserWindow({});
    chatWin.visible = false;
    chatWin.focused = false;
    ctx.windows.chat = chatWin;
    ctx.chatDomReady = true;

    const qaWin = wm.showQuickAsk();
    assert.ok(qaWin);
    assert.equal(createdWindows.length, 2);
    assert.equal(qaWin.opts.frame, false);
    assert.equal(qaWin.opts.alwaysOnTop, true);
    assert.equal(qaWin.opts.skipTaskbar, true);
    assert.equal(qaWin.opts.webPreferences.contextIsolation, true);
    assert.equal(qaWin.opts.webPreferences.sandbox, true);
    assert.equal(qaWin.opts.webPreferences.nodeIntegration, false);
    assert.match(qaWin.loadedFile, /quick-ask\.html$/);

    // Positioned near top-center of second monitor (workArea x=1920, width=1920)
    assert.equal(qaWin.bounds.x, Math.round(1920 + (1920 - 640) / 2));
    assert.equal(qaWin.visible, true);
    assert.equal(chatWin.visible, false);
    assert.equal(chatWin.focused, false);

    // Delivers prompt to chat window and hides floating bar
    const delivered = wm.deliverQuickAskPrompt({
      text: "解释这个报错",
      mode: "prefill",
    });
    assert.equal(delivered, true);
    assert.equal(qaWin.visible, false);
    assert.equal(chatWin.visible, true);
    assert.equal(chatWin.focused, true);
    assert.deepEqual(chatWin.sent[0], {
      channel: "pc:quick-ask-prompt",
      payload: { text: "解释这个报错", mode: "prefill" },
    });
  });

  it("enforces fromLocalUi origin check on quick-ask IPC channels and supports clipboard submit", () => {
    const { ctx, ipcHandlers } = createMockEnv();
    const chatWin = new ctx.electron.BrowserWindow({});
    ctx.windows.chat = chatWin;
    ctx.chatDomReady = true;

    const submitHandler = ipcHandlers.get("quick-ask:submit");
    assert.equal(typeof submitHandler, "function");

    // Non-local origin must be rejected
    assert.throws(
      () =>
        submitHandler(
          { senderFrame: { parent: null, url: "https://evil.example/" } },
          { text: "hi" },
        ),
      /调用来源不是 ChisaBot 本机页面/,
    );

    // Local UI origin succeeds and reads clipboard
    const localUrl = pathToFileURL(
      path.join(ctx.UI, "quick-ask.html"),
    ).href;
    const ok = submitHandler(
      { senderFrame: { parent: null, url: localUrl } },
      { actionId: "clipboard" },
    );
    assert.equal(ok, true);
    assert.equal(chatWin.sent.length, 1);
    assert.equal(chatWin.sent[0].channel, "pc:quick-ask-prompt");
    assert.equal(
      chatWin.sent[0].payload.text,
      "TypeError: cannot read properties of undefined",
    );
    assert.equal(chatWin.sent[0].payload.sourceLabel, "剪贴板上下文");

    // Shared table actions: prefill (email) & navigate (skills)
    assert.equal(QUICK_ASK_ACTIONS.length, 9);
    for (const action of QUICK_ASK_ACTIONS) {
      assert.doesNotMatch(action.title, /\p{Extended_Pictographic}/u);
    }
    const emailOk = submitHandler(
      { senderFrame: { parent: null, url: localUrl } },
      { actionId: "email" },
    );
    assert.equal(emailOk, true);
    assert.equal(
      chatWin.sent[1].payload.text,
      findQuickAskAction("email").prompt,
    );

    const navOk = submitHandler(
      { senderFrame: { parent: null, url: localUrl } },
      { actionId: "skills" },
    );
    assert.equal(navOk, true);
    assert.equal(chatWin.loadedUrls.at(-1), "https://chisa.example/settings/skills");
  });

  it("shows Quick Ask immediately without blocking on clipboard, then pushes quick-ask:clipboard via setImmediate", async () => {
    const { wm, getClipboardReads } = createMockEnv();
    const qaWin = wm.showQuickAsk();
    assert.ok(qaWin);
    assert.equal(qaWin.visible, true);
    // Sync path must not block on clipboard.readText()
    assert.equal(getClipboardReads(), 0);
    assert.equal(qaWin.sent[0].channel, "quick-ask:open");
    assert.equal(qaWin.sent[0].payload.clipboardPreview, "");

    // Deferred clipboard push runs on setImmediate
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getClipboardReads(), 1);
    assert.equal(qaWin.sent[1].channel, "quick-ask:clipboard");
    assert.match(qaWin.sent[1].payload.clipboardPreview, /TypeError/);
  });

  it("replaces sync pc:origin IPC with --chisabot-origin additionalArguments and validates prewarm origin", () => {
    const { ctx, wm, ipcListeners } = createMockEnv();
    assert.equal(ipcListeners.has("pc:origin"), false);

    // Prewarmed window gets --chisabot-origin and __chisabotOrigin
    const prewarmed = wm.openChat(null, { prewarmOnly: true });
    assert.equal(prewarmed.__chisabotOrigin, "https://chisa.example");
    assert.ok(
      prewarmed.opts.webPreferences.additionalArguments.includes(
        "--chisabot-origin=https://chisa.example",
      ),
    );

    // Mismatched origin forces prewarmed window to be destroyed and rebuilt
    ctx.serverOrigin = () => "http://127.0.0.1:18431";
    ctx.isServerUrl = (u) => String(u).startsWith("http://127.0.0.1:18431");
    const live = wm.openChat("/", { prewarmedWin: prewarmed });
    assert.equal(prewarmed.isDestroyed(), true);
    assert.notEqual(live, prewarmed);
    assert.equal(live.__chisabotOrigin, "http://127.0.0.1:18431");
    assert.ok(
      live.opts.webPreferences.additionalArguments.includes(
        "--chisabot-origin=http://127.0.0.1:18431",
      ),
    );

    // web-preload.js reads --chisabot-origin from process.argv with zero sendSync calls
    const exposed = {};
    let sendSyncCalls = 0;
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
        invoke: () => Promise.resolve(null),
        send: () => {},
        on: () => {},
        removeListener: () => {},
      },
    };
    const preloadPath = path.resolve(__dirname, "../src/web-preload.js");
    const fn = vm.runInThisContext(
      `(function(require, module, exports, process, location, window, document) {\n${fs.readFileSync(preloadPath, "utf8")}\n})`,
      { filename: preloadPath },
    );
    const fakeWindow = { addEventListener() {} };
    fakeWindow.top = fakeWindow;
    fn(
      (id) => (id === "electron" ? fakeElectron : require(id)),
      { exports: {} },
      {},
      {
        platform: "win32",
        argv: ["electron", "--chisabot-origin=http://127.0.0.1:18431"],
      },
      { protocol: "http:", origin: "http://127.0.0.1:18431" },
      fakeWindow,
      { documentElement: { classList: { contains: () => false }, getAttribute: () => null } },
    );
    assert.equal(sendSyncCalls, 0);
    assert.ok(exposed.chisabotPC);
    assert.ok(exposed.chisabotWindow);
  });
});

describe("window-bounds debounce & compact-window resize throttle", () => {
  it("defers getNormalBounds snapshot until debounce settles or close fires", async () => {
    let normalBoundsReads = 0;
    const listeners = new Map();
    const saved = [];
    const fakeWin = {
      on: (evt, fn) => listeners.set(evt, fn),
      removeListener: (evt) => listeners.delete(evt),
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      getNormalBounds: () => {
        normalBoundsReads += 1;
        return { x: 100, y: 100, width: 1200, height: 800 };
      },
    };
    const tracker = attachChatWindowBoundsTracker(fakeWin, {
      config: {
        peek: () => ({}),
        set: (patch) => saved.push(patch),
      },
      screen: {
        getDisplayMatching: () => ({
          id: 1,
          workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        }),
      },
      debounceMs: 40,
    });

    tracker.markRevealed();
    assert.equal(normalBoundsReads, 1);

    // Burst of 10 resize/move events triggers 0 immediate getNormalBounds calls
    for (let i = 0; i < 10; i++) {
      listeners.get("resize")();
      listeners.get("move")();
    }
    assert.equal(normalBoundsReads, 1);

    await new Promise((r) => setTimeout(r, 70));
    assert.equal(normalBoundsReads, 2);
    assert.equal(saved.length, 1);
    tracker.dispose();
  });

  it("throttles compact window resize bursts and skips checks while applying", async () => {
    let boundsReads = 0;
    let width = 1280;
    const listeners = new Map();
    const changes = [];
    const fakeWin = {
      on: (evt, fn) => listeners.set(evt, fn),
      isDestroyed: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      getMinimumSize: () => [380, 560],
      getNormalBounds: () => ({ x: 100, y: 100, width: 1280, height: 840 }),
      getBounds: () => {
        boundsReads += 1;
        return { x: 100, y: 100, width, height: 840 };
      },
      setBounds: (b) => {
        width = b.width;
      },
    };
    let finishEnter = null;
    const ctrl = createCompactController({
      screen: {
        getDisplayMatching: () => ({
          id: 1,
          workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        }),
        getAllDisplays: () => [
          { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
        ],
      },
      onChange: (_win, compact) => changes.push(compact),
      animate: (win, target, done) => {
        win.setBounds(target);
        finishEnter = done;
        return () => {};
      },
    });
    ctrl.watch(fakeWin);
    ctrl.toggle(fakeWin);
    assert.equal(ctrl.isCompact(fakeWin), true);

    // While applying=true, resize events are skipped completely
    const readsAfterEnter = boundsReads;
    width = 900;
    listeners.get("resize")();
    assert.equal(boundsReads, readsAfterEnter);
    assert.equal(ctrl.isCompact(fakeWin), true);

    // After applying settles, rapid burst within 60ms triggers leading check only once
    width = 420;
    finishEnter();
    const readsBeforeBurst = boundsReads;
    for (let i = 0; i < 8; i++) {
      listeners.get("resize")();
    }
    assert.equal(boundsReads - readsBeforeBurst, 1);

    // Widening past LEAVE_WIDTH is picked up by trailing throttle within 60ms
    width = 760;
    listeners.get("resize")();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ctrl.isCompact(fakeWin), false);
    assert.deepEqual(changes, [true, false]);
  });
});

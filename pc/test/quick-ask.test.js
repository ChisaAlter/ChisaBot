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
const {
  createProfileOrchestrator,
} = require("../src/main/profile-orchestrator");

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
          getURL: () => this.loadedUrls.at(-1) || "https://chisa.example/",
          on: () => {},
          once: (event, listener) => this.once(`web:${event}`, listener),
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
      async loadURL(url) {
        this.loadedUrls.push(url);
      }
      getBounds() { return this.bounds; }
      removeListener(event, fn) {
        this.listeners.set(event, (this.listeners.get(event) || []).filter((entry) => entry !== fn));
      }
      close() {
        this.destroy();
        this.emit("closed");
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
          getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
          getCursorScreenPoint: () => ({ x: 2100, y: 300 }),
          getDisplayNearestPoint: () => ({
            workArea: { x: 1920, y: 0, width: 1920, height: 1040 },
          }),
          getPrimaryDisplay: () => ({
            workArea: { x: 0, y: 0, width: 1920, height: 1040 },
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
        windowChrome: {
          loginWindowOptions: () => ({}),
          framelessOptions: () => ({}),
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
    assert.equal(chatWin.sent[1].payload.mode, "prefill");

    // Brief action preserves submitMode === "brief" so renderer auto-triggers morning brief
    const briefOk = submitHandler(
      { senderFrame: { parent: null, url: localUrl } },
      { actionId: "brief" },
    );
    assert.equal(briefOk, true);
    assert.equal(
      chatWin.sent[2].payload.text,
      findQuickAskAction("brief").prompt,
    );
    assert.equal(chatWin.sent[2].payload.mode, "brief");

    const navOk = submitHandler(
      { senderFrame: { parent: null, url: localUrl } },
      { actionId: "skills" },
    );
    assert.equal(navOk, true);
    assert.equal(ctx.windows.settings.loadedUrls.at(-1), "https://chisa.example/settings/skills");
    assert.equal(chatWin.loadedUrls.length, 0);
  });

  it("opens device preferences after a cold start without replacing the chat route", () => {
    const { ctx, wm } = createMockEnv();
    const chat = wm.openChat("/settings/devices?pair=1");
    assert.deepEqual(chat.loadedUrls, ["https://chisa.example"]);
    assert.equal(ctx.windows.settings, undefined);
    chat.emit("web:did-finish-load");
    const settings = ctx.windows.settings;
    assert.deepEqual(settings.loadedUrls, ["https://chisa.example/settings/devices?pair=1"]);
    chat.close();
    assert.equal(settings.isDestroyed(), true);
  });

  it("opens settings once, checks the active window and routes controls back to their sender", () => {
    const { ctx, createdWindows, ipcHandlers, ipcListeners } = createMockEnv();
    const chat = new ctx.electron.BrowserWindow({});
    ctx.windows.chat = chat;
    const eventFor = (win) => ({
      sender: win.webContents,
      senderFrame: { parent: null, url: win.webContents.getURL() },
    });
    const open = ipcHandlers.get("window:open-settings");
    for (const path of ["//evil.example/settings", "/settings/../api", "/administer", "/settings\\evil"]) {
      assert.equal(open(eventFor(chat), path), false);
    }
    const path = "/admin/models?open=1&returnTo=%2Fchannel%2F42#find=models.chat";
    assert.equal(open(eventFor(chat), path), true);
    const settings = ctx.windows.settings;
    assert.deepEqual(settings.loadedUrls, [`https://chisa.example${path}`]);
    assert.equal(settings.opts.webPreferences.sandbox, true);
    assert.equal(settings.opts.webPreferences.nodeIntegration, false);
    assert.equal(open(eventFor(chat), "/settings"), true);
    assert.equal(open(eventFor(chat), "/settings/devices"), true);
    assert.equal(createdWindows.length, 2);
    assert.equal(settings.focused, true);
    assert.equal(settings.sent.at(-1).payload, "/settings/devices");
    assert.deepEqual(chat.loadedUrls, []);
    const state = ipcHandlers.get("pc:state");
    assert.deepEqual(state(eventFor(settings)), {});
    const subframe = eventFor(settings);
    subframe.senderFrame.parent = {};
    assert.throws(() => state(subframe));
    const other = new ctx.electron.BrowserWindow({});
    assert.throws(() => state({ ...eventFor(settings), sender: other.webContents }));
    assert.throws(() => state({ ...eventFor(settings), senderFrame: { url: "https://chisa.example/api" } }));
    const back = ipcHandlers.get("window:open-workspace");
    assert.equal(back(eventFor(settings), "/api"), false);
    assert.equal(back(eventFor(settings), "/channel/42"), true);
    assert.equal(chat.sent.at(-1).payload, "/channel/42");
    ipcListeners.get("window:close")(eventFor(settings));
    assert.equal(ctx.windows.settings, null);
    assert.equal(chat.isDestroyed(), false);
    assert.throws(() => state(eventFor(settings)));
  });

  it("never reads OS clipboard on showQuickAsk() or quick-ask:state, and exposes chatReady", async () => {
    const { ctx, wm, ipcHandlers, getClipboardReads } = createMockEnv();
    const qaWin = wm.showQuickAsk();
    assert.ok(qaWin);
    assert.equal(qaWin.visible, true);
    assert.equal(getClipboardReads(), 0);
    assert.equal(qaWin.sent.length, 1);
    assert.equal(qaWin.sent[0].channel, "quick-ask:open");
    assert.equal(qaWin.sent[0].payload.clipboardPreview, undefined);
    assert.equal(qaWin.sent[0].payload.chatReady, false);

    // Even after setImmediate, clipboard must remain untouched
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getClipboardReads(), 0);
    assert.equal(qaWin.sent.length, 1);

    // quick-ask:state must also perform zero clipboard reads and reflect chatReady
    const localUrl = pathToFileURL(
      path.join(ctx.UI, "quick-ask.html"),
    ).href;
    const stateHandler = ipcHandlers.get("quick-ask:state");
    const offlineState = stateHandler({
      senderFrame: { parent: null, url: localUrl },
    });
    assert.equal(getClipboardReads(), 0);
    assert.equal(offlineState.clipboardPreview, undefined);
    assert.equal(offlineState.chatReady, false);

    const chatWin = new ctx.electron.BrowserWindow({});
    ctx.windows.chat = chatWin;
    ctx.chatDomReady = true;
    ctx.chatOffline = false;
    const readyState = stateHandler({
      senderFrame: { parent: null, url: localUrl },
    });
    assert.equal(getClipboardReads(), 0);
    assert.equal(readyState.chatReady, true);
  });

  it("queues prompt with sanitized publicState.pendingQuickAsk, broadcasts state:changed, and clears via quick-ask:clear-pending", () => {
    const { ctx, wm, ipcHandlers } = createMockEnv();
    const loginWin = new ctx.electron.BrowserWindow({});
    ctx.windows.login = loginWin;
    ctx.pkg = { version: "0.1.0" };
    ctx.BUILD = { serverUrl: "" };
    ctx.hasConfiguredEnvironment = () => false;
    ctx.config.getToken = () => "";
    ctx.config.tokenProtected = () => false;
    ctx.trayController.statusKind = () => "offline";
    ctx.trayController.statusText = () => "离线";
    ctx.electron.app.getPath = () => os.tmpdir();
    const po = createProfileOrchestrator(ctx);

    // Chat is not ready -> prompt is queued and broadcast
    const ok = wm.deliverQuickAskPrompt({
      text: "super-secret-token-xyz",
      mode: "quote",
    });
    assert.equal(ok, true);
    assert.ok(ctx.pendingQuickAskPrompt);
    assert.ok(
      loginWin.sent.some((msg) => msg.channel === "state:changed"),
      "should broadcast state:changed when prompt is queued",
    );

    const pub = po.publicState();
    assert.deepEqual(pub.pendingQuickAsk, { count: 1, mode: "quote" });
    assert.ok(!JSON.stringify(pub).includes("super-secret-token-xyz"));

    // Non-local origin rejected on quick-ask:clear-pending
    const clearHandler = ipcHandlers.get("quick-ask:clear-pending");
    assert.equal(typeof clearHandler, "function");
    assert.throws(
      () =>
        clearHandler({
          senderFrame: { parent: null, url: "https://evil.example/" },
        }),
      /调用来源不是 ChisaBot 本机页面/,
    );

    // Local origin clears pending prompt and broadcasts state:changed
    const sentBeforeClear = loginWin.sent.length;
    const localUrl = pathToFileURL(path.join(ctx.UI, "login.html")).href;
    const cleared = clearHandler({
      senderFrame: { parent: null, url: localUrl },
    });
    assert.equal(cleared, true);
    assert.equal(ctx.pendingQuickAskPrompt, null);
    assert.equal(po.publicState().pendingQuickAsk, null);
    assert.ok(loginWin.sent.length > sentBeforeClear);
    assert.equal(
      clearHandler({ senderFrame: { parent: null, url: localUrl } }),
      false,
    );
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

  function createCompactFakeWindow(initialBounds) {
    const listeners = new Map();
    const on = (evt, fn) => {
      const arr = listeners.get(evt) ?? [];
      arr.push(fn);
      listeners.set(evt, arr);
    };
    const emit = (evt) => {
      for (const fn of listeners.get(evt) ?? []) fn();
    };
    let bounds = { ...initialBounds };
    let maximized = false;
    let fullScreen = false;
    const win = {
      on,
      isDestroyed: () => false,
      isMaximized: () => maximized,
      isFullScreen: () => fullScreen,
      getMinimumSize: () => [380, 560],
      getNormalBounds: () => ({ ...bounds }),
      getBounds: () => ({ ...bounds }),
      setBounds: (next) => {
        bounds = { ...next };
      },
      maximize: () => {
        maximized = true;
        emit("maximize");
      },
      unmaximize: () => {
        maximized = false;
        emit("unmaximize");
      },
      setFullScreen: (value) => {
        fullScreen = value;
        emit(value ? "enter-full-screen" : "leave-full-screen");
      },
    };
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
      onChange: () => {},
    });
    ctrl.watch(win);
    return {
      win,
      ctrl,
      bounds: () => ({ ...bounds }),
      emit,
      setBounds: (next) => {
        bounds = { ...next };
      },
      setMaximized: (value) => {
        maximized = value;
      },
      setFullScreenFlag: (value) => {
        fullScreen = value;
      },
    };
  }

  it("restores pre-compact bounds when unmaximizing after maximizing from compact", () => {
    const wide = { x: 100, y: 100, width: 1280, height: 840 };
    const { win, ctrl, bounds } = createCompactFakeWindow(wide);
    ctrl.toggle(win);
    assert.equal(ctrl.isCompact(win), true);
    assert.ok(bounds().width <= 640);

    win.maximize();
    assert.equal(ctrl.isCompact(win), false);
    assert.equal(win.isMaximized(), true);

    win.unmaximize();
    assert.equal(win.isMaximized(), false);
    assert.deepEqual(bounds(), wide);
    assert.equal(ctrl.isCompact(win), false);

    // 回到宽屏后小窗按钮重新可用：再进小窗、全屏离开、退出全屏也回到宽屏。
    ctrl.toggle(win);
    assert.equal(ctrl.isCompact(win), true);
    win.setFullScreen(true);
    assert.equal(ctrl.isCompact(win), false);
    win.setFullScreen(false);
    assert.deepEqual(bounds(), wide);
  });

  it("restores pre-compact bounds when Windows emits resize before maximize/unmaximize", () => {
    const wide = { x: 100, y: 100, width: 1280, height: 840 };
    const compact = { x: 1480, y: 100, width: 420, height: 860 };
    const maximizedBounds = { x: 0, y: 0, width: 1920, height: 1080 };
    const {
      win,
      ctrl,
      bounds,
      emit,
      setBounds,
      setMaximized,
      setFullScreenFlag,
    } = createCompactFakeWindow(wide);
    ctrl.toggle(win);
    assert.equal(ctrl.isCompact(win), true);
    assert.ok(bounds().width <= 640);

    // Windows 最大化：resize（此时 isMaximized() 已为 true）先于 maximize 事件。
    setMaximized(true);
    setBounds(maximizedBounds);
    emit("resize");
    emit("maximize");
    assert.equal(ctrl.isCompact(win), false);
    assert.equal(win.isMaximized(), true);

    // 还原时同样先 resize 回小窗尺寸，再触发 unmaximize。
    setMaximized(false);
    setBounds(compact);
    emit("resize");
    emit("unmaximize");
    assert.equal(win.isMaximized(), false);
    assert.deepEqual(bounds(), wide);
    assert.equal(ctrl.isCompact(win), false);

    // 全屏路径保持同样的恢复行为。
    ctrl.toggle(win);
    assert.equal(ctrl.isCompact(win), true);
    setFullScreenFlag(true);
    setBounds(maximizedBounds);
    emit("resize");
    emit("enter-full-screen");
    assert.equal(ctrl.isCompact(win), false);
    setFullScreenFlag(false);
    setBounds(compact);
    emit("resize");
    emit("leave-full-screen");
    assert.deepEqual(bounds(), wide);
    assert.equal(ctrl.isCompact(win), false);
  });

  it("keeps pre-compact bounds when entering compact again while maximized after compact", () => {
    const wide = { x: 100, y: 100, width: 1280, height: 840 };
    const { win, ctrl, bounds } = createCompactFakeWindow(wide);
    ctrl.toggle(win);
    win.maximize();
    assert.equal(ctrl.isCompact(win), false);

    ctrl.toggle(win);
    assert.equal(ctrl.isCompact(win), true);
    assert.ok(bounds().width <= 640);

    ctrl.toggle(win);
    assert.equal(ctrl.isCompact(win), false);
    assert.equal(win.isMaximized(), true);
    assert.deepEqual(bounds(), wide);
  });
});

describe("quick-ask.html & quick-ask.js combobox ARIA, focus sync, native Enter, and privacy-safe clipboard copy", () => {
  function createQuickAskDomEnv() {
    const byId = new Map();
    const docListeners = new Map();
    const invokes = [];
    let openHandler = null;

    function makeEl(tag, id = "") {
      const attrs = new Map();
      const classes = new Set();
      const listeners = new Map();
      const children = [];
      let _id = id;
      let _className = "";
      const el = {
        tagName: tag.toUpperCase(),
        get id() {
          return _id;
        },
        set id(val) {
          _id = String(val);
          if (_id) byId.set(_id, el);
        },
        get className() {
          return _className;
        },
        set className(val) {
          _className = String(val);
          classes.clear();
          for (const c of _className.split(/\s+/).filter(Boolean)) {
            classes.add(c);
          }
        },
        dataset: {},
        textContent: "",
        value: "",
        type: "",
        children,
        classList: {
          add(...names) {
            for (const n of names) classes.add(n);
          },
          remove(...names) {
            for (const n of names) classes.delete(n);
          },
          toggle(name, force) {
            const on = force === undefined ? !classes.has(name) : Boolean(force);
            if (on) classes.add(name);
            else classes.delete(name);
            return on;
          },
          contains(name) {
            return classes.has(name);
          },
        },
        getAttribute(name) {
          return attrs.has(name) ? attrs.get(name) : null;
        },
        setAttribute(name, value) {
          attrs.set(name, String(value));
        },
        removeAttribute(name) {
          attrs.delete(name);
        },
        appendChild(child) {
          children.push(child);
          return child;
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent(ev) {
          const event = {
            defaultPrevented: false,
            preventDefault() {
              this.defaultPrevented = true;
            },
            ...ev,
          };
          for (const fn of listeners.get(event.type) || []) fn(event);
          return event;
        },
        focus() {
          doc.activeElement = el;
          el.dispatchEvent({ type: "focus" });
        },
        click() {
          el.dispatchEvent({ type: "click" });
        },
        scrollIntoView() {},
      };
      if (id) byId.set(id, el);
      return el;
    }

    const form = makeEl("form", "qaForm");
    const input = makeEl("input", "qaInput");
    const shortcut = makeEl("kbd", "qaShortcut");
    const closeBtn = makeEl("button", "qaClose");
    const listEl = makeEl("div", "qaList");
    const offlineNote = makeEl("span", "qaOfflineNote");
    offlineNote.classList.add("hidden");

    const doc = {
      activeElement: input,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        const event = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          ...ev,
        };
        for (const fn of docListeners.get(event.type) || []) fn(event);
        return event;
      },
    };

    const win = {
      QUICK_ASK_ACTIONS,
      chisa: {
        invoke(channel, payload) {
          invokes.push({ channel, payload });
          if (channel === "quick-ask:state") {
            return Promise.resolve({
              shortcutLabel: "Ctrl+Shift+Space",
              chatReady: true,
            });
          }
          return Promise.resolve(true);
        },
        onQuickAskOpen(cb) {
          openHandler = cb;
        },
        onState() {},
      },
    };

    const sandbox = { window: win, document: doc, console };
    sandbox.globalThis = sandbox;
    const qaJsPath = path.resolve(__dirname, "../src/ui/quick-ask.js");
    vm.runInNewContext(fs.readFileSync(qaJsPath, "utf8"), sandbox, {
      filename: qaJsPath,
    });

    return {
      byId,
      doc,
      form,
      input,
      shortcut,
      closeBtn,
      listEl,
      offlineNote,
      invokes,
      triggerOpen: (state) => openHandler?.(state),
    };
  }

  it("declares combobox ARIA attributes in quick-ask.html and renders unique option IDs with privacy-safe clipboard copy", () => {
    const html = fs.readFileSync(
      path.resolve(__dirname, "../src/ui/quick-ask.html"),
      "utf8",
    );
    assert.ok(html.includes('role="combobox"'));
    assert.ok(html.includes('aria-expanded="true"'));
    assert.ok(html.includes('aria-controls="qaList"'));
    assert.ok(html.includes('id="qaOfflineNote"'));

    const { byId, input, listEl } = createQuickAskDomEnv();
    assert.equal(listEl.children.length, QUICK_ASK_ACTIONS.length);
    const ids = new Set(listEl.children.map((btn) => btn.id));
    assert.equal(ids.size, QUICK_ASK_ACTIONS.length);
    assert.equal(input.getAttribute("aria-activedescendant"), listEl.children[0].id);

    const clipSub = byId.get("qaClipboardSub");
    assert.ok(clipSub);
    assert.equal(
      clipSub.textContent,
      "仅在提交时读取剪贴板，不在浮窗预览原文",
    );
  });

  it("updates aria-activedescendant on ArrowDown/ArrowUp, syncs focus on Tab, and lets Enter run #qaClose or focused .qa-item natively", () => {
    const { doc, form, input, closeBtn, listEl, offlineNote, invokes, triggerOpen } =
      createQuickAskDomEnv();

    // ArrowDown / ArrowUp from #qaInput updates aria-activedescendant while keeping focus in #qaInput
    input.focus();
    doc.dispatchEvent({ type: "keydown", key: "ArrowDown" });
    assert.equal(doc.activeElement, input);
    assert.equal(input.getAttribute("aria-activedescendant"), listEl.children[1].id);
    assert.equal(listEl.children[1].getAttribute("aria-selected"), "true");

    doc.dispatchEvent({ type: "keydown", key: "ArrowUp" });
    assert.equal(input.getAttribute("aria-activedescendant"), listEl.children[0].id);

    // Tabbing to #qaClose and pressing Enter must NOT be hijacked by global keydown
    closeBtn.focus();
    const enterOnClose = doc.dispatchEvent({ type: "keydown", key: "Enter" });
    assert.equal(enterOnClose.defaultPrevented, false);
    assert.equal(
      invokes.filter((c) => c.channel === "quick-ask:submit").length,
      0,
    );
    // Native button activation triggers click -> quick-ask:hide
    closeBtn.click();
    assert.equal(
      invokes.filter((c) => c.channel === "quick-ask:hide").length,
      1,
    );

    // Tabbing to a .qa-item syncs activeIndex, aria-selected, and aria-activedescendant
    const thirdItem = listEl.children[2];
    thirdItem.focus();
    assert.equal(thirdItem.getAttribute("aria-selected"), "true");
    assert.equal(input.getAttribute("aria-activedescendant"), thirdItem.id);
    const enterOnItem = doc.dispatchEvent({ type: "keydown", key: "Enter" });
    assert.equal(enterOnItem.defaultPrevented, false);
    thirdItem.click();
    const submits = invokes.filter((c) => c.channel === "quick-ask:submit");
    assert.equal(submits.length, 1);
    assert.equal(submits[0].payload.actionId, thirdItem.dataset.action);

    // IME composition guards keydown and form submit
    input.focus();
    const imeArrow = doc.dispatchEvent({
      type: "keydown",
      key: "ArrowDown",
      isComposing: true,
    });
    assert.equal(imeArrow.defaultPrevented, false);
    input.value = "测试输入";
    input.dispatchEvent({ type: "compositionstart" });
    form.dispatchEvent({ type: "submit" });
    assert.equal(
      invokes.filter((c) => c.channel === "quick-ask:submit").length,
      1,
    );
    input.dispatchEvent({ type: "compositionend" });
    form.dispatchEvent({ type: "submit" });
    assert.equal(
      invokes.filter((c) => c.channel === "quick-ask:submit").length,
      2,
    );

    // Offline note toggles with chatReady
    triggerOpen({ shortcutLabel: "Ctrl+Shift+Space", chatReady: false });
    assert.equal(offlineNote.classList.contains("hidden"), false);
    triggerOpen({ shortcutLabel: "Ctrl+Shift+Space", chatReady: true });
    assert.equal(offlineNote.classList.contains("hidden"), true);
  });
});

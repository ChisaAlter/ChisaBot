"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const {
  formatOfflineReason,
  createWindowManager,
} = require("../src/main/window-manager");
const { registerIpc } = require("../src/main/ipc-router");

const UI_DIR = path.resolve(__dirname, "../src/ui");

function createFakeButton(dataset = {}, id = "") {
  const attrs = new Map();
  const listeners = new Map();
  return {
    id,
    dataset: { ...dataset },
    textContent: "",
    className: "",
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    click() {
      for (const fn of listeners.get("click") || []) fn();
    },
  };
}

function runChromeScript({
  search = "",
  userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  chisabotWindow = undefined,
  chisa = undefined,
} = {}) {
  const docListeners = new Map();
  const buttons = [
    createFakeButton({ win: "minimize" }),
    createFakeButton({ win: "toggle-maximize" }),
    createFakeButton({ win: "close" }),
  ];
  const documentElement = { dataset: {} };
  const doc = {
    documentElement,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll(selector) {
      return selector === "[data-win]" ? buttons : [];
    },
    querySelector(selector) {
      if (selector === '[data-win="toggle-maximize"]') return buttons[1];
      return null;
    },
  };
  const win = {
    chisabotWindow,
    chisa,
  };
  const sandbox = {
    window: win,
    document: doc,
    location: { search },
    navigator: { userAgent },
    Promise,
    console,
  };
  sandbox.globalThis = sandbox;

  const chromePath = path.join(UI_DIR, "chrome.js");
  vm.runInNewContext(fs.readFileSync(chromePath, "utf8"), sandbox, {
    filename: chromePath,
  });
  for (const fn of docListeners.get("DOMContentLoaded") || []) fn();
  return { documentElement, buttons };
}

function runWebPreloadLocal() {
  const exposed = new Map();
  const invokeCalls = [];
  const sendCalls = [];
  const listeners = new Map();
  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        exposed.set(name, api);
      },
    },
    ipcRenderer: {
      invoke(channel, payload) {
        invokeCalls.push({ channel, payload });
        return Promise.resolve({ ok: true, channel, payload });
      },
      send(channel, payload) {
        sendCalls.push({ channel, payload });
      },
      on(channel, fn) {
        if (!listeners.has(channel)) listeners.set(channel, new Set());
        listeners.get(channel).add(fn);
      },
      removeListener(channel, fn) {
        listeners.get(channel)?.delete(fn);
      },
    },
  };

  const preloadPath = path.resolve(__dirname, "../src/web-preload.js");
  const code = `(function(require, module, exports, process, location, window, document) {\n${fs.readFileSync(preloadPath, "utf8")}\n})`;
  const fn = vm.runInThisContext(code, { filename: preloadPath });
  const fakeWindow = { addEventListener() {} };
  fakeWindow.top = fakeWindow;
  fn(
    (id) => {
      if (id === "electron") return fakeElectron;
      return require(id);
    },
    { exports: {} },
    {},
    { platform: "win32" },
    { protocol: "file:", origin: "null" },
    fakeWindow,
    { documentElement: {} },
  );
  return { exposed, invokeCalls, sendCalls };
}

describe("offline.html chrome and launcher markup", () => {
  it("loads chrome.css and chrome.js, places .win-bar after </main>, and includes #openLauncher", () => {
    const html = fs.readFileSync(path.join(UI_DIR, "offline.html"), "utf8");
    assert.ok(html.includes('<link rel="stylesheet" href="chrome.css" />'));
    assert.ok(html.includes('<script src="chrome.js"></script>'));
    assert.ok(html.includes('id="openLauncher"'));
    assert.ok(html.includes('data-win="minimize"'));
    assert.ok(html.includes('data-win="toggle-maximize"'));
    assert.ok(html.includes('data-win="close"'));
    assert.ok(html.includes('class="ico-max"'));
    assert.ok(html.includes('class="ico-restore"'));

    const mainCloseIdx = html.indexOf("</main>");
    const winBarIdx = html.indexOf('<div class="win-bar">');
    assert.ok(mainCloseIdx > 0);
    assert.ok(winBarIdx > mainCloseIdx, ".win-bar should appear after </main>");

    const retryIdx = html.indexOf('id="retry"');
    const launcherIdx = html.indexOf('id="openLauncher"');
    assert.ok(retryIdx > 0 && launcherIdx > retryIdx);
  });
});

describe("chrome.js window control dispatch and maximized sync", () => {
  it("dispatches [data-win] clicks to window.chisabotWindow and syncs maximized state", async () => {
    const calls = [];
    let maxChangeCb = null;
    const chisaInvokes = [];

    const { documentElement, buttons } = runChromeScript({
      chisabotWindow: {
        minimize: () => calls.push("minimize"),
        toggleMaximize: () => calls.push("toggleMaximize"),
        close: () => calls.push("close"),
        isMaximized: () => Promise.resolve(true),
        onMaximizedChange: (cb) => {
          maxChangeCb = cb;
        },
      },
      chisa: {
        invoke: (ch, arg) => {
          chisaInvokes.push([ch, arg]);
          return Promise.resolve(true);
        },
      },
    });

    assert.equal(documentElement.dataset.frame, "dwm");
    assert.equal(documentElement.dataset.os, "");

    await Promise.resolve();
    assert.equal(documentElement.dataset.maximized, "true");
    assert.equal(buttons[1].getAttribute("aria-label"), "还原");
    assert.equal(buttons[1].getAttribute("title"), "还原");

    buttons[0].click();
    buttons[1].click();
    buttons[2].click();
    assert.deepEqual(calls, ["minimize", "toggleMaximize", "close"]);
    assert.deepEqual(chisaInvokes, []);

    assert.equal(typeof maxChangeCb, "function");
    maxChangeCb(false);
    assert.equal(documentElement.dataset.maximized, "false");
    assert.equal(buttons[1].getAttribute("aria-label"), "最大化");
    assert.equal(buttons[1].getAttribute("title"), "最大化");
  });

  it("falls back to window.chisa window:local and onWindowMaximized when chisabotWindow is absent", () => {
    const invokes = [];
    let onMaxCb = null;
    const { documentElement, buttons } = runChromeScript({
      search: "?frame=clip",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)",
      chisa: {
        invoke(channel, action) {
          invokes.push({ channel, action });
          return Promise.resolve(true);
        },
        onWindowMaximized(cb) {
          onMaxCb = cb;
        },
      },
    });

    assert.equal(documentElement.dataset.frame, "clip");
    assert.equal(documentElement.dataset.os, "mac");

    buttons[0].click();
    buttons[1].click();
    buttons[2].click();
    assert.deepEqual(invokes, [
      { channel: "window:local", action: "minimize" },
      { channel: "window:local", action: "toggle-maximize" },
      { channel: "window:local", action: "close" },
    ]);

    assert.equal(typeof onMaxCb, "function");
    onMaxCb(true);
    assert.equal(documentElement.dataset.maximized, "true");
    assert.equal(buttons[1].getAttribute("aria-label"), "还原");
  });
});

describe("web-preload.js and ipc-router.js launcher:open wiring", () => {
  it("allows launcher:open on file: pages and rejects unallowed channels", async () => {
    const { exposed, invokeCalls } = runWebPreloadLocal();
    const chisa = exposed.get("chisa");
    const winApi = exposed.get("chisabotWindow");
    assert.ok(chisa, "exposes window.chisa on file: pages");
    assert.ok(winApi, "exposes window.chisabotWindow on file: pages");

    await chisa.invoke("launcher:open");
    await chisa.invoke("chat:retry");
    await chisa.invoke("quick-ask:clear-pending");
    assert.deepEqual(
      invokeCalls.map((c) => c.channel),
      ["launcher:open", "chat:retry", "quick-ask:clear-pending"],
    );

    await assert.rejects(
      () => chisa.invoke("window:local", "close"),
      /未知操作 window:local/,
    );
    await assert.rejects(
      () => chisa.invoke("login:submit", {}),
      /未知操作 login:submit/,
    );
  });

  it("registers handleLocal('launcher:open') in ipc-router.js to open offline launcher", async () => {
    const handlers = new Map();
    const opened = [];
    const ctx = {
      UI: UI_DIR,
      lastOfflineInfo: { reason: "服务器拒绝连接，请确认服务已启动或端口已开放。" },
      windows: { chat: null },
      electron: {
        app: {},
        BrowserWindow: { fromWebContents: () => null },
        dialog: {},
        ipcMain: {
          handle(channel, fn) {
            handlers.set(channel, fn);
          },
          on() {},
        },
        nativeTheme: {},
        shell: {},
      },
      deps: {
        auth: {},
        windowChrome: {},
        voiceAudio: { registerVoiceAudioIpc() {} },
      },
      windowManager: {
        openOfflineLauncher(payload) {
          opened.push(payload);
          return { fakeWindow: true };
        },
      },
      trayController: {},
      profileOrchestrator: {},
      updateController: {},
      serverOrigin: () => "",
      isServerUrl: () => false,
    };

    registerIpc(ctx);
    const handler = handlers.get("launcher:open");
    assert.equal(typeof handler, "function");

    const localEvent = {
      senderFrame: {
        parent: null,
        url: pathToFileURL(path.join(UI_DIR, "offline.html")).href,
      },
    };
    const res = await handler(localEvent);
    assert.equal(res, true);
    assert.deepEqual(opened, [
      { reason: "服务器拒绝连接，请确认服务已启动或端口已开放。" },
    ]);
  });
});

describe("formatOfflineReason and showOffline plain-language error mapping", () => {
  it("maps Chromium did-fail-load descriptions and numeric codes to plain Chinese", () => {
    assert.equal(
      formatOfflineReason({ code: -102, description: "ERR_CONNECTION_REFUSED" }),
      "服务器拒绝连接，请确认服务已启动或端口已开放。",
    );
    assert.equal(
      formatOfflineReason({ code: -106, description: "ERR_INTERNET_DISCONNECTED" }),
      "本机网络已断开，请检查网络连接。",
    );
    assert.equal(
      formatOfflineReason({ code: -105, description: "ERR_NAME_NOT_RESOLVED" }),
      "找不到服务器地址，请检查域名或 DNS 设置。",
    );
    assert.equal(
      formatOfflineReason({ code: -118, description: "ERR_CONNECTION_TIMED_OUT" }),
      "连接服务器超时，请检查网络或防火墙设置。",
    );
    assert.equal(
      formatOfflineReason({ code: -202, description: "ERR_CERT_AUTHORITY_INVALID" }),
      "安全证书或 HTTPS 连接异常，请检查服务器证书或系统时间。",
    );
    assert.equal(
      formatOfflineReason(-106),
      "本机网络已断开，请检查网络连接。",
    );
    assert.equal(
      formatOfflineReason("-102"),
      "服务器拒绝连接，请确认服务已启动或端口已开放。",
    );
  });

  it("maps render-process-gone reasons to plain Chinese without leaking raw tokens", () => {
    assert.equal(
      formatOfflineReason({ renderGoneReason: "oom" }),
      "页面因内存不足已关闭，请点击重新连接。",
    );
    assert.equal(
      formatOfflineReason({ renderGoneReason: "crashed" }),
      "页面进程发生崩溃，请点击重新连接。",
    );
    assert.equal(
      formatOfflineReason({ renderGoneReason: "killed" }),
      "页面进程被系统终止，请点击重新连接。",
    );
    assert.equal(
      formatOfflineReason({ renderGoneReason: "clean-exit" }),
      "页面已关闭。",
    );
    const unknownGone = formatOfflineReason({ renderGoneReason: "weird-code" });
    assert.ok(!unknownGone.includes("weird-code"));
    assert.equal(unknownGone, "页面进程意外退出，请点击重新连接。");
  });

  it("falls back safely for unknown technical error codes and preserves clean user copy", () => {
    const unmappedErr = formatOfflineReason("ERR_SOME_FUTURE_CHROMIUM_CODE");
    assert.ok(!unmappedErr.includes("ERR_"));
    assert.equal(
      unmappedErr,
      "网络断开或服务器暂时不可用，恢复后会自动重新载入。",
    );

    const unmappedNum = formatOfflineReason(-9999);
    assert.ok(!unmappedNum.includes("-9999"));

    assert.equal(
      formatOfflineReason(""),
      "网络断开或服务器暂时不可用，恢复后会自动重新载入。",
    );
    assert.equal(formatOfflineReason("连不上服务器"), "连不上服务器");
  });

  it("showOffline stores formatted reason via setOfflineInfo and passes it to offline.html", () => {
    const loaded = [];
    const ctx = {
      UI: UI_DIR,
      windows: {},
      chatRetryTimer: null,
      chatRetry: null,
      chatOffline: false,
      lastOfflineInfo: null,
      config: {
        getActiveProfile: () => ({ name: "云端节点" }),
        peek: () => ({ serverUrl: "https://bot.example.com" }),
      },
      serverOrigin: () => "https://bot.example.com",
      electron: {
        app: {},
        BrowserWindow: function FakeBrowserWindow() {},
        Menu: {},
        Notification: {},
        clipboard: {},
        nativeTheme: { shouldUseDarkColors: false },
        screen: {},
        shell: {},
        systemPreferences: {},
      },
      deps: {
        windowChrome: {},
        windowBounds: {},
        desktopPrefs: {},
        animateWindowBounds: () => {},
        createCompactController: () => ({}),
      },
    };
    const wm = createWindowManager(ctx);
    const fakeWin = {
      isDestroyed: () => false,
      loadFile(filePath, opts) {
        loaded.push({ filePath, opts });
      },
    };
    try {
      wm.showOffline(fakeWin, {
        code: -102,
        description: "ERR_CONNECTION_REFUSED",
      });
      assert.equal(
        ctx.lastOfflineInfo.reason,
        "服务器拒绝连接，请确认服务已启动或端口已开放。",
      );
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].filePath, path.join(UI_DIR, "offline.html"));
      assert.equal(
        loaded[0].opts.query.error,
        "服务器拒绝连接，请确认服务已启动或端口已开放。",
      );
    } finally {
      clearInterval(ctx.chatRetryTimer);
    }
  });
});

describe("offline.js rendering and launcher action", () => {
  it("renders clean error text and invokes launcher:open when #openLauncher is clicked", async () => {
    const elements = new Map([
      ["server", createFakeButton({}, "server")],
      ["status", createFakeButton({}, "status")],
      ["pause", createFakeButton({}, "pause")],
      ["pauseText", createFakeButton({}, "pauseText")],
      ["detail", createFakeButton({}, "detail")],
      ["retry", createFakeButton({}, "retry")],
      ["openLauncher", createFakeButton({}, "openLauncher")],
    ]);
    const invokes = [];
    const sandbox = {
      document: {
        getElementById: (id) => elements.get(id) || null,
      },
      location: {
        search:
          "?error=%E6%9C%8D%E5%8A%A1%E5%99%A8%E6%8B%92%E7%BB%9D%E8%BF%9E%E6%8E%A5%EF%BC%8C%E8%AF%B7%E7%A1%AE%E8%AE%A4%E6%9C%8D%E5%8A%A1%E5%B7%B2%E5%90%AF%E5%8A%A8%E6%88%96%E7%AB%AF%E5%8F%A3%E5%B7%B2%E5%BC%80%E6%94%BE%E3%80%82",
      },
      URLSearchParams,
      asyncButton: () => (fn) => fn(),
      window: {
        chisa: {
          invoke(channel, payload) {
            invokes.push({ channel, payload });
            if (channel === "state:get") {
              return Promise.resolve({
                serverUrl: "https://bot.example.com",
                status: "offline",
                statusText: "离线",
                local: { localPaused: false },
              });
            }
            return Promise.resolve(true);
          },
          onState() {},
        },
      },
      console,
    };
    sandbox.globalThis = sandbox;

    const offlineJsPath = path.join(UI_DIR, "offline.js");
    vm.runInNewContext(fs.readFileSync(offlineJsPath, "utf8"), sandbox, {
      filename: offlineJsPath,
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      elements.get("detail").textContent,
      "服务器拒绝连接，请确认服务已启动或端口已开放。",
    );

    elements.get("openLauncher").click();
    assert.deepEqual(
      invokes.filter((c) => c.channel === "launcher:open"),
      [{ channel: "launcher:open", payload: undefined }],
    );
  });

  it("renders queued-prompt notice banner without raw text and discards via quick-ask:clear-pending", async () => {
    const classes = new Set(["hidden"]);
    const banner = {
      ...createFakeButton({}, "pendingQuickAskBanner"),
      classList: {
        toggle(name, force) {
          if (force) classes.add(name);
          else classes.delete(name);
          return Boolean(force);
        },
        contains: (name) => classes.has(name),
      },
    };
    const elements = new Map([
      ["server", createFakeButton({}, "server")],
      ["status", createFakeButton({}, "status")],
      ["pause", createFakeButton({}, "pause")],
      ["pauseText", createFakeButton({}, "pauseText")],
      ["detail", createFakeButton({}, "detail")],
      ["retry", createFakeButton({}, "retry")],
      ["openLauncher", createFakeButton({}, "openLauncher")],
      ["pendingQuickAskBanner", banner],
      ["pendingQuickAskTitle", createFakeButton({}, "pendingQuickAskTitle")],
      ["pendingQuickAskSub", createFakeButton({}, "pendingQuickAskSub")],
      ["clearPendingQuickAsk", createFakeButton({}, "clearPendingQuickAsk")],
    ]);
    let pending = { count: 1, mode: "quote" };
    const invokes = [];
    const sandbox = {
      document: {
        getElementById: (id) => elements.get(id) || null,
      },
      location: { search: "" },
      URLSearchParams,
      asyncButton: () => (fn) => fn(),
      window: {
        chisa: {
          invoke(channel, payload) {
            invokes.push({ channel, payload });
            if (channel === "state:get") {
              return Promise.resolve({
                serverUrl: "https://bot.example.com",
                status: "offline",
                statusText: "离线",
                local: { localPaused: false },
                pendingQuickAsk: pending,
              });
            }
            if (channel === "quick-ask:clear-pending") {
              pending = null;
              return Promise.resolve(true);
            }
            return Promise.resolve(true);
          },
          onState() {},
        },
      },
      console,
    };
    sandbox.globalThis = sandbox;

    const offlineJsPath = path.join(UI_DIR, "offline.js");
    vm.runInNewContext(fs.readFileSync(offlineJsPath, "utf8"), sandbox, {
      filename: offlineJsPath,
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(banner.classList.contains("hidden"), false);
    assert.match(elements.get("pendingQuickAskTitle").textContent, /1 条待发送.*引用追问/);

    elements.get("clearPendingQuickAsk").click();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      invokes.filter((c) => c.channel === "quick-ask:clear-pending").length,
      1,
    );
    assert.equal(banner.classList.contains("hidden"), true);
  });
});

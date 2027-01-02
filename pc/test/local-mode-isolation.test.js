"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createConfig } = require("../src/config");
const {
  buildLocalServerChildEnv,
  createLocalServerManager,
  hasExplicitProxyEnv,
  mergeNoProxyLoopback,
  proxyEnvFromPacSpec,
} = require("../src/local-server/manager");
const {
  createTrayController,
  formatEnvironmentLabel,
} = require("../src/main/tray");
const {
  createProfileOrchestrator,
} = require("../src/main/profile-orchestrator");
const { createWindowManager } = require("../src/main/window-manager");

function makeTempDir(prefix = "chisabot-pc-local-mode-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSessionRegistry() {
  const map = new Map();
  return {
    fromPartition(part) {
      if (!map.has(part)) {
        const cookies = [];
        map.set(part, {
          partition: part,
          cookies: {
            async set(item) {
              cookies.push(item);
            },
            async flushStore() {},
            async get() {
              return cookies;
            },
          },
          async clearStorageData() {},
          setSpellCheckerEnabled() {},
        });
      }
      return map.get(part);
    },
  };
}

function createFakeBrowserWindowClass(sessionRegistry) {
  const created = [];
  class FakeBrowserWindow {
    constructor(options = {}) {
      this.options = options;
      this._destroyed = false;
      this._title = options.title || "";
      this._listeners = new Map();
      this._url = "";
      this.loadedUrls = [];
      this.loadedFiles = [];
      this.shown = false;
      this.focused = false;
      const part = options.webPreferences?.partition || "persist:default";
      const wcListeners = new Map();
      this.webContents = {
        session: sessionRegistry.fromPartition(part),
        getURL: () => this._url,
        on: (ev, fn) => {
          if (!wcListeners.has(ev)) wcListeners.set(ev, new Set());
          wcListeners.get(ev).add(fn);
        },
        once: (ev, fn) => {
          this.webContents.on(ev, fn);
        },
        send: () => {},
        setWindowOpenHandler: () => {},
        emit: (ev, ...args) => {
          for (const fn of wcListeners.get(ev) || []) fn(...args);
        },
      };
      created.push(this);
    }

    on(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, new Set());
      this._listeners.get(ev).add(fn);
    }

    once(ev, fn) {
      this.on(ev, fn);
    }

    emit(ev, ...args) {
      for (const fn of this._listeners.get(ev) || []) fn(...args);
    }

    setMenu() {}
    setBackgroundColor() {}
    setTitle(t) {
      this._title = t;
    }
    getTitle() {
      return this._title;
    }
    setBounds() {}
    setMinimumSize() {}
    getBounds() {
      return { x: 0, y: 0, width: 1000, height: 700 };
    }
    isDestroyed() {
      return this._destroyed;
    }
    isMinimized() {
      return false;
    }
    isMaximized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    isVisible() {
      return this.shown;
    }
    show() {
      this.shown = true;
    }
    focus() {
      this.focused = true;
    }
    moveTop() {}
    close() {
      this._destroyed = true;
      this.emit("closed");
    }
    destroy() {
      this._destroyed = true;
      this.emit("closed");
    }
    loadURL(url) {
      this._url = url;
      this.loadedUrls.push(url);
      return Promise.resolve();
    }
    loadFile(file, opts) {
      this._url = `file://${file}`;
      this.loadedFiles.push({ file, opts });
      return Promise.resolve();
    }
  }
  return { FakeBrowserWindow, created };
}

describe("pc/src/config.js local mode top-level username cleanup", () => {
  it("clears top-level serverUrl and username when switching to local and restores on cloud", () => {
    const dir = makeTempDir();
    try {
      const cfg = createConfig({
        dir,
        initialConfig: {
          serverUrl: "https://ayase.cn:8443",
          username: "Ayase",
          activeProfileId: "vps:default",
          profiles: [
            {
              id: "vps:default",
              kind: "cloud-https",
              name: "ayase.cn:8443",
              serverUrl: "https://ayase.cn:8443",
              username: "Ayase",
              legacyPartition: true,
            },
          ],
        },
      });
      assert.equal(cfg.peek().username, "Ayase");
      assert.equal(cfg.peek().serverUrl, "https://ayase.cn:8443");

      cfg.upsertProfile({ id: "local", kind: "local", name: "本机运行" });
      cfg.setActiveProfile("local");
      assert.equal(cfg.peek().serverUrl, "");
      assert.equal(cfg.peek().username, "");

      cfg.setActiveProfile("vps:default");
      assert.equal(cfg.peek().serverUrl, "https://ayase.cn:8443");
      assert.equal(cfg.peek().username, "Ayase");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears stale cloud username on startup when activeProfileId is already local", () => {
    const dir = makeTempDir();
    try {
      const cfg = createConfig({
        dir,
        initialConfig: {
          serverUrl: "https://ayase.cn:8443",
          username: "Ayase",
          activeProfileId: "local",
          profiles: [
            { id: "local", kind: "local", name: "本机运行" },
            {
              id: "vps:default",
              kind: "cloud-https",
              name: "ayase.cn:8443",
              serverUrl: "https://ayase.cn:8443",
              username: "Ayase",
            },
          ],
        },
      });
      assert.equal(cfg.peek().serverUrl, "");
      assert.equal(cfg.peek().username, "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pc/src/local-server/manager.js childEnv isolation & NO_PROXY", () => {
  it("strips cloud/model/DB/gateway/secret host env vars case-insensitively and avoids Windows key collisions", () => {
    const hostEnv = {
      PATH: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      HTTP_PROXY: "http://127.0.0.1:10808",
      HTTPS_PROXY: "http://127.0.0.1:10808",
      OPENAI_API_KEY: "sk-cloud-leaked",
      openai_base_url: "https://cloud-openai.example/v1",
      Anthropic_Api_Key: "ant-leaked",
      DEEPSEEK_API_KEY: "ds-leaked",
      GEMINI_API_KEY: "gem-leaked",
      GOOGLE_API_KEY: "goog-leaked",
      AZURE_OPENAI_ENDPOINT: "https://azure.example",
      BOT_PROVIDER: "deepseek",
      bot_model: "deepseek-chat",
      database_url: "postgres://cloud-db.example:5432/chisa",
      PGHOST: "cloud-db.example",
      pgpassword: "secret",
      CHISABOT_AGENT_KERNEL: "dsh",
      chisabot_public_url: "https://ayase.cn:8443",
      MAGPIE_ADMIN_URL: "https://magpie.example",
      AGENT_COMPUTER_URL: "https://agent.example",
      TRUSTED_ORIGINS: "https://ayase.cn:8443",
      KEY_ENCRYPTION_KEY: "must-never-inherit",
      CHISABOT_DESKTOP_LOCAL_TOKEN: "must-never-inherit",
      DSH_HOME: "C:\\Users\\demo\\.dsh",
      port: "9999",
      SERVER_PORT: "3001",
      server_port: "3002",
      node_env: "development",
      NODE_OPTIONS: "--permission",
      ld_preload: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      NO_PROXY: ".internal.corp,localhost",
    };

    const childEnv = buildLocalServerChildEnv(hostEnv, {
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      PORT: "18431",
      CHISABOT_DESKTOP_LOCAL: "true",
      CHISABOT_AGENT_KERNEL: "builtin",
      DATABASE_URL: "pglite:///C:/tmp/pgdata",
      TRUSTED_ORIGINS: "http://127.0.0.1:18431,http://localhost:18431",
      KEY_ENCRYPTION_KEY: "blocked-even-in-override",
    });

    assert.equal(childEnv.PATH, "C:\\Windows\\System32");
    assert.equal(childEnv.SystemRoot, "C:\\Windows");
    assert.equal(childEnv.HTTP_PROXY, "http://127.0.0.1:10808");
    assert.equal(childEnv.PORT, "18431");
    assert.equal(childEnv.NODE_ENV, "production");
    assert.equal(childEnv.CHISABOT_AGENT_KERNEL, "builtin");
    assert.equal(childEnv.DATABASE_URL, "pglite:///C:/tmp/pgdata");

    // Ensure mixed-case host keys and cloud/secret keys were stripped completely
    const keysUpper = new Set(Object.keys(childEnv).map((k) => k.toUpperCase()));
    for (const forbidden of [
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "ANTHROPIC_API_KEY",
      "DEEPSEEK_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "AZURE_OPENAI_ENDPOINT",
      "BOT_PROVIDER",
      "BOT_MODEL",
      "PGHOST",
      "PGPASSWORD",
      "CHISABOT_PUBLIC_URL",
      "MAGPIE_ADMIN_URL",
      "AGENT_COMPUTER_URL",
      "KEY_ENCRYPTION_KEY",
      "CHISABOT_DESKTOP_LOCAL_TOKEN",
      "DSH_HOME",
      "SERVER_PORT",
      // 运行时注入面（release 形态崩溃根因，DS-Bot #4694 同类）：
      // NODE_OPTIONS=--permission 等宿主注入在打包形态下使 ESM/fs 解析立即抛错，
      // dev 机器通常不设这些变量所以测不到，必须在 fork 边界剥离。
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
    ]) {
      assert.equal(keysUpper.has(forbidden), false, `expected ${forbidden} to be stripped`);
    }
    assert.equal("port" in childEnv, false);
    assert.equal("server_port" in childEnv, false);
    assert.equal("SERVER_PORT" in childEnv, false);
    assert.equal("node_env" in childEnv, false);
    assert.equal("database_url" in childEnv, false);

    // Loopback hosts merged into both NO_PROXY and no_proxy
    assert.equal(childEnv.NO_PROXY, ".internal.corp,localhost,127.0.0.1,::1");
    assert.equal(childEnv.no_proxy, ".internal.corp,localhost,127.0.0.1,::1");
  });

  it("mergeNoProxyLoopback merges mixed-case existing entries without duplicates", () => {
    const merged = mergeNoProxyLoopback({
      no_proxy: "127.0.0.1, example.local",
      NO_PROXY: "LOCALHOST, .corp",
    });
    const items = merged.split(",").map((s) => s.toLowerCase());
    assert.deepEqual(items, ["127.0.0.1", "example.local", "localhost", ".corp", "::1"]);
  });

  it("proxyEnvFromPacSpec and hasExplicitProxyEnv translate Electron PAC strings cleanly", () => {
    assert.deepEqual(proxyEnvFromPacSpec("DIRECT"), {});
    assert.deepEqual(proxyEnvFromPacSpec("DIRECT; PROXY 127.0.0.1:7890"), {});
    assert.deepEqual(proxyEnvFromPacSpec("PROXY 127.0.0.1:7890; DIRECT"), {
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
    });
    assert.deepEqual(
      proxyEnvFromPacSpec("SOCKS5 127.0.0.1:7891; PROXY 127.0.0.1:7890; DIRECT"),
      {
        HTTP_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:7890",
      },
    );
    assert.deepEqual(
      proxyEnvFromPacSpec("SOCKS5 u:p@127.0.0.1:7891; DIRECT"),
      { ALL_PROXY: "socks5h://u:p@127.0.0.1:7891" },
    );
    assert.deepEqual(proxyEnvFromPacSpec("HTTPS [::1]:8443"), {
      HTTP_PROXY: "https://[::1]:8443",
      HTTPS_PROXY: "https://[::1]:8443",
    });
    assert.equal(hasExplicitProxyEnv({}), false);
    assert.equal(hasExplicitProxyEnv({ https_proxy: "http://127.0.0.1:7890" }), true);
    assert.equal(hasExplicitProxyEnv({ ALL_PROXY: "socks5://127.0.0.1:1080" }), true);
  });

  it("createLocalServerManager injects NODE_USE_ENV_PROXY=1 and falls back to resolveSystemProxy only when host env has no proxy", async () => {
    const EventEmitter = require("node:events");
    const tmpDir = makeTempDir("chisabot-local-proxy-");
    const devRoot = path.join(tmpDir, "repo");
    fs.mkdirSync(path.join(devRoot, "build-stage", "local-server"), { recursive: true });
    fs.mkdirSync(path.join(devRoot, "server", "drizzle", "meta"), { recursive: true });
    fs.mkdirSync(path.join(devRoot, "examples", "zh-CN"), { recursive: true });
    fs.writeFileSync(path.join(devRoot, "build-stage", "local-server", "server.mjs"), "");
    fs.writeFileSync(path.join(devRoot, "server", "drizzle", "meta", "_journal.json"), "{}");

    const makeFakeFork = (capturedEnvs) => (_entry, _args, opts) => {
      capturedEnvs.push(opts.env);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killed = false;
      child.send = (msg) => {
        if (msg?.type === "init") {
          setImmediate(() => {
            child.emit("message", {
              type: "ready",
              port: Number(opts.env.PORT),
              version: "0.1.0-test",
            });
          });
        }
        if (msg?.type === "shutdown") {
          setImmediate(() => child.emit("exit", 0, null));
        }
      };
      child.kill = () => {
        child.killed = true;
        setImmediate(() => child.emit("exit", 0, "SIGTERM"));
      };
      return child;
    };

    try {
      // Case 1: No proxy in host env -> resolves OS system proxy and injects NODE_USE_ENV_PROXY=1
      const envsNoHostProxy = [];
      const mgr1 = createLocalServerManager({
        userDataDir: path.join(tmpDir, "ud1"),
        devRoot,
        baseEnv: { PATH: process.env.PATH || "" },
        resolveSystemProxy: async () => "PROXY 127.0.0.1:7890; DIRECT",
        forkImpl: makeFakeFork(envsNoHostProxy),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        getMasterKey: async () => "a".repeat(44),
      });
      await mgr1.start();
      await mgr1.stop();
      assert.equal(envsNoHostProxy.length, 1);
      assert.equal(envsNoHostProxy[0].NODE_USE_ENV_PROXY, "1");
      assert.equal(envsNoHostProxy[0].HTTP_PROXY, "http://127.0.0.1:7890");
      assert.equal(envsNoHostProxy[0].HTTPS_PROXY, "http://127.0.0.1:7890");
      assert.ok(envsNoHostProxy[0].NO_PROXY.includes("127.0.0.1"));
      assert.ok(envsNoHostProxy[0].NO_PROXY.includes("localhost"));
      assert.ok(envsNoHostProxy[0].NO_PROXY.includes("::1"));
      assert.equal(envsNoHostProxy[0].ELECTRON_RUN_AS_NODE, "1");
      assert.equal(envsNoHostProxy[0].CHISABOT_DSH_NODE, process.execPath);

      // Case 2: Explicit proxy in host env -> preserves host proxy, does not call resolveSystemProxy
      const envsWithHostProxy = [];
      let resolveCalls = 0;
      const mgr2 = createLocalServerManager({
        userDataDir: path.join(tmpDir, "ud2"),
        devRoot,
        baseEnv: {
          PATH: process.env.PATH || "",
          HTTPS_PROXY: "http://127.0.0.1:9999",
        },
        resolveSystemProxy: async () => {
          resolveCalls += 1;
          return "PROXY 127.0.0.1:7890; DIRECT";
        },
        forkImpl: makeFakeFork(envsWithHostProxy),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        getMasterKey: async () => "a".repeat(44),
      });
      await mgr2.start();
      await mgr2.stop();
      assert.equal(resolveCalls, 0);
      assert.equal(envsWithHostProxy[0].NODE_USE_ENV_PROXY, "1");
      assert.equal(envsWithHostProxy[0].HTTPS_PROXY, "http://127.0.0.1:9999");
      assert.equal(envsWithHostProxy[0].HTTP_PROXY, undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("pc/src/main/tray.js switch failure rollback, dialog alert & clear mode labels", () => {
  it("forces tray menu rebuild and alerts user when switching to local mode fails", async () => {
    const dir = makeTempDir();
    try {
      const cfg = createConfig({
        dir,
        initialConfig: {
          serverUrl: "https://ayase.cn:8443",
          activeProfileId: "vps:default",
          profiles: [
            {
              id: "vps:default",
              kind: "cloud-https",
              name: "ayase.cn:8443",
              serverUrl: "https://ayase.cn:8443",
              legacyPartition: true,
            },
          ],
        },
      });
      const menus = [];
      const tooltips = [];
      const dialogs = [];
      const notifications = [];
      class FakeNotification {
        static isSupported() {
          return true;
        }
        constructor(opts) {
          this.opts = opts;
        }
        show() {
          notifications.push(this.opts);
        }
      }
      const ctx = {
        ASSETS: path.resolve(__dirname, "../assets"),
        config: cfg,
        agent: { state: "online", fullAccess: false },
        localServerManager: null,
        sshTunnelManager: null,
        updater: null,
        tray: {
          setImage() {},
          setToolTip(tip) {
            tooltips.push(tip);
          },
          setContextMenu(menu) {
            menus.push(menu);
          },
        },
        diagnosticsLog: { record() {} },
        electron: {
          app: { quit() {} },
          Tray: class {},
          Menu: {
            buildFromTemplate(template) {
              return template;
            },
          },
          nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
          Notification: FakeNotification,
          dialog: {
            async showMessageBox(opts) {
              dialogs.push(opts);
              return { response: 0 };
            },
          },
        },
        hasConfiguredEnvironment: () => true,
        serverOrigin: () => "https://ayase.cn:8443",
        windowManager: {
          broadcast() {},
          openApp() {},
          openDeviceSettings() {},
          openVpsWizard() {},
          openLogin() {},
        },
        updateController: { openUpdateWindow() {} },
        profileOrchestrator: {
          needsEnroll: () => false,
          async switchProfile(id) {
            assert.equal(id, "local");
            return { ok: false, error: "找不到本地服务端入口文件" };
          },
          repairDevice() {},
          requestPaused() {},
          confirmLogout() {},
        },
      };

      const tc = createTrayController(ctx);
      tc.refreshTray();
      assert.equal(menus.length, 1);
      assert.match(tooltips[0], /云端 \(ayase\.cn:8443\)/);
      assert.equal(menus[0][0].label, "当前模式：云端 (ayase.cn:8443)");

      const switchMenu = menus[0].find((item) => item.label === "切换运行环境");
      const localItem = switchMenu.submenu.find((item) =>
        item.label.includes("本地模式"),
      );
      assert.ok(localItem, "local mode item should exist in tray submenu");
      assert.equal(localItem.checked, false);

      const res = await tc.handleTraySwitchProfile({
        id: "local",
        kind: "local",
        name: "本机运行",
      });
      assert.equal(res.ok, false);
      // Even though activeProfileId remained vps:default, forceRebuild must have rebuilt the menu
      assert.equal(menus.length, 2);
      assert.equal(dialogs.length, 1);
      assert.match(dialogs[0].message, /切换到本地模式失败/);
      assert.match(dialogs[0].detail, /找不到本地服务端入口文件/);
      assert.equal(notifications.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats local mode with loopback port and rebuilds tray when localServerManager status changes", () => {
    const dir = makeTempDir();
    try {
      const cfg = createConfig({
        dir,
        initialConfig: {
          activeProfileId: "local",
          profiles: [{ id: "local", kind: "local", name: "本机运行" }],
        },
      });
      let localStatus = { status: "starting", port: 0, error: "" };
      const menus = [];
      const tooltips = [];
      const ctx = {
        ASSETS: path.resolve(__dirname, "../assets"),
        config: cfg,
        agent: { state: "offline" },
        localServerManager: { status: () => localStatus },
        sshTunnelManager: null,
        updater: null,
        tray: {
          setImage() {},
          setToolTip(tip) {
            tooltips.push(tip);
          },
          setContextMenu(menu) {
            menus.push(menu);
          },
        },
        electron: {
          app: { quit() {} },
          Tray: class {},
          Menu: { buildFromTemplate: (t) => t },
          nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
        },
        hasConfiguredEnvironment: () => true,
        serverOrigin: () =>
          localStatus.port ? `http://127.0.0.1:${localStatus.port}` : "",
        windowManager: { broadcast() {} },
        updateController: {},
        profileOrchestrator: { needsEnroll: () => false },
      };
      const tc = createTrayController(ctx);
      tc.refreshTray();
      assert.equal(menus.length, 1);
      assert.equal(menus[0][0].label, "当前模式：本地模式");

      localStatus = { status: "ready", port: 18431, error: "" };
      tc.refreshTray();
      assert.equal(menus.length, 2);
      assert.equal(menus[1][0].label, "当前模式：本地模式 (127.0.0.1:18431)");
      assert.match(tooltips[1], /本地模式 \(127\.0\.0\.1:18431\)/);
      assert.equal(
        formatEnvironmentLabel(
          { id: "vps:1", kind: "cloud-ssh", name: "my-vps", ssh: { host: "1.2.3.4" } },
          {},
        ),
        "SSH 隧道 (1.2.3.4)",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pc/src/main/profile-orchestrator.js & window-manager.js isolation & race guards", () => {
  it("startLocalMode destroys stale cloud chat/prewarm windows even when prevProfile is null, cancels retry timer, and resets lastWebPath", async () => {
    const dir = makeTempDir();
    try {
      const sessionRegistry = createFakeSessionRegistry();
      const { FakeBrowserWindow } = createFakeBrowserWindowClass(sessionRegistry);
      const cfg = createConfig({
        dir,
        initialConfig: {
          // Legacy state: activeProfileId is empty (prevProfile === null)
          serverUrl: "",
          activeProfileId: "",
          profiles: [],
        },
      });
      const staleCloudChat = new FakeBrowserWindow({
        webPreferences: { partition: "persist:chisabot" },
      });
      staleCloudChat._url = "https://ayase.cn:8443/channel/cloud-123";
      const stalePrewarm = new FakeBrowserWindow({
        webPreferences: { partition: "persist:chisabot" },
      });

      let cancelRetryCalls = 0;
      let disposePrewarmCalls = 0;
      let openChatCalls = 0;
      const retryTimer = setInterval(() => {}, 60_000);
      retryTimer.unref?.();

      const ctx = {
        ROOT_DIR: path.resolve(__dirname, "../src"),
        PARTITION: "persist:chisabot",
        config: cfg,
        windows: { login: null, chat: staleCloudChat, vpsWizard: null, quickAsk: null },
        prewarmedChatWindow: stalePrewarm,
        chatRetryTimer: retryTimer,
        lastWebPath: "/channel/cloud-123",
        profileSwitchEpoch: 0,
        agent: { stop() {} },
        localServerManager: {
          async start() {
            return {
              origin: "http://127.0.0.1:18431",
              port: 18431,
              sessionToken: "local-tok-123",
              dataDir: path.join(dir, "local-server"),
            };
          },
          getOrigin: () => "http://127.0.0.1:18431",
          getSessionToken: () => "local-tok-123",
          status: () => ({ status: "ready", port: 18431, dataDir: path.join(dir, "local-server"), diskBytes: 0 }),
        },
        localWeb: {
          async probeVersion() {
            return "0.1.219";
          },
          statusFor: () => ({ hasLocalBundle: true, mode: "local", bundledVersion: "0.1.219" }),
        },
        electron: {
          app: { getPath: () => dir, isPackaged: false },
          Notification: { isSupported: () => false },
          clipboard: {},
          desktopCapturer: {},
          screen: {},
          session: sessionRegistry,
          shell: {},
        },
        deps: {
          auth: {
            async checkToken() {
              return { ok: false };
            },
          },
          ensureEnrolled: async () => ({ status: "already", message: "" }),
          desktopPrefs: {},
        },
        ensureSessionConfigured: (part) => sessionRegistry.fromPartition(part),
        refreshEgressPolicy() {},
        loopbackFetch: async () => ({
          ok: true,
          async json() {
            return { token: "dev-local-tok", device: { id: "dev_local", name: "local-pc" } };
          },
        }),
        clientInfo: () => ({ clientVersion: "0.1.219", platform: process.platform }),
        serverOrigin: () => "http://127.0.0.1:18431",
        hasConfiguredEnvironment: () => true,
        activePartition: () => "persist:chisabot-local",
        isServerUrl: () => true,
        getOpsMod: () => ({ createOps: () => ({}) }),
        getAgentRuntimeMod: () => ({ attachAgentRuntime: () => ({ bind() {}, onExtra() {} }) }),
        getNodeAgentMod: () => ({
          createNodeAgent: () => ({
            events: { on() {} },
            start() {},
            stop() {},
            state: "online",
          }),
        }),
        getAccessibilityBridge: () => ({}),
        suggestedRoots: () => [],
        pkg: { version: "0.1.219" },
        trayController: { refreshTray() {} },
        windowManager: {
          cancelChatRetry() {
            cancelRetryCalls += 1;
          },
          disposePrewarmedChatWindow() {
            disposePrewarmCalls += 1;
            if (ctx.prewarmedChatWindow && !ctx.prewarmedChatWindow.isDestroyed()) {
              ctx.prewarmedChatWindow.destroy();
            }
            ctx.prewarmedChatWindow = null;
          },
          persistActiveChatWindowBoundsNow() {},
          clearOfflineInfo() {},
          openChat() {
            openChatCalls += 1;
          },
        },
      };

      const po = createProfileOrchestrator(ctx);
      await po.startLocalMode({ openWindow: true });

      assert.equal(staleCloudChat.isDestroyed(), true);
      assert.equal(stalePrewarm.isDestroyed(), true);
      assert.equal(disposePrewarmCalls, 1);
      assert.equal(cancelRetryCalls, 1);
      assert.equal(ctx.chatRetryTimer, null);
      assert.equal(ctx.lastWebPath, "/");
      assert.equal(ctx.config.peek().activeProfileId, "local");
      assert.equal(ctx.profileSwitchEpoch, 1);
      assert.equal(openChatCalls, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("openChat destroys mismatched partition/origin window and locks native mode title; openApp aborts stale cloud probe after switching to local", async () => {
    const dir = makeTempDir();
    try {
      const sessionRegistry = createFakeSessionRegistry();
      const { FakeBrowserWindow, created } =
        createFakeBrowserWindowClass(sessionRegistry);
      const cfg = createConfig({
        dir,
        initialConfig: {
          serverUrl: "https://ayase.cn:8443",
          activeProfileId: "vps:default",
          profiles: [
            {
              id: "vps:default",
              kind: "cloud-https",
              name: "ayase.cn:8443",
              serverUrl: "https://ayase.cn:8443",
              legacyPartition: true,
            },
            { id: "local", kind: "local", name: "本机运行" },
          ],
        },
      });

      let resolveProbe;
      const probePromise = new Promise((resolve) => {
        resolveProbe = resolve;
      });
      let localStartCalls = 0;

      const ctx = {
        ROOT_DIR: path.resolve(__dirname, "../src"),
        UI: path.resolve(__dirname, "../src/ui"),
        UI_URL: "file:///ui",
        FRAME: "dwm",
        WINDOW_ICON: "",
        PARTITION: "persist:chisabot",
        config: cfg,
        windows: { login: null, chat: null, vpsWizard: null, quickAsk: null },
        prewarmedChatWindow: null,
        activeChatBoundsTracker: null,
        chatDomReady: false,
        chatOffline: false,
        chatRetryTimer: null,
        chatRetry: null,
        lastWebPath: "/",
        profileSwitchEpoch: 0,
        lastOfflineInfo: null,
        pendingDeepLink: null,
        pendingQuickAskPrompt: null,
        quitting: false,
        diagnosticsLog: { record() {} },
        electron: {
          app: { isReady: () => true },
          BrowserWindow: FakeBrowserWindow,
          Menu: { buildFromTemplate: () => ({ popup() {} }) },
          Notification: { isSupported: () => false },
          clipboard: { readText: () => "", writeText() {} },
          nativeTheme: { shouldUseDarkColors: false },
          screen: {
            getAllDisplays: () => [],
            getPrimaryDisplay: () => ({
              workArea: { x: 0, y: 0, width: 1440, height: 900 },
            }),
          },
          session: sessionRegistry,
          shell: { openExternal() {} },
          systemPreferences: {},
        },
        deps: {
          windowChrome: {
            frameQuery: () => ({}),
            loginWindowOptions: () => ({}),
            chromeOptions: () => ({}),
            dialogWindowOptions: () => ({}),
          },
          windowBounds: {
            resolveInitialChatBounds: () => ({
              width: 1200,
              height: 800,
              minWidth: 380,
              minHeight: 520,
              maximized: false,
            }),
            attachChatWindowBoundsTracker: () => ({
              markRevealed() {},
              refreshSnapshot() {},
              flushNow() {},
              dispose() {},
            }),
          },
          desktopPrefs: {
            buildContextMenuTemplate: () => [],
            normalizeQuickAskShortcut: () => "CommandOrControl+Shift+Space",
            DEFAULT_QUICK_ASK_SHORTCUT: "CommandOrControl+Shift+Space",
            formatQuickAskShortcutLabel: () => "Ctrl+Shift+Space",
          },
          animateWindowBounds: () => {},
          createCompactController: () => ({
            watch() {},
            toggle() {},
            isCompact: () => false,
            isTransitioning: () => false,
          }),
        },
        hasConfiguredEnvironment: () => true,
        activePartition: () =>
          cfg.getActiveProfile()?.kind === "local"
            ? "persist:chisabot-local"
            : "persist:chisabot",
        serverOrigin: () =>
          cfg.getActiveProfile()?.kind === "local"
            ? "http://127.0.0.1:18431"
            : "https://ayase.cn:8443",
        isServerUrl: (u) => {
          try {
            return new URL(u).origin === ctx.serverOrigin();
          } catch {
            return false;
          }
        },
        ensureSessionConfigured: (part) => sessionRegistry.fromPartition(part),
        probeSessionDetail: () => probePromise,
        profileOrchestrator: {
          async startLocalMode() {
            localStartCalls += 1;
            return { origin: "http://127.0.0.1:18431", port: 18431 };
          },
        },
      };

      const wm = createWindowManager(ctx);

      // 1. Start cloud openApp(); probeSessionDetail is still in flight
      const cloudOpenPromise = wm.openApp();
      assert.ok(ctx.prewarmedChatWindow, "prewarmed cloud window created");
      assert.equal(
        ctx.prewarmedChatWindow.webContents.session.partition,
        "persist:chisabot",
      );

      // 2. While cloud probe is in flight, switch profile to local
      ctx.profileSwitchEpoch += 1;
      cfg.setActiveProfile("local");

      // 3. Stale cloud probe resolves with "offline" -> must NOT open offline launcher!
      resolveProbe({ status: "offline", reason: "云端超时" });
      await cloudOpenPromise;
      assert.equal(ctx.windows.login, null, "stale cloud probe must not open offline launcher");

      // 4. Subsequent openApp() in local mode opens a fresh local window with correct partition & title
      const localWin = await wm.openApp();
      assert.equal(localStartCalls, 1);
      assert.ok(localWin && !localWin.isDestroyed());
      assert.equal(localWin.webContents.session.partition, "persist:chisabot-local");
      assert.equal(localWin.loadedUrls[0], "http://127.0.0.1:18431");
      assert.equal(localWin.getTitle(), "ChisaBot · 本地模式");

      // Page title update from SPA (<title>ChisaBot</title>) must be prevented and keep mode title
      let prevented = false;
      localWin.emit("page-title-updated", {
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      assert.equal(localWin.getTitle(), "ChisaBot · 本地模式");

      // 5. If profile switches back to cloud without manually destroying ctx.windows.chat,
      //    openChat() MUST detect partition/origin mismatch, destroy the local window, and create a cloud window
      cfg.setActiveProfile("vps:default");
      const cloudWin = wm.openChat();
      assert.equal(localWin.isDestroyed(), true, "mismatched local chat window must be destroyed");
      assert.notEqual(cloudWin, localWin);
      assert.equal(cloudWin.webContents.session.partition, "persist:chisabot");
      assert.equal(cloudWin.loadedUrls[0], "https://ayase.cn:8443");
      assert.equal(cloudWin.getTitle(), "ChisaBot · ayase.cn:8443");
      assert.ok(created.length >= 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

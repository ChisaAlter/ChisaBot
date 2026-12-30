"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { deployVps } = require("../src/vps/ssh-deployer");
const { createWindowManager } = require("../src/main/window-manager");

class HangingSshClient extends EventEmitter {
  constructor() {
    super();
    this.connectCalled = false;
    this.ended = false;
    this.destroyed = false;
  }

  connect() {
    this.connectCalled = true;
    // Intentionally never emits ready/error/close to simulate a stalled 15s handshake
  }

  end() {
    this.ended = true;
  }

  destroy() {
    this.destroyed = true;
  }
}

describe("deployVps AbortSignal handshake cancellation", () => {
  it("aborts connectSshWithTofu within one second and tears down ssh2 client", async () => {
    const client = new HangingSshClient();
    const fakeFs = {
      existsSync: () => true,
      readFileSync: () => "#!/bin/sh\necho ok\n",
    };
    const startedAt = Date.now();
    const handle = deployVps(
      {
        host: "203.0.113.10",
        port: 22,
        username: "root",
        authMethod: "password",
        password: "secret-password",
        expectedHostKeySha256: "SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
      { mode: "ssh-tunnel", dir: "/opt/chisabot" },
      null,
      {
        createClient: () => client,
        fsImpl: fakeFs,
        bootstrapScriptPath: "/fake/bootstrap.sh",
        timeoutMs: 15_000,
      },
    );

    setTimeout(() => {
      handle.cancel();
    }, 25);

    const outcome = await handle.promise;
    const elapsedMs = Date.now() - startedAt;

    assert.equal(client.connectCalled, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.cancelled, true);
    assert.equal(client.ended || client.destroyed, true);
    assert.ok(
      elapsedMs < 1000,
      `expected cancellation in <1000ms, got ${elapsedMs}ms`,
    );
  });
});

describe("openVpsWizard close confirmation guard", () => {
  function createStubWindowManager(showMessageBoxImpl) {
    const createdWindows = [];

    class StubBrowserWindow extends EventEmitter {
      constructor() {
        super();
        this.destroyed = false;
        this.shown = false;
        this.closed = false;
        this.webContents = new EventEmitter();
        this.webContents.send = () => {};
        this.webContents.setWindowOpenHandler = () => {};
        createdWindows.push(this);
      }

      isDestroyed() {
        return this.destroyed;
      }

      isVisible() {
        return this.shown;
      }

      show() {
        this.shown = true;
      }

      focus() {}
      setMenu() {}
      loadFile() {}

      close() {
        let prevented = false;
        const ev = {
          preventDefault() {
            prevented = true;
          },
          get defaultPrevented() {
            return prevented;
          },
        };
        this.emit("close", ev);
        if (!prevented) {
          this.closed = true;
          this.destroyed = true;
          this.emit("closed");
        }
        return !prevented;
      }
    }

    const ctx = {
      ROOT_DIR: path.join(__dirname, "..", "src"),
      UI: path.join(__dirname, "..", "src", "ui"),
      FRAME: {},
      WINDOW_ICON: "",
      windows: {},
      activeVpsDeploy: null,
      confirmQueue: [],
      approvalQueue: [],
      config: { peek: () => ({ appearance: {} }) },
      diagnosticsLog: { record() {} },
      electron: {
        app: { getPath: () => "/tmp" },
        BrowserWindow: StubBrowserWindow,
        Menu: {},
        Notification: { isSupported: () => false },
        clipboard: {},
        dialog: { showMessageBox: showMessageBoxImpl },
        nativeTheme: { shouldUseDarkColors: false },
        screen: {
          getPrimaryDisplay: () => ({
            workArea: { x: 0, y: 0, width: 1280, height: 800 },
          }),
        },
        session: {},
        shell: { openExternal() {} },
        systemPreferences: {},
      },
      deps: {
        windowChrome: {
          chromeOptions: () => ({}),
          frameQuery: () => ({}),
          loginWindowOptions: () => ({}),
          dialogWindowOptions: () => ({}),
        },
        windowBounds: {},
        desktopPrefs: {},
        animateWindowBounds: () => {},
        createCompactController: () => ({}),
      },
    };

    const wm = createWindowManager(ctx);
    return { wm, ctx, createdWindows };
  }

  it("prompts on close during active deploy: keep-waiting blocks close, abort cancels deploy and closes", async () => {
    let dialogChoice = 0; // 0 = keep waiting, 1 = abort and close
    let dialogCalls = 0;
    const { wm, ctx } = createStubWindowManager(async () => {
      dialogCalls += 1;
      return { response: dialogChoice };
    });

    const win = wm.openVpsWizard({});
    let cancelledCount = 0;
    ctx.activeVpsDeploy = {
      cancel() {
        cancelledCount += 1;
      },
    };

    // First close attempt: user chooses keep waiting
    const closedImmediately = win.close();
    assert.equal(closedImmediately, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dialogCalls, 1);
    assert.equal(cancelledCount, 0);
    assert.equal(win.closed, false);
    assert.ok(ctx.activeVpsDeploy);

    // Second close attempt: user chooses abort and close
    dialogChoice = 1;
    win.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dialogCalls, 2);
    assert.equal(cancelledCount, 1);
    assert.equal(ctx.activeVpsDeploy, null);
    assert.equal(win.closed, true);
  });

  it("cancels activeVpsDeploy if wizard window closes unexpectedly", () => {
    const { wm, ctx } = createStubWindowManager(async () => ({ response: 0 }));
    const win = wm.openVpsWizard({});
    let cancelled = false;
    ctx.activeVpsDeploy = {
      cancel() {
        cancelled = true;
      },
    };
    win.emit("closed");
    assert.equal(cancelled, true);
    assert.equal(ctx.activeVpsDeploy, null);
  });
});

describe("vps-wizard UI manual SSH connect & cancel feedback", () => {
  class MiniElement {
    constructor(id, tag = "div", value = "") {
      this.id = id;
      this.tagName = tag.toUpperCase();
      this.value = value;
      this.textContent = "";
      this.disabled = false;
      this.checked = id.includes("Save") || id === "saveSshSecret";
      this.open = false;
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      const classes = new Set();
      this.classList = {
        add: (...names) => {
          for (const n of names) classes.add(n);
        },
        remove: (...names) => {
          for (const n of names) classes.delete(n);
        },
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
            return;
          }
          if (force) classes.add(name);
          else classes.delete(name);
        },
        contains: (name) => classes.has(name),
      };
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    async trigger(type) {
      for (const fn of this.listeners.get(type) || []) {
        await fn({ target: this, currentTarget: this, preventDefault() {} });
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    focus() {}
    append() {}
    querySelectorAll() {
      return [];
    }
  }

  function bootWizardScript(invokeHandler) {
    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) {
        const defaultVal =
          id === "manualMode"
            ? "ssh-tunnel"
            : id === "sshAuthMethod" || id === "manualSshAuthMethod"
              ? "password"
              : id === "sshPort" || id === "manualSshPort"
                ? "22"
                : id === "sshUser" || id === "manualSshUser"
                  ? "root"
                  : id === "manualDir" || id === "deployDir"
                    ? "/opt/chisabot"
                    : id === "manualHttpsPort" || id === "deployHttpsPort"
                      ? "8443"
                      : "";
        elements.set(id, new MiniElement(id, "input", defaultVal));
      }
      return elements.get(id);
    };

    const document = {
      getElementById: getEl,
      createElement: (tag) => new MiniElement("", tag),
      querySelector: () => ({ value: "ssh-tunnel" }),
      querySelectorAll: () => [],
    };

    const bridgeWrites = [];
    const windowObj = {
      chisa: {
        invoke: invokeHandler,
        onVpsDeployEvent: () => {},
        onMigrationProgress: () => {},
      },
      chisabotClipboard: {
        writeText: async (text) => {
          bridgeWrites.push(text);
        },
      },
    };

    const scriptPath = path.join(__dirname, "..", "src", "ui", "vps-wizard.js");
    const source = fs.readFileSync(scriptPath, "utf8");
    vm.runInNewContext(source, {
      window: windowObj,
      document,
      location: { search: "" },
      URLSearchParams,
      navigator: {
        clipboard: {
          writeText: async () => {
            throw new Error("vps-wizard must use window.chisabotClipboard bridge");
          },
        },
      },
      initTablist: () => {},
      setProgress: () => {},
      cleanError: (e) => String(e?.message || e || ""),
      setTimeout,
      clearTimeout,
      console,
    });

    return { getEl, bridgeWrites };
  }

  it("verifies host fingerprint and saves cloud-ssh profile in manual ssh-tunnel mode, and opens cloud login in domain mode", async () => {
    const calls = [];
    const { getEl } = bootWizardScript(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "vps:preflight") {
        if (!payload.trustNewHostKey) {
          return {
            ok: false,
            needsTrust: true,
            hostKeySha256: "SHA256:manualfingerprint123",
          };
        }
        return {
          ok: true,
          hostKeySha256: "SHA256:manualfingerprint123",
        };
      }
      if (channel === "vps:save-profile") {
        return { ok: true, profile: { id: "prof-manual", name: payload.name } };
      }
      if (channel === "vps:manual-command") {
        return { command: "curl -fsSL https://example.invalid | sh" };
      }
      return true;
    });

    getEl("manualSshHost").value = "203.0.113.55";
    getEl("manualSshPassword").value = "my-secret";

    // Step 1: verify host fingerprint (needsTrust)
    await getEl("manualVerifyBtn").trigger("click");
    assert.equal(
      getEl("manualHostKeyFingerprint").textContent,
      "SHA256:manualfingerprint123",
    );
    assert.equal(getEl("manualHostKeyCard").classList.contains("hidden"), false);
    assert.equal(getEl("manualSaveConnectBtn").disabled, true);

    // Step 2: trust fingerprint
    await getEl("manualTrustHostBtn").trigger("click");
    assert.equal(
      getEl("manualVerifiedFingerprint").textContent,
      "SHA256:manualfingerprint123",
    );
    assert.equal(getEl("manualSaveConnectBtn").disabled, false);

    // Step 3: save and connect
    await getEl("manualSaveConnectBtn").trigger("click");
    const saveCall = calls.find((c) => c.channel === "vps:save-profile");
    assert.ok(saveCall);
    assert.equal(saveCall.payload.kind, "cloud-ssh");
    assert.equal(saveCall.payload.activate, true);
    assert.equal(saveCall.payload.ssh.host, "203.0.113.55");
    assert.equal(saveCall.payload.ssh.hostKeySha256, "SHA256:manualfingerprint123");
    assert.ok(
      calls.some(
        (c) => c.channel === "window:local" && c.payload === "close",
      ),
    );

    // Domain mode: opens cloud login form with constructed serverUrl
    getEl("manualMode").value = "domain";
    getEl("manualDomain").value = "bot.example.com";
    getEl("manualHttpsPort").value = "8443";
    await getEl("manualOpenCloudLoginBtn").trigger("click");
    const loginCall = calls.find((c) => c.channel === "login:open");
    assert.equal(loginCall?.payload?.mode, "cloud");
    assert.equal(loginCall?.payload?.serverUrl, "https://bot.example.com:8443");
  });

  it("copies manual command through window.chisabotClipboard native bridge", async () => {
    const { getEl, bridgeWrites } = bootWizardScript(async () => true);
    getEl("manualCmdText").textContent = "curl -fsSL https://bot.example.com/install.sh | sh";
    await getEl("copyManualBtn").trigger("click");
    assert.deepEqual(bridgeWrites, [
      "curl -fsSL https://bot.example.com/install.sh | sh",
    ]);
    assert.equal(getEl("copyManualHint").textContent, "已复制到剪贴板");
  });

  it("shows immediate pending feedback when cancelling Step 3 deploy and resets on restart", async () => {
    let finishDeploy;
    const { getEl } = bootWizardScript(async (channel) => {
      if (channel === "vps:preflight") {
        return { ok: true, hostKeySha256: "SHA256:trusted" };
      }
      if (channel === "vps:deploy-start") {
        return new Promise((resolve) => {
          finishDeploy = resolve;
        });
      }
      if (channel === "vps:deploy-cancel") {
        return true;
      }
      return true;
    });

    // Complete Step 1 preflight so trustedHostKeySha256 is set
    getEl("sshHost").value = "203.0.113.10";
    getEl("sshPassword").value = "pass";
    await getEl("preflightBtn").trigger("click");

    // Start deploy (stays pending until finishDeploy is called)
    const startPromise = getEl("startDeployBtn").trigger("click");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getEl("cancelDeployBtn").textContent, "取消部署");
    assert.equal(getEl("cancelDeployBtn").disabled, false);

    // Click cancel while handshake is pending
    await getEl("cancelDeployBtn").trigger("click");
    assert.equal(getEl("cancelDeployBtn").disabled, true);
    assert.equal(getEl("cancelDeployBtn").textContent, "正在取消…");
    assert.equal(getEl("deployHeadline").textContent, "正在取消部署…");

    // Resolve cancelled deploy
    finishDeploy({ ok: false, cancelled: true, error: "部署已取消。" });
    await startPromise;
    assert.equal(getEl("deployHeadline").textContent, "部署已取消");
    assert.equal(getEl("cancelDeployBtn").textContent, "取消部署");
  });
});

"use strict";

const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const genUpdateKey = require("../scripts/gen-update-key");
const shellFp = require("../scripts/shell-fingerprint");
const signUpdate = require("../scripts/sign-update");
const shellRefresh = require("../src/shell-refresh");
const updateSig = require("../src/update-signature");
const updater = require("../src/updater");
const {
  createBeforeQuitHandler,
  createUpdateController,
} = require("../src/main/update-controller");
const { createTrayController } = require("../src/main/tray");
const { deriveUpdateView } = require("../src/ui/update");

const tempRoots = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function createPcFixture(root) {
  const pcRoot = path.join(root, "pc");
  for (const sub of ["build/icons", "assets", "src"]) {
    fs.mkdirSync(path.join(pcRoot, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(pcRoot, "build/icon.ico"), Buffer.from("ico-v1"));
  fs.writeFileSync(
    path.join(pcRoot, "build/icons/chisabot-111111.ico"),
    Buffer.from("sc-v1"),
  );
  fs.writeFileSync(
    path.join(pcRoot, "build/installer.nsh"),
    "!macro customInstall\n!macroend\n",
  );
  fs.writeFileSync(path.join(pcRoot, "assets/icon.png"), Buffer.from("png-v1"));
  fs.writeFileSync(path.join(pcRoot, "src/main.js"), "module.exports = 1;\n");

  const pkg = {
    name: "chisabot-pc",
    version: "0.1.200",
    main: "src/main.js",
    productName: "ChisaBot",
    dependencies: { "electron-updater": "6.8.9" },
    devDependencies: { electron: "35.0.0", "electron-builder": "26.0.0" },
    build: {
      appId: "app.chisabot.pc",
      asar: true,
      win: { target: "nsis" },
      nsis: { oneClick: false },
      electronLanguages: ["zh-CN", "en-US"],
      extraResources: [
        { from: "build-stage/local-server/core", to: "local-server" },
      ],
      files: ["src/**"],
      publish: [{ provider: "generic", url: "https://example.com/updates/" }],
    },
  };
  fs.writeFileSync(
    path.join(pcRoot, "package.json"),
    `${JSON.stringify(pkg, null, 2)}\n`,
  );
  return { pcRoot, pkg };
}

function manifestYaml({ version, fileName, sha512, size }) {
  return [
    `version: ${version}`,
    "files:",
    `  - url: ${fileName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${fileName}`,
    `sha512: ${sha512}`,
    "releaseDate: '2026-12-08T00:00:00.000Z'",
    "",
  ].join("\n");
}

describe("PC previous -> current self-update chain", () => {
  test("gen-update-key creates offline Ed25519 key and blocks in-repo / overwrite", () => {
    const tmp = makeTempDir("chisabot-update-key-");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const errs = [];
    const logs = [];
    const io = { repo, log: (l) => logs.push(l), error: (l) => errs.push(l) };

    assert.equal(
      genUpdateKey.main(["--out", path.join(repo, "leak.pem")], io),
      2,
    );
    assert.match(errs[0] || "", /拒绝把私钥写进仓库目录/);

    const pem = path.join(tmp, "offline-key.pem");
    assert.equal(
      genUpdateKey.main(["--out", pem, "--label", "primary"], io),
      0,
    );
    const entry = JSON.parse(logs.at(-1));
    assert.equal(entry.keyId, updateSig.keyIdOf(entry.publicKey));
    assert.equal(updateSig.parseKeys({ keys: [entry] }).has(entry.keyId), true);
    assert.equal(genUpdateKey.main(["--out", pem], io), 2);
  });

  test("shell-fingerprint ignores extraResources/publish, reacts to win/nsis/asar & src", () => {
    const tmp = makeTempDir("chisabot-shell-fp-");
    const { pcRoot, pkg } = createPcFixture(tmp);
    const prev = shellFp.compute(pcRoot);
    const writePkg = (p) =>
      fs.writeFileSync(path.join(pcRoot, "package.json"), JSON.stringify(p));

    const nonShell = structuredClone(pkg);
    nonShell.version = "0.1.201";
    nonShell.build.extraResources.push({ from: "extra", to: "extra" });
    nonShell.build.publish = [
      { provider: "generic", url: "https://cdn.example.com/" },
    ];
    nonShell.build.files.push("assets/**");
    writePkg(nonShell);
    const afterNonShell = shellFp.compute(pcRoot);
    assert.equal(afterNonShell.hash, prev.hash);
    assert.equal(afterNonShell.clientHash, prev.clientHash);

    fs.writeFileSync(path.join(pcRoot, "src/main.js"), "module.exports = 2;\n");
    const afterCode = shellFp.compute(pcRoot);
    assert.equal(afterCode.hash, prev.hash);
    assert.notEqual(afterCode.clientHash, prev.clientHash);

    const mutations = [
      (p) => {
        p.build.asar = false;
      },
      (p) => {
        p.build.win = { target: "nsis", icon: "build/icon2.ico" };
      },
      (p) => {
        p.build.nsis = { oneClick: true };
      },
    ];
    for (const mutate of mutations) {
      const next = structuredClone(nonShell);
      mutate(next);
      writePkg(next);
      assert.notEqual(shellFp.compute(pcRoot).hash, prev.hash);
    }
  });

  test("previous -> current stamping, Ed25519 sign/verify & tamper rejection", async () => {
    const tmp = makeTempDir("chisabot-update-chain-");
    const pemPath = path.join(tmp, "release.pem");
    const logs = [];
    const code = genUpdateKey.main(["--out", pemPath, "--label", "rel"], {
      repo: path.join(tmp, "repo"),
      log: (l) => logs.push(l),
      error: () => {},
    });
    assert.equal(code, 0);
    const keyEntry = JSON.parse(logs.at(-1));
    const keysFile = path.join(tmp, "update-keys.json");
    fs.writeFileSync(keysFile, JSON.stringify({ keys: [keyEntry] }));
    const loaded = updateSig.loadKeys(keysFile);
    assert.equal(loaded.enforce, true);

    const prevFp = shellFp.compute(
      createPcFixture(path.join(tmp, "prev")).pcRoot,
    );
    const currRoot = createPcFixture(path.join(tmp, "curr")).pcRoot;
    fs.writeFileSync(
      path.join(currRoot, "src/main.js"),
      "module.exports = 'cur';\n",
    );
    const currFp = shellFp.compute(currRoot);
    assert.equal(currFp.hash, prevFp.hash);
    assert.notEqual(currFp.clientHash, prevFp.clientHash);

    const dist = path.join(tmp, "dist");
    fs.mkdirSync(dist, { recursive: true });
    const fileName = "ChisaBot-Setup-0.1.201.exe";
    const installer = path.join(dist, fileName);
    const bytes = Buffer.from("chisabot-installer-payload-v201");
    fs.writeFileSync(installer, bytes);
    const sha512 = crypto.createHash("sha512").update(bytes).digest("base64");

    const base = manifestYaml({
      version: "0.1.201",
      fileName,
      sha512,
      size: bytes.length,
    });
    const stamped = shellFp.stampYaml(base, {
      hash: currFp.hash,
      clientHash: currFp.clientHash,
    });
    const info = {
      version: "0.1.201",
      path: fileName,
      sha512,
      files: [{ url: fileName, sha512, size: bytes.length }],
      chisabotShell: currFp.hash,
      chisabotClient: currFp.clientHash,
      fullInstall: false,
    };
    const sig = updateSig.signManifest(info, fs.readFileSync(pemPath, "utf8"));
    fs.writeFileSync(
      path.join(dist, "latest.yml"),
      signUpdate.writeSignature(stamped, sig),
    );

    const signedInfo = { ...info, [updateSig.SIG_FIELD]: sig };
    const ok = await updateSig.verifyDownloadedUpdate({
      info: signedInfo,
      file: installer,
      keys: loaded.keys,
    });
    assert.equal(ok.keyId, keyEntry.keyId);

    for (const [name, tamper] of Object.entries(signUpdate.TAMPERS)) {
      assert.throws(
        () => updateSig.verifyManifest(tamper(signedInfo), loaded.keys),
        (err) => err instanceof updateSig.UpdateSignatureError,
        name,
      );
    }
    const flip = sig.slice(-4, -3) === "A" ? "B" : "A";
    const badSig = `${sig.slice(0, -4)}${flip}${sig.slice(-3)}`;
    assert.throws(
      () =>
        updateSig.verifyManifest(
          { ...signedInfo, [updateSig.SIG_FIELD]: badSig },
          loaded.keys,
        ),
      (e) => e.code === "ERR_SIGNATURE_MISMATCH",
    );
    await assert.rejects(
      () =>
        updateSig.verifyDownloadedUpdate({
          info: signedInfo,
          file: installer,
          keys: loaded.keys,
          hashFile: (f) => updateSig.sha512File(f, { flipFirstByte: true }),
        }),
      (e) => e.code === "ERR_HASH_MISMATCH",
    );
  });

  test("shell-refresh missing-fingerprint fallback & fullInstall vs incremental vs web-only", () => {
    const tmp = makeTempDir("chisabot-shell-refresh-");
    assert.deepEqual(
      shellRefresh.loadFingerprints(path.join(tmp, "absent.json")),
      {
        shellHash: "",
        clientHash: "",
      },
    );
    assert.equal(
      shellRefresh.needsShellRefresh({ current: "", last: "" }),
      false,
    );
    assert.equal(
      shellRefresh.needsShellRefresh({ current: "aaaa1111", last: "" }),
      true,
    );
    assert.equal(
      shellRefresh.needsShellRefresh({ current: "aaaa1111", last: "aaaa1111" }),
      false,
    );

    const local = { localShell: "s1", localClient: "c1" };
    const cases = [
      [{ chisabotShell: "s2", chisabotClient: "c2" }, local, true, true],
      [{ chisabotShell: "s1", chisabotClient: "c2" }, local, false, true],
      [{ chisabotShell: "s1", chisabotClient: "c1" }, local, false, false],
      [{ chisabotShell: "s1" }, local, false, true],
      [
        { chisabotShell: "s1", chisabotClient: "c1" },
        { localShell: "s1", localClient: "" },
        false,
        true,
      ],
    ];
    for (const [remote, cur, wantFull, wantDl] of cases) {
      assert.equal(
        updater.requiresFullInstall(remote, cur.localShell),
        wantFull,
      );
      assert.equal(updater.requiresClientDownload(remote, cur), wantDl);
    }
  });
});

describe("desktop updater non-intrusive UX, dismissal, mode copy, and tray recovery", () => {
  function createControllerHarness({
    activeProfileKind = "local",
    dismissedUpdateVersion = "",
  } = {}) {
    const notifications = [];
    const createdWindows = [];
    const audits = [];
    const trayRefreshes = [];
    let updaterCallbacks = null;
    const configData = { autoUpdate: true, dismissedUpdateVersion };

    class FakeNotification {
      constructor(opts) {
        this.opts = opts;
        this.handlers = new Map();
        this.shown = false;
        notifications.push(this);
      }
      static isSupported() {
        return true;
      }
      on(event, fn) {
        this.handlers.set(event, fn);
      }
      show() {
        this.shown = true;
      }
      click() {
        this.handlers.get("click")?.();
      }
    }

    class FakeBrowserWindow {
      constructor(opts) {
        this.opts = opts;
        this.events = new Map();
        this.sent = [];
        this.destroyed = false;
        this.visible = false;
        this.focused = 0;
        this.shown = 0;
        this.shownInactive = 0;
        this.webContents = {
          send: (channel, payload) => this.sent.push({ channel, payload }),
          setWindowOpenHandler: () => {},
        };
        createdWindows.push(this);
      }
      setMenu() {}
      loadFile() {}
      on(event, fn) {
        this.events.set(event, fn);
      }
      once(event, fn) {
        this.events.set(event, fn);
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
      isMaximized() {
        return false;
      }
      restore() {}
      show() {
        this.visible = true;
        this.shown += 1;
      }
      focus() {
        this.focused += 1;
      }
      showInactive() {
        this.visible = true;
        this.shownInactive += 1;
      }
      close() {
        this.visible = false;
        this.destroyed = true;
        this.events.get("closed")?.();
      }
      emitReady() {
        this.events.get("ready-to-show")?.();
      }
    }

    const fakeUpdater = {
      feedUrl: "https://updates.example.com",
      state: { status: "idle", version: "", fullInstall: false, manualInstall: false },
      schedule() {},
      stop() {},
      check() {
        this.checked = (this.checked || 0) + 1;
        return this.state;
      },
      install() {},
    };

    const ctx = {
      electron: {
        app: { isPackaged: false },
        BrowserWindow: FakeBrowserWindow,
        Notification: FakeNotification,
        nativeTheme: { shouldUseDarkColors: false },
        screen: {
          getPrimaryDisplay: () => ({
            workArea: { x: 0, y: 0, width: 1440, height: 900 },
          }),
          getDisplayMatching: () => ({
            workArea: { x: 0, y: 0, width: 1440, height: 900 },
          }),
        },
        shell: { openExternal: () => {} },
      },
      deps: {
        buildConfig: {
          resolveManualDownloadUrl: () => "https://updates.example.com/download",
          resolveFeedDetail: () => ({ url: "https://updates.example.com", source: "default" }),
          resolveFeed: () => "https://updates.example.com",
        },
        windowChrome: {
          updateWindowOptions: () => ({}),
          frameQuery: () => ({}),
        },
      },
      BUILD: {},
      ROOT_DIR: path.resolve(__dirname, "../src"),
      UI: path.resolve(__dirname, "../src/ui"),
      WINDOW_ICON: "",
      SHELL_HASH: "s1",
      CLIENT_HASH: "c1",
      pkg: { version: "0.1.220", productName: "ChisaBot", build: {} },
      windows: { chat: null },
      updateWindow: null,
      quitting: false,
      config: {
        peek: () => configData,
        set: (patch) => Object.assign(configData, patch),
        getActiveProfile: () => ({ id: "p1", kind: activeProfileKind }),
        appendAudit: (entry) => audits.push(entry),
      },
      trayController: {
        refreshTray: () => trayRefreshes.push(true),
      },
      getUpdaterMod: () => ({
        createUpdater: (opts) => {
          updaterCallbacks = opts;
          return fakeUpdater;
        },
      }),
      getUpdatePlacementMod: () => ({
        computeUpdateWindowBounds: () => ({ x: 100, y: 100, width: 420, height: 320 }),
      }),
      isServerUrl: () => false,
    };

    const controller = createUpdateController(ctx);
    controller.startUpdater();
    return {
      ctx,
      controller,
      fakeUpdater,
      getCallbacks: () => updaterCallbacks,
      notifications,
      createdWindows,
      configData,
    };
  }

  test("background available/downloaded never steals focus, notification click opens window, and dismissal suppresses prompts", () => {
    const h = createControllerHarness({ activeProfileKind: "local" });
    try {
      const cb = h.getCallbacks();

      // onAvailable does not open updateWindow
      h.fakeUpdater.state = { status: "available", version: "0.1.230", manualInstall: false };
      cb.onAvailable("0.1.230", { manualInstall: false });
      assert.equal(h.createdWindows.length, 0);

      // onDownloaded sends one clickable OS notification without creating/focusing updateWindow
      h.fakeUpdater.state = { status: "downloaded", version: "0.1.230", fullInstall: false };
      cb.onDownloaded("0.1.230");
      assert.equal(h.createdWindows.length, 0);
      assert.equal(h.notifications.length, 1);
      assert.equal(h.notifications[0].shown, true);

      // Explicit user click on OS notification opens and focuses updateWindow
      h.notifications[0].click();
      assert.equal(h.createdWindows.length, 1);
      h.createdWindows[0].emitReady();
      assert.equal(h.createdWindows[0].shown, 1);
      assert.equal(h.createdWindows[0].focused, 1);

      // While window is already visible, promptUpdate refreshes state in place without stealing focus
      const focusBefore = h.createdWindows[0].focused;
      const sentBefore = h.createdWindows[0].sent.length;
      h.controller.promptUpdate("0.1.230");
      assert.equal(h.createdWindows[0].focused, focusBefore);
      assert.equal(h.createdWindows[0].sent.length, sentBefore + 1);
      assert.equal(h.notifications.length, 1);

      // Closing window records dismissal for downloaded version and persists it
      h.createdWindows[0].close();
      assert.equal(h.controller.isVersionDismissed("0.1.230"), true);
      assert.equal(h.configData.dismissedUpdateVersion, "0.1.230");

      // Subsequent reminder / promptUpdate for dismissed version is suppressed
      assert.equal(h.controller.promptUpdate("0.1.230"), false);
      assert.equal(h.notifications.length, 1);

      // Newer version clears dismissal and sends a fresh clickable notification
      h.fakeUpdater.state = { status: "downloaded", version: "0.1.231", fullInstall: false };
      cb.onDownloaded("0.1.231");
      assert.equal(h.configData.dismissedUpdateVersion, "");
      assert.equal(h.notifications.length, 2);

      // currentUpdatePayload includes active deploymentMode
      assert.equal(h.controller.currentUpdatePayload().deploymentMode, "local");
    } finally {
      h.controller.stopTimersForQuit();
    }
  });

  test("deriveUpdateView renders accurate mode-aware restart copy for local, cloud-ssh, and cloud-https", () => {
    const localReady = deriveUpdateView({
      status: "downloaded",
      version: "0.1.230",
      deploymentMode: "local",
      fullInstall: false,
    });
    assert.match(localReady.subtitle, /短暂暂停/);
    assert.match(localReady.subtitle, /自动恢复/);
    assert.doesNotMatch(localReady.subtitle, /全程继续运行/);

    const localFull = deriveUpdateView({
      status: "downloaded",
      version: "0.1.230",
      deploymentMode: "local",
      fullInstall: true,
    });
    assert.match(localFull.subtitle, /短暂暂停/);
    assert.match(localFull.subtitle, /全新安装/);

    const sshReady = deriveUpdateView({
      status: "downloaded",
      version: "0.1.230",
      deploymentMode: "cloud-ssh",
      fullInstall: false,
    });
    assert.match(sshReady.subtitle, /SSH 隧道/);
    assert.match(sshReady.subtitle, /云端机器人全程继续运行/);

    const cloudReady = deriveUpdateView({
      status: "downloaded",
      version: "0.1.230",
      deploymentMode: "cloud-https",
      fullInstall: false,
    });
    assert.match(cloudReady.subtitle, /你的机器人全程继续运行/);
  });

  test("refreshTray exposes error recovery item and persistent manual check item", () => {
    let lastTemplate = [];
    let openedFocus = 0;
    let manualChecked = 0;
    const fakeTray = {
      setImage() {},
      setToolTip() {},
      setContextMenu(menu) {
        lastTemplate = menu;
      },
    };
    const ctx = {
      electron: {
        Menu: { buildFromTemplate: (tpl) => tpl },
        Tray: class {},
        nativeImage: {
          createFromPath() {
            return { resize() { return this; } };
          },
        },
      },
      ASSETS: path.resolve(__dirname, "../assets"),
      tray: fakeTray,
      agent: null,
      updater: { state: { status: "idle", version: "", manualInstall: false } },
      config: {
        peek: () => ({ localPaused: false, serverUrl: "" }),
        getToken: () => "",
        getActiveProfile: () => ({ id: "p1", name: "本机", kind: "local" }),
        listProfiles: () => [{ id: "p1", name: "本机", kind: "local" }],
      },
      hasConfiguredEnvironment: () => true,
      serverOrigin: () => "http://127.0.0.1:4123",
      localServerManager: { status: () => ({ status: "running", port: 4123 }) },
      sshTunnelManager: null,
      profileOrchestrator: { needsEnroll: () => false },
      windowManager: {
        openApp: () => {},
        openDeviceSettings: () => {},
        broadcast: () => {},
      },
      updateController: {
        openUpdateWindow: ({ focus } = {}) => {
          if (focus) openedFocus += 1;
        },
        checkForUpdatesManual: () => {
          manualChecked += 1;
        },
      },
    };

    const trayCtrl = createTrayController(ctx);
    trayCtrl.refreshTray({ force: true });
    const checkItem = lastTemplate.find((item) => item.label === "检查更新…");
    assert.ok(checkItem, "idle tray should include manual Check for updates item");
    checkItem.click();
    assert.equal(manualChecked, 1);

    ctx.updater.state = { status: "error", version: "0.1.230", error: "network" };
    trayCtrl.refreshTray({ force: true });
    const errItem = lastTemplate.find((item) =>
      String(item.label || "").includes("更新失败"),
    );
    assert.ok(errItem, "error tray should include actionable error recovery item");
    errItem.click();
    assert.equal(openedFocus, 1);
  });

  test("installUpdateNow awaits localServerManager.stop and sshTunnelManager.disconnect before updater.install", async () => {
    const h = createControllerHarness({ activeProfileKind: "local" });
    const events = [];
    let releaseLocalStop;
    const localStopGate = new Promise((resolve) => {
      releaseLocalStop = resolve;
    });
    h.ctx.localServerManager = {
      stop: async () => {
        events.push("local-stop-start");
        await localStopGate;
        events.push("local-stop-end");
      },
    };
    h.ctx.sshTunnelManager = {
      disconnect: async () => {
        events.push("ssh-disconnect");
      },
    };
    h.ctx.config.flushSync = () => {
      events.push("config-flush");
    };
    h.fakeUpdater.state = {
      status: "downloaded",
      version: "0.1.230",
      fullInstall: false,
    };
    h.fakeUpdater.install = () => {
      events.push("updater-install");
      return true;
    };

    try {
      const p1 = h.controller.installUpdateNow();
      // Duplicate call while first is in flight should coalesce/ignore
      const p2 = h.controller.installUpdateNow();
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(events, ["local-stop-start", "ssh-disconnect"]);

      releaseLocalStop();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1, true);
      assert.equal(r2, false);
      // updater.install() is scheduled 50ms after cleanup finishes so IPC can resolve cleanly
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(events, [
        "local-stop-start",
        "ssh-disconnect",
        "local-stop-end",
        "config-flush",
        "updater-install",
      ]);
    } finally {
      h.controller.stopTimersForQuit();
    }
  });

  test("createBeforeQuitHandler resolves macOS hold re-entry during async cleanup and releases hold on error", async () => {
    // Scenario A: before-quit re-enters (MacUpdater calling app.quit()) before async cleanup completes
    let releaseCleanup;
    const cleanupGate = new Promise((resolve) => {
      releaseCleanup = resolve;
    });
    let quitCalls = 0;
    const ctxA = {
      quitting: false,
      electron: { globalShortcut: { unregisterAll: () => {} } },
      updater: { installOnQuit: () => "hold" },
      updateController: { stopTimersForQuit: () => {} },
      windowManager: {
        persistActiveChatWindowBoundsNow: () => {},
        disposePrewarmedChatWindow: () => {},
      },
      config: { flushSync: () => {} },
    };
    const fakeAppA = {
      quit: () => {
        quitCalls += 1;
      },
    };
    const qA = createBeforeQuitHandler(ctxA, {
      app: fakeAppA,
      runAsyncQuitCleanup: () => cleanupGate,
    });

    let prevented1 = false;
    qA.handleBeforeQuit({ preventDefault: () => (prevented1 = true) });
    assert.equal(prevented1, true);
    assert.equal(ctxA.quitting, true);

    // Re-entrant before-quit arrives while cleanup is still running -> held until cleanup resolves
    let prevented2 = false;
    qA.handleBeforeQuit({ preventDefault: () => (prevented2 = true) });
    assert.equal(prevented2, true);
    assert.equal(quitCalls, 0);

    // Finishing cleanup triggers app.quit(), and the subsequent before-quit lets Electron exit
    releaseCleanup();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(quitCalls, 1);

    let prevented3 = false;
    qA.handleBeforeQuit({ preventDefault: () => (prevented3 = true) });
    assert.equal(prevented3, false);

    // Scenario B: updater degrades to error after cleanup finished while on macOS hold -> releaseQuitHold quits
    let quitCallsB = 0;
    const ctxB = {
      quitting: false,
      electron: { globalShortcut: { unregisterAll: () => {} } },
      updater: { installOnQuit: () => "hold" },
      updateController: { stopTimersForQuit: () => {} },
      windowManager: {
        persistActiveChatWindowBoundsNow: () => {},
        disposePrewarmedChatWindow: () => {},
      },
      config: { flushSync: () => {} },
    };
    const qB = createBeforeQuitHandler(ctxB, {
      app: {
        quit: () => {
          quitCallsB += 1;
        },
      },
      runAsyncQuitCleanup: async () => {},
    });

    let prevB1 = false;
    qB.handleBeforeQuit({ preventDefault: () => (prevB1 = true) });
    assert.equal(prevB1, true);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(quitCallsB, 0);

    qB.releaseQuitHold();
    assert.equal(quitCallsB, 1);
    let prevB2 = false;
    qB.handleBeforeQuit({ preventDefault: () => (prevB2 = true) });
    assert.equal(prevB2, false);
  });

  test("updater.installOnQuit catches sync throw from macOS quitAndInstall and falls back to normal exit", async () => {
    const { EventEmitter } = require("node:events");
    const fakeAutoUpdater = new EventEmitter();
    fakeAutoUpdater.setFeedURL = () => {};
    fakeAutoUpdater.checkForUpdates = async () => ({
      updateInfo: { version: "0.1.230" },
    });
    fakeAutoUpdater.downloadUpdate = async () => {};
    fakeAutoUpdater.quitAndInstall = () => {
      throw new Error("Squirrel proxy failed to bind");
    };

    const warnings = [];
    const u = updater.createUpdater({
      autoUpdater: fakeAutoUpdater,
      feedUrl: "https://updates.example.com",
      currentVersion: "0.1.220",
      isPackaged: true,
      platform: "darwin",
      execPath: "/Applications/ChisaBot.app/Contents/MacOS/ChisaBot",
      spawnSync: () => ({ status: 0, stdout: "Signature size=4096\n", stderr: "" }),
      updateKeys: { enforce: true, keys: [{ keyId: "k1", publicKey: "dummy" }] },
      verifyDownload: async () => ({ keyId: "k1" }),
      fetchManifest: async () => ({
        version: "0.1.230",
        path: "ChisaBot-0.1.230-mac.zip",
        sha512: "abc",
      }),
      logger: { info: () => {}, warn: (m) => warnings.push(m) },
    });

    assert.equal(u.supported, true);
    assert.equal(u.signing, true);
    fakeAutoUpdater.emit("update-downloaded", {
      version: "0.1.230",
      downloadedFile: "/tmp/fake.zip",
    });
    await u.settled();
    assert.equal(u.state.status, "downloaded");

    assert.equal(u.installOnQuit(), false);
    assert.ok(warnings.some((m) => m.includes("Squirrel proxy failed to bind")));
  });

  test("createUpdateController lazily reads dismissedUpdateVersion when ctx.config is attached after construction", () => {
    const h = createControllerHarness({ activeProfileKind: "local" });
    const deferredConfig = h.ctx.config;
    h.configData.dismissedUpdateVersion = "0.1.230";

    const lateCtx = { ...h.ctx, config: null };
    const ctrl = createUpdateController(lateCtx);
    lateCtx.config = deferredConfig;
    lateCtx.updater = {
      state: { status: "downloaded", version: "0.1.230", fullInstall: false },
    };

    try {
      assert.equal(ctrl.isVersionDismissed("0.1.230"), true);
      assert.equal(ctrl.promptUpdate("0.1.230"), false);
    } finally {
      ctrl.stopTimersForQuit();
    }
  });
});

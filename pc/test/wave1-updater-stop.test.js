"use strict";

const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const genUpdateKey = require("../scripts/gen-update-key");
const shellFp = require("../scripts/shell-fingerprint");
const signUpdate = require("../scripts/sign-update");
const updateSig = require("../src/update-signature");
const updater = require("../src/updater");
const {
  createUpdateController,
  DEFAULT_UPDATE_STOP_TIMEOUT_MS,
} = require("../src/main/update-controller");
const { createLocalServerManager } = require("../src/local-server/manager");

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

function createMinimalControllerCtx({
  updaterInstance,
  localServerManager = null,
  sshTunnelManager = null,
  events = [],
  audits = [],
  diagnostics = [],
} = {}) {
  const configData = { autoUpdate: true, dismissedUpdateVersion: "" };
  const ctx = {
    electron: {
      app: { isPackaged: true },
      BrowserWindow: class {},
      Notification: { isSupported: () => false },
      nativeTheme: { shouldUseDarkColors: false },
      screen: {
        getPrimaryDisplay: () => ({
          workArea: { x: 0, y: 0, width: 1440, height: 900 },
        }),
        getDisplayMatching: () => ({
          workArea: { x: 0, y: 0, width: 1440, height: 900 },
        }),
      },
      shell: { openExternal: async () => {} },
    },
    deps: {
      buildConfig: {
        resolveManualDownloadUrl: () => "https://releases.chisabot.com/latest",
        resolveFeedDetail: () => ({
          url: "https://releases.chisabot.com/win/",
          source: "build",
        }),
        resolveFeed: () => "https://releases.chisabot.com/win/",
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
    SHELL_HASH: "shell-v1",
    CLIENT_HASH: "client-v1",
    pkg: { version: "0.1.223", productName: "ChisaBot", build: {} },
    windows: { chat: null },
    updateWindow: null,
    quitting: false,
    updater: updaterInstance,
    localServerManager,
    sshTunnelManager,
    agent: {
      stop: () => events.push("agent:stop"),
    },
    windowManager: {
      persistActiveChatWindowBoundsNow: () => events.push("window:persist"),
    },
    disposeResidentWinHelper: () => events.push("winHelper:dispose"),
    diagnosticsLog: {
      record: (entry) => diagnostics.push(entry),
    },
    config: {
      peek: () => configData,
      set: (patch) => Object.assign(configData, patch),
      getActiveProfile: () => ({ id: "local", kind: "local" }),
      appendAudit: (entry) => audits.push(entry),
      flushSync: () => events.push("config:flushSync"),
      flushAuditSync: () => events.push("config:flushAuditSync"),
    },
    trayController: {
      refreshTray: () => {},
    },
    getUpdaterMod: () => updater,
    getUpdatePlacementMod: () => ({
      computeUpdateWindowBounds: () => ({
        x: 0,
        y: 0,
        width: 420,
        height: 320,
      }),
    }),
    isServerUrl: () => false,
  };
  return { ctx, audits, diagnostics, events };
}

function makeMockResponse(status, { headers = {}, body = "" } = {}) {
  const fetchHeaders = new Headers();
  for (const [k, v] of Object.entries(headers)) {
    fetchHeaders.set(k, v);
  }
  return new Response(status >= 300 && status < 400 ? null : body, {
    status,
    headers: fetchHeaders,
  });
}

describe("Wave 1 — Update install waits for localServerManager & PGlite graceful stop", () => {
  test("installUpdateNow awaits async localServerManager.stop() past 50ms before calling updater.install()", async () => {
    assert.ok(DEFAULT_UPDATE_STOP_TIMEOUT_MS >= 5000);
    const events = [];
    let stopCompleted = false;
    let installCalls = 0;

    const localServerManager = {
      async stop() {
        events.push("localServer:stop:start");
        // Simulate PGlite WAL checkpoint + process exit taking 120ms (> legacy 50ms fixed timer)
        await new Promise((resolve) => setTimeout(resolve, 120));
        stopCompleted = true;
        events.push("localServer:stop:done");
      },
    };
    const sshTunnelManager = {
      async disconnect() {
        events.push("ssh:disconnect:start");
        await new Promise((resolve) => setTimeout(resolve, 40));
        events.push("ssh:disconnect:done");
      },
    };
    const fakeUpdater = {
      state: {
        status: "downloaded",
        version: "0.1.224",
        fullInstall: false,
        manualInstall: false,
      },
      stop: () => events.push("updater:stopTimers"),
      install() {
        installCalls += 1;
        events.push(`updater:install(stopCompleted=${stopCompleted})`);
        return true;
      },
    };

    const { ctx } = createMinimalControllerCtx({
      updaterInstance: fakeUpdater,
      localServerManager,
      sshTunnelManager,
      events,
    });
    const controller = createUpdateController(ctx, { stopTimeoutMs: 2000 });

    const installPromise = controller.installUpdateNow();
    // Concurrent duplicate click must coalesce onto the same in-flight shutdown & install
    const duplicatePromise = controller.installUpdateNow();

    // At 70ms (past the old 50ms setTimeout!), PGlite is still flushing so installer MUST NOT have launched
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(stopCompleted, false);
    assert.equal(installCalls, 0);

    const [ok1, ok2] = await Promise.all([installPromise, duplicatePromise]);
    assert.equal(ok1, true);
    assert.equal(ok2, true);
    assert.equal(stopCompleted, true);
    assert.equal(installCalls, 1);

    const stopDoneIdx = events.indexOf("localServer:stop:done");
    const sshDoneIdx = events.indexOf("ssh:disconnect:done");
    const flushIdx = events.indexOf("config:flushSync");
    const installIdx = events.indexOf("updater:install(stopCompleted=true)");
    assert.ok(stopDoneIdx >= 0, "localServerManager.stop must complete");
    assert.ok(sshDoneIdx >= 0, "sshTunnelManager.disconnect must complete");
    assert.ok(
      installIdx > stopDoneIdx,
      "updater.install must run after localServer stop finishes",
    );
    assert.ok(
      installIdx > sshDoneIdx,
      "updater.install must run after ssh disconnect finishes",
    );
    assert.ok(
      installIdx > flushIdx,
      "config flush must happen before updater.install",
    );
  });

  test("installUpdateNow enforces bounded timeout when localServerManager.stop() hangs and never deadlocks", async () => {
    const events = [];
    const audits = [];
    const diagnostics = [];
    let installCalls = 0;

    const hungLocalServer = {
      stop() {
        events.push("localServer:stop:hung");
        return new Promise(() => {
          // Intentionally never resolves
        });
      },
    };
    const fakeUpdater = {
      state: {
        status: "downloaded",
        version: "0.1.224",
        fullInstall: true,
        manualInstall: false,
      },
      stop: () => {},
      install() {
        installCalls += 1;
        events.push("updater:install");
        return true;
      },
    };

    const { ctx } = createMinimalControllerCtx({
      updaterInstance: fakeUpdater,
      localServerManager: hungLocalServer,
      events,
      audits,
      diagnostics,
    });
    const controller = createUpdateController(ctx, { stopTimeoutMs: 80 });

    const startedAt = Date.now();
    const ok = await controller.installUpdateNow();
    const elapsed = Date.now() - startedAt;

    assert.equal(ok, true);
    assert.equal(installCalls, 1);
    assert.ok(
      elapsed >= 60 && elapsed < 1500,
      `expected bounded timeout around 80ms, got ${elapsed}ms`,
    );
    assert.ok(
      audits.some(
        (entry) =>
          entry.operation === "update_log" &&
          entry.outcome === "warn" &&
          entry.summary.includes("超时"),
      ),
      "timeout warning should be recorded in update audit log",
    );
    assert.ok(
      diagnostics.some((entry) => entry.event === "update_stop_timeout"),
      "timeout event should be recorded in diagnostics log",
    );
  });

  test("installUpdateNow catches localServerManager.stop() rejection and still proceeds with installation", async () => {
    const events = [];
    const audits = [];
    let installCalls = 0;

    const failingLocalServer = {
      async stop() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("IPC channel already closed");
      },
    };
    const fakeUpdater = {
      state: {
        status: "downloaded",
        version: "0.1.224",
        fullInstall: false,
        manualInstall: false,
      },
      stop: () => {},
      install() {
        installCalls += 1;
        events.push("updater:install");
      },
    };

    const { ctx } = createMinimalControllerCtx({
      updaterInstance: fakeUpdater,
      localServerManager: failingLocalServer,
      events,
      audits,
    });
    const controller = createUpdateController(ctx, { stopTimeoutMs: 1000 });

    const ok = await controller.installUpdateNow();
    assert.equal(ok, true);
    assert.equal(installCalls, 1);
    assert.ok(
      audits.some(
        (entry) =>
          entry.operation === "update_log" &&
          entry.outcome === "warn" &&
          entry.summary.includes("IPC channel already closed"),
      ),
    );
  });

  test("integrates with real createLocalServerManager IPC shutdown handshake before launching installer", async () => {
    const tmp = makeTempDir("chisabot-wave1-lsm-");
    const devRoot = path.join(tmp, "pc");
    const coreDir = path.join(devRoot, "build-stage", "local-server", "core");
    fs.mkdirSync(coreDir, { recursive: true });
    fs.writeFileSync(path.join(coreDir, "server.mjs"), "// stub\n");

    let childExited = false;
    let shutdownReceived = false;

    const fakeFork = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.exitCode = null;
      proc.killed = false;
      proc.connected = true;
      proc.send = (msg) => {
        if (msg?.type === "init") {
          setTimeout(() => {
            proc.emit("message", {
              type: "ready",
              port: 18431,
              version: "0.1.223",
            });
          }, 10);
        } else if (msg?.type === "shutdown") {
          shutdownReceived = true;
          // Simulate PGlite WAL flush taking 90ms before process exit
          setTimeout(() => {
            proc.exitCode = 0;
            proc.connected = false;
            childExited = true;
            proc.emit("exit", 0, null);
          }, 90);
        }
      };
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 0;
        childExited = true;
        proc.emit("exit", 0, "SIGTERM");
      };
      return proc;
    };

    const manager = createLocalServerManager({
      userDataDir: path.join(tmp, "userData"),
      devRoot,
      forkImpl: fakeFork,
      fetchImpl: async () => ({ ok: true, status: 200 }),
      getMasterKey: async () => crypto.randomBytes(32).toString("base64"),
      stopTimeoutMs: 2000,
    });

    await manager.start();
    assert.equal(manager.status().status, "ready");

    let childExitedAtInstallTime = false;
    const fakeUpdater = {
      state: {
        status: "downloaded",
        version: "0.1.224",
        fullInstall: false,
        manualInstall: false,
      },
      stop: () => {},
      install() {
        childExitedAtInstallTime = childExited;
        return true;
      },
    };

    const { ctx } = createMinimalControllerCtx({
      updaterInstance: fakeUpdater,
      localServerManager: manager,
    });
    const controller = createUpdateController(ctx, { stopTimeoutMs: 3000 });

    const ok = await controller.installUpdateNow();
    assert.equal(ok, true);
    assert.equal(shutdownReceived, true);
    assert.equal(childExitedAtInstallTime, true);
    assert.equal(manager.status().status, "stopped");
  });
});

describe("Wave 1 — Trusted redirect host allowlist, downgrade block, and sensitive header stripping", () => {
  const sampleManifest = [
    "version: 0.1.230",
    "files:",
    "  - url: ChisaBot-0.1.230-x64-setup.exe",
    "    sha512: AAAA",
    "    size: 1024",
    "path: ChisaBot-0.1.230-x64-setup.exe",
    "sha512: AAAA",
    "",
  ].join("\n");

  test("allows same-origin HTTPS redirects and multi-hop GitHub Release / CDN redirects", async () => {
    const visited = [];
    const fetchImpl = async (url, init) => {
      visited.push({ url, init });
      if (
        url ===
        "https://github.com/ChisaAlter/ChisaBot/releases/latest/download/latest.yml"
      ) {
        return makeMockResponse(302, {
          headers: {
            location:
              "/ChisaAlter/ChisaBot/releases/download/v0.1.230/latest.yml",
          },
        });
      }
      if (
        url ===
        "https://github.com/ChisaAlter/ChisaBot/releases/download/v0.1.230/latest.yml"
      ) {
        return makeMockResponse(302, {
          headers: {
            location:
              "https://release-assets.githubusercontent.com/github-production-release-asset/latest.yml?sig=1",
          },
        });
      }
      if (url.startsWith("https://release-assets.githubusercontent.com/")) {
        return makeMockResponse(307, {
          headers: {
            location:
              "https://objects.githubusercontent.com/github-production-release-asset/final-latest.yml",
          },
        });
      }
      if (url.startsWith("https://objects.githubusercontent.com/")) {
        return makeMockResponse(200, { body: sampleManifest });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const parsed = await updater.defaultFetchManifest(
      "https://github.com/ChisaAlter/ChisaBot/releases/latest/download/",
      { platform: "win32", fetchImpl },
    );
    assert.equal(parsed.version, "0.1.230");
    assert.equal(visited.length, 4);
    for (const hop of visited) {
      assert.equal(hop.init.redirect, "manual");
    }

    // Same-origin custom self-hosted feed redirect is also allowed
    const selfHostedCalls = [];
    const selfHostedParsed = await updater.defaultFetchManifest(
      "https://updates.corp.internal/chisabot/",
      {
        platform: "darwin",
        fetchImpl: async (url) => {
          selfHostedCalls.push(url);
          if (url === "https://updates.corp.internal/chisabot/latest-mac.yml") {
            return makeMockResponse(301, {
              headers: {
                location:
                  "https://updates.corp.internal/chisabot/v0.1.230/latest-mac.yml",
              },
            });
          }
          return makeMockResponse(200, { body: sampleManifest });
        },
      },
    );
    assert.equal(selfHostedParsed.version, "0.1.230");
    assert.equal(selfHostedCalls.length, 2);

    // Explicit trustedHosts configuration permits approved enterprise CDN host
    const customCdnParsed = await updater.defaultFetchManifest(
      "https://updates.corp.internal/chisabot/",
      {
        platform: "win32",
        trustedHosts: ["cdn.corp-mirror.internal"],
        fetchImpl: async (url) => {
          if (url === "https://updates.corp.internal/chisabot/latest.yml") {
            return makeMockResponse(302, {
              headers: {
                location:
                  "https://cdn.corp-mirror.internal/artifacts/latest.yml",
              },
            });
          }
          return makeMockResponse(200, { body: sampleManifest });
        },
      },
    );
    assert.equal(customCdnParsed.version, "0.1.230");
  });

  test("blocks cross-origin redirects to untrusted third-party hosts before issuing redirected request", async () => {
    const requestedUrls = [];
    const maliciousTargets = [
      "https://evil.attacker.example/latest.yml",
      "https://github.com.attacker.example/latest.yml",
      "https://evil-githubusercontent.com/latest.yml",
      "https://objects.githubusercontent.com:8443/non-standard-port.yml",
    ];

    for (const badLocation of maliciousTargets) {
      requestedUrls.length = 0;
      await assert.rejects(
        () =>
          updater.defaultFetchManifest(
            "https://releases.chisabot.com/desktop/",
            {
              platform: "win32",
              fetchImpl: async (url) => {
                requestedUrls.push(url);
                return makeMockResponse(302, {
                  headers: { location: badLocation },
                });
              },
            },
          ),
        (err) =>
          err instanceof updater.UpdateRedirectError &&
          err.code === "ERR_UNTRUSTED_REDIRECT_HOST",
        `Expected ${badLocation} to be rejected as untrusted redirect host`,
      );
      assert.deepEqual(
        requestedUrls,
        ["https://releases.chisabot.com/desktop/latest.yml"],
        "must never connect to untrusted redirect destination",
      );
    }
  });

  test("blocks HTTPS -> HTTP downgrade redirects even to same host or allowlisted CDN host", async () => {
    const downgradeLocations = [
      "http://releases.chisabot.com/desktop/latest.yml",
      "http://objects.githubusercontent.com/asset/latest.yml",
      "http://github.com/ChisaAlter/ChisaBot/releases/download/v0.1.230/latest.yml",
      "http://127.0.0.1:9000/latest.yml",
    ];

    for (const downgradeUrl of downgradeLocations) {
      const requestedUrls = [];
      await assert.rejects(
        () =>
          updater.fetchWithTrustedRedirects(
            "https://releases.chisabot.com/desktop/ChisaBot-0.1.230-x64-setup.exe",
            {
              fetchImpl: async (url) => {
                requestedUrls.push(url);
                return makeMockResponse(302, {
                  headers: { location: downgradeUrl },
                });
              },
            },
          ),
        (err) =>
          err instanceof updater.UpdateRedirectError &&
          err.code === "ERR_REDIRECT_DOWNGRADE",
        `Expected ${downgradeUrl} to be rejected as HTTPS->HTTP downgrade`,
      );
      assert.equal(requestedUrls.length, 1);
    }
  });

  test("strips Authorization, Cookie, and API token headers on cross-origin redirects without mutating caller headers", async () => {
    const callerHeaders = {
      Authorization: "Bearer secret-release-token",
      Cookie: "session=confidential",
      "Proxy-Authorization": "Basic cHJveHk6cGFzcw==",
      "X-Api-Key": "internal-key",
      Accept: "application/octet-stream",
    };
    const seenHops = [];

    const response = await updater.fetchWithTrustedRedirects(
      "https://releases.chisabot.com/win/ChisaBot-0.1.230-x64-setup.exe",
      {
        headers: callerHeaders,
        fetchImpl: async (url, init) => {
          seenHops.push({ url, headers: { ...init.headers } });
          if (
            url ===
            "https://releases.chisabot.com/win/ChisaBot-0.1.230-x64-setup.exe"
          ) {
            // Same-origin hop first: headers stay intact
            return makeMockResponse(302, {
              headers: {
                location:
                  "https://releases.chisabot.com/win/v0.1.230/ChisaBot-0.1.230-x64-setup.exe",
              },
            });
          }
          if (
            url ===
            "https://releases.chisabot.com/win/v0.1.230/ChisaBot-0.1.230-x64-setup.exe"
          ) {
            // Cross-origin hop to GitHub CDN: sensitive headers must be stripped
            return makeMockResponse(302, {
              headers: {
                location:
                  "https://objects.githubusercontent.com/release-asset/ChisaBot-0.1.230-x64-setup.exe",
              },
            });
          }
          if (url.startsWith("https://objects.githubusercontent.com/")) {
            // Redirect back to initial origin: stripped credentials must NEVER be resurrected
            return makeMockResponse(302, {
              headers: {
                location: "https://releases.chisabot.com/win/final-mirror.exe",
              },
            });
          }
          return makeMockResponse(200, { body: "installer-binary-payload" });
        },
      },
    );

    assert.equal(response.status, 200);
    assert.equal(seenHops.length, 4);
    // Caller's original headers object must remain unmutated
    assert.equal(callerHeaders.Authorization, "Bearer secret-release-token");

    // Hop 0 & Hop 1 (same origin): Authorization present
    assert.equal(
      seenHops[0].headers.Authorization,
      "Bearer secret-release-token",
    );
    assert.equal(
      seenHops[1].headers.Authorization,
      "Bearer secret-release-token",
    );

    // Hop 2 (cross-origin CDN) & Hop 3 (after cross-origin): all sensitive headers stripped
    for (const hop of [seenHops[2], seenHops[3]]) {
      assert.equal(hop.headers.Authorization, undefined);
      assert.equal(hop.headers.Cookie, undefined);
      assert.equal(hop.headers["Proxy-Authorization"], undefined);
      assert.equal(hop.headers["X-Api-Key"], undefined);
      assert.equal(hop.headers.Accept, "application/octet-stream");
    }
  });

  test("guards electron-updater httpExecutor for both manifest requests and installer downloads", async () => {
    const dispatched = [];
    const fakeExecutor = {
      doApiRequest(options) {
        dispatched.push({
          kind: "api",
          host: options.hostname,
          protocol: options.protocol,
          headers: { ...options.headers },
        });
        return Promise.resolve("version: 0.1.230\n");
      },
      doDownload(requestOptions, downloadContext) {
        dispatched.push({
          kind: "download",
          host: requestOptions.hostname,
          protocol: requestOptions.protocol,
          headers: { ...requestOptions.headers },
        });
        downloadContext.callback(null);
      },
    };

    updater.guardHttpExecutorRedirects(fakeExecutor, {
      getFeedUrl: () =>
        "https://github.com/ChisaAlter/ChisaBot/releases/latest/download/",
    });

    // Hop 0 on github.com -> Hop 1 on objects.githubusercontent.com (allowed, strips Authorization)
    const hop0Opts = {
      protocol: "https:",
      hostname: "github.com",
      path: "/ChisaAlter/ChisaBot/releases/latest/download/ChisaBot-setup.exe",
      headers: {
        Authorization: "token secret-gh-pat",
        "User-Agent": "electron-builder",
      },
    };
    let dlErr = null;
    fakeExecutor.doDownload(hop0Opts, { callback: (e) => (dlErr = e) }, 0);
    assert.equal(dlErr, null);

    const hop1CdnOpts = {
      ...hop0Opts,
      protocol: "https:",
      hostname: "objects.githubusercontent.com",
      path: "/github-production-release-asset/ChisaBot-setup.exe",
      headers: { ...hop0Opts.headers },
    };
    fakeExecutor.doDownload(hop1CdnOpts, { callback: (e) => (dlErr = e) }, 1);
    assert.equal(dlErr, null);
    assert.equal(dispatched.at(-1).headers.Authorization, undefined);
    assert.equal(dispatched.at(-1).headers["User-Agent"], "electron-builder");

    // Malicious redirect hop to third-party domain is blocked before origDoDownload runs
    const countBeforeEvil = dispatched.length;
    const hopEvilOpts = {
      ...hop0Opts,
      protocol: "https:",
      hostname: "malware.attacker.invalid",
      path: "/payload.exe",
    };
    fakeExecutor.doDownload(hopEvilOpts, { callback: (e) => (dlErr = e) }, 1);
    assert.ok(dlErr instanceof updater.UpdateRedirectError);
    assert.equal(dlErr.code, "ERR_UNTRUSTED_REDIRECT_HOST");
    assert.equal(dispatched.length, countBeforeEvil);

    // HTTPS -> HTTP downgrade hop in doApiRequest is rejected
    const hopDowngradeOpts = {
      ...hop0Opts,
      protocol: "http:",
      hostname: "objects.githubusercontent.com",
      path: "/latest.yml",
    };
    await assert.rejects(
      () => fakeExecutor.doApiRequest(hopDowngradeOpts),
      (err) =>
        err instanceof updater.UpdateRedirectError &&
        err.code === "ERR_REDIRECT_DOWNGRADE",
    );
  });
});

describe("Wave 1 — Red Line 4 full previous -> current self-update chain with Ed25519 signing, fingerprint branching, and safe stop", () => {
  function setupSignedReleaseFixture({
    prevShell = "shell-hash-v1",
    prevClient = "client-hash-v1",
    nextShell = "shell-hash-v1",
    nextClient = "client-hash-v2",
    version = "0.1.224",
    fullInstall = false,
  } = {}) {
    const tmp = makeTempDir("chisabot-wave1-chain-");
    const pemPath = path.join(tmp, "offline-signing.pem");
    const keyLogs = [];
    assert.equal(
      genUpdateKey.main(["--out", pemPath, "--label", "wave1-rel"], {
        repo: path.join(tmp, "repo"),
        log: (line) => keyLogs.push(line),
        error: () => {},
      }),
      0,
    );
    const keyEntry = JSON.parse(keyLogs.at(-1));
    const keysFile = path.join(tmp, "update-keys.json");
    fs.writeFileSync(keysFile, JSON.stringify({ keys: [keyEntry] }));
    const updateKeys = updateSig.loadKeys(keysFile);
    assert.equal(updateKeys.enforce, true);

    const installDir = path.join(tmp, "installed-app");
    fs.mkdirSync(installDir, { recursive: true });
    const execPath = path.join(installDir, "ChisaBot.exe");
    fs.writeFileSync(execPath, "stub-exe");
    fs.writeFileSync(
      path.join(installDir, "Uninstall ChisaBot.exe"),
      "stub-uninstaller",
    );

    const fileName = `ChisaBot-${version}-x64-setup.exe`;
    const installerPath = path.join(tmp, fileName);
    const payload = Buffer.from(
      `signed-installer-binary-${version}-${nextShell}-${nextClient}`,
    );
    fs.writeFileSync(installerPath, payload);
    const sha512 = crypto.createHash("sha512").update(payload).digest("base64");

    const baseYaml = [
      `version: ${version}`,
      "files:",
      `  - url: ${fileName}`,
      `    sha512: ${sha512}`,
      `    size: ${payload.length}`,
      `path: ${fileName}`,
      `sha512: ${sha512}`,
      ...(fullInstall ? ["fullInstall: true"] : []),
      "",
    ].join("\n");
    const stampedYaml = shellFp.stampYaml(baseYaml, {
      hash: nextShell,
      clientHash: nextClient,
    });
    const manifestObj = {
      version,
      path: fileName,
      sha512,
      files: [{ url: fileName, sha512, size: payload.length }],
      chisabotShell: nextShell,
      chisabotClient: nextClient,
      fullInstall,
    };
    const sig = updateSig.signManifest(
      manifestObj,
      fs.readFileSync(pemPath, "utf8"),
    );
    const signedYaml = signUpdate.writeSignature(stampedYaml, sig);
    const signedInfo = {
      ...manifestObj,
      [updateSig.SIG_FIELD]: sig,
      downloadedFile: installerPath,
    };

    return {
      tmp,
      execPath,
      installerPath,
      updateKeys,
      prevShell,
      prevClient,
      signedYaml,
      signedInfo,
    };
  }

  test("web-only release skips installer download; incremental release verifies Ed25519 & awaits stop -> quitAndInstall; shell change runs full reinstall", async () => {
    // 1. Web-only release (chisabotShell & chisabotClient unchanged) -> skips download
    {
      const fix = setupSignedReleaseFixture({
        prevShell: "s1",
        prevClient: "c1",
        nextShell: "s1",
        nextClient: "c1",
      });
      const autoUpdater = new EventEmitter();
      let downloadCalled = 0;
      autoUpdater.checkForUpdates = async () => {
        autoUpdater.emit("checking-for-update");
        autoUpdater.emit("update-available", fix.signedInfo);
        return { updateInfo: fix.signedInfo };
      };
      autoUpdater.downloadUpdate = async () => {
        downloadCalled += 1;
      };
      autoUpdater.setFeedURL = () => {};

      const u = updater.createUpdater({
        autoUpdater,
        feedUrl:
          "https://github.com/ChisaAlter/ChisaBot/releases/latest/download/",
        currentVersion: "0.1.223",
        isPackaged: true,
        platform: "win32",
        execPath: fix.execPath,
        productName: "ChisaBot",
        shellHash: "s1",
        clientHash: "c1",
        updateKeys: fix.updateKeys,
        getAutoUpdate: () => true,
      });

      const st = await u.check();
      assert.equal(st.status, "none");
      assert.equal(downloadCalled, 0);
    }

    // 2. Incremental client update (chisabotShell same, chisabotClient changed) -> verify Ed25519 -> await localServerManager.stop -> quitAndInstall
    {
      const fix = setupSignedReleaseFixture({
        prevShell: "s1",
        prevClient: "c1",
        nextShell: "s1",
        nextClient: "c2",
      });
      const autoUpdater = new EventEmitter();
      let quitAndInstallCalls = 0;
      let stopFinished = false;
      let stopFinishedWhenQuitAndInstallRan = false;

      autoUpdater.checkForUpdates = async () => {
        autoUpdater.emit("checking-for-update");
        autoUpdater.emit("update-available", fix.signedInfo);
        return { updateInfo: fix.signedInfo };
      };
      autoUpdater.downloadUpdate = async () => {
        autoUpdater.emit("update-downloaded", fix.signedInfo);
      };
      autoUpdater.setFeedURL = () => {};
      autoUpdater.quitAndInstall = () => {
        quitAndInstallCalls += 1;
        stopFinishedWhenQuitAndInstallRan = stopFinished;
      };

      const u = updater.createUpdater({
        autoUpdater,
        feedUrl:
          "https://github.com/ChisaAlter/ChisaBot/releases/latest/download/",
        currentVersion: "0.1.223",
        isPackaged: true,
        platform: "win32",
        execPath: fix.execPath,
        productName: "ChisaBot",
        shellHash: "s1",
        clientHash: "c1",
        updateKeys: fix.updateKeys,
        getAutoUpdate: () => true,
      });

      await u.check();
      await u.settled();
      assert.equal(u.state.status, "downloaded");
      assert.equal(u.state.fullInstall, undefined);

      const { ctx } = createMinimalControllerCtx({
        updaterInstance: u,
        localServerManager: {
          async stop() {
            await new Promise((r) => setTimeout(r, 80));
            stopFinished = true;
          },
        },
      });
      const controller = createUpdateController(ctx, { stopTimeoutMs: 2000 });
      const installed = await controller.installUpdateNow();
      assert.equal(installed, true);
      assert.equal(quitAndInstallCalls, 1);
      assert.equal(stopFinishedWhenQuitAndInstallRan, true);
    }

    // 3. Shell fingerprint changed -> fullInstall spawns installer with ["/S", "--force-run"] + quitApp after localServerManager.stop
    {
      const fix = setupSignedReleaseFixture({
        prevShell: "s1",
        prevClient: "c1",
        nextShell: "s2-new-icon",
        nextClient: "c2",
      });
      const autoUpdater = new EventEmitter();
      autoUpdater.installerPath = fix.installerPath;
      autoUpdater.checkForUpdates = async () => {
        autoUpdater.emit("checking-for-update");
        autoUpdater.emit("update-available", fix.signedInfo);
        return { updateInfo: fix.signedInfo };
      };
      autoUpdater.downloadUpdate = async () => {
        autoUpdater.emit("update-downloaded", fix.signedInfo);
      };
      autoUpdater.setFeedURL = () => {};

      const spawned = [];
      let quitAppCalled = 0;
      let localStopped = false;
      let localStoppedAtSpawn = false;

      const u = updater.createUpdater({
        autoUpdater,
        feedUrl: "https://releases.chisabot.com/win/",
        currentVersion: "0.1.223",
        isPackaged: true,
        platform: "win32",
        execPath: fix.execPath,
        productName: "ChisaBot",
        shellHash: "s1",
        clientHash: "c1",
        updateKeys: fix.updateKeys,
        getAutoUpdate: () => true,
        spawn: (cmd, args) => {
          localStoppedAtSpawn = localStopped;
          spawned.push({ cmd, args });
        },
        quitApp: () => {
          quitAppCalled += 1;
        },
      });

      await u.check();
      await u.settled();
      assert.equal(u.state.status, "downloaded");
      assert.equal(u.state.fullInstall, true);

      const { ctx } = createMinimalControllerCtx({
        updaterInstance: u,
        localServerManager: {
          async stop() {
            await new Promise((r) => setTimeout(r, 75));
            localStopped = true;
          },
        },
      });
      const controller = createUpdateController(ctx, { stopTimeoutMs: 2000 });
      assert.equal(await controller.installUpdateNow(), true);
      assert.equal(localStoppedAtSpawn, true);
      assert.deepEqual(spawned, [
        { cmd: fix.installerPath, args: ["/S", "--force-run"] },
      ]);
      assert.equal(quitAppCalled, 1);
    }

    // 4. Manual check across GitHub CDN redirect verifies Ed25519 signature; tampered installer is deleted and rejected
    {
      const fix = setupSignedReleaseFixture({
        prevShell: "s1",
        prevClient: "c1",
        nextShell: "s1",
        nextClient: "c2",
      });

      // Manual mode (portable zip without uninstaller) fetches signed latest.yml over multi-hop GitHub -> CDN redirect
      const portableExec = path.join(fix.tmp, "portable", "ChisaBot.exe");
      fs.mkdirSync(path.dirname(portableExec), { recursive: true });
      fs.writeFileSync(portableExec, "portable");

      const manualUpdater = updater.createUpdater({
        autoUpdater: null,
        feedUrl:
          "https://github.com/ChisaAlter/ChisaBot/releases/latest/download/",
        currentVersion: "0.1.223",
        isPackaged: true,
        platform: "win32",
        execPath: portableExec,
        productName: "ChisaBot",
        shellHash: "s1",
        clientHash: "c1",
        updateKeys: fix.updateKeys,
        fetchImpl: async (url) => {
          if (url.startsWith("https://github.com/")) {
            return makeMockResponse(302, {
              headers: {
                location:
                  "https://objects.githubusercontent.com/release-asset/latest.yml",
              },
            });
          }
          return makeMockResponse(200, { body: fix.signedYaml });
        },
      });

      const manualState = await manualUpdater.check();
      assert.equal(manualState.status, "available");
      assert.equal(manualState.manualInstall, true);
      assert.equal(manualState.version, "0.1.224");

      // Tampered installer binary fails SHA-512 verification against signed manifest and is removed
      fs.writeFileSync(
        fix.installerPath,
        Buffer.from("tampered-payload-bytes"),
      );
      const autoUpdater = new EventEmitter();
      autoUpdater.checkForUpdates = async () => {
        autoUpdater.emit("update-available", fix.signedInfo);
        return { updateInfo: fix.signedInfo };
      };
      autoUpdater.downloadUpdate = async () => {
        autoUpdater.emit("update-downloaded", fix.signedInfo);
      };
      autoUpdater.setFeedURL = () => {};

      const removedFiles = [];
      const rejected = [];
      const verifiedUpdater = updater.createUpdater({
        autoUpdater,
        feedUrl: "https://releases.chisabot.com/win/",
        currentVersion: "0.1.223",
        isPackaged: true,
        platform: "win32",
        execPath: fix.execPath,
        productName: "ChisaBot",
        shellHash: "s1",
        clientHash: "c1",
        updateKeys: fix.updateKeys,
        removeFile: (f) => removedFiles.push(f),
        onRejected: (ev) => rejected.push(ev),
        getAutoUpdate: () => true,
      });

      await verifiedUpdater.check();
      await verifiedUpdater.settled();
      assert.equal(verifiedUpdater.state.status, "error");
      assert.deepEqual(removedFiles, [fix.installerPath]);
      assert.equal(rejected.length, 1);
    }
  });
});

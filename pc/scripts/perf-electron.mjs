#!/usr/bin/env node
/**
 * Real Electron 45 performance benchmark for ChisaBot desktop shell.
 *
 * Launches `pc/node_modules/.bin/electron` against an isolated temp
 * `--user-data-dir` (never touches the user's profile), measures:
 *   1. cold_start (process spawn -> app.whenReady -> BrowserWindow -> ready-to-show)
 *   2. quick_ask_summon (cold & warm Quick Ask window summon latency)
 *   3. settings_window (cold open vs hide/reuse reopen + destroySettingsWindow teardown)
 *   4. local_web_assets (warmEntryAssets() + repeated LRU protocol-handler serve latency)
 *
 * Emits one JSONL line per metric and exits 0 cleanly.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const selfPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(selfPath);
const pcDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(pcDir, "..");
const require = createRequire(import.meta.url);

function emitJsonl(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function percentile(values, pct) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return roundMs(sorted[idx] ?? 0);
}

function cleanupTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Ignore transient lock errors on exit.
  }
}

async function runParent() {
  const electronBin = path.join(
    pcDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "electron.cmd" : "electron",
  );
  if (!fs.existsSync(electronBin)) {
    throw new Error(`Electron binary not found at ${electronBin}`);
  }

  const tempUserData = fs.mkdtempSync(
    path.join(os.tmpdir(), "chisabot-perf-electron-"),
  );
  const spawnEpochMs = Date.now();
  const spawnPerfMs = performance.now();

  return await new Promise((resolve, reject) => {
    const child = spawn(
      electronBin,
      [
        selfPath,
        `--user-data-dir=${tempUserData}`,
        "--no-proxy-server",
        "--disable-gpu-sandbox",
      ],
      {
        cwd: pcDir,
        env: {
          ...process.env,
          CHISABOT_PERF_SPAWN_EPOCH_MS: String(spawnEpochMs),
          CHISABOT_PERF_USER_DATA: tempUserData,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const safetyTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      cleanupTempDir(tempUserData);
      reject(new Error("perf-electron timed out after 30s"));
    }, 30_000);

    let stderrBuf = "";
    let stdoutBuf = "";
    let metricCount = 0;

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("{")) {
          metricCount += 1;
          process.stdout.write(`${trimmed}\n`);
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.once("error", (err) => {
      clearTimeout(safetyTimer);
      cleanupTempDir(tempUserData);
      reject(err);
    });

    child.once("exit", (code, signal) => {
      clearTimeout(safetyTimer);
      if (stdoutBuf.trim().startsWith("{")) {
        metricCount += 1;
        process.stdout.write(`${stdoutBuf.trim()}\n`);
      }
      const totalWallMs = roundMs(performance.now() - spawnPerfMs);
      cleanupTempDir(tempUserData);
      if (code === 0 && metricCount > 0) {
        emitJsonl({
          metric: "summary",
          exitCode: 0,
          metricsEmitted: metricCount,
          totalWallMs,
        });
        resolve();
        return;
      }
      reject(
        new Error(
          `perf-electron failed (code=${code}, signal=${signal}, metrics=${metricCount})\n${stderrBuf}`,
        ),
      );
    });
  });
}

function waitForEvent(emitter, event, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for event "${event}" after ${timeoutMs}ms`));
    }, timeoutMs);
    emitter.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args);
    });
  });
}

async function runInsideElectron() {
  const electron = require("electron");
  const {
    app,
    BrowserWindow,
    Menu,
    clipboard,
    dialog,
    screen,
    session,
    shell,
  } = electron;

  const { createSettingsWindow } = require(
    path.join(pcDir, "src/main/settings-window.js"),
  );
  const { createWindowManager } = require(
    path.join(pcDir, "src/main/window-manager.js"),
  );
  const { createLocalWebController } = require(
    path.join(pcDir, "src/local-web.js"),
  );
  const desktopPrefs = require(path.join(pcDir, "src/desktop-prefs.js"));
  const windowChrome = require(path.join(pcDir, "src/window-chrome.js"));
  const windowBounds = require(path.join(pcDir, "src/window-bounds.js"));
  const { animateWindowBounds, createCompactController } = require(
    path.join(pcDir, "src/compact-window.js"),
  );

  const spawnEpochMs = Number(process.env.CHISABOT_PERF_SPAWN_EPOCH_MS || Date.now());
  const tempUserData =
    process.env.CHISABOT_PERF_USER_DATA ||
    fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-perf-child-"));

  app.setPath("userData", tempUserData);
  app.on("window-all-closed", () => {});

  const safetyTimer = setTimeout(() => {
    console.error("perf-electron child timed out after 25s");
    app.exit(2);
  }, 25_000);
  safetyTimer.unref?.();

  let server = null;
  const openWindows = [];
  const trackWin = (win) => {
    if (win && !openWindows.includes(win)) openWindows.push(win);
    return win;
  };

  try {
    await app.whenReady();
    const whenReadyMs = roundMs(Date.now() - spawnEpochMs);

    // Local loopback server for chat + settings windows.
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Perf</title></head><body><main>${req.url || "/"}</main></body></html>`,
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const origin = `http://127.0.0.1:${addr.port}`;
    const partition = "persist:chisabot-perf";
    const ses = session.fromPartition(partition);

    // 1. Cold start: BrowserWindow creation -> ready-to-show.
    const bwCreateStart = performance.now();
    const chatWin = trackWin(
      new BrowserWindow({
        width: 1024,
        height: 700,
        show: false,
        webPreferences: {
          session: ses,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          v8CacheOptions: "bypassHeatCheck",
        },
      }),
    );
    const bwCreatedMs = roundMs(Date.now() - spawnEpochMs);
    const bwConstructMs = roundMs(performance.now() - bwCreateStart);
    const chatReadyPromise = waitForEvent(chatWin, "ready-to-show");
    void chatWin.loadURL(`${origin}/channel/ch-perf`);
    await chatReadyPromise;
    const readyToShowMs = roundMs(Date.now() - spawnEpochMs);

    emitJsonl({
      metric: "cold_start",
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      appWhenReadyMs: whenReadyMs,
      browserWindowCreatedMs: bwCreatedMs,
      browserWindowConstructMs: bwConstructMs,
      readyToShowMs,
    });

    // Shared desktop context for WindowManager (Quick Ask) & SettingsWindow.
    const ctx = {
      electron: {
        app,
        BrowserWindow,
        Menu,
        clipboard,
        dialog,
        screen,
        session,
        shell,
      },
      ROOT_DIR: path.join(pcDir, "src"),
      UI: path.join(pcDir, "src/ui"),
      WINDOW_ICON: undefined,
      windows: { chat: chatWin, settings: null, quickAsk: null },
      quitting: false,
      chatOffline: false,
      serverOrigin: () => origin,
      isServerUrl: (url) => {
        try {
          return new URL(url).origin === origin;
        } catch {
          return false;
        }
      },
      activePartition: () => partition,
      config: {
        peek: () => ({ spellcheck: false, appearance: {}, quickAskEnabled: true }),
      },
      deps: {
        windowChrome,
        windowBounds,
        desktopPrefs,
        animateWindowBounds,
        createCompactController,
      },
      diagnosticsLog: { record: () => {} },
    };

    const wm = createWindowManager(ctx);

    // 2. Quick Ask summon latency (cold & warm).
    const qaColdStart = performance.now();
    const qaWin = trackWin(wm.showQuickAsk());
    const qaColdCallMs = roundMs(performance.now() - qaColdStart);
    let qaColdReadyMs = qaColdCallMs;
    if (qaWin && !qaWin.isDestroyed()) {
      await waitForEvent(qaWin, "ready-to-show");
      qaColdReadyMs = roundMs(performance.now() - qaColdStart);
      qaWin.hide();
    }
    const qaWarmSamples = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      wm.showQuickAsk();
      qaWarmSamples.push(roundMs(performance.now() - t0));
      wm.hideQuickAsk();
    }
    emitJsonl({
      metric: "quick_ask_summon",
      coldCallMs: qaColdCallMs,
      coldReadyToShowMs: qaColdReadyMs,
      warmSamplesMs: qaWarmSamples,
      warmP50Ms: percentile(qaWarmSamples, 50),
      warmP95Ms: percentile(qaWarmSamples, 95),
      warmMaxMs: percentile(qaWarmSamples, 100),
    });

    // 3. Settings window cold open vs hide/reuse reopen + clean destroySettingsWindow teardown.
    const focusMainWindow = (w) => {
      if (!w || w.isDestroyed()) return;
      w.showInactive?.();
    };
    const settingsCtrl = createSettingsWindow(ctx, {
      focusMainWindow,
      sessionExpired: () => {},
      windowBackground: () => "#ffffff",
    });

    const settingsColdStart = performance.now();
    const openedCold = settingsCtrl.openSettings("/settings");
    const settingsWin = trackWin(ctx.windows.settings);
    if (!openedCold || !settingsWin) {
      throw new Error("openSettings failed to create settings window");
    }
    await waitForEvent(settingsWin, "ready-to-show");
    const settingsColdOpenMs = roundMs(performance.now() - settingsColdStart);

    // Trigger close -> hides instead of destroying.
    settingsWin.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const hiddenAfterClose = !settingsWin.isDestroyed() && !settingsWin.isVisible();

    const settingsWarmStart = performance.now();
    const openedWarm = settingsCtrl.openSettings("/settings");
    const reusedSameWindow = ctx.windows.settings === settingsWin;
    const settingsWarmReopenMs = roundMs(performance.now() - settingsWarmStart);

    const destroyedOk = settingsCtrl.destroySettingsWindow();
    const destroyedClean =
      destroyedOk && ctx.windows.settings === null && settingsWin.isDestroyed();

    emitJsonl({
      metric: "settings_window",
      coldOpenReadyToShowMs: settingsColdOpenMs,
      hiddenAfterClose,
      openedWarm,
      reusedSameWindow,
      warmReopenMs: settingsWarmReopenMs,
      destroyedClean,
    });

    // 4. local-web.js warmEntryAssets() + LRU serve latency.
    const appDistDir = path.join(repoRoot, "app/dist");
    const fallbackBundleDir = path.join(pcDir, "src/web-bundle");
    const bundleDir = fs.existsSync(path.join(appDistDir, "index.html"))
      ? appDistDir
      : fallbackBundleDir;

    const localWeb = createLocalWebController({
      bundleDir,
      localVersion: "0.1.225",
      getServerOrigin: () => origin,
    });

    const warmStart = performance.now();
    const warmedCount = await localWeb.warmEntryAssets();
    const warmEntryAssetsMs = roundMs(performance.now() - warmStart);

    // Install protocol handler on a lightweight spy session to time exact LRU serve path.
    const handlers = new Map();
    const spySession = {
      protocol: {
        handle(scheme, handler) {
          handlers.set(scheme, handler);
        },
      },
    };
    const installed = localWeb.installSessionProtocol(spySession);
    const handler = handlers.get("http");

    const indexHtml = fs.readFileSync(path.join(bundleDir, "index.html"), "utf8");
    const assetMatch = /\b(?:src|href)=["'](\/assets\/[^"'?#]+)(?:[?#][^"']*)?["']/i.exec(
      indexHtml,
    );
    const sampleUrls = [`${origin}/`, `${origin}/index.html`];
    if (assetMatch?.[1]) {
      sampleUrls.push(`${origin}${assetMatch[1]}`);
    }

    const lruSamples = [];
    let totalServedBytes = 0;
    if (installed && typeof handler === "function") {
      for (let round = 0; round < 5; round += 1) {
        for (const targetUrl of sampleUrls) {
          const req = new Request(targetUrl, {
            method: "GET",
            headers: { accept: "text/html,*/*" },
          });
          const t0 = performance.now();
          const resp = await handler(req);
          const buf = await resp.arrayBuffer();
          if (round === 0) totalServedBytes += buf.byteLength;
          lruSamples.push(roundMs(performance.now() - t0));
        }
      }
    }

    emitJsonl({
      metric: "local_web_assets",
      bundleDir: path.relative(repoRoot, bundleDir),
      hasLocalBundle: localWeb.hasLocalBundle,
      warmedCount,
      warmEntryAssetsMs,
      sampleUrlCount: sampleUrls.length,
      totalServedBytes,
      lruServeSamples: lruSamples.length,
      lruServeP50Ms: percentile(lruSamples, 50),
      lruServeP95Ms: percentile(lruSamples, 95),
      lruServeMaxMs: percentile(lruSamples, 100),
    });

    // Clean teardown.
    ctx.quitting = true;
    for (const win of openWindows) {
      if (win && !win.isDestroyed()) win.destroy();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    clearTimeout(safetyTimer);
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    ctxCleanup(openWindows, server);
    clearTimeout(safetyTimer);
    app.exit(1);
  }
}

function ctxCleanup(openWindows, server) {
  for (const win of openWindows) {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {}
  }
  try {
    server?.close?.();
  } catch {}
}

if (process.versions.electron) {
  void runInsideElectron();
} else {
  runParent().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

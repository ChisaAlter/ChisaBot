"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createLocalServerManager,
  resolveLocalServerPaths,
} = require("../src/local-server/manager");

function makeFakeNetImpl(busyPorts = new Set()) {
  return {
    createServer() {
      const server = new EventEmitter();
      server.unref = () => {};
      server.listen = (port, hostOrCb, maybeCb) => {
        const cb =
          typeof hostOrCb === "function"
            ? hostOrCb
            : typeof maybeCb === "function"
              ? maybeCb
              : null;
        queueMicrotask(() => {
          if (busyPorts.has(port)) {
            const err = new Error(`EADDRINUSE:${port}`);
            err.code = "EADDRINUSE";
            server.emit("error", err);
            return;
          }
          server._boundPort = port || 18999;
          if (cb) cb();
          server.emit("listening");
        });
      };
      server.address = () => ({ port: server._boundPort || 18999 });
      server.close = (cb) => {
        if (typeof cb === "function") queueMicrotask(cb);
      };
      return server;
    },
  };
}

class FakeChildProcess extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.connected = true;
    this.exitCode = null;
    this.killed = false;
    this.sentMessages = [];
    this.killSignals = [];
  }

  send(msg) {
    this.sentMessages.push(msg);
  }

  kill(signal) {
    this.killSignals.push(signal);
    if (signal === "SIGKILL") {
      this.killed = true;
    }
  }

  simulateExit(code = 0, signal = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.connected = false;
    this.emit("exit", code, signal);
  }
}

function makeFakeFsImpl(entryExists = true) {
  return {
    existsSync(targetPath) {
      if (!entryExists) return false;
      return (
        String(targetPath).includes("local-server") ||
        String(targetPath).includes("entry") ||
        fs.existsSync(targetPath)
      );
    },
  };
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitMs(10);
  }
}

describe("createLocalServerManager", () => {
  it("handles IPC status/ready messages, retries waitForHealth, and shuts down gracefully", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-lsm-ipc-"));
    const children = [];
    const statuses = [];
    let healthCalls = 0;

    try {
      const mgr = createLocalServerManager({
        userDataDir: tmpDir,
        devRoot: tmpDir,
        preferredPort: 18431,
        portRangeEnd: 18435,
        readyTimeoutMs: 2000,
        stopTimeoutMs: 120,
        restartDelayMs: 30,
        getMasterKey: () => "k".repeat(64),
        fsImpl: makeFakeFsImpl(true),
        netImpl: makeFakeNetImpl(new Set([18431])),
        fetchImpl: async (url) => {
          healthCalls += 1;
          assert.equal(url, "http://127.0.0.1:18432/health");
          if (healthCalls === 1) return { ok: false, status: 503 };
          return { ok: true, status: 200 };
        },
        forkImpl: (_entry, _args, opts) => {
          assert.equal(opts.env.PORT, "18432");
          const proc = new FakeChildProcess();
          children.push(proc);
          queueMicrotask(() => {
            proc.emit("message", {
              type: "status",
              stage: "migrating",
              message: "正在迁移本地库",
            });
            const ready = {
              type: "ready",
              port: 18432,
              version: "0.1.222",
            };
            proc.emit("message", ready);
            proc.stdout.emit("data", `${JSON.stringify(ready)}\n`);
          });
          return proc;
        },
        onStatusChange: (snap) => statuses.push(snap),
      });

      const started = await mgr.start();
      assert.equal(started.port, 18432);
      assert.equal(started.origin, "http://127.0.0.1:18432");
      assert.equal(started.version, "0.1.222");
      assert.equal(healthCalls, 2);
      assert.equal(children[0].sentMessages[0].type, "init");
      assert.ok(statuses.some((s) => s.status === "migrating"));
      assert.equal(mgr.status().status, "ready");

      // Idempotent start returns active handle without forking again
      const again = await mgr.start();
      assert.equal(again.origin, started.origin);
      assert.equal(children.length, 1);

      // Graceful shutdown via IPC message
      children[0].send = (msg) => {
        children[0].sentMessages.push(msg);
        if (msg.type === "shutdown") {
          queueMicrotask(() => children[0].simulateExit(0, null));
        }
      };
      await mgr.stop();
      assert.equal(mgr.status().status, "stopped");
      assert.ok(children[0].sentMessages.some((m) => m.type === "shutdown"));
      assert.deepEqual(children[0].killSignals, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("grants one new startup deadline after migration and terminates a stalled child", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-lsm-timeout-"));
    const proc = new FakeChildProcess();
    const { promise: forked, resolve: onFork } = Promise.withResolvers();
    const mgr = createLocalServerManager({
      userDataDir: tmpDir,
      devRoot: tmpDir,
      readyTimeoutMs: 1000,
      getMasterKey: () => "k".repeat(64),
      fsImpl: makeFakeFsImpl(),
      netImpl: makeFakeNetImpl(),
      forkImpl: () => {
        onFork();
        return proc;
      },
    });
    try {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const failed = assert.rejects(mgr.start(), /启动超时/);
      await forked;
      proc.emit("message", { type: "status", stage: "migrating" });
      t.mock.timers.tick(800);
      proc.emit("message", { type: "status", stage: "starting" });
      t.mock.timers.tick(800);
      assert.deepEqual(proc.killSignals, []);
      proc.emit("message", { type: "status", stage: "migrating" });
      proc.emit("message", { type: "status", stage: "starting" });
      t.mock.timers.tick(200);
      assert.deepEqual(proc.killSignals, ["SIGKILL"]);
      proc.simulateExit(1, "SIGKILL");
      await failed;
      assert.equal(mgr.status().status, "error");
      assert.match(mgr.status().error, /启动超时/);
    } finally {
      t.mock.timers.reset();
      proc.simulateExit();
      await mgr.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("cancels an in-flight health probe when stopping during launch", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-lsm-probe-"));
    const proc = new FakeChildProcess();
    let probeSignal;
    const mgr = createLocalServerManager({
      userDataDir: tmpDir,
      devRoot: tmpDir,
      getMasterKey: () => "k".repeat(64),
      fsImpl: makeFakeFsImpl(),
      netImpl: makeFakeNetImpl(),
      fetchImpl: (_url, { signal }) => new Promise((_, reject) => {
        probeSignal = signal;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
      forkImpl: () => {
        queueMicrotask(() => proc.emit("message", { type: "ready" }));
        return proc;
      },
    });
    try {
      const failed = assert.rejects(mgr.start());
      await waitUntil(() => Boolean(probeSignal));
      const stopping = mgr.stop();
      assert.equal(probeSignal.aborted, true);
      proc.simulateExit();
      await Promise.all([failed, stopping]);
      assert.equal(mgr.status().status, "stopped");
    } finally {
      await mgr.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports stdout JSON fallback for ready payload and escalates stop to SIGTERM then SIGKILL", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-lsm-out-"));
    const children = [];

    try {
      const mgr = createLocalServerManager({
        userDataDir: tmpDir,
        devRoot: tmpDir,
        preferredPort: 18440,
        portRangeEnd: 18442,
        readyTimeoutMs: 2000,
        stopTimeoutMs: 60,
        getMasterKey: () => "m".repeat(64),
        fsImpl: makeFakeFsImpl(true),
        netImpl: makeFakeNetImpl(),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        forkImpl: () => {
          const proc = new FakeChildProcess();
          children.push(proc);
          queueMicrotask(() => {
            proc.stdout.emit(
              "data",
              'plain boot log\n{"type":"ready","port":18440,"version":"0.2.0"}\n',
            );
          });
          return proc;
        },
      });

      const started = await mgr.start();
      assert.equal(started.port, 18440);
      assert.equal(started.version, "0.2.0");

      // Child ignores shutdown IPC and SIGTERM -> stop escalates to SIGTERM then SIGKILL
      await mgr.stop();
      assert.ok(children[0].sentMessages.some((m) => m.type === "shutdown"));
      assert.deepEqual(children[0].killSignals, ["SIGTERM", "SIGKILL"]);
      assert.equal(mgr.status().status, "stopped");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("restarts on unexpected crash up to maxRestarts and then transitions to error state", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-lsm-rst-"));
    const children = [];
    const statuses = [];

    try {
      const mgr = createLocalServerManager({
        userDataDir: tmpDir,
        devRoot: tmpDir,
        preferredPort: 18450,
        portRangeEnd: 18455,
        maxRestarts: 2,
        readyTimeoutMs: 2000,
        stopTimeoutMs: 50,
        restartDelayMs: 25,
        getMasterKey: () => "r".repeat(64),
        fsImpl: makeFakeFsImpl(true),
        netImpl: makeFakeNetImpl(),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        forkImpl: () => {
          const proc = new FakeChildProcess();
          children.push(proc);
          queueMicrotask(() => {
            proc.emit("message", { type: "ready", port: 18450 });
          });
          return proc;
        },
        onStatusChange: (snap) => statuses.push(snap),
      });

      await mgr.start();
      assert.equal(children.length, 1);

      // Crash 1 -> schedules restart 1 after 25ms
      children[0].stderr.emit("data", "boom-1\n");
      children[0].simulateExit(1, null);
      await waitUntil(
        () => children.length === 2 && mgr.status().status === "ready",
      );
      assert.equal(children.length, 2);
      assert.equal(mgr.status().status, "ready");
      assert.equal(mgr.status().restartCount, 1);

      // Crash 2 -> schedules restart 2 after 50ms
      children[1].simulateExit(1, null);
      await waitUntil(
        () => children.length === 3 && mgr.status().status === "ready",
      );
      assert.equal(children.length, 3);
      assert.equal(mgr.status().status, "ready");
      assert.equal(mgr.status().restartCount, 2);

      // Crash 3 -> exceeds maxRestarts=2, enters terminal error state with no further restart
      children[2].stderr.emit("data", "fatal-3\n");
      children[2].simulateExit(2, null);
      await waitUntil(() => mgr.status().status === "error");
      await waitMs(80);
      assert.equal(children.length, 3);
      assert.equal(mgr.status().status, "error");
      assert.match(mgr.status().error, /连续重启 2 次失败/);

      await mgr.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("cancels startup cleanly without forking an orphan when stop() is called during pre-fork async work", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-lsm-race-"));
    let forkCalls = 0;
    let releaseProxy;
    let proxyCalled;
    const proxyEntered = new Promise((resolve) => {
      proxyCalled = resolve;
    });
    const proxyGate = new Promise((resolve) => {
      releaseProxy = resolve;
    });

    try {
      const mgr = createLocalServerManager({
        userDataDir: tmpDir,
        devRoot: tmpDir,
        preferredPort: 18460,
        portRangeEnd: 18465,
        readyTimeoutMs: 2000,
        stopTimeoutMs: 60,
        baseEnv: { PATH: process.env.PATH || "" },
        getMasterKey: async () => "k".repeat(64),
        resolveSystemProxy: async () => {
          proxyCalled();
          return proxyGate;
        },
        fsImpl: makeFakeFsImpl(true),
        netImpl: makeFakeNetImpl(),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        forkImpl: () => {
          forkCalls += 1;
          return new FakeChildProcess();
        },
      });

      const startP = mgr.start();
      await proxyEntered;
      const stopP = mgr.stop();
      releaseProxy("DIRECT");

      await assert.rejects(startP, /启动已取消/);
      await stopP;
      assert.equal(forkCalls, 0);
      assert.equal(mgr.status().status, "stopped");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent stop() calls until the child process actually exits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chisabot-lsm-stop-"));
    const children = [];

    try {
      const mgr = createLocalServerManager({
        userDataDir: tmpDir,
        devRoot: tmpDir,
        preferredPort: 18470,
        portRangeEnd: 18475,
        readyTimeoutMs: 2000,
        stopTimeoutMs: 2000,
        getMasterKey: () => "s".repeat(64),
        fsImpl: makeFakeFsImpl(true),
        netImpl: makeFakeNetImpl(),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        forkImpl: () => {
          const proc = new FakeChildProcess();
          children.push(proc);
          queueMicrotask(() => {
            proc.emit("message", { type: "ready", port: 18470 });
          });
          return proc;
        },
      });

      await mgr.start();
      assert.equal(children.length, 1);

      let releaseExit;
      const exitGate = new Promise((resolve) => {
        releaseExit = resolve;
      });
      children[0].send = (msg) => {
        children[0].sentMessages.push(msg);
        if (msg.type === "shutdown") {
          void exitGate.then(() => children[0].simulateExit(0, null));
        }
      };

      let s1Done = false;
      let s2Done = false;
      const s1 = mgr.stop().then(() => {
        s1Done = true;
      });
      const s2 = mgr.stop().then(() => {
        s2Done = true;
      });

      await waitMs(25);
      assert.equal(s1Done, false);
      assert.equal(s2Done, false);

      releaseExit();
      await Promise.all([s1, s2]);
      assert.equal(s1Done, true);
      assert.equal(s2Done, true);
      assert.equal(mgr.status().status, "stopped");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("propagates rejection to concurrent start() callers when an auto-restart attempt fails", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "chisabot-lsm-restart-err-"),
    );
    const children = [];
    let keyCalls = 0;
    let enteredSecondKey;
    const secondKeyEntered = new Promise((resolve) => {
      enteredSecondKey = resolve;
    });
    let rejectSecondKey;
    const secondKeyGate = new Promise((_resolve, reject) => {
      rejectSecondKey = reject;
    });

    try {
      const mgr = createLocalServerManager({
        userDataDir: tmpDir,
        devRoot: tmpDir,
        preferredPort: 18480,
        portRangeEnd: 18485,
        maxRestarts: 2,
        readyTimeoutMs: 2000,
        stopTimeoutMs: 60,
        restartDelayMs: 15,
        getMasterKey: async () => {
          keyCalls += 1;
          if (keyCalls === 1) return "r".repeat(64);
          enteredSecondKey();
          return secondKeyGate;
        },
        fsImpl: makeFakeFsImpl(true),
        netImpl: makeFakeNetImpl(),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        forkImpl: () => {
          const proc = new FakeChildProcess();
          children.push(proc);
          queueMicrotask(() => {
            proc.emit("message", { type: "ready", port: 18480 });
          });
          return proc;
        },
      });

      await mgr.start();
      assert.equal(children.length, 1);

      // Crash child 0 to trigger auto-restart, then join start() while restart is in flight
      children[0].simulateExit(1, null);
      await secondKeyEntered;
      const concurrentStart = mgr.start();
      rejectSecondKey(new Error("restart-key-boom"));

      await assert.rejects(concurrentStart, /restart-key-boom/);
      await mgr.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("packaged app.asar local-server resolution and fork environment", () => {
  function writeFile(filePath, content = "x") {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }

  function buildPackagedResources(resources) {
    const base = path.join(resources, "app.asar", "local-server");
    writeFile(path.join(base, "server.mjs"), "export default {};\n");
    writeFile(path.join(base, "drizzle", "meta", "_journal.json"), "{}");
    writeFile(path.join(base, "examples", "zh-CN", "tenant.yaml"), "name: x\n");
    writeFile(
      path.join(base, "runtime", "dsh", "src", "start.mjs"),
      "export {};\n",
    );
    fs.mkdirSync(path.join(base, "runtime", "dsh", "node_modules"), {
      recursive: true,
    });
    return base;
  }

  it("resolves local-server inside resources/app.asar and ignores the legacy flat directory", () => {
    const resources = fs.mkdtempSync(
      path.join(os.tmpdir(), "chisabot-lsm-asar-"),
    );
    const devRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "chisabot-lsm-devroot-"),
    );
    try {
      const base = buildPackagedResources(resources);
      const packaged = resolveLocalServerPaths({
        resourcesPath: resources,
        devRoot,
      });
      assert.equal(packaged.baseDir, base);
      assert.equal(packaged.entryPath, path.join(base, "server.mjs"));
      assert.equal(packaged.migrationsDir, path.join(base, "drizzle"));
      assert.equal(
        packaged.tenantPackageDir,
        path.join(base, "examples", "zh-CN"),
      );
      assert.equal(
        packaged.dshEntryPath,
        path.join(base, "runtime", "dsh", "src", "start.mjs"),
      );

      fs.rmSync(path.join(resources, "app.asar"), {
        recursive: true,
        force: true,
      });
      writeFile(path.join(resources, "local-server", "server.mjs"), "legacy\n");
      const legacy = resolveLocalServerPaths({
        resourcesPath: resources,
        devRoot,
      });
      assert.equal(
        legacy.entryPath.startsWith(path.join(resources, "local-server")),
        false,
      );
      assert.equal(
        legacy.baseDir,
        path.join(devRoot, "build-stage", "local-server"),
      );
    } finally {
      fs.rmSync(resources, { recursive: true, force: true });
      fs.rmSync(devRoot, { recursive: true, force: true });
    }
  });

  it("forks the packaged entry with dataDir cwd and CHISABOT_DSH_NODE pointing at the Electron binary", async () => {
    const resources = fs.mkdtempSync(
      path.join(os.tmpdir(), "chisabot-lsm-fork-"),
    );
    const devRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "chisabot-lsm-forkdev-"),
    );
    const userDataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "chisabot-lsm-forkdata-"),
    );
    const fakeExecPath = path.join(
      path.dirname(resources),
      "fake-electron",
      "ChisaBot.exe",
    );
    let forkCall = null;
    const proc = new FakeChildProcess();
    try {
      const base = buildPackagedResources(resources);
      const mgr = createLocalServerManager({
        userDataDir,
        resourcesPath: resources,
        devRoot,
        execPath: fakeExecPath,
        preferredPort: 18460,
        portRangeEnd: 18462,
        readyTimeoutMs: 2000,
        stopTimeoutMs: 60,
        getMasterKey: () => "z".repeat(64),
        netImpl: makeFakeNetImpl(),
        fetchImpl: async () => ({ ok: true, status: 200 }),
        forkImpl: (entry, args, opts) => {
          forkCall = { entry, args, opts };
          queueMicrotask(() =>
            proc.emit("message", { type: "ready", port: 18460 }),
          );
          return proc;
        },
      });

      const started = await mgr.start();
      assert.equal(started.port, 18460);
      assert.ok(forkCall);
      assert.equal(forkCall.entry, path.join(base, "server.mjs"));
      assert.deepEqual(forkCall.args, []);
      assert.equal(forkCall.opts.execPath, fakeExecPath);
      assert.equal(
        forkCall.opts.cwd,
        path.join(path.resolve(userDataDir), "local-server"),
      );
      assert.equal(forkCall.opts.env.CHISABOT_DSH_NODE, fakeExecPath);
      assert.equal(forkCall.opts.env.ELECTRON_RUN_AS_NODE, "1");
      assert.equal(
        forkCall.opts.env.CHISABOT_DSH_RUNTIME_ENTRY,
        path.join(base, "runtime", "dsh", "src", "start.mjs"),
      );

      await mgr.stop();
    } finally {
      fs.rmSync(resources, { recursive: true, force: true });
      fs.rmSync(devRoot, { recursive: true, force: true });
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});

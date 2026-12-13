"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createLocalServerManager } = require("../src/local-server/manager");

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
            proc.emit("message", {
              type: "ready",
              port: 18432,
              version: "0.1.222",
            });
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
});

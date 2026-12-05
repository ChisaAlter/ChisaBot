"use strict";
/**
 * 本机内置服务端管理器（pc/src/local-server/manager.js）单测：
 * 端口探测回退、IPC 秘密通道（绝不进 argv/env）、迁移→就绪状态机、/health 校验、
 * 有界崩溃自动重启、优雅关闭刷新与超时强杀、异步磁盘占用统计。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const {
  pickAvailablePort,
  resolveLocalServerPaths,
  formatPgliteUrl,
  computeDirectoryBytes,
  createLocalServerManager,
} = require("../src/local-server/manager");

async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createFakeChild(onInit) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.exitCode = null;
  child.killed = false;
  child.connected = true;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.sentMessages = [];
  child.signals = [];
  child.send = (msg) => {
    child.sentMessages.push(msg);
    if (msg?.type === "init" && typeof onInit === "function") {
      queueMicrotask(() => onInit(child, msg));
    }
    if (msg?.type === "shutdown" && !child.ignoreShutdown) {
      child.exitCode = 0;
      child.connected = false;
      queueMicrotask(() => child.emit("exit", 0, null));
    }
    return true;
  };
  child.kill = (signal = "SIGTERM") => {
    child.signals.push(signal);
    if (
      child.exitCode === null &&
      (!child.ignoreSigterm || signal === "SIGKILL")
    ) {
      child.killed = true;
      child.exitCode = 1;
      child.connected = false;
      queueMicrotask(() => child.emit("exit", 1, signal));
    }
    return true;
  };
  return child;
}

function seedEntry(root) {
  const stageDir = path.join(root, "build-stage", "local-server");
  fs.mkdirSync(path.join(stageDir, "drizzle"), { recursive: true });
  fs.mkdirSync(path.join(stageDir, "examples", "zh-CN"), { recursive: true });
  fs.writeFileSync(path.join(stageDir, "server.mjs"), "// fake server\n");
  return stageDir;
}

test("pickAvailablePort chooses free preferred port and skips busy loopback ports", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const busyPort = blocker.address().port;
  try {
    const picked = await pickAvailablePort({
      preferredPort: busyPort,
      rangeEnd: busyPort + 5,
    });
    assert.ok(picked > 0 && picked !== busyPort, "应跳过已被占用的端口");
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test("resolveLocalServerPaths prefers packaged resourcesPath over dev build-stage", async () => {
  await withTempDir("cb-lsm-paths-", async (root) => {
    const devRoot = path.join(root, "pc");
    const resPath = path.join(root, "resources");
    seedEntry(devRoot);
    fs.mkdirSync(path.join(resPath, "local-server", "drizzle"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(resPath, "local-server", "examples", "zh-CN"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(resPath, "local-server", "server.mjs"),
      "// packaged\n",
    );

    const packaged = resolveLocalServerPaths({
      resourcesPath: resPath,
      devRoot,
    });
    assert.equal(
      packaged.entryPath,
      path.join(resPath, "local-server", "server.mjs"),
    );

    const devOnly = resolveLocalServerPaths({ resourcesPath: "", devRoot });
    assert.equal(
      devOnly.entryPath,
      path.join(devRoot, "build-stage", "local-server", "server.mjs"),
    );
    assert.equal(devOnly.appDistDir, "");

    // 开发态存在真实非 asar 的 app/dist/index.html 时应暴露 appDistDir
    const appDist = path.join(root, "app", "dist");
    fs.mkdirSync(appDist, { recursive: true });
    fs.writeFileSync(path.join(appDist, "index.html"), "<html></html>");
    const withAppDist = resolveLocalServerPaths({ resourcesPath: "", devRoot });
    assert.equal(withAppDist.appDistDir, appDist);
  });
});

test("formatPgliteUrl normalizes POSIX, Windows backslash, and special-character paths cleanly", () => {
  assert.equal(
    formatPgliteUrl("/home/alice/ChisaBot/local-server/pgdata"),
    "pglite:///home/alice/ChisaBot/local-server/pgdata",
  );
  assert.equal(
    formatPgliteUrl("C:\\Users\\Alice #1\\AppData\\local-server\\pgdata"),
    "pglite:///C:/Users/Alice%20%231/AppData/local-server/pgdata",
  );
});

test("local-server manager sends secrets strictly over IPC init, probes /health, computes disk usage, and stops gracefully", async () => {
  await withTempDir("cb-lsm-ok-", async (root) => {
    const userDataDir = path.join(root, "userData");
    const devRoot = path.join(root, "pc");
    seedEntry(devRoot);

    const masterKey = "a".repeat(64);
    const statuses = [];
    const forks = [];
    const healthUrls = [];

    const mgr = createLocalServerManager({
      userDataDir,
      devRoot,
      execPath: "/fake/electron",
      preferredPort: 19431,
      portRangeEnd: 19440,
      getMasterKey: () => masterKey,
      onStatusChange: (st) => statuses.push(st.status),
      fetchImpl: async (url) => {
        healthUrls.push(url);
        return { ok: true, status: 200 };
      },
      forkImpl: (entry, args, opts) => {
        forks.push({ entry, args, opts });
        const child = createFakeChild((proc) => {
          proc.emit("message", {
            type: "status",
            stage: "migrating",
            message: "正在迁移本地数据库…",
          });
          setTimeout(() => {
            proc.emit("message", {
              type: "ready",
              port: Number(opts.env.PORT),
              version: "0.1.216",
            });
          }, 15);
        });
        return child;
      },
    });

    // 并发两次 start 应复用同一次启动
    const [started1, started2] = await Promise.all([mgr.start(), mgr.start()]);
    assert.equal(forks.length, 1);
    assert.equal(started1.origin, started2.origin);
    assert.equal(started1.port, started2.port);
    assert.match(started1.sessionToken, /^[0-9a-f]{64}$/);
    assert.equal(mgr.getSessionToken(), started1.sessionToken);
    assert.equal(mgr.getOrigin(), `http://127.0.0.1:${started1.port}`);

    // 验证环境变量与安全隔离：ELECTRON_RUN_AS_NODE=1，且秘密绝不在 argv/env 中出现
    const { args, opts } = forks[0];
    assert.deepEqual(args, []);
    assert.equal(opts.execPath, "/fake/electron");
    assert.equal(opts.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(opts.env.CHISABOT_BIND_HOST, "127.0.0.1");
    assert.equal(opts.env.CHISABOT_DESKTOP_LOCAL, "true");
    assert.equal(opts.env.CHISABOT_SINGLE_USER, "true");
    assert.equal(opts.env.CHISABOT_AGENT_KERNEL, "builtin");
    assert.ok(opts.env.DATABASE_URL.startsWith("pglite://"));
    assert.equal(opts.env.KEY_ENCRYPTION_KEY, undefined);
    assert.equal(opts.env.CHISABOT_DESKTOP_LOCAL_TOKEN, undefined);
    assert.ok(!JSON.stringify(opts.env).includes(masterKey));
    assert.ok(!JSON.stringify(opts.env).includes(started1.sessionToken));

    // /health 探活与状态流转
    assert.ok(healthUrls.some((u) => u.endsWith("/health")));
    assert.ok(statuses.includes("starting"));
    assert.ok(statuses.includes("migrating"));
    assert.equal(mgr.status().status, "ready");
    assert.equal(mgr.status().version, "0.1.216");

    // 磁盘统计
    fs.writeFileSync(
      path.join(userDataDir, "local-server", "pgdata", "sample.bin"),
      Buffer.alloc(2048, 1),
    );
    const bytes = await mgr.refreshDiskUsage();
    assert.ok(bytes >= 2048);
    assert.equal(mgr.status().diskBytes, bytes);
    assert.ok((await computeDirectoryBytes(mgr.getDataDir())) >= 2048);

    // 优雅关闭
    await mgr.stop();
    assert.equal(mgr.status().status, "stopped");
    assert.equal(mgr.getOrigin(), "");
    assert.equal(mgr.getSessionToken(), "");
  });
});

test("local-server manager auto-restarts up to maxRestarts on unexpected crashes then stops in error state", async () => {
  await withTempDir("cb-lsm-crash-", async (root) => {
    const userDataDir = path.join(root, "userData");
    const devRoot = path.join(root, "pc");
    seedEntry(devRoot);

    const children = [];
    const tokens = [];
    const mgr = createLocalServerManager({
      userDataDir,
      devRoot,
      preferredPort: 19451,
      portRangeEnd: 19460,
      maxRestarts: 2,
      restartDelayMs: 20,
      getMasterKey: () => "b".repeat(64),
      fetchImpl: async () => ({ ok: true, status: 200 }),
      forkImpl: (_entry, _args, opts) => {
        const child = createFakeChild((proc, initMsg) => {
          tokens.push(initMsg.localSessionToken);
          proc.emit("message", {
            type: "ready",
            port: Number(opts.env.PORT),
            version: "0.1.216",
          });
        });
        children.push(child);
        return child;
      },
    });

    await mgr.start();
    assert.equal(children.length, 1);

    // 模拟 1 次意外崩溃 -> 应自动重启并换新随机令牌
    children[0].exitCode = 1;
    children[0].emit("exit", 1, null);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(children.length, 2);
    assert.equal(mgr.status().status, "ready");
    assert.notEqual(
      tokens[0],
      tokens[1],
      "重启后必须生成全新的随机 localSessionToken",
    );

    // 模拟第 2 次崩溃 -> 第 2 次重启
    children[1].exitCode = 1;
    children[1].emit("exit", 1, null);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(children.length, 3);
    assert.equal(mgr.status().status, "ready");

    // 模拟第 3 次崩溃 -> 超出 maxRestarts=2，进入 error 状态不再无限重启
    children[2].stderr.write("fatal wasm oom\n");
    children[2].exitCode = 1;
    children[2].emit("exit", 1, null);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(children.length, 3);
    assert.equal(mgr.status().status, "error");
    assert.match(mgr.status().error || "", /连续重启 2 次失败/);
  });
});

test("local-server manager escalates to SIGTERM/SIGKILL if child ignores IPC shutdown", async () => {
  await withTempDir("cb-lsm-kill-", async (root) => {
    const userDataDir = path.join(root, "userData");
    const devRoot = path.join(root, "pc");
    seedEntry(devRoot);

    let activeChild = null;
    const mgr = createLocalServerManager({
      userDataDir,
      devRoot,
      preferredPort: 19471,
      portRangeEnd: 19480,
      stopTimeoutMs: 120,
      getMasterKey: () => "c".repeat(64),
      fetchImpl: async () => ({ ok: true, status: 200 }),
      forkImpl: (_entry, _args, opts) => {
        const child = createFakeChild((proc) => {
          proc.emit("message", { type: "ready", port: Number(opts.env.PORT) });
        });
        child.ignoreShutdown = true;
        child.ignoreSigterm = true;
        activeChild = child;
        return child;
      },
    });

    await mgr.start();
    await mgr.stop();
    assert.ok(activeChild.sentMessages.some((m) => m.type === "shutdown"));
    assert.ok(activeChild.signals.includes("SIGKILL"));
    assert.equal(mgr.status().status, "stopped");
  });
});

test("local-server manager rejects cleanly when entry is missing or child reports IPC error", async () => {
  await withTempDir("cb-lsm-err-", async (root) => {
    const missingMgr = createLocalServerManager({
      userDataDir: path.join(root, "u1"),
      devRoot: path.join(root, "empty-pc"),
      getMasterKey: () => "d".repeat(64),
    });
    await assert.rejects(() => missingMgr.start(), /找不到本地服务端入口文件/);
    assert.equal(missingMgr.status().status, "error");

    const devRoot = path.join(root, "pc");
    seedEntry(devRoot);
    const errMgr = createLocalServerManager({
      userDataDir: path.join(root, "u2"),
      devRoot,
      preferredPort: 19491,
      portRangeEnd: 19499,
      getMasterKey: () => "d".repeat(64),
      forkImpl: () =>
        createFakeChild((proc) => {
          proc.emit("message", { type: "error", error: "PGlite 初始化失败" });
        }),
    });
    await assert.rejects(() => errMgr.start(), /PGlite 初始化失败/);
    assert.equal(errMgr.status().status, "error");
  });
});

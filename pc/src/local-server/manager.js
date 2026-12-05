"use strict";
/**
 * ChisaBot 本机内置服务端进程管理器（PGlite + Node HTTP，ELECTRON_RUN_AS_NODE=1）。
 *
 * 原则：
 *  1. 复用 Electron 自带的 Node 22 运行时（execPath + ELECTRON_RUN_AS_NODE=1），不额外分发 Node/Bun；
 *  2. 密钥（KEY_ENCRYPTION_KEY）与本机会话令牌（localSessionToken）一律只经 IPC `init` 消息下发，
 *     绝不放进 CLI argv 或落盘文件；
 *  3. 仅监听 127.0.0.1 回环地址，优先确定性端口 18431（18432..18460 顺延，最后交 OS 分配）；
 *  4. 有界崩溃自重启（最多 3 次，稳定运行 30s 清零计数）；优雅关闭先发 IPC `shutdown` 等待 PGlite 落盘。
 */
const { fork } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");

const DEFAULT_PREFERRED_PORT = 18431;
const DEFAULT_PORT_RANGE_END = 18460;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;
const DEFAULT_RESTART_DELAY_MS = 800;
const HEALTHY_RESET_MS = 30_000;
const MAX_STDERR_LINES = 40;

function probeBindPort(port, netImpl = net) {
  return new Promise((resolve) => {
    const server = netImpl.createServer();
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    server.unref?.();
    server.once("error", () => {
      try {
        server.close();
      } catch {}
      done(0);
    });
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const boundPort =
        addr && typeof addr === "object" && typeof addr.port === "number"
          ? addr.port
          : port;
      server.close(() => done(boundPort));
    });
  });
}

/** 按 18431 → 18432..18460 → OS 临时端口 0 的顺序探测可用的本机回环端口。 */
async function pickAvailablePort({
  preferredPort = DEFAULT_PREFERRED_PORT,
  rangeEnd = DEFAULT_PORT_RANGE_END,
  netImpl = net,
} = {}) {
  const start =
    Number.isInteger(preferredPort) &&
    preferredPort >= 1024 &&
    preferredPort <= 65535
      ? preferredPort
      : DEFAULT_PREFERRED_PORT;
  const end = Math.max(start, Math.min(65535, Number(rangeEnd) || start));
  for (let port = start; port <= end; port += 1) {
    const bound = await probeBindPort(port, netImpl);
    if (bound > 0) return bound;
  }
  const ephemeral = await probeBindPort(0, netImpl);
  if (ephemeral > 0) return ephemeral;
  throw new Error("无法为本地服务分配可用的本机端口。");
}

/** 解析内置服务端入口、迁移目录与默认租户包路径（优先打包资源目录，其次开发态 build-stage）。 */
function resolveLocalServerPaths({
  resourcesPath = "",
  devRoot = path.resolve(__dirname, "..", ".."),
  fsImpl = fs,
} = {}) {
  const candidates = [];
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    candidates.push(path.join(resourcesPath.trim(), "local-server"));
  }
  const resolvedDevRoot = path.resolve(devRoot);
  candidates.push(path.join(resolvedDevRoot, "build-stage", "local-server"));

  let baseDir = candidates[candidates.length - 1];
  for (const dir of candidates) {
    try {
      if (fsImpl.existsSync(path.join(dir, "server.mjs"))) {
        baseDir = dir;
        break;
      }
    } catch {}
  }

  const entryPath = path.join(baseDir, "server.mjs");
  const repoRoot = path.resolve(resolvedDevRoot, "..");
  const stagedMigrations = path.join(baseDir, "drizzle");
  const repoMigrations = path.join(repoRoot, "server", "drizzle");
  const migrationsDir = fsImpl.existsSync(stagedMigrations)
    ? stagedMigrations
    : fsImpl.existsSync(repoMigrations)
      ? repoMigrations
      : stagedMigrations;

  const stagedTenant = path.join(baseDir, "examples", "zh-CN");
  const repoTenant = path.join(repoRoot, "examples", "zh-CN");
  const tenantPackageDir = fsImpl.existsSync(stagedTenant)
    ? stagedTenant
    : fsImpl.existsSync(repoTenant)
      ? repoTenant
      : stagedTenant;

  let appDistDir = "";
  const devAppDist = path.join(repoRoot, "app", "dist");
  if (
    !devAppDist.includes(".asar") &&
    fsImpl.existsSync(path.join(devAppDist, "index.html"))
  ) {
    appDistDir = devAppDist;
  }

  return {
    baseDir,
    entryPath,
    migrationsDir,
    tenantPackageDir,
    appDistDir,
  };
}

/** 将本机绝对路径规范化为跨平台 pglite:/// URI（兼容 Windows 反斜杠与特殊字符路径）。 */
function formatPgliteUrl(dirPath) {
  const normalized = String(dirPath || "").replace(/\\/g, "/");
  const encoded = normalized
    .split("/")
    .map((seg, idx) =>
      idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg),
    )
    .join("/");
  return encoded.startsWith("/")
    ? `pglite://${encoded}`
    : `pglite:///${encoded}`;
}

/** 异步递归统计目录占用字节数（忽略符号链接避免环路，不阻塞主进程事件循环）。 */
async function computeDirectoryBytes(rootDir, fspImpl = fsp) {
  let total = 0;
  const walk = async (dir) => {
    let entries;
    try {
      entries = await fspImpl.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink?.()) continue;
      if (entry.isDirectory?.()) {
        subdirs.push(full);
      } else if (entry.isFile?.()) {
        try {
          const st = await fspImpl.lstat(full);
          if (!st.isSymbolicLink() && Number.isFinite(st.size)) {
            total += st.size;
          }
        } catch {}
      }
    }
    if (subdirs.length > 0) {
      await Promise.all(subdirs.map((sub) => walk(sub)));
    }
  };
  await walk(rootDir);
  return total;
}

function createLocalServerManager({
  userDataDir,
  resourcesPath = "",
  devRoot = path.resolve(__dirname, "..", ".."),
  execPath = process.execPath,
  forkImpl = fork,
  netImpl = net,
  fetchImpl = globalThis.fetch,
  fsImpl = fs,
  fspImpl = fsp,
  onStatusChange,
  getMasterKey,
  preferredPort = DEFAULT_PREFERRED_PORT,
  portRangeEnd = DEFAULT_PORT_RANGE_END,
  maxRestarts = DEFAULT_MAX_RESTARTS,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  restartDelayMs = DEFAULT_RESTART_DELAY_MS,
} = {}) {
  if (!userDataDir || typeof userDataDir !== "string") {
    throw new Error("createLocalServerManager 需要有效的 userDataDir。");
  }

  const dataDir = path.join(path.resolve(userDataDir), "local-server");
  const pgdataDir = path.join(dataDir, "pgdata");
  const profilesDir = path.join(dataDir, "profiles");
  const opsMetricsPath = path.join(dataDir, "ops-metrics.json");

  let state = "stopped"; // stopped | starting | migrating | ready | error
  let activePort = 0;
  let activeVersion = "";
  let stageMessage = "";
  let lastError = "";
  let diskBytes = 0;
  let restartCount = 0;
  let localSessionToken = "";
  let child = null;
  let stopping = false;
  let startPromise = null;
  let restartTimer = null;
  let healthyTimer = null;
  let diskRefreshPromise = null;
  let generation = 0;
  const stderrRing = [];

  function snapshot() {
    return {
      status: state,
      port: activePort,
      origin: activePort > 0 ? `http://127.0.0.1:${activePort}` : "",
      dataDir,
      diskBytes,
      ...(activeVersion ? { version: activeVersion } : {}),
      ...(stageMessage ? { stageMessage } : {}),
      ...(lastError ? { error: lastError } : {}),
      restartCount,
    };
  }

  function emitStatus() {
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange(snapshot());
      } catch {}
    }
  }

  function setState(nextState, { message = "", error = "" } = {}) {
    state = nextState;
    stageMessage = message;
    lastError = error;
    emitStatus();
  }

  function recordStderr(chunk) {
    const text = String(chunk || "");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      stderrRing.push(line.slice(0, 400));
      if (stderrRing.length > MAX_STDERR_LINES) stderrRing.shift();
    }
  }

  function clearTimers() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (healthyTimer) {
      clearTimeout(healthyTimer);
      healthyTimer = null;
    }
  }

  async function refreshDiskUsage() {
    if (diskRefreshPromise) return diskRefreshPromise;
    diskRefreshPromise = computeDirectoryBytes(dataDir, fspImpl)
      .then((bytes) => {
        if (bytes !== diskBytes) {
          diskBytes = bytes;
          emitStatus();
        }
        return bytes;
      })
      .catch(() => diskBytes)
      .finally(() => {
        diskRefreshPromise = null;
      });
    return diskRefreshPromise;
  }

  async function waitForHealth(port, timeoutMs) {
    if (typeof fetchImpl !== "function") return true;
    const deadline = Date.now() + Math.min(timeoutMs, 10_000);
    let lastHealthErr = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/health`, {
          method: "GET",
          cache: "no-store",
          signal: AbortSignal.timeout(2000),
        });
        if (res?.ok) return true;
        lastHealthErr = new Error(`/health 返回 ${res?.status || "异常"}`);
      } catch (err) {
        lastHealthErr = err;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw lastHealthErr || new Error("本地服务 /health 健康检查超时。");
  }

  async function launchOnce({ isRestart = false } = {}) {
    const myGen = ++generation;
    stopping = false;
    stderrRing.length = 0;

    const paths = resolveLocalServerPaths({
      resourcesPath,
      devRoot,
      fsImpl,
    });
    if (!fsImpl.existsSync(paths.entryPath)) {
      const msg = `找不到本地服务端入口文件（${paths.entryPath}），请先构建或重新安装客户端。`;
      setState("error", { error: msg });
      throw new Error(msg);
    }

    await fspImpl.mkdir(dataDir, { recursive: true, mode: 0o700 });
    await fspImpl.mkdir(pgdataDir, { recursive: true, mode: 0o700 });
    await fspImpl.mkdir(profilesDir, { recursive: true, mode: 0o700 });

    const port = await pickAvailablePort({
      preferredPort,
      rangeEnd: portRangeEnd,
      netImpl,
    });
    if (myGen !== generation || stopping) {
      throw new Error("本地服务启动已取消。");
    }

    const masterKey =
      typeof getMasterKey === "function" ? await getMasterKey() : "";
    if (!masterKey || String(masterKey).trim().length < 32) {
      const msg = "本地加密主密钥不可用。";
      setState("error", { error: msg });
      throw new Error(msg);
    }

    const sessionToken = crypto.randomBytes(32).toString("hex");
    localSessionToken = sessionToken;
    activePort = port;
    activeVersion = "";

    setState("starting", {
      message: isRestart
        ? `本地服务正在重启（第 ${restartCount} 次）…`
        : "正在启动本地服务…",
    });

    const childEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      PORT: String(port),
      CHISABOT_BIND_HOST: "127.0.0.1",
      CHISABOT_DESKTOP_LOCAL: "true",
      CHISABOT_SINGLE_USER: "true",
      CHISABOT_AGENT_KERNEL: "builtin",
      DATABASE_URL: formatPgliteUrl(pgdataDir),
      PROFILES_DIR: profilesDir,
      TENANT_PACKAGE_DIR: paths.tenantPackageDir,
      CHISABOT_MIGRATIONS_DIR: paths.migrationsDir,
      CHISABOT_OPS_METRICS_PATH: opsMetricsPath,
      ...(paths.appDistDir ? { APP_DIST_DIR: paths.appDistDir } : {}),
      TRUSTED_ORIGINS: `http://127.0.0.1:${port},http://localhost:${port}`,
    };
    // 绝不从父进程继承旧密钥或令牌环境变量，秘密只走 IPC init。
    delete childEnv.KEY_ENCRYPTION_KEY;
    delete childEnv.CHISABOT_DESKTOP_LOCAL_TOKEN;

    const proc = forkImpl(paths.entryPath, [], {
      execPath,
      execArgv: [],
      cwd: paths.baseDir,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: childEnv,
    });
    child = proc;

    return new Promise((resolve, reject) => {
      let settled = false;
      let readyTimer = null;
      let stdoutBuf = "";

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        if (readyTimer) {
          clearTimeout(readyTimer);
          readyTimer = null;
        }
        const message = err?.message ? err.message : String(err);
        if (!stopping && myGen === generation) {
          setState("error", { error: message });
        }
        reject(err instanceof Error ? err : new Error(message));
      };

      const onReadyPayload = async (msg) => {
        if (settled || myGen !== generation || stopping) return;
        const reportedPort = Number(msg?.port);
        if (
          Number.isInteger(reportedPort) &&
          reportedPort > 0 &&
          reportedPort <= 65535
        ) {
          activePort = reportedPort;
        }
        if (typeof msg?.version === "string" && msg.version.trim()) {
          activeVersion = msg.version.trim();
        }
        try {
          await waitForHealth(activePort, readyTimeoutMs);
        } catch (healthErr) {
          finishReject(healthErr);
          try {
            proc.kill("SIGTERM");
          } catch {}
          return;
        }
        if (settled || myGen !== generation || stopping) return;
        settled = true;
        if (readyTimer) {
          clearTimeout(readyTimer);
          readyTimer = null;
        }
        setState("ready", { message: "本地服务已就绪" });
        void refreshDiskUsage();
        if (healthyTimer) clearTimeout(healthyTimer);
        healthyTimer = setTimeout(() => {
          if (child === proc && state === "ready") {
            restartCount = 0;
          }
        }, HEALTHY_RESET_MS);
        healthyTimer.unref?.();
        resolve({
          origin: `http://127.0.0.1:${activePort}`,
          port: activePort,
          sessionToken: localSessionToken,
          version: activeVersion,
          dataDir,
        });
      };

      const handleChildMessage = (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "status") {
          if (settled || myGen !== generation || stopping) return;
          const stage = msg.stage === "migrating" ? "migrating" : "starting";
          setState(stage, {
            message:
              typeof msg.message === "string" && msg.message.trim()
                ? msg.message.trim()
                : stage === "migrating"
                  ? "正在初始化本地数据库…"
                  : "正在启动本地服务…",
          });
          return;
        }
        if (msg.type === "ready") {
          void onReadyPayload(msg);
          return;
        }
        if (msg.type === "error") {
          const errText =
            typeof msg.error === "string" && msg.error.trim()
              ? msg.error.trim()
              : typeof msg.message === "string" && msg.message.trim()
                ? msg.message.trim()
                : "本地服务启动失败。";
          finishReject(new Error(errText));
        }
      };

      proc.on("message", handleChildMessage);

      proc.stdout?.on("data", (chunk) => {
        stdoutBuf += String(chunk || "");
        let idx = stdoutBuf.indexOf("\n");
        while (idx >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.startsWith("{") && line.endsWith("}")) {
            try {
              const parsed = JSON.parse(line);
              if (parsed && typeof parsed.type === "string") {
                handleChildMessage(parsed);
              }
            } catch {}
          }
          idx = stdoutBuf.indexOf("\n");
        }
        if (stdoutBuf.length > 64 * 1024) {
          stdoutBuf = stdoutBuf.slice(-4096);
        }
      });

      proc.stderr?.on("data", recordStderr);

      proc.once("error", (err) => {
        finishReject(new Error(`启动本地服务进程失败：${err?.message || err}`));
      });

      proc.once("exit", (code, signal) => {
        if (child === proc) child = null;
        if (healthyTimer) {
          clearTimeout(healthyTimer);
          healthyTimer = null;
        }
        const tail = stderrRing.slice(-3).join(" | ");
        const exitDesc = `本地服务进程退出（code=${code ?? "null"}, signal=${signal ?? "null"}）${tail ? `：${tail}` : ""}`;
        if (!settled) {
          finishReject(new Error(exitDesc));
          return;
        }
        if (stopping || myGen !== generation) return;

        // 意外崩溃：有界自动重启
        if (restartCount < maxRestarts) {
          restartCount += 1;
          const delay = restartDelayMs * restartCount;
          setState("starting", {
            message: `本地服务意外退出，${Math.round(delay / 1000) || 1} 秒后自动重启（${restartCount}/${maxRestarts}）…`,
          });
          restartTimer = setTimeout(() => {
            restartTimer = null;
            if (stopping || myGen !== generation) return;
            startPromise = launchOnce({ isRestart: true })
              .catch(() => {})
              .finally(() => {
                startPromise = null;
              });
          }, delay);
          restartTimer.unref?.();
        } else {
          activePort = 0;
          localSessionToken = "";
          setState("error", {
            error: `本地服务连续重启 ${maxRestarts} 次失败：${exitDesc}`,
          });
        }
      });

      readyTimer = setTimeout(() => {
        const tail = stderrRing.slice(-3).join(" | ");
        finishReject(
          new Error(
            `本地服务启动超时（${Math.round(readyTimeoutMs / 1000)}s）${tail ? `：${tail}` : ""}`,
          ),
        );
        try {
          proc.kill("SIGKILL");
        } catch {}
      }, readyTimeoutMs);
      readyTimer.unref?.();

      try {
        proc.send?.({
          type: "init",
          keyEncryptionKey: String(masterKey).trim(),
          localSessionToken: sessionToken,
        });
      } catch (sendErr) {
        finishReject(
          new Error(
            `向本地服务发送初始化密钥失败：${sendErr?.message || sendErr}`,
          ),
        );
      }
    });
  }

  async function start() {
    if (state === "ready" && child && activePort > 0) {
      return {
        origin: `http://127.0.0.1:${activePort}`,
        port: activePort,
        sessionToken: localSessionToken,
        version: activeVersion,
        dataDir,
      };
    }
    if (startPromise) return startPromise;
    restartCount = 0;
    startPromise = launchOnce({ isRestart: false }).finally(() => {
      startPromise = null;
    });
    return startPromise;
  }

  async function stop() {
    stopping = true;
    generation += 1;
    clearTimers();
    const proc = child;
    child = null;
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise((resolve) => {
        let done = false;
        let termTimer = null;
        let killTimer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (termTimer) clearTimeout(termTimer);
          if (killTimer) clearTimeout(killTimer);
          resolve();
        };
        proc.once("exit", finish);
        try {
          if (proc.connected && typeof proc.send === "function") {
            proc.send({ type: "shutdown" });
          } else {
            proc.kill("SIGTERM");
          }
        } catch {
          try {
            proc.kill("SIGTERM");
          } catch {}
        }
        const termDelay = Math.max(200, Math.floor(stopTimeoutMs * 0.6));
        termTimer = setTimeout(() => {
          if (!done && proc.exitCode === null) {
            try {
              proc.kill("SIGTERM");
            } catch {}
          }
        }, termDelay);
        termTimer.unref?.();
        killTimer = setTimeout(() => {
          if (!done && proc.exitCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {}
          }
          finish();
        }, stopTimeoutMs);
        killTimer.unref?.();
      });
    }
    activePort = 0;
    activeVersion = "";
    localSessionToken = "";
    startPromise = null;
    setState("stopped");
  }

  return {
    start,
    stop,
    status: snapshot,
    refreshDiskUsage,
    getSessionToken: () => localSessionToken,
    getOrigin: () => (activePort > 0 ? `http://127.0.0.1:${activePort}` : ""),
    getDataDir: () => dataDir,
  };
}

module.exports = {
  DEFAULT_PREFERRED_PORT,
  DEFAULT_PORT_RANGE_END,
  DEFAULT_MAX_RESTARTS,
  pickAvailablePort,
  resolveLocalServerPaths,
  formatPgliteUrl,
  computeDirectoryBytes,
  createLocalServerManager,
};

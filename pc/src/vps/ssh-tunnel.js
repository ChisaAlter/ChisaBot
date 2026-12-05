"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");

const DEFAULT_LOCAL_PORT = 18501;
const DEFAULT_REMOTE_PORT = 3001;
const DEFAULT_SSH_PORT = 22;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_READY_TIMEOUT_MS = 20_000;

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function defaultCreateClient() {
  const { Client } = require("ssh2");
  return new Client();
}

/**
 * Formats an SSH host public key buffer (or hex digest) into OpenSSH's
 * canonical `SHA256:<base64-no-pad>` fingerprint format.
 */
function formatHostKeySha256(keyBuf) {
  if (Buffer.isBuffer(keyBuf) || ArrayBuffer.isView(keyBuf)) {
    const bytes = Buffer.isBuffer(keyBuf)
      ? keyBuf
      : Buffer.from(keyBuf.buffer, keyBuf.byteOffset, keyBuf.byteLength);
    const b64 = crypto
      .createHash("sha256")
      .update(bytes)
      .digest("base64")
      .replace(/=+$/, "");
    return `SHA256:${b64}`;
  }
  if (typeof keyBuf === "string") {
    const trimmed = keyBuf.trim();
    if (/^SHA256:[A-Za-z0-9+/]+=*$/.test(trimmed)) {
      return `SHA256:${trimmed.slice("SHA256:".length).replace(/=+$/, "")}`;
    }
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      const b64 = Buffer.from(trimmed, "hex")
        .toString("base64")
        .replace(/=+$/, "");
      return `SHA256:${b64}`;
    }
    const b64 = crypto
      .createHash("sha256")
      .update(Buffer.from(trimmed, "utf8"))
      .digest("base64")
      .replace(/=+$/, "");
    return `SHA256:${b64}`;
  }
  throw new TypeError("Host key must be a Buffer, Uint8Array, or string");
}

function normalizeHostKeySha256(fingerprint) {
  if (typeof fingerprint !== "string") return "";
  const trimmed = fingerprint.trim();
  if (!trimmed) return "";
  if (/^SHA256:/i.test(trimmed)) {
    return `SHA256:${trimmed.slice("SHA256:".length).replace(/=+$/, "")}`;
  }
  return `SHA256:${trimmed.replace(/=+$/, "")}`;
}

function hostKeysEqual(actual, expected) {
  const a = normalizeHostKeySha256(actual);
  const b = normalizeHostKeySha256(expected);
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extracts the SSH wire-format public key algorithm name (e.g. `ssh-ed25519`),
 * falling back to `"unknown"` when given non-wire test bytes.
 */
function parseHostKeyAlgorithm(keyBuf) {
  if (!Buffer.isBuffer(keyBuf) && !ArrayBuffer.isView(keyBuf)) {
    return "unknown";
  }
  const bytes = Buffer.isBuffer(keyBuf)
    ? keyBuf
    : Buffer.from(keyBuf.buffer, keyBuf.byteOffset, keyBuf.byteLength);
  if (bytes.length < 4) return "unknown";
  const algoLen = bytes.readUInt32BE(0);
  if (algoLen <= 0 || algoLen > 64 || 4 + algoLen > bytes.length) {
    return "unknown";
  }
  const name = bytes.subarray(4, 4 + algoLen).toString("ascii");
  return /^[a-z0-9@._-]+$/i.test(name) ? name : "unknown";
}

function validatePort(raw, fallback, label) {
  const value =
    raw === undefined || raw === null || raw === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${label} 必须是 1-65535 之间的整数`);
  }
  return value;
}

function validatePreferredLocalPort(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_LOCAL_PORT;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error("本地隧道端口必须是 0-65535 之间的整数");
  }
  return value;
}

function normalizeSshConfig(profile, secret, fsImpl) {
  if (!profile || typeof profile !== "object") {
    throw new Error("缺少 SSH 隧道配置 profile");
  }
  const ssh = profile.ssh;
  if (!ssh || typeof ssh !== "object") {
    throw new Error("缺少 SSH 连接参数 profile.ssh");
  }

  const host = typeof ssh.host === "string" ? ssh.host.trim() : "";
  if (!host || /\s/.test(host) || hasControlChars(host)) {
    throw new Error("SSH 主机地址无效");
  }

  const port = validatePort(ssh.port, DEFAULT_SSH_PORT, "SSH 端口");
  const username =
    typeof ssh.username === "string" && ssh.username.trim()
      ? ssh.username.trim()
      : "root";
  if (hasControlChars(username)) {
    throw new Error("SSH 用户名包含非法控制字符");
  }

  const remotePort = validatePort(
    ssh.remotePort,
    DEFAULT_REMOTE_PORT,
    "远端服务端口",
  );
  const preferredLocalPort = validatePreferredLocalPort(
    profile.preferredLocalPort,
  );

  const authMethod = ssh.authMethod || "key";
  if (
    authMethod !== "key" &&
    authMethod !== "password" &&
    authMethod !== "agent"
  ) {
    throw new Error(`不支持的 SSH 认证方式：${authMethod}`);
  }

  const expectedHostKeySha256 = normalizeHostKeySha256(ssh.hostKeySha256 || "");
  const trustNewHostKey = ssh.trustNewHostKey === true;

  let privateKey;
  if (authMethod === "key") {
    if (ssh.privateKey) {
      privateKey = ssh.privateKey;
    } else if (
      typeof ssh.privateKeyPath === "string" &&
      ssh.privateKeyPath.trim()
    ) {
      privateKey = fsImpl.readFileSync(ssh.privateKeyPath.trim());
    } else {
      throw new Error("SSH 密钥认证需要指定私钥路径（privateKeyPath）");
    }
  }

  const secretStr = typeof secret === "string" ? secret : "";
  if (authMethod === "password" && !secretStr) {
    throw new Error("SSH 密码认证需要提供密码");
  }

  return {
    profileId: typeof profile.id === "string" ? profile.id : "",
    host,
    port,
    username,
    authMethod,
    privateKey,
    secret: secretStr,
    agent: ssh.agent || process.env.SSH_AUTH_SOCK || "",
    expectedHostKeySha256,
    trustNewHostKey,
    remotePort,
    preferredLocalPort,
  };
}

function makeHostKeyMismatchError(actual, expected) {
  const err = new Error(
    `SSH 主机指纹校验失败：服务器返回 ${actual}，与已记录指纹 ${expected} 不一致`,
  );
  err.code = "HOST_KEY_MISMATCH";
  err.hostKeySha256 = actual;
  err.expectedHostKeySha256 = expected;
  return err;
}

function makeHostKeyUntrustedError(actual, algorithm) {
  const err = new Error(
    `SSH 服务器主机指纹尚未信任（${actual}），请先核对并确认信任后再连接`,
  );
  err.code = "HOST_KEY_UNTRUSTED";
  err.needsTrust = true;
  err.hostKeySha256 = actual;
  err.hostKeyAlgorithm = algorithm;
  return err;
}

function safeCloseClient(client) {
  if (!client) return;
  try {
    if (typeof client.end === "function") client.end();
  } catch {
    // ignore teardown errors
  }
  try {
    if (typeof client.destroy === "function") client.destroy();
  } catch {
    // ignore teardown errors
  }
}

function listenOnLoopback(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const addr = server.address();
      const boundPort =
        addr && typeof addr === "object" && typeof addr.port === "number"
          ? addr.port
          : port;
      resolve(boundPort);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function createSshTunnelManager({
  createClient = defaultCreateClient,
  netImpl = net,
  fsImpl = fs,
  onStateChange,
  keepaliveIntervalMs = DEFAULT_KEEPALIVE_MS,
  initialBackoffMs = DEFAULT_INITIAL_BACKOFF_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
} = {}) {
  let state = "disconnected";
  let activeConfig = null;
  let activeClient = null;
  let localServer = null;
  let localPort = 0;
  let pinnedHostKeySha256 = "";
  let lastError = "";
  let generation = 0;
  let reconnectTimer = null;
  let currentBackoffMs = initialBackoffMs;
  const activeSockets = new Set();

  function buildStatus() {
    return {
      state,
      profileId: activeConfig ? activeConfig.profileId : "",
      host: activeConfig ? activeConfig.host : "",
      localPort,
      localOrigin: localPort > 0 ? `http://127.0.0.1:${localPort}` : "",
      hostKeySha256: pinnedHostKeySha256,
      error: lastError,
    };
  }

  function notify() {
    if (typeof onStateChange !== "function") return;
    try {
      onStateChange(buildStatus());
    } catch {
      // keep tunnel engine resilient to UI callback errors
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function destroyActiveSockets() {
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    activeSockets.clear();
  }

  function closeLocalServer() {
    const srv = localServer;
    localServer = null;
    localPort = 0;
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  function dialSshClient(cfg, expectedHostKey, gen) {
    return new Promise((resolve, reject) => {
      const client = createClient();
      let settled = false;
      let capturedHostKey = "";
      let capturedHostKeyAlgo = "unknown";
      let hostKeyMismatch = false;
      let hostKeyUntrusted = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        client.removeListener("ready", onReady);
        client.removeListener("error", onError);
        client.removeListener("close", onClose);
        if (err) {
          safeCloseClient(client);
          reject(err);
        } else {
          resolve({ client, hostKeySha256: capturedHostKey });
        }
      };

      const onReady = () => {
        if (gen !== generation) {
          finish(new Error("SSH 连接已被取消"));
          return;
        }
        finish(null);
      };

      const onError = (err) => {
        if (hostKeyMismatch) {
          finish(makeHostKeyMismatchError(capturedHostKey, expectedHostKey));
          return;
        }
        if (hostKeyUntrusted) {
          finish(
            makeHostKeyUntrustedError(capturedHostKey, capturedHostKeyAlgo),
          );
          return;
        }
        finish(
          err instanceof Error ? err : new Error(String(err || "SSH 连接失败")),
        );
      };

      const onClose = () => {
        if (hostKeyMismatch) {
          finish(makeHostKeyMismatchError(capturedHostKey, expectedHostKey));
          return;
        }
        if (hostKeyUntrusted) {
          finish(
            makeHostKeyUntrustedError(capturedHostKey, capturedHostKeyAlgo),
          );
          return;
        }
        finish(new Error("SSH 握手完成前连接已关闭"));
      };

      client.once("ready", onReady);
      client.once("error", onError);
      client.once("close", onClose);

      const connectOpts = {
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        readyTimeout: readyTimeoutMs,
        keepaliveInterval: keepaliveIntervalMs,
        keepaliveCountMax: 3,
        hostVerifier(keyBuf) {
          const fp = formatHostKeySha256(keyBuf);
          capturedHostKey = fp;
          capturedHostKeyAlgo = parseHostKeyAlgorithm(keyBuf);
          if (expectedHostKey) {
            if (!hostKeysEqual(fp, expectedHostKey)) {
              hostKeyMismatch = true;
              return false;
            }
            return true;
          }
          if (!cfg.trustNewHostKey) {
            hostKeyUntrusted = true;
            return false;
          }
          return true;
        },
      };

      if (cfg.authMethod === "password") {
        connectOpts.password = cfg.secret;
      } else if (cfg.authMethod === "key") {
        connectOpts.privateKey = cfg.privateKey;
        if (cfg.secret) {
          connectOpts.passphrase = cfg.secret;
        }
      } else if (cfg.authMethod === "agent") {
        connectOpts.agent = cfg.agent;
      }

      try {
        client.connect(connectOpts);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function handleIncomingSocket(socket) {
    activeSockets.add(socket);
    socket.once("close", () => {
      activeSockets.delete(socket);
    });
    socket.on("error", () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });

    const client = activeClient;
    const cfg = activeConfig;
    if (!client || !cfg || state !== "connected") {
      socket.destroy();
      return;
    }

    const srcPort =
      typeof socket.remotePort === "number" && socket.remotePort > 0
        ? socket.remotePort
        : 0;
    client.forwardOut(
      "127.0.0.1",
      srcPort,
      "127.0.0.1",
      cfg.remotePort,
      (err, stream) => {
        if (err || !stream) {
          socket.destroy();
          return;
        }
        if (socket.destroyed) {
          try {
            stream.destroy();
          } catch {
            // ignore
          }
          return;
        }
        activeSockets.add(stream);
        const cleanup = () => {
          activeSockets.delete(stream);
          try {
            socket.destroy();
          } catch {
            // ignore
          }
          try {
            stream.destroy();
          } catch {
            // ignore
          }
        };
        stream.once("close", () => {
          activeSockets.delete(stream);
          if (!socket.destroyed) socket.end();
        });
        stream.on("error", cleanup);
        socket.once("close", () => {
          if (!stream.destroyed) stream.end();
        });
        socket.pipe(stream);
        stream.pipe(socket);
      },
    );
  }

  async function ensureLocalServer(preferredPort) {
    if (localServer && localPort > 0) {
      return localPort;
    }
    const server = netImpl.createServer((socket) => {
      handleIncomingSocket(socket);
    });
    server.on("error", () => {
      // runtime listener errors after bind are handled via state/disconnect
    });

    let boundPort;
    try {
      boundPort = await listenOnLoopback(server, preferredPort);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (preferredPort !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
        boundPort = await listenOnLoopback(server, 0);
      } else {
        try {
          server.close();
        } catch {
          // ignore
        }
        throw err;
      }
    }

    localServer = server;
    localPort = boundPort;
    return boundPort;
  }

  function attachDropHandlers(client, gen) {
    let dropHandled = false;
    const onDrop = (err) => {
      if (dropHandled || gen !== generation) return;
      dropHandled = true;
      if (activeClient === client) {
        activeClient = null;
      }
      destroyActiveSockets();
      safeCloseClient(client);
      lastError =
        err instanceof Error && err.message
          ? err.message
          : "SSH 隧道连接已断开，正在重连…";
      state = "reconnecting";
      notify();
      scheduleReconnect(gen);
    };
    client.once("close", () => onDrop(null));
    client.once("end", () => onDrop(null));
    client.on("error", (err) => onDrop(err));
  }

  function scheduleReconnect(gen) {
    clearReconnectTimer();
    if (gen !== generation || !activeConfig) return;
    const delay = currentBackoffMs;
    currentBackoffMs = Math.min(currentBackoffMs * 2, maxBackoffMs);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void attemptReconnect(gen);
    }, delay);
    if (typeof reconnectTimer.unref === "function") {
      reconnectTimer.unref();
    }
  }

  async function attemptReconnect(gen) {
    if (gen !== generation || !activeConfig)
      return { ok: false, error: "隧道已关闭" };
    const cfg = activeConfig;
    const expectedFp = cfg.expectedHostKeySha256 || pinnedHostKeySha256;
    try {
      const { client, hostKeySha256 } = await dialSshClient(
        cfg,
        expectedFp,
        gen,
      );
      if (gen !== generation) {
        safeCloseClient(client);
        return { ok: false, error: "隧道状态已变更" };
      }
      if (!localServer || localPort === 0) {
        await ensureLocalServer(cfg.preferredLocalPort);
      }
      if (gen !== generation) {
        safeCloseClient(client);
        await closeLocalServer();
        return { ok: false, error: "隧道状态已变更" };
      }
      activeClient = client;
      if (hostKeySha256) pinnedHostKeySha256 = hostKeySha256;
      currentBackoffMs = initialBackoffMs;
      lastError = "";
      state = "connected";
      attachDropHandlers(client, gen);
      notify();
      return {
        ok: true,
        localPort,
        localOrigin: `http://127.0.0.1:${localPort}`,
        hostKeySha256: pinnedHostKeySha256,
      };
    } catch (err) {
      if (gen !== generation) {
        return { ok: false, error: "隧道状态已变更" };
      }
      const message =
        err instanceof Error ? err.message : String(err || "SSH 重连失败");
      lastError = message;
      const errCode = err && typeof err === "object" ? err.code : "";
      if (errCode === "HOST_KEY_MISMATCH" || errCode === "HOST_KEY_UNTRUSTED") {
        state = "error";
        notify();
        return { ok: false, error: message, code: errCode };
      }
      state = "reconnecting";
      notify();
      scheduleReconnect(gen);
      return { ok: false, error: message };
    }
  }

  async function disconnect(profileId) {
    if (
      profileId &&
      activeConfig?.profileId &&
      profileId !== activeConfig.profileId
    ) {
      return { ok: true };
    }
    generation += 1;
    clearReconnectTimer();
    destroyActiveSockets();
    const client = activeClient;
    activeClient = null;
    safeCloseClient(client);
    await closeLocalServer();
    activeConfig = null;
    pinnedHostKeySha256 = "";
    lastError = "";
    currentBackoffMs = initialBackoffMs;
    state = "disconnected";
    notify();
    return { ok: true };
  }

  async function connect(profile, secret = "") {
    const cfg = normalizeSshConfig(profile, secret, fsImpl);
    await disconnect();

    generation += 1;
    const gen = generation;
    activeConfig = cfg;
    pinnedHostKeySha256 = cfg.expectedHostKeySha256;
    lastError = "";
    currentBackoffMs = initialBackoffMs;
    state = "connecting";
    notify();

    try {
      const { client, hostKeySha256 } = await dialSshClient(
        cfg,
        cfg.expectedHostKeySha256,
        gen,
      );
      if (gen !== generation) {
        safeCloseClient(client);
        throw new Error("SSH 连接已被取消");
      }
      const boundPort = await ensureLocalServer(cfg.preferredLocalPort);
      if (gen !== generation) {
        safeCloseClient(client);
        await closeLocalServer();
        throw new Error("SSH 连接已被取消");
      }
      activeClient = client;
      pinnedHostKeySha256 = hostKeySha256 || cfg.expectedHostKeySha256;
      lastError = "";
      state = "connected";
      attachDropHandlers(client, gen);
      notify();
      return {
        ok: true,
        localPort: boundPort,
        localOrigin: `http://127.0.0.1:${boundPort}`,
        hostKeySha256: pinnedHostKeySha256,
      };
    } catch (err) {
      if (gen === generation) {
        lastError =
          err instanceof Error ? err.message : String(err || "SSH 连接失败");
        state = "error";
        await closeLocalServer();
        notify();
      }
      throw err;
    }
  }

  function status(profileId) {
    if (profileId && (!activeConfig || activeConfig.profileId !== profileId)) {
      return {
        state: "disconnected",
        profileId,
        host: "",
        localPort: 0,
        localOrigin: "",
        hostKeySha256: "",
        error: "",
      };
    }
    return buildStatus();
  }

  function localOrigin(profileId) {
    if (profileId && (!activeConfig || activeConfig.profileId !== profileId)) {
      return "";
    }
    return localPort > 0 ? `http://127.0.0.1:${localPort}` : "";
  }

  async function reconnectNow() {
    if (!activeConfig) {
      return { ok: false, error: "当前没有活动的 SSH 隧道配置" };
    }
    clearReconnectTimer();
    currentBackoffMs = initialBackoffMs;
    if (activeClient) {
      const old = activeClient;
      activeClient = null;
      destroyActiveSockets();
      safeCloseClient(old);
    }
    generation += 1;
    const gen = generation;
    state = "reconnecting";
    notify();
    return attemptReconnect(gen);
  }

  return {
    connect,
    disconnect,
    status,
    localOrigin,
    reconnectNow,
  };
}

module.exports = {
  formatHostKeySha256,
  normalizeHostKeySha256,
  hostKeysEqual,
  parseHostKeyAlgorithm,
  createSshTunnelManager,
};

"use strict";
/**
 * 本机配置与本机审计日志（userData 目录）。
 * 设备令牌用 Electron safeStorage（Windows 上是 DPAPI）加密后保存；不可用时才明文保存并在设置页提示。
 */
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  hardenFilePermissions,
  hardenFilePermissionsSync,
  readConfigFileStrictSync,
  readFileNoFollow,
  renameWithRetrySync,
  writeFileAtomicSafe,
} = require("./safe-fs");

const AUDIT_MAX_BYTES = 2 * 1024 * 1024;
const AUDIT_KEEP_LINES = 2000;
const DEFAULT_LOCAL_PORT = 18431;
const DEFAULT_TUNNEL_PORT_START = 18501;
const DEFAULT_TUNNEL_PORT_END = 18599;
const VALID_PROFILE_KINDS = new Set(["local", "cloud-https", "cloud-ssh"]);

const DEFAULTS = {
  serverUrl: "",
  username: "",
  /** 登录页「服务器地址」的历史（最近用过的在前，最多 6 个）。 */
  recentServers: [],
  /** 登录页「记住登录」上次的选择。密码从不保存：记住登录 = 服务器发 30 天的会话 Cookie。 */
  remember: true,
  deviceId: "",
  deviceName: "",
  tokenEnc: "",
  tokenPlain: "",
  /** 当前激活的运行环境 ID：""（首次启动未选择）| "local" | "vps:<id>"。 */
  activeProfileId: "",
  /** 本机内置服务端配置（端口偏好 + 256-bit 主加密密钥，优先 safeStorage 密文存储）。 */
  localServer: {
    preferredPort: DEFAULT_LOCAL_PORT,
    encryptionKeyEnc: "",
    encryptionKeyPlain: "",
  },
  /** 多环境配置列表（本地模式 + 多个云端 HTTPS / SSH 隧道 VPS）。 */
  profiles: [],
  autoStart: false,
  forceLocalApproval: true,
  localPaused: false,
  startHidden: false,
  /** 在线更新（updater.js）：开着时启动后和每 4 小时自动检查并在后台下载。 */
  autoUpdate: true,
  /** 上次刷新快捷方式 / 图标缓存时的外壳指纹（src/shell-refresh.js）；和当前版本不同就再刷新一次。 */
  shellHash: "",
  /** 主窗口里网页的外观（深浅色 / 主题 / 材质 / 画布 / 时间天空），本机窗口跟着它走；dark 为 null 时跟随系统。 */
  appearance: {
    dark: null,
    theme: "sky",
    material: "glass",
    canvas: "sky",
    sky: true,
  },
  /** 硬件加速开关（重启客户端后生效）；遇到显卡兼容黑屏/花屏时可关闭。 */
  hardwareAcceleration: true,
  /** 渲染进程拼写检查开关（配合原生右键菜单拼写建议）。 */
  spellcheck: true,
  /** 显式时区覆盖（IANA 时区如 Asia/Shanghai；留空跟随系统时区）。 */
  timezone: "",
  chatWindowBounds: null,
  /** 渲染进程出口域名白名单（除已配服务器与 loopback 外显式放行的域名或 *.domain.tld）。 */
  allowedEgressDomains: [],
};

function deriveProfileName(serverUrl, fallback = "云端服务器") {
  try {
    const parsed = new URL(String(serverUrl || ""));
    if (parsed.host) return parsed.host;
  } catch {}
  return fallback;
}

function normalizeSshConfig(raw, existing = null) {
  const prev = existing && typeof existing === "object" ? existing : {};
  const src = raw && typeof raw === "object" ? raw : {};
  const merged = { ...prev, ...src };
  const portNum = Number(merged.port);
  const remotePortNum = Number(merged.remotePort);
  const authMethod =
    merged.authMethod === "key" ||
    merged.authMethod === "password" ||
    merged.authMethod === "agent"
      ? merged.authMethod
      : "key";
  return {
    host: String(merged.host || "").trim(),
    port:
      Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535
        ? portNum
        : 22,
    username: String(merged.username || "root").trim() || "root",
    authMethod,
    privateKeyPath: String(merged.privateKeyPath || "").trim(),
    secretEnc: String(merged.secretEnc || ""),
    secretPlain: String(merged.secretPlain || ""),
    hostKeySha256: String(merged.hostKeySha256 || "").trim(),
    remotePort:
      Number.isInteger(remotePortNum) &&
      remotePortNum >= 1 &&
      remotePortNum <= 65535
        ? remotePortNum
        : 3001,
    deploymentDir:
      String(merged.deploymentDir || "/opt/chisabot").trim() || "/opt/chisabot",
  };
}

function cloneProfile(profile) {
  if (!profile || typeof profile !== "object") return null;
  return {
    ...profile,
    ...(profile.ssh ? { ssh: { ...profile.ssh } } : {}),
  };
}

function normalizeLocalServerConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const preferredPort = Number(src.preferredPort);
  return {
    preferredPort:
      Number.isInteger(preferredPort) &&
      preferredPort >= 1024 &&
      preferredPort <= 65535
        ? preferredPort
        : DEFAULT_LOCAL_PORT,
    encryptionKeyEnc: String(src.encryptionKeyEnc || ""),
    encryptionKeyPlain: String(src.encryptionKeyPlain || ""),
  };
}

function normalizeStoredProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const kind = VALID_PROFILE_KINDS.has(raw.kind) ? raw.kind : null;
  const id = String(raw.id || "").trim();
  if (!kind || !id) return null;
  const base = {
    id,
    kind,
    name:
      String(raw.name || "").trim() ||
      (kind === "local"
        ? "本机运行"
        : kind === "cloud-ssh"
          ? String(raw.ssh?.host || "云端 VPS")
          : deriveProfileName(raw.serverUrl)),
    serverUrl: String(raw.serverUrl || "").trim(),
    username: String(raw.username || "").trim(),
    remember: raw.remember !== false,
    ...(raw.legacyPartition === true ? { legacyPartition: true } : {}),
    ...(Number.isInteger(Number(raw.preferredLocalPort)) &&
    Number(raw.preferredLocalPort) >= 1024 &&
    Number(raw.preferredLocalPort) <= 65535
      ? { preferredLocalPort: Number(raw.preferredLocalPort) }
      : {}),
    deviceId: String(raw.deviceId || ""),
    deviceName: String(raw.deviceName || ""),
    tokenEnc: String(raw.tokenEnc || ""),
    tokenPlain: String(raw.tokenPlain || ""),
    lastUsedAt: String(raw.lastUsedAt || ""),
  };
  if (kind === "cloud-ssh" || raw.ssh) {
    base.ssh = normalizeSshConfig(raw.ssh);
  }
  return base;
}

function createConfig({
  dir,
  safeStorage,
  asyncSave = false,
  initialConfig = null,
}) {
  const file = path.join(dir, "config.json");
  const auditFile = path.join(dir, "audit.jsonl");
  const localKeyFile = path.join(dir, "local-server", "key-encryption.key");
  let data = {
    ...DEFAULTS,
    localServer: { ...DEFAULTS.localServer },
    profiles: [],
  };
  if (
    initialConfig &&
    typeof initialConfig === "object" &&
    !Array.isArray(initialConfig)
  ) {
    data = { ...data, ...initialConfig };
  } else {
    try {
      data = { ...data, ...JSON.parse(readConfigFileStrictSync(file)) };
    } catch {}
  }

  data.localServer = normalizeLocalServerConfig(data.localServer);
  data.profiles = Array.isArray(data.profiles)
    ? data.profiles.map(normalizeStoredProfile).filter(Boolean)
    : [];
  data.activeProfileId =
    typeof data.activeProfileId === "string" ? data.activeProfileId.trim() : "";

  // 旧版单服务器 config.json 自动迁移为 legacyPartition cloud-https 环境，保留全部令牌与会话分区。
  if (
    data.profiles.length === 0 &&
    typeof data.serverUrl === "string" &&
    data.serverUrl.trim()
  ) {
    const legacyProfile = normalizeStoredProfile({
      id: "vps:default",
      kind: "cloud-https",
      name: deriveProfileName(data.serverUrl),
      serverUrl: data.serverUrl.trim(),
      username: data.username || "",
      remember: data.remember !== false,
      legacyPartition: true,
      deviceId: data.deviceId || "",
      deviceName: data.deviceName || "",
      tokenEnc: data.tokenEnc || "",
      tokenPlain: data.tokenPlain || "",
      lastUsedAt: new Date().toISOString(),
    });
    if (legacyProfile) {
      data.profiles = [legacyProfile];
      if (!data.activeProfileId) {
        data.activeProfileId = legacyProfile.id;
      }
    }
  }
  if (
    data.activeProfileId &&
    !data.profiles.some((p) => p.id === data.activeProfileId)
  ) {
    data.activeProfileId = "";
  }

  /** 内存解密缓存：仅随当前加密密文命中，不落盘，令牌变更或清空时即时失效。 */
  let hasCachedToken = false;
  let cachedTokenEnc = "";
  let cachedTokenValue = null;
  const secretDecryptCache = new Map();

  /** 配置变更监听器（供主进程按变更刷新预编译出网策略等派生缓存）。 */
  const changeListeners = new Set();

  /** 串行异步配置保存状态（仅 asyncSave 模式下激活，减少主进程事件循环同步阻塞）。 */
  let configDirReady = false;
  let pendingConfigText = null;
  let configFlushPromise = null;

  /** 审计日志异步串行写盘队列 + 读合并状态 + 磁盘行缓存。 */
  let auditDirReady = false;
  let auditFileHardened = false;
  let auditBytes = null;
  let auditSyncEpoch = 0;
  let pendingAudit = [];
  let inflightAudit = [];
  let inflightBaseBytes = 0;
  let inflightTotalBytes = 0;
  let auditFlushPromise = null;
  let cachedDiskAuditLines = null;
  let cachedDiskAuditSize = -1;
  let cachedDiskAuditMtimeMs = -1;

  // 初始化阶段异步收敛配置目录、配置文件与既有审计日志权限（不阻塞同步启动热路径）
  void (async () => {
    await hardenFilePermissions(dir, 0o700).catch(() => {});
    await hardenFilePermissions(file, 0o600).catch(() => {});
    await hardenFilePermissions(auditFile, 0o600).catch(() => {});
  })();

  function invalidateTokenCache() {
    hasCachedToken = false;
    cachedTokenEnc = "";
    cachedTokenValue = null;
  }

  function notifyChange() {
    for (const listener of changeListeners) {
      try {
        listener(data);
      } catch {}
    }
  }

  function saveSync(serialized = JSON.stringify(data, null, 2)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    hardenFilePermissionsSync(dir, 0o700);
    configDirReady = true;
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let fd;
    let renamed = false;
    try {
      fd = fs.openSync(tmp, "wx", 0o600);
      fs.writeFileSync(fd, serialized);
      if (process.platform !== "win32") {
        fs.fchmodSync(fd, 0o600);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      renameWithRetrySync(tmp, file);
      renamed = true;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (!renamed) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
    }
  }

  function drainSaveQueue() {
    if (configFlushPromise) return configFlushPromise;
    configFlushPromise = (async () => {
      try {
        // 合并同一同步 tick 内的连续写入，并允许紧随其后的 flushSync() 在异步写盘发起前同步接管清空队列。
        await Promise.resolve();
        while (pendingConfigText !== null) {
          if (!configDirReady) {
            await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
            await hardenFilePermissions(dir, 0o700);
            configDirReady = true;
          }
          if (pendingConfigText === null) break;
          const text = pendingConfigText;
          pendingConfigText = null;
          await writeFileAtomicSafe(file, text, {
            mode: 0o600,
            fsync: false,
          });
          await hardenFilePermissions(file, 0o600).catch(() => {});
        }
      } catch {
        configDirReady = false;
      } finally {
        configFlushPromise = null;
        if (pendingConfigText !== null) {
          void drainSaveQueue();
        }
      }
    })();
    return configFlushPromise;
  }

  function save() {
    const serialized = JSON.stringify(data, null, 2);
    if (!asyncSave) {
      saveSync(serialized);
      return;
    }
    pendingConfigText = serialized;
    void drainSaveQueue();
  }

  function flushSave() {
    return (
      configFlushPromise ||
      (pendingConfigText !== null ? drainSaveQueue() : Promise.resolve())
    );
  }

  function flushSaveSync() {
    if (pendingConfigText === null && !configFlushPromise) return;
    const text =
      pendingConfigText !== null
        ? pendingConfigText
        : JSON.stringify(data, null, 2);
    pendingConfigText = null;
    try {
      saveSync(text);
    } catch {}
  }

  /** 可确认、不吞错的持久化落盘（供安全敏感的旧密钥清理等迁移步骤等待确认）。 */
  async function saveConfirmed() {
    const serialized = JSON.stringify(data, null, 2);
    if (!asyncSave) {
      saveSync(serialized);
      return;
    }
    pendingConfigText = null;
    if (configFlushPromise) {
      await configFlushPromise;
    }
    if (!configDirReady) {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      await hardenFilePermissions(dir, 0o700);
      configDirReady = true;
    }
    await writeFileAtomicSafe(file, serialized, {
      mode: 0o600,
      fsync: true,
    });
    await hardenFilePermissions(file, 0o600).catch(() => {});
  }

  const encryptionBackend = () => {
    try {
      if (!safeStorage) return "none";
      const selected =
        typeof safeStorage.getSelectedStorageBackend === "function"
          ? safeStorage.getSelectedStorageBackend()
          : "";
      if (selected === "basic_text") return "basic_text";
      if (!safeStorage.isEncryptionAvailable?.()) {
        return typeof selected === "string" && selected ? selected : "none";
      }
      if (typeof selected === "string" && selected) return selected;
      if (process.platform === "win32") return "dpapi";
      if (process.platform === "darwin") return "keychain";
      return "keyring";
    } catch {
      return "none";
    }
  };

  const encryptionAvailable = () => {
    try {
      if (!safeStorage?.isEncryptionAvailable()) return false;
      if (
        typeof safeStorage.getSelectedStorageBackend === "function" &&
        safeStorage.getSelectedStorageBackend() === "basic_text"
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  /** 允许解密既有密文（含历史 Linux basic_text 密文），而新写入令牌仍受 encryptionAvailable() 严格把关。 */
  const canDecryptStorage = () => {
    try {
      return !!safeStorage && !!safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  };

  function drainAuditQueue() {
    if (auditFlushPromise) return auditFlushPromise;
    auditFlushPromise = (async () => {
      try {
        // 合并同一同步 tick 内的连续 appendAudit，同时允许紧随其后的 flushAuditSync()
        // 在 libuv 异步写盘发起前同步接管清空队列，根除重复写盘与清理期目录竞态。
        await Promise.resolve();
        while (pendingAudit.length > 0) {
          const iterEpoch = auditSyncEpoch;
          if (!auditDirReady) {
            await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
            await hardenFilePermissions(dir, 0o700);
            auditDirReady = true;
          }
          if (auditBytes === null) {
            const st = await fsp.lstat(auditFile).catch(() => null);
            if (st?.isSymbolicLink()) {
              throw new Error("拒绝向符号链接写入审计日志");
            }
            auditBytes = st ? st.size : 0;
          }
          if (auditSyncEpoch !== iterEpoch) {
            auditBytes = null;
            cachedDiskAuditLines = null;
            cachedDiskAuditSize = -1;
            cachedDiskAuditMtimeMs = -1;
            continue;
          }
          if (pendingAudit.length === 0) break;
          const batch = pendingAudit;
          pendingAudit = [];
          const chunk = `${batch.map((item) => item.line).join("\n")}\n`;
          const chunkBytes = Buffer.byteLength(chunk, "utf8");
          inflightAudit = batch;
          inflightBaseBytes = auditBytes;
          inflightTotalBytes = chunkBytes;
          const writeEpoch = auditSyncEpoch;
          await fsp.appendFile(auditFile, chunk, {
            encoding: "utf8",
            mode: 0o600,
          });
          if (!auditFileHardened) {
            await hardenFilePermissions(auditFile, 0o600);
            auditFileHardened = true;
          }
          if (auditSyncEpoch !== writeEpoch) {
            auditBytes = null;
            cachedDiskAuditLines = null;
            cachedDiskAuditSize = -1;
            cachedDiskAuditMtimeMs = -1;
            inflightAudit = [];
            inflightTotalBytes = 0;
            continue;
          }
          auditBytes += chunkBytes;
          if (cachedDiskAuditLines !== null) {
            for (const item of batch) cachedDiskAuditLines.push(item.line);
            cachedDiskAuditSize = auditBytes;
            const postSt = await fsp.stat(auditFile).catch(() => null);
            if (auditSyncEpoch !== writeEpoch) {
              auditBytes = null;
              cachedDiskAuditLines = null;
              cachedDiskAuditSize = -1;
              cachedDiskAuditMtimeMs = -1;
            } else if (postSt) {
              cachedDiskAuditMtimeMs = postSt.mtimeMs;
            }
          }
          inflightAudit = [];
          inflightTotalBytes = 0;

          if (auditBytes !== null && auditBytes > AUDIT_MAX_BYTES) {
            const readRes = await readFileNoFollow(auditFile);
            const lines = readRes.buffer
              .toString("utf8")
              .trim()
              .split("\n")
              .filter(Boolean);
            const kept = lines.slice(-AUDIT_KEEP_LINES);
            const rotated = `${kept.join("\n")}\n`;
            await writeFileAtomicSafe(auditFile, rotated, {
              mode: 0o600,
              fsync: false,
              expectedStat: readRes.stat,
            });
            await hardenFilePermissions(auditFile, 0o600);
            if (auditSyncEpoch !== writeEpoch) {
              auditBytes = null;
              cachedDiskAuditLines = null;
              cachedDiskAuditSize = -1;
              cachedDiskAuditMtimeMs = -1;
            } else {
              auditBytes = Buffer.byteLength(rotated, "utf8");
              cachedDiskAuditLines = kept;
              cachedDiskAuditSize = auditBytes;
              const postRotSt = await fsp.stat(auditFile).catch(() => null);
              if (auditSyncEpoch !== writeEpoch) {
                auditBytes = null;
                cachedDiskAuditLines = null;
                cachedDiskAuditSize = -1;
                cachedDiskAuditMtimeMs = -1;
              } else {
                cachedDiskAuditMtimeMs = postRotSt ? postRotSt.mtimeMs : -1;
              }
            }
          }
        }
      } catch {
        inflightAudit = [];
        inflightTotalBytes = 0;
        auditBytes = null;
        auditDirReady = false;
        auditFileHardened = false;
      } finally {
        auditFlushPromise = null;
        if (pendingAudit.length > 0) {
          void drainAuditQueue();
        }
      }
    })();
    return auditFlushPromise;
  }

  function flushAuditSync() {
    if (pendingAudit.length === 0 && inflightAudit.length === 0) return;
    auditSyncEpoch += 1;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      hardenFilePermissionsSync(dir, 0o700);
      auditDirReady = true;
      let auditLstat = null;
      try {
        auditLstat = fs.lstatSync(auditFile);
      } catch {}
      if (auditLstat?.isSymbolicLink()) return;
      const diskSize = auditLstat ? auditLstat.size : 0;
      const toWrite = [];
      if (
        inflightAudit.length > 0 &&
        diskSize < inflightBaseBytes + inflightTotalBytes
      ) {
        toWrite.push(...inflightAudit);
        inflightAudit = [];
        inflightTotalBytes = 0;
      }
      if (pendingAudit.length > 0) {
        toWrite.push(...pendingAudit);
        pendingAudit = [];
      }
      if (toWrite.length > 0) {
        const chunk = `${toWrite.map((item) => item.line).join("\n")}\n`;
        fs.appendFileSync(auditFile, chunk, { encoding: "utf8", mode: 0o600 });
        hardenFilePermissionsSync(auditFile, 0o600);
        auditFileHardened = true;
        auditBytes = diskSize + Buffer.byteLength(chunk, "utf8");
        cachedDiskAuditLines = null;
        cachedDiskAuditSize = -1;
        cachedDiskAuditMtimeMs = -1;
      }
    } catch {}
  }

  function encryptSecret(secret) {
    if (!secret) return { enc: "", plain: "" };
    const text = String(secret);
    if (encryptionAvailable()) {
      const enc = safeStorage.encryptString(text).toString("base64");
      secretDecryptCache.set(enc, text);
      return { enc, plain: "" };
    }
    return { enc: "", plain: text };
  }

  function decryptSecret(enc, plain) {
    if (enc && canDecryptStorage()) {
      if (secretDecryptCache.has(enc)) {
        return secretDecryptCache.get(enc);
      }
      try {
        const decrypted = safeStorage.decryptString(Buffer.from(enc, "base64"));
        secretDecryptCache.set(enc, decrypted);
        return decrypted;
      } catch {
        return plain || null;
      }
    }
    return plain || null;
  }

  function findProfileRaw(id) {
    if (typeof id !== "string" || !id) return null;
    return data.profiles.find((p) => p.id === id) || null;
  }

  function syncTopLevelFromProfile(profile) {
    if (!profile) {
      data.serverUrl = "";
      data.deviceId = "";
      data.deviceName = "";
      data.tokenEnc = "";
      data.tokenPlain = "";
      invalidateTokenCache();
      return;
    }
    data.serverUrl =
      profile.kind === "cloud-https" ? profile.serverUrl || "" : "";
    if (profile.kind === "cloud-https") {
      data.username = profile.username || "";
      data.remember = profile.remember !== false;
    }
    data.deviceId = profile.deviceId || "";
    data.deviceName = profile.deviceName || "";
    data.tokenEnc = profile.tokenEnc || "";
    data.tokenPlain = profile.tokenPlain || "";
    invalidateTokenCache();
  }

  function syncActiveProfileFromPatch(patch) {
    const active = findProfileRaw(data.activeProfileId);
    if (!active || !patch || typeof patch !== "object") return;
    if ("deviceId" in patch) active.deviceId = String(patch.deviceId || "");
    if ("deviceName" in patch)
      active.deviceName = String(patch.deviceName || "");
    if ("tokenEnc" in patch) active.tokenEnc = String(patch.tokenEnc || "");
    if ("tokenPlain" in patch)
      active.tokenPlain = String(patch.tokenPlain || "");
    if (active.kind === "cloud-https") {
      if ("serverUrl" in patch) {
        active.serverUrl = String(patch.serverUrl || "");
        if (!active.name && active.serverUrl) {
          active.name = deriveProfileName(active.serverUrl);
        }
      }
      if ("username" in patch) active.username = String(patch.username || "");
      if ("remember" in patch) active.remember = patch.remember !== false;
    }
  }

  function allocateTunnelPort() {
    const used = new Set([
      data.localServer?.preferredPort || DEFAULT_LOCAL_PORT,
    ]);
    for (const p of data.profiles) {
      if (Number.isInteger(p.preferredLocalPort)) {
        used.add(p.preferredLocalPort);
      }
    }
    for (
      let port = DEFAULT_TUNNEL_PORT_START;
      port <= DEFAULT_TUNNEL_PORT_END;
      port += 1
    ) {
      if (!used.has(port)) return port;
    }
    return DEFAULT_TUNNEL_PORT_START + data.profiles.length;
  }

  function setToken(token) {
    if (!token) {
      data.tokenEnc = "";
      data.tokenPlain = "";
      invalidateTokenCache();
    } else if (encryptionAvailable()) {
      const enc = safeStorage.encryptString(token).toString("base64");
      data.tokenEnc = enc;
      data.tokenPlain = "";
      cachedTokenEnc = enc;
      cachedTokenValue = String(token);
      hasCachedToken = true;
      secretDecryptCache.set(enc, String(token));
    } else {
      data.tokenEnc = "";
      data.tokenPlain = token;
      invalidateTokenCache();
    }
    const active = findProfileRaw(data.activeProfileId);
    if (active) {
      active.tokenEnc = data.tokenEnc;
      active.tokenPlain = data.tokenPlain;
    }
    save();
    notifyChange();
  }

  function listProfiles() {
    return data.profiles.map(cloneProfile);
  }

  function getActiveProfile() {
    return cloneProfile(findProfileRaw(data.activeProfileId));
  }

  function upsertProfile(profileInput) {
    if (!profileInput || typeof profileInput !== "object") {
      throw new Error("无效的环境配置。");
    }
    const existingById =
      typeof profileInput.id === "string" && profileInput.id.trim()
        ? findProfileRaw(profileInput.id.trim())
        : null;
    const kind = profileInput.kind || existingById?.kind;
    if (!VALID_PROFILE_KINDS.has(kind)) {
      throw new Error(`不支持的运行环境类型：${String(kind || "")}`);
    }
    const id =
      kind === "local"
        ? "local"
        : String(profileInput.id || "").trim() ||
          `vps:${crypto.randomBytes(6).toString("hex")}`;
    const existing = findProfileRaw(id);
    const mergedRaw = {
      ...(existing || {}),
      ...profileInput,
      id,
      kind,
      tokenEnc:
        "tokenEnc" in profileInput
          ? String(profileInput.tokenEnc || "")
          : existing?.tokenEnc || "",
      tokenPlain:
        "tokenPlain" in profileInput
          ? String(profileInput.tokenPlain || "")
          : existing?.tokenPlain || "",
      deviceId:
        "deviceId" in profileInput
          ? String(profileInput.deviceId || "")
          : existing?.deviceId || "",
      deviceName:
        "deviceName" in profileInput
          ? String(profileInput.deviceName || "")
          : existing?.deviceName || "",
      legacyPartition:
        "legacyPartition" in profileInput
          ? profileInput.legacyPartition === true
          : existing?.legacyPartition === true,
      lastUsedAt:
        profileInput.lastUsedAt ||
        existing?.lastUsedAt ||
        new Date().toISOString(),
    };
    if (kind === "cloud-ssh") {
      mergedRaw.ssh = normalizeSshConfig(profileInput.ssh, existing?.ssh);
      if (!Number.isInteger(Number(mergedRaw.preferredLocalPort))) {
        mergedRaw.preferredLocalPort =
          existing?.preferredLocalPort || allocateTunnelPort();
      }
    } else if (profileInput.ssh || existing?.ssh) {
      mergedRaw.ssh = normalizeSshConfig(profileInput.ssh, existing?.ssh);
    }
    const normalized = normalizeStoredProfile(mergedRaw);
    if (!normalized) throw new Error("环境配置字段无效。");

    const idx = data.profiles.findIndex((p) => p.id === id);
    if (idx >= 0) data.profiles[idx] = normalized;
    else data.profiles.push(normalized);

    if (data.activeProfileId === id) {
      syncTopLevelFromProfile(normalized);
    }
    save();
    notifyChange();
    return cloneProfile(normalized);
  }

  function deleteProfile(id) {
    if (typeof id !== "string" || !id || id === "local") return false;
    const idx = data.profiles.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    data.profiles.splice(idx, 1);
    if (data.activeProfileId === id) {
      data.activeProfileId = "";
      syncTopLevelFromProfile(null);
    }
    save();
    notifyChange();
    return true;
  }

  function setActiveProfile(id) {
    if (!id) {
      data.activeProfileId = "";
      syncTopLevelFromProfile(null);
      save();
      notifyChange();
      return null;
    }
    const profile = findProfileRaw(id);
    if (!profile) {
      throw new Error(`找不到运行环境：${id}`);
    }
    data.activeProfileId = profile.id;
    profile.lastUsedAt = new Date().toISOString();
    syncTopLevelFromProfile(profile);
    save();
    notifyChange();
    return cloneProfile(profile);
  }

  function getProfileToken(id) {
    const profile = findProfileRaw(id);
    if (!profile) return null;
    return decryptSecret(profile.tokenEnc, profile.tokenPlain);
  }

  function setProfileToken(id, token) {
    const profile = findProfileRaw(id);
    if (!profile) return false;
    const { enc, plain } = encryptSecret(token);
    profile.tokenEnc = enc;
    profile.tokenPlain = plain;
    if (data.activeProfileId === id) {
      data.tokenEnc = enc;
      data.tokenPlain = plain;
      if (enc) {
        cachedTokenEnc = enc;
        cachedTokenValue = String(token);
        hasCachedToken = true;
      } else {
        invalidateTokenCache();
      }
    }
    save();
    notifyChange();
    return true;
  }

  function getProfileSshSecret(id) {
    const profile = findProfileRaw(id);
    if (!profile?.ssh) return null;
    return decryptSecret(profile.ssh.secretEnc, profile.ssh.secretPlain);
  }

  function setProfileSshSecret(id, secret) {
    const profile = findProfileRaw(id);
    if (!profile) return false;
    if (!profile.ssh) profile.ssh = normalizeSshConfig({});
    const { enc, plain } = encryptSecret(secret);
    profile.ssh.secretEnc = enc;
    profile.ssh.secretPlain = plain;
    save();
    notifyChange();
    return true;
  }

  function isValidBase64Key32(raw) {
    if (typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed || !/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return false;
    const buf = Buffer.from(trimmed, "base64");
    return buf.length === 32 && buf.toString("base64") === trimmed;
  }

  function hardenWindowsFileAclSync(targetPath) {
    if (process.platform !== "win32") return;
    let principal = os.userInfo().username;
    try {
      const out = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      const match = /S-1-[0-9-]+/.exec(String(out || ""));
      if (match) principal = `*${match[0]}`;
    } catch {}
    execFileSync(
      "icacls.exe",
      [targetPath, "/inheritance:r", "/grant:r", `${principal}:(F)`],
      { encoding: "utf8", windowsHide: true, timeout: 10_000 },
    );
  }

  function assertSafeLocalKeyDirSync() {
    const resolvedRoot = path.resolve(dir);
    const keyDir = path.dirname(localKeyFile);
    const checkDir = (p) => {
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`本地密钥目录路径非法（拒绝符号链接或目录联接：${p}）。`);
        }
        return true;
      } catch (err) {
        if (err?.code === "ENOENT") return false;
        throw err;
      }
    };
    if (!checkDir(resolvedRoot)) {
      fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
      checkDir(resolvedRoot);
    }
    if (!checkDir(keyDir)) {
      fs.mkdirSync(keyDir, { mode: 0o700 });
      checkDir(keyDir);
    }
    hardenFilePermissionsSync(keyDir, 0o700);
  }

  function readLocalKeyFileSync() {
    assertSafeLocalKeyDirSync();
    let before;
    try {
      before = fs.lstatSync(localKeyFile, { bigint: true });
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    if (before.isSymbolicLink() || !before.isFile()) {
      throw new Error(
        `本地加密密钥文件非法（拒绝符号链接或非普通文件：${localKeyFile}）。`,
      );
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(localKeyFile, flags);
    let raw;
    try {
      const info = fs.fstatSync(fd, { bigint: true });
      if (
        !info.isFile() ||
        (before.ino !== 0n &&
          info.ino !== 0n &&
          (before.dev !== info.dev || before.ino !== info.ino))
      ) {
        throw new Error(
          `本地加密密钥文件在打开期间发生替换，已拒绝读取（${localKeyFile}）。`,
        );
      }
      if (process.platform !== "win32") {
        fs.fchmodSync(fd, 0o600);
      }
      raw = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform === "win32") {
      hardenWindowsFileAclSync(localKeyFile);
    }
    const trimmed = String(raw || "").trim();
    if (!isValidBase64Key32(trimmed)) {
      throw new Error(
        `本地加密密钥文件已损坏或格式无效（${localKeyFile}），请检查或重置后再启动。`,
      );
    }
    return trimmed;
  }

  function writeLocalKeyFileSync(keyValue) {
    assertSafeLocalKeyDirSync();
    const keyDir = path.dirname(localKeyFile);
    const tmp = path.join(
      keyDir,
      `.key-encryption.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
    );
    let tmpExists = false;
    try {
      const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(tmp, flags, 0o600);
      tmpExists = true;
      try {
        fs.writeFileSync(fd, `${keyValue}\n`, "utf8");
        fs.fsyncSync(fd);
        if (process.platform !== "win32") {
          fs.fchmodSync(fd, 0o600);
        }
      } finally {
        fs.closeSync(fd);
      }
      if (process.platform === "win32") {
        hardenWindowsFileAclSync(tmp);
      }
      try {
        fs.linkSync(tmp, localKeyFile);
      } catch (err) {
        if (err?.code === "EEXIST") {
          const existing = readLocalKeyFileSync();
          if (existing) return existing;
        }
        if (err?.code === "EXDEV" || err?.code === "ENOTSUP") {
          renameWithRetrySync(tmp, localKeyFile);
          tmpExists = false;
        } else {
          throw err;
        }
      }
    } finally {
      if (tmpExists) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
    }
    return readLocalKeyFileSync() || keyValue;
  }

  /**
   * 检查旧版 config.json 中的本地主密钥状态，严格区分三态：
   * - `none`：从未初始化旧密钥；
   * - `ok`：成功读取到合法 32 字节 base64 主密钥；
   * - `unreadable`：存在旧密文/旧字段但当前无法解密（如 safeStorage 临时不可用或损坏），严禁替换或清空！
   */
  function inspectLegacyLocalMasterKey() {
    data.localServer = normalizeLocalServerConfig(data.localServer);
    const enc = String(data.localServer.encryptionKeyEnc || "").trim();
    const plain = String(data.localServer.encryptionKeyPlain || "").trim();
    if (!enc && !plain) {
      return { status: "none", key: null };
    }
    if (enc) {
      if (!canDecryptStorage()) {
        return {
          status: "unreadable",
          key: null,
          error:
            "系统安全存储当前不可用，无法解密历史本地加密主密钥；已中止启动以防已有本地加密数据丢失，请解锁系统密钥链后重试。",
        };
      }
      try {
        const decrypted = safeStorage.decryptString(Buffer.from(enc, "base64"));
        if (isValidBase64Key32(decrypted)) {
          return { status: "ok", key: decrypted.trim(), source: "enc" };
        }
        return {
          status: "unreadable",
          key: null,
          error:
            "历史本地加密主密钥密文解密结果格式无效；已中止启动以防已有本地加密数据丢失。",
        };
      } catch {
        return {
          status: "unreadable",
          key: null,
          error:
            "无法通过系统安全存储解密历史本地加密主密钥；已中止启动以防已有本地加密数据丢失。",
        };
      }
    }
    if (isValidBase64Key32(plain)) {
      return { status: "ok", key: plain, source: "plain" };
    }
    return {
      status: "unreadable",
      key: null,
      error:
        "历史 config.json 中的本地加密主密钥格式损坏；已中止启动以防已有本地加密数据丢失。",
    };
  }

  /** 只读提取旧版 config.json 中保存的 32 字节主密钥；若旧密文暂不可解则 fail-closed 抛错。 */
  function readLegacyLocalMasterKey() {
    const inspected = inspectLegacyLocalMasterKey();
    if (inspected.status === "unreadable") {
      throw new Error(inspected.error);
    }
    return inspected.status === "ok" ? inspected.key : null;
  }

  function validateLegacyClearPrecondition(expectedKey) {
    const inspected = inspectLegacyLocalMasterKey();
    if (inspected.status === "none") return false;
    if (inspected.status === "unreadable") {
      throw new Error(
        inspected.error ||
          "历史主密钥当前不可解密，拒绝清理旧 config.json 字段。",
      );
    }
    if (
      typeof expectedKey === "string" &&
      expectedKey.trim() &&
      inspected.key !== expectedKey.trim()
    ) {
      throw new Error(
        "独立密钥文件与历史 config.json 主密钥不一致，拒绝清理旧字段。",
      );
    }
    return true;
  }

  /** 同步清理旧版 config.json 中遗留的主密钥字段（仅当可解密且与独立密钥文件一致时放行）。 */
  function clearLegacyLocalMasterKey({ expectedKey } = {}) {
    if (!validateLegacyClearPrecondition(expectedKey)) {
      return false;
    }
    data.localServer.encryptionKeyEnc = "";
    data.localServer.encryptionKeyPlain = "";
    save();
    notifyChange();
    return true;
  }

  /** 异步可确认清理旧版 config.json 主密钥字段（等待原子落盘与 fsync 确认，写盘失败抛错可重试）。 */
  async function clearLegacyLocalMasterKeyAsync({ expectedKey } = {}) {
    if (!validateLegacyClearPrecondition(expectedKey)) {
      return false;
    }
    const prevEnc = data.localServer.encryptionKeyEnc;
    const prevPlain = data.localServer.encryptionKeyPlain;
    data.localServer.encryptionKeyEnc = "";
    data.localServer.encryptionKeyPlain = "";
    try {
      await saveConfirmed();
    } catch (err) {
      data.localServer.encryptionKeyEnc = prevEnc;
      data.localServer.encryptionKeyPlain = prevPlain;
      throw err;
    }
    notifyChange();
    return true;
  }

  function getOrCreateLocalMasterKey() {
    data.localServer = normalizeLocalServerConfig(data.localServer);
    const fromKeyFile = readLocalKeyFileSync();
    let resolved = fromKeyFile;
    if (!resolved) {
      const legacy = inspectLegacyLocalMasterKey();
      if (legacy.status === "unreadable") {
        throw new Error(legacy.error);
      }
      resolved =
        legacy.status === "ok"
          ? legacy.key
          : crypto.randomBytes(32).toString("base64");
    }
    const persisted = fromKeyFile || writeLocalKeyFileSync(resolved);

    // 杜绝在 config.json 中落入 encryptionKeyPlain；仅在系统安全存储可用时按需同步密文镜像。
    if (encryptionAvailable()) {
      const currentDecrypted = decryptSecret(
        data.localServer.encryptionKeyEnc,
        "",
      );
      if (
        currentDecrypted !== persisted ||
        data.localServer.encryptionKeyPlain !== ""
      ) {
        const { enc } = encryptSecret(persisted);
        data.localServer.encryptionKeyEnc = enc;
        data.localServer.encryptionKeyPlain = "";
        save();
        notifyChange();
      }
    } else if (data.localServer.encryptionKeyPlain !== "") {
      data.localServer.encryptionKeyPlain = "";
      save();
      notifyChange();
    }
    return persisted;
  }

  async function securityAudit(opts = {}) {
    await flushSave();
    const targetPlatform = opts?.platform || process.platform;
    const isWin = targetPlatform === "win32";
    const targets = [
      { name: "config.json", filePath: file },
      { name: "audit.jsonl", filePath: auditFile },
    ];
    const files = await Promise.all(
      targets.map(async ({ name, filePath }) => {
        try {
          const st = await fsp.lstat(filePath);
          const isSymlink = st.isSymbolicLink();
          const isRegular = st.isFile();
          const mode = Number(st.mode) & 0o777;
          const secure = isWin
            ? !isSymlink && isRegular
            : !isSymlink && isRegular && mode === 0o600;
          return {
            name,
            exists: true,
            mode,
            secure,
            isSymlink,
          };
        } catch (err) {
          if (err?.code === "ENOENT") {
            return {
              name,
              exists: false,
              mode: null,
              secure: true,
              isSymlink: false,
            };
          }
          return {
            name,
            exists: false,
            mode: null,
            secure: false,
            isSymlink: false,
          };
        }
      }),
    );
    return {
      platform: targetPlatform,
      tokenProtected: !!data.tokenEnc,
      encryptionBackend: encryptionBackend(),
      files,
    };
  }

  async function hardenPermissions(opts = {}) {
    const targetPlatform = opts?.platform || process.platform;
    await hardenFilePermissions(dir, 0o700, { platform: targetPlatform });
    await hardenFilePermissions(file, 0o600, { platform: targetPlatform });
    await hardenFilePermissions(auditFile, 0o600, { platform: targetPlatform });
    if (fs.existsSync(localKeyFile)) {
      await hardenFilePermissions(localKeyFile, 0o600, {
        platform: targetPlatform,
      });
    }
    return securityAudit({ platform: targetPlatform });
  }

  return {
    get: () => ({
      ...data,
      localServer: { ...data.localServer },
      profiles: data.profiles.map(cloneProfile),
    }),
    /** 内部只读访问当前配置对象（避免热路径整对象浅拷贝；调用方严禁修改返回对象）。 */
    peek: () => data,
    onChange(listener) {
      if (typeof listener !== "function") return () => {};
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    set(patch) {
      if (patch && ("tokenEnc" in patch || "tokenPlain" in patch)) {
        invalidateTokenCache();
      }
      data = { ...data, ...patch };
      if (patch && "localServer" in patch) {
        data.localServer = normalizeLocalServerConfig(data.localServer);
      }
      if (patch && "profiles" in patch && Array.isArray(patch.profiles)) {
        data.profiles = patch.profiles
          .map(normalizeStoredProfile)
          .filter(Boolean);
      }
      syncActiveProfileFromPatch(patch);
      save();
      notifyChange();
      return {
        ...data,
        localServer: { ...data.localServer },
        profiles: data.profiles.map(cloneProfile),
      };
    },
    getToken() {
      if (data.tokenEnc && canDecryptStorage()) {
        if (hasCachedToken && cachedTokenEnc === data.tokenEnc) {
          return cachedTokenValue;
        }
        try {
          const decrypted = safeStorage.decryptString(
            Buffer.from(data.tokenEnc, "base64"),
          );
          cachedTokenEnc = data.tokenEnc;
          cachedTokenValue = decrypted;
          hasCachedToken = true;
          return decrypted;
        } catch {
          invalidateTokenCache();
          return data.tokenPlain || null;
        }
      }
      invalidateTokenCache();
      return data.tokenPlain || null;
    },
    setToken,
    clearToken() {
      setToken(null);
    },
    listProfiles,
    getActiveProfile,
    upsertProfile,
    deleteProfile,
    setActiveProfile,
    getProfileToken,
    setProfileToken,
    getProfileSshSecret,
    setProfileSshSecret,
    getOrCreateLocalMasterKey,
    inspectLegacyLocalMasterKey,
    readLegacyLocalMasterKey,
    clearLegacyLocalMasterKey,
    clearLegacyLocalMasterKeyAsync,
    allocateTunnelPort,
    tokenProtected: () => !!data.tokenEnc,
    encryptionAvailable,
    encryptionBackend,
    securityAudit,
    hardenPermissions,
    appendAudit(entry) {
      try {
        const line = JSON.stringify(entry);
        pendingAudit.push({ line });
        void drainAuditQueue();
      } catch {}
    },
    flush: flushSave,
    flushSync: flushSaveSync,
    flushAudit() {
      return (
        auditFlushPromise ||
        (pendingAudit.length > 0 ? drainAuditQueue() : Promise.resolve())
      );
    },
    flushAuditSync,
    readAudit(limit = 200) {
      try {
        let diskLines = [];
        let diskSize = 0;
        try {
          const st = fs.statSync(auditFile);
          diskSize = st.size;
          if (
            cachedDiskAuditLines !== null &&
            cachedDiskAuditSize === st.size &&
            cachedDiskAuditMtimeMs === st.mtimeMs
          ) {
            diskLines = cachedDiskAuditLines;
          } else if (diskSize > 0) {
            const buf = fs.readFileSync(auditFile);
            diskSize = buf.length;
            diskLines = buf.toString("utf8").trim().split("\n").filter(Boolean);
            cachedDiskAuditLines = diskLines;
            cachedDiskAuditSize = diskSize;
            cachedDiskAuditMtimeMs = st.mtimeMs;
          } else {
            cachedDiskAuditLines = [];
            cachedDiskAuditSize = 0;
            cachedDiskAuditMtimeMs = st.mtimeMs;
          }
        } catch {
          cachedDiskAuditLines = [];
          cachedDiskAuditSize = 0;
          cachedDiskAuditMtimeMs = -1;
        }

        const merged = diskLines.slice();
        if (
          inflightAudit.length > 0 &&
          diskSize < inflightBaseBytes + inflightTotalBytes
        ) {
          for (const item of inflightAudit) merged.push(item.line);
        }
        if (pendingAudit.length > 0) {
          for (const item of pendingAudit) merged.push(item.line);
        }
        if (merged.length === 0) return [];
        const take =
          Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
        return merged
          .slice(-take)
          .reverse()
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    async readAuditAsync(limit = 200) {
      try {
        let diskLines = [];
        let diskSize = 0;
        try {
          const st = await fsp.stat(auditFile);
          diskSize = st.size;
          if (
            cachedDiskAuditLines !== null &&
            cachedDiskAuditSize === st.size &&
            cachedDiskAuditMtimeMs === st.mtimeMs
          ) {
            diskLines = cachedDiskAuditLines;
          } else if (diskSize > 0) {
            const buf = await fsp.readFile(auditFile);
            diskSize = buf.length;
            diskLines = buf.toString("utf8").trim().split("\n").filter(Boolean);
            cachedDiskAuditLines = diskLines;
            cachedDiskAuditSize = diskSize;
            cachedDiskAuditMtimeMs = st.mtimeMs;
          } else {
            cachedDiskAuditLines = [];
            cachedDiskAuditSize = 0;
            cachedDiskAuditMtimeMs = st.mtimeMs;
          }
        } catch {
          cachedDiskAuditLines = [];
          cachedDiskAuditSize = 0;
          cachedDiskAuditMtimeMs = -1;
        }

        const merged = diskLines.slice();
        if (
          inflightAudit.length > 0 &&
          diskSize < inflightBaseBytes + inflightTotalBytes
        ) {
          for (const item of inflightAudit) merged.push(item.line);
        }
        if (pendingAudit.length > 0) {
          for (const item of pendingAudit) merged.push(item.line);
        }
        if (merged.length === 0) return [];
        const take =
          Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
        return merged
          .slice(-take)
          .reverse()
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

module.exports = {
  createConfig,
  DEFAULTS,
  DEFAULT_LOCAL_PORT,
  DEFAULT_TUNNEL_PORT_START,
  deriveProfileName,
};

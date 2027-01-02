"use strict";
/**
 * ChisaBot 本机内置服务端进程管理器（PGlite + Node HTTP，ELECTRON_RUN_AS_NODE=1）。
 *
 * 原则：
 *  1. 复用 Electron 自带的 Node 运行时（Electron 45 内置 Node 24.x；execPath + ELECTRON_RUN_AS_NODE=1），不额外分发 Node/Bun；
 *  2. 密钥（KEY_ENCRYPTION_KEY）与本机会话令牌（localSessionToken）一律只经 IPC `init` 消息下发，
 *     绝不放进 CLI argv 或落盘文件；
 *  3. 仅监听 127.0.0.1 回环地址，优先确定性端口 18431（18432..18460 顺延，最后交 OS 分配）；
 *  4. 有界崩溃自重启（最多 3 次，稳定运行 30s 清零计数）；优雅关闭先发 IPC `shutdown` 等待 PGlite 落盘；
 *  5. 宿主 NODE_OPTIONS / LD_PRELOAD / DYLD_INSERT_LIBRARIES 绝不透传给子进程：这些运行时注入
 *     在打包形态（ELECTRON_RUN_AS_NODE + Node 24）下可直接改变模块解析语义（如 `--permission`
 *     使 ESM/fs 解析立即抛 ERR_ACCESS_DENIED），而 dev 机器通常不设、只有真实用户环境才暴露。
 */
const { fork } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { parseProxyList } = require("../agent-runtime/proxy");
const { hardenWindowsFileAcl } = require("../safe-fs");

const SYSTEM_PROXY_PROBE_URL = "https://api.openai.com/";
const SYSTEM_PROXY_RESOLVE_TIMEOUT_MS = 2_000;
const EXPLICIT_PROXY_ENV_KEYS = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
]);

const DEFAULT_PREFERRED_PORT = 18431;
const DEFAULT_PORT_RANGE_END = 18460;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;
const DEFAULT_RESTART_DELAY_MS = 800;
const HEALTHY_RESET_MS = 30_000;
const MAX_STDERR_LINES = 40;
const MIN_NODE_VERSION = [24, 9, 0];

function parseNodeVersion(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(raw || "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isSupportedNodeVersion(raw) {
  const parsed = parseNodeVersion(raw);
  if (!parsed) return false;
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i] > MIN_NODE_VERSION[i]) return true;
    if (parsed[i] < MIN_NODE_VERSION[i]) return false;
  }
  return true;
}

function assertSupportedNodeVersion(raw = process.versions.node) {
  if (!isSupportedNodeVersion(raw)) {
    throw new Error(
      `本地服务需要 Node >= ${MIN_NODE_VERSION.join(".")}（当前运行时 ${raw || "未知"}），请升级 ChisaBot 桌面端。`,
    );
  }
}

function isValidBase64Key32(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return false;
  const buf = Buffer.from(trimmed, "base64");
  return buf.length === 32 && buf.toString("base64") === trimmed;
}

const BLOCKED_SECRET_ENV_NAMES = new Set([
  "KEY_ENCRYPTION_KEY",
  "CHISABOT_KEY_ENCRYPTION_KEY",
  "CHISABOT_DESKTOP_LOCAL_TOKEN",
]);

const STRIPPED_HOST_ENV_EXACT = new Set([
  ...BLOCKED_SECRET_ENV_NAMES,
  "DATABASE_URL",
  "DIRECT_URL",
  "SHADOW_DATABASE_URL",
  "BOT_PROVIDER",
  "BOT_MODEL",
  "MODEL_PROVIDER",
  "DEFAULT_MODEL",
  "DEFAULT_PROVIDER",
  "TRUSTED_ORIGINS",
  "PROFILES_DIR",
  "TENANT_PACKAGE_DIR",
  "APP_DIST_DIR",
  "PORT",
  "SERVER_PORT",
  "NODE_ENV",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "ELECTRON_RUN_AS_NODE",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "AUTH_SECRET",
  "SESSION_SECRET",
  "GATEWAY_SECRET",
  "BASE_URL",
  "API_KEY",
  "NO_PROXY",
]);

const STRIPPED_HOST_ENV_PREFIXES = [
  "OPENAI_",
  "ANTHROPIC_",
  "DEEPSEEK_",
  "GEMINI_",
  "GOOGLE_",
  "AZURE_OPENAI_",
  "OPENROUTER_",
  "XAI_",
  "GROQ_",
  "MISTRAL_",
  "COHERE_",
  "BEDROCK_",
  "VERTEX_",
  "OLLAMA_",
  "LLM_",
  "BOT_",
  "PG",
  "CHISABOT_",
  "MAGPIE_",
  "AGENT_COMPUTER_",
  "DSH_",
  "BETTER_AUTH_",
];

const LOOPBACK_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"];

function shouldStripHostEnvKey(envKey, overrideUpperKeys) {
  const upper = String(envKey || "").toUpperCase();
  if (!upper) return true;
  if (overrideUpperKeys?.has(upper)) return true;
  if (STRIPPED_HOST_ENV_EXACT.has(upper)) return true;
  for (const prefix of STRIPPED_HOST_ENV_PREFIXES) {
    if (upper.startsWith(prefix)) return true;
  }
  return false;
}

/** 合并宿主 NO_PROXY / no_proxy，并强制确保 127.0.0.1、localhost、::1 始终直连不走代理。 */
function mergeNoProxyLoopback(baseEnv = {}) {
  const entries = [];
  const seen = new Set();
  const pushToken = (raw) => {
    const token = String(raw || "").trim();
    if (!token) return;
    const key = token.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(token);
  };
  if (baseEnv && typeof baseEnv === "object") {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (String(k).toUpperCase() === "NO_PROXY" && typeof v === "string") {
        for (const part of v.split(",")) pushToken(part);
      }
    }
  }
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    pushToken(host);
  }
  return entries.join(",");
}

/** 判断宿主环境变量里是否已经显式设置了 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY。 */
function hasExplicitProxyEnv(baseEnv = {}) {
  if (!baseEnv || typeof baseEnv !== "object") return false;
  for (const [key, value] of Object.entries(baseEnv)) {
    if (
      EXPLICIT_PROXY_ENV_KEYS.has(String(key).toUpperCase()) &&
      typeof value === "string" &&
      value.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 把 Electron `session.resolveProxy()` 返回的 PAC 列表转换成子进程代理环境变量：
 * - 首位即为 DIRECT → `{}`（尊重 PAC 直连优先）；
 * - 在遇到 DIRECT 之前若存在 HTTP/HTTPS 代理 → 优先返回 `{ HTTP_PROXY, HTTPS_PROXY }`
 *   （Node `NODE_USE_ENV_PROXY=1` 仅识别 HTTP(S)_PROXY，忽略 ALL_PROXY）；
 * - 仅存在 SOCKS5 代理 → `{ ALL_PROXY: "socks5h://..." }`（域名交由代理解析）；
 * - 仅 DIRECT 或不可解析 → `{}`。
 */
function proxyEnvFromPacSpec(spec) {
  const list = parseProxyList(spec);
  let socksUrl = "";
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item) continue;
    if (item.type === "direct") {
      if (i === 0) return {};
      break;
    }
    const host =
      item.host.includes(":") && !item.host.startsWith("[")
        ? `[${item.host}]`
        : item.host;
    const hasAuth =
      (typeof item.username === "string" && item.username.length > 0) ||
      (typeof item.password === "string" && item.password.length > 0);
    const auth = hasAuth
      ? `${encodeURIComponent(item.username || "")}:${encodeURIComponent(item.password || "")}@`
      : "";
    if (item.type === "http" || item.type === "https") {
      const url = `${item.type}://${auth}${host}:${item.port}`;
      return { HTTP_PROXY: url, HTTPS_PROXY: url };
    }
    if (item.type === "socks5" && !socksUrl) {
      socksUrl = `socks5h://${auth}${host}:${item.port}`;
    }
  }
  return socksUrl ? { ALL_PROXY: socksUrl } : {};
}

/**
 * 构造本地内置服务端隔离环境变量：
 * 1. 按大小写不敏感剥离宿主的云端/模型/DB/网关/密钥变量，并消除 Windows 异大小写键冲突；
 * 2. 注入本地模式专用覆盖项；
 * 3. 合并 NO_PROXY / no_proxy 确保本地回环（127.0.0.1 / localhost / ::1）不被系统代理劫持；
 * 4. 绝不放行密钥/本地会话令牌环境变量（仅走 IPC init 下发）。
 */
function buildLocalServerChildEnv(baseEnv = process.env, overrides = {}) {
  const safeOverrides =
    overrides && typeof overrides === "object" ? overrides : {};
  const overrideUpperKeys = new Set(
    Object.keys(safeOverrides).map((k) => k.toUpperCase()),
  );
  const childEnv = {};
  if (baseEnv && typeof baseEnv === "object") {
    for (const [envKey, val] of Object.entries(baseEnv)) {
      if (val === undefined) continue;
      if (shouldStripHostEnvKey(envKey, overrideUpperKeys)) continue;
      childEnv[envKey] = val;
    }
  }
  for (const [key, val] of Object.entries(safeOverrides)) {
    if (val === undefined) continue;
    if (BLOCKED_SECRET_ENV_NAMES.has(key.toUpperCase())) continue;
    childEnv[key] = val;
  }
  const mergedNoProxy = mergeNoProxyLoopback(baseEnv);
  childEnv.NO_PROXY = mergedNoProxy;
  childEnv.no_proxy = mergedNoProxy;
  return childEnv;
}

function isInsideNormalized(childPath, rootPath) {
  const rc = path.resolve(childPath);
  const rr = path.resolve(rootPath);
  const fc = process.platform === "win32" ? rc.toLowerCase() : rc;
  const fr = process.platform === "win32" ? rr.toLowerCase() : rr;
  const sep = path.sep;
  return fc === fr || fc.startsWith(fr.endsWith(sep) ? fr : `${fr}${sep}`);
}

/**
 * 逐级校验并创建目录链（从 anchorRoot 到 targetDir），拒绝父目录或任意中间段的符号链接/Windows junction 重定向。
 */
async function ensureSafeDirectoryChain(targetDir, anchorRoot, fspImpl) {
  const resolvedTarget = path.resolve(targetDir);
  const resolvedAnchor = anchorRoot
    ? path.resolve(anchorRoot)
    : path.dirname(resolvedTarget);

  const checkDirLstat = async (dirPath) => {
    if (typeof fspImpl.lstat !== "function") return null;
    try {
      const st = await fspImpl.lstat(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(
          `本地密钥目录路径非法（拒绝符号链接或目录联接：${dirPath}）。`,
        );
      }
      return st;
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  };

  if (isInsideNormalized(resolvedTarget, resolvedAnchor)) {
    const anchorStat = await checkDirLstat(resolvedAnchor);
    if (!anchorStat) {
      await fspImpl.mkdir(resolvedAnchor, { recursive: true, mode: 0o700 });
      await checkDirLstat(resolvedAnchor);
    }
    const rel = path.relative(resolvedAnchor, resolvedTarget);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    let current = resolvedAnchor;
    for (const seg of segments) {
      current = path.join(current, seg);
      const st = await checkDirLstat(current);
      if (!st) {
        await fspImpl.mkdir(current, { mode: 0o700 });
        await checkDirLstat(current);
      }
    }
    if (typeof fspImpl.realpath === "function") {
      const [realAnchor, realTarget] = await Promise.all([
        fspImpl.realpath(resolvedAnchor),
        fspImpl.realpath(resolvedTarget),
      ]);
      if (!isInsideNormalized(realTarget, realAnchor)) {
        throw new Error(
          `本地密钥目录真实路径越界（疑似联接重定向：${resolvedTarget}）。`,
        );
      }
    }
  } else {
    const st = await checkDirLstat(resolvedTarget);
    if (!st) {
      await fspImpl.mkdir(resolvedTarget, { recursive: true, mode: 0o700 });
      await checkDirLstat(resolvedTarget);
    }
  }
}

/**
 * 确保持久化高熵本地加密密钥文件（32 字节随机 base64，POSIX 0o600 / Windows 当前用户专属 ACL）存在：
 * - 逐级 `lstat` 拒绝 `local-server` 父目录与末级路径的符号链接/junction 重定向，并在同一打开句柄上核对 `fstat` 身份与读取；
 * - 首次创建采用同目录临时文件 `O_EXCL|O_NOFOLLOW` + `fsync` + 权限收紧 + 排他原子发布（`link`），杜绝写中断留空文件；
 * - 无损迁移旧配置时严格区分“从未初始化 / 已解密 / 旧密文暂不可解”三态，旧密文暂不可解时 fail-closed 中止启动绝不覆盖或清空；
 * - 确认独立文件可读验证后再 `await onLegacyMigrated(verified)` 落盘清理旧字段并透传清理错误。
 */
async function ensureLocalKeyEncryptionKey(
  keyFilePath,
  fspImplOrOptions = fsp,
) {
  const isFspLike =
    fspImplOrOptions &&
    typeof fspImplOrOptions.readFile === "function" &&
    typeof fspImplOrOptions.writeFile === "function";
  const opts = isFspLike
    ? { fspImpl: fspImplOrOptions }
    : fspImplOrOptions || {};
  const fspImpl = opts.fspImpl || fsp;
  const anchorRoot = opts.anchorRoot || null;
  const legacyKeyProvider =
    typeof opts.legacyKeyProvider === "function"
      ? opts.legacyKeyProvider
      : null;
  const onLegacyMigrated =
    typeof opts.onLegacyMigrated === "function" ? opts.onLegacyMigrated : null;
  const hardenWinAcl =
    typeof opts.hardenWindowsAcl === "function"
      ? opts.hardenWindowsAcl
      : fspImpl === fsp
        ? hardenWindowsFileAcl
        : null;

  const dir = path.dirname(path.resolve(keyFilePath));
  await ensureSafeDirectoryChain(dir, anchorRoot, fspImpl);

  const readVerifiedExisting = async () => {
    let beforeStat = null;
    if (typeof fspImpl.lstat === "function") {
      beforeStat = await fspImpl.lstat(keyFilePath, { bigint: true });
      if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
        throw new Error(
          `本地加密密钥文件非法（拒绝符号链接或非普通文件：${keyFilePath}）。`,
        );
      }
    }
    let raw;
    if (typeof fspImpl.open === "function") {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      const fh = await fspImpl.open(keyFilePath, flags);
      try {
        const fhStat = await fh.stat({ bigint: true });
        if (!fhStat.isFile()) {
          throw new Error(
            `本地加密密钥文件非法（非普通文件：${keyFilePath}）。`,
          );
        }
        if (
          beforeStat &&
          beforeStat.ino !== 0n &&
          fhStat.ino !== 0n &&
          (beforeStat.dev !== fhStat.dev || beforeStat.ino !== fhStat.ino)
        ) {
          throw new Error(
            `本地加密密钥文件在打开期间发生替换，已拒绝读取（${keyFilePath}）。`,
          );
        }
        if (process.platform !== "win32" && typeof fh.chmod === "function") {
          await fh.chmod(0o600);
        }
        raw = await fh.readFile({ encoding: "utf8" });
      } finally {
        await fh.close();
      }
    } else {
      raw = await fspImpl.readFile(keyFilePath, "utf8");
      if (process.platform !== "win32" && typeof fspImpl.chmod === "function") {
        await fspImpl.chmod(keyFilePath, 0o600);
      }
    }
    if (process.platform === "win32" && hardenWinAcl) {
      hardenWinAcl(keyFilePath);
    }
    const trimmed = String(raw || "").trim();
    if (!isValidBase64Key32(trimmed)) {
      throw new Error(
        `本地加密密钥文件已损坏或格式无效（${keyFilePath}），请检查或重置后再启动。`,
      );
    }
    return trimmed;
  };

  try {
    const existing = await readVerifiedExisting();
    if (onLegacyMigrated) {
      await onLegacyMigrated(existing);
    }
    return existing;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  let candidate = "";
  if (legacyKeyProvider) {
    const legacy = await legacyKeyProvider();
    if (legacy && typeof legacy === "object") {
      if (legacy.status === "unreadable") {
        throw new Error(
          legacy.error ||
            "历史本地加密主密钥暂时无法解密，已中止启动以防已有加密数据丢失。",
        );
      }
      if (legacy.status === "ok" && isValidBase64Key32(legacy.key)) {
        candidate = String(legacy.key).trim();
      } else if (legacy.status === "ok") {
        throw new Error("历史本地加密主密钥格式无效，已中止迁移。");
      }
    } else if (isValidBase64Key32(legacy)) {
      candidate = String(legacy).trim();
    }
  }
  const finalKey = candidate || crypto.randomBytes(32).toString("base64");

  const tmpPath = path.join(
    dir,
    `.key-encryption.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let tmpCreated = false;
  try {
    if (typeof fspImpl.open === "function") {
      const writeFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW || 0);
      const fh = await fspImpl.open(tmpPath, writeFlags, 0o600);
      tmpCreated = true;
      try {
        await fh.writeFile(`${finalKey}\n`, "utf8");
        if (typeof fh.sync === "function") {
          await fh.sync();
        }
        if (process.platform !== "win32" && typeof fh.chmod === "function") {
          await fh.chmod(0o600);
        }
      } finally {
        await fh.close();
      }
    } else {
      await fspImpl.writeFile(tmpPath, `${finalKey}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      tmpCreated = true;
    }
    if (process.platform === "win32" && hardenWinAcl) {
      hardenWinAcl(tmpPath);
    }

    if (typeof fspImpl.link === "function") {
      try {
        await fspImpl.link(tmpPath, keyFilePath);
      } catch (linkErr) {
        if (linkErr?.code === "EEXIST") {
          const existing = await readVerifiedExisting();
          if (onLegacyMigrated) {
            await onLegacyMigrated(existing);
          }
          return existing;
        }
        if (
          linkErr?.code === "EXDEV" ||
          linkErr?.code === "ENOTSUP" ||
          linkErr?.code === "EPERM"
        ) {
          await fspImpl.rename(tmpPath, keyFilePath);
          tmpCreated = false;
        } else {
          throw linkErr;
        }
      }
    } else {
      await fspImpl.rename(tmpPath, keyFilePath);
      tmpCreated = false;
    }
  } finally {
    if (tmpCreated && typeof fspImpl.unlink === "function") {
      await fspImpl.unlink(tmpPath).catch(() => {});
    }
  }

  const verified = await readVerifiedExisting();
  if (onLegacyMigrated) {
    await onLegacyMigrated(verified);
  }
  return verified;
}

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

/** 解析内置服务端入口、迁移目录与默认租户包路径（打包态在 resources/app.asar/local-server，开发态用 build-stage 平铺 core 目录）。 */
function resolveLocalServerPaths({
  resourcesPath = "",
  devRoot = path.resolve(__dirname, "..", ".."),
  fsImpl = fs,
} = {}) {
  const candidates = [];
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    candidates.push(
      path.join(resourcesPath.trim(), "app.asar", "local-server"),
    );
  }
  const resolvedDevRoot = path.resolve(devRoot);
  candidates.push(
    path.join(resolvedDevRoot, "build-stage", "local-server", "core"),
    path.join(resolvedDevRoot, "build-stage", "local-server"),
  );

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

  const stagedDshRoot = path.join(baseDir, "runtime", "dsh");
  const stagedDshEntry = path.join(stagedDshRoot, "src", "start.mjs");
  const stagedDshDeps = path.join(stagedDshRoot, "node_modules");
  const repoDshEntry = path.join(
    repoRoot,
    "runtime",
    "dsh",
    "src",
    "start.mjs",
  );
  const dshEntryPath =
    fsImpl.existsSync(stagedDshEntry) && fsImpl.existsSync(stagedDshDeps)
      ? stagedDshEntry
      : fsImpl.existsSync(repoDshEntry)
        ? repoDshEntry
        : fsImpl.existsSync(stagedDshEntry)
          ? stagedDshEntry
          : "";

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
    dshEntryPath,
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
  legacyMasterKeyProvider,
  onLegacyMasterKeyMigrated,
  resolveSystemProxy,
  baseEnv = process.env,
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
  const dshRoot = path.join(dataDir, "dsh");
  const keyEncryptionKeyPath = path.join(dataDir, "key-encryption.key");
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
  let healthProbe = null;
  let stopPromise = null;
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

  async function waitForHealth(port, signal) {
    if (typeof fetchImpl !== "function") return true;
    // The current startup deadline also bounds the first HTTP request.
    while (!signal.aborted) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/health`, {
          method: "GET",
          cache: "no-store",
          signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        });
        await res?.body?.cancel().catch(() => {});
        if (res?.ok) return true;
      } catch {
        // The listener may still be warming up when the child reports ready.
      }
      if (signal.aborted) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    signal.throwIfAborted();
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

    await ensureSafeDirectoryChain(dataDir, path.resolve(userDataDir), fspImpl);
    await fspImpl.mkdir(pgdataDir, { recursive: true, mode: 0o700 });
    await fspImpl.mkdir(profilesDir, { recursive: true, mode: 0o700 });
    await fspImpl.mkdir(dshRoot, { recursive: true, mode: 0o700 });

    const port = await pickAvailablePort({
      preferredPort,
      rangeEnd: portRangeEnd,
      netImpl,
    });
    if (myGen !== generation || stopping) {
      throw new Error("本地服务启动已取消。");
    }

    let masterKey = "";
    try {
      masterKey =
        typeof getMasterKey === "function"
          ? String((await getMasterKey()) || "").trim()
          : await ensureLocalKeyEncryptionKey(keyEncryptionKeyPath, {
              fspImpl,
              anchorRoot: path.resolve(userDataDir),
              legacyKeyProvider: legacyMasterKeyProvider,
              onLegacyMigrated: onLegacyMasterKeyMigrated,
            });
    } catch (keyErr) {
      const msg = keyErr?.message ? keyErr.message : "本地加密主密钥不可用。";
      if (!stopping && myGen === generation) {
        setState("error", { error: msg });
      }
      throw keyErr instanceof Error ? keyErr : new Error(msg);
    }
    if (myGen !== generation || stopping) {
      throw new Error("本地服务启动已取消。");
    }
    if (!masterKey || masterKey.length < 32) {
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

    let systemProxyOverrides = {};
    if (
      typeof resolveSystemProxy === "function" &&
      !hasExplicitProxyEnv(baseEnv)
    ) {
      let proxyTimer = null;
      try {
        const spec = await Promise.race([
          Promise.resolve(resolveSystemProxy(SYSTEM_PROXY_PROBE_URL)),
          new Promise((resolveTimeout) => {
            proxyTimer = setTimeout(
              () => resolveTimeout("DIRECT"),
              SYSTEM_PROXY_RESOLVE_TIMEOUT_MS,
            );
            proxyTimer.unref?.();
          }),
        ]);
        systemProxyOverrides = proxyEnvFromPacSpec(spec);
      } catch {
        systemProxyOverrides = {};
      } finally {
        if (proxyTimer) clearTimeout(proxyTimer);
      }
    }
    if (myGen !== generation || stopping) {
      throw new Error("本地服务启动已取消。");
    }

    const childEnv = buildLocalServerChildEnv(baseEnv, {
      ...systemProxyOverrides,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      NODE_USE_ENV_PROXY: "1",
      PORT: String(port),
      CHISABOT_BIND_HOST: "127.0.0.1",
      CHISABOT_DESKTOP_LOCAL: "true",
      CHISABOT_SINGLE_USER: "true",
      CHISABOT_AGENT_KERNEL: "builtin",
      CHISABOT_DSH_ROOT: dshRoot,
      CHISABOT_DSH_NODE: execPath,
      ...(paths.dshEntryPath
        ? { CHISABOT_DSH_RUNTIME_ENTRY: paths.dshEntryPath }
        : {}),
      DATABASE_URL: formatPgliteUrl(pgdataDir),
      PROFILES_DIR: profilesDir,
      TENANT_PACKAGE_DIR: paths.tenantPackageDir,
      CHISABOT_MIGRATIONS_DIR: paths.migrationsDir,
      CHISABOT_OPS_METRICS_PATH: opsMetricsPath,
      ...(paths.appDistDir ? { APP_DIST_DIR: paths.appDistDir } : {}),
      TRUSTED_ORIGINS: `http://127.0.0.1:${port},http://localhost:${port}`,
    });

    assertSupportedNodeVersion(process.versions.node);
    const proc = forkImpl(paths.entryPath, [], {
      execPath,
      execArgv: [],
      cwd: dataDir,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: childEnv,
    });
    child = proc;

    return new Promise((resolve, reject) => {
      let settled = false;
      let readyTimer = null;
      let migrationFinished = false;
      let stdoutBuf = "";
      const probe = new AbortController();
      let checkingHealth = false;

      function finishProbe() {
        if (healthProbe === probe) healthProbe = null;
        probe.abort();
      }

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        finishProbe();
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
        // The child announces the same ready payload over IPC and stdout.
        if (settled || checkingHealth) return;
        if (myGen !== generation || stopping) {
          finishReject(new Error("本地服务启动已取消。"));
          try {
            proc.kill("SIGTERM");
          } catch {}
          return;
        }
        checkingHealth = true;
        healthProbe = probe;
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
          await waitForHealth(activePort, probe.signal);
        } catch (healthErr) {
          if (settled || stopping || myGen !== generation) return;
          finishReject(healthErr);
          try {
            proc.kill("SIGTERM");
          } catch {}
          return;
        }
        if (settled) return;
        if (myGen !== generation || stopping) {
          finishReject(new Error("本地服务启动已取消。"));
          try {
            proc.kill("SIGTERM");
          } catch {}
          return;
        }
        settled = true;
        finishProbe();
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
          if (settled || checkingHealth || myGen !== generation || stopping)
            return;
          const stage = msg.stage === "migrating" ? "migrating" : "starting";
          // PGlite can spend most of the startup budget on the first migration.
          // Only a completed migration earns a new deadline, at most once.
          if (
            !migrationFinished &&
            state === "migrating" &&
            msg.stage === "starting"
          ) {
            migrationFinished = true;
            armReadyTimer();
          }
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
        if (stopping || myGen !== generation || state !== "ready") return;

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
            const restartRun = launchOnce({ isRestart: true }).finally(() => {
              if (startPromise === restartRun) {
                startPromise = null;
              }
            });
            startPromise = restartRun;
            restartRun.catch(() => {});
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

      function onReadyTimeout() {
        const tail = stderrRing.slice(-3).join(" | ");
        finishReject(
          new Error(
            `本地服务启动超时（${Math.round(readyTimeoutMs / 1000)}s）${tail ? `：${tail}` : ""}`,
          ),
        );
        try {
          proc.kill("SIGKILL");
        } catch {}
      }

      function armReadyTimer() {
        if (readyTimer) clearTimeout(readyTimer);
        readyTimer = setTimeout(onReadyTimeout, readyTimeoutMs);
        readyTimer.unref?.();
      }
      armReadyTimer();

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
    if (stopPromise) {
      await stopPromise;
    }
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
    const startRun = launchOnce({ isRestart: false }).finally(() => {
      if (startPromise === startRun) {
        startPromise = null;
      }
    });
    startPromise = startRun;
    return startRun;
  }

  async function stop() {
    stopping = true;
    generation += 1;
    healthProbe?.abort();
    clearTimers();
    if (stopPromise) return stopPromise;
    const proc = child;
    child = null;
    const runStop = (async () => {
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
          const termDelay = Math.min(
            stopTimeoutMs,
            Math.max(20, Math.floor(stopTimeoutMs * 0.6)),
          );
          termTimer = setTimeout(() => {
            if (!done && proc.exitCode === null) {
              try {
                proc.kill("SIGTERM");
              } catch {}
            }
          }, termDelay);
          killTimer = setTimeout(() => {
            if (!done && proc.exitCode === null) {
              try {
                proc.kill("SIGKILL");
              } catch {}
            }
            finish();
          }, stopTimeoutMs);
        });
      }
      activePort = 0;
      activeVersion = "";
      localSessionToken = "";
      startPromise = null;
      setState("stopped");
    })().finally(() => {
      if (stopPromise === runStop) {
        stopPromise = null;
      }
    });
    stopPromise = runStop;
    return runStop;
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
  ensureLocalKeyEncryptionKey,
  mergeNoProxyLoopback,
  hasExplicitProxyEnv,
  proxyEnvFromPacSpec,
  buildLocalServerChildEnv,
  createLocalServerManager,
  MIN_NODE_VERSION,
  parseNodeVersion,
  isSupportedNodeVersion,
  assertSupportedNodeVersion,
};

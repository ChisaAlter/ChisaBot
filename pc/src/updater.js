"use strict";
/**
 * 在线更新（docs/online-update.md §PC）。
 *
 *  - 更新源：electron-updater 的 generic provider，指向一个公开的更新目录（build-config.js 的
 *    resolveFeed：本机覆盖 → 构建期 updateFeed → GitHub Releases 的 latest/download/），里面是
 *    latest.yml + 安装包 + .blockmap。latest.yml 里有安装包的 sha512，下载完 electron-updater 会校验，
 *    不一致就丢弃，不会安装。
 *  - 安装包没有代码签名：build.win.verifyUpdateCodeSignature = false（app-update.yml 里就没有
 *    publisherName）。electron-updater 6.8.9 的 NsisUpdater.verifySignature 读不到 publisherName 就直接返回
 *    null（= 通过），根本不会调 verifyUpdateCodeSignature；这里再把它设成「通过」只是两边一致，不是安全措施。
 *  - 更新验签（docs/pc-update-signing.md）：客户端内置 Ed25519 公钥表（update-keys.json，经 updateKeys 传入）。
 *    启用时 electron-updater 的「退出时安装」一直关着，update-downloaded 以后先验 latest.yml 的 chisabotSig
 *    和下载文件的 sha512（status "verifying"），通过才进入 "downloaded"（弹窗 / 可安装 / 退出时由
 *    installOnQuit 调 autoUpdater.install 安装）；不通过就删掉下载的安装包、status "error"、不安装。
 *    electron-updater 用缓存的安装包时（validateDownloadedPath）不会再校验任何东西，但同样派发
 *    update-downloaded，所以验签放在这里，两条路都经过。公钥表为空（自建版没配公钥）= 不验签，保持旧行为，
 *    state.signing = false，网页提示。
 *  - 什么时候检查：开着「自动更新」时，启动 30 秒后一次、之后每 30 分钟一次；下载在后台进行，下载好了
 *    调 onDownloaded（主进程弹本机窗口「新版本已下载，重启以安装」：立即重启 / 稍后）。选「稍后」时，
 *    下次退出 ChisaBot 时自动安装（autoInstallOnAppQuit）。
 *  - 「已下载待安装」不冻结检查：客户端常驻托盘几乎不退出，停在旧版待安装上会错过后续所有发版。
 *    复查时临时关掉自动下载——同版本不重复拉包，只有源上出现更新版本才顶掉待安装的。
 *  - 关掉「自动更新」只停掉定时检查；网页「本机」标签里的「检查更新」照样可以手动检查和下载。
 *  - 只有 NSIS 安装版能更新（安装目录里有卸载程序）。开发运行、免安装 zip 一律 supported = false。
 *  - 两种安装方式（docs/online-update.md §2.1）。每次更新下载的都是完整安装包，区别只在怎么运行它：
 *    · 普通更新：electron-updater 的 quitAndInstall → 安装包带 --updated /S 运行，保留快捷方式；
 *    · 重新安装：latest.yml 的 chisabotShell（外壳指纹：图标、安装脚本、Electron 版本…，见
 *      scripts/shell-fingerprint.js）和本机的不同，或者 fullInstall: true。安装包不带 --updated，以 /S --force-run
 *      运行：卸载旧版（保留数据）、全新安装、重建快捷方式、刷新图标缓存，装好后自动打开。弹窗文案换成
 *      「此更新需要重新安装，以更新图标/组件」。选「稍后」时退出程序那一刻同样走重新安装（installOnQuit）。
 */
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const updateSignature = require("./update-signature");

const FIRST_CHECK_MS = 30 * 1000;
const INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_PUSH_GAP_MS = 15 * 1000;
const DEFAULT_WAKE_GAP_MS = 5 * 60 * 1000;

function cleanMessage(error) {
  const text = error?.message
    ? String(error.message)
    : String(error || "未知错误");
  const first = text.split("\n")[0].replace(/\s+/g, " ").trim();
  if (
    /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|net::ERR_/i.test(
      first,
    )
  )
    return "连不上更新服务器，请检查网络。";
  if (/sha512 checksum mismatch/i.test(first))
    return "下载的安装包校验失败，已丢弃，稍后会重新下载。";
  if (/404|Cannot find latest(?:-mac)?\.yml|HttpError: 404/i.test(first))
    return "更新服务器上还没有发布版本信息。";
  if (isCodeSignatureOrShipItError(first))
    return "应用代码签名校验未通过，请手动下载最新版本安装。";
  return first.slice(0, 160);
}

function isCodeSignatureOrShipItError(error) {
  const text = error?.message ? String(error.message) : String(error || "");
  return /shipit|squirrel\.mac|code\s*signature|codesign|code\s+failed\s+to\s+satisfy|code\s+requirement|did\s+not\s+pass\s+validation|errSecCS/i.test(
    text,
  );
}

function loadYamlParser() {
  try {
    return require("js-yaml");
  } catch {
    try {
      return require(
        require.resolve("js-yaml", {
          paths: [path.dirname(require.resolve("electron-updater"))],
        }),
      );
    } catch {
      return null;
    }
  }
}

function unquoteYamlScalar(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+$/.test(s) && !(s.length > 1 && s.startsWith("0"))) {
    const num = Number(s);
    if (Number.isSafeInteger(num)) return num;
  }
  return s;
}

function parseSimpleManifestYaml(text) {
  const out = {};
  let section = null;
  let currentFile = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const top = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (top) {
      const [, key, rest] = top;
      const val = rest.trim();
      currentFile = null;
      if (!val && key === "files") {
        section = "files";
        out.files = [];
      } else if (!val && key === updateSignature.SIGS_FIELD) {
        section = "sigs";
        out[updateSignature.SIGS_FIELD] = {};
      } else {
        section = null;
        out[key] = unquoteYamlScalar(val);
      }
      continue;
    }
    if (section === "files") {
      const listStart = /^\s+-\s*(.*)$/.exec(rawLine);
      if (listStart) {
        currentFile = {};
        out.files.push(currentFile);
        const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(listStart[1]);
        if (kv) currentFile[kv[1]] = unquoteYamlScalar(kv[2]);
        continue;
      }
      const itemProp = /^\s+([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(rawLine);
      if (itemProp && currentFile) {
        currentFile[itemProp[1]] = unquoteYamlScalar(itemProp[2]);
      }
      continue;
    }
    if (section === "sigs") {
      const sigEntry = /^\s+('[^']*'|"[^"]*"|[^:\s]+)\s*:\s*(.*)$/.exec(
        rawLine,
      );
      if (sigEntry) {
        const k = String(unquoteYamlScalar(sigEntry[1]));
        out[updateSignature.SIGS_FIELD][k] = unquoteYamlScalar(sigEntry[2]);
      }
    }
  }
  return out;
}

function parseManifestYaml(text) {
  const yaml = loadYamlParser();
  const parsed = yaml
    ? yaml.load(String(text || ""))
    : parseSimpleManifestYaml(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new updateSignature.UpdateSignatureError(
      "ERR_MANIFEST",
      "更新清单格式无效",
    );
  }
  return parsed;
}

async function defaultFetchManifest(
  feedUrl,
  { platform, fetchImpl = fetch } = {},
) {
  const manifestName = platform === "darwin" ? "latest-mac.yml" : "latest.yml";
  const base = String(feedUrl || "").endsWith("/")
    ? String(feedUrl)
    : `${feedUrl}/`;
  const manifestUrl = new URL(manifestName, base).toString();
  const signal =
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(10_000)
      : undefined;
  const response = await fetchImpl(manifestUrl, {
    method: "GET",
    headers: { Accept: "text/yaml, text/plain, */*" },
    signal,
  });
  if (!response?.ok) {
    throw new Error(`HttpError: ${response?.status || 0} ${manifestName}`);
  }
  const text = await response.text();
  return parseManifestYaml(text);
}

/**
 * 这次更新要不要「重新安装」：发布者强制（fullInstall: true），或者新版的外壳指纹和本机不同。
 * 旧的更新源没有 chisabotShell：不知道，按普通更新走。
 */
function requiresFullInstall(info, localShell) {
  if (!info || typeof info !== "object") return false;
  if (info.fullInstall === true || info.fullInstall === "true") return true;
  const remote =
    typeof info.chisabotShell === "string" ? info.chisabotShell.trim() : "";
  if (!remote) return false;
  return remote !== String(localShell || "");
}

/**
 * 远端版本更高时，要不要下载并安装 PC 客户端安装包：
 *  - 需要重新安装（外壳指纹变了或 fullInstall: true）→ 需要下载；
 *  - 远端或本机缺少客户端指纹（chisabotClient / localClient）→ 兼容旧版本，照常下载；
 *  - chisabotClient 与本机一致 → 本次发布只改了网页或服务器，PC 客户端未变，不下载安装包，直接走网页刷新。
 */
function requiresClientDownload(
  info,
  { localShell = "", localClient = "" } = {},
) {
  if (!info || typeof info !== "object") return false;
  if (requiresFullInstall(info, localShell)) return true;
  const remoteClient =
    typeof info.chisabotClient === "string" ? info.chisabotClient.trim() : "";
  const currentClient = String(localClient || "").trim();
  if (!remoteClient || !currentClient) return true;
  return remoteClient !== currentClient;
}

/** 语义化版本比较（0.1.131 > 0.1.9）：只比数字段，非数字段按字典序。返回 <0 / 0 / >0。 */
function compareVersion(a, b) {
  const pa = String(a || "")
    .replace(/^v/i, "")
    .split(".");
  const pb = String(b || "")
    .replace(/^v/i, "")
    .split(".");
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const sa = pa[i] || "0",
      sb = pb[i] || "0";
    const na = Number(sa),
      nb = Number(sb);
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      if (sa !== sb) return sa < sb ? -1 : 1;
    } else if (na !== nb) return na - nb;
  }
  return 0;
}

function defaultSpawn(cmd, args) {
  const child = childProcess.spawn(cmd, args, {
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
  return child;
}

function defaultRemove(file) {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

function defaultQuit() {
  try {
    require("electron").app.quit();
  } catch {}
}

/**
 * macOS 只有带证书签名的 .app 才能吃在线更新：Squirrel.Mac 按运行中 app 的 designated
 * requirement 校验新包——adhoc 签名的 requirement 是 cdhash 本身，换一个构建 hash 就变，
 * ShipIt 永远拒装（实机验证：「code failed to satisfy specified code requirement(s)」）。
 * `codesign -dv` 输出 Signature=adhoc ⇒ 不启用更新链，免得每次检查白下一遍整包再装不上。
 * 注意 codesign 的输出格式：证书签名写 `Signature size=<n>`（没有 Signature= 行），
 * adhoc 写 `Signature=adhoc`，未签名直接非 0 退出。
 */
function defaultSpawnSync(cmd, args, options = {}) {
  try {
    return require("node:child_process").spawnSync(cmd, args, {
      encoding: "utf8",
      ...options,
    });
  } catch {
    return null;
  }
}

const macSignatureCache = new Map();

function parseMacSignatureOutput(stdout, stderr) {
  const out = `${stdout || ""}\n${stderr || ""}`;
  const sigLine = out
    .split(/\r?\n/)
    .find((l) => /^Signature(?:=| size=)/.test(l));
  return Boolean(sigLine) && !/^Signature=adhoc\b/i.test(sigLine);
}

function hasStableMacSignature({ execPath, spawnSync = defaultSpawnSync }) {
  const useCache = spawnSync === defaultSpawnSync && typeof execPath === "string";
  if (useCache && macSignatureCache.has(execPath)) {
    return macSignatureCache.get(execPath);
  }
  const appRoot = path.join(path.dirname(execPath), "..", "..");
  const res = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", appRoot], {
    timeout: 3500,
  });
  const stable =
    Boolean(res && !res.error && res.status === 0) &&
    parseMacSignatureOutput(res.stdout, res.stderr);
  if (useCache) macSignatureCache.set(execPath, stable);
  return stable;
}

/** 异步预热 macOS 签名校验缓存，避免主进程热路径同步 spawnSync 阻塞。 */
function probeStableMacSignatureAsync({ execPath }) {
  if (process.platform !== "darwin" || typeof execPath !== "string" || !execPath) {
    return Promise.resolve(false);
  }
  if (macSignatureCache.has(execPath)) {
    return Promise.resolve(macSignatureCache.get(execPath));
  }
  const appRoot = path.join(path.dirname(execPath), "..", "..");
  return new Promise((resolve) => {
    try {
      childProcess.execFile(
        "/usr/bin/codesign",
        ["-dv", "--verbose=2", appRoot],
        { timeout: 3500, encoding: "utf8" },
        (error, stdout, stderr) => {
          const stable = !error && parseMacSignatureOutput(stdout, stderr);
          macSignatureCache.set(execPath, stable);
          resolve(stable);
        },
      );
    } catch {
      macSignatureCache.set(execPath, false);
      resolve(false);
    }
  });
}

/** NSIS 安装版：安装目录里有卸载程序。免安装 zip 解压出来的没有。 */
function isInstalledBuild({ execPath, productName, exists = fs.existsSync }) {
  const dir = path.dirname(execPath);
  // electron-builder 的 NSIS 卸载程序按 executableName 命名；改名前（≤0.1.128）那两种写法也认，
  // 新 exe 万一落在旧安装目录里照样算安装版。
  const compact = String(productName).replace(/\s+/g, "");
  const names = [
    `Uninstall ${productName}.exe`,
    `Uninstall ${compact}.exe`,
    "Uninstall ChisaBotPC.exe",
    "Uninstall ChisaBot PC.exe",
  ];
  return [...new Set(names)].some((name) => exists(path.join(dir, name)));
}

function createUpdater({
  autoUpdater,
  feedUrl,
  fallbackFeed = "",
  currentVersion = "",
  isPackaged,
  platform,
  execPath,
  productName,
  shellHash = "",
  clientHash = "",
  updateKeys,
  verifyDownload,
  fetchManifest,
  fetchImpl = fetch,
  removeFile = defaultRemove,
  getAutoUpdate,
  onState,
  onAvailable,
  onDownloaded,
  onRejected,
  logger,
  spawn = defaultSpawn,
  spawnSync = defaultSpawnSync,
  quitApp = defaultQuit,
  timers = { setTimeout, setInterval, clearTimeout, clearInterval },
  now = () => new Date(),
}) {
  // Windows：只有 NSIS 安装版能更新（安装目录里有卸载程序）；开发运行、免安装 zip 不行。
  // macOS：打包好的 .app 还得带证书签名——adhoc 签名过不了 Squirrel 的 requirement 校验。
  const supported = Boolean(
    isPackaged &&
      autoUpdater &&
      (platform === "win32"
        ? isInstalledBuild({ execPath, productName })
        : platform === "darwin"
          ? hasStableMacSignature({ execPath, spawnSync })
          : false),
  );
  const gateByClient = Boolean(String(clientHash || "").trim());
  // updateKeys：update-signature.loadKeys() 的结果。不给（旧调用方 / 测试）= 不验签。
  const signing = Boolean(updateKeys?.enforce);
  const verify =
    verifyDownload ||
    ((info, file) =>
      updateSignature.verifyDownloadedUpdate({
        info,
        file,
        keys: updateKeys.keys,
      }));
  const loadManifest =
    typeof fetchManifest === "function"
      ? async (url) => {
          const manifestName =
            platform === "darwin" ? "latest-mac.yml" : "latest.yml";
          const raw = await fetchManifest(url, { platform, manifestName });
          const parsed = typeof raw === "string" ? parseManifestYaml(raw) : raw;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new updateSignature.UpdateSignatureError(
              "ERR_MANIFEST",
              "更新清单格式无效",
            );
          }
          return parsed;
        }
      : (url) => defaultFetchManifest(url, { platform, fetchImpl });
  let activeFeed = feedUrl || "";
  const state = { supported, status: "idle", feedUrl: activeFeed };
  if (updateKeys) state.signing = signing;
  let installing = false;
  let downloading = null;
  let verifySeq = 0;
  let verifying = Promise.resolve();
  let firstTimer = null;
  let interval = null;
  let checking = null;
  let supersedeCheck = false;
  let lastCheckAt = 0;
  let lastAvailableVersion = "";

  function set(patch) {
    Object.assign(state, patch);
    if (state.status !== "downloading") {
      delete state.percent;
      delete state.transferred;
      delete state.total;
      delete state.bytesPerSecond;
      delete state.connecting;
    }
    if (state.status !== "error") delete state.error;
    if (!state.fullInstall) delete state.fullInstall;
    if (!state.manualInstall) delete state.manualInstall;
    if (!state.feedStale) delete state.feedStale;
    onState?.({ ...state });
  }

  function handleAutoUpdaterError(
    error,
    { allowSupersedeFallback = false } = {},
  ) {
    if (isCodeSignatureOrShipItError(error)) {
      installing = false;
      const version = state.version || lastAvailableVersion || undefined;
      logger?.warn?.(
        `自动更新校验失败，已降级为手动下载：${cleanMessage(error)}`,
      );
      set({
        status: "available",
        version,
        manualInstall: true,
        fullInstall: Boolean(state.fullInstall),
        checkedAt: now().toISOString(),
      });
      if (version) lastAvailableVersion = version;
      return true;
    }
    if (allowSupersedeFallback && supersedeCheck) {
      set({ status: "downloaded", checkedAt: now().toISOString() });
      return false;
    }
    if (state.status === "downloaded" || state.status === "verifying")
      return false;
    // 下载或检查失败后清空 lastAvailableVersion，确保重检同版本时能重新触发 onAvailable 通知。
    if (!state.version || lastAvailableVersion === state.version) {
      lastAvailableVersion = "";
    }
    set({
      status: "error",
      error: cleanMessage(error),
      manualInstall: false,
      checkedAt: now().toISOString(),
    });
    return false;
  }

  if (supported) {
    // 传入 clientHash 时先检查清单指纹再决定要不要下安装包：PC 代码没变的版本留给网页「点此刷新」通道。
    autoUpdater.autoDownload = !gateByClient;
    // 验签时退出安装由 installOnQuit 负责：electron-updater 在 update-downloaded 之后才挂退出安装，那时还没验完。
    autoUpdater.autoInstallOnAppQuit = !signing;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    if (logger) autoUpdater.logger = logger;
    // 运行时指定更新源（覆盖打包时的 app-update.yml）；不给就沿用 app-update.yml。
    if (activeFeed)
      autoUpdater.setFeedURL({ provider: "generic", url: activeFeed });
    if (updateKeys?.problem)
      logger?.warn?.(
        `更新公钥表有问题，所有更新都会被拒绝：${updateKeys.problem}`,
      );
    // 安装包没有 Authenticode 签名：见文件头（没有 publisherName 时 electron-updater 本来就不调它）。sha512 校验照常。
    try {
      autoUpdater.verifyUpdateCodeSignature = async () => null;
    } catch {}
    autoUpdater.on("checking-for-update", () => {
      if (!supersedeCheck) set({ status: "checking", manualInstall: false });
    });
    autoUpdater.on("update-available", (info) => {
      // 复查（已有待安装包）：源上还是同一版本就不重复下载，更高版本才顶掉待安装的。
      const pending = supersedeCheck ? state.version : "";
      if (pending && compareVersion(info?.version || "", pending) <= 0) {
        set({ status: "downloaded", checkedAt: now().toISOString() });
        return;
      }
      if (
        gateByClient &&
        !requiresClientDownload(info, {
          localShell: shellHash,
          localClient: clientHash,
        })
      ) {
        logger?.info?.(
          `远端版本 ${info?.version || ""} 客户端指纹未变（${clientHash}），跳过下载安装包，由网页刷新生效`,
        );
        set(
          pending
            ? { status: "downloaded", checkedAt: now().toISOString() }
            : {
                status: "none",
                version: undefined,
                fullInstall: false,
                manualInstall: false,
                checkedAt: now().toISOString(),
              },
        );
        return;
      }
      set({
        status: "downloading",
        version: info?.version,
        percent: 0,
        connecting: true,
        fullInstall: requiresFullInstall(info, shellHash),
        manualInstall: false,
      });
      if (info?.version && info.version !== lastAvailableVersion) {
        lastAvailableVersion = info.version;
        onAvailable?.(info.version, {
          manualInstall: false,
          fullInstall: Boolean(state.fullInstall),
        });
      }
      // 复查时 autoDownload 被临时关掉，新版本要手动拉包。
      if (
        (gateByClient || pending) &&
        typeof autoUpdater.downloadUpdate === "function" &&
        !downloading
      ) {
        downloading = Promise.resolve()
          .then(() => autoUpdater.downloadUpdate())
          .catch((error) => {
            handleAutoUpdaterError(error);
          })
          .finally(() => {
            downloading = null;
          });
      }
    });
    autoUpdater.on("update-not-available", () => {
      // 复查时源上已没有更新：保留待安装状态，不能把可装的包丢掉。
      if (supersedeCheck)
        return set({ status: "downloaded", checkedAt: now().toISOString() });
      set({
        status: "none",
        version: undefined,
        fullInstall: false,
        manualInstall: false,
        checkedAt: now().toISOString(),
      });
    });
    autoUpdater.on("download-progress", (progress) => {
      if (state.status === "downloaded" || state.status === "verifying") return;
      const next = {
        status: "downloading",
        connecting: false,
        percent: Math.max(0, Math.min(100, Number(progress?.percent) || 0)),
      };
      if (
        Number.isFinite(progress?.transferred) &&
        progress.transferred >= 0
      ) {
        next.transferred = Math.round(progress.transferred);
      }
      if (Number.isFinite(progress?.total) && progress.total > 0) {
        next.total = Math.round(progress.total);
      }
      if (
        Number.isFinite(progress?.bytesPerSecond) &&
        progress.bytesPerSecond >= 0
      ) {
        next.bytesPerSecond = Math.round(progress.bytesPerSecond);
      }
      set(next);
    });
    autoUpdater.on("update-downloaded", (info) => {
      const fullInstall = info
        ? requiresFullInstall(info, shellHash)
        : Boolean(state.fullInstall);
      // 重新安装不能交给 electron-updater 的「退出时安装」（它一定带 --updated）；退出时由 installOnQuit 处理。
      // 非 fullInstall 路径在未启用验签时显式恢复 autoInstallOnAppQuit = true，防止被前序 fullInstall 状态污染。
      autoUpdater.autoInstallOnAppQuit = fullInstall ? false : !signing;
      const version = info?.version || state.version;
      if (!signing) {
        set({
          status: "downloaded",
          version,
          fullInstall,
          manualInstall: false,
          checkedAt: now().toISOString(),
        });
        onDownloaded?.(state.version);
        return;
      }
      const seq = ++verifySeq;
      const file = info?.downloadedFile;
      set({ status: "verifying", version, fullInstall, manualInstall: false });
      verifying = Promise.resolve()
        .then(() => verify(info, file))
        .then(
          () => {
            if (seq !== verifySeq) return;
            set({
              status: "downloaded",
              version,
              fullInstall,
              manualInstall: false,
              checkedAt: now().toISOString(),
            });
            onDownloaded?.(version);
          },
          (error) => {
            if (seq !== verifySeq) return;
            removeFile(file);
            if (!version || lastAvailableVersion === version) {
              lastAvailableVersion = "";
            }
            const reason =
              error instanceof updateSignature.UpdateSignatureError
                ? error.message
                : cleanMessage(error);
            logger?.warn?.(
              `更新包签名校验失败（${error?.code || "ERR"}）：${version || ""} ${reason}`,
            );
            set({
              status: "error",
              version: undefined,
              error: `更新包签名校验失败，已拒绝安装：${reason}`,
              fullInstall: false,
              manualInstall: false,
              checkedAt: now().toISOString(),
            });
            onRejected?.({ version, code: error?.code || "ERR", reason });
          },
        );
    });
    autoUpdater.on("error", (error) => {
      handleAutoUpdaterError(error);
    });
  }

  async function checkManual() {
    if (checking) return checking;
    lastCheckAt = now().getTime();
    checking = (async () => {
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          set({ status: "checking", manualInstall: false });
          const info = await loadManifest(activeFeed);
          const feedVersion =
            typeof info?.version === "string" ||
            typeof info?.version === "number"
              ? String(info.version).trim()
              : "";
          if (
            feedVersion &&
            currentVersion &&
            compareVersion(feedVersion, currentVersion) < 0
          ) {
            set({ feedStale: { url: activeFeed, version: feedVersion } });
            logger?.warn?.(
              `更新源已失效：${activeFeed} 上最高 ${feedVersion}，低于当前版本 ${currentVersion}`,
            );
            if (fallbackFeed && fallbackFeed !== activeFeed) {
              activeFeed = fallbackFeed;
              set({ feedUrl: activeFeed });
              logger?.warn?.(`已退回下一级更新源：${activeFeed}`);
              continue;
            }
          } else if (state.feedStale && activeFeed === state.feedStale.url) {
            set({ feedStale: undefined });
          }

          if (
            !feedVersion ||
            (currentVersion && compareVersion(feedVersion, currentVersion) <= 0)
          ) {
            set({
              status: "none",
              version: undefined,
              fullInstall: false,
              manualInstall: false,
              checkedAt: now().toISOString(),
            });
            return { ...state };
          }

          if (signing) {
            try {
              updateSignature.verifyManifest(info, updateKeys.keys);
            } catch (error) {
              const reason =
                error instanceof updateSignature.UpdateSignatureError
                  ? error.message
                  : cleanMessage(error);
              logger?.warn?.(
                `更新清单签名校验失败（${error?.code || "ERR"}）：${feedVersion} ${reason}`,
              );
              set({
                status: "error",
                version: undefined,
                error: `更新清单签名校验失败，已拒绝安装：${reason}`,
                fullInstall: false,
                manualInstall: false,
                checkedAt: now().toISOString(),
              });
              onRejected?.({
                version: feedVersion,
                code: error?.code || "ERR",
                reason,
              });
              return { ...state };
            }
          }

          if (
            !requiresClientDownload(info, {
              localShell: shellHash,
              localClient: clientHash,
            })
          ) {
            logger?.info?.(
              `远端版本 ${feedVersion} 客户端指纹未变（${clientHash}），跳过手动下载引导，由网页刷新生效`,
            );
            set({
              status: "none",
              version: undefined,
              fullInstall: false,
              manualInstall: false,
              checkedAt: now().toISOString(),
            });
            return { ...state };
          }

          const fullInstall = requiresFullInstall(info, shellHash);
          set({
            status: "available",
            version: feedVersion,
            manualInstall: true,
            fullInstall,
            checkedAt: now().toISOString(),
          });
          if (feedVersion !== lastAvailableVersion) {
            lastAvailableVersion = feedVersion;
            onAvailable?.(feedVersion, { manualInstall: true, fullInstall });
          }
          return { ...state };
        }
        return { ...state };
      } catch (error) {
        set({
          status: "error",
          error: cleanMessage(error),
          fullInstall: false,
          manualInstall: false,
          checkedAt: now().toISOString(),
        });
        return { ...state };
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  async function check() {
    if (!supported) {
      if (
        isPackaged &&
        activeFeed &&
        (platform === "win32" || platform === "darwin")
      ) {
        return checkManual();
      }
      return { ...state };
    }
    if (state.status === "downloading" || state.status === "verifying")
      return { ...state };
    if (checking) return checking;
    lastCheckAt = now().getTime();
    supersedeCheck = state.status === "downloaded";
    if (supersedeCheck) autoUpdater.autoDownload = false;
    checking = (async () => {
      if (!supersedeCheck) set({ status: "checking", manualInstall: false });
      let fellBack = false;
      try {
        const result = await autoUpdater.checkForUpdates();
        if (state.status === "checking")
          set({
            status: "none",
            manualInstall: false,
            checkedAt: now().toISOString(),
          });
        // 失效源检测：源上 latest.yml 的版本比本机还低——不是「已是最新」，是源被遗弃了（发版迁走 /
        // 测试残留 / 手改 config.json 的 updateFeed）。本机覆盖来源时自动退回下一级源再查一次，
        // 并把这个状态露给「本机」标签，不再静默显示「已是最新」。
        const feedVersion = result?.updateInfo?.version;
        if (
          feedVersion &&
          currentVersion &&
          compareVersion(feedVersion, currentVersion) < 0
        ) {
          set({ feedStale: { url: activeFeed, version: feedVersion } });
          logger?.warn?.(
            `更新源已失效：${activeFeed} 上最高 ${feedVersion}，低于当前版本 ${currentVersion}`,
          );
          if (fallbackFeed && fallbackFeed !== activeFeed) {
            activeFeed = fallbackFeed;
            autoUpdater.setFeedURL({ provider: "generic", url: activeFeed });
            set({ feedUrl: activeFeed });
            logger?.warn?.(`已退回下一级更新源：${activeFeed}`);
            fellBack = true;
          }
        } else if (state.feedStale && activeFeed === state.feedStale.url) {
          set({ feedStale: undefined });
        }
      } catch (error) {
        // 复查失败不清掉待安装状态；若捕获 ShipIt / code signature 错误则保留已降级的 manualInstall 状态。
        handleAutoUpdaterError(error, { allowSupersedeFallback: true });
      } finally {
        supersedeCheck = false;
        autoUpdater.autoDownload = !gateByClient;
        checking = null;
      }
      if (fellBack) return check();
      return { ...state };
    })();
    return checking;
  }

  /**
   * 服务端推送 / 窗口聚焦 / 休眠唤醒触发的轻量检查：
   *  - 尊重「自动更新」开关（用户关掉后不自动拉包）；
   *  - 若提示版本号不高于当前已装/已下载版本则直接忽略；
   *  - 按 minGapMs 节流，避免频繁重连或窗口切换造成请求风暴。
   */
  async function nudge({
    version = "",
    reason = "",
    minGapMs = DEFAULT_PUSH_GAP_MS,
  } = {}) {
    if (!supported || !getAutoUpdate()) return { ...state };
    if (
      checking ||
      state.status === "downloading" ||
      state.status === "verifying"
    )
      return { ...state };
    const hint = typeof version === "string" ? version.trim() : "";
    if (hint) {
      if (currentVersion && compareVersion(hint, currentVersion) <= 0)
        return { ...state };
      if (
        state.status === "downloaded" &&
        state.version &&
        compareVersion(hint, state.version) <= 0
      )
        return { ...state };
    }
    const elapsed = lastCheckAt > 0 ? now().getTime() - lastCheckAt : Infinity;
    if (minGapMs > 0 && elapsed < minGapMs) return { ...state };
    if (reason)
      logger?.info?.(
        `收到更新触发（${reason}${hint ? ` · ${hint}` : ""}），开始检查更新`,
      );
    return check();
  }

  function schedule() {
    stop();
    if (!supported || !getAutoUpdate()) return;
    firstTimer = timers.setTimeout(() => void check(), FIRST_CHECK_MS);
    firstTimer?.unref?.();
    interval = timers.setInterval(() => {
      if (getAutoUpdate()) void check();
    }, INTERVAL_MS);
    interval?.unref?.();
  }

  function stop() {
    if (firstTimer) timers.clearTimeout(firstTimer);
    if (interval) timers.clearInterval(interval);
    firstTimer = null;
    interval = null;
  }

  /**
   * 重新安装：自己运行下载好的安装包，不带 --updated（electron-updater 的 quitAndInstall 一定会带）。
   * /S 静默；runAfter 时加 --force-run，装好自动打开。安装目录沿用注册表里上次的（NSIS 自己读）。
   * 拿不到安装包路径时退回普通更新（安装脚本和首次启动的外壳刷新仍会更新快捷方式和图标缓存）。
   */
  function runFullInstaller({ runAfter }) {
    const installer = autoUpdater.installerPath;
    if (!installer) {
      logger?.warn?.("重新安装：找不到已下载的安装包，退回普通更新");
      if (!signing) {
        autoUpdater.autoInstallOnAppQuit = true;
        if (runAfter) autoUpdater.quitAndInstall(true, true);
        return runAfter;
      }
      // 验签时 electron-updater 没挂退出安装（见文件头），退出时也得自己装。
      installing = true;
      if (runAfter) autoUpdater.quitAndInstall(true, true);
      else autoUpdater.install(true, false);
      return true;
    }
    autoUpdater.autoInstallOnAppQuit = false;
    spawn(installer, runAfter ? ["/S", "--force-run"] : ["/S"]);
    installing = true;
    return true;
  }

  /** 退出并静默安装，装好后自动重新打开。只在已经下载好时有效。 */
  function install() {
    if (!supported || state.status !== "downloaded" || installing) return false;
    // 「重新安装」是 NSIS 专属概念（不带 --updated 重跑安装包）；macOS 每次更新都整包替换 .app，
    // fullInstall 标记不改变行为，照常 quitAndInstall。
    if (state.fullInstall && platform === "win32") {
      if (runFullInstaller({ runAfter: true })) quitApp();
      return true;
    }
    installing = true;
    // installOnQuit 会把 autoRunAppAfterInstall 关掉（退出时安装不重启）；立即重启恢复开。
    if (platform === "darwin") autoUpdater.autoRunAppAfterInstall = true;
    autoUpdater.quitAndInstall(true, true);
    return true;
  }

  /**
   * 用户退出程序时：已下载（验签通过）→ 静默安装（不自动打开）。需要重新安装的走 runFullInstaller；
   * 普通更新不验签时由 electron-updater 自己的退出安装处理，验签时它没挂，这里调 autoUpdater.install(true, false)
   * （和 electron-updater 自己退出安装的参数一样）。
   *
   * macOS：Squirrel.Mac 在进程退出时安装已抓取的更新。不验签时 autoInstallOnAppQuit=true 在下载完
   * 就已把 zip 喂给 Squirrel，普通退出即安装，不用动；验签时 electron-updater 没喂包，这里调
   * quitAndInstall 触发 Squirrel 从本地代理拉包，抓完 electron-updater 自己 app.quit() 再退出
   * （autoRunAppAfterInstall=false 不重启）——返回 "hold"，调用方（before-quit）要 preventDefault
   * 撑到抓完；没撑住就只是一次没装成的普通退出，下次启动会再提示已下载。
   */
  function installOnQuit() {
    if (!supported || state.status !== "downloaded" || installing) return false;
    if (platform === "darwin") {
      if (!signing) return false;
      autoUpdater.autoRunAppAfterInstall = false;
      installing = true;
      try {
        autoUpdater.quitAndInstall(true, true);
      } catch (error) {
        installing = false;
        logger?.warn?.(
          `退出时触发 macOS 更新失败，改为正常退出：${cleanMessage(error)}`,
        );
        return false;
      }
      return "hold";
    }
    if (state.fullInstall) return runFullInstaller({ runAfter: false });
    if (!signing) return false;
    installing = true;
    autoUpdater.install(true, false);
    return true;
  }

  return {
    get state() {
      return { ...state };
    },
    supported,
    signing,
    get feedUrl() {
      return activeFeed;
    },
    check,
    nudge,
    schedule,
    stop,
    install,
    installOnQuit,
    settled: () => verifying,
  };
}

module.exports = {
  createUpdater,
  cleanMessage,
  isInstalledBuild,
  hasStableMacSignature,
  probeStableMacSignatureAsync,
  requiresFullInstall,
  requiresClientDownload,
  compareVersion,
  FIRST_CHECK_MS,
  INTERVAL_MS,
  DEFAULT_PUSH_GAP_MS,
  DEFAULT_WAKE_GAP_MS,
};

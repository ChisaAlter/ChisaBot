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
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const macUpdate = require("./mac-update");
const updateRollback = require("./update-rollback");
const updateSignature = require("./update-signature");

const FIRST_CHECK_MS = 30 * 1000;
const INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_PUSH_GAP_MS = 15 * 1000;
const DEFAULT_WAKE_GAP_MS = 5 * 60 * 1000;
const MAX_UPDATE_REDIRECTS = 5;
const UPDATE_FETCH_TIMEOUT_MS = 15_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * 允许跨域重定向跳转的受信任发布源与官方 CDN 主机白名单（强制 HTTPS + 标准 443 端口）。
 * 初始更新源自身的 host 亦自动放行。
 */
const DEFAULT_TRUSTED_UPDATE_HOSTS = Object.freeze([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.github.com",
  "releases.chisabot.com",
]);

const SENSITIVE_REDIRECT_HEADERS_NORMALIZED = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "privatetoken",
  "xapikey",
  "xauthtoken",
  "xaccesstoken",
  "xgitlabtoken",
  "xcsrftoken",
]);

const EXECUTOR_GUARDED_SYM = Symbol("chisabot.httpExecutor.guarded");
const EXECUTOR_INIT_URL_SYM = Symbol("chisabot.httpExecutor.initialUrl");
const EXECUTOR_PREV_URL_SYM = Symbol("chisabot.httpExecutor.previousUrl");
const EXECUTOR_SEEN_HTTPS_SYM = Symbol("chisabot.httpExecutor.seenHttps");
const EXECUTOR_HOPS_SYM = Symbol("chisabot.httpExecutor.hops");

class UpdateRedirectError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UpdateRedirectError";
    this.code = code;
  }
}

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

function isLoopbackUpdateHost(hostname) {
  const lower = String(hostname || "").toLowerCase();
  return (
    lower === "127.0.0.1" ||
    lower === "localhost" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

function parseUpdateUrlSyntax(rawUrl, baseUrl) {
  let parsed;
  try {
    parsed = baseUrl
      ? new URL(String(rawUrl), baseUrl)
      : new URL(String(rawUrl));
  } catch {
    throw new UpdateRedirectError("ERR_INVALID_UPDATE_URL", "更新地址格式无效");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new UpdateRedirectError(
      "ERR_INVALID_UPDATE_URL",
      `更新地址不支持协议 ${parsed.protocol}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new UpdateRedirectError(
      "ERR_INVALID_UPDATE_URL",
      "更新地址不允许包含账号凭据",
    );
  }
  if (!parsed.hostname || parsed.hostname.endsWith(".")) {
    throw new UpdateRedirectError(
      "ERR_INVALID_UPDATE_URL",
      "更新地址主机名无效",
    );
  }
  return parsed;
}

function parseInitialUpdateUrl(rawUrl) {
  const parsed = parseUpdateUrlSyntax(rawUrl);
  if (parsed.protocol !== "https:" && !isLoopbackUpdateHost(parsed.hostname)) {
    throw new UpdateRedirectError(
      "ERR_INSECURE_UPDATE_URL",
      `远程更新源必须使用 HTTPS 协议：${parsed.origin}`,
    );
  }
  return parsed;
}

function matchesTrustedHostEntry(nextUrl, rawEntry) {
  if (typeof rawEntry !== "string") return false;
  const entry = rawEntry.trim();
  if (!entry) return false;
  const targetHost = nextUrl.hostname.toLowerCase();
  const targetPort = nextUrl.port;
  if (/^https?:\/\//i.test(entry)) {
    let parsed;
    try {
      parsed = new URL(entry);
    } catch {
      return false;
    }
    if (
      parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && isLoopbackUpdateHost(parsed.hostname))
    ) {
      return false;
    }
    return (
      nextUrl.protocol === parsed.protocol &&
      targetHost === parsed.hostname.toLowerCase() &&
      targetPort === parsed.port
    );
  }
  const lower = entry.toLowerCase();
  if (lower.startsWith("*.")) {
    const suffix = lower.slice(1);
    if (suffix.length <= 1 || suffix.includes(":") || suffix.endsWith(".")) {
      return false;
    }
    return (
      nextUrl.protocol === "https:" &&
      targetPort === "" &&
      targetHost.endsWith(suffix) &&
      targetHost.length > suffix.length
    );
  }
  const bracketMatch = /^(\[[^\]]+\])(?::(\d+))?$/.exec(lower);
  if (bracketMatch) {
    const wantHost = bracketMatch[1];
    const wantPort = bracketMatch[2] === "443" ? "" : bracketMatch[2] || "";
    return (
      nextUrl.protocol === "https:" &&
      targetHost === wantHost &&
      targetPort === wantPort
    );
  }
  const colonIdx = lower.indexOf(":");
  if (colonIdx > 0 && lower.indexOf(":", colonIdx + 1) === -1) {
    const wantHost = lower.slice(0, colonIdx);
    const rawPort = lower.slice(colonIdx + 1);
    const wantPort = rawPort === "443" ? "" : rawPort;
    return (
      nextUrl.protocol === "https:" &&
      targetHost === wantHost &&
      targetPort === wantPort
    );
  }
  return (
    nextUrl.protocol === "https:" && targetHost === lower && targetPort === ""
  );
}

/**
 * 校验单跳重定向目标 URL：
 *  1. 严格拦截 HTTPS -> HTTP 跨协议降级；
 *  2. 非本机回环的跨域重定向强制要求 HTTPS；
 *  3. 跨域目标主机必须属于初始更新源自身 host、内置官方发布/CDN 白名单或显式配置的 trustedHosts。
 */
function validateUpdateRedirect(
  fromUrl,
  toLocation,
  { initialUrl = fromUrl, seenHttps, trustedHosts = [] } = {},
) {
  const fromParsed =
    fromUrl instanceof URL ? fromUrl : parseUpdateUrlSyntax(fromUrl);
  const initialParsed =
    initialUrl instanceof URL ? initialUrl : parseInitialUpdateUrl(initialUrl);
  const nextUrl =
    toLocation instanceof URL
      ? parseUpdateUrlSyntax(toLocation.toString())
      : parseUpdateUrlSyntax(toLocation, fromParsed);

  const hadHttps =
    Boolean(seenHttps) ||
    initialParsed.protocol === "https:" ||
    fromParsed.protocol === "https:";
  if (hadHttps && nextUrl.protocol !== "https:") {
    throw new UpdateRedirectError(
      "ERR_REDIRECT_DOWNGRADE",
      `已阻断不安全的更新重定向（禁止 HTTPS 降级为 HTTP）：${nextUrl.origin}`,
    );
  }
  if (
    nextUrl.protocol !== "https:" &&
    (nextUrl.origin !== initialParsed.origin ||
      !isLoopbackUpdateHost(nextUrl.hostname))
  ) {
    throw new UpdateRedirectError(
      "ERR_REDIRECT_DOWNGRADE",
      `已阻断不安全的跨域更新重定向（目标必须使用 HTTPS）：${nextUrl.origin}`,
    );
  }

  if (
    nextUrl.origin === initialParsed.origin ||
    nextUrl.origin === fromParsed.origin
  ) {
    return nextUrl;
  }

  if (
    nextUrl.protocol === "https:" &&
    nextUrl.hostname.toLowerCase() === initialParsed.hostname.toLowerCase() &&
    (nextUrl.port === initialParsed.port || nextUrl.port === "")
  ) {
    return nextUrl;
  }

  const extra = Array.isArray(trustedHosts) ? trustedHosts : [];
  const allTrusted = [...DEFAULT_TRUSTED_UPDATE_HOSTS, ...extra];
  if (allTrusted.some((entry) => matchesTrustedHostEntry(nextUrl, entry))) {
    return nextUrl;
  }

  throw new UpdateRedirectError(
    "ERR_UNTRUSTED_REDIRECT_HOST",
    `已阻断跳往未受信任域名的更新重定向：${nextUrl.host}`,
  );
}

function cloneHeadersObject(inputHeaders) {
  const out = {};
  if (!inputHeaders) return out;
  if (typeof inputHeaders.forEach === "function") {
    inputHeaders.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(inputHeaders)) {
    for (const [key, value] of inputHeaders) {
      if (key != null && value !== undefined) out[String(key)] = value;
    }
    return out;
  }
  if (typeof inputHeaders === "object") {
    for (const [key, value] of Object.entries(inputHeaders)) {
      if (value !== undefined) out[key] = value;
    }
  }
  return out;
}

function isSensitiveRedirectHeader(headerName) {
  const normalized = String(headerName || "")
    .trim()
    .toLowerCase()
    .replace(/[-_]/g, "");
  return SENSITIVE_REDIRECT_HEADERS_NORMALIZED.has(normalized);
}

/** 跨域重定向时剥离 Authorization、Cookie、API Token 等敏感请求头（返回新对象，不修改原引用）。 */
function stripSensitiveRedirectHeaders(inputHeaders) {
  const out = cloneHeadersObject(inputHeaders);
  for (const key of Object.keys(out)) {
    if (isSensitiveRedirectHeader(key)) {
      delete out[key];
    }
  }
  return out;
}

function readResponseHeader(headers, targetName) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return String(headers.get(targetName) || "").trim();
  }
  const lower = targetName.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      if (Array.isArray(val)) return String(val[val.length - 1] || "").trim();
      return String(val || "").trim();
    }
  }
  return "";
}

async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {}
}

/**
 * 手动逐步跟随并校验每一次 HTTP 重定向（覆盖更新清单与安装包拉取）：
 *  - 阻断 HTTPS -> HTTP 降级；
 *  - 跨域跳转仅放行初始源自身 host、GitHub 官方发布/CDN 域名、`releases.chisabot.com` 与显式白名单；
 *  - 跨域跳转立即永久剥离 Authorization / Cookie 等敏感头；
 *  - 使用显式 setTimeout + clearTimeout 绑定 AbortController，规避裸 AbortSignal.timeout 挂起陷阱。
 */
async function fetchWithTrustedRedirects(
  inputUrl,
  {
    method = "GET",
    headers,
    fetchImpl = fetch,
    trustedHosts = [],
    allowedRedirectHosts,
    maxRedirects = MAX_UPDATE_REDIRECTS,
    timeoutMs = UPDATE_FETCH_TIMEOUT_MS,
    signal,
  } = {},
) {
  const effectiveTrustedHosts =
    Array.isArray(trustedHosts) && trustedHosts.length > 0
      ? trustedHosts
      : Array.isArray(allowedRedirectHosts)
        ? allowedRedirectHosts
        : [];
  const initialUrl = parseInitialUpdateUrl(inputUrl);
  let currentUrl = initialUrl;
  let seenHttps = initialUrl.protocol === "https:";
  let currentMethod = String(method || "GET").toUpperCase();
  let currentHeaders = cloneHeadersObject(headers);

  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  let timeoutId = null;
  const onCallerAbort = () => {
    controller?.abort(signal?.reason || new Error("更新请求已取消"));
  };
  if (signal) {
    if (signal.aborted) {
      onCallerAbort();
    } else if (typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  if (controller && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      const err = new Error(`更新请求超时（${timeoutMs}ms）`);
      err.name = "TimeoutError";
      controller.abort(err);
    }, timeoutMs);
    timeoutId.unref?.();
  }

  try {
    for (let hop = 0; ; hop += 1) {
      const response = await fetchImpl(currentUrl.toString(), {
        method: currentMethod,
        headers: { ...currentHeaders },
        redirect: "manual",
        ...(controller
          ? { signal: controller.signal }
          : signal
            ? { signal }
            : {}),
      });
      const status = Number(response?.status) || 0;
      if (!REDIRECT_STATUS_CODES.has(status)) {
        return response;
      }
      const location = readResponseHeader(response?.headers, "location");
      await cancelResponseBody(response);
      if (!location) {
        throw new UpdateRedirectError(
          "ERR_REDIRECT_NO_LOCATION",
          "更新重定向响应缺少 Location 目标地址",
        );
      }
      if (hop >= maxRedirects) {
        throw new UpdateRedirectError(
          "ERR_TOO_MANY_REDIRECTS",
          `更新重定向次数过多（超过上限 ${maxRedirects} 次）`,
        );
      }
      const nextUrl = validateUpdateRedirect(currentUrl, location, {
        initialUrl,
        seenHttps,
        trustedHosts: effectiveTrustedHosts,
      });
      if (
        nextUrl.origin !== currentUrl.origin ||
        nextUrl.origin !== initialUrl.origin
      ) {
        currentHeaders = stripSensitiveRedirectHeaders(currentHeaders);
      }
      if (
        status === 303 ||
        ((status === 301 || status === 302) &&
          currentMethod !== "GET" &&
          currentMethod !== "HEAD")
      ) {
        currentMethod = "GET";
        for (const key of Object.keys(currentHeaders)) {
          const lower = key.toLowerCase();
          if (lower === "content-length" || lower === "content-type") {
            delete currentHeaders[key];
          }
        }
      }
      currentUrl = nextUrl;
      seenHttps = seenHttps || nextUrl.protocol === "https:";
    }
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onCallerAbort);
    }
  }
}

function validateManifestArtifactUrls(
  info,
  feedUrl,
  { trustedHosts = [] } = {},
) {
  if (!info || typeof info !== "object" || !feedUrl) return;
  const baseStr = String(feedUrl).endsWith("/")
    ? String(feedUrl)
    : `${feedUrl}/`;
  const initialUrl = parseInitialUpdateUrl(baseStr);
  const seenHttps = initialUrl.protocol === "https:";
  const candidates = [];
  if (typeof info.path === "string" && info.path.trim()) {
    candidates.push(info.path.trim());
  }
  if (Array.isArray(info.files)) {
    for (const file of info.files) {
      if (typeof file?.url === "string" && file.url.trim()) {
        candidates.push(file.url.trim());
      }
    }
  }
  for (const candidate of candidates) {
    validateUpdateRedirect(initialUrl, candidate, {
      initialUrl,
      seenHttps,
      trustedHosts,
    });
  }
}

function reconstructExecutorOptionsUrl(options) {
  const protocol = options?.protocol || "https:";
  const rawHost = String(
    options?.hostname || options?.host || options?.headers?.Host || "",
  ).trim();
  if (!rawHost) {
    throw new UpdateRedirectError(
      "ERR_INVALID_UPDATE_URL",
      "更新请求缺少目标主机名",
    );
  }
  const hostForUrl =
    rawHost.includes(":") && !rawHost.startsWith("[")
      ? `[${rawHost}]`
      : rawHost;
  const port = options?.port ? `:${options.port}` : "";
  const rawPath = options?.path ? String(options.path) : "/";
  const reqPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return parseUpdateUrlSyntax(`${protocol}//${hostForUrl}${port}${reqPath}`);
}

function prepareAndValidateExecutorHop(
  options,
  { getFeedUrl, trustedHosts = [], maxRedirects = MAX_UPDATE_REDIRECTS } = {},
) {
  if (!options || typeof options !== "object") return;
  const targetUrl = reconstructExecutorOptionsUrl(options);
  if (!options[EXECUTOR_INIT_URL_SYM]) {
    const rawFeed = typeof getFeedUrl === "function" ? getFeedUrl() : "";
    let initialUrl;
    if (typeof rawFeed === "string" && rawFeed.trim()) {
      const feedStr = rawFeed.trim().endsWith("/")
        ? rawFeed.trim()
        : `${rawFeed.trim()}/`;
      initialUrl = parseInitialUpdateUrl(feedStr);
      validateUpdateRedirect(initialUrl, targetUrl, {
        initialUrl,
        seenHttps: initialUrl.protocol === "https:",
        trustedHosts,
      });
    } else {
      initialUrl = parseInitialUpdateUrl(targetUrl.toString());
    }
    if (targetUrl.origin !== initialUrl.origin && options.headers) {
      options.headers = stripSensitiveRedirectHeaders(options.headers);
    }
    options[EXECUTOR_INIT_URL_SYM] = initialUrl;
    options[EXECUTOR_PREV_URL_SYM] = targetUrl;
    options[EXECUTOR_SEEN_HTTPS_SYM] =
      initialUrl.protocol === "https:" || targetUrl.protocol === "https:";
    options[EXECUTOR_HOPS_SYM] = 0;
    return;
  }

  const initialUrl = options[EXECUTOR_INIT_URL_SYM];
  const fromUrl = options[EXECUTOR_PREV_URL_SYM];
  const seenHttps = Boolean(options[EXECUTOR_SEEN_HTTPS_SYM]);
  const hops = (Number(options[EXECUTOR_HOPS_SYM]) || 0) + 1;
  if (hops > maxRedirects) {
    throw new UpdateRedirectError(
      "ERR_TOO_MANY_REDIRECTS",
      `更新重定向次数过多（超过上限 ${maxRedirects} 次）`,
    );
  }
  validateUpdateRedirect(fromUrl, targetUrl, {
    initialUrl,
    seenHttps,
    trustedHosts,
  });
  if (
    options.headers &&
    (targetUrl.origin !== fromUrl.origin ||
      targetUrl.origin !== initialUrl.origin)
  ) {
    options.headers = stripSensitiveRedirectHeaders(options.headers);
  }
  options[EXECUTOR_PREV_URL_SYM] = targetUrl;
  options[EXECUTOR_SEEN_HTTPS_SYM] =
    seenHttps || targetUrl.protocol === "https:";
  options[EXECUTOR_HOPS_SYM] = hops;
}

/**
 * 为 electron-updater 的 `httpExecutor`（ElectronHttpExecutor / HttpExecutor）加装重定向白名单守卫：
 * 无论是拉取 `latest.yml` 还是下载安装包 / blockmap，在发起每一跳请求前校验目标域名与协议并剥离跨域敏感头。
 */
function guardHttpExecutorRedirects(
  httpExecutor,
  { getFeedUrl, trustedHosts = [], maxRedirects = MAX_UPDATE_REDIRECTS } = {},
) {
  if (
    !httpExecutor ||
    typeof httpExecutor !== "object" ||
    httpExecutor[EXECUTOR_GUARDED_SYM]
  ) {
    return httpExecutor;
  }
  httpExecutor[EXECUTOR_GUARDED_SYM] = true;

  if (typeof httpExecutor.doApiRequest === "function") {
    const origDoApiRequest = httpExecutor.doApiRequest;
    httpExecutor.doApiRequest = function guardedDoApiRequest(options, ...rest) {
      try {
        prepareAndValidateExecutorHop(options, {
          getFeedUrl,
          trustedHosts,
          maxRedirects,
        });
      } catch (error) {
        return Promise.reject(error);
      }
      return origDoApiRequest.call(this, options, ...rest);
    };
  }

  if (typeof httpExecutor.doDownload === "function") {
    const origDoDownload = httpExecutor.doDownload;
    httpExecutor.doDownload = function guardedDoDownload(
      requestOptions,
      downloadContext,
      redirectCount,
    ) {
      try {
        prepareAndValidateExecutorHop(requestOptions, {
          getFeedUrl,
          trustedHosts,
          maxRedirects,
        });
      } catch (error) {
        if (typeof downloadContext?.callback === "function") {
          downloadContext.callback(error);
          return;
        }
        throw error;
      }
      return origDoDownload.call(
        this,
        requestOptions,
        downloadContext,
        redirectCount,
      );
    };
  }

  return httpExecutor;
}

async function defaultFetchManifest(
  feedUrl,
  {
    platform,
    fetchImpl = fetch,
    headers,
    trustedHosts,
    allowedRedirectHosts,
    maxRedirects = MAX_UPDATE_REDIRECTS,
    timeoutMs = UPDATE_FETCH_TIMEOUT_MS,
    signal,
  } = {},
) {
  const manifestName = platform === "darwin" ? "latest-mac.yml" : "latest.yml";
  const base = String(feedUrl || "").endsWith("/")
    ? String(feedUrl)
    : `${feedUrl}/`;
  const manifestUrl = new URL(manifestName, base).toString();
  const mergedHeaders = {
    Accept: "text/yaml, text/plain, */*",
    ...cloneHeadersObject(headers),
  };
  const response = await fetchWithTrustedRedirects(manifestUrl, {
    method: "GET",
    headers: mergedHeaders,
    fetchImpl,
    trustedHosts: trustedHosts ?? allowedRedirectHosts,
    maxRedirects,
    timeoutMs,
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
  const useCache =
    spawnSync === defaultSpawnSync && typeof execPath === "string";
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
  if (
    process.platform !== "darwin" ||
    typeof execPath !== "string" ||
    !execPath
  ) {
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
  trustedHosts,
  allowedRedirectHosts,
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
  macInPlace = false,
  macUpdateDeps = {},
  rollbackDir = "",
  dataFormatMarkerPath = "",
  rollbackDeps = {},
}) {
  // Windows：只有 NSIS 安装版能更新（安装目录里有卸载程序）；开发运行、免安装 zip 不行。
  // macOS：打包好的 .app 还得带证书签名——adhoc 签名过不了 Squirrel 的 requirement 校验。
  const legacySupported = Boolean(
    isPackaged &&
      autoUpdater &&
      (platform === "win32"
        ? isInstalledBuild({ execPath, productName })
        : platform === "darwin"
          ? hasStableMacSignature({ execPath, spawnSync })
          : false),
  );
  const macInPlaceRequested = platform === "darwin" && macInPlace === true;
  let macSignatureStable = macInPlaceRequested
    ? hasStableMacSignature({ execPath, spawnSync })
    : false;
  let macBundle = macInPlaceRequested
    ? macUpdate.resolveMacAppBundle(execPath, { access: macUpdateDeps.access })
    : null;
  const startupFs = macUpdateDeps.fsImpl || fs;
  if (macInPlaceRequested && macBundle?.appPath) {
    try {
      const parentDir = path.dirname(macBundle.appPath);
      const baseName = path.basename(macBundle.appPath);
      const backups = startupFs
        .readdirSync(parentDir)
        .filter((name) => name.startsWith(`${baseName}.backup-`))
        .sort()
        .reverse();
      if (!startupFs.existsSync(macBundle.appPath) && backups.length > 0) {
        const restored = macUpdate.recoverInterruptedSwap({
          appPath: macBundle.appPath,
          backupPath: path.join(parentDir, backups[0]),
          fsImpl: startupFs,
        });
        if (restored) {
          macBundle = macUpdate.resolveMacAppBundle(execPath, {
            access: macUpdateDeps.access,
          });
          macSignatureStable = hasStableMacSignature({ execPath, spawnSync });
        }
      }
    } catch {}
  }
  let macDisabledReason = "";
  let macDisabledMessage = "";
  if (macInPlaceRequested) {
    if (!isPackaged) {
      macDisabledReason = "not-packaged";
      macDisabledMessage = "当前为开发运行，未启用 macOS 原地自动更新。";
    } else if (!macSignatureStable) {
      macDisabledReason = "unsigned";
      macDisabledMessage =
        "当前 macOS 构建未使用开发者证书签名，自动更新已安全禁用，请手动下载安装。";
    } else if (!macBundle?.eligible) {
      macDisabledReason = macBundle?.reason || "not-bundle";
      macDisabledMessage =
        "当前应用不在可写的 .app 安装目录中，自动更新已安全禁用，请手动下载安装。";
    } else if (!feedUrl) {
      macDisabledReason = "unconfigured";
      macDisabledMessage = "未配置更新源，macOS 自动更新已禁用。";
    }
  }
  const macInPlaceActive = macInPlaceRequested && !macDisabledReason;
  const supported = macInPlaceRequested ? macInPlaceActive : legacySupported;
  const macRunCommand = macUpdateDeps.runCommand || macUpdate.defaultRunCommand;
  const macReadPlist =
    macUpdateDeps.readPlist ||
    ((plistPath) =>
      macUpdate.defaultReadPlist(plistPath, { runCommand: macRunCommand }));
  const macVerifyCodesign =
    macUpdateDeps.verifyCodesign ||
    ((args) =>
      macUpdate.defaultVerifyCodesign({ ...args, runCommand: macRunCommand }));
  const macFs = macUpdateDeps.fsImpl || fs;
  const rollbackFs = rollbackDeps.fsImpl || macFs;
  const rollbackRunCommand = rollbackDeps.runCommand || macRunCommand;
  const rollbackReadPlist = rollbackDeps.readPlist || macReadPlist;
  const rollbackVerifyCodesign =
    rollbackDeps.verifyCodesign || macVerifyCodesign;
  const rollbackArchiveApp =
    rollbackDeps.archiveApp ||
    ((args) =>
      macUpdate.archiveAppBundle({ ...args, runCommand: rollbackRunCommand }));
  const rollbackExtractArchive =
    rollbackDeps.extract ||
    ((args) =>
      macUpdate.extractAppArchive({ ...args, runCommand: rollbackRunCommand }));
  const rollbackEnabled = Boolean(macInPlaceActive && rollbackDir);
  let macStaged = null;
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
  const configuredTrustedHosts = Array.isArray(trustedHosts)
    ? trustedHosts
    : Array.isArray(allowedRedirectHosts)
      ? allowedRedirectHosts
      : [];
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
      : (url) =>
          defaultFetchManifest(url, {
            platform,
            fetchImpl,
            trustedHosts: configuredTrustedHosts,
          });
  let activeFeed = feedUrl || "";
  const state = { supported, status: "idle", feedUrl: activeFeed };
  if (updateKeys) state.signing = signing;
  if (macInPlaceRequested) {
    state.macInPlace = true;
    if (macDisabledReason) {
      state.disabledReason = macDisabledReason;
      state.disabledMessage = macDisabledMessage;
    }
  }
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
    if (!state.disabledReason) delete state.disabledReason;
    if (!state.disabledMessage) delete state.disabledMessage;
    if (!state.macUpdateDisabled) delete state.macUpdateDisabled;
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

  if (supported && !macInPlaceActive) {
    // 传入 clientHash 时先检查清单指纹再决定要不要下安装包：PC 代码没变的版本留给网页「点此刷新」通道。
    autoUpdater.autoDownload = !gateByClient;
    // 验签时退出安装由 installOnQuit 负责：electron-updater 在 update-downloaded 之后才挂退出安装，那时还没验完。
    autoUpdater.autoInstallOnAppQuit = !signing;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    if (logger) autoUpdater.logger = logger;
    if (
      autoUpdater.httpExecutor &&
      typeof autoUpdater.httpExecutor === "object"
    ) {
      guardHttpExecutorRedirects(autoUpdater.httpExecutor, {
        getFeedUrl: () => activeFeed,
        trustedHosts: configuredTrustedHosts,
      });
    }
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
      if (activeFeed) {
        try {
          validateManifestArtifactUrls(info, activeFeed, {
            trustedHosts: configuredTrustedHosts,
          });
        } catch (error) {
          logger?.warn?.(
            `更新清单安装包地址未通过安全校验（${error?.code || "ERR"}）：${error?.message || error}`,
          );
          handleAutoUpdaterError(error);
          return;
        }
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
      if (Number.isFinite(progress?.transferred) && progress.transferred >= 0) {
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

  function resolveMacArtifact(info) {
    const baseStr = String(activeFeed || "").endsWith("/")
      ? String(activeFeed)
      : `${activeFeed}/`;
    const candidates = [];
    if (typeof info?.path === "string" && info.path.trim()) {
      candidates.push(info.path.trim());
    }
    if (Array.isArray(info?.files)) {
      for (const file of info.files) {
        if (typeof file?.url === "string" && file.url.trim()) {
          candidates.push(file.url.trim());
        }
      }
    }
    for (const candidate of candidates) {
      try {
        const resolved = new URL(candidate, baseStr);
        const name = decodeURIComponent(path.posix.basename(resolved.pathname));
        if (!macUpdate.isSafeSingleName(name)) continue;
        return { url: resolved.toString(), name };
      } catch {}
    }
    return null;
  }

  async function fetchMacSumsText() {
    const baseStr = String(activeFeed || "").endsWith("/")
      ? String(activeFeed)
      : `${activeFeed}/`;
    for (const name of macUpdate.SHA256SUMS_NAMES) {
      const url = new URL(name, baseStr).toString();
      const response = await fetchWithTrustedRedirects(url, {
        method: "GET",
        headers: { Accept: "text/plain, */*" },
        fetchImpl,
        trustedHosts: configuredTrustedHosts,
        timeoutMs: UPDATE_FETCH_TIMEOUT_MS,
      });
      if (response?.status === 404) continue;
      if (!response?.ok) {
        throw new macUpdate.MacUpdateError(
          "ERR_SUMS",
          `下载 ${name} 失败（HTTP ${response?.status || 0}）`,
        );
      }
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > macUpdate.MAX_SHA256SUMS_BYTES) {
        throw new macUpdate.MacUpdateError("ERR_SUMS", `${name} 体积超过安全上限`);
      }
      return { name, text };
    }
    return null;
  }

  function cleanupMacStaging(stagingRoot) {
    if (!stagingRoot) return;
    try {
      macFs.rmSync(stagingRoot, { recursive: true, force: true });
    } catch {}
  }

  async function checkMacInPlace() {
    if (checking) return checking;
    lastCheckAt = now().getTime();
    checking = (async () => {
      let stagingRoot = "";
      let feedVersion = "";
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          set({ status: "checking", manualInstall: false });
          const info = await loadManifest(activeFeed);
          feedVersion =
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

          validateManifestArtifactUrls(info, activeFeed, {
            trustedHosts: configuredTrustedHosts,
          });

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
              `远端版本 ${feedVersion} 客户端指纹未变（${clientHash}），跳过 macOS 原地更新，由网页刷新生效`,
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
          if (
            macStaged &&
            macStaged.version === feedVersion &&
            state.status === "downloaded"
          ) {
            set({ checkedAt: now().toISOString() });
            return { ...state };
          }
          if (macStaged && macStaged.version !== feedVersion) {
            cleanupMacStaging(macStaged.stagingRoot);
            macStaged = null;
          }
          const artifact = resolveMacArtifact(info);
          if (!artifact) {
            throw new macUpdate.MacUpdateError(
              "ERR_MANIFEST",
              "更新清单缺少有效的 macOS 安装包地址",
            );
          }
          const sums = await fetchMacSumsText();
          const expectedHash = sums
            ? macUpdate.findSha256ForFile(sums.text, artifact.name)
            : "";
          if (!expectedHash) {
            const reason = sums ? "sha256sums-missing-entry" : "sha256sums-missing";
            const message = sums
              ? `更新源 ${sums.name} 未列出 ${artifact.name}，已安全禁用原地更新，请手动下载安装。`
              : "更新源未提供 SHA256SUMS，已安全禁用原地更新，请手动下载安装。";
            logger?.warn?.(message);
            set({
              status: "available",
              version: feedVersion,
              manualInstall: true,
              fullInstall,
              macUpdateDisabled: reason,
              disabledReason: reason,
              disabledMessage: message,
              checkedAt: now().toISOString(),
            });
            if (feedVersion !== lastAvailableVersion) {
              lastAvailableVersion = feedVersion;
              onAvailable?.(feedVersion, {
                manualInstall: true,
                fullInstall,
                reason,
              });
            }
            return { ...state };
          }

          set({
            status: "downloading",
            version: feedVersion,
            percent: 0,
            connecting: true,
            fullInstall,
            manualInstall: false,
            macUpdateDisabled: undefined,
            disabledReason: undefined,
            disabledMessage: undefined,
          });
          if (feedVersion !== lastAvailableVersion) {
            lastAvailableVersion = feedVersion;
            onAvailable?.(feedVersion, { manualInstall: false, fullInstall });
          }

          const parentDir = path.dirname(macBundle.appPath);
          stagingRoot = path.join(
            parentDir,
            `.chisabot-update-${process.pid}-${Date.now().toString(36)}`,
          );
          const stageDir = path.join(stagingRoot, "stage");
          macFs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
          const partPath = path.join(stageDir, `${artifact.name}.part`);
          const zipPath = path.join(stageDir, artifact.name);

          const response = await fetchWithTrustedRedirects(artifact.url, {
            method: "GET",
            headers: { Accept: "application/octet-stream" },
            fetchImpl,
            trustedHosts: configuredTrustedHosts,
            timeoutMs: 0,
          });
          if (!response?.ok) {
            throw new macUpdate.MacUpdateError(
              "ERR_DOWNLOAD",
              `下载更新包失败（HTTP ${response?.status || 0}）`,
            );
          }
          const actualHash = await macUpdate.streamToFileWithSha256(
            response,
            partPath,
            {
              fsImpl: macFs,
              onProgress: (progress) => {
                set({
                  status: "downloading",
                  connecting: false,
                  percent: progress.percent,
                  transferred: progress.transferred,
                  total: progress.total,
                });
              },
            },
          );
          const expectedBuf = Buffer.from(expectedHash, "hex");
          const actualBuf = Buffer.from(actualHash, "hex");
          if (
            expectedBuf.length !== actualBuf.length ||
            !crypto.timingSafeEqual(expectedBuf, actualBuf)
          ) {
            throw new macUpdate.MacUpdateError(
              "ERR_SHA256",
              `更新包 SHA-256 校验失败（${artifact.name}），已拒绝安装`,
            );
          }
          macFs.renameSync(partPath, zipPath);

          const extractDir = path.join(stageDir, "extracted");
          macFs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
          if (typeof macUpdateDeps.extract === "function") {
            await macUpdateDeps.extract({
              zipPath,
              extractDir,
              runCommand: macRunCommand,
            });
          } else {
            const extracted = macRunCommand("/usr/bin/ditto", [
              "-x",
              "-k",
              "--noqtn",
              zipPath,
              extractDir,
            ]);
            if (extracted?.status !== 0) {
              throw new macUpdate.MacUpdateError(
                "ERR_EXTRACT",
                `ditto 解压失败：${String(extracted?.stderr || extracted?.error || "").trim().slice(0, 200)}`,
              );
            }
          }
          try {
            macFs.rmSync(zipPath, { force: true });
          } catch {}

          let expectedBundleId = "";
          try {
            const currentPlist = macReadPlist(
              path.join(macBundle.appPath, "Contents", "Info.plist"),
            );
            expectedBundleId = String(currentPlist?.CFBundleIdentifier || "");
          } catch (error) {
            logger?.warn?.(
              `读取当前应用 Info.plist 失败，继续校验版本与签名：${cleanMessage(error)}`,
            );
          }
          const verified = macUpdate.verifyExtractedBundle({
            extractDir,
            expectedVersion: feedVersion,
            expectedBundleId,
            readPlist: macReadPlist,
            verifyCodesign: macVerifyCodesign,
            runCommand: macRunCommand,
            fsImpl: macFs,
            currentApp: macBundle.appPath,
          });

          macStaged = {
            version: feedVersion,
            appPath: verified.appPath,
            stagingRoot,
            fullInstall,
          };
          set({
            status: "downloaded",
            version: feedVersion,
            fullInstall,
            manualInstall: false,
            macUpdateDisabled: undefined,
            disabledReason: undefined,
            disabledMessage: undefined,
            checkedAt: now().toISOString(),
          });
          onDownloaded?.(feedVersion);
          return { ...state };
        }
        return { ...state };
      } catch (error) {
        cleanupMacStaging(stagingRoot);
        const code = error?.code || "ERR";
        const reason =
          error instanceof macUpdate.MacUpdateError
            ? error.message
            : cleanMessage(error);
        if (!feedVersion || lastAvailableVersion === feedVersion) {
          lastAvailableVersion = "";
        }
        logger?.warn?.(
          `macOS 原地更新失败（${code}）：${feedVersion || ""} ${reason}`,
        );
        set({
          status: "error",
          version: undefined,
          error: reason,
          fullInstall: false,
          manualInstall: false,
          checkedAt: now().toISOString(),
        });
        onRejected?.({ version: feedVersion, code, reason });
        return { ...state };
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  function readMacBundleIdentity(appPath) {
    try {
      const plist = rollbackReadPlist(
        path.join(appPath, "Contents", "Info.plist"),
      );
      return {
        version: String(plist?.CFBundleShortVersionString || "")
          .trim()
          .replace(/^v/i, ""),
        bundleId: String(plist?.CFBundleIdentifier || ""),
      };
    } catch {
      return { version: "", bundleId: "" };
    }
  }

  function rollbackStatus() {
    if (!rollbackEnabled) return { available: false };
    let pending;
    try {
      pending = updateRollback.readPendingRollback({
        rollbackDir,
        fsImpl: rollbackFs,
      });
    } catch (error) {
      return {
        available: false,
        code: error?.code || "ERR_ROLLBACK_MANIFEST",
        reason: cleanMessage(error),
      };
    }
    if (!pending) return { available: false };
    const target = pending.manifest;
    if (currentVersion && target.version === currentVersion) {
      return {
        available: false,
        code: "ERR_ROLLBACK_STALE",
        reason: "回退目标与当前版本相同",
      };
    }
    try {
      updateRollback.verifyManifestSignature(target, updateKeys?.keys);
    } catch (error) {
      return {
        available: false,
        code: error?.code || "ERR_ROLLBACK_SIGNATURE",
        reason: cleanMessage(error),
      };
    }
    let compatibility;
    try {
      compatibility = updateRollback.inspectDataFormatCompatibility({
        markerPath: dataFormatMarkerPath,
        manifestDataFormat: target.dataFormat,
        targetVersion: target.version,
        fsImpl: rollbackFs,
      });
    } catch (error) {
      compatibility = {
        compatible: false,
        code: error?.code || "ERR_DATA_FORMAT",
        currentFormat: null,
        targetReads: target.dataFormat?.reads ?? null,
        reason: cleanMessage(error),
        dataDir: error?.details?.dataDir || "",
      };
    }
    return {
      available: true,
      version: target.version,
      bundleId: target.bundleId || "",
      createdAt: target.createdAt,
      compatible: compatibility.compatible,
      currentFormat: compatibility.currentFormat,
      targetReads: compatibility.targetReads,
      reason: compatibility.reason || "",
      code: compatibility.code || "",
      dataDir: compatibility.dataDir || "",
    };
  }

  function installMacInPlace({ relaunch }) {
    if (!macInPlaceActive || !macStaged || installing) return false;
    if (state.status !== "downloaded") return false;
    installing = true;
    const staged = macStaged;
    let stagedRollback = null;
    try {
      if (rollbackEnabled) {
        const identity = readMacBundleIdentity(macBundle.appPath);
        const archiveVersion = identity.version || currentVersion;
        stagedRollback = updateRollback.stageRollbackPayload({
          rollbackDir,
          appPath: macBundle.appPath,
          version: archiveVersion,
          bundleId: identity.bundleId,
          dataFormat: updateRollback.readAppBundleDataFormat(
            macBundle.appPath,
            {
              fsImpl: rollbackFs,
            },
          ),
          archiveApp: rollbackArchiveApp,
          fsImpl: rollbackFs,
          runCommand: rollbackRunCommand,
          now,
        });
      }
      const backupPath = `${macBundle.appPath}.backup-${Date.now().toString(36)}`;
      macUpdate.swapAppBundle({
        appPath: macBundle.appPath,
        stagedApp: staged.appPath,
        backupPath,
        fsImpl: macFs,
        runCommand: macRunCommand,
        atomicReplace: macUpdateDeps.atomicReplace,
        platform,
        verifySwapped: macUpdateDeps.verifySwapped,
      });
      if (stagedRollback) {
        try {
          updateRollback.publishRollbackPayload({
            rollbackDir,
            manifest: stagedRollback.manifest,
            fsImpl: rollbackFs,
          });
        } catch (error) {
          logger?.warn?.(
            `发布回退载荷失败（${error?.code || "ERR"}）：${error?.message || error}`,
          );
          updateRollback.discardStagedRollback({
            rollbackDir,
            releaseDir: stagedRollback.releaseDir,
            fsImpl: rollbackFs,
          });
        }
        stagedRollback = null;
      }
      cleanupMacStaging(staged.stagingRoot);
      macStaged = null;
      if (relaunch) {
        if (typeof macUpdateDeps.relaunch === "function") {
          macUpdateDeps.relaunch(macBundle.appPath);
        } else {
          spawn("/usr/bin/open", ["-n", macBundle.appPath]);
        }
        quitApp();
      }
      return true;
    } catch (error) {
      if (stagedRollback) {
        updateRollback.discardStagedRollback({
          rollbackDir,
          releaseDir: stagedRollback.releaseDir,
          fsImpl: rollbackFs,
        });
      }
      installing = false;
      const code = error?.code || "ERR_SWAP";
      const reason = error?.message || String(error);
      logger?.warn?.(`macOS 原地更新安装失败（${code}）：${reason}`);
      set({
        status: "error",
        error: reason,
        manualInstall: false,
        checkedAt: now().toISOString(),
      });
      onRejected?.({ version: staged.version, code, reason });
      return false;
    }
  }

  /**
   * 显式回退：只有 confirmed === true 才允许执行。先校验回退载荷哈希（常量时间）、解压并核验
   * Info.plist/codesign、确认当前数据格式能被旧版本读取，最后才原子替换；失败时当前应用保持不变。
   * 普通退出路径不调用本函数。
   */
  async function rollback({ confirmed = false, relaunch = true } = {}) {
    if (confirmed !== true) {
      return {
        ok: false,
        code: "ERR_ROLLBACK_CONFIRM",
        reason: "回退必须由用户显式确认后才会执行。",
      };
    }
    if (!rollbackEnabled) {
      return {
        ok: false,
        code: "ERR_ROLLBACK_UNSUPPORTED",
        reason: "当前平台或安装方式不支持安全回退。",
      };
    }
    let pending;
    try {
      pending = updateRollback.readPendingRollback({
        rollbackDir,
        fsImpl: rollbackFs,
      });
    } catch (error) {
      return {
        ok: false,
        code: error?.code || "ERR_ROLLBACK_MANIFEST",
        reason: cleanMessage(error),
        details: error?.details || {},
      };
    }
    if (!pending) {
      return {
        ok: false,
        code: "ERR_ROLLBACK_MISSING",
        reason: "没有可用的回退载荷。",
      };
    }
    const target = pending.manifest;
    if (currentVersion && target.version === currentVersion) {
      return {
        ok: false,
        code: "ERR_ROLLBACK_STALE",
        reason: "回退目标与当前版本相同，已取消。",
      };
    }
    const failRollback = (error, fallbackCode = "ERR_ROLLBACK") => {
      const code = error?.code || fallbackCode;
      const reason = error?.message || String(error);
      logger?.warn?.(`macOS 回退受阻（${code}）：${reason}`);
      onRejected?.({ version: target.version, code, reason });
      return { ok: false, code, reason, details: error?.details || {} };
    };
    try {
      updateRollback.verifyManifestSignature(target, updateKeys?.keys);
    } catch (error) {
      return failRollback(error, "ERR_ROLLBACK_SIGNATURE");
    }
    try {
      updateRollback.verifyArchiveSha256({
        archivePath: pending.archivePath,
        expectedSha256: target.sha256,
        fsImpl: rollbackFs,
      });
    } catch (error) {
      return failRollback(error, "ERR_ROLLBACK_HASH");
    }
    const extractDir = path.join(
      path.dirname(macBundle.appPath),
      `.chisabot-rollback-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      "extracted",
    );
    const stagingRoot = path.dirname(extractDir);
    let swapped = false;
    try {
      rollbackFs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      await rollbackExtractArchive({
        archivePath: pending.archivePath,
        extractDir,
        runCommand: rollbackRunCommand,
      });
      const currentIdentity = readMacBundleIdentity(macBundle.appPath);
      const expectedBundleId = target.bundleId || currentIdentity.bundleId;
      const verified = macUpdate.verifyExtractedBundle({
        extractDir,
        expectedVersion: target.version,
        expectedBundleId,
        readPlist: rollbackReadPlist,
        verifyCodesign: rollbackVerifyCodesign,
        runCommand: rollbackRunCommand,
        fsImpl: rollbackFs,
        currentApp: macBundle.appPath,
      });
      const bundledDataFormat = updateRollback.readAppBundleDataFormat(
        verified.appPath,
        { fsImpl: rollbackFs },
      );
      const targetReads = bundledDataFormat?.reads;
      updateRollback.checkDataFormatCompatibility({
        markerPath: dataFormatMarkerPath,
        targetReads,
        targetVersion: target.version,
        fsImpl: rollbackFs,
      });
      const backupPath = `${macBundle.appPath}.backup-rollback-${Date.now().toString(36)}`;
      macUpdate.swapAppBundle({
        appPath: macBundle.appPath,
        stagedApp: verified.appPath,
        backupPath,
        fsImpl: rollbackFs,
        runCommand: rollbackRunCommand,
        atomicReplace: macUpdateDeps.atomicReplace,
        platform,
        verifySwapped: macUpdateDeps.verifySwapped,
      });
      swapped = true;
      try {
        updateRollback.clearPendingRollback({
          rollbackDir,
          fsImpl: rollbackFs,
        });
      } catch (error) {
        logger?.warn?.(`清理已消费的回退记录失败：${error?.message || error}`);
      }
      cleanupMacStaging(stagingRoot);
      if (macStaged) {
        cleanupMacStaging(macStaged.stagingRoot);
        macStaged = null;
      }
      if (relaunch) {
        if (typeof macUpdateDeps.relaunch === "function") {
          macUpdateDeps.relaunch(macBundle.appPath);
        } else {
          spawn("/usr/bin/open", ["-n", macBundle.appPath]);
        }
        quitApp();
      }
      return { ok: true, version: target.version };
    } catch (error) {
      if (!swapped) cleanupMacStaging(stagingRoot);
      return failRollback(error, "ERR_ROLLBACK");
    }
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

          validateManifestArtifactUrls(info, activeFeed, {
            trustedHosts: configuredTrustedHosts,
          });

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
            onAvailable?.(feedVersion, {
              manualInstall: true,
              fullInstall,
              ...(macDisabledReason ? { reason: macDisabledReason } : {}),
            });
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
    if (macInPlaceActive) return checkMacInPlace();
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
    if (macInPlaceActive) return installMacInPlace({ relaunch: true });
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
    // 普通退出只安装已下载并通过校验的新版本；回退载荷永远不会在这里被交换，只能由 rollback({ confirmed: true }) 触发。
    if (macInPlaceActive) return installMacInPlace({ relaunch: false });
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
    rollbackStatus,
    rollback,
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
  UpdateRedirectError,
  validateUpdateRedirect,
  stripSensitiveRedirectHeaders,
  fetchWithTrustedRedirects,
  defaultFetchManifest,
  guardHttpExecutorRedirects,
  DEFAULT_TRUSTED_UPDATE_HOSTS,
  MAX_UPDATE_REDIRECTS,
  FIRST_CHECK_MS,
  INTERVAL_MS,
  DEFAULT_PUSH_GAP_MS,
  DEFAULT_WAKE_GAP_MS,
};

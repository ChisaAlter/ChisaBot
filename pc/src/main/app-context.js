"use strict";
/**
 * Electron 主进程显式共享上下文（appContext）：
 * 集中收敛跨模块共享状态、懒加载模块句柄、Session 分区/出口策略、系统代理与统一网络探活。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const PARTITION = "persist:chisabot";
const APP_USER_MODEL_ID = "cn.ayase.chisabot.pc";
const DEEP_LINK_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const SESSION_PROBE_TIMEOUT_MS = 6000;

function isLoopbackUrl(rawUrl) {
  try {
    const host = new URL(String(rawUrl)).hostname.toLowerCase();
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]"
    );
  } catch {
    return false;
  }
}

function formatProbeOfflineReason(error, timeoutSec = 6) {
  const name = String(error?.name || "");
  const code = String(error?.code || error?.cause?.code || "");
  const message = String(error?.message || "").trim();
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    code === "ETIMEDOUT" ||
    /超时|timed?\s*out/i.test(message)
  ) {
    return `聊天页面请求超时（${timeoutSec} 秒无响应）。`;
  }
  if (error?.kind === "cert" || error?.kind === "server") {
    return message || "服务器暂时不可用。";
  }
  if (message) return message;
  return "无法连接到当前服务器，请检查网络或切换运行环境。";
}

function createAppContext({
  electron,
  deps,
  build,
  frame,
  windowIcon,
  shellHash,
  clientHash,
  rootDir,
}) {
  const { app, session, net, systemPreferences } = electron;
  const { createPermissionPolicy } = require("./permission-policy");
  const { createStorageFlushController } = require("../storage-flush");
  const {
    pkg,
    desktopPrefs,
    hasControlChar,
    parseProxyList,
    describeProxy,
    createProxyAgent,
    createAgentFetch,
    auth,
    createDiagnosticsRingBuffer,
  } = deps;

  const ASSETS = path.join(rootDir, "..", "assets");
  const UI = path.join(rootDir, "ui");
  const UI_URL = pathToFileURL(UI).href;

  // 重型桥接与节点模块按需懒加载，缩短冷启动首屏路径。
  const lazyCache = new Map();
  const lazyRequire = (key, modPath) => {
    if (!lazyCache.has(key)) lazyCache.set(key, require(modPath));
    return lazyCache.get(key);
  };

  let winPsHelperMod = null;
  let accessibilityBridgeInstance = null;
  let browserBridgeInstance = null;

  const configuredPartitions = new Set();
  let permissionPolicy = null;
  let activeEgressPolicy = null;
  let cachedEgressOrigin = "";
  let cachedEgressDomainsKey = "\0__uninit__";

  let cachedServerUrlRaw = "";
  let cachedServerOriginValue = "";

  const proxyAgents = new Map();

  const ctx = {
    electron,
    deps,
    pkg,
    APP_USER_MODEL_ID,
    PARTITION,
    ASSETS,
    UI,
    UI_URL,
    ROOT_DIR: rootDir,
    BUILD: build,
    FRAME: frame,
    WINDOW_ICON: windowIcon,
    SHELL_HASH: shellHash,
    CLIENT_HASH: clientHash,
    HIDDEN: process.argv.includes("--hidden"),

    // 运行时共享可变状态
    config: null,
    agent: null,
    activeAgentRuntime: null,
    localServerManager: null,
    sshTunnelManager: null,
    activeVpsDeploy: null,
    localWeb: null,
    updater: null,
    updateWindow: null,
    tray: null,
    windows: { login: null, chat: null, settings: null, vpsWizard: null, quickAsk: null },
    approvalQueue: [],
    approvalWindow: null,
    currentApproval: null,
    confirmQueue: [],
    confirmCurrent: null,
    confirmWindow: null,
    pendingDeepLink: null,
    pendingQuickAskPrompt: null,
    chatDomReady: false,
    chatOffline: false,
    chatRetryTimer: null,
    chatRetry: null,
    lastWebPath: "/",
    profileSwitchEpoch: 0,
    lastOfflineInfo: null,
    prewarmedChatWindow: null,
    activeChatBoundsTracker: null,
    agentDetail: "",
    enrollIssue: "",
    enrollRetryTimer: null,
    enrolling: null,
    enrollingOpts: null,
    proxyRoute: "",
    quitting: false,
    configuredPartitions,
    diagnosticsLog: createDiagnosticsRingBuffer(),

    // 子模块装配点（由 main.js 注入）
    windowManager: null,
    trayController: null,
    profileOrchestrator: null,
    updateController: null,
    shellShortcuts: null,
    quickAskShortcut: null,

    // 懒加载模块访问器
    getNodeAgentMod: () => lazyRequire("nodeAgent", "../agent/core"),
    getOpsMod: () => lazyRequire("ops", "../agent/ops"),
    getAgentRuntimeMod: () =>
      lazyRequire("agentRuntime", "../agent-runtime/attach"),
    getUpdaterMod: () => lazyRequire("updater", "../updater"),
    getUpdatePlacementMod: () =>
      lazyRequire("updatePlacement", "../update-placement"),
    getLocalServerMod: () =>
      lazyRequire("localServer", "../local-server/manager"),
    getSshTunnelMod: () => lazyRequire("sshTunnel", "../vps/ssh-tunnel"),
    getSshDeployerMod: () => lazyRequire("sshDeployer", "../vps/ssh-deployer"),
    getMigratorMod: () => lazyRequire("migrator", "../vps/migrator"),

    disposeResidentWinHelper(opts = {}) {
      if (!winPsHelperMod) {
        try {
          const resolved = require.resolve("../agent/win-ps-helper");
          winPsHelperMod = require.cache[resolved]?.exports || null;
        } catch {
          winPsHelperMod = null;
        }
      }
      winPsHelperMod?.disposeSharedWinPsHelper?.({
        sync: true,
        permanent: true,
        ...opts,
      });
    },

    getAccessibilityBridge() {
      if (!accessibilityBridgeInstance) {
        const { createAccessibilityBridge } = require("../accessibility-bridge");
        accessibilityBridgeInstance = createAccessibilityBridge();
      }
      return accessibilityBridgeInstance;
    },

    getBrowserBridge() {
      if (!browserBridgeInstance) {
        const { createDesktopBrowserBridgeClient } = require("../browser-bridge");
        browserBridgeInstance = createDesktopBrowserBridgeClient({
          getGrantedScopes: () =>
            Array.isArray(ctx.agent?.device?.grantedScopes)
              ? ctx.agent.device.grantedScopes
              : [],
          confirmApproval: (req) =>
            ctx.windowManager.confirmLocal({
              title:
                req.kind === "passkey_forward"
                  ? "允许本机通行密钥验证？"
                  : "允许导入单域名登录态？",
              description:
                req.kind === "passkey_forward"
                  ? `云端浏览器请求在本机完成 ${req.origin}（rpId: ${req.rpId}）的通行密钥 ${req.ceremonyKind} 操作。`
                  : `云端浏览器请求从「${req.profileLabel}」导入 ${req.origin} 的登录 Cookie（仅限该单一域名）。`,
              confirmLabel: "允许本次",
            }),
          log: (entry) => ctx.diagnosticsLog.record(entry),
        });
      }
      return browserBridgeInstance;
    },

    parseDeepLinkUrl(rawUrl) {
      if (typeof rawUrl !== "string") return null;
      const trimmed = rawUrl.trim();
      if (!trimmed || trimmed.length > 2048 || hasControlChar(trimmed)) {
        return null;
      }
      let url;
      try {
        url = new URL(trimmed);
      } catch {
        return null;
      }
      if (url.protocol.toLowerCase() !== "chisabot:") return null;
      if (url.username || url.password || url.hash) return null;

      const host = url.hostname.toLowerCase();
      const segments = url.pathname.split("/").filter(Boolean);
      if (segments.length !== 1) return null;
      let id;
      try {
        id = decodeURIComponent(segments[0]);
      } catch {
        return null;
      }
      if (!DEEP_LINK_ID_RE.test(id) || id === "." || id === "..") return null;

      if (host === "agent") {
        if (url.search) return null;
        return {
          kind: "agent",
          agentId: id,
          pathname: `/channel/new?agent=${encodeURIComponent(id)}`,
          raw: trimmed,
        };
      }
      if (host === "channel") {
        const agentParam = url.searchParams.get("agent")?.trim() || "";
        if (agentParam && !DEEP_LINK_ID_RE.test(agentParam)) return null;
        return {
          kind: "channel",
          channelId: id,
          ...(agentParam ? { agentId: agentParam } : {}),
          pathname: `/channel/${encodeURIComponent(id)}`,
          raw: trimmed,
        };
      }
      return null;
    },

    extractDeepLinkFromArgv(argv) {
      if (!Array.isArray(argv)) return null;
      for (const arg of argv) {
        if (typeof arg === "string" && /^chisabot:\/\//i.test(arg.trim())) {
          const parsed = ctx.parseDeepLinkUrl(arg);
          if (parsed) return parsed;
        }
      }
      return null;
    },

    partitionForProfile(profile) {
      if (!profile) return PARTITION;
      if (profile.kind === "local") return "persist:chisabot-local";
      if (profile.legacyPartition === true) return PARTITION;
      const safeId = String(profile.id || "")
        .replace(/[^A-Za-z0-9_-]/g, "_")
        .slice(0, 64);
      return safeId ? `persist:chisabot-p-${safeId}` : PARTITION;
    },

    activePartition() {
      const profile =
        typeof ctx.config?.getActiveProfile === "function"
          ? ctx.config.getActiveProfile()
          : null;
      return ctx.partitionForProfile(profile);
    },

    hasConfiguredEnvironment() {
      const active = ctx.config?.getActiveProfile?.();
      if (active) return true;
      return Boolean(ctx.config?.peek?.().serverUrl);
    },

    serverOrigin() {
      const activeProfile =
        typeof ctx.config?.getActiveProfile === "function"
          ? ctx.config.getActiveProfile()
          : null;
      if (activeProfile?.kind === "local") {
        return ctx.localServerManager ? ctx.localServerManager.getOrigin() : "";
      }
      if (activeProfile?.kind === "cloud-ssh") {
        return ctx.sshTunnelManager
          ? ctx.sshTunnelManager.localOrigin(activeProfile.id) || ""
          : "";
      }
      const raw =
        activeProfile?.serverUrl ||
        (ctx.config?.peek
          ? ctx.config.peek().serverUrl
          : ctx.config?.get?.()?.serverUrl) ||
        "";
      if (raw === cachedServerUrlRaw) return cachedServerOriginValue;
      cachedServerUrlRaw = raw;
      try {
        cachedServerOriginValue = raw ? new URL(raw).origin : "";
      } catch {
        cachedServerOriginValue = "";
      }
      return cachedServerOriginValue;
    },

    isServerUrl(url) {
      try {
        return new URL(url).origin === ctx.serverOrigin();
      } catch {
        return false;
      }
    },

    refreshEgressPolicy() {
      if (!desktopPrefs) return;
      const origin = ctx.serverOrigin();
      const raw = ctx.config?.peek ? ctx.config.peek() : ctx.config?.get?.();
      const domains = Array.isArray(raw?.allowedEgressDomains)
        ? raw.allowedEgressDomains
        : [];
      const domainsKey = domains.join("\0");
      if (
        activeEgressPolicy &&
        origin === cachedEgressOrigin &&
        domainsKey === cachedEgressDomainsKey
      ) {
        return;
      }
      cachedEgressOrigin = origin;
      cachedEgressDomainsKey = domainsKey;
      activeEgressPolicy = desktopPrefs.compileEgressPolicy({
        serverOrigin: origin,
        allowedDomains: domains,
      });
    },

    ensureSessionConfigured(partition = ctx.activePartition()) {
      const part = partition || PARTITION;
      const ses = session.fromPartition(part);
      ctx.localWeb?.installSessionProtocol(ses);
      if (!configuredPartitions.has(part)) {
        configuredPartitions.add(part);
        if (!activeEgressPolicy) ctx.refreshEgressPolicy();
        ses.webRequest.onBeforeRequest((details, callback) => {
          const allowed = desktopPrefs.isEgressUrlAllowed(details.url, {
            policy: activeEgressPolicy,
          });
          callback({ cancel: !allowed });
        });
        if (!permissionPolicy) {
          permissionPolicy = createPermissionPolicy({
            getServerOrigin: () => ctx.serverOrigin(),
            askForMicrophone: async () => {
              if (process.platform !== "darwin") return true;
              try {
                return await systemPreferences.askForMediaAccess("microphone");
              } catch {
                return false;
              }
            },
          });
        }
        const policy = permissionPolicy;
        ses.setPermissionRequestHandler?.((webContents, permission, callback, details) => {
          const requestingUrl =
            details?.requestingUrl ||
            (typeof webContents?.getURL === "function" ? webContents.getURL() : "");
          policy
            .handleRequest({ permission, requestingUrl, mediaTypes: details?.mediaTypes })
            .then((allowed) => callback(allowed))
            .catch(() => callback(false));
        });
        ses.setPermissionCheckHandler?.((webContents, permission, requestingOrigin, details) => {
          const requestingUrl =
            details?.requestingUrl ||
            requestingOrigin ||
            (typeof webContents?.getURL === "function" ? webContents.getURL() : "");
          return policy.check({ permission, requestingUrl });
        });
      }
      try {
        if (ctx.config) {
          ses.setSpellCheckerEnabled?.(ctx.config.peek().spellcheck !== false);
        }
      } catch {}
      return ses;
    },

    isLoopbackUrl,
    formatProbeOfflineReason,

    /**
     * 崩溃安全的草稿落盘（localStorage flush）：周期性把已配置会话分区的存储写盘，
     * 崩溃 / 强杀时最多丢一个 flush 间隔内的输入，而不是 Chromium 默认的最长一分钟。
     */
    storageFlush: createStorageFlushController({
      session,
      resolvePartitions: () => [...configuredPartitions],
      diagnosticsLog: {
        record: (entry) => ctx.diagnosticsLog?.record?.(entry),
      },
    }),

    async proxyAgentFor(url) {
      if (isLoopbackUrl(url)) {
        ctx.proxyRoute = "直连（本机回环）";
        return undefined;
      }
      let answer = "DIRECT";
      try {
        answer = await session
          .fromPartition(ctx.activePartition())
          .resolveProxy(String(url));
      } catch (error) {
        ctx.diagnosticsLog.record({
          category: "network",
          level: "warn",
          event: "resolve_proxy_failed",
          message: String(error?.message || error || "resolveProxy failed"),
          detail: { url: String(url) },
        });
      }
      const secure = /^(https|wss):/i.test(String(url));
      const key = `${secure ? "s" : "p"}|${answer}`;
      if (!proxyAgents.has(key)) {
        if (proxyAgents.size >= 50) {
          const oldest = proxyAgents.keys().next().value;
          if (oldest !== undefined) proxyAgents.delete(oldest);
        }
        const list = parseProxyList(answer);
        proxyAgents.set(
          key,
          createProxyAgent(list, {
            secure,
            onRoute: (proxy) => {
              ctx.proxyRoute = describeProxy(proxy);
            },
          }),
        );
      }
      const proxyAgent = proxyAgents.get(key);
      if (!proxyAgent) ctx.proxyRoute = "直连";
      return proxyAgent;
    },

    loopbackFetch(input, init) {
      return net.fetch(input, init);
    },

    async cookieHeaderFor(origin, partition = ctx.activePartition()) {
      const cookies = await session
        .fromPartition(partition)
        .cookies.get({ url: `${origin}/` });
      return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    },

    async injectCookies(origin, cookies, partition = ctx.activePartition()) {
      const ses = session.fromPartition(partition);
      for (const cookie of cookies) {
        let expirationDate;
        if (cookie.maxAge > 0) {
          expirationDate = Math.floor(Date.now() / 1000) + cookie.maxAge;
        } else if (cookie.expires > Date.now()) {
          expirationDate = Math.floor(cookie.expires / 1000);
        }
        await ses.cookies.set({
          url: `${origin}/`,
          name: cookie.name,
          value: cookie.value,
          path: "/",
          secure: origin.startsWith("https:"),
          httpOnly: cookie.httpOnly !== false,
          sameSite: "lax",
          ...(expirationDate ? { expirationDate } : {}),
        });
      }
      await ses.cookies.flushStore();
    },

    /** 统一探活入口：同时服务于启动会话探活、本地服务健康检查与主窗口离线重连。 */
    async probeOrigin({
      origin = ctx.serverOrigin(),
      mode = "session",
      signal,
      timeoutMs = SESSION_PROBE_TIMEOUT_MS,
    } = {}) {
      if (!origin) return { status: "login", reachable: false, reason: "" };
      if (mode === "reachability") {
        const effectiveSignal = signal || AbortSignal.timeout(timeoutMs);
        const pathSuffix = isLoopbackUrl(origin) ? "/health" : "/";
        const method = isLoopbackUrl(origin) ? "GET" : "HEAD";
        const response = await net.fetch(`${origin}${pathSuffix}`, {
          method,
          cache: "no-store",
          signal: effectiveSignal,
        });
        const reachable = response.status < 500;
        return {
          status: reachable ? "ok" : "offline",
          reachable,
          reason: reachable ? "" : `服务器返回异常状态（${response.status}）。`,
        };
      }
      const activeProfile = ctx.config?.getActiveProfile?.();
      if (activeProfile?.kind === "local") {
        try {
          const res = await ctx.loopbackFetch(`${origin}/health`, {
            method: "GET",
            cache: "no-store",
            signal: signal || AbortSignal.timeout(3500),
          });
          return res.ok
            ? { status: "ok", reachable: true, reason: "" }
            : {
                status: "offline",
                reachable: false,
                reason: `内置本地服务返回异常状态（${res.status}）。`,
              };
        } catch (error) {
          return {
            status: "offline",
            reachable: false,
            reason: formatProbeOfflineReason(error, 4),
          };
        }
      }
      try {
        const cookieHeader = await ctx.cookieHeaderFor(origin);
        const [authOutcome] = await Promise.allSettled([
          auth.probe({
            fetchImpl: ctx.netFetch,
            serverUrl: origin,
            cookieHeader,
            timeoutMs,
          }),
          ctx.localWeb.probeVersion({
            origin,
            fetchImpl: ctx.netFetch,
            cookieHeader,
            timeoutMs: 3000,
          }),
        ]);
        if (authOutcome.status !== "fulfilled") {
          return {
            status: "offline",
            reachable: false,
            reason: formatProbeOfflineReason(
              authOutcome.reason,
              Math.round(timeoutMs / 1000),
            ),
          };
        }
        if (authOutcome.value.gateway && !authOutcome.value.authenticated) {
          return { status: "login", reachable: true, reason: "" };
        }
        return { status: "ok", reachable: true, reason: "" };
      } catch (error) {
        return {
          status: "offline",
          reachable: false,
          reason: formatProbeOfflineReason(error, Math.round(timeoutMs / 1000)),
        };
      }
    },

    async probeSessionDetail() {
      return ctx.probeOrigin({ mode: "session" });
    },

    async sessionStatus() {
      const detail = await ctx.probeSessionDetail();
      return detail.status;
    },

    clientInfo() {
      return {
        clientVersion: pkg.version,
        platform: process.platform,
        osVersion: `${os.type()} ${os.release()}${typeof os.version === "function" ? ` (${os.version()})` : ""}`,
        hostname: os.hostname(),
        arch: os.arch(),
      };
    },

    suggestedRoots() {
      const roots = [];
      for (const name of ["desktop", "documents", "downloads"]) {
        try {
          const dir = app.getPath(name);
          if (dir && fs.existsSync(dir)) roots.push(dir);
        } catch {}
      }
      return roots;
    },
  };

  ctx.netFetch = createAgentFetch((url) => ctx.proxyAgentFor(url.toString()), {
    directFetch: (input, init) => net.fetch(input, init),
  });

  return ctx;
}

module.exports = {
  APP_USER_MODEL_ID,
  PARTITION,
  SESSION_PROBE_TIMEOUT_MS,
  isLoopbackUrl,
  formatProbeOfflineReason,
  createAppContext,
};

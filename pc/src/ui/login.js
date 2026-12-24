"use strict";
/*
 * PC 本机启动器与云端登录页：
 *  - 默认落地页（无 notice 且未指定 mode=cloud）：提供「在本地直接使用（推荐）」「连接已有云端服务器」「一键部署新 VPS」与已保存环境快捷切换；
 *  - ?notice=expired|logout|switch 或 ?mode=cloud：直接展开云端服务器地址 + 账号 + 密码登录表单（保持既有交互与历史下拉完全一致）。
 */
(async () => {
  const I18N_MESSAGES = {
    "zh-CN": {
      "launcher.title": "欢迎使用 ChisaBot",
      "launcher.sub": "选择你的运行方式，随时可在设置中切换或迁移",
      "launcher.aria": "选择运行方式",
      "launcher.local.title": "在本地直接使用",
      "launcher.local.desc": "数据和密钥保存在这台电脑上。",
      "launcher.local.starting": "正在启动本地服务…",
      "launcher.cloud.title": "连接已有云端服务器",
      "launcher.cloud.desc": "用服务器地址和账号登录 ChisaBot。",
      "launcher.vps.title": "部署到新 VPS",
      "launcher.vps.desc": "通过 SSH 部署，支持 IP 隧道和 HTTPS 域名。",
      "launcher.saved": "已保存的环境",
      "offline.retry": "重试连接",
      "quickAsk.title": "有 1 条待发送的随手问",
      "quickAsk.sub": "登录或连接就绪后将自动带入聊天框，不在本页显示原文。",
      "quickAsk.discard": "丢弃",
      "cloud.back": "返回选择运行方式",
      "cloud.serverLabel": "服务器地址",
      "cloud.recentServers": "最近用过的服务器",
      "cloud.serverHint":
        "你在浏览器里打开 ChisaBot 的地址，会保存在这台设备上。",
      "cloud.userLabel": "账号",
      "cloud.passLabel": "密码",
      "cloud.showPassword": "显示",
      "cloud.showPasswordAria": "显示密码",
      "cloud.hidePassword": "隐藏",
      "cloud.hidePasswordAria": "隐藏密码",
      "cloud.remember": "记住登录",
      "cloud.rememberHint": "30 天内打开直接进入；不保存密码",
      "cloud.submit": "登录",
      "window.group": "窗口",
      "window.minimize": "最小化",
      "window.close": "关闭",
      "notice.expired": "登录已过期，请重新登录。",
      "notice.logout": "已退出登录。",
      "notice.switch": "输入要连接的服务器地址，然后登录。",
      "kind.local": "本地模式",
      "kind.cloud-https": "云端 HTTPS",
      "kind.cloud-ssh": "SSH 隧道",
      "quickAsk.mode.brief": "今日晨报",
      "quickAsk.mode.quote": "引用追问",
      "quickAsk.mode.prefill": "快捷提问",
      "local.error": "本地服务启动失败，请重试。",
      "local.migrating": "正在初始化本地数据库…",
      "local.ready": "本地服务已就绪，正在进入…",
      "local.starting": "正在启动本地服务…",
      "local.startFailed": "本地服务启动失败。",
      "offline.currentServer": "当前服务器",
      "offline.title": "暂时连不上 {target}",
      "offline.reasonFallback": "网络连接超时或服务器暂时不可用。",
      "offline.reasonPausedSuffix": " 本机已拒绝一切远程操作。",
      "offline.reasonSuffix": " 可直接点下方进入本地模式，或稍后重试。",
      "offline.resume": "已拒绝远程控制 · 解除",
      "offline.pause": "紧急停止远程控制",
      "offline.connecting": "连接中…",
      "offline.connected": "已连接",
      "offline.stillOffline": "仍连不上",
      "offline.stillOfflineError": "仍然连不上服务器。",
      "quickAsk.titleWithMode": "有 {count} 条待发送的随手问（{mode}）",
      "view.cloudTitle": "登录 ChisaBot",
      "view.launcherTitle": "欢迎使用 ChisaBot",
      "view.cloudSub": "连接到你的 ChisaBot 服务器",
      "view.launcherSub": "选择你的运行方式，随时可在设置中切换或迁移",
      "profile.retry": "重试连接",
      "profile.continue": "继续使用",
      "profile.switch": "切换进入",
      "profile.switchFailed": "切换环境失败，请重试。",
      "history.removed": "已从列表移除 {url}",
      "history.select": "选择服务器 {url}",
      "history.remove": "从列表移除 {url}",
      "history.removeTitle": "从列表移除",
      "submit.pending": "登录中…",
      "submit.success": "已登录",
      "submit.error": "登录失败",
      "error.invalidServerFormat":
        "[invalid] 服务器地址格式不对，例如 chisabot.example.com:8443",
      "error.serverRequired": "[invalid] 请填写服务器地址。",
      "error.credentialsRequired": "[auth] 请填写账号和密码。",
      "step.checkingServer": "正在检查服务器地址…",
      "step.verifyingAccount": "正在验证账号…",
      "step.entering": "正在进入…",
      "error.clientOnly": "这个页面只能在 ChisaBot 客户端里打开。",
    },
    en: {
      "launcher.title": "Welcome to ChisaBot",
      "launcher.sub":
        "Choose how to run ChisaBot. You can switch or migrate anytime in Settings.",
      "launcher.aria": "Choose how to run",
      "launcher.local.title": "Use locally",
      "launcher.local.desc": "Data and keys stay on this computer.",
      "launcher.local.starting": "Starting the local service…",
      "launcher.cloud.title": "Connect to an existing cloud server",
      "launcher.cloud.desc":
        "Sign in to ChisaBot with a server address and account.",
      "launcher.vps.title": "Deploy to a new VPS",
      "launcher.vps.desc":
        "Deploy over SSH, with IP tunnels and HTTPS domains.",
      "launcher.saved": "Saved environments",
      "offline.retry": "Retry connection",
      "quickAsk.title": "1 quick ask waiting to be sent",
      "quickAsk.sub":
        "It will be added to the chat automatically once you sign in or connect; its text is not shown on this page.",
      "quickAsk.discard": "Discard",
      "cloud.back": "Back to run options",
      "cloud.serverLabel": "Server address",
      "cloud.recentServers": "Recent servers",
      "cloud.serverHint":
        "The address you use to open ChisaBot in your browser is saved on this device.",
      "cloud.userLabel": "Account",
      "cloud.passLabel": "Password",
      "cloud.showPassword": "Show",
      "cloud.showPasswordAria": "Show password",
      "cloud.hidePassword": "Hide",
      "cloud.hidePasswordAria": "Hide password",
      "cloud.remember": "Remember me",
      "cloud.rememberHint": "Opens directly for 30 days; password is not saved",
      "cloud.submit": "Sign in",
      "window.group": "Window",
      "window.minimize": "Minimize",
      "window.close": "Close",
      "notice.expired": "Your session expired. Please sign in again.",
      "notice.logout": "You have signed out.",
      "notice.switch": "Enter the server address to connect to, then sign in.",
      "kind.local": "Local mode",
      "kind.cloud-https": "Cloud HTTPS",
      "kind.cloud-ssh": "SSH tunnel",
      "quickAsk.mode.brief": "Daily briefing",
      "quickAsk.mode.quote": "Quote follow-up",
      "quickAsk.mode.prefill": "Quick question",
      "local.error": "Failed to start the local service. Please try again.",
      "local.migrating": "Initializing the local database…",
      "local.ready": "Local service is ready. Opening…",
      "local.starting": "Starting the local service…",
      "local.startFailed": "Failed to start the local service.",
      "offline.currentServer": "current server",
      "offline.title": "Can't reach {target} right now",
      "offline.reasonFallback":
        "The network timed out or the server is temporarily unavailable.",
      "offline.reasonPausedSuffix":
        " This device has refused all remote operations.",
      "offline.reasonSuffix":
        " You can use local mode below or try again later.",
      "offline.resume": "Remote control refused · Resume",
      "offline.pause": "Emergency stop remote control",
      "offline.connecting": "Connecting…",
      "offline.connected": "Connected",
      "offline.stillOffline": "Still offline",
      "offline.stillOfflineError": "Still can't reach the server.",
      "quickAsk.titleWithMode":
        "{count} quick asks waiting to be sent ({mode})",
      "view.cloudTitle": "Sign in to ChisaBot",
      "view.launcherTitle": "Welcome to ChisaBot",
      "view.cloudSub": "Connect to your ChisaBot server",
      "view.launcherSub":
        "Choose how to run ChisaBot. You can switch or migrate anytime in Settings.",
      "profile.retry": "Retry connection",
      "profile.continue": "Continue",
      "profile.switch": "Switch to this",
      "profile.switchFailed":
        "Failed to switch environments. Please try again.",
      "history.removed": "Removed {url} from the list",
      "history.select": "Select server {url}",
      "history.remove": "Remove {url} from the list",
      "history.removeTitle": "Remove from list",
      "submit.pending": "Signing in…",
      "submit.success": "Signed in",
      "submit.error": "Sign-in failed",
      "error.invalidServerFormat":
        "[invalid] Invalid server address format. Example: chisabot.example.com:8443",
      "error.serverRequired": "[invalid] Enter a server address.",
      "error.credentialsRequired": "[auth] Enter your account and password.",
      "step.checkingServer": "Checking the server address…",
      "step.verifyingAccount": "Verifying your account…",
      "step.entering": "Opening…",
      "error.clientOnly":
        "This page can only be opened in the ChisaBot desktop app.",
    },
  };

  function normalizeLocale(value) {
    if (!value) return null;
    const normalized = String(value).trim().toLowerCase();
    if (
      normalized === "en" ||
      normalized.startsWith("en-") ||
      normalized.startsWith("en_")
    )
      return "en";
    if (
      normalized === "zh" ||
      normalized.startsWith("zh-") ||
      normalized.startsWith("zh_")
    )
      return "zh-CN";
    return null;
  }

  function readLocaleCookie() {
    try {
      for (const part of document.cookie ? document.cookie.split(";") : []) {
        const index = part.indexOf("=");
        if (index < 0) continue;
        if (part.slice(0, index).trim() !== "chisabot.locale") continue;
        return decodeURIComponent(part.slice(index + 1).trim());
      }
    } catch {
      // Cookies may be unavailable; fall back to browser languages.
    }
    return null;
  }

  function detectLocale() {
    try {
      const stored = normalizeLocale(
        window.localStorage.getItem("chisabot.locale"),
      );
      if (stored) return stored;
    } catch {
      // Storage may be blocked; continue with cookies and browser languages.
    }
    const fromCookie = normalizeLocale(readLocaleCookie());
    if (fromCookie) return fromCookie;
    const candidates = [
      ...(Array.isArray(navigator.languages) ? navigator.languages : []),
      navigator.language,
    ];
    for (const candidate of candidates) {
      const normalized = normalizeLocale(candidate);
      if (normalized) return normalized;
    }
    return "zh-CN";
  }

  const locale = detectLocale();
  const messages = I18N_MESSAGES[locale] || I18N_MESSAGES["zh-CN"];

  function tr(key, params) {
    const template = messages[key] || I18N_MESSAGES["zh-CN"][key] || key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      params[name] === undefined ? match : String(params[name]),
    );
  }

  document.documentElement.lang = locale;
  for (const element of document.querySelectorAll("[data-i18n]")) {
    element.textContent = tr(element.getAttribute("data-i18n"));
  }
  for (const element of document.querySelectorAll("[data-i18n-placeholder]")) {
    element.setAttribute(
      "placeholder",
      tr(element.getAttribute("data-i18n-placeholder")),
    );
  }
  for (const element of document.querySelectorAll("[data-i18n-aria-label]")) {
    element.setAttribute(
      "aria-label",
      tr(element.getAttribute("data-i18n-aria-label")),
    );
  }
  for (const element of document.querySelectorAll("[data-i18n-title]")) {
    element.setAttribute("title", tr(element.getAttribute("data-i18n-title")));
  }

  if (!window.chisa) {
    throw new Error(tr("error.clientOnly"));
  }
  const Host = {
    label: "ChisaBot",
    state: () =>
      window.chisa.invoke("state:get").then((s) => ({
        server:
          (s.deploymentKind === "cloud-https" ? s.serverUrl : "") ||
          s.defaultServerUrl ||
          "",
        recent: s.recentServers || [],
        username: s.username || "",
        remember: s.remember !== false,
        version: s.version || "",
        activeProfileId: s.activeProfileId || "",
        deploymentKind: s.deploymentKind || "",
        profileName: s.profileName || "",
        profiles: Array.isArray(s.profiles) ? s.profiles : [],
        localServer: s.localServer || null,
        agentState: s.agentState || "offline",
        localPaused: Boolean(s.local?.localPaused),
        offlineInfo: s.offlineInfo || null,
        pendingQuickAsk: s.pendingQuickAsk || null,
      })),
    probe: (serverUrl) => window.chisa.invoke("login:probe", { serverUrl }),
    login: (input) => window.chisa.invoke("login:submit", input),
    forget: (serverUrl) => window.chisa.invoke("login:forget", serverUrl),
    open: () => window.chisa.invoke("login:open"),
    startLocal: () => window.chisa.invoke("mode:start-local"),
    switchProfile: (profileId) =>
      window.chisa.invoke("profiles:switch", { profileId }),
    retryOffline: () => window.chisa.invoke("launcher:retry"),
    setPaused: (paused) => window.chisa.invoke("paused:set", paused),
    clearPendingQuickAsk: () => window.chisa.invoke("quick-ask:clear-pending"),
    openVpsWizard: (opts) => window.chisa.invoke("vps:open-wizard", opts || {}),
    onStateChange(callback) {
      window.chisa.onState((kind) => callback(kind));
    },
    onLocalStatus(callback) {
      if (typeof window.chisa.onLocalStatus === "function") {
        return window.chisa.onLocalStatus(callback);
      }
      return () => {};
    },
  };

  const NOTICES = {
    expired: tr("notice.expired"),
    logout: tr("notice.logout"),
    switch: tr("notice.switch"),
  };

  const KIND_LABELS = {
    local: tr("kind.local"),
    "cloud-https": tr("kind.cloud-https"),
    "cloud-ssh": tr("kind.cloud-ssh"),
  };

  const loginCard = $("loginCard");
  const launcherView = $("launcherView");
  const form = $("form");
  const pageTitle = $("pageTitle");
  const sub = $("sub");
  const offlineBanner = $("offlineBanner");
  const offlineBannerTitle = $("offlineBannerTitle");
  const offlineBannerReason = $("offlineBannerReason");
  const offlineRetryBtn = $("offlineRetryBtn");
  const offlinePauseBtn = $("offlinePauseBtn");
  const pendingQuickAskBanner = $("pendingQuickAskBanner");
  const pendingQuickAskTitle = $("pendingQuickAskTitle");
  const pendingQuickAskSub = $("pendingQuickAskSub");
  const clearPendingQuickAskBtn = $("clearPendingQuickAsk");
  const startLocalBtn = $("startLocalBtn");
  const openCloudBtn = $("openCloudBtn");
  const openVpsBtn = $("openVpsBtn");
  const backToLauncherBtn = $("backToLauncherBtn");
  const localProgress = $("localProgress");
  const localProgressText = $("localProgressText");
  const localProgressFill = $("localProgressFill");
  const launcherErr = $("launcherErr");
  const savedProfilesSection = $("savedProfilesSection");
  const savedProfilesList = $("savedProfilesList");

  const server = $("server");
  const user = $("user");
  const pass = $("pass");
  const remember = $("remember");
  const history = $("history");
  const historyBtn = $("historyBtn");

  let recent = [];
  let lastServer = "";
  let currentView = "launcher"; // launcher | cloud
  let launcherBusy = false;
  let offlineActive = false;
  let offlineErrorOverride = "";
  let state = {
    server: "",
    recent: [],
    username: "",
    remember: true,
    version: "",
    activeProfileId: "",
    deploymentKind: "",
    profileName: "",
    profiles: [],
    localServer: null,
    agentState: "offline",
    localPaused: false,
    offlineInfo: null,
    pendingQuickAsk: null,
  };

  const QUICK_ASK_MODE_LABELS = {
    brief: tr("quickAsk.mode.brief"),
    quote: tr("quickAsk.mode.quote"),
    prefill: tr("quickAsk.mode.prefill"),
  };

  /** 和客户端里的规范化一致：补 https://、去掉路径和末尾 /。返回 "" 表示格式不对。 */
  function normalize(text) {
    let value = String(text || "")
      .trim()
      .replace(/\/+$/, "");
    if (!value) return "";
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    try {
      const url = new URL(value);
      if (!url.hostname) return "";
      return url.origin;
    } catch {
      return "";
    }
  }

  function setLauncherBusy(busy) {
    launcherBusy = busy;
    startLocalBtn.disabled = busy;
    openCloudBtn.disabled = busy;
    openVpsBtn.disabled = busy;
    for (const btn of savedProfilesList.querySelectorAll("button")) {
      btn.disabled = busy;
    }
  }

  function showLauncherError(message) {
    launcherErr.textContent = message || "";
    launcherErr.classList.toggle("hidden", !message);
  }

  function updateLocalProgress(status) {
    if (!status || status.status === "stopped") {
      localProgress.classList.add("hidden");
      return;
    }
    if (status.status === "error") {
      localProgress.classList.add("hidden");
      showLauncherError(status.error || tr("local.error"));
      return;
    }
    localProgress.classList.remove("hidden");
    localProgressFill.classList.toggle(
      "is-migrating",
      status.status === "migrating",
    );
    localProgressFill.classList.toggle("is-ready", status.status === "ready");
    localProgressText.textContent =
      status.stageMessage ||
      (status.status === "migrating"
        ? tr("local.migrating")
        : status.status === "ready"
          ? tr("local.ready")
          : tr("local.starting"));
  }

  function renderOfflineBanner() {
    const visible = offlineActive && currentView === "launcher";
    offlineBanner.classList.toggle("hidden", !visible);
    loginCard.classList.toggle("has-offline-banner", visible);
    if (!visible) return;

    const targetName =
      state.offlineInfo?.targetName ||
      state.profileName ||
      (state.server ? state.server.replace(/^https?:\/\//i, "") : "") ||
      tr("offline.currentServer");
    offlineBannerTitle.textContent = tr("offline.title", {
      target: targetName,
    });

    const rawReason = String(
      offlineErrorOverride ||
        state.offlineInfo?.reason ||
        tr("offline.reasonFallback"),
    ).trim();
    const baseReason = /[。！？.!?]$/.test(rawReason)
      ? rawReason
      : `${rawReason}${locale === "zh-CN" ? "。" : "."}`;
    offlineBannerReason.textContent = state.localPaused
      ? `${baseReason}${tr("offline.reasonPausedSuffix")}`
      : `${baseReason}${tr("offline.reasonSuffix")}`;

    const showPause = state.agentState === "online" || state.localPaused;
    offlinePauseBtn.classList.toggle("hidden", !showPause);
    if (showPause) {
      offlinePauseBtn.textContent = state.localPaused
        ? tr("offline.resume")
        : tr("offline.pause");
      offlinePauseBtn.className = `btn xs ${state.localPaused ? "outline" : "destructive"}`;
    }
  }

  function renderPendingQuickAskBanner() {
    if (!pendingQuickAskBanner) return;
    const pending = state.pendingQuickAsk;
    const count =
      pending && typeof pending.count === "number" && pending.count > 0
        ? pending.count
        : 0;
    pendingQuickAskBanner.classList.toggle("hidden", count === 0);
    if (!count) return;
    const modeLabel =
      QUICK_ASK_MODE_LABELS[pending.mode] || QUICK_ASK_MODE_LABELS.prefill;
    if (pendingQuickAskTitle) {
      pendingQuickAskTitle.textContent = tr("quickAsk.titleWithMode", {
        count,
        mode: modeLabel,
      });
    }
    if (pendingQuickAskSub) {
      pendingQuickAskSub.textContent = tr("quickAsk.sub");
    }
  }

  function setView(view, { focusTarget = "" } = {}) {
    currentView = view === "cloud" ? "cloud" : "launcher";
    const isCloud = currentView === "cloud";
    launcherView.classList.toggle("hidden", isCloud);
    form.classList.toggle("hidden", !isCloud);
    pageTitle.textContent = isCloud
      ? tr("view.cloudTitle")
      : tr("view.launcherTitle");
    sub.textContent = isCloud ? tr("view.cloudSub") : tr("view.launcherSub");
    renderOfflineBanner();
    if (isCloud) {
      if (focusTarget === "server") {
        server.focus();
        server.select();
      } else {
        (!server.value ? server : !user.value ? user : pass).focus();
      }
    } else {
      closeHistory();
      focusViewTarget(launcherView, ["#startLocalBtn", pageTitle]);
    }
  }

  function showNotice(kind, errorDetail = "") {
    if (kind === "offline") {
      offlineActive = true;
      if (errorDetail) offlineErrorOverride = errorDetail;
      $("notice").textContent = "";
      $("notice").classList.add("hidden");
      setView("launcher");
      renderSavedProfiles(state.profiles);
      return;
    }
    const text = NOTICES[kind];
    $("notice").textContent = text || "";
    $("notice").classList.toggle("hidden", !text);
    if (text) {
      offlineActive = false;
      offlineErrorOverride = "";
      setView("cloud", { focusTarget: kind === "switch" ? "server" : "" });
    }
  }

  function renderSavedProfiles(profiles) {
    const remoteProfiles = (Array.isArray(profiles) ? profiles : []).filter(
      (p) => p && p.kind !== "local",
    );
    const hasSaved = remoteProfiles.length > 0;
    savedProfilesSection.classList.toggle("hidden", !hasSaved);
    savedProfilesList.textContent = "";
    if (!hasSaved) return;
    for (const profile of remoteProfiles) {
      const li = document.createElement("li");
      li.className = "saved-profile-row";
      const meta = document.createElement("div");
      meta.className = "saved-profile-meta";
      const nameEl = document.createElement("span");
      nameEl.className = "saved-profile-name";
      nameEl.textContent =
        profile.name || profile.serverUrl || profile.sshHost || profile.id;
      const subEl = document.createElement("span");
      subEl.className = "saved-profile-sub";
      const detail =
        profile.kind === "cloud-ssh"
          ? `${profile.sshUsername || "root"}@${profile.sshHost || ""}`
          : profile.serverUrl || "";
      subEl.textContent = `${KIND_LABELS[profile.kind] || profile.kind}${detail ? ` · ${detail}` : ""}`;
      meta.append(nameEl, subEl);

      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      const isOfflineActiveRow = Boolean(profile.isActive && offlineActive);
      actionBtn.className = profile.isActive ? "btn sm outline" : "btn sm";
      actionBtn.textContent = isOfflineActiveRow
        ? tr("profile.retry")
        : profile.isActive
          ? tr("profile.continue")
          : tr("profile.switch");
      actionBtn.disabled = launcherBusy;
      actionBtn.addEventListener("click", async () => {
        if (launcherBusy) return;
        if (isOfflineActiveRow) {
          offlineRetryBtn.click();
          return;
        }
        showLauncherError("");
        setLauncherBusy(true);
        try {
          const res = await Host.switchProfile(profile.id);
          if (!res?.ok) {
            showLauncherError(res?.error || tr("profile.switchFailed"));
          }
        } catch (err) {
          showLauncherError(
            typeof cleanError === "function" ? cleanError(err) : String(err),
          );
        } finally {
          setLauncherBusy(false);
        }
      });

      li.append(meta, actionBtn);
      savedProfilesList.append(li);
    }
  }

  // ---------- 离线提示条动作 ----------
  const runOfflineRetry = asyncButton(offlineRetryBtn, {
    pending: tr("offline.connecting"),
    success: tr("offline.connected"),
    error: tr("offline.stillOffline"),
  });
  offlineRetryBtn.addEventListener("click", () => {
    if (launcherBusy) return;
    showLauncherError("");
    runOfflineRetry(async () => {
      const res = await Host.retryOffline();
      if (res && res.ok === false && !res.expired) {
        throw new Error(res.error || tr("offline.stillOfflineError"));
      }
      return res;
    }).catch((err) => {
      const msg =
        typeof cleanError === "function"
          ? cleanError(err)
          : String(err?.message || err);
      if (msg) {
        offlineErrorOverride = msg;
        renderOfflineBanner();
      }
    });
  });

  offlinePauseBtn.addEventListener("click", async () => {
    offlinePauseBtn.disabled = true;
    try {
      await Host.setPaused(!state.localPaused);
      state = await Host.state();
      renderOfflineBanner();
    } catch (err) {
      showLauncherError(
        typeof cleanError === "function" ? cleanError(err) : String(err),
      );
    } finally {
      offlinePauseBtn.disabled = false;
    }
  });

  // ---------- 启动器动作 ----------
  startLocalBtn.addEventListener("click", async () => {
    if (launcherBusy) return;
    showLauncherError("");
    setLauncherBusy(true);
    updateLocalProgress({
      status: "starting",
      stageMessage: tr("local.starting"),
    });
    try {
      await Host.startLocal();
    } catch (error) {
      localProgress.classList.add("hidden");
      const msg =
        typeof cleanError === "function"
          ? cleanError(error)
          : String(error?.message || error);
      showLauncherError(msg || tr("local.startFailed"));
    } finally {
      setLauncherBusy(false);
    }
  });

  openCloudBtn.addEventListener("click", () => {
    showLauncherError("");
    setView("cloud");
  });

  openVpsBtn.addEventListener("click", async () => {
    showLauncherError("");
    try {
      await Host.openVpsWizard({
        fromLocal: state.deploymentKind === "local",
      });
    } catch (error) {
      showLauncherError(
        typeof cleanError === "function" ? cleanError(error) : String(error),
      );
    }
  });

  backToLauncherBtn.addEventListener("click", () => {
    $("notice").classList.add("hidden");
    setView("launcher");
  });

  Host.onLocalStatus((status) => {
    if (currentView === "launcher") updateLocalProgress(status);
  });

  // ---------- 错误（就近）----------
  const serverErrorOpts = { hintEl: $("serverHint"), hideHintOnError: true };
  function clearErrors() {
    setFieldError(server, $("serverError"), "", serverErrorOpts);
    user.removeAttribute("aria-invalid");
    setFieldError(pass, $("passError"), "");
    $("err").textContent = "";
    $("err").classList.add("hidden");
  }
  function fail(error) {
    const raw =
      typeof cleanError === "function"
        ? cleanError(error)
        : String(error?.message ? error.message : error);
    const match = raw.match(/^(?:Error: )?\[(\w+)\]\s*([\s\S]*)$/);
    const kind = match ? match[1] : "invalid";
    const text = match ? match[2] : raw;
    if (kind === "unreachable" || kind === "cert" || kind === "invalid") {
      setFieldError(server, $("serverError"), text, serverErrorOpts);
      server.focus();
    } else if (kind === "auth") {
      user.setAttribute("aria-invalid", "true");
      setFieldError(pass, $("passError"), text);
      pass.focus();
      pass.select();
    } else {
      $("err").textContent = text;
      $("err").classList.remove("hidden");
    }
  }
  server.addEventListener("input", () => {
    setFieldError(server, $("serverError"), "", serverErrorOpts);
  });
  for (const el of [user, pass])
    el.addEventListener("input", () => {
      user.removeAttribute("aria-invalid");
      setFieldError(pass, $("passError"), "");
    });
  server.addEventListener("blur", () => {
    const value = normalize(server.value);
    if (value) server.value = value;
  });

  // ---------- 显示密码 ----------
  $("toggle").addEventListener("click", () => {
    const visible = pass.type === "password";
    pass.type = visible ? "text" : "password";
    $("toggle").textContent = visible
      ? tr("cloud.hidePassword")
      : tr("cloud.showPassword");
    $("toggle").setAttribute(
      "aria-label",
      visible ? tr("cloud.hidePasswordAria") : tr("cloud.showPasswordAria"),
    );
    $("toggle").setAttribute("aria-pressed", String(visible));
  });

  // ---------- 最近用过的服务器（role="grid" 组合框 + aria-activedescendant，无嵌套按钮） ----------
  const X_ICON =
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const historyLive = $("historyLive");
  let historyCloseTimer = 0;
  let historyGrid = null;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  function isHistoryOpen() {
    return !history.hidden && !history.classList.contains("is-leaving");
  }

  function selectRecentServer(url) {
    if (!url) return;
    server.value = url;
    server.dispatchEvent(new Event("input"));
    closeHistory();
    (user.value ? pass : user).focus();
  }

  async function removeRecentServer(index, rowEl = null) {
    const url = recent[index];
    if (!url) return;
    if (rowEl && !reducedMotion.matches) {
      rowEl.classList.add("leaving");
    }
    recent =
      (await Host.forget(url).catch(() => recent.filter((s) => s !== url))) ||
      [];
    const finishRemoval = () => {
      renderHistory();
      if (historyGrid) {
        historyGrid.syncAfterRowRemoval(index, recent.length);
      } else {
        if (!recent.length) closeHistory();
        server.focus();
      }
      announceStatus(historyLive, tr("history.removed", { url }));
    };
    if (rowEl && !reducedMotion.matches) {
      setTimeout(finishRemoval, 180);
    } else {
      finishRemoval();
    }
  }

  function renderHistory() {
    historyBtn.classList.toggle("hidden", recent.length === 0);
    history.textContent = "";
    recent.forEach((url, rowIndex) => {
      const row = document.createElement("div");
      row.setAttribute("role", "row");
      row.setAttribute(
        "aria-selected",
        String(url === normalize(server.value)),
      );

      const pick = document.createElement("div");
      pick.id = `history-cell-${rowIndex}-0`;
      pick.setAttribute("role", "gridcell");
      pick.setAttribute("aria-label", tr("history.select", { url }));
      pick.className = `pick${url === lastServer ? " is-current" : ""}`;
      pick.textContent = url.replace(/^https:\/\//, "");
      pick.title = url;
      pick.addEventListener("pointerdown", (event) => {
        event.preventDefault();
      });
      pick.addEventListener("click", () => {
        selectRecentServer(url);
      });

      const del = document.createElement("div");
      del.id = `history-cell-${rowIndex}-1`;
      del.setAttribute("role", "gridcell");
      del.className = "del";
      del.setAttribute("aria-label", tr("history.remove", { url }));
      del.title = tr("history.removeTitle");
      del.innerHTML = X_ICON;
      del.addEventListener("pointerdown", (event) => {
        event.preventDefault();
      });
      del.addEventListener("click", (event) => {
        event.stopPropagation();
        void removeRecentServer(rowIndex, row);
      });

      row.append(pick, del);
      history.append(row);
    });
    historyGrid?.sync();
  }

  function openHistory() {
    if (!recent.length) return;
    if (historyCloseTimer) {
      clearTimeout(historyCloseTimer);
      historyCloseTimer = 0;
    }
    history.classList.remove("is-leaving");
    renderHistory();
    history.hidden = false;
    server.setAttribute("aria-expanded", "true");
    historyBtn.setAttribute("aria-expanded", "true");
    historyGrid?.sync();
  }

  function closeHistory() {
    if (!isHistoryOpen()) return;
    server.setAttribute("aria-expanded", "false");
    historyBtn.setAttribute("aria-expanded", "false");
    server.removeAttribute("aria-activedescendant");
    if (reducedMotion.matches) {
      history.classList.remove("is-leaving");
      history.hidden = true;
      historyGrid?.clearActive();
      return;
    }
    history.classList.add("is-leaving");
    const finish = () => {
      if (historyCloseTimer) {
        clearTimeout(historyCloseTimer);
        historyCloseTimer = 0;
      }
      history.classList.remove("is-leaving");
      history.hidden = true;
      historyGrid?.clearActive();
    };
    history.addEventListener("animationend", finish, { once: true });
    historyCloseTimer = setTimeout(finish, 180);
  }

  historyGrid = initGridCombobox({
    input: server,
    grid: history,
    toggleBtn: historyBtn,
    getRowCount: () => recent.length,
    getColCount: () => 2,
    getCellId: (row, col) => `history-cell-${row}-${col}`,
    isOpen: isHistoryOpen,
    onOpen: openHistory,
    onClose: closeHistory,
    onActivate: (row, col) => {
      if (col === 1) {
        const rowEl = history.querySelectorAll('[role="row"]')[row] || null;
        void removeRecentServer(row, rowEl);
      } else {
        selectRecentServer(recent[row]);
      }
    },
    onDelete: (row) => {
      const rowEl = history.querySelectorAll('[role="row"]')[row] || null;
      void removeRecentServer(row, rowEl);
    },
  });

  historyBtn.addEventListener("click", () => {
    if (isHistoryOpen()) {
      closeHistory();
    } else {
      openHistory();
      historyGrid?.setActive(0, 0);
    }
    server.focus();
  });
  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      isHistoryOpen() &&
      document.activeElement !== server
    ) {
      closeHistory();
      server.focus();
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (isHistoryOpen() && !$("combo").contains(event.target)) closeHistory();
  });

  // ---------- 初始状态 ----------
  try {
    state = await Host.state();
  } catch (error) {
    fail(error);
  }
  recent = state.recent || [];
  lastServer = state.server || "";
  server.value = state.server || "";
  user.value = state.username || "";
  remember.checked = state.remember !== false;
  $("foot").textContent =
    `${Host.label}${state.version ? ` ${state.version}` : ""}`;
  renderHistory();
  renderSavedProfiles(state.profiles);
  renderPendingQuickAskBanner();

  if (clearPendingQuickAskBtn) {
    clearPendingQuickAskBtn.addEventListener("click", () => {
      Host.clearPendingQuickAsk()
        .then(() => {
          state.pendingQuickAsk = null;
          renderPendingQuickAskBanner();
        })
        .catch(() => {});
    });
  }

  const params = new URLSearchParams(location.search);
  const notice = params.get("notice") || "";
  const errorParam = params.get("error") || "";
  const modeParam = params.get("mode") || "";
  const serverUrlParam = (params.get("serverUrl") || "").trim();
  if (serverUrlParam && server) {
    server.value = serverUrlParam;
  }
  if (notice) {
    showNotice(notice, errorParam);
  } else if (modeParam === "cloud") {
    setView("cloud");
  } else {
    setView("launcher");
  }

  Host.onStateChange((kind) => {
    if (typeof kind === "string" && kind.startsWith("notice:")) {
      const nextNotice = kind.slice(7);
      if (nextNotice === "offline") {
        Host.state()
          .then((next) => {
            state = next;
            offlineErrorOverride = next.offlineInfo?.reason || "";
            showNotice("offline", offlineErrorOverride);
            renderPendingQuickAskBanner();
          })
          .catch(() => showNotice("offline"));
      } else {
        showNotice(nextNotice);
      }
    } else if (typeof kind === "string" && kind.startsWith("server:")) {
      const prefillUrl = kind.slice(7).trim();
      if (prefillUrl && server) server.value = prefillUrl;
    } else if (kind === "mode:cloud") {
      setView("cloud");
    } else if (kind === "mode:choose") {
      offlineActive = false;
      offlineErrorOverride = "";
      $("notice").classList.add("hidden");
      setView("launcher");
      renderSavedProfiles(state.profiles);
    } else {
      Host.state()
        .then((next) => {
          state = next;
          if (!next.offlineInfo && offlineActive && !errorParam) {
            offlineErrorOverride = "";
          }
          renderOfflineBanner();
          renderPendingQuickAskBanner();
          renderSavedProfiles(next.profiles);
        })
        .catch(() => {});
    }
  });

  // ---------- 登录 ----------
  const run = asyncButton($("submit"), {
    pending: tr("submit.pending"),
    success: tr("submit.success"),
    error: tr("submit.error"),
  });
  const step = (text) => {
    $("step").textContent = text || "\u00a0";
  };

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if ($("submit").dataset.state === "pending") return;
    clearErrors();
    closeHistory();
    const serverUrl = normalize(server.value);
    if (!serverUrl)
      return fail(
        new Error(
          server.value.trim()
            ? tr("error.invalidServerFormat")
            : tr("error.serverRequired"),
        ),
      );
    server.value = serverUrl;
    if (!user.value.trim() || !pass.value)
      return fail(new Error(tr("error.credentialsRequired")));
    try {
      const result = await run(
        async () => {
          step(tr("step.checkingServer"));
          await Host.probe(serverUrl);
          step(tr("step.verifyingAccount"));
          const result = await Host.login({
            serverUrl,
            username: user.value.trim(),
            password: pass.value,
            remember: remember.checked,
          });
          step(result?.warning ? result.warning : tr("step.entering"));
          return result;
        },
        { keepSuccess: true },
      );
      pass.value = "";
      setTimeout(() => Host.open(), result?.warning ? 2600 : 650);
    } catch (error) {
      step("");
      fail(error);
    }
  });
})();

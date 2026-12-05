"use strict";
/*
 * PC 本机启动器与云端登录页：
 *  - 默认落地页（无 notice 且未指定 mode=cloud）：提供「在本地直接使用（推荐）」「连接已有云端服务器」「一键部署新 VPS」与已保存环境快捷切换；
 *  - ?notice=expired|logout|switch 或 ?mode=cloud：直接展开云端服务器地址 + 账号 + 密码登录表单（保持既有交互与历史下拉完全一致）。
 */
(async () => {
  const $ = (id) => document.getElementById(id);

  if (!window.chisa) {
    throw new Error("这个页面只能在 ChisaBot 客户端里打开。");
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
        profiles: Array.isArray(s.profiles) ? s.profiles : [],
        localServer: s.localServer || null,
      })),
    probe: (serverUrl) => window.chisa.invoke("login:probe", { serverUrl }),
    login: (input) => window.chisa.invoke("login:submit", input),
    forget: (serverUrl) => window.chisa.invoke("login:forget", serverUrl),
    open: () => window.chisa.invoke("login:open"),
    startLocal: () => window.chisa.invoke("mode:start-local"),
    switchProfile: (profileId) =>
      window.chisa.invoke("profiles:switch", { profileId }),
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
    expired: "登录已过期，请重新登录。",
    logout: "已退出登录。",
    switch: "输入要连接的服务器地址，然后登录。",
  };

  const KIND_LABELS = {
    local: "本地模式",
    "cloud-https": "云端 HTTPS",
    "cloud-ssh": "SSH 隧道",
  };

  const launcherView = $("launcherView");
  const form = $("form");
  const pageTitle = $("pageTitle");
  const sub = $("sub");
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
  let state = {
    server: "",
    recent: [],
    username: "",
    remember: true,
    version: "",
    activeProfileId: "",
    deploymentKind: "",
    profiles: [],
    localServer: null,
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
      showLauncherError(status.error || "本地服务启动失败，请重试。");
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
        ? "正在初始化本地数据库…"
        : status.status === "ready"
          ? "本地服务已就绪，正在进入…"
          : "正在启动本地服务…");
  }

  function setView(view, { focusTarget = "" } = {}) {
    currentView = view === "cloud" ? "cloud" : "launcher";
    const isCloud = currentView === "cloud";
    launcherView.classList.toggle("hidden", isCloud);
    form.classList.toggle("hidden", !isCloud);
    pageTitle.textContent = isCloud ? "登录 ChisaBot" : "欢迎使用 ChisaBot";
    sub.textContent = isCloud
      ? "连接到你的 ChisaBot 服务器"
      : "选择你的运行方式，随时可在设置中切换或迁移";
    if (isCloud) {
      if (focusTarget === "server") {
        server.focus();
        server.select();
      } else {
        (!server.value ? server : !user.value ? user : pass).focus();
      }
    }
  }

  function showNotice(kind) {
    const text = NOTICES[kind];
    $("notice").textContent = text || "";
    $("notice").classList.toggle("hidden", !text);
    if (text) {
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
      actionBtn.className = profile.isActive ? "btn sm outline" : "btn sm";
      actionBtn.textContent = profile.isActive ? "继续使用" : "切换进入";
      actionBtn.disabled = launcherBusy;
      actionBtn.addEventListener("click", async () => {
        if (launcherBusy) return;
        showLauncherError("");
        setLauncherBusy(true);
        try {
          const res = await Host.switchProfile(profile.id);
          if (!res?.ok) {
            showLauncherError(res?.error || "切换环境失败，请重试。");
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

  // ---------- 启动器动作 ----------
  startLocalBtn.addEventListener("click", async () => {
    if (launcherBusy) return;
    showLauncherError("");
    setLauncherBusy(true);
    updateLocalProgress({
      status: "starting",
      stageMessage: "正在启动本地服务…",
    });
    try {
      await Host.startLocal();
    } catch (error) {
      localProgress.classList.add("hidden");
      const msg =
        typeof cleanError === "function"
          ? cleanError(error)
          : String(error?.message || error);
      showLauncherError(msg || "本地服务启动失败。");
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
  function clearErrors() {
    for (const el of [server, user, pass]) el.removeAttribute("aria-invalid");
    for (const id of ["serverError", "passError", "err"]) {
      $(id).textContent = "";
      $(id).classList.add("hidden");
    }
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
      server.setAttribute("aria-invalid", "true");
      $("serverError").textContent = text;
      $("serverError").classList.remove("hidden");
      $("serverHint").classList.add("hidden");
      server.focus();
    } else if (kind === "auth") {
      user.setAttribute("aria-invalid", "true");
      pass.setAttribute("aria-invalid", "true");
      $("passError").textContent = text;
      $("passError").classList.remove("hidden");
      pass.focus();
      pass.select();
    } else {
      $("err").textContent = text;
      $("err").classList.remove("hidden");
    }
  }
  server.addEventListener("input", () => {
    server.removeAttribute("aria-invalid");
    $("serverError").classList.add("hidden");
    $("serverHint").classList.remove("hidden");
  });
  for (const el of [user, pass])
    el.addEventListener("input", () => {
      user.removeAttribute("aria-invalid");
      pass.removeAttribute("aria-invalid");
      $("passError").classList.add("hidden");
    });
  server.addEventListener("blur", () => {
    const value = normalize(server.value);
    if (value) server.value = value;
  });

  // ---------- 显示密码 ----------
  $("toggle").addEventListener("click", () => {
    const visible = pass.type === "password";
    pass.type = visible ? "text" : "password";
    $("toggle").textContent = visible ? "隐藏" : "显示";
    $("toggle").setAttribute("aria-label", visible ? "隐藏密码" : "显示密码");
    $("toggle").setAttribute("aria-pressed", String(visible));
  });

  // ---------- 最近用过的服务器 ----------
  const X_ICON =
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  function renderHistory() {
    historyBtn.classList.toggle("hidden", recent.length === 0);
    history.textContent = "";
    for (const url of recent) {
      const li = document.createElement("li");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(url === normalize(server.value)));
      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = `pick${url === lastServer ? " is-current" : ""}`;
      pick.textContent = url.replace(/^https:\/\//, "");
      pick.title = url;
      pick.addEventListener("click", () => {
        server.value = url;
        server.dispatchEvent(new Event("input"));
        closeHistory();
        (user.value ? pass : user).focus();
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "del";
      del.setAttribute("aria-label", `从列表移除 ${url}`);
      del.title = "从列表移除";
      del.innerHTML = X_ICON;
      del.addEventListener("click", async (event) => {
        event.stopPropagation();
        li.classList.add("leaving");
        recent =
          (await Host.forget(url).catch(() =>
            recent.filter((s) => s !== url),
          )) || [];
        setTimeout(() => {
          renderHistory();
          if (!recent.length) closeHistory();
        }, 180);
      });
      li.append(pick, del);
      history.append(li);
    }
  }
  let historyCloseTimer = 0;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  function isHistoryOpen() {
    return !history.hidden && !history.classList.contains("is-leaving");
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
    historyBtn.setAttribute("aria-expanded", "true");
  }
  function closeHistory() {
    if (!isHistoryOpen()) return;
    historyBtn.setAttribute("aria-expanded", "false");
    if (reducedMotion.matches) {
      history.classList.remove("is-leaving");
      history.hidden = true;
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
    };
    history.addEventListener("animationend", finish, { once: true });
    historyCloseTimer = setTimeout(finish, 180);
  }
  historyBtn.addEventListener("click", () =>
    isHistoryOpen() ? closeHistory() : openHistory(),
  );
  server.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && !isHistoryOpen()) {
      event.preventDefault();
      openHistory();
      history.querySelector(".pick")?.focus();
    }
  });
  history.addEventListener("keydown", (event) => {
    const items = [...history.querySelectorAll(".pick")];
    const index = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown" && index >= 0)
      items[Math.min(items.length - 1, index + 1)].focus();
    else if (event.key === "ArrowUp")
      index <= 0 ? server.focus() : items[index - 1].focus();
    else return;
    event.preventDefault();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isHistoryOpen()) {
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

  const params = new URLSearchParams(location.search);
  const notice = params.get("notice") || "";
  const modeParam = params.get("mode") || "";
  if (notice) {
    showNotice(notice);
  } else if (modeParam === "cloud") {
    setView("cloud");
  } else {
    setView("launcher");
  }

  Host.onStateChange((kind) => {
    if (typeof kind === "string" && kind.startsWith("notice:")) {
      showNotice(kind.slice(7));
    } else if (kind === "mode:cloud") {
      setView("cloud");
    } else if (kind === "mode:choose") {
      $("notice").classList.add("hidden");
      setView("launcher");
    } else {
      Host.state()
        .then((next) => {
          state = next;
          renderSavedProfiles(next.profiles);
        })
        .catch(() => {});
    }
  });

  // ---------- 登录 ----------
  const run = asyncButton($("submit"), {
    pending: "登录中…",
    success: "已登录",
    error: "登录失败",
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
            ? "[invalid] 服务器地址格式不对，例如 chisabot.example.com:8443"
            : "[invalid] 请填写服务器地址。",
        ),
      );
    server.value = serverUrl;
    if (!user.value.trim() || !pass.value)
      return fail(new Error("[auth] 请填写账号和密码。"));
    try {
      const result = await run(
        async () => {
          step("正在检查服务器地址…");
          await Host.probe(serverUrl);
          step("正在验证账号…");
          const result = await Host.login({
            serverUrl,
            username: user.value.trim(),
            password: pass.value,
            remember: remember.checked,
          });
          step(result?.warning ? result.warning : "正在进入…");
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

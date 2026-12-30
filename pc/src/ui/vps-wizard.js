"use strict";
/*
 * 一键部署新 VPS 引导向导前端逻辑（src/ui/vps-wizard.js）。
 * 通过 window.chisa IPC 调用主进程：
 *   vps:pick-key-file / vps:preflight / vps:deploy-start / vps:deploy-cancel /
 *   vps:manual-command / vps:save-profile / migration:summary / migration:run / profiles:switch
 */
(async () => {
  const $ = (id) => document.getElementById(id);

  if (!window.chisa) {
    throw new Error("这个页面只能在 ChisaBot 客户端里打开。");
  }

  const STAGES = [
    { id: "preflight", label: "环境检查" },
    { id: "docker", label: "Docker 运行时" },
    { id: "repo", label: "拉取 ChisaBot 代码" },
    { id: "env", label: "生成安全配置" },
    { id: "app", label: "构建并启动核心服务" },
    { id: "gateway", label: "配置访问网关" },
    { id: "health", label: "健康检查与就绪验证" },
  ];

  const MAX_LOG_LINES = 300;
  const params = new URLSearchParams(location.search);
  const fromLocal = params.get("fromLocal") === "1";

  let trustedHostKeySha256 = "";
  let manualTrustedHostKeySha256 = "";
  let manualHostVerified = false;
  let savedProfile = null;
  let migrationSummaryData = null;
  let deploying = false;
  const logLines = [];
  const stageState = new Map();
  let lastAnnouncedStageKey = "";

  function errText(error) {
    return typeof cleanError === "function"
      ? cleanError(error)
      : String(error?.message || error || "发生未知错误");
  }

  function showError(id, msg) {
    const el = $(id);
    if (!el) return;
    el.textContent = msg || "";
    el.classList.toggle("hidden", !msg);
  }

  function setStep(step) {
    for (let i = 1; i <= 4; i += 1) {
      $(`step${i}`).classList.toggle("hidden", i !== step);
    }
    for (const pill of $("stepper").querySelectorAll(".step-pill")) {
      const n = Number(pill.dataset.step);
      pill.classList.toggle("is-active", n === step);
      pill.classList.toggle("is-done", n < step);
      if (n === step) {
        pill.setAttribute("aria-current", "step");
      } else {
        pill.removeAttribute("aria-current");
      }
    }
    if (typeof focusViewTarget === "function") {
      focusViewTarget($(`step${step}`));
    }
  }

  // ---------- Step 1: 自动 SSH / 手动命令 ----------
  initTablist($("deployModeTabs"), {
    onChange(tab) {
      if (tab.id === "tabManual") void refreshManualCommand();
    },
  });

  function syncAuthFields() {
    const method = $("sshAuthMethod").value;
    $("keyFields").classList.toggle("hidden", method !== "key");
    $("passwordFields").classList.toggle("hidden", method !== "password");
  }
  $("sshAuthMethod").addEventListener("change", syncAuthFields);
  syncAuthFields();

  $("pickKeyBtn").addEventListener("click", async () => {
    try {
      const picked = await window.chisa.invoke("vps:pick-key-file");
      if (picked) $("sshKeyPath").value = picked;
    } catch {}
  });

  function readSshConn({ trustNewHostKey = false } = {}) {
    const authMethod = $("sshAuthMethod").value;
    const port = Number($("sshPort").value) || 22;
    const secret =
      authMethod === "password"
        ? $("sshPassword").value
        : authMethod === "key"
          ? $("sshPassphrase").value
          : "";
    return {
      host: $("sshHost").value.trim(),
      port,
      username: $("sshUser").value.trim() || "root",
      authMethod,
      privateKeyPath: authMethod === "key" ? $("sshKeyPath").value.trim() : "",
      password: authMethod === "password" ? secret : "",
      passphrase: authMethod === "key" ? secret : "",
      secret,
      expectedHostKeySha256: trustedHostKeySha256 || "",
      trustNewHostKey,
      deploymentDir: $("deployDir").value.trim() || "/opt/chisabot",
    };
  }

  function renderKvGrid(container, items) {
    container.textContent = "";
    for (const [k, v] of items) {
      const row = document.createElement("div");
      row.className = "preflight-kv";
      const kEl = document.createElement("span");
      kEl.className = "preflight-k";
      kEl.textContent = k;
      const vEl = document.createElement("span");
      vEl.className = "preflight-v";
      vEl.textContent = v;
      row.append(kEl, vEl);
      container.append(row);
    }
  }

  async function runPreflight({ trustNewHostKey = false } = {}) {
    showError("step1Err", "");
    const conn = readSshConn({ trustNewHostKey });
    if (!conn.host) {
      showError("step1Err", "请先填写服务器 IP 或主机名。");
      $("sshHost").focus();
      return;
    }
    if (conn.authMethod === "key" && !conn.privateKeyPath) {
      showError("step1Err", "请选择或填写 SSH 私钥路径。");
      $("sshKeyPath").focus();
      return;
    }
    if (conn.authMethod === "password" && !conn.password) {
      showError("step1Err", "请填写 SSH 登录密码。");
      $("sshPassword").focus();
      return;
    }

    $("preflightBtn").disabled = true;
    $("trustHostBtn").disabled = true;
    $("toStep2Btn").disabled = true;
    $("preflightCard").classList.add("hidden");
    try {
      const res = await window.chisa.invoke("vps:preflight", conn);
      if (res?.needsTrust && res.hostKeySha256) {
        trustedHostKeySha256 = res.hostKeySha256;
        $("tofuFingerprint").textContent = res.hostKeySha256;
        $("tofuCard").classList.remove("hidden");
        if (typeof focusViewTarget === "function") {
          focusViewTarget($("tofuCard"), "#trustHostBtn");
        }
        return;
      }
      if (res?.hostKeyMismatch) {
        $("tofuCard").classList.add("hidden");
        showError(
          "step1Err",
          `主机公钥指纹不匹配（可能发生中间人攻击或重装系统）：收到 ${res.hostKeySha256 || "未知"}，期望 ${res.expectedHostKeySha256 || "未知"}。`,
        );
        return;
      }
      if (!res?.ok) {
        showError("step1Err", res?.error || "SSH 连接或服务器预检失败。");
        return;
      }
      trustedHostKeySha256 = res.hostKeySha256 || trustedHostKeySha256;
      $("tofuCard").classList.add("hidden");
      $("preflightCard").classList.remove("hidden");
      renderKvGrid($("preflightSummary"), [
        ["系统", res.os || "Linux"],
        ["架构", res.arch || "x86_64"],
        ["内存", res.memMb ? `${res.memMb} MB` : "未知"],
        ["可用磁盘", res.diskFreeGb != null ? `${res.diskFreeGb} GB` : "未知"],
        ["Docker", res.hasDocker ? "已安装" : "将自动安装"],
        ["Compose", res.hasCompose ? "可用" : "将自动安装"],
      ]);
      const existingEl = $("preflightExisting");
      if (res.existingInstall) {
        existingEl.textContent =
          "检测到该目录已有 ChisaBot 部署：将保留既有密钥与数据卷，安全升级运行。";
        existingEl.classList.remove("hidden");
      } else {
        existingEl.classList.add("hidden");
      }
      $("toStep2Btn").disabled = false;
    } catch (error) {
      showError("step1Err", errText(error));
    } finally {
      $("preflightBtn").disabled = false;
      $("trustHostBtn").disabled = false;
    }
  }

  function invalidatePreflightState() {
    trustedHostKeySha256 = "";
    $("tofuCard").classList.add("hidden");
    $("tofuFingerprint").textContent = "";
    $("preflightCard").classList.add("hidden");
    $("toStep2Btn").disabled = true;
  }

  $("sshHost").addEventListener("input", invalidatePreflightState);
  $("sshPort").addEventListener("input", invalidatePreflightState);

  $("preflightBtn").addEventListener("click", () => {
    invalidatePreflightState();
    void runPreflight({ trustNewHostKey: false });
  });
  $("trustHostBtn").addEventListener("click", () => {
    void runPreflight({ trustNewHostKey: true });
  });
  $("toStep2Btn").addEventListener("click", () => setStep(2));

  // 手动一键命令面板与内联连接卡
  function syncManualConnectMode() {
    const mode = $("manualMode").value;
    $("manualDomainFields").classList.toggle("hidden", mode !== "domain");
    $("manualSshConnect").classList.toggle("hidden", mode !== "ssh-tunnel");
    $("manualDomainConnect").classList.toggle("hidden", mode !== "domain");
  }

  function syncManualAuthFields() {
    const method = $("manualSshAuthMethod").value;
    $("manualKeyFields").classList.toggle("hidden", method !== "key");
    $("manualPasswordFields").classList.toggle("hidden", method !== "password");
  }
  $("manualSshAuthMethod").addEventListener("change", syncManualAuthFields);
  syncManualAuthFields();

  $("manualPickKeyBtn").addEventListener("click", async () => {
    try {
      const picked = await window.chisa.invoke("vps:pick-key-file");
      if (picked) $("manualSshKeyPath").value = picked;
    } catch {}
  });

  function readManualSshConn({ trustNewHostKey = false } = {}) {
    const authMethod = $("manualSshAuthMethod").value;
    const port = Number($("manualSshPort").value) || 22;
    const secret =
      authMethod === "password"
        ? $("manualSshPassword").value
        : authMethod === "key"
          ? $("manualSshPassphrase").value
          : "";
    return {
      host: $("manualSshHost").value.trim(),
      port,
      username: $("manualSshUser").value.trim() || "root",
      authMethod,
      privateKeyPath:
        authMethod === "key" ? $("manualSshKeyPath").value.trim() : "",
      password: authMethod === "password" ? secret : "",
      passphrase: authMethod === "key" ? secret : "",
      secret,
      expectedHostKeySha256: manualTrustedHostKeySha256 || "",
      trustNewHostKey,
      deploymentDir: $("manualDir").value.trim() || "/opt/chisabot",
    };
  }

  function invalidateManualVerification() {
    manualTrustedHostKeySha256 = "";
    manualHostVerified = false;
    $("manualHostKeyCard").classList.add("hidden");
    $("manualHostKeyFingerprint").textContent = "";
    $("manualVerifiedCard").classList.add("hidden");
    $("manualVerifiedFingerprint").textContent = "";
    $("manualSaveConnectBtn").disabled = true;
  }

  $("manualSshHost").addEventListener("input", invalidateManualVerification);
  $("manualSshPort").addEventListener("input", invalidateManualVerification);

  async function runManualPreflight({ trustNewHostKey = false } = {}) {
    showError("manualConnectErr", "");
    const conn = readManualSshConn({ trustNewHostKey });
    if (!conn.host) {
      showError("manualConnectErr", "请先填写服务器 IP 或主机名。");
      $("manualSshHost").focus();
      return;
    }
    if (conn.authMethod === "key" && !conn.privateKeyPath) {
      showError("manualConnectErr", "请选择或填写 SSH 私钥路径。");
      $("manualSshKeyPath").focus();
      return;
    }
    if (conn.authMethod === "password" && !conn.password) {
      showError("manualConnectErr", "请填写 SSH 登录密码。");
      $("manualSshPassword").focus();
      return;
    }

    $("manualVerifyBtn").disabled = true;
    $("manualTrustHostBtn").disabled = true;
    $("manualSaveConnectBtn").disabled = true;
    $("manualVerifiedCard").classList.add("hidden");
    try {
      const res = await window.chisa.invoke("vps:preflight", conn);
      if (res?.needsTrust && res.hostKeySha256) {
        manualTrustedHostKeySha256 = res.hostKeySha256;
        manualHostVerified = false;
        $("manualHostKeyFingerprint").textContent = res.hostKeySha256;
        $("manualHostKeyCard").classList.remove("hidden");
        if (typeof focusViewTarget === "function") {
          focusViewTarget($("manualHostKeyCard"), "#manualTrustHostBtn");
        }
        return;
      }
      if (res?.hostKeyMismatch) {
        $("manualHostKeyCard").classList.add("hidden");
        showError(
          "manualConnectErr",
          `主机公钥指纹不匹配（可能发生中间人攻击或重装系统）：收到 ${res.hostKeySha256 || "未知"}，期望 ${res.expectedHostKeySha256 || "未知"}。`,
        );
        return;
      }
      if (!res?.ok) {
        showError("manualConnectErr", res?.error || "SSH 连接或主机指纹核验失败。");
        return;
      }
      manualTrustedHostKeySha256 = res.hostKeySha256 || manualTrustedHostKeySha256;
      manualHostVerified = Boolean(manualTrustedHostKeySha256);
      $("manualHostKeyCard").classList.add("hidden");
      if (manualHostVerified) {
        $("manualVerifiedFingerprint").textContent = manualTrustedHostKeySha256;
        $("manualVerifiedCard").classList.remove("hidden");
        $("manualSaveConnectBtn").disabled = false;
      }
    } catch (error) {
      showError("manualConnectErr", errText(error));
    } finally {
      $("manualVerifyBtn").disabled = false;
      $("manualTrustHostBtn").disabled = false;
    }
  }

  $("manualVerifyBtn").addEventListener("click", () => {
    invalidateManualVerification();
    void runManualPreflight({ trustNewHostKey: false });
  });
  $("manualTrustHostBtn").addEventListener("click", () => {
    void runManualPreflight({ trustNewHostKey: true });
  });

  $("manualSaveConnectBtn").addEventListener("click", async () => {
    showError("manualConnectErr", "");
    if (!manualHostVerified || !manualTrustedHostKeySha256) {
      showError("manualConnectErr", "请先核验并信任服务器 SSH 主机公钥指纹。");
      return;
    }
    const conn = readManualSshConn({ trustNewHostKey: false });
    const customName = $("manualProfileName").value.trim();
    $("manualSaveConnectBtn").disabled = true;
    $("manualVerifyBtn").disabled = true;
    try {
      const saved = await window.chisa.invoke("vps:save-profile", {
        kind: "cloud-ssh",
        name: customName || `VPS (${conn.host})`,
        ssh: {
          host: conn.host,
          port: conn.port,
          username: conn.username,
          authMethod: conn.authMethod,
          privateKeyPath: conn.privateKeyPath,
          hostKeySha256: manualTrustedHostKeySha256,
          remotePort: 3001,
          deploymentDir: conn.deploymentDir,
        },
        sshSecret: $("manualSaveSshSecret").checked ? conn.secret : "",
        activate: true,
      });
      if (!saved?.ok) {
        showError("manualConnectErr", saved?.error || "保存并连接服务器失败。");
        $("manualSaveConnectBtn").disabled = false;
        return;
      }
      await window.chisa.invoke("window:local", "close");
    } catch (error) {
      showError("manualConnectErr", errText(error));
      $("manualSaveConnectBtn").disabled = false;
    } finally {
      $("manualVerifyBtn").disabled = false;
    }
  });

  $("manualOpenCloudLoginBtn").addEventListener("click", async () => {
    showError("manualDomainErr", "");
    const domain = $("manualDomain").value.trim();
    if (!domain) {
      showError("manualDomainErr", "请先在上方填写已部署的完整域名。");
      $("manualDomain").focus();
      return;
    }
    const httpsPort = Number($("manualHttpsPort").value) || 8443;
    const cleanHost = domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const serverUrl = `https://${cleanHost}${httpsPort === 443 ? "" : `:${httpsPort}`}`;
    await window.chisa.invoke("login:open", { mode: "cloud", serverUrl });
  });

  async function refreshManualCommand() {
    syncManualConnectMode();
    const mode = $("manualMode").value;
    try {
      const res = await window.chisa.invoke("vps:manual-command", {
        mode,
        dir: $("manualDir").value.trim() || "/opt/chisabot",
        domain: mode === "domain" ? $("manualDomain").value.trim() : "",
        httpsPort:
          mode === "domain" ? Number($("manualHttpsPort").value) || 8443 : 8443,
      });
      $("manualCmdText").textContent = res?.command || "";
    } catch (error) {
      $("manualCmdText").textContent = `生成命令失败：${errText(error)}`;
    }
  }
  syncManualConnectMode();
  for (const id of [
    "manualMode",
    "manualDir",
    "manualDomain",
    "manualHttpsPort",
  ]) {
    $(id).addEventListener("input", () => void refreshManualCommand());
    $(id).addEventListener("change", () => void refreshManualCommand());
  }
  $("copyManualBtn").addEventListener("click", async () => {
    const cmd = $("manualCmdText").textContent || "";
    if (!cmd) return;
    const hintEl = $("copyManualHint");
    try {
      await window.chisabotClipboard.writeText(cmd);
      if (typeof announceStatus === "function") {
        announceStatus(hintEl, "已复制到剪贴板");
      } else {
        hintEl.textContent = "已复制到剪贴板";
      }
      setTimeout(() => {
        if (typeof announceStatus === "function") {
          announceStatus(hintEl, "");
        } else {
          hintEl.textContent = "";
        }
      }, 2000);
    } catch {
      if (typeof announceStatus === "function") {
        announceStatus(hintEl, "复制失败，请手动选中复制");
      } else {
        hintEl.textContent = "复制失败，请手动选中复制";
      }
    }
  });

  // ---------- Step 2: 访问模式与可选配置 ----------
  function selectedAccessMode() {
    const checked = document.querySelector('input[name="accessMode"]:checked');
    return checked?.value === "domain" ? "domain" : "ssh-tunnel";
  }

  function syncAccessModeUi() {
    const mode = selectedAccessMode();
    $("modeTunnelCard").classList.toggle("is-selected", mode === "ssh-tunnel");
    $("modeDomainCard").classList.toggle("is-selected", mode === "domain");
    $("domainConfigFields").classList.toggle("hidden", mode !== "domain");
  }
  for (const radio of document.querySelectorAll('input[name="accessMode"]')) {
    radio.addEventListener("change", syncAccessModeUi);
  }
  syncAccessModeUi();

  $("deployProvider").addEventListener("change", () => {
    const provider = $("deployProvider").value;
    $("modelConfigFields").classList.toggle("hidden", !provider);
    if (provider === "openai" && !$("deployBaseUrl").value) {
      $("deployBaseUrl").value = "https://api.openai.com/v1";
    } else if (provider === "anthropic" && !$("deployBaseUrl").value) {
      $("deployBaseUrl").value = "https://api.anthropic.com";
    }
  });

  $("backToStep1Btn").addEventListener("click", () => setStep(1));

  // ---------- Step 3: 实时部署 ----------
  function renderStages() {
    const list = $("stageList");
    list.textContent = "";
    let doneCount = 0;
    for (const s of STAGES) {
      const st = stageState.get(s.id) || { status: "pending", message: "" };
      if (st.status === "ok" || st.status === "warn") doneCount += 1;
      const li = document.createElement("li");
      li.className = "stage-row";
      const left = document.createElement("div");
      left.className = "stage-left";
      const name = document.createElement("span");
      name.className = "stage-name";
      name.textContent = s.label;
      const msg = document.createElement("span");
      msg.className = "stage-msg";
      msg.textContent = st.message || "";
      left.append(name, msg);

      const badge = document.createElement("span");
      badge.className =
        st.status === "ok"
          ? "badge is-ok"
          : st.status === "warn"
            ? "badge is-warn"
            : st.status === "error"
              ? "badge is-danger"
              : "badge";
      badge.textContent =
        st.status === "ok"
          ? "完成"
          : st.status === "warn"
            ? "警告"
            : st.status === "error"
              ? "失败"
              : st.status === "start" || st.status === "running"
                ? "进行中…"
                : "等待";
      li.append(left, badge);
      list.append(li);
    }
    const pct = Math.round((doneCount / STAGES.length) * 100);
    setProgress($("deployProgress"), pct, {
      fillEl: $("deployBar"),
      labelEl: $("deployPercent"),
    });
  }

  function appendLog(line) {
    if (!line) return;
    logLines.push(String(line));
    if (logLines.length > MAX_LOG_LINES) {
      logLines.splice(0, logLines.length - MAX_LOG_LINES);
    }
    const logEl = $("deployLog");
    logEl.textContent = logLines.join("\n");
    logEl.scrollTop = logEl.scrollHeight;
  }

  if (typeof window.chisa.onVpsDeployEvent === "function") {
    window.chisa.onVpsDeployEvent((ev) => {
      if (!ev || typeof ev !== "object") return;
      if (ev.type === "step" && ev.step) {
        const nextStatus = ev.status || "start";
        stageState.set(ev.step, {
          status: nextStatus,
          message: ev.message || "",
        });
        renderStages();
        const announceKey = `${ev.step}:${nextStatus}`;
        if (announceKey !== lastAnnouncedStageKey) {
          lastAnnouncedStageKey = announceKey;
          const stageMeta = STAGES.find((item) => item.id === ev.step);
          const stageLabel = stageMeta ? stageMeta.label : ev.step;
          const statusLabel =
            nextStatus === "ok"
              ? "完成"
              : nextStatus === "warn"
                ? "警告"
                : nextStatus === "error"
                  ? "失败"
                  : "进行中";
          const detail = ev.message ? `，${ev.message}` : "";
          if (typeof announceStatus === "function") {
            announceStatus($("stageLive"), `${stageLabel}：${statusLabel}${detail}`);
          }
        }
        if (ev.message) appendLog(`[${ev.step}] ${ev.message}`);
      } else if (ev.type === "log" && ev.line) {
        appendLog(ev.line);
      } else if (ev.type === "error" && ev.message) {
        appendLog(`[error] ${ev.message}`);
      }
    });
  }

  $("startDeployBtn").addEventListener("click", async () => {
    showError("step2Err", "");
    const mode = selectedAccessMode();
    const domain = $("deployDomain").value.trim();
    const httpsPort = Number($("deployHttpsPort").value) || 8443;
    const adminUser = $("deployAdminUser").value.trim() || "admin";
    const adminPassword = $("deployAdminPass").value;
    if (mode === "domain") {
      if (!domain) {
        showError("step2Err", "请填写已解析到该服务器的域名。");
        $("deployDomain").focus();
        return;
      }
      if (adminPassword.length < 8) {
        showError("step2Err", "请设置至少 8 位管理员登录密码。");
        $("deployAdminPass").focus();
        return;
      }
    }

    if (!trustedHostKeySha256) {
      showError(
        "step2Err",
        "请先返回第一步完成服务器连接预检并确认 SSH 主机公钥指纹。",
      );
      return;
    }

    const conn = readSshConn({ trustNewHostKey: false });
    const plan = {
      mode,
      dir: $("deployDir").value.trim() || "/opt/chisabot",
      domain: mode === "domain" ? domain : "",
      httpsPort,
      tls: $("deployTls").value,
      adminUser: mode === "domain" ? adminUser : "",
      adminPassword: mode === "domain" ? adminPassword : "",
      provider: $("deployProvider").value,
      baseUrl: $("deployBaseUrl").value.trim(),
      model: $("deployModel").value.trim(),
      modelApiKey: $("deployApiKey").value,
    };

    stageState.clear();
    lastAnnouncedStageKey = "";
    logLines.length = 0;
    $("deployLog").textContent = "";
    showError("step3Err", "");
    $("deployHeadline").textContent = "正在自动部署 ChisaBot…";
    $("deployBar").classList.remove("is-ok", "is-error");
    $("cancelDeployBtn").textContent = "取消部署";
    $("cancelDeployBtn").disabled = false;
    $("cancelDeployBtn").classList.remove("hidden");
    $("retryStep2Btn").classList.add("hidden");
    renderStages();
    setStep(3);
    deploying = true;

    try {
      const res = await window.chisa.invoke("vps:deploy-start", { conn, plan });
      deploying = false;
      if (!res?.ok) {
        $("deployHeadline").textContent = res?.cancelled
          ? "部署已取消"
          : "部署未完成";
        $("deployBar").classList.add("is-error");
        showError("step3Err", res?.error || "部署失败，请展开日志排查。");
        $("logDetails").open = true;
        $("cancelDeployBtn").textContent = "取消部署";
        $("cancelDeployBtn").classList.add("hidden");
        $("retryStep2Btn").classList.remove("hidden");
        return;
      }
      $("deployBar").classList.add("is-ok");
      for (const s of STAGES) {
        if (!stageState.has(s.id)) {
          stageState.set(s.id, { status: "ok", message: "已完成" });
        }
      }
      renderStages();

      // 保存新部署的 VPS 环境配置（不立即切换，等用户在第 4 步可选迁移或点「立即连接使用」）
      const customName = $("profileName").value.trim();
      const savePayload =
        mode === "domain"
          ? {
              kind: "cloud-https",
              name: customName || domain,
              serverUrl:
                res.endpoint ||
                `https://${domain}${httpsPort === 443 ? "" : `:${httpsPort}`}`,
              username: adminUser,
              adminPassword,
              activate: false,
            }
          : {
              kind: "cloud-ssh",
              name: customName || `VPS (${conn.host})`,
              ssh: {
                host: conn.host,
                port: conn.port,
                username: conn.username,
                authMethod: conn.authMethod,
                privateKeyPath: conn.privateKeyPath,
                hostKeySha256: res.hostKeySha256 || trustedHostKeySha256,
                remotePort: 3001,
                deploymentDir: plan.dir,
              },
              sshSecret: $("saveSshSecret").checked ? conn.secret : "",
              activate: false,
            };

      const saved = await window.chisa.invoke("vps:save-profile", savePayload);
      $("deployAdminPass").value = "";
      if (saved?.ok && saved.profile) {
        savedProfile = saved.profile;
      } else {
        savedProfile = null;
        showError("step4Err", saved?.error || "保存新 VPS 环境配置失败。");
      }

      const canMigrateNow = Boolean(
        savedProfile && (mode !== "domain" || saved?.authenticated),
      );
      if (saved?.ok && mode === "domain" && !saved?.authenticated) {
        showError(
          "step4Err",
          `已保存云端环境，但自动登录网关未完成${saved?.authWarning ? `（${saved.authWarning}）` : ""}。请先点击「立即连接使用」完成登录后，再在设置中迁移本地数据。`,
        );
      } else if (saved?.ok) {
        showError("step4Err", "");
      }

      renderKvGrid($("successSummary"), [
        ["环境名称", savedProfile?.name || customName || conn.host],
        [
          "访问方式",
          mode === "domain" ? "HTTPS 域名网关" : "SSH 安全隧道（纯 IP）",
        ],
        [
          "访问地址",
          res.endpoint ||
            (mode === "domain"
              ? `https://${domain}:${httpsPort}`
              : `ssh://${conn.username}@${conn.host}:${conn.port}`),
        ],
        ["版本", res.version || "最新"],
      ]);

      $("migrationBox").classList.toggle("hidden", !canMigrateNow);
      if (fromLocal && canMigrateNow) {
        void loadMigrationSummary();
      }
      setStep(4);
    } catch (error) {
      deploying = false;
      $("deployHeadline").textContent = "部署中断";
      $("deployBar").classList.add("is-error");
      showError("step3Err", errText(error));
      $("logDetails").open = true;
      $("cancelDeployBtn").classList.add("hidden");
      $("retryStep2Btn").classList.remove("hidden");
    }
  });

  $("cancelDeployBtn").addEventListener("click", async () => {
    if (!deploying) return;
    $("cancelDeployBtn").disabled = true;
    $("cancelDeployBtn").textContent = "正在取消…";
    $("deployHeadline").textContent = "正在取消部署…";
    await window.chisa.invoke("vps:deploy-cancel").catch(() => {});
  });
  $("retryStep2Btn").addEventListener("click", () => setStep(2));

  // ---------- Step 4: 可选本地数据迁移 + 立即连接 ----------
  async function loadMigrationSummary() {
    showError("step4Err", "");
    $("loadMigrationBtn").disabled = true;
    try {
      const summary = await window.chisa.invoke("migration:summary");
      migrationSummaryData = summary;
      const list = $("migrationChecklist");
      list.textContent = "";

      const makeCheck = (id, label, checked = true, disabled = false) => {
        const wrap = document.createElement("label");
        wrap.className = "check-inline";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = id;
        input.checked = checked && !disabled;
        input.disabled = disabled;
        const span = document.createElement("span");
        span.textContent = label;
        wrap.append(input, span);
        return wrap;
      };

      list.append(
        makeCheck(
          "migModel",
          summary?.modelConfigured
            ? `迁移模型配置与 API 密钥（${summary.modelProvider || ""} / ${summary.modelName || ""}）`
            : "模型配置（本机尚未配置模型）",
          Boolean(summary?.modelConfigured),
          !summary?.modelConfigured,
        ),
        makeCheck(
          "migInstructions",
          summary?.hasUserInstructions
            ? "迁移全局用户指令"
            : "全局用户指令（本机为空）",
          Boolean(summary?.hasUserInstructions),
          !summary?.hasUserInstructions,
        ),
      );
      for (const bot of Array.isArray(summary?.bots) ? summary.bots : []) {
        list.append(
          makeCheck(
            `migBot_${bot.id}`,
            `机器人「${bot.name}」（${bot.skillCount || 0} 技能 · ${bot.memoryCount || 0} 记忆 · ${bot.scheduleCount || 0} 定时任务）`,
            true,
            false,
          ),
        );
      }
      list.classList.remove("hidden");
      $("migrationActions").classList.remove("hidden");
    } catch (error) {
      showError("step4Err", `读取本地数据摘要失败：${errText(error)}`);
    } finally {
      $("loadMigrationBtn").disabled = false;
    }
  }

  $("loadMigrationBtn").addEventListener(
    "click",
    () => void loadMigrationSummary(),
  );

  if (typeof window.chisa.onMigrationProgress === "function") {
    window.chisa.onMigrationProgress((ev) => {
      if (!ev) return;
      $("migrationProgressBox").classList.remove("hidden");
      $("migrationProgressText").textContent =
        `${ev.label || ev.phase}（${ev.completed ?? 0}/${ev.total ?? 0}）${ev.error ? `：${ev.error}` : ""}`;
    });
  }

  $("runMigrationBtn").addEventListener("click", async () => {
    if (!savedProfile) return;
    showError("step4Err", "");
    const bots = [];
    for (const bot of Array.isArray(migrationSummaryData?.bots)
      ? migrationSummaryData.bots
      : []) {
      const box = $(`migBot_${bot.id}`);
      if (box?.checked) bots.push({ botId: bot.id, name: bot.name });
    }
    const selection = {
      migrateModel: Boolean($("migModel")?.checked),
      migrateInstructions: Boolean($("migInstructions")?.checked),
      bots,
    };
    $("runMigrationBtn").disabled = true;
    $("migrationProgressBox").classList.remove("hidden");
    $("migrationResultText").textContent = "正在迁移…";
    try {
      const res = await window.chisa.invoke("migration:run", {
        targetProfileId: savedProfile.id,
        selection,
      });
      if (res?.ok) {
        $("migrationResultText").textContent = "本地数据迁移完成！";
      } else {
        $("migrationResultText").textContent =
          (res?.errors || []).join("；") || "部分项目未能迁移。";
      }
    } catch (error) {
      showError("step4Err", errText(error));
    } finally {
      $("runMigrationBtn").disabled = false;
    }
  });

  $("connectNowBtn").addEventListener("click", async () => {
    if (!savedProfile) {
      await window.chisa.invoke("window:local", "close");
      return;
    }
    showError("step4Err", "");
    $("connectNowBtn").disabled = true;
    try {
      const res = await window.chisa.invoke("profiles:switch", {
        profileId: savedProfile.id,
      });
      if (!res?.ok) {
        showError("step4Err", res?.error || "切换连接新 VPS 失败。");
        $("connectNowBtn").disabled = false;
        return;
      }
      await window.chisa.invoke("window:local", "close");
    } catch (error) {
      showError("step4Err", errText(error));
      $("connectNowBtn").disabled = false;
    }
  });

  $("closeWizardBtn").addEventListener("click", () => {
    void window.chisa.invoke("window:local", "close");
  });

  setStep(1);
})();

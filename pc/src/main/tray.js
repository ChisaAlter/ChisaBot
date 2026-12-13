"use strict";
/**
 * 系统托盘与环境/连接状态视图模型控制器。
 */
const path = require("node:path");

function deploymentKindLabel(kind) {
  if (kind === "local") return "本地模式";
  if (kind === "cloud-ssh") return "SSH 隧道";
  if (kind === "cloud-https") return "云端 HTTPS";
  return "";
}

function extractHostLabel(rawUrl, fallback = "") {
  if (typeof rawUrl === "string" && rawUrl.trim()) {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.host) return parsed.host;
    } catch {}
  }
  return String(fallback || "").trim();
}

function formatEnvironmentLabel(activeProfile, { localPort = 0, serverUrl = "", serverOrigin = "" } = {}) {
  if (activeProfile?.kind === "local") {
    let port = Number.isInteger(localPort) && localPort > 0 ? localPort : 0;
    if (!port && serverOrigin) {
      try {
        const parsed = new URL(serverOrigin);
        const parsedPort = Number(parsed.port);
        if (Number.isInteger(parsedPort) && parsedPort > 0) port = parsedPort;
      } catch {}
    }
    return port > 0 ? `本地模式 (127.0.0.1:${port})` : "本地模式";
  }
  if (activeProfile?.kind === "cloud-ssh") {
    const host = String(activeProfile.ssh?.host || activeProfile.name || "").trim();
    return host ? `SSH 隧道 (${host})` : "SSH 隧道";
  }
  if (activeProfile?.kind === "cloud-https" || serverUrl) {
    const host = extractHostLabel(
      activeProfile?.serverUrl || serverUrl,
      activeProfile?.name || serverUrl,
    );
    return host ? `云端 (${host})` : "云端";
  }
  return "未选择";
}

function sanitizeProfileForUi(profile, activeId) {
  if (!profile) return null;
  return {
    id: profile.id,
    kind: profile.kind,
    name: profile.name,
    ...(profile.serverUrl ? { serverUrl: profile.serverUrl } : {}),
    ...(profile.username ? { username: profile.username } : {}),
    ...(profile.ssh?.host ? { sshHost: profile.ssh.host } : {}),
    ...(profile.ssh?.port ? { sshPort: profile.ssh.port } : {}),
    ...(profile.ssh?.username ? { sshUsername: profile.ssh.username } : {}),
    ...(profile.preferredLocalPort
      ? { preferredLocalPort: profile.preferredLocalPort }
      : {}),
    ...(profile.deviceId ? { deviceId: profile.deviceId } : {}),
    ...(profile.lastUsedAt ? { lastUsedAt: profile.lastUsedAt } : {}),
    isActive: profile.id === activeId,
  };
}

function createTrayController(ctx) {
  const { app, Tray, Menu, nativeImage, Notification, dialog } = ctx.electron;
  const trayIconCache = new Map();
  let lastTrayIconKind = "";
  let lastTrayKey = "";

  function notifySwitchFailure(title, detail) {
    try {
      if (Notification?.isSupported?.()) {
        new Notification({ title, body: detail }).show();
      }
    } catch {}
    try {
      if (typeof dialog?.showMessageBox === "function") {
        void Promise.resolve(
          dialog.showMessageBox({
            type: "error",
            title: "ChisaBot",
            message: title,
            detail,
            buttons: ["知道了"],
          }),
        ).catch(() => {});
        return;
      }
      if (typeof dialog?.showErrorBox === "function") {
        dialog.showErrorBox(title, detail);
      }
    } catch {}
  }

  async function handleTraySwitchProfile(profile) {
    let result;
    try {
      result = await ctx.profileOrchestrator.switchProfile(profile.id);
    } catch (error) {
      result = {
        ok: false,
        error: error?.message
          ? error.message
          : String(error || "切换运行环境失败。"),
      };
    }
    if (result && result.ok === true) return result;
    refreshTray({ forceBroadcast: true, forceRebuild: true });
    const targetTitle =
      profile.kind === "local"
        ? "本地模式"
        : profile.name || deploymentKindLabel(profile.kind) || "目标环境";
    const reason =
      String(result?.error || "").trim() ||
      "未能切换到目标运行环境，已保留当前环境。";
    const title = `切换到${targetTitle}失败`;
    const detail = `${reason}\n\n当前仍保留原运行环境，未发生切换。`;
    ctx.diagnosticsLog?.record?.({
      category: "system",
      level: "error",
      event: "tray_switch_profile_failed",
      message: `${title}：${reason}`,
      detail: { profileId: profile.id, kind: profile.kind },
    });
    notifySwitchFailure(title, detail);
    return { ok: false, error: reason };
  }

  function trayIcon(kind) {
    let cached = trayIconCache.get(kind);
    if (!cached) {
      const image = nativeImage.createFromPath(
        path.join(ctx.ASSETS, `tray-${kind}.png`),
      );
      cached =
        process.platform === "darwin"
          ? image.resize({ width: 18, height: 18 })
          : image;
      trayIconCache.set(kind, cached);
    }
    return cached;
  }

  function statusKind() {
    if (ctx.config.peek().localPaused) return "paused";
    return ctx.agent && ctx.agent.state === "online" ? "online" : "offline";
  }

  function statusText() {
    const local = ctx.config.peek();
    const activeProfile = ctx.config.getActiveProfile?.();
    if (!activeProfile && !local.serverUrl) return "未选择运行环境";
    if (activeProfile?.kind === "local") {
      const st = ctx.localServerManager?.status?.();
      if (st?.status === "starting") return "本地服务启动中…";
      if (st?.status === "migrating") return "本地数据库初始化中…";
      if (st?.status === "error") {
        return `本地服务异常：${String(st.error || "").slice(0, 80)}`;
      }
    }
    if (activeProfile?.kind === "cloud-ssh") {
      const tst = ctx.sshTunnelManager?.status?.(activeProfile.id);
      if (tst?.state === "connecting") return "正在建立 SSH 隧道…";
      if (tst?.state === "reconnecting") return "SSH 隧道重连中…";
      if (tst?.state === "error") {
        return `SSH 隧道异常：${String(tst.error || "").slice(0, 80)}`;
      }
    }
    if (!ctx.config.getToken()) {
      return ctx.enrollIssue || "已登录，但这台电脑还没登记为设备";
    }
    if (local.localPaused) return "紧急停止中";
    switch (ctx.agent?.state) {
      case "online":
        return ctx.agent?.fullAccess ? "在线 · 完全访问" : "在线";
      case "connecting":
        return "正在连接…";
      case "revoked": {
        const { INVALID_TOKEN_DETAIL, invalidTokenHint } =
          ctx.getNodeAgentMod();
        return ctx.agentDetail === INVALID_TOKEN_DETAIL
          ? invalidTokenHint(ctx.agent?.invalidTokenRetryMs)
          : "已被撤销，请重新登记这台电脑";
      }
      default: {
        const why = ctx.agent?.lastError || ctx.agentDetail;
        return why
          ? `离线（自动重连中）：${String(why).slice(0, 120)}`
          : "离线（自动重连中）";
      }
    }
  }

  function listProfilesForUi() {
    const activeId = ctx.config?.peek?.().activeProfileId || "";
    const stored =
      typeof ctx.config?.listProfiles === "function"
        ? ctx.config.listProfiles()
        : [];
    const localStored = stored.find((p) => p.id === "local");
    const localEntry = sanitizeProfileForUi(
      localStored || { id: "local", kind: "local", name: "本机运行" },
      activeId,
    );
    const others = stored
      .filter((p) => p.id !== "local")
      .map((p) => sanitizeProfileForUi(p, activeId))
      .filter(Boolean);
    return {
      activeProfileId: activeId,
      profiles: [localEntry, ...others],
    };
  }

  function refreshTray({ forceBroadcast = false, forceRebuild = false } = {}) {
    if (!ctx.tray) return;
    const kind = statusKind();
    const text = statusText();
    const local = ctx.config.peek();
    const activeProfile = ctx.config.getActiveProfile?.();
    const localSt = ctx.localServerManager?.status?.() || null;
    const sshSt =
      activeProfile?.kind === "cloud-ssh"
        ? ctx.sshTunnelManager?.status?.(activeProfile.id) || null
        : null;
    const currentOrigin =
      typeof ctx.serverOrigin === "function" ? ctx.serverOrigin() : "";
    const envLabel = formatEnvironmentLabel(activeProfile, {
      localPort: localSt?.port || 0,
      serverUrl: local.serverUrl || "",
      serverOrigin: currentOrigin,
    });
    const paused = Boolean(local.localPaused);
    const hasServer = ctx.hasConfiguredEnvironment();
    const isCloudHttps =
      activeProfile?.kind === "cloud-https" ||
      (!activeProfile && Boolean(local.serverUrl));
    const enroll = ctx.profileOrchestrator.needsEnroll();
    const fullAccess = Boolean(ctx.agent?.fullAccess);
    const updStatus = ctx.updater?.state.status || "idle";
    const updVersion = ctx.updater?.state.version || "";
    const updManual = Boolean(ctx.updater?.state.manualInstall);
    const uiProfiles = listProfilesForUi();
    const profilesKey = uiProfiles.profiles
      .map((p) => `${p.id}:${p.name}:${p.isActive ? 1 : 0}`)
      .join(",");
    const localServerKey = localSt
      ? `${localSt.status || ""}:${localSt.port || 0}:${localSt.error || ""}`
      : "";
    const sshTunnelKey = sshSt
      ? `${sshSt.state || ""}:${sshSt.localPort || 0}:${sshSt.error || ""}`
      : "";
    const nextTrayKey = `${kind}|${text}|${uiProfiles.activeProfileId}|${envLabel}|${localServerKey}|${sshTunnelKey}|${profilesKey}|${paused ? 1 : 0}|${hasServer ? 1 : 0}|${isCloudHttps ? 1 : 0}|${enroll ? 1 : 0}|${fullAccess ? 1 : 0}|${updStatus}|${updVersion}|${updManual ? 1 : 0}`;
    const changed = nextTrayKey !== lastTrayKey;
    if (changed || forceRebuild) {
      lastTrayKey = nextTrayKey;
      if (kind !== lastTrayIconKind) {
        lastTrayIconKind = kind;
        ctx.tray.setImage(trayIcon(kind));
      }
      ctx.tray.setToolTip(`ChisaBot · ${envLabel} · ${text}`);
      ctx.tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: `当前模式：${envLabel}`, enabled: false },
          { label: `状态：${text}`, enabled: false },
          { type: "separator" },
          {
            label: "打开 ChisaBot",
            click: () => void ctx.windowManager.openApp(),
          },
          ...(enroll
            ? [
                {
                  label: "重新登记这台电脑",
                  click: () =>
                    void ctx.profileOrchestrator.repairDevice({
                      force: true,
                      manual: true,
                    }),
                },
              ]
            : []),
          ...(hasServer
            ? [
                {
                  label: "绑定手机…",
                  click: () =>
                    void ctx.windowManager.openApp("/settings/devices?pair=1"),
                },
                {
                  label: "这台电脑的权限…",
                  click: () => void ctx.windowManager.openDeviceSettings(),
                },
                {
                  label: "本机设置…",
                  click: () =>
                    void ctx.windowManager.openDeviceSettings("local"),
                },
              ]
            : []),
          ...(updStatus === "downloaded"
            ? [
                {
                  label: `重启以安装 ${updVersion || "新版本"}…`,
                  click: () =>
                    ctx.updateController.openUpdateWindow({ focus: true }),
                },
              ]
            : updStatus === "available" && updManual
              ? [
                  {
                    label: `发现新版本 ${updVersion || ""}（手动下载）…`,
                    click: () =>
                      ctx.updateController.openUpdateWindow({ focus: true }),
                  },
                ]
              : updStatus === "downloading"
                ? [
                    {
                      label: `正在下载新版本 ${updVersion || ""}…`,
                      click: () =>
                        ctx.updateController.openUpdateWindow({ focus: true }),
                    },
                  ]
                : updStatus === "verifying"
                  ? [
                      {
                        label: `正在校验新版本 ${updVersion || ""}…`,
                        click: () =>
                          ctx.updateController.openUpdateWindow({
                            focus: true,
                          }),
                      },
                    ]
                  : updStatus === "error"
                    ? [
                        {
                          label: "更新失败，查看详情或重试…",
                          click: () =>
                            ctx.updateController.openUpdateWindow({
                              focus: true,
                            }),
                        },
                      ]
                    : updStatus === "checking"
                      ? [
                          {
                            label: "正在检查更新…",
                            click: () =>
                              ctx.updateController.openUpdateWindow({
                                focus: true,
                              }),
                          },
                        ]
                      : [
                          {
                            label: "检查更新…",
                            click: () => {
                              if (
                                typeof ctx.updateController
                                  ?.checkForUpdatesManual === "function"
                              ) {
                                void ctx.updateController.checkForUpdatesManual();
                              } else {
                                ctx.updateController?.clearDismissedVersion?.();
                                const active =
                                  ctx.updateController?.ensureUpdaterStarted?.();
                                ctx.updateController?.openUpdateWindow?.({
                                  focus: true,
                                  allowIdle: true,
                                });
                                void active?.check?.();
                              }
                            },
                          },
                        ]),
          { type: "separator" },
          ...(fullAccess
            ? [
                { label: "完全访问已开启", enabled: false },
                {
                  label: "关闭完全访问",
                  click: () => ctx.agent?.setConfig({ fullAccess: "off" }),
                },
              ]
            : []),
          {
            label: paused ? "解除紧急停止…" : "紧急停止（拒绝一切远程操作）",
            click: () => void ctx.profileOrchestrator.requestPaused(!paused),
          },
          { type: "separator" },
          {
            label: "切换运行环境",
            submenu: uiProfiles.profiles.map((p) => ({
              label: `${p.name}（${deploymentKindLabel(p.kind)}）`,
              type: "radio",
              checked: p.isActive,
              click: () => {
                if (!p.isActive) {
                  void handleTraySwitchProfile(p);
                }
              },
            })),
          },
          {
            label: "部署新 VPS…",
            click: () =>
              ctx.windowManager.openVpsWizard({
                fromLocal: activeProfile?.kind === "local",
              }),
          },
          {
            label: "切换服务器…",
            click: () => ctx.windowManager.openLogin("switch"),
          },
          ...(isCloudHttps
            ? [
                {
                  label: "退出登录…",
                  click: () => void ctx.profileOrchestrator.confirmLogout(),
                },
              ]
            : []),
          { type: "separator" },
          {
            label: "退出 ChisaBot",
            click: () => {
              ctx.quitting = true;
              app.quit();
            },
          },
        ]),
      );
    }
    if (changed || forceBroadcast) {
      ctx.windowManager.broadcast();
    }
  }

  function initTray() {
    ctx.tray = new Tray(trayIcon("offline"));
    ctx.tray.on("click", () => void ctx.windowManager.openApp());
    ctx.tray.on("double-click", () => void ctx.windowManager.openApp());
    refreshTray();
    return ctx.tray;
  }

  return {
    trayIcon,
    statusKind,
    deploymentKindLabel,
    formatEnvironmentLabel,
    statusText,
    sanitizeProfileForUi,
    listProfilesForUi,
    handleTraySwitchProfile,
    refreshTray,
    initTray,
  };
}

module.exports = {
  deploymentKindLabel,
  formatEnvironmentLabel,
  sanitizeProfileForUi,
  createTrayController,
};

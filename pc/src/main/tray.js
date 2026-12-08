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
  const { app, Tray, Menu, nativeImage } = ctx.electron;
  const trayIconCache = new Map();
  let lastTrayIconKind = "";
  let lastTrayKey = "";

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

  function refreshTray({ forceBroadcast = false } = {}) {
    if (!ctx.tray) return;
    const kind = statusKind();
    const text = statusText();
    const local = ctx.config.peek();
    const activeProfile = ctx.config.getActiveProfile?.();
    const envName = activeProfile?.name || "";
    const envKindLabel = deploymentKindLabel(activeProfile?.kind);
    const envLabel = envName
      ? `${envName}${envKindLabel ? ` · ${envKindLabel}` : ""}`
      : "未选择";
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
    const nextTrayKey = `${kind}|${text}|${envLabel}|${profilesKey}|${paused ? 1 : 0}|${hasServer ? 1 : 0}|${isCloudHttps ? 1 : 0}|${enroll ? 1 : 0}|${fullAccess ? 1 : 0}|${updStatus}|${updVersion}|${updManual ? 1 : 0}`;
    const changed = nextTrayKey !== lastTrayKey;
    if (changed) {
      lastTrayKey = nextTrayKey;
      if (kind !== lastTrayIconKind) {
        lastTrayIconKind = kind;
        ctx.tray.setImage(trayIcon(kind));
      }
      ctx.tray.setToolTip(`ChisaBot（${envLabel}）· ${text}`);
      ctx.tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: `环境：${envLabel}`, enabled: false },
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
                  : []),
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
                  void ctx.profileOrchestrator.switchProfile(p.id);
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
    statusText,
    sanitizeProfileForUi,
    listProfilesForUi,
    refreshTray,
    initTray,
  };
}

module.exports = {
  deploymentKindLabel,
  sanitizeProfileForUi,
  createTrayController,
};

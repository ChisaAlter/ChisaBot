"use strict";
/**
 * Electron 主进程 IPC 路由器（本机窗口通道 + 网页本机桥通道 + 语音音频通道）。
 */
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const {
  QUICK_ASK_PROMPTS,
  findQuickAskAction,
} = require("../ui/quick-ask-actions");

function registerIpc(ctx) {
  const { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, shell } =
    ctx.electron;
  const { auth, windowChrome, voiceAudio } = ctx.deps;
  const {
    registerClipboardIpc,
  } = require("./clipboard-ipc");
  const wm = ctx.windowManager;
  const tc = ctx.trayController;
  const po = ctx.profileOrchestrator;
  const uc = ctx.updateController;

  function isTopFrame(event) {
    return !!event.senderFrame && !event.senderFrame.parent;
  }

  function fromLocalUi(event) {
    if (!isTopFrame(event)) return false;
    try {
      const file = path.resolve(fileURLToPath(event.senderFrame.url));
      const root = path.resolve(ctx.UI) + path.sep;
      return process.platform === "win32"
        ? file.toLowerCase().startsWith(root.toLowerCase())
        : file.startsWith(root);
    } catch {
      return false;
    }
  }

  function fromChatLocalPage(event) {
    const chat = ctx.windows.chat;
    return Boolean(
      chat &&
        !chat.isDestroyed() &&
        event.sender === chat.webContents &&
        String(event.senderFrame?.url || "").startsWith("file:"),
    );
  }

  function fromSettingsPage(event) {
    const win = ctx.windows.settings;
    const chat = ctx.windows.chat;
    if (!win || win.isDestroyed() || event.sender !== win.webContents ||
        !chat || chat.isDestroyed() || ctx.chatOffline || !isTopFrame(event)) return false;
    const session = ctx.electron.session;
    return event.sender.session === chat.webContents.session &&
      (!session || event.sender.session === session.fromPartition(ctx.activePartition())) &&
      wm.isSettingsUrl(event.senderFrame.url) && ctx.isServerUrl(chat.webContents.getURL());
  }

  function fromServerPage(event) {
    const chat = ctx.windows.chat;
    if (!chat || chat.isDestroyed() || event.sender !== chat.webContents) {
      return false;
    }
    if (!isTopFrame(event)) return false;
    return ctx.isServerUrl(event.senderFrame.url) && !!ctx.serverOrigin();
  }

  function handleLocal(channel, fn) {
    ipcMain.handle(channel, (event, payload) => {
      if (!fromLocalUi(event)) {
        throw new Error("拒绝：调用来源不是 ChisaBot 本机页面。");
      }
      return fn(payload, event);
    });
  }

  function handleWeb(channel, fn) {
    ipcMain.handle(channel, (event, payload) => {
      if (!fromServerPage(event) && !fromSettingsPage(event)) {
        throw new Error("拒绝：只有已登录服务器的页面可以使用本机桥。");
      }
      return fn(payload, event);
    });
  }

  function handleWindow(channel, fn) {
    ipcMain.handle(channel, (event, payload) => {
      const win = webWindow(event);
      if (!win) {
        throw new Error("拒绝：只有应用窗口可以控制自身。");
      }
      return fn(win, payload);
    });
  }

  const tagged = (fn) => async (payload) => {
    try {
      return await fn(payload || {});
    } catch (error) {
      throw new Error(`[${error.kind || "invalid"}] ${error.message}`);
    }
  };

  registerClipboardIpc({
    ipcMain,
    clipboard,
    isTrustedSender: (event) => {
      if (fromLocalUi(event)) return true;
      if (!isTopFrame(event) || !ctx.serverOrigin()) return false;
      return (
        ctx.isServerUrl(event.senderFrame?.url || "") &&
        Boolean(BrowserWindow.fromWebContents(event.sender))
      );
    },
  });

  // ---------- 本机页面（登录 / VPS 向导 / 审批 / 本机确认 / 离线页 / 更新窗） ----------

  handleLocal("state:get", () => po.publicState());
  handleLocal(
    "login:probe",
    tagged(async ({ serverUrl }) => {
      const result = await auth.probe({ fetchImpl: ctx.netFetch, serverUrl });
      return { origin: result.origin, gateway: result.gateway };
    }),
  );
  handleLocal(
    "login:submit",
    tagged((input) => po.submitLogin(input)),
  );
  handleLocal("login:forget", (serverUrl) => {
    const recent = (ctx.config.peek().recentServers || []).filter(
      (s) => s !== serverUrl,
    );
    ctx.config.set({ recentServers: recent });
    return recent;
  });
  handleLocal("login:open", (opts) => {
    if (opts && typeof opts === "object" && opts.mode === "cloud") {
      const serverUrl =
        typeof opts.serverUrl === "string" ? opts.serverUrl.trim() : "";
      if (ctx.windows.vpsWizard && !ctx.windows.vpsWizard.isDestroyed()) {
        ctx.windows.vpsWizard.close();
      }
      wm.openLogin({
        mode: "cloud",
        ...(serverUrl ? { serverUrl } : {}),
      });
      return true;
    }
    if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
      ctx.windows.login.close();
    }
    wm.openChat();
  });
  handleLocal("mode:start-local", async () => {
    const started = await po.startLocalMode({ openWindow: true });
    return {
      ok: true,
      origin: started.origin,
      port: started.port,
      dataDir: started.dataDir,
    };
  });
  handleLocal("profiles:list", () => tc.listProfilesForUi());
  handleLocal("profiles:switch", async ({ profileId } = {}) =>
    po.switchProfile(profileId, { openWindow: true }),
  );
  handleLocal("profiles:delete", async ({ profileId } = {}) =>
    po.deleteProfile(profileId),
  );
  handleLocal("vps:open-wizard", (opts = {}) => {
    wm.openVpsWizard(opts && typeof opts === "object" ? opts : {});
    return true;
  });
  handleLocal("vps:pick-key-file", async () => {
    const parent =
      (ctx.windows.vpsWizard && !ctx.windows.vpsWizard.isDestroyed()
        ? ctx.windows.vpsWizard
        : null) ||
      (ctx.windows.login && !ctx.windows.login.isDestroyed()
        ? ctx.windows.login
        : null);
    const result = await dialog.showOpenDialog(parent || undefined, {
      title: "选择 SSH 私钥文件",
      defaultPath: path.join(os.homedir(), ".ssh"),
      properties: ["openFile", "showHiddenFiles", "dontAddToRecent"],
    });
    return result.canceled ? "" : result.filePaths[0] || "";
  });
  handleLocal("vps:preflight", async (conn = {}) => {
    const { preflightVps } = ctx.getSshDeployerMod();
    return preflightVps(conn && typeof conn === "object" ? conn : {});
  });
  handleLocal("vps:deploy-start", async ({ conn, plan } = {}) => {
    if (ctx.activeVpsDeploy) {
      try {
        ctx.activeVpsDeploy.cancel();
      } catch {}
      ctx.activeVpsDeploy = null;
    }
    const { deployVps } = ctx.getSshDeployerMod();
    const run = deployVps(
      conn && typeof conn === "object" ? conn : {},
      plan && typeof plan === "object" ? plan : {},
      (ev) => po.sendVpsDeployEvent(ev),
      { bootstrapScriptPath: po.resolveVpsBootstrapPath() },
    );
    ctx.activeVpsDeploy = run;
    try {
      return await run.promise;
    } finally {
      if (ctx.activeVpsDeploy === run) ctx.activeVpsDeploy = null;
    }
  });
  handleLocal("vps:deploy-cancel", () => {
    if (ctx.activeVpsDeploy) {
      try {
        ctx.activeVpsDeploy.cancel();
      } catch {}
      ctx.activeVpsDeploy = null;
      return true;
    }
    return false;
  });
  handleLocal("vps:manual-command", (plan = {}) => {
    const { buildManualCommand } = ctx.getSshDeployerMod();
    return {
      command: buildManualCommand(plan && typeof plan === "object" ? plan : {}),
    };
  });
  handleLocal("vps:save-profile", async (input = {}) => {
    const dataIn = input && typeof input === "object" ? input : {};
    const kind = dataIn.kind === "cloud-https" ? "cloud-https" : "cloud-ssh";
    if (kind === "cloud-ssh") {
      const sshHost = String(dataIn.ssh?.host || "").trim();
      const sshFingerprint = String(dataIn.ssh?.hostKeySha256 || "").trim();
      if (!sshHost) {
        return { ok: false, error: "缺少 SSH 主机地址。" };
      }
      if (!sshFingerprint) {
        return {
          ok: false,
          error: "缺少已验证的 SSH 主机公钥指纹，请先完成服务器预检并确认指纹。",
        };
      }
    }
    const normalizedServerUrl =
      kind === "cloud-https" && dataIn.serverUrl
        ? auth.normalizeServerUrl(dataIn.serverUrl)
        : "";
    if (kind === "cloud-https" && !normalizedServerUrl) {
      return { ok: false, error: "缺少有效的云端 HTTPS 服务器地址。" };
    }
    const saved = ctx.config.upsertProfile({
      ...(dataIn.id ? { id: String(dataIn.id).trim() } : {}),
      kind,
      name:
        String(dataIn.name || "").trim() ||
        (kind === "cloud-https"
          ? new URL(normalizedServerUrl).host || normalizedServerUrl
          : String(dataIn.ssh?.host || "云端 VPS")),
      ...(normalizedServerUrl ? { serverUrl: normalizedServerUrl } : {}),
      ...(dataIn.username ? { username: String(dataIn.username).trim() } : {}),
      ...(dataIn.ssh ? { ssh: dataIn.ssh } : {}),
    });
    if (typeof dataIn.sshSecret === "string" && dataIn.sshSecret) {
      ctx.config.setProfileSshSecret(saved.id, dataIn.sshSecret);
    }

    let authenticated = kind === "cloud-ssh";
    let authWarning = "";
    const transientPassword =
      typeof dataIn.adminPassword === "string" ? dataIn.adminPassword : "";
    if (
      kind === "cloud-https" &&
      transientPassword &&
      saved.serverUrl &&
      saved.username
    ) {
      const targetPart = ctx.partitionForProfile(saved);
      ctx.ensureSessionConfigured(targetPart);
      try {
        const sessionInfo = await auth.login({
          fetchImpl: ctx.netFetch,
          serverUrl: saved.serverUrl,
          username: saved.username,
          password: transientPassword,
          remember: true,
        });
        await ctx.injectCookies(
          saved.serverUrl,
          sessionInfo.cookies,
          targetPart,
        );
        authenticated = true;
      } catch (loginErr) {
        authWarning = loginErr?.message
          ? loginErr.message
          : String(loginErr || "自动登录云端网关失败");
      }
    }

    if (dataIn.activate === true) {
      const switched = await po.switchProfile(saved.id, {
        openWindow: dataIn.openWindow !== false,
        keepLocalRunning: dataIn.keepLocalRunning === true,
      });
      if (!switched.ok) {
        return {
          ok: false,
          authenticated,
          ...(authWarning ? { authWarning } : {}),
          error: switched.error,
          profile: tc.sanitizeProfileForUi(
            saved,
            ctx.config.peek().activeProfileId,
          ),
        };
      }
    } else {
      tc.refreshTray({ forceBroadcast: true });
    }
    return {
      ok: true,
      authenticated,
      ...(authWarning ? { authWarning } : {}),
      profile: tc.sanitizeProfileForUi(
        saved,
        ctx.config.peek().activeProfileId,
      ),
    };
  });
  handleLocal("migration:summary", () => po.handleMigrationSummary());
  handleLocal("migration:run", (input = {}) =>
    po.handleRunMigration({
      targetProfileId: input?.targetProfileId,
      selection: input?.selection,
      fromWeb: false,
    }),
  );
  handleLocal("paused:set", async (paused) => {
    await po.requestPaused(!!paused);
    return po.publicState();
  });
  handleLocal("chat:retry", () => wm.retryChat({ manual: true }));
  handleLocal("launcher:open", () => {
    wm.openOfflineLauncher({ reason: ctx.lastOfflineInfo?.reason || "" });
    return true;
  });
  handleLocal("launcher:retry", () => wm.retryFromLauncher());
  handleLocal("approval:current", () => ctx.currentApproval?.request ?? null);
  handleLocal("approval:decide", ({ id, decision }) => {
    if (ctx.currentApproval && ctx.currentApproval.request.id === id) {
      ctx.currentApproval.resolve(decision === "approve" ? "approve" : "deny");
      ctx.currentApproval = null;
      ctx.approvalWindow?.close();
    }
  });
  handleLocal("update:current", () => uc.currentUpdatePayload());
  handleLocal("update:answer", ({ restart, manualInstall, snoozeMs } = {}) => {
    if (manualInstall === true) {
      const opened = uc.openManualUpdateDownload();
      ctx.updateWindow?.close();
      return opened;
    }
    if (restart === true) return uc.installUpdateNow();
    uc.dismissCurrentVersion?.({ snoozeMs });
    ctx.updateWindow?.close();
    return false;
  });
  handleLocal("update:retry", async () => {
    uc.clearDismissedVersion();
    const activeUpdater = uc.ensureUpdaterStarted();
    return activeUpdater ? activeUpdater.check() : uc.currentUpdatePayload();
  });
  handleLocal("update:download-latest", () => uc.openManualUpdateDownload());
  handleLocal("update:rollback", () => uc.requestRollback());
  handleLocal("window:local", (action, event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win === ctx.windows.chat) return false;
    if (action === "minimize" && win.isMinimizable()) win.minimize();
    else if (action === "toggle-maximize" && win.isMaximizable()) {
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    } else if (action === "close") win.close();
    else return false;
    return true;
  });
  handleLocal("dialog:fit", ({ height } = {}, event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (
      !win ||
      win.isDestroyed() ||
      (win !== ctx.approvalWindow && win !== ctx.confirmWindow)
    ) {
      return false;
    }
    const h = windowChrome.fitHeight(height);
    if (!h) return false;
    const width = wm.dialogWidth.get(win) || win.getBounds().width;
    const applyDialogBounds = () => {
      if (win.isDestroyed()) return;
      const b = win.getBounds();
      const contentBounds =
        typeof win.getContentBounds === "function"
          ? win.getContentBounds()
          : null;
      const chromeDelta = contentBounds
        ? Math.max(0, b.height - contentBounds.height)
        : 0;
      const targetHeight = h + chromeDelta;
      if (Math.abs(b.height - targetHeight) >= 2 || b.width !== width) {
        if (win === ctx.approvalWindow) {
          win.setBounds({
            x: b.x,
            y: b.y + b.height - targetHeight,
            width,
            height: targetHeight,
          });
        } else {
          win.setBounds({
            x: b.x,
            y: Math.round(b.y + (b.height - targetHeight) / 2),
            width,
            height: targetHeight,
          });
        }
      }
    };
    applyDialogBounds();
    wm.pendingShow.get(win)?.();
    // macOS modal sheets (`parent` + `modal: true`) strip titlebar chrome during
    // `show()` (`NSWindow -beginSheet:`), shrinking the content viewport below `h`.
    // Re-sync content size immediately after showing so dialog buttons never clip.
    if (!win.isDestroyed() && typeof win.getContentBounds === "function") {
      const shownContent = win.getContentBounds();
      if (
        Math.abs(shownContent.height - h) >= 2 ||
        shownContent.width !== width
      ) {
        if (typeof win.setContentSize === "function") {
          win.setContentSize(width, h);
        } else {
          applyDialogBounds();
        }
      }
    }
    return true;
  });
  handleLocal("confirm:current", () => ctx.confirmCurrent?.request ?? null);
  handleLocal("confirm:answer", ({ id, ok }) => {
    if (ctx.confirmCurrent && ctx.confirmCurrent.request.id === id) {
      ctx.confirmCurrent.resolve(ok === true);
      ctx.confirmCurrent = null;
      ctx.confirmWindow?.close();
    }
  });
  handleLocal("quick-ask:state", () => wm.quickAskUiState());
  handleLocal("quick-ask:hide", () => wm.hideQuickAsk());
  handleLocal("quick-ask:clear-pending", () => wm.clearPendingQuickAskPrompt());
  handleLocal("quick-ask:submit", (input = {}) => {
    const data = input && typeof input === "object" ? input : {};
    const actionId = typeof data.actionId === "string" ? data.actionId : "";
    const rawText = typeof data.text === "string" ? data.text.trim() : "";
    const action = actionId ? findQuickAskAction(actionId) : undefined;

    if (
      action?.submitMode === "navigate" &&
      typeof action.targetPath === "string" &&
      action.targetPath.startsWith("/")
    ) {
      wm.hideQuickAsk();
      void wm.openApp(action.targetPath);
      return true;
    }

    if (action?.submitMode === "clipboard" || data.attachClipboard === true) {
      let clip = "";
      try {
        clip = String(clipboard?.readText?.() || "").trim();
      } catch {}
      if (clip) {
        const snippet = clip.slice(0, 2000);
        if (rawText) {
          return wm.deliverQuickAskPrompt({
            text: `${rawText}\n\n---\n${snippet}`,
            mode: "prefill",
          });
        }
        return wm.deliverQuickAskPrompt({
          text: snippet,
          sourceLabel: action?.sourceLabel || "剪贴板上下文",
          mode: "quote",
        });
      }
      return wm.deliverQuickAskPrompt({
        text:
          rawText ||
          action?.fallbackPrompt ||
          QUICK_ASK_PROMPTS.clipboardFallback,
        mode: "prefill",
      });
    }

    if (action?.submitMode === "quote") {
      if (rawText) {
        return wm.deliverQuickAskPrompt({
          text: rawText,
          sourceLabel: action.sourceLabel || "快捷追问",
          mode: "quote",
        });
      }
      return wm.deliverQuickAskPrompt({
        text: action.fallbackPrompt || QUICK_ASK_PROMPTS.quoteEmpty,
        mode: "prefill",
      });
    }

    if (action && typeof action.prompt === "string" && action.prompt.trim()) {
      return wm.deliverQuickAskPrompt({
        text: action.prompt,
        mode: action.submitMode === "brief" ? "brief" : "prefill",
      });
    }

    if (!rawText) return false;
    return wm.deliverQuickAskPrompt({
      text: rawText,
      sourceLabel:
        typeof data.sourceLabel === "string" ? data.sourceLabel : undefined,
      mode: data.mode === "quote" ? "quote" : "prefill",
    });
  });

  // ---------- 网页本机桥（web-preload.js → window.chisabotPC） ----------

  handleWeb("pc:state", () => po.webLocalState());
  handleWeb("pc:streaming-active", (active, event) => {
    if (!fromServerPage(event)) return false;
    if (typeof active !== "boolean") return false;
    return wm.setStreamingActive?.(active, ctx.windows.chat) ?? false;
  });
  handleWeb("window:open-settings", (href, event) =>
    fromServerPage(event) && wm.openSettings(href),
  );
  handleWeb("window:open-workspace", (href, event) =>
    fromSettingsPage(event) && wm.openWorkspace(href),
  );
  handleWeb("window:prefill-chat", (payload, event) => {
    if (!fromSettingsPage(event)) return false;
    const ok = wm.deliverQuickAskPrompt({
      text: payload?.text,
      sourceLabel: payload?.sourceLabel,
      mode: payload?.sourceLabel ? "quote" : "prefill",
    });
    if (ok) wm.focusMainWindow(ctx.windows.chat);
    return ok;
  });
  function webWindow(event) {
    if (fromSettingsPage(event)) return ctx.windows.settings;
    if (fromServerPage(event) || fromChatLocalPage(event)) return ctx.windows.chat;
    return null;
  }
  ipcMain.on("window:minimize", (event) => webWindow(event)?.minimize());
  ipcMain.on("window:toggle-maximize", (event) => {
    const win = webWindow(event);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on("window:close", (event) => webWindow(event)?.close());
  handleWindow("window:is-maximized", (win) => win.isMaximized());
  ipcMain.on("window:toggle-compact", (event) => {
    const win = webWindow(event);
    if (win && win === ctx.windows.chat) {
      ctx.activeChatBoundsTracker?.refreshSnapshot();
      wm.compactWindows().toggle(win);
    }
  });
  handleWindow("window:is-compact", (win) =>
    win === ctx.windows.chat && wm.compactWindows().isCompact(win),
  );
  handleWeb("pc:set", (patch, event) =>
    po.setLocal(patch && typeof patch === "object" ? patch : {}, {
      parentWindow: webWindow(event),
    }),
  );
  handleWeb("pc:pick-folders", async (_, event) => {
    const result = await dialog.showOpenDialog(webWindow(event), {
      title: "选择允许机器人访问的文件夹",
      properties: [
        "openDirectory",
        "multiSelections",
        "createDirectory",
        "dontAddToRecent",
      ],
    });
    return result.canceled ? [] : result.filePaths;
  });
  handleWeb("pc:logout", (_, event) =>
    po.confirmLogout({ parentWindow: webWindow(event) }),
  );
  handleWeb("pc:enroll", async (_, event) => {
    if (ctx.agent?.state === "revoked" && ctx.agentDetail !== "设备令牌无效") {
      const ok = await wm.confirmLocal({
        title: "重新登记这台电脑？",
        description:
          "这台电脑之前被撤销了关联。重新登记后它会作为新设备出现在设备列表里，能力默认「询问」（每次要你批准）。",
        confirmLabel: "重新登记",
        parent: webWindow(event),
      });
      if (!ok) {
        return {
          status: "cancelled",
          message: "已取消。",
          state: po.webLocalState(),
        };
      }
    }
    const result = await po.repairDevice({ force: true, manual: true });
    return {
      status: result.status,
      message: result.message,
      state: po.webLocalState(),
    };
  });
  handleWeb("pc:reconnect", async () => {
    if (po.needsEnroll() && ctx.agent?.state !== "revoked") {
      const result = await po.repairDevice({ manual: false });
      return {
        status: result.status,
        message: result.message,
        state: po.webLocalState(),
      };
    }
    if (!ctx.agent) po.startAgent();
    else ctx.agent.reconnectNow();
    return {
      status: "reconnecting",
      message: "正在重新连接…",
      state: po.webLocalState(),
    };
  });
  handleWeb("pc:check-update", async () => {
    const activeUpdater = uc.ensureUpdaterStarted();
    const next = activeUpdater
      ? await activeUpdater.check()
      : { supported: false, status: "idle" };
    if (
      ["downloading", "verifying", "downloaded"].includes(next?.status) ||
      (next?.status === "available" && next?.manualInstall)
    ) {
      uc.clearDismissedVersion();
      uc.openUpdateWindow({ focus: true });
    }
    return next;
  });
  handleWeb("pc:install-update", () => {
    uc.clearDismissedVersion();
    if (
      ctx.updater?.state.manualInstall &&
      (ctx.updater?.state.status === "available" ||
        ctx.updater?.state.status === "error")
    ) {
      return uc.openManualUpdateDownload();
    }
    return uc.openUpdateWindow({ focus: true });
  });
  handleWeb("pc:security-audit", () => ctx.config.securityAudit());
  handleWeb("pc:harden-permissions", async () => {
    const audit = await ctx.config.hardenPermissions();
    wm.broadcast();
    return audit;
  });
  handleWeb("pc:focus-window", () => {
    wm.focusMainWindow(ctx.windows.chat);
    return true;
  });
  handleWeb("pc:consume-deep-link", (_, event) => {
    if (!fromServerPage(event)) return null;
    if (!ctx.pendingDeepLink) return null;
    const next = {
      kind: ctx.pendingDeepLink.kind,
      ...(ctx.pendingDeepLink.agentId
        ? { agentId: ctx.pendingDeepLink.agentId }
        : {}),
      ...(ctx.pendingDeepLink.channelId
        ? { channelId: ctx.pendingDeepLink.channelId }
        : {}),
      pathname: ctx.pendingDeepLink.pathname,
    };
    ctx.pendingDeepLink = null;
    return next;
  });
  handleWeb("pc:consume-quick-ask-prompt", (_, event) => {
    if (!fromServerPage(event)) return null;
    if (!ctx.pendingQuickAskPrompt) return null;
    const next = ctx.pendingQuickAskPrompt;
    ctx.pendingQuickAskPrompt = null;
    wm.broadcast?.();
    return next;
  });
  handleWeb("pc:appearance", (value) => {
    const prev = ctx.config.peek().appearance || {};
    const prevTheme = wm.resolveAppearanceTheme(prev.theme) || "sky";
    const next = {
      dark: typeof value?.dark === "boolean" ? value.dark : null,
      theme: wm.resolveAppearanceTheme(value?.theme) || prevTheme,
      material:
        typeof value?.material === "string" &&
        wm.APPEARANCE_VALID_MATERIALS.has(value.material)
          ? value.material
          : prev.material || "glass",
      canvas:
        typeof value?.canvas === "string" &&
        wm.APPEARANCE_VALID_CANVASES.has(value.canvas)
          ? value.canvas
          : prev.canvas || "pure",
      sky: value?.sky !== false,
    };
    if (
      prev.dark !== next.dark ||
      prev.theme !== next.theme ||
      prev.material !== next.material ||
      prev.canvas !== next.canvas ||
      prev.sky !== next.sky
    ) {
      ctx.config.set({ appearance: next });
      nativeTheme.themeSource =
        next.dark === null ? "system" : next.dark ? "dark" : "light";
      wm.broadcast("appearance");
      if (prev.dark !== next.dark || prev.theme !== next.theme) {
        wm.refreshWindowBackgrounds(next);
      }
    }
    return true;
  });
  handleWeb("pc:diagnostics-export", () =>
    ctx.diagnosticsLog.buildExportPayload({
      clientVersion: ctx.pkg.version,
      agentState: ctx.agent?.state || "offline",
      accessibilityGrants:
        ctx.getAccessibilityBridge().authorizer.snapshot().grants.length,
    }),
  );
  handleWeb("pc:browser-profiles", () =>
    ctx.getBrowserBridge().discoverProfiles(),
  );
  handleWeb("pc:profiles-list", () => tc.listProfilesForUi());
  handleWeb("pc:profiles-switch", async ({ profileId } = {}) =>
    po.switchProfile(profileId, { openWindow: true }),
  );
  handleWeb("pc:profiles-delete", async ({ profileId } = {}) =>
    po.deleteProfile(profileId),
  );
  handleWeb("pc:open-launcher", ({ mode } = {}) => {
    if (mode === "vps") {
      wm.openVpsWizard({
        fromLocal: ctx.config.getActiveProfile()?.kind === "local",
      });
      return true;
    }
    wm.openLogin({ mode: mode === "cloud" ? "cloud" : "choose" });
    return true;
  });
  handleWeb("pc:open-vps-wizard", (opts = {}) => {
    wm.openVpsWizard({
      fromLocal:
        opts?.fromLocal === true ||
        ctx.config.getActiveProfile()?.kind === "local",
    });
    return true;
  });
  handleWeb("pc:open-local-data-dir", async () => {
    const dir = path.join(app.getPath("userData"), "local-server");
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
    const errText = await shell.openPath(dir);
    return !errText;
  });
  handleWeb("pc:migration-summary", () => po.handleMigrationSummary());
  handleWeb("pc:migration-run", (input = {}, event) =>
    po.handleRunMigration({
      targetProfileId: input?.targetProfileId,
      selection: input?.selection,
      fromWeb: true,
      parentWindow: webWindow(event),
    }),
  );
  voiceAudio.registerVoiceAudioIpc(ipcMain, {
    verifySender: fromServerPage,
  });
}

module.exports = { registerIpc };

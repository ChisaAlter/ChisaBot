"use strict";
/**
 * 运行环境编排器（本地内置服务端、SSH 隧道、多环境切换/删除、数据迁移、设备节点与登录状态）。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function createProfileOrchestrator(ctx) {
  const {
    app,
    Notification,
    clipboard,
    desktopCapturer,
    screen,
    session,
    shell,
  } = ctx.electron;
  const { auth, ensureEnrolled, desktopPrefs } = ctx.deps;

  let lastReadyLocalOrigin = "";
  let lastReadyLocalToken = "";
  let activeRecovery = null;
  let startingLocalMode = false;

  function resolveVpsBootstrapPath() {
    const candidates = [];
    if (app.isPackaged && process.resourcesPath) {
      candidates.push(
        path.join(
          process.resourcesPath,
          "local-server",
          "deploy",
          "vps-bootstrap.sh",
        ),
      );
    }
    candidates.push(
      path.join(
        ctx.ROOT_DIR,
        "..",
        "build-stage",
        "local-server",
        "core",
        "deploy",
        "vps-bootstrap.sh",
      ),
      path.join(
        ctx.ROOT_DIR,
        "..",
        "build-stage",
        "local-server",
        "deploy",
        "vps-bootstrap.sh",
      ),
      path.join(ctx.ROOT_DIR, "..", "..", "deploy", "vps-bootstrap.sh"),
    );
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return candidates[candidates.length - 1];
  }

  function sendLocalStatus(payload) {
    for (const win of [ctx.windows.login, ctx.windows.vpsWizard]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send("local:status", payload);
      }
    }
  }

  function sendVpsDeployEvent(payload) {
    if (ctx.windows.vpsWizard && !ctx.windows.vpsWizard.isDestroyed()) {
      ctx.windows.vpsWizard.webContents.send("vps:deploy-event", payload);
    }
  }

  function sendMigrationProgress(payload) {
    for (const win of [ctx.windows.vpsWizard, ctx.windows.login]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send("migration:progress", payload);
      }
    }
    for (const win of [ctx.windows.chat, ctx.windows.settings]) {
      if (win && !win.isDestroyed() && !ctx.chatOffline && ctx.isServerUrl(win.webContents.getURL())) {
        win.webContents.send("pc:migration-progress", payload);
      }
    }
  }

  async function injectLocalSessionCookie(origin, sessionToken) {
    const ses = ctx.ensureSessionConfigured("persist:chisabot-local");
    await ses.cookies.set({
      url: `${origin}/`,
      name: "chisabot_local_token",
      value: sessionToken,
      path: "/",
      secure: false,
      httpOnly: true,
      sameSite: "lax",
    });
    await ses.cookies.flushStore();
  }

  async function enrollWithLocalToken({ serverUrl, localToken, info }) {
    const response = await ctx.loopbackFetch(`${serverUrl}/api/devices/enroll`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: serverUrl,
        Accept: "application/json",
        "X-ChisaBot-Local-Token": localToken,
      },
      body: JSON.stringify(info || {}),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(
        body?.error || body?.message || `本地设备登记失败（${response.status}）。`,
      );
    }
    const body = await response.json();
    if (!body?.token || !body?.device) {
      throw new Error("本地服务端返回的设备登记结果无效。");
    }
    return body;
  }

  async function ensureLocalDeviceEnrolled(origin, sessionToken) {
    const existingToken = ctx.config.getToken();
    if (existingToken) {
      const check = await auth
        .checkToken({
          fetchImpl: ctx.loopbackFetch,
          serverUrl: origin,
          token: existingToken,
        })
        .catch(() => ({ ok: false }));
      if (check.ok) return check.device;
      if (check.revoked || check.invalid) ctx.config.setToken(null);
    }
    if (!ctx.config.getToken()) {
      const result = await enrollWithLocalToken({
        serverUrl: origin,
        localToken: sessionToken,
        info: {
          ...ctx.clientInfo(),
          name: ctx.config.peek().deviceName || os.hostname(),
        },
      });
      ctx.config.set({
        deviceId: result.device.id,
        deviceName: result.device.name,
        localPaused: false,
      });
      ctx.config.setToken(result.token);
      return result.device;
    }
    return null;
  }

  function ensureLocalServerManager() {
    if (ctx.localServerManager) return ctx.localServerManager;
    const { createLocalServerManager } = ctx.getLocalServerMod();
    ctx.localServerManager = createLocalServerManager({
      userDataDir: app.getPath("userData"),
      resourcesPath: app.isPackaged ? process.resourcesPath : "",
      devRoot: path.resolve(ctx.ROOT_DIR, ".."),
      execPath: process.execPath,
      // PGlite's WASM initialization and migrations can exceed a minute under Rosetta.
      readyTimeoutMs: app.runningUnderARM64Translation ? 120_000 : undefined,
      fetchImpl: ctx.loopbackFetch,
      preferredPort: ctx.config.peek().localServer?.preferredPort || 18431,
      legacyMasterKeyProvider: () => ctx.config.inspectLegacyLocalMasterKey(),
      onLegacyMasterKeyMigrated: (migratedKey) =>
        ctx.config.clearLegacyLocalMasterKeyAsync({ expectedKey: migratedKey }),
      resolveSystemProxy: async (probeUrl) => {
        try {
          const targetSession =
            typeof session?.fromPartition === "function" &&
            typeof ctx.activePartition === "function"
              ? session.fromPartition(ctx.activePartition())
              : session?.defaultSession;
          if (typeof targetSession?.resolveProxy !== "function") {
            return "DIRECT";
          }
          return await targetSession.resolveProxy(String(probeUrl));
        } catch {
          return "DIRECT";
        }
      },
      onStatusChange: (status) => {
        ctx.refreshEgressPolicy();
        sendLocalStatus(status);
        if (
          status?.status === "ready" &&
          status?.origin &&
          ctx.config?.getActiveProfile?.()?.kind === "local"
        ) {
          const token = ctx.localServerManager?.getSessionToken?.() || "";
          const prevOrigin = lastReadyLocalOrigin;
          const prevToken = lastReadyLocalToken;
          const originChanged = Boolean(
            prevOrigin && prevOrigin !== status.origin,
          );
          const restarted = Boolean(
            prevToken && (originChanged || token !== prevToken),
          );
          lastReadyLocalOrigin = status.origin;
          lastReadyLocalToken = token;
          if ((restarted || ctx.chatOffline) && token) {
            void (async () => {
              await injectLocalSessionCookie(status.origin, token);
              ctx.refreshEgressPolicy();
              if (originChanged || ctx.chatOffline) {
                await ensureLocalDeviceEnrolled(status.origin, token).catch(
                  () => {},
                );
              }
              startAgent();
              const win = ctx.windows.chat;
              if (win && !win.isDestroyed()) {
                if (ctx.chatOffline) {
                  if (!activeRecovery && !startingLocalMode) {
                    ctx.windowManager?.recoverOfflineChatWindow?.(
                      status.origin,
                    );
                  }
                } else if (originChanged) {
                  ctx.windowManager?.openChat?.(ctx.lastWebPath || "/");
                } else {
                  win.webContents.reload();
                }
              }
            })().catch(() => {});
          }
        } else if (status?.status === "stopped") {
          lastReadyLocalOrigin = "";
          lastReadyLocalToken = "";
        }
        ctx.trayController.refreshTray({ forceBroadcast: true });
      },
    });
    return ctx.localServerManager;
  }

  function ensureSshTunnelManager() {
    if (ctx.sshTunnelManager) return ctx.sshTunnelManager;
    const { createSshTunnelManager } = ctx.getSshTunnelMod();
    ctx.sshTunnelManager = createSshTunnelManager({
      onStateChange: (status) => {
        ctx.refreshEgressPolicy();
        const active = ctx.config?.getActiveProfile?.();
        if (
          status?.state === "connected" &&
          status?.localOrigin &&
          active?.kind === "cloud-ssh" &&
          (!status.profileId || status.profileId === active.id) &&
          ctx.chatOffline &&
          !activeRecovery
        ) {
          ctx.ensureSessionConfigured(ctx.partitionForProfile(active));
          ctx.refreshEgressPolicy();
          ctx.windowManager?.recoverOfflineChatWindow?.(status.localOrigin);
        }
        ctx.trayController.refreshTray({ forceBroadcast: true });
      },
    });
    return ctx.sshTunnelManager;
  }

  function bumpProfileSwitchEpoch() {
    ctx.profileSwitchEpoch = (ctx.profileSwitchEpoch || 0) + 1;
  }

  function isWindowMatchingPartitionAndOrigin(
    win,
    expectedPartition,
    expectedOrigin,
  ) {
    if (!win || win.isDestroyed?.()) return false;
    try {
      if (
        typeof session?.fromPartition === "function" &&
        win.webContents?.session &&
        win.webContents.session !== session.fromPartition(expectedPartition)
      ) {
        return false;
      }
    } catch {}
    try {
      const rawUrl = win.webContents?.getURL?.() || "";
      if (!rawUrl || !expectedOrigin) return false;
      return new URL(rawUrl).origin === new URL(expectedOrigin).origin;
    } catch {
      return false;
    }
  }

  async function startLocalMode({ openWindow = true } = {}) {
    const mgr = ensureLocalServerManager();
    startingLocalMode = true;
    let started;
    try {
      started = await mgr.start();
    } finally {
      startingLocalMode = false;
    }
    lastReadyLocalOrigin = started.origin;
    lastReadyLocalToken = started.sessionToken;

    const prevProfile = ctx.config.getActiveProfile();
    const switchingIntoLocal = prevProfile?.id !== "local";

    clearInterval(ctx.chatRetryTimer);
    ctx.chatRetryTimer = null;
    ctx.windowManager.cancelChatRetry();

    ctx.config.upsertProfile({
      id: "local",
      kind: "local",
      name: "本机运行",
    });

    if (switchingIntoLocal) {
      ctx.lastWebPath = "/";
      ctx.agent?.stop();
      ctx.agent = null;
      ctx.activeAgentRuntime = null;
      clearTimeout(ctx.enrollRetryTimer);
      ctx.enrollIssue = "";
      ctx.agentDetail = "";
      await ctx.sshTunnelManager?.disconnect?.().catch(() => {});
    }

    const localPartition = "persist:chisabot-local";
    if (
      ctx.prewarmedChatWindow &&
      !ctx.prewarmedChatWindow.isDestroyed?.() &&
      (switchingIntoLocal ||
        !isWindowMatchingPartitionAndOrigin(
          ctx.prewarmedChatWindow,
          localPartition,
          started.origin,
        ))
    ) {
      ctx.windowManager.disposePrewarmedChatWindow();
    }
    if (
      ctx.windows.chat &&
      !ctx.windows.chat.isDestroyed?.() &&
      (switchingIntoLocal ||
        !isWindowMatchingPartitionAndOrigin(
          ctx.windows.chat,
          localPartition,
          started.origin,
        ))
    ) {
      ctx.windowManager.persistActiveChatWindowBoundsNow();
      ctx.windows.chat.destroy();
      ctx.windows.chat = null;
    }

    if (switchingIntoLocal) {
      bumpProfileSwitchEpoch();
    }
    ctx.config.setActiveProfile("local");
    ctx.windowManager.clearOfflineInfo();
    await injectLocalSessionCookie(started.origin, started.sessionToken);
    ctx.refreshEgressPolicy();
    await ctx.localWeb
      .probeVersion({
        origin: started.origin,
        fetchImpl: ctx.loopbackFetch,
        cookieHeader: `chisabot_local_token=${started.sessionToken}`,
        timeoutMs: 2500,
      })
      .catch(() => null);
    try {
      await ensureLocalDeviceEnrolled(started.origin, started.sessionToken);
      ctx.enrollIssue = "";
    } catch (err) {
      ctx.enrollIssue = `本地设备自动登记失败：${err?.message || err}`;
    }
    ctx.agentDetail = "";
    startAgent();
    ctx.trayController.refreshTray({ forceBroadcast: true });
    if (openWindow) {
      if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
        ctx.windows.login.close();
      }
      ctx.windowManager.openChat();
    }
    return started;
  }

  async function finalizeSshProfileActivation(profile, connected) {
    ctx.ensureSessionConfigured(ctx.partitionForProfile(profile));
    ctx.refreshEgressPolicy();
    await ctx.localWeb
      .probeVersion({
        origin: connected.localOrigin,
        fetchImpl: ctx.loopbackFetch,
        cookieHeader: await ctx
          .cookieHeaderFor(
            connected.localOrigin,
            ctx.partitionForProfile(profile),
          )
          .catch(() => ""),
        timeoutMs: 2500,
      })
      .catch(() => null);
    if (ctx.config.getToken()) startAgent();
    else void repairDevice();
    ctx.trayController.refreshTray({ forceBroadcast: true });
    return connected;
  }

  async function activateSshProfile(profile) {
    const mgr = ensureSshTunnelManager();
    const secret = ctx.config.getProfileSshSecret(profile.id) || "";
    const connected = await mgr.connect(profile, secret);
    return finalizeSshProfileActivation(profile, connected);
  }

  async function recoverActiveProfile({
    source = "manual",
    signal,
    mode,
  } = {}) {
    const active = ctx.config?.getActiveProfile?.();
    const startEpoch = ctx.profileSwitchEpoch || 0;
    const startProfileId = active?.id || "";
    const effectiveKind =
      active?.kind ||
      (ctx.serverOrigin() || ctx.config?.peek?.()?.serverUrl
        ? "cloud-https"
        : "");
    const effectiveMode =
      mode ||
      (source === "launcher" &&
      effectiveKind !== "local" &&
      effectiveKind !== "cloud-ssh"
        ? "session"
        : "reachability");

    if (
      activeRecovery &&
      activeRecovery.profileId === startProfileId &&
      activeRecovery.epoch === startEpoch
    ) {
      return activeRecovery.promise;
    }

    const isStillCurrent = () => {
      const current = ctx.config?.getActiveProfile?.();
      return (
        (ctx.profileSwitchEpoch || 0) === startEpoch &&
        (current?.id || "") === startProfileId &&
        (current?.kind || "") === (active?.kind || "")
      );
    };

    const entry = {
      profileId: startProfileId,
      epoch: startEpoch,
      promise: null,
    };

    entry.promise = (async () => {
      if (effectiveKind === "local") {
        let origin = ctx.serverOrigin();
        let reachable = false;
        if (origin && typeof ctx.probeOrigin === "function") {
          const probe = await ctx
            .probeOrigin({ origin, mode: "reachability", signal })
            .catch(() => ({ reachable: false }));
          reachable = Boolean(probe?.reachable);
        }
        if (!isStillCurrent()) {
          return { ok: false, stale: true, kind: "local", origin: "" };
        }
        let sessionToken = ctx.localServerManager?.getSessionToken?.() || "";
        let restarted = false;
        if (!origin || !reachable) {
          const mgr = ensureLocalServerManager();
          const started = await mgr.start();
          if (!isStillCurrent()) {
            return { ok: false, stale: true, kind: "local", origin: "" };
          }
          origin = started.origin;
          sessionToken = started.sessionToken || mgr.getSessionToken?.() || "";
          lastReadyLocalOrigin = origin;
          lastReadyLocalToken = sessionToken;
          restarted = true;
        }
        if (!origin) {
          throw new Error("本地内置服务未就绪，请稍后重试。");
        }
        if (sessionToken) {
          await injectLocalSessionCookie(origin, sessionToken);
        }
        ctx.refreshEgressPolicy();
        await ctx.localWeb
          ?.probeVersion?.({
            origin,
            fetchImpl: ctx.loopbackFetch,
            cookieHeader: sessionToken
              ? `chisabot_local_token=${sessionToken}`
              : await ctx
                  .cookieHeaderFor(origin, "persist:chisabot-local")
                  .catch(() => ""),
            timeoutMs: 2500,
          })
          .catch(() => null);
        if (restarted && sessionToken) {
          try {
            await ensureLocalDeviceEnrolled(origin, sessionToken);
            ctx.enrollIssue = "";
          } catch (err) {
            ctx.enrollIssue = `本地设备自动登记失败：${err?.message || err}`;
          }
        }
        if (!isStillCurrent()) {
          return { ok: false, stale: true, kind: "local", origin: "" };
        }
        startAgent();
        ctx.trayController?.refreshTray?.({ forceBroadcast: true });
        return { ok: true, kind: "local", origin, restarted };
      }

      if (effectiveKind === "cloud-ssh") {
        let origin = ctx.serverOrigin();
        let reachable = false;
        if (origin && typeof ctx.probeOrigin === "function") {
          const probe = await ctx
            .probeOrigin({ origin, mode: "reachability", signal })
            .catch(() => ({ reachable: false }));
          reachable = Boolean(probe?.reachable);
        }
        if (!isStillCurrent()) {
          return { ok: false, stale: true, kind: "cloud-ssh", origin: "" };
        }
        let restarted = false;
        if (!origin || !reachable) {
          const connected = await activateSshProfile(active);
          if (!isStillCurrent()) {
            return { ok: false, stale: true, kind: "cloud-ssh", origin: "" };
          }
          origin = connected?.localOrigin || ctx.serverOrigin();
          restarted = true;
        } else {
          ctx.ensureSessionConfigured(ctx.partitionForProfile(active));
          ctx.refreshEgressPolicy();
          await ctx.localWeb
            ?.probeVersion?.({
              origin,
              fetchImpl: ctx.loopbackFetch,
              cookieHeader: await ctx
                .cookieHeaderFor(origin, ctx.partitionForProfile(active))
                .catch(() => ""),
              timeoutMs: 2500,
            })
            .catch(() => null);
        }
        if (!origin) {
          throw new Error("SSH 隧道未建立本地端口，请重试。");
        }
        return { ok: true, kind: "cloud-ssh", origin, restarted };
      }

      const origin = ctx.serverOrigin();
      if (
        effectiveMode === "session" &&
        typeof ctx.probeSessionDetail === "function"
      ) {
        const detail = await ctx.probeSessionDetail();
        if (!isStillCurrent()) {
          return { ok: false, stale: true, kind: "cloud-https", origin: "" };
        }
        if (detail.status === "ok") {
          return { ok: true, kind: "cloud-https", origin, restarted: false };
        }
        if (detail.status === "login") {
          return {
            ok: false,
            expired: true,
            kind: "cloud-https",
            origin,
            reason: detail.reason || "",
          };
        }
        throw new Error(detail.reason || "仍然连不上服务器。");
      }

      const probe = await ctx
        .probeOrigin({ origin, mode: "reachability", signal })
        .catch(() => ({ reachable: false }));
      if (!isStillCurrent()) {
        return { ok: false, stale: true, kind: "cloud-https", origin: "" };
      }
      if (!probe?.reachable) {
        throw new Error(probe?.reason || "仍然连不上服务器。");
      }
      await ctx.localWeb
        ?.probeVersion?.({
          origin,
          fetchImpl: ctx.netFetch,
          cookieHeader: await ctx.cookieHeaderFor(origin).catch(() => ""),
          timeoutMs: 2500,
        })
        .catch(() => null);
      if (!isStillCurrent()) {
        return { ok: false, stale: true, kind: "cloud-https", origin: "" };
      }
      return { ok: true, kind: "cloud-https", origin, restarted: false };
    })().finally(() => {
      if (activeRecovery === entry) activeRecovery = null;
    });

    activeRecovery = entry;
    return entry.promise;
  }

  async function switchProfile(
    profileId,
    { openWindow = true, keepLocalRunning = false } = {},
  ) {
    const id = String(profileId || "").trim();
    if (!id) return { ok: false, error: "未指定目标运行环境。" };
    if (id === "local") {
      try {
        await startLocalMode({ openWindow });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err?.message ? err.message : String(err) };
      }
    }
    const target = ctx.config.listProfiles().find((p) => p.id === id);
    if (!target) {
      return { ok: false, error: `找不到运行环境：${id}` };
    }
    const prevProfile = ctx.config.getActiveProfile?.() || null;
    try {
      let sshConnected = null;
      if (target.kind === "cloud-ssh") {
        // 先建立并验证目标 SSH 隧道，失败时保留原运行环境、原窗口与 activeProfileId 不变。
        const mgr = ensureSshTunnelManager();
        const secret = ctx.config.getProfileSshSecret(target.id) || "";
        try {
          sshConnected = await mgr.connect(target, secret);
        } catch (sshErr) {
          if (
            prevProfile &&
            prevProfile.kind === "cloud-ssh" &&
            prevProfile.id !== target.id
          ) {
            const prevSecret =
              ctx.config.getProfileSshSecret(prevProfile.id) || "";
            await mgr.connect(prevProfile, prevSecret).catch(() => {});
          }
          throw sshErr;
        }
      }

      clearInterval(ctx.chatRetryTimer);
      ctx.chatRetryTimer = null;
      ctx.windowManager.cancelChatRetry();
      ctx.lastWebPath = "/";
      clearTimeout(ctx.enrollRetryTimer);
      ctx.enrollIssue = "";
      ctx.agentDetail = "";
      ctx.agent?.stop();
      ctx.agent = null;
      ctx.activeAgentRuntime = null;
      ctx.windowManager.persistActiveChatWindowBoundsNow();
      ctx.windowManager.disposePrewarmedChatWindow();
      if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
        ctx.windows.chat.destroy();
      }
      ctx.windows.chat = null;

      if (target.kind !== "cloud-ssh") {
        await ctx.sshTunnelManager?.disconnect?.().catch(() => {});
      }
      if (!keepLocalRunning && ctx.localServerManager) {
        await ctx.localServerManager.stop().catch(() => {});
      }

      bumpProfileSwitchEpoch();
      ctx.config.setActiveProfile(target.id);
      ctx.windowManager.clearOfflineInfo();
      ctx.ensureSessionConfigured(ctx.partitionForProfile(target));
      ctx.refreshEgressPolicy();

      if (target.kind === "cloud-ssh") {
        await finalizeSshProfileActivation(target, sshConnected);
        if (openWindow) {
          if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
            ctx.windows.login.close();
          }
          ctx.windowManager.openChat();
        }
      } else {
        ctx.trayController.refreshTray({ forceBroadcast: true });
        if (ctx.config.getToken()) startAgent();
        else void repairDevice();
        if (openWindow) {
          if (ctx.windows.login && !ctx.windows.login.isDestroyed()) {
            ctx.windows.login.close();
          }
          void ctx.windowManager.openApp();
        }
      }
      return { ok: true };
    } catch (err) {
      ctx.trayController.refreshTray({ forceBroadcast: true });
      return { ok: false, error: err?.message ? err.message : String(err) };
    }
  }

  async function deleteProfile(profileId) {
    const id = String(profileId || "").trim();
    if (!id || id === "local") {
      return { ok: false, error: "不能删除本地模式环境。" };
    }
    if (id === ctx.config.peek().activeProfileId) {
      return { ok: false, error: "请先切换到其他环境再删除当前环境。" };
    }
    const existing = ctx.config.listProfiles().find((p) => p.id === id);
    if (!existing) return { ok: false, error: "找不到该运行环境。" };
    const part = ctx.partitionForProfile(existing);
    const deleted = ctx.config.deleteProfile(id);
    if (
      deleted &&
      part !== ctx.PARTITION &&
      part !== "persist:chisabot-local"
    ) {
      await session
        .fromPartition(part)
        .clearStorageData({ storages: ["cookies", "localstorage"] })
        .catch(() => {});
    }
    ctx.trayController.refreshTray({ forceBroadcast: true });
    return { ok: deleted };
  }

  async function ensureLocalServerRunningForMigration() {
    const mgr = ensureLocalServerManager();
    const st = mgr.status();
    if (st.status === "ready" && mgr.getOrigin() && mgr.getSessionToken()) {
      return {
        localOrigin: mgr.getOrigin(),
        localToken: mgr.getSessionToken(),
        startedTemporarily: false,
      };
    }
    const started = await mgr.start();
    return {
      localOrigin: started.origin,
      localToken: started.sessionToken,
      startedTemporarily: ctx.config.getActiveProfile()?.kind !== "local",
    };
  }

  async function handleMigrationSummary() {
    const { localOrigin, localToken, startedTemporarily } =
      await ensureLocalServerRunningForMigration();
    try {
      const { fetchLocalMigrationSummary } = ctx.getMigratorMod();
      return await fetchLocalMigrationSummary({
        localOrigin,
        localToken,
        fetchImpl: ctx.loopbackFetch,
      });
    } finally {
      if (
        startedTemporarily &&
        ctx.config.getActiveProfile()?.kind !== "local"
      ) {
        await ctx.localServerManager?.stop?.().catch(() => {});
      }
    }
  }

  async function handleRunMigration({
    targetProfileId,
    selection = {},
    fromWeb = false,
    parentWindow,
  } = {}) {
    const target = ctx.config
      .listProfiles()
      .find((p) => p.id === String(targetProfileId || "").trim());
    if (!target || target.kind === "local") {
      return {
        ok: false,
        migratedModel: false,
        migratedInstructions: false,
        bots: [],
        errors: ["请选择有效的云端 VPS 目标环境。"],
      };
    }
    if ((selection?.migrateModel || fromWeb) && selection?.migrateModel) {
      const ok = await ctx.windowManager.confirmLocal({
        title: "确认迁移模型 API 密钥到云端？",
        description: `即将把本机加密保存的模型配置与 API 密钥传输到云端环境「${target.name}」。请确认该服务器归你本人控制。`,
        confirmLabel: "确认迁移",
        parent: parentWindow,
      });
      if (!ok) {
        return {
          ok: false,
          migratedModel: false,
          migratedInstructions: false,
          bots: [],
          errors: ["已取消迁移。"],
        };
      }
    }

    const { localOrigin, localToken, startedTemporarily } =
      await ensureLocalServerRunningForMigration();
    let targetOrigin = "";
    let targetCookieHeader = "";
    let tempTunnelOpened = false;

    try {
      if (target.kind === "cloud-ssh") {
        const tunnelMgr = ensureSshTunnelManager();
        const existingOrigin = tunnelMgr.localOrigin(target.id);
        if (existingOrigin) {
          targetOrigin = existingOrigin;
        } else {
          const secret = ctx.config.getProfileSshSecret(target.id) || "";
          const connected = await tunnelMgr.connect(target, secret);
          targetOrigin = connected.localOrigin;
          tempTunnelOpened = ctx.config.getActiveProfile()?.id !== target.id;
        }
      } else {
        targetOrigin = target.serverUrl;
        targetCookieHeader = await ctx
          .cookieHeaderFor(targetOrigin, ctx.partitionForProfile(target))
          .catch(() => "");
      }

      const migrationFetch = (input, init) => {
        const urlStr = typeof input === "string" ? input : input?.url || "";
        return ctx.isLoopbackUrl(urlStr)
          ? ctx.loopbackFetch(input, init)
          : ctx.netFetch(input, init);
      };

      const { runLocalToCloudMigration } = ctx.getMigratorMod();
      return await runLocalToCloudMigration({
        localOrigin,
        localToken,
        targetOrigin,
        targetCookieHeader,
        targetAuthHeader: "",
        selection,
        onProgress: (ev) => sendMigrationProgress(ev),
        fetchImpl: migrationFetch,
      });
    } finally {
      if (tempTunnelOpened) {
        await ctx.sshTunnelManager?.disconnect?.(target.id).catch(() => {});
      }
      if (
        startedTemporarily &&
        ctx.config.getActiveProfile()?.kind !== "local"
      ) {
        await ctx.localServerManager?.stop?.().catch(() => {});
      }
    }
  }

  function screenshotHook({ maxWidth }) {
    const display = screen.getPrimaryDisplay();
    const physical = {
      width: Math.round(display.size.width * display.scaleFactor),
      height: Math.round(display.size.height * display.scaleFactor),
    };
    return desktopCapturer
      .getSources({ types: ["screen"], thumbnailSize: physical })
      .then((sources) => {
        const source =
          sources.find((s) => String(s.display_id) === String(display.id)) ||
          sources[0];
        if (!source) throw new Error("没有可截取的屏幕。");
        let image = source.thumbnail;
        const size = image.getSize();
        if (size.width > maxWidth) {
          image = image.resize({ width: maxWidth, quality: "good" });
        }
        const out = image.getSize();
        return {
          format: "png",
          width: out.width,
          height: out.height,
          screenWidth: physical.width,
          screenHeight: physical.height,
          scaleFactor: display.scaleFactor,
          note: "鼠标坐标使用 screenWidth × screenHeight（物理像素）",
          base64: image.toPNG().toString("base64"),
        };
      });
  }

  function needsEnroll() {
    if (!ctx.hasConfiguredEnvironment()) return false;
    return !ctx.config.getToken() || ctx.agent?.state === "revoked";
  }

  function repairDevice({ force = false, manual = false } = {}) {
    if (ctx.enrolling) {
      if (
        (force && !ctx.enrollingOpts?.force) ||
        (manual && !ctx.enrollingOpts?.manual)
      ) {
        return ctx.enrolling.then(() => repairDevice({ force, manual }));
      }
      return ctx.enrolling;
    }
    clearTimeout(ctx.enrollRetryTimer);
    ctx.enrollingOpts = { force, manual };
    const liveOrigin = ctx.serverOrigin();
    const activeProfile = ctx.config.getActiveProfile?.();
    const isLocal = activeProfile?.kind === "local";
    const enrollConfigView = {
      get: () => ({
        ...ctx.config.get(),
        serverUrl: liveOrigin || ctx.config.get().serverUrl,
      }),
      set: (patch) => ctx.config.set(patch),
      getToken: () => ctx.config.getToken(),
      setToken: (token) => ctx.config.setToken(token),
    };
    const activeFetch = ctx.isLoopbackUrl(liveOrigin)
      ? ctx.loopbackFetch
      : ctx.netFetch;
    ctx.enrolling = ensureEnrolled({
      config: enrollConfigView,
      force,
      sessionStatus: () => ctx.sessionStatus(),
      cookieHeader: () => ctx.cookieHeaderFor(ctx.serverOrigin()),
      enroll: (input) =>
        isLocal && ctx.localServerManager?.getSessionToken?.()
          ? enrollWithLocalToken({
              serverUrl: input.serverUrl,
              localToken: ctx.localServerManager.getSessionToken(),
              info: input.info,
            })
          : auth.enroll({ ...input, fetchImpl: activeFetch }),
      checkToken: (input) =>
        auth.checkToken({ ...input, fetchImpl: activeFetch }),
      info: {
        ...ctx.clientInfo(),
        name: ctx.config.peek().deviceName || os.hostname(),
      },
    })
      .then((result) => {
        ctx.enrollIssue =
          result.status === "enrolled" ||
          result.status === "already" ||
          result.status === "no-server"
            ? ""
            : result.message;
        if (result.status === "enrolled" || result.status === "already") {
          if (result.status === "enrolled") {
            ctx.agentDetail = "";
            ctx.config.appendAudit({
              at: new Date().toISOString(),
              actor: "本机",
              operation: "enroll",
              outcome: "succeeded",
              summary: `${manual ? "重新登记" : "自动补登记"}：${result.message}`,
            });
          }
          startAgent();
        } else if (result.status === "failed") {
          ctx.config.appendAudit({
            at: new Date().toISOString(),
            actor: "本机",
            operation: "enroll",
            outcome: "failed",
            summary: result.message.slice(0, 300),
          });
        } else if (result.status === "offline") {
          ctx.enrollRetryTimer = setTimeout(
            () => void repairDevice({ force }),
            60_000,
          );
        }
        if (manual && result.status === "login") {
          void ctx.windowManager.openApp();
        }
        if (
          manual &&
          Notification.isSupported() &&
          result.status !== "already"
        ) {
          new Notification({ title: "ChisaBot", body: result.message }).show();
        }
        ctx.trayController.refreshTray();
        return result;
      })
      .finally(() => {
        ctx.enrolling = null;
        ctx.enrollingOpts = null;
      });
    return ctx.enrolling;
  }

  function startAgent() {
    if (ctx.agent) ctx.agent.stop();
    const local = ctx.config.peek();
    const effectiveOrigin = ctx.serverOrigin() || local.serverUrl;
    if (!effectiveOrigin || !ctx.config.getToken()) {
      return ctx.trayController.refreshTray();
    }
    const { createOps } = ctx.getOpsMod();
    const { attachAgentRuntime } = ctx.getAgentRuntimeMod();
    const { createNodeAgent } = ctx.getNodeAgentMod();
    const ops = createOps({
      clientVersion: ctx.pkg.version,
      accessibilityBridge: ctx.getAccessibilityBridge(),
      hooks: {
        screenshot: screenshotHook,
        screenInfo: async () =>
          screen.getAllDisplays().map((d) => ({
            id: d.id,
            primary: d.id === screen.getPrimaryDisplay().id,
            width: Math.round(d.size.width * d.scaleFactor),
            height: Math.round(d.size.height * d.scaleFactor),
            scaleFactor: d.scaleFactor,
          })),
        clipboardRead: async () => clipboard.readText(),
        clipboardWrite: async (text) => clipboard.writeText(text),
        openExternal: (url) => shell.openExternal(url),
        openPath: (file) => shell.openPath(file),
      },
    });
    const agentRuntime = attachAgentRuntime();
    ctx.activeAgentRuntime = agentRuntime;
    const handleExtra = (message) => {
      if (message?.type === "desktop_browser_cookie_request") {
        if (ctx.config.peek().localPaused || ctx.agent?.device?.paused) {
          ctx.agent?.sendRaw({
            type: "desktop_browser_cookie_response",
            requestId: message.requestId,
            decision: {
              approved: false,
              reason: "设备已紧急停止，拒绝本机 Cookie 导入请求。",
            },
          });
          return true;
        }
        const exp = Date.parse(String(message.expiresAt || ""));
        if (!Number.isFinite(exp) || exp <= Date.now()) {
          ctx.agent?.sendRaw({
            type: "desktop_browser_cookie_response",
            requestId: message.requestId,
            decision: {
              approved: false,
              reason: "本机 Cookie 导入审批请求已过期。",
            },
          });
          return true;
        }
        void ctx
          .getBrowserBridge()
          .handleCookieApprovalRequest(message)
          .then((decision) => {
            ctx.agent?.sendRaw({
              type: "desktop_browser_cookie_response",
              requestId: message.requestId,
              decision,
            });
          })
          .catch((err) => {
            ctx.diagnosticsLog.record({
              category: "browser_bridge",
              level: "error",
              event: "cookie_approval_failed",
              message: String(err?.message || err),
            });
            ctx.agent?.sendRaw({
              type: "desktop_browser_cookie_response",
              requestId: message.requestId,
              decision: {
                approved: false,
                reason: "本机 Cookie 导入处理异常，已拒绝。",
              },
            });
          });
        return true;
      }
      if (message?.type === "desktop_browser_webauthn_request") {
        if (ctx.config.peek().localPaused || ctx.agent?.device?.paused) {
          ctx.agent?.sendRaw({
            type: "desktop_browser_webauthn_response",
            requestId: message.requestId,
            result: {
              ok: false,
              error: "设备已紧急停止，拒绝本机 Passkey 请求。",
            },
          });
          return true;
        }
        const exp = Date.parse(String(message.expiresAt || ""));
        if (!Number.isFinite(exp) || exp <= Date.now()) {
          ctx.agent?.sendRaw({
            type: "desktop_browser_webauthn_response",
            requestId: message.requestId,
            result: { ok: false, error: "本机 Passkey 转发请求已过期。" },
          });
          return true;
        }
        void ctx
          .getBrowserBridge()
          .handleWebAuthnRequest(message)
          .then((result) => {
            ctx.agent?.sendRaw({
              type: "desktop_browser_webauthn_response",
              requestId: message.requestId,
              result,
            });
          })
          .catch((err) => {
            ctx.diagnosticsLog.record({
              category: "browser_bridge",
              level: "error",
              event: "webauthn_forward_failed",
              message: String(err?.message || err),
            });
            ctx.agent?.sendRaw({
              type: "desktop_browser_webauthn_response",
              requestId: message.requestId,
              result: {
                ok: false,
                error: "本机 Passkey 转发处理异常，已拒绝。",
              },
            });
          });
        return true;
      }
      return agentRuntime.onExtra(message);
    };
    const agent = createNodeAgent({
      onExtra: handleExtra,
      serverUrl: effectiveOrigin,
      getToken: () => ctx.config.getToken(),
      ops,
      clientInfo: { ...ctx.clientInfo(), suggestedRoots: ctx.suggestedRoots() },
      getAgent: (url) => ctx.proxyAgentFor(url),
      approve: (request) => ctx.windowManager.askApproval(request),
      local: () => {
        const cur = ctx.config.peek();
        return {
          paused: cur.localPaused,
          forceLocalApproval: cur.forceLocalApproval,
        };
      },
      acceptFullAccess: (device) => {
        const until =
          device.fullAccessUntil &&
          !String(device.fullAccessUntil).startsWith("9999")
            ? `，到 ${new Date(device.fullAccessUntil).toLocaleString("zh-CN", { hour12: false })} 自动关闭`
            : "，直到你手动关闭";
        return ctx.windowManager.confirmLocal({
          title: "允许机器人完全访问这台电脑？",
          description: `网页上为「${device.name}」打开了完全访问${until}。开启后机器人可以不经询问运行任何命令、读写整台电脑的文件、长时间运行程序，也可以申请管理员权限。所有操作仍会记录；托盘「紧急停止」随时可以立即关闭。`,
          confirmLabel: "允许完全访问",
        });
      },
    });
    ctx.agent = agent;
    agent.events.on("full_access", () => ctx.trayController.refreshTray());
    agentRuntime.bind(agent, {
      isPaused: () => !!ctx.config.peek().localPaused,
    });
    agent.events.on("state", (event) => {
      ctx.agentDetail = event?.detail
        ? String(event.detail)
        : event?.state === "online"
          ? ""
          : ctx.agentDetail;
      ctx.diagnosticsLog.record({
        category: "connection",
        event: "agent_state",
        message: event?.state || "unknown",
        detail: event?.detail ? { detail: event.detail } : undefined,
      });
      ctx.trayController.refreshTray();
      if (
        event &&
        event.state === "online" &&
        ctx.config.peek().autoUpdate !== false
      ) {
        ctx.updateController.ensureUpdaterStarted();
        void ctx.updater?.check();
      }
    });
    agent.events.on("error", () => {});
    agent.events.on("config", (device) => {
      if (
        device &&
        typeof device.paused === "boolean" &&
        device.paused !== ctx.config.peek().localPaused
      ) {
        ctx.config.set({ localPaused: device.paused });
      }
      if (device?.name) {
        ctx.config.set({ deviceName: device.name, deviceId: device.id });
      }
      ctx.trayController.refreshTray();
    });
    agent.events.on("audit", (entry) => {
      ctx.config.appendAudit(entry);
      ctx.windowManager.broadcast("audit");
    });
    agent.events.on("call", ({ operation, botName }) => {
      if (operation === "input" || operation === "shell") {
        ctx.tray?.setToolTip(`ChisaBot · ${botName || "机器人"} 正在操作…`);
      }
    });
    agent.events.on("approval_closed", ({ id }) =>
      ctx.windowManager.closeApproval(id),
    );
    agent.events.on("check_update", ({ version, reason } = {}) => {
      ctx.config.appendAudit({
        at: new Date().toISOString(),
        actor: "服务器",
        operation: "update_push_received",
        outcome: "succeeded",
        summary: `收到服务器更新推送${version ? `（${version}）` : ""}${reason ? ` · ${reason}` : ""}`,
      });
      ctx.updateController.ensureUpdaterStarted();
      void ctx.updater?.nudge({
        version,
        reason: reason || "server_push",
        minGapMs: ctx.getUpdaterMod().DEFAULT_PUSH_GAP_MS,
      });
    });
    agent.events.on("revoked", () => {
      ctx.trayController.refreshTray();
      if (Notification.isSupported()) {
        new Notification({
          title: "ChisaBot",
          body: "这台电脑已被撤销，请重新登录。",
        }).show();
      }
    });
    agent.start();
    ctx.trayController.refreshTray();
  }

  function setPaused(paused) {
    ctx.config.set({ localPaused: paused });
    ctx.config.appendAudit({
      at: new Date().toISOString(),
      actor: "本机",
      operation: paused ? "kill_switch_on" : "kill_switch_off",
      outcome: "succeeded",
      summary: paused ? "紧急停止" : "解除紧急停止",
    });
    if (paused) {
      for (const item of ctx.approvalQueue.splice(0)) item.resolve("deny");
      if (ctx.currentApproval) {
        ctx.currentApproval.resolve("deny");
        ctx.currentApproval = null;
        ctx.approvalWindow?.close();
      }
    }
    ctx.agent?.setConfig({ paused });
    ctx.trayController.refreshTray();
  }

  async function requestPaused(paused, { parentWindow } = {}) {
    if (paused) {
      setPaused(true);
      return true;
    }
    if (!ctx.config.peek().localPaused) return false;
    const ok = await ctx.windowManager.confirmLocal({
      title: "解除紧急停止？",
      description:
        "解除后，机器人可以再次按这台电脑的权限设置操作它（「询问」的操作仍会先问你）。",
      confirmLabel: "解除紧急停止",
      parent: parentWindow,
    });
    if (ok) setPaused(false);
    return ctx.config.peek().localPaused;
  }

  async function dropDevice(serverUrl) {
    clearInterval(ctx.chatRetryTimer);
    ctx.windowManager.cancelChatRetry();
    clearTimeout(ctx.enrollRetryTimer);
    ctx.enrollIssue = "";
    ctx.agentDetail = "";
    const token = ctx.config.getToken();
    ctx.agent?.stop();
    ctx.agent = null;
    ctx.activeAgentRuntime = null;
    if (token && serverUrl) {
      await auth
        .unenroll({ fetchImpl: ctx.netFetch, serverUrl, token })
        .catch(() => false);
    }
    ctx.config.setToken(null);
    ctx.config.set({ deviceId: "", deviceName: "", localPaused: false });
  }

  async function logout() {
    clearInterval(ctx.chatRetryTimer);
    ctx.chatRetryTimer = null;
    ctx.windowManager.cancelChatRetry();
    ctx.lastWebPath = "/";
    bumpProfileSwitchEpoch();
    const local = ctx.config.peek();
    const activeProfile = ctx.config.getActiveProfile?.();
    const origin = ctx.serverOrigin() || local.serverUrl;
    const partition = ctx.activePartition();
    if (origin && (!activeProfile || activeProfile.kind === "cloud-https")) {
      await auth
        .logoutSession({
          fetchImpl: ctx.netFetch,
          serverUrl: origin,
          cookieHeader: await ctx
            .cookieHeaderFor(origin, partition)
            .catch(() => ""),
        })
        .catch(() => false);
    }
    await dropDevice(origin);
    if (ctx.localServerManager) {
      await ctx.localServerManager.stop().catch(() => {});
    }
    if (ctx.sshTunnelManager) {
      await ctx.sshTunnelManager.disconnect().catch(() => {});
    }
    ctx.config.appendAudit({
      at: new Date().toISOString(),
      actor: "本机",
      operation: "logout",
      outcome: "succeeded",
      summary: "已退出本机登录并清除设备记录",
    });
    await session
      .fromPartition(partition)
      .clearStorageData({ storages: ["cookies"] });
    ctx.windowManager.persistActiveChatWindowBoundsNow();
    if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
      ctx.windows.chat.destroy();
    }
    ctx.windows.chat = null;
    ctx.trayController.refreshTray();
    ctx.windowManager.openLogin("logout");
  }

  async function confirmLogout({ parentWindow } = {}) {
    const ok = await ctx.windowManager.confirmLocal({
      title: "退出登录？",
      description:
        "会作废这台电脑的设备令牌并清除登录状态，机器人不能再操作它。之后可以重新登录或换一台服务器。",
      confirmLabel: "退出登录",
      parent: parentWindow,
    });
    if (ok) setTimeout(() => void logout(), 50);
    return ok;
  }

  async function submitLogin(input) {
    const serverUrl = auth.normalizeServerUrl(input.serverUrl);
    const username = String(input.username || "").trim();
    const remember = input.remember === true;
    const sessionInfo = await auth.login({
      fetchImpl: ctx.netFetch,
      serverUrl,
      username,
      password: String(input.password || ""),
      remember,
    });
    const prev = ctx.config.peek ? ctx.config.peek() : ctx.config.get();
    const hasProfiles = typeof ctx.config.upsertProfile === "function";
    const prevProfile =
      hasProfiles && typeof ctx.config.getActiveProfile === "function"
        ? ctx.config.getActiveProfile()
        : null;

    let shouldDropCurrentProfile = false;
    let dropOrigin = prev.serverUrl;
    if (hasProfiles) {
      const existing = ctx.config
        .listProfiles()
        .find((p) => p.kind === "cloud-https" && p.serverUrl === serverUrl);
      const existingUsername = existing?.username || "";
      const savedProfile = ctx.config.upsertProfile({
        ...(existing ? { id: existing.id } : {}),
        kind: "cloud-https",
        name: existing?.name || new URL(serverUrl).host || serverUrl,
        serverUrl,
        username,
        remember,
      });
      const switchedProfile = Boolean(
        prevProfile && prevProfile.id !== savedProfile.id,
      );
      if (switchedProfile) {
        clearInterval(ctx.chatRetryTimer);
        ctx.chatRetryTimer = null;
        ctx.windowManager.cancelChatRetry();
        ctx.lastWebPath = "/";
        if (ctx.agent) {
          ctx.agent.stop();
          ctx.agent = null;
        }
        ctx.activeAgentRuntime = null;
        if (ctx.localServerManager) {
          await ctx.localServerManager.stop().catch(() => {});
        }
        if (ctx.sshTunnelManager) {
          await ctx.sshTunnelManager.disconnect().catch(() => {});
        }
        ctx.windowManager.persistActiveChatWindowBoundsNow();
        ctx.windowManager.disposePrewarmedChatWindow();
        if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
          ctx.windows.chat.destroy();
        }
        ctx.windows.chat = null;
      }
      if (switchedProfile) {
        bumpProfileSwitchEpoch();
      }
      ctx.config.setActiveProfile(savedProfile.id);
      ctx.ensureSessionConfigured(ctx.activePartition());
      ctx.refreshEgressPolicy();
      if (existing && existingUsername && existingUsername !== username) {
        shouldDropCurrentProfile = true;
        dropOrigin = serverUrl;
      }
    } else if (
      prev.serverUrl &&
      (prev.serverUrl !== serverUrl || prev.username !== username)
    ) {
      shouldDropCurrentProfile = true;
      dropOrigin = prev.serverUrl;
    }

    const partition = ctx.activePartition();
    const ses = session.fromPartition(partition);
    if (shouldDropCurrentProfile) {
      await dropDevice(dropOrigin);
      ctx.windowManager.persistActiveChatWindowBoundsNow();
      if (ctx.windows.chat && !ctx.windows.chat.isDestroyed()) {
        ctx.windows.chat.destroy();
      }
      ctx.windows.chat = null;
      await ses.clearStorageData({ storages: ["cookies"] });
    }
    await ctx.injectCookies(serverUrl, sessionInfo.cookies, partition);
    const recent = [
      serverUrl,
      ...(Array.isArray(prev.recentServers) ? prev.recentServers : []).filter(
        (s) => s !== serverUrl,
      ),
    ].slice(0, 6);
    ctx.config.set({ serverUrl, username, remember, recentServers: recent });
    ctx.windowManager.clearOfflineInfo();
    const versionProbe = ctx.localWeb.probeVersion({
      origin: serverUrl,
      fetchImpl: ctx.netFetch,
      cookieHeader: sessionInfo.cookieHeader,
      timeoutMs: 2500,
    });

    let device = null;
    let warning = "";
    const token = ctx.config.getToken();
    if (token) {
      const check = await auth
        .checkToken({ fetchImpl: ctx.netFetch, serverUrl, token })
        .catch(() => ({ ok: false }));
      if (check.ok) device = check.device;
      else if (check.revoked || check.invalid) ctx.config.setToken(null);
    }
    if (!ctx.config.getToken()) {
      try {
        const result = await auth.enroll({
          fetchImpl: ctx.netFetch,
          serverUrl,
          cookieHeader: sessionInfo.cookieHeader,
          info: {
            ...ctx.clientInfo(),
            name: ctx.config.peek().deviceName || os.hostname(),
          },
        });
        ctx.config.set({
          deviceId: result.device.id,
          deviceName: result.device.name,
          localPaused: false,
        });
        ctx.config.setToken(result.token);
        device = result.device;
      } catch (error) {
        warning = `已登录，但这台电脑没能登记为设备：${error.message}`;
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "enroll",
          outcome: "failed",
          summary: warning.slice(0, 300),
        });
      }
    }
    ctx.config.appendAudit({
      at: new Date().toISOString(),
      actor: "本机",
      operation: "login",
      outcome: "succeeded",
      summary: `登录 ${serverUrl}（${remember ? "记住登录" : "本次会话"}）`,
    });
    clearTimeout(ctx.enrollRetryTimer);
    ctx.enrollIssue = warning;
    ctx.agentDetail = "";
    await versionProbe;
    startAgent();
    return { device, warning };
  }

  function buildLocalServerStateSummary() {
    if (ctx.localServerManager) {
      const st = ctx.localServerManager.status();
      return {
        status: st.status,
        ...(st.port ? { port: st.port } : {}),
        dataDir: st.dataDir,
        diskBytes: st.diskBytes,
        ...(st.stageMessage ? { stageMessage: st.stageMessage } : {}),
        ...(st.error ? { error: st.error } : {}),
      };
    }
    return {
      status: "stopped",
      dataDir: path.join(app.getPath("userData"), "local-server"),
      diskBytes: 0,
    };
  }

  function buildSshTunnelStateSummary(activeProfile) {
    if (ctx.sshTunnelManager) {
      const st = ctx.sshTunnelManager.status(
        activeProfile?.kind === "cloud-ssh" ? activeProfile.id : undefined,
      );
      return {
        state: st.state || "disconnected",
        ...(st.host ? { host: st.host } : {}),
        ...(st.localPort ? { localPort: st.localPort } : {}),
        ...(st.error ? { error: st.error } : {}),
      };
    }
    return { state: "disconnected" };
  }

  function publicState() {
    const local = ctx.config.peek();
    const activeProfile = ctx.config.getActiveProfile?.();
    const uiProfiles = ctx.trayController.listProfilesForUi();
    return {
      version: ctx.pkg.version,
      platform: process.platform,
      hostname: os.hostname(),
      serverUrl: ctx.serverOrigin() || local.serverUrl,
      defaultServerUrl: ctx.BUILD.serverUrl,
      recentServers: Array.isArray(local.recentServers)
        ? local.recentServers.slice(0, 6)
        : [],
      remember: local.remember !== false,
      username: local.username,
      loggedIn: !!(ctx.hasConfiguredEnvironment() && ctx.config.getToken()),
      activeProfileId: uiProfiles.activeProfileId,
      deploymentKind:
        activeProfile?.kind || (local.serverUrl ? "cloud-https" : ""),
      profileName: activeProfile?.name || "",
      profiles: uiProfiles.profiles,
      localServer: buildLocalServerStateSummary(),
      sshTunnel: buildSshTunnelStateSummary(activeProfile),
      tokenProtected: ctx.config.tokenProtected(),
      status: ctx.trayController.statusKind(),
      statusText: ctx.trayController.statusText(),
      agentState: ctx.agent?.state ?? "offline",
      offlineInfo: ctx.lastOfflineInfo ? { ...ctx.lastOfflineInfo } : null,
      pendingQuickAsk: ctx.pendingQuickAskPrompt
        ? {
            count: 1,
            mode:
              ctx.pendingQuickAskPrompt.mode === "brief" ||
              ctx.pendingQuickAskPrompt.mode === "quote"
                ? ctx.pendingQuickAskPrompt.mode
                : "prefill",
          }
        : null,
      networkRoute: ctx.proxyRoute,
      device: ctx.agent?.device ?? null,
      appearance: local.appearance,
      local: {
        autoStart: local.autoStart,
        forceLocalApproval: local.forceLocalApproval,
        localPaused: local.localPaused,
        startHidden: local.startHidden,
      },
    };
  }

  function webLocalState() {
    const local = ctx.config.peek();
    const activeProfile = ctx.config.getActiveProfile?.();
    return {
      version: ctx.pkg.version,
      platform: process.platform,
      hostname: os.hostname(),
      serverUrl: ctx.serverOrigin() || local.serverUrl,
      deviceId: local.deviceId,
      activeProfileId: local.activeProfileId || "",
      deploymentKind:
        activeProfile?.kind || (local.serverUrl ? "cloud-https" : undefined),
      profileName: activeProfile?.name || "",
      localServer: buildLocalServerStateSummary(),
      sshTunnel: buildSshTunnelStateSummary(activeProfile),
      agentState: ctx.agent?.state ?? "offline",
      statusText: ctx.trayController.statusText(),
      networkRoute: ctx.proxyRoute,
      enrolled: !!ctx.config.getToken(),
      needsEnroll: needsEnroll(),
      tokenProtected: ctx.config.tokenProtected(),
      encryptionBackend: ctx.config.encryptionBackend(),
      localPaused: local.localPaused,
      forceLocalApproval: local.forceLocalApproval,
      autoStart: local.autoStart,
      startHidden: local.startHidden,
      autoUpdate: local.autoUpdate !== false,
      hardwareAcceleration: local.hardwareAcceleration !== false,
      spellcheck: local.spellcheck !== false,
      timezone: local.timezone || "",
      allowedEgressDomains: Array.isArray(local.allowedEgressDomains)
        ? local.allowedEgressDomains
        : [],
      quickAskEnabled: local.quickAskEnabled !== false,
      quickAskShortcut:
        desktopPrefs.normalizeQuickAskShortcut(local.quickAskShortcut) ||
        desktopPrefs.DEFAULT_QUICK_ASK_SHORTCUT,
      quickAskShortcutLabel: desktopPrefs.formatQuickAskShortcutLabel(
        desktopPrefs.normalizeQuickAskShortcut(local.quickAskShortcut) ||
          desktopPrefs.DEFAULT_QUICK_ASK_SHORTCUT,
      ),
      quickAskShortcutStatus: ctx.quickAskShortcut?.getStatus?.() || {
        enabled: local.quickAskEnabled !== false,
        shortcut:
          desktopPrefs.normalizeQuickAskShortcut(local.quickAskShortcut) ||
          desktopPrefs.DEFAULT_QUICK_ASK_SHORTCUT,
        shortcutLabel: desktopPrefs.formatQuickAskShortcutLabel(
          desktopPrefs.normalizeQuickAskShortcut(local.quickAskShortcut) ||
            desktopPrefs.DEFAULT_QUICK_ASK_SHORTCUT,
        ),
        registeredShortcut: "",
        status: local.quickAskEnabled === false ? "disabled" : "unavailable",
        conflict: false,
        error: "",
      },
      update: ctx.updater
        ? ctx.updater.state
        : { supported: false, status: "idle" },
      webUi: ctx.localWeb.statusFor(ctx.serverOrigin()),
    };
  }

  async function setLocal(patch, { parentWindow } = {}) {
    const current = ctx.config.peek();
    if (
      typeof patch.localPaused === "boolean" &&
      patch.localPaused !== current.localPaused
    ) {
      await requestPaused(patch.localPaused, { parentWindow });
    }
    if (
      typeof patch.forceLocalApproval === "boolean" &&
      patch.forceLocalApproval !== current.forceLocalApproval
    ) {
      const ok =
        patch.forceLocalApproval ||
        (await ctx.windowManager.confirmLocal({
          title: "关闭高风险操作的本机确认？",
          description:
            "关闭后，权限里设为「允许」的命令行、写入文件、鼠标键盘会直接执行，不再在这台电脑上弹窗。建议保持开启。",
          confirmLabel: "仍然关闭",
          parent: parentWindow,
        }));
      if (ok) {
        ctx.config.set({ forceLocalApproval: patch.forceLocalApproval });
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "config_changed",
          outcome: "succeeded",
          summary: `本机确认 → ${patch.forceLocalApproval ? "开启" : "关闭"}`,
        });
      }
    }
    if (typeof patch.autoStart === "boolean") {
      ctx.config.set({ autoStart: patch.autoStart });
      if (app.isPackaged || process.platform === "win32") {
        app.setLoginItemSettings({
          openAtLogin: patch.autoStart,
          args: ["--hidden"],
        });
      }
    }
    if (typeof patch.startHidden === "boolean") {
      ctx.config.set({ startHidden: patch.startHidden });
    }
    if (
      typeof patch.autoUpdate === "boolean" &&
      patch.autoUpdate !== (current.autoUpdate !== false)
    ) {
      ctx.config.set({ autoUpdate: patch.autoUpdate });
      ctx.config.appendAudit({
        at: new Date().toISOString(),
        actor: "本机",
        operation: "config_changed",
        outcome: "succeeded",
        summary: `自动更新 → ${patch.autoUpdate ? "开启" : "关闭"}`,
      });
      ctx.updater?.schedule();
    }
    const hasQuickAskUpdate =
      typeof patch.quickAskEnabled === "boolean" ||
      typeof patch.quickAskShortcut === "string";
    if (hasQuickAskUpdate && ctx.quickAskShortcut?.applyUpdate) {
      const result = ctx.quickAskShortcut.applyUpdate({
        ...(typeof patch.quickAskEnabled === "boolean"
          ? { enabled: patch.quickAskEnabled }
          : {}),
        ...(typeof patch.quickAskShortcut === "string"
          ? { shortcut: patch.quickAskShortcut }
          : {}),
      });
      if (result?.ok) {
        ctx.config.appendAudit({
          at: new Date().toISOString(),
          actor: "本机",
          operation: "config_changed",
          outcome: "succeeded",
          summary: `全局随手问快捷键已更新：${result.state.enabled ? result.state.shortcutLabel : "已关闭"}`,
        });
      }
    }
    const nonQuickAskPatch = { ...patch };
    delete nonQuickAskPatch.quickAskEnabled;
    delete nonQuickAskPatch.quickAskShortcut;
    const desktopPatch = desktopPrefs.sanitizeDesktopPrefsPatch(nonQuickAskPatch);
    if (Object.keys(desktopPatch).length > 0) {
      ctx.config.set(desktopPatch);
      if (typeof desktopPatch.spellcheck === "boolean") {
        for (const part of new Set([
          ctx.PARTITION,
          ctx.activePartition(),
          ...ctx.configuredPartitions,
        ])) {
          try {
            session
              .fromPartition(part)
              .setSpellCheckerEnabled?.(desktopPatch.spellcheck);
          } catch {}
        }
      }
      if (typeof desktopPatch.timezone === "string") {
        if (desktopPatch.timezone) process.env.TZ = desktopPatch.timezone;
        else delete process.env.TZ;
      }
      ctx.config.appendAudit({
        at: new Date().toISOString(),
        actor: "本机",
        operation: "config_changed",
        outcome: "succeeded",
        summary: `桌面壳偏好已更新：${Object.keys(desktopPatch).join("、")}`,
      });
    }
    ctx.trayController.refreshTray({ forceBroadcast: true });
    return webLocalState();
  }

  return {
    resolveVpsBootstrapPath,
    sendLocalStatus,
    sendVpsDeployEvent,
    sendMigrationProgress,
    ensureLocalServerManager,
    ensureSshTunnelManager,
    startLocalMode,
    activateSshProfile,
    recoverActiveProfile,
    switchProfile,
    deleteProfile,
    handleMigrationSummary,
    handleRunMigration,
    needsEnroll,
    repairDevice,
    startAgent,
    setPaused,
    requestPaused,
    dropDevice,
    logout,
    confirmLogout,
    submitLogin,
    setLocal,
    publicState,
    webLocalState,
  };
}

module.exports = { createProfileOrchestrator };

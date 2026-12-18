"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  createProfileOrchestrator,
} = require("../src/main/profile-orchestrator");

function createFakeCtx(overrides = {}) {
  const profiles = [
    { id: "local", kind: "local", name: "本机运行" },
    {
      id: "vps-1",
      kind: "cloud-ssh",
      name: "我的 VPS",
      ssh: { host: "vps.example.com", username: "root", authMethod: "key" },
    },
    {
      id: "cloud-1",
      kind: "cloud-https",
      name: "官方云端",
      serverUrl: "https://cloud.example.com",
    },
  ];
  let activeProfileId = overrides.initialProfileId || "local";
  let token = overrides.initialToken || "";
  const calls = {
    cookiesSet: [],
    refreshEgress: 0,
    refreshTray: 0,
    ensureSession: [],
    openChat: 0,
    openChatPaths: [],
    openApp: 0,
    clearOfflineInfo: 0,
    cancelChatRetry: 0,
    sshConnect: [],
    sshDisconnect: 0,
    localStop: 0,
    localStart: 0,
    agentStop: 0,
    chatLoadUrls: [],
    chatReloads: 0,
    recoverOfflineChat: [],
  };

  let capturedLocalStatusCb = null;
  let localToken = "tok-initial";
  let localOrigin = "http://127.0.0.1:18431";

  const fakeLocalManager = {
    start: async () => {
      calls.localStart += 1;
      return {
        origin: localOrigin,
        port: 18431,
        sessionToken: localToken,
        dataDir: "/tmp/local-server",
      };
    },
    stop: async () => {
      calls.localStop += 1;
    },
    getSessionToken: () => localToken,
    getOrigin: () => localOrigin,
    status: () => ({ status: "ready", origin: localOrigin }),
  };

  const fakeSshManager = {
    connect: async (profile, secret) => {
      calls.sshConnect.push({ profileId: profile.id, secret });
      return {
        ok: true,
        localPort: 18501,
        localOrigin: "http://127.0.0.1:18501",
      };
    },
    disconnect: async () => {
      calls.sshDisconnect += 1;
    },
    localOrigin: () => "http://127.0.0.1:18501",
  };

  const fakeSession = {
    cookies: {
      set: async (item) => calls.cookiesSet.push(item),
      flushStore: async () => {},
      get: async () => [],
    },
    clearStorageData: async () => {},
  };

  const chatWin = {
    _destroyed: false,
    isDestroyed: () => chatWin._destroyed,
    destroy: () => {
      chatWin._destroyed = true;
    },
    loadURL: async (url) => {
      calls.chatLoadUrls.push(url);
    },
    webContents: {
      session: fakeSession,
      getURL: () => localOrigin,
      reload: () => {
        calls.chatReloads += 1;
      },
      send: () => {},
    },
  };

  const ctx = {
    ROOT_DIR: process.cwd(),
    PARTITION: "persist:chisabot-default",
    profileSwitchEpoch: 0,
    lastWebPath: "/c/abc",
    chatOffline: false,
    chatRetryTimer: null,
    enrollRetryTimer: null,
    enrollIssue: "",
    agentDetail: "",
    agent: null,
    activeAgentRuntime: null,
    localServerManager: null,
    sshTunnelManager: null,
    prewarmedChatWindow: null,
    windows: { chat: chatWin, login: null },
    electron: {
      app: { getPath: () => "/tmp/chisabot-test", isPackaged: false },
      Notification: class {},
      clipboard: {},
      desktopCapturer: {},
      screen: {},
      session: { fromPartition: () => fakeSession },
      shell: {},
    },
    deps: {
      auth: {
        checkToken: async () => ({ ok: true, device: { id: "dev_local" } }),
        enroll: async () => ({
          token: "cbd_enrolled",
          device: { id: "dev_cloud", name: "My PC" },
        }),
      },
      ensureEnrolled: async () => ({ status: "no-server", message: "" }),
      desktopPrefs: {},
    },
    config: {
      get: () => ({
        activeProfileId,
        deviceName: "My PC",
        serverUrl: "https://cloud.example.com",
        localServer: { preferredPort: 18431 },
      }),
      peek: () => ({
        activeProfileId,
        deviceName: "My PC",
        serverUrl: "https://cloud.example.com",
        localServer: { preferredPort: 18431 },
      }),
      getActiveProfile: () => profiles.find((p) => p.id === activeProfileId),
      listProfiles: () => profiles,
      upsertProfile: () => {},
      setActiveProfile: (id) => {
        activeProfileId = id;
      },
      getProfileSshSecret: () => "ssh-passphrase",
      getToken: () => token,
      setToken: (t) => {
        token = t;
      },
      set: () => {},
      appendAudit: () => {},
      inspectLegacyLocalMasterKey: () => "",
      clearLegacyLocalMasterKeyAsync: async () => {},
    },
    pkg: { version: "0.1.222" },
    sessionStatus: async () => ({ ok: true }),
    suggestedRoots: () => [],
    proxyAgentFor: async () => undefined,
    getBrowserBridge: () => ({}),
    diagnosticsLog: { record: () => {} },
    getAccessibilityBridge: () => null,
    getOpsMod: () => ({
      createOps: () => ({ run: async () => ({}), stopAll: () => {} }),
    }),
    getNodeAgentMod: () => ({
      createNodeAgent: () => ({
        events: { on: () => {} },
        start: () => {},
        stop: () => {},
        state: "offline",
        lastError: "",
      }),
    }),
    getAgentRuntimeMod: () => ({
      attachAgentRuntime: () => ({
        bind: () => {},
        dispose: () => {},
        onExtra: () => false,
      }),
    }),
    clientInfo: () => ({ clientVersion: "0.1.222" }),
    loopbackFetch: async () => ({
      ok: true,
      json: async () => ({
        token: "cbd_local_enrolled",
        device: { id: "dev_local", name: "My PC" },
      }),
    }),
    netFetch: async () => ({ ok: true, json: async () => ({}) }),
    isLoopbackUrl: (u) => /^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(String(u || "")),
    isServerUrl: (u) => /^https?:\/\//.test(String(u || "")),
    localWeb: {
      probeVersion: async () => ({ version: "0.1.222" }),
    },
    serverOrigin: () => {
      const p = profiles.find((x) => x.id === activeProfileId);
      if (p?.kind === "local") return localOrigin;
      if (p?.kind === "cloud-ssh") return "http://127.0.0.1:18501";
      return p?.serverUrl || "";
    },
    partitionForProfile: (p) => `persist:chisabot-${p.id}`,
    cookieHeaderFor: async () => "",
    ensureSessionConfigured: (part) => {
      calls.ensureSession.push(part);
      return fakeSession;
    },
    refreshEgressPolicy: () => {
      calls.refreshEgress += 1;
    },
    probeOrigin: overrides.probeOrigin || (async () => ({ reachable: true })),
    trayController: {
      refreshTray: () => {
        calls.refreshTray += 1;
      },
    },
    windowManager: {
      cancelChatRetry: () => {
        calls.cancelChatRetry += 1;
      },
      clearOfflineInfo: () => {
        calls.clearOfflineInfo += 1;
      },
      persistActiveChatWindowBoundsNow: () => {},
      disposePrewarmedChatWindow: () => {},
      openChat: (pathname) => {
        calls.openChat += 1;
        calls.openChatPaths.push(pathname);
      },
      openApp: async () => {
        calls.openApp += 1;
      },
      recoverOfflineChatWindow: (origin) => {
        calls.recoverOfflineChat.push(origin);
      },
    },
    getLocalServerMod: () => ({
      createLocalServerManager: (opts) => {
        capturedLocalStatusCb = opts.onStatusChange;
        return fakeLocalManager;
      },
    }),
    getSshTunnelMod: () => ({
      createSshTunnelManager: () => fakeSshManager,
    }),
    ...overrides.ctxPatch,
  };

  return {
    ctx,
    calls,
    setLocalState(origin, tok) {
      localOrigin = origin;
      localToken = tok;
    },
    emitLocalStatus(status) {
      capturedLocalStatusCb?.(status);
    },
    getActiveProfileId: () => activeProfileId,
  };
}

describe("createProfileOrchestrator", () => {
  it("allows slower database startup under ARM64 translation", () => {
    for (const translated of [false, true]) {
      const { ctx } = createFakeCtx();
      ctx.electron.app.runningUnderARM64Translation = translated;
      ctx.getLocalServerMod = () => ({
        createLocalServerManager: (options) => options,
      });
      const manager = createProfileOrchestrator(ctx).ensureLocalServerManager();
      assert.equal(manager.readyTimeoutMs, translated ? 120_000 : undefined);
    }
  });

  it("ensureLocalServerManager detects local server restart with new origin and re-injects cookie & rebuilds chat window via openChat", async () => {
    const harness = createFakeCtx({ initialProfileId: "local" });
    const orch = createProfileOrchestrator(harness.ctx);
    orch.ensureLocalServerManager();

    // First ready establishes baseline origin & token
    harness.emitLocalStatus({
      status: "ready",
      origin: "http://127.0.0.1:18431",
    });
    assert.equal(harness.calls.cookiesSet.length, 0);

    // Restart on a new port & session token -> re-injects cookie, enrolls device, and recreates chat window for updated --chisabot-origin
    harness.setLocalState("http://127.0.0.1:18432", "tok-restarted");
    harness.emitLocalStatus({
      status: "ready",
      origin: "http://127.0.0.1:18432",
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      harness.calls.cookiesSet.some(
        (c) =>
          c.url === "http://127.0.0.1:18432/" && c.value === "tok-restarted",
      ),
    );
    assert.deepEqual(harness.calls.openChatPaths, ["/c/abc"]);
    assert.deepEqual(harness.calls.chatLoadUrls, []);
  });

  it("activateSshProfile connects tunnel with secret and configures partition session", async () => {
    const harness = createFakeCtx({ initialProfileId: "vps-1" });
    const orch = createProfileOrchestrator(harness.ctx);

    const profile = harness.ctx.config.getActiveProfile();
    const res = await orch.activateSshProfile(profile);

    assert.equal(res.localOrigin, "http://127.0.0.1:18501");
    assert.deepEqual(harness.calls.sshConnect, [
      { profileId: "vps-1", secret: "ssh-passphrase" },
    ]);
    assert.deepEqual(harness.calls.ensureSession, ["persist:chisabot-vps-1"]);
    assert.ok(harness.calls.refreshEgress >= 1);
  });

  it("recoverActiveProfile cancels cleanly as stale when profileSwitchEpoch advances mid-flight", async () => {
    let releaseProbe;
    let probeCalls = 0;
    const probeGate = new Promise((resolve) => {
      releaseProbe = resolve;
    });
    const harness = createFakeCtx({
      initialProfileId: "local",
      probeOrigin: async () => {
        probeCalls += 1;
        await probeGate;
        return { reachable: false };
      },
    });
    const orch = createProfileOrchestrator(harness.ctx);

    const p1 = orch.recoverActiveProfile({ source: "manual" });
    // Concurrent call with same epoch & profile deduplicates into the same in-flight recovery
    const p2 = orch.recoverActiveProfile({ source: "manual" });
    assert.equal(probeCalls, 1);

    // Advance epoch before probe resolves -> must abort as stale without starting local server
    harness.ctx.profileSwitchEpoch += 1;
    releaseProbe();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, {
      ok: false,
      stale: true,
      kind: "local",
      origin: "",
    });
    assert.deepEqual(r2, r1);
    assert.equal(harness.calls.localStart, 0);
  });

  it("switchProfile tears down previous resources across local -> cloud-ssh -> cloud-https", async () => {
    const harness = createFakeCtx({ initialProfileId: "local" });
    const orch = createProfileOrchestrator(harness.ctx);
    orch.ensureLocalServerManager();

    let stoppedAgent = 0;
    harness.ctx.agent = {
      stop: () => {
        stoppedAgent += 1;
      },
    };

    // Switch local -> cloud-ssh
    const toSsh = await orch.switchProfile("vps-1", { openWindow: true });
    assert.deepEqual(toSsh, { ok: true });
    assert.equal(harness.getActiveProfileId(), "vps-1");
    assert.equal(stoppedAgent, 1);
    assert.equal(harness.calls.localStop, 1);
    assert.equal(harness.calls.sshConnect.length, 1);
    assert.equal(harness.calls.openChat, 1);
    assert.equal(harness.ctx.profileSwitchEpoch, 1);

    // Switch cloud-ssh -> cloud-https
    const toCloud = await orch.switchProfile("cloud-1", { openWindow: true });
    assert.deepEqual(toCloud, { ok: true });
    assert.equal(harness.getActiveProfileId(), "cloud-1");
    assert.ok(harness.calls.sshDisconnect >= 1);
    assert.equal(harness.calls.openApp, 1);
    assert.equal(harness.ctx.profileSwitchEpoch, 2);

    // Switch back cloud-https -> local
    const toLocal = await orch.switchProfile("local", { openWindow: false });
    assert.deepEqual(toLocal, { ok: true });
    assert.equal(harness.getActiveProfileId(), "local");
    assert.equal(harness.calls.localStart, 1);
    assert.equal(harness.ctx.profileSwitchEpoch, 3);
  });

  it("switchProfile to cloud-ssh preserves previous local profile, window, local server, and agent when SSH connect fails", async () => {
    const harness = createFakeCtx({ initialProfileId: "local" });
    harness.ctx.getSshTunnelMod = () => ({
      createSshTunnelManager: () => ({
        connect: async () => {
          throw new Error("SSH auth failed");
        },
        disconnect: async () => {
          harness.calls.sshDisconnect += 1;
        },
        localOrigin: () => "",
      }),
    });
    const orch = createProfileOrchestrator(harness.ctx);
    orch.ensureLocalServerManager();

    let stoppedAgent = 0;
    harness.ctx.agent = {
      stop: () => {
        stoppedAgent += 1;
      },
    };
    const originalChatWin = harness.ctx.windows.chat;

    const res = await orch.switchProfile("vps-1", { openWindow: true });
    assert.equal(res.ok, false);
    assert.match(res.error, /SSH auth failed/);
    assert.equal(harness.getActiveProfileId(), "local");
    assert.equal(stoppedAgent, 0);
    assert.equal(harness.calls.localStop, 0);
    assert.equal(originalChatWin.isDestroyed(), false);
    assert.equal(harness.calls.openChat, 0);
  });

  it("switchProfile from cloud-ssh A to cloud-ssh B attempts restoring tunnel A on failure without tearing down A", async () => {
    const harness = createFakeCtx({ initialProfileId: "vps-1" });
    harness.ctx.config.listProfiles().push({
      id: "vps-2",
      kind: "cloud-ssh",
      name: "备用 VPS",
      ssh: { host: "vps2.example.com", username: "root", authMethod: "key" },
    });
    const connectAttempts = [];
    harness.ctx.getSshTunnelMod = () => ({
      createSshTunnelManager: () => ({
        connect: async (profile) => {
          connectAttempts.push(profile.id);
          if (profile.id === "vps-2") {
            throw new Error("vps-2 unreachable");
          }
          return {
            ok: true,
            localPort: 18501,
            localOrigin: "http://127.0.0.1:18501",
          };
        },
        disconnect: async () => {
          harness.calls.sshDisconnect += 1;
        },
        localOrigin: () => "http://127.0.0.1:18501",
      }),
    });
    const orch = createProfileOrchestrator(harness.ctx);
    const originalChatWin = harness.ctx.windows.chat;

    const res = await orch.switchProfile("vps-2", { openWindow: true });
    assert.equal(res.ok, false);
    assert.match(res.error, /vps-2 unreachable/);
    assert.equal(harness.getActiveProfileId(), "vps-1");
    assert.deepEqual(connectAttempts, ["vps-2", "vps-1"]);
    assert.equal(originalChatWin.isDestroyed(), false);
    assert.equal(harness.calls.openChat, 0);
  });
});

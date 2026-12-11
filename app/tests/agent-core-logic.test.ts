import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import {
  beginBotCoreAdmission,
  botCoreSaveMutationKey,
  getBotCoreSaveSeq,
  getTrackedBotCoreEntryCountForTest,
  stashSeedBotCoreAdmission,
  takeSeedBotCoreAdmission,
  trackBotCoreSave,
  waitForBotCoreSave,
} from "../src/lib/agent-core/core-admission";
import type {
  BotCoreEngineStateView,
  BotCoreSummaryView,
  CoreEngineReadiness,
  UnifiedEngineCatalogItem,
} from "../src/lib/agent-core/queries";
import {
  hostLabelOf,
  readinessShortLabel,
  resolveActiveOption,
  resolveBotModelMode,
  resolveCoreRecoveryAction,
  resolveCoreWorkspaceAuthorization,
  resolveDefaultOption,
} from "../src/lib/agent-core/selectors";
import type { AuthenticatedUser } from "../src/lib/auth/keys";
import {
  instanceAllowsCore,
  instanceAllowsSubagent,
  LOCAL_AGENT_RESULT_MARKER,
  localAgentKeys,
  SERVER_ENVIRONMENT_ID,
} from "../src/lib/local-agents/keys";

function makeOption(
  over: Partial<UnifiedEngineCatalogItem> = {},
): UnifiedEngineCatalogItem {
  return {
    target: "builtin",
    canonicalId: "native:builtin",
    kind: "native",
    driver: "classic",
    name: "Classic",
    description: "Built-in",
    enabled: true,
    allowAsCore: true,
    allowAsSubagent: false,
    exposeAsTool: false,
    toolName: null,
    isDefaultCore: true,
    boundBotCount: 0,
    modelMode: "chisabot_catalog",
    readiness: { status: "ready", ready: true, message: "ok" },
    ...over,
  };
}

function makeState(
  over: Partial<BotCoreEngineStateView> = {},
): BotCoreEngineStateView {
  return {
    agentId: "bot-1",
    available: true,
    canManageBot: true,
    canSetPersonalOverride: true,
    configuredTarget: "default",
    resolvedSource: "deployment_default",
    effectiveTarget: "builtin",
    effectiveName: "Classic",
    effectiveDriver: "classic",
    modelMode: "chisabot_catalog",
    providerModelLabel: null,
    workspaceRoot: null,
    profileOverride: null,
    readiness: { status: "ready", ready: true, message: "ok" },
    options: [makeOption()],
    ...over,
  };
}

describe("core-admission state machine", () => {
  test("waits for save, fails closed on error, reclaims when idle", async () => {
    const qc = new QueryClient();
    const adm = beginBotCoreAdmission(qc, "bot-1");
    expect(getTrackedBotCoreEntryCountForTest(qc)).toBe(1);

    let doneSave: () => void = () => {};
    const saveP = new Promise<void>((r) => {
      doneSave = r;
    });
    const seq0 = getBotCoreSaveSeq();
    trackBotCoreSave(qc, "bot-1", saveP);
    expect(getBotCoreSaveSeq()).toBeGreaterThan(seq0);

    let done = false;
    const waitP = waitForBotCoreSave(qc, "bot-1", { sinceSeq: adm.seq }).then(
      () => {
        done = true;
      },
    );
    await Promise.resolve();
    expect(done).toBe(false);
    doneSave();
    await waitP;
    expect(done).toBe(true);

    const errP = trackBotCoreSave(
      qc,
      "bot-1",
      Promise.reject(new Error("后端不可用")),
    );
    await errP.catch(() => {});
    await Promise.resolve();
    const blocked = waitForBotCoreSave(qc, "bot-1", { sinceSeq: adm.seq });
    await expect(blocked).rejects.toThrow("核心引擎切换未完成：后端不可用");

    adm.release();
    adm.release();
    expect(getTrackedBotCoreEntryCountForTest(qc)).toBe(0);
    await expect(
      waitForBotCoreSave(qc, "bot-1", { sinceSeq: adm.seq }),
    ).resolves.toBeUndefined();
  });

  test("seed admission stash/take matches trimmed text and releases replaced leases", () => {
    const qc = new QueryClient();
    const first = beginBotCoreAdmission(qc, "bot-s");
    const second = beginBotCoreAdmission(qc, "bot-s");
    stashSeedBotCoreAdmission(qc, "bot-s", "  hello  ", first);
    stashSeedBotCoreAdmission(qc, "bot-s", "next", second);
    expect(takeSeedBotCoreAdmission(qc, "bot-s", "hello")).toBeNull();
    const taken = takeSeedBotCoreAdmission(qc, "bot-s", " next ");
    expect(taken).toBe(second);
    expect(takeSeedBotCoreAdmission(qc, "bot-s", "next")).toBeNull();
    taken?.release();
    expect(getTrackedBotCoreEntryCountForTest(qc)).toBe(0);
    expect(botCoreSaveMutationKey("bot-s")).toEqual([
      "agent-core",
      "mutation",
      "bot",
      "bot-s",
    ]);
  });
});

describe("agent-core selectors", () => {
  test("resolveBotModelMode protects fresher summary over stale /core cache", () => {
    const detail = makeState({
      effectiveTarget: "instance:codex-1",
      effectiveName: "Codex",
      effectiveDriver: "codex",
      modelMode: "provider_managed",
      providerModelLabel: "gpt-5.3-codex",
    });
    const catSum: BotCoreSummaryView = {
      configuredTarget: "builtin",
      effectiveTarget: "builtin",
      effectiveName: "Classic",
      effectiveDriver: "classic",
      modelMode: "chisabot_catalog",
      readinessStatus: "ready",
    };
    const provSum: BotCoreSummaryView = {
      configuredTarget: "instance:codex-1",
      effectiveTarget: "instance:codex-1",
      effectiveName: "Codex",
      effectiveDriver: "codex",
      modelMode: "provider_managed",
      readinessStatus: "ready",
    };
    const q = (over: {
      data?: BotCoreEngineStateView;
      isPending?: boolean;
      isError?: boolean;
      dataUpdatedAt?: number;
    }) => ({ isPending: false, isError: false, ...over });

    expect(
      resolveBotModelMode(false, q({ isPending: true }), undefined),
    ).toEqual({
      kind: "chisabot_catalog",
    });
    expect(resolveBotModelMode(true, q({ data: detail }), undefined)).toEqual({
      kind: "provider_managed",
      effectiveName: "Codex",
      providerModelLabel: "gpt-5.3-codex",
    });
    const err100 = q({ data: detail, isError: true, dataUpdatedAt: 100 });
    const err300 = q({ data: detail, isError: true, dataUpdatedAt: 300 });
    expect(resolveBotModelMode(true, err100, catSum, 200)).toEqual({
      kind: "chisabot_catalog",
    });
    expect(resolveBotModelMode(true, err300, catSum, 200)).toEqual({
      kind: "error",
    });
    expect(resolveBotModelMode(true, err300, provSum, 200)).toEqual({
      kind: "provider_managed",
      effectiveName: "Codex",
      providerModelLabel: "gpt-5.3-codex",
    });
    expect(
      resolveBotModelMode(true, q({ isPending: true }), undefined),
    ).toEqual({
      kind: "loading",
    });
  });

  test("workspace authorization enforces server admin fallback and explicit capability", () => {
    const wsReady: CoreEngineReadiness = {
      status: "degraded",
      ready: false,
      code: "core_workspace_required",
      message: "need workspace",
      action: "configure_workspace",
    };
    const member = { id: "u-1", role: "user" } as AuthenticatedUser;
    const admin = { id: "u-0", role: "admin" } as AuthenticatedUser;

    const auth = resolveCoreWorkspaceAuthorization;
    expect(auth(makeState(), undefined, member).needsWorkspace).toBe(false);
    const srv = makeState({
      workspaceEnvironmentId: SERVER_ENVIRONMENT_ID,
      readiness: wsReady,
    });
    expect(auth(srv, undefined, member)).toEqual({
      needsWorkspace: true,
      environmentId: SERVER_ENVIRONMENT_ID,
      canAuthorize: false,
      readOnly: true,
    });
    expect(auth(srv, undefined, admin).canAuthorize).toBe(true);
    expect(
      auth({ ...srv, canConfigureWorkspace: true }, undefined, member)
        .canAuthorize,
    ).toBe(true);

    expect(readinessShortLabel(wsReady)).toBe("需工作区");
    expect(
      readinessShortLabel({
        status: "auth_required",
        ready: false,
        message: "",
      }),
    ).toBe("未认证");
    expect(hostLabelOf(makeOption({ driver: "dsh" }))).toBe("服务端运行时");
    expect(
      hostLabelOf(makeOption({ driver: "dsh" }), { desktopLocal: true }),
    ).toBe("本机运行时");
    expect(hostLabelOf(makeOption({ environmentName: "Office PC" }))).toBe(
      "Office PC",
    );

    const st = makeState({
      effectiveTarget: "builtin",
      options: [
        makeOption({ target: "builtin", isDefaultCore: false }),
        makeOption({ target: "dsh", isDefaultCore: true }),
      ],
    });
    expect(resolveDefaultOption(st)?.target).toBe("dsh");
    expect(resolveActiveOption(st)?.target).toBe("builtin");
  });

  test("resolveCoreRecoveryAction maps probe_dsh, configure_workspace, settings actions, and ready states", () => {
    const member = { id: "u-1", role: "user" } as AuthenticatedUser;
    const admin = { id: "u-0", role: "admin" } as AuthenticatedUser;

    // Ready state, unavailable bot, or missing action returns none
    expect(resolveCoreRecoveryAction(undefined, undefined, admin)).toEqual({
      kind: "none",
    });
    expect(resolveCoreRecoveryAction(makeState(), undefined, admin)).toEqual({
      kind: "none",
    });
    expect(
      resolveCoreRecoveryAction(
        makeState({
          available: false,
          readiness: {
            status: "unavailable",
            ready: false,
            code: "core_dsh_unavailable",
            message: "unavailable",
            action: "probe_dsh",
          },
        }),
        undefined,
        admin,
      ),
    ).toEqual({ kind: "none" });
    expect(
      resolveCoreRecoveryAction(
        makeState({
          readiness: {
            status: "unavailable",
            ready: false,
            message: "no action",
          },
        }),
        undefined,
        admin,
      ),
    ).toEqual({ kind: "none" });

    // probe_dsh: explicit canProbeDsh takes precedence over user role
    const dshUnavailable: CoreEngineReadiness = {
      status: "unavailable",
      ready: false,
      code: "core_dsh_unavailable",
      message: "DSH 不可用",
      action: "probe_dsh",
    };
    expect(
      resolveCoreRecoveryAction(
        makeState({ readiness: dshUnavailable, canProbeDsh: true }),
        undefined,
        member,
      ),
    ).toEqual({
      kind: "probe_dsh",
      canProbe: true,
      readOnly: false,
    });
    expect(
      resolveCoreRecoveryAction(
        makeState({ readiness: dshUnavailable, canProbeDsh: false }),
        undefined,
        admin,
      ),
    ).toEqual({
      kind: "probe_dsh",
      canProbe: false,
      readOnly: true,
    });

    // probe_dsh: fallback when older server omits canProbeDsh
    expect(
      resolveCoreRecoveryAction(
        makeState({ readiness: dshUnavailable }),
        undefined,
        admin,
      ),
    ).toEqual({
      kind: "probe_dsh",
      canProbe: true,
      readOnly: false,
    });
    expect(
      resolveCoreRecoveryAction(
        makeState({ readiness: dshUnavailable }),
        undefined,
        member,
      ),
    ).toEqual({
      kind: "probe_dsh",
      canProbe: false,
      readOnly: true,
    });
    expect(
      resolveCoreRecoveryAction(
        makeState({ readiness: dshUnavailable }),
        undefined,
        null,
      ),
    ).toEqual({
      kind: "probe_dsh",
      canProbe: false,
      readOnly: true,
    });

    // configure_workspace delegates to workspace authorization capability
    const wsReadiness: CoreEngineReadiness = {
      status: "degraded",
      ready: false,
      code: "core_workspace_required",
      message: "need workspace",
      action: "configure_workspace",
    };
    expect(
      resolveCoreRecoveryAction(
        makeState({
          workspaceEnvironmentId: SERVER_ENVIRONMENT_ID,
          readiness: wsReadiness,
        }),
        undefined,
        member,
      ),
    ).toEqual({
      kind: "configure_workspace",
      environmentId: SERVER_ENVIRONMENT_ID,
      canAuthorize: false,
      readOnly: true,
    });
    expect(
      resolveCoreRecoveryAction(
        makeState({
          workspaceEnvironmentId: SERVER_ENVIRONMENT_ID,
          canConfigureWorkspace: true,
          readiness: wsReadiness,
        }),
        undefined,
        member,
      ),
    ).toEqual({
      kind: "configure_workspace",
      environmentId: SERVER_ENVIRONMENT_ID,
      canAuthorize: true,
      readOnly: false,
    });

    // Settings-based recovery actions
    for (const action of [
      "open_provider_settings",
      "enable_instance",
      "enable_as_core",
      "install_antigravity",
      "login_antigravity",
    ] as const) {
      expect(
        resolveCoreRecoveryAction(
          makeState({
            readiness: {
              status: "offline",
              ready: false,
              code: "core_offline",
              message: "offline",
              action,
            },
          }),
          undefined,
          member,
        ),
      ).toEqual({
        kind: "open_settings",
        action,
      });
    }
  });
});

describe("local-agents keys & capability helpers", () => {
  test("query keys keep prefix alignment and capability guards follow opt-in/out", () => {
    expect(localAgentKeys.device("d1").slice(0, 2)).toEqual([
      ...localAgentKeys.devices(),
    ]);
    expect(localAgentKeys.instances("server").slice(0, 2)).toEqual([
      ...localAgentKeys.instancesAll(),
    ]);
    expect(localAgentKeys.instances()).toEqual([
      "local-agents",
      "instances",
      "all",
    ]);
    expect(localAgentKeys.botGrant("b1").slice(0, 2)).toEqual([
      ...localAgentKeys.botGrantsAll(),
    ]);
    expect(localAgentKeys.antigravityRuntime("e1").slice(0, 2)).toEqual([
      ...localAgentKeys.antigravityRuntimeAll(),
    ]);
    expect(LOCAL_AGENT_RESULT_MARKER.length).toBeGreaterThan(0);
    expect(instanceAllowsCore({ allowAsCore: true })).toBe(true);
    expect(instanceAllowsCore({ allowAsCore: false })).toBe(false);
    expect(instanceAllowsSubagent({ allowAsSubagent: true })).toBe(true);
    expect(instanceAllowsSubagent({ allowAsSubagent: false })).toBe(false);
  });
});

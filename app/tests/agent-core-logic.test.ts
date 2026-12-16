import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { validateEnvRows } from "../src/components/agent-providers/instance-draft";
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
import {
  authorizeDefaultWorkspaceMutationOptions,
  probeDshRuntimeMutationOptions,
  saveBotCoreMutationOptions,
  saveEnvironmentSettingsMutationOptions,
  saveGlobalAgentCoreMutationOptions,
} from "../src/lib/agent-core/mutations";
import type {
  BotCoreEngineStateView,
  BotCoreSummaryView,
  CoreEngineReadiness,
  GlobalAgentCoreSettingsView,
  UnifiedEngineCatalogItem,
} from "../src/lib/agent-core/queries";
import {
  hostLabelOf,
  partitionCoreEngines,
  readinessShortLabel,
  resolveActiveOption,
  resolveBotCoreSelectorView,
  resolveBotModelMode,
  resolveCoreRecoveryAction,
  resolveCoreWorkspaceAuthorization,
  resolveDefaultOption,
  resolveGlobalCoreCatalogView,
  selectPrimaryNativeEngine,
  UNIFIED_NATIVE_CORE_LABEL,
} from "../src/lib/agent-core/selectors";
import { agentKeys } from "../src/lib/agents/queries";
import type { AuthenticatedUser } from "../src/lib/auth/keys";
import {
  cancelAntigravityInstallMutationOptions,
  cancelAntigravityLoginMutationOptions,
  logoutAntigravityMutationOptions,
  startAntigravityInstallMutationOptions,
  startAntigravityLoginMutationOptions,
  submitAntigravityLoginMutationOptions,
} from "../src/lib/local-agents/antigravity";
import {
  instanceAllowsCore,
  instanceAllowsSubagent,
  LOCAL_AGENT_RESULT_MARKER,
  localAgentKeys,
  SERVER_ENVIRONMENT_ID,
} from "../src/lib/local-agents/keys";
import {
  invalidateAgentProviderQueries,
  saveBotAgentGrantMutationOptions,
} from "../src/lib/local-agents/providers-mutations";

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

  test("selectPrimaryNativeEngine & resolveGlobalCoreCatalogView follow canonical priority and collapse dual native loops", () => {
    const dshReady = makeOption({
      target: "dsh",
      canonicalId: "native:dsh",
      driver: "dsh",
      name: "DSH 执行内核",
      isDefaultCore: false,
      boundBotCount: 1,
      readiness: { status: "standby", ready: true, message: "按需就绪" },
    });
    const dshDown = makeOption({
      ...dshReady,
      readiness: {
        status: "unavailable",
        ready: false,
        code: "core_dsh_unavailable",
        message: "DSH 不可用",
        action: "probe_dsh",
      },
    });
    const builtinReady = makeOption({
      target: "builtin",
      canonicalId: "native:builtin",
      driver: "classic",
      name: UNIFIED_NATIVE_CORE_LABEL,
      isDefaultCore: true,
      boundBotCount: 2,
    });
    const builtinDown = makeOption({
      ...builtinReady,
      readiness: { status: "unavailable", ready: false, message: "不可用" },
    });
    const claude = makeOption({
      target: "instance:claude-1",
      canonicalId: "instance:claude-1",
      kind: "instance",
      driver: "claude",
      name: "Claude Code",
      isDefaultCore: false,
      boundBotCount: 3,
    });

    expect(partitionCoreEngines([dshReady, builtinReady, claude])).toEqual({
      nativeEngines: [dshReady, builtinReady],
      externalEngines: [claude],
    });
    expect(selectPrimaryNativeEngine([])).toBeUndefined();
    // 1) 命中当前默认原生（即使暂不可用，也保留 fail-closed 状态可见）
    expect(
      selectPrimaryNativeEngine([dshDown, builtinReady], {
        preferredTarget: "dsh",
        deploymentDefaultTarget: "builtin",
      })?.target,
    ).toBe("dsh");
    // 2) 默认为外部时：优先就绪的部署默认原生
    expect(
      selectPrimaryNativeEngine([dshReady, builtinReady], {
        preferredTarget: "instance:claude-1",
        deploymentDefaultTarget: "dsh",
      })?.target,
    ).toBe("dsh");
    // 3) 部署默认 DSH 不可用时：回退到就绪 builtin
    expect(
      selectPrimaryNativeEngine([dshDown, builtinReady], {
        preferredTarget: "instance:claude-1",
        deploymentDefaultTarget: "dsh",
      })?.target,
    ).toBe("builtin");
    // 4) builtin 不可用时：任一就绪原生
    expect(
      selectPrimaryNativeEngine([dshReady, builtinDown], {
        preferredTarget: "instance:claude-1",
      })?.target,
    ).toBe("dsh");
    // 5) 均不可用时：依次回退部署默认 → builtin → 首项
    expect(
      selectPrimaryNativeEngine([dshDown, builtinDown], {
        deploymentDefaultTarget: "dsh",
      })?.target,
    ).toBe("dsh");
    expect(selectPrimaryNativeEngine([dshDown, builtinDown])?.target).toBe(
      "builtin",
    );

    const makeGlobal = (
      over: Partial<GlobalAgentCoreSettingsView>,
    ): GlobalAgentCoreSettingsView => ({
      defaultCore: "builtin",
      personalDefaultCore: null,
      deploymentDefaultCore: "builtin",
      failurePolicy: "fail_closed",
      canManageDeployment: true,
      desktopLocal: true,
      dshHealth: {
        status: "standby",
        nodeVersion: null,
        nodeSupported: true,
        runtimeEntryFound: true,
        running: false,
        checkedAt: null,
      },
      dshSubagent: {
        enabled: true,
        exposeAsTool: false,
        description: "DSH",
        maxDepth: 2,
      },
      engines: [dshReady, builtinReady, claude],
      ...over,
    });

    const collapsed = resolveGlobalCoreCatalogView(makeGlobal({}));
    expect(collapsed.hasMultipleNativeLoops).toBe(true);
    expect(collapsed.isNativeDefault).toBe(true);
    expect(collapsed.nativeBoundBotCount).toBe(3);
    expect(collapsed.activeDisplayName).toBe(UNIFIED_NATIVE_CORE_LABEL);
    expect(collapsed.visibleCards.map((c) => c.target)).toEqual([
      "builtin",
      "instance:claude-1",
    ]);

    const externalFallback = resolveGlobalCoreCatalogView(
      makeGlobal({
        defaultCore: "instance:claude-1",
        deploymentDefaultCore: "dsh",
        engines: [dshDown, builtinReady, { ...claude, isDefaultCore: true }],
      }),
    );
    expect(externalFallback.isNativeDefault).toBe(false);
    expect(externalFallback.primaryNative?.target).toBe("builtin");
    expect(externalFallback.activeDisplayName).toBe("Claude Code");

    const singleNative = resolveGlobalCoreCatalogView(
      makeGlobal({ defaultCore: "dsh", engines: [dshReady] }),
    );
    expect(singleNative.hasMultipleNativeLoops).toBe(false);
    expect(singleNative.activeDisplayName).toBe("DSH 执行内核");
  });

  test("resolveBotCoreSelectorView covers all 6 states and never exposes duplicate builtin/dsh options", () => {
    const dsh = makeOption({
      target: "dsh",
      canonicalId: "native:dsh",
      driver: "dsh",
      name: "DSH 执行内核",
      isDefaultCore: false,
      readiness: { status: "standby", ready: true, message: "按需就绪" },
    });
    const dshDown = makeOption({
      ...dsh,
      readiness: { status: "unavailable", ready: false, message: "不可用" },
    });
    const builtin = makeOption({
      target: "builtin",
      canonicalId: "native:builtin",
      driver: "classic",
      name: UNIFIED_NATIVE_CORE_LABEL,
      isDefaultCore: true,
    });
    const claude = makeOption({
      target: "instance:claude-1",
      canonicalId: "instance:claude-1",
      kind: "instance",
      driver: "claude",
      name: "Claude Code",
      isDefaultCore: false,
    });

    const assertNoDuplicateNative = (
      view: ReturnType<typeof resolveBotCoreSelectorView>,
    ) => {
      const nativeInSelect = view.selectOptions.filter(
        (opt) => opt.kind === "native",
      );
      expect(nativeInSelect.length).toBeLessThanOrEqual(1);
      for (const label of Object.values(view.labelMap)) {
        expect(label).not.toContain("DSH 执行内核");
      }
    };

    // 状态 1：无外部、跟随默认
    const s1 = resolveBotCoreSelectorView(
      makeState({ options: [dsh, builtin] }),
    );
    assertNoDuplicateNative(s1);
    expect(s1.hasExternalOptions).toBe(false);
    expect(s1.summaryLabel).toBe(UNIFIED_NATIVE_CORE_LABEL);
    expect(s1.canResetSummaryToDefault).toBe(false);

    // 状态 2：无外部、显式覆写 DSH
    const s2 = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "dsh",
        effectiveTarget: "dsh",
        effectiveName: "DSH 执行内核",
        effectiveDriver: "dsh",
        options: [dsh, builtin],
      }),
    );
    assertNoDuplicateNative(s2);
    expect(s2.hasNonDefaultNativeOverride).toBe(true);
    expect(s2.summaryLabel).toBe("DSH 执行内核");
    expect(s2.canResetSummaryToDefault).toBe(true);

    // 状态 3：无外部、指向已删外部实例
    const s3 = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "instance:deleted-1",
        effectiveTarget: "instance:deleted-1",
        effectiveName: "已失效的智能体实例",
        effectiveDriver: "custom",
        options: [dsh, builtin],
      }),
    );
    assertNoDuplicateNative(s3);
    expect(s3.isEffectiveNative).toBe(false);
    expect(s3.summaryLabel).toBe("已失效的智能体实例");
    expect(s3.canResetSummaryToDefault).toBe(true);

    // 状态 4：有外部且默认原生（含 Bot 固定 DSH）
    const s4 = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "dsh",
        effectiveTarget: "dsh",
        effectiveName: "DSH 执行内核",
        effectiveDriver: "dsh",
        options: [dsh, builtin, claude],
      }),
    );
    assertNoDuplicateNative(s4);
    expect(s4.hasExternalOptions).toBe(true);
    expect(s4.selectValue).toBe("default");
    expect(s4.triggerLabel).toBe(UNIFIED_NATIVE_CORE_LABEL);
    expect(s4.selectOptions.map((o) => o.target)).toEqual([
      "instance:claude-1",
    ]);

    // 状态 5a：有外部且默认外部、Bot 跟随默认（DSH 不可用时主下拉原生项回退就绪 builtin）
    const s5a = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "default",
        effectiveTarget: "instance:claude-1",
        effectiveName: "Claude Code",
        effectiveDriver: "claude",
        options: [
          dshDown,
          { ...builtin, isDefaultCore: false },
          { ...claude, isDefaultCore: true },
        ],
      }),
    );
    assertNoDuplicateNative(s5a);
    expect(s5a.selectValue).toBe("default");
    expect(s5a.triggerLabel).toBe("跟随全局默认（Claude Code）");
    expect(s5a.selectOptions.map((o) => o.target)).toEqual([
      "builtin",
      "instance:claude-1",
    ]);

    // 状态 5b：有外部且默认外部、Bot 固定 DSH
    const s5b = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "dsh",
        effectiveTarget: "dsh",
        effectiveName: "DSH 执行内核",
        effectiveDriver: "dsh",
        options: [
          dsh,
          { ...builtin, isDefaultCore: false },
          { ...claude, isDefaultCore: true },
        ],
      }),
    );
    assertNoDuplicateNative(s5b);
    expect(s5b.selectValue).toBe("dsh");
    expect(s5b.triggerLabel).toBe(UNIFIED_NATIVE_CORE_LABEL);
    expect(s5b.selectOptions.map((o) => o.target)).toEqual([
      "dsh",
      "instance:claude-1",
    ]);

    // 状态 6：有外部且指向已删外部实例
    const s6 = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "instance:deleted-1",
        effectiveTarget: "instance:deleted-1",
        effectiveName: "已失效的智能体实例",
        effectiveDriver: "custom",
        options: [dsh, builtin, claude],
      }),
    );
    assertNoDuplicateNative(s6);
    expect(s6.selectValue).toBe("instance:deleted-1");
    expect(s6.triggerLabel).toBe("已失效的智能体实例");
    expect(s6.labelMap["instance:deleted-1"]).toBe("已失效的智能体实例");
    expect(s6.selectOptions.map((o) => o.target)).toEqual([
      "instance:claude-1",
    ]);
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
    expect(localAgentKeys.environmentSettings("e1").slice(0, 2)).toEqual([
      ...localAgentKeys.environmentSettingsAll(),
    ]);
  });

  test("waitForBotCoreSave ignores a superseded failed save when a newer queued save succeeds", async () => {
    const qc = new QueryClient();
    const adm = beginBotCoreAdmission(qc, "bot-superseded");

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    const firstP = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const secondP = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    const tracked1 = trackBotCoreSave(qc, "bot-superseded", firstP);
    const tracked2 = trackBotCoreSave(qc, "bot-superseded", secondP);
    tracked1.catch(() => {});

    const waitP = waitForBotCoreSave(qc, "bot-superseded", {
      sinceSeq: adm.seq,
    });

    rejectFirst(new Error("old save failed"));
    await Promise.resolve();
    resolveSecond();

    await expect(waitP).resolves.toBeUndefined();
    await tracked2;
    adm.release();
  });

  test("resolveBotCoreSelectorView avoids single-native-loop override trap", () => {
    const builtin = makeOption({
      target: "builtin",
      canonicalId: "native:builtin",
      driver: "classic",
      name: UNIFIED_NATIVE_CORE_LABEL,
      isDefaultCore: true,
    });
    const claude = makeOption({
      target: "instance:claude-1",
      canonicalId: "instance:claude-1",
      kind: "instance",
      driver: "claude",
      name: "Claude Code",
      isDefaultCore: false,
    });

    const withExternal = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "builtin",
        effectiveTarget: "builtin",
        effectiveName: UNIFIED_NATIVE_CORE_LABEL,
        effectiveDriver: "classic",
        options: [builtin, claude],
      }),
    );
    expect(withExternal.hasMultipleNativeLoops).toBe(false);
    expect(withExternal.selectValue).toBe("builtin");
    expect(withExternal.labelMap.builtin).toBe(UNIFIED_NATIVE_CORE_LABEL);

    const withoutExternal = resolveBotCoreSelectorView(
      makeState({
        configuredTarget: "builtin",
        effectiveTarget: "builtin",
        effectiveName: UNIFIED_NATIVE_CORE_LABEL,
        effectiveDriver: "classic",
        options: [builtin],
      }),
    );
    expect(withoutExternal.hasExternalOptions).toBe(false);
    expect(withoutExternal.canResetSummaryToDefault).toBe(true);
  });

  test("all 12 agent-core, antigravity, and bot-grant mutations suppress global error toasts", () => {
    const qc = new QueryClient();
    const allOptions = [
      saveGlobalAgentCoreMutationOptions(qc),
      probeDshRuntimeMutationOptions(qc),
      saveBotCoreMutationOptions(qc, "bot-1"),
      authorizeDefaultWorkspaceMutationOptions(qc),
      saveEnvironmentSettingsMutationOptions(qc),
      startAntigravityInstallMutationOptions(qc),
      cancelAntigravityInstallMutationOptions(qc),
      startAntigravityLoginMutationOptions(qc),
      submitAntigravityLoginMutationOptions(qc),
      cancelAntigravityLoginMutationOptions(qc),
      logoutAntigravityMutationOptions(qc),
      saveBotAgentGrantMutationOptions(qc, "bot-1"),
    ];
    expect(allOptions).toHaveLength(12);
    for (const opts of allOptions) {
      expect(
        (opts.meta as { suppressGlobalErrorToast?: boolean } | undefined)
          ?.suppressGlobalErrorToast,
      ).toBe(true);
    }
  });

  test("invalidateAgentProviderQueries invalidates agentKeys.all and broad env/runtime keys when envId omitted", async () => {
    const qc = new QueryClient();
    const invalidated: unknown[][] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = ((filters?: { queryKey?: readonly unknown[] }) => {
      if (filters?.queryKey) invalidated.push([...filters.queryKey]);
      return origInvalidate(filters);
    }) as typeof qc.invalidateQueries;

    await invalidateAgentProviderQueries(qc);
    expect(invalidated).toContainEqual([...agentKeys.all]);
    expect(invalidated).toContainEqual([
      ...localAgentKeys.environmentSettingsAll(),
    ]);
    expect(invalidated).toContainEqual([
      ...localAgentKeys.antigravityRuntimeAll(),
    ]);
  });

  test("logoutAntigravityMutationOptions guards login cache wipe on result.ok and cancels in-flight login queries", async () => {
    const qc = new QueryClient();
    const loginKey = localAgentKeys.antigravityLogin("inst-1");
    const existingSession = {
      sessionId: "s-1",
      status: "succeeded",
      authenticated: true,
    };
    qc.setQueryData(loginKey, existingSession);

    const cancelled: unknown[][] = [];
    const origCancel = qc.cancelQueries.bind(qc);
    qc.cancelQueries = ((filters?: { queryKey?: readonly unknown[] }) => {
      if (filters?.queryKey) cancelled.push([...filters.queryKey]);
      return origCancel(filters);
    }) as typeof qc.cancelQueries;

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: "busy" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      const opts = logoutAntigravityMutationOptions(qc);
      const result = await opts.mutationFn?.(
        { instanceId: "inst-1", environmentId: "env-1" },
        {} as never,
      );
      expect(result?.ok).toBe(false);
      if (result) {
        opts.onSuccess?.(
          result,
          { instanceId: "inst-1", environmentId: "env-1" },
          undefined,
          {} as never,
        );
      }
      expect(qc.getQueryData(loginKey)).toEqual(existingSession);
      expect(cancelled).toContainEqual([...loginKey]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("validateEnvRows blocks invalid names, duplicates, and unnamed values", () => {
    expect(
      validateEnvRows([
        {
          id: "1",
          originName: null,
          name: "OPENAI_API_KEY",
          value: "sk-1",
          sensitive: true,
          hasExistingSecret: false,
          dirtySecret: true,
          dirty: true,
        },
      ]),
    ).toEqual({ ok: true });

    const invalid = validateEnvRows([
      {
        id: "1",
        originName: null,
        name: "123_BAD",
        value: "v",
        sensitive: false,
        hasExistingSecret: false,
        dirtySecret: true,
        dirty: true,
      },
    ]);
    expect(invalid.ok).toBe(false);

    const dup = validateEnvRows([
      {
        id: "1",
        originName: null,
        name: "FOO",
        value: "1",
        sensitive: false,
        hasExistingSecret: false,
        dirtySecret: true,
        dirty: true,
      },
      {
        id: "2",
        originName: null,
        name: "FOO",
        value: "2",
        sensitive: false,
        hasExistingSecret: false,
        dirtySecret: true,
        dirty: true,
      },
    ]);
    expect(dup.ok).toBe(false);

    const unnamed = validateEnvRows([
      {
        id: "1",
        originName: null,
        name: "   ",
        value: "secret-without-name",
        sensitive: true,
        hasExistingSecret: false,
        dirtySecret: true,
        dirty: true,
      },
    ]);
    expect(unnamed.ok).toBe(false);
  });
});

import type { AuthenticatedUser } from "@/lib/auth/keys";
import { SERVER_ENVIRONMENT_ID } from "@/lib/local-agents/keys";
import type {
  BotCoreEngineStateView,
  BotCoreSummaryView,
  CoreEngineReadiness,
  GlobalAgentCoreSettingsView,
  UnifiedEngineCatalogItem,
} from "./queries";

export type ResolvedBotModelMode =
  | {
      kind: "provider_managed";
      effectiveName: string;
      providerModelLabel: string | null;
    }
  | { kind: "chisabot_catalog" }
  | { kind: "loading" }
  | { kind: "error" };

/**
 * 统一解析 Bot 资料页与设置弹窗的模型管理模式：
 * - 当 `/api/agents/:id/core` 健康返回时优先使用核心详情；
 * - 当 `/core` 重验失败（`isError`）时绝不让旧 `coreQuery.data` 缓存压过已刷新的 `agent.coreEngine` 摘要：
 *   若摘要为 `provider_managed` 或时间戳已确认更新于旧详情，则优先消费摘要；无法确认新鲜度时进入可重新加载的未知态；
 * - 本地受管 Bot 在两者均未知时明确进入加载或错误态，严禁对已知外部核心回落渲染目录模型选择器。
 */
export function resolveBotModelMode(
  isLocalManagedBot: boolean,
  coreQuery: {
    data?: BotCoreEngineStateView;
    isPending: boolean;
    isError: boolean;
    dataUpdatedAt?: number;
  },
  summary: BotCoreSummaryView | undefined,
  summaryUpdatedAt?: number,
): ResolvedBotModelMode {
  if (!isLocalManagedBot) {
    return { kind: "chisabot_catalog" };
  }
  const detail = coreQuery.data;

  if (coreQuery.isError) {
    const summaryIsNewer =
      summaryUpdatedAt !== undefined &&
      (coreQuery.dataUpdatedAt === undefined ||
        summaryUpdatedAt > coreQuery.dataUpdatedAt);
    if (summary) {
      if (summary.modelMode === "provider_managed") {
        return {
          kind: "provider_managed",
          effectiveName: summary.effectiveName,
          providerModelLabel:
            detail && detail.effectiveTarget === summary.effectiveTarget
              ? (detail.providerModelLabel ?? null)
              : null,
        };
      }
      if (!detail || summaryIsNewer) {
        return { kind: "chisabot_catalog" };
      }
    }
    return { kind: "error" };
  }

  if (detail) {
    if (!detail.available) {
      return { kind: "chisabot_catalog" };
    }
    if (detail.modelMode === "provider_managed") {
      return {
        kind: "provider_managed",
        effectiveName: detail.effectiveName,
        providerModelLabel: detail.providerModelLabel ?? null,
      };
    }
    return { kind: "chisabot_catalog" };
  }
  if (summary) {
    if (summary.modelMode === "provider_managed") {
      return {
        kind: "provider_managed",
        effectiveName: summary.effectiveName,
        providerModelLabel: null,
      };
    }
    return { kind: "chisabot_catalog" };
  }
  if (coreQuery.isPending) {
    return { kind: "loading" };
  }
  return { kind: "error" };
}

export type CoreWorkspaceAuthorizationCapability = {
  needsWorkspace: boolean;
  environmentId: string | null;
  canAuthorize: boolean;
  readOnly: boolean;
};

/**
 * 统一判定当前操作人是否具备快捷授权默认工作区的环境写权限：
 * 优先消费后端下发的 `canConfigureWorkspace` 能力字段；旧服务端缺字段时，对 `server` 环境严格按管理员只读门禁兜底。
 */
export function resolveCoreWorkspaceAuthorization(
  data: BotCoreEngineStateView | undefined,
  activeOption: UnifiedEngineCatalogItem | undefined,
  currentUser: AuthenticatedUser | null | undefined,
): CoreWorkspaceAuthorizationCapability {
  if (
    !data?.available ||
    data.readiness.ready ||
    data.readiness.action !== "configure_workspace"
  ) {
    return {
      needsWorkspace: false,
      environmentId: null,
      canAuthorize: false,
      readOnly: false,
    };
  }
  const environmentId =
    data.workspaceEnvironmentId ?? activeOption?.environmentId ?? null;
  if (!environmentId) {
    return {
      needsWorkspace: true,
      environmentId: null,
      canAuthorize: false,
      readOnly: true,
    };
  }
  const serverCapability =
    typeof data.canConfigureWorkspace === "boolean"
      ? data.canConfigureWorkspace
      : typeof activeOption?.canConfigureWorkspace === "boolean"
        ? activeOption.canConfigureWorkspace
        : undefined;
  if (typeof serverCapability === "boolean") {
    return {
      needsWorkspace: true,
      environmentId,
      canAuthorize: serverCapability,
      readOnly: !serverCapability,
    };
  }
  if (environmentId === SERVER_ENVIRONMENT_ID) {
    const isAdmin = currentUser?.role === "admin";
    return {
      needsWorkspace: true,
      environmentId,
      canAuthorize: isAdmin,
      readOnly: !isAdmin,
    };
  }
  return {
    needsWorkspace: true,
    environmentId,
    canAuthorize: true,
    readOnly: false,
  };
}

export type CoreSettingsRecoveryAction =
  | "open_provider_settings"
  | "enable_instance"
  | "enable_as_core"
  | "install_antigravity"
  | "login_antigravity";

export type CoreRecoveryAction =
  | { kind: "none" }
  | {
      kind: "configure_workspace";
      environmentId: string | null;
      canAuthorize: boolean;
      readOnly: boolean;
    }
  | {
      kind: "probe_dsh";
      canProbe: boolean;
      readOnly: boolean;
    }
  | {
      kind: "open_settings";
      action: CoreSettingsRecoveryAction;
    };

/**
 * 统一解析核心未就绪时的内联恢复动作：
 * - `configure_workspace`：复用工作区写授权门禁，区分一键授权与只读提示；
 * - `probe_dsh`：优先消费后端 `canProbeDsh`，旧服务端缺字段时按管理员兜底；
 * - 其余设置类恢复动作（离线、未启用、未认证、缺 CLI 等）：引导内联重检或跳转提供方设置。
 */
export function resolveCoreRecoveryAction(
  data: BotCoreEngineStateView | undefined,
  activeOption: UnifiedEngineCatalogItem | undefined,
  currentUser: AuthenticatedUser | null | undefined,
): CoreRecoveryAction {
  if (!data?.available || data.readiness.ready || !data.readiness.action) {
    return { kind: "none" };
  }
  switch (data.readiness.action) {
    case "configure_workspace": {
      const workspaceAuth = resolveCoreWorkspaceAuthorization(
        data,
        activeOption,
        currentUser,
      );
      if (!workspaceAuth.needsWorkspace) {
        return { kind: "none" };
      }
      return {
        kind: "configure_workspace",
        environmentId: workspaceAuth.environmentId,
        canAuthorize: workspaceAuth.canAuthorize,
        readOnly: workspaceAuth.readOnly,
      };
    }
    case "probe_dsh": {
      const canProbe =
        typeof data.canProbeDsh === "boolean"
          ? data.canProbeDsh
          : currentUser?.role === "admin";
      return {
        kind: "probe_dsh",
        canProbe,
        readOnly: !canProbe,
      };
    }
    case "open_provider_settings":
    case "enable_instance":
    case "enable_as_core":
    case "install_antigravity":
    case "login_antigravity":
      return {
        kind: "open_settings",
        action: data.readiness.action,
      };
    default:
      return { kind: "none" };
  }
}

export function readinessShortLabel(readiness: CoreEngineReadiness): string {
  if (readiness.status === "ready") return "就绪";
  if (readiness.status === "standby") return "按需就绪";
  if (readiness.status === "auth_required") return "未认证";
  if (readiness.status === "offline") return "离线";
  if (readiness.code === "core_workspace_required") return "需工作区";
  if (readiness.status === "degraded") return "待配置";
  return "不可用";
}

export function hostLabelOf(
  item: UnifiedEngineCatalogItem,
  options?: { desktopLocal?: boolean },
): string {
  if (item.environmentName) return item.environmentName;
  if (item.driver === "dsh") {
    return options?.desktopLocal ? "本机运行时" : "服务端运行时";
  }
  if (item.driver === "classic" || item.driver === "builtin") return "始终可用";
  return "未绑定环境";
}

export function resolveDefaultOption(
  state: BotCoreEngineStateView,
): UnifiedEngineCatalogItem | undefined {
  return state.options.find((opt) => opt.isDefaultCore) ?? state.options[0];
}

export function resolveActiveOption(
  state: BotCoreEngineStateView,
): UnifiedEngineCatalogItem | undefined {
  return state.options.find((opt) => opt.target === state.effectiveTarget);
}

/** 面向顶层选择器/卡片/左栏的统一原生核心展示名（折叠 builtin 与 dsh 底层循环差异）。 */
export const UNIFIED_NATIVE_CORE_LABEL = "ChisaBot 内置";

export function partitionCoreEngines(
  engines: readonly UnifiedEngineCatalogItem[],
): {
  nativeEngines: UnifiedEngineCatalogItem[];
  externalEngines: UnifiedEngineCatalogItem[];
} {
  const nativeEngines: UnifiedEngineCatalogItem[] = [];
  const externalEngines: UnifiedEngineCatalogItem[] = [];
  for (const item of engines) {
    if (item.kind === "native") {
      nativeEngines.push(item);
    } else if (item.kind === "instance") {
      externalEngines.push(item);
    }
  }
  return { nativeEngines, externalEngines };
}

/**
 * 选取代表统一「ChisaBot 内置」入口的优先原生引擎：
 * 命中默认原生 → 就绪部署默认 → 就绪 builtin → 任一就绪原生 → 回退（部署默认 → builtin → 首项）。
 */
export function selectPrimaryNativeEngine(
  nativeEngines: readonly UnifiedEngineCatalogItem[],
  options?: {
    preferredTarget?: string | null;
    deploymentDefaultTarget?: string | null;
  },
): UnifiedEngineCatalogItem | undefined {
  if (nativeEngines.length === 0) return undefined;
  const preferred = options?.preferredTarget;
  const deploymentDefault = options?.deploymentDefaultTarget;
  return (
    (preferred
      ? nativeEngines.find((item) => item.target === preferred)
      : undefined) ??
    (deploymentDefault
      ? nativeEngines.find(
          (item) => item.target === deploymentDefault && item.readiness.ready,
        )
      : undefined) ??
    nativeEngines.find(
      (item) => item.target === "builtin" && item.readiness.ready,
    ) ??
    nativeEngines.find((item) => item.readiness.ready) ??
    (deploymentDefault
      ? nativeEngines.find((item) => item.target === deploymentDefault)
      : undefined) ??
    nativeEngines.find((item) => item.target === "builtin") ??
    nativeEngines[0]
  );
}

export type GlobalCoreCatalogView = {
  nativeEngines: UnifiedEngineCatalogItem[];
  externalEngines: UnifiedEngineCatalogItem[];
  hasMultipleNativeLoops: boolean;
  primaryNative: UnifiedEngineCatalogItem | undefined;
  dshEngine: UnifiedEngineCatalogItem | undefined;
  nativeBoundBotCount: number;
  isNativeDefault: boolean;
  visibleCards: UnifiedEngineCatalogItem[];
  activeEngine: UnifiedEngineCatalogItem | undefined;
  activeDisplayName: string;
};

/**
 * 统一解析全局核心目录的折叠展示视图，供 `GlobalCoreSummary` 与 `AgentProvidersPage` 共享，
 * 保证主卡片、左栏与原生详情面板对主原生引擎、绑定计数和折叠名称的判定完全同源。
 */
export function resolveGlobalCoreCatalogView(
  data: GlobalAgentCoreSettingsView | undefined,
): GlobalCoreCatalogView {
  if (!data) {
    return {
      nativeEngines: [],
      externalEngines: [],
      hasMultipleNativeLoops: false,
      primaryNative: undefined,
      dshEngine: undefined,
      nativeBoundBotCount: 0,
      isNativeDefault: false,
      visibleCards: [],
      activeEngine: undefined,
      activeDisplayName: "",
    };
  }
  const { nativeEngines, externalEngines } = partitionCoreEngines(data.engines);
  const hasMultipleNativeLoops = nativeEngines.length > 1;
  const primaryNative = selectPrimaryNativeEngine(nativeEngines, {
    preferredTarget: data.defaultCore,
    deploymentDefaultTarget: data.deploymentDefaultCore,
  });
  const dshEngine = nativeEngines.find((item) => item.driver === "dsh");
  const nativeBoundBotCount = nativeEngines.reduce(
    (sum, item) => sum + item.boundBotCount,
    0,
  );
  const isNativeDefault = nativeEngines.some(
    (item) => item.target === data.defaultCore,
  );
  const visibleCards =
    hasMultipleNativeLoops && primaryNative
      ? [primaryNative, ...externalEngines]
      : data.engines;
  const activeEngine =
    data.engines.find((item) => item.target === data.defaultCore) ??
    data.engines.find((item) => item.isDefaultCore) ??
    data.engines[0];
  const activeDisplayName = activeEngine
    ? hasMultipleNativeLoops && activeEngine.kind === "native"
      ? UNIFIED_NATIVE_CORE_LABEL
      : activeEngine.name
    : "";

  return {
    nativeEngines,
    externalEngines,
    hasMultipleNativeLoops,
    primaryNative,
    dshEngine,
    nativeBoundBotCount,
    isNativeDefault,
    visibleCards,
    activeEngine,
    activeDisplayName,
  };
}

export type BotCoreSelectorView = {
  defaultOption: UnifiedEngineCatalogItem | undefined;
  activeOption: UnifiedEngineCatalogItem | undefined;
  nativeOptions: UnifiedEngineCatalogItem[];
  externalOptions: UnifiedEngineCatalogItem[];
  primaryNative: UnifiedEngineCatalogItem | undefined;
  configuredNativeOption: UnifiedEngineCatalogItem | undefined;
  selectOptions: UnifiedEngineCatalogItem[];
  defaultIsNative: boolean;
  hasExternalOptions: boolean;
  hasMultipleNativeLoops: boolean;
  isEffectiveNative: boolean;
  hasNonDefaultNativeOverride: boolean;
  selectValue: string;
  triggerLabel: string;
  summaryLabel: string;
  canResetSummaryToDefault: boolean;
  labelMap: Record<string, string>;
};

/**
 * 构建 Bot 资料页/设置弹窗核心选择器的主下拉收敛视图：
 * - 保证主下拉绝对不同时出现 `builtin` 与 `dsh`，也不暴露「DSH 执行内核」为顶层平行选项；
 * - 全局默认为原生核心时，由「跟随全局默认（ChisaBot 内置）」代表原生入口，主下拉仅列外部实例；
 * - 全局默认为外部核心时，主下拉提供单一「ChisaBot 内置」入口（若 Bot 已固定原生循环则复用该 target，否则取优先就绪原生引擎）。
 */
export function resolveBotCoreSelectorView(
  state: BotCoreEngineStateView | undefined,
): BotCoreSelectorView {
  if (!state) {
    return {
      defaultOption: undefined,
      activeOption: undefined,
      nativeOptions: [],
      externalOptions: [],
      primaryNative: undefined,
      configuredNativeOption: undefined,
      selectOptions: [],
      defaultIsNative: true,
      hasExternalOptions: false,
      hasMultipleNativeLoops: false,
      isEffectiveNative: false,
      hasNonDefaultNativeOverride: false,
      selectValue: "default",
      triggerLabel: "跟随全局默认",
      summaryLabel: UNIFIED_NATIVE_CORE_LABEL,
      canResetSummaryToDefault: false,
      labelMap: {},
    };
  }

  const defaultOption = resolveDefaultOption(state);
  const activeOption = resolveActiveOption(state);
  const { nativeEngines: nativeOptions, externalEngines: externalOptions } =
    partitionCoreEngines(state.options);
  const defaultIsNative = !defaultOption || defaultOption.kind === "native";
  const primaryNative = selectPrimaryNativeEngine(nativeOptions, {
    preferredTarget:
      defaultOption?.kind === "native" ? defaultOption.target : undefined,
  });
  const configuredNativeOption =
    state.configuredTarget !== "default"
      ? nativeOptions.find((opt) => opt.target === state.configuredTarget)
      : undefined;

  const selectOptions: UnifiedEngineCatalogItem[] = [];
  const seenTargets = new Set<string>();
  const pushUnique = (item: UnifiedEngineCatalogItem | undefined) => {
    if (!item || seenTargets.has(item.target)) return;
    seenTargets.add(item.target);
    selectOptions.push(item);
  };

  if (!defaultIsNative) {
    pushUnique(configuredNativeOption ?? primaryNative);
  }
  for (const ext of externalOptions) {
    pushUnique(ext);
  }

  const hasMultipleNativeLoops = nativeOptions.length > 1;
  const defaultLabel = defaultOption
    ? `跟随全局默认（${defaultIsNative ? UNIFIED_NATIVE_CORE_LABEL : defaultOption.name}）`
    : "跟随全局默认";
  const labelMap: Record<string, string> = { default: defaultLabel };
  for (const opt of selectOptions) {
    const displayName =
      opt.kind === "native" ? UNIFIED_NATIVE_CORE_LABEL : opt.name;
    labelMap[opt.target] = `${displayName} · ${readinessShortLabel(opt.readiness)}`;
  }
  if (
    state.configuredTarget !== "default" &&
    !labelMap[state.configuredTarget]
  ) {
    labelMap[state.configuredTarget] = configuredNativeOption
      ? UNIFIED_NATIVE_CORE_LABEL
      : state.effectiveName;
  }

  const isEffectiveNative =
    activeOption?.kind === "native" ||
    state.effectiveTarget === "builtin" ||
    state.effectiveTarget === "dsh";
  const hasNonDefaultNativeOverride =
    state.configuredTarget !== "default" &&
    (configuredNativeOption
      ? configuredNativeOption.target !== primaryNative?.target
      : isEffectiveNative && state.configuredTarget !== primaryNative?.target);
  const selectValue =
    defaultIsNative && configuredNativeOption && hasMultipleNativeLoops
      ? "default"
      : state.configuredTarget;
  const triggerLabel =
    state.configuredTarget === "default"
      ? defaultLabel
      : configuredNativeOption
        ? UNIFIED_NATIVE_CORE_LABEL
        : state.effectiveName;
  const summaryLabel =
    !isEffectiveNative || hasNonDefaultNativeOverride
      ? state.effectiveName
      : UNIFIED_NATIVE_CORE_LABEL;
  const canResetSummaryToDefault =
    state.configuredTarget !== "default" &&
    (!isEffectiveNative ||
      hasNonDefaultNativeOverride ||
      !hasMultipleNativeLoops);

  return {
    defaultOption,
    activeOption,
    nativeOptions,
    externalOptions,
    primaryNative,
    configuredNativeOption,
    selectOptions,
    defaultIsNative,
    hasExternalOptions: externalOptions.length > 0,
    hasMultipleNativeLoops,
    isEffectiveNative,
    hasNonDefaultNativeOverride,
    selectValue,
    triggerLabel,
    summaryLabel,
    canResetSummaryToDefault,
    labelMap,
  };
}

import type { AuthenticatedUser } from "@/lib/auth/keys";
import { SERVER_ENVIRONMENT_ID } from "@/lib/local-agents/keys";
import type {
  BotCoreEngineStateView,
  BotCoreSummaryView,
  CoreEngineReadiness,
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

export function readinessShortLabel(readiness: CoreEngineReadiness): string {
  if (readiness.status === "ready") return "就绪";
  if (readiness.status === "standby") return "按需就绪";
  if (readiness.status === "auth_required") return "未认证";
  if (readiness.status === "offline") return "离线";
  if (readiness.code === "core_workspace_required") return "需工作区";
  if (readiness.status === "degraded") return "待配置";
  return "不可用";
}

export function hostLabelOf(item: UnifiedEngineCatalogItem): string {
  if (item.environmentName) return item.environmentName;
  if (item.driver === "dsh") return "本机运行时";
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

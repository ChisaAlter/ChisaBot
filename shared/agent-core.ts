/**
 * 智能体核心引擎（Bot Core）与跨核心切换共享契约。
 *
 * 严格保持零外部依赖（可同时被 `app`、`server`、`pc` 安全导入，满足跨面导入守卫）。
 * 所有读视图字段严格避免敏感字段命名，错误码统一脱敏（fail-closed，不做静默降级）。
 */

import type { AgentDriverKind } from "./agent-providers";
import type { AgentProfile } from "./local-agents";

/** 保留的虚拟原生目标标识；实例 CRUD 严禁占用 `builtin:` / `native:` 命名空间与保留 `dsh` / `builtin` / `classic` slug。 */
export const BUILTIN_DSH_TARGET_ID = "builtin:dsh" as const;
export const BUILTIN_CLASSIC_TARGET_ID = "builtin:classic" as const;
export const RESERVED_INSTANCE_SLUGS = ["dsh", "builtin", "classic"] as const;

export const NATIVE_CORE_KINDS = ["dsh", "builtin"] as const;
export type NativeCoreKind = (typeof NATIVE_CORE_KINDS)[number];

/** 统一核心目标引用字符串（与前后端 API 1:1 对齐）。 */
export type CoreEngineTarget =
  | "default"
  | "dsh"
  | "builtin"
  | `instance:${string}`;

/** 明确指向具体执行引擎的目标（不含 `"default"` 继承占位符）。 */
export type ConcreteCoreEngineTarget = Exclude<CoreEngineTarget, "default">;

/** 规范化目标唯一标识（用于防循环祖先集、执行固定绑定与会话续接水位键）。 */
export type CanonicalTargetId =
  | "native:dsh"
  | "native:builtin"
  | `instance:${string}`;

/** 统一引擎驱动标识（核心与子代理共用，前端 `DriverIcon` 与后端目录共用单一枚举源）。 */
export type UnifiedEngineDriver = "dsh" | "classic" | AgentDriverKind;

/** 脱敏且稳定的失败原因码（严禁泄露内网地址、宿主机路径或凭证）。 */
export const CORE_FAILURE_CODES = [
  "core_offline",
  "core_auth_required",
  "core_cli_missing",
  "core_workspace_required",
  "core_forbidden",
  "core_dsh_unavailable",
  "core_instance_missing",
  "core_config_corrupt",
  "core_session_lost",
  "core_cancelled",
] as const;
export type CoreFailureCode = (typeof CORE_FAILURE_CODES)[number];

export type CoreReadinessStatus =
  | "ready"
  | "standby"
  | "degraded"
  | "auth_required"
  | "offline"
  | "unavailable";

export type CoreReadinessAction =
  | "probe_dsh"
  | "install_antigravity"
  | "login_antigravity"
  | "configure_workspace"
  | "enable_instance"
  | "enable_as_core"
  | "open_provider_settings";

export type CoreEngineReadiness = {
  status: CoreReadinessStatus;
  ready: boolean;
  code?: CoreFailureCode;
  message: string;
  action?: CoreReadinessAction;
};

export type DshPassiveHealthView = {
  /** passive 状态绝不触发 `targetFor()` 拉起子进程；只有显式 probe 才返回 active 会话细节。 */
  status: "ready" | "standby" | "unavailable";
  nodeVersion: string | null;
  nodeSupported: boolean;
  runtimeEntryFound: boolean;
  running: boolean;
  version?: string;
  protocol?: number;
  sessions?: number;
  runningTurns?: number;
  checkedAt: string | null;
  error?: string;
};

export type DshSubagentConfig = {
  enabled: boolean;
  exposeAsTool: boolean;
  description: string;
  maxDepth: number;
};

export const DEFAULT_DSH_SUBAGENT_DESCRIPTION =
  "由 DSH 执行内核驱动的通用深度研究与工具编排子代理。";

export type CoreModelMode = "chisabot_catalog" | "provider_managed";

export type UnifiedEngineCatalogItem = {
  target: ConcreteCoreEngineTarget;
  canonicalId: CanonicalTargetId;
  kind: "native" | "instance";
  driver: UnifiedEngineDriver;
  name: string;
  description: string;
  instanceId?: string;
  slug?: string;
  environmentId?: string;
  environmentName?: string;
  environmentOnline?: boolean;
  version?: string | null;
  enabled: boolean;
  allowAsCore: boolean;
  allowAsSubagent: boolean;
  exposeAsTool: boolean;
  toolName: string | null;
  isDefaultCore: boolean;
  boundBotCount: number;
  modelMode: CoreModelMode;
  providerModelLabel?: string | null;
  /** 当前操作人是否具备该引擎所属运行环境的工作区写授权（供快捷工作区按钮只读门禁使用）。 */
  canConfigureWorkspace?: boolean;
  readiness: CoreEngineReadiness;
};

export type GlobalAgentCoreSettingsView = {
  defaultCore: ConcreteCoreEngineTarget;
  personalDefaultCore: ConcreteCoreEngineTarget | null;
  deploymentDefaultCore: NativeCoreKind;
  failurePolicy: "fail_closed";
  canManageDeployment: boolean;
  desktopLocal: boolean;
  dshHealth: DshPassiveHealthView;
  dshSubagent: DshSubagentConfig;
  engines: UnifiedEngineCatalogItem[];
};

export type CoreResolutionSource =
  | "user_bot_override"
  | "bot_default"
  | "user_default"
  | "deployment_default"
  | "boot_default";

export type BotCoreProfileOverride = Exclude<AgentProfile, "full">;

export type BotCoreEngineStateView = {
  agentId: string;
  available: boolean;
  canManageBot: boolean;
  canSetPersonalOverride: boolean;
  configuredTarget: CoreEngineTarget;
  resolvedSource: CoreResolutionSource;
  effectiveTarget: ConcreteCoreEngineTarget;
  effectiveName: string;
  effectiveDriver: UnifiedEngineDriver;
  modelMode: CoreModelMode;
  providerModelLabel: string | null;
  workspaceRoot: string | null;
  /** 当核心指向外部实例时，所属运行环境 ID（用于快捷工作区授权）。 */
  workspaceEnvironmentId?: string | null;
  /** 当前操作人是否具备为当前核心所属环境授权工作区的写权限（例如 server 环境仅管理员可写）。 */
  canConfigureWorkspace?: boolean;
  /** 当前操作人是否具备主动探测并拉起 DSH 运行时的权限（桌面本机模式或管理员）。 */
  canProbeDsh?: boolean;
  profileOverride: BotCoreProfileOverride | null;
  readiness: CoreEngineReadiness;
  options: UnifiedEngineCatalogItem[];
};

export type BotCoreSummaryView = {
  configuredTarget: CoreEngineTarget;
  effectiveTarget: ConcreteCoreEngineTarget;
  effectiveName: string;
  effectiveDriver: UnifiedEngineDriver;
  modelMode: CoreModelMode;
  readinessStatus: CoreReadinessStatus;
};

export type UpdateGlobalAgentCoreInput = {
  defaultCore?: CoreEngineTarget;
  scope?: "auto" | "personal" | "deployment";
  dshSubagent?: {
    enabled?: boolean;
    exposeAsTool?: boolean;
    description?: string;
    maxDepth?: number;
  };
};

export type UpdateBotCoreInput = {
  target: CoreEngineTarget;
  scope?: "auto" | "personal" | "bot";
  workspaceRoot?: string | null;
  profileOverride?: BotCoreProfileOverride | null;
};

/** 存在 `agents.override.coreEngine` 中的可移植原生覆盖（严禁存个人 `instance:<id>`）。 */
export type BotPortableCoreOverride = {
  mode: NativeCoreKind;
};

const INSTANCE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

export function isNativeCoreKind(value: unknown): value is NativeCoreKind {
  return value === "dsh" || value === "builtin";
}

export function isValidInstanceId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.startsWith("builtin:") &&
    INSTANCE_ID_RE.test(value)
  );
}

export function isCoreEngineTarget(value: unknown): value is CoreEngineTarget {
  if (value === "default" || value === "dsh" || value === "builtin") {
    return true;
  }
  if (typeof value !== "string" || !value.startsWith("instance:")) {
    return false;
  }
  return isValidInstanceId(value.slice("instance:".length));
}

export function isConcreteCoreEngineTarget(
  value: unknown,
): value is ConcreteCoreEngineTarget {
  return value !== "default" && isCoreEngineTarget(value);
}

export function isCoreFailureCode(value: unknown): value is CoreFailureCode {
  return (
    typeof value === "string" &&
    (CORE_FAILURE_CODES as readonly string[]).includes(value)
  );
}

export function parseInstanceIdFromTarget(
  target: CoreEngineTarget | CanonicalTargetId,
): string | null {
  if (!target.startsWith("instance:")) return null;
  const id = target.slice("instance:".length);
  return isValidInstanceId(id) ? id : null;
}

export function toCanonicalTargetId(
  target: ConcreteCoreEngineTarget,
): CanonicalTargetId {
  if (target === "dsh") return "native:dsh";
  if (target === "builtin") return "native:builtin";
  return target;
}

export function fromCanonicalTargetId(
  canonical: CanonicalTargetId,
): ConcreteCoreEngineTarget {
  if (canonical === "native:dsh") return "dsh";
  if (canonical === "native:builtin") return "builtin";
  return canonical;
}

export function canonicalTargetFromSubagentId(
  idOrSlug: string,
): CanonicalTargetId | null {
  const trimmed = idOrSlug.trim();
  if (!trimmed) return null;
  if (trimmed === BUILTIN_DSH_TARGET_ID || trimmed === "dsh") {
    return "native:dsh";
  }
  if (trimmed === BUILTIN_CLASSIC_TARGET_ID) {
    return "native:builtin";
  }
  if (trimmed.startsWith("instance:")) {
    const id = trimmed.slice("instance:".length);
    return isValidInstanceId(id) ? `instance:${id}` : null;
  }
  if (isValidInstanceId(trimmed)) {
    return `instance:${trimmed}`;
  }
  return null;
}

export function isReservedInstanceSlug(slug: string): boolean {
  const lower = slug.trim().toLowerCase();
  return (
    lower.startsWith("builtin:") ||
    lower.startsWith("native:") ||
    (RESERVED_INSTANCE_SLUGS as readonly string[]).includes(lower)
  );
}

export function isReservedInstanceId(id: string): boolean {
  const lower = id.trim().toLowerCase();
  return (
    lower.startsWith("builtin:") ||
    lower.startsWith("native:") ||
    lower === "dsh" ||
    lower === "builtin" ||
    lower === "classic"
  );
}

/** 从 `agents.override` 安全读取可移植原生核心覆盖；非法值或外部实例引用返回 null。 */
export function portableCoreOverrideFromValue(
  value: unknown,
): NativeCoreKind | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>).coreEngine;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const mode = (raw as Record<string, unknown>).mode;
  return isNativeCoreKind(mode) ? mode : null;
}

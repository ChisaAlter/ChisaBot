/**
 * 统一智能体目标目录（Single Source of Truth）：
 * 将原生引擎（`native:dsh`、`native:builtin`）与用户已配置实例（`chisabot_agent_instances`）
 * 聚合成单一目录，派生出：
 * - 设置页与 Bot 资料页的 Core 候选引擎列表（含实时 readiness 与脱敏 fail-closed 失败原因码）；
 * - 统一的子代理目录（含虚拟内置子代理 `builtin:dsh` 与防自循环标记 `isCurrentBotCore`）；
 * - 按角色/环境边界派生的 `canConfigureWorkspace` 写能力。
 */

import {
  BUILTIN_DSH_TARGET_ID,
  type CanonicalTargetId,
  type ConcreteCoreEngineTarget,
  type CoreEngineReadiness,
  type CoreFailureCode,
  type DshPassiveHealthView,
  type DshSubagentConfig,
  toCanonicalTargetId,
  type UnifiedEngineCatalogItem,
} from "../../../shared/agent-core";
import {
  type AgentDriverKind,
  type AgentInstanceView,
  type AgentProbeState,
  agentToolName,
  type BotSubagentCatalogItem,
  instanceAllowsCore,
  instanceAllowsSubagent,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import type { AgentProfile } from "../../../shared/local-agents";

export type TargetInstanceSummaryLike = Pick<
  AgentInstanceView,
  | "id"
  | "environmentId"
  | "environmentName"
  | "environmentOnline"
  | "driver"
  | "name"
  | "slug"
  | "enabled"
  | "allowAsCore"
  | "allowAsSubagent"
  | "config"
  | "probe"
>;

/**
 * 统一脱敏公开探活 DTO：供统一核心目录、子代理目录与 grants 接口共用，
 * 剥离 `resolvedPath` 与可能携带宿主机绝对 `commandPath`/内部诊断的原始 `message`。
 */
export function sanitizePublicAgentProbe(
  probe: AgentProbeState | null | undefined,
  driver?: AgentDriverKind,
): AgentProbeState | null {
  if (!probe) return null;
  let safeMessage: string;
  if (probe.status === "missing") {
    safeMessage = formatPublicCoreReadinessMessage("core_cli_missing", {
      driver,
    });
  } else if (
    probe.status === "unauthenticated" ||
    probe.authenticated === false
  ) {
    safeMessage = formatPublicCoreReadinessMessage("core_auth_required", {
      driver,
    });
  } else if (probe.status === "error") {
    safeMessage = formatPublicCoreReadinessMessage("core_offline", { driver });
  } else {
    safeMessage = probe.version ? `已就绪（v${probe.version}）` : "已就绪";
  }
  return {
    status: probe.status,
    version: probe.version ?? null,
    resolvedPath: null,
    authenticated: probe.authenticated,
    authLabel: probe.authLabel ?? null,
    message: safeMessage,
    ...(probe.runtimeSource !== undefined
      ? { runtimeSource: probe.runtimeSource }
      : {}),
    ...(probe.homePath !== undefined ? { homePath: null } : {}),
    ...(probe.models !== undefined ? { models: probe.models } : {}),
    checkedAt: probe.checkedAt,
  };
}

export type TargetEnvironmentSnapshot = {
  id: string;
  name: string;
  online: boolean;
  paused?: boolean;
  shellCapability?: "off" | "ask" | "allow";
  effectiveRoots: readonly string[];
  profile?: AgentProfile;
  platform?: string | null;
  /** 当前操作人是否可修改该环境的工作区授权（未提供时默认：server 环境仅 admin，个人设备允许）。 */
  canConfigureWorkspace?: boolean;
};

/** 从稳定错误码生成统一脱敏公开文案，绝不透传宿主机绝对路径、命令参数或内部探活原文。 */
export function formatPublicCoreReadinessMessage(
  code: CoreFailureCode,
  context: {
    driver?: AgentDriverKind;
    environmentName?: string;
    instanceName?: string;
  } = {},
): string {
  const envLabel = context.environmentName?.trim() || "目标运行环境";
  switch (code) {
    case "core_config_corrupt":
      return "该实例的环境变量密文无法解密或已损坏，请重新保存环境变量配置。";
    case "core_forbidden":
      return "当前实例未启用核心角色、已禁用或无权限使用目标运行环境。";
    case "core_offline":
      return `运行环境「${envLabel}」当前离线、已暂停或最近一次探活失败。`;
    case "core_cli_missing":
      return context.driver === "antigravity"
        ? "尚未检测到 Antigravity 运行时，请在设置中一键安装托管版或检查安装状态。"
        : "未检测到对应的命令行工具或可执行程序，请在智能体提供方设置中检查安装与配置。";
    case "core_auth_required":
      return context.driver === "antigravity"
        ? "Antigravity 尚未完成登录认证，请在智能体提供方设置中完成独立账号登录。"
        : "该智能体尚未完成登录认证，请在智能体提供方设置中完成认证后重试。";
    case "core_workspace_required":
      return `运行环境「${envLabel}」尚未授权可用工作区文件夹。`;
    case "core_dsh_unavailable":
      return "DSH 执行内核暂不可用（需要 Node >= 24.9.0 与有效的 DSH 运行时入口）。";
    case "core_instance_missing":
      return "绑定的智能体实例已被删除或当前账号无权访问，请重新选择核心引擎。";
    case "core_session_lost":
      return "当前会话状态已过期或被并发执行接管，请重新发起新一轮对话。";
    case "core_cancelled":
      return "该回合已被取消。";
  }
}

export function canActorConfigureEnvironmentWorkspace(
  actorRole: string | null | undefined,
  environmentId: string,
  environment?: Pick<TargetEnvironmentSnapshot, "canConfigureWorkspace"> | null,
): boolean {
  if (typeof environment?.canConfigureWorkspace === "boolean") {
    return environment.canConfigureWorkspace;
  }
  if (environmentId === SERVER_ENVIRONMENT_ID) {
    return actorRole === "admin";
  }
  return true;
}

export function evaluateDshReadiness(
  dshHealth: DshPassiveHealthView,
): CoreEngineReadiness {
  if (dshHealth.status === "ready") {
    return {
      status: "ready",
      ready: true,
      message: dshHealth.version
        ? `DSH 执行内核运行中（v${dshHealth.version}）`
        : "DSH 执行内核运行中",
    };
  }
  if (dshHealth.status === "standby") {
    return {
      status: "standby",
      ready: true,
      message: "DSH 就绪（首次执行时按需启动）",
    };
  }
  return {
    status: "unavailable",
    ready: false,
    code: "core_dsh_unavailable",
    message: formatPublicCoreReadinessMessage("core_dsh_unavailable"),
    action: "probe_dsh",
  };
}

export function evaluateInstanceCoreReadiness(input: {
  instance: TargetInstanceSummaryLike;
  environment?: TargetEnvironmentSnapshot | null;
  envDecryptable?: boolean;
  workspaceRootOverride?: string | null;
}): CoreEngineReadiness {
  const { instance, environment } = input;
  const envName = environment?.name ?? instance.environmentName;
  if (input.envDecryptable === false) {
    return {
      status: "unavailable",
      ready: false,
      code: "core_config_corrupt",
      message: formatPublicCoreReadinessMessage("core_config_corrupt"),
      action: "open_provider_settings",
    };
  }
  if (!instance.enabled) {
    return {
      status: "unavailable",
      ready: false,
      code: "core_forbidden",
      message: "该智能体实例当前已禁用，请先在设置中启用。",
      action: "enable_instance",
    };
  }
  if (!instanceAllowsCore(instance)) {
    return {
      status: "unavailable",
      ready: false,
      code: "core_forbidden",
      message: "该实例尚未开启「作为 Bot 核心引擎」开关。",
      action: "enable_as_core",
    };
  }
  const envOnline = environment
    ? environment.online
    : instance.environmentOnline;
  if (!envOnline) {
    return {
      status: "offline",
      ready: false,
      code: "core_offline",
      message: `运行环境「${envName}」当前离线或不可用。`,
      action: "open_provider_settings",
    };
  }
  if (environment?.paused) {
    return {
      status: "offline",
      ready: false,
      code: "core_offline",
      message: `运行环境「${envName}」已处于紧急停止状态。`,
      action: "open_provider_settings",
    };
  }
  if (environment?.shellCapability === "off") {
    return {
      status: "unavailable",
      ready: false,
      code: "core_forbidden",
      message: `运行环境「${envName}」已关闭「命令行」权限，无法启动智能体。`,
      action: "open_provider_settings",
    };
  }

  const probe = instance.probe;
  if (probe?.status === "missing") {
    return {
      status: "unavailable",
      ready: false,
      code: "core_cli_missing",
      // 严禁透传 probe.message（自定义命令或 PATH 检测原文可能包含宿主机绝对 commandPath）。
      message: formatPublicCoreReadinessMessage("core_cli_missing", {
        driver: instance.driver,
        environmentName: envName,
      }),
      action:
        instance.driver === "antigravity"
          ? "install_antigravity"
          : "open_provider_settings",
    };
  }
  if (probe?.status === "error") {
    return {
      status: "unavailable",
      ready: false,
      code: "core_offline",
      message: formatPublicCoreReadinessMessage("core_offline", {
        driver: instance.driver,
        environmentName: envName,
      }),
      action: "open_provider_settings",
    };
  }
  // Antigravity 等驱动在 CLI 存在但尚未登录时可返回 status="available", authenticated=false，
  // 必须按驱动认证证据判为 auth_required（ready: false），严禁误放行！
  if (probe?.status === "unauthenticated" || probe?.authenticated === false) {
    return {
      status: "auth_required",
      ready: false,
      code: "core_auth_required",
      message: formatPublicCoreReadinessMessage("core_auth_required", {
        driver: instance.driver,
        environmentName: envName,
      }),
      action:
        instance.driver === "antigravity"
          ? "login_antigravity"
          : "open_provider_settings",
    };
  }
  if (
    environment &&
    environment.profile !== "full" &&
    environment.effectiveRoots.length === 0 &&
    !input.workspaceRootOverride?.trim()
  ) {
    return {
      status: "degraded",
      ready: false,
      code: "core_workspace_required",
      message: formatPublicCoreReadinessMessage("core_workspace_required", {
        environmentName: envName,
      }),
      action: "configure_workspace",
    };
  }
  return {
    status: "ready",
    ready: true,
    message: probe?.authLabel?.trim() || "已就绪",
  };
}

export function buildUnifiedEngineCatalog(input: {
  defaultCore: ConcreteCoreEngineTarget;
  dshHealth: DshPassiveHealthView;
  dshSubagent: DshSubagentConfig;
  instances: readonly AgentInstanceView[];
  environments: ReadonlyMap<string, TargetEnvironmentSnapshot>;
  boundBotCounts: ReadonlyMap<ConcreteCoreEngineTarget, number>;
  corruptInstanceIds?: ReadonlySet<string>;
  actorRole?: string | null;
}): UnifiedEngineCatalogItem[] {
  const items: UnifiedEngineCatalogItem[] = [
    {
      target: "dsh",
      canonicalId: "native:dsh",
      kind: "native",
      driver: "dsh",
      name: "DSH 执行内核",
      description:
        "ChisaBot 持久化会话内核，支持原生上下文压缩、恢复与独立子会话委派。",
      version: input.dshHealth.version ?? null,
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: input.dshSubagent.enabled,
      exposeAsTool: input.dshSubagent.exposeAsTool,
      toolName: "agent_dsh",
      isDefaultCore: input.defaultCore === "dsh",
      boundBotCount: input.boundBotCounts.get("dsh") ?? 0,
      modelMode: "chisabot_catalog",
      providerModelLabel: null,
      canConfigureWorkspace: false,
      readiness: evaluateDshReadiness(input.dshHealth),
    },
    {
      target: "builtin",
      canonicalId: "native:builtin",
      kind: "native",
      driver: "classic",
      name: "ChisaBot 内置",
      description:
        "轻量无常驻进程的经典对话执行循环，直接复用服务器模型目录与受控工具。",
      version: null,
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: false,
      exposeAsTool: false,
      toolName: null,
      isDefaultCore: input.defaultCore === "builtin",
      boundBotCount: input.boundBotCounts.get("builtin") ?? 0,
      modelMode: "chisabot_catalog",
      providerModelLabel: null,
      canConfigureWorkspace: false,
      readiness: {
        status: "ready",
        ready: true,
        message: "ChisaBot 内置循环始终就绪",
      },
    },
  ];

  for (const inst of input.instances) {
    const target: ConcreteCoreEngineTarget = `instance:${inst.id}`;
    const env = input.environments.get(inst.environmentId) ?? null;
    const corrupt = input.corruptInstanceIds?.has(inst.id) === true;
    const providerModelLabel =
      inst.config?.model?.trim() ||
      (Array.isArray(inst.probe?.models) && inst.probe.models.length > 0
        ? (inst.probe.models[0] ?? null)
        : null);
    // 统一经过 agentToolName(inst.slug) 防御历史遗留保留 slug（builtin/dsh/classic）。
    const safeToolName = agentToolName(inst.slug);
    items.push({
      target,
      canonicalId: toCanonicalTargetId(target),
      kind: "instance",
      driver: inst.driver,
      name: inst.name,
      description: inst.description,
      instanceId: inst.id,
      slug: inst.slug,
      environmentId: inst.environmentId,
      environmentName: env?.name ?? inst.environmentName,
      environmentOnline: env ? env.online : inst.environmentOnline,
      version: inst.probe?.version ?? null,
      enabled: inst.enabled,
      allowAsCore: instanceAllowsCore(inst),
      allowAsSubagent: instanceAllowsSubagent(inst),
      exposeAsTool: inst.exposeAsTool,
      toolName: safeToolName,
      isDefaultCore: input.defaultCore === target,
      boundBotCount: input.boundBotCounts.get(target) ?? 0,
      modelMode: "provider_managed",
      providerModelLabel,
      canConfigureWorkspace: canActorConfigureEnvironmentWorkspace(
        input.actorRole,
        inst.environmentId,
        env,
      ),
      readiness: evaluateInstanceCoreReadiness({
        instance: inst,
        environment: env,
        envDecryptable: !corrupt,
      }),
    });
  }

  return items;
}

/**
 * 派生统一的子代理目录（供 `GET/PUT /api/local-agents/bots/:botId/grants`、`subagent_list` 等复用）：
 * - 首项为虚拟原生子代理 `builtin:dsh`（`agent_dsh`），严禁出现伪 `agent_builtin`；
 * - 其余项为允许作为子代理（`allowAsSubagent !== false`）的用户实例，工具名统一走保留词保护；
 * - 自动标注 `isCurrentBotCore`，方便前端展示「当前核心 · 自动防自循环」徽章。
 */
export function buildSubagentTargetsCatalog(input: {
  dshHealth: DshPassiveHealthView;
  dshSubagent: DshSubagentConfig;
  instances: readonly AgentInstanceView[];
  effectiveBotCanonicalTarget: CanonicalTargetId | null;
  includeDisabledDsh?: boolean;
}): BotSubagentCatalogItem[] {
  const targets: BotSubagentCatalogItem[] = [];
  const dshReadiness = evaluateDshReadiness(input.dshHealth);

  if (input.dshSubagent.enabled || input.includeDisabledDsh) {
    targets.push({
      id: BUILTIN_DSH_TARGET_ID,
      slug: "dsh",
      kind: "native",
      driver: "dsh",
      name: "DSH 执行内核",
      description: input.dshSubagent.description,
      environmentId: "builtin",
      environmentName: "ChisaBot 内核",
      environmentOnline: dshReadiness.ready,
      enabled: input.dshSubagent.enabled,
      exposeAsTool: input.dshSubagent.exposeAsTool,
      toolName: "agent_dsh",
      version: input.dshHealth.version ?? null,
      isCurrentBotCore: input.effectiveBotCanonicalTarget === "native:dsh",
    });
  }

  for (const inst of input.instances) {
    if (!instanceAllowsSubagent(inst)) continue;
    targets.push({
      id: inst.id,
      slug: inst.slug,
      kind: "instance",
      driver: inst.driver,
      name: inst.name,
      description: inst.description,
      environmentId: inst.environmentId,
      environmentName: inst.environmentName,
      environmentOnline: inst.environmentOnline,
      enabled: inst.enabled,
      exposeAsTool: inst.exposeAsTool,
      toolName: agentToolName(inst.slug),
      version: inst.probe?.version ?? null,
      isCurrentBotCore:
        input.effectiveBotCanonicalTarget === `instance:${inst.id}`,
      probe: sanitizePublicAgentProbe(inst.probe, inst.driver),
    });
  }

  return targets;
}

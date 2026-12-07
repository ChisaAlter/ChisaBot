import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import type {
  BotCoreEngineStateView,
  BotCoreProfileOverride,
  BotCoreSummaryView,
  CanonicalTargetId,
  ConcreteCoreEngineTarget,
  CoreEngineReadiness,
  CoreEngineTarget,
  CoreFailureCode,
  CoreModelMode,
  CoreReadinessAction,
  CoreReadinessStatus,
  CoreResolutionSource,
  DshPassiveHealthView,
  DshSubagentConfig,
  GlobalAgentCoreSettingsView,
  NativeCoreKind,
  UnifiedEngineCatalogItem,
  UnifiedEngineDriver,
  UpdateBotCoreInput,
  UpdateGlobalAgentCoreInput,
} from "../../../../shared/agent-core";
import {
  BUILTIN_CLASSIC_TARGET_ID,
  BUILTIN_DSH_TARGET_ID,
  CORE_FAILURE_CODES,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  NATIVE_CORE_KINDS,
} from "../../../../shared/agent-core";

export type {
  BotCoreEngineStateView,
  BotCoreProfileOverride,
  BotCoreSummaryView,
  CanonicalTargetId,
  ConcreteCoreEngineTarget,
  CoreEngineReadiness,
  CoreEngineTarget,
  CoreFailureCode,
  CoreModelMode,
  CoreReadinessAction,
  CoreReadinessStatus,
  CoreResolutionSource,
  DshPassiveHealthView,
  DshSubagentConfig,
  GlobalAgentCoreSettingsView,
  NativeCoreKind,
  UnifiedEngineCatalogItem,
  UnifiedEngineDriver,
  UpdateBotCoreInput,
  UpdateGlobalAgentCoreInput,
};
export {
  BUILTIN_CLASSIC_TARGET_ID,
  BUILTIN_DSH_TARGET_ID,
  CORE_FAILURE_CODES,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  NATIVE_CORE_KINDS,
};

const CORE_FALLBACK = "智能体核心引擎配置暂时不可用，请重试。";

export const agentCoreKeys = {
  all: ["agent-core"] as const,
  global: () => ["agent-core", "global"] as const,
  botAll: () => ["agent-core", "bot"] as const,
  bot: (agentId: string) => ["agent-core", "bot", agentId] as const,
  globalMutation: () => ["agent-core", "mutation", "global"] as const,
  botMutation: (agentId: string) =>
    ["agent-core", "mutation", "bot", agentId] as const,
  workspaceMutation: (envId: string) =>
    ["agent-core", "mutation", "workspace", envId] as const,
};

export function globalAgentCoreQueryOptions() {
  return queryOptions({
    queryKey: agentCoreKeys.global(),
    queryFn: async ({ signal }): Promise<GlobalAgentCoreSettingsView> => {
      const response = await client("/api/settings/agent-core", {
        signal,
        fallback: CORE_FALLBACK,
      });
      const body = (await response
        .json()
        .catch(() => null)) as GlobalAgentCoreSettingsView | null;
      if (!body || typeof body !== "object" || !Array.isArray(body.engines)) {
        throw new Error(CORE_FALLBACK);
      }
      return body;
    },
    staleTime: 4000,
  });
}

export function botCoreQueryOptions(agentId: string) {
  return queryOptions({
    queryKey: agentCoreKeys.bot(agentId),
    enabled: Boolean(agentId),
    queryFn: async ({ signal }): Promise<BotCoreEngineStateView> => {
      const response = await client(
        `/api/agents/${encodeURIComponent(agentId)}/core`,
        {
          signal,
          fallback: "无法加载该机器人的核心引擎配置",
        },
      );
      const body = (await response
        .json()
        .catch(() => null)) as BotCoreEngineStateView | null;
      if (!body || typeof body !== "object" || !("effectiveTarget" in body)) {
        throw new Error("无法加载该机器人的核心引擎配置");
      }
      return body;
    },
    staleTime: 4000,
  });
}

export const AGENT_CORE_SYNC_CHANNEL = "chisabot-agent-core-sync";

const TAB_SYNC_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}`;

export type AgentCoreSyncScope =
  | "global"
  | "bot"
  | "workspace"
  | "provider"
  | "grants";

export type AgentCoreSyncMessage = {
  type?: string;
  scope?: AgentCoreSyncScope;
  agentId?: string;
  environmentId?: string;
  senderTabId?: string;
};

export type AgentCoreSyncErrorHandler = (
  error: Error,
  phase: "broadcast" | "subscribe" | "message" | "close",
) => void;

let lastSyncError: {
  error: Error;
  phase: "broadcast" | "subscribe" | "message" | "close";
} | null = null;

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function recordSyncError(
  cause: unknown,
  phase: "broadcast" | "subscribe" | "message" | "close",
  onError?: AgentCoreSyncErrorHandler,
): void {
  const err = toError(cause);
  lastSyncError = { error: err, phase };
  onError?.(err, phase);
  console.warn(`[agent-core-sync] ${phase} failed:`, err);
}

/** 返回最近一次跨标签页同步通道异常（供诊断与测试核验）。 */
export function getLastAgentCoreSyncError(): {
  error: Error;
  phase: "broadcast" | "subscribe" | "message" | "close";
} | null {
  return lastSyncError;
}

export function resetAgentCoreSyncDiagnostics(): void {
  lastSyncError = null;
}

/** 跨标签页广播核心引擎、提供方、工作区与子代理授权变更，避免同账号多窗口状态漂移。 */
export function broadcastAgentCoreChange(
  scope: AgentCoreSyncScope,
  agentId?: string,
  options?: { environmentId?: string; onError?: AgentCoreSyncErrorHandler },
): boolean {
  if (typeof BroadcastChannel === "undefined") return false;
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(AGENT_CORE_SYNC_CHANNEL);
    channel.postMessage({
      type: "agent-core-changed",
      scope,
      ...(agentId ? { agentId } : {}),
      ...(options?.environmentId
        ? { environmentId: options.environmentId }
        : {}),
      senderTabId: TAB_SYNC_ID,
    } satisfies AgentCoreSyncMessage);
    return true;
  } catch (error) {
    recordSyncError(error, "broadcast", options?.onError);
    return false;
  } finally {
    if (channel) {
      try {
        channel.close();
      } catch (closeError) {
        recordSyncError(closeError, "close", options?.onError);
      }
    }
  }
}

type SyncChannelEntry = {
  refCount: number;
  channel: BroadcastChannel;
};

const activeSyncChannels = new WeakMap<QueryClient, SyncChannelEntry>();

function applyIncomingAgentCoreSync(
  queryClient: QueryClient,
  data: AgentCoreSyncMessage,
): void {
  if (data.scope === "grants") {
    if (data.agentId) {
      void queryClient.invalidateQueries({
        queryKey: ["local-agents", "bot-grant", data.agentId],
      });
      void queryClient.invalidateQueries({
        queryKey: agentCoreKeys.bot(data.agentId),
      });
    } else {
      void queryClient.invalidateQueries({
        queryKey: ["local-agents", "bot-grant"],
      });
      void queryClient.invalidateQueries({ queryKey: agentCoreKeys.botAll() });
    }
    return;
  }

  if (data.scope === "bot" && data.agentId) {
    void queryClient.invalidateQueries({
      queryKey: agentCoreKeys.bot(data.agentId),
    });
    void queryClient.invalidateQueries({ queryKey: agentCoreKeys.global() });
    void queryClient.invalidateQueries({ queryKey: ["agents"] });
    void queryClient.invalidateQueries({
      queryKey: ["local-agents", "bot-grant", data.agentId],
    });
    return;
  }

  void queryClient.invalidateQueries({ queryKey: agentCoreKeys.all });
  void queryClient.invalidateQueries({ queryKey: ["agents"] });
  void queryClient.invalidateQueries({ queryKey: ["local-agents"] });
}

/**
 * 为指定 `QueryClient` 安装可共享复用的跨标签页同步监听（按引用计数管理单通道生命周期）。
 * 同步通道初始化或消息解码异常会记录诊断信息并输出 `console.warn`，不再静默吞掉。
 */
export function installAgentCoreSync(
  queryClient: QueryClient,
  options?: { onError?: AgentCoreSyncErrorHandler },
): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};

  const existing = activeSyncChannels.get(queryClient);
  if (existing) {
    existing.refCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      existing.refCount -= 1;
      if (existing.refCount <= 0) {
        activeSyncChannels.delete(queryClient);
        try {
          existing.channel.close();
        } catch (closeError) {
          recordSyncError(closeError, "close", options?.onError);
        }
      }
    };
  }

  try {
    const channel = new BroadcastChannel(AGENT_CORE_SYNC_CHANNEL);
    channel.onmessage = (event: MessageEvent<AgentCoreSyncMessage>) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.senderTabId && data.senderTabId === TAB_SYNC_ID) return;
      applyIncomingAgentCoreSync(queryClient, data);
    };
    channel.onmessageerror = (event) => {
      recordSyncError(
        new Error(`BroadcastChannel messageerror: ${String(event.type)}`),
        "message",
        options?.onError,
      );
    };
    const entry: SyncChannelEntry = { refCount: 1, channel };
    activeSyncChannels.set(queryClient, entry);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.refCount -= 1;
      if (entry.refCount <= 0) {
        activeSyncChannels.delete(queryClient);
        try {
          entry.channel.close();
        } catch (closeError) {
          recordSyncError(closeError, "close", options?.onError);
        }
      }
    };
  } catch (error) {
    recordSyncError(error, "subscribe", options?.onError);
    return () => {};
  }
}

/** 将 CoreReadinessStatus 映射为 v9.3 StatusPill 语义色调。 */
export function coreReadinessTone(
  status: CoreReadinessStatus,
): "ok" | "warn" | "danger" | "neutral" {
  if (status === "ready" || status === "standby") return "ok";
  if (status === "degraded" || status === "auth_required") return "warn";
  if (status === "offline" || status === "unavailable") return "danger";
  return "neutral";
}

/** 将引擎名称压缩为适合聊天输入框 30px 胶囊的短名称。 */
export function shortCoreEngineName(
  name: string,
  driver: UnifiedEngineDriver,
): string {
  const trimmed = name.trim();
  if (driver === "dsh") return "DSH";
  if (driver === "classic" || driver === "builtin") return "内置";
  if (trimmed.length <= 12) return trimmed;
  if (driver === "claude") return "Claude";
  if (driver === "codex") return "Codex";
  if (driver === "antigravity") return "Antigravity";
  return trimmed.slice(0, 12);
}

export function coreResolutionSourceLabel(
  source: CoreResolutionSource,
): string {
  switch (source) {
    case "user_bot_override":
      return "个人按机器人设置";
    case "bot_default":
      return "机器人默认设置";
    case "user_default":
      return "跟随个人默认核心";
    case "deployment_default":
      return "跟随部署默认核心";
    case "boot_default":
      return "跟随系统启动默认";
  }
}

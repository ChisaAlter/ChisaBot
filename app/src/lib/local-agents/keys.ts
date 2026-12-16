import {
  type AcpRegistryEntry,
  AGENT_DRIVER_SPECS,
  AGENT_PROVIDER_PRESETS,
  type AgentDriverConfig,
  type AgentDriverKind,
  type AgentEnvironmentSummary,
  type AgentEnvVarInput,
  type AgentInstanceView,
  type AgentProbeState,
  type AgentProviderPreset,
  type AntigravityInstallJobStatus,
  type AntigravityInstallJobView,
  type AntigravityInstallStage,
  type AntigravityLoginSessionStatus,
  type AntigravityLoginSessionView,
  type AntigravityLoginStage,
  type AntigravityRuntimeSource,
  type AntigravityRuntimeStatus,
  type BotAgentGrant,
  type BotAgentGrantMode,
  type BotSubagentCatalogItem,
  instanceAllowsCore,
  instanceAllowsSubagent,
  SERVER_ENVIRONMENT_ID,
} from "../../../../shared/agent-providers";
import { LOCAL_AGENT_RESULT_MARKER } from "../../../../shared/local-agents";

export type {
  AcpRegistryEntry,
  AgentDriverConfig,
  AgentDriverKind,
  AgentEnvironmentSummary,
  AgentEnvVarInput,
  AgentInstanceView,
  AgentProbeState,
  AgentProviderPreset,
  AntigravityInstallJobStatus,
  AntigravityInstallJobView,
  AntigravityInstallStage,
  AntigravityLoginSessionStatus,
  AntigravityLoginSessionView,
  AntigravityLoginStage,
  AntigravityRuntimeSource,
  AntigravityRuntimeStatus,
  BotAgentGrant,
  BotAgentGrantMode,
  BotSubagentCatalogItem,
};

export {
  AGENT_DRIVER_SPECS,
  AGENT_PROVIDER_PRESETS,
  instanceAllowsCore,
  instanceAllowsSubagent,
  LOCAL_AGENT_RESULT_MARKER,
  SERVER_ENVIRONMENT_ID,
};

export const LOCAL_AGENT_FALLBACK = "本地 agent 暂时不可用，请重试。";
export const AGENT_PROVIDER_FALLBACK = "智能体提供方服务暂时不可用，请重试。";

export const localAgentKeys = {
  all: ["local-agents"] as const,
  thread: (threadId: string) => ["local-agents", "thread", threadId] as const,
  /** 所有设备的本地 agent 设置（按前缀整组失效用）。 */
  devices: () => ["local-agents", "device"] as const,
  device: (deviceId: string) => ["local-agents", "device", deviceId] as const,
  task: (taskId: string) => ["local-agents", "task", taskId] as const,
  presets: () => ["local-agents", "presets"] as const,
  acpRegistry: (query: string) =>
    ["local-agents", "acp-registry", query] as const,
  environments: () => ["local-agents", "environments"] as const,
  environmentSettingsAll: () =>
    ["local-agents", "environment-settings"] as const,
  environmentSettings: (envId: string) =>
    ["local-agents", "environment-settings", envId] as const,
  instancesAll: () => ["local-agents", "instances"] as const,
  instances: (envId?: string) =>
    ["local-agents", "instances", envId ?? "all"] as const,
  antigravityRuntimeAll: () => ["local-agents", "antigravity-runtime"] as const,
  antigravityRuntime: (envId: string) =>
    ["local-agents", "antigravity-runtime", envId] as const,
  antigravityLoginAll: () => ["local-agents", "antigravity-login"] as const,
  antigravityLogin: (instanceId: string) =>
    ["local-agents", "antigravity-login", instanceId] as const,
  botGrantsAll: () => ["local-agents", "bot-grant"] as const,
  botGrant: (botId: string) => ["local-agents", "bot-grant", botId] as const,
};

import { queryOptions, useQuery } from "@tanstack/react-query";
import { client } from "@/lib/client";
import type {
  AcpRegistryEntry,
  AgentDriverConfig,
  AgentDriverKind,
  AgentEnvironmentSummary,
  AgentEnvVarInput,
  AgentInstanceView,
  BotAgentGrant,
  BotSubagentCatalogItem,
} from "../../../../shared/agent-providers";
import type {
  DeviceAgentSettings,
  LocalAgentTaskView,
} from "../../../../shared/local-agents";
import {
  AGENT_PROVIDER_FALLBACK,
  LOCAL_AGENT_FALLBACK,
  localAgentKeys,
} from "./keys";

export type DeviceAgentState = {
  settings: DeviceAgentSettings;
  effectiveRoots: string[];
  online: boolean;
  tasks: LocalAgentTaskView[];
};

export function deviceAgentQueryOptions(deviceId: string) {
  return queryOptions({
    queryKey: localAgentKeys.device(deviceId),
    queryFn: async (): Promise<DeviceAgentState> =>
      (
        await client(
          `/api/local-agents/devices/${encodeURIComponent(deviceId)}`,
          { fallback: LOCAL_AGENT_FALLBACK },
        )
      ).json(),
    staleTime: 3000,
  });
}

/** PUT /api/local-agents/devices/:id 与 /environments/:id/settings 接受的字段。 */
export type DeviceAgentPatch = Partial<
  Omit<DeviceAgentSettings, "deviceId" | "detected" | "saved" | "updatedAt">
>;

export async function saveDeviceAgent(
  deviceId: string,
  patch: DeviceAgentPatch,
) {
  return client<DeviceAgentSettings>(
    `/api/local-agents/devices/${encodeURIComponent(deviceId)}`,
    "settings",
    { method: "PUT", body: patch, fallback: LOCAL_AGENT_FALLBACK },
  );
}

export async function redetectDeviceAgents(
  deviceId: string,
): Promise<{ sent: boolean }> {
  return (
    await client(
      `/api/local-agents/devices/${encodeURIComponent(deviceId)}/detect`,
      {
        method: "POST",
        fallback: LOCAL_AGENT_FALLBACK,
      },
    )
  ).json();
}

export type EnvironmentSettingsState = {
  settings: DeviceAgentSettings;
  effectiveRoots: string[];
  envRoots: string[];
  online: boolean;
  tasks: LocalAgentTaskView[];
};

export function agentEnvironmentsQueryOptions() {
  return queryOptions({
    queryKey: localAgentKeys.environments(),
    queryFn: ({ signal }): Promise<AgentEnvironmentSummary[]> =>
      client("/api/local-agents/environments", "environments", {
        signal,
        fallback: AGENT_PROVIDER_FALLBACK,
      }),
    staleTime: 5000,
  });
}

export function useAgentEnvironments() {
  return useQuery(agentEnvironmentsQueryOptions());
}

export function environmentSettingsQueryOptions(envId: string) {
  return queryOptions({
    queryKey: localAgentKeys.environmentSettings(envId),
    queryFn: async ({ signal }): Promise<EnvironmentSettingsState> =>
      (
        await client(
          `/api/local-agents/environments/${encodeURIComponent(envId)}/settings`,
          { signal, fallback: AGENT_PROVIDER_FALLBACK },
        )
      ).json(),
    staleTime: 3000,
  });
}

export function useEnvironmentSettings(envId: string | null | undefined) {
  return useQuery({
    ...environmentSettingsQueryOptions(envId ?? ""),
    enabled: Boolean(envId),
  });
}

export async function saveEnvironmentSettings(
  envId: string,
  patch: DeviceAgentPatch,
): Promise<DeviceAgentSettings> {
  return client<DeviceAgentSettings>(
    `/api/local-agents/environments/${encodeURIComponent(envId)}/settings`,
    "settings",
    { method: "PUT", body: patch, fallback: AGENT_PROVIDER_FALLBACK },
  );
}

export async function probeAllEnvironmentInstances(
  envId: string,
): Promise<AgentInstanceView[]> {
  return client<AgentInstanceView[]>(
    `/api/local-agents/environments/${encodeURIComponent(envId)}/probe-all`,
    "instances",
    { method: "POST", fallback: AGENT_PROVIDER_FALLBACK, timeoutMs: 60_000 },
  );
}

export type DefaultWorkspaceAuthorizationResult = {
  ok: boolean;
  workspaceRoot: string;
  settings: DeviceAgentSettings;
};

/** 一键创建并显式授权 `<localDataDir>/workspaces/default` 受控工作区（desktop-local 零静默扩权引导）。 */
export async function authorizeDefaultEnvironmentWorkspace(
  envId: string,
): Promise<DefaultWorkspaceAuthorizationResult> {
  return (
    await client(
      `/api/local-agents/environments/${encodeURIComponent(envId)}/default-workspace`,
      {
        method: "POST",
        body: {},
        fallback: "无法授权默认沙箱工作区，请重试或手动添加目录。",
      },
    )
  ).json();
}

export function agentInstancesQueryOptions(environmentId?: string) {
  const qs = environmentId
    ? `?environmentId=${encodeURIComponent(environmentId)}`
    : "";
  return queryOptions({
    queryKey: localAgentKeys.instances(environmentId),
    queryFn: ({ signal }): Promise<AgentInstanceView[]> =>
      client(`/api/local-agents/instances${qs}`, "instances", {
        signal,
        fallback: AGENT_PROVIDER_FALLBACK,
      }),
    staleTime: 4000,
  });
}

export function useAgentInstances(environmentId?: string) {
  return useQuery(agentInstancesQueryOptions(environmentId));
}

export type CreateAgentInstanceInput = {
  environmentId: string;
  driver: AgentDriverKind;
  name: string;
  slug?: string;
  description?: string;
  enabled?: boolean;
  allowAsCore?: boolean;
  allowAsSubagent?: boolean;
  exposeAsTool?: boolean;
  config?: AgentDriverConfig;
  envVars?: AgentEnvVarInput[];
};

export type UpdateAgentInstancePatch = {
  environmentId?: string;
  name?: string;
  slug?: string;
  description?: string;
  enabled?: boolean;
  allowAsCore?: boolean;
  allowAsSubagent?: boolean;
  exposeAsTool?: boolean;
  sortOrder?: number;
  config?: AgentDriverConfig;
  envVars?: AgentEnvVarInput[];
};

export async function createAgentInstance(
  input: CreateAgentInstanceInput,
): Promise<AgentInstanceView> {
  return client<AgentInstanceView>("/api/local-agents/instances", "instance", {
    method: "POST",
    body: input,
    fallback: AGENT_PROVIDER_FALLBACK,
    timeoutMs: 60_000,
  });
}

export async function updateAgentInstance(
  id: string,
  patch: UpdateAgentInstancePatch,
): Promise<AgentInstanceView> {
  return client<AgentInstanceView>(
    `/api/local-agents/instances/${encodeURIComponent(id)}`,
    "instance",
    { method: "PUT", body: patch, fallback: AGENT_PROVIDER_FALLBACK },
  );
}

export async function deleteAgentInstance(id: string): Promise<void> {
  await client(`/api/local-agents/instances/${encodeURIComponent(id)}`, {
    method: "DELETE",
    fallback: AGENT_PROVIDER_FALLBACK,
  });
}

export async function probeAgentInstance(
  id: string,
): Promise<AgentInstanceView> {
  return client<AgentInstanceView>(
    `/api/local-agents/instances/${encodeURIComponent(id)}/probe`,
    "instance",
    { method: "POST", fallback: AGENT_PROVIDER_FALLBACK, timeoutMs: 60_000 },
  );
}

export type AcpRegistryResponse = {
  entries: AcpRegistryEntry[];
  fromRemote: boolean;
};

export function acpRegistryQueryOptions(query: string, refresh = false) {
  const params = new URLSearchParams();
  if (query.trim()) params.set("q", query.trim());
  if (refresh) params.set("refresh", "1");
  const qs = params.toString() ? `?${params.toString()}` : "";
  return queryOptions({
    queryKey: localAgentKeys.acpRegistry(query.trim()),
    queryFn: async (): Promise<AcpRegistryResponse> =>
      (
        await client(`/api/local-agents/acp-registry${qs}`, {
          fallback: "无法加载 ACP 智能体目录。",
          timeoutMs: 15_000,
        })
      ).json(),
    staleTime: 60_000,
  });
}

export type BotAgentGrantState = {
  grant: BotAgentGrant;
  instances: AgentInstanceView[];
  targets?: BotSubagentCatalogItem[];
};

export function botAgentGrantQueryOptions(botId: string) {
  return queryOptions({
    queryKey: localAgentKeys.botGrant(botId),
    queryFn: async ({ signal }): Promise<BotAgentGrantState> =>
      (
        await client(
          `/api/local-agents/bots/${encodeURIComponent(botId)}/grants`,
          { signal, fallback: AGENT_PROVIDER_FALLBACK },
        )
      ).json(),
    staleTime: 4000,
  });
}

export function useBotAgentGrant(botId: string | null | undefined) {
  return useQuery({
    ...botAgentGrantQueryOptions(botId ?? ""),
    enabled: Boolean(botId),
  });
}

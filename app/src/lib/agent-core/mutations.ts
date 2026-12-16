import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { agentKeys } from "@/lib/agents/queries";
import { client } from "@/lib/client";
import {
  type AgentEnvironmentSummary,
  localAgentKeys,
} from "@/lib/local-agents/keys";
import { invalidateAgentProviderQueries } from "@/lib/local-agents/providers-mutations";
import {
  authorizeDefaultEnvironmentWorkspace,
  type DefaultWorkspaceAuthorizationResult,
  type DeviceAgentPatch,
  type DeviceAgentState,
  type EnvironmentSettingsState,
  saveEnvironmentSettings,
} from "@/lib/local-agents/providers-queries";
import type { DeviceAgentSettings } from "../../../../shared/local-agents";
import {
  agentCoreKeys,
  type BotCoreEngineStateView,
  broadcastAgentCoreChange,
  type DshPassiveHealthView,
  type GlobalAgentCoreSettingsView,
  type UpdateBotCoreInput,
  type UpdateGlobalAgentCoreInput,
} from "./queries";

type ResourceOrderState = {
  pending: number;
  tail: Promise<void>;
};

const resourceOrderByClient = new WeakMap<
  QueryClient,
  Map<string, ResourceOrderState>
>();

/**
 * 对同一核心资源（全局设置 / 指定 Bot 核心 / 宿主环境工作区与边界）串行化写操作，
 * 在写入前后均取消对应的在途 GET，按队列实际成功顺序逐条提交权威缓存（避免后续排队写失败
 * 时遗留旧缓存），并在无等待者后立即回收队列条目。
 */
async function runOrderedResourceMutation<T>(
  queryClient: QueryClient,
  resourceKey: string,
  cancelKeys: ReadonlyArray<readonly unknown[]>,
  execute: () => Promise<T>,
  commit?: (data: T) => void | Promise<void>,
): Promise<T> {
  let perClient = resourceOrderByClient.get(queryClient);
  if (!perClient) {
    perClient = new Map();
    resourceOrderByClient.set(queryClient, perClient);
  }
  let state = perClient.get(resourceKey);
  if (!state) {
    state = { pending: 0, tail: Promise.resolve() };
    perClient.set(resourceKey, state);
  }
  state.pending += 1;

  const previous = state.tail;
  let releaseCurrent!: () => void;
  state.tail = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });

  await previous;
  try {
    await Promise.all(
      cancelKeys.map((queryKey) => queryClient.cancelQueries({ queryKey })),
    );
    const data = await execute();
    await Promise.all(
      cancelKeys.map((queryKey) => queryClient.cancelQueries({ queryKey })),
    );
    if (commit) {
      await commit(data);
    }
    return data;
  } finally {
    state.pending -= 1;
    releaseCurrent();
    if (state.pending === 0 && perClient.get(resourceKey) === state) {
      perClient.delete(resourceKey);
      if (perClient.size === 0) {
        resourceOrderByClient.delete(queryClient);
      }
    }
  }
}

function applyAuthoritativeEnvironmentSettings(
  queryClient: QueryClient,
  envId: string,
  settings: DeviceAgentSettings,
) {
  queryClient.setQueryData<EnvironmentSettingsState>(
    localAgentKeys.environmentSettings(envId),
    (prev) => {
      const envRoots = prev?.envRoots ?? [];
      const nextEffectiveRoots = Array.from(
        new Set([...envRoots, ...settings.workspaceRoots]),
      );
      return {
        settings,
        effectiveRoots: nextEffectiveRoots,
        envRoots,
        online: prev?.online ?? true,
      };
    },
  );
  queryClient.setQueryData<DeviceAgentState>(
    localAgentKeys.device(envId),
    (prev) => (prev ? { ...prev, settings } : prev),
  );
  queryClient.setQueryData<AgentEnvironmentSummary[]>(
    localAgentKeys.environments(),
    (prev) =>
      prev?.map((env) =>
        env.id === envId
          ? {
              ...env,
              profile: settings.profile,
              isolation: settings.isolation,
              network: settings.network,
              workspaceRoots: [...settings.workspaceRoots],
            }
          : env,
      ),
  );
}

export async function invalidateAgentCoreQueries(
  queryClient: QueryClient,
  agentId?: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: agentCoreKeys.global() }),
    agentId
      ? queryClient.invalidateQueries({ queryKey: agentCoreKeys.bot(agentId) })
      : queryClient.invalidateQueries({ queryKey: agentCoreKeys.botAll() }),
    queryClient.invalidateQueries({ queryKey: agentKeys.all }),
    queryClient.invalidateQueries({ queryKey: localAgentKeys.botGrantsAll() }),
  ]);
}

export function saveGlobalAgentCoreMutationOptions(queryClient: QueryClient) {
  const resourceKey = "global";
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationKey: agentCoreKeys.globalMutation(),
    mutationFn: async (
      input: UpdateGlobalAgentCoreInput,
    ): Promise<GlobalAgentCoreSettingsView> =>
      runOrderedResourceMutation(
        queryClient,
        resourceKey,
        [agentCoreKeys.global()],
        async () => {
          const response = await client("/api/settings/agent-core", {
            method: "PUT",
            body: input,
            fallback: "无法保存全局 Bot 核心配置",
          });
          return (await response.json()) as GlobalAgentCoreSettingsView;
        },
        (data) => {
          queryClient.setQueryData(agentCoreKeys.global(), data);
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentCoreKeys.global() });
      void queryClient.invalidateQueries({ queryKey: agentCoreKeys.botAll() });
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
      void queryClient.invalidateQueries({
        queryKey: localAgentKeys.botGrantsAll(),
      });
      void queryClient.invalidateQueries({
        queryKey: localAgentKeys.instancesAll(),
      });
      broadcastAgentCoreChange("global");
    },
  });
}

export function probeDshRuntimeMutationOptions(queryClient: QueryClient) {
  const resourceKey = "global";
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationKey: [...agentCoreKeys.globalMutation(), "probe-dsh"] as const,
    mutationFn: async (): Promise<DshPassiveHealthView> =>
      runOrderedResourceMutation(
        queryClient,
        resourceKey,
        [agentCoreKeys.global()],
        () =>
          client<DshPassiveHealthView>(
            "/api/settings/agent-core/dsh/probe",
            "dshHealth",
            {
              method: "POST",
              body: {},
              fallback: "DSH 运行时探活失败，请确认本机 Node 版本 ≥ 24.9.0。",
              timeoutMs: 35_000,
            },
          ),
        (data) => {
          queryClient.setQueryData<GlobalAgentCoreSettingsView>(
            agentCoreKeys.global(),
            (prev) => (prev ? { ...prev, dshHealth: data } : prev),
          );
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentCoreKeys.all });
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
      void queryClient.invalidateQueries({
        queryKey: localAgentKeys.botGrantsAll(),
      });
      broadcastAgentCoreChange("global");
    },
  });
}

export function saveBotCoreMutationOptions(
  queryClient: QueryClient,
  agentId: string,
) {
  const resourceKey = `bot:${agentId}`;
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationKey: agentCoreKeys.botMutation(agentId),
    mutationFn: async (
      input: UpdateBotCoreInput,
    ): Promise<BotCoreEngineStateView> =>
      runOrderedResourceMutation(
        queryClient,
        resourceKey,
        [
          agentCoreKeys.bot(agentId),
          agentKeys.detail(agentId),
          agentKeys.botRouteDetail(agentId),
        ],
        async () => {
          const response = await client(
            `/api/agents/${encodeURIComponent(agentId)}/core`,
            {
              method: "PUT",
              body: input,
              fallback: "无法切换该机器人的核心引擎",
            },
          );
          return (await response.json()) as BotCoreEngineStateView;
        },
        (data) => {
          queryClient.setQueryData(agentCoreKeys.bot(agentId), data);
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: agentCoreKeys.bot(agentId),
      });
      void queryClient.invalidateQueries({ queryKey: agentCoreKeys.global() });
      void queryClient.invalidateQueries({
        queryKey: agentKeys.detail(agentId),
      });
      void queryClient.invalidateQueries({
        queryKey: agentKeys.botRouteDetail(agentId),
      });
      void queryClient.invalidateQueries({ queryKey: agentKeys.list(false) });
      void queryClient.invalidateQueries({ queryKey: agentKeys.list(true) });
      void queryClient.invalidateQueries({
        queryKey: localAgentKeys.botGrant(agentId),
      });
      broadcastAgentCoreChange("bot", agentId);
    },
  });
}

export function authorizeDefaultWorkspaceMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationFn: async (
      envId: string,
    ): Promise<DefaultWorkspaceAuthorizationResult> =>
      runOrderedResourceMutation(
        queryClient,
        `env:${envId}`,
        [
          agentCoreKeys.all,
          localAgentKeys.environmentSettings(envId),
          localAgentKeys.device(envId),
          localAgentKeys.environments(),
        ],
        () => authorizeDefaultEnvironmentWorkspace(envId),
        (result) => {
          if (result.settings) {
            applyAuthoritativeEnvironmentSettings(
              queryClient,
              envId,
              result.settings,
            );
          }
        },
      ),
    onSuccess: (_result, envId) => {
      void invalidateAgentProviderQueries(queryClient, envId);
      void invalidateAgentCoreQueries(queryClient);
      broadcastAgentCoreChange("workspace", undefined, {
        environmentId: envId,
      });
    },
  });
}

export function saveEnvironmentSettingsMutationOptions(
  queryClient: QueryClient,
) {
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationFn: async (input: {
      envId: string;
      patch: DeviceAgentPatch;
    }): Promise<DeviceAgentSettings> =>
      runOrderedResourceMutation(
        queryClient,
        `env:${input.envId}`,
        [
          agentCoreKeys.all,
          localAgentKeys.environmentSettings(input.envId),
          localAgentKeys.device(input.envId),
          localAgentKeys.environments(),
        ],
        () => saveEnvironmentSettings(input.envId, input.patch),
        (settings) => {
          applyAuthoritativeEnvironmentSettings(
            queryClient,
            input.envId,
            settings,
          );
        },
      ),
    onSuccess: (_settings, input) => {
      void invalidateAgentProviderQueries(queryClient, input.envId);
      void invalidateAgentCoreQueries(queryClient);
      broadcastAgentCoreChange("workspace", undefined, {
        environmentId: input.envId,
      });
    },
  });
}

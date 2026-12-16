import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import {
  agentCoreKeys,
  broadcastAgentCoreChange,
} from "@/lib/agent-core/queries";
import { agentKeys } from "@/lib/agents/queries";
import { client } from "@/lib/client";
import type {
  AgentInstanceView,
  BotAgentGrant,
  BotSubagentCatalogItem,
} from "../../../../shared/agent-providers";
import type { DeviceAgentSettings } from "../../../../shared/local-agents";
import { AGENT_PROVIDER_FALLBACK, localAgentKeys } from "./keys";
import {
  type BotAgentGrantState,
  type DeviceAgentPatch,
  redetectDeviceAgents,
  saveDeviceAgent,
} from "./providers-queries";

export type SaveBotAgentGrantPatch = Partial<
  Pick<
    BotAgentGrant,
    | "mode"
    | "instanceIds"
    | "exposeNamedTools"
    | "allowNestedSubagents"
    | "maxDepth"
  >
>;

/** 保存 Bot 子代理授权，消费服务端返回的完整 `{ grant, instances, targets }` 并发布跨标签页同步。 */
export async function saveBotAgentGrantState(
  botId: string,
  patch: SaveBotAgentGrantPatch,
): Promise<{
  grant: BotAgentGrant;
  instances?: AgentInstanceView[];
  targets?: BotSubagentCatalogItem[];
}> {
  const response = await client(
    `/api/local-agents/bots/${encodeURIComponent(botId)}/grants`,
    { method: "PUT", body: patch, fallback: AGENT_PROVIDER_FALLBACK },
  );
  const body = (await response.json().catch(() => null)) as {
    grant?: BotAgentGrant;
    instances?: AgentInstanceView[];
    targets?: BotSubagentCatalogItem[];
  } | null;
  if (!body || typeof body !== "object" || !body.grant) {
    throw new Error(AGENT_PROVIDER_FALLBACK);
  }
  broadcastAgentCoreChange("grants", botId);
  return {
    grant: body.grant,
    ...(Array.isArray(body.instances) ? { instances: body.instances } : {}),
    ...(Array.isArray(body.targets) ? { targets: body.targets } : {}),
  };
}

export async function saveBotAgentGrant(
  botId: string,
  patch: SaveBotAgentGrantPatch,
): Promise<BotAgentGrant> {
  const saved = await saveBotAgentGrantState(botId, patch);
  return saved.grant;
}

export function saveBotAgentGrantMutationOptions(
  queryClient: QueryClient,
  botId: string,
) {
  return mutationOptions({
    meta: { suppressGlobalErrorToast: true },
    mutationFn: async (patch: SaveBotAgentGrantPatch) => {
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.botGrant(botId),
      });
      const saved = await saveBotAgentGrantState(botId, patch);
      await queryClient.cancelQueries({
        queryKey: localAgentKeys.botGrant(botId),
      });
      queryClient.setQueryData<BotAgentGrantState>(
        localAgentKeys.botGrant(botId),
        (prev) => ({
          grant: saved.grant,
          instances: saved.instances ?? prev?.instances ?? [],
          ...(saved.targets !== undefined
            ? { targets: saved.targets }
            : prev?.targets !== undefined
              ? { targets: prev.targets }
              : {}),
        }),
      );
      return saved;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: localAgentKeys.botGrant(botId),
      });
      void queryClient.invalidateQueries({
        queryKey: agentCoreKeys.bot(botId),
      });
    },
  });
}

export async function invalidateAgentProviderQueries(
  queryClient: QueryClient,
  environmentId?: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: localAgentKeys.instancesAll() }),
    queryClient.invalidateQueries({ queryKey: localAgentKeys.environments() }),
    queryClient.invalidateQueries({ queryKey: localAgentKeys.botGrantsAll() }),
    queryClient.invalidateQueries({ queryKey: agentCoreKeys.all }),
    queryClient.invalidateQueries({ queryKey: agentKeys.all }),
    ...(environmentId
      ? [
          queryClient.invalidateQueries({
            queryKey: localAgentKeys.environmentSettings(environmentId),
          }),
          queryClient.invalidateQueries({
            queryKey: localAgentKeys.device(environmentId),
          }),
          queryClient.invalidateQueries({
            queryKey: localAgentKeys.antigravityRuntime(environmentId),
          }),
        ]
      : [
          queryClient.invalidateQueries({ queryKey: localAgentKeys.devices() }),
          queryClient.invalidateQueries({
            queryKey: localAgentKeys.environmentSettingsAll(),
          }),
          queryClient.invalidateQueries({
            queryKey: localAgentKeys.antigravityRuntimeAll(),
          }),
        ]),
  ]);
}

/** 档位 / 设置的写：成功后联动失效设备、环境边界与 agent-core 缓存并广播同步。 */
export function updateDeviceAgentMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (input: {
      deviceId: string;
      patch: DeviceAgentPatch;
    }): Promise<DeviceAgentSettings> =>
      saveDeviceAgent(input.deviceId, input.patch),
    onSuccess: async (_settings, input) => {
      await invalidateAgentProviderQueries(queryClient, input.deviceId);
      broadcastAgentCoreChange("workspace", undefined, {
        environmentId: input.deviceId,
      });
    },
  });
}

/**
 * 「重新检测」：POST 只负责把 agent_detect 发给电脑，结果由节点回传（agents_detected）落库；
 * mutation 本身多停一拍再返回，pending 覆盖整个来回，结束后联动失效设备与提供方缓存。
 */
export function redetectDeviceAgentsMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (deviceId: string): Promise<void> => {
      const { sent } = await redetectDeviceAgents(deviceId);
      if (!sent) throw new Error("电脑离线，检测请求没有发出去。");
      await new Promise((resolve) => setTimeout(resolve, 2500));
    },
    onSuccess: (_result, deviceId) =>
      invalidateAgentProviderQueries(queryClient, deviceId),
  });
}

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useExternalConnection } from "@/hooks";
import {
  type BotCoreEngineStateView,
  type BotCoreSummaryView,
  botCoreQueryOptions,
  installAgentCoreSync,
} from "@/lib/agent-core/queries";
import {
  type ResolvedBotModelMode,
  resolveBotModelMode,
} from "@/lib/agent-core/selectors";
import { objectConnectionKey } from "@/lib/connection-key";

export type ChatBotCoreProfileLike = {
  builtIn?: boolean;
  endpoint?: string | null;
  coreEngine?: BotCoreSummaryView;
};

/** 仅在明确确认受管核心存在且 `readiness.ready === false` 时拦截，加载中或接口异常绝不锁死发送。 */
export function isChatCoreBlocked(
  data: BotCoreEngineStateView | undefined,
): boolean {
  return Boolean(data?.available && !data.readiness.ready);
}

/** 只有内置目录模式才应校验模型是否存在于平台目录，避免对外部提供方托管核心误拦截。 */
export function shouldCheckCatalogModelMissing(
  modelMode: ResolvedBotModelMode,
): boolean {
  return modelMode.kind === "chisabot_catalog";
}

export function chatCoreBlockedMessage(
  data: BotCoreEngineStateView | undefined,
): string | null {
  if (!isChatCoreBlocked(data) || !data) return null;
  return `当前核心引擎「${data.effectiveName}」暂时不可用，消息发送已暂停，请先在上方完成修复后再发送。`;
}

/**
 * 供日常对话页（`ChannelChat`）与新建对话页（`/channel/new`）复用的核心就绪状态与跨标签同步钩子。
 */
export function useChatBotCoreReadiness(
  agentId: string | undefined,
  profile: ChatBotCoreProfileLike | undefined,
  profileUpdatedAt?: number,
) {
  const queryClient = useQueryClient();
  const isLocalManagedBot = Boolean(
    agentId && profile && (profile.builtIn || !profile.endpoint),
  );

  useExternalConnection(
    isLocalManagedBot ? objectConnectionKey(queryClient) : false,
    () => installAgentCoreSync(queryClient),
  );

  const coreQuery = useQuery({
    ...botCoreQueryOptions(agentId ?? ""),
    enabled: isLocalManagedBot,
  });

  const coreNotReady = isLocalManagedBot && isChatCoreBlocked(coreQuery.data);
  const coreBlockedMessage = coreNotReady
    ? chatCoreBlockedMessage(coreQuery.data)
    : null;
  const modelMode = resolveBotModelMode(
    isLocalManagedBot,
    coreQuery,
    profile?.coreEngine,
    profileUpdatedAt,
  );

  return {
    isLocalManagedBot,
    coreQuery,
    coreNotReady,
    coreBlockedMessage,
    modelMode,
  };
}

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { botAttentionQueryOptions } from "@/lib/bot-lifecycle/queries";
import { botConversationTargetFor } from "./latest";
import { type ChannelSummary, channelListQueryOptions } from "./queries";

/**
 * 「和这个机器人聊天」（资料页「开始聊天」、「去聊天」、交接卡片「去「X」的对话 →」、旧 /bot 地址……）：
 * 有未读就进未读所在的那段已有对话；否则进它最近的一对一对话；还没有对话才去 /channel/new。
 *
 * /channel/new 自己不再替人跳到已有对话（它总是开新话题，只复用一个还没说过话的空会话），所以想要「接着聊」的
 * 入口在这里先解析目标。未读目标以 attention 接口给出的 unreadChannelId 为准——它覆盖所有会员会话，
 * 不受本地会话分页和「群聊不算单聊」限制；接口或列表失败时退回已加载的最近对话，不卡住。
 */
export async function botChatChannelId(
  queryClient: QueryClient,
  agentId: string,
): Promise<string | undefined> {
  const options = channelListQueryOptions();
  const [channelData, attention] = await Promise.all([
    queryClient.ensureInfiniteQueryData(options).catch(() => undefined),
    queryClient
      .ensureQueryData(botAttentionQueryOptions())
      .catch(() => undefined),
  ]);
  const channels: ChannelSummary[] | undefined = channelData?.pages.flatMap(
    (page) => page.channels,
  );
  return botConversationTargetFor(
    agentId,
    channels,
    attention?.find((bot) => bot.agentId === agentId),
  )?.channelId;
}

export function useBotChat() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return useCallback(
    async (
      agentId: string,
      options: { watch?: boolean; replace?: boolean } = {},
    ) => {
      const channelId = await botChatChannelId(queryClient, agentId);
      const watch = options.watch ? { watch: true as const } : {};
      if (channelId)
        await navigate({
          to: "/channel/$channelId",
          params: { channelId },
          search: watch,
          replace: options.replace,
        });
      else
        await navigate({
          to: "/channel/new",
          search: { agent: agentId, ...watch },
          replace: options.replace,
        });
    },
    [navigate, queryClient],
  );
}

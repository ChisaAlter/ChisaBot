import { pageHead } from "@/lib/page-title";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import { LandingRedirect } from "@/components/agents/landing-redirect";
import { useBotChat } from "@/lib/channels/bot-chat";
import { openThreadChannel } from "@/lib/channels/open-thread";

/**
 * 旧地址 `/bot?agent=X(&thread=Y)(&watch=true)`（CB-046，DESIGN.md §68）：机器人聊天只剩左栏那一套（`/channel/*`），
 * 这里只做跳转，旧链接、定时任务通知的「查看」、书签、PC / 安卓里存的地址都照样能用。
 *
 * - 带 `thread`：在频道聊天里打开那一条对话（服务器给没有频道的旧对话建一个频道，同一条对话、不复制消息）；
 * - 只带 `agent`：这个机器人正在用的那段对话（它最近的频道，没有就是空聊天；`useBotChat`）；
 * - 什么都没带：首页的机器人。
 */
export const Route = createFileRoute("/_authed/_app/bot")({
  head: () => pageHead("对话"),
  component: RouteComponent,
  validateSearch: (
    search: Record<string, unknown>,
  ): { agent?: string; thread?: string; watch?: boolean } => ({
    ...(typeof search.agent === "string" && search.agent
      ? { agent: search.agent }
      : {}),
    ...(typeof search.thread === "string" && search.thread
      ? { thread: search.thread }
      : {}),
    ...(search.watch === true ? { watch: true } : {}),
  }),
});

function RouteComponent() {
  const { agent, thread, watch } = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const openChat = useBotChat();

  useExternalConnection(
    agent
      ? `${agent}\0${thread ?? ""}\0${watch ? 1 : 0}\0${objectConnectionKey(navigate)}\0${objectConnectionKey(queryClient)}\0${objectConnectionKey(openChat)}`
      : false,
    (_activeKey, signal) => {
      if (!agent) return;
      const toBot = () => {
        if (!signal.aborted) void openChat(agent, { watch, replace: true });
      };
      if (!thread) {
        toBot();
        return;
      }
      openThreadChannel(agent, thread, queryClient)
        .then((channel) => {
          if (signal.aborted) return;
          void navigate({
            to: "/channel/$channelId",
            params: { channelId: channel.id },
            search: watch ? { watch: true } : {},
            replace: true,
          });
        })
        .catch(() => {
          // 这条对话不在了（或不是这个人的）：退回这个机器人的聊天，而不是停在空白页。
          toBot();
        });
    },
  );

  if (!agent) return <LandingRedirect />;
  return null;
}

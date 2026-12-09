import { createFileRoute, redirect } from "@tanstack/react-router";
import { LandingRedirect } from "@/components/agents/landing-redirect";
import { resolveLanding } from "@/lib/agents/landing";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { botAttentionQueryOptions } from "@/lib/bot-lifecycle/queries";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { prefetchChannelStartup } from "@/lib/channels/startup-prefetch";
import {
  composerTargetPath,
  currentChatTargetPath,
  transferComposerInputs,
} from "@/lib/chat/quote-event";
import { pageHead } from "@/lib/page-title";
import { userPreferencesQueryOptions } from "@/lib/settings/message-list";
import { primaryAgentQueryOptions } from "@/lib/settings/queries";

/**
 * No home page: opening the app is facing a Bot. `/` forwards to the last-used Bot's conversation
 * (else 主机器人, else the first Bot). Every `navigate({ to: "/" })` in the app — after deleting a
 * conversation, leaving settings, a 404 — therefore also lands in a chat.
 */
export const Route = createFileRoute("/_authed/_app/")({
  head: () => pageHead("对话"),
  // 禁止鼠标悬停 <Link to="/"> 时触发 intent preload：loader 会搬运当前草稿并发起重定向，属于路由副作用。
  preload: false,
  loader: async ({ context, preload }) => {
    if (preload) return null;
    const { queryClient } = context;
    const user = queryClient.getQueryData(currentUserQueryOptions().queryKey);
    const userId = user?.id;
    const [agentsResult, channelsResult, attentionResult, preferencesResult] =
      await Promise.allSettled([
        queryClient.ensureQueryData(agentListQueryOptions()),
        queryClient.ensureInfiniteQueryData(channelListQueryOptions()),
        queryClient.ensureQueryData(botAttentionQueryOptions()),
        userId
          ? queryClient.ensureQueryData(userPreferencesQueryOptions(userId))
          : Promise.resolve(undefined),
      ]);

    const agents =
      agentsResult.status === "fulfilled"
        ? agentsResult.value
        : queryClient.getQueryData(agentListQueryOptions().queryKey);
    const channelsData =
      channelsResult.status === "fulfilled"
        ? channelsResult.value
        : queryClient.getQueryData(channelListQueryOptions().queryKey);
    const channels = channelsData?.pages.flatMap((page) => page.channels);
    const attention =
      attentionResult.status === "fulfilled"
        ? attentionResult.value
        : queryClient.getQueryData(botAttentionQueryOptions().queryKey);
    const cachedPrimary = userId
      ? queryClient.getQueryData(primaryAgentQueryOptions(userId).queryKey)
      : undefined;
    const preferences =
      preferencesResult.status === "fulfilled"
        ? preferencesResult.value
        : userId
          ? queryClient.getQueryData(
              userPreferencesQueryOptions(userId).queryKey,
            )
          : undefined;
    const mainBotId =
      cachedPrimary !== undefined
        ? cachedPrimary.configuredAgentId
        : (preferences?.mainBotId ?? null);

    const landing = resolveLanding({
      agents,
      agentsError: agentsResult.status === "rejected",
      channels,
      attention,
      mainBotId,
    });
    if (landing.state !== "ready") return null;

    const destination =
      landing.target.to === "/channel/$channelId"
        ? composerTargetPath(landing.target.params.channelId)
        : composerTargetPath(undefined, `new:${landing.target.search.agent}`);
    transferComposerInputs(currentChatTargetPath(), destination);

    if (landing.target.to === "/channel/$channelId") {
      prefetchChannelStartup(queryClient, landing.target.params.channelId);
    }

    throw redirect({ ...landing.target, replace: true });
  },
  component: LandingRedirect,
});

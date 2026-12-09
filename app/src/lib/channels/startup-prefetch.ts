import type { QueryClient } from "@tanstack/react-query";
import { hasFirstMessage } from "@/components/channels/transcript-messages";
import { isBotDeleted, isChannelDeleted } from "@/lib/agents/deleted-guard";
import { isDraftChannel } from "@/lib/channels/draft-channel";
import {
  type AgentChannel,
  channelFromRoster,
  channelQueryOptions,
} from "@/lib/channels/queries";
import { prefetchInboxState } from "@/lib/conversations/thread-inbox";
import {
  INITIAL_TAIL_MESSAGES,
  prefetchThreadMessages,
} from "@/lib/conversations/thread-messages";

function prefetchSingleAgentTranscript(channel: AgentChannel): void {
  if (isChannelDeleted(channel.id)) return;
  if (isDraftChannel(channel.id) || hasFirstMessage(channel.id)) return;
  if (channel.agentIds.length !== 1) return;
  const runtimeAgentId = channel.agentIds[0];
  if (!runtimeAgentId || isBotDeleted(runtimeAgentId)) return;
  if (!channel.threadId) return;
  void prefetchThreadMessages(channel.threadId, runtimeAgentId, {
    tail: INITIAL_TAIL_MESSAGES,
  });
  void prefetchInboxState(channel.threadId);
}

/**
 * Non-blocking startup prefetch for `/channel/$channelId`.
 *
 * Always starts `channelQueryOptions(channelId)` if not already fresh/in-flight. On a detail or
 * roster cache hit, starts single-agent `readThreadMessages` and `inboxState` immediately in
 * parallel; on a cache miss, chains them onto channel detail resolution so `ChannelChat` attaches
 * to in-flight promises on mount instead of waiting for render.
 */
export function prefetchChannelStartup(
  queryClient: QueryClient,
  channelId: string,
): void {
  if (!channelId || isChannelDeleted(channelId)) return;
  const detailOptions = channelQueryOptions(channelId);
  const knownChannel =
    queryClient.getQueryData(detailOptions.queryKey) ??
    channelFromRoster(queryClient, channelId);
  const detailPromise = queryClient
    .ensureQueryData(detailOptions)
    .catch(() => undefined);
  if (knownChannel) {
    prefetchSingleAgentTranscript(knownChannel);
    return;
  }
  void detailPromise.then((channel) => {
    if (!channel || isChannelDeleted(channelId)) return;
    prefetchSingleAgentTranscript(channel);
  });
}

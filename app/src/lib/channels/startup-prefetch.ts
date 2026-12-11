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

type ThreadMessagesModule = typeof import("@/lib/conversations/thread-messages");

let threadMessagesModule: ThreadMessagesModule | null = null;
let threadMessagesLoader: Promise<ThreadMessagesModule> | null = null;
const pendingTranscriptKeys = new Set<string>();

/*
 * thread-messages 静态依赖 @ag-ui/core/schemas（vendor-conversation）与 zod（validate）；
 * 按需 import 避免把这两块聊天 schema 绑进全站入口 chunk 与全局 modulepreload（与 prefetch.ts 同模式）。
 * 模块加载后同步缓存引用，且在模块加载期间按 (threadId, agentId) 去重，避免 index → channel 连续 loader
 * 在消费后才触发第二次动态 import 回调造成重复请求。
 */
function loadThreadMessagesModule(): Promise<ThreadMessagesModule> {
  if (!threadMessagesLoader) {
    threadMessagesLoader = import("@/lib/conversations/thread-messages").then(
      (mod) => {
        threadMessagesModule = mod;
        return mod;
      },
      (err) => {
        threadMessagesLoader = null;
        throw err;
      },
    );
  }
  return threadMessagesLoader;
}

function prefetchThreadTranscript(threadId: string, agentId: string): void {
  if (threadMessagesModule) {
    void threadMessagesModule.prefetchThreadMessages(threadId, agentId, {
      tail: threadMessagesModule.INITIAL_TAIL_MESSAGES,
    });
    return;
  }
  const key = `${threadId}\0${agentId}`;
  if (pendingTranscriptKeys.has(key)) return;
  pendingTranscriptKeys.add(key);
  void loadThreadMessagesModule()
    .then((mod) => {
      pendingTranscriptKeys.delete(key);
      void mod.prefetchThreadMessages(threadId, agentId, {
        tail: mod.INITIAL_TAIL_MESSAGES,
      });
    })
    .catch(() => {
      pendingTranscriptKeys.delete(key);
    });
}

function prefetchSingleAgentTranscript(channel: AgentChannel): void {
  if (isChannelDeleted(channel.id)) return;
  if (isDraftChannel(channel.id) || hasFirstMessage(channel.id)) return;
  if (channel.agentIds.length !== 1) return;
  const runtimeAgentId = channel.agentIds[0];
  if (!runtimeAgentId || isBotDeleted(runtimeAgentId)) return;
  if (!channel.threadId) return;
  prefetchThreadTranscript(channel.threadId, runtimeAgentId);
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

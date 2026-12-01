import { useRef } from "react";
import { useExternalConnection } from "@/hooks";

import type { BotConversationTarget } from "./latest";
import type { ChannelSummary } from "./queries";

/*
 * transcript-cache 按需 import：它经 thread-messages 依赖 @ag-ui/core 的消息 schema（会话客户端 那一大块），
 * 左栏一静态 import 它，打开设置页也要先下 会话客户端（DESIGN.md §41.5）。预取本来就是空闲 / 悬停时才做的事。
 */
async function prefetchTranscript(threadId: string, botId: string) {
  const cache = await import("@/lib/conversations/transcript-cache");
  await cache.prefetchTranscript(threadId, botId);
}

/** 打开后多久开始空闲预取（毫秒）：先让当前这段对话把网络和主线程用完。 */
const IDLE_AFTER_MS = 2500;
/** 最多预取几个机器人（左栏前几个）。 */
const MAX_BOTS = 4;

/**
 * 切机器人要「秒切」（DESIGN.md §83）：打开后空闲时，把左栏前几个机器人正在用的那段对话读一次放进
 * `transcript-cache`，切过去第一帧就是它停在底部的样子。手机上没有悬停，只能靠这个。
 * 每段对话 30 秒内只读一次（缓存自己去重），当前打开的机器人不读（它自己在恢复）。
 */
export function usePrefetchBotChats(
  botIds: readonly string[],
  conversationTargetByBot: ReadonlyMap<string, BotConversationTarget>,
  currentBotId?: string | null,
) {
  const firstBotIds = botIds.slice(0, MAX_BOTS);
  const key = firstBotIds.join(",");
  const targetKey = firstBotIds
    .map((botId) => conversationTargetByBot.get(botId)?.channel?.threadId ?? "")
    .join(",");
  // 只有至少一个目标会话的本地行已经到位才安排预取；目标行晚到（分页补齐）时 targetKey 变化会重新排队。
  const ready = firstBotIds.some(
    (botId) => conversationTargetByBot.get(botId)?.channel !== undefined,
  );
  const targetsRef = useRef(conversationTargetByBot);
  targetsRef.current = conversationTargetByBot;

  useExternalConnection(
    ready && key ? `${key}\0${targetKey}\0${currentBotId ?? ""}` : false,
    (_activeKey, signal) => {
      const timer = window.setTimeout(() => {
        void (async () => {
          for (const botId of key.split(",")) {
            if (signal.aborted) return;
            const target = targetsRef.current.get(botId)?.channel;
            if (botId === currentBotId || !target) continue;
            await prefetchTranscript(target.threadId, botId);
          }
        })();
      }, IDLE_AFTER_MS);
      return () => {
        window.clearTimeout(timer);
      };
    },
  );
}

/** 悬停 / 聚焦 / 手指按下左栏某个机器人时先读它的对话（点下去之前那 100–300ms 也用上）。 */
export function prefetchBotChat(
  botId: string,
  latest: ChannelSummary | undefined,
) {
  if (latest) void prefetchTranscript(latest.threadId, botId);
}

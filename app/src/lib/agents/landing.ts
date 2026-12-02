import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { isBotDeleted, useIsBotDeleted } from "@/lib/agents/deleted-guard";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type BotAttention,
  botAttentionQueryOptions,
} from "@/lib/bot-lifecycle/queries";
import {
  type BotUnreadAttention,
  botConversationTargetFor,
} from "@/lib/channels/latest";
import {
  type ChannelSummary,
  channelListQueryOptions,
} from "@/lib/channels/queries";
import { readStoredPanelBot } from "@/lib/panels/active-bot";
import { useMainBot } from "@/lib/settings/message-list";

/** Where "open the app" lands: one Bot's conversation. There is no home page and no "new chat". */
export type LandingTarget =
  | { to: "/channel/$channelId"; params: { channelId: string } }
  | { to: "/channel/new"; search: { agent: string } };

export type Landing =
  | { state: "loading" }
  /** The roster loaded and holds no visible Bot (proposed server-side seeding would make this rare). */
  | { state: "empty" }
  /** The roster never loaded. */
  | { state: "error" }
  | { state: "ready"; botId: string; target: LandingTarget };

/**
 * The Bot the app opens on: the main Bot (主机器人) when configured and visible, else the one last
 * used, else the first on the roster. Its unread conversation when it has one, else its most recent
 * one-to-one conversation when one is loaded, else its empty chat.
 */
export function pickLandingBot(
  roster: Array<{ id: string }>,
  lastUsed: string | null | undefined,
  mainBotId: string | null | undefined,
): string | undefined {
  const has = (id: string | null | undefined): id is string =>
    Boolean(id) && roster.some((bot) => bot.id === id);
  if (has(mainBotId)) return mainBotId;
  if (has(lastUsed)) return lastUsed;
  return roster[0]?.id;
}

export function useLanding(): Landing {
  const agents = useQuery(agentListQueryOptions());
  const channels = useInfiniteQuery(channelListQueryOptions());
  const attention = useQuery(botAttentionQueryOptions());
  const { mainBotId, settled } = useMainBot();
  const roster = (agents.data ?? []).filter(
    (bot) => !bot.hidden && !isBotDeleted(bot.id),
  );
  const storedBot = readStoredPanelBot();
  const botId = pickLandingBot(
    roster,
    storedBot && !isBotDeleted(storedBot) ? storedBot : undefined,
    mainBotId && !isBotDeleted(mainBotId) ? mainBotId : undefined,
  );
  const candidateDeleted = useIsBotDeleted(botId);
  // Waiting on the roster, preferences and the first attention answer: the attention answer is what
  // keeps an unread Bot from being landed in a new empty topic. A failed attention read does not hold
  // the landing back; it only loses this exact unread hop, like a failed channel list loses "latest".
  if (agents.isPending || !settled || channels.isPending || attention.isPending)
    return { state: "loading" };
  if (!botId || candidateDeleted)
    return agents.isError && agents.data === undefined
      ? { state: "error" }
      : { state: "empty" };
  return {
    state: "ready",
    botId,
    target: chatTargetFor(
      botId,
      channels.data,
      attention.data?.find((bot) => bot.agentId === botId),
    ),
  };
}

/**
 * A Bot's conversation: its unread conversation when attention names one, else its latest one-to-one
 * channel, or its empty chat when it has none yet.
 */
export function chatTargetFor(
  botId: string,
  channels: ChannelSummary[] | undefined,
  attention?: BotUnreadAttention | BotAttention,
): LandingTarget {
  const target = botConversationTargetFor(botId, channels, attention);
  return target
    ? { to: "/channel/$channelId", params: { channelId: target.channelId } }
    : { to: "/channel/new", search: { agent: botId } };
}

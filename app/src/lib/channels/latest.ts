import type { ChannelSummary } from "./queries";

/** The unread half of a Bot attention row that navigation needs. */
export type BotUnreadAttention = {
  unread: number;
  /**
   * The most recently updated channel the unread count includes. Optional because a server older
   * than CB-151 only sent the count; the client then falls back to the unread channels it has loaded.
   */
  unreadChannelId?: string | null;
};

/** An existing conversation a Bot entry should open, plus its roster row when that row is loaded. */
export type BotConversationTarget = {
  channelId: string;
  channel: ChannelSummary | undefined;
};

/**
 * The conversation a Bot's row opens when there is no unread conversation: its most recent
 * one-to-one channel, or nothing when none is loaded (the caller then opens the Bot's empty chat).
 * Group channels are not any one Bot's ongoing chat, so they never count here.
 */
export function latestChannelFor(
  botId: string,
  channels: ChannelSummary[] | undefined,
): ChannelSummary | undefined {
  let best: ChannelSummary | undefined;
  for (const channel of channels ?? []) {
    if (channel.agentIds.length !== 1 || channel.agentIds[0] !== botId)
      continue;
    if (!best || (channel.lastMessageAt ?? "") > (best.lastMessageAt ?? ""))
      best = channel;
  }
  return best;
}

/**
 * Whether a Bot has said something this member has not had on screen yet.
 *
 * A Bot's message, and only a Bot's: your own message carries a null agent id and reading your own
 * words needs no marker. ISO-8601 strings compare correctly as strings, which is the same bet the
 * server's recency sort already makes.
 */
export function hasUnseenActivity(channel: ChannelSummary): boolean {
  if (channel.lastMessageAgentId === null || channel.lastMessageAt === null) {
    return false;
  }
  return (
    channel.lastReadAt === null || channel.lastMessageAt > channel.lastReadAt
  );
}

function newer(a: ChannelSummary, b: ChannelSummary | undefined): boolean {
  return !b || (a.lastMessageAt ?? "") > (b.lastMessageAt ?? "");
}

/**
 * The conversation a "continue chatting with this Bot" entry must open.
 *
 * Unread wins over recency elsewhere: when the badge says this Bot has unread replies, opening any
 * other conversation — or `/channel/new` — shows the person a blank or already-read thread while the
 * message that caused the badge remains elsewhere. The server's `unreadChannelId` is authoritative
 * because it is computed over every membership, not just the roster pages this browser has loaded;
 * the loaded-list fallback keeps older servers opening a group unread instead of a new chat. Only
 * when there is no unread target do entries use the remembered or latest one-to-one conversation.
 */
export function botConversationTargetsFor(
  botIds: readonly string[],
  channels: ChannelSummary[] | undefined,
  attentionById?: ReadonlyMap<string, BotUnreadAttention>,
  remembered?: (botId: string) => string | undefined,
): Map<string, BotConversationTarget> {
  const rows = channels ?? [];
  const channelById = new Map<string, ChannelSummary>();
  const latestByBot = new Map<string, ChannelSummary>();
  const unreadByBot = new Map<string, ChannelSummary>();

  for (const channel of rows) {
    channelById.set(channel.id, channel);
    if (channel.agentIds.length === 1) {
      const botId = channel.agentIds[0];
      if (botId && newer(channel, latestByBot.get(botId)))
        latestByBot.set(botId, channel);
    }
    if (!hasUnseenActivity(channel)) continue;
    for (const botId of channel.agentIds) {
      if (newer(channel, unreadByBot.get(botId)))
        unreadByBot.set(botId, channel);
    }
  }

  const targets = new Map<string, BotConversationTarget>();
  for (const botId of botIds) {
    const attention = attentionById?.get(botId);
    let target: BotConversationTarget | undefined;
    if (attention && attention.unread > 0) {
      if (attention.unreadChannelId) {
        target = {
          channelId: attention.unreadChannelId,
          channel: channelById.get(attention.unreadChannelId),
        };
      } else {
        const unread = unreadByBot.get(botId);
        if (unread) target = { channelId: unread.id, channel: unread };
      }
    }
    if (!target) {
      const previousId = remembered?.(botId);
      const previous = previousId ? channelById.get(previousId) : undefined;
      const channel = previous?.agentIds.length === 1 && previous.agentIds[0] === botId
        ? previous : latestByBot.get(botId);
      if (channel) target = { channelId: channel.id, channel };
    }
    if (target) targets.set(botId, target);
  }
  return targets;
}

/** One-Bot convenience wrapper over `botConversationTargetsFor`. */
export function botConversationTargetFor(
  botId: string,
  channels: ChannelSummary[] | undefined,
  attention: BotUnreadAttention | undefined,
): BotConversationTarget | undefined {
  return botConversationTargetsFor(
    [botId],
    channels,
    attention ? new Map([[botId, attention]]) : undefined,
  ).get(botId);
}

/** No message was ever sent in it: the roster has neither a time nor a preview for one. */
export function isEmptyChannel(channel: ChannelSummary): boolean {
  return !channel.lastMessageAt && !channel.lastMessage;
}

/**
 * What `/channel/new?agent=…` may reuse instead of opening a new topic: the Bot's most recent
 * one-to-one channel, and only while nothing has been said in it. A conversation with messages is
 * never reopened from there — that route always starts a new topic; callers that mean "the Bot's
 * ongoing chat" resolve it themselves first (`useBotChat`).
 *
 * "Most recent" counts a channel's creation time when it has no messages, so a just-created empty
 * channel beats an older conversation.
 */
export function reusableEmptyChannelFor(
  botId: string,
  channels: ChannelSummary[] | undefined,
): ChannelSummary | undefined {
  let best: ChannelSummary | undefined;
  let bestAt = "";
  for (const channel of channels ?? []) {
    if (channel.agentIds.length !== 1 || channel.agentIds[0] !== botId)
      continue;
    const at = channel.lastMessageAt ?? channel.createdAt ?? "";
    if (!best || at > bestAt) {
      best = channel;
      bestAt = at;
    }
  }
  return best && isEmptyChannel(best) ? best : undefined;
}

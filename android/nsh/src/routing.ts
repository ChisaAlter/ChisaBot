export type Agent = {
  id: string;
  name: string;
  title?: string;
};

export type Channel = {
  id: string;
  threadId: string;
  agentIds: string[];
  active: boolean;
  name: string;
  summary?: string | null;
  lastMessage?: string | null;
  lastMessageAt?: string | null;
  lastMessageAgentId?: string | null;
  lastReadAt?: string | null;
  pinned?: boolean;
  busy?: boolean;
};

export type BotAttention = {
  agentId: string;
  unread: number;
  unreadChannelId: string | null;
  questions: number;
  approvals: number;
  handoffs: number;
};

export type BotRouteTarget =
  | {
      kind: "channel";
      channelId: string;
      channel?: Channel;
    }
  | {
      kind: "new";
      agentId: string;
    };

export type HistoryPagination = {
  olderCursor: string;
  hasMore: boolean;
};

export type AppLifecycleState = "active" | "inactive" | "background";

export type InitialHistoryOutcome = "ok" | "unauthorized" | "error";

export type MissingHistoryResolution =
  | { outcome: "ok" }
  | { outcome: "unauthorized"; message: string }
  | { outcome: "error"; message: string };

const CHANNEL_UNAVAILABLE_MESSAGE = "会话已不存在或无法访问，请返回会话列表刷新。";

export function asChannel(value: unknown): Channel | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<Channel>;
  if (
    typeof candidate.id !== "string" ||
    !candidate.id ||
    typeof candidate.threadId !== "string" ||
    !candidate.threadId ||
    !Array.isArray(candidate.agentIds)
  ) {
    return null;
  }
  return {
    id: candidate.id,
    threadId: candidate.threadId,
    agentIds: candidate.agentIds.filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    ),
    active: candidate.active !== false,
    name: typeof candidate.name === "string" ? candidate.name : "会话",
    summary: candidate.summary ?? null,
    lastMessage: candidate.lastMessage ?? null,
    lastMessageAt: candidate.lastMessageAt ?? null,
    lastMessageAgentId: candidate.lastMessageAgentId ?? null,
    lastReadAt: candidate.lastReadAt ?? null,
    ...(typeof candidate.pinned === "boolean"
      ? { pinned: candidate.pinned }
      : {}),
    ...(typeof candidate.busy === "boolean" ? { busy: candidate.busy } : {}),
  };
}

function readHttpErrorStatus(cause: unknown): number | null {
  if (!cause || typeof cause !== "object") return null;
  const status = (cause as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) ? status : null;
}

/**
 * When `GET /api/conversations/threads/:tid/messages` returns 404 for an open channel,
 * inspect `GET /api/channels/:channelId` to distinguish:
 * - a valid newly-created channel that has no history rows yet (`"ok"`),
 * - an expired session (`401` -> `"unauthorized"`),
 * - a deleted/inaccessible/mismatched channel (`404`/`403` or invalid metadata -> `"error"`),
 * - a transient server/network error (surface original error -> `"error"`).
 */
export async function resolveMissingThreadHistory(options: {
  channelId: string;
  threadId: string;
  agentId: string;
  fetchChannel: (channelId: string) => Promise<{ channel?: unknown }>;
}): Promise<MissingHistoryResolution> {
  try {
    const detail = await options.fetchChannel(options.channelId);
    const channel = asChannel(detail?.channel);
    if (
      channel?.id === options.channelId &&
      channel.threadId === options.threadId &&
      channel.active &&
      channel.agentIds.includes(options.agentId) &&
      !channel.lastMessageAt &&
      !channel.lastMessage
    ) {
      return { outcome: "ok" };
    }
    return { outcome: "error", message: CHANNEL_UNAVAILABLE_MESSAGE };
  } catch (cause) {
    const status = readHttpErrorStatus(cause);
    const message = cause instanceof Error ? cause.message : String(cause);
    if (status === 401) {
      return { outcome: "unauthorized", message };
    }
    if (status === 404 || status === 403) {
      return { outcome: "error", message: CHANNEL_UNAVAILABLE_MESSAGE };
    }
    return { outcome: "error", message };
  }
}

export function shouldConnectLiveAfterInitialLoad(
  outcome: InitialHistoryOutcome,
): boolean {
  return outcome === "ok";
}

export function isGroupChannel(channel: Pick<Channel, "agentIds">): boolean {
  return Array.isArray(channel.agentIds) && channel.agentIds.length > 1;
}

export function isChannelUnread(
  channel: Pick<Channel, "lastMessageAgentId" | "lastMessageAt" | "lastReadAt">,
): boolean {
  return Boolean(
    channel.lastMessageAgentId &&
      channel.lastMessageAt &&
      (!channel.lastReadAt || channel.lastMessageAt > channel.lastReadAt),
  );
}

function asPositiveInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Parse `GET /api/bots/attention` response into a lookup map keyed by `agentId`.
 */
export function parseBotAttention(body: unknown): Map<string, BotAttention> {
  const map = new Map<string, BotAttention>();
  if (!body || typeof body !== "object" || Array.isArray(body)) return map;
  const rawBots = (body as { bots?: unknown }).bots;
  if (!Array.isArray(rawBots)) return map;

  for (const entry of rawBots) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const agentId = asNonEmptyString(record.agentId);
    if (!agentId) continue;
    map.set(agentId, {
      agentId,
      unread: asPositiveInt(record.unread),
      unreadChannelId: asNonEmptyString(record.unreadChannelId),
      questions: asPositiveInt(record.questions),
      approvals: asPositiveInt(record.approvals),
      handoffs: asPositiveInt(record.handoffs),
    });
  }
  return map;
}

function isNewerChannel(
  candidate: Channel,
  best: Channel | undefined,
): boolean {
  return !best || (candidate.lastMessageAt ?? "") > (best.lastMessageAt ?? "");
}

/**
 * CB-151: resolve the conversation a Bot row must open.
 * Priority: `attention.unreadChannelId` -> local unread channel -> latest 1:1 channel -> new chat.
 * Group channels are never selected as a Bot's ongoing 1:1 chat unless they carry unread activity.
 */
export function resolveBotTarget(
  botId: string,
  channels: readonly Channel[],
  attentionById?: ReadonlyMap<string, BotAttention>,
): BotRouteTarget {
  const channelById = new Map<string, Channel>();
  let localUnread: Channel | undefined;
  let latestOneToOne: Channel | undefined;

  for (const channel of channels) {
    channelById.set(channel.id, channel);
    if (
      channel.agentIds.length === 1 &&
      channel.agentIds[0] === botId &&
      isNewerChannel(channel, latestOneToOne)
    ) {
      latestOneToOne = channel;
    }
    if (
      channel.agentIds.includes(botId) &&
      isChannelUnread(channel) &&
      isNewerChannel(channel, localUnread)
    ) {
      localUnread = channel;
    }
  }

  const attention = attentionById?.get(botId);
  if (attention && attention.unread > 0 && attention.unreadChannelId) {
    const matched = channelById.get(attention.unreadChannelId);
    return {
      kind: "channel",
      channelId: attention.unreadChannelId,
      ...(matched ? { channel: matched } : {}),
    };
  }

  if (localUnread) {
    return {
      kind: "channel",
      channelId: localUnread.id,
      channel: localUnread,
    };
  }

  if (latestOneToOne) {
    return {
      kind: "channel",
      channelId: latestOneToOne.id,
      channel: latestOneToOne,
    };
  }

  return { kind: "new", agentId: botId };
}

export function botUnreadCount(
  botId: string,
  channels: readonly Channel[],
  attentionById?: ReadonlyMap<string, BotAttention>,
): number {
  const serverUnread = attentionById?.get(botId)?.unread ?? 0;
  let localUnread = 0;
  for (const channel of channels) {
    if (channel.agentIds.includes(botId) && isChannelUnread(channel)) {
      localUnread += 1;
    }
  }
  return Math.max(serverUnread, localUnread);
}

/**
 * Normalize history pagination metadata from `GET /messages`, guarding empty/whitespace `olderCursor`.
 */
export function parseHistoryPagination(body: unknown): HistoryPagination {
  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const rawCursor =
    typeof record.olderCursor === "string" ? record.olderCursor.trim() : "";
  if (record.hasMore === false || rawCursor.length === 0) {
    return { olderCursor: "", hasMore: false };
  }
  return { olderCursor: rawCursor, hasMore: true };
}

/**
 * Polling gate for `loadInbox()`: only runs when this chat route is active on top and the app
 * lifecycle is `"active"` in the foreground.
 */
export function shouldPollInbox(options: {
  isTopRoute: boolean;
  lifecycleState: AppLifecycleState;
}): boolean {
  return options.isTopRoute && options.lifecycleState === "active";
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function relativeTime(value: unknown, now = Date.now()): string {
  if (typeof value !== "string" || !value) return "";
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return "";
  const diff = Math.max(0, now - at);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return "刚刚";
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时`;
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天`;
  const date = new Date(at);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

/**
 * CB-160: compact human-readable message timestamp for chat bubbles.
 * Returns `""` when `value` is absent or invalid.
 */
export function formatMessageTime(value: unknown, now = Date.now()): string {
  if (typeof value !== "string" || !value) return "";
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return "";
  const date = new Date(at);
  const ref = new Date(now);
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === ref.getFullYear() &&
    date.getMonth() === ref.getMonth() &&
    date.getDate() === ref.getDate();
  if (sameDay) return hm;
  const yesterday = new Date(
    ref.getFullYear(),
    ref.getMonth(),
    ref.getDate() - 1,
  );
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${hm}`;
  if (date.getFullYear() === ref.getFullYear()) {
    return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`;
}

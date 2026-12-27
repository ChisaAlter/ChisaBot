import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { evictKeptKeys } from "@/components/layout/keep-alive";
import { useExternalConnection } from "@/hooks";
import {
  isChannelDeleted,
  markChannelDeleted,
} from "@/lib/agents/deleted-guard";
import { invalidateConfirmationRequests } from "@/lib/confirmations";
import { objectConnectionKey } from "@/lib/connection-key";
import { notifyInboxAccountSignal } from "@/lib/conversations/thread-inbox";
import { workerKeys } from "@/lib/conversations/workers";
import {
  emitReplyNotification,
  getClientDeviceId,
} from "@/lib/notifications/api";
import { socketUrl as buildSocketUrl } from "@/lib/socket-url";
import {
  type AccountSignalEvent,
  isAccountSignalEvent,
  parseAccountSignalEvent,
} from "../../../../shared/channel-signals";
import type { ReplyNotificationEvent } from "../../../../shared/notifications";
import {
  type AgentChannel,
  type ChannelPage,
  type ChannelSummary,
  channelKeys,
} from "./queries";

/**
 * Keep the roster live.
 *
 * The query remains the source of truth; socket events only patch its cache. Reconnects refetch the
 * list to recover events missed while disconnected.
 *
 * Two connections can drop and only one is this one. `onopen` covers this socket. The other is the
 * server's subscription to Postgres, which stays invisible here — so the server sends a resync when
 * it comes back, answered with the same refetch.
 */

/** The server saying it may have missed announcements, so the roster we hold may be wrong. */
export type ChannelResyncEvent = { resync: true };

export type ChannelAccountSignalEvent = AccountSignalEvent;

/** What arrives on the socket. A resync, an account signal, or a channel activity event. */
export type ChannelSocketMessage =
  | ChannelActivityEvent
  | ChannelResyncEvent
  | ChannelAccountSignalEvent;

export function isResync(message: unknown): message is ChannelResyncEvent {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as ChannelResyncEvent).resync === true
  );
}

export function isAccountSignal(
  message: unknown,
): message is ChannelAccountSignalEvent {
  return isAccountSignalEvent(message);
}

/**
 * Whether a parsed socket payload has the shape of anything this roster handles.
 *
 * The `try` around `JSON.parse` is not enough: `JSON.parse("null")` succeeds with
 * `null`, and `JSON.parse("5")` succeeds with `5`, and both used to reach `isResync`
 * — `null.resync` throwing a `TypeError` inside `onmessage` for the first, and a
 * spurious roster-wide refetch for the second when the channel id came back
 * `undefined`. Binary frames arrive as `Blob` rather than text and never parse.
 */
export function isChannelSocketMessage(
  value: unknown,
): value is ChannelSocketMessage {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse one socket frame into something the roster can act on, or `null` to drop it.
 *
 * Pure and exported so the drop rules are provable without a socket: unparseable
 * text, non-object JSON (`null`, numbers, strings, arrays) and activity events with
 * no string channel id are all ignored rather than crashing or refetching the roster.
 */
export function parseChannelSocketMessage(
  data: unknown,
): ChannelSocketMessage | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isChannelSocketMessage(parsed)) return null;
  if (isResync(parsed)) return parsed;
  const accountSignal = parseAccountSignalEvent(parsed);
  if (accountSignal) return accountSignal;
  if (!("channelId" in parsed) || typeof parsed.channelId !== "string") {
    return null;
  }
  return parsed;
}

export type ChannelActivityEvent = {
  channelId: string;
  lastMessage: string | null;
  lastMessageAt: string | null;
  lastMessageAgentId: string | null;
  /** The channel's newly written summary. Absent on an ordinary activity event. */
  summary?: string;
  /** The channel is gone from every member's roster. Absent on an ordinary activity event. */
  deleted?: true;
  /**
   * This member's pin, changed. Absent on an ordinary activity event.
   *
   * The server scopes a pin to the member who made it, so one arriving here is the reader's own,
   * made in another tab or on another replica.
   */
  pinned?: boolean;
  /**
   * A turn started or ended in this channel. Absent on an ordinary activity event.
   *
   * Carries no message: it patches only the row's `busy` flag, so the roster can show a working
   * indicator without disturbing the preview or the order.
   */
  busy?: boolean;
  /** 服务端主动回复/任务/审批通知事件，由 `useReplyNotifications` 消费，不改写会话列表缓存。 */
  replyNotification?: ReplyNotificationEvent;
};

/** The infinite query's cache, which holds pages rather than one array. */
type ChannelCache = { pages: ChannelPage[]; pageParams: unknown[] };

/**
 * Apply one event to the cached pages.
 *
 * Pure, and exported, because the patching rules are the whole of what a socket event does to the
 * screen and they should be provable without a socket. Returns the cache it was given when nothing
 * changed, so React re-renders nothing, and `"unknown"` when the event names a channel no page
 * holds — which the caller answers with a refetch rather than a patch.
 */
export function applyChannelEvent(
  data: ChannelCache,
  activity: ChannelActivityEvent,
): ChannelCache | "unknown" {
  const holdingPage = data.pages.findIndex((page) =>
    page.channels.some((channel) => channel.id === activity.channelId),
  );

  // Must run before the patch below, which spreads the event onto the existing row — reaching that
  // first would stamp `deleted: true` on the row instead of removing it. An unknown channel here is
  // already gone from this cache, so there is nothing to patch or invalidate for, unlike the
  // "unknown channel" case below for an ordinary event.
  if (activity.deleted) {
    if (holdingPage === -1) return data;
    const page = data.pages[holdingPage] as ChannelPage;
    const pages = data.pages.slice();
    pages[holdingPage] = {
      ...page,
      channels: page.channels.filter(
        (channel) => channel.id !== activity.channelId,
      ),
    };
    return { ...data, pages };
  }

  // An unknown channel id means the roster is stale; refetch rather than patch.
  if (holdingPage === -1) return "unknown";

  const page = data.pages[holdingPage] as ChannelPage;
  const index = page.channels.findIndex(
    (channel) => channel.id === activity.channelId,
  );
  const previous = page.channels[index];
  if (!previous) return data;

  /* One field, and no re-sort: naming a conversation is not something anybody said in it. */
  if (activity.summary !== undefined) {
    if (previous.summary === activity.summary) return data;
    const channels = page.channels.slice();
    channels[index] = { ...previous, summary: activity.summary };
    const pages = data.pages.slice();
    pages[holdingPage] = { ...page, channels };
    return { ...data, pages };
  }

  /*
   * A pin patches the one field it is about.
   *
   * The spread below would carry this event's null message onto the row and wipe the preview the
   * roster renders. No re-sort either: a pin is not activity, and pinned rows are lifted at render
   * time by `pinnedFirst`, not by the order they sit in here.
   */
  if (activity.pinned !== undefined) {
    if (previous.pinned === activity.pinned) return data;
    const channels = page.channels.slice();
    channels[index] = { ...previous, pinned: activity.pinned };
    const pages = data.pages.slice();
    pages[holdingPage] = { ...page, channels };
    return { ...data, pages };
  }

  /*
   * A busy signal patches the one field it is about, and never re-sorts.
   *
   * The spread below would carry this event's null message onto the row and wipe the preview. Busy
   * is also not activity — a channel does not jump to the top of the roster because a turn started
   * in it — so the order is left exactly as it was.
   */
  if (activity.busy !== undefined) {
    if ((previous.busy ?? false) === activity.busy) return data;
    const channels = page.channels.slice();
    channels[index] = { ...previous, busy: activity.busy };
    const pages = data.pages.slice();
    pages[holdingPage] = { ...page, channels };
    return { ...data, pages };
  }

  // Preserve object identity for unchanged rows so memoized rows do not re-render.
  const next = page.channels.slice();
  next[index] = { ...previous, ...activity };
  next.sort(byRecency);

  // An event that changes nothing visible, a duplicate, or a report the server ignored as stale,
  // returns the original object, so React re-renders nothing at all.
  if (next.every((channel, at) => channel === page.channels[at])) return data;

  const pages = data.pages.slice();
  pages[holdingPage] = { ...page, channels: next };
  return { ...data, pages };
}

const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 30_000;

export type ChannelConnectionStatus = "connected" | "reconnecting" | "offline";

export type ChannelConnectionSnapshot = {
  status: ChannelConnectionStatus;
  disconnectedSince: number | null;
  reconnectAttempt: number;
};

const INITIAL_CONNECTION_SNAPSHOT: ChannelConnectionSnapshot = {
  status: "connected",
  disconnectedSince: null,
  reconnectAttempt: 0,
};

let connectionSnapshot: ChannelConnectionSnapshot = INITIAL_CONNECTION_SNAPSHOT;
const connectionListeners = new Set<() => void>();
const reconnectHandlers = new Set<() => void>();

function emitConnectionState(next: ChannelConnectionSnapshot) {
  if (
    connectionSnapshot.status === next.status &&
    connectionSnapshot.disconnectedSince === next.disconnectedSince &&
    connectionSnapshot.reconnectAttempt === next.reconnectAttempt
  ) {
    return;
  }
  connectionSnapshot = next;
  for (const listener of connectionListeners) listener();
}

function subscribeConnectionState(listener: () => void) {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

function getConnectionSnapshot(): ChannelConnectionSnapshot {
  return connectionSnapshot;
}

/** 订阅服务端实时事件通道的连接状态（`connected` / `reconnecting` / `offline`）。 */
export function useChannelConnectionState(): ChannelConnectionSnapshot {
  return useSyncExternalStore(
    subscribeConnectionState,
    getConnectionSnapshot,
    () => INITIAL_CONNECTION_SNAPSHOT,
  );
}

/** 立即重置指数退避并尝试重新建立频道事件 WebSocket 连接。 */
export function reconnectChannelEventsNow(): void {
  for (const handler of reconnectHandlers) {
    handler();
  }
}

/** 测试用：重置模块级连接状态与重连回调注册表。 */
export function resetChannelConnectionStateForTest(): void {
  connectionSnapshot = INITIAL_CONNECTION_SNAPSHOT;
  reconnectHandlers.clear();
  for (const listener of connectionListeners) listener();
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function socketUrl() {
  const deviceId = getClientDeviceId();
  return buildSocketUrl(
    `/api/channels/events?deviceId=${encodeURIComponent(deviceId)}`,
  );
}

const activeClients = new WeakSet<object>();

export function useChannelEvents() {
  const queryClient = useQueryClient();
  const router = useRouter();

  useExternalConnection(
    `${objectConnectionKey(queryClient)}:${objectConnectionKey(router)}`,
    (_activeKey, signal) => {
      if (activeClients.has(queryClient)) return;
      activeClients.add(queryClient);
      let socket: WebSocket | undefined;
      let retryTimer: number | undefined;
      let retryDelay = FIRST_RETRY_MS;
      let disconnectedSince: number | null = null;
      let reconnectAttempt = 0;

      const clearRetryTimer = () => {
        if (retryTimer !== undefined) {
          window.clearTimeout(retryTimer);
          retryTimer = undefined;
        }
      };

      const markDisconnected = (status: "reconnecting" | "offline") => {
        if (disconnectedSince === null) {
          disconnectedSince = Date.now();
        }
        emitConnectionState({
          status,
          disconnectedSince,
          reconnectAttempt,
        });
      };

      const connect = () => {
        if (signal.aborted) return;
        clearRetryTimer();
        socket = new WebSocket(socketUrl());

        socket.onopen = () => {
          retryDelay = FIRST_RETRY_MS;
          disconnectedSince = null;
          reconnectAttempt = 0;
          emitConnectionState(INITIAL_CONNECTION_SNAPSHOT);
          // Recover events missed while the socket was disconnected.
          void queryClient.invalidateQueries({ queryKey: channelKeys.list() });
          invalidateConfirmationRequests(queryClient);
          void queryClient.invalidateQueries({ queryKey: workerKeys.owner });
        };

        socket.onmessage = (message) => {
          const parsed = parseChannelSocketMessage(message.data);
          if (!parsed) return;

          // Refetch rather than patch: there is no delta to apply. Checked before anything reads
          // `channelId`, because this message has none.
          if (isResync(parsed)) {
            void queryClient.invalidateQueries({
              queryKey: channelKeys.list(),
            });
            invalidateConfirmationRequests(queryClient);
            void queryClient.invalidateQueries({ queryKey: workerKeys.owner });
            return;
          }

          if (isAccountSignal(parsed)) {
            if (
              "confirmationsChanged" in parsed &&
              parsed.confirmationsChanged === true
            ) {
              invalidateConfirmationRequests(queryClient);
            }
            if ("workersChanged" in parsed && parsed.workersChanged === true) {
              void queryClient.invalidateQueries({
                queryKey: workerKeys.owner,
              });
            }
            if ("inboxChanged" in parsed && parsed.inboxChanged === true) {
              notifyInboxAccountSignal();
            }
            return;
          }

          if (parsed.replyNotification) {
            emitReplyNotification(parsed.replyNotification);
            return;
          }

          const activity = parsed;

          /*
           * The list is paged, so the cache holds pages rather than one array.
           *
           * The channel is patched inside whichever page holds it and that page is re-sorted. Sorting
           * across pages is deliberately not attempted: a channel that has just become the most recent
           * belongs at the top of page one, and moving a row between pages would fight the cursors the
           * next fetch uses. The page it is on stays correct, and the next refetch puts it in order.
           */
          queryClient.setQueryData(
            channelKeys.list(),
            (data: ChannelCache | undefined) => {
              if (!data) return data;
              const patched = applyChannelEvent(data, activity);
              if (patched !== "unknown") return patched;
              // An unknown channel id means the roster is stale; refetch rather than patch.
              void queryClient.invalidateQueries({
                queryKey: channelKeys.list(),
              });
              return data;
            },
          );

          /*
           * 同步频道详情缓存里的 `lastMessageAt`。
           *
           * 详情查询一次性取回后没有别的失效路径：发送第一条消息、收到回复，都只有这里这条 socket
           * 活动事件会到。不跟进的话，详情一直是「还没有消息」，依赖它的界面（机器人「⋯」菜单的
           * 「导出与分享…」可用态、外部连接的轮询）要刷新页面才恢复。只在时间前进时补丁，避免重复
           * 事件触发无谓的重画；详情没读过就跳过，等它自己取。
           */
          if (!activity.deleted && activity.lastMessageAt) {
            const nextAt = activity.lastMessageAt;
            queryClient.setQueryData(
              channelKeys.detail(activity.channelId),
              (detail: AgentChannel | undefined) => {
                if (!detail) return detail;
                const previousAt = detail.lastMessageAt;
                if (previousAt === nextAt) return detail;
                if (previousAt !== null) {
                  const prevMs = Date.parse(previousAt);
                  const nextMs = Date.parse(nextAt);
                  if (
                    Number.isFinite(prevMs) &&
                    Number.isFinite(nextMs) &&
                    prevMs >= nextMs
                  ) {
                    return detail;
                  }
                }
                return { ...detail, lastMessageAt: nextAt };
              },
            );
          }

          /*
           * A tab looking at the channel somebody just deleted in another tab.
           *
           * The tab that issued the delete moves itself once the request returns. Every other tab only
           * ever hears about it here, and dropping the row without moving leaves that tab on a route
           * whose channel no longer resolves: an error, or an empty conversation, depending on which
           * query answers first.
           *
           * Read off the router at event time rather than through `useParams`, so the effect does not
           * have to be torn down and reconnected on every navigation just to keep this value fresh.
           */
          if (activity.deleted) {
            const alreadyDeleting = isChannelDeleted(activity.channelId);
            if (!alreadyDeleting) {
              markChannelDeleted(activity.channelId);
              evictKeptKeys([activity.channelId]);
              void queryClient.cancelQueries({
                queryKey: channelKeys.detail(activity.channelId),
              });
              const { pathname } = router.state.location;
              if (pathname === `/channel/${activity.channelId}`) {
                void router.navigate({ to: "/" });
              }
            }
          }
        };

        // WebSocket needs explicit reconnect handling.
        socket.onclose = () => {
          if (signal.aborted) return;
          reconnectAttempt += 1;
          markDisconnected(isBrowserOffline() ? "offline" : "reconnecting");
          clearRetryTimer();
          retryTimer = window.setTimeout(connect, retryDelay);
          retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
        };
      };

      const reconnectNow = () => {
        if (signal.aborted) return;
        clearRetryTimer();
        retryDelay = FIRST_RETRY_MS;
        if (socket && socket.readyState === WebSocket.OPEN) {
          return;
        }
        if (socket) {
          socket.onclose = null;
          try {
            socket.close();
          } catch {
            // 忽略已关闭 socket 的重复关闭异常。
          }
          socket = undefined;
        }
        markDisconnected(isBrowserOffline() ? "offline" : "reconnecting");
        connect();
      };

      const onOnline = () => {
        reconnectNow();
      };

      const onOffline = () => {
        if (signal.aborted) return;
        markDisconnected("offline");
      };

      reconnectHandlers.add(reconnectNow);
      if (typeof window !== "undefined") {
        window.addEventListener("online", onOnline);
        window.addEventListener("offline", onOffline);
      }

      if (isBrowserOffline()) {
        markDisconnected("offline");
      }
      connect();

      return () => {
        activeClients.delete(queryClient);
        reconnectHandlers.delete(reconnectNow);
        if (typeof window !== "undefined") {
          window.removeEventListener("online", onOnline);
          window.removeEventListener("offline", onOffline);
        }
        clearRetryTimer();
        // Cleared first: the close below must not schedule a reconnect for a screen that is gone.
        if (socket) socket.onclose = null;
        socket?.close();
      };
    },
  );
}

/**
 * Most recent first, where starting a conversation counts as activity.
 *
 * Deliberately the same rule the roster query uses, `coalesce(last_message_at, created_at) desc` in
 * channels/routes.ts. If these two disagree the list reorders itself the moment an event arrives,
 * which looks like rows jumping for no reason.
 */
function byRecency(left: ChannelSummary, right: ChannelSummary) {
  const at = (channel: ChannelSummary) =>
    channel.lastMessageAt ?? channel.createdAt;
  return at(right).localeCompare(at(left));
}

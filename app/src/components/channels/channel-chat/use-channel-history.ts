import type { Message } from "@ag-ui/core";
import type * as React from "react";
import { useCallback, useRef, useState } from "react";
import { useExternalConnection, useWindowEvent } from "@/hooks";
import type { AgentChannel } from "@/lib/channels/queries";
import type { ConversationSession } from "@/lib/chat/session-client";
import { REVEAL_MESSAGE_EVENT } from "@/lib/chat/virtual-transcript";
import {
  HISTORY_PAGE_MESSAGES,
  INITIAL_TAIL_MESSAGES,
  readAroundThreadMessages,
  readEarlierThreadMessages,
  readThreadMessages,
  type StoredThread,
  THREAD_MESSAGES_RETRY_DEADLINE_MS,
} from "@/lib/conversations/thread-messages";
import {
  mergeStoredMessages,
  mergeWindowedMessages,
  prependStoredMessages,
} from "./chat-helpers";

type ChannelHistoryParams = {
  agentRef: React.RefObject<ConversationSession>;
  channel: AgentChannel;
  freshDraft: boolean;
  isReady: boolean;
  openReadyGate: React.RefObject<() => void>;
  runtimeAgentId: string;
  seed: Message | null;
};

export function useChannelHistory(params: ChannelHistoryParams) {
  const {
    agentRef,
    channel,
    freshDraft,
    isReady,
    openReadyGate,
    runtimeAgentId,
    seed,
  } = params;

  /**
   * History has been asked for and has not arrived. True for a channel opened from the roster, where
   * an empty transcript is also a real answer; false for one started from the compose screen, which
   * already has the message that started it.
   */
  const [restoring, setRestoring] = useState(seed === null && !freshDraft);
  /**
   * How many stored turns this app could not read.
   *
   * Held rather than derived, because the transcript is the running agent's once history is handed
   * over: `agent.messages` is what was restored, and what was dropped on the way in is not
   * recoverable from it.
   */
  const [unreadable, setUnreadable] = useState(0);
  const [historyAvailability, setHistoryAvailability] = useState<
    "ready" | "unavailable"
  >("ready");
  const [historyReadFailed, setHistoryReadFailed] = useState(false);
  // Mount reads and Bot refreshes share one ordering: only the newest read owns the notice.
  const historyReadVersion = useRef(0);
  /** 首次读取失败后正在后台重试：这期间不提示，空会话继续显示骨架。 */
  const [retryingHistory, setRetryingHistory] = useState(false);
  /** 已加载窗口之前是否还有服务器历史，以及继续向上翻页用的服务端游标。 */
  const [hasEarlierHistory, setHasEarlierHistory] = useState(false);
  const [earlierHistoryLoading, setEarlierHistoryLoading] = useState(false);
  const [earlierHistoryFailed, setEarlierHistoryFailed] = useState(false);
  const olderHistoryCursorRef = useRef<string | null>(null);
  const earlierHistoryInFlightRef = useRef(false);
  const historyPaginationGeneration = useRef(0);
  /** 记录已加载消息的服务器下标，保证跨锚点多次跳转合并后仍严格保持时间序。 */
  const messageOrderRef = useRef<Map<string, number>>(new Map());
  const windowLoadInFlightRef = useRef<Map<string, Promise<boolean>>>(
    new Map(),
  );
  useExternalConnection(channel.threadId || "__thread__", () => {
    const generation = ++historyPaginationGeneration.current;
    messageOrderRef.current.clear();
    windowLoadInFlightRef.current.clear();
    return () => {
      if (historyPaginationGeneration.current === generation)
        historyPaginationGeneration.current += 1;
    };
  });
  const noteHistoryWindow = useCallback((stored: StoredThread) => {
    const cursor = stored.partial ? stored.olderCursor : undefined;
    olderHistoryCursorRef.current = cursor ?? null;
    setHasEarlierHistory(Boolean(stored.partial && cursor));
    setEarlierHistoryFailed(false);
    if (typeof stored.total === "number" && stored.messages.length > 0) {
      const start = Math.max(0, stored.total - stored.messages.length);
      for (let i = 0; i < stored.messages.length; i += 1) {
        const msg = stored.messages[i];
        if (msg) messageOrderRef.current.set(msg.id, start + i);
      }
    }
  }, []);
  const loadMessageWindow = useCallback(
    async (messageId: string): Promise<boolean> => {
      const trimmedId = messageId.trim();
      if (!trimmedId) return false;
      const current = agentRef.current;
      if (current.messages.some((msg) => msg.id === trimmedId)) {
        return true;
      }
      const existing = windowLoadInFlightRef.current.get(trimmedId);
      if (existing) return existing;
      const generation = historyPaginationGeneration.current;
      const promise = readAroundThreadMessages(
        channel.threadId,
        runtimeAgentId,
        trimmedId,
        {
          limit: HISTORY_PAGE_MESSAGES,
          deadlineMs: THREAD_MESSAGES_RETRY_DEADLINE_MS,
        },
      )
        .then((page) => {
          if (historyPaginationGeneration.current !== generation) return false;
          if (
            page.availability === "unavailable" ||
            page.messages.length === 0
          ) {
            return false;
          }
          const latest = agentRef.current;
          const merged = mergeWindowedMessages(
            latest.messages,
            page.messages,
            page.start,
            messageOrderRef.current,
          );
          if (merged !== latest.messages) latest.setMessages(merged);
          if (page.unreadable > 0) {
            setUnreadable((count) => count + page.unreadable);
          }
          return merged.some((msg) => msg.id === trimmedId);
        })
        .catch(() => false)
        .finally(() => {
          if (windowLoadInFlightRef.current.get(trimmedId) === promise) {
            windowLoadInFlightRef.current.delete(trimmedId);
          }
        });
      windowLoadInFlightRef.current.set(trimmedId, promise);
      return promise;
    },
    [channel.threadId, runtimeAgentId, agentRef],
  );
  useWindowEvent(REVEAL_MESSAGE_EVENT, (event) => {
    const detail = (
      event as CustomEvent<{ messageId?: string; channelId?: string }>
    ).detail;
    const messageId = detail?.messageId;
    if (!messageId) return;
    if (detail?.channelId && detail.channelId !== channel.id) return;
    if (agentRef.current.messages.some((msg) => msg.id === messageId)) return;
    void loadMessageWindow(messageId);
  });
  const loadEarlierHistory = useCallback(() => {
    const cursor = olderHistoryCursorRef.current;
    if (!cursor || earlierHistoryInFlightRef.current) return;
    earlierHistoryInFlightRef.current = true;
    const generation = historyPaginationGeneration.current;
    setEarlierHistoryLoading(true);
    setEarlierHistoryFailed(false);
    void readEarlierThreadMessages(channel.threadId, runtimeAgentId, cursor, {
      limit: HISTORY_PAGE_MESSAGES,
      deadlineMs: THREAD_MESSAGES_RETRY_DEADLINE_MS,
    })
      .then((page) => {
        if (historyPaginationGeneration.current !== generation) return;
        if (page.availability === "unavailable") {
          setEarlierHistoryFailed(true);
          return;
        }
        const current = agentRef.current;
        const merged = prependStoredMessages(current.messages, page.messages);
        if (merged !== current.messages) current.setMessages(merged);
        if (page.unreadable > 0)
          setUnreadable((count) => count + page.unreadable);
        olderHistoryCursorRef.current = page.olderCursor ?? null;
        setHasEarlierHistory(Boolean(page.hasMore && page.olderCursor));
      })
      .catch(() => {
        if (historyPaginationGeneration.current === generation)
          setEarlierHistoryFailed(true);
      })
      .finally(() => {
        earlierHistoryInFlightRef.current = false;
        if (historyPaginationGeneration.current === generation)
          setEarlierHistoryLoading(false);
      });
  }, [channel.threadId, runtimeAgentId, agentRef]);
  /**
   * 再读一次历史，读到就并进当前对话。后台重试和「重试」按钮共用。返回是否读到。
   * 与刷新共用 historyReadVersion：更新的一次读取开始后，旧的结果直接作废。
   */
  const retryHistoryRead = useCallback(async (): Promise<boolean> => {
    const version = ++historyReadVersion.current;
    const stored = await readThreadMessages(channel.threadId, runtimeAgentId, {
      tail: INITIAL_TAIL_MESSAGES,
      deadlineMs: THREAD_MESSAGES_RETRY_DEADLINE_MS,
    });
    if (version !== historyReadVersion.current) return false;
    if (stored.availability === "unavailable") return false;
    const current = agentRef.current;
    const messages = mergeStoredMessages(current.messages, stored.messages);
    if (messages !== current.messages) current.setMessages(messages);
    setUnreadable(stored.unreadable);
    setHistoryAvailability("ready");
    setHistoryReadFailed(false);
    noteHistoryWindow(stored);
    return true;
  }, [channel.threadId, runtimeAgentId, noteHistoryWindow, agentRef]);
  useExternalConnection(isReady, () => {
    openReadyGate.current();
  });

  return {
    earlierHistoryFailed,
    earlierHistoryLoading,
    hasEarlierHistory,
    historyAvailability,
    historyReadFailed,
    historyReadVersion,
    loadEarlierHistory,
    loadMessageWindow,
    noteHistoryWindow,
    restoring,
    retryHistoryRead,
    retryingHistory,
    setHistoryAvailability,
    setHistoryReadFailed,
    setRestoring,
    setRetryingHistory,
    setUnreadable,
    unreadable,
  };
}

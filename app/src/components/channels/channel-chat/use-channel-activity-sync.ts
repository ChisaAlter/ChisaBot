import type * as React from "react";
import { useCallback, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import type { ConversationSession } from "@/lib/chat/session-client";
import { conversationClient } from "@/lib/chat/session-client";
import { objectConnectionKey } from "@/lib/connection-key";
import type { ThreadActivity } from "@/lib/conversations/bot-thread";
import {
  useThreadActivity,
  withStoredTail,
} from "@/lib/conversations/thread-activity";
import {
  applyInboxState,
  inboxLive,
  inboxState,
} from "@/lib/conversations/thread-inbox";
import {
  INITIAL_TAIL_MESSAGES,
  readThreadMessages,
} from "@/lib/conversations/thread-messages";
import {
  messagesStructurallyEqual,
  useConversationSync,
} from "@/lib/conversations/use-conversation-sync";
import type { IdleInboxEpochState } from "./chat-helpers";
import { applyIdleInboxTick, mergeStoredMessages } from "./chat-helpers";

type UseChannelActivitySyncParams = {
  agent: ConversationSession;
  agentRef: React.RefObject<ConversationSession>;
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
  joinGatePromise: Promise<void>;
  joinGateSettledRef: React.RefObject<boolean>;
  runtimeAgentId: string;
  sendInFlightRef: React.RefObject<boolean>;
  setThreadLive: (value: React.SetStateAction<boolean>) => void;
  threadLiveEpochRef: React.RefObject<number>;
};

export function useChannelActivitySync(params: UseChannelActivitySyncParams) {
  const {
    agent,
    agentRef,
    channel,
    joinGatePromise,
    joinGateSettledRef,
    runtimeAgentId,
    sendInFlightRef,
    setThreadLive,
    threadLiveEpochRef,
  } = params;

  /*
   * 刷新 / 切后台 / 换设备后接着看正在写的回答，别的设备发的消息几秒内出现（DESIGN.md §64，CB-041 / CB-043）。
   *
   * 和 `/bot` 同一套（§42 `useConversationSync`），变化戳由 `useThreadActivity` 每 2 秒问服务器。打开时的接入
   * 只等 JOIN_DEADLINE_MS 就截断（不能挡住第一条消息），截断时服务器可能还在写：接入结束后马上问一次，
   * 服务器说在回答就重新接上、接着实时往下写（`liveTail`：手里那半截回答按回放重建，不当作已有）。
   * 接入结束前收到的戳不处理，免得两个接入同时进行。回答在服务器上写完时再读一次存下的对话，
   * 补上这台没收到的、把截断的半截换成完整的。
   */
  const activity = useThreadActivity(runtimeAgentId, channel.threadId);
  // 变化戳带 running：还在跑就立刻标 live；停了再读一次收件箱。只认 running（inboxLive）：paused 是用户停止 /
  // 出错 / 停滞后留住补充消息，不是进行中；等审批由 transcript 看审批收件箱。
  useExternalConnection(
    `${objectConnectionKey(activity)}\0${channel.threadId}`,
    (_key, signal) => {
      let tickState: IdleInboxEpochState = {
        wasRunning: undefined,
        epoch: threadLiveEpochRef.current,
      };
      const off = activity.onActivity((value) => {
        if (signal.aborted) return;
        tickState = applyIdleInboxTick(
          {
            wasRunning: tickState.wasRunning,
            epoch: threadLiveEpochRef.current,
          },
          value.running,
          setThreadLive,
          (epoch) => {
            void inboxState(channel.threadId)
              .then((state) => {
                if (!signal.aborted && epoch === threadLiveEpochRef.current) {
                  if (state) applyInboxState(channel.threadId, state);
                  setThreadLive(inboxLive(state));
                }
              })
              .catch(() => {
                if (!signal.aborted && epoch === threadLiveEpochRef.current) {
                  setThreadLive(false);
                }
              });
          },
        );
        threadLiveEpochRef.current = tickState.epoch;
      });
      return () => off();
    },
  );
  const joinedRef = useRef(false);
  useExternalConnection(
    `${objectConnectionKey(joinGatePromise)}\0${objectConnectionKey(activity.kick)}`,
    (_key, signal) => {
      joinedRef.current = false;
      void joinGatePromise.then(() => {
        if (signal.aborted) return;
        joinedRef.current = true;
        activity.kick();
      });
    },
  );
  const onJoinedActivity = useCallback(
    (listener: (value: ThreadActivity) => void) =>
      activity.onActivity((value) => {
        if (joinedRef.current) listener(value);
      }),
    [activity.onActivity],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversationClient 是模块级网关对象，列上只是声明「这个回调靠它」，不变
  const connectChat = useCallback(
    (options: { agent: typeof agent; snapshotAfter?: string[] }) => {
      // 合并式重接只要这台还没有的那一段（服务器从这几条之后开始发），不再每次都拉 400 条。
      options.agent.setConnectSnapshotLimit?.(INITIAL_TAIL_MESSAGES);
      options.agent.setConnectSnapshotAfter?.(options.snapshotAfter);
      return conversationClient.connectAgent({ agent: options.agent });
    },
    [conversationClient],
  );
  /** 「重试 / 重新生成」从截断到 say 接手之间：这段空档里 sync 也不许重接（会和马上要发的那一轮抢 agent）。 */
  const resendingRef = useRef(false);
  const suppressConnectDuringSend = useCallback(
    () => sendInFlightRef.current || resendingRef.current,
    [sendInFlightRef],
  );
  // 打开时的接入（上面的 joinWithin）结束前不核对顺序：那边已经读过一次历史，不再整份拉第二遍。
  const skipReconcileWhileJoining = useCallback(
    () => !joinGateSettledRef.current,
    [joinGateSettledRef],
  );
  /** 从持久存储拉取尾部并对账当前会话消息（用于僵尸流 detach、静默活检与看门狗收尾）。 */
  const reconcileStoredTail = useCallback(async () => {
    const stored = await readThreadMessages(
      channel.threadId,
      runtimeAgentId,
    ).catch(() => null);
    if (!stored || stored.availability === "unavailable") return;
    const latest = agentRef.current;
    const merged = withStoredTail(
      mergeStoredMessages(latest.messages, stored.messages),
      stored.messages,
    );
    if (
      merged !== latest.messages &&
      !messagesStructurallyEqual(merged, latest.messages)
    ) {
      latest.setMessages(merged);
    }
  }, [channel.threadId, runtimeAgentId, agentRef]);
  const handleStaleDetach = useCallback(() => {
    void reconcileStoredTail();
  }, [reconcileStoredTail]);
  const syncControl = useConversationSync(
    channel.threadId,
    agent,
    connectChat as never,
    onJoinedActivity,
    {
      liveTail: true,
      snapshotContinuations: agent.transport === "commands",
      suppressConnect: suppressConnectDuringSend,
      skipReconcile: skipReconcileWhileJoining,
      onStaleDetach: handleStaleDetach,
    },
  );

  return {
    activity,
    onJoinedActivity,
    reconcileStoredTail,
    resendingRef,
    syncControl,
  };
}

import type * as React from "react";
import { useExternalConnection } from "@/hooks";
import { useReportBusy } from "@/lib/activity";
import type { ConversationSession } from "@/lib/chat/session-client";
import { objectConnectionKey } from "@/lib/connection-key";
import { readSync } from "@/lib/conversations/bot-thread";
import { reportChatRunning } from "@/lib/conversations/computer-activity";
import {
  CONNECTION_LOST_REASON,
  reportBudgetEvent,
} from "@/lib/conversations/connection-drop";
import { afterMs } from "@/lib/conversations/join-thread";
import { restoreQueue } from "@/lib/conversations/thread-inbox";
import {
  decideQuietRunProbeAction,
  QUIET_RUN_PROBE_MS,
  QUIET_RUN_PROBE_TIMEOUT_MS,
} from "./chat-helpers";

type UseChannelBusyParams = {
  agent: ConversationSession;
  agentRef: React.RefObject<ConversationSession>;
  awaitingReply: React.RefObject<boolean>;
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
  failRef: React.RefObject<(message: string) => void>;
  joining: boolean;
  onBusyChangeRef: React.RefObject<((busy: boolean) => void) | undefined>;
  reconcileStoredTail: () => Promise<void>;
  runProgressAt: React.RefObject<number>;
  runsInFlight: number;
  runtimeAgentId: string;
  seedSending: boolean;
  setRunError: (value: React.SetStateAction<string | null>) => void;
  turnsInFlight: number;
};

export function useChannelBusy(params: UseChannelBusyParams) {
  const {
    agent,
    agentRef,
    awaitingReply,
    channel,
    failRef,
    joining,
    onBusyChangeRef,
    reconcileStoredTail,
    runProgressAt,
    runsInFlight,
    runtimeAgentId,
    seedSending,
    setRunError,
    turnsInFlight,
  } = params;

  /*
   * 两个事实，分开用（2026-10-22）：
   * - `agentLive`：这条对话**真的**在跑一轮（本机发起的 / 服务器在写 / 有 run 在路上）。决定「发出去还是排队」，
   *   以及能不能重新生成。打开时的 connect 只恢复记录，发送由 joinGate 等它完成。
   * - `chatBusy`：**画给人看的**「机器人在回答」。接入（回放）不算，否则每次切换机器人，发送键都先变成
   *   「停止机器人」、末尾挂一行「思考中」，回放完再收回去；那个「停止」按下去撤掉的是回放本身。
   */
  const liveAgentRunning = agent.isLiveTurnRunning;
  const agentLive =
    (liveAgentRunning && !joining) || turnsInFlight > 0 || runsInFlight > 0;
  // CB-104: a new turn never carries the previous turn's 「停止失败，重试」.
  const chatBusy =
    seedSending ||
    turnsInFlight > 0 ||
    runsInFlight > 0 ||
    (liveAgentRunning && !joining);
  // 静默 45s 服务端活检兜底（借鉴 CopilotKit/OpenBot watchQuietRun）：
  // 流长期静默时主动向服务端核验 run 存活；服务端已结束立刻 detach 并回读存档，连续 3 次不可达显式收尾。
  useExternalConnection(
    chatBusy && !joining
      ? `quiet-run:${channel.threadId}:${runtimeAgentId}:${objectConnectionKey(agent)}:${objectConnectionKey(reconcileStoredTail)}`
      : false,
    (_key, signal) => {
      let unanswered = 0;
      let probing = false;
      let lastProbeAt = 0;
      const startedAt = Date.now();
      const probeOnce = async () => {
        if (signal.aborted || probing) return;
        const now = Date.now();
        const latestActivity = Math.max(
          startedAt,
          runProgressAt.current,
          agentRef.current.lastActivityTimestamp(),
        );
        if (now - latestActivity < QUIET_RUN_PROBE_MS) {
          unanswered = 0;
          return;
        }
        if (lastProbeAt > 0 && now - lastProbeAt < QUIET_RUN_PROBE_MS) {
          return;
        }
        probing = true;
        lastProbeAt = now;
        const probedTurn = agentRef.current.captureStop();
        try {
          const reply = await Promise.race([
            readSync(runtimeAgentId, channel.threadId).catch(() => null),
            afterMs(QUIET_RUN_PROBE_TIMEOUT_MS).then(() => null),
          ]);
          if (signal.aborted || !probedTurn?.current()) return;
          const running =
            reply === "unsupported"
              ? "unsupported"
              : reply?.thread && reply.thread.threadId === channel.threadId
                ? reply.thread.running
                : null;
          const decision = decideQuietRunProbeAction(running, unanswered);
          unanswered = decision.nextUnanswered;
          if (decision.kind === "finished") {
            probedTurn.detach();
            void reconcileStoredTail();
            void restoreQueue(channel.threadId);
            return;
          }
          if (decision.kind === "unreachable") {
            probedTurn.detach();
            reportBudgetEvent("SEND_UNREACHABLE");
            if (awaitingReply.current) {
              failRef.current(CONNECTION_LOST_REASON);
            } else {
              setRunError(CONNECTION_LOST_REASON);
            }
          }
        } finally {
          probing = false;
        }
      };
      const timer = setInterval(() => void probeOnce(), 5_000);
      return () => {
        clearInterval(timer);
      };
    },
  );
  // 机器人还在回复时，「有新版本」的刷新先确认（lib/activity.ts）。
  useReportBusy(`chat:${channel.id}`, chatBusy);
  useExternalConnection(chatBusy ? "busy" : "idle", () => {
    reportChatRunning(chatBusy);
    onBusyChangeRef.current?.(chatBusy);
    return () => {
      reportChatRunning(false);
      onBusyChangeRef.current?.(false);
    };
  });

  return {
    agentLive,
    chatBusy,
  };
}

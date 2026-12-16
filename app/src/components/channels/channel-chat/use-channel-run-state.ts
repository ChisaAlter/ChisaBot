import { useMutation } from "@tanstack/react-query";
import type * as React from "react";
import { useRef, useState } from "react";
import { useAbortScope } from "@/hooks";
import { recordChannelActivityMutationOptions } from "@/lib/channels/mutations";
import type { ConversationSession } from "@/lib/chat/session-client";
import { sendLanded } from "@/lib/chat/ui-memory";
import { storedTurnAnswered } from "@/lib/conversations/connection-drop";
import { readThreadMessages } from "@/lib/conversations/thread-messages";
import type { ChannelActivitySignature } from "./chat-helpers";

type UseChannelRunStateParams = {
  agentRef: React.RefObject<ConversationSession>;
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
  runtimeAgentId: string;
};

export function useChannelRunState(params: UseChannelRunStateParams) {
  const { agentRef, channel, runtimeAgentId } = params;
  const abortScope = useAbortScope();

  // The server replays the latest terminal event when this conversation is reopened.
  const [runError, setRunError] = useState<string | null>(null);
  const awaitingReply = useRef(false);
  /** Last observed progress, including a running tool. The watchdog measures silence rather
   * than total elapsed time so a long tool does not look like a disconnected model. */
  const runProgressAt = useRef(0);
  const runEventSeenRef = useRef(false);
  const noteRunProgress = useRef(() => {
    runProgressAt.current = Date.now();
  });
  /** The stream subscriber records a turn failure before the send promise settles. Stop clears
   * awaitingReply first, so a deliberate cancellation does not restore an abandoned draft. */
  const turnFailure = useRef<string | null>(null);
  /** 这一轮的流在浏览器这头断了（不是模型出错，DESIGN.md §89）：先不报，run 结束后问服务器这一轮怎样了。 */
  const connectionDropped = useRef(false);
  const assistantMessagesBeforeRun = useRef<Set<string>>(new Set());
  const lastReportedReply = useRef<string | null>(null);

  /*
   * TWO DIFFERENT FACTS ABOUT ONE TURN, AND NEITHER OF THEM IS `agent.isRunning`.
   *
   * `turnsInFlight` counts what a person would call the Bot having the turn: from the moment `say`
   * is entered until the whole thing has come back, browser actions in the middle included. It is
   * what decides whether the next thing typed is sent or parked, and what tells the queue its wait
   * is over.
   *
   * `runsInFlight` counts what Stop can actually reach: the run `conversationClient.runAgent` opens, and
   * nothing before it. A turn can be in flight for a second and a half before that, while `say`
   * waits for the runtime agent, and a Stop drawn in that window aborts a controller nobody has
   * made yet.
   *
   * `agent.isRunning` looks like both and is neither. It reports the run on the wire, and a turn
   * that touches the browser is several runs in a row: the Bot asks for a click, the run ENDS so
   * the browser can answer it, and another run starts carrying the answer. The agent reports itself
   * idle in every one of those gaps — the truth about the wire and a lie about the turn. ChisaBot
   * registers every computer tool as a frontend tool, so the gaps open on ordinary work rather than
   * on some edge case, and anything keyed on the turn ending fires in the middle of one instead.
   *
   * Counters rather than booleans because nothing stops a second turn being started from a
   * component button while the first is still going, and two overlapping turns must not have the
   * first one to finish declare the conversation idle.
   */
  const [turnsInFlight, setTurnsInFlight] = useState(0);
  /* Authoritative once this screen unmounts, where `setTurnsInFlight` becomes a no-op. */
  const turnsRef = useRef(0);
  const [runsInFlight, setRunsInFlight] = useState(0);

  /**
   * Tell the roster what was just said. Failures here must not block the conversation.
   */
  const recordActivity = useMutation(recordChannelActivityMutationOptions());
  const selfReportedBotActivity = useRef<ChannelActivitySignature | null>(null);

  const report = (text: string, agentId: string | null) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const at = new Date().toISOString();
    if (agentId !== null) {
      selfReportedBotActivity.current = { agentId, at, text: trimmed };
    }
    recordActivity.mutate({
      agentId,
      at,
      channelId: channel.id,
      text: trimmed,
    });
  };
  const reportRef = useRef(report);
  reportRef.current = report;

  /**
   * 判过失败的发送，事后对账（「明明 AI 都输出了」的收尾）。看门狗说「没发出去 / 可能没发出去」
   * 的那一刻，请求可能只是还在路上（订阅前静默）——它随后落地、服务端照常开跑，回答经同步
   * （useConversationSync，独立的一条通道）落回屏幕；那张卡没有它会一直挂着，气泡里一份、
   * 输入框里又一份，再发就是重复。所以失败判定后开一段有界对账：这条 id 进了存储、或它后面
   * 跟上了机器人的东西，就是「其实到了」——撤卡、撤草稿。
   */
  const reconcileLandedSend = (
    userMessageId: string,
    reason: string,
    trimmed: string,
    /**
     * 「回答迟迟没回来」（answeredOnly）要被「真答完了」推翻；「没发出去」只要这句落库、
     * 或它后面跟上机器人的东西就已被推翻。两种卡说谎的门槛不一样。
     */
    answeredOnly: boolean,
    /**
     * 延后清理（unverified 专用）：判「可能没发出去」时没有立即停代理——请求可能还在路上、或服务端
     * 正在跑而证词读不到，一刀下去正好杀掉一个活着的回合（2026-10-20 那类事故）。于是清理挪到这里：
     * 证实落地但本地这条流从没出过一个字节（`runEventSeenRef` 仍是 false），说明本地 run 是死的、
     * 它的 `isRunning` 卡着 sync 的 join 闸和下一次发送——停掉放行；对账到期仍证不出，那时零证据
     * 已撑满 ~102 秒，按真没到收尾，同样清掉挂着的请求。`hang` / `reply_hang` 在判定处就已停过，不传。
     */
    onGiveUp?: () => void,
  ): void => {
    void (async () => {
      const signal = abortScope.signal;
      const deadline = Date.now() + 90_000;
      let landed = false;
      while (!signal.aborted && !landed && Date.now() < deadline) {
        if (turnFailure.current !== reason) return;
        const list = agentRef.current?.messages ?? [];
        const at = list.findIndex((message) => message.id === userMessageId);
        if (at >= 0) {
          landed = answeredOnly
            ? storedTurnAnswered(list, userMessageId)
            : list
                .slice(at + 1)
                .some(
                  (message) =>
                    message.role === "assistant" || message.role === "tool",
                );
        }
        if (!landed && !signal.aborted) {
          const stored = await readThreadMessages(
            channel.threadId,
            runtimeAgentId,
            { from: userMessageId },
          ).catch(() => null);
          if (signal.aborted) return;
          if (stored?.availability === "ready") {
            landed = answeredOnly
              ? storedTurnAnswered(stored.messages, userMessageId)
              : stored.messages.some((message) => message.id === userMessageId);
          }
        }
        if (!landed && !signal.aborted) {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            }, 2_000);
            signal.addEventListener("abort", onAbort, { once: true });
          });
        }
      }
      if (signal.aborted) return;
      /*
       * 挂着的还是这次失败才动：用户已点重试 / 新一轮失败盖住了（`deliver` 开头把 turnFailure 清零、
       * 失败时再写成它自己的），就不动屏幕、也不清理——新发送自己的回合不能替旧的挨刀。
       */
      if (turnFailure.current !== reason) return;
      if (!landed) {
        // 到期还证不出：那时才当死了清理——挂着的本地请求放掉，闸打开让人重发。
        onGiveUp?.();
        return;
      }
      turnFailure.current = null;
      setRunError(null);
      /*
       * 落地被证实，塞回输入框的那份草稿就多余了：对「没发出去」是重复发送的引信（气泡里一份、
       * 输入框一份）；对「回答迟迟没回来」也一样——`!turnAnswered` 时它走的是 throw、照样塞了回来，
       * 而 landed 成立（答完了）恰好证明那句已经处理完。两种卡都收；收不干净的（人改过）会原样留下。
       */
      sendLanded(channel.id, trimmed);
      // 证实落地但本地流从没醒过：答案在服务器上、本地 run 是死的，停掉它 sync 才能把回答接进来。
      if (!runEventSeenRef.current) onGiveUp?.();
    })();
  };

  return {
    assistantMessagesBeforeRun,
    awaitingReply,
    connectionDropped,
    lastReportedReply,
    noteRunProgress,
    reconcileLandedSend,
    report,
    reportRef,
    runError,
    runEventSeenRef,
    runProgressAt,
    runsInFlight,
    selfReportedBotActivity,
    setRunError,
    setRunsInFlight,
    setTurnsInFlight,
    turnFailure,
    turnsInFlight,
    turnsRef,
  };
}

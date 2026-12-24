import type { Message } from "@ag-ui/core";
import type { QueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useLayoutEffect, useRef } from "react";
import { useWindowEvent } from "@/hooks";
import {
  type BotCoreAdmissionHandle,
  beginBotCoreAdmission,
  waitForBotCoreSave,
} from "@/lib/agent-core/core-admission";
import { setChannelBusy } from "@/lib/channels/mutations";
import type { Attachment } from "@/lib/chat/attachment-state";
import type { ConversationSession } from "@/lib/chat/session-client";
import { isConversationProgressEvent } from "@/lib/chat/session-client";
import { isConnectionDrop } from "@/lib/conversations/connection-drop";
import {
  isAbortFailure,
  isPausedHoldAdmissionError,
  pausedForApproval,
  stoppedReason,
} from "@/lib/conversations/stopped-turn";
import {
  queuedFor,
  reconcilePausedHold,
  restoreQueue,
} from "@/lib/conversations/thread-inbox";
import type { ConversationSyncControl } from "@/lib/conversations/use-conversation-sync";
import { t } from "@/lib/i18n";
import { assertModelSelectionNotSaving } from "@/lib/model-selection/mutations";
import { interruptWaitingKind } from "./chat-helpers";

type UseChannelSayFailParams = {
  agent: ConversationSession;
  agentRef: React.RefObject<ConversationSession>;
  assistantMessagesBeforeRun: React.RefObject<Set<string>>;
  awaitingReply: React.RefObject<boolean>;
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
  connectionDropped: React.RefObject<boolean>;
  deliver: (
    trimmed: string,
    skillInstructions: string[],
    attachments: Attachment[],
    contentOverride?: Message["content"],
    inboxSourceId?: string,
    admission?: BotCoreAdmissionHandle,
    regeneration?: { parentId: string; revision: string },
  ) => Promise<string>;
  joinGateSettledRef: React.RefObject<boolean>;
  lastReportedReply: React.RefObject<string | null>;
  modelQueryClient: QueryClient;
  noteRunProgress: React.RefObject<() => void>;
  reconcileStoredTail: () => Promise<void>;
  reportRef: React.RefObject<(text: string, agentId: string | null) => void>;
  runEventSeenRef: React.RefObject<boolean>;
  runtimeAgentId: string;
  sendInFlightRef: React.RefObject<boolean>;
  setRunError: (value: React.SetStateAction<string | null>) => void;
  setTurnsInFlight: (value: React.SetStateAction<number>) => void;
  skillCommands?: readonly { id: string; prompt?: string }[];
  syncControl: React.RefObject<ConversationSyncControl>;
  turnFailure: React.RefObject<string | null>;
  turnsRef: React.RefObject<number>;
};

export function useChannelSayFail(params: UseChannelSayFailParams) {
  const {
    agent,
    agentRef,
    assistantMessagesBeforeRun,
    awaitingReply,
    channel,
    connectionDropped,
    deliver,
    joinGateSettledRef,
    lastReportedReply,
    modelQueryClient,
    noteRunProgress,
    reconcileStoredTail,
    reportRef,
    runEventSeenRef,
    runtimeAgentId,
    sendInFlightRef,
    setRunError,
    setTurnsInFlight,
    skillCommands,
    syncControl,
    turnFailure,
    turnsRef,
  } = params;

  /**
   * Send a user turn through the channel, including activity reporting and history repair.
   *
   * Every user turn in this channel goes through here — what the composer sends, the seed from the
   * compose screen, and a button inside a rendered component. That is what makes the counter worth
   * keeping here rather than in the view: the view sees only the turns it started itself, and a
   * queue that drains on the wrong one of those posts a correction into the middle of an answer.
   */
  /**
   * 停止发生在发送链路中途（消息还没进 agent）时的取消标记。`deliver` 在下一个 await 之后看到它
   * 就放弃这一轮；否则停止只 abort 一个还不存在的 run，消息照发、回答照流（实机复现见 CHAT-01）。
   */
  const stopRequestedRef = useRef(false);

  const say = async (
    text: string,
    skillInstructions: string[] = [],
    attachments: Attachment[] = [],
    contentOverride?: Message["content"],
    inboxSourceId?: string,
    inheritedAdmission?: BotCoreAdmissionHandle,
    regeneration?: { parentId: string; revision: string },
  ) => {
    const trimmed = text.trim();
    // A pasted screenshot with no caption is still a message to send: `canSendDraft` already
    // unlocks the button for exactly this case, so refusing it here would leave the button
    // enabled and inert.
    if (!trimmed && attachments.length === 0 && contentOverride === undefined)
      return "";

    stopRequestedRef.current = false;
    const ownedAdmission = inheritedAdmission === undefined;
    const activeAdmission =
      inheritedAdmission ??
      beginBotCoreAdmission(modelQueryClient, runtimeAgentId);
    try {
      // Seeds and component actions share the same gate as the composer.
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: activeAdmission.seq,
      });
      if (stopRequestedRef.current) {
        stopRequestedRef.current = false;
        throw new Error(t("channelChat.stoppedSending"));
      }

      /*
       * sync 自己开的闲置接入（补消息 / 核对顺序，不是在跟一轮回答）不算「在处理另一个请求」：先断开它、
       * 等它收尾再发。以前这里直接抛错，重试按钮的 catch 又把错吞了——长对话里 sync 重接一刻不停时，
       * 点「重试」截断成功、消息却永远发不出去（2026-11-09）。
       */
      if (
        turnsRef.current === 0 &&
        joinGateSettledRef.current &&
        agentRef.current.isRunning &&
        syncControl.current.idleJoinInFlight()
      )
        await syncControl.current.yieldForSend();
      // Every request shares this turn boundary, including gaps between frontend tools.
      if (
        turnsRef.current > 0 ||
        (joinGateSettledRef.current && agentRef.current.isRunning)
      ) {
        throw new Error(t("channelChat.agentBusy"));
      }

      turnsRef.current += 1;
      setTurnsInFlight(turnsRef.current);
      sendInFlightRef.current = true;
      if (turnsRef.current === 1) {
        void setChannelBusy({ channelId: channel.id, busy: true });
      }
      try {
        return await deliver(
          trimmed,
          skillInstructions,
          attachments,
          contentOverride,
          inboxSourceId,
          activeAdmission,
          regeneration,
        );
      } finally {
        // 停止会把计数直接清零，这里无条件减会变成负数，导致 sendInFlight 永远卡住（CHAT-02）。
        turnsRef.current = Math.max(0, turnsRef.current - 1);
        setTurnsInFlight(turnsRef.current);
        if (turnsRef.current === 0) {
          sendInFlightRef.current = false;
          void setChannelBusy({ channelId: channel.id, busy: false });
          // 回合结束后立即从存储对账分支元数据与服务端时间戳，确保 `< 2 / 2 >` 无需整页刷新即时出现。
          void reconcileStoredTail();
        }
      }
    } finally {
      if (ownedAdmission) activeAdmission.release();
    }
  };

  const failRef = useRef<(message: string) => void>(() => {});
  // AG-UI captures subscribers synchronously when connectAgent begins. Register before the
  // passive mount effect starts that connection, including its replayed terminal event.
  useLayoutEffect(() => {
    const fail = (message: string) => {
      if (!awaitingReply.current) return;
      awaitingReply.current = false;
      // Both halves of one fact: the sentence the transcript shows, and the reason `deliver` throws
      // so the draft behind the turn is restored rather than counted as sent. See `turnFailure`.
      turnFailure.current = message;
      setRunError(message);
    };
    failRef.current = fail;
    const subscription = agent.subscribe?.({
      /*
       * 文本、工具和执行状态变化代表进展；传输重连通知不续期，避免重连循环掩盖静默。
       * 浏览器里的工具执行没有事件，由 frontend-tool-activity 代言。
       */
      onEvent: ({ event }) => {
        if (!isConversationProgressEvent(event)) return;
        runEventSeenRef.current = true;
        noteRunProgress.current();
      },
      onRunStartedEvent: () => {
        runEventSeenRef.current = true;
        noteRunProgress.current();
        stopRequestedRef.current = false;
        if (!awaitingReply.current) setRunError(null);
      },
      // Both surfaces fall back to the same sentence, from the same place, so a person who uses
      // both is not told two different things about the same silence.
      onRunErrorEvent: ({ event }) => {
        noteRunProgress.current();
        if (
          stopRequestedRef.current ||
          String((event as { code?: unknown } | undefined)?.code) ===
            "DSH_RUN_CANCELLED" ||
          event?.message === "This run was stopped."
        ) {
          stopRequestedRef.current = false;
          awaitingReply.current = false;
          return;
        }
        if (isPausedHoldAdmissionError(event)) {
          const messageId = [...agent.messages]
            .reverse()
            .find((message) => message.role === "user")?.id;
          void reconcilePausedHold(channel.threadId, messageId).then((held) => {
            if (held) {
              stopRequestedRef.current = false;
              awaitingReply.current = false;
              return;
            }
            const reason = stoppedReason(event?.message);
            if (awaitingReply.current) fail(reason);
            else setRunError(reason);
          });
          return;
        }
        const reason = stoppedReason(event?.message);
        if (awaitingReply.current) fail(reason);
        else setRunError(reason);
      },
      onRunFailed: ({ error }) => {
        noteRunProgress.current();
        // 等审批卡时的那次中止是正常暂停，不是出错（§100）。
        if (pausedForApproval() && isAbortFailure(error)) return;
        // 浏览器这头的连接断了：先别报（更别说成「连不上模型服务」），deliver 里问过服务器再定（§89）。
        if (awaitingReply.current && isConnectionDrop(error)) {
          connectionDropped.current = true;
          return;
        }
        if (isPausedHoldAdmissionError(error)) {
          const messageId = [...agent.messages]
            .reverse()
            .find((message) => message.role === "user")?.id;
          void reconcilePausedHold(channel.threadId, messageId).then((held) => {
            if (held) {
              stopRequestedRef.current = false;
              awaitingReply.current = false;
              return;
            }
            fail(stoppedReason(error));
          });
          return;
        }
        fail(stoppedReason(error));
      },
      onRunFinalized: () => {
        stopRequestedRef.current = false;
      },
      onRunFinishedEvent: ({ event }) => {
        noteRunProgress.current();
        if (event.outcome?.type === "interrupt") {
          awaitingReply.current = false;
          const uncertain = event.outcome.interrupts.find(
            (interrupt) =>
              interruptWaitingKind(interrupt.metadata) === "operation_unknown",
          );
          if (uncertain) {
            const message =
              uncertain.message ?? t("channelChat.stepMaybeExecuted");
            turnFailure.current = message;
            setRunError(message);
          }
          return;
        }
        /*
         * 不在这里把 awaitingReply 放下（DESIGN.md §100）。一轮里用浏览器做事是好几个 run 接力：第一个 run
         * 以工具调用结束，浏览器做完再发起下一个。以前第一个 run 一结束就放下，后面接力的 run 出错、断流，
         * `fail` 一看 awaitingReply 是 false 就不报了——这一轮静默结束。现在等 `deliver` 里整轮跑完才放下。
         */
        if (!awaitingReply.current) return;

        const reply = [...agent.messages]
          .reverse()
          .find(
            (message) =>
              message.role === "assistant" &&
              !assistantMessagesBeforeRun.current.has(message.id),
          );
        const content = typeof reply?.content === "string" ? reply.content : "";
        // 一轮里每个接力的 run 结束都会来这里；同一条回答只报一次。
        if (
          content &&
          reply &&
          lastReportedReply.current !== `${reply.id}:${content.length}`
        ) {
          lastReportedReply.current = `${reply.id}:${content.length}`;
          reportRef.current(content, runtimeAgentId);
        }
      },
    });
    return () => subscription?.unsubscribe();
  }, [
    agent,
    runtimeAgentId,
    turnFailure,
    setRunError,
    runEventSeenRef,
    lastReportedReply,
    reportRef,
    connectionDropped,
    assistantMessagesBeforeRun,
    noteRunProgress,
    awaitingReply,
    channel.threadId,
  ]);

  /** Stable reference for effects and component callbacks. */
  const sayRef = useRef(say);
  sayRef.current = say;
  useWindowEvent("chisabot-send-paused", (event) => {
    const detail = (
      event as CustomEvent<{
        threadId: string;
        id: string;
        accept: (run: () => Promise<unknown>) => void;
      }>
    ).detail;
    if (
      !detail ||
      detail.threadId !== channel.threadId ||
      typeof detail.accept !== "function"
    )
      return;
    detail.accept(async () => {
      const item = queuedFor(channel.threadId).find(
        (item) =>
          item.id === detail.id &&
          (item.status === "paused" || item.status === "failed"),
      );
      if (!item) throw new Error(t("channelChat.messageNoLongerPending"));
      // CB-104: the resent copy replaces a held original the stopped turn had read (server does the same).
      const target = agentRef.current;
      if (
        target.messages.some(
          (message) => message.id === item.id && message.role === "user",
        )
      )
        target.setMessages(
          target.messages.filter(
            (message) => message.id !== item.id,
          ) as typeof target.messages,
        );
      try {
        const resolvedSkillInstructions = (item.skillIds ?? [])
          .map(
            (id) => skillCommands?.find((command) => command.id === id)?.prompt,
          )
          .filter((instruction): instruction is string => Boolean(instruction));
        const skillInstructions =
          resolvedSkillInstructions.length > 0
            ? resolvedSkillInstructions
            : (item.message?.metadata?.chisabotInbox?.skillInstructions ?? []);
        return await sayRef.current(
          item.text,
          skillInstructions,
          [],
          item.message?.content,
          item.status === "paused" ? item.id : undefined,
        );
      } finally {
        await restoreQueue(channel.threadId);
      }
    });
  });

  return {
    failRef,
    say,
    sayRef,
    stopRequestedRef,
  };
}

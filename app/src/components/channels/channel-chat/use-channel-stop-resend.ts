import type { Message } from "@ag-ui/core";
import type { QueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useCallback, useMemo, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import {
  type BotCoreAdmissionHandle,
  beginBotCoreAdmission,
  waitForBotCoreSave,
} from "@/lib/agent-core/core-admission";
import type { Attachment } from "@/lib/chat/attachment-state";
import { dispatchComposerPrefill } from "@/lib/chat/quote-event";
import type { ConversationSession } from "@/lib/chat/session-client";
import { useStopRequest } from "@/lib/conversations/held-supplements";
import {
  contentText,
  isEditableUserText,
  lastUserIndex,
  selectBranch as selectThreadBranch,
  type TruncateMode,
  truncateConversation,
  withEditedText,
} from "@/lib/conversations/regenerate";
import {
  restoreQueue,
  useQueuedMessages,
} from "@/lib/conversations/thread-inbox";
import {
  useLastSentAt,
  useStoppedTurns,
} from "@/lib/conversations/turn-compaction";
import type { ConversationSyncControl } from "@/lib/conversations/use-conversation-sync";
import { t } from "@/lib/i18n";
import { assertModelSelectionNotSaving } from "@/lib/model-selection/mutations";
import { splitChatOrigin } from "../../../../../shared/chat-origin";

type UseChannelStopResendParams = {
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
  modelQueryClient: QueryClient;
  resendingRef: React.RefObject<boolean>;
  runtimeAgentId: string;
  sayRef: React.RefObject<
    (
      text: string,
      skillInstructions?: string[],
      attachments?: Attachment[],
      contentOverride?: Message["content"],
      inboxSourceId?: string,
      inheritedAdmission?: BotCoreAdmissionHandle,
      regeneration?: { parentId: string; revision: string },
    ) => Promise<string>
  >;
  setRunError: (value: React.SetStateAction<string | null>) => void;
  setThreadLive?: (value: React.SetStateAction<boolean>) => void;
  stopRequestedRef: React.RefObject<boolean>;
  syncControl: React.RefObject<ConversationSyncControl>;
  turnFailure: React.RefObject<string | null>;
  turnsRef: React.RefObject<number>;
};

function lastVisibleUserIndex(
  messages: readonly Message[],
  heldIds: ReadonlySet<string>,
) {
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const message = messages[at];
    if (message?.role !== "user") continue;
    if (heldIds.has(message.id)) continue;
    return at;
  }
  return -1;
}

export function useChannelStopResend(params: UseChannelStopResendParams) {
  const {
    agentRef,
    awaitingReply,
    channel,
    modelQueryClient,
    resendingRef,
    runtimeAgentId,
    sayRef,
    setRunError,
    setThreadLive,
    stopRequestedRef,
    syncControl,
    turnFailure,
    turnsRef,
  } = params;

  const { ids: stoppedTurns, mark: markStopped } = useStoppedTurns(
    channel.threadId,
  );
  // 上一条用户消息的服务器发送时刻（§94：30 分钟内连续发消息不翻页；§94.7 补了「回答中补话」）。
  const lastSentAt = useLastSentAt(channel.threadId);
  // CB-104: follow-ups held by Stop are shown once, as held items, not also as transcript bubbles.
  const inboxQueue = useQueuedMessages(channel.threadId);
  const heldIds = useMemo(
    () =>
      new Set(
        inboxQueue
          .filter((item) => item.status === "paused" || item.status === "held")
          .map((item) => item.id),
      ),
    [inboxQueue],
  );
  const stopRequest = useStopRequest(channel.threadId);
  const { stopping } = stopRequest;
  const stopRestoreTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(
    new Set(),
  );
  useExternalConnection(channel.threadId, () => () => {
    for (const timerId of stopRestoreTimersRef.current) clearTimeout(timerId);
    stopRestoreTimersRef.current.clear();
  });
  const waitForTurnIdle = async (timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (turnsRef.current === 0 && !agentRef.current.isRunning) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const stopTask = () => {
    const target = agentRef.current;
    const handle = target.captureStop();
    const userId =
      target.messages[lastVisibleUserIndex(target.messages, heldIds)]?.id;
    // The server pauses what the stopped turn read or had queued; pick that up promptly.
    const threadId = channel.threadId;
    for (const timerId of stopRestoreTimersRef.current) clearTimeout(timerId);
    stopRestoreTimersRef.current.clear();
    for (const delay of [800, 2_000, 4_500]) {
      const timerId = setTimeout(() => {
        stopRestoreTimersRef.current.delete(timerId);
        void restoreQueue(threadId);
      }, delay);
      stopRestoreTimersRef.current.add(timerId);
    }
    // Also blocks inbox fallback after Stop during a frontend tool handoff.
    stopRequestedRef.current = true;
    awaitingReply.current = false;
    setThreadLive?.(false);
    return stopRequest
      .send(handle, () => {
        if (userId && agentRef.current === target) markStopped(userId, true);
      })
      .then(async (accepted) => {
        if (!accepted) {
          stopRequestedRef.current = false;
          return false;
        }
        await waitForTurnIdle();
        stopRequestedRef.current = false;
        return true;
      })
      .catch(() => {
        stopRequestedRef.current = false;
        return false;
      });
  };

  /**
   * 若服务端已完成截断但随后的核心写入校验阻断了重发，记录已截断消息 ID：
   * 本地界面完整保留原始回合与重试入口，用户再次点击「重新生成」时跳过重复截断避免 404。
   */
  const serverTruncation = useRef<{
    fromMessageId: string;
    mode: TruncateMode;
    revision: string;
    preserved: string[];
  } | null>(null);

  /*
   * 重新生成 / 编辑后重发（DESIGN.md §67，CB-042）：服务器先从那条用户消息起截掉（只认本人的对话、没在回答），
   * 本机截到同一处，再照常发一轮——重新生成原样发原来的内容（新 id），编辑发改过的文字（附件留着）。
   * 回答进行中按钮不出现；万一撞上（别的设备刚发了一句）服务器回 409，按钮 ✕ + 原因。
   */
  const resendFrom = async (
    fromMessageId: string,
    mode: TruncateMode,
    content: Message["content"],
    keepUserMessageId?: string,
  ) => {
    const admission = beginBotCoreAdmission(modelQueryClient, runtimeAgentId);
    try {
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: admission.seq,
      });
      if (turnsRef.current > 0) throw new Error(t("channelChat.botAnswering"));
      // 从这里到 say 接手：sync 不许再开接入；正在跑的闲置接入先让路（见 say）。
      resendingRef.current = true;
      try {
        await syncControl.current.yieldForSend();
        if (turnsRef.current > 0 || agentRef.current.isRunning)
          throw new Error(t("channelChat.botAnswering"));
        assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
        await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
          sinceSeq: admission.seq,
        });
        await resendAfterYield(
          fromMessageId,
          mode,
          content,
          admission,
          keepUserMessageId,
        );
      } finally {
        resendingRef.current = false;
      }
    } finally {
      admission.release();
    }
  };
  const resendAfterYield = async (
    fromMessageId: string,
    mode: TruncateMode,
    content: Message["content"],
    admission: BotCoreAdmissionHandle,
    keepUserMessageId?: string,
  ) => {
    if (
      serverTruncation.current?.fromMessageId !== fromMessageId ||
      serverTruncation.current.mode !== mode
    ) {
      const { revision, preserved } = await truncateConversation(
        channel.threadId,
        fromMessageId,
        mode,
      );
      serverTruncation.current = { fromMessageId, mode, revision, preserved };
      void restoreQueue(channel.threadId);
    }
    const { revision, preserved } = serverTruncation.current;
    // 重发接纳与本地历史替换共享同一提交边界：截断期间若核心切换在途或已失败，
    // 先等待并校验通过再替换本地回合，失败时完整保留原用户消息与重试入口并明确提示原因。
    try {
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: admission.seq,
      });
    } catch (error) {
      setRunError(
        error instanceof Error && error.message
          ? error.message
          : t("channelChat.coreSwitchIncomplete"),
      );
      throw error;
    }
    const target = agentRef.current;
    const previousMessages = target.messages;
    let sliceEnd = -1;
    if (mode === "regenerate" && keepUserMessageId) {
      const userAt = previousMessages.findIndex(
        (message) => message.id === keepUserMessageId,
      );
      if (userAt >= 0) sliceEnd = userAt + 1;
    } else {
      sliceEnd = previousMessages.findIndex(
        (message) => message.id === fromMessageId,
      );
    }
    if (sliceEnd >= 0) {
      // 重试保留这一轮中途插进来的消息：服务器把它们留在活动路径里，本机也留在同一位置。
      const preservedSet = new Set(preserved);
      const kept = previousMessages.slice(0, sliceEnd);
      const keptPreserved = previousMessages
        .slice(sliceEnd)
        .filter((message) => preservedSet.has(message.id));
      target.setMessages([...kept, ...keptPreserved] as typeof target.messages);
    }
    setRunError(null);
    markStopped(keepUserMessageId ?? fromMessageId, false);
    // 发送失败时若尚未进入 run（例如面板读取期再次核心切换失败），还原原始回合保留重试入口。
    try {
      await sayRef.current(
        contentText(content),
        [],
        [],
        content,
        undefined,
        admission,
        mode === "regenerate" && keepUserMessageId
          ? { parentId: keepUserMessageId, revision }
          : undefined,
      );
    } catch (error) {
      if (!turnFailure.current && sliceEnd >= 0) {
        target.setMessages(previousMessages as typeof target.messages);
        setRunError(
          error instanceof Error && error.message
            ? error.message
            : t("channelChat.retryNotSent"),
        );
      }
      throw error;
    }
  };
  const resendRef = useRef(resendFrom);
  resendRef.current = resendFrom;
  /**
   * 「重试」点了却没发出去（还没轮到 say 就被拒了）要说出来：以前 `.catch(() => undefined)` 把它吞了，
   * 按钮没反应、也没有任何提示。say 自己失败时已经写好了 runError（turnFailure），不重复。
   */
  const reportRetryRefusal = useCallback(
    (error: unknown) => {
      if (turnFailure.current) return;
      setRunError(
        error instanceof Error && error.message
          ? error.message
          : t("channelChat.retryNotSent"),
      );
    },
    [turnFailure, setRunError],
  );
  const regenerate = useCallback(
    async (assistantMessageId?: string) => {
      const list = agentRef.current.messages;
      if (assistantMessageId) {
        const targetAt = list.findIndex(
          (message) => message.id === assistantMessageId,
        );
        if (targetAt < 0) throw new Error(t("channelChat.answerGone"));
        let userAt = -1;
        for (let i = targetAt - 1; i >= 0; i -= 1) {
          if (list[i]?.role === "user") {
            userAt = i;
            break;
          }
        }
        const user = userAt >= 0 ? list[userAt] : undefined;
        if (!user) throw new Error(t("channelChat.noRegenerableAnswer"));
        await resendRef.current(
          assistantMessageId,
          "regenerate",
          user.content as Message["content"],
          user.id,
        );
        return;
      }
      const at = lastUserIndex(list);
      const user = at >= 0 ? list[at] : undefined;
      if (!user) throw new Error(t("channelChat.noRegenerableAnswer"));
      await resendRef.current(
        user.id,
        "regenerate",
        user.content as Message["content"],
        user.id,
      );
    },
    [agentRef],
  );
  /**
   * 重发「发出去但没有回答」的那一条（刷新后才认出来的那种，P1 2026-10-20）：从它那里重发一轮，
   * 走和「重新生成」同一条路（服务器分支截断 → 复用用户消息再发）。
   */
  const retryUnanswered = useCallback(async () => {
    const list = agentRef.current.messages;
    const at = lastVisibleUserIndex(list, heldIds);
    const user = at >= 0 ? list[at] : undefined;
    if (!user) return;
    await resendRef
      .current(
        user.id,
        "regenerate",
        user.content as Message["content"],
        user.id,
      )
      .catch(reportRetryRefusal);
  }, [reportRetryRefusal, agentRef, heldIds]);
  const editAndResend = useCallback(
    async (
      messageId: string,
      text: string,
      removedPartIndices?: ReadonlySet<number>,
    ) => {
      const user = agentRef.current.messages.find(
        (message) => message.id === messageId,
      );
      if (user?.role !== "user") throw new Error(t("channelChat.messageGone"));
      const content = withEditedText(user.content, text, removedPartIndices);
      if (content === null) throw new Error(t("channelChat.emptyMessage"));
      await resendRef.current(messageId, "edit", content as Message["content"]);
    },
    [agentRef],
  );
  const withdrawFrom = async (fromMessageId: string) => {
    if (turnsRef.current > 0) throw new Error(t("channelChat.botAnswering"));
    resendingRef.current = true;
    try {
      await syncControl.current.yieldForSend();
      if (turnsRef.current > 0 || agentRef.current.isRunning)
        throw new Error(t("channelChat.botAnswering"));
      const target = agentRef.current;
      const at = target.messages.findIndex(
        (message) => message.id === fromMessageId,
      );
      const user = at >= 0 ? target.messages[at] : undefined;
      const rawText =
        user && user.role === "user" ? contentText(user.content) : "";
      const restoredText = isEditableUserText(rawText)
        ? (splitChatOrigin(rawText)?.text ?? rawText).trim()
        : "";
      try {
        await truncateConversation(channel.threadId, fromMessageId, "withdraw");
        void restoreQueue(channel.threadId);
      } catch (error) {
        const missingOnServer =
          error instanceof Error && /不在对话里|已经不在了/.test(error.message);
        if (!missingOnServer || at < 0) throw error;
      }
      const latestTarget = agentRef.current;
      const latestAt = latestTarget.messages.findIndex(
        (message) => message.id === fromMessageId,
      );
      if (latestAt >= 0)
        latestTarget.setMessages(
          latestTarget.messages.slice(
            0,
            latestAt,
          ) as typeof latestTarget.messages,
        );
      turnFailure.current = null;
      setRunError(null);
      markStopped(fromMessageId, false);
      if (restoredText) dispatchComposerPrefill(restoredText);
    } finally {
      resendingRef.current = false;
    }
  };
  const withdrawRef = useRef(withdrawFrom);
  withdrawRef.current = withdrawFrom;
  const withdraw = useCallback(async (messageId: string) => {
    await withdrawRef.current(messageId);
  }, []);
  const selectBranchFrom = async (messageId: string) => {
    if (turnsRef.current > 0) throw new Error(t("channelChat.botAnswering"));
    resendingRef.current = true;
    try {
      await syncControl.current.yieldForSend();
      if (turnsRef.current > 0 || agentRef.current.isRunning)
        throw new Error(t("channelChat.botAnswering"));
      const result = await selectThreadBranch(channel.threadId, messageId);
      serverTruncation.current = null;
      void restoreQueue(channel.threadId);
      const target = agentRef.current;
      target.setMessages(result.messages as typeof target.messages);
      turnFailure.current = null;
      setRunError(null);
    } finally {
      resendingRef.current = false;
    }
  };
  const selectBranchRef = useRef(selectBranchFrom);
  selectBranchRef.current = selectBranchFrom;
  const selectBranchAction = useCallback(async (messageId: string) => {
    await selectBranchRef.current(messageId);
  }, []);
  const withdrawUnanswered = useCallback(async () => {
    const list = agentRef.current.messages;
    const at = lastVisibleUserIndex(list, heldIds);
    const target = at >= 0 ? list[at] : undefined;
    if (!target) return;
    await withdrawRef.current(target.id).catch(reportRetryRefusal);
  }, [reportRetryRefusal, agentRef, heldIds]);

  return {
    editAndResend,
    heldIds,
    inboxQueue,
    lastSentAt,
    regenerate,
    reportRetryRefusal,
    retryUnanswered,
    selectBranchAction,
    serverTruncation,
    stopRequest,
    stopTask,
    stoppedTurns,
    stopping,
    withdraw,
    withdrawUnanswered,
  };
}
